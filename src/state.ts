import { existsSync, statSync } from "node:fs";
import { isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import fg from "fast-glob";
import type { Knowledge, Manifest, Module } from "./manifest";
import { hashFile, readText, sha256, UsageError, writeText } from "./util";

export const STATE_REL = ".agents/.harness-state.json";

export interface ContextReviewRecord {
  key: string;
  kind: "knowledge" | "module";
  target: string;
  authority: "derived" | "policy" | "review";
  contentHash: string;
  sources: Record<string, string>;
  reason: string;
  session?: string;
  reviewedAt: string;
}

export interface HarnessState {
  // Legacy v0.2 freshness baseline. Kept readable so existing manifests retain
  // advisory drift instead of becoming a breaking migration.
  bindings: Record<string, Record<string, string>>;
  reviews?: Record<string, ContextReviewRecord>;
}

export type ContextFreshnessCode =
  | "source-missing"
  | "target-missing"
  | "authority-changed"
  | "review-missing"
  | "content-changed"
  | "sources-changed"
  | "legacy-baseline-changed"
  | "orphan-review"
  | "retired-review";

export interface ContextFreshnessIssue {
  key: string;
  kind: "knowledge" | "module";
  target: string;
  severity: "blocking" | "advisory";
  code: ContextFreshnessCode;
  reason: string;
  changedSources: string[];
  /** Set by task-scoped callers (deliver, ci): the same issue already existed on the task base. */
  inherited?: boolean;
}

/**
 * A recorded review whose context or bound sources changed afterwards. The
 * review exists and was honest when written; what is out of date is the
 * bookkeeping. These are advisory: reported with the command that clears them,
 * never a verify / deliver / ci failure. A context that was never reviewed, a
 * missing bound source, a changed authority, and a reviewed document that no
 * longer exists (`target-missing`: there is nothing left for the review to be
 * behind on) stay blocking.
 */
const STALE_REVIEW_CODES: ReadonlySet<ContextFreshnessCode> = new Set<ContextFreshnessCode>(["content-changed", "sources-changed"]);

export function isStaleReview(issue: Pick<ContextFreshnessIssue, "code">): boolean {
  return STALE_REVIEW_CODES.has(issue.code);
}

interface ContextSnapshot {
  key: string;
  kind: "knowledge" | "module";
  target: string;
  /** Repo-relative path of the knowledge file or directory; null for a module, whose "document" is its manifest entry. */
  targetPath: string | null;
  authority?: "derived" | "policy" | "review";
  contentHash: string;
  sources: Record<string, string>;
  legacyKey: string;
}

/** What hashPath gives for a path that is not there (or is neither a file nor a directory). */
const MISSING = "(missing)";

function inside(base: string, target: string): boolean {
  const rel = relative(base, target);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export function resolveKnowledgePath(repo: string, knowledge: Knowledge): string {
  const base = knowledge.root === "repo" ? resolve(repo) : resolve(repo, ".agents");
  const target = resolve(base, knowledge.path);
  if (!inside(base, target)) throw new Error(`knowledge path escapes ${knowledge.root === "repo" ? "repository" : ".agents"}: ${knowledge.path}`);
  return target;
}

function hashPath(absPath: string): string {
  if (!existsSync(absPath)) return MISSING;
  let stat;
  try {
    stat = statSync(absPath);
  } catch {
    return MISSING;
  }
  if (stat.isFile()) return hashFile(absPath) ?? MISSING;
  if (!stat.isDirectory()) return MISSING;
  const files = fg.sync("**/*", { cwd: absPath, onlyFiles: true, dot: true, followSymbolicLinks: false }).sort();
  // A directory with nothing but directories below it holds no document, and Git keeps no empty
  // directory: every fresh checkout sees it as gone. Counting it as missing here makes the local
  // gates agree with CI. A symlink is an entry Git keeps, so a directory of links is not empty.
  if (!files.length) {
    const entries = fg.sync("**/*", { cwd: absPath, onlyFiles: false, dot: true, followSymbolicLinks: false, markDirectories: true });
    if (entries.every((entry) => entry.endsWith("/"))) return MISSING;
  }
  const entries = files.map((path) => [path, hashFile(join(absPath, path)) ?? MISSING]);
  return sha256(JSON.stringify(entries));
}

function sourceHashes(repo: string, paths: string[]): Record<string, string> {
  const result: Record<string, string> = {};
  for (const path of paths) result[path] = hashFile(join(repo, path)) ?? MISSING;
  return result;
}

function knowledgeKey(knowledge: Knowledge): string {
  return `knowledge:${knowledge.root ?? "agents"}:${knowledge.path}`;
}

function moduleContentHash(module: Module): string {
  return sha256(
    JSON.stringify({
      name: module.name,
      role: module.role,
      entry: module.entry,
      upstream: module.upstream ?? [],
      downstream: module.downstream ?? [],
      must_know: module.must_know ?? [],
      pitfalls: module.pitfalls ?? [],
      owns: module.owns ?? [],
      tests: module.tests ?? [],
      checks: module.checks ?? [],
      test_touch: module.test_touch ?? null,
      playbook: module.playbook ?? null,
      remediation: module.remediation ?? null,
    }),
  );
}

function contextSnapshots(repo: string, manifest: Manifest): ContextSnapshot[] {
  const snapshots: ContextSnapshot[] = [];
  for (const knowledge of manifest.knowledge ?? []) {
    if (!knowledge.binds?.length && !knowledge.authority) continue;
    snapshots.push({
      key: knowledgeKey(knowledge),
      kind: "knowledge",
      target: knowledge.path,
      targetPath: knowledge.root === "repo" ? knowledge.path : `.agents/${knowledge.path}`,
      authority: knowledge.authority,
      contentHash: hashPath(resolveKnowledgePath(repo, knowledge)),
      sources: sourceHashes(repo, knowledge.binds ?? []),
      legacyKey: knowledge.path,
    });
  }
  for (const module of manifest.modules ?? []) {
    if (!module.entry?.length) continue;
    const key = `module:${module.name}`;
    snapshots.push({
      key,
      kind: "module",
      target: module.name,
      targetPath: null,
      authority: undefined,
      contentHash: moduleContentHash(module),
      sources: sourceHashes(repo, module.entry),
      legacyKey: key,
    });
  }
  return snapshots;
}

export function computeBindings(repo: string, manifest: Manifest): HarnessState {
  const bindings: HarnessState["bindings"] = {};
  for (const snapshot of contextSnapshots(repo, manifest)) bindings[snapshot.legacyKey] = snapshot.sources;
  return { bindings };
}

export function parseState(raw: string): HarnessState {
  const value = JSON.parse(raw) as Partial<HarnessState>;
  return { bindings: value.bindings ?? {}, reviews: value.reviews ?? {} };
}

export function readState(repo: string): HarnessState | null {
  const raw = readText(join(repo, STATE_REL));
  if (!raw) return null;
  return parseState(raw);
}

export function writeState(repo: string, state: HarnessState): void {
  writeText(join(repo, STATE_REL), renderState(state));
}

function changedSources(before: Record<string, string>, after: Record<string, string>): string[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter((path) => before[path] !== after[path])
    .sort();
}

function missingSources(snapshot: ContextSnapshot): string[] {
  return Object.entries(snapshot.sources)
    .filter(([, hash]) => hash === MISSING)
    .map(([path]) => path)
    .sort();
}

export function inspectContextFreshness(repo: string, manifest: Manifest): ContextFreshnessIssue[] {
  const state = readState(repo);
  const issues: ContextFreshnessIssue[] = [];
  const snapshots = contextSnapshots(repo, manifest);
  const currentKeys = new Set(snapshots.map((snapshot) => snapshot.key));
  const registeredKnowledgeKeys = new Set((manifest.knowledge ?? []).map(knowledgeKey));
  for (const snapshot of snapshots) {
    const review = state?.reviews?.[snapshot.key];
    const missing = missingSources(snapshot);
    if (missing.length) {
      issues.push({
        key: snapshot.key,
        kind: snapshot.kind,
        target: snapshot.target,
        severity: "blocking",
        code: "source-missing",
        reason: "绑定源文件缺失，不能把上下文视为已复核",
        changedSources: missing,
      });
      continue;
    }
    // The document a recorded review covers is gone. That is not a review that fell behind:
    // nothing is left to compare it with, and a fresh review cannot be recorded either.
    // Without a review the cases below already cover it (review-missing, or the legacy baseline).
    if (review && snapshot.contentHash === MISSING) {
      issues.push({
        key: snapshot.key,
        kind: snapshot.kind,
        target: snapshot.target,
        severity: "blocking",
        code: "target-missing",
        reason: "已复核的知识文档不存在；恢复该文档，或从 manifest 的 knowledge 里去掉这条登记",
        changedSources: snapshot.targetPath ? [snapshot.targetPath] : [],
      });
      continue;
    }
    const expectedAuthority = snapshot.authority ?? "review";
    if (review && review.authority !== expectedAuthority) {
      issues.push({
        key: snapshot.key,
        kind: snapshot.kind,
        target: snapshot.target,
        severity: "blocking",
        code: "authority-changed",
        reason: `authority 在复核后从 ${review.authority} 变为 ${expectedAuthority}`,
        changedSources: changedSources(review.sources, snapshot.sources),
      });
      continue;
    }
    if (snapshot.authority) {
      if (!review) {
        issues.push({
          key: snapshot.key,
          kind: snapshot.kind,
          target: snapshot.target,
          severity: "blocking",
          code: "review-missing",
          reason: `尚未记录复核（authority: ${snapshot.authority}）`,
          changedSources: Object.keys(snapshot.sources).sort(),
        });
        continue;
      }
      const sources = changedSources(review.sources, snapshot.sources);
      if (review.contentHash !== snapshot.contentHash) {
        issues.push({
          key: snapshot.key,
          kind: snapshot.kind,
          target: snapshot.target,
          severity: "advisory",
          code: "content-changed",
          reason: "知识内容在复核后发生变化",
          changedSources: sources,
        });
      } else if (sources.length) {
        issues.push({
          key: snapshot.key,
          kind: snapshot.kind,
          target: snapshot.target,
          severity: "advisory",
          code: "sources-changed",
          reason: `绑定源文件在复核后发生变化（authority: ${snapshot.authority}）`,
          changedSources: sources,
        });
      }
      continue;
    }

    // Once a legacy/module context has an explicit review, that review is what
    // staleness is measured against. Otherwise preserve the v0.2 baseline.
    if (review) {
      const sources = changedSources(review.sources, snapshot.sources);
      if (review.contentHash !== snapshot.contentHash || sources.length) {
        issues.push({
          key: snapshot.key,
          kind: snapshot.kind,
          target: snapshot.target,
          severity: "advisory",
          code: review.contentHash !== snapshot.contentHash ? "content-changed" : "sources-changed",
          reason: review.contentHash !== snapshot.contentHash ? "上下文内容在复核后发生变化" : "绑定源文件在复核后发生变化",
          changedSources: sources,
        });
      }
      continue;
    }
    const legacy = state?.bindings?.[snapshot.legacyKey];
    if (!legacy) continue;
    const sources = changedSources(legacy, snapshot.sources);
    if (sources.length) {
      issues.push({
        key: snapshot.key,
        kind: snapshot.kind,
        target: snapshot.target,
        severity: "advisory",
        code: "legacy-baseline-changed",
        reason: "legacy freshness baseline changed; record a context review to make it durable",
        changedSources: sources,
      });
    }
  }
  for (const [key, review] of Object.entries(state?.reviews ?? {})) {
    if (currentKeys.has(key)) continue;
    if (review.kind !== "knowledge" || !registeredKnowledgeKeys.has(key)) {
      // The context itself is gone (module deleted, knowledge unregistered): nothing
      // can be stale, and sync / upgrade drop the record.
      issues.push({
        key,
        kind: review.kind,
        target: review.target,
        severity: "advisory",
        code: "retired-review",
        reason: "retired review: manifest 已不再声明这个 context；运行 sync 删除这条记录",
        changedSources: [],
      });
      continue;
    }
    issues.push({
      key,
      kind: review.kind,
      target: review.target,
      severity: "blocking",
      code: "orphan-review",
      reason: "orphan review: 已复核的 knowledge 仍在 manifest 中，但不再声明 binds/authority，已有复核不能静默消失",
      changedSources: Object.keys(review.sources ?? {}).sort(),
    });
  }
  return issues;
}

/**
 * Drop review records (and legacy baselines) for contexts the manifest no longer
 * declares at all. A context that is still registered keeps its record, so an
 * orphan review of a registered knowledge entry stays blocking.
 */
export function pruneRetiredReviews(repo: string, manifest: Manifest, state: HarnessState): { state: HarnessState; retired: string[] } {
  const snapshots = contextSnapshots(repo, manifest);
  const keys = new Set(snapshots.map((snapshot) => snapshot.key));
  const legacyKeys = new Set(snapshots.map((snapshot) => snapshot.legacyKey));
  const registeredKnowledge = new Set((manifest.knowledge ?? []).map(knowledgeKey));
  const retired: string[] = [];
  const reviews: Record<string, ContextReviewRecord> = {};
  for (const [key, review] of Object.entries(state.reviews ?? {})) {
    if (keys.has(key) || (review.kind === "knowledge" && registeredKnowledge.has(key))) reviews[key] = review;
    else retired.push(key);
  }
  const bindings: HarnessState["bindings"] = {};
  for (const [key, sources] of Object.entries(state.bindings ?? {})) {
    if (legacyKeys.has(key)) bindings[key] = sources;
    else retired.push(`binding:${key}`);
  }
  return { state: { ...state, bindings, reviews }, retired: retired.sort() };
}

export function renderState(state: HarnessState): string {
  return JSON.stringify(state, null, 2) + "\n";
}

export interface ContextStateView {
  manifest: Manifest | null;
  state: HarnessState | null;
}

function repoRelative(path: string): string {
  return posix.normalize(path.split(sep).join("/")).replace(/^\.\//, "").replace(/\/+$/, "");
}

/** Repo-relative files/directories whose bytes a context's freshness verdict hashes. */
function contextPaths(manifest: Manifest | null, key: string): string[] {
  const paths: string[] = [];
  for (const knowledge of manifest?.knowledge ?? []) {
    if (knowledgeKey(knowledge) !== key) continue;
    paths.push(repoRelative(knowledge.root === "repo" ? knowledge.path : `.agents/${knowledge.path}`));
    paths.push(...(knowledge.binds ?? []).map(repoRelative));
  }
  for (const module of manifest?.modules ?? []) {
    if (`module:${module.name}` === key) paths.push(...(module.entry ?? []).map(repoRelative));
  }
  return paths;
}

function contextDeclaration(manifest: Manifest | null, key: string): string {
  return JSON.stringify([
    ...(manifest?.knowledge ?? [])
      .filter((knowledge) => knowledgeKey(knowledge) === key)
      .map((knowledge) => ({ binds: knowledge.binds ?? [], authority: knowledge.authority ?? null })),
    ...(manifest?.modules ?? []).filter((module) => `module:${module.name}` === key).map(moduleContentHash),
  ]);
}

function contextReviewEvidence(state: HarnessState | null, issue: ContextFreshnessIssue): string {
  const legacyKey = issue.kind === "knowledge" ? issue.target : issue.key;
  return JSON.stringify([state?.reviews?.[issue.key] ?? null, state?.bindings?.[legacyKey] ?? null]);
}

/**
 * Keys of blocking and stale-review issues that a task did not introduce. A
 * freshness verdict is a pure function of the manifest declaration, the
 * recorded review, and the bytes of the knowledge target and bound sources.
 * When none of those inputs differs between the task base and the current
 * tree, the same issue already existed on the base. Any doubt keeps the issue
 * task-scoped.
 */
export function inheritedContextKeys(
  issues: readonly ContextFreshnessIssue[],
  current: ContextStateView,
  base: ContextStateView,
  changedFiles: readonly string[],
): Set<string> {
  const inherited = new Set<string>();
  if (!base.manifest) return inherited;
  const changed = changedFiles.map(repoRelative);
  const touches = (path: string) => changed.some((file) => file === path || file.startsWith(`${path}/`));
  for (const issue of issues) {
    if (issue.severity !== "blocking" && !isStaleReview(issue)) continue;
    if (contextDeclaration(current.manifest, issue.key) !== contextDeclaration(base.manifest, issue.key)) continue;
    if (contextReviewEvidence(current.state, issue) !== contextReviewEvidence(base.state, issue)) continue;
    // A missing target is decided by the declaration, the review and the target alone. A bound
    // source the task edited does not make a deletion that predates the task this task's.
    const targetOnly = issue.code === "target-missing" && issue.changedSources.length > 0;
    const paths = [...(targetOnly ? [] : contextPaths(current.manifest, issue.key)), ...issue.changedSources.map(repoRelative)];
    if (paths.some(touches)) continue;
    inherited.add(issue.key);
  }
  return inherited;
}

export interface RecordContextReviewOpts {
  path?: string;
  module?: string;
  reason: string;
  session?: string;
}

export interface RecordContextReviewsOpts {
  paths?: string[];
  modules?: string[];
  reason: string;
  session?: string;
}

function selectorPath(repo: string, raw: string): string {
  const absolute = resolve(repo, raw);
  const relativePath = inside(resolve(repo), absolute) ? relative(resolve(repo), absolute) : raw;
  return repoRelative(relativePath);
}

/**
 * The knowledge entry a --path names. The manifest spelling is canonical, but
 * the repository-relative spelling an Agent sees on disk (`.agents/knowledge/x.md`,
 * `./x`, a trailing slash, an absolute path inside the target) means the same entry.
 */
function knowledgeForPath(repo: string, manifest: Manifest, raw: string): Knowledge {
  const exact = (manifest.knowledge ?? []).filter((knowledge) => knowledge.path === raw);
  if (exact.length === 1) return exact[0]!;
  const wanted = selectorPath(repo, raw);
  const matches = exact.length
    ? exact
    : (manifest.knowledge ?? []).filter((knowledge) => {
      const declared = repoRelative(knowledge.path);
      const onDisk = repoRelative(knowledge.root === "repo" ? knowledge.path : `.agents/${knowledge.path}`);
      return wanted === onDisk || (knowledge.root !== "repo" && wanted === declared);
    });
  if (matches.length === 1) return matches[0]!;
  if (matches.length) throw new UsageError(`knowledge path 有歧义: ${raw}`);
  const reviewable = (manifest.knowledge ?? []).filter((knowledge) => knowledge.binds?.length || knowledge.authority);
  // A selector that names nothing reviewable is a wrong command line, not a wrong repository.
  throw new UsageError(
    `manifest 未声明 knowledge path: ${raw}` +
      (reviewable.length
        ? `；可复核的 knowledge.path: ${reviewable.map((knowledge) => knowledge.path).join(", ")}` +
          "（也接受仓库相对写法，如 .agents/<knowledge.path>）"
        : "；manifest 里没有声明 binds/authority 的 knowledge"),
  );
}

function reviewSnapshot(repo: string, manifest: Manifest, snapshots: ContextSnapshot[], selector: { path?: string; module?: string }): ContextSnapshot {
  let snapshot: ContextSnapshot | undefined;
  if (selector.path !== undefined) {
    const knowledge = knowledgeForPath(repo, manifest, selector.path);
    snapshot = snapshots.find((item) => item.key === knowledgeKey(knowledge));
    if (!snapshot) throw new UsageError(`context 没有 binds/authority，无法记录复核: ${selector.path}`);
  } else {
    snapshot = snapshots.find((item) => item.kind === "module" && item.target === selector.module);
    if (!snapshot) {
      const reviewable = snapshots.filter((item) => item.kind === "module").map((item) => item.target);
      throw new UsageError(
        `manifest 未声明可复核 module: ${selector.module}` + (reviewable.length ? `；可复核的 module: ${reviewable.join(", ")}` : ""),
      );
    }
  }
  if (snapshot.contentHash === MISSING) throw new Error(`context target missing: ${snapshot.target}`);
  const missing = missingSources(snapshot);
  if (missing.length) throw new Error(`context source missing: ${missing.join(", ")}`);
  return snapshot;
}

/**
 * Record one Agent review for several contexts in a single state write. Every
 * selector is resolved before anything is written, so one bad name records nothing.
 */
export function recordContextReviews(repo: string, manifest: Manifest, opts: RecordContextReviewsOpts): ContextReviewRecord[] {
  const selectors = [
    ...(opts.paths ?? []).map((path) => ({ path })),
    ...(opts.modules ?? []).map((module) => ({ module })),
  ];
  if (!selectors.length) throw new UsageError("record-context-review 需要至少一个 --path 或 --module");
  const reason = opts.reason?.trim();
  if (!reason) throw new UsageError("record-context-review requires a non-empty --reason");

  const snapshots = contextSnapshots(repo, manifest);
  const chosen = new Map<string, ContextSnapshot>();
  for (const selector of selectors) {
    const snapshot = reviewSnapshot(repo, manifest, snapshots, selector);
    chosen.set(snapshot.key, snapshot);
  }
  const reviewedAt = new Date().toISOString();
  const records = [...chosen.values()].map((snapshot): ContextReviewRecord => ({
    key: snapshot.key,
    kind: snapshot.kind,
    target: snapshot.target,
    authority: snapshot.authority ?? "review",
    contentHash: snapshot.contentHash,
    sources: snapshot.sources,
    reason,
    ...(opts.session ? { session: opts.session } : {}),
    reviewedAt,
  }));
  const state = readState(repo) ?? { bindings: {} };
  const reviews = { ...(state.reviews ?? {}) };
  for (const record of records) reviews[record.key] = record;
  writeState(repo, { ...state, reviews });
  return records;
}

export function recordContextReview(repo: string, manifest: Manifest, opts: RecordContextReviewOpts): ContextReviewRecord {
  if (!!opts.path === !!opts.module) throw new UsageError("只能指定一个 --path 或 --module");
  return recordContextReviews(repo, manifest, {
    ...(opts.path ? { paths: [opts.path] } : { modules: [opts.module!] }),
    reason: opts.reason,
    session: opts.session,
  })[0]!;
}
