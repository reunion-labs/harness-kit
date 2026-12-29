import "./git-sandbox";
import { test } from "node:test";
import assert from "node:assert/strict";
import { planChecks } from "../src/planner";
import type { Manifest } from "../src/manifest";

const base: Manifest = { spec: "ai-harness/v0", identity: { name: "x", summary: "s" } };

function withModules(extra: Partial<Manifest>): Manifest {
  return { ...base, capabilities: { test: { run: "t" }, typecheck: { run: "tc" } }, ...extra };
}

test("owns maps a changed file to its module and selects that module's checks", () => {
  const m = withModules({
    modules: [{ name: "api", role: "r", entry: [], owns: ["src/api/**"], tests: ["test/api/**"], checks: ["test"] }],
  });
  const p = planChecks(m, ["src/api/users.ts", "test/api/users.test.ts"]);
  assert.deepEqual(p.affected, ["api"]);
  assert.ok(p.checks.some((c) => c.id === "test" && c.reason === "module:api"));
  // test file was touched -> no missing-test-touch gap
  assert.ok(!p.gaps.some((g) => g.kind === "missing-test-touch"));
  assert.ok(!p.gaps.some((g) => g.kind === "unmapped-file"), "declared test files are mapped too");
});

test("changing prod code without touching tests yields a blocking missing-test-touch gap", () => {
  const m = withModules({
    modules: [
      { name: "api", role: "r", entry: [], owns: ["src/api/**"], tests: ["test/api/**"], checks: ["test"], test_touch: "required" },
    ],
  });
  const p = planChecks(m, ["src/api/users.ts"]);
  const gap = p.gaps.find((g) => g.kind === "missing-test-touch");
  assert.ok(gap, "missing-test-touch present");
  assert.equal(gap!.severity, "blocking");
  assert.equal(gap!.where, "api");
});

test("deleting a test file does not satisfy required test touch", () => {
  const m = withModules({
    modules: [
      { name: "api", role: "r", entry: [], owns: ["src/api/**"], tests: ["test/api/**"], checks: ["test"], test_touch: "required" },
    ],
  });
  const plan = planChecks(m, [
    { path: "src/api/users.ts", status: "M" },
    { path: "test/api/users.test.ts", status: "D" },
  ]);
  assert.equal(plan.gaps.find((gap) => gap.kind === "missing-test-touch")?.severity, "blocking");
});

test("the final worktree deletion wins over an earlier staged test modification", () => {
  const m = withModules({
    modules: [
      { name: "api", role: "r", entry: [], owns: ["src/api/**"], tests: ["test/api/**"], checks: ["test"], test_touch: "required" },
    ],
  });
  const plan = planChecks(m, [
    { path: "src/api/users.ts", status: "M", layer: "index" },
    { path: "test/api/users.test.ts", status: "M", layer: "index" },
    { path: "test/api/users.test.ts", status: "D", layer: "worktree" },
  ]);
  assert.equal(plan.gaps.find((gap) => gap.kind === "missing-test-touch")?.severity, "blocking");
});

test("missing test touch is advisory by default and can be disabled", () => {
  const advisory = withModules({
    modules: [{ name: "api", role: "r", entry: [], owns: ["src/api/**"], tests: ["test/api/**"], checks: ["test"] }],
  });
  assert.equal(planChecks(advisory, ["src/api/users.ts"]).gaps.find((g) => g.kind === "missing-test-touch")?.severity, "advisory");

  const off = withModules({
    modules: [
      { name: "api", role: "r", entry: [], owns: ["src/api/**"], tests: ["test/api/**"], checks: ["test"], test_touch: "off" },
    ],
  });
  assert.ok(!planChecks(off, ["src/api/users.ts"]).gaps.some((g) => g.kind === "missing-test-touch"));
});

test("a test-only change still selects the owning module checks", () => {
  const manifest = withModules({
    modules: [{ name: "api", role: "r", entry: [], owns: ["src/api/**"], tests: ["test/api/**"], checks: ["test"] }],
  });
  const plan = planChecks(manifest, ["test/api/users.test.ts"]);
  assert.deepEqual(plan.affected, ["api"]);
  assert.ok(plan.checks.some((check) => check.id === "test" && check.reason === "module:api"));
  assert.ok(!plan.gaps.some((gap) => gap.kind === "missing-test-touch"));
});

test("required coverage turns an unmapped production file into a blocking gap", () => {
  const m = withModules({
    modules: [{ name: "api", role: "r", entry: [], owns: ["src/api/**"], tests: ["test/api/**"], checks: ["test"] }],
    validation: { defaults: { no_match: ["typecheck"] }, required_coverage: ["src/**"] },
  });
  const gap = planChecks(m, ["src/unknown.ts"]).gaps.find((g) => g.kind === "unmapped-required-file");
  assert.equal(gap?.severity, "blocking");
});

test("an affected module without tests yields an advisory module-without-tests gap", () => {
  const m = withModules({
    modules: [{ name: "api", role: "r", entry: [], owns: ["src/api/**"], checks: ["test"] }],
  });
  const p = planChecks(m, ["src/api/users.ts"]);
  const gap = p.gaps.find((g) => g.kind === "module-without-tests");
  assert.ok(gap);
  assert.equal(gap!.severity, "advisory");
});

test("test_touch off also disables the module-without-tests advisory", () => {
  const m = withModules({
    modules: [{ name: "generated", role: "r", entry: [], owns: ["generated/**"], checks: ["test"], test_touch: "off" }],
  });
  assert.ok(!planChecks(m, ["generated/client.ts"]).gaps.some((gap) => gap.kind === "module-without-tests"));
});

test("remediation overrides the default gap suggestion", () => {
  const m = withModules({
    modules: [
      { name: "api", role: "r", entry: [], owns: ["src/api/**"], tests: ["test/api/**"], checks: ["test"], remediation: "ping @owner" },
    ],
  });
  const p = planChecks(m, ["src/api/users.ts"]);
  const gap = p.gaps.find((g) => g.kind === "missing-test-touch");
  assert.equal(gap!.suggestion, "ping @owner");
});

test("a file owned by nobody is an advisory unmapped-file gap", () => {
  const m = withModules({
    modules: [{ name: "api", role: "r", entry: [], owns: ["src/api/**"], tests: ["test/api/**"], checks: ["test"] }],
  });
  const p = planChecks(m, ["README.md"]);
  assert.ok(p.gaps.some((g) => g.kind === "unmapped-file"));
  assert.equal(p.affected.length, 0);
});

test("no module declares owns -> advisory no-impact-map gap", () => {
  const m = withModules({ modules: [{ name: "api", role: "r", entry: [] }] });
  const p = planChecks(m, ["src/api/users.ts"]);
  assert.ok(p.gaps.some((g) => g.kind === "no-impact-map"));
});

test("changes with no resolvable check produce a blocking no-checks-selected gap", () => {
  const m = withModules({
    modules: [{ name: "api", role: "r", entry: [], owns: ["src/api/**"], tests: ["test/api/**"] }], // no checks
  });
  const p = planChecks(m, ["src/api/users.ts", "test/api/users.test.ts"]);
  const gap = p.gaps.find((g) => g.kind === "no-checks-selected");
  assert.ok(gap);
  assert.equal(gap!.severity, "blocking");
});

test("defaults.no_match fires when nothing matched; defaults.always is added regardless", () => {
  const m = withModules({
    modules: [{ name: "api", role: "r", entry: [], owns: ["src/api/**"], tests: ["test/api/**"], checks: ["test"] }],
    validation: { defaults: { no_match: ["typecheck"], always: ["typecheck"] } },
  });
  const unmatched = planChecks(m, ["README.md"]);
  assert.ok(unmatched.checks.some((c) => c.id === "typecheck" && c.reason === "no_match"));
  const matched = planChecks(m, ["src/api/users.ts", "test/api/users.test.ts"]);
  assert.ok(matched.checks.some((c) => c.id === "typecheck" && c.reason === "always"));
});

test("--profile uses a checkset instead of per-module checks", () => {
  const m = withModules({
    modules: [{ name: "api", role: "r", entry: [], owns: ["src/api/**"], tests: ["test/api/**"], checks: ["test"] }],
    validation: { checksets: { full: { checks: ["test", "typecheck"] } } },
  });
  const p = planChecks(m, ["src/api/users.ts"], { profile: "full" });
  assert.ok(p.checks.every((c) => c.reason === "profile:full"));
  assert.deepEqual(new Set(p.checks.map((c) => c.id)), new Set(["test", "typecheck"]));
});

test("an unknown --profile is blocking even when always checks exist", () => {
  const m = withModules({
    validation: { checksets: { full: { checks: ["test"] } }, defaults: { always: ["typecheck"] } },
  });
  const plan = planChecks(m, ["README.md"], { profile: "ful" });
  assert.ok(plan.checks.some((check) => check.id === "typecheck"));
  assert.equal(plan.gaps.find((gap) => gap.kind === "unknown-profile")?.severity, "blocking");
});

test("checks are de-duplicated across modules, keeping the first reason", () => {
  const m = withModules({
    modules: [
      { name: "a", role: "r", entry: [], owns: ["a/**"], tests: ["a/t/**"], checks: ["test"] },
      { name: "b", role: "r", entry: [], owns: ["b/**"], tests: ["b/t/**"], checks: ["test"] },
    ],
  });
  const p = planChecks(m, ["a/x.ts", "a/t/x.test.ts", "b/y.ts", "b/t/y.test.ts"]);
  assert.equal(p.checks.filter((c) => c.id === "test").length, 1);
  assert.equal(p.checks.find((c) => c.id === "test")!.reason, "module:a");
});

test("propagation-note is emitted whenever a module is affected", () => {
  const m = withModules({
    modules: [{ name: "api", role: "r", entry: [], owns: ["src/api/**"], tests: ["test/api/**"], checks: ["test"] }],
  });
  const p = planChecks(m, ["src/api/users.ts", "test/api/users.test.ts"]);
  assert.ok(p.notes.some((n) => n.kind === "propagation-note"));
  assert.ok(!p.gaps.some((g) => g.kind === "propagation-note"));
});

test("a module validation gate adds its check and requires its own acceptance test touch", () => {
  const manifest = {
    spec: "ai-harness/v1",
    identity: { name: "desktop", summary: "desktop app" },
    capabilities: { unit: { run: "unit" }, "desktop-e2e": { run: "e2e" } },
    modules: [
      {
        name: "renderer",
        role: "renderer UI",
        entry: ["src/renderer/index.ts"],
        owns: ["src/renderer/**"],
        tests: ["test/unit/**"],
        checks: ["unit"],
        test_touch: "required",
        gates: ["desktop-user-flow"],
      },
    ],
    validation: {
      gates: {
        "desktop-user-flow": {
          checks: ["desktop-e2e"],
          acceptance: { tests: ["e2e/desktop/**"], test_touch: "required" },
        },
      },
    },
  } as unknown as Manifest;

  const unitOnly = planChecks(manifest, ["src/renderer/page.tsx", "test/unit/page.test.tsx"]);
  assert.ok(unitOnly.checks.some((check) => check.id === "desktop-e2e" && check.reason === "gate:desktop-user-flow"));
  assert.deepEqual((unitOnly as unknown as { gates: string[] }).gates, ["desktop-user-flow"]);
  assert.equal(
    unitOnly.gaps.find((gap) => gap.kind === "missing-test-touch" && gap.where === "gate:desktop-user-flow")?.severity,
    "blocking",
  );

  const accepted = planChecks(manifest, [
    "src/renderer/page.tsx",
    "test/unit/page.test.tsx",
    "e2e/desktop/page.spec.ts",
  ]);
  assert.ok(!accepted.gaps.some((gap) => gap.kind === "missing-test-touch" && gap.where === "gate:desktop-user-flow"));
});

test("validation gates cannot be bypassed by a profile and gate test-only changes stay mapped", () => {
  const manifest = {
    spec: "ai-harness/v1",
    identity: { name: "desktop", summary: "desktop app" },
    capabilities: { unit: { run: "unit" }, "desktop-e2e": { run: "e2e" } },
    modules: [
      {
        name: "renderer",
        role: "renderer UI",
        entry: ["src/renderer/index.ts"],
        owns: ["src/renderer/**"],
        checks: ["unit"],
        gates: ["desktop-user-flow"],
      },
    ],
    validation: {
      gates: {
        "desktop-user-flow": {
          checks: ["desktop-e2e"],
          acceptance: { tests: ["e2e/desktop/**"], test_touch: "off" },
        },
      },
      checksets: { fast: { checks: ["unit"] } },
    },
  } as unknown as Manifest;

  const profiled = planChecks(manifest, ["src/renderer/page.tsx"], { profile: "fast" });
  assert.ok(profiled.checks.some((check) => check.id === "desktop-e2e" && check.reason === "gate:desktop-user-flow"));

  const testOnly = planChecks(manifest, ["e2e/desktop/page.spec.ts"]);
  assert.deepEqual((testOnly as unknown as { gates: string[] }).gates, ["desktop-user-flow"]);
  assert.ok(testOnly.checks.some((check) => check.id === "desktop-e2e"));
  assert.ok(!testOnly.gaps.some((gap) => gap.kind === "unmapped-file"));
});

test("a unit or production file matched by an over-broad acceptance glob cannot satisfy gate touch", () => {
  const manifest = {
    spec: "ai-harness/v1",
    identity: { name: "desktop", summary: "desktop app" },
    capabilities: { unit: { run: "unit" }, e2e: { run: "e2e" } },
    modules: [
      {
        name: "renderer",
        role: "renderer",
        entry: ["src/page.ts"],
        owns: ["src/**"],
        tests: ["test/**"],
        checks: ["unit"],
        gates: ["flow"],
      },
    ],
    validation: {
      gates: {
        flow: { checks: ["e2e"], acceptance: { tests: ["{src,test,e2e}/**"], test_touch: "required" } },
      },
    },
  } as unknown as Manifest;

  const unitOverlap = planChecks(manifest, ["src/page.ts", "test/page.test.ts"]);
  assert.ok(unitOverlap.gaps.some((gap) => gap.kind === "missing-test-touch" && gap.where === "gate:flow"));
  const realAcceptance = planChecks(manifest, ["src/page.ts", "test/page.test.ts", "e2e/page.spec.ts"]);
  assert.ok(!realAcceptance.gaps.some((gap) => gap.kind === "missing-test-touch" && gap.where === "gate:flow"));
});

test("Harness-managed paths are covered by verify, so they are never unmapped or required-unmapped", () => {
  const m = withModules({
    modules: [{ name: "svc", role: "r", entry: [], owns: ["cmd/**"], tests: ["cmd/**/*_test.go"], checks: ["test"] }],
    validation: { required_coverage: ["**/*.go", "**/*.json"], defaults: { no_match: ["typecheck"] } },
  });
  const p = planChecks(m, [
    ".agents/checks/snapshot/main.go",
    ".agents/manifest.yaml",
    ".claude/settings.json",
    "AGENTS.md",
    "tools/gen.go",
  ]);
  const required = p.gaps.find((gap) => gap.kind === "unmapped-required-file");
  assert.equal(required?.where, "tools/gen.go", "only the real production file stays required");
  assert.ok(!p.gaps.some((gap) => gap.kind === "unmapped-file"), JSON.stringify(p.gaps));
  // Nothing matched a module, so the no_match fallback still runs a check.
  assert.deepEqual(p.checks.map((check) => check.id), ["typecheck"]);

  // A module may still own Harness paths to add its own checks.
  const owned = planChecks(
    withModules({ modules: [{ name: "harness", role: "r", entry: [], owns: [".agents/**"], checks: ["test"] }] }),
    [".agents/checks/snapshot/main.go"],
  );
  assert.deepEqual(owned.affected, ["harness"]);
});

test("a changed script that a runnable capability executes selects that capability", () => {
  const m = withModules({
    capabilities: {
      test: { run: "bash .agents/checks/go-test.sh ./..." },
      snapshot_vet: { run: "go vet ./.agents/checks/snapshot" },
      release: { run: "bash scripts/release.sh", mutating: true },
      serve: { run: "node scripts/serve.js", background: true },
      lint: { run: "golangci-lint run ${HARNESS_KIT_BASE:+--new-from-rev=$HARNESS_KIT_BASE}" },
      // Not a check anywhere: a development launcher that needs arguments.
      cli: { run: "pnpm exec tsx src/cli.ts" },
    },
    modules: [{ name: "svc", role: "r", entry: [], owns: ["cmd/**"], checks: ["lint", "test"] }],
    validation: { checksets: { full: { checks: ["snapshot_vet"] } } },
  });
  const p = planChecks(m, [".agents/checks/go-test.sh", ".agents/checks/snapshot/main.go", "scripts/release.sh", "scripts/serve.js", "src/cli.ts"]);
  assert.deepEqual(
    p.checks.map((check) => [check.id, check.reason]),
    [["test", "script:.agents/checks/go-test.sh"], ["snapshot_vet", "script:.agents/checks/snapshot/main.go"]],
  );
  // Mutating / background capabilities never run automatically, so they are not selected.
  assert.ok(!p.checks.some((check) => check.id === "release" || check.id === "serve"));
  // Only capabilities the manifest uses as checks qualify; a launcher naming a changed file is not one.
  assert.ok(!p.checks.some((check) => check.id === "cli"), JSON.stringify(p.checks));
});

test("a change made only of Harness paths needs no no_match fallback", () => {
  const m = withModules({ modules: [{ name: "svc", role: "r", entry: [], owns: ["cmd/**"], checks: ["test"] }] });
  const harnessOnly = planChecks(m, [".agents/knowledge/domain.md", "AGENTS.md", ".claude/settings.json"]);
  assert.deepEqual(harnessOnly.checks, []);
  assert.ok(!harnessOnly.gaps.some((gap) => gap.kind === "no-checks-selected"), JSON.stringify(harnessOnly.gaps));
  // Any non-Harness file still needs a check.
  const mixed = planChecks(m, [".agents/knowledge/domain.md", "README.md"]);
  assert.ok(mixed.gaps.some((gap) => gap.kind === "no-checks-selected"));
});

test("declared CI configs are Harness paths; other pipeline files stay unmapped", () => {
  const m = withModules({
    modules: [{ name: "svc", role: "r", entry: [], owns: ["cmd/**"], checks: ["test"] }],
    validation: { ci_configs: [".github/workflows/harness.yml", ".gitlab-ci.yml"], required_coverage: ["**/*.yml"] },
  });
  const declared = planChecks(m, [".github/workflows/harness.yml", ".gitlab-ci.yml"]);
  assert.ok(!declared.gaps.some((gap) => gap.kind === "unmapped-file" || gap.kind === "unmapped-required-file"), JSON.stringify(declared.gaps));
  assert.ok(!declared.gaps.some((gap) => gap.kind === "no-checks-selected"), "verify judges them, as it does .agents/**");
  // Exact paths, not a directory: another workflow in the same folder is not the gate.
  const other = planChecks(m, [".github/workflows/release.yml"]);
  assert.equal(other.gaps.find((gap) => gap.kind === "unmapped-required-file")?.where, ".github/workflows/release.yml");
  // Without the declaration a pipeline file is unmapped like any other file.
  const undeclared = planChecks(withModules({ modules: m.modules }), [".gitlab-ci.yml"]);
  assert.equal(undeclared.gaps.find((gap) => gap.kind === "unmapped-file")?.where, ".gitlab-ci.yml");
});
