import "./git-sandbox";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { ciCmd } from "../src/commands/ci";
import { deliverCmd } from "../src/commands/deliver";
import { installHooksCmd } from "../src/commands/install-hooks";
import { removeHooksCmd, type RemoveHooksOpts } from "../src/commands/remove-hooks";
import { type AgentTool } from "../src/commands/stop-hooks";
import { syncCmd } from "../src/commands/sync";
import { upgradeCmd } from "../src/commands/upgrade";
import { verifyCmd } from "../src/commands/verify";
import { GIT_SANDBOX } from "./git-sandbox";

// `install-hooks --remove` takes out what install-hooks put in and nothing
// else: the entries, keys and files of others stay byte for byte, a file that
// held only harness-kit's entries is deleted, and a second run finds nothing.
// Everything user-level happens in a temporary CODEX_HOME.

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const TSX = fileURLToPath(new URL("../node_modules/.bin/tsx", import.meta.url));
const RUNNER = ".agents/hooks/harness-agent-hook.sh";
const CONFIG: Record<AgentTool, string[]> = {
  claude: [".claude/settings.json"],
  cursor: [".cursor/hooks.json"],
  codex: [".codex/hooks.json", ".codex/config.toml"],
};
const AGENTS: AgentTool[] = ["claude", "cursor", "codex"];

function git(repo: string, args: string[]): string {
  return execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function commit(repo: string, message: string): string {
  git(repo, ["add", "."]);
  git(repo, ["-c", "user.name=Harness Test", "-c", "user.email=harness@example.test", "commit", "-qm", message]);
  return git(repo, ["rev-parse", "HEAD"]);
}

function write(repo: string, rel: string, content: string): void {
  mkdirSync(dirname(join(repo, rel)), { recursive: true });
  writeFileSync(join(repo, rel), content);
}

const read = (repo: string, rel: string) => readFileSync(join(repo, rel), "utf8");

function freshRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), "hk-remove-"));
  git(repo, ["init", "-q", "-b", "main"]);
  write(repo, ".agents/manifest.yaml", "spec: ai-harness/v0\nidentity: { name: remove, summary: remove fixture }\n");
  return repo;
}

function capture(fn: () => number): { code: number; output: string } {
  const lines: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => lines.push(args.map(String).join(" "));
  try {
    return { code: fn(), output: lines.join("\n") };
  } finally {
    console.log = original;
  }
}

const install = (repo: string, opts: Parameters<typeof installHooksCmd>[1]) => capture(() => installHooksCmd(repo, opts));
const remove = (repo: string, opts: RemoveHooksOpts = {}) => capture(() => removeHooksCmd(repo, opts));

function withCodexHome<T>(codexHome: string, run: () => T): T {
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = codexHome;
  try {
    return run();
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous;
  }
}

/** Every file below `root` except Git's own, by relative path: what a removal may and may not have changed. */
function tree(root: string): Record<string, string> {
  const files: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === ".git") continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(path);
        // An empty directory is a leftover too.
        if (!readdirSync(path).length) files[`${relative(root, path)}/`] = "";
      } else files[relative(root, path)] = readFileSync(path, "utf8");
    }
  };
  walk(root);
  return files;
}

/** The exact commands install-hooks writes for a client, read from a scratch installation. */
function managedCommands(agent: AgentTool): { sessionStart: string; stop: string } {
  const repo = freshRepo();
  assert.equal(install(repo, { stop: true, agents: [agent] }).code, 0);
  const hooks = JSON.parse(read(repo, CONFIG[agent][0]!)).hooks;
  if (agent === "cursor") return { sessionStart: hooks.sessionStart[0].command, stop: hooks.stop[0].command };
  return { sessionStart: hooks.SessionStart[0].hooks[0].command, stop: hooks.Stop[0].hooks[0].command };
}

const json = (value: unknown) => JSON.stringify(value, null, 2) + "\n";

// What somebody else keeps in each client's config, in the layout the client's own tools write.
const FOREIGN: Record<string, string> = {
  ".claude/settings.json": json({
    permissions: { allow: ["Bash(ls:*)"], deny: [] },
    hooks: {
      PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo before a tool" }] }],
      SessionStart: [{ hooks: [{ type: "command", command: "echo theirs at start", timeout: 5 }] }],
      Stop: [{ matcher: "", hooks: [{ type: "command", command: "echo \"theirs\" at stop" }] }],
    },
    env: { EDITOR: "vi" },
  }),
  ".cursor/hooks.json": json({
    version: 1,
    hooks: {
      beforeShellExecution: [{ command: "./scripts/audit.sh" }],
      sessionStart: [{ command: "echo theirs at start" }],
      stop: [{ command: "echo theirs at stop", loop_limit: 2 }],
    },
  }),
  ".codex/hooks.json": json({
    hooks: {
      SessionStart: [{ hooks: [{ type: "command", command: "echo theirs at start" }] }],
      Stop: [{ hooks: [{ type: "command", command: "echo theirs at stop" }] }],
    },
  }),
  ".codex/config.toml": 'model = "some-model"\n\n[features]\nweb_search = true\n\n[mcp_servers.docs]\ncommand = "docs-server"\n',
};

for (const agent of AGENTS) {
  test(`${agent}: a config that holds only harness-kit's entries is deleted, and the repository is as it was before the install`, () => {
    const repo = freshRepo();
    const before = tree(repo);
    assert.equal(install(repo, { stop: true, agents: [agent] }).code, 0);
    for (const rel of [...CONFIG[agent], RUNNER]) assert.equal(existsSync(join(repo, rel)), true, rel);

    const removed = remove(repo, { stop: true });
    assert.equal(removed.code, 0, removed.output);
    for (const rel of [...CONFIG[agent], RUNNER]) {
      assert.equal(existsSync(join(repo, rel)), false, rel);
      assert.match(removed.output, new RegExp(`^  OK   removed  ${rel.replace(/[.]/g, "\\.")}: .*`, "m"), removed.output);
    }
    assert.match(removed.output, /nothing else was in the file, so it is deleted/);
    // No empty .claude / .cursor / .codex / .agents/hooks directory is left behind either.
    assert.deepEqual(tree(repo), before);
    // The other clients were never installed, and the report says so instead of staying silent.
    for (const other of AGENTS.filter((candidate) => candidate !== agent))
      assert.match(removed.output, new RegExp(`^       absent   ${CONFIG[other][0]!.replace(/[.]/g, "\\.")}: `, "m"), removed.output);
    assert.match(removed.output, new RegExp(`removed ${CONFIG[agent].length + 1} item\\(s\\)`));
  });

  test(`${agent}: next to other people's entries, only harness-kit's go and every other byte stays`, () => {
    const repo = freshRepo();
    for (const rel of CONFIG[agent]) write(repo, rel, FOREIGN[rel]!);
    const before = tree(repo);
    assert.equal(install(repo, { stop: true, agents: [agent] }).code, 0);
    for (const rel of CONFIG[agent]) assert.notEqual(read(repo, rel), FOREIGN[rel], `${rel}: install added harness-kit's entries`);

    const installed = tree(repo);
    const removed = remove(repo, { stop: true, agents: [agent] });
    assert.equal(removed.code, 0, removed.output);
    assert.equal(read(repo, CONFIG[agent][0]!), FOREIGN[CONFIG[agent][0]!], `${CONFIG[agent][0]} is byte for byte what it was before the install`);
    assert.match(removed.output, new RegExp(`^  OK   removed  ${CONFIG[agent][0]!.replace(/[.]/g, "\\.")}: harness-kit's 2 .* hook entries; .* left byte for byte$`, "m"), removed.output);
    if (agent !== "codex") {
      assert.deepEqual(tree(repo), before);
      return;
    }
    // Codex needs `[features] hooks = true` for any project hook. Somebody's hooks are still
    // there, so the flag harness-kit turned on stays on, and the report says why.
    assert.equal(read(repo, ".codex/config.toml"), installed[".codex/config.toml"]);
    assert.match(removed.output, /^       kept     \.codex\/config\.toml: `\[features\] hooks = true`: other Codex hooks in \.codex\/hooks\.json still need it$/m);
    // Once no Codex hook is left, a second --remove takes the flag out and the config is what it was.
    writeFileSync(join(repo, ".codex/hooks.json"), "{}\n");
    const flag = remove(repo, { stop: true, agents: [agent] });
    assert.equal(flag.code, 0, flag.output);
    assert.equal(read(repo, ".codex/config.toml"), FOREIGN[".codex/config.toml"]);
    assert.match(flag.output, /^  OK   removed  \.codex\/config\.toml: the `\[features\] hooks = true` harness-kit added; the rest left byte for byte$/m);
    assert.equal(read(repo, ".codex/hooks.json"), "{}\n");
  });

  test(`${agent}: a repository that never had harness-kit's hooks is not touched, with or without a config of its own`, () => {
    const repo = freshRepo();
    const empty = remove(repo, { stop: true, agents: [agent] });
    assert.equal(empty.code, 0, empty.output);
    assert.match(empty.output, /nothing to remove: no harness-kit hooks of the selected kind are installed here/);
    assert.match(empty.output, new RegExp(`^       absent   ${CONFIG[agent][0]!.replace(/[.]/g, "\\.")}: no .* hook config$`, "m"));
    assert.match(empty.output, /^       absent   \.agents\/hooks\/harness-agent-hook\.sh: no hook runner$/m);

    // Somebody's own config, formatted their way.
    const theirs = FOREIGN[CONFIG[agent][0]!]!.replace(/^ {2}/gm, "\t");
    write(repo, CONFIG[agent][0]!, theirs);
    const before = statSync(join(repo, CONFIG[agent][0]!));
    const untouched = remove(repo, { stop: true, agents: [agent] });
    assert.equal(untouched.code, 0, untouched.output);
    assert.equal(read(repo, CONFIG[agent][0]!), theirs);
    const after = statSync(join(repo, CONFIG[agent][0]!));
    assert.deepEqual([after.ino, after.mtimeMs], [before.ino, before.mtimeMs], "the file was not rewritten");
    assert.match(untouched.output, new RegExp(`^       absent   ${CONFIG[agent][0]!.replace(/[.]/g, "\\.")}: no harness-kit entries \\(.* of others, untouched\\)$`, "m"), untouched.output);
    assert.match(untouched.output, /nothing to remove/);
  });
}

test("entries in a hand-formatted file, in older shapes and inside somebody else's group are found; the rest keeps its formatting", () => {
  const { sessionStart, stop } = managedCommands("claude");
  const legacyStop =
    'bash "$(git rev-parse --show-toplevel)/.agents/hooks/harness-agent-hook.sh" claude stop || ' +
    `printf '%s\\n' '{"decision":"block","reason":"harness-kit hook runner is missing or failed; run harness-kit run-checks and harness-kit verify manually"}'`;
  const localOverride = `HARNESS_KIT_CMD=./bin/harness ${sessionStart}`;
  const q = (value: string) => JSON.stringify(value);
  const repo = freshRepo();
  write(
    repo,
    ".claude/settings.json",
    [
      "{",
      '\t"model"  :  "x",',
      '\t"hooks": {',
      `\t\t"SessionStart": [ { "hooks": [ {"type":"command","command":${q(localOverride)},"timeout":600} ] } ],`,
      '\t\t"Stop": [',
      `\t\t\t{ "matcher": "", "hooks": [ { "type": "command",   "command": "echo theirs" }, {"type": "command", "command": ${q(legacyStop)}} ] },`,
      `\t\t\t{"hooks":[{"type":"command","command":${q(stop)},"timeout":600}]}`,
      "\t\t]",
      "\t}",
      "}",
      "",
    ].join("\n"),
  );
  const removed = remove(repo, { stop: true, agents: ["claude"] });
  assert.equal(removed.code, 0, removed.output);
  assert.equal(
    read(repo, ".claude/settings.json"),
    ["{", '\t"model"  :  "x",', '\t"hooks": {', '\t\t"Stop": [', '\t\t\t{ "matcher": "", "hooks": [ { "type": "command",   "command": "echo theirs" } ] }', "\t\t]", "\t}", "}", ""].join("\n"),
  );
  assert.match(removed.output, /harness-kit's 3 Claude Code hook entries; 1 other hook\(s\) and the key\(s\) model left byte for byte/);

  // Cursor: the entry 0.7.1 wrote, next to somebody's own, in one line.
  const cursorLegacy =
    'bash "$(git rev-parse --show-toplevel)/.agents/hooks/harness-agent-hook.sh" cursor stop || ' +
    `printf '%s\\n' '{"followup_message":"harness-kit hook runner is missing or failed; run harness-kit run-checks and harness-kit verify manually"}'`;
  write(repo, ".cursor/hooks.json", `{"version":1,"hooks":{"stop":[{"command":"echo theirs"},{"command":${q(cursorLegacy)},"timeout":600,"loop_limit":8}]}}`);
  const cursor = remove(repo, { stop: true, agents: ["cursor"] });
  assert.equal(cursor.code, 0, cursor.output);
  assert.equal(read(repo, ".cursor/hooks.json"), '{"version":1,"hooks":{"stop":[{"command":"echo theirs"}]}}');
});

test("a config that cannot be read as the client reads it is never edited: an error when it names the runner, left alone otherwise", () => {
  const repo = freshRepo();
  write(repo, ".claude/settings.json", `{ "hooks": { "Stop": [ // a comment\n "${RUNNER}" ] } }\n`);
  write(repo, ".cursor/hooks.json", "{ not json at all\n");
  const before = tree(repo);
  const removed = remove(repo, { stop: true, agents: ["claude", "cursor"] });
  assert.equal(removed.code, 1, removed.output);
  assert.deepEqual(tree(repo), before);
  assert.match(removed.output, /^  ERR  not removed  \.claude\/settings\.json: not a JSON object with a `hooks` object, yet it mentions the harness-kit runner/m);
  assert.match(removed.output, /^       kept     \.cursor\/hooks\.json: not a JSON object with a `hooks` object; left untouched$/m);
  assert.match(removed.output, /1 item\(s\) of harness-kit's could not be removed/);
});

// JSON.parse keeps only the last of two members with one name. Read that way, each of these
// files holds "nothing but harness-kit's entries", while somebody's hook sits in the other member.
const FOREIGN_GROUP = '{ "hooks": [ { "type": "command", "command": "echo foreign" } ] }';

test("claude: a settings file with two members of one name is not edited; with harness-kit's entry in it that is exit 1", () => {
  const scratch = freshRepo();
  assert.equal(install(scratch, { stop: true, agents: ["claude"] }).code, 0);
  const installed = read(scratch, ".claude/settings.json");
  assert.ok(installed.startsWith('{\n  "hooks": {\n    "SessionStart": ['), installed);
  const twoStops = installed.replace('  "hooks": {\n', `  "hooks": {\n    "Stop": [ ${FOREIGN_GROUP} ],\n`);
  const shapes: Array<[what: string, text: string, where: RegExp]> = [
    ["two top-level hooks, the first one somebody's", installed.replace("{\n", `{\n  "hooks": { "Stop": [ ${FOREIGN_GROUP} ] },\n`), /two members are named "hooks" at the top level/],
    ["two Stop lists in hooks, the first one somebody's", twoStops, /two members are named "Stop" in hooks/],
    ["the same next to a permissions key", twoStops.replace("{\n", '{\n  "permissions": { "allow": ["Bash(ls:*)"] },\n'), /two members are named "Stop" in hooks/],
  ];
  for (const [what, text, where] of shapes) {
    // The trap: parsed, somebody's hook is not there at all.
    assert.equal(JSON.stringify(JSON.parse(text)).includes("echo foreign"), false, what);
    const repo = freshRepo();
    assert.equal(install(repo, { stop: true, agents: ["claude"] }).code, 0);
    write(repo, ".claude/settings.json", text);
    const before = tree(repo);
    const removed = remove(repo, { stop: true, agents: ["claude"] });
    assert.equal(removed.code, 1, `${what}\n${removed.output}`);
    assert.equal(read(repo, ".claude/settings.json"), text, `${what}: the file is byte for byte what it was`);
    assert.deepEqual(tree(repo), before, what);
    assert.match(removed.output, /^  ERR  not removed  \.claude\/settings\.json: .*and JSON readers keep only one of them, yet it mentions the harness-kit runner; the file was not changed: fix it or take the entry out by hand$/m, what);
    assert.match(removed.output, where, what);
    // The runner its entry calls stays too.
    assert.match(removed.output, /^       kept     \.agents\/hooks\/harness-agent-hook\.sh: still called by \.claude\/settings\.json$/m, what);
    assert.doesNotMatch(removed.output, /^  OK   removed  /m, what);
  }
});

test("cursor and unrelated positions: any two members of one name refuse the file; without harness-kit's entry it is simply left alone", () => {
  // Cursor: two stop lists, the first one somebody's.
  const cursor = freshRepo();
  assert.equal(install(cursor, { stop: true, agents: ["cursor"] }).code, 0);
  const twoStops = read(cursor, ".cursor/hooks.json").replace('  "hooks": {\n', '  "hooks": {\n    "stop": [ { "command": "echo foreign" } ],\n');
  assert.equal(JSON.stringify(JSON.parse(twoStops)).includes("echo foreign"), false);
  write(cursor, ".cursor/hooks.json", twoStops);
  const cursorBefore = tree(cursor);
  const refused = remove(cursor, { stop: true, agents: ["cursor"] });
  assert.equal(refused.code, 1, refused.output);
  assert.deepEqual(tree(cursor), cursorBefore);
  assert.match(refused.output, /^  ERR  not removed  \.cursor\/hooks\.json: two members are named "stop" in hooks, and JSON readers keep only one of them, yet it mentions the harness-kit runner/m);

  // The duplicate is nowhere near the hooks. The file still means different things to different readers, so it is not edited.
  const unrelated = freshRepo();
  assert.equal(install(unrelated, { stop: true, agents: ["claude"] }).code, 0);
  const doubled = read(unrelated, ".claude/settings.json").replace("{\n", '{\n  "permissions": { "allow": ["Bash(ls:*)"], "allow": ["Bash(cat:*)"] },\n');
  write(unrelated, ".claude/settings.json", doubled);
  const unrelatedBefore = tree(unrelated);
  const elsewhere = remove(unrelated, { stop: true, agents: ["claude"] });
  assert.equal(elsewhere.code, 1, elsewhere.output);
  assert.deepEqual(tree(unrelated), unrelatedBefore);
  assert.match(elsewhere.output, /^  ERR  not removed  \.claude\/settings\.json: two members are named "allow" in permissions, and JSON readers keep only one of them, yet it mentions the harness-kit runner/m);

  // The same file without any entry of harness-kit's: nothing to remove, nothing touched, exit 0.
  const never = freshRepo();
  const theirs = '{\n  "permissions": { "allow": ["Bash(ls:*)"], "allow": ["Bash(cat:*)"] },\n  "hooks": { "Stop": [ { "hooks": [ { "type": "command", "command": "echo foreign" } ] } ] }\n}\n';
  write(never, ".claude/settings.json", theirs);
  const left = remove(never, { stop: true, agents: ["claude"] });
  assert.equal(left.code, 0, left.output);
  assert.equal(read(never, ".claude/settings.json"), theirs);
  assert.match(left.output, /^       kept     \.claude\/settings\.json: two members are named "allow" in permissions, and JSON readers keep only one of them; left untouched$/m);
});

test("a runner path written with escaped slashes is still the runner: refused with a duplicate, removed without one", () => {
  // Some serializers write "/" as "\/". To a JSON reader that is the same command.
  const scratch = freshRepo();
  assert.equal(install(scratch, { stop: true, agents: ["claude"] }).code, 0);
  const escaped = read(scratch, ".claude/settings.json").replaceAll("/", "\\/");
  assert.ok(escaped.includes(RUNNER.replaceAll("/", "\\/")) && !escaped.includes(RUNNER), escaped);
  assert.deepEqual(JSON.parse(escaped), JSON.parse(read(scratch, ".claude/settings.json")));

  const doubled = freshRepo();
  assert.equal(install(doubled, { stop: true, agents: ["claude"] }).code, 0);
  const text = escaped.replace('  "hooks": {\n', `  "hooks": {\n    "Stop": [ ${FOREIGN_GROUP} ],\n`);
  write(doubled, ".claude/settings.json", text);
  const before = tree(doubled);
  const refused = remove(doubled, { stop: true, agents: ["claude"] });
  assert.equal(refused.code, 1, refused.output);
  assert.deepEqual(tree(doubled), before);
  assert.match(refused.output, /^  ERR  not removed  \.claude\/settings\.json: two members are named "Stop" in hooks, .*yet it mentions the harness-kit runner/m);
  // The runner its entry calls is not deleted from under it.
  assert.match(refused.output, /^       kept     \.agents\/hooks\/harness-agent-hook\.sh: still called by \.claude\/settings\.json$/m);
  assert.equal(existsSync(join(doubled, RUNNER)), true);

  // Without the duplicate the same spelling is read as the client reads it, and the entries go.
  const plain = freshRepo();
  assert.equal(install(plain, { stop: true, agents: ["claude"] }).code, 0);
  write(plain, ".claude/settings.json", escaped);
  const removed = remove(plain, { stop: true, agents: ["claude"] });
  assert.equal(removed.code, 0, removed.output);
  assert.equal(existsSync(join(plain, ".claude/settings.json")), false);
  assert.equal(existsSync(join(plain, RUNNER)), false);
});

test("codex: when .codex/hooks.json is refused, config.toml stays and says that is why", () => {
  const repo = freshRepo();
  assert.equal(install(repo, { stop: true, agents: ["codex"] }).code, 0);
  const config = read(repo, ".codex/config.toml");
  // Somebody's hooks only, with two members of one name: nothing of harness-kit's is in the file.
  const theirs = `{\n  "hooks": { "Stop": [ ${FOREIGN_GROUP} ], "Stop": [ ${FOREIGN_GROUP} ] }\n}\n`;
  write(repo, ".codex/hooks.json", theirs);
  const removed = remove(repo, { stop: true, agents: ["codex"] });
  assert.equal(removed.code, 0, removed.output);
  assert.equal(read(repo, ".codex/hooks.json"), theirs);
  assert.equal(read(repo, ".codex/config.toml"), config);
  assert.match(removed.output, /^       kept     \.codex\/hooks\.json: two members are named "Stop" in hooks, and JSON readers keep only one of them; left untouched$/m);
  assert.match(
    removed.output,
    /^       kept     \.codex\/config\.toml: `\[features\] hooks = true`: \.codex\/hooks\.json was left untouched \(two members are named "Stop" in hooks, and JSON readers keep only one of them\), so whether Codex still needs it cannot be told$/m,
  );
});

test("the user-level hooks.json with two members of one name is not edited, and the dispatcher it may still call stays", () => {
  const { a, codexHome } = codexFixture(null);
  withCodexHome(codexHome, () => {
    assert.equal(install(a, { stop: true, agents: ["codex"], allowUserDispatcher: true }).code, 0);
    const doubled = read(codexHome, "hooks.json").replace("{\n", `{\n  "hooks": { "Stop": [ ${FOREIGN_GROUP} ] },\n`);
    assert.equal(JSON.stringify(JSON.parse(doubled)).includes("echo foreign"), false);
    writeFileSync(join(codexHome, "hooks.json"), doubled);
    const before = tree(codexHome);

    // Without the flag the user directory is not written to anyway; this worktree is unregistered.
    const plain = remove(a, { stop: true, agents: ["codex"] });
    assert.equal(plain.code, 0, plain.output);
    assert.deepEqual(tree(codexHome), before);

    // Asked to remove it: the file cannot be edited safely, so that request fails and nothing changes.
    const asked = remove(a, { stop: true, agents: ["codex"], allowUserDispatcher: true });
    assert.equal(asked.code, 1, asked.output);
    assert.deepEqual(tree(codexHome), before);
    assert.match(asked.output, new RegExp(`^  ERR  not removed  ${join(codexHome, "hooks.json").replace(/[.]/g, "\\.")}: two members are named "hooks" at the top level, and JSON readers keep only one of them, yet it names the harness-kit dispatcher; the file was not changed`, "m"));
    assert.match(asked.output, new RegExp(`^       kept     ${join(codexHome, DISPATCHER).replace(/[.]/g, "\\.")}: .*still has an entry that names it`, "m"));
    // Nothing was taken out, so nothing is said about other repositories losing their hooks.
    assert.doesNotMatch(asked.output, /no longer run harness-kit hooks/);
  });
});

test("a config behind a symlink is never written through: kept when it holds nothing of harness-kit's, an error when it does", () => {
  const repo = freshRepo();
  const elsewhere = mkdtempSync(join(tmpdir(), "hk-remove-dotfiles-"));
  writeFileSync(join(elsewhere, "cursor-hooks.json"), FOREIGN[".cursor/hooks.json"]!);
  mkdirSync(join(repo, ".cursor"));
  symlinkSync(join(elsewhere, "cursor-hooks.json"), join(repo, ".cursor/hooks.json"));
  const kept = remove(repo, { stop: true, agents: ["cursor"] });
  assert.equal(kept.code, 0, kept.output);
  assert.match(kept.output, /^       kept     \.cursor\/hooks\.json: .*unsafe symlink.*; install-hooks never writes there, left untouched$/m);
  assert.equal(readFileSync(join(elsewhere, "cursor-hooks.json"), "utf8"), FOREIGN[".cursor/hooks.json"]);

  // Somebody moved an installed config away and linked it back: the entry is still live, and removal says it could not do it.
  const { stop } = managedCommands("cursor");
  const linked = json({ version: 1, hooks: { stop: [{ command: stop }] } });
  writeFileSync(join(elsewhere, "cursor-hooks.json"), linked);
  const failed = remove(repo, { stop: true, agents: ["cursor"] });
  assert.equal(failed.code, 1, failed.output);
  assert.match(failed.output, /^  ERR  not removed  \.cursor\/hooks\.json: .*unsafe symlink.*; it mentions the harness-kit runner, so take that entry out by hand$/m);
  assert.equal(readFileSync(join(elsewhere, "cursor-hooks.json"), "utf8"), linked);
  assert.equal(lstatSync(join(repo, ".cursor/hooks.json")).isSymbolicLink(), true);
});

test("the runner goes only when it is harness-kit's own and nothing calls it any more", () => {
  const repo = freshRepo();
  assert.equal(install(repo, { stop: true, agents: ["claude", "cursor"] }).code, 0);
  const cursorConfig = read(repo, ".cursor/hooks.json");
  const runner = read(repo, RUNNER);

  // One client removed, the other still installed: its config and the runner stay.
  const first = remove(repo, { stop: true, agents: ["claude"] });
  assert.equal(first.code, 0, first.output);
  assert.equal(existsSync(join(repo, ".claude/settings.json")), false);
  assert.equal(read(repo, ".cursor/hooks.json"), cursorConfig);
  assert.equal(read(repo, RUNNER), runner);
  assert.match(first.output, /^       kept     \.agents\/hooks\/harness-agent-hook\.sh: still called by \.cursor\/hooks\.json$/m);

  // A hook somebody wrote by hand that calls the runner keeps it too.
  write(repo, ".claude/settings.local.json", json({ hooks: { Stop: [{ hooks: [{ type: "command", command: `bash ${RUNNER} claude stop || true` }] }] } }));
  const second = remove(repo, { stop: true, agents: ["cursor"] });
  assert.equal(second.code, 0, second.output);
  assert.equal(existsSync(join(repo, ".cursor/hooks.json")), false);
  assert.equal(read(repo, RUNNER), runner);
  assert.match(second.output, /kept     \.agents\/hooks\/harness-agent-hook\.sh: still called by \.claude\/settings\.local\.json/);

  writeFileSync(join(repo, ".claude/settings.local.json"), "{}\n");
  const third = remove(repo, { stop: true });
  assert.equal(third.code, 0, third.output);
  assert.equal(existsSync(join(repo, RUNNER)), false);
  assert.equal(existsSync(join(repo, ".agents/hooks")), false);
  assert.equal(read(repo, ".claude/settings.local.json"), "{}\n", "not a file install-hooks writes: left alone");

  // A file at the runner's path that is not harness-kit's is somebody else's.
  write(repo, RUNNER, "#!/bin/sh\necho mine\n");
  const foreign = remove(repo, { stop: true });
  assert.equal(foreign.code, 0);
  assert.equal(read(repo, RUNNER), "#!/bin/sh\necho mine\n");
  assert.match(foreign.output, /^       kept     \.agents\/hooks\/harness-agent-hook\.sh: not written by harness-kit$/m);
});

test("native Git hooks: harness-kit's are removed, somebody else's stay, and --git / --stop select the kind", () => {
  const repo = freshRepo();
  const hooks = join(repo, ".git", "hooks");
  assert.equal(install(repo, { git: true, stop: true, agents: ["claude"] }).code, 0);
  for (const name of ["pre-commit", "pre-push"]) assert.match(read(hooks, name), /harness-kit-managed-hook/);
  writeFileSync(join(hooks, "commit-msg"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });

  // --stop leaves the Git hooks, --git leaves the session hooks.
  const preCommit = read(hooks, "pre-commit");
  const onlyStop = remove(repo, { stop: true });
  assert.equal(onlyStop.code, 0, onlyStop.output);
  assert.equal(read(hooks, "pre-commit"), preCommit);
  assert.doesNotMatch(onlyStop.output, /Native Git hooks/);
  assert.equal(install(repo, { stop: true, agents: ["claude"] }).code, 0);
  const onlyGit = remove(repo, { git: true });
  assert.equal(onlyGit.code, 0, onlyGit.output);
  assert.deepEqual(readdirSync(hooks).sort(), ["commit-msg"]);
  assert.equal(existsSync(join(repo, ".claude/settings.json")), true);
  assert.doesNotMatch(onlyGit.output, /Session hooks/);
  assert.match(onlyGit.output, new RegExp(`^  OK   removed  ${join(hooks, "pre-commit").replace(/[.]/g, "\\.")}: harness-kit's pre-commit hook$`, "m"));

  // A hook that is not harness-kit's is kept, byte for byte, and named.
  writeFileSync(join(hooks, "pre-push"), "#!/bin/sh\necho theirs\n", { mode: 0o755 });
  assert.equal(capture(() => installHooksCmd(repo, { git: true })).code, 1, "install refuses next to a foreign hook");
  writeFileSync(join(hooks, "pre-commit"), preCommit, { mode: 0o755 });

  // Neither selector: both kinds.
  const both = remove(repo);
  assert.equal(both.code, 0, both.output);
  assert.equal(existsSync(join(hooks, "pre-commit")), false);
  assert.equal(read(hooks, "pre-push"), "#!/bin/sh\necho theirs\n");
  assert.equal(read(hooks, "commit-msg"), "#!/bin/sh\nexit 0\n");
  assert.equal(existsSync(join(repo, ".claude/settings.json")), false);
  assert.match(both.output, /^Session hooks \(Claude Code, Cursor, Codex\):$/m);
  assert.match(both.output, /^Native Git hooks:$/m);
  assert.match(both.output, new RegExp(`^       kept     ${join(hooks, "pre-push").replace(/[.]/g, "\\.")}: not written by harness-kit$`, "m"));
});

test("native Git hooks shared with linked worktrees are removed only with the same acknowledgement installing them takes", () => {
  const main = freshRepo();
  commit(main, "initial");
  const linked = join(mkdtempSync(join(tmpdir(), "hk-remove-linked-")), "linked");
  git(main, ["worktree", "add", "-q", "-b", "linked", linked, "HEAD"]);
  const hooks = join(main, ".git", "hooks");
  assert.equal(install(main, { git: true, allowSharedGitHooks: true }).code, 0);

  const refused = remove(linked, { git: true });
  assert.equal(refused.code, 1, refused.output);
  assert.deepEqual(readdirSync(hooks).sort(), ["pre-commit", "pre-push"]);
  assert.match(refused.output, /^  ERR  not removed  .*pre-commit: 2 worktrees share this hooks directory \(.*\); removing it changes all of them\. Pass --allow-shared-git-hooks to do that$/m);

  const allowed = remove(linked, { git: true, allowSharedGitHooks: true });
  assert.equal(allowed.code, 0, allowed.output);
  assert.deepEqual(readdirSync(hooks), []);
  assert.match(allowed.output, /harness-kit's pre-push hook \(for all 2 worktrees\)/);
  // Nothing of harness-kit's left: no acknowledgement is needed to find that out.
  assert.equal(remove(main, { git: true }).code, 0);
});

test("a hooks directory that is a link to a place outside the repository counts as shared when removing", () => {
  const repo = freshRepo();
  assert.equal(install(repo, { git: true }).code, 0);
  // The hooks directory lives elsewhere and is linked in, as a team-wide or machine-wide hooks directory would be.
  const shared = realpathSync(mkdtempSync(join(tmpdir(), "hk-remove-shared-hooks-")));
  for (const name of ["pre-commit", "pre-push"]) renameSync(join(repo, ".git", "hooks", name), join(shared, name));
  writeFileSync(join(shared, "commit-msg"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  assert.deepEqual(readdirSync(join(repo, ".git", "hooks")), []);
  execFileSync("rmdir", [join(repo, ".git", "hooks")]);
  symlinkSync(shared, join(repo, ".git", "hooks"));
  const before = tree(shared);

  // git lists one worktree, so the worktree count says nothing; where the directory really is does.
  const refused = remove(repo, { git: true });
  assert.equal(refused.code, 1, refused.output);
  assert.deepEqual(tree(shared), before);
  assert.match(
    refused.output,
    new RegExp(`^  ERR  not removed  .*pre-commit: this hooks directory is a link to ${shared}, outside the repository's Git directory, so other repositories may share it; removing it changes all of them\\. Pass --allow-shared-git-hooks to do that$`, "m"),
  );

  const allowed = remove(repo, { git: true, allowSharedGitHooks: true });
  assert.equal(allowed.code, 0, allowed.output);
  assert.deepEqual(Object.keys(tree(shared)), ["commit-msg"], "only the marked hooks went; somebody's commit-msg is still there");
  assert.match(allowed.output, new RegExp(`harness-kit's pre-push hook \\(in the shared directory ${shared}\\)`));

  // A link that stays inside the repository's own Git directory is not shared.
  const inside = freshRepo();
  assert.equal(install(inside, { git: true }).code, 0);
  renameSync(join(inside, ".git", "hooks"), join(inside, ".git", "hooks-real"));
  symlinkSync("hooks-real", join(inside, ".git", "hooks"));
  const own = remove(inside, { git: true });
  assert.equal(own.code, 0, own.output);
  assert.deepEqual(readdirSync(join(inside, ".git", "hooks-real")), []);
});

test("--remove --agents without --stop is refused: bare --remove would take the native Git hooks out as well", () => {
  const repo = freshRepo();
  const run = (...args: string[]) => spawnSync(TSX, [CLI, "install-hooks", "--repo", repo, ...args], { encoding: "utf8" });
  assert.equal(run("--git").status, 0);
  assert.equal(run("--stop", "--agents", "claude").status, 0);
  const before = tree(repo);
  const hooks = readdirSync(join(repo, ".git", "hooks")).sort();
  assert.deepEqual(hooks, ["pre-commit", "pre-push"]);

  const refused = run("--remove", "--agents", "claude");
  assert.equal(refused.status, 1);
  assert.equal(refused.stdout, "");
  assert.equal(
    refused.stderr,
    "  ERR  --agents selects the clients of --stop: add --stop to remove only their session hooks (--remove without --stop also removes native Git hooks). Nothing was removed\n",
  );
  assert.deepEqual(tree(repo), before);
  assert.deepEqual(readdirSync(join(repo, ".git", "hooks")).sort(), hooks);
  // The same with --git: --agents still has nothing to select there.
  assert.equal(run("--remove", "--git", "--agents", "claude").status, 1);
  assert.deepEqual(readdirSync(join(repo, ".git", "hooks")).sort(), hooks);

  // With --stop it does what was meant: that client's session hooks, and the Git hooks stay.
  const meant = run("--remove", "--stop", "--agents", "claude");
  assert.equal(meant.status, 0, meant.stdout + meant.stderr);
  assert.equal(existsSync(join(repo, ".claude")), false);
  assert.deepEqual(readdirSync(join(repo, ".git", "hooks")).sort(), hooks);

  // Installing is as it was: --agents without --stop installs native Git hooks and no client config.
  const installOnly = run("--agents", "claude", "--force");
  assert.equal(installOnly.status, 0, installOnly.stdout + installOnly.stderr);
  assert.equal(existsSync(join(repo, ".claude")), false);
});

/** A repository with two linked worktrees and a temporary CODEX_HOME that already holds somebody's hooks. */
function codexFixture(foreignUserHooks: string | null): { main: string; a: string; b: string; codexHome: string } {
  const main = freshRepo();
  commit(main, "initial");
  const parent = mkdtempSync(join(tmpdir(), "hk-remove-codex-"));
  const [a, b] = ["a", "b"].map((name) => {
    const dir = join(parent, name);
    git(main, ["worktree", "add", "-q", "-b", `codex-${name}`, dir, "HEAD"]);
    return dir;
  }) as [string, string];
  const codexHome = mkdtempSync(join(tmpdir(), "hk-remove-codex-home-"));
  if (foreignUserHooks !== null) writeFileSync(join(codexHome, "hooks.json"), foreignUserHooks, { mode: 0o600 });
  return { main, a, b, codexHome };
}

const registration = (repo: string) => join(git(repo, ["rev-parse", "--absolute-git-dir"]), "harness-kit", "codex-linked-dispatch-v1.json");
const DISPATCHER = join("harness-kit", "codex-linked-dispatch-v1.cjs");
const USER_FOREIGN = json({
  hooks: {
    SessionStart: [{ hooks: [{ type: "command", command: "echo user-level theirs" }] }],
    Notification: [{ hooks: [{ type: "command", command: "notify-send done" }] }],
  },
  theme: "dark",
});

test("Codex linked worktrees: --remove unregisters this worktree and leaves CODEX_HOME alone unless it is allowed in", () => {
  const { a, b, codexHome } = codexFixture(USER_FOREIGN);
  withCodexHome(codexHome, () => {
    for (const worktree of [a, b]) assert.equal(install(worktree, { stop: true, agents: ["codex"], allowUserDispatcher: true }).code, 0);
    const userBefore = tree(codexHome);
    assert.ok(userBefore[DISPATCHER]?.includes("harness-kit-managed-codex-linked-dispatch-v1"));
    assert.notEqual(userBefore["hooks.json"], USER_FOREIGN);

    // Default: the project files and this worktree's registration go; the user directory is not written to.
    const plain = remove(a, { stop: true, agents: ["codex"] });
    assert.equal(plain.code, 0, plain.output);
    assert.equal(existsSync(registration(a)), false);
    assert.equal(existsSync(registration(b)), true);
    for (const rel of [".codex/hooks.json", ".codex/config.toml", RUNNER, ".codex"]) assert.equal(existsSync(join(a, rel)), false, rel);
    assert.deepEqual(tree(codexHome), userBefore);
    assert.match(plain.output, /^  OK   removed  \$GIT_DIR\/harness-kit\/codex-linked-dispatch-v1\.json: .*this worktree is no longer registered$/m);
    assert.match(plain.output, /^  OK   removed  \.codex\/hooks\.json: the empty hook lists a linked-worktree install left/m);
    assert.match(
      plain.output,
      new RegExp(`^       kept     Codex user dispatcher in ${codexHome}: it is shared by every worktree this user registered, and does nothing for a worktree that is not registered\\. To remove it as well: .* install-hooks --repo \\. --remove --stop --agents codex --allow-user-dispatcher$`, "m"),
    );

    // Allowed in, but another worktree of this repository is still registered: kept, and it says which.
    const stillUsed = remove(a, { stop: true, agents: ["codex"], allowUserDispatcher: true });
    assert.equal(stillUsed.code, 0, stillUsed.output);
    assert.deepEqual(tree(codexHome), userBefore);
    assert.match(stillUsed.output, new RegExp(`kept     Codex user dispatcher in ${codexHome}: 1 other worktree\\(s\\) of this repository still hold a registration: .*/b\\. Run --remove there first`, "m"));

    // The last registered worktree: the dispatcher and harness-kit's two groups go, everything else is as it was found.
    const last = remove(b, { stop: true, agents: ["codex"], allowUserDispatcher: true });
    assert.equal(last.code, 0, last.output);
    assert.equal(existsSync(registration(b)), false);
    assert.deepEqual(tree(codexHome), { "hooks.json": USER_FOREIGN });
    assert.match(last.output, new RegExp(`^  OK   removed  ${join(codexHome, "hooks.json").replace(/[.]/g, "\\.")}: harness-kit's SessionStart \\+ Stop dispatcher entries; 2 other hook\\(s\\) and the keys theme left as they were$`, "m"));
    assert.match(last.output, new RegExp(`^  OK   removed  ${join(codexHome, DISPATCHER).replace(/[.]/g, "\\.")}: the dispatcher program$`, "m"));
    assert.match(last.output, /worktrees of OTHER repositories cannot be seen from here/);

    // Again: nothing left anywhere.
    const again = remove(b, { stop: true, agents: ["codex"], allowUserDispatcher: true });
    assert.equal(again.code, 0, again.output);
    assert.match(again.output, /nothing to remove/);
    assert.deepEqual(tree(codexHome), { "hooks.json": USER_FOREIGN });
  });
});

test("Codex user dispatcher: a hooks.json that held only harness-kit's groups is deleted with it; the directory itself stays", () => {
  const { a, codexHome } = codexFixture(null);
  withCodexHome(codexHome, () => {
    assert.equal(install(a, { stop: true, agents: ["codex"], allowUserDispatcher: true }).code, 0);
    assert.deepEqual(Object.keys(tree(codexHome)).sort(), [DISPATCHER, "hooks.json"]);
    const last = remove(a, { stop: true, agents: ["codex"], allowUserDispatcher: true });
    assert.equal(last.code, 0, last.output);
    assert.deepEqual(tree(codexHome), {});
    assert.equal(existsSync(codexHome), true);
    assert.match(last.output, /dispatcher entries; nothing else was in the file, so it is deleted/);
  });
  // None of this went near a home directory: the tests' own HOME has no .codex.
  assert.equal(existsSync(join(GIT_SANDBOX.home, ".codex")), false);
});

test("Codex user dispatcher: an entry that names it but is not exactly install-hooks' own keeps the program it calls", () => {
  const { a, codexHome } = codexFixture(null);
  withCodexHome(codexHome, () => {
    assert.equal(install(a, { stop: true, agents: ["codex"], allowUserDispatcher: true }).code, 0);
    // Somebody shortened the timeout of the Stop entry: no longer byte for byte what install-hooks writes.
    const edited = read(codexHome, "hooks.json").replace(/("Stop": \[[\s\S]*?"timeout": )600/, "$15");
    assert.notEqual(edited, read(codexHome, "hooks.json"));
    writeFileSync(join(codexHome, "hooks.json"), edited);
    const program = read(codexHome, DISPATCHER);

    const removed = remove(a, { stop: true, agents: ["codex"], allowUserDispatcher: true });
    assert.equal(removed.code, 0, removed.output);
    const left = JSON.parse(read(codexHome, "hooks.json"));
    assert.deepEqual(Object.keys(left.hooks), ["Stop"], "the exact SessionStart entry went, the edited Stop entry stayed");
    assert.equal(left.hooks.Stop[0].hooks[0].timeout, 5);
    assert.equal(read(codexHome, DISPATCHER), program, "the program the remaining entry calls is still there");
    assert.match(removed.output, new RegExp(`^       kept     ${join(codexHome, DISPATCHER).replace(/[.]/g, "\\.")}: .*hooks\\.json still has an entry that names it but is not exactly what install-hooks writes`, "m"));
  });
});

test("Codex user dispatcher: a registration file of another worktree that cannot be read still counts as registered", () => {
  const { a, b, codexHome } = codexFixture(null);
  withCodexHome(codexHome, () => {
    for (const worktree of [a, b]) assert.equal(install(worktree, { stop: true, agents: ["codex"], allowUserDispatcher: true }).code, 0);
    writeFileSync(registration(b), "{ damaged");
    const before = tree(codexHome);
    const removed = remove(a, { stop: true, agents: ["codex"], allowUserDispatcher: true });
    assert.equal(removed.code, 0, removed.output);
    assert.deepEqual(tree(codexHome), before);
    assert.match(removed.output, /kept     Codex user dispatcher in .*: 1 other worktree\(s\) of this repository still hold a registration: .*codex-linked-dispatch-v1\.json \(unreadable registration\)\. Run --remove there first, or `git worktree prune` if a worktree is gone/);
  });
});

test("Codex user directory: never created, and a layout install-hooks does not write to is left alone", () => {
  // A worktree that was never registered, and a CODEX_HOME that does not exist.
  const repo = freshRepo();
  const missing = join(mkdtempSync(join(tmpdir(), "hk-remove-no-codex-")), "codex-home");
  withCodexHome(missing, () => {
    for (const allowUserDispatcher of [false, true]) {
      const removed = remove(repo, { stop: true, agents: ["codex"], allowUserDispatcher });
      assert.equal(removed.code, 0, removed.output);
      assert.match(removed.output, /^       absent   Codex user dispatcher: no CODEX_HOME directory$/m);
      assert.equal(existsSync(missing), false, "--remove does not create CODEX_HOME");
    }
  });

  // The dispatcher of other repositories is there: a repository that never registered is told so, not told to remove it.
  const { a, codexHome } = codexFixture(USER_FOREIGN);
  withCodexHome(codexHome, () => {
    assert.equal(install(a, { stop: true, agents: ["codex"], allowUserDispatcher: true }).code, 0);
    const before = tree(codexHome);
    const unrelated = remove(repo, { stop: true });
    assert.equal(unrelated.code, 0, unrelated.output);
    assert.deepEqual(tree(codexHome), before);
    assert.match(unrelated.output, /kept     Codex user dispatcher in .*: this worktree is not registered with it; it serves the worktrees this user did register\. Only if none of them uses Codex hooks any more: /);
  });

  // hooks.json kept elsewhere and linked in, as dotfile managers do: nothing to inspect safely, nothing changed.
  const linkedHome = mkdtempSync(join(tmpdir(), "hk-remove-codex-linked-home-"));
  const dotfiles = mkdtempSync(join(tmpdir(), "hk-remove-dotfiles-"));
  writeFileSync(join(dotfiles, "hooks.json"), USER_FOREIGN);
  symlinkSync(join(dotfiles, "hooks.json"), join(linkedHome, "hooks.json"));
  withCodexHome(linkedHome, () => {
    const plain = remove(repo, { stop: true });
    assert.equal(plain.code, 0, plain.output);
    assert.match(plain.output, /^       kept     Codex user dispatcher in .*: cannot be inspected \(.*unsafe symlink.*\); nothing there was changed$/m);
    // Asked to remove it and unable to look: that request failed.
    const asked = remove(repo, { stop: true, agents: ["codex"], allowUserDispatcher: true });
    assert.equal(asked.code, 1, asked.output);
    assert.match(asked.output, /^  ERR  not removed  Codex user dispatcher in .*: cannot be inspected/m);
    assert.equal(readFileSync(join(dotfiles, "hooks.json"), "utf8"), USER_FOREIGN);
  });
});

test("removing is idempotent: the second run changes nothing, says so, and exits 0", () => {
  const repo = freshRepo();
  for (const rel of [".claude/settings.json", ".cursor/hooks.json"]) write(repo, rel, FOREIGN[rel]!);
  assert.equal(install(repo, { git: true, stop: true }).code, 0);
  assert.equal(remove(repo).code, 0);
  const after = tree(repo);
  const hooks = readdirSync(join(repo, ".git", "hooks"));

  const second = remove(repo);
  assert.equal(second.code, 0, second.output);
  assert.deepEqual(tree(repo), after);
  assert.deepEqual(readdirSync(join(repo, ".git", "hooks")), hooks);
  assert.doesNotMatch(second.output, /^  OK   removed  /m);
  assert.match(second.output, /^  OK   nothing to remove: no harness-kit hooks of the selected kind are installed here/m);
});

const GATED_MANIFEST = `spec: ai-harness/v0
identity: { name: remove-gates, summary: remove fixture with a gate }
capabilities:
  test:
    run: "node -e 0"
modules:
  - name: core
    role: fixture code
    entry: [src/core.ts]
    owns: [src/**]
    tests: [test/**]
    checks: [test]
`;

function quiet<T>(fn: () => T): T {
  const stdout = process.stdout as unknown as { write: (chunk: string | Uint8Array) => boolean };
  const original = stdout.write;
  stdout.write = () => true;
  try {
    return fn();
  } finally {
    stdout.write = original;
  }
}

function report(fn: () => number): { code: number; body: any } {
  const chunks: string[] = [];
  const stdout = process.stdout as unknown as { write: (chunk: string | Uint8Array) => boolean };
  const original = stdout.write;
  stdout.write = (chunk) => (chunks.push(String(chunk)), true);
  try {
    const code = fn();
    return { code, body: JSON.parse(chunks.join("")) };
  } finally {
    stdout.write = original;
  }
}

test("after --remove, verify, deliver and ci pass as before, and upgrade does not install the hooks again", () => {
  const repo = freshRepo();
  write(repo, ".agents/manifest.yaml", GATED_MANIFEST);
  write(repo, "src/core.ts", "export const core = 1;\n");
  write(repo, "test/core.test.ts", "// covers 1\n");
  quiet(() => syncCmd(repo, { createEntry: true }));
  assert.equal(install(repo, { stop: true, agents: ["claude", "cursor"] }).code, 0);
  commit(repo, "adopted, with session hooks");

  // Only Claude Code is removed for now.
  assert.equal(remove(repo, { stop: true, agents: ["claude"] }).code, 0);
  const base = commit(repo, "remove the Claude Code hooks");
  write(repo, "src/core.ts", "export const core = 2;\n");
  write(repo, "test/core.test.ts", "// covers 2\n");

  const verify = report(() => verifyCmd(repo, { json: true, recordManualEvidence: false }));
  assert.equal(verify.code, 0, JSON.stringify(verify.body.messages));
  assert.deepEqual(verify.body.hooks.configuredAgents, ["cursor"]);
  const deliver = report(() => deliverCmd(repo, { base, json: true }));
  assert.deepEqual([deliver.code, deliver.body.status], [0, "accepted"]);
  const ci = report(() => ciCmd(repo, { base, fetch: false, json: true, env: {} }));
  assert.deepEqual([ci.code, ci.body.status], [0, "passed"]);

  // upgrade refreshes what is still installed and nothing else.
  commit(repo, "change");
  const partial = report(() => upgradeCmd(repo, { json: true }));
  assert.equal(partial.code, 0, JSON.stringify(partial.body));
  assert.deepEqual(partial.body.hooks?.agents, ["cursor"]);
  assert.equal(existsSync(join(repo, ".claude/settings.json")), false, "upgrade did not bring the removed Claude Code hooks back");
  assert.equal(existsSync(join(repo, RUNNER)), true);

  // Everything removed: all three still pass, and upgrade finds no hooks to refresh.
  if (git(repo, ["status", "--porcelain"])) commit(repo, "upgraded");
  assert.equal(remove(repo).code, 0);
  const clean = commit(repo, "remove every hook");
  write(repo, "src/core.ts", "export const core = 3;\n");
  write(repo, "test/core.test.ts", "// covers 3\n");
  const verifyAfter = report(() => verifyCmd(repo, { json: true, recordManualEvidence: false }));
  assert.equal(verifyAfter.code, 0, JSON.stringify(verifyAfter.body.messages));
  assert.deepEqual(verifyAfter.body.hooks.configuredAgents, []);
  assert.deepEqual(report(() => deliverCmd(repo, { base: clean, json: true })).body.status, "accepted");
  assert.deepEqual(report(() => ciCmd(repo, { base: clean, fetch: false, json: true, env: {} })).body.status, "passed");
  commit(repo, "another change");
  const none = report(() => upgradeCmd(repo, { json: true }));
  assert.equal(none.code, 0, JSON.stringify(none.body));
  assert.equal(none.body.hooks, undefined);
  for (const rel of [RUNNER, ".agents/hooks", ".claude", ".cursor", ".codex"]) assert.equal(existsSync(join(repo, rel)), false, rel);
});

test("the command line: --remove selects by --stop / --git / --agents, refuses --force, and has no --json", () => {
  const repo = freshRepo();
  const run = (...args: string[]) => spawnSync(TSX, [CLI, "install-hooks", "--repo", repo, ...args], { encoding: "utf8" });
  assert.equal(run("--stop", "--agents", "claude").status, 0);
  assert.equal(existsSync(join(repo, ".claude/settings.json")), true);

  const force = run("--remove", "--force");
  assert.equal(force.status, 1);
  assert.match(force.stderr, /--force refreshes installed hooks and has no meaning with --remove/);
  assert.equal(existsSync(join(repo, ".claude/settings.json")), true);
  const agents = run("--remove", "--agents", "claude,unknown");
  assert.equal(agents.status, 1);
  assert.match(agents.stderr, /invalid --agents value/);
  assert.equal(run("--remove", "--json").status, 1, "install-hooks has no --json; its report is text");

  // Another client only: nothing of it is installed, Claude Code's hooks stay.
  const other = run("--remove", "--stop", "--agents", "cursor");
  assert.equal(other.status, 0, other.stdout + other.stderr);
  assert.match(other.stdout, /^Session hooks \(Cursor\):$/m);
  assert.equal(existsSync(join(repo, ".claude/settings.json")), true);

  const removed = run("--remove");
  assert.equal(removed.status, 0, removed.stdout + removed.stderr);
  assert.match(removed.stdout, /^  OK   removed  \.claude\/settings\.json: /m);
  assert.match(removed.stdout, /^  OK   removed 2 item\(s\)/m);
  assert.equal(existsSync(join(repo, ".claude")), false);
  const again = run("--remove");
  assert.equal(again.status, 0);
  assert.match(again.stdout, /nothing to remove/);
});
