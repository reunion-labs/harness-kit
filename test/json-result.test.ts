import "./git-sandbox";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pkg from "../package.json";
import { ERROR_REPORT_SCHEMA, OUTCOMES, RESULT_SCHEMA, runJsonCommand, type Outcome } from "../src/command-result";
import { initCmd } from "../src/commands/init";
import {
  EVIDENCE_STATE_UNAVAILABLE,
  MANIFEST_INVALID,
  UNEXPECTED_VERIFY_FAILURE,
  VALIDATION_SESSION_INVALID,
  VALIDATION_SESSION_NOT_FOUND,
} from "../src/report-text";
import { syncCmd } from "../src/commands/sync";

// `--json` is a protocol: stdout is exactly one JSON document on every path,
// and the document carries `result`, whose `outcome` means the same in every
// command and whose `exitCode` is the process exit code. Exit codes and the
// fields each report already had do not change; the lists below are what the
// reports looked like before `result` existed.

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI = join(ROOT, "src", "cli.ts");
const TSX = join(ROOT, "node_modules", ".bin", "tsx");

const FIELDS: Record<string, string[]> = {
  upgrade: ["schema", "status", "package", "fromVersion", "toVersion", "manifestSpec", "pendingMigrations", "appliedMigrations", "changedFiles", "dirtyFiles", "hooksChanged", "errors", "notes"],
  "prepare-adoption": ["ok", "schema", "candidateHash", "output", "assurance", "independence", "legacyEvidenceCount", "landingEvidenceCount", "worktreeEvidenceCount", "targetCount", "unresolvedReferenceCount", "unresolvedReferences", "preconditions"],
  "record-adoption-audit": ["ok", "schema", "candidateHash", "verdict", "receipt", "assurance", "independence"],
  verify: ["schema", "ok", "failures", "manifestErrors", "context", "hooks", "gaps", "gapDetails", "gapSummary", "nextActions", "messages"],
  "plan-checks": ["schema", "requestedBase", "resolvedBase", "fingerprint", "changed", "affected", "gates", "checks", "gaps", "notes", "profile", "errors"],
  task: ["schema", "found", "task"],
  "task-start": ["schema", "baseSha", "createdAt"],
  deliver: ["schema", "status", "ok", "adopted", "scope", "base", "fingerprint", "changed", "runChecks", "verifyPassed", "stamp", "inheritedContext", "errors", "next", "nextActions"],
  ci: ["schema", "status", "ok", "exitCode", "errorKind", "git", "base", "history", "changed", "checks", "blockingGaps", "runChecks", "verifyPassed", "verify", "warnings", "errors"],
  "run-checks": ["schema", "status", "ok", "requestedBase", "resolvedBase", "fingerprint", "profile", "planFingerprint", "changed", "affected", "gates", "passed", "failed", "skipped", "checks", "gaps", "notes", "waivers", "errors", "session"],
  evidence: ["schema", "found", "hooks", "hookActive", "hookActiveSource", "lifecycle", "nextActions"],
  "record-context-review": ["ok", "review", "reviews"],
};
const COMMANDS = Object.keys(FIELDS);
/** Fields this release adds to a report besides `result`. */
const ADDED: Record<string, string[]> = { deliver: ["staleContext"] };

const MANIFEST = `spec: ai-harness/v0
identity: { name: json-result, summary: json result fixture }
capabilities:
  test:
    run: "node checks/test.mjs"
modules:
  - name: core
    role: fixture code
    entry: [src/core.ts]
    owns: [src/**]
    tests: [test/**]
    checks: [test]
`;
const CHECK = `import { readFileSync } from "node:fs";
process.exit(readFileSync("src/core.ts", "utf8").includes("broken") ? 1 : 0);
`;

function write(repo: string, rel: string, content: string): void {
  mkdirSync(dirname(join(repo, rel)), { recursive: true });
  writeFileSync(join(repo, rel), content);
}

function git(repo: string, args: string[]): string {
  return execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function commit(repo: string, message: string): string {
  git(repo, ["add", "."]);
  git(repo, ["-c", "user.name=Harness Test", "-c", "user.email=harness@example.test", "commit", "-qm", message]);
  return git(repo, ["rev-parse", "HEAD"]);
}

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

/** A git repository no Harness target covers. */
function plain(): string {
  const repo = mkdtempSync(join(tmpdir(), "hk-json-plain-"));
  git(repo, ["init", "-q", "-b", "main"]);
  write(repo, "src/app.ts", "export const app = 1;\n");
  commit(repo, "initial");
  return repo;
}

/** An adopted repository: one commit (`base`), then an uncommitted change that passes or breaks its check. */
function adopted(change: "good" | "broken" | "none" = "good"): { repo: string; base: string } {
  const repo = mkdtempSync(join(tmpdir(), "hk-json-adopted-"));
  git(repo, ["init", "-q", "-b", "main"]);
  write(repo, ".agents/manifest.yaml", MANIFEST);
  write(repo, "checks/test.mjs", CHECK);
  write(repo, "src/core.ts", "export const core = 1;\n");
  write(repo, "test/core.test.ts", "// covers 1\n");
  quiet(() => syncCmd(repo, { createEntry: true }));
  const base = commit(repo, "initial");
  if (change !== "none") {
    write(repo, "src/core.ts", `export const core = ${change === "good" ? "2" : "'broken'"};\n`);
    write(repo, "test/core.test.ts", `// covers ${change}\n`);
  }
  return { repo, base };
}

/** A repository that `init` scaffolded over an existing entry file: what prepare-adoption works on. */
function initialized(): { repo: string; outside: string } {
  const outside = mkdtempSync(join(tmpdir(), "hk-json-adoption-"));
  const repo = join(outside, "repo");
  mkdirSync(repo);
  git(repo, ["init", "-q", "-b", "main"]);
  write(repo, "AGENTS.md", "# Existing rules\n\nKeep it small.\n");
  assert.equal(quiet(() => initCmd(repo, "json-result", false)), 0);
  return { repo, outside };
}

interface Run {
  status: number | null;
  stdout: string;
  stderr: string;
}

function cli(cwd: string, args: string[]): Run {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) if (!/^(GITHUB_|GITLAB_|CI_|HARNESS_KIT_)/.test(key)) env[key] = value;
  const result = spawnSync(TSX, [CLI, ...args], { cwd, encoding: "utf8", env });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** stdout is one JSON document and nothing else; its `result` matches the process. Returns the document. */
function report(run: Run, command: string, expected: { exit: number; outcome: Outcome }, where: string): any {
  let document: any;
  assert.doesNotThrow(() => (document = JSON.parse(run.stdout)), `${where}: stdout is not JSON\n${run.stdout}\n${run.stderr}`);
  assert.ok(
    run.stdout === JSON.stringify(document) + "\n" || run.stdout === JSON.stringify(document, null, 2) + "\n",
    `${where}: stdout holds more than one JSON document\n${run.stdout}`,
  );
  assert.equal(run.status, expected.exit, `${where}\n${run.stdout}\n${run.stderr}`);
  const { result } = document;
  assert.deepEqual(Object.keys(result), ["schema", "command", "version", "ok", "outcome", "exitCode", "summary"], where);
  assert.deepEqual(
    { schema: result.schema, command: result.command, version: result.version, ok: result.ok, outcome: result.outcome, exitCode: result.exitCode },
    { schema: RESULT_SCHEMA, command, version: pkg.version, ok: expected.exit === 0, outcome: expected.outcome, exitCode: run.status },
    where,
  );
  assert.ok(OUTCOMES.includes(result.outcome), where);
  assert.ok(typeof result.summary === "string" && result.summary.startsWith(`${command}: `) && !result.summary.includes("\n"), `${where}: ${result.summary}`);
  return document;
}

/** The command's own report: every field it had before is still there, and only the declared ones were added. */
function own(run: Run, command: string, expected: { exit: number; outcome: Outcome }, where: string, extra: string[] = []): any {
  const document = report(run, command, expected, where);
  const before = [...FIELDS[command]!, ...extra];
  const keys = Object.keys(document);
  assert.deepEqual(before.filter((key) => !keys.includes(key)), [], `${where}: a field the report had is gone`);
  assert.deepEqual(keys.filter((key) => !before.includes(key)), [...(ADDED[command] ?? []), "result"], `${where}: fields added`);
  return document;
}

/** A path that printed no JSON before: now one error report. */
function errorReport(run: Run, command: string, expected: { exit: number; outcome: Outcome }, where: string): any {
  const document = report(run, command, expected, where);
  assert.deepEqual(Object.keys(document), ["schema", "errors", "result"], where);
  assert.equal(document.schema, ERROR_REPORT_SCHEMA, where);
  assert.ok(document.errors.length > 0 && document.errors.every((message: unknown) => typeof message === "string" && message), where);
  return document;
}

test("upgrade --json: its report with result when it upgrades, is blocked, or finds an upgrade", () => {
  const clean = adopted("none");
  const upgraded = own(cli(clean.repo, ["upgrade", "--json"]), "upgrade", { exit: 0, outcome: "passed" }, "upgrade", ["verification"]);
  assert.equal(upgraded.status, "upgraded");
  assert.equal(upgraded.result.summary, "upgrade: passed (upgraded)");

  const pending = adopted("none");
  const available = own(cli(pending.repo, ["upgrade", "--check", "--json"]), "upgrade", { exit: 2, outcome: "failed" }, "upgrade --check");
  assert.equal(available.status, "upgrade-available");

  const dirty = adopted("good");
  const blocked = own(cli(dirty.repo, ["upgrade", "--json"]), "upgrade", { exit: 1, outcome: "failed" }, "upgrade on a dirty tree");
  assert.equal(blocked.status, "blocked");
  assert.match(blocked.result.summary, /^upgrade: failed \(blocked\) — /);
});

test("prepare-adoption and record-adoption-audit --json: their reports with result, and an error report when they throw", () => {
  const { repo, outside } = initialized();
  const candidate = join(outside, "candidate");
  const prepared = own(cli(repo, ["prepare-adoption", "--out", candidate, "--json"]), "prepare-adoption", { exit: 0, outcome: "passed" }, "prepare-adoption");
  assert.deepEqual({ ok: prepared.ok, schema: prepared.schema, output: prepared.output }, { ok: true, schema: "ai-harness/adoption-candidate/v1", output: candidate });

  write(outside, "audit.md", "# Audit\nNothing is hidden.\n");
  const audit = ["record-adoption-audit", "--candidate", candidate, "--report", join(outside, "audit.md"), "--reason", "read every artifact", "--json"];
  const recorded = own(cli(repo, [...audit, "--verdict", "pass"]), "record-adoption-audit", { exit: 0, outcome: "passed" }, "record-adoption-audit");
  assert.deepEqual({ ok: recorded.ok, schema: recorded.schema, verdict: recorded.verdict }, { ok: true, schema: "ai-harness/adoption-audit-receipt/v1", verdict: "pass" });

  // Before: one line on stderr, nothing on stdout.
  const badVerdict = cli(repo, [...audit, "--verdict", "maybe"]);
  const usage = errorReport(badVerdict, "record-adoption-audit", { exit: 1, outcome: "usage-error" }, "record-adoption-audit --verdict maybe");
  assert.deepEqual(usage.errors, ["audit verdict must be pass or fail"]);
  assert.equal(badVerdict.stderr, "  ERR  audit verdict must be pass or fail\n", "stderr still carries the line it always did");
  const missing = errorReport(
    cli(repo, ["record-adoption-audit", "--candidate", join(outside, "nowhere"), "--verdict", "pass", "--report", join(outside, "audit.md"), "--reason", "r", "--json"]),
    "record-adoption-audit",
    { exit: 1, outcome: "error" },
    "record-adoption-audit without a candidate",
  );
  assert.match(missing.errors[0], /candidate bundle is missing/);

  // An adopted repository that never went through init has no legacy index to prepare from.
  const noIndex = errorReport(cli(adopted().repo, ["prepare-adoption", "--out", join(outside, "other"), "--json"]), "prepare-adoption", { exit: 1, outcome: "error" }, "prepare-adoption without an index");
  assert.match(noIndex.errors[0], /legacy-index\.json is required/);
  errorReport(cli(repo, ["prepare-adoption", "--out", " ", "--json"]), "prepare-adoption", { exit: 1, outcome: "usage-error" }, "prepare-adoption --out ' '");
  // An empty reason is the same mistake in both commands that take one.
  const emptyReason = errorReport(
    cli(repo, ["record-adoption-audit", "--candidate", candidate, "--report", join(outside, "audit.md"), "--reason", " ", "--verdict", "pass", "--json"]),
    "record-adoption-audit",
    { exit: 1, outcome: "usage-error" },
    "record-adoption-audit --reason ' '",
  );
  assert.deepEqual(emptyReason.errors, ["audit reason must not be empty"]);
});

test("verify --json: passed, failed, and the compact form it always printed", () => {
  const { repo } = adopted();
  const passed = cli(repo, ["verify", "--json"]);
  const document = own(passed, "verify", { exit: 0, outcome: "passed" }, "verify");
  assert.deepEqual({ schema: document.schema, ok: document.ok, failures: document.failures }, { schema: "ai-harness/verify-report/v1", ok: true, failures: 0 });
  assert.equal(passed.stdout.trimEnd().includes("\n"), false, "verify prints its report on one line");
  assert.equal(passed.stdout.startsWith('{"schema":"ai-harness/verify-report/v1","ok":true,"failures":0,'), true, "result is appended; the report starts as before");

  write(repo, "AGENTS.md", "hand edit\n");
  const drifted = own(cli(repo, ["verify", "--json"]), "verify", { exit: 1, outcome: "failed" }, "verify with drift");
  assert.deepEqual({ ok: drifted.ok, failures: drifted.failures }, { ok: false, failures: 1 });
  assert.match(drifted.result.summary, /^verify: failed — AGENTS\.md drifted from manifest/);

  write(repo, ".agents/manifest.yaml", "{ not yaml: [\n");
  own(cli(repo, ["verify", "--json"]), "verify", { exit: 1, outcome: "failed" }, "verify with an unparsable manifest");
});

test("plan-checks --json: passed, an invalid manifest (failed), a base it cannot resolve (error)", () => {
  const { repo, base } = adopted();
  const planned = own(cli(repo, ["plan-checks", "--base", base, "--json"]), "plan-checks", { exit: 0, outcome: "passed" }, "plan-checks");
  assert.deepEqual({ schema: planned.schema, checks: planned.checks, errors: planned.errors }, { schema: "ai-harness/plan-checks/v1", checks: [{ id: "test", reason: "module:core" }], errors: [] });

  const unknownBase = own(cli(repo, ["plan-checks", "--base", "no-such-ref", "--json"]), "plan-checks", { exit: 1, outcome: "error" }, "plan-checks --base no-such-ref");
  assert.equal(unknownBase.errors.length, 1);

  write(repo, ".agents/manifest.yaml", "spec: ai-harness/v0\nidentity: 3\n");
  const invalid = own(cli(repo, ["plan-checks", "--json"]), "plan-checks", { exit: 1, outcome: "failed" }, "plan-checks with an invalid manifest");
  assert.ok(invalid.errors.every((message: string) => message.startsWith("manifest-invalid:")));
});

test("task and task-start --json: the record with result, no record (failed), a base that does not exist (error report)", () => {
  const { repo, base } = adopted();
  const none = own(cli(repo, ["task", "--json"]), "task", { exit: 1, outcome: "failed" }, "task without a record");
  assert.deepEqual({ schema: none.schema, found: none.found, task: none.task }, { schema: "ai-harness/task-status/v1", found: false, task: null });

  const started = own(cli(repo, ["task-start", "--base", base, "--note", "json result", "--json"]), "task-start", { exit: 0, outcome: "passed" }, "task-start", ["note"]);
  assert.deepEqual({ schema: started.schema, baseSha: started.baseSha, note: started.note }, { schema: "ai-harness/task/v1", baseSha: base, note: "json result" });
  const found = own(cli(repo, ["task", "--json"]), "task", { exit: 0, outcome: "passed" }, "task");
  assert.deepEqual({ found: found.found, baseSha: found.task.baseSha }, { found: true, baseSha: base });

  // Before: "  ERR  task start failed: ..." on stdout, no JSON.
  const failed = cli(repo, ["task-start", "--base", "no-such-ref", "--json"]);
  const document = errorReport(failed, "task-start", { exit: 1, outcome: "error" }, "task-start --base no-such-ref");
  assert.deepEqual(document.errors, ["task start failed: invalid base ref: no-such-ref"]);
  assert.equal(failed.stderr, "  ERR  task start failed: invalid base ref: no-such-ref\n", "the line for people moved to stderr");
});

test("run-checks, deliver, evidence and ci --json: accepted, a failing check, and the paths that printed no JSON", () => {
  const good = adopted("good");
  const noEvidence = own(cli(good.repo, ["evidence", "--json"]), "evidence", { exit: 1, outcome: "failed" }, "evidence before any delivery");
  assert.equal(noEvidence.found, false);

  const checked = own(cli(good.repo, ["run-checks", "--base", good.base, "--json"]), "run-checks", { exit: 0, outcome: "passed" }, "run-checks");
  assert.deepEqual({ schema: checked.schema, status: checked.status, ok: checked.ok, passed: checked.passed }, { schema: "ai-harness/run-checks/v1", status: "verified", ok: true, passed: ["test"] });

  const delivered = own(cli(good.repo, ["deliver", "--base", good.base, "--json"]), "deliver", { exit: 0, outcome: "passed" }, "deliver");
  assert.deepEqual({ schema: delivered.schema, status: delivered.status, ok: delivered.ok, staleContext: delivered.staleContext }, { schema: "ai-harness/deliver-report/v1", status: "accepted", ok: true, staleContext: [] });
  assert.equal(delivered.result.summary, "deliver: passed (accepted)");

  const evidenceFields = ["session", "agent", "createdAt", "record", "initialDirty", "evidence", "runChecksValid", "valid", "stamp", "hookConfigurationCurrent", "stale", "currentFingerprint", "currentPlanFingerprint", "fingerprintStale", "planStale", "refreshError"];
  const evidence = own(cli(good.repo, ["evidence", "--json"]), "evidence", { exit: 0, outcome: "passed" }, "evidence", evidenceFields);
  assert.deepEqual({ schema: evidence.schema, found: evidence.found, valid: evidence.valid }, { schema: "ai-harness/evidence/v1", found: true, valid: true });

  const gate = own(cli(good.repo, ["ci", "--base", good.base, "--no-fetch", "--json"]), "ci", { exit: 0, outcome: "passed" }, "ci");
  assert.deepEqual({ schema: gate.schema, status: gate.status, exitCode: gate.exitCode }, { schema: "ai-harness/ci-report/v1", status: "passed", exitCode: 0 });
  assert.equal(gate.verify.result, undefined, "result belongs to the document a command prints, not to the reports inside it");
  assert.equal(gate.runChecks.result, undefined);

  // A check fails: each command's own code for "the change did not pass", one outcome.
  const broken = adopted("broken");
  own(cli(broken.repo, ["run-checks", "--base", broken.base, "--json"]), "run-checks", { exit: 1, outcome: "failed" }, "run-checks with a failing check");
  const needsWork = own(cli(broken.repo, ["deliver", "--base", broken.base, "--json"]), "deliver", { exit: 1, outcome: "failed" }, "deliver with a failing check");
  assert.equal(needsWork.status, "needs-work");
  const failedGate = own(cli(broken.repo, ["ci", "--base", broken.base, "--no-fetch", "--json"]), "ci", { exit: 1, outcome: "failed" }, "ci with a failing check");
  assert.deepEqual({ status: failedGate.status, exitCode: failedGate.exitCode }, { status: "failed", exitCode: 1 });

  // Nothing could be judged: ci's exit code for it is 2, the others' is 1, the outcome is one.
  const noBase = own(cli(broken.repo, ["ci", "--json"]), "ci", { exit: 2, outcome: "error" }, "ci without a base");
  assert.equal(noBase.errorKind, "no-base");
  own(cli(broken.repo, ["run-checks", "--base", "no-such-ref", "--json"]), "run-checks", { exit: 1, outcome: "error" }, "run-checks --base no-such-ref");
  // Before: text on stdout, no JSON.
  const scope = errorReport(cli(broken.repo, ["deliver", "--base", "no-such-ref", "--json"]), "deliver", { exit: 1, outcome: "error" }, "deliver --base no-such-ref");
  assert.deepEqual(scope.errors, ["deliver cannot resolve change scope: invalid base ref: no-such-ref"]);
  const session = errorReport(cli(broken.repo, ["evidence", "--session", "no-such-session", "--json"]), "evidence", { exit: 1, outcome: "error" }, "evidence --session no-such-session");
  assert.match(session.errors[0], /^cannot read validation evidence: /);
});

test("record-context-review --json: the review with result; a wrong selector is a usage error, an invalid manifest is failed", () => {
  const { repo } = adopted();
  const recorded = own(cli(repo, ["record-context-review", "--module", "core", "--reason", "read the module card", "--json"]), "record-context-review", { exit: 0, outcome: "passed" }, "record-context-review");
  assert.deepEqual({ ok: recorded.ok, key: recorded.review.key, count: recorded.reviews.length }, { ok: true, key: "module:core", count: 1 });

  for (const [args, message] of [
    [["--module", "nope", "--reason", "r"], /manifest 未声明可复核 module: nope/],
    [["--reason", "r"], /需要至少一个 --path 或 --module/],
    [["--module", "core", "--reason", " "], /requires a non-empty --reason/],
  ] as const) {
    const document = errorReport(cli(repo, ["record-context-review", ...args, "--json"]), "record-context-review", { exit: 1, outcome: "usage-error" }, args.join(" "));
    assert.match(document.errors[0], message);
  }

  write(repo, ".agents/manifest.yaml", "{ not yaml: [\n");
  errorReport(cli(repo, ["record-context-review", "--module", "core", "--reason", "r", "--json"]), "record-context-review", { exit: 1, outcome: "failed" }, "record-context-review with an unparsable manifest");
});

test("a repository that is not adopted is not-adopted in every command, whatever each one's exit code is", () => {
  const repo = plain();
  const outside = mkdtempSync(join(tmpdir(), "hk-json-outside-"));
  const exits: Record<string, number> = {};
  for (const [command, args] of Object.entries({
    upgrade: [],
    "prepare-adoption": ["--out", join(outside, "candidate")],
    "record-adoption-audit": ["--candidate", join(outside, "candidate"), "--verdict", "pass", "--report", join(outside, "audit.md"), "--reason", "r"],
    verify: [],
    "plan-checks": [],
    task: [],
    deliver: [],
    ci: ["--base", "main", "--no-fetch"],
    "run-checks": ["--base", "HEAD"],
    evidence: [],
    "record-context-review": ["--module", "core", "--reason", "r"],
  })) {
    const run = cli(repo, [command, ...args, "--json"]);
    exits[command] = run.status ?? -1;
    report(run, command, { exit: run.status ?? -1, outcome: "not-adopted" }, `${command} in a repository without a manifest`);
  }
  // The exit codes are the ones each command has always had for this.
  assert.deepEqual(exits, { upgrade: 1, "prepare-adoption": 1, "record-adoption-audit": 1, verify: 1, "plan-checks": 1, task: 1, deliver: 3, ci: 2, "run-checks": 1, evidence: 1, "record-context-review": 1 });
  // task-start only needs git: it records the base here too.
  own(cli(repo, ["task-start", "--json"]), "task-start", { exit: 0, outcome: "passed" }, "task-start in a repository without a manifest");
});

test("a directory inside a Harness target is a usage error in every command that needs the target root", () => {
  const { repo, base } = adopted();
  const inside = join(repo, "src");
  for (const [command, args, exit] of [
    ["verify", [], 1],
    ["plan-checks", [], 1],
    ["run-checks", ["--base", base], 1],
    ["deliver", [], 1],
    ["ci", ["--base", base, "--no-fetch"], 2],
  ] as const)
    own(cli(inside, [command, ...args, "--json"]), command, { exit, outcome: "usage-error" }, `${command} in a subdirectory`, command === "deliver" ? ["harnessTargets"] : []);
});

test("a command line commander rejects prints an error report when it asks for --json, and only then", () => {
  const { repo } = adopted();
  for (const [args, command, exit, message] of [
    [["verify", "--json", "--no-such-option"], "verify", 1, "error: unknown option '--no-such-option'"],
    [["ci", "--no-such-option", "--json"], "ci", 2, "error: unknown option '--no-such-option'"],
    [["plan-checks", "--json", "--base"], "plan-checks", 1, "error: option '--base <ref>' argument missing"],
    [["record-context-review", "--json"], "record-context-review", 1, "error: required option '--reason <text>' not specified"],
    [["deliver", "--json", "unexpected"], "deliver", 1, "error: too many arguments for 'deliver'. Expected 0 arguments but got 1."],
    // No command was recognized: the program's own name stands in.
    [["no-such-command", "--json"], "harness-kit", 1, "error: unknown command 'no-such-command'"],
    // A command without --json was asked for it.
    [["init", "--json"], "init", 1, "error: unknown option '--json'"],
  ] as const) {
    const asked = cli(repo, [...args]);
    const document = errorReport(asked, command, { exit, outcome: "usage-error" }, args.join(" "));
    assert.deepEqual(document.errors, [message]);
    assert.equal(asked.stderr, `${message}\n`, "commander's line on stderr is unchanged");

    const plainArgs = args.filter((arg) => arg !== "--json");
    if (plainArgs.length === args.length || command === "init") continue;
    const notAsked = cli(repo, plainArgs);
    assert.deepEqual({ status: notAsked.status, stdout: notAsked.stdout }, { status: exit, stdout: "" }, plainArgs.join(" "));
  }
  // A `--json` after `--` is an argument, not the option.
  const afterTerminator = cli(repo, ["verify", "--no-such-option", "--", "--json"]);
  assert.deepEqual({ status: afterTerminator.status, stdout: afterTerminator.stdout }, { status: 1, stdout: "" });
  // Asking for help is answered with help.
  const help = cli(repo, ["verify", "--json", "--help"]);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /^Usage: harness-kit verify \[options\]/);
});

test("without --json nothing changes: no result, the same text and exit codes", () => {
  const { repo, base } = adopted();
  const verify = cli(repo, ["verify"]);
  assert.equal(verify.status, 0);
  assert.match(verify.stdout, /^verify: OK /m);
  assert.doesNotMatch(verify.stdout, /ai-harness\/result\/v1/);
  const scope = cli(repo, ["deliver", "--base", "no-such-ref"]);
  assert.deepEqual({ status: scope.status, stdout: scope.stdout, stderr: scope.stderr }, { status: 1, stdout: "  ERR  deliver cannot resolve change scope: invalid base ref: no-such-ref\n", stderr: "" });
  const thrown = cli(repo, ["record-context-review", "--module", "nope", "--reason", "r"]);
  assert.deepEqual({ status: thrown.status, stdout: thrown.stdout }, { status: 1, stdout: "" });
  assert.match(thrown.stderr, /^ {2}ERR {2}manifest 未声明可复核 module: nope/);
  assert.equal(cli(repo, ["plan-checks", "--base", base]).status, 0);
});

function capture(fn: () => number): { code: number; stdout: string; stderr: string } {
  const out: string[] = [];
  const errors: string[] = [];
  const stdout = process.stdout as unknown as { write: (chunk: string | Uint8Array) => boolean };
  const stderr = process.stderr as unknown as { write: (chunk: string | Uint8Array) => boolean };
  const originals = [stdout.write, stderr.write] as const;
  stdout.write = (chunk) => (out.push(String(chunk)), true);
  stderr.write = (chunk) => (errors.push(String(chunk)), true);
  try {
    return { code: fn(), stdout: out.join(""), stderr: errors.join("") };
  } finally {
    [stdout.write, stderr.write] = originals;
  }
}

test("whatever a command prints for people in --json mode reaches stderr, never stdout", () => {
  const { repo } = adopted();
  // Text before the report: the report is kept, the text is moved.
  const mixed = capture(() =>
    runJsonCommand("verify", repo, () => {
      console.log("  WARN something for people");
      process.stdout.write(JSON.stringify({ schema: "x/v1", ok: true }, null, 2) + "\n");
      return 0;
    }),
  );
  assert.equal(mixed.code, 0);
  assert.deepEqual(Object.keys(JSON.parse(mixed.stdout)), ["schema", "ok", "result"]);
  assert.equal(mixed.stderr, "  WARN something for people\n");

  // Text only, then a non-zero return: an error report made of the ERR lines.
  const textOnly = capture(() =>
    runJsonCommand("evidence", repo, () => {
      console.log("  ERR  first problem");
      console.log("next step for people");
      return 1;
    }),
  );
  const fromText = JSON.parse(textOnly.stdout);
  assert.deepEqual({ code: textOnly.code, schema: fromText.schema, errors: fromText.errors, outcome: fromText.result.outcome }, { code: 1, schema: ERROR_REPORT_SCHEMA, errors: ["first problem"], outcome: "error" });
  assert.equal(textOnly.stderr, "  ERR  first problem\nnext step for people\n");

  // A throw: exit code 1, as guard() gives it, and the message both as JSON and on stderr.
  const thrown = capture(() =>
    runJsonCommand("verify", repo, () => {
      throw new Error("boom");
    }),
  );
  const fromThrow = JSON.parse(thrown.stdout);
  assert.deepEqual({ code: thrown.code, errors: fromThrow.errors, exitCode: fromThrow.result.exitCode, outcome: fromThrow.result.outcome }, { code: 1, errors: ["boom"], exitCode: 1, outcome: "error" });
  assert.equal(thrown.stderr, "  ERR  boom\n");

  // Nothing printed at all still yields one document.
  const silent = capture(() => runJsonCommand("task", repo, () => 1));
  assert.deepEqual(JSON.parse(silent.stdout).errors, ["task ended with exit code 1 and printed no report"]);
});

test("the texts an outcome is decided from are the ones the commands write: each case run for real", () => {
  const { repo, base } = adopted();
  // The wording is part of the reports people and pipelines read: changing a constant changes it for both sides, and shows here.
  assert.deepEqual(
    { UNEXPECTED_VERIFY_FAILURE, EVIDENCE_STATE_UNAVAILABLE, VALIDATION_SESSION_INVALID, VALIDATION_SESSION_NOT_FOUND, MANIFEST_INVALID },
    {
      UNEXPECTED_VERIFY_FAILURE: "unexpected verification failure",
      EVIDENCE_STATE_UNAVAILABLE: "evidence state unavailable",
      VALIDATION_SESSION_INVALID: "validation session invalid",
      VALIDATION_SESSION_NOT_FOUND: "validation session not found",
      MANIFEST_INVALID: "manifest-invalid",
    },
  );

  // run-checks could not judge: --session is not a token, names no session, or the state cannot be written.
  const notAToken = own(cli(repo, ["run-checks", "--session", "not-a-token", "--json"]), "run-checks", { exit: 1, outcome: "error" }, "run-checks --session not-a-token");
  assert.ok(notAToken.errors.some((message: string) => message.startsWith(`${VALIDATION_SESSION_INVALID}: `)), notAToken.errors.join("\n"));
  const noSuchSession = own(cli(repo, ["run-checks", "--session", "0".repeat(64), "--json"]), "run-checks", { exit: 1, outcome: "error" }, "run-checks --session <unknown>");
  assert.ok(noSuchSession.errors.some((message: string) => message.startsWith(`${VALIDATION_SESSION_NOT_FOUND}: `)), noSuchSession.errors.join("\n"));
  const blocked = adopted();
  writeFileSync(join(git(blocked.repo, ["rev-parse", "--absolute-git-dir"]), "harness-kit"), "a file where the state directory belongs\n");
  const noState = own(cli(blocked.repo, ["run-checks", "--base", blocked.base, "--json"]), "run-checks", { exit: 1, outcome: "error" }, "run-checks without a writable state");
  assert.ok(noState.errors.some((message: string) => message.startsWith(`${EVIDENCE_STATE_UNAVAILABLE}: `)), noState.errors.join("\n"));

  // An invalid manifest was judged: failed, and plan-checks names it with the shared prefix.
  const invalid = adopted();
  write(invalid.repo, ".agents/manifest.yaml", "spec: ai-harness/v0\nidentity: 3\n");
  const planned = own(cli(invalid.repo, ["plan-checks", "--json"]), "plan-checks", { exit: 1, outcome: "failed" }, "plan-checks with an invalid manifest");
  assert.ok(planned.errors.length > 0 && planned.errors.every((message: string) => message.startsWith(`${MANIFEST_INVALID}: `)), planned.errors.join("\n"));

  // verify hit an exception no check accounted for. Produced for real (a manifest it trips over
  // before validating it), then read back in a repository whose manifest is fine: the tool's failure.
  const tripped = adopted();
  write(tripped.repo, ".agents/manifest.yaml", `${MANIFEST}contracts: 5\n`);
  const unexpected = own(cli(tripped.repo, ["verify", "--json"]), "verify", { exit: 1, outcome: "failed" }, "verify tripping over the manifest");
  assert.ok(unexpected.messages[0].text.startsWith(`${UNEXPECTED_VERIFY_FAILURE}: `), unexpected.messages[0].text);
  const { result: _, ...report } = unexpected;
  const elsewhere = capture(() =>
    runJsonCommand("verify", repo, () => {
      process.stdout.write(JSON.stringify(report) + "\n");
      return 1;
    }),
  );
  assert.equal(JSON.parse(elsewhere.stdout).result.outcome, "error");
  void base;
});

test("a manifest that cannot be used is failed in every command, also where a command trips over it before validating", () => {
  const { repo, base } = adopted();
  write(repo, ".agents/manifest.yaml", `${MANIFEST}contracts: 5\n`);
  const exits: Record<string, number | null> = {};
  for (const [command, args] of Object.entries({
    verify: [],
    "plan-checks": [],
    "run-checks": ["--base", base],
    deliver: ["--base", base],
    ci: ["--base", base, "--no-fetch"],
    "record-context-review": ["--module", "core", "--reason", "r"],
  })) {
    const run = cli(repo, [command, ...args, "--json"]);
    exits[command] = run.status;
    report(run, command, { exit: run.status ?? -1, outcome: "failed" }, `${command} with contracts: 5`);
  }
  // None of these is a new exit code; verify's is the 1 it has always had for this.
  assert.deepEqual(exits, { verify: 1, "plan-checks": 1, "run-checks": 1, deliver: 1, ci: 1, "record-context-review": 1 });
  // Without --json verify says what it always said, where it always said it.
  const text = cli(repo, ["verify"]);
  assert.equal(text.status, 1);
  assert.match(text.stdout, /^  ERR  unexpected verification failure: /m);
  assert.equal(text.stderr, "");
});

// What 0.10.1 added to the reports: a gap kind (no-behavior-check, blocking or advisory) and the
// accept-contract-changes action. Neither is a new exit code; each has one outcome everywhere.
test("0.10.1's refusals are failed, its advisory is passed: code no check can judge, text no test ran for, a drifted contract", () => {
  const untested = (file: string, content: string): { repo: string; base: string } => {
    const repo = mkdtempSync(join(tmpdir(), "hk-json-untested-"));
    git(repo, ["init", "-q", "-b", "main"]);
    // The 0.10.0 starter's shape: one whitespace check for whatever maps to no module, and no test command.
    write(repo, ".agents/manifest.yaml", "spec: ai-harness/v0\nidentity: { name: untested, summary: no test command }\ncapabilities:\n  diff_check: { run: \"git diff --check HEAD\" }\nvalidation:\n  defaults:\n    no_match: [diff_check]\n");
    write(repo, "lib/tool.js", "exports.tool = 1;\n");
    write(repo, "settings.json", '{ "level": 1 }\n');
    quiet(() => syncCmd(repo, { createEntry: true }));
    const base = commit(repo, "initial");
    write(repo, file, content);
    return { repo, base };
  };

  // Code, and nothing that could say it works: judged, and not accepted.
  const code = untested("lib/tool.js", "exports.tool = 2;\n");
  const blocking = (gaps: any[]) => gaps.filter((gap) => gap.kind === "no-behavior-check").map((gap) => [gap.severity, gap.where]);
  const ran = own(cli(code.repo, ["run-checks", "--base", code.base, "--json"]), "run-checks", { exit: 1, outcome: "failed" }, "run-checks on unowned code without a test command");
  assert.deepEqual(blocking(ran.gaps), [["blocking", "lib/tool.js"]]);
  const delivered = own(cli(code.repo, ["deliver", "--base", code.base, "--json"]), "deliver", { exit: 1, outcome: "failed" }, "deliver on unowned code without a test command");
  assert.equal(delivered.status, "needs-work");
  const gated = own(cli(code.repo, ["ci", "--base", code.base, "--no-fetch", "--json"]), "ci", { exit: 1, outcome: "failed" }, "ci on unowned code without a test command");
  assert.deepEqual([gated.status, gated.blockingGaps.map((gap: any) => gap.kind)], ["failed", ["no-behavior-check"]]);
  // plan-checks only plans: the gap is in the plan, and planning succeeded.
  const planned = own(cli(code.repo, ["plan-checks", "--base", code.base, "--json"]), "plan-checks", { exit: 0, outcome: "passed" }, "plan-checks on unowned code without a test command");
  assert.deepEqual(blocking(planned.gaps), [["blocking", "lib/tool.js"]]);

  // Configuration only: accepted as in 0.10.0, and the advisory says no test ran.
  const text = untested("settings.json", '{ "level": 2 }\n');
  const accepted = own(cli(text.repo, ["deliver", "--base", text.base, "--json"]), "deliver", { exit: 0, outcome: "passed" }, "deliver on unowned configuration without a test command");
  assert.equal(accepted.status, "accepted");
  assert.deepEqual(blocking(accepted.runChecks.gaps), [["advisory", "settings.json"]]);
  own(cli(text.repo, ["ci", "--base", text.base, "--no-fetch", "--json"]), "ci", { exit: 0, outcome: "passed" }, "ci on unowned configuration without a test command");

  // A registered interface that left its baseline: failed in verify and deliver, with the command that settles it.
  const { repo, base } = adopted("none");
  write(repo, ".agents/manifest.yaml", `${MANIFEST}contracts:\n  - id: api\n    kind: other\n    desc: the exported names\n    snapshot: cat src/core.ts\n`);
  quiet(() => syncCmd(repo));
  assert.equal(cli(repo, ["accept-contract", "--id", "api"]).status, 0);
  const accepting = commit(repo, "register the contract");
  write(repo, "src/core.ts", "export const core = 2;\n");
  write(repo, "test/core.test.ts", "// covers 2\n");
  const verified = own(cli(repo, ["verify", "--json"]), "verify", { exit: 1, outcome: "failed" }, "verify on a drifted contract");
  assert.deepEqual(verified.nextActions.filter((action: any) => action.priority === "required").map((action: any) => action.id), ["accept-contract-changes"]);
  const drifted = own(cli(repo, ["deliver", "--base", accepting, "--json"]), "deliver", { exit: 1, outcome: "failed" }, "deliver on a drifted contract");
  assert.deepEqual(drifted.nextActions.filter((action: any) => action.priority === "required").map((action: any) => action.id), ["fix-delivery-failures", "accept-contract-changes"]);
  assert.match(drifted.result.summary, /^deliver: /);
  void base;
});

test("a report larger than a pipe buffer still arrives as one whole document", () => {
  // Hundreds of declared authorities nobody reviewed: a verify report well beyond 64 KiB.
  const repo = mkdtempSync(join(tmpdir(), "hk-json-large-"));
  git(repo, ["init", "-q", "-b", "main"]);
  const knowledge = Array.from({ length: 400 }, (_, index) => `  - path: knowledge/a-rather-long-name-for-document-number-${index}.md\n    authority: policy`).join("\n");
  write(repo, ".agents/manifest.yaml", `spec: ai-harness/v0\nidentity: { name: large, summary: large report fixture }\nknowledge:\n${knowledge}\n`);
  quiet(() => syncCmd(repo, { createEntry: true }));
  const run = cli(repo, ["verify", "--json"]);
  assert.ok(run.stdout.length > 128 * 1024, `the report is only ${run.stdout.length} bytes`);
  const document = own(run, "verify", { exit: 1, outcome: "failed" }, "a large verify report");
  assert.equal(document.context.length, 400);
});

test("the 12 commands with --json are the ones this file covers", async () => {
  const { buildProgram } = await import("../src/program");
  const withJson = buildProgram()
    .commands.filter((command) => command.options.some((option) => option.long === "--json"))
    .map((command) => command.name());
  assert.deepEqual([...withJson].sort(), [...COMMANDS].sort());
});
