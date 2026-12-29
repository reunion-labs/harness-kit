import "./git-sandbox";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import pkg from "../package.json";
import { cacheRunningCli, hookCliCacheDir, hookCliCachePath } from "../src/cli-cache";
import { installHooksCmd } from "../src/commands/install-hooks";
import { GIT_SANDBOX, gitSandboxEnv } from "./git-sandbox";

function scratch(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function installedBundle(root: string, content: string): string {
  const path = join(root, "node_modules", "@erzhe", "harness-kit", "dist", "harness-kit.cjs");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
}

test("the Hook CLI cache follows HARNESS_KIT_CACHE_DIR, then XDG_CACHE_HOME, then ~/.cache", () => {
  assert.equal(hookCliCacheDir({ HARNESS_KIT_CACHE_DIR: "/c/hk", XDG_CACHE_HOME: "/xdg", HOME: "/home/u" }), "/c/hk");
  assert.equal(hookCliCacheDir({ XDG_CACHE_HOME: "/xdg", HOME: "/home/u" }), join("/xdg", "harness-kit"));
  assert.equal(hookCliCacheDir({ HOME: "/home/u" }), join("/home/u", ".cache", "harness-kit"));
  assert.equal(hookCliCachePath("1.2.3", { HARNESS_KIT_CACHE_DIR: "/c/hk" }), join("/c/hk", "1.2.3", "harness-kit.cjs"));
  // A relative directory means one place to the CLI and another to the runner: ignored, like an unset one.
  assert.equal(hookCliCacheDir({ HARNESS_KIT_CACHE_DIR: "cache/hk", XDG_CACHE_HOME: "/xdg", HOME: "/home/u" }), join("/xdg", "harness-kit"));
  assert.equal(hookCliCacheDir({ HARNESS_KIT_CACHE_DIR: "./hk", XDG_CACHE_HOME: "xdg", HOME: "/home/u" }), join("/home/u", ".cache", "harness-kit"));
});

test("an installed CLI caches itself once; a source checkout or local build never does", () => {
  const cache = scratch("hk-cli-cache-");
  const env = { HARNESS_KIT_CACHE_DIR: cache };
  const target = hookCliCachePath("9.9.9", env);

  // What npx runs: node_modules/.bin/harness-kit, a link to the published single file.
  const install = scratch("hk-cli-install-");
  const bundle = installedBundle(install, "// published bundle\n");
  const bin = join(install, "node_modules", ".bin", "harness-kit");
  mkdirSync(dirname(bin), { recursive: true });
  symlinkSync(bundle, bin);

  assert.equal(cacheRunningCli({ source: bin, version: "9.9.9", env }), "cached");
  assert.equal(readFileSync(target, "utf8"), "// published bundle\n");
  assert.equal(cacheRunningCli({ source: bin, version: "9.9.9", env }), "present");
  // The cached copy running as the hook's CLI finds itself already in place.
  assert.equal(cacheRunningCli({ source: target, version: "9.9.9", env }), "skipped");
  assert.deepEqual(readdirSync(dirname(target)), ["harness-kit.cjs"], "no temp files left behind");

  // A damaged copy is rewritten, whether its size changed or not.
  writeFileSync(target, "truncated");
  assert.equal(cacheRunningCli({ source: bin, version: "9.9.9", env }), "cached");
  assert.equal(readFileSync(target, "utf8"), "// published bundle\n");
  writeFileSync(target, "// PUBLISHED BUNDLE\n");
  assert.equal(cacheRunningCli({ source: bin, version: "9.9.9", env }), "cached");
  assert.equal(readFileSync(target, "utf8"), "// published bundle\n");

  // Development runs must not be cached under a release version.
  const checkout = scratch("hk-cli-checkout-");
  mkdirSync(join(checkout, "dist"), { recursive: true });
  mkdirSync(join(checkout, "src"), { recursive: true });
  writeFileSync(join(checkout, "dist", "harness-kit.cjs"), "// local build\n");
  writeFileSync(join(checkout, "src", "cli.ts"), "// source\n");
  const other = { HARNESS_KIT_CACHE_DIR: scratch("hk-cli-cache-") };
  assert.equal(cacheRunningCli({ source: join(checkout, "dist", "harness-kit.cjs"), version: "9.9.9", env: other }), "skipped");
  assert.equal(cacheRunningCli({ source: join(checkout, "src", "cli.ts"), version: "9.9.9", env: other }), "skipped");
  assert.equal(cacheRunningCli({ source: join(checkout, "missing.cjs"), version: "9.9.9", env: other }), "skipped");
  assert.equal(existsSync(hookCliCachePath("9.9.9", other)), false);

  // An unwritable cache location only leaves the runner on npx.
  const file = join(scratch("hk-cli-cache-"), "not-a-directory");
  writeFileSync(file, "");
  assert.equal(cacheRunningCli({ source: bin, version: "9.9.9", env: { HARNESS_KIT_CACHE_DIR: file } }), "skipped");
});

// The runner as a host starts it: a PATH with only what it uses, and a fake npx
// that says it ran, so each case shows which CLI answered.
const RUNNER_TOOLS = ["git", "grep", "sed", "tr", "cat", "mktemp", "mkdir", "ls", "sort", "head", "tail", "cut", "tee", "rm", "rmdir", "sh", "node"];
const BASH = execFileSync("sh", ["-c", "command -v bash"], { encoding: "utf8" }).trim();

function hostEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const tools = scratch("hk-cache-tools-");
  for (const tool of RUNNER_TOOLS) {
    const found = execFileSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" }).trim();
    symlinkSync(found, join(tools, tool));
  }
  const bin = scratch("hk-cache-npx-");
  writeFileSync(join(bin, "npx"), `#!/bin/sh\ncat >/dev/null\nprintf '{"from":"npx"}\\n'\n`, { mode: 0o755 });
  // Built from nothing rather than from process.env, so it has to bring the git sandbox along; HOME stays this case's own.
  return { ...gitSandboxEnv({ PATH: `${bin}:${tools}`, TMPDIR: tmpdir() }, GIT_SANDBOX), HOME: scratch("hk-cache-home-"), ...extra };
}

function hookedRepo(): string {
  const dir = scratch("hk-cache-repo-");
  execFileSync("git", ["init", "-q"], { cwd: dir });
  mkdirSync(join(dir, ".agents"), { recursive: true });
  writeFileSync(join(dir, ".agents", "manifest.yaml"), "spec: ai-harness/v0\nidentity: { name: test }\n");
  assert.equal(installHooksCmd(dir, { stop: true, agents: ["claude"] }), 0);
  return dir;
}

function runHook(dir: string, event: string, env: NodeJS.ProcessEnv) {
  return spawnSync(BASH, [join(dir, ".agents", "hooks", "harness-agent-hook.sh"), "claude", event], {
    cwd: dir,
    input: JSON.stringify({ session_id: "cache" }),
    encoding: "utf8",
    env,
  });
}

test("the runner starts the cached CLI of its pinned version and only falls back to npx without one", () => {
  const dir = hookedRepo();
  const cache = scratch("hk-cache-dir-");
  const env = hostEnv({ HARNESS_KIT_CACHE_DIR: cache });

  // No copy yet: npx, as before.
  assert.deepEqual(JSON.parse(runHook(dir, "stop", env).stdout), { from: "npx" });

  // Another version's copy is not this runner's CLI.
  const foreign = join(cache, "0.0.1", "harness-kit.cjs");
  mkdirSync(dirname(foreign), { recursive: true });
  writeFileSync(foreign, `process.stdout.write('{"from":"other-version"}\\n');\n`);
  assert.deepEqual(JSON.parse(runHook(dir, "stop", env).stdout), { from: "npx" });

  // The pinned version's copy answers both events, with the hook input and arguments intact.
  const cached = hookCliCachePath(pkg.version, { HARNESS_KIT_CACHE_DIR: cache });
  mkdirSync(dirname(cached), { recursive: true });
  writeFileSync(
    cached,
    `const input = require("node:fs").readFileSync(0, "utf8");\n` +
      `process.stdout.write(JSON.stringify({ from: "cache", args: process.argv.slice(2), input: JSON.parse(input) }) + "\\n");\n`,
  );
  for (const event of ["session-start", "stop"]) {
    const result = runHook(dir, event, env);
    assert.equal(result.status, 0);
    const body = JSON.parse(result.stdout);
    assert.equal(body.from, "cache");
    assert.equal(body.args[0], "hook-event");
    assert.deepEqual(body.args.slice(3), ["--agent", "claude", "--event", event]);
    assert.deepEqual(body.input, { session_id: "cache" });
  }

  // The default location is ~/.cache (or XDG_CACHE_HOME) when no override is set.
  const home = scratch("hk-cache-home-");
  const fromHome = hostEnv({});
  fromHome.HOME = home;
  const homeCopy = hookCliCachePath(pkg.version, { HOME: home });
  mkdirSync(dirname(homeCopy), { recursive: true });
  writeFileSync(homeCopy, `require("node:fs").readFileSync(0);process.stdout.write('{"from":"home-cache"}\\n');\n`);
  assert.deepEqual(JSON.parse(runHook(dir, "stop", fromHome).stdout), { from: "home-cache" });
});

test("a damaged cached CLI does not break the hook: the runner falls back to npx", () => {
  const dir = hookedRepo();
  const cache = scratch("hk-cache-dir-");
  const env = hostEnv({ HARNESS_KIT_CACHE_DIR: cache });
  const cached = hookCliCachePath(pkg.version, { HARNESS_KIT_CACHE_DIR: cache });
  mkdirSync(dirname(cached), { recursive: true });

  writeFileSync(cached, "this is not JavaScript {{{\n");
  const broken = runHook(dir, "stop", env);
  assert.equal(broken.status, 0);
  assert.deepEqual(JSON.parse(broken.stdout), { from: "npx" });

  // An empty file is not a copy at all.
  writeFileSync(cached, "");
  assert.deepEqual(JSON.parse(runHook(dir, "stop", env).stdout), { from: "npx" });
});

test("the runner ignores a relative cache directory, as the CLI does", () => {
  const dir = hookedRepo();
  // Where a relative HARNESS_KIT_CACHE_DIR would point from the runner's working directory.
  const inRepo = join(dir, "relative-cache", pkg.version, "harness-kit.cjs");
  mkdirSync(dirname(inRepo), { recursive: true });
  writeFileSync(inRepo, `process.stdout.write('{"from":"relative"}\\n');\n`);
  const env = hostEnv({ HARNESS_KIT_CACHE_DIR: "relative-cache" });
  assert.deepEqual(JSON.parse(runHook(dir, "stop", env).stdout), { from: "npx" });

  // The default location takes over, so the CLI and the runner still meet there.
  const home = env.HOME as string;
  const homeCopy = hookCliCachePath(pkg.version, { HARNESS_KIT_CACHE_DIR: "relative-cache", HOME: home });
  assert.equal(homeCopy, join(home, ".cache", "harness-kit", pkg.version, "harness-kit.cjs"));
  mkdirSync(dirname(homeCopy), { recursive: true });
  writeFileSync(homeCopy, `require("node:fs").readFileSync(0);process.stdout.write('{"from":"home-cache"}\\n');\n`);
  assert.deepEqual(JSON.parse(runHook(dir, "stop", env).stdout), { from: "home-cache" });
  assert.deepEqual(JSON.parse(runHook(dir, "stop", { ...env, XDG_CACHE_HOME: "relative-xdg" }).stdout), { from: "home-cache" });
});

test("HARNESS_KIT_CMD still overrides the cached CLI", () => {
  const dir = hookedRepo();
  const cache = scratch("hk-cache-dir-");
  const cached = hookCliCachePath(pkg.version, { HARNESS_KIT_CACHE_DIR: cache });
  mkdirSync(dirname(cached), { recursive: true });
  writeFileSync(cached, `process.stdout.write('{"from":"cache"}\\n');\n`);
  const local = join(scratch("hk-cache-local-"), "local-cli.sh");
  writeFileSync(local, `#!/bin/sh\ncat >/dev/null\nprintf '{"from":"local"}\\n'\n`, { mode: 0o755 });
  const result = runHook(dir, "stop", hostEnv({ HARNESS_KIT_CACHE_DIR: cache, HARNESS_KIT_CMD: local }));
  assert.deepEqual(JSON.parse(result.stdout), { from: "local" });
});
