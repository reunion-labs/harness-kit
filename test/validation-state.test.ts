import "./git-sandbox";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitAdminDir } from "../src/git";
import { evidenceCmd } from "../src/commands/evidence";
import { runChecksCmd } from "../src/commands/run-checks";
import { syncCmd } from "../src/commands/sync";
import { verifyCmd } from "../src/commands/verify";
import {
  clearStopGuard,
  manualValidationSession,
  markLatestVerifyResult,
  pruneOutageRecords,
  readLatestValidationSession,
  readStopGuard,
  readValidationSession,
  recordValidationEvidence,
  startValidationSession,
  validationSessionToken,
  writeStopGuard,
} from "../src/validation-state";

test("validation sessions live in private Git-admin state, not the worktree", () => {
  const repo = mkdtempSync(join(tmpdir(), "hk-state-"));
  execFileSync("git", ["init", "-q"], { cwd: repo });
  const session = startValidationSession({
    repo,
    agent: "codex",
    sessionId: "conversation-1",
    baseSha: null,
    initialFingerprint: "abc",
    initialDirty: [],
  });
  const path = join(gitAdminDir(repo), "harness-kit", "validation", `${session.token}.json`);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(readValidationSession(repo, session.token)?.sessionId, "conversation-1");
});

test("validation evidence expires after the seven-day retention window", () => {
  const repo = mkdtempSync(join(tmpdir(), "hk-state-expired-"));
  execFileSync("git", ["init", "-q"], { cwd: repo });
  const session = startValidationSession({
    repo,
    agent: "cursor",
    sessionId: "old-conversation",
    baseSha: null,
    initialFingerprint: "abc",
    initialDirty: [],
  });
  const path = join(gitAdminDir(repo), "harness-kit", "validation", `${session.token}.json`);
  const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
  utimesSync(path, old, old);

  assert.equal(readValidationSession(repo, session.token), null);
  assert.equal(existsSync(path), false);
});

test("manual latest-evidence pointers are isolated between harness targets in one Git worktree", () => {
  const repo = mkdtempSync(join(tmpdir(), "hk-state-targets-"));
  execFileSync("git", ["init", "-q"], { cwd: repo });
  const first = join(repo, "packages", "first");
  const second = join(repo, "packages", "second");
  mkdirSync(first, { recursive: true });
  mkdirSync(second, { recursive: true });
  const firstSession = manualValidationSession(first, null, "first");
  const secondSession = manualValidationSession(second, null, "second");

  assert.equal(readLatestValidationSession(first)?.token, firstSession.token);
  assert.equal(readLatestValidationSession(second)?.token, secondSession.token);
  assert.notEqual(firstSession.token, secondSession.token);
});

test("a failed verify downgrades otherwise-green run-checks evidence", () => {
  const repo = mkdtempSync(join(tmpdir(), "hk-state-verify-"));
  execFileSync("git", ["init", "-q"], { cwd: repo });
  const session = startValidationSession({
    repo,
    agent: "claude",
    sessionId: "conversation-2",
    baseSha: null,
    initialFingerprint: "abc",
    initialDirty: [],
  });
  recordValidationEvidence(repo, session, {
    schema: "ai-harness/validation-evidence/v1",
    status: "verified",
    ok: true,
    requestedBase: "HEAD",
    resolvedBase: null,
    fingerprint: "abc",
    planFingerprint: "plan-v1",
    changed: ["src/a.ts"],
    affected: ["a"],
    checks: [{ id: "test", status: "passed", exitCode: 0, durationMs: 1 }],
    gaps: [],
    notes: [],
    waivers: [],
    errors: [],
    createdAt: new Date().toISOString(),
  });
  markLatestVerifyResult(repo, session.token, false);
  const evidence = readValidationSession(repo, session.token)?.lastEvidence;
  assert.equal(evidence?.runChecksStatus, "verified");
  assert.equal(evidence?.verifyPassed, false);
  assert.equal(evidence?.status, "not-verified");
  assert.equal(evidence?.ok, false);

  markLatestVerifyResult(repo, session.token, true);
  const recovered = readValidationSession(repo, session.token)?.lastEvidence;
  assert.equal(recovered?.status, "verified");
  assert.equal(recovered?.ok, true);

  const original = process.stdout.write.bind(process.stdout);
  const chunks: string[] = [];
  (process.stdout as unknown as { write: (chunk: string | Uint8Array) => boolean }).write = (chunk) => {
    chunks.push(String(chunk));
    return true;
  };
  let code: number;
  try {
    code = evidenceCmd(repo, { json: true, session: session.token });
  } finally {
    (process.stdout as unknown as { write: typeof process.stdout.write }).write = original;
  }
  assert.equal(code, 1, "JSON and human evidence modes share failure exit semantics");
  assert.equal(JSON.parse(chunks.join("")).valid, false);
});

test("standalone verify completes matching manual delivery evidence", () => {
  const repo = mkdtempSync(join(tmpdir(), "hk-state-manual-verify-"));
  execFileSync("git", ["init", "-q"], { cwd: repo });
  mkdirSync(join(repo, ".agents"), { recursive: true });
  mkdirSync(join(repo, "src"), { recursive: true });
  mkdirSync(join(repo, "test"), { recursive: true });
  writeFileSync(
    join(repo, ".agents", "manifest.yaml"),
    `spec: ai-harness/v0
identity: { name: fixture, summary: fixture }
capabilities:
  test: { run: "true" }
modules:
  - name: core
    role: fixture
    entry: [src/a.ts]
    owns: [src/**]
    tests: [test/**]
    checks: [test]
    test_touch: required
`,
  );
  writeFileSync(join(repo, "src", "a.ts"), "export const a = 1;\n");
  writeFileSync(join(repo, "test", "a.test.ts"), "// initial\n");
  syncCmd(repo, { createEntry: true });
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["-c", "user.name=Harness Test", "-c", "user.email=harness@example.test", "commit", "-qm", "initial"], {
    cwd: repo,
  });
  const base = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
  writeFileSync(join(repo, "src", "a.ts"), "export const a = 2;\n");
  writeFileSync(join(repo, "test", "a.test.ts"), "// covers 2\n");

  const original = process.stdout.write.bind(process.stdout);
  const capture = (fn: () => number): { code: number; output: string } => {
    const output: string[] = [];
    (process.stdout as unknown as { write: (chunk: string | Uint8Array) => boolean }).write = (chunk) => {
      output.push(String(chunk));
      return true;
    };
    try {
      return { code: fn(), output: output.join("") };
    } finally {
      (process.stdout as unknown as { write: typeof process.stdout.write }).write = original;
    }
  };

  assert.equal(capture(() => runChecksCmd(repo, { base, json: true })).code, 0);
  const before = capture(() => evidenceCmd(repo, { json: true }));
  assert.equal(before.code, 1);
  assert.equal(JSON.parse(before.output).runChecksValid, true);
  assert.equal(JSON.parse(before.output).valid, false);
  assert.ok(JSON.parse(before.output).nextActions.some((action: any) => action.id === "complete-verify"));

  assert.equal(capture(() => verifyCmd(repo)).code, 0);
  const after = capture(() => evidenceCmd(repo, { json: true }));
  assert.equal(after.code, 0);
  assert.equal(JSON.parse(after.output).valid, true);
  assert.equal(JSON.parse(after.output).evidence.verifyPassed, true);
  assert.ok(
    JSON.parse(after.output).nextActions.every((action: any) => action.priority !== "required" || action.id === "record-delivery-evidence") ||
      JSON.parse(after.output).nextActions.filter((a: any) => a.priority === "required").length === 0,
  );
  assert.ok(JSON.parse(after.output).nextActions.some((action: any) => action.id === "optional-install-lifecycle-hooks"));

  const session = readLatestValidationSession(repo)!;
  const currentEvidence = session.lastEvidence!;
  const { planFingerprint: _oldPlan, verifyPassed: _oldVerify, runChecksStatus: _oldStatus, ...legacyEvidence } = currentEvidence;
  recordValidationEvidence(repo, session, legacyEvidence);
  assert.equal(capture(() => verifyCmd(repo)).code, 0, "repository verification itself still passes");
  const legacy = capture(() => evidenceCmd(repo, { json: true }));
  assert.equal(legacy.code, 1, "pre-plan-binding evidence cannot be revived by a new verify");
  assert.equal(JSON.parse(legacy.output).planStale, true);
  assert.equal(JSON.parse(legacy.output).valid, false);
  assert.match(JSON.parse(legacy.output).refreshError, /predates plan fingerprint binding/);
});

test("missing evidence JSON tells an Agent exactly how to create and prove it", () => {
  const repo = mkdtempSync(join(tmpdir(), "hk-state-no-evidence-"));
  execFileSync("git", ["init", "-q"], { cwd: repo });
  const original = process.stdout.write.bind(process.stdout);
  const chunks: string[] = [];
  (process.stdout as unknown as { write: (chunk: string | Uint8Array) => boolean }).write = (chunk) => {
    chunks.push(String(chunk));
    return true;
  };
  let code: number;
  try {
    code = evidenceCmd(repo, { json: true });
  } finally {
    (process.stdout as unknown as { write: typeof process.stdout.write }).write = original;
  }
  assert.equal(code, 1);
  const body = JSON.parse(chunks.join(""));
  assert.equal(body.found, false);
  assert.ok(body.nextActions.some((action: any) => action.id === "record-delivery-evidence" && action.owner === "agent"));
  assert.ok(body.nextActions.some((action: any) => /deliver/.test(action.commands?.join(" ") ?? "")));
  assert.ok(body.nextActions.some((action: any) => action.id === "optional-install-lifecycle-hooks"));
});

test("evidence NEXT actions are runnable without a global harness-kit install", () => {
  const repo = mkdtempSync(join(tmpdir(), "hk-state-pinned-"));
  execFileSync("git", ["init", "-q"], { cwd: repo });
  mkdirSync(join(repo, ".agents"), { recursive: true });
  writeFileSync(
    join(repo, ".agents/harness.lock.json"),
    JSON.stringify({
      schema: "ai-harness/upgrade-state/v1",
      package: "@erzhe/harness-kit",
      version: "1.2.3",
      manifestSpec: "ai-harness/v0",
      appliedMigrations: ["upgrade-state-v1"],
    }) + "\n",
  );
  const chunks: string[] = [];
  const original = process.stdout.write.bind(process.stdout);
  (process.stdout as unknown as { write: (chunk: string | Uint8Array) => boolean }).write = (chunk) => {
    chunks.push(String(chunk));
    return true;
  };
  let code: number;
  try {
    code = evidenceCmd(repo, { json: true });
  } finally {
    (process.stdout as unknown as { write: typeof process.stdout.write }).write = original;
  }
  assert.equal(code, 1);
  const body = JSON.parse(chunks.join(""));
  const record = body.nextActions.find((action: any) => action.id === "record-delivery-evidence");
  assert.deepEqual(record.commands, [
    "npx -y @erzhe/harness-kit@1.2.3 deliver --repo .",
    "npx -y @erzhe/harness-kit@1.2.3 evidence --repo . --json",
  ]);
});

test("the stop guard remembers the last blocked change and whether the session was already told", () => {
  const repo = mkdtempSync(join(tmpdir(), "hk-stop-guard-"));
  execFileSync("git", ["init", "-q"], { cwd: repo });
  const token = validationSessionToken("claude", "guarded");
  const other = validationSessionToken("claude", "another-session");
  assert.equal(readStopGuard(repo, token), null);

  writeStopGuard(repo, token, "fp-1");
  assert.deepEqual(readStopGuard(repo, token), { fingerprint: "fp-1", notified: false });
  writeStopGuard(repo, token, "fp-1", true);
  assert.deepEqual(readStopGuard(repo, token), { fingerprint: "fp-1", notified: true });
  // A new block starts over: the next change gets its own notice.
  writeStopGuard(repo, token, "fp-2");
  assert.deepEqual(readStopGuard(repo, token), { fingerprint: "fp-2", notified: false });
  assert.equal(readStopGuard(repo, other), null, "guards are per client session");

  // A guard written by 0.9.x has no notified field.
  const path = join(gitAdminDir(repo), "harness-kit", "validation", `stop-guard-${token}.json`);
  writeFileSync(path, JSON.stringify({ fingerprint: "fp-old", at: new Date().toISOString() }));
  assert.deepEqual(readStopGuard(repo, token), { fingerprint: "fp-old", notified: false });

  // After a day the change is news again.
  const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
  utimesSync(path, old, old);
  assert.equal(readStopGuard(repo, token), null);

  writeStopGuard(repo, token, "fp-3", true);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  clearStopGuard(repo, token);
  assert.equal(existsSync(path), false);
  assert.equal(readStopGuard(repo, token), null);
});

test("a repeated SessionStart writes only its own record, and starts the session over only when asked", () => {
  const repo = mkdtempSync(join(tmpdir(), "hk-session-repeat-"));
  execFileSync("git", ["init", "-q"], { cwd: repo });
  // The record deliver stamps are read from.
  const manual = manualValidationSession(repo, null, "delivered-fingerprint");
  const start = (extra: { initialFingerprint: string; initialDirty: string[]; restart?: boolean }) =>
    startValidationSession({ repo, agent: "claude", sessionId: "repeated", baseSha: null, ...extra });

  const first = start({ initialFingerprint: "one", initialDirty: [] });
  assert.equal(readLatestValidationSession(repo)?.token, manual.token);

  // Compaction: the first base and initial state stay, and the pointer is left alone.
  const again = start({ initialFingerprint: "two", initialDirty: ["src/a.ts"] });
  assert.equal(again.token, first.token);
  assert.equal(again.initialFingerprint, "one");
  assert.deepEqual(again.initialDirty, []);
  assert.equal(readValidationSession(repo, first.token)?.initialFingerprint, "one");
  assert.equal(readLatestValidationSession(repo)?.token, manual.token, "a repeat must not hide the delivery stamp");

  // A settled session that is resumed starts over from what it finds.
  const restarted = start({ initialFingerprint: "three", initialDirty: ["src/b.ts"], restart: true });
  assert.equal(restarted.initialFingerprint, "three");
  assert.deepEqual(readValidationSession(repo, first.token)?.initialDirty, ["src/b.ts"]);
  assert.equal(readValidationSession(repo, first.token)?.createdAt, first.createdAt);
  assert.equal(readLatestValidationSession(repo)?.token, manual.token);
});

test("outage records the runner left behind are aged out once the CLI runs again", () => {
  const repo = mkdtempSync(join(tmpdir(), "hk-outage-prune-"));
  execFileSync("git", ["init", "-q"], { cwd: repo });
  pruneOutageRecords(repo); // nothing there yet: not an error
  const dir = join(gitAdminDir(repo), "harness-kit", "outage");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "recent"), "state\n");
  writeFileSync(join(dir, "stale"), "state pending\n");
  const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
  utimesSync(join(dir, "stale"), old, old);
  pruneOutageRecords(repo);
  assert.equal(existsSync(join(dir, "recent")), true);
  assert.equal(existsSync(join(dir, "stale")), false);
});
