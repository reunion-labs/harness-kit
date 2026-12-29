import "./git-sandbox";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import pkg from "../package.json";
import { CI_EXIT } from "../src/commands/ci";
import { syncCmd } from "../src/commands/sync";
import { buildProgram } from "../src/program";

// What a downstream repository's pipeline depends on. It reads the version from
// .agents/harness.lock.json and runs that CLI directly, so a release that
// changes any of this breaks the merge request that upgrades to it:
// - `--version` prints the package version;
// - `ci` accepts the arguments the CI templates (examples/ci) use and document,
//   keeps its three exit codes, and keeps the `--json` report;
// - `plan-checks` keeps its arguments, exit codes and `--json` report.
// The invocations are read from the templates and documents, not repeated
// here, so a template and the CLI cannot change separately.

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI = join(ROOT, "src", "cli.ts");
const TSX = join(ROOT, "node_modules", ".bin", "tsx");
const CI_EXAMPLES = join(ROOT, "examples", "ci");
const PINNED_CLI = 'npx -y "@erzhe/harness-kit@${version}"';

function read(...segments: string[]): string {
  return readFileSync(join(...segments), "utf8");
}

/** The arguments of every pinned CLI call in a script. */
function pinnedCalls(script: string): string[][] {
  return script.split("\n").flatMap((line) => {
    const at = line.indexOf(PINNED_CLI);
    return at < 0 ? [] : [line.slice(at + PINNED_CLI.length).trim().split(/\s+/).filter(Boolean)];
  });
}

/** Options a template's comments tell the reader to append to its call. */
function appendedOptions(template: string): string[] {
  const prose = template.replace(/\n\s*#\s?/g, " ");
  return [...prose.matchAll(/\bappend\s+(--[a-z][a-z-]*)/g)].map((match) => match[1]!);
}

/** How the CI templates call the CLI: [where it is written, arguments]. */
function templateInvocations(): Array<[source: string, args: string[]]> {
  const githubText = read(CI_EXAMPLES, "github-actions.yml");
  const gitlabText = read(CI_EXAMPLES, "gitlab-ci.yml");
  const github = YAML.parse(githubText) as { jobs: Record<string, { steps: Array<{ run?: string }> }> };
  const gitlab = YAML.parse(gitlabText) as Record<string, { script: string[] }>;
  const githubRuns = Object.values(github.jobs).flatMap((job) => job.steps.map((step) => step.run ?? ""));
  const gitlabScripts = Object.values(gitlab).flatMap((job) => job.script ?? []);
  const fenced = [...read(CI_EXAMPLES, "README.md").matchAll(/```sh\n([\s\S]*?)```/g)].map((match) => match[1]!);
  const found: Array<[string, string[]]> = [
    ...githubRuns.flatMap(pinnedCalls).map((args): [string, string[]] => ["github-actions.yml", args]),
    ...gitlabScripts.flatMap(pinnedCalls).map((args): [string, string[]] => ["gitlab-ci.yml", args]),
    ...fenced.flatMap(pinnedCalls).map((args): [string, string[]] => ["README.md", args]),
  ];
  for (const [name, text] of [["github-actions.yml", githubText], ["gitlab-ci.yml", gitlabText]] as const)
    for (const option of appendedOptions(text)) found.push([`${name} (append)`, ["ci", option]]);
  return found;
}

/** Options the CI README names in code spans, without the placeholder: `--base <ref>` -> --base. */
function documentedOptions(markdown: string): string[] {
  return [...new Set([...markdown.matchAll(/`(--[a-z][a-z-]*)(?: <[^`>]+>)?`/g)].map((match) => match[1]!))];
}

// The README also names options of git itself, in sentences about what ci runs.
const GIT_OWN_OPTIONS = ["--end-of-options"];

const MANIFEST = `spec: ai-harness/v0
identity:
  name: downstream-fixture
  summary: a repository whose pipeline runs harness-kit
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
validation:
  checksets:
    quick:
      checks: [test]
`;
// The fixture's test capability fails when src/core.ts says "broken".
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

/** A pipeline's checkout: the feature branch of a repository whose main it forked from. */
function pipelineCheckout(): { repo: string; forkPoint: string } {
  const origin = mkdtempSync(join(tmpdir(), "hk-contract-origin-"));
  git(origin, ["init", "-q", "-b", "main"]);
  write(origin, ".agents/manifest.yaml", MANIFEST);
  write(origin, "checks/test.mjs", CHECK);
  write(origin, "src/core.ts", "export const value = 1;\n");
  write(origin, "test/core.test.ts", "// covers 1\n");
  syncCmd(origin, { createEntry: true });
  const forkPoint = commit(origin, "initial");
  git(origin, ["checkout", "-q", "-b", "feature"]);
  write(origin, "src/core.ts", "export const value = 2;\n");
  write(origin, "test/core.test.ts", "// covers 2\n");
  commit(origin, "feature");
  git(origin, ["checkout", "-q", "main"]);
  const repo = join(mkdtempSync(join(tmpdir(), "hk-contract-clone-")), "repo");
  execFileSync("git", ["clone", "-q", "--branch", "feature", origin, repo], { stdio: "ignore" });
  return { repo, forkPoint };
}

/** The variables each template's platform sets for a merge / pull request against main. */
function platformEnv(source: string, forkPoint: string): Record<string, string> {
  return source.startsWith("gitlab")
    ? { GITLAB_CI: "true", CI_PIPELINE_SOURCE: "merge_request_event", CI_MERGE_REQUEST_TARGET_BRANCH_NAME: "main", CI_MERGE_REQUEST_DIFF_BASE_SHA: forkPoint }
    : { GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "pull_request", GITHUB_BASE_REF: "main" };
}

/** Run the CLI as a pipeline step does: in the checkout, with only the CI variables the case sets. */
function cli(cwd: string, args: string[], env: Record<string, string> = {}): { code: number | null; stdout: string; stderr: string; body: any } {
  const base: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) if (!/^(GITHUB_|GITLAB_|CI_|HARNESS_KIT_)/.test(key)) base[key] = value;
  const result = spawnSync(TSX, [CLI, ...args], { cwd, encoding: "utf8", env: { ...base, ...env } });
  let body: any = null;
  try {
    body = JSON.parse(result.stdout);
  } catch {
    body = null;
  }
  return { code: result.status, stdout: result.stdout, stderr: result.stderr, body };
}

function kind(value: unknown): string {
  return value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
}

/** Every named field is present with one of its allowed kinds; more fields may exist. */
function assertFields(value: any, fields: Record<string, string>, where: string): void {
  assert.equal(kind(value), "object", where);
  for (const [name, allowed] of Object.entries(fields)) {
    assert.ok(name in value, `${where}.${name} is missing`);
    assert.ok(allowed.split("|").includes(kind(value[name])), `${where}.${name} is ${kind(value[name])}, expected ${allowed}`);
  }
}

const CI_REPORT = {
  schema: "string",
  status: "string",
  ok: "boolean",
  exitCode: "number",
  errorKind: "string|null",
  git: "object",
  base: "object",
  history: "object|null",
  changed: "array",
  checks: "array",
  blockingGaps: "array",
  runChecks: "object|null",
  verifyPassed: "boolean|null",
  verify: "object|null",
  warnings: "array",
  errors: "array",
};
const CI_REPORT_BASE = { source: "string|null", value: "string|null", ref: "string|null", commit: "string|null", mergeBase: "string|null", head: "string|null" };
const CI_REPORT_HISTORY = { shallow: "boolean", fetch: "string", deepened: "number", unshallowed: "boolean", commands: "array", warnings: "array" };

function assertCiReport(body: any, where: string): void {
  assertFields(body, CI_REPORT, where);
  assert.equal(body.schema, "ai-harness/ci-report/v1", where);
  assertFields(body.git, { version: "string|null", checkConfig: "string" }, `${where}.git`);
  assertFields(body.base, CI_REPORT_BASE, `${where}.base`);
  if (body.history) assertFields(body.history, CI_REPORT_HISTORY, `${where}.history`);
  for (const check of body.checks) assertFields(check, { id: "string", status: "string", exitCode: "number", durationMs: "number" }, `${where}.checks[]`);
}

function ciOption(flag: string) {
  const ci = buildProgram().commands.find((command) => command.name() === "ci")!;
  return ci.options.find((option) => option.long === flag);
}

test("--version prints exactly the package version", () => {
  for (const flag of ["--version", "-V"]) {
    const result = cli(ROOT, [flag]);
    assert.equal(result.code, 0, flag);
    // Pipelines capture stdout and compare it with the version they asked for.
    assert.equal(result.stdout, `${pkg.version}\n`, flag);
  }
});

test("the CI templates call ci, pinned by the lock, in the ways this suite checks", () => {
  const invocations = templateInvocations();
  assert.deepEqual(
    invocations.map(([source, args]) => `${source}: ${args.join(" ")}`).sort(),
    [
      "README.md: ci --no-fetch",
      "github-actions.yml (append): ci --isolate-check-git-config",
      "github-actions.yml: ci",
      "gitlab-ci.yml (append): ci --isolate-check-git-config",
      "gitlab-ci.yml: ci",
    ],
    "a template calls the CLI in a new way: check it below before changing this list",
  );
});

test("ci accepts every invocation the CI templates give and passes a good change", () => {
  const { repo, forkPoint } = pipelineCheckout();
  for (const [source, args] of templateInvocations()) {
    const result = cli(repo, args, platformEnv(source, forkPoint));
    assert.equal(result.code, CI_EXIT.passed, `${source}: ${args.join(" ")}\n${result.stdout}${result.stderr}`);
    assert.match(result.stdout, /ci: PASSED/, source);
    assert.doesNotMatch(result.stderr, /^error: /m, source);
  }
});

test("ci accepts every option the CI README documents, each with its documented effect", () => {
  const documented = documentedOptions(read(CI_EXAMPLES, "README.md"));
  const ofCi = documented.filter((flag) => !GIT_OWN_OPTIONS.includes(flag));
  assert.deepEqual(ofCi.sort(), ["--base", "--isolate-check-git-config", "--json", "--no-fetch", "--remote"]);
  for (const flag of ofCi) assert.ok(ciOption(flag), `examples/ci/README.md documents ${flag}, which ci no longer defines`);
  for (const flag of GIT_OWN_OPTIONS) {
    assert.ok(documented.includes(flag), `${flag} is no longer in the README: drop it from GIT_OWN_OPTIONS`);
    assert.equal(ciOption(flag), undefined);
  }

  const { repo, forkPoint } = pipelineCheckout();
  // All of them in one call, with no CI variable to fall back on.
  const all = cli(repo, ["ci", "--base", forkPoint, "--remote", "origin", "--no-fetch", "--isolate-check-git-config", "--json"]);
  assert.equal(all.code, CI_EXIT.passed, all.stdout + all.stderr);
  assertCiReport(all.body, "report");
  assert.deepEqual({ source: all.body.base.source, value: all.body.base.value, mergeBase: all.body.base.mergeBase }, { source: "option", value: forkPoint, mergeBase: forkPoint });
  assert.equal(all.body.history.remote, "origin");
  assert.equal(all.body.history.fetch, "skipped");
  assert.equal(all.body.git.checkConfig, "isolated");

  // The options of ci the templates do not mention are still part of its interface.
  const profiled = cli(repo, ["ci", "-C", repo, "--base", "main", "--profile", "quick", "--json"]);
  assert.equal(profiled.code, CI_EXIT.passed, profiled.stdout + profiled.stderr);
  assert.equal(profiled.body.runChecks.profile, "quick");
  const elsewhere = cli(tmpdir(), ["ci", "--repo", repo, "--base", "main", "--json"]);
  assert.equal(elsewhere.code, CI_EXIT.passed, elsewhere.stdout + elsewhere.stderr);
});

test("ci keeps its three exit codes and says the same in the report", () => {
  // The meanings are the documented ones.
  const table = read(CI_EXAMPLES, "README.md");
  for (const [code, meaning] of [[CI_EXIT.passed, "Passed"], [CI_EXIT.failed, "The change failed"], [CI_EXIT.error, "Configuration / environment error"]] as const)
    assert.match(table, new RegExp(`^\\| ${code} \\| ${meaning}`, "m"));
  assert.deepEqual(CI_EXIT, { passed: 0, failed: 1, error: 2 });
  assert.match(table, /One `ai-harness\/ci-report\/v1` document/);

  const { repo, forkPoint } = pipelineCheckout();
  const pullRequest = platformEnv("github", forkPoint);

  // 0: the change passed.
  const passed = cli(repo, ["ci", "--json"], pullRequest);
  assert.equal(passed.code, 0, passed.stdout + passed.stderr);
  assertCiReport(passed.body, "passed");
  assert.deepEqual(
    { status: passed.body.status, ok: passed.body.ok, exitCode: passed.body.exitCode, errorKind: passed.body.errorKind, verifyPassed: passed.body.verifyPassed },
    { status: "passed", ok: true, exitCode: 0, errorKind: null, verifyPassed: true },
  );
  assert.equal(passed.body.base.source, "GITHUB_BASE_REF");
  assert.equal(passed.body.base.mergeBase, forkPoint);
  assert.deepEqual(passed.body.changed, ["src/core.ts", "test/core.test.ts"]);
  assert.deepEqual(passed.body.checks.map((check: any) => [check.id, check.status, check.exitCode]), [["test", "passed", 0]]);
  assert.equal(passed.body.runChecks.schema, "ai-harness/run-checks/v1");
  assert.equal(passed.body.verify.schema, "ai-harness/verify-report/v1");

  // 2: nothing was judged. No base, and a command line ci cannot read.
  const noBase = cli(repo, ["ci", "--json"]);
  assert.equal(noBase.code, 2, noBase.stdout + noBase.stderr);
  assertCiReport(noBase.body, "no base");
  assert.deepEqual(
    { status: noBase.body.status, ok: noBase.body.ok, exitCode: noBase.body.exitCode, errorKind: noBase.body.errorKind },
    { status: "error", ok: false, exitCode: 2, errorKind: "no-base" },
  );
  assert.deepEqual({ runChecks: noBase.body.runChecks, verify: noBase.body.verify, verifyPassed: noBase.body.verifyPassed }, { runChecks: null, verify: null, verifyPassed: null });
  assert.ok(noBase.body.errors.length > 0);
  assert.equal(cli(repo, ["ci"]).code, 2, "the same without --json");
  for (const malformed of [["ci", "--no-such-option"], ["ci", "--base"], ["ci", "--remote"], ["ci", "--profile"], ["ci", "unexpected-argument"]]) {
    const usage = cli(repo, malformed, pullRequest);
    assert.equal(usage.code, 2, `${malformed.join(" ")}: a malformed command line is not "the change failed"\n${usage.stderr}`);
    assert.match(usage.stderr, /^error: /m, malformed.join(" "));
  }
  // Asking for help is not an error.
  assert.equal(cli(repo, ["ci", "--help"]).code, 0);

  // 1: the change was judged and failed.
  write(repo, "src/core.ts", "export const value = 'broken';\n");
  const failed = cli(repo, ["ci", "--json"], pullRequest);
  assert.equal(failed.code, 1, failed.stdout + failed.stderr);
  assertCiReport(failed.body, "failed");
  assert.deepEqual(
    { status: failed.body.status, ok: failed.body.ok, exitCode: failed.body.exitCode, errorKind: failed.body.errorKind },
    { status: "failed", ok: false, exitCode: 1, errorKind: null },
  );
  assert.deepEqual(failed.body.checks.map((check: any) => [check.id, check.status]), [["test", "failed"]]);
  const failedText = cli(repo, ["ci"], pullRequest);
  assert.equal(failedText.code, 1, "the same without --json");
  assert.match(failedText.stdout, /ci: FAILED/);
});

const PLAN_REPORT = {
  schema: "string",
  requestedBase: "string",
  resolvedBase: "string|null",
  fingerprint: "string",
  changed: "array",
  affected: "array",
  gates: "array",
  checks: "array",
  gaps: "array",
  notes: "array",
  profile: "string|null",
  errors: "array",
};

function assertPlanReport(body: any, where: string): void {
  assertFields(body, PLAN_REPORT, where);
  assert.equal(body.schema, "ai-harness/plan-checks/v1", where);
  for (const check of body.checks) assertFields(check, { id: "string", reason: "string" }, `${where}.checks[]`);
  for (const gap of body.gaps) assertFields(gap, { kind: "string", where: "string", why: "string", suggestion: "string", severity: "string" }, `${where}.gaps[]`);
}

test("plan-checks is called the way the documents give it", () => {
  // No CI template calls plan-checks; these are the places that tell a reader how to.
  assert.match(read(ROOT, "SPEC-v0.md"), /^\| `harness plan-checks \[--base\] \[--profile\]` \|/m);
  assert.match(read(ROOT, "examples", "demo-run", ".agents", "playbooks", "verify-core.md"), /`harness-kit plan-checks --repo \.`/);
  const planChecks = buildProgram().commands.find((command) => command.name() === "plan-checks")!;
  assert.deepEqual(
    planChecks.options.map((option) => [option.flags, option.defaultValue]),
    [
      ["-C, --repo <dir>", undefined],
      ["--base <ref>", "HEAD"],
      ["--profile <checkset>", undefined],
      ["--json", false],
    ],
  );
});

test("plan-checks keeps its arguments, its exit codes and its report", () => {
  const { repo, forkPoint } = pipelineCheckout();

  // Nothing changed since HEAD, the default base: a plan with nothing in it is still a plan.
  const clean = cli(repo, ["plan-checks", "--json"]);
  assert.equal(clean.code, 0, clean.stdout + clean.stderr);
  assertPlanReport(clean.body, "clean");
  assert.deepEqual({ requestedBase: clean.body.requestedBase, changed: clean.body.changed, checks: clean.body.checks, errors: clean.body.errors }, { requestedBase: "HEAD", changed: [], checks: [], errors: [] });

  // 0: a plan was computed, for the change since --base.
  const planned = cli(tmpdir(), ["plan-checks", "--repo", repo, "--base", forkPoint, "--json"]);
  assert.equal(planned.code, 0, planned.stdout + planned.stderr);
  assertPlanReport(planned.body, "planned");
  assert.deepEqual(
    { requestedBase: planned.body.requestedBase, resolvedBase: planned.body.resolvedBase, changed: planned.body.changed, affected: planned.body.affected, profile: planned.body.profile },
    { requestedBase: forkPoint, resolvedBase: forkPoint, changed: ["src/core.ts", "test/core.test.ts"], affected: ["core"], profile: null },
  );
  assert.deepEqual(planned.body.checks, [{ id: "test", reason: "module:core" }]);
  assert.match(planned.body.fingerprint, /^[0-9a-f]{16,}$/);
  const profiled = cli(repo, ["plan-checks", "-C", repo, "--base", forkPoint, "--profile", "quick", "--json"]);
  assert.equal(profiled.code, 0, profiled.stdout + profiled.stderr);
  assert.equal(profiled.body.profile, "quick");
  assert.deepEqual(profiled.body.checks, [{ id: "test", reason: "profile:quick" }]);

  // Still 0 when the plan has gaps: plan-checks computes, it does not judge.
  write(repo, "docs/unowned.md", "no module owns this\n");
  const gaps = cli(repo, ["plan-checks", "--json"]);
  assert.equal(gaps.code, 0, gaps.stdout + gaps.stderr);
  assertPlanReport(gaps.body, "gaps");
  assert.ok(gaps.body.gaps.length > 0, gaps.stdout);
  const text = cli(repo, ["plan-checks"]);
  assert.equal(text.code, 0, text.stdout + text.stderr);
  assert.match(text.stdout, /^plan-checks \(base HEAD /m);

  // 1: no trustworthy plan (a base git cannot resolve), with one report on stdout that says why.
  const unknownBase = cli(repo, ["plan-checks", "--base", "no-such-ref", "--json"]);
  assert.equal(unknownBase.code, 1, unknownBase.stdout + unknownBase.stderr);
  assertPlanReport(unknownBase.body, "unknown base");
  assert.ok(unknownBase.body.errors.length > 0);
  assert.deepEqual(unknownBase.body.checks, []);
  assert.equal(cli(repo, ["plan-checks", "--base", "no-such-ref"]).code, 1, "the same without --json");
  // 1 as well: a command line plan-checks cannot read.
  for (const malformed of [["plan-checks", "--no-such-option"], ["plan-checks", "--base"], ["plan-checks", "--profile"]]) {
    const usage = cli(repo, malformed);
    assert.equal(usage.code, 1, malformed.join(" "));
    assert.match(usage.stderr, /^error: /m, malformed.join(" "));
  }
});
