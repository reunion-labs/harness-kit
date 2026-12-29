import "./git-sandbox";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { coveringStampEvidence, movedStampEvidence, resolveChangeScope, startTaskRecord, readTaskRecord } from "../src/delivery";
import { ciCmd } from "../src/commands/ci";
import { DELIVER_NOT_ADOPTED_EXIT_CODE, deliverCmd } from "../src/commands/deliver";
import { initCmd } from "../src/commands/init";
import { syncCmd } from "../src/commands/sync";
import { verifyCmd } from "../src/commands/verify";
import { loadManifest } from "../src/manifest";
import { recordContextReview } from "../src/state";
import { withFakeGit } from "./fake-git";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const TSX = fileURLToPath(new URL("../node_modules/.bin/tsx", import.meta.url));

function write(repo: string, rel: string, content: string): void {
  const abs = join(repo, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content);
}

function commit(repo: string, message: string): void {
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync(
    "git",
    ["-c", "user.name=Harness Test", "-c", "user.email=harness@example.test", "commit", "-qm", message],
    { cwd: repo },
  );
}

function fixture(extraManifest = "", setup: (repo: string) => void = () => {}): string {
  const repo = mkdtempSync(join(tmpdir(), "hk-delivery-"));
  execFileSync("git", ["init", "-q"], { cwd: repo });
  write(
    repo,
    ".agents/manifest.yaml",
    `spec: ai-harness/v0
identity:
  name: delivery-fixture
  summary: delivery scope fixture
capabilities:
  test:
    run: 'node -e "if (process.env.HK_TEST_FAIL) process.exit(1)"'
modules:
  - name: core
    role: fixture
    entry: [src/core.ts]
    owns: [src/**]
    tests: [test/**]
    checks: [test]
    test_touch: required
${extraManifest}`,
  );
  write(repo, "src/core.ts", "export const value = 1;\n");
  write(repo, "test/core.test.ts", "// coverage\n");
  setup(repo);
  syncCmd(repo, { createEntry: true });
  commit(repo, "initial");
  return repo;
}

const LOCK = (version: string) =>
  JSON.stringify({
    schema: "ai-harness/upgrade-state/v1",
    package: "@erzhe/harness-kit",
    version,
    manifestSpec: "ai-harness/v0",
    appliedMigrations: ["upgrade-state-v1"],
  }) + "\n";

const POLICY_KEY = "knowledge:agents:knowledge/policy.md";
const CORE_KEY = "knowledge:agents:knowledge/core.md";

/**
 * Both knowledge items are reviewed, then mainline bumps package.json without a
 * review: knowledge/policy.md is already stale on the base every task starts from.
 */
function staleBaseFixture(): string {
  const repo = fixture(
    `knowledge:
  - path: knowledge/policy.md
    authority: policy
    binds: [package.json]
  - path: knowledge/core.md
    authority: derived
    binds: [src/core.ts]
`,
    (dir) => {
      write(dir, ".agents/harness.lock.json", LOCK("1.2.3"));
      write(dir, "package.json", '{ "name": "fixture", "version": "1.0.0" }\n');
      write(dir, ".agents/knowledge/policy.md", "# Policy\n");
      write(dir, ".agents/knowledge/core.md", "# Core\n");
    },
  );
  const manifest = loadManifest(repo);
  recordContextReview(repo, manifest, { path: "knowledge/policy.md", reason: "fixture review" });
  recordContextReview(repo, manifest, { path: "knowledge/core.md", reason: "fixture review" });
  commit(repo, "record reviews");
  write(repo, "package.json", '{ "name": "fixture", "version": "1.0.1" }\n');
  commit(repo, "bump dependency without review");
  return repo;
}

function captureJson(fn: () => number): { code: number; json: any } {
  const chunks: string[] = [];
  const orig = process.stdout.write.bind(process.stdout);
  (process.stdout as any).write = (s: string) => {
    chunks.push(String(s));
    return true;
  };
  let code: number;
  try {
    code = fn();
  } finally {
    (process.stdout as any).write = orig;
  }
  return { code, json: JSON.parse(chunks.join("")) };
}

test("resolveChangeScope: worktree dirty falls back to HEAD exact diff", () => {
  const repo = fixture();
  write(repo, "src/core.ts", "export const value = 2;\n");
  const scope = resolveChangeScope(repo);
  assert.equal(scope.kind, "worktree");
  assert.equal(scope.base, "HEAD");
  assert.ok(scope.changes.files.includes("src/core.ts"));
});

test("resolveChangeScope: task base covers later commits", () => {
  const repo = fixture();
  const started = startTaskRecord({ repo, note: "feature" });
  assert.equal(readTaskRecord(repo)?.baseSha, started.baseSha);
  write(repo, "src/core.ts", "export const value = 2;\n");
  write(repo, "test/core.test.ts", "// covers 2\n");
  commit(repo, "task commit");
  const scope = resolveChangeScope(repo);
  assert.equal(scope.kind, "task");
  assert.deepEqual(scope.changes.files.sort(), ["src/core.ts", "test/core.test.ts"]);
});

test("resolveChangeScope: clean worktree is empty without task", () => {
  const repo = fixture();
  const scope = resolveChangeScope(repo);
  assert.equal(scope.kind, "worktree");
  assert.equal(scope.changes.files.length, 0);
});

test("deliver accepts worktree changes and stamps evidence", () => {
  const repo = fixture();
  write(repo, "src/core.ts", "export const value = 2;\n");
  write(repo, "test/core.test.ts", "// covers 2\n");
  const { code, json } = captureJson(() => deliverCmd(repo, { json: true }));
  assert.equal(code, 0, JSON.stringify(json));
  assert.equal(json.status, "accepted");
  assert.equal(json.scope, "worktree");
  assert.equal(json.ok, true);
  assert.equal(json.verifyPassed, true);
});

test("deliver reports needs-work when checks fail", () => {
  const repo = fixture();
  write(repo, "src/core.ts", "export const value = 2;\n");
  write(repo, "test/core.test.ts", "// covers 2\n");
  const prev = process.env.HK_TEST_FAIL;
  process.env.HK_TEST_FAIL = "1";
  try {
    const { code, json } = captureJson(() => deliverCmd(repo, { json: true }));
    assert.equal(code, 1);
    assert.equal(json.status, "needs-work");
    assert.ok(json.next.some((step: string) => /deliver/.test(step)));
  } finally {
    if (prev === undefined) delete process.env.HK_TEST_FAIL;
    else process.env.HK_TEST_FAIL = prev;
  }
});

test("deliver no-change on clean tree", () => {
  const repo = fixture();
  const { code, json } = captureJson(() => deliverCmd(repo, { json: true }));
  assert.equal(code, 0, JSON.stringify(json));
  assert.equal(json.status, "no-change");
});

test("deliver accepts a task whose base already had stale context and lists it as maintenance", () => {
  const repo = staleBaseFixture();
  startTaskRecord({ repo, note: "unrelated feature" });
  write(repo, "src/other.ts", "export const other = 1;\n");
  write(repo, "test/other.test.ts", "// covers other\n");
  commit(repo, "feature");

  const { code, json } = captureJson(() => deliverCmd(repo, { json: true }));
  assert.equal(code, 0, JSON.stringify(json, null, 2));
  assert.equal(json.status, "accepted");
  assert.equal(json.scope, "task");
  assert.equal(json.adopted, true);
  assert.equal(json.verifyPassed, true);
  assert.equal(json.stamp.status, "accepted");
  assert.deepEqual(json.next, []);
  assert.deepEqual(json.inheritedContext.map((issue: any) => [issue.key, issue.inherited, issue.code]), [
    [POLICY_KEY, true, "sources-changed"],
  ]);
  assert.deepEqual(json.inheritedContext[0].changedSources, ["package.json"]);
  const refresh = json.nextActions.find((action: any) => action.id === `refresh-inherited-context:${POLICY_KEY}`);
  assert.equal(refresh.priority, "recommended");
  assert.equal(refresh.when, "harness-maintenance");
  assert.deepEqual(refresh.commands, [
    "git log -n 5 --oneline -- package.json",
    'npx -y @erzhe/harness-kit@1.2.3 record-context-review --repo . --path knowledge/policy.md --reason "<what you re-checked>"',
  ]);
  assert.equal(json.nextActions.filter((action: any) => action.priority === "required").length, 0);

  // Plain verify has no task base to attribute to; a stale review is advisory there as well.
  const plain = captureJson(() => verifyCmd(repo, { json: true, recordManualEvidence: false }));
  assert.equal(plain.code, 0);
  assert.ok(plain.json.context.some((issue: any) => issue.key === POLICY_KEY && !issue.inherited && issue.severity === "advisory"));
});

test("the CI gate judges a change the way deliver does, from the same base, without deliver's local state", () => {
  const repo = staleBaseFixture();
  const base = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
  write(repo, "src/other.ts", "export const other = 1;\n");
  write(repo, "test/other.test.ts", "// covers other\n");
  commit(repo, "feature");

  // Staleness already on the base is the target branch's maintenance in both gates.
  const gate = captureJson(() => ciCmd(repo, { base, fetch: false, json: true, env: {} }));
  assert.equal(gate.code, 0, JSON.stringify(gate.json.errors));
  assert.equal(gate.json.base.mergeBase, base);
  assert.ok(gate.json.verify.context.some((issue: any) => issue.key === POLICY_KEY && issue.inherited));
  const local = captureJson(() => deliverCmd(repo, { base, json: true }));
  assert.equal(local.json.status, "accepted");
  assert.equal(local.json.fingerprint, gate.json.runChecks.fingerprint, "same change, same fingerprint");
  assert.deepEqual(local.json.runChecks.checks.map((check: any) => check.id), gate.json.checks.map((check: any) => check.id));

  // A failing check fails both; ci never reads the stamp deliver just wrote.
  process.env.HK_TEST_FAIL = "1";
  try {
    const failing = captureJson(() => ciCmd(repo, { base, fetch: false, json: true, env: {} }));
    assert.equal(failing.code, 1);
    assert.equal(captureJson(() => deliverCmd(repo, { base, json: true })).json.status, "needs-work");
  } finally {
    delete process.env.HK_TEST_FAIL;
  }
});

test("deliver accepts a change that leaves its own review stale, and still separates the inherited part", () => {
  const repo = staleBaseFixture();
  startTaskRecord({ repo });
  write(repo, "src/core.ts", "export const value = 2;\n");
  write(repo, "test/core.test.ts", "// covers 2\n");

  const { code, json } = captureJson(() => deliverCmd(repo, { json: true }));
  assert.equal(code, 0, JSON.stringify(json, null, 2));
  assert.equal(json.status, "accepted");
  assert.equal(json.verifyPassed, true);
  assert.deepEqual(json.errors, []);
  assert.deepEqual(json.staleContext.map((issue: any) => [issue.key, issue.code, issue.severity]), [[CORE_KEY, "sources-changed", "advisory"]]);
  assert.deepEqual(json.inheritedContext.map((issue: any) => issue.key), [POLICY_KEY]);
  assert.equal(json.nextActions.some((action: any) => action.priority === "required"), false);
  assert.deepEqual(json.next, []);

  // Touching the stale bound source makes that staleness the task's own too: advisory, not inherited.
  write(repo, "package.json", '{ "name": "fixture", "version": "1.0.2" }\n');
  const touched = captureJson(() => deliverCmd(repo, { json: true }));
  assert.equal(touched.json.status, "accepted");
  assert.deepEqual(touched.json.inheritedContext, []);
  assert.deepEqual(touched.json.staleContext.map((issue: any) => issue.key).sort(), [CORE_KEY, POLICY_KEY].sort());
});

test("recording the task's own review keeps other inherited staleness non-blocking (worktree scope)", () => {
  const repo = staleBaseFixture();
  write(repo, "src/core.ts", "export const value = 2;\n");
  write(repo, "test/core.test.ts", "// covers 2\n");
  recordContextReview(repo, loadManifest(repo), { path: "knowledge/core.md", reason: "core still describes value" });

  const { code, json } = captureJson(() => deliverCmd(repo, { json: true }));
  assert.equal(code, 0, JSON.stringify(json, null, 2));
  assert.equal(json.status, "accepted");
  assert.equal(json.scope, "worktree");
  assert.deepEqual(json.inheritedContext.map((issue: any) => issue.key), [POLICY_KEY]);
});

test("deliver in a repository without a manifest is not-adopted, not needs-work", () => {
  const repo = mkdtempSync(join(tmpdir(), "hk-delivery-plain-"));
  execFileSync("git", ["init", "-q"], { cwd: repo });
  write(repo, "src/app.ts", "export const app = 1;\n");
  commit(repo, "initial");
  write(repo, "src/app.ts", "export const app = 2;\n");

  const { code, json } = captureJson(() => deliverCmd(repo, { json: true }));
  assert.equal(code, DELIVER_NOT_ADOPTED_EXIT_CODE);
  assert.equal(code, 3);
  assert.equal(json.status, "not-adopted");
  assert.equal(json.ok, false);
  assert.equal(json.adopted, false);
  assert.deepEqual(json.changed, ["src/app.ts"]);
  assert.deepEqual(json.harnessTargets, { enclosing: null, nested: [] });
  assert.equal(json.stamp.found, false);
  assert.match(json.next[0], /not adopted by harness-kit.*own conventions.*do not re-run deliver/);
  assert.ok(json.next.every((step: string) => !/^re-run/.test(step)));
  assert.deepEqual(json.nextActions.map((action: any) => action.id), ["validate-with-repository-conventions"]);
  // Nothing is recorded for a repository Harness does not manage.
  assert.equal(existsSync(join(repo, ".git", "harness-kit", "validation")), false);

  const outsideGit = mkdtempSync(join(tmpdir(), "hk-delivery-nogit-"));
  const bare = captureJson(() => deliverCmd(outsideGit, { json: true }));
  assert.equal(bare.code, 3);
  assert.equal(bare.json.status, "not-adopted");
});

test("the real CLI exits 3 with a single not-adopted document", () => {
  const repo = mkdtempSync(join(tmpdir(), "hk-delivery-cli-"));
  execFileSync("git", ["init", "-q"], { cwd: repo });
  const result = spawnSync(TSX, [CLI, "deliver", "--repo", repo, "--json"], { encoding: "utf8" });
  assert.equal(result.status, 3, result.stderr + result.stdout);
  assert.equal(JSON.parse(result.stdout).status, "not-adopted");

  const text = spawnSync(TSX, [CLI, "deliver", "--repo", repo], { encoding: "utf8" });
  assert.equal(text.status, 3);
  assert.match(text.stdout, /deliver: NOT-ADOPTED/);
  assert.match(text.stdout, /Validate with this repository's own conventions/);
  assert.doesNotMatch(text.stdout, /NEEDS-WORK|re-run:/);
});

test("a subdirectory of a Harness target is redirected to the target root, never reported as not-adopted", () => {
  const repo = fixture();
  mkdirSync(join(repo, "src", "nested"), { recursive: true });
  const { code, json } = captureJson(() => deliverCmd(join(repo, "src", "nested"), { json: true }));
  assert.equal(code, 1);
  assert.equal(json.status, "needs-work");
  assert.equal(json.adopted, true);
  assert.equal(json.harnessTargets.enclosing, realpathSync(repo));
  assert.equal(json.nextActions[0].id, "deliver-at-harness-target-root");
  assert.match(json.nextActions[0].commands[0], new RegExp(`deliver --repo ${realpathSync(repo).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`));
});

test("a monorepo root without a manifest points changed files at their nested Harness target", () => {
  const repo = mkdtempSync(join(tmpdir(), "hk-delivery-mono-"));
  execFileSync("git", ["init", "-q"], { cwd: repo });
  write(repo, "packages/app/.agents/manifest.yaml", "spec: ai-harness/v0\nidentity: { name: app, summary: app }\n");
  write(repo, "packages/app/src/app.ts", "export const app = 1;\n");
  write(repo, "packages/lib/src/lib.ts", "export const lib = 1;\n");
  commit(repo, "initial");

  write(repo, "packages/lib/src/lib.ts", "export const lib = 2;\n");
  const untouched = captureJson(() => deliverCmd(repo, { json: true }));
  assert.equal(untouched.code, 3);
  assert.deepEqual(untouched.json.harnessTargets.nested, [join(repo, "packages/app")]);
  assert.deepEqual(untouched.json.nextActions.map((action: any) => action.id), ["validate-with-repository-conventions"]);

  write(repo, "packages/app/src/app.ts", "export const app = 2;\n");
  const touched = captureJson(() => deliverCmd(repo, { json: true }));
  assert.equal(touched.code, 3);
  assert.equal(touched.json.status, "not-adopted");
  const nested = touched.json.nextActions.find((action: any) => action.id === "deliver-nested-harness-targets");
  assert.deepEqual(nested.commands, [`npx -y @erzhe/harness-kit@latest deliver --repo ${join(repo, "packages/app")}`]);
});

test("coveringStampEvidence returns the deliver evidence only while its stamp covers the scope", () => {
  const repo = fixture();
  write(repo, "src/core.ts", "export const value = 2;\n");
  write(repo, "test/core.test.ts", "// covers 2\n");
  assert.equal(coveringStampEvidence(repo, resolveChangeScope(repo)), null);

  const { code, json } = captureJson(() => deliverCmd(repo, { json: true }));
  assert.equal(code, 0, JSON.stringify(json));
  const covered = coveringStampEvidence(repo, resolveChangeScope(repo));
  assert.equal(covered?.fingerprint, json.fingerprint);
  assert.equal(covered?.verifyPassed, true);

  write(repo, "src/core.ts", "export const value = 3;\n");
  assert.equal(coveringStampEvidence(repo, resolveChangeScope(repo)), null);
});

test("a nested target's deliver report carries that target's own stamp, not the enclosing root's", () => {
  const repo = fixture("", (root) => {
    write(
      root,
      "packages/app/.agents/manifest.yaml",
      `spec: ai-harness/v0
identity: { name: app, summary: nested app }
capabilities:
  test: { run: "true" }
modules:
  - name: app
    role: nested fixture
    entry: [src/app.ts]
    owns: [src/**]
    tests: [test/**]
    checks: [test]
`,
    );
    write(root, "packages/app/src/app.ts", "export const app = 1;\n");
    write(root, "packages/app/test/app.test.ts", "// app coverage\n");
    syncCmd(join(root, "packages/app"), { createEntry: true });
  });
  // The root target has an accepted stamp of its own.
  write(repo, "src/core.ts", "export const value = 2;\n");
  write(repo, "test/core.test.ts", "// covers 2\n");
  const root = captureJson(() => deliverCmd(repo, { json: true }));
  assert.equal(root.json.status, "accepted", JSON.stringify(root.json.errors));

  write(repo, "packages/app/src/app.ts", "export const app = 2;\n");
  write(repo, "packages/app/test/app.test.ts", "// covers app 2\n");
  const app = captureJson(() => deliverCmd(join(repo, "packages/app"), { json: true }));
  assert.equal(app.json.status, "accepted", JSON.stringify(app.json.errors));
  assert.equal(app.json.stamp.status, "accepted");
  assert.equal(app.json.stamp.fingerprint, app.json.fingerprint);
  assert.notEqual(app.json.stamp.session, root.json.stamp.session);
});

test("evidence text always closes with the hook proof line, also without any hooks installed", () => {
  const repo = fixture();
  write(repo, "src/core.ts", "export const value = 2;\n");
  write(repo, "test/core.test.ts", "// covers 2\n");
  assert.equal(captureJson(() => deliverCmd(repo, { json: true })).json.status, "accepted");
  const text = spawnSync(TSX, [CLI, "evidence", "--repo", repo], { cwd: repo, encoding: "utf8" }).stdout;
  assert.match(text, /stamp source: deliver\/manual — this record is not hook proof; see "hook proof" below/);
  assert.match(text, /session intercept: none/);
  assert.match(text, /hook proof \(hookActive\): no/);
});

test("deliver names the review its own context needs: recommended for a stale one, required for a missing one", () => {
  const repo = staleBaseFixture();
  startTaskRecord({ repo });
  write(repo, "src/core.ts", "export const value = 2;\n");
  write(repo, "test/core.test.ts", "// covers 2\n");
  const { json } = captureJson(() => deliverCmd(repo, { json: true }));
  assert.equal(json.status, "accepted");
  const review = json.nextActions.find((action: any) => action.id === "record-context-reviews");
  assert.equal(review.priority, "recommended");
  assert.deepEqual(review.commands, [
    'npx -y @erzhe/harness-kit@1.2.3 record-context-review --repo . --path knowledge/core.md --reason "<what you re-checked>"',
  ]);
  // The inherited item stays maintenance, outside this review.
  assert.doesNotMatch(review.commands[0], /policy/);

  // The task declares an authority and never reviews it: that still blocks, with the command in both lists.
  write(repo, ".agents/knowledge/rules.md", "# Rules\n");
  const manifestPath = join(repo, ".agents/manifest.yaml");
  writeFileSync(manifestPath, readFileSync(manifestPath, "utf8").replace("knowledge:\n", "knowledge:\n  - path: knowledge/rules.md\n    authority: policy\n"));
  syncCmd(repo);
  const blocked = captureJson(() => deliverCmd(repo, { json: true }));
  assert.equal(blocked.code, 1);
  assert.equal(blocked.json.status, "needs-work");
  // The same action twice: required for the review that is missing, recommended for the one that is stale.
  const required = blocked.json.nextActions.find((action: any) => action.id === "record-context-reviews" && action.priority === "required");
  assert.deepEqual(blocked.json.nextActions.filter((action: any) => action.id === "record-context-reviews").map((action: any) => action.priority), ["required", "recommended"]);
  assert.deepEqual(required.commands, [
    'npx -y @erzhe/harness-kit@1.2.3 record-context-review --repo . --path knowledge/rules.md --reason "<what you re-checked>"',
  ]);
  assert.ok(blocked.json.next.some((step: string) => /record-context-review --repo \. --path knowledge\/rules\.md/.test(step)), blocked.json.next.join("\n"));
  assert.ok(blocked.json.errors.some((message: string) => message.includes("knowledge:agents:knowledge/rules.md")));
});

test("deliver stops on a reviewed document the task deleted, and tells people to restore it or drop the registration", () => {
  const repo = staleBaseFixture();
  startTaskRecord({ repo });
  execFileSync("git", ["rm", "-q", ".agents/knowledge/core.md"], { cwd: repo });

  const { code, json } = captureJson(() => deliverCmd(repo, { json: true }));
  assert.equal(code, 1);
  assert.equal(json.status, "needs-work");
  assert.deepEqual(json.staleContext, []);
  assert.ok(
    json.next.includes(
      "restore .agents/knowledge/core.md, or remove the knowledge entry `path: knowledge/core.md` from .agents/manifest.yaml and run sync: 已复核的知识文档不存在；恢复该文档，或从 manifest 的 knowledge 里去掉这条登记",
    ),
    json.next.join("\n"),
  );
  assert.equal(json.nextActions.find((action: any) => action.id === "restore-context-targets").priority, "required");
  // Nothing sends anyone to record a review of this document: there is none to review.
  assert.doesNotMatch(JSON.stringify([json.next, json.nextActions]), /record-context-review[^"]*core\.md/);

  const text = spawnSync(TSX, [CLI, "deliver", "--repo", repo], { encoding: "utf8" });
  assert.equal(text.status, 1);
  assert.match(text.stdout, /deliver: NEEDS-WORK/);
  assert.match(text.stdout, /^NEXT\n  - restore \.agents\/knowledge\/core\.md, or remove the knowledge entry `path: knowledge\/core\.md` from \.agents\/manifest\.yaml and run sync: /m);
  assert.doesNotMatch(text.stdout, /record-context-review[^\n]*core\.md/);
});

test("a document that was already gone on the task base is maintenance, worded as a missing document and not as a review to refresh", () => {
  const repo = staleBaseFixture();
  execFileSync("git", ["rm", "-q", ".agents/knowledge/core.md"], { cwd: repo });
  commit(repo, "mainline deleted a reviewed document");
  const { baseSha } = startTaskRecord({ repo });
  // src/core.ts is a bound source of the deleted document. Editing it does not make the deletion this task's:
  // whether the document exists does not depend on what its sources say.
  write(repo, "src/core.ts", "export const value = 2;\n");
  write(repo, "test/core.test.ts", "// covers 2\n");

  const { code, json } = captureJson(() => deliverCmd(repo, { json: true }));
  assert.deepEqual([code, json.status], [0, "accepted"], JSON.stringify(json.errors));
  const action = json.nextActions.find((item: any) => item.id === `refresh-inherited-context:${CORE_KEY}`);
  assert.equal(action.title, "Restore the missing context document, or remove its registration: knowledge/core.md");
  assert.deepEqual(action.commands, ["git log -n 5 --oneline -- .agents/knowledge/core.md"]);
  assert.ok(action.reason.includes(`It was already missing on task base ${baseSha}, so it does not block this delivery.`), action.reason);
  assert.doesNotMatch(action.reason, /Refresh it|already stale/);
});

test("deliver shows where its task record came from and warns when it may belong to an earlier task", () => {
  const repo = fixture();
  const record = startTaskRecord({ repo, note: "probe from another session" });
  write(repo, "src/core.ts", "export const value = 2;\n");
  write(repo, "test/core.test.ts", "// covers 2\n");
  let { json } = captureJson(() => deliverCmd(repo, { json: true }));
  assert.equal(json.scope, "task");
  assert.equal(json.task.baseSha, record.baseSha);
  assert.equal(json.task.note, "probe from another session");
  assert.deepEqual(json.taskWarnings, []);

  // An old record whose base is off the current branch.
  const gitDir = execFileSync("git", ["rev-parse", "--absolute-git-dir"], { cwd: repo, encoding: "utf8" }).trim();
  const old = { ...readTaskRecord(repo)!, createdAt: new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString() };
  execFileSync("git", ["checkout", "-q", "--orphan", "other"], { cwd: repo });
  commit(repo, "unrelated root");
  const dir = join(gitDir, "harness-kit", "task");
  const [name] = readdirSync(dir).filter((file: string) => file.startsWith("current-"));
  writeFileSync(join(dir, name!), JSON.stringify(old));
  ({ json } = captureJson(() => deliverCmd(repo, { json: true })));
  assert.equal(json.taskWarnings.length, 2, JSON.stringify(json.taskWarnings));
  assert.match(json.taskWarnings[0], /task record is 10 day\(s\) old/);
  assert.match(json.taskWarnings[1], /is not an ancestor of HEAD/);
  assert.match(json.taskWarnings[1], /task-start --repo \. first/);

  // A git too old for the ancestry check says so instead of dropping the warning.
  ({ json } = withFakeGit({ FAKE_GIT_VERSION: "2.20.1" }, () => captureJson(() => deliverCmd(repo, { json: true }))));
  assert.equal(json.taskWarnings.length, 2, JSON.stringify(json.taskWarnings));
  assert.match(json.taskWarnings[1], /^the task-base ancestry check needs git >= 2\.24 \(for --end-of-options\); found 2\.20\.1\./);
});

test("movedStampEvidence recognizes the delivered content after it was staged or committed, and nothing else", () => {
  const repo = fixture();
  startTaskRecord({ repo });
  write(repo, "src/core.ts", "export const value = 2;\n");
  write(repo, "test/core.test.ts", "// covers 2\n");
  assert.equal(movedStampEvidence(repo, resolveChangeScope(repo)), null, "nothing was delivered yet");
  assert.equal(captureJson(() => deliverCmd(repo, { json: true })).json.status, "accepted");

  // Unmoved: the exact stamp covers it; the content rule agrees.
  assert.ok(coveringStampEvidence(repo, resolveChangeScope(repo)));
  assert.equal(movedStampEvidence(repo, resolveChangeScope(repo))?.status, "verified");

  // Staged, then committed: the exact stamp is stale, the content is what was verified.
  execFileSync("git", ["add", "."], { cwd: repo });
  assert.equal(coveringStampEvidence(repo, resolveChangeScope(repo)), null);
  assert.equal(movedStampEvidence(repo, resolveChangeScope(repo))?.status, "verified");
  commit(repo, "the delivered work");
  assert.equal(coveringStampEvidence(repo, resolveChangeScope(repo)), null);
  assert.equal(movedStampEvidence(repo, resolveChangeScope(repo))?.status, "verified");

  // Other bytes, another base, or other checks are not a move between Git layers.
  write(repo, "src/core.ts", "export const value = 3;\n");
  assert.equal(movedStampEvidence(repo, resolveChangeScope(repo)), null);
  write(repo, "src/core.ts", "export const value = 2;\n");
  assert.ok(movedStampEvidence(repo, resolveChangeScope(repo)));
  assert.equal(movedStampEvidence(repo, resolveChangeScope(repo, { base: "HEAD~1" }))?.status, "verified", "the same base, named another way");
  assert.equal(movedStampEvidence(repo, resolveChangeScope(repo, { base: "HEAD" })), null, "a clean scope has nothing to cover");
  write(repo, "src/other.ts", "export const other = 1;\n");
  assert.equal(movedStampEvidence(repo, resolveChangeScope(repo)), null);
});

test("movedStampEvidence never turns a failed or outdated delivery into an accepted one", () => {
  const failing = fixture();
  startTaskRecord({ repo: failing });
  write(failing, "src/core.ts", "export const value = 2;\n");
  write(failing, "test/core.test.ts", "// covers 2\n");
  process.env.HK_TEST_FAIL = "1";
  try {
    assert.equal(captureJson(() => deliverCmd(failing, { json: true })).json.status, "needs-work");
  } finally {
    delete process.env.HK_TEST_FAIL;
  }
  execFileSync("git", ["add", "."], { cwd: failing });
  assert.equal(movedStampEvidence(failing, resolveChangeScope(failing)), null);

  // Staging other bytes than the delivered file holds: what would be committed was never checked.
  const partial = fixture();
  startTaskRecord({ repo: partial });
  write(partial, "src/core.ts", "export const value = 2;\n");
  write(partial, "test/core.test.ts", "// covers 2\n");
  assert.equal(captureJson(() => deliverCmd(partial, { json: true })).json.status, "accepted");
  write(partial, "src/core.ts", "export const value = 99;\n");
  execFileSync("git", ["add", "src/core.ts"], { cwd: partial });
  write(partial, "src/core.ts", "export const value = 2;\n");
  assert.equal(movedStampEvidence(partial, resolveChangeScope(partial)), null, "the index holds 99, the disk the delivered 2");
  // Staging the delivered bytes after all is the plain move again.
  execFileSync("git", ["add", "."], { cwd: partial });
  assert.ok(movedStampEvidence(partial, resolveChangeScope(partial)));

  // The manifest changed what must run after the delivery: the plan is no longer the one that ran.
  const replanned = fixture();
  startTaskRecord({ repo: replanned });
  write(replanned, "src/core.ts", "export const value = 2;\n");
  write(replanned, "test/core.test.ts", "// covers 2\n");
  assert.equal(captureJson(() => deliverCmd(replanned, { json: true })).json.status, "accepted");
  execFileSync("git", ["add", "."], { cwd: replanned });
  assert.ok(movedStampEvidence(replanned, resolveChangeScope(replanned)));
  write(replanned, "src/unowned.ts", "export const unowned = 1;\n");
  assert.equal(movedStampEvidence(replanned, resolveChangeScope(replanned)), null);
});

// ── a starter repository: no modules yet, no_match is the whitespace check ──

/** A small repository as `init` leaves it: real files, a real test command, and nothing in modules[]. */
function starterRepo(testCommand: string | null): string {
  const repo = mkdtempSync(join(tmpdir(), "hk-delivery-starter-"));
  execFileSync("git", ["init", "-q"], { cwd: repo });
  write(repo, "lib/math.js", "exports.add = (a, b) => a + b;\n");
  write(repo, "check/math.js", 'if (require("../lib/math").add(1, 2) !== 3) { console.error("add(1, 2) must be 3"); process.exit(1); }\n');
  write(repo, "README.md", "# tiny\n");
  // lib/, not src/: the starter's console.log invariant is not what this is about.
  write(repo, "package.json", JSON.stringify({ name: "tiny", scripts: testCommand ? { test: testCommand } : {} }, null, 2) + "\n");
  assert.equal(initCmd(repo, "tiny", false), 0);
  syncCmd(repo, { createEntry: true });
  commit(repo, "adopt harness");
  return repo;
}

function deliverText(repo: string): { status: number; stdout: string } {
  const result = spawnSync(TSX, [CLI, "deliver", "--repo", repo], { cwd: repo, encoding: "utf8" });
  return { status: result.status ?? -1, stdout: result.stdout };
}

test("a starter repository is not accepted while its tests fail, and is once they pass", () => {
  const repo = starterRepo("node check/math.js");
  assert.match(loadManifest(repo).validation!.defaults!.no_match!.join(","), /^diff_check$/, "the starter still only lists the whitespace check");

  write(repo, "lib/math.js", "exports.add = (a, b) => a - b;\n");
  const broken = captureJson(() => deliverCmd(repo, { json: true }));
  assert.equal(broken.code, 1, JSON.stringify(broken.json));
  assert.equal(broken.json.status, "needs-work");
  assert.deepEqual(broken.json.runChecks.passed, ["diff_check"]);
  assert.deepEqual(broken.json.runChecks.failed.map((failure: any) => failure.id), ["test"]);
  assert.ok(broken.json.next.some((step: string) => /fix failing check "test": npm test/.test(step)), broken.json.next.join("\n"));
  // The text an Agent reads names the failing test and its output.
  const text = deliverText(repo);
  assert.equal(text.status, 1);
  assert.match(text.stdout, /run-checks: not-verified \(1 passed, 1 failed\); passed: diff_check\n/);
  assert.match(text.stdout, /ERR {2}test: FAILED \(exit 1\) — npm test/);
  assert.match(text.stdout, /add\(1, 2\) must be 3/);
  assert.match(text.stdout, /deliver: NEEDS-WORK/);
  assert.doesNotMatch(text.stdout, /ACCEPTED/);

  write(repo, "lib/math.js", "exports.add = (a, b) => b + a;\n");
  const fixed = captureJson(() => deliverCmd(repo, { json: true }));
  assert.equal(fixed.code, 0, JSON.stringify(fixed.json));
  assert.equal(fixed.json.status, "accepted");
  assert.deepEqual(fixed.json.runChecks.passed, ["diff_check", "test"]);
  assert.match(deliverText(repo).stdout, /run-checks: verified-with-advisories \(2 passed, 0 failed\); passed: diff_check, test/);
});

test("a change made only of documents is accepted on the whitespace check, with or without tests", () => {
  for (const testCommand of ["node check/math.js", null]) {
    const repo = starterRepo(testCommand);
    // Even with the tests broken on the base: a document cannot have broken them.
    write(repo, "README.md", "# tiny\n\nUsage notes.\n");
    write(repo, ".gitignore", "node_modules\n");
    const { code, json } = captureJson(() => deliverCmd(repo, { json: true }));
    assert.equal(code, 0, JSON.stringify(json));
    assert.equal(json.status, "accepted");
    assert.deepEqual(json.runChecks.passed, ["diff_check"], String(testCommand));
  }
});

test("without any check that can judge code, deliver says what is missing instead of ACCEPTED", () => {
  const repo = starterRepo(null);
  assert.equal(loadManifest(repo).capabilities!.test, undefined);
  write(repo, "lib/math.js", "exports.add = (a, b) => a - b;\n");
  const { code, json } = captureJson(() => deliverCmd(repo, { json: true }));
  assert.equal(code, 1, JSON.stringify(json));
  assert.equal(json.status, "needs-work");
  const gap = json.runChecks.gaps.find((item: any) => item.kind === "no-behavior-check");
  assert.equal(gap.where, "lib/math.js");
  assert.ok(json.next.some((step: string) => /capabilities\.test/.test(step)), json.next.join("\n"));
  const text = deliverText(repo).stdout;
  assert.match(text, /ERR {2}\[no-behavior-check\] lib\/math\.js/);
  assert.match(text, /capabilities\.test/);
  assert.doesNotMatch(text, /ACCEPTED/);

  // The next step it names works: declare the real test command, sync, deliver again.
  const manifest = readFileSync(join(repo, ".agents/manifest.yaml"), "utf8");
  write(repo, ".agents/manifest.yaml", manifest.replace("capabilities:\n", 'capabilities:\n  test: { run: "node check/math.js" }\n'));
  syncCmd(repo, {});
  const declared = captureJson(() => deliverCmd(repo, { json: true }));
  assert.equal(declared.json.status, "needs-work", "now the real test runs, and it fails on the broken code");
  assert.deepEqual(declared.json.runChecks.failed.map((failure: any) => failure.id), ["test"]);
  write(repo, "lib/math.js", "exports.add = (a, b) => b + a;\n");
  assert.equal(captureJson(() => deliverCmd(repo, { json: true })).json.status, "accepted");
});

test("without a test command, configuration and plain text are accepted and the output says no test ran", () => {
  const repo = starterRepo(null);
  for (const [file, content] of [[".prettierrc", '{"semi":false}\n'], ["docs/usage.txt", "Usage: tiny\n"], [".vscode/settings.json", '{"editor.tabSize":2}\n']] as const) {
    write(repo, file, content);
    const { code, json } = captureJson(() => deliverCmd(repo, { json: true }));
    assert.equal(code, 0, `${file}: ${JSON.stringify(json.runChecks?.gaps)}`);
    assert.equal(json.status, "accepted", file);
    assert.deepEqual(json.runChecks.passed, ["diff_check"]);
    const said = json.runChecks.gaps.find((gap: any) => gap.kind === "no-behavior-check");
    assert.deepEqual([said.severity, said.where], ["advisory", file]);
    // The text an Agent reads says what the ACCEPTED rests on.
    const text = deliverText(repo);
    assert.equal(text.status, 0, text.stdout);
    assert.match(text.stdout, /WARN \[no-behavior-check\] .*只做了空白检查（diff_check），没有跑过任何测试/);
    assert.match(text.stdout, /deliver: ACCEPTED/);
    execFileSync("git", ["clean", "-fdq", "--", file], { cwd: repo });
  }
  // Code together with such a file is still refused, for the code.
  write(repo, ".prettierrc", '{"semi":false}\n');
  write(repo, "lib/math.js", "exports.add = (a, b) => a - b;\n");
  const refused = captureJson(() => deliverCmd(repo, { json: true }));
  assert.equal(refused.json.status, "needs-work");
  const gap = refused.json.runChecks.gaps.find((item: any) => item.kind === "no-behavior-check");
  assert.deepEqual([gap.severity, gap.where], ["blocking", "lib/math.js"]);
});

// ── a registered interface changed on purpose ───────────────────────────────

test("deliver on a changed contract names accept-contract, and following its NEXT reaches ACCEPTED", () => {
  const repo = fixture(
    `contracts:
  - id: http-api
    kind: api
    desc: routes this service answers
    breaking_needs: minor
    snapshot: cat src/routes.txt
`,
    (dir) => {
      write(dir, ".agents/harness.lock.json", LOCK("1.2.3"));
      write(dir, "src/routes.txt", "GET /v1/users\n");
    },
  );
  assert.equal(spawnSync(TSX, [CLI, "accept-contract", "--repo", repo], { encoding: "utf8" }).status, 0);
  commit(repo, "accept the interface baseline");

  write(repo, "src/routes.txt", "GET /v1/users\nGET /v1/orders\n");
  write(repo, "test/core.test.ts", "// covers orders\n");
  const first = captureJson(() => deliverCmd(repo, { json: true }));
  assert.equal(first.code, 1);
  assert.equal(first.json.status, "needs-work");
  assert.ok(first.json.errors.some((message: string) => /http-api: contract drifted from baseline \(breaking -> minor\)/.test(message)), first.json.errors.join("\n"));
  const accept = "npx -y @erzhe/harness-kit@1.2.3 accept-contract --repo . --id http-api";
  // The step is in NEXT before the re-run, with the exact command.
  const next: string[] = first.json.next;
  const acceptStep = next.findIndex((step) => step.includes(accept));
  assert.ok(acceptStep >= 0, next.join("\n"));
  assert.ok(acceptStep < next.findIndex((step) => step.startsWith("re-run:")), next.join("\n"));
  assert.match(next[acceptStep]!, /^if this contract change is intended, accept it: /);
  assert.match(next[acceptStep]!, /otherwise restore the interface/);
  const action = first.json.nextActions.find((item: any) => item.id === "accept-contract-changes");
  assert.equal(action.priority, "required");
  assert.deepEqual(action.commands, [accept]);
  const text = spawnSync(TSX, [CLI, "deliver", "--repo", repo], { cwd: repo, encoding: "utf8" }).stdout;
  assert.match(text, /NEXT\n(?: {2}- .*\n)* {2}- if this contract change is intended, accept it: npx -y @erzhe\/harness-kit@1\.2\.3 accept-contract --repo \. --id http-api/);

  // Re-running alone keeps failing; the named command, then the re-run, is accepted.
  assert.equal(captureJson(() => deliverCmd(repo, { json: true })).json.status, "needs-work");
  const accepted = spawnSync(TSX, [CLI, ...accept.split(" ").slice(3)], { cwd: repo, encoding: "utf8" });
  assert.equal(accepted.status, 0, accepted.stdout + accepted.stderr);
  const second = captureJson(() => deliverCmd(repo, { json: true }));
  assert.equal(second.code, 0, JSON.stringify(second.json));
  assert.equal(second.json.status, "accepted");
  assert.deepEqual(second.json.next, []);
});
