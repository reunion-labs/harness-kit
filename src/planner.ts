import picomatch from "picomatch";
import { whitespaceOnlyCheck } from "./diff-check";
import type { Manifest, Module } from "./manifest";
import { sha256 } from "./util";

// Impact-driven check planner. PURE: given a manifest + the list of changed
// files, it computes which declared checks to run and where the honest gaps are.
// No git, no filesystem, no process, no LLM — just glob matching. This is what
// makes the loop's verdict deterministic and unit-testable.

export type GapKind =
  | "no-impact-map" // manifest declares no module with `owns` — cannot plan by impact
  | "unmapped-file" // a changed file belongs to no module.owns
  | "module-without-tests" // an affected module declares no `tests` glob
  | "missing-test-touch" // module prod changed but none of its test files were touched
  | "no-checks-selected" // there were changes, but no check resolved to run
  | "no-behavior-check" // an unowned change only whitespace checks looked at, with no test to run: blocking for code, advisory otherwise
  | "diff-unavailable"
  | "manifest-invalid"
  | "selected-check-not-run"
  | "validation-gate-invalid"
  | "unmapped-required-file"
  | "unknown-profile"
  | "manual-base-required"
  | "propagation-note"; // static globs do not analyze cross-module dependencies

export type Severity = "blocking" | "advisory";

export interface Gap {
  kind: GapKind;
  where: string; // module name, file list, or "" when global
  why: string;
  suggestion: string; // deterministic next-step for the agent to act on
  severity: Severity;
}

export interface PlanNote {
  kind: "propagation-note";
  message: string;
  suggestion: string;
}

export interface SelectedCheck {
  id: string; // capability verb
  reason: string; // why it was selected (module:<name> | profile:<id> | gate:<id> | script:<path> | always | no_match | untested)
}

export interface Plan {
  changed: string[];
  affected: string[]; // names of modules whose `owns` matched a changed file
  gates: string[]; // project-defined validation gates activated by affected modules/tests
  checks: SelectedCheck[];
  gaps: Gap[];
  notes: PlanNote[];
  profile: string | null;
}

export interface PlanOptions {
  profile?: string; // use validation.checksets[profile] instead of per-module checks
}

export function validationPlanFingerprint(plan: Plan): string {
  return sha256(
    JSON.stringify({
      version: 1,
      profile: plan.profile,
      changed: plan.changed,
      affected: plan.affected,
      gates: plan.gates,
      checks: plan.checks,
      gaps: plan.gaps,
      notes: plan.notes,
    }),
  );
}

export interface PlannedChange {
  path: string;
  status: string;
  layer?: "index" | "worktree" | "untracked";
}

/**
 * Paths Harness itself generates, installs, or keeps: `.agents/**` (manifest,
 * generated maps, lock, review state, adoption evidence, hook runner, contract
 * baselines, knowledge, check scripts), the generated entries, and the client
 * hook configs install-hooks writes. `verify`, which deliver always runs,
 * already judges them, so they never count as unmapped or required-unmapped.
 * The CI configs a manifest declares in `validation.ci_configs` join them
 * (verify checks they still run `harness-kit ci`). A module may still own
 * them to add its own checks.
 */
export const HARNESS_COVERED_GLOBS = [
  ".agents/**",
  "AGENTS.md",
  "CLAUDE.md",
  ".claude/settings.json",
  ".cursor/hooks.json",
  ".codex/hooks.json",
  ".codex/config.toml",
] as const;
const harnessCovered = picomatch([...HARNESS_COVERED_GLOBS], { dot: true });

/**
 * Paths with nothing a check could execute: prose documents, the conventional
 * licence / notice / changelog files, and Git or editor metadata. A change no
 * module owns that is made only of these is judged by whatever `no_match`
 * selects, a whitespace check included. Every other unowned file is presumed
 * to be code (see UNTESTED_FALLBACK). The list is deliberately short: `.txt`
 * is not on it (`requirements.txt`, `CMakeLists.txt`), and neither is any
 * configuration format, because those change what the code does. A repository
 * that has more such files says so with a module that owns them.
 */
export const INERT_PATH_GLOBS = [
  "**/*.{md,mdx,markdown,rst,adoc}",
  "**/{LICENSE,LICENCE,COPYING,NOTICE,AUTHORS,CONTRIBUTORS,CHANGELOG,CODEOWNERS}",
  "**/{LICENSE,LICENCE,COPYING,NOTICE,AUTHORS,CONTRIBUTORS,CHANGELOG}.txt",
  "**/{.gitignore,.gitattributes,.gitkeep,.editorconfig,.mailmap}",
] as const;
const inertPath = picomatch([...INERT_PATH_GLOBS], { dot: true, nocase: true });

/**
 * Paths that are not code either, but can change what code does: plain text,
 * data and configuration formats, dotfile configuration, lock files, images.
 * With a test capability a change to them runs the tests like any other
 * unowned file. Without one there is nothing to run: they are accepted on the
 * whitespace check, with an advisory that says no test ran, and only code is
 * refused. A file neither list names counts as code (`Makefile`, `Dockerfile`,
 * a script without an extension, a language this does not know): refusing a
 * file that was not code costs one declaration in the manifest, accepting
 * code nothing tested is the defect this rule exists for.
 */
export const NON_CODE_PATH_GLOBS = [
  "**/*.{txt,text}",
  "**/*.{json,jsonc,json5,yaml,yml,toml,ini,cfg,conf,properties,xml,csv,tsv,lock}",
  "**/.*rc",
  "**/.*ignore",
  "**/{.env,.env.*}",
  "**/{.*-version,.tool-versions}",
  "**/*.{png,jpg,jpeg,gif,webp,ico,svg,pdf}",
] as const;
// CMakeLists.txt is a build script that happens to end in .txt.
const nonCodePath = picomatch([...NON_CODE_PATH_GLOBS], { dot: true, nocase: true, ignore: ["**/CMakeLists.txt"] });

/**
 * The capability that judges code no module owns when every selected check
 * only looks at whitespace: the repository's own `test` command.
 */
export const UNTESTED_FALLBACK = "test";

/** True when this capability can run automatically and says more than "the whitespace is clean". */
function judgesBehavior(m: Manifest, verb: string): boolean {
  const capability = m.capabilities?.[verb];
  return typeof capability?.run === "string" && !capability.mutating && !capability.background && !whitespaceOnlyCheck(capability.run);
}

/**
 * The check a manifest offers a change that only whitespace checks were
 * selected for, or null. No other capability is guessed: which one says "the
 * code works" (a build? a linter? `setup`?) differs per repository, so the
 * manifest has to name it.
 */
export function untestedFallback(m: Manifest): string | null {
  return judgesBehavior(m, UNTESTED_FALLBACK) ? UNTESTED_FALLBACK : null;
}

function normalizeScriptPath(token: string): string {
  return token.replace(/^['"]|['"]$/g, "").replace(/^\.\//, "").replace(/\/+$/, "");
}

/**
 * Repository paths a capability's command names (`bash .agents/checks/go-test.sh`,
 * `go run ./.agents/checks/snapshot`). A change to such a file changes what the
 * capability checks, so it must run even when no module owns the file.
 */
function capabilityScriptPaths(run: string): string[] {
  return run
    .split(/[\s;&|()<>]+/)
    .map(normalizeScriptPath)
    .filter((token) => token.includes("/") && !token.startsWith("-") && !token.includes("$") && !token.startsWith("/") && !token.includes(".."));
}

/**
 * What doctor says about a manifest whose `no_match` can only look at
 * whitespace and that has no test capability to fall back to: code no module
 * owns is then never accepted. null when a real check or the fallback exists.
 */
export function noBehaviorCheckWarning(m: Manifest): string | null {
  const defaults = m.validation?.defaults;
  const noMatch = defaults?.no_match ?? [];
  if (!noMatch.length || [...noMatch, ...(defaults?.always ?? [])].some((verb) => judgesBehavior(m, verb))) return null;
  if (untestedFallback(m)) return null;
  return (
    `validation.defaults.no_match (${noMatch.join(", ")}) only looks at whitespace and no runnable \`${UNTESTED_FALLBACK}\` capability is declared: ` +
    `a code change that maps to no module is not accepted (no-behavior-check). Declare the repository's real test command as capabilities.${UNTESTED_FALLBACK}, ` +
    "or list the capability that runs its tests in no_match"
  );
}

/** True if any glob in `globs` matches `file`. Empty globs never match. */
function matchesAny(file: string, globs: string[] | undefined): boolean {
  if (!globs || globs.length === 0) return false;
  return picomatch(globs, { dot: true })(file);
}

function suggestionFor(mod: Module, base: string): string {
  return mod.remediation ? mod.remediation : base;
}

export function planChecks(m: Manifest, input: Array<string | PlannedChange>, opts: PlanOptions = {}): Plan {
  const changeEntries = input.map((change) => (typeof change === "string" ? { path: change, status: "M" } : change));
  const changed = [...new Set(changeEntries.map((change) => change.path))];
  const finalStatus = new Map<string, { priority: number; status: string }>();
  const layerPriority = { index: 1, worktree: 2, untracked: 3 } as const;
  for (const change of changeEntries) {
    const priority = change.layer ? layerPriority[change.layer] : 4;
    const previous = finalStatus.get(change.path);
    if (!previous || priority >= previous.priority) finalStatus.set(change.path, { priority, status: change.status });
  }
  const modules = m.modules ?? [];
  const compiled = modules.map((mod) => ({
    mod,
    owns: mod.owns?.length ? picomatch(mod.owns, { dot: true }) : null,
    tests: mod.tests?.length ? picomatch(mod.tests, { dot: true }) : null,
  }));
  const modulesWithOwns = compiled.filter((item) => item.owns !== null);
  const gateDefs = m.validation?.gates ?? {};
  const compiledGates = Object.entries(gateDefs)
    .map(([id, gate]) => ({
      id,
      gate,
      acceptance: gate.acceptance?.tests?.length ? picomatch(gate.acceptance.tests, { dot: true }) : null,
      overlapsModuleBoundary: picomatch(
        modules.filter((mod) => mod.gates?.includes(id)).flatMap((mod) => [...(mod.owns ?? []), ...(mod.tests ?? [])]),
        { dot: true },
      ),
    }));
  const gaps: Gap[] = [];
  const notes: PlanNote[] = [];

  // Which modules own at least one changed file, and which files matched anything.
  const affectedModules: Module[] = [];
  const productionAffected = new Set<string>();
  const affectedGateSet = new Set<string>();
  const productionAffectedGates = new Set<string>();
  const matchedFiles = new Set<string>();
  for (const item of compiled) {
    const { mod } = item;
    let productionHit = false;
    let testHit = false;
    for (const f of changed) {
      if (item.owns?.(f)) {
        productionHit = true;
        matchedFiles.add(f);
      }
      if (item.tests?.(f)) {
        testHit = true;
        matchedFiles.add(f);
      }
    }
    if (productionHit || testHit) affectedModules.push(mod);
    if (productionHit) productionAffected.add(mod.name);
  }
  for (const mod of affectedModules) {
    for (const gate of mod.gates ?? []) affectedGateSet.add(gate);
    if (productionAffected.has(mod.name)) for (const gate of mod.gates ?? []) productionAffectedGates.add(gate);
  }
  for (const item of compiledGates) {
    if (!item.acceptance) continue;
    for (const file of changed) {
      if (!item.acceptance(file)) continue;
      matchedFiles.add(file);
      affectedGateSet.add(item.id);
    }
  }
  const affectedGates = compiledGates.filter((item) => affectedGateSet.has(item.id));
  const ciConfigs = new Set(m.validation?.ci_configs ?? []);
  const isHarnessPath = (file: string) => harnessCovered(file) || ciConfigs.has(file);
  const unmapped = changed.filter((f) => !matchedFiles.has(f) && !isHarnessPath(f));
  const requiredCoverage = m.validation?.required_coverage?.length
    ? picomatch(m.validation.required_coverage, { dot: true })
    : null;
  const requiredUnmapped = requiredCoverage ? unmapped.filter((file) => requiredCoverage(file)) : [];
  const advisoryUnmapped = unmapped.filter((file) => !requiredUnmapped.includes(file));

  // ── resolve checks (dedupe, keep first reason) ──────────────────────────
  const checks: SelectedCheck[] = [];
  const seen = new Set<string>();
  const add = (id: string, reason: string) => {
    if (seen.has(id)) return;
    seen.add(id);
    checks.push({ id, reason });
  };

  const profile = opts.profile ?? null;
  if (profile) {
    const set = m.validation?.checksets?.[profile];
    if (!set) {
      gaps.push({
        kind: "unknown-profile",
        where: profile,
        why: `validation.checksets 没有声明 profile: ${profile}`,
        suggestion: "检查 --profile 拼写，或先在 validation.checksets 中声明它",
        severity: "blocking",
      });
    } else {
      for (const c of set.checks ?? []) add(c, `profile:${profile}`);
    }
  } else {
    for (const mod of affectedModules) for (const c of mod.checks ?? []) add(c, `module:${mod.name}`);
    if (affectedModules.length === 0)
      for (const c of m.validation?.defaults?.no_match ?? []) add(c, "no_match");
  }
  // Gates are mandatory proof obligations. Profiles may replace ordinary module
  // checks, but can never bypass a gate attached to an affected module/test.
  for (const item of affectedGates) for (const check of item.gate.checks ?? []) add(check, `gate:${item.id}`);
  for (const c of m.validation?.defaults?.always ?? []) add(c, "always");
  // A changed script or program that a runnable capability executes selects
  // that capability (mutating/background ones never run automatically). Only
  // capabilities the manifest uses as checks qualify: a launcher (`tsx src/cli.ts`),
  // a setup step, or a release script that names a changed file is not a check.
  if (!profile) {
    const declaredChecks = new Set([
      ...modules.flatMap((mod) => mod.checks ?? []),
      ...Object.values(gateDefs).flatMap((gate) => gate.checks ?? []),
      ...Object.values(m.validation?.checksets ?? {}).flatMap((set) => set.checks ?? []),
      ...(m.validation?.defaults?.no_match ?? []),
      ...(m.validation?.defaults?.always ?? []),
    ]);
    for (const [verb, capability] of Object.entries(m.capabilities ?? {})) {
      if (!declaredChecks.has(verb) || capability.mutating || capability.background || typeof capability.run !== "string") continue;
      const scripts = capabilityScriptPaths(capability.run);
      const hit = changed.find((file) => scripts.some((script) => file === script || file.startsWith(`${script}/`)));
      if (hit) add(verb, `script:${hit}`);
    }
  }

  // Code no module owns, with nothing selected but whitespace checks: the
  // starter's `no_match: [diff_check]` used to accept it with the tests
  // failing. Run the repository's own test command; without one, no check can
  // say the change works. A module's declared checks, a real check in
  // `no_match` / `always`, and a profile are the manifest's own word and stay
  // as they are; so does a plan with no check at all (no-checks-selected).
  const untested = profile ? [] : unmapped.filter((file) => !inertPath(file));
  let unjudged: string[] = []; // code that no check can judge: refused
  let unrun: string[] = []; // not code, and no test exists to run for it: accepted, and said
  if (untested.length && checks.length && !checks.some((check) => judgesBehavior(m, check.id))) {
    if (untestedFallback(m)) add(UNTESTED_FALLBACK, "untested");
    else {
      unjudged = untested.filter((file) => !nonCodePath(file));
      if (!unjudged.length) unrun = untested;
    }
  }

  // ── gaps ────────────────────────────────────────────────────────────────
  if (modulesWithOwns.length === 0) {
    gaps.push({
      kind: "no-impact-map",
      where: "modules",
      why: "manifest 没有任何声明 owns 的模块，无法按影响面选测",
      suggestion: "在 .agents/manifest.yaml 的 modules[] 补 owns/tests/checks，让改动能映射到验证",
      severity: "advisory",
    });
  }

  for (const mod of affectedModules) {
    if (!productionAffected.has(mod.name)) continue;
    const testTouch = mod.test_touch ?? m.validation?.policies?.test_touch_default ?? "advisory";
    if (!(mod.tests?.length ?? 0)) {
      if (testTouch === "off") continue;
      gaps.push({
        kind: "module-without-tests",
        where: mod.name,
        why: `模块 ${mod.name} 未声明 tests，无回归网、也无法判断测试是否被补`,
        suggestion: suggestionFor(
          mod,
          `给模块 ${mod.name} 声明 tests glob 并补测试${mod.playbook ? `；参考 playbook ${mod.playbook}` : ""}`,
        ),
        severity: testTouch === "required" ? "blocking" : "advisory",
      });
      continue;
    }
    const testTouched = changed.some((path) => finalStatus.get(path)?.status !== "D" && matchesAny(path, mod.tests));
    if (!testTouched && testTouch !== "off") {
      gaps.push({
        kind: "missing-test-touch",
        where: mod.name,
        why: `改了 ${mod.name} 的生产代码，但它的测试(${mod.tests!.join(", ")})一个都没动`,
        suggestion: suggestionFor(
          mod,
          `在 ${mod.tests!.join(" / ")} 补覆盖本次改动的用例${mod.playbook ? `（参考 playbook ${mod.playbook}）` : ""}，或 --waive missing-test-touch --where ${mod.name} --reason <理由>`,
        ),
        severity: testTouch === "required" ? "blocking" : "advisory",
      });
    }
  }

  for (const item of affectedGates) {
    if (!productionAffectedGates.has(item.id) || !item.gate.acceptance) continue;
    const policy = item.gate.acceptance.test_touch;
    if (policy === "off") continue;
    const testTouched = changed.some(
      (path) =>
        finalStatus.get(path)?.status !== "D" &&
        matchesAny(path, item.gate.acceptance!.tests) &&
        !item.overlapsModuleBoundary(path),
    );
    if (!testTouched) {
      gaps.push({
        kind: "missing-test-touch",
        where: `gate:${item.id}`,
        why: `生产代码触发了 validation gate ${item.id}，但它的 acceptance tests(${item.gate.acceptance.tests.join(", ")})一个都没动`,
        suggestion: `在 ${item.gate.acceptance.tests.join(" / ")} 补覆盖本次用户可观察行为的验收用例，或 --waive missing-test-touch --where gate:${item.id} --reason <理由>`,
        severity: policy === "required" ? "blocking" : "advisory",
      });
    }
  }

  if (requiredUnmapped.length) {
    const shown = requiredUnmapped.slice(0, 8).join(", ");
    gaps.push({
      kind: "unmapped-required-file",
      where: shown + (requiredUnmapped.length > 8 ? ` …(+${requiredUnmapped.length - 8})` : ""),
      why: "这些改动位于 validation.required_coverage，但不属于任何模块的 owns/tests",
      suggestion: "把文件加入已有模块的 owns/tests，或新增模块卡；必需覆盖范围不能静默跳过",
      severity: "blocking",
    });
  }

  if (advisoryUnmapped.length) {
    const shown = advisoryUnmapped.slice(0, 8).join(", ");
    gaps.push({
      kind: "unmapped-file",
      where: shown + (advisoryUnmapped.length > 8 ? ` …(+${advisoryUnmapped.length - 8})` : ""),
      why: "这些改动文件不属于任何模块的 owns，未纳入影响面",
      suggestion: "若属于已有模块，补其 owns；若是新模块，在 modules[] 声明 owns/tests/checks",
      severity: "advisory",
    });
  }

  const listed = (files: string[]) => files.slice(0, 8).join(", ") + (files.length > 8 ? ` …(+${files.length - 8})` : "");
  if (unjudged.length) {
    gaps.push({
      kind: "no-behavior-check",
      where: listed(unjudged),
      why: `这些改动不属于任何模块，选中的检查（${checks.map((check) => check.id).join(", ")}）只看空白字符，manifest 里也没有可自动运行的 ${UNTESTED_FALLBACK} capability：没有任何检查能说明这些改动是对的`,
      suggestion:
        `在 .agents/manifest.yaml 把仓库真实的测试命令声明为 capabilities.${UNTESTED_FALLBACK}（未命中模块的代码改动会自动跑它）；` +
        "测试命令已经声明成别的 capability 时，把它写进 validation.defaults.no_match；确实没有可执行内容的文件，建一个 owns 它们的模块并声明它的 checks。改完跑 sync 再重新 deliver",
      severity: "blocking",
    });
  } else if (unrun.length) {
    // Accepted, as before this rule existed, but not in silence: nothing tested it.
    gaps.push({
      kind: "no-behavior-check",
      where: listed(unrun),
      why: `这些改动不属于任何模块，也不是代码（纯文本、数据或配置）；manifest 里没有可自动运行的 ${UNTESTED_FALLBACK} capability，所以只做了空白检查（${checks.map((check) => check.id).join(", ")}），没有跑过任何测试`,
      suggestion: `把仓库真实的测试命令声明为 capabilities.${UNTESTED_FALLBACK} 后，这类改动会自动跑它`,
      severity: "advisory",
    });
  }

  // verify (which deliver always runs) judges Harness paths, so a change made
  // only of them is not "no checks".
  const onlyHarnessPaths = changed.length > 0 && changed.every(isHarnessPath);
  if (changed.length > 0 && checks.length === 0 && !onlyHarnessPaths && !gaps.some((gap) => gap.kind === "unknown-profile")) {
    gaps.push({
      kind: "no-checks-selected",
      where: "validation",
      why: "有改动，但没有解析出任何要跑的 check（命中模块无 checks，或 profile/defaults 为空）",
      suggestion: "给命中的模块声明 checks，或配置 validation.defaults.no_match / profile checkset",
      severity: "blocking",
    });
  }

  if (affectedModules.length > 0) {
    notes.push({
      kind: "propagation-note",
      message: "影响面按静态 glob 计算，不分析跨模块依赖；下游模块可能未被选中",
      suggestion: "若本次改的是共享/底层代码，手动确认依赖它的模块的测试",
    });
  }

  return {
    changed,
    affected: affectedModules.map((x) => x.name),
    gates: affectedGates.map((item) => item.id),
    checks,
    gaps,
    notes,
    profile,
  };
}
