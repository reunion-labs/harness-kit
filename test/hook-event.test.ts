import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { installHooksCmd } from "../src/commands/install-hooks";
import { syncCmd } from "../src/commands/sync";
import { inspectAgentHookStatus } from "../src/hook-status";
import { readTaskRecord } from "../src/delivery";
import { manualValidationSession, recordValidationEvidence, startValidationSession } from "../src/validation-state";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const TSX = fileURLToPath(new URL("../node_modules/.bin/tsx", import.meta.url));

const MANIFEST = `spec: ai-harness/v0
identity:
  name: hook-fixture
  summary: lifecycle hook fixture
capabilities:
  test:
    run: 'node -e "if (process.env.HK_TEST_FAIL) { console.error(process.env.HK_TEST_MESSAGE); process.exit(1) }"'
modules:
  - name: core
    role: fixture code
    entry: [src/core.ts]
    owns: [src/**]
    tests: [test/**]
    checks: [test]
    test_touch: required
validation:
  required_coverage: [src/**]
  policies:
    test_touch_default: advisory
`;

function write(repo: string, rel: string, content: string): void {
  const abs = join(repo, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content);
}

function commit(repo: string, message: string): void {
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["-c", "user.name=Harness Test", "-c", "user.email=harness@example.test", "commit", "-qm", message], {
    cwd: repo,
  });
}

const LOCK = (version: string) =>
  JSON.stringify({
    schema: "ai-harness/upgrade-state/v1",
    package: "@erzhe/harness-kit",
    version,
    manifestSpec: "ai-harness/v0",
    appliedMigrations: ["upgrade-state-v1"],
  }) + "\n";

function fixture(manifest = MANIFEST): string {
  const repo = mkdtempSync(join(tmpdir(), "hk-hook-event-"));
  execFileSync("git", ["init", "-q"], { cwd: repo });
  write(repo, ".agents/manifest.yaml", manifest);
  write(repo, "src/core.ts", "export const value = 1;\n");
  write(repo, "test/core.test.ts", "// initial coverage\n");
  syncCmd(repo, { createEntry: true });
  commit(repo, "initial");
  return repo;
}

function hook(
  repo: string,
  agent: "claude" | "cursor" | "codex",
  event: "session-start" | "stop",
  payload: Record<string, unknown>,
  env: Record<string, string> = {},
): { status: number; stdout: string; stderr: string } {
  const result = spawnSync(TSX, [CLI, "hook-event", "--repo", repo, "--agent", agent, "--event", event], {
    cwd: repo,
    input: JSON.stringify(payload),
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
  return { status: result.status ?? -1, stdout: result.stdout, stderr: result.stderr };
}

function installedHook(
  repo: string,
  agent: "claude" | "cursor" | "codex",
  event: "session-start" | "stop",
  payload: Record<string, unknown>,
  env: Record<string, string> = {},
): { status: number; stdout: string; stderr: string } {
  const runner = join(repo, ".agents", "hooks", "harness-agent-hook.sh");
  const result = spawnSync("bash", [runner, agent, event], {
    cwd: repo,
    input: JSON.stringify(payload),
    encoding: "utf8",
    env: { ...process.env, HARNESS_KIT_CMD: `${TSX} ${CLI}`, ...env },
  });
  return { status: result.status ?? -1, stdout: result.stdout, stderr: result.stderr };
}

test("thin Stop without SessionStart asks for deliver, never a new session", () => {
  const repo = fixture();
  write(repo, ".agents/harness.lock.json", LOCK("1.2.3"));
  commit(repo, "pin harness");
  write(repo, "src/core.ts", "export const value = 2;\n");
  const claude = hook(repo, "claude", "stop", { session_id: "no-session-start" });
  assert.equal(claude.status, 0);
  assert.equal(JSON.parse(claude.stdout).decision, "block");
  // The block reason must be runnable without a global install: the lock-pinned npx form.
  // It names the gated root explicitly: from a nested target's directory, `--repo .` would deliver the wrong target.
  assert.ok(
    JSON.parse(claude.stdout).reason.includes(`Run: npx -y @erzhe/harness-kit@1.2.3 deliver --repo ${realpathSync(repo)}\n`),
    JSON.parse(claude.stdout).reason,
  );
  assert.doesNotMatch(JSON.parse(claude.stdout).reason, /Start a new agent session|SessionStart baseline/);

  const cursor = hook(repo, "cursor", "stop", { conversation_id: "no-session-start" });
  assert.equal(cursor.status, 0);
  assert.match(JSON.parse(cursor.stdout).followup_message, /npx -y @erzhe\/harness-kit@1\.2\.3 deliver/);
  assert.doesNotMatch(JSON.parse(cursor.stdout).followup_message, /Start a new agent session/);
});

test("execute-mode Stop applies deliver's inherited context-freshness rule", () => {
  const repo = fixture(`${MANIFEST}knowledge:
  - path: knowledge/policy.md
    authority: policy
    binds: [package.json]
`);
  write(repo, "package.json", '{ "name": "fixture", "version": "1.0.0" }\n');
  write(repo, ".agents/knowledge/policy.md", "# Policy\n");
  const review = spawnSync(TSX, [CLI, "record-context-review", "--repo", repo, "--path", "knowledge/policy.md", "--reason", "fixture"], {
    encoding: "utf8",
  });
  assert.equal(review.status, 0, review.stderr + review.stdout);
  commit(repo, "reviewed policy");
  // Mainline bumps the bound file without a review: stale before any task starts.
  write(repo, "package.json", '{ "name": "fixture", "version": "1.0.1" }\n');
  commit(repo, "bump");

  const executeEnv = { HARNESS_KIT_STOP_MODE: "execute" };
  const payload = { session_id: "inherited-session" };
  assert.equal(hook(repo, "codex", "session-start", payload, executeEnv).status, 0);
  write(repo, "src/core.ts", "export const value = 2;\n");
  write(repo, "test/core.test.ts", "// covers 2\n");
  const allowed = hook(repo, "codex", "stop", payload, executeEnv);
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.equal(allowed.stdout.trim(), "", allowed.stdout);

  // Touching the bound source inside the session makes the staleness this session's work.
  write(repo, "package.json", '{ "name": "fixture", "version": "1.0.2" }\n');
  const blocked = hook(repo, "codex", "stop", payload, executeEnv);
  assert.equal(JSON.parse(blocked.stdout).decision, "block");
  assert.match(JSON.parse(blocked.stdout).reason, /knowledge:agents:knowledge\/policy\.md/);
});

function evidenceJson(repo: string): any {
  const result = spawnSync(TSX, [CLI, "evidence", "--repo", repo, "--json"], { cwd: repo, encoding: "utf8" });
  return JSON.parse(result.stdout);
}

test("default thin Stop leaves lifecycle proof: SessionStart, each Stop, and the deliver stamp it accepted", () => {
  const repo = fixture();
  assert.equal(installHooksCmd(repo, { stop: true, agents: ["claude"] }), 0);
  commit(repo, "install lifecycle hooks");
  const payload = { session_id: "thin-proof" };
  assert.equal(hook(repo, "claude", "session-start", payload).status, 0);

  let body = evidenceJson(repo);
  assert.equal(body.lifecycle.agent, "claude");
  assert.equal(body.lifecycle.configurationCurrent, true);
  assert.equal(body.lifecycle.stop, null);
  assert.equal(body.hookActive, false);

  write(repo, "src/core.ts", "export const value = 2;\n");
  write(repo, "test/core.test.ts", "// covers 2\n");
  const blocked = hook(repo, "claude", "stop", payload);
  assert.equal(JSON.parse(blocked.stdout).decision, "block");
  body = evidenceJson(repo);
  assert.equal(body.lifecycle.stop.mode, "thin");
  assert.equal(body.lifecycle.stop.decision, "block");
  assert.equal(body.lifecycle.stop.reason, "no-stamp");
  assert.equal(body.hookActive, false);
  const blockedStatus = inspectAgentHookStatus(repo);
  assert.equal(blockedStatus.state, "degraded");
  assert.ok(blockedStatus.issues.some((issue) => /latest lifecycle evidence: claude Stop blocked \(no-stamp\)/.test(issue)));

  const delivered = spawnSync(TSX, [CLI, "deliver", "--repo", repo, "--json"], { cwd: repo, encoding: "utf8" });
  assert.equal(delivered.status, 0, delivered.stdout);
  const allowed = hook(repo, "claude", "stop", { ...payload, stop_hook_active: true });
  assert.equal(allowed.status, 0);
  assert.equal(allowed.stdout.trim(), "");

  body = evidenceJson(repo);
  assert.equal(body.hookActive, true, JSON.stringify(body.lifecycle));
  // The latest record is the deliver this session ran from its shell; the proof comes from the lifecycle session.
  assert.equal(body.agent, "claude");
  assert.equal(body.hookActiveSource, "lifecycle");
  assert.deepEqual(
    { kind: body.record.kind, agent: body.record.agent, hostSessionId: body.record.hostSessionId },
    { kind: "agent-deliver", agent: "claude", hostSessionId: "thin-proof" },
  );
  // The top-level configuration flag follows the hook proof, never false beside a current lifecycle.
  assert.equal(body.hookConfigurationCurrent, true);
  assert.equal(body.lifecycle.configurationCurrent, true);
  assert.equal(body.lifecycle.hostSessionId, "thin-proof");
  const text = spawnSync(TSX, [CLI, "evidence", "--repo", repo], { cwd: repo, encoding: "utf8" }).stdout;
  assert.match(text, /a command, not hook proof/);
  assert.match(text, /hook proof \(hookActive\): yes, from the lifecycle session/);
  assert.equal(body.lifecycle.stop.decision, "allow");
  assert.equal(body.lifecycle.stop.reason, "stamp");
  assert.equal(body.lifecycle.evidenceSource, "deliver-stamp");
  assert.equal(body.lifecycle.evidenceValid, true);
  // The stamp itself still comes from deliver: observing a Stop never moves the latest pointer.
  assert.equal(body.record.kind, "agent-deliver");
  assert.equal(body.stamp.status, "accepted");
  const active = inspectAgentHookStatus(repo);
  assert.equal(active.state, "active");
  assert.equal(active.evidenceAgent, "claude");

  // Another Stop still sees the same stamp, so recording observations cannot change decisions.
  assert.equal(hook(repo, "claude", "stop", payload).stdout.trim(), "");

  // A later edit makes the delivery stamp stale, not the hook proof: the hook
  // ran and accepted verified evidence under this configuration.
  write(repo, "src/core.ts", "export const value = 3;\n");
  const later = evidenceJson(repo);
  assert.equal(later.hookActive, true);
  assert.equal(later.lifecycle.evidencePassed, true);
  assert.equal(later.lifecycle.evidenceCurrent, false);
  assert.equal(later.lifecycle.evidenceValid, false);
  assert.equal(later.stamp.status, "stale");
  assert.equal(inspectAgentHookStatus(repo).state, "active");
});

test("a thin Stop on a clean tree is observed but is not gate proof", () => {
  const repo = fixture();
  assert.equal(installHooksCmd(repo, { stop: true, agents: ["claude"] }), 0);
  commit(repo, "install lifecycle hooks");
  const payload = { session_id: "thin-clean" };
  assert.equal(hook(repo, "claude", "session-start", payload).status, 0);
  assert.equal(hook(repo, "claude", "stop", payload).stdout.trim(), "");
  const body = evidenceJson(repo);
  assert.equal(body.lifecycle.stop.decision, "allow");
  assert.equal(body.lifecycle.stop.reason, "clean");
  assert.equal(body.lifecycle.evidenceSource, null);
  assert.equal(body.hookActive, false);
  assert.equal(inspectAgentHookStatus(repo).state, "configured");

  // A Stop without its SessionStart records nothing.
  assert.equal(hook(repo, "claude", "stop", { session_id: "never-started" }).stdout.trim(), "");
  assert.equal(evidenceJson(repo).lifecycle.session, body.lifecycle.session);
});

test("thin Stop allows clean trees and accepted deliver stamps", () => {
  const repo = fixture();
  // Clean: allow without SessionStart.
  const clean = hook(repo, "claude", "stop", { session_id: "clean-1" });
  assert.equal(clean.status, 0);
  assert.equal(clean.stdout.trim(), "");

  write(repo, "src/core.ts", "export const value = 2;\n");
  write(repo, "test/core.test.ts", "// covers 2\n");
  const blocked = hook(repo, "claude", "stop", { session_id: "dirty-1" });
  assert.equal(JSON.parse(blocked.stdout).decision, "block");

  const delivered = spawnSync(TSX, [CLI, "deliver", "--repo", repo, "--json"], {
    cwd: repo,
    encoding: "utf8",
  });
  assert.equal(delivered.status, 0, delivered.stderr + delivered.stdout);
  const allowed = hook(repo, "claude", "stop", { session_id: "dirty-1" });
  assert.equal(allowed.status, 0);
  assert.equal(allowed.stdout.trim(), "");
});

test("a SessionStart after an accepted worktree deliver does not hide the stamp that still covers the change", () => {
  const repo = fixture();
  write(repo, "src/core.ts", "export const value = 2;\n");
  write(repo, "test/core.test.ts", "// covers 2\n");
  // Delivered before any session existed: worktree scope, base HEAD.
  const delivered = spawnSync(TSX, [CLI, "deliver", "--repo", repo, "--json"], { cwd: repo, encoding: "utf8" });
  assert.equal(delivered.status, 0, delivered.stderr + delivered.stdout);
  assert.equal(JSON.parse(delivered.stdout).scope, "worktree");

  // SessionStart records a task at the same base; the same change stays accepted.
  assert.equal(hook(repo, "claude", "session-start", { session_id: "after-deliver" }).status, 0);
  const stop = hook(repo, "claude", "stop", { session_id: "after-deliver" });
  assert.equal(stop.status, 0);
  assert.equal(stop.stdout.trim(), "", stop.stdout);

  // A further change still needs a new deliver.
  write(repo, "src/extra.ts", "export const extra = 1;\n");
  assert.equal(JSON.parse(hook(repo, "claude", "stop", { session_id: "after-deliver" }).stdout).decision, "block");
});

test("execute mode: SessionStart base + Stop runs checks without demanding a new session", () => {
  const repo = fixture();
  writeFileSync(join(repo, ".git", "info", "exclude"), ".codex/\n");
  assert.equal(installHooksCmd(repo, { stop: true, agents: ["codex"] }), 0);
  commit(repo, "install lifecycle hooks");
  const payload = { session_id: "session-1" };
  const executeEnv = { HARNESS_KIT_STOP_MODE: "execute" };
  assert.equal(installedHook(repo, "codex", "session-start", payload, executeEnv).status, 0);

  write(repo, "src/core.ts", "export const value = 2;\n");
  write(repo, "test/core.test.ts", "// covers value 2\n");
  commit(repo, "task change");

  // Resumed SessionStart must keep the original task/session base.
  assert.equal(installedHook(repo, "codex", "session-start", payload, executeEnv).status, 0);

  const failed = installedHook(
    repo,
    "codex",
    "stop",
    { ...payload, stop_hook_active: true },
    { ...executeEnv, HK_TEST_FAIL: "1", HK_TEST_MESSAGE: "backend assertion exploded" },
  );
  assert.equal(failed.status, 0);
  assert.equal(JSON.parse(failed.stdout).decision, "block");
  const failedReason = JSON.parse(failed.stdout).reason as string;
  assert.match(failedReason, /check test failed/);
  assert.match(failedReason, /run: node -e/);
  assert.match(failedReason, /backend assertion exploded/);
  assert.doesNotMatch(failedReason, /Start a new agent session|Prove the lifecycle Hook in a fresh Agent session/);

  const passed = installedHook(repo, "codex", "stop", { ...payload, stop_hook_active: true }, executeEnv);
  assert.equal(passed.status, 0);
  assert.equal(passed.stdout, "");

  const evidence = spawnSync(TSX, [CLI, "evidence", "--repo", repo, "--json"], {
    cwd: repo,
    encoding: "utf8",
  });
  assert.equal(evidence.status, 0);
  const body = JSON.parse(evidence.stdout);
  assert.equal(body.evidence.status, "verified");
  assert.deepEqual(body.evidence.changed, ["src/core.ts", "test/core.test.ts"]);
  assert.equal(body.evidence.verifyPassed, true);
  assert.equal(body.stamp?.status, "accepted");
  assert.equal(body.lifecycle.stop.mode, "execute");
  assert.equal(body.lifecycle.stop.decision, "allow");
  assert.equal(body.lifecycle.stop.reason, "checks");
  assert.equal(body.lifecycle.evidenceSource, "run-checks");
  assert.equal(body.hookActive, true);
  assert.ok(Array.isArray(body.nextActions));
  assert.equal(
    body.nextActions.filter((a: { priority: string }) => a.priority === "required").length,
    0,
  );
  const hookStatus = inspectAgentHookStatus(repo);
  assert.equal(hookStatus.state, "active");
  assert.equal(hookStatus.evidenceAgent, "codex");
  const manual = manualValidationSession(repo, null, "manual-latest-pointer");
  recordValidationEvidence(repo, manual, {
    schema: "ai-harness/validation-evidence/v1",
    status: "verified",
    ok: true,
    requestedBase: "HEAD",
    resolvedBase: null,
    fingerprint: "stale-manual-fingerprint",
    changed: [],
    affected: [],
    checks: [],
    gaps: [],
    notes: [],
    waivers: [],
    errors: [],
    createdAt: new Date().toISOString(),
    runChecksStatus: "verified",
    verifyPassed: true,
  });
  assert.equal(inspectAgentHookStatus(repo).state, "active", "manual commands must not hide valid hook evidence");

  const hooksPath = join(repo, ".codex", "hooks.json");
  const originalHooks = readFileSync(hooksPath, "utf8");
  const overridden = JSON.parse(originalHooks);
  overridden.hooks.SessionStart[0].hooks[0].command =
    `HARNESS_KIT_CMD=true ${overridden.hooks.SessionStart[0].hooks[0].command}`;
  // The buffered Stop command reads stdin first; the override goes where the runner starts.
  overridden.hooks.Stop[0].hooks[0].command = overridden.hooks.Stop[0].hooks[0].command.replace(
    `printf '%s' "$INPUT" | bash `,
    `printf '%s' "$INPUT" | HARNESS_KIT_CMD=true bash `,
  );
  writeFileSync(hooksPath, JSON.stringify(overridden));
  assert.equal(inspectAgentHookStatus(repo).state, "degraded");
  const rebound = spawnSync(TSX, [CLI, "evidence", "--repo", repo, "--session", body.session, "--json"], {
    cwd: repo,
    encoding: "utf8",
  });
  assert.equal(rebound.status, 0, "delivery stamp remains valid even when it no longer proves Hook ACTIVE");
  assert.equal(JSON.parse(rebound.stdout).valid, true);
  assert.equal(JSON.parse(rebound.stdout).hookActive, false);
  writeFileSync(hooksPath, originalHooks);
  assert.equal(inspectAgentHookStatus(repo).state, "active");

  write(repo, "src/core.ts", "export const value = 3;\n");
  const stale = spawnSync(TSX, [CLI, "evidence", "--repo", repo, "--session", body.session, "--json"], {
    cwd: repo,
    encoding: "utf8",
  });
  assert.equal(stale.status, 1);
  assert.equal(JSON.parse(stale.stdout).stale, true);
  // The record no longer covers the change, but it still proves the hooks ran.
  assert.equal(JSON.parse(stale.stdout).lifecycle.evidenceCurrent, false);
  assert.equal(inspectAgentHookStatus(repo).state, "active");
});

test("Codex linked dispatcher: config change without code changes does not demand a new session", () => {
  const main = fixture();
  const linked = join(mkdtempSync(join(tmpdir(), "hk-hook-event-linked-parent-")), "linked");
  execFileSync("git", ["worktree", "add", "-q", "--detach", linked, "HEAD"], { cwd: main });
  const codexHome = mkdtempSync(join(tmpdir(), "hk-hook-event-codex-home-"));
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = codexHome;
  try {
    assert.equal(
      installHooksCmd(linked, { stop: true, agents: ["codex"], allowUserDispatcher: true }),
      0,
    );
    const dispatcher = join(codexHome, "harness-kit", "codex-linked-dispatch-v1.cjs");
    const env = { ...process.env, HARNESS_KIT_CMD: `${TSX} ${CLI}`, HARNESS_KIT_STOP_MODE: "execute" };
    const payload = JSON.stringify({ session_id: "linked-session" });
    const start = spawnSync(process.execPath, [dispatcher, "session-start"], {
      cwd: linked,
      input: payload,
      encoding: "utf8",
      env,
    });
    assert.equal(start.status, 0, start.stderr);

    writeFileSync(dispatcher, readFileSync(dispatcher, "utf8") + "// changed after SessionStart\n");
    // No repo code change → deliver no-change / thin allow path must not ask for a new session.
    const stop = spawnSync(process.execPath, [dispatcher, "stop"], {
      cwd: linked,
      input: payload,
      encoding: "utf8",
      env,
    });
    assert.equal(stop.status, 0, stop.stderr);
    if (stop.stdout.trim()) {
      const body = JSON.parse(stop.stdout);
      assert.doesNotMatch(body.reason ?? body.followup_message ?? "", /Start a new agent session/);
    }
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous;
  }
});

test("a hung verify contract is timed out early enough to return the client's blocking protocol", () => {
  const repo = fixture(`${MANIFEST}
contracts:
  - id: hung-contract
    kind: other
    desc: timeout fixture
    check: 'node -e "setTimeout(() => {}, 5000)"'
`);
  const payload = { session_id: "hung-verify" };
  assert.equal(hook(repo, "claude", "session-start", payload).status, 0);
  write(repo, "src/core.ts", "export const value = 2;\n");
  write(repo, "test/core.test.ts", "// covers value 2\n");

  const started = Date.now();
  const stopped = hook(repo, "claude", "stop", payload, {
    HARNESS_KIT_VERIFY_BUDGET_MS: "75",
    HARNESS_KIT_STOP_MODE: "execute",
  });
  assert.ok(Date.now() - started < 3_000, "hook returns before the client-level timeout");
  assert.equal(stopped.status, 0);
  const response = JSON.parse(stopped.stdout);
  assert.equal(response.decision, "block");
  assert.match(response.reason, /timed out|budget exhausted/);
});

test("a change is blocked once per session: the next Stop passes unverified with a notice, later ones stay quiet", () => {
  const repo = fixture();
  assert.equal(installHooksCmd(repo, { stop: true, agents: ["claude"] }), 0);
  commit(repo, "install lifecycle hooks");
  const payload = { session_id: "loop-exit" };
  assert.equal(hook(repo, "claude", "session-start", payload).status, 0);
  write(repo, "src/core.ts", "export const value = 2;\n");
  write(repo, "test/core.test.ts", "// covers 2\n");

  const first = hook(repo, "claude", "stop", payload);
  assert.equal(JSON.parse(first.stdout).decision, "block");
  assert.match(JSON.parse(first.stdout).reason, /blocked only once per session/);

  // Progress (any change) is still gated.
  write(repo, "test/core.test.ts", "// covers 2, again\n");
  const progressed = hook(repo, "claude", "stop", { ...payload, stop_hook_active: true });
  assert.equal(JSON.parse(progressed.stdout).decision, "block");

  // The Agent could not deliver and stopped again on the same change: allowed, never verified.
  const exited = hook(repo, "claude", "stop", { ...payload, stop_hook_active: true });
  assert.equal(exited.status, 0);
  const notice = JSON.parse(exited.stdout);
  assert.equal(notice.decision, undefined);
  assert.match(notice.systemMessage, /WITHOUT verified delivery/);
  const body = evidenceJson(repo);
  assert.equal(body.lifecycle.stop.decision, "allow");
  assert.equal(body.lifecycle.stop.reason, "loop-exit");
  assert.equal(body.hookActive, false);
  const status = inspectAgentHookStatus(repo);
  assert.equal(status.state, "degraded");
  assert.ok(status.issues.some((issue) => /ended without verified delivery \(loop-exit/.test(issue)), status.issues.join("; "));

  // Later turns on that same change (questions, reading code) are not stopped
  // again and get no second notice; the evidence still says it is unverified.
  for (const later of [payload, { ...payload, stop_hook_active: true }]) {
    const quiet = hook(repo, "claude", "stop", later);
    assert.equal(quiet.status, 0);
    assert.equal(quiet.stdout, "");
    assert.equal(quiet.stderr, "");
  }
  assert.equal(evidenceJson(repo).lifecycle.stop.reason, "loop-exit");
  assert.equal(evidenceJson(repo).hookActive, false);

  // Any further change is gated again.
  write(repo, "src/core.ts", "export const value = 3;\n");
  assert.equal(JSON.parse(hook(repo, "claude", "stop", payload).stdout).decision, "block");
});

test("the loop exit also covers a Stop without SessionStart and Cursor's loop_count", () => {
  const repo = fixture();
  write(repo, "src/core.ts", "export const value = 2;\n");
  const payload = { session_id: "mid-session-install" };
  assert.equal(JSON.parse(hook(repo, "claude", "stop", payload).stdout).decision, "block");
  // The exit does not depend on the client's re-run marker: a fresh turn on the
  // same change (the user interrupted, or the client sends no marker) is not blocked again.
  const exited = hook(repo, "claude", "stop", payload);
  assert.equal(JSON.parse(exited.stdout).decision, undefined);
  assert.match(JSON.parse(exited.stdout).systemMessage, /WITHOUT verified delivery/);
  assert.equal(hook(repo, "claude", "stop", { ...payload, stop_hook_active: true }).stdout, "");

  const cursor = { conversation_id: "cursor-loop" };
  assert.match(JSON.parse(hook(repo, "cursor", "stop", { ...cursor, loop_count: 0 }).stdout).followup_message, /deliver/);
  assert.deepEqual(JSON.parse(hook(repo, "cursor", "stop", { ...cursor, loop_count: 1 }).stdout), {});

  // Execute mode uses the same exit.
  const executeEnv = { HARNESS_KIT_STOP_MODE: "execute", HK_TEST_FAIL: "1", HK_TEST_MESSAGE: "red" };
  const codex = { session_id: "execute-loop" };
  assert.equal(hook(repo, "codex", "session-start", codex, executeEnv).status, 0);
  write(repo, "test/core.test.ts", "// covers 2\n");
  assert.equal(JSON.parse(hook(repo, "codex", "stop", codex, executeEnv).stdout).decision, "block");
  const codexExit = hook(repo, "codex", "stop", { ...codex, stop_hook_active: true }, executeEnv);
  assert.equal(codexExit.status, 0);
  assert.equal(codexExit.stdout.trim(), "");
  assert.match(codexExit.stderr, /WITHOUT verified delivery/);
});

test("a session that started under the previous runner is rebound when only Harness's own hook entries changed", () => {
  const repo = fixture();
  assert.equal(installHooksCmd(repo, { stop: true, agents: ["claude"] }), 0);
  commit(repo, "install lifecycle hooks");
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
  // What a 0.8.0 SessionStart left behind: another runner's fingerprint, no foreign-config fingerprint.
  const before = { session_id: "upgraded-mid-session" };
  startValidationSession({ repo, agent: "claude", sessionId: before.session_id, baseSha: head, initialFingerprint: "x", initialDirty: [], hookConfigFingerprint: "f".repeat(64) });
  write(repo, "src/core.ts", "export const value = 2;\n");
  write(repo, "test/core.test.ts", "// covers 2\n");
  assert.equal(spawnSync(TSX, [CLI, "deliver", "--repo", repo, "--json"], { cwd: repo, encoding: "utf8" }).status, 0);
  assert.equal(hook(repo, "claude", "stop", before).stdout.trim(), "");
  let body = evidenceJson(repo);
  assert.equal(body.lifecycle.configurationCurrent, true);
  assert.equal(body.lifecycle.stop.rebound, true);
  assert.equal(body.hookActive, true, JSON.stringify(body.lifecycle));
  assert.match(spawnSync(TSX, [CLI, "evidence", "--repo", repo], { cwd: repo, encoding: "utf8" }).stdout, /rebound to the hook configuration refreshed during the session/);

  // A third-party hook edit is not a Harness refresh: that session must prove it afresh.
  const other = { session_id: "third-party-edit" };
  startValidationSession({ repo, agent: "claude", sessionId: other.session_id, baseSha: head, initialFingerprint: "x", initialDirty: [], hookConfigFingerprint: "e".repeat(64) });
  const settingsPath = join(repo, ".claude", "settings.json");
  const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
  settings.hooks.Stop.unshift({ hooks: [{ type: "command", command: "echo third-party" }] });
  writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + "\n");
  assert.equal(spawnSync(TSX, [CLI, "deliver", "--repo", repo, "--json"], { cwd: repo, encoding: "utf8" }).status, 0);
  assert.equal(hook(repo, "claude", "stop", other).stdout.trim(), "");
  body = evidenceJson(repo);
  assert.equal(body.lifecycle.hostSessionId, "third-party-edit");
  assert.equal(body.lifecycle.configurationCurrent, false);
  assert.equal(body.lifecycle.stop.rebound, undefined);
  assert.equal(body.hookActive, false);
});

test("a 0.8.1 session records its foreign hook config and is rebound after an in-session refresh", () => {
  const repo = fixture();
  assert.equal(installHooksCmd(repo, { stop: true, agents: ["claude"] }), 0);
  const settingsPath = join(repo, ".claude", "settings.json");
  const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
  // Start from the 0.8.1 Stop command (still a managed entry).
  settings.hooks.Stop[0].hooks[0].command =
    `bash "$(git rev-parse --show-toplevel)/.agents/hooks/harness-agent-hook.sh" claude stop || ` +
    `grep -Eq '"stop_hook_active"[[:space:]]*:[[:space:]]*true' || ` +
    `printf '%s\\n' '{"decision":"block","reason":"harness-kit hook runner is missing or failed; run the pinned deliver command from AGENTS.md manually"}'`;
  writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + "\n");
  commit(repo, "older managed fallback");
  const payload = { session_id: "refresh-in-session" };
  assert.equal(hook(repo, "claude", "session-start", payload).status, 0);
  // Until this turn's Stop runs there is no hook proof; the text says which Stop gives it.
  assert.match(
    spawnSync(TSX, [CLI, "evidence", "--repo", repo], { cwd: repo, encoding: "utf8" }).stdout,
    /no Stop observed yet \(the Stop that ends this turn judges the stamp/,
  );
  // Reinstall during the session (what upgrade's refresh does): only managed bytes change.
  assert.equal(installHooksCmd(repo, { stop: true, agents: ["claude"] }), 0);
  write(repo, "src/core.ts", "export const value = 2;\n");
  write(repo, "test/core.test.ts", "// covers 2\n");
  assert.equal(spawnSync(TSX, [CLI, "deliver", "--repo", repo, "--json"], { cwd: repo, encoding: "utf8" }).status, 0);
  assert.equal(hook(repo, "claude", "stop", payload).stdout.trim(), "");
  const body = evidenceJson(repo);
  assert.equal(body.lifecycle.stop.rebound, true);
  assert.equal(body.hookActive, true);
});

test("a deliver the Agent ran from its own shell names the session whose task record scoped it", () => {
  const repo = fixture();
  const payload = { session_id: "shell-deliver" };
  assert.equal(hook(repo, "claude", "session-start", payload).status, 0);
  write(repo, "src/core.ts", "export const value = 2;\n");
  write(repo, "test/core.test.ts", "// covers 2\n");
  assert.equal(spawnSync(TSX, [CLI, "deliver", "--repo", repo, "--json"], { cwd: repo, encoding: "utf8" }).status, 0);
  let body = evidenceJson(repo);
  // Top-level agent / createdAt name the delivering session and this evidence,
  // not the worktree's manual record file, which an earlier task created.
  assert.deepEqual(
    { agent: body.agent, kind: body.record.kind, recordAgent: body.record.agent, hostSessionId: body.record.hostSessionId },
    { agent: "claude", kind: "agent-deliver", recordAgent: "claude", hostSessionId: "shell-deliver" },
  );
  assert.deepEqual(body.record.deliveredIn, { agent: "claude", hostSessionId: "shell-deliver" });
  assert.equal(body.createdAt, body.evidence.createdAt);
  assert.equal(body.record.createdAt, body.evidence.createdAt);
  assert.equal(body.stamp.session, body.session);
  let text = spawnSync(TSX, [CLI, "evidence", "--repo", repo], { cwd: repo, encoding: "utf8" }).stdout;
  assert.match(text, /agent: claude\n/);
  assert.match(text, /\(this worktree's deliver record\)/);
  assert.match(text, /stamp source: deliver run by claude session shell-deliver \(its task record scoped this change\) — a command, not hook proof/);

  // A later session's deliver is its own: the shared record file keeps its first time only.
  const firstRecordAt = body.record.sessionCreatedAt;
  assert.equal(hook(repo, "claude", "session-start", { session_id: "next-session" }).status, 0);
  write(repo, "src/core.ts", "export const value = 3;\n");
  write(repo, "test/core.test.ts", "// covers 3\n");
  assert.equal(spawnSync(TSX, [CLI, "deliver", "--repo", repo, "--json"], { cwd: repo, encoding: "utf8" }).status, 0);
  body = evidenceJson(repo);
  assert.equal(body.record.hostSessionId, "next-session");
  assert.equal(body.record.sessionCreatedAt, firstRecordAt);
  assert.notEqual(body.createdAt, firstRecordAt);

  // Without a session's task record (manual task-start), it is a plain manual deliver.
  assert.equal(spawnSync(TSX, [CLI, "task-start", "--repo", repo], { cwd: repo, encoding: "utf8" }).status, 0);
  write(repo, "src/core.ts", "export const value = 4;\n");
  write(repo, "test/core.test.ts", "// covers 4\n");
  assert.equal(spawnSync(TSX, [CLI, "deliver", "--repo", repo, "--json"], { cwd: repo, encoding: "utf8" }).status, 0);
  body = evidenceJson(repo);
  assert.deepEqual(
    { agent: body.agent, kind: body.record.kind, hostSessionId: body.record.hostSessionId, deliveredIn: body.record.deliveredIn },
    { agent: "manual", kind: "manual-deliver", hostSessionId: null, deliveredIn: null },
  );
  text = spawnSync(TSX, [CLI, "evidence", "--repo", repo], { cwd: repo, encoding: "utf8" }).stdout;
  assert.match(text, /stamp source: deliver\/manual — this record is not hook proof/);
});

test("a conversation that changed nothing is never blocked, even over undelivered changes it found", () => {
  const repo = fixture();
  assert.equal(installHooksCmd(repo, { stop: true, agents: ["claude", "cursor"] }), 0);
  commit(repo, "install lifecycle hooks");
  // An earlier session left an undelivered change behind.
  write(repo, "src/core.ts", "export const value = 2;\n");
  write(repo, "notes.txt", "untracked scratch\n");

  const payload = { session_id: "questions-only" };
  assert.equal(hook(repo, "claude", "session-start", payload).status, 0);
  for (let turn = 0; turn < 3; turn++) {
    const stop = hook(repo, "claude", "stop", payload);
    assert.equal(stop.status, 0);
    assert.equal(stop.stdout, "", "no block and no message");
    assert.equal(stop.stderr, "");
  }
  const body = evidenceJson(repo);
  assert.equal(body.lifecycle.stop.decision, "allow");
  assert.equal(body.lifecycle.stop.reason, "unchanged");
  // Not blocking is not proof: the hook never saw gate evidence.
  assert.equal(body.hookActive, false);
  assert.notEqual(inspectAgentHookStatus(repo).state, "degraded");

  const cursor = { conversation_id: "questions-only" };
  assert.equal(hook(repo, "cursor", "session-start", cursor).status, 0);
  assert.deepEqual(JSON.parse(hook(repo, "cursor", "stop", { ...cursor, loop_count: 0 }).stdout), {});

  // The moment this conversation changes the worktree, the whole change is gated.
  for (const [rel, content] of [
    ["src/core.ts", "export const value = 3;\n"],
    ["notes.txt", "untracked scratch, edited\n"],
  ] as const) {
    const edited = fixtureSession(repo, `edit-${rel}`);
    write(repo, rel, content);
    const blocked = hook(repo, "claude", "stop", edited);
    assert.equal(JSON.parse(blocked.stdout).decision, "block", rel);
    assert.match(JSON.parse(blocked.stdout).reason, /no matching accepted delivery stamp/);
  }

  // So is a commit of what it found: the content is the same, the delivery is new.
  const committing = fixtureSession(repo, "commit-what-was-there");
  commit(repo, "commit the leftover change");
  assert.equal(JSON.parse(hook(repo, "claude", "stop", committing).stdout).decision, "block");
});

function fixtureSession(repo: string, sessionId: string, source?: string): { session_id: string } {
  const payload = { session_id: sessionId };
  assert.equal(hook(repo, "claude", "session-start", source ? { ...payload, source } : payload).status, 0);
  return payload;
}

function deliver(repo: string): void {
  const delivered = spawnSync(TSX, [CLI, "deliver", "--repo", repo, "--json"], { cwd: repo, encoding: "utf8" });
  assert.equal(delivered.status, 0, delivered.stdout);
  assert.equal(JSON.parse(delivered.stdout).status, "accepted");
}

function head(repo: string): string {
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
}

function stopVerdict(repo: string, payload: Record<string, unknown>): string {
  const stop = hook(repo, "claude", "stop", payload);
  assert.equal(stop.status, 0);
  if (!stop.stdout) return "quiet";
  const body = JSON.parse(stop.stdout);
  return body.decision === "block" ? "block" : body.systemMessage ? "notice" : "other";
}

test("undoing its own edits leaves a conversation with nothing to deliver", () => {
  const repo = fixture();
  write(repo, "src/core.ts", "export const value = 2;\n");
  const payload = fixtureSession(repo, "edit-then-revert");
  write(repo, "src/core.ts", "export const value = 3;\n");
  assert.equal(JSON.parse(hook(repo, "claude", "stop", payload).stdout).decision, "block");
  write(repo, "src/core.ts", "export const value = 2;\n");
  assert.equal(hook(repo, "claude", "stop", payload).stdout, "");
  assert.equal(evidenceJson(repo).lifecycle.stop.reason, "unchanged");
});

test("execute mode does not rerun the checks for a conversation that changed nothing", () => {
  const repo = fixture();
  write(repo, "src/core.ts", "export const value = 2;\n");
  const env = { HARNESS_KIT_STOP_MODE: "execute", HK_TEST_FAIL: "1", HK_TEST_MESSAGE: "red" };
  const payload = { session_id: "execute-unchanged" };
  assert.equal(hook(repo, "codex", "session-start", payload, env).status, 0);
  const quiet = hook(repo, "codex", "stop", payload, env);
  assert.equal(quiet.status, 0);
  assert.equal(quiet.stdout, "");
  assert.equal(evidenceJson(repo).lifecycle.stop.reason, "unchanged");
  write(repo, "test/core.test.ts", "// covers 2\n");
  assert.equal(JSON.parse(hook(repo, "codex", "stop", payload, env).stdout).decision, "block");
});

test("a SessionStart the client repeats for the same session keeps the task base", () => {
  const repo = fixture();
  const payload = fixtureSession(repo, "resumed");
  const base = readTaskRecord(repo)?.baseSha;
  assert.ok(base);
  write(repo, "src/core.ts", "export const value = 2;\n");
  write(repo, "test/core.test.ts", "// covers 2\n");
  commit(repo, "work committed mid-session");

  // Resume or context compaction: same session id, SessionStart fires again.
  assert.equal(hook(repo, "claude", "session-start", payload).status, 0);
  assert.equal(readTaskRecord(repo)?.baseSha, base, "the committed work stays in the delivery scope");
  const stop = hook(repo, "claude", "stop", payload);
  assert.equal(JSON.parse(stop.stdout).decision, "block");
  assert.match(JSON.parse(stop.stdout).reason, /scope=task .*changed=2 file\(s\)/);

  // A different session still starts its own task at the current HEAD.
  fixtureSession(repo, "next-task");
  assert.notEqual(readTaskRecord(repo)?.baseSha, base);
});

test("a SessionStart the client repeats does not hide a delivery that was already accepted", () => {
  // Committed work: delivered, then the client compacts the conversation.
  const repo = fixture();
  const payload = fixtureSession(repo, "delivered-then-compacted", "startup");
  write(repo, "src/core.ts", "export const value = 2;\n");
  write(repo, "test/core.test.ts", "// covers 2\n");
  commit(repo, "work");
  deliver(repo);
  assert.equal(stopVerdict(repo, payload), "quiet");
  fixtureSession(repo, "delivered-then-compacted", "compact");
  assert.equal(stopVerdict(repo, payload), "quiet", "nothing changed since the accepted delivery");
  assert.equal(evidenceJson(repo).lifecycle.stop.reason, "stamp");
  assert.equal(evidenceJson(repo).stamp.status, "accepted");

  // Uncommitted work, and a repeat without a source.
  const dirty = fixture();
  const session = fixtureSession(dirty, "delivered-uncommitted");
  write(dirty, "src/core.ts", "export const value = 2;\n");
  write(dirty, "test/core.test.ts", "// covers 2\n");
  deliver(dirty);
  assert.equal(stopVerdict(dirty, session), "quiet");
  fixtureSession(dirty, "delivered-uncommitted");
  assert.equal(stopVerdict(dirty, session), "quiet");

  // Nor does another session's repeated SessionStart take the stamp away from this one.
  const other = fixtureSession(dirty, "bystander", "startup");
  fixtureSession(dirty, "bystander", "compact");
  assert.equal(stopVerdict(dirty, session), "quiet");
  assert.equal(stopVerdict(dirty, other), "quiet");
});

test("a resumed session that had settled starts over from the current HEAD; a compacted one keeps its base", () => {
  const repo = fixture();
  const upstream = (n: number) => {
    write(repo, "src/core.ts", `export const value = ${n};\n`);
    write(repo, "test/core.test.ts", `// covers ${n}\n`);
    commit(repo, `work ${n}`);
  };

  // Questions only; then someone else's commits arrive outside the session (git pull), and it is resumed.
  const asked = fixtureSession(repo, "asked-then-resumed", "startup");
  assert.equal(stopVerdict(repo, asked), "quiet");
  upstream(2);
  fixtureSession(repo, "asked-then-resumed", "resume");
  assert.equal(readTaskRecord(repo)?.baseSha, head(repo), "the task starts over at the HEAD it resumed on");
  assert.equal(stopVerdict(repo, asked), "quiet", "those commits are not this conversation's");
  assert.equal(evidenceJson(repo).lifecycle.stop.reason, "clean");
  // What it does from here is gated as in any new session.
  write(repo, "src/core.ts", "export const value = 20;\n");
  assert.equal(stopVerdict(repo, asked), "block");
  execFileSync("git", ["checkout", "-q", "--", "src/core.ts"], { cwd: repo });

  // Its own committed, undelivered work: a resume does not let it leave the scope.
  const own = fixtureSession(repo, "own-work-then-resumed", "startup");
  const ownBase = readTaskRecord(repo)?.baseSha;
  upstream(3);
  assert.equal(stopVerdict(repo, own), "block");
  fixtureSession(repo, "own-work-then-resumed", "resume");
  assert.equal(readTaskRecord(repo)?.baseSha, ownBase);
  assert.equal(stopVerdict(repo, own), "notice", "still undelivered: said once, never passed as clean");

  // A compaction is the middle of the work, however settled the last Stop was.
  const compacted = fixtureSession(repo, "settled-then-compacted", "startup");
  assert.equal(stopVerdict(repo, compacted), "quiet");
  const compactedBase = readTaskRecord(repo)?.baseSha;
  upstream(4);
  fixtureSession(repo, "settled-then-compacted", "compact");
  assert.equal(readTaskRecord(repo)?.baseSha, compactedBase);
  assert.equal(stopVerdict(repo, compacted), "block");

  // A client that does not say why it repeats SessionStart is treated like a compaction.
  const unsaid = fixtureSession(repo, "settled-then-repeated");
  assert.equal(stopVerdict(repo, unsaid), "quiet");
  const unsaidBase = readTaskRecord(repo)?.baseSha;
  upstream(5);
  fixtureSession(repo, "settled-then-repeated");
  assert.equal(readTaskRecord(repo)?.baseSha, unsaidBase);
  assert.equal(stopVerdict(repo, unsaid), "block");

  // A resume onto a worktree with changes keeps the base too: they may be its own.
  const leftover = fixtureSession(repo, "settled-then-resumed-dirty", "startup");
  assert.equal(stopVerdict(repo, leftover), "quiet");
  const leftoverBase = readTaskRecord(repo)?.baseSha;
  write(repo, "src/core.ts", "export const value = 6;\n");
  fixtureSession(repo, "settled-then-resumed-dirty", "resume");
  assert.equal(readTaskRecord(repo)?.baseSha, leftoverBase);
  assert.equal(stopVerdict(repo, leftover), "block");
});

test("when the change scope cannot be resolved, the guard still tells one change from the next", () => {
  const repo = fixture();
  const payload = fixtureSession(repo, "lost-task-base");
  // The task base commit is amended away and pruned.
  write(repo, "src/core.ts", "export const value = 2;\n");
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["-c", "user.name=Harness Test", "-c", "user.email=harness@example.test", "commit", "-q", "--amend", "-m", "amended"], { cwd: repo });
  execFileSync("git", ["reflog", "expire", "--expire=now", "--all"], { cwd: repo });
  execFileSync("git", ["gc", "-q", "--prune=now"], { cwd: repo });

  write(repo, "src/core.ts", "export const value = 3;\n");
  const first = hook(repo, "claude", "stop", payload);
  assert.equal(JSON.parse(first.stdout).decision, "block");
  assert.match(JSON.parse(first.stdout).reason, /cannot resolve changes/);
  assert.equal(stopVerdict(repo, payload), "notice");
  assert.equal(stopVerdict(repo, payload), "quiet");

  // Every further change is a change: blocked once each, never waved through by the old guard.
  for (const value of [4, 5]) {
    write(repo, "src/core.ts", `export const value = ${value};\n`);
    assert.equal(stopVerdict(repo, payload), "block", `value ${value}`);
    assert.equal(stopVerdict(repo, payload), "notice", `value ${value}`);
  }

  // Execute mode names the change the same way.
  const env = { HARNESS_KIT_STOP_MODE: "execute" };
  const codex = { session_id: "lost-task-base-execute" };
  write(repo, "src/core.ts", "export const value = 6;\n");
  assert.equal(JSON.parse(hook(repo, "codex", "stop", codex, env).stdout).decision, "block");
  assert.equal(hook(repo, "codex", "stop", codex, env).stdout, "");
  write(repo, "src/core.ts", "export const value = 7;\n");
  assert.equal(JSON.parse(hook(repo, "codex", "stop", codex, env).stdout).decision, "block");
});

test("a conversation the hook first sees after it already ran does not get its own changes as the state it found", () => {
  for (const source of ["compact", "resume", "fork"]) {
    const repo = fixture();
    // Its own edit, made before the hook had any record of it (hooks installed
    // mid-session, an outage at its first SessionStart, or a fork under a new id).
    write(repo, "src/core.ts", "export const value = 2;\n");
    const payload = fixtureSession(repo, `first-seen-${source}`, source);
    assert.equal(stopVerdict(repo, payload), "block", source);
    assert.equal(stopVerdict(repo, payload), "notice", source);
    assert.equal(stopVerdict(repo, payload), "quiet", source);
  }

  // With a clean worktree at that point there is nothing to mistake: questions stay quiet, edits are gated.
  const clean = fixture();
  const resumed = fixtureSession(clean, "first-seen-clean", "resume");
  assert.equal(stopVerdict(clean, resumed), "quiet");
  write(clean, "src/core.ts", "export const value = 2;\n");
  assert.equal(stopVerdict(clean, resumed), "block");

  // A conversation that begins now takes what it finds as found.
  for (const source of ["startup", "clear"]) {
    const repo = fixture();
    write(repo, "src/core.ts", "export const value = 2;\n");
    assert.equal(stopVerdict(repo, fixtureSession(repo, `begins-${source}`, source)), "quiet", source);
  }
});

test("a session that makes the repository's first commit still gets a task base", () => {
  const repo = mkdtempSync(join(tmpdir(), "hk-hook-event-unborn-"));
  execFileSync("git", ["init", "-q"], { cwd: repo });
  write(repo, ".agents/manifest.yaml", MANIFEST);
  write(repo, "src/core.ts", "export const value = 1;\n");
  write(repo, "test/core.test.ts", "// initial coverage\n");
  syncCmd(repo, { createEntry: true });
  const payload = fixtureSession(repo, "first-commit", "startup");
  assert.equal(readTaskRecord(repo), null, "no commit to start from yet");

  commit(repo, "first commit");
  fixtureSession(repo, "first-commit", "compact");
  assert.equal(readTaskRecord(repo)?.baseSha, head(repo));

  write(repo, "src/core.ts", "export const value = 2;\n");
  write(repo, "test/core.test.ts", "// covers 2\n");
  commit(repo, "second commit");
  assert.equal(stopVerdict(repo, payload), "block", "work committed after the first commit is in scope");
});

test("staging or committing the delivered content does not undo the delivery", () => {
  const repo = fixture();
  assert.equal(installHooksCmd(repo, { stop: true, agents: ["claude"] }), 0);
  commit(repo, "install lifecycle hooks");
  const payload = fixtureSession(repo, "deliver-then-commit", "startup");
  write(repo, "src/core.ts", "export const value = 2;\n");
  write(repo, "test/core.test.ts", "// covers 2\n");
  write(repo, "src/extra.ts", "export const extra = 1;\n");
  deliver(repo);

  // git add, then git commit: other Git layers, the same bytes the checks ran on.
  execFileSync("git", ["add", "."], { cwd: repo });
  assert.equal(stopVerdict(repo, payload), "quiet", "after git add");
  assert.equal(evidenceJson(repo).lifecycle.stop.reason, "stamp");
  commit(repo, "the delivered work");
  assert.equal(stopVerdict(repo, payload), "quiet", "after git commit");
  const body = evidenceJson(repo);
  assert.equal(body.lifecycle.stop.reason, "stamp");
  assert.equal(body.lifecycle.evidenceSource, "deliver-stamp");
  assert.equal(body.hookActive, true);
  // deliver and evidence keep their own, exact rule.
  assert.equal(body.stamp.status, "stale");

  // Only the same bytes: an edit, a deleted file or a new file is a new change.
  write(repo, "src/core.ts", "export const value = 3;\n");
  assert.equal(stopVerdict(repo, payload), "block");
  write(repo, "src/core.ts", "export const value = 2;\n");
  assert.equal(stopVerdict(repo, payload), "quiet", "back to the delivered bytes");
  write(repo, "src/more.ts", "export const more = 1;\n");
  assert.equal(stopVerdict(repo, payload), "block");
});

test("staging other bytes than the delivered file holds is not a delivery", () => {
  const repo = fixture();
  const payload = fixtureSession(repo, "deliver-then-stage-something-else", "startup");
  write(repo, "src/core.ts", "export const value = 2;\n");
  write(repo, "test/core.test.ts", "// covers 2\n");
  deliver(repo);
  assert.equal(stopVerdict(repo, payload), "quiet");
  // The index gets 99; the file on disk goes back to the delivered 2.
  write(repo, "src/core.ts", "export const value = 99;\n");
  execFileSync("git", ["add", "src/core.ts"], { cwd: repo });
  write(repo, "src/core.ts", "export const value = 2;\n");
  assert.equal(stopVerdict(repo, payload), "block", "what would be committed was never checked");
});

test("a delivery stamp without a content fingerprint is matched exactly, as before 0.10.0", () => {
  const repo = fixture();
  const payload = fixtureSession(repo, "old-stamp", "startup");
  write(repo, "src/core.ts", "export const value = 2;\n");
  write(repo, "test/core.test.ts", "// covers 2\n");
  deliver(repo);
  // Strip the field the way an older CLI would have written the record.
  const dir = join(execFileSync("git", ["rev-parse", "--absolute-git-dir"], { cwd: repo, encoding: "utf8" }).trim(), "harness-kit", "validation");
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const record = JSON.parse(readFileSync(path, "utf8"));
    if (!record.lastEvidence?.contentFingerprint) continue;
    delete record.lastEvidence.contentFingerprint;
    writeFileSync(path, JSON.stringify(record));
  }
  assert.equal(stopVerdict(repo, payload), "quiet", "unmoved, the stamp still covers the change");
  execFileSync("git", ["add", "."], { cwd: repo });
  assert.equal(stopVerdict(repo, payload), "block");
});

// ── a change the previous session left unverified (0.10.1) ─────────────────

/** A session that edits, commits, is blocked once and then let go unverified. Returns the base it started from. */
function leaveUnverified(repo: string, sessionId: string, agent: "claude" | "cursor" | "codex" = "claude", commitIt = true): string {
  const base = head(repo);
  const payload = agent === "cursor" ? { conversation_id: sessionId } : { session_id: sessionId };
  assert.equal(hook(repo, agent, "session-start", payload).status, 0);
  write(repo, "src/core.ts", `export const value = "${sessionId}";\n`);
  write(repo, "test/core.test.ts", `// covers ${sessionId}\n`);
  if (commitIt) commit(repo, `work of ${sessionId}`);
  const blocked = hook(repo, agent, "stop", { ...payload, loop_count: 0 });
  assert.match(blocked.stdout, /deliver/, "blocked once");
  assert.equal(hook(repo, agent, "stop", { ...payload, stop_hook_active: true, loop_count: 1 }).status, 0, "then let go, unverified");
  return base;
}

test("a new session is told once about the change the previous one left unverified, and is never blocked for it", () => {
  const repo = fixture();
  write(repo, ".agents/harness.lock.json", LOCK("1.2.3"));
  syncCmd(repo, {}); // the generated files name the pinned CLI
  commit(repo, "pin harness");
  const base = leaveUnverified(repo, "left-broken");
  const command = `npx -y @erzhe/harness-kit@1.2.3 deliver --repo ${realpathSync(repo)} --base ${base}`;

  const next = { session_id: "next-day" };
  const started = hook(repo, "claude", "session-start", { ...next, source: "startup" });
  assert.equal(started.status, 0, "a notice, not a block");
  const body = JSON.parse(started.stdout);
  assert.equal(body.decision, undefined);
  assert.equal(body.continue, undefined);
  assert.match(body.systemMessage, /previous session in this worktree \(claude\) ended with a change that was never accepted: 2 file\(s\) since /);
  assert.match(body.systemMessage, /This session is not blocked for it/);
  assert.ok(body.systemMessage.includes(command), body.systemMessage);
  assert.deepEqual(body.hookSpecificOutput, { hookEventName: "SessionStart", additionalContext: body.systemMessage });
  // The new session starts from the current HEAD, as before: questions only, nothing to deliver, no block.
  assert.equal(readTaskRecord(repo)?.baseSha, head(repo));
  for (let turn = 0; turn < 2; turn++) assert.equal(stopVerdict(repo, next), "quiet");
  assert.equal(evidenceJson(repo).lifecycle.stop.reason, "clean");

  // Once: not when the client repeats this session's SessionStart, and not for the session after it.
  assert.equal(hook(repo, "claude", "session-start", { ...next, source: "compact" }).stdout, "");
  assert.equal(hook(repo, "claude", "session-start", { session_id: "day-after", source: "startup" }).stdout, "");

  // The command it names judges exactly that change.
  const delivered = spawnSync(TSX, [CLI, ...command.split(" ").slice(3), "--json"], { cwd: repo, encoding: "utf8" });
  const report = JSON.parse(delivered.stdout);
  assert.equal(report.scope, "explicit-base");
  assert.deepEqual(report.changed, ["src/core.ts", "test/core.test.ts"]);
  assert.equal(report.status, "accepted");
});

test("each client gets the notice in the shape its SessionStart accepts, also for a change left uncommitted", () => {
  const cursorRepo = fixture();
  const cursorBase = leaveUnverified(cursorRepo, "cursor-left", "cursor", false);
  const cursor = JSON.parse(hook(cursorRepo, "cursor", "session-start", { conversation_id: "cursor-next" }).stdout);
  assert.deepEqual(Object.keys(cursor), ["additional_context"]);
  assert.match(cursor.additional_context, /previous session in this worktree \(cursor\) ended with a change that was never accepted/);
  assert.ok(cursor.additional_context.includes(`--base ${cursorBase}`));
  // The leftover is the state the new conversation found: it is not blocked for it.
  assert.deepEqual(JSON.parse(hook(cursorRepo, "cursor", "stop", { conversation_id: "cursor-next", loop_count: 0 }).stdout), {});

  const codexRepo = fixture();
  leaveUnverified(codexRepo, "codex-left", "codex");
  // Another client opening the same worktree is told about it as well.
  const codex = JSON.parse(hook(codexRepo, "claude", "session-start", { session_id: "claude-next" }).stdout);
  assert.match(codex.systemMessage, /previous session in this worktree \(codex\)/);
  assert.equal(codex.hookSpecificOutput.hookEventName, "SessionStart");
});

test("no notice when the previous change was delivered, when HEAD moved since, or when nothing was left", () => {
  // Delivered after the unverified exit: nothing is left to say.
  const delivered = fixture();
  const base = leaveUnverified(delivered, "delivered-later");
  const accepted = spawnSync(TSX, [CLI, "deliver", "--repo", delivered, "--base", base, "--json"], { cwd: delivered, encoding: "utf8" });
  assert.equal(JSON.parse(accepted.stdout).status, "accepted", accepted.stdout);
  assert.equal(hook(delivered, "claude", "session-start", { session_id: "after-delivery" }).stdout, "");

  // Someone else's commit arrived on top: the range is no longer only that session's change, so say nothing.
  const moved = fixture();
  leaveUnverified(moved, "then-pulled");
  write(moved, "docs/other.md", "a colleague's commit\n");
  commit(moved, "someone else's work");
  assert.equal(hook(moved, "claude", "session-start", { session_id: "after-pull" }).stdout, "");

  // A continued conversation the hook never saw, on a dirty worktree: the Stop gate still judges it,
  // so nothing promises it will not be blocked.
  const continued = fixture();
  leaveUnverified(continued, "before-resume", "claude", false);
  const resumed = { session_id: "resumed-elsewhere" };
  assert.equal(hook(continued, "claude", "session-start", { ...resumed, source: "resume" }).stdout, "");
  assert.equal(stopVerdict(continued, resumed), "block");

  // A session that ended clean, or one that only asked questions, leaves nothing behind.
  const clean = fixture();
  fixtureSession(clean, "asked-questions");
  assert.equal(stopVerdict(clean, { session_id: "asked-questions" }), "quiet");
  assert.equal(hook(clean, "claude", "session-start", { session_id: "after-questions" }).stdout, "");
});
