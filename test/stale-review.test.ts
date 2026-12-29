import "./git-sandbox";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ciCmd } from "../src/commands/ci";
import { deliverCmd } from "../src/commands/deliver";
import { doctorCmd } from "../src/commands/doctor";
import { syncCmd } from "../src/commands/sync";
import { verifyCmd } from "../src/commands/verify";
import { loadManifest } from "../src/manifest";
import { inspectContextFreshness, recordContextReview } from "../src/state";

// A recorded review that has gone out of date (content-changed,
// sources-changed) is said and never judged: verify, deliver and ci keep their
// verdict, the report keeps the issue with severity advisory, and the review
// command is a recommended next action. A context that was never reviewed, a
// missing bound source and a changed authority still fail all three.

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const TSX = fileURLToPath(new URL("../node_modules/.bin/tsx", import.meta.url));
const KEY = "knowledge:agents:knowledge/api.md";
const NOTE = "advisory: the recorded review is out of date; this does not change the result";
const REVIEW_COMMAND = 'npx -y @erzhe/harness-kit@latest record-context-review --repo . --path knowledge/api.md --reason "<what you re-checked>"';

function manifest(knowledge: string): string {
  return `spec: ai-harness/v0
identity: { name: stale-review, summary: stale review fixture }
capabilities:
  test:
    run: "node -e 0"
knowledge:
${knowledge}
modules:
  - name: core
    role: fixture code
    entry: [src/core.ts]
    owns: [src/**]
    tests: [test/**]
    checks: [test]
`;
}

const API_KNOWLEDGE = (authority: string) => `  - path: knowledge/api.md\n    authority: ${authority}\n    binds: [src/api.ts]`;

function write(repo: string, rel: string, content: string): void {
  mkdirSync(dirname(join(repo, rel)), { recursive: true });
  writeFileSync(join(repo, rel), content);
}

function git(repo: string, args: string[]): string {
  return execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
}

/** A repository whose one knowledge item was reviewed and committed; `base` is that commit. */
function reviewed(): { repo: string; base: string } {
  const repo = mkdtempSync(join(tmpdir(), "hk-stale-review-"));
  git(repo, ["init", "-q"]);
  write(repo, ".agents/manifest.yaml", manifest(API_KNOWLEDGE("derived")));
  write(repo, ".agents/knowledge/api.md", "The route is /v1.\n");
  write(repo, "src/api.ts", "export const route = '/v1';\n");
  write(repo, "src/core.ts", "export const core = 1;\n");
  write(repo, "test/api.test.ts", "// covers /v1\n");
  silent(() => syncCmd(repo, { createEntry: true }));
  recordContextReview(repo, loadManifest(repo), { path: "knowledge/api.md", reason: "fixture review" });
  git(repo, ["add", "."]);
  git(repo, ["-c", "user.name=Harness Test", "-c", "user.email=harness@example.test", "commit", "-qm", "reviewed"]);
  return { repo, base: git(repo, ["rev-parse", "HEAD"]) };
}

function capture<T extends number | void>(fn: () => T): { code: T; output: string } {
  const chunks: string[] = [];
  const original = process.stdout.write.bind(process.stdout);
  (process.stdout as unknown as { write: (chunk: string | Uint8Array) => boolean }).write = (chunk) => {
    chunks.push(String(chunk));
    return true;
  };
  try {
    return { code: fn(), output: chunks.join("") };
  } finally {
    (process.stdout as unknown as { write: typeof process.stdout.write }).write = original;
  }
}

function silent(fn: () => number | void): void {
  capture(fn);
}

function json(fn: () => number): { code: number; body: any } {
  const { code, output } = capture(fn);
  return { code, body: JSON.parse(output) };
}

const verifyJson = (repo: string) => json(() => verifyCmd(repo, { json: true, recordManualEvidence: false }));
const verifyText = (repo: string, details = false) => capture(() => verifyCmd(repo, { recordManualEvidence: false, details }));
const deliverJson = (repo: string, base: string) => json(() => deliverCmd(repo, { base, json: true }));
const deliverText = (repo: string, base: string) => capture(() => deliverCmd(repo, { base }));
const ciJson = (repo: string, base: string) => json(() => ciCmd(repo, { base, fetch: false, json: true, env: {} }));
const ciText = (repo: string, base: string) => capture(() => ciCmd(repo, { base, fetch: false, env: {} }));

const STALE: Array<{ code: string; reason: RegExp; changed: string[]; make: (repo: string) => void }> = [
  {
    code: "sources-changed",
    reason: /绑定源文件在复核后发生变化/,
    changed: ["src/api.ts"],
    make: (repo) => {
      write(repo, "src/api.ts", "export const route = '/v2';\n");
      write(repo, "test/api.test.ts", "// covers /v2\n");
    },
  },
  {
    code: "content-changed",
    reason: /知识内容在复核后发生变化/,
    changed: [],
    make: (repo) => write(repo, ".agents/knowledge/api.md", "The route is /v1. It is versioned.\n"),
  },
];

for (const scenario of STALE) {
  test(`${scenario.code}: a stale review is reported as advisory and fails neither verify, deliver nor ci`, () => {
    const { repo, base } = reviewed();
    scenario.make(repo);
    const expected = { key: KEY, code: scenario.code, severity: "advisory", changedSources: scenario.changed };
    const issueOf = (issue: any) => ({ key: issue.key, code: issue.code, severity: issue.severity, changedSources: issue.changedSources });

    // verify: exit 0, the issue is still in the report, the review command is a recommended action.
    const verify = verifyJson(repo);
    assert.equal(verify.code, 0, JSON.stringify(verify.body.messages));
    assert.deepEqual({ ok: verify.body.ok, failures: verify.body.failures }, { ok: true, failures: 0 });
    assert.deepEqual(verify.body.context.map(issueOf), [expected]);
    assert.match(verify.body.context[0].reason, scenario.reason);
    assert.equal(verify.body.context[0].inherited, undefined);
    assert.ok(verify.body.messages.some((message: any) => message.level === "warn" && message.text.startsWith(`${KEY}: `) && message.text.endsWith(`(${NOTE})`)));
    assert.equal(verify.body.messages.some((message: any) => message.level === "error"), false);
    const action = verify.body.nextActions.find((item: any) => item.id === "record-context-reviews");
    assert.deepEqual(
      { priority: action.priority, owner: action.owner, commands: action.commands },
      { priority: "recommended", owner: "agent", commands: [REVIEW_COMMAND] },
    );
    assert.match(action.reason, new RegExp(`${KEY.replace(/[.]/g, "\\.")} \\(${scenario.code}\\)`));
    assert.match(action.reason, /Advisory: verify, deliver and ci do not fail on a stale review\./);
    assert.equal(verify.body.nextActions.some((item: any) => item.priority === "required"), false);

    // The text says it is a warning, says it changes nothing, and gives the command without --details.
    const text = verifyText(repo);
    assert.equal(text.code, 0);
    assert.match(text.output, new RegExp(`^  WARN ${KEY.replace(/[.]/g, "\\.")}: .*\\(${NOTE}\\)$`, "m"));
    assert.ok(text.output.includes(`       to clear: re-review, then \`${REVIEW_COMMAND}\``), text.output);
    assert.doesNotMatch(text.output, /^  ERR /m);
    assert.match(text.output, /^  OK   nothing required now$/m);
    assert.match(text.output, /^verify: OK /m);
    assert.match(text.output, /Harness readiness: READY/);
    assert.match(verifyText(repo, true).output, /^  WARN \[RECOMMENDED \| AGENT\] Re-review 1 stale context item\(s\), then record the review$/m);

    // deliver: accepted and stamped; the stale review is listed and the command recommended.
    const deliver = deliverJson(repo, base);
    assert.equal(deliver.code, 0, JSON.stringify(deliver.body, null, 2));
    assert.deepEqual(
      { status: deliver.body.status, ok: deliver.body.ok, verifyPassed: deliver.body.verifyPassed, stamp: deliver.body.stamp.valid, errors: deliver.body.errors, next: deliver.body.next },
      { status: "accepted", ok: true, verifyPassed: true, stamp: true, errors: [], next: [] },
    );
    assert.deepEqual(deliver.body.staleContext.map(issueOf), [expected]);
    assert.deepEqual(deliver.body.inheritedContext, []);
    assert.deepEqual(
      deliver.body.nextActions.map((item: any) => [item.id, item.priority, item.commands]),
      [["record-context-reviews", "recommended", [REVIEW_COMMAND]]],
    );
    const deliverOutput = deliverText(repo, base);
    assert.equal(deliverOutput.code, 0);
    assert.ok(deliverOutput.output.includes(`  WARN context review: 1 stale item(s) — ${NOTE}:`), deliverOutput.output);
    assert.match(deliverOutput.output, /^  OK   deliver: ACCEPTED /m);
    assert.match(deliverOutput.output, /^RECOMMENDED \(advisory; does not change this result\)$/m);
    assert.ok(deliverOutput.output.includes(`       run: ${REVIEW_COMMAND}`));

    // ci: passed; the stale review is a warning of the report.
    const ci = ciJson(repo, base);
    assert.equal(ci.code, 0, JSON.stringify(ci.body.errors));
    assert.deepEqual({ status: ci.body.status, ok: ci.body.ok, exitCode: ci.body.exitCode, verifyPassed: ci.body.verifyPassed }, { status: "passed", ok: true, exitCode: 0, verifyPassed: true });
    assert.deepEqual(ci.body.verify.context.map(issueOf), [expected]);
    assert.equal(ci.body.warnings.length, 1);
    assert.ok(ci.body.warnings[0].startsWith(`context review is stale: ${KEY}: `) && ci.body.warnings[0].endsWith(`(${NOTE})`), ci.body.warnings[0]);
    const ciOutput = ciText(repo, base);
    assert.equal(ciOutput.code, 0);
    assert.match(ciOutput.output, /^  WARN context review is stale: /m);
    assert.match(ciOutput.output, /^  OK   ci: PASSED$/m);

    // doctor: a warning with the same note, not a problem.
    const doctor = capture(() => doctorCmd(repo));
    assert.equal(doctor.code, 0, doctor.output);
    assert.match(doctor.output, new RegExp(`^  WARN ${KEY.replace(/[.]/g, "\\.")}: .*\\(${NOTE}\\)$`, "m"));
    assert.ok(doctor.output.includes(`       to clear: re-review, then \`${REVIEW_COMMAND}\``), doctor.output);

    // Recording the review, with the command as given, clears it everywhere.
    recordContextReview(repo, loadManifest(repo), { path: "knowledge/api.md", reason: "re-checked against the change" });
    assert.deepEqual(inspectContextFreshness(repo, loadManifest(repo)), []);
    const cleared = verifyJson(repo);
    assert.deepEqual({ code: cleared.code, context: cleared.body.context }, { code: 0, context: [] });
    assert.equal(cleared.body.nextActions.some((item: any) => item.id === "record-context-reviews"), false);
    assert.deepEqual(deliverJson(repo, base).body.staleContext, []);
  });
}

const BLOCKING: Array<{ code: string; key: string; action: string; make: (repo: string) => void }> = [
  {
    code: "review-missing",
    key: "knowledge:agents:knowledge/limits.md",
    action: "record-context-reviews",
    make: (repo) => {
      write(repo, ".agents/knowledge/limits.md", "At most 10 requests per second.\n");
      write(repo, ".agents/manifest.yaml", manifest(`${API_KNOWLEDGE("derived")}\n  - path: knowledge/limits.md\n    authority: policy`));
      silent(() => syncCmd(repo));
    },
  },
  {
    code: "source-missing",
    key: KEY,
    action: "fix-context-declarations",
    make: (repo) => rmSync(join(repo, "src/api.ts")),
  },
  {
    code: "authority-changed",
    key: KEY,
    action: "record-context-reviews",
    make: (repo) => {
      write(repo, ".agents/manifest.yaml", manifest(API_KNOWLEDGE("policy")));
      silent(() => syncCmd(repo));
    },
  },
];

for (const scenario of BLOCKING) {
  test(`${scenario.code}: still fails verify, deliver and ci, with a required next action`, () => {
    const { repo, base } = reviewed();
    scenario.make(repo);

    const verify = verifyJson(repo);
    assert.equal(verify.code, 1);
    assert.deepEqual({ ok: verify.body.ok, failures: verify.body.failures }, { ok: false, failures: 1 });
    assert.deepEqual(
      verify.body.context.map((issue: any) => [issue.key, issue.code, issue.severity]),
      [[scenario.key, scenario.code, "blocking"]],
    );
    assert.ok(verify.body.messages.some((message: any) => message.level === "error" && message.text.startsWith(`${scenario.key}: `)));
    const action = verify.body.nextActions.find((item: any) => item.id === scenario.action);
    assert.equal(action?.priority, "required");
    assert.equal(verify.body.nextActions.some((item: any) => item.priority === "recommended" && item.id === "record-context-reviews"), false);
    const text = verifyText(repo);
    assert.equal(text.code, 1);
    assert.match(text.output, new RegExp(`^  ERR  ${scenario.key.replace(/[.]/g, "\\.")}: `, "m"));
    assert.doesNotMatch(text.output, /advisory: the recorded review is out of date/);
    assert.match(text.output, /^verify: FAILED \(1 problem\(s\)\)$/m);

    const deliver = deliverJson(repo, base);
    assert.equal(deliver.code, 1);
    assert.deepEqual({ status: deliver.body.status, verifyPassed: deliver.body.verifyPassed, staleContext: deliver.body.staleContext }, { status: "needs-work", verifyPassed: false, staleContext: [] });
    assert.ok(deliver.body.errors.some((message: string) => message.includes(scenario.key)), deliver.body.errors.join("\n"));
    assert.equal(deliver.body.nextActions.find((item: any) => item.id === scenario.action)?.priority, "required");

    const ci = ciJson(repo, base);
    assert.equal(ci.code, 1);
    assert.deepEqual({ status: ci.body.status, exitCode: ci.body.exitCode, verifyPassed: ci.body.verifyPassed, warnings: ci.body.warnings }, { status: "failed", exitCode: 1, verifyPassed: false, warnings: [] });

    assert.equal(capture(() => doctorCmd(repo)).code, 1);
  });
}

test("a stale review that was already on the base is inherited maintenance; one the change caused is its own advisory", () => {
  const { repo } = reviewed();
  write(repo, "src/api.ts", "export const route = '/v2';\n");
  write(repo, "test/api.test.ts", "// covers /v2\n");
  git(repo, ["add", "."]);
  git(repo, ["-c", "user.name=Harness Test", "-c", "user.email=harness@example.test", "commit", "-qm", "mainline change without a review"]);
  const base = git(repo, ["rev-parse", "HEAD"]);
  write(repo, "src/core.ts", "export const core = 2;\n");
  write(repo, "test/core.test.ts", "// covers core\n");

  // Not this change's doing: listed as inherited, with the maintenance action, as before.
  const inherited = deliverJson(repo, base);
  assert.equal(inherited.body.status, "accepted");
  assert.deepEqual(inherited.body.inheritedContext.map((issue: any) => [issue.key, issue.code, issue.severity, issue.inherited]), [[KEY, "sources-changed", "advisory", true]]);
  assert.deepEqual(inherited.body.staleContext, []);
  assert.deepEqual(inherited.body.nextActions.map((item: any) => [item.id, item.priority, item.when]), [[`refresh-inherited-context:${KEY}`, "recommended", "harness-maintenance"]]);
  assert.deepEqual(ciJson(repo, base).body.warnings, [], "ci warns about what the change left stale, not about the target branch");

  // The change touches the bound source again: now the stale review is its own.
  write(repo, "src/api.ts", "export const route = '/v3';\n");
  const own = deliverJson(repo, base);
  assert.equal(own.body.status, "accepted");
  assert.deepEqual(own.body.inheritedContext, []);
  assert.deepEqual(own.body.staleContext.map((issue: any) => issue.key), [KEY]);
  assert.deepEqual(own.body.nextActions.map((item: any) => [item.id, item.priority, item.when]), [["record-context-reviews", "recommended", "before-finish"]]);
});

/** The CLI as a pipeline or an Agent runs it: a process, its exit code, its --json document. */
function cli(repo: string, args: string[]): { status: number | null; body: any } {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) if (!/^(GITHUB_|GITLAB_|CI_|HARNESS_KIT_)/.test(key)) env[key] = value;
  const result = spawnSync(TSX, [CLI, ...args, "--json"], { cwd: repo, encoding: "utf8", env });
  return { status: result.status, body: JSON.parse(result.stdout) };
}

test("the exit codes of the real commands: 0 with a stale review, non-zero with a review that is missing", () => {
  const stale = reviewed();
  STALE[0]!.make(stale.repo);
  for (const args of [["verify"], ["deliver", "--base", stale.base], ["ci", "--base", stale.base, "--no-fetch"]]) {
    const run = cli(stale.repo, args);
    assert.deepEqual([run.status, run.body.result.outcome, run.body.result.exitCode], [0, "passed", 0], args.join(" "));
  }
  assert.deepEqual(cli(stale.repo, ["verify"]).body.context.map((issue: any) => [issue.code, issue.severity]), [["sources-changed", "advisory"]]);

  const missing = reviewed();
  BLOCKING[0]!.make(missing.repo);
  for (const args of [["verify"], ["deliver", "--base", missing.base], ["ci", "--base", missing.base, "--no-fetch"]]) {
    const run = cli(missing.repo, args);
    assert.deepEqual([run.status, run.body.result.outcome, run.body.result.exitCode], [1, "failed", 1], args.join(" "));
  }
});

test("a review state that cannot be read is still an error, not a warning", () => {
  const { repo, base } = reviewed();
  write(repo, ".agents/.harness-state.json", "{ this is not json\n");
  const verify = verifyJson(repo);
  assert.equal(verify.code, 1);
  assert.ok(verify.body.messages.some((message: any) => message.level === "error" && message.text.startsWith("context freshness state is unreadable: ")), JSON.stringify(verify.body.messages));
  assert.equal(deliverJson(repo, base).body.status, "needs-work");
  assert.equal(ciJson(repo, base).code, 1);
});
