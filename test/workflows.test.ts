import "./git-sandbox";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import pkg from "../package.json";
import { HARNESS_CI_CALL } from "../src/ci";
import { loadManifest } from "../src/manifest";

// The pull request gate cannot run here, so this checks what can be read from
// it: it parses, runs the full sequence on the Node.js versions that matter,
// has the history `ci` needs, and can neither write nor publish.

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CI_WORKFLOW_REL = ".github/workflows/ci.yml";

interface Step {
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
}

interface Workflow {
  on: Record<string, unknown>;
  permissions?: Record<string, string>;
  concurrency?: { group: string; "cancel-in-progress": unknown };
  jobs: Record<string, { needs?: string; strategy?: { matrix: { node: number[] } }; steps: Step[] }>;
}

function workflow(rel: string): { text: string; parsed: Workflow } {
  const text = readFileSync(join(ROOT, rel), "utf8");
  return { text, parsed: YAML.parse(text) as Workflow };
}

function nodeVersion(steps: Step[]): unknown {
  return steps.find((step) => step.uses?.startsWith("actions/setup-node@"))?.with?.["node-version"];
}

test("the pull request gate runs on pull requests and on main, read-only, replacing a superseded run", () => {
  const { text, parsed } = workflow(CI_WORKFLOW_REL);
  assert.deepEqual(Object.keys(parsed.on).sort(), ["pull_request", "push"]);
  assert.deepEqual(parsed.on.push, { branches: ["main"] });
  assert.deepEqual(parsed.permissions, { contents: "read" });
  for (const [name, job] of Object.entries(parsed.jobs)) assert.equal("permissions" in job, false, `${name} must not widen the workflow's permissions`);
  assert.doesNotMatch(text, /\bsecrets\.|id-token|NPM_TOKEN|npm publish|gh release/, "no secret, no publishing");
  assert.match(parsed.concurrency!.group, /github\.event\.pull_request\.number/);
  assert.equal(parsed.concurrency!["cancel-in-progress"], "${{ github.event_name == 'pull_request' }}");
});

test("the pull request gate covers the oldest supported Node.js and the one releases are published with", () => {
  const minimum = /^>=(\d+)$/.exec(pkg.engines.node);
  assert.ok(minimum, `engines.node is ${pkg.engines.node}: this test reads a plain ">=<major>" minimum`);
  const publishing = nodeVersion(workflow(".github/workflows/publish.yml").parsed.jobs.publish!.steps);
  assert.equal(typeof publishing, "number", "publish.yml no longer names its Node.js version as a number");

  const { gate } = workflow(CI_WORKFLOW_REL).parsed.jobs;
  assert.deepEqual(gate!.strategy!.matrix.node, [Number(minimum[1]), publishing]);
  assert.equal(nodeVersion(gate!.steps), "${{ matrix.node }}");
});

test("the pull request gate installs, typechecks, tests, builds, then lets the built CLI judge the change", () => {
  const { steps } = workflow(CI_WORKFLOW_REL).parsed.jobs.gate!;
  const checkout = steps.find((step) => step.uses?.startsWith("actions/checkout@"));
  assert.equal(checkout?.with?.["fetch-depth"], 0, "ci needs the history up to the merge-base");
  assert.equal(steps.indexOf(checkout!), 0);

  const runs = steps.flatMap((step) => (step.run === undefined ? [] : [step.run.trim()]));
  assert.deepEqual(runs, ["pnpm install --frozen-lockfile", "pnpm typecheck", "pnpm test", "pnpm build", "node dist/harness-kit.cjs ci"]);
  // Every script it names exists, and the CLI it runs is the file the build writes.
  for (const script of ["typecheck", "test", "build"]) assert.ok(script in pkg.scripts, script);
  assert.equal(pkg.bin["harness-kit"], "dist/harness-kit.cjs");
  assert.match(pkg.scripts.build, /--outfile=dist\/harness-kit\.cjs\b/);
});

test("the manifest declares the pull request gate, so verify fails if its ci call is removed", () => {
  assert.deepEqual(loadManifest(ROOT).validation?.ci_configs, [CI_WORKFLOW_REL]);
  const { text } = workflow(CI_WORKFLOW_REL);
  assert.match(text, HARNESS_CI_CALL);
  // verify matches the whole file as text: a step name or a comment that reads
  // like the call would keep verify passing after the command itself is gone.
  const withoutTheCommand = text
    .split("\n")
    .filter((line) => !/^\s*run: node dist\/harness-kit\.cjs ci$/.test(line))
    .join("\n");
  assert.notEqual(withoutTheCommand, text);
  assert.doesNotMatch(withoutTheCommand, HARNESS_CI_CALL);
});
