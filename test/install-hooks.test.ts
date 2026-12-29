import "./git-sandbox";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { installHooksCmd } from "../src/commands/install-hooks";
import { withFakeGit } from "./fake-git";
import { installHooksCommand, installStopHooks } from "../src/commands/stop-hooks";
import { collectChanges, EMPTY_TREE_BASE } from "../src/git";
import { agentHookConfigurationFingerprint, inspectAgentHookStatus } from "../src/hook-status";
import { loadManifest } from "../src/manifest";
import { validationPlanFingerprint } from "../src/planner";
import { planRepositoryChecks } from "../src/validation-plan";
import { recordValidationEvidence, startValidationSession } from "../src/validation-state";

function freshRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "hk-hooks-"));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  mkdirSync(join(dir, ".agents"), { recursive: true });
  writeFileSync(join(dir, ".agents", "manifest.yaml"), "spec: ai-harness/v0\nidentity: { name: test }\n");
  return dir;
}

function git(repo: string, args: string[]): string {
  return execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
}

function addLinkedWorktree(repo: string): string {
  git(repo, ["add", "."]);
  git(repo, [
    "-c",
    "user.name=Harness Kit Test",
    "-c",
    "user.email=harness-kit@example.test",
    "commit",
    "-qm",
    "initial",
  ]);
  const linked = join(mkdtempSync(join(tmpdir(), "hk-hooks-linked-parent-")), "linked");
  git(repo, ["worktree", "add", "-q", "--detach", linked, "HEAD"]);
  return linked;
}

function resolvedHooksDir(repo: string): string {
  return resolve(repo, git(repo, ["rev-parse", "--git-path", "hooks"]));
}

// A local CLI override goes where the runner starts: after the buffered Stop
// input, otherwise at the front of the command.
const BUFFERED_INPUT = `INPUT="$(cat)"; printf '%s' "$INPUT" | `;
function withLocalCli(command: string, prefix: string): string {
  return command.startsWith(BUFFERED_INPUT) ? BUFFERED_INPUT + prefix + command.slice(BUFFERED_INPUT.length) : prefix + command;
}

// Stop commands earlier releases wrote, byte for byte.
const RUNNER_CALL = (agent: string) => `bash "$(git rev-parse --show-toplevel)/.agents/hooks/harness-agent-hook.sh" ${agent} stop`;
const OLD_BLOCK = (message: string) => `printf '%s\\n' '{"decision":"block","reason":"${message}"}'`;
const PINNED_DELIVER_MESSAGE = "harness-kit hook runner is missing or failed; run the pinned deliver command from AGENTS.md manually";
const STOP_V071 = (agent: string) =>
  `${RUNNER_CALL(agent)} || ${OLD_BLOCK("harness-kit hook runner is missing or failed; run harness-kit run-checks and harness-kit verify manually")}`;
const STOP_V080 = (agent: string) => `${RUNNER_CALL(agent)} || ${OLD_BLOCK(PINNED_DELIVER_MESSAGE)}`;
const STOP_V081 = (agent: string) =>
  `${RUNNER_CALL(agent)} || grep -Eq '"stop_hook_active"[[:space:]]*:[[:space:]]*true' || ${OLD_BLOCK(PINNED_DELIVER_MESSAGE)}`;

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function captureOutput(run: () => number): { code: number; output: string } {
  const lines: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => lines.push(args.map(String).join(" "));
  try {
    return { code: run(), output: lines.join("\n") };
  } finally {
    console.log = original;
  }
}

function recordCurrentHookEvidence(repo: string, agent: "claude" | "cursor" | "codex"): void {
  const changes = collectChanges(repo, EMPTY_TREE_BASE, { mode: "exact" });
  const planFingerprint = validationPlanFingerprint(planRepositoryChecks(repo, loadManifest(repo), changes.entries));
  const session = startValidationSession({
    repo,
    agent,
    sessionId: `install-hooks-${agent}`,
    baseSha: null,
    initialFingerprint: changes.fingerprint,
    initialDirty: changes.files,
    hookConfigFingerprint: agentHookConfigurationFingerprint(repo, agent) ?? undefined,
  });
  recordValidationEvidence(repo, session, {
    schema: "ai-harness/validation-evidence/v1",
    status: "verified",
    ok: true,
    requestedBase: EMPTY_TREE_BASE,
    resolvedBase: null,
    fingerprint: changes.fingerprint,
    planFingerprint,
    changed: changes.files,
    affected: [],
    checks: [],
    gaps: [],
    notes: [],
    waivers: [],
    errors: [],
    verifyPassed: true,
    runChecksStatus: "verified",
    createdAt: new Date().toISOString(),
  });
}

test("install-hooks writes managed, executable pre-commit + pre-push in a single worktree", () => {
  const dir = freshRepo();
  const code = installHooksCmd(dir, { git: true });
  assert.equal(code, 0);
  for (const name of ["pre-commit", "pre-push"]) {
    const p = join(dir, ".git", "hooks", name);
    assert.ok(existsSync(p), `${name} exists`);
    const body = readFileSync(p, "utf8");
    assert.match(body, /harness-kit-managed-hook/);
    assert.match(body, /HARNESS_KIT_CMD/);
    assert.match(body, /@erzhe\/harness-kit@\d+\.\d+\.\d+/);
    assert.ok((statSync(p).mode & 0o100) !== 0, `${name} is owner-executable`);
  }
});

test("install-hooks --git names the git it needs instead of failing on a rejected flag", () => {
  const dir = freshRepo();
  const result = withFakeGit({ FAKE_GIT_VERSION: "2.25.1" }, () => captureOutput(() => installHooksCmd(dir, { git: true })));
  assert.equal(result.code, 1);
  assert.match(result.output, /install-hooks --git needs git >= 2\.26 \(for git config --show-scope\); found 2\.25\.1/);
  assert.equal(existsSync(join(dir, ".git", "hooks", "pre-commit")), false);
});

test("install-hooks refuses a linked worktree and leaves the common hooks directory untouched", () => {
  const main = freshRepo();
  const linked = addLinkedWorktree(main);
  const hooks = resolvedHooksDir(linked);

  const result = captureOutput(() => installHooksCmd(linked, { git: true }));

  assert.equal(result.code, 1);
  assert.match(result.output, /multiple Git worktrees/);
  assert.match(result.output, new RegExp(escapeRegex(hooks)));
  assert.equal(existsSync(join(hooks, "pre-commit")), false);
  assert.equal(existsSync(join(hooks, "pre-push")), false);
});

test("install-hooks allows an explicit shared-hooks override", () => {
  const main = freshRepo();
  const linked = addLinkedWorktree(main);
  const hooks = resolvedHooksDir(linked);

  const code = installHooksCmd(linked, { git: true, allowSharedGitHooks: true });

  assert.equal(code, 0);
  assert.match(readFileSync(join(hooks, "pre-commit"), "utf8"), /harness-kit-managed-hook/);
  assert.match(readFileSync(join(hooks, "pre-push"), "utf8"), /harness-kit-managed-hook/);
});

test("install-hooks refuses the main worktree when it has a linked sibling", () => {
  const main = freshRepo();
  addLinkedWorktree(main);
  const hooks = resolvedHooksDir(main);

  const result = captureOutput(() => installHooksCmd(main, { git: true }));

  assert.equal(result.code, 1);
  assert.match(result.output, /multiple Git worktrees/);
  assert.match(result.output, new RegExp(escapeRegex(hooks)));
  assert.equal(existsSync(join(hooks, "pre-commit")), false);
  assert.equal(existsSync(join(hooks, "pre-push")), false);
});

test("install-hooks refuses a custom core.hooksPath and reports its config origin", () => {
  const dir = freshRepo();
  const customHooks = join(dir, "custom-hooks");
  git(dir, ["config", "core.hooksPath", customHooks]);

  const result = captureOutput(() => installHooksCmd(dir, { git: true }));

  assert.equal(result.code, 1);
  assert.match(result.output, /core\.hooksPath/);
  assert.match(result.output, /\.git\/config/);
  assert.match(result.output, new RegExp(escapeRegex(customHooks)));
  assert.equal(existsSync(join(customHooks, "pre-commit")), false);
  assert.equal(existsSync(join(customHooks, "pre-push")), false);
});

test("install-hooks refuses core.hooksPath from global config", () => {
  const dir = freshRepo();
  const configDir = mkdtempSync(join(tmpdir(), "hk-hooks-global-config-"));
  const globalConfig = join(configDir, "gitconfig");
  const globalHooks = join(configDir, "hooks");
  execFileSync("git", ["config", "--file", globalConfig, "core.hooksPath", globalHooks]);
  const previous = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = globalConfig;
  try {
    const result = captureOutput(() => installHooksCmd(dir, { git: true }));

    assert.equal(result.code, 1);
    assert.match(result.output, /core\.hooksPath/);
    assert.match(result.output, new RegExp(escapeRegex(globalConfig)));
    assert.match(result.output, new RegExp(escapeRegex(globalHooks)));
    assert.equal(existsSync(join(globalHooks, "pre-commit")), false);
    assert.equal(existsSync(join(globalHooks, "pre-push")), false);
  } finally {
    if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = previous;
  }
});

test("install-hooks refuses ambiguous core.hooksPath values", () => {
  const dir = freshRepo();
  const firstHooks = join(dir, "first-hooks");
  const affectedHooks = join(dir, "affected-hooks");
  git(dir, ["config", "--add", "core.hooksPath", firstHooks]);
  git(dir, ["config", "--add", "core.hooksPath", affectedHooks]);

  const result = captureOutput(() => installHooksCmd(dir, { git: true }));

  assert.equal(result.code, 1);
  assert.match(result.output, /core\.hooksPath is ambiguous/);
  assert.match(result.output, new RegExp(escapeRegex(affectedHooks)));
  assert.equal(existsSync(join(firstHooks, "pre-commit")), false);
  assert.equal(existsSync(join(affectedHooks, "pre-commit")), false);
});

test("install-hooks refuses to clobber a foreign hook without --force", () => {
  const dir = freshRepo();
  const p = join(dir, ".git", "hooks", "pre-commit");
  writeFileSync(p, "#!/bin/sh\necho custom-hook\n");
  const code = installHooksCmd(dir, { git: true });
  assert.equal(code, 1);
  assert.match(readFileSync(p, "utf8"), /echo custom-hook/, "foreign hook left untouched");
  assert.equal(existsSync(join(dir, ".git", "hooks", "pre-push")), false, "native hook install is all-or-nothing");
});

test("install-hooks --force and shared override preserve a foreign hook", () => {
  const dir = freshRepo();
  const p = join(dir, ".git", "hooks", "pre-commit");
  writeFileSync(p, "#!/bin/sh\necho custom-hook\n");
  const code = installHooksCmd(dir, { git: true, force: true, allowSharedGitHooks: true });
  assert.equal(code, 1);
  assert.match(readFileSync(p, "utf8"), /echo custom-hook/, "force left the foreign hook untouched");
  assert.equal(existsSync(join(dir, ".git", "hooks", "pre-push")), false, "native hook install is all-or-nothing");
});

test("install-hooks --force refreshes only harness-kit-managed hooks", () => {
  const dir = freshRepo();
  assert.equal(installHooksCmd(dir, { git: true }), 0);
  const preCommitPath = join(dir, ".git", "hooks", "pre-commit");
  writeFileSync(preCommitPath, "#!/bin/sh\n# harness-kit-managed-hook\necho stale\n");

  assert.equal(installHooksCmd(dir, { git: true, force: true }), 0);

  assert.doesNotMatch(readFileSync(preCommitPath, "utf8"), /echo stale/);
  assert.match(readFileSync(preCommitPath, "utf8"), /harness-kit-managed-hook/);
});

test("install-hooks continues worktree-local Stop hooks after shared Git hooks are refused", () => {
  const main = freshRepo();
  const linked = addLinkedWorktree(main);
  const hooks = resolvedHooksDir(linked);

  const code = installHooksCmd(linked, { git: true, stop: true, agents: ["claude"] });

  assert.equal(code, 1, "the combined command reports the refused native hooks");
  assert.equal(existsSync(join(hooks, "pre-commit")), false);
  assert.equal(existsSync(join(hooks, "pre-push")), false);
  assert.ok(existsSync(join(linked, ".agents", "hooks", "harness-agent-hook.sh")), "linked worktree runner installed");
  assert.ok(existsSync(join(linked, ".claude", "settings.json")), "linked worktree agent config installed");
  assert.equal(existsSync(join(main, ".agents", "hooks", "harness-agent-hook.sh")), false, "main worktree untouched");
  assert.equal(existsSync(join(main, ".claude", "settings.json")), false, "main worktree config untouched");
  const status = inspectAgentHookStatus(linked);
  assert.equal(status.state, "configured");
  assert.deepEqual(status.configuredAgents, ["claude"]);
  assert.equal(status.issues.some((issue) => /Codex linked/.test(issue)), false);
});

test("Codex linked-worktree hooks refuse an ineffective project-only install", () => {
  const main = freshRepo();
  const linked = addLinkedWorktree(main);
  const codexHome = mkdtempSync(join(tmpdir(), "hk-hooks-codex-home-"));
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = codexHome;
  try {
    const result = captureOutput(() => installHooksCmd(linked, { stop: true, agents: ["codex"] }));
    assert.equal(result.code, 1);
    assert.match(result.output, /--allow-user-dispatcher/);
    assert.equal(existsSync(join(linked, ".agents", "hooks", "harness-agent-hook.sh")), false);
    assert.equal(existsSync(join(linked, ".codex", "hooks.json")), false);
    assert.equal(existsSync(join(codexHome, "hooks.json")), false);
    assert.equal(
      existsSync(join(git(linked, ["rev-parse", "--absolute-git-dir"]), "harness-kit", "codex-linked-dispatch-v1.json")),
      false,
    );
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous;
  }
});

test("Codex linked-worktree fallback removes its project hooks and activates only the user dispatcher", () => {
  const main = freshRepo();
  assert.equal(installHooksCmd(main, { stop: true, agents: ["codex"] }), 0);
  const projectHooksPath = join(main, ".codex", "hooks.json");
  const seededProjectHooks = JSON.parse(readFileSync(projectHooksPath, "utf8"));
  seededProjectHooks.keep = "project";
  seededProjectHooks.hooks.SessionStart.unshift({ _foreign: "project", hooks: [] });
  writeFileSync(projectHooksPath, JSON.stringify(seededProjectHooks, null, 2) + "\n");
  const linked = addLinkedWorktree(main);
  const codexHome = mkdtempSync(join(tmpdir(), "hk-hooks-codex-home-"));
  writeFileSync(
    join(codexHome, "hooks.json"),
    JSON.stringify({ hooks: { SessionStart: [{ _foreign: true, hooks: [] }], Stop: [] }, keep: true }) + "\n",
  );
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = codexHome;
  try {
    assert.equal(
      installHooksCmd(linked, {
        stop: true,
        agents: ["codex"],
        allowUserDispatcher: true,
      }),
      0,
    );
    assert.ok(existsSync(join(linked, ".agents", "hooks", "harness-agent-hook.sh")));
    assert.ok(existsSync(join(linked, ".codex", "hooks.json")));
    const projectHooks = JSON.parse(readFileSync(join(linked, ".codex", "hooks.json"), "utf8"));
    assert.equal(projectHooks.keep, "project");
    assert.equal(projectHooks.hooks.SessionStart[0]._foreign, "project");
    assert.equal(
      JSON.stringify(projectHooks).includes("harness-agent-hook.sh"),
      false,
      "linked worktree must not run the project Hook in parallel with the user dispatcher",
    );
    assert.ok(existsSync(join(codexHome, "harness-kit", "codex-linked-dispatch-v1.cjs")));
    assert.ok(
      existsSync(join(git(linked, ["rev-parse", "--absolute-git-dir"]), "harness-kit", "codex-linked-dispatch-v1.json")),
    );
    const userHooks = JSON.parse(readFileSync(join(codexHome, "hooks.json"), "utf8"));
    assert.equal(userHooks.keep, true);
    assert.equal(userHooks.hooks.SessionStart[0]._foreign, true);
    assert.equal(userHooks.hooks.SessionStart.at(-1)._harnessKit, "codex-linked-dispatch-v1");
    assert.equal(userHooks.hooks.Stop.at(-1)._harnessKit, "codex-linked-dispatch-v1");
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous;
  }
});

test("Codex linked-worktree ACTIVE binds the dispatcher but ignores unrelated user hooks", () => {
  const main = freshRepo();
  const linked = addLinkedWorktree(main);
  const codexHome = mkdtempSync(join(tmpdir(), "hk-hooks-codex-home-"));
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = codexHome;
  try {
    assert.equal(
      installHooksCmd(linked, { stop: true, agents: ["codex"], allowUserDispatcher: true }),
      0,
    );
    recordCurrentHookEvidence(linked, "codex");
    assert.equal(inspectAgentHookStatus(linked).state, "active");
    const bound = agentHookConfigurationFingerprint(linked, "codex");

    const linkedProjectHooksPath = join(linked, ".codex", "hooks.json");
    const suppressedProjectHooks = readFileSync(linkedProjectHooksPath, "utf8");
    const ordinary = freshRepo();
    assert.equal(installHooksCmd(ordinary, { stop: true, agents: ["codex"] }), 0);
    writeFileSync(linkedProjectHooksPath, readFileSync(join(ordinary, ".codex", "hooks.json"), "utf8"));
    const duplicate = inspectAgentHookStatus(linked);
    assert.equal(duplicate.state, "degraded");
    assert.ok(duplicate.issues.some((issue) => /duplicate lifecycle runs/.test(issue)));
    writeFileSync(linkedProjectHooksPath, suppressedProjectHooks);
    assert.equal(inspectAgentHookStatus(linked).state, "active");

    const userHooksPath = join(codexHome, "hooks.json");
    const userHooks = JSON.parse(readFileSync(userHooksPath, "utf8"));
    userHooks.hooks.SessionStart.unshift({ _foreign: true, hooks: [{ type: "command", command: "echo unrelated" }] });
    writeFileSync(userHooksPath, JSON.stringify(userHooks, null, 2) + "\n");
    assert.equal(agentHookConfigurationFingerprint(linked, "codex"), bound);
    assert.equal(inspectAgentHookStatus(linked).state, "active");

    const dispatcher = join(codexHome, "harness-kit", "codex-linked-dispatch-v1.cjs");
    writeFileSync(dispatcher, readFileSync(dispatcher, "utf8") + "// tampered\n");
    const degraded = inspectAgentHookStatus(linked);
    assert.equal(degraded.state, "degraded");
    assert.ok(degraded.issues.some((issue) => /dispatcher|configuration/i.test(issue)));
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous;
  }
});

test("installing session hooks for a frozen client says so; for Claude Code it does not, and nothing else changes", () => {
  const notice = /WARN (.*): support is frozen at its current behavior \(fixes for breakage and security only, no new features\); Claude Code is the fully supported client/;
  const claude = captureOutput(() => installHooksCmd(freshRepo(), { stop: true, agents: ["claude"] }));
  assert.equal(claude.code, 0);
  assert.doesNotMatch(claude.output, /frozen/);

  for (const [agents, named] of [[["cursor"], "Cursor"], [["codex"], "Codex"], [["claude", "cursor", "codex"], "Cursor, Codex"]] as const) {
    const dir = freshRepo();
    const result = captureOutput(() => installHooksCmd(dir, { stop: true, agents: [...agents] }));
    assert.equal(result.code, 0, result.output);
    assert.equal(notice.exec(result.output)?.[1], named, result.output);
    // Frozen is a statement, not a refusal: the hooks are installed as before.
    for (const agent of agents) assert.match(result.output, new RegExp(`OK   ${agent}: installed (SessionStart \\+ Stop|sessionStart \\+ stop) hooks`));
  }
  // The default set of clients is still all three.
  const all = captureOutput(() => installHooksCmd(freshRepo(), { stop: true }));
  assert.equal(notice.exec(all.output)?.[1], "Cursor, Codex");
});

test("install-hooks --stop writes a pinned shared runner + SessionStart/Stop hooks per agent tool", () => {
  const dir = freshRepo();
  assert.equal(installHooksCmd(dir, { stop: true }), 0);

  const script = join(dir, ".agents", "hooks", "harness-agent-hook.sh");
  assert.ok(existsSync(script), "shared runner exists");
  const runner = readFileSync(script, "utf8");
  assert.match(runner, /hook-event/);
  assert.match(runner, /@erzhe\/harness-kit@\d+\.\d+\.\d+/);
  assert.match(
    runner,
    /cd "\$\{TMPDIR:-\/tmp\}" && printf '%s' "\$PAYLOAD" \| npx --prefer-offline -y @erzhe\/harness-kit@\d+\.\d+\.\d+ hook-event/,
    "the pinned package resolves outside a same-named target repository",
  );
  assert.ok((statSync(script).mode & 0o100) !== 0, "runner is executable");

  const claude = JSON.parse(readFileSync(join(dir, ".claude", "settings.json"), "utf8"));
  assert.match(claude.hooks.SessionStart[0].hooks[0].command, /harness-agent-hook\.sh.*session-start/);
  assert.match(claude.hooks.Stop[0].hooks[0].command, /harness-agent-hook\.sh.*stop/);
  const cursor = JSON.parse(readFileSync(join(dir, ".cursor", "hooks.json"), "utf8"));
  assert.match(cursor.hooks.sessionStart[0].command, /harness-agent-hook\.sh.*session-start/);
  assert.match(cursor.hooks.stop[0].command, /harness-agent-hook\.sh.*stop/);
  const codex = JSON.parse(readFileSync(join(dir, ".codex", "hooks.json"), "utf8"));
  assert.match(codex.hooks.SessionStart[0].hooks[0].command, /harness-agent-hook\.sh.*session-start/);
  assert.match(codex.hooks.Stop[0].hooks[0].command, /harness-agent-hook\.sh.*stop/);
  assert.match(readFileSync(join(dir, ".codex", "config.toml"), "utf8"), /\[features\][\s\S]*hooks = true/);

  const configured = inspectAgentHookStatus(dir);
  assert.equal(configured.state, "configured");
  assert.deepEqual(configured.configuredAgents, ["claude", "cursor", "codex"]);

  unlinkSync(script);
  const degraded = inspectAgentHookStatus(dir);
  assert.equal(degraded.state, "degraded");
  assert.ok(degraded.issues.some((issue) => /runner/.test(issue)));
});

test("install-hooks --stop merges into existing config and stays idempotent", () => {
  const dir = freshRepo();
  const p = join(dir, ".claude", "settings.json");
  mkdirSync(join(dir, ".claude"), { recursive: true });
  writeFileSync(p, JSON.stringify({ permissions: { allow: ["Read"] } }));

  installHooksCmd(dir, { stop: true, agents: ["claude"] });
  const once = JSON.parse(readFileSync(p, "utf8"));
  once.hooks.Stop[0].hooks.push({ type: "command", command: "echo custom-sibling" });
  writeFileSync(p, JSON.stringify(once));
  installHooksCmd(dir, { stop: true, agents: ["claude"] }); // second run must not duplicate or delete siblings

  const cfg = JSON.parse(readFileSync(p, "utf8"));
  assert.deepEqual(cfg.permissions.allow, ["Read"], "existing keys preserved");
  const ours = cfg.hooks.Stop.filter((g: any) => g.hooks?.some((h: any) => /harness-agent-hook\.sh/.test(h.command)));
  assert.equal(ours.length, 1, "our Stop hook present exactly once");
  assert.ok(cfg.hooks.Stop.some((g: any) => g.hooks?.some((h: any) => h.command === "echo custom-sibling")));
  assert.equal(cfg.hooks.SessionStart.length, 1, "our SessionStart hook present exactly once");
});

test("Agent hook install refuses a config changed after render and preserves the concurrent bytes", () => {
  const dir = freshRepo();
  const path = join(dir, ".claude", "settings.json");
  mkdirSync(join(dir, ".claude"), { recursive: true });
  writeFileSync(path, JSON.stringify({ owner: "initial", mustPreserve: false }));

  const concurrent = JSON.stringify({ owner: "concurrent", mustPreserve: true });
  const result = installStopHooks(dir, ["claude"], {
    testHooks: {
      beforeTransaction: () => writeFileSync(path, concurrent),
    },
  });

  assert.equal(result, 1);
  assert.equal(readFileSync(path, "utf8"), concurrent);
  assert.equal(existsSync(join(dir, ".agents", "hooks", "harness-agent-hook.sh")), false);
});

test("hook status ignores unrelated configs for agent tools that were not selected", () => {
  const dir = freshRepo();
  mkdirSync(join(dir, ".cursor"), { recursive: true });
  writeFileSync(join(dir, ".cursor", "hooks.json"), JSON.stringify({ version: 1, hooks: { stop: [{ command: "echo foreign" }] } }));

  assert.equal(installHooksCmd(dir, { stop: true, agents: ["codex"] }), 0);
  const status = inspectAgentHookStatus(dir);
  assert.equal(status.state, "configured");
  assert.deepEqual(status.configuredAgents, ["codex"]);
  assert.doesNotMatch(status.issues.join(" "), /cursor/);
});

test("install-hooks --stop fails closed on invalid JSON", () => {
  const dir = freshRepo();
  mkdirSync(join(dir, ".claude"), { recursive: true });
  writeFileSync(join(dir, ".claude", "settings.json"), "{broken");
  assert.equal(installHooksCmd(dir, { stop: true, agents: ["claude"] }), 1);
  assert.equal(existsSync(join(dir, ".agents", "hooks", "harness-agent-hook.sh")), false, "preflight failure writes no runner");
});

test("Agent hook install refuses unknown existing hook shapes without changing any target", () => {
  const dir = freshRepo();
  const path = join(dir, ".claude", "settings.json");
  mkdirSync(join(dir, ".claude"), { recursive: true });
  const original = JSON.stringify({ hooks: { Stop: "run-foreign-hook" }, keep: true });
  writeFileSync(path, original);

  assert.equal(installHooksCmd(dir, { stop: true, agents: ["claude"] }), 1);
  assert.equal(readFileSync(path, "utf8"), original);
  assert.equal(existsSync(join(dir, ".agents", "hooks", "harness-agent-hook.sh")), false);
});

test("Agent hook install is all-or-nothing across selected clients", () => {
  const dir = freshRepo();
  mkdirSync(join(dir, ".cursor"), { recursive: true });
  writeFileSync(join(dir, ".cursor", "hooks.json"), "{broken");

  assert.equal(installHooksCmd(dir, { stop: true, agents: ["claude", "cursor"] }), 1);
  assert.equal(existsSync(join(dir, ".claude", "settings.json")), false);
  assert.equal(existsSync(join(dir, ".agents", "hooks", "harness-agent-hook.sh")), false);
});

test("Agent hook install refuses project config symlinks and never writes through them", () => {
  const dir = freshRepo();
  const outside = join(mkdtempSync(join(tmpdir(), "hk-hooks-outside-")), "settings.json");
  writeFileSync(outside, JSON.stringify({ keep: "outside" }));
  mkdirSync(join(dir, ".claude"), { recursive: true });
  symlinkSync(outside, join(dir, ".claude", "settings.json"));

  assert.equal(installHooksCmd(dir, { stop: true, agents: ["claude"] }), 1);
  assert.equal(readFileSync(outside, "utf8"), JSON.stringify({ keep: "outside" }));
  assert.equal(existsSync(join(dir, ".agents", "hooks", "harness-agent-hook.sh")), false);
});

test("--force never replaces a foreign Agent hook runner", () => {
  const dir = freshRepo();
  const runner = join(dir, ".agents", "hooks", "harness-agent-hook.sh");
  mkdirSync(join(dir, ".agents", "hooks"), { recursive: true });
  writeFileSync(runner, "#!/bin/sh\necho foreign-runner\n");

  assert.equal(installHooksCmd(dir, { stop: true, agents: ["codex"], force: true }), 1);
  assert.match(readFileSync(runner, "utf8"), /foreign-runner/);
  assert.equal(existsSync(join(dir, ".codex", "hooks.json")), false);
});

test("hook status ignores marker text outside an actual command field", () => {
  const dir = freshRepo();
  assert.equal(installHooksCmd(dir, { stop: true, agents: ["codex"] }), 0);
  writeFileSync(
    join(dir, ".codex", "hooks.json"),
    JSON.stringify({
      description: "harness-agent-hook.sh is documented here only",
      hooks: {
        SessionStart: [{ description: "harness-agent-hook.sh" }],
        Stop: [{ description: "harness-agent-hook.sh" }],
      },
    }),
  );

  const status = inspectAgentHookStatus(dir);
  assert.equal(status.state, "degraded");
  assert.deepEqual(status.configuredAgents, []);
});

test("hook status rejects marker-only commands even when lifecycle evidence was current", () => {
  const dir = freshRepo();
  assert.equal(installHooksCmd(dir, { stop: true, agents: ["codex"] }), 0);
  recordCurrentHookEvidence(dir, "codex");
  assert.equal(inspectAgentHookStatus(dir).state, "active");

  const path = join(dir, ".codex", "hooks.json");
  const config = JSON.parse(readFileSync(path, "utf8"));
  config.hooks.SessionStart[0].hooks[0].command = "true # harness-agent-hook.sh";
  config.hooks.Stop[0].hooks[0].command = "true # harness-agent-hook.sh";
  writeFileSync(path, JSON.stringify(config));

  const status = inspectAgentHookStatus(dir);
  assert.equal(status.state, "degraded");
  assert.deepEqual(status.configuredAgents, []);
});

test("a legal command override invalidates ACTIVE evidence until that exact config runs", () => {
  const dir = freshRepo();
  writeFileSync(join(dir, ".git", "info", "exclude"), ".codex/\n");
  assert.equal(installHooksCmd(dir, { stop: true, agents: ["codex"] }), 0);
  recordCurrentHookEvidence(dir, "codex");
  assert.equal(inspectAgentHookStatus(dir).state, "active");

  const path = join(dir, ".codex", "hooks.json");
  const config = JSON.parse(readFileSync(path, "utf8"));
  config.hooks.SessionStart[0].hooks[0].command = withLocalCli(config.hooks.SessionStart[0].hooks[0].command, "HARNESS_KIT_CMD=true ");
  config.hooks.Stop[0].hooks[0].command = withLocalCli(config.hooks.Stop[0].hooks[0].command, "HARNESS_KIT_CMD=true ");
  writeFileSync(path, JSON.stringify(config));

  const status = inspectAgentHookStatus(dir);
  assert.equal(status.state, "degraded");
  assert.deepEqual(status.configuredAgents, ["codex"]);
  assert.ok(status.issues.some((issue) => /different hook configuration/.test(issue)));
});

test("after an upgrade, an older managed runner is reported as outdated, not damaged", () => {
  const dir = freshRepo();
  assert.equal(installHooksCmd(dir, { stop: true, agents: ["claude"] }), 0);
  const runner = join(dir, ".agents", "hooks", "harness-agent-hook.sh");
  writeFileSync(runner, readFileSync(runner, "utf8").replace(/@erzhe\/harness-kit@\d+\.\d+\.\d+[^ ]*/g, "@erzhe/harness-kit@0.0.1"));
  const status = inspectAgentHookStatus(dir);
  assert.equal(status.state, "degraded");
  assert.ok(
    status.issues.some((issue) => /is a managed runner pinned to @erzhe\/harness-kit@0\.0\.1 .*upgrade refreshes it in place \(or re-run install-hooks\)/.test(issue)),
    status.issues.join("; "),
  );
  assert.ok(!status.issues.some((issue) => /not a managed executable runner/.test(issue)));
});

test("hook status rejects a marker-only runner even with current lifecycle evidence", () => {
  const dir = freshRepo();
  assert.equal(installHooksCmd(dir, { stop: true, agents: ["codex"] }), 0);
  const runner = join(dir, ".agents", "hooks", "harness-agent-hook.sh");
  writeFileSync(runner, "#!/bin/sh\n# harness-kit-managed-hook (agent-lifecycle)\nexit 0\n");
  assert.ok((statSync(runner).mode & 0o100) !== 0, "the fake remains executable");
  recordCurrentHookEvidence(dir, "codex");

  const status = inspectAgentHookStatus(dir);
  assert.equal(status.state, "degraded");
  assert.ok(status.issues.some((issue) => /runner/.test(issue)));
});

test("hook status checks the installed runner agent and event for every client", () => {
  const cases = [
    { agent: "claude", path: ".claude/settings.json", start: ["SessionStart", 0, "hooks", 0], stop: ["Stop", 0, "hooks", 0] },
    { agent: "cursor", path: ".cursor/hooks.json", start: ["sessionStart", 0], stop: ["stop", 0] },
    { agent: "codex", path: ".codex/hooks.json", start: ["SessionStart", 0, "hooks", 0], stop: ["Stop", 0, "hooks", 0] },
  ] as const;

  function commandAt(config: any, path: readonly (string | number)[]): { command: string; type?: string } {
    let current = config.hooks;
    for (const part of path) current = current[part];
    return current;
  }

  for (const { agent, path, start, stop } of cases) {
    const dir = freshRepo();
    assert.equal(installHooksCmd(dir, { stop: true, agents: [agent] }), 0);
    const abs = join(dir, path);
    const original = JSON.parse(readFileSync(abs, "utf8"));
    const startCommand = commandAt(original, start).command;
    const stopCommand = commandAt(original, stop).command;

    const wrongEvents = structuredClone(original);
    commandAt(wrongEvents, start).command = stopCommand;
    commandAt(wrongEvents, stop).command = startCommand;
    writeFileSync(abs, JSON.stringify(wrongEvents));
    assert.ok(!inspectAgentHookStatus(dir).configuredAgents.includes(agent), `${agent}: swapped events are not installed hooks`);

    const wrongAgent = structuredClone(original);
    const other = agent === "claude" ? "codex" : "claude";
    commandAt(wrongAgent, start).command = startCommand.replace(` ${agent} session-start`, ` ${other} session-start`);
    writeFileSync(abs, JSON.stringify(wrongAgent));
    assert.ok(!inspectAgentHookStatus(dir).configuredAgents.includes(agent), `${agent}: another agent command is not its hook`);

    if (agent !== "cursor") {
      const wrongType = structuredClone(original);
      commandAt(wrongType, start).type = "prompt";
      writeFileSync(abs, JSON.stringify(wrongType));
      assert.ok(!inspectAgentHookStatus(dir).configuredAgents.includes(agent), `${agent}: a non-command hook type is not executable`);
    }

    const localOverride = structuredClone(original);
    commandAt(localOverride, start).command = withLocalCli(startCommand, "HARNESS_KIT_CMD='node_modules/.bin/harness-kit' ");
    commandAt(localOverride, stop).command = withLocalCli(stopCommand, 'env HARNESS_KIT_CMD="/tmp/local-harness" ');
    writeFileSync(abs, JSON.stringify(localOverride));
    assert.ok(inspectAgentHookStatus(dir).configuredAgents.includes(agent), `${agent}: a legal local CLI override remains recognizable`);

    if (agent !== "cursor") {
      // Ahead of the buffered input the assignment never reaches the runner.
      const misplaced = structuredClone(original);
      commandAt(misplaced, stop).command = `HARNESS_KIT_CMD=true ${stopCommand}`;
      writeFileSync(abs, JSON.stringify(misplaced));
      assert.ok(!inspectAgentHookStatus(dir).configuredAgents.includes(agent), `${agent}: an override the runner never sees is not our hook`);
    }
  }
});

test("hook status rejects local CLI overrides containing shell expansion or control operators", () => {
  const dir = freshRepo();
  assert.equal(installHooksCmd(dir, { stop: true, agents: ["codex"] }), 0);
  const path = join(dir, ".codex", "hooks.json");
  const original = JSON.parse(readFileSync(path, "utf8"));
  const start = original.hooks.SessionStart[0].hooks[0].command;
  const stop = original.hooks.Stop[0].hooks[0].command;
  const unsafePrefixes = [
    `HARNESS_KIT_CMD="$(touch /tmp/harness-pwned)" `,
    "HARNESS_KIT_CMD='`touch /tmp/harness-pwned`' ",
    'HARNESS_KIT_CMD="$HOME/bin/harness-kit" ',
    "HARNESS_KIT_CMD='node; true' ",
    "HARNESS_KIT_CMD='node & true' ",
    "HARNESS_KIT_CMD='node | true' ",
    "HARNESS_KIT_CMD='sh -c id' ",
    "HARNESS_KIT_CMD='node\nharness-kit' ",
  ];

  for (const prefix of unsafePrefixes) {
    const config = structuredClone(original);
    config.hooks.SessionStart[0].hooks[0].command = withLocalCli(start, prefix);
    config.hooks.Stop[0].hooks[0].command = withLocalCli(stop, prefix);
    writeFileSync(path, JSON.stringify(config));
    assert.ok(
      !inspectAgentHookStatus(dir).configuredAgents.includes("codex"),
      `unsafe override must not be recognized: ${JSON.stringify(prefix)}`,
    );
  }
});

test("reinstalling preserves marker-like foreign commands for every client", () => {
  const dir = freshRepo();
  assert.equal(installHooksCmd(dir, { stop: true, agents: ["claude", "cursor", "codex"] }), 0);
  const markerLikeForeign = { type: "command", command: "true # harness-agent-hook.sh", timeout: 5 };

  const claudePath = join(dir, ".claude", "settings.json");
  const claude = JSON.parse(readFileSync(claudePath, "utf8"));
  claude.hooks.SessionStart[0].hooks.push(markerLikeForeign);
  claude.hooks.Stop[0].hooks.push(markerLikeForeign);
  writeFileSync(claudePath, JSON.stringify(claude));

  const cursorPath = join(dir, ".cursor", "hooks.json");
  const cursor = JSON.parse(readFileSync(cursorPath, "utf8"));
  cursor.hooks.sessionStart.push(markerLikeForeign);
  cursor.hooks.stop.push(markerLikeForeign);
  writeFileSync(cursorPath, JSON.stringify(cursor));

  const codexPath = join(dir, ".codex", "hooks.json");
  const codex = JSON.parse(readFileSync(codexPath, "utf8"));
  codex.hooks.SessionStart[0].hooks.push(markerLikeForeign);
  codex.hooks.Stop[0].hooks.push(markerLikeForeign);
  writeFileSync(codexPath, JSON.stringify(codex));

  assert.equal(installHooksCmd(dir, { stop: true, agents: ["claude", "cursor", "codex"] }), 0);

  const groupCommands = (path: string, event: string): string[] =>
    JSON.parse(readFileSync(path, "utf8")).hooks[event].flatMap((group: any) =>
      (group.hooks ?? []).map((hook: any) => hook.command),
    );
  const cursorCommands = JSON.parse(readFileSync(cursorPath, "utf8")).hooks;
  assert.ok(groupCommands(claudePath, "SessionStart").includes(markerLikeForeign.command));
  assert.ok(groupCommands(claudePath, "Stop").includes(markerLikeForeign.command));
  assert.ok(cursorCommands.sessionStart.some((hook: any) => hook.command === markerLikeForeign.command));
  assert.ok(cursorCommands.stop.some((hook: any) => hook.command === markerLikeForeign.command));
  assert.ok(groupCommands(codexPath, "SessionStart").includes(markerLikeForeign.command));
  assert.ok(groupCommands(codexPath, "Stop").includes(markerLikeForeign.command));
  assert.deepEqual(inspectAgentHookStatus(dir).configuredAgents, ["claude", "cursor", "codex"]);
});

test("Codex feature enablement preserves existing project TOML and is idempotent", () => {
  const dir = freshRepo();
  mkdirSync(join(dir, ".codex"), { recursive: true });
  const path = join(dir, ".codex", "config.toml");
  writeFileSync(path, 'model = "gpt-5"\n\n[features]\nmemories = true\ncodex_hooks = false\nhooks = false\n');
  assert.equal(installHooksCmd(dir, { stop: true, agents: ["codex"] }), 0);
  assert.equal(installHooksCmd(dir, { stop: true, agents: ["codex"] }), 0);
  const config = readFileSync(path, "utf8");
  assert.match(config, /model = "gpt-5"/);
  assert.match(config, /memories = true/);
  assert.equal(config.match(/^hooks = true$/gm)?.length, 1);
});

test("install-hooks --stop refuses a non-Git directory", () => {
  const dir = mkdtempSync(join(tmpdir(), "hk-hooks-not-git-"));
  assert.equal(installHooksCmd(dir, { stop: true, agents: ["codex"] }), 1);
  assert.equal(existsSync(join(dir, ".agents", "hooks", "harness-agent-hook.sh")), false);
});

test("the shared runner converts infrastructure failures into each client's blocking protocol", () => {
  const dir = freshRepo();
  assert.equal(installHooksCmd(dir, { stop: true, agents: ["claude", "cursor", "codex"] }), 0);
  writeFileSync(join(dir, ".agents", "manifest.yaml"), "spec: ai-harness/v0\nidentity: { name: test }\n");
  const runner = join(dir, ".agents", "hooks", "harness-agent-hook.sh");
  const env = { ...process.env, HARNESS_KIT_CMD: "false" };

  const cursor = spawnSync("bash", [runner, "cursor", "stop"], { cwd: dir, input: "{}", encoding: "utf8", env });
  assert.equal(cursor.status, 0);
  assert.match(JSON.parse(cursor.stdout).followup_message, /infrastructure failed/);

  // Each new change is reported once, in the protocol of the client that hits it.
  writeFileSync(join(dir, "more.txt"), "another change\n");
  const codex = spawnSync("bash", [runner, "codex", "stop"], { cwd: dir, input: "{}", encoding: "utf8", env });
  assert.equal(codex.status, 0);
  assert.equal(JSON.parse(codex.stdout).decision, "block");
});

// The outage path, as the tests below drive it: the CLI exits non-zero, which
// is what an unreachable registry looks like to the runner.
function outageRepo(): { dir: string; run: (agent: string, event: string, payload: Record<string, unknown>) => { status: number | null; stdout: string; stderr: string }; verdict: (agent: string, payload: Record<string, unknown>) => string } {
  const dir = freshRepo();
  assert.equal(installHooksCmd(dir, { stop: true, agents: ["claude", "cursor", "codex"] }), 0);
  git(dir, ["add", "."]);
  git(dir, ["-c", "user.name=Harness Kit Test", "-c", "user.email=harness-kit@example.test", "commit", "-qm", "initial"]);
  const runner = join(dir, ".agents", "hooks", "harness-agent-hook.sh");
  const env = { ...process.env, HARNESS_KIT_CMD: "false" };
  const run = (agent: string, event: string, payload: Record<string, unknown>) =>
    spawnSync("bash", [runner, agent, event], { cwd: dir, input: JSON.stringify(payload), encoding: "utf8", env });
  // block: the client's blocking protocol; notice: allowed and told; quiet: allowed, nothing in the conversation.
  const verdict = (agent: string, payload: Record<string, unknown>) => {
    const stop = run(agent, "stop", payload);
    assert.equal(stop.status, 0);
    const body = stop.stdout ? JSON.parse(stop.stdout) : {};
    if (body.decision === "block" || body.followup_message) {
      assert.match(body.reason ?? body.followup_message, /infrastructure failed \(HARNESS_KIT_CMD exited 1\)/);
      return "block";
    }
    // Allowed: the host log always gets the cause, the conversation only when there is something to say.
    assert.match(stop.stderr, /infrastructure failed \(HARNESS_KIT_CMD exited 1\)/);
    const quiet = /as this session last recorded it/.test(stop.stderr);
    if (agent === "claude") assert.equal(typeof body.systemMessage === "string", !quiet);
    else assert.equal(stop.stdout, agent === "cursor" ? "{}\n" : "");
    return quiet ? "quiet" : "notice";
  };
  return { dir, run, verdict };
}

test("without the CLI, SessionStart never fails the session", () => {
  const { dir, run, verdict } = outageRepo();
  writeFileSync(join(dir, "leftover.txt"), "an earlier session's undelivered change\n");
  for (const agent of ["claude", "cursor", "codex"]) {
    const start = run(agent, "session-start", { session_id: "found-dirty", conversation_id: "found-dirty", source: "startup" });
    assert.equal(start.status, 0, agent);
    // Claude Code adds SessionStart stdout to the conversation: the cause goes to the host log only.
    assert.equal(start.stdout, "", agent);
    assert.match(start.stderr, /infrastructure failed \(HARNESS_KIT_CMD exited 1\)/, agent);
  }
  // A conversation that begins now is not asked about the change it found, however many turns it takes.
  for (const agent of ["claude", "cursor", "codex"]) {
    assert.equal(verdict(agent, { session_id: "found-dirty", conversation_id: "found-dirty", loop_count: 0 }), "quiet", agent);
    assert.equal(verdict(agent, { session_id: "found-dirty", conversation_id: "found-dirty", loop_count: 0 }), "quiet", agent);
  }
  // Its own edit is reported once.
  writeFileSync(join(dir, "leftover.txt"), "now edited by this session\n");
  assert.equal(verdict("claude", { session_id: "found-dirty" }), "block");
  assert.equal(verdict("claude", { session_id: "found-dirty", stop_hook_active: true }), "notice");
  assert.equal(verdict("claude", { session_id: "found-dirty" }), "quiet");
});

test("without the CLI, a change is never taken for found unless the session began with it", () => {
  // The session edited, then the client compacted, resumed or forked it: the
  // SessionStart that follows must not record the edit as the state it found.
  for (const source of ["compact", "resume", "fork", undefined]) {
    const { dir, run, verdict } = outageRepo();
    writeFileSync(join(dir, "change.txt"), "the session's own edit\n");
    assert.equal(run("claude", "session-start", { session_id: "mid-session", ...(source ? { source } : {}) }).status, 0);
    assert.equal(verdict("claude", { session_id: "mid-session" }), "block", String(source));
    assert.equal(verdict("claude", { session_id: "mid-session" }), "notice", String(source));
    assert.equal(verdict("claude", { session_id: "mid-session" }), "quiet", String(source));
  }

  // The first SessionStart is the one that counts: a later one does not move it.
  const { dir, run, verdict } = outageRepo();
  assert.equal(run("claude", "session-start", { session_id: "a", source: "startup" }).status, 0);
  writeFileSync(join(dir, "change.txt"), "session a's edit\n");
  assert.equal(run("claude", "session-start", { session_id: "a", source: "clear" }).status, 0);
  // Another session opens in the same worktree and finds a's edit there.
  assert.equal(run("claude", "session-start", { session_id: "b", source: "startup" }).status, 0);
  assert.equal(verdict("claude", { session_id: "b" }), "quiet", "b changed nothing");
  assert.equal(verdict("claude", { session_id: "a" }), "block", "a's edit is a's to answer for");
  assert.equal(verdict("claude", { session_id: "b" }), "quiet", "a's block does not speak for b");
  assert.equal(verdict("claude", { session_id: "a" }), "notice");
  assert.equal(verdict("claude", { session_id: "a" }), "quiet");
  // The same id under another client is another session.
  assert.equal(verdict("codex", { session_id: "a" }), "block");
  const admin = git(dir, ["rev-parse", "--absolute-git-dir"]);
  assert.equal(readdirSync(join(admin, "harness-kit", "outage")).length, 3);
});

test("without the CLI, the runner blocks each change only once and says once that commits went unchecked", () => {
  const { dir, run, verdict } = outageRepo();

  // Clean worktree, session began clean: nothing to judge, nothing said.
  assert.equal(run("claude", "session-start", { session_id: "read-only", source: "startup" }).status, 0);
  const clean = run("claude", "stop", { session_id: "read-only" });
  assert.equal(clean.status, 0);
  assert.equal(clean.stdout, "");
  assert.match(clean.stderr, /infrastructure failed \(HARNESS_KIT_CMD exited 1\).*as this session last recorded it/);
  assert.deepEqual(JSON.parse(run("cursor", "stop", { conversation_id: "read-only" }).stdout), {});

  // It commits: the worktree is clean again, but the commit was never checked. Said once.
  writeFileSync(join(dir, "committed.txt"), "committed in the session\n");
  git(dir, ["add", "."]);
  git(dir, ["-c", "user.name=Harness Kit Test", "-c", "user.email=harness-kit@example.test", "commit", "-qm", "session work"]);
  const committed = run("claude", "stop", { session_id: "read-only" });
  assert.equal(JSON.parse(committed.stdout).decision, undefined);
  assert.match(JSON.parse(committed.stdout).systemMessage, /only commits made in this session can be unverified/);
  assert.equal(verdict("claude", { session_id: "read-only" }), "quiet");

  // A session whose start the runner did not record cannot be told from that: one notice, then quiet.
  assert.equal(verdict("claude", { session_id: "unrecorded" }), "notice");
  assert.equal(verdict("claude", { session_id: "unrecorded" }), "quiet");
  assert.equal(verdict("codex", { session_id: "unrecorded" }), "notice");
  assert.equal(verdict("cursor", { conversation_id: "unrecorded", loop_count: 0 }), "notice");
  assert.equal(verdict("cursor", { conversation_id: "unrecorded", loop_count: 0 }), "quiet");

  // Undelivered change: blocked once, then allowed with the notice, then quiet. The client's re-run marker is not needed.
  writeFileSync(join(dir, "change.txt"), "dirty\n");
  const blocked = run("claude", "stop", { session_id: "dirty" });
  assert.equal(JSON.parse(blocked.stdout).decision, "block");
  assert.match(JSON.parse(blocked.stdout).reason, /blocks a change only once/);
  const again = run("claude", "stop", { session_id: "dirty" });
  assert.equal(JSON.parse(again.stdout).decision, undefined);
  assert.match(JSON.parse(again.stdout).systemMessage, /say in your reply that the change is not verified/);
  assert.equal(verdict("claude", { session_id: "dirty", stop_hook_active: true }), "quiet");
  assert.equal(verdict("claude", { session_id: "dirty" }), "quiet");

  // A new change is reported once more. A re-run the client marks never blocks twice in one turn.
  writeFileSync(join(dir, "change.txt"), "dirty again\n");
  assert.equal(verdict("claude", { session_id: "dirty" }), "block");
  writeFileSync(join(dir, "change.txt"), "and the Agent kept editing\n");
  assert.equal(verdict("claude", { session_id: "dirty", stop_hook_active: true }), "notice");
  assert.equal(verdict("claude", { session_id: "dirty" }), "quiet");
  writeFileSync(join(dir, "second.txt"), "one more\n");
  assert.equal(verdict("cursor", { conversation_id: "dirty", loop_count: 0 }), "block");
  assert.equal(verdict("cursor", { conversation_id: "dirty", loop_count: 1 }), "notice");
  assert.equal(verdict("cursor", { conversation_id: "dirty", loop_count: 0 }), "quiet");
  // A message that merely quotes the marker is not the client's flag.
  writeFileSync(join(dir, "third.txt"), "and another\n");
  assert.equal(verdict("claude", { session_id: "dirty", last_assistant_message: 'set \\"stop_hook_active\\": true' }), "block");
});

test("without the CLI and without a session id, the runner never passes a change in silence", () => {
  const { dir, run, verdict } = outageRepo();
  // Nothing to remember by: a clean worktree is noted every time, as before 0.10.0.
  assert.equal(run("claude", "session-start", { source: "startup" }).status, 0);
  assert.equal(verdict("claude", {}), "notice");
  assert.equal(verdict("claude", {}), "notice");
  // A change is blocked on every turn; the client's re-run marker bounds each turn to one block.
  writeFileSync(join(dir, "change.txt"), "dirty\n");
  assert.equal(verdict("claude", {}), "block");
  assert.equal(verdict("claude", { stop_hook_active: true }), "notice");
  assert.equal(verdict("claude", {}), "block");
  assert.equal(verdict("codex", {}), "block");
  assert.equal(verdict("cursor", { loop_count: 0 }), "block");
  assert.equal(verdict("cursor", { loop_count: 1 }), "notice");
  // An id the runner cannot read as plain text (escapes) is no id.
  assert.equal(verdict("claude", { session_id: 'odd\\"id' }), "block");
  assert.equal(verdict("claude", { session_id: 'odd\\"id' }), "block");
});

test("the outage state sees edits behind untracked entries git cannot hash", () => {
  const { dir, verdict } = outageRepo();
  // Sorted before the regular file: a dangling link, a nested repository, a directory-like entry.
  symlinkSync(join(dir, "nowhere"), join(dir, "a-dangling-link"));
  mkdirSync(join(dir, "b-nested"));
  execFileSync("git", ["init", "-q"], { cwd: join(dir, "b-nested") });
  writeFileSync(join(dir, "b-nested", "inner.txt"), "inner\n");
  writeFileSync(join(dir, "name with spaces.txt"), "spaces\n");
  writeFileSync(join(dir, "z-regular.txt"), "one\n");
  const session = { session_id: "awkward-names" };
  const objectsBefore = git(dir, ["count-objects", "-v"]);
  assert.equal(verdict("claude", session), "block");
  assert.equal(verdict("claude", session), "notice");
  assert.equal(verdict("claude", session), "quiet");
  // The same worktree gives the same state every time.
  for (let i = 0; i < 5; i++) assert.equal(verdict("claude", session), "quiet");

  // An edit to a file listed after them is still a change.
  writeFileSync(join(dir, "z-regular.txt"), "two\n");
  assert.equal(verdict("claude", session), "block");
  assert.equal(verdict("claude", session), "notice");
  writeFileSync(join(dir, "name with spaces.txt"), "spaces, edited\n");
  assert.equal(verdict("claude", session), "block");
  // Hashing the worktree leaves the object database alone.
  assert.equal(git(dir, ["count-objects", "-v"]), objectsBefore);
  assert.equal(git(dir, ["status", "--porcelain", "--", ".git"]), "");
});

// A host that starts hooks without the login shell's PATH (Cursor opened from
// the macOS Dock, a Remote-SSH server started by a non-interactive shell) gives
// the runner only system tools. The tests rebuild that: a PATH with just the
// tools the runner uses, and a HOME that decides where Node lives.
const RUNNER_TOOLS = ["git", "grep", "sed", "tr", "cat", "mktemp", "mkdir", "ls", "sort", "head", "tail", "cut", "tee", "rm", "rmdir", "sh", "sleep"];
function minimalHostEnv(home: string, extraPath: string[] = []): NodeJS.ProcessEnv {
  const tools = mkdtempSync(join(tmpdir(), "hk-hooks-tools-"));
  for (const tool of RUNNER_TOOLS) {
    const found = execFileSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" }).trim();
    symlinkSync(found, join(tools, tool));
  }
  return { HOME: home, PATH: [...extraPath, tools].join(":"), TMPDIR: tmpdir() };
}
const BASH = execFileSync("sh", ["-c", "command -v bash"], { encoding: "utf8" }).trim();
function fakeNpx(dir: string, body: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "npx"), `#!/bin/sh\ncat >/dev/null\n${body}\n`, { mode: 0o755 });
}
function runStop(dir: string, agent: string, env: NodeJS.ProcessEnv, payload: Record<string, unknown>) {
  const runner = join(dir, ".agents", "hooks", "harness-agent-hook.sh");
  return spawnSync(BASH, [runner, agent, "stop"], { cwd: dir, input: JSON.stringify(payload), encoding: "utf8", env });
}

test("without npx on PATH, the runner uses nvm's newest installed Node", () => {
  const dir = freshRepo();
  assert.equal(installHooksCmd(dir, { stop: true, agents: ["cursor"] }), 0);
  const home = mkdtempSync(join(tmpdir(), "hk-hooks-home-"));
  // Lexically v9 sorts after v20; the runner must compare versions numerically.
  fakeNpx(join(home, ".nvm", "versions", "node", "v9.11.2", "bin"), `printf '{"from":"v9"}\\n'`);
  fakeNpx(join(home, ".nvm", "versions", "node", "v20.10.0", "bin"), `printf '{"from":"v20"}\\n'`);
  const result = runStop(dir, "cursor", minimalHostEnv(home), { conversation_id: "gui", loop_count: 0 });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { from: "v20" });
});

test("without npx on PATH, the runner prefers the version nvm.sh selects", () => {
  const dir = freshRepo();
  assert.equal(installHooksCmd(dir, { stop: true, agents: ["claude"] }), 0);
  const home = mkdtempSync(join(tmpdir(), "hk-hooks-home-"));
  fakeNpx(join(home, ".nvm", "versions", "node", "v22.1.0", "bin"), `printf '{"from":"newest"}\\n'`);
  fakeNpx(join(home, "default-node", "bin"), `printf '{"from":"default"}\\n'`);
  writeFileSync(join(home, ".nvm", "nvm.sh"), 'PATH="$HOME/default-node/bin:$PATH"\nexport PATH\n');
  const result = runStop(dir, "claude", minimalHostEnv(home), { session_id: "gui" });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { from: "default" });
});

test("an npx already on PATH wins over the fallback locations", () => {
  const dir = freshRepo();
  assert.equal(installHooksCmd(dir, { stop: true, agents: ["cursor"] }), 0);
  const home = mkdtempSync(join(tmpdir(), "hk-hooks-home-"));
  fakeNpx(join(home, ".nvm", "versions", "node", "v22.1.0", "bin"), `printf '{"from":"nvm"}\\n'`);
  const onPath = join(mkdtempSync(join(tmpdir(), "hk-hooks-path-")), "bin");
  fakeNpx(onPath, `printf '{"from":"path"}\\n'`);
  const result = runStop(dir, "cursor", minimalHostEnv(home, [onPath]), { conversation_id: "terminal", loop_count: 0 });
  assert.deepEqual(JSON.parse(result.stdout), { from: "path" });
});

// stderr as npm 10, npm 6 and Node print it: each ends with a line that says
// where the log is or which Node ran, not what failed.
const NPM_ETARGET = `npm error code ETARGET
npm error notarget No matching version found for @erzhe/harness-kit@99.99.99.
npm error notarget In most cases you or one of your dependencies are requesting
npm error notarget a package version that doesn't exist.
npm error A complete log of this run can be found in: /home/user/.npm/_logs/2026-12-18T08_05_46_862Z-debug-0.log
`;
const NPM_ENOTFOUND = `npm error code ENOTFOUND
npm error syscall getaddrinfo
npm error errno ENOTFOUND
npm error network request to http://registry.invalid/@erzhe%2fharness-kit failed, reason: getaddrinfo ENOTFOUND registry.invalid
npm error network This is a problem related to network connectivity.
npm error network In most cases you are behind a proxy or have bad network settings.
npm error network
npm error network If you are behind a proxy, please make sure that the
npm error network 'proxy' config is set properly.  See: 'npm help config'
npm error A complete log of this run can be found in: /home/user/.npm/_logs/2026-12-18T08_11_37_602Z-debug-0.log
`;
const NPM6_E404 = `npm ERR! code E404
npm ERR! 404 Not Found - GET https://registry.npmjs.org/@erzhe%2fharness-kit - Not found
npm ERR! 404 
npm ERR! 404  '@erzhe/harness-kit@99.99.99' is not in this registry.
npm ERR! 404 You should bug the author to publish it (or use the name yourself!)

npm ERR! A complete log of this run can be found in:
npm ERR!     /Users/user/.npm/_logs/2026-12-18T08_00_00_000Z-debug-0.log
`;
const NODE_CRASH = `/home/user/.npm/_npx/0123456789abcdef/node_modules/@erzhe/harness-kit/dist/harness-kit.cjs:1
throw new Error("boom: cannot read manifest")
^

Error: boom: cannot read manifest
    at Object.<anonymous> (/home/user/.npm/_npx/0123456789abcdef/node_modules/@erzhe/harness-kit/dist/harness-kit.cjs:1:7)
    at Module._compile (node:internal/modules/cjs/loader:1554:14)

Node.js v22.23.1
`;

test("the runner tells the Agent why npx failed, not how npm or Node signed off", () => {
  const dir = freshRepo();
  assert.equal(installHooksCmd(dir, { stop: true, agents: ["claude", "cursor"] }), 0);
  const home = mkdtempSync(join(tmpdir(), "hk-hooks-home-"));
  const cases: Array<[string, string, RegExp]> = [
    ["npm ETARGET", NPM_ETARGET, /\(npx exited 1: npm ETARGET: notarget No matching version found for @erzhe\/harness-kit@99\.99\.99\.\); run npx/],
    ["npm ENOTFOUND", NPM_ENOTFOUND, /\(npx exited 1: npm ENOTFOUND: network request to http:\/\/registry\.invalid\/\S+ failed, reason: getaddrinfo ENOTFOUND registry\.invalid\); run npx/],
    ["npm 6 E404", NPM6_E404, /\(npx exited 1: npm E404: 404 Not Found - GET https:\/\/registry\.npmjs\.org\/\S+ - Not found\); run npx/],
    ["Node crash", NODE_CRASH, /\(npx exited 1: Error: boom: cannot read manifest\); run npx/],
  ];
  for (const [name, stderr, cause] of cases) {
    const bin = join(mkdtempSync(join(tmpdir(), "hk-hooks-path-")), "bin");
    const fixture = join(dirname(bin), "stderr.txt");
    writeFileSync(fixture, stderr);
    fakeNpx(bin, `cat '${fixture}' >&2\nexit 1`);
    for (const agent of ["claude", "cursor"]) {
      // An outage reports each change once: give every run a change of its own.
      writeFileSync(join(dir, "change.txt"), `${name} / ${agent}\n`);
      const result = runStop(dir, agent, minimalHostEnv(home, [bin]), { session_id: "dirty", conversation_id: "dirty", loop_count: 0 });
      assert.equal(result.status, 0, `${name} / ${agent}`);
      const body = JSON.parse(result.stdout);
      const message: string = agent === "cursor" ? body.followup_message : body.reason;
      assert.match(message, cause, `${name} / ${agent}`);
      assert.doesNotMatch(message, /A complete log|Node\.js v/, `${name} / ${agent}`);
      // The host log still gets npx's stderr, endings included.
      assert.equal(result.stderr, stderr, `${name} / ${agent}`);
    }
  }
});

test("a cause with quotes and backslashes reaches the Agent as valid JSON", (t) => {
  const dir = freshRepo();
  assert.equal(installHooksCmd(dir, { stop: true, agents: ["claude", "cursor"] }), 0);
  const failing = join(mkdtempSync(join(tmpdir(), "hk-hooks-path-")), "bin");
  fakeNpx(failing, `printf '%s\\n' '  ERR  cannot read "C:\\work\\repo"' >&2\nexit 2`);
  const emptyHome = mkdtempSync(join(tmpdir(), "hk-hooks-home-"));
  const failed = runStop(dir, "claude", minimalHostEnv(emptyHome, [failing]), { session_id: "dirty" });
  assert.equal(failed.status, 0);
  const reason = JSON.parse(failed.stdout).reason;
  assert.ok(reason.startsWith('harness-kit hook infrastructure failed (npx exited 2: ERR  cannot read "C:\\work\\repo"); run npx'), reason);
  assert.match(reason, /blocks a change only once/);

  // No Node anywhere the runner looks.
  if (["/opt/homebrew/bin/npx", "/usr/local/bin/npx"].some((path) => existsSync(path))) {
    t.diagnostic("skipped the missing-npx case: this machine has a system npx the runner would find");
    return;
  }
  writeFileSync(join(dir, "change.txt"), "a change the outage has not reported yet\n");
  const missing = runStop(dir, "cursor", minimalHostEnv(emptyHome), { conversation_id: "dirty", loop_count: 0 });
  assert.equal(missing.status, 0);
  assert.match(JSON.parse(missing.stdout).followup_message, /infrastructure failed \(npx is not on this hook's PATH .*without your shell environment\)/);
});

test("a host that kills a slow hook still logs npx's stderr, and the runner leaves no temp files", async () => {
  const dir = freshRepo();
  assert.equal(installHooksCmd(dir, { stop: true, agents: ["claude"] }), 0);
  const slow = join(mkdtempSync(join(tmpdir(), "hk-hooks-path-")), "bin");
  // npx says something and then hangs until the test lets it go (60 s at most, so nothing outlives a failed run).
  const release = join(dirname(slow), "release");
  fakeNpx(
    slow,
    `printf 'npm warn fetch retrying, slow registry\\n' >&2\ni=0\nwhile [ ! -e '${release}' ] && [ "$i" -lt 600 ]; do sleep 0.1; i=$((i + 1)); done\n: >'${release}.done'\nprintf '{}\\n'`,
  );
  const scratch = mkdtempSync(join(tmpdir(), "hk-hooks-tmp-"));
  const env = { ...minimalHostEnv(mkdtempSync(join(tmpdir(), "hk-hooks-home-")), [slow]), TMPDIR: scratch };
  const runner = join(dir, ".agents", "hooks", "harness-agent-hook.sh");
  const child = spawn(BASH, [runner, "claude", "stop"], { cwd: dir, env, stdio: ["pipe", "ignore", "pipe"] });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done) => child.on("close", (code, signal) => done({ code, signal })));
  child.stdin.end(JSON.stringify({ session_id: "slow" }));
  let stderr = "";
  // The host must have npx's words while npx is still running: wait for them,
  // not for a fixed time a loaded machine may need just to start the runner.
  const heard = await new Promise<boolean>((done) => {
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
      if (/slow registry/.test(stderr)) done(true);
    });
    child.on("close", () => done(false));
  });
  assert.ok(heard && !existsSync(`${release}.done`), `npx's stderr reached the host only after npx ended: ${JSON.stringify(stderr)}`);
  // The host gives up: SIGTERM, which the runner traps (exit 143) once its npx call returns.
  child.kill("SIGTERM");
  writeFileSync(release, "");
  const { code, signal } = await exited;
  assert.ok(code === 143 || signal === "SIGTERM", `status=${code} signal=${signal}`);
  assert.match(stderr, /npm warn fetch retrying, slow registry/);
  assert.deepEqual(readdirSync(scratch).filter((name) => name.startsWith("harness-kit-hook.")), []);
});

test("the runner header names both commands that write it", () => {
  const dir = freshRepo();
  assert.equal(installHooksCmd(dir, { stop: true, agents: ["claude"] }), 0);
  const runner = readFileSync(join(dir, ".agents", "hooks", "harness-agent-hook.sh"), "utf8");
  assert.match(runner.split("\n").slice(0, 4).join("\n"), /install-hooks; upgrade refreshes it in place\. Do not edit/);
  assert.doesNotMatch(runner, /Re-run install-hooks to update it/);
});

test("the runner hands the client's hook payload to the CLI unchanged", () => {
  const dir = freshRepo();
  assert.equal(installHooksCmd(dir, { stop: true, agents: ["claude"] }), 0);
  const fake = join(mkdtempSync(join(tmpdir(), "hk-hooks-fake-cli-")), "echo-stdin.sh");
  writeFileSync(fake, "#!/bin/sh\ncat\n", { mode: 0o755 });
  const payload = JSON.stringify({ session_id: "s-1", stop_hook_active: false });
  const result = spawnSync("bash", [join(dir, ".agents", "hooks", "harness-agent-hook.sh"), "claude", "stop"], {
    cwd: dir,
    input: payload,
    encoding: "utf8",
    env: { ...process.env, HARNESS_KIT_CMD: fake },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, `${payload}\n`);
});

test("installed outer commands still block when the shared runner is missing", () => {
  const dir = freshRepo();
  assert.equal(installHooksCmd(dir, { stop: true, agents: ["claude", "cursor", "codex"] }), 0);
  unlinkSync(join(dir, ".agents", "hooks", "harness-agent-hook.sh"));

  const claude = JSON.parse(readFileSync(join(dir, ".claude", "settings.json"), "utf8"));
  const claudeStart = spawnSync("bash", ["-lc", claude.hooks.SessionStart[0].hooks[0].command], {
    cwd: dir,
    input: "{}",
    encoding: "utf8",
  });
  assert.equal(claudeStart.status, 2);
  assert.match(claudeStart.stderr, /runner is missing/);

  const cursor = JSON.parse(readFileSync(join(dir, ".cursor", "hooks.json"), "utf8"));
  const cursorStop = spawnSync("bash", ["-lc", cursor.hooks.stop[0].command], { cwd: dir, input: "{}", encoding: "utf8" });
  assert.equal(cursorStop.status, 0);
  assert.match(JSON.parse(cursorStop.stdout).followup_message, /runner is missing/);

  const codex = JSON.parse(readFileSync(join(dir, ".codex", "hooks.json"), "utf8"));
  const codexStop = spawnSync("bash", ["-lc", codex.hooks.Stop[0].hooks[0].command], {
    cwd: dir,
    input: "{}",
    encoding: "utf8",
  });
  assert.equal(codexStop.status, 0);
  assert.equal(JSON.parse(codexStop.stdout).decision, "block");

  // A missing runner blocks a turn once, and the client's re-run is let through
  // with the same "not verified" notice the runner's own exits give.
  const stops = { claude: claude.hooks.Stop[0].hooks[0].command, codex: codex.hooks.Stop[0].hooks[0].command };
  assertStopFallbackBlocksOnce(dir, stops);
});

function assertStopFallbackBlocksOnce(dir: string, stops: { claude: string; codex: string }): void {
  for (const [agent, command] of Object.entries(stops)) {
    const fresh = spawnSync("bash", ["-lc", command], { cwd: dir, input: '{"session_id":"s","stop_hook_active":false}', encoding: "utf8" });
    assert.equal(fresh.status, 0, agent);
    assert.equal(JSON.parse(fresh.stdout).decision, "block", agent);
    assert.match(JSON.parse(fresh.stdout).reason, /pinned deliver command from AGENTS\.md manually\. If it cannot run here.*only once/, agent);
    const rerun = spawnSync("bash", ["-lc", command], { cwd: dir, input: '{"session_id":"s","stop_hook_active":true}', encoding: "utf8" });
    assert.equal(rerun.status, 0, agent);
    if (agent === "claude") {
      assert.match(JSON.parse(rerun.stdout).systemMessage, /Stop allowed WITHOUT a delivery check, so the change is not verified/);
      assert.equal(JSON.parse(rerun.stdout).decision, undefined);
    } else {
      assert.equal(rerun.stdout, "", agent);
      assert.match(rerun.stderr, /Stop allowed WITHOUT a delivery check, so the change is not verified/, agent);
    }
  }
}

test("a runner that fails after reading the hook input still blocks a turn only once", () => {
  const dir = freshRepo();
  assert.equal(installHooksCmd(dir, { stop: true, agents: ["claude", "codex"] }), 0);
  // What a crash (or a hand-edited runner) looks like to the client config:
  // stdin consumed, non-zero exit, nothing printed.
  writeFileSync(join(dir, ".agents", "hooks", "harness-agent-hook.sh"), "#!/bin/sh\ncat >/dev/null\nexit 1\n", { mode: 0o755 });
  const claude = JSON.parse(readFileSync(join(dir, ".claude", "settings.json"), "utf8"));
  const codex = JSON.parse(readFileSync(join(dir, ".codex", "hooks.json"), "utf8"));
  assertStopFallbackBlocksOnce(dir, { claude: claude.hooks.Stop[0].hooks[0].command, codex: codex.hooks.Stop[0].hooks[0].command });
});

test("the buffered Stop command hands the runner the client's hook input unchanged", () => {
  const dir = freshRepo();
  assert.equal(installHooksCmd(dir, { stop: true, agents: ["claude"] }), 0);
  const fake = join(mkdtempSync(join(tmpdir(), "hk-hooks-fake-cli-")), "echo-stdin.sh");
  writeFileSync(fake, "#!/bin/sh\ncat\n", { mode: 0o755 });
  const payload = JSON.stringify({ session_id: "s-1", stop_hook_active: false, last_assistant_message: "a\nb %s \\ done" });
  const command = JSON.parse(readFileSync(join(dir, ".claude", "settings.json"), "utf8")).hooks.Stop[0].hooks[0].command;
  const result = spawnSync("sh", ["-c", command], { cwd: dir, input: payload, encoding: "utf8", env: { ...process.env, HARNESS_KIT_CMD: fake } });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, `${payload}\n`);
});

test("Stop fallbacks from 0.7.1, 0.8.0 and 0.8.1 stay managed and are replaced in place", () => {
  for (const [release, legacy] of [["0.7.1", STOP_V071], ["0.8.0", STOP_V080], ["0.8.1", STOP_V081]] as const) {
    const dir = freshRepo();
    assert.equal(installHooksCmd(dir, { stop: true, agents: ["claude", "codex"] }), 0);
    for (const [agent, rel] of [["claude", ".claude/settings.json"], ["codex", ".codex/hooks.json"]] as const) {
      const path = join(dir, rel);
      const config = JSON.parse(readFileSync(path, "utf8"));
      const current = config.hooks.Stop[0].hooks[0].command;
      config.hooks.Stop[0].hooks[0].command = legacy(agent);
      assert.notEqual(legacy(agent), current, `${release} ${agent}`);
      writeFileSync(path, JSON.stringify(config, null, 2) + "\n");
      // A local override written ahead of these older commands is still theirs.
      config.hooks.Stop[0].hooks[0].command = `HARNESS_KIT_CMD=true ${legacy(agent)}`;
      writeFileSync(`${path}.override`, JSON.stringify(config));
    }
    assert.deepEqual(inspectAgentHookStatus(dir).configuredAgents, ["claude", "codex"], release);
    assert.equal(installHooksCmd(dir, { stop: true, agents: ["claude", "codex"] }), 0);
    for (const rel of [".claude/settings.json", ".codex/hooks.json"]) {
      const ours = JSON.parse(readFileSync(join(dir, rel), "utf8")).hooks.Stop.flatMap((group: any) => group.hooks)
        .filter((hook: any) => /harness-agent-hook\.sh/.test(hook.command));
      assert.equal(ours.length, 1, `${release} ${rel}`);
      assert.ok(ours[0].command.startsWith(BUFFERED_INPUT), `${release} ${rel}`);
    }
    for (const [agent, rel] of [["claude", ".claude/settings.json"], ["codex", ".codex/hooks.json"]] as const) {
      writeFileSync(join(dir, rel), readFileSync(join(dir, `${rel}.override`), "utf8"));
      assert.ok(inspectAgentHookStatus(dir).configuredAgents.includes(agent), `${release} ${agent} with a local override`);
    }
  }
});

test("the install-hooks command names the Codex user-dispatcher flag only in a linked worktree", () => {
  const dir = freshRepo();
  assert.match(installHooksCommand(dir, ["claude", "codex"]), / install-hooks --repo \. --stop --agents claude,codex$/);
  const linked = addLinkedWorktree(dir);
  assert.match(installHooksCommand(linked, ["codex"]), / --agents codex --allow-user-dispatcher$/);
  assert.doesNotMatch(installHooksCommand(linked, ["claude"]), /--allow-user-dispatcher/);
});

test("hook failure fallbacks never offer a bare harness-kit command, and 0.7.1 fallbacks are replaced in place", () => {
  const dir = freshRepo();
  assert.equal(installHooksCmd(dir, { stop: true, agents: ["claude"] }), 0);
  const settingsPath = join(dir, ".claude", "settings.json");
  const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
  const runner = readFileSync(join(dir, ".agents", "hooks", "harness-agent-hook.sh"), "utf8");
  for (const text of [JSON.stringify(settings), runner])
    assert.doesNotMatch(text, /run harness-kit (run-checks|verify|deliver)/);
  assert.match(settings.hooks.Stop[0].hooks[0].command, /run the pinned deliver command from AGENTS\.md manually/);
  assert.match(runner, /run npx -y @erzhe\/harness-kit@\d+\.\d+\.\d+\S* deliver manually/);

  // Simulate a 0.7.1 install: the unconditional Stop command and the old fallback wording.
  settings.hooks.SessionStart[0].hooks[0].command = settings.hooks.SessionStart[0].hooks[0].command.replace(
    "run the pinned deliver command from AGENTS.md manually",
    "run harness-kit run-checks and harness-kit verify manually",
  );
  settings.hooks.Stop[0].hooks[0].command = STOP_V071("claude");
  writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + "\n");
  assert.deepEqual(inspectAgentHookStatus(dir).configuredAgents, ["claude"]);

  assert.equal(installHooksCmd(dir, { stop: true, agents: ["claude"] }), 0);
  const reinstalled = JSON.parse(readFileSync(settingsPath, "utf8"));
  for (const event of ["SessionStart", "Stop"]) {
    const ours = reinstalled.hooks[event].flatMap((group: any) => group.hooks).filter((hook: any) => /harness-agent-hook\.sh/.test(hook.command));
    assert.equal(ours.length, 1, event);
    assert.match(ours[0].command, /pinned deliver command from AGENTS\.md/);
  }
});
