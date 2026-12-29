import "./git-sandbox";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { GIT_SANDBOX, gitSandboxEnv } from "./git-sandbox";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const TEST_DIR = join(ROOT, "test");

function write(path: string, content: string, mode?: number): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, mode === undefined ? undefined : { mode });
}

/**
 * A host set up to break the tests: a template and a hooks path whose
 * pre-commit always fails, forced signing with a gpg that always fails, a
 * global ignore of every file, an unusual initial branch, and no usable
 * identity; in the system config, the global config (both locations) and the
 * environment.
 */
function hostileHost(): { env: NodeJS.ProcessEnv; branch: string; hooksPath: string } {
  const host = mkdtempSync(join(tmpdir(), "hk-hostile-host-"));
  const branch = "hostile-default-branch";
  const hooksPath = join(host, "hooks");
  const failing = "#!/bin/sh\necho 'hostile host hook ran' >&2\nexit 1\n";
  for (const dir of [join(host, "template", "hooks"), hooksPath])
    for (const hook of ["pre-commit", "commit-msg", "pre-push"]) write(join(dir, hook), failing, 0o755);
  write(join(host, "gpg"), "#!/bin/sh\necho 'hostile host gpg ran' >&2\nexit 1\n", 0o755);
  write(join(host, "ignore-everything"), "*\n");
  write(join(host, "xdg", "git", "ignore"), "*\n");
  const config = [
    "[core]",
    `\thooksPath = ${hooksPath}`,
    `\texcludesFile = ${join(host, "ignore-everything")}`,
    "[commit]",
    "\tgpgsign = true",
    "[gpg]",
    `\tprogram = ${join(host, "gpg")}`,
    "[init]",
    `\tdefaultBranch = ${branch}`,
    `\ttemplateDir = ${join(host, "template")}`,
    "[user]",
    "\tuseConfigOnly = true",
    "",
  ].join("\n");
  write(join(host, "system-gitconfig"), config);
  write(join(host, "home", ".gitconfig"), config);
  write(join(host, "xdg", "git", "config"), config);

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: join(host, "home"),
    XDG_CONFIG_HOME: join(host, "xdg"),
    GIT_CONFIG_SYSTEM: join(host, "system-gitconfig"),
    GIT_CONFIG_GLOBAL: join(host, "home", ".gitconfig"),
    GIT_TEMPLATE_DIR: join(host, "template"),
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "commit.gpgsign",
    GIT_CONFIG_VALUE_0: "true",
  };
  delete env.GIT_CONFIG_NOSYSTEM;
  delete env.GIT_ATTR_NOSYSTEM;
  return { env, branch, hooksPath };
}

/** What a plain `git init` + commit sees in `env`. */
function observe(env: NodeJS.ProcessEnv) {
  const dir = mkdtempSync(join(tmpdir(), "hk-sandbox-probe-"));
  const git = (...args: string[]) => spawnSync("git", args, { cwd: dir, env, encoding: "utf8" });
  assert.equal(git("init", "-q").status, 0);
  writeFileSync(join(dir, "note.txt"), "note\n");
  const untracked = git("status", "--porcelain", "--untracked-files=all").stdout.trim();
  git("add", "--force", "note.txt");
  return {
    branch: git("symbolic-ref", "--short", "HEAD").stdout.trim(),
    templateHooks: readdirSync(join(dir, ".git", "hooks")).sort(),
    hooksPath: git("config", "--get", "core.hooksPath").stdout.trim(),
    signing: git("config", "--get", "commit.gpgsign").stdout.trim(),
    untracked,
    committed: git("-c", "user.name=Harness Test", "-c", "user.email=harness@example.test", "commit", "-qm", "probe").status === 0,
  };
}

function summary(output: string, name: string): number {
  const match = new RegExp(`^# ${name} (\\d+)$`, "m").exec(output);
  return match ? Number(match[1]) : -1;
}

/** Run test files in a child test runner whose environment is `env`. */
function runTests(env: NodeJS.ProcessEnv, args: string[]): { status: number | null; output: string; pass: number; fail: number } {
  const childEnv = { ...env };
  // This file is itself run by a test runner; the child is a runner of its own, not one of its workers.
  delete childEnv.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, ["--import", "tsx", "--test", "--test-reporter=tap", ...args], {
    cwd: ROOT,
    env: childEnv,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const output = result.stdout + result.stderr;
  return { status: result.status, output, pass: summary(output, "pass"), fail: summary(output, "fail") };
}

test("every test file imports the git sandbox before anything else", () => {
  const files = readdirSync(TEST_DIR).filter((name) => name.endsWith(".test.ts"));
  assert.ok(files.includes("git-sandbox.test.ts") && files.length > 1, `unexpected test files in ${TEST_DIR}: ${files.join(", ")}`);
  for (const name of files) {
    const firstImport = readFileSync(join(TEST_DIR, name), "utf8")
      .split("\n")
      .find((line) => /^import\b/.test(line));
    assert.equal(
      firstImport,
      'import "./git-sandbox";',
      `${name}: make \`import "./git-sandbox";\` the first import, so its git calls and the processes it starts do not read the host's git setup`,
    );
  }
});

test("the test process runs on the sandbox's home, config and template", () => {
  assert.equal(process.env.HOME, GIT_SANDBOX.home);
  assert.equal(process.env.XDG_CONFIG_HOME, GIT_SANDBOX.xdgConfigHome);
  assert.equal(process.env.GIT_CONFIG_GLOBAL, GIT_SANDBOX.globalConfig);
  assert.equal(process.env.GIT_CONFIG_NOSYSTEM, "1");
  assert.equal(process.env.GIT_TEMPLATE_DIR, GIT_SANDBOX.templateDir);

  // No setting reaches git from outside a repository: system is off, global is the sandbox's empty file.
  const outside = mkdtempSync(join(tmpdir(), "hk-sandbox-outside-"));
  const listed = spawnSync("git", ["config", "--list"], { cwd: outside, encoding: "utf8" });
  assert.equal(listed.status, 0, listed.stderr);
  assert.equal(listed.stdout, "");

  // The template gives the two directories tests write into, and no hook.
  spawnSync("git", ["init", "-q"], { cwd: outside });
  assert.deepEqual(readdirSync(join(outside, ".git", "hooks")), []);
  assert.equal(existsSync(join(outside, ".git", "info")), true);
});

test("the sandbox environment drops every host git variable except where git's programs are", () => {
  const env = gitSandboxEnv(
    {
      PATH: "/bin",
      HOME: "/home/someone",
      XDG_CONFIG_HOME: "/home/someone/.config",
      GIT_EXEC_PATH: "/opt/git/libexec",
      GIT_DIR: "/elsewhere/.git",
      GIT_WORK_TREE: "/elsewhere",
      GIT_INDEX_FILE: "/elsewhere/.git/index.lock",
      GIT_CONFIG_SYSTEM: "/etc/custom-gitconfig",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "core.hooksPath",
      GIT_CONFIG_VALUE_0: "/elsewhere/hooks",
      GIT_CONFIG_PARAMETERS: "'commit.gpgsign=true'",
      GIT_AUTHOR_NAME: "Someone",
      GIT_COMMITTER_DATE: "2001-01-01T00:00:00Z",
      // Where a host says its real Codex home is: hooks tests must never reach it.
      CODEX_HOME: "/home/someone/.codex",
      ORCA_CODEX_HOME: "/home/someone/.orca/codex",
      ORCA_WORKTREE_ID: "w1",
    },
    GIT_SANDBOX,
  );
  assert.deepEqual(env, {
    PATH: "/bin",
    HOME: GIT_SANDBOX.home,
    XDG_CONFIG_HOME: GIT_SANDBOX.xdgConfigHome,
    GIT_EXEC_PATH: "/opt/git/libexec",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: GIT_SANDBOX.globalConfig,
    GIT_TEMPLATE_DIR: GIT_SANDBOX.templateDir,
  });
});

test("a hostile host breaks plain git, and the sandbox environment keeps it out", () => {
  const host = hostileHost();

  // The control: without the sandbox, every hostile setting takes effect.
  const exposed = observe(host.env);
  assert.deepEqual(exposed, {
    branch: host.branch,
    templateHooks: ["commit-msg", "pre-commit", "pre-push"],
    hooksPath: host.hooksPath,
    signing: "true",
    untracked: "",
    committed: false,
  });

  const sandboxed = observe(gitSandboxEnv(host.env, GIT_SANDBOX));
  assert.notEqual(sandboxed.branch, host.branch);
  assert.deepEqual(
    { ...sandboxed, branch: null },
    { branch: null, templateHooks: [], hooksPath: "", signing: "", untracked: "?? note.txt", committed: true },
  );
});

// The host-dependent cases this suite had: tests that write into .git/hooks or
// .git/info (missing when the host's template is empty), a global
// core.hooksPath, and every test that commits.
const WHOLE_FILES = ["test/git.test.ts", "test/install-hooks.test.ts"];
const NAMED_TESTS: [file: string, name: string][] = [
  // Writes .git/info/exclude, then drives the hook runner, which starts the CLI.
  ["test/hook-event.test.ts", "execute mode: SessionStart base + Stop runs checks without demanding a new session"],
  // CLI subprocesses that run git on a repository the test committed to.
  ["test/cli.test.ts", "the real CLI blocks an implicit manual no-change result"],
  ["test/cli.test.ts", "init starts a Go repository from Go commands, not the JS template"],
];

function hookRunEnv(host: { env: NodeJS.ProcessEnv }): NodeJS.ProcessEnv {
  // As when a git hook of some other repository runs the suite.
  const elsewhere = mkdtempSync(join(tmpdir(), "hk-hostile-elsewhere-"));
  return { ...host.env, GIT_DIR: join(elsewhere, ".git"), GIT_WORK_TREE: elsewhere, GIT_INDEX_FILE: join(elsewhere, ".git", "index") };
}

test("test files pass unchanged on a hostile host", () => {
  const run = runTests(hookRunEnv(hostileHost()), WHOLE_FILES);
  assert.equal(run.status, 0, run.output);
  assert.equal(run.fail, 0, run.output);
  // Far below what the two files hold, far above a run that selected nothing.
  assert.ok(run.pass >= 20, `expected the whole of ${WHOLE_FILES.join(" and ")} to run, got ${run.pass} passing tests\n${run.output}`);
});

test("the tests that depended on the host's template and config pass on a hostile host", () => {
  const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const files = [...new Set(NAMED_TESTS.map(([file]) => file))];
  const patterns = NAMED_TESTS.map(([, name]) => `--test-name-pattern=^${escape(name)}$`);
  const run = runTests(hookRunEnv(hostileHost()), [...patterns, ...files]);
  assert.equal(run.status, 0, run.output);
  assert.equal(run.fail, 0, run.output);
  // A renamed test would no longer be selected: keep NAMED_TESTS in step with the test names.
  assert.equal(run.pass, NAMED_TESTS.length, `expected exactly the ${NAMED_TESTS.length} named tests to run\n${run.output}`);
});
