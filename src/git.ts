import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve as resolvePath, sep } from "node:path";

export type GitDiffErrorKind = "not-a-repo" | "invalid-base" | "diff-failed" | "git-unsupported";

export class GitDiffError extends Error {
  constructor(
    public readonly kind: GitDiffErrorKind,
    message: string,
  ) {
    super(message);
    this.name = "GitDiffError";
  }
}

export interface ChangeEntry {
  path: string;
  status: string;
  layer: "index" | "worktree" | "untracked";
}

export interface ChangeSet {
  requestedBase: string;
  resolvedBase: string | null;
  head: string | null;
  files: string[];
  entries: ChangeEntry[];
  fingerprint: string;
}

export interface CollectChangesOptions {
  /** Branch/PR bases use merge-base; SessionStart snapshots use exact. */
  mode?: "merge-base" | "exact";
}

export const EMPTY_TREE_BASE = "(empty-tree)";

export interface GitRequirement {
  version: readonly [number, number];
  feature: string;
}

/**
 * The oldest git each feature runs on. Older releases reject these flags
 * (merge-base, fetch: "unknown option") or ignore the variable, and the
 * failure would read as a wrong answer, so callers check first.
 */
export const GIT_REQUIRES = {
  /** merge-base / fetch `--end-of-options`: ci, deliver's task-base ancestry check. */
  core: { version: [2, 24], feature: "--end-of-options" },
  /** install-hooks --git reads where core.hooksPath is set. */
  configScope: { version: [2, 26], feature: "git config --show-scope" },
  /** ci --isolate-check-git-config replaces the global and XDG files. */
  configGlobal: { version: [2, 32], feature: "GIT_CONFIG_GLOBAL" },
} as const satisfies Record<string, GitRequirement>;

export interface GitVersionProblem {
  /** unavailable: git did not run; unsupported: it is older than required. */
  kind: "git-unavailable" | "git-unsupported";
  message: string;
}

/** "git version 2.39.3 (Apple Git-146)", "git version 2.45.1.windows.1" → [major, minor]; null when unrecognized. */
export function parseGitVersion(text: string): [number, number] | null {
  const match = /^git version (\d+)\.(\d+)/.exec(text.trim());
  return match ? [Number(match[1]), Number(match[2])] : null;
}

/** `git --version` of the git on PATH (what every git call here runs), or why it did not run. */
export function gitVersionText(): { text: string | null; error: string | null } {
  try {
    const text = execFileSync("git", ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    return { text, error: null };
  } catch (error) {
    return { text: null, error: errorText(error) };
  }
}

/**
 * Why the git on PATH cannot serve `who`, or null when it can. A version
 * string it cannot parse (a vendor build) is accepted rather than refused on a guess.
 */
export function gitVersionProblem(requirement: GitRequirement, who: string, probe = gitVersionText()): GitVersionProblem | null {
  const { text, error } = probe;
  if (text === null) return { kind: "git-unavailable", message: `${who} needs git, which did not run: ${error}` };
  const found = parseGitVersion(text);
  const [major, minor] = requirement.version;
  if (!found || found[0] > major || (found[0] === major && found[1] >= minor)) return null;
  return {
    kind: "git-unsupported",
    message: `${who} needs git >= ${major}.${minor} (for ${requirement.feature}); found ${text.replace(/^git version /, "")}. Install a newer git where this runs.`,
  };
}

function errorText(error: unknown): string {
  const e = error as { stderr?: Buffer | string; message?: string };
  const stderr = Buffer.isBuffer(e.stderr) ? e.stderr.toString("utf8") : e.stderr;
  return String(stderr || e.message || error).trim();
}

function git(repo: string, args: string[]): string {
  try {
    return execFileSync("git", args, {
      cwd: repo,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 32 * 1024 * 1024,
    });
  } catch (error) {
    throw new GitDiffError("diff-failed", `git ${args[0] ?? "command"} failed: ${errorText(error)}`);
  }
}

function tryCommit(repo: string, ref: string): string | null {
  try {
    return execFileSync("git", ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`], {
      cwd: repo,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch {
    return null;
  }
}

export function gitRoot(repo: string): string {
  try {
    return execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: repo,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (error) {
    throw new GitDiffError("not-a-repo", `not a git repo: ${errorText(error)}`);
  }
}

export function gitAdminDir(repo: string): string {
  try {
    return execFileSync("git", ["rev-parse", "--absolute-git-dir"], {
      cwd: repo,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (error) {
    throw new GitDiffError("not-a-repo", `cannot resolve git metadata dir: ${errorText(error)}`);
  }
}

function parseNameStatus(raw: string, layer: ChangeEntry["layer"]): ChangeEntry[] {
  const fields = raw.split("\0");
  if (fields.at(-1) === "") fields.pop();
  const entries: ChangeEntry[] = [];
  for (let i = 0; i < fields.length; ) {
    const status = fields[i++] ?? "";
    const code = status[0] ?? "M";
    const first = fields[i++];
    if (first === undefined) throw new GitDiffError("diff-failed", "git diff returned malformed name-status output");
    if (code === "R") {
      const second = fields[i++];
      if (second === undefined) throw new GitDiffError("diff-failed", "git diff returned malformed rename output");
      entries.push({ path: first, status: "D", layer }, { path: second, status: "A", layer });
    } else if (code === "C") {
      const second = fields[i++];
      if (second === undefined) throw new GitDiffError("diff-failed", "git diff returned malformed copy output");
      entries.push({ path: second, status: "A", layer });
    } else {
      entries.push({ path: first, status: code, layer });
    }
  }
  return entries;
}

function nulList(raw: string): string[] {
  return raw.split("\0").filter(Boolean);
}

function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolvePath(path);
  }
}

function targetPrefix(root: string, target: string): string {
  const native = relative(root, target);
  if (!native) return "";
  if (isAbsolute(native) || native === ".." || native.startsWith(`..${sep}`))
    throw new GitDiffError("not-a-repo", `target is outside its Git worktree: ${target}`);
  return native.split(sep).join("/");
}

function scopeEntries(entries: ChangeEntry[], prefix: string): ChangeEntry[] {
  if (!prefix) return entries;
  const start = `${prefix}/`;
  return entries
    .filter((entry) => entry.path.startsWith(start))
    .map((entry) => ({ ...entry, path: entry.path.slice(start.length) }));
}

function digestPath(repo: string, rel: string): string {
  const abs = join(repo, rel);
  try {
    const stat = lstatSync(abs);
    if (stat.isSymbolicLink()) return `symlink:${readlinkSync(abs)}`;
    if (stat.isDirectory()) {
      try {
        const head = execFileSync("git", ["-C", abs, "rev-parse", "--verify", "HEAD"], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        }).trim();
        const nested = collectChanges(abs, "HEAD", { mode: "exact" });
        return `gitlink:${head}:${nested.fingerprint}`;
      } catch {
        return `directory:${stat.mode}`;
      }
    }
    if (!stat.isFile()) return `other:${stat.mode}`;
    const gitMode = stat.mode & 0o111 ? "100755" : "100644";
    return `file:${gitMode}:${createHash("sha256").update(readFileSync(abs)).digest("hex")}`;
  } catch {
    return "(missing)";
  }
}

function digestIndex(repo: string, rel: string): string {
  try {
    const entry = execFileSync("git", ["ls-files", "--stage", "-z", "--", rel], {
      cwd: repo,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return entry || "(missing-index)";
  } catch (error) {
    throw new GitDiffError("diff-failed", `cannot fingerprint Git index entry ${rel}: ${errorText(error)}`);
  }
}

function fingerprint(repo: string, resolvedBase: string | null, entries: ChangeEntry[]): string {
  const hash = createHash("sha256");
  hash.update("harness-kit/change-fingerprint/v1\0");
  hash.update(resolvedBase ?? EMPTY_TREE_BASE);
  for (const entry of entries) {
    hash.update("\0");
    hash.update(entry.layer);
    hash.update("\0");
    hash.update(entry.status);
    hash.update("\0");
    hash.update(entry.path);
    hash.update("\0");
    hash.update(entry.layer === "index" ? digestIndex(repo, entry.path) : digestPath(repo, entry.path));
  }
  return hash.digest("hex");
}

/**
 * Identity of what a change leaves on disk, whatever Git layer holds it: the
 * base plus, for every changed path, the file as it is in the worktree now.
 * Unlike ChangeSet.fingerprint it does not move when the same content is
 * staged or committed, which is what a delivery that was already accepted on
 * that content needs to be recognized again.
 */
export function contentFingerprint(repoInput: string, changes: Pick<ChangeSet, "resolvedBase" | "files">): string {
  const target = canonicalPath(repoInput);
  const hash = createHash("sha256");
  hash.update("harness-kit/content-fingerprint/v1\0");
  hash.update(changes.resolvedBase ?? EMPTY_TREE_BASE);
  for (const path of [...changes.files].sort()) {
    hash.update("\0");
    hash.update(path);
    hash.update("\0");
    hash.update(digestPath(target, path));
  }
  return hash.digest("hex");
}

/**
 * Collect the complete current change relative to a base: committed, staged,
 * unstaged, and untracked. Git is always invoked with an argument array, never
 * through a shell. Operational failures throw GitDiffError and must fail closed.
 */
export function collectChanges(repoInput: string, base = "HEAD", opts: CollectChangesOptions = {}): ChangeSet {
  const target = canonicalPath(repoInput);
  const root = canonicalPath(gitRoot(target));
  const prefix = targetPrefix(root, target);
  const head = tryCommit(root, "HEAD");
  let baseCommit: string | null;

  if (base === EMPTY_TREE_BASE) {
    baseCommit = null;
  } else {
    baseCommit = tryCommit(root, base);
    if (!baseCommit && base === "HEAD" && !head) baseCommit = null;
    else if (!baseCommit) throw new GitDiffError("invalid-base", `invalid base ref: ${base}`);
  }

  let resolvedBase = baseCommit;
  if ((opts.mode ?? "merge-base") === "merge-base" && baseCommit && head) {
    try {
      resolvedBase = git(root, ["merge-base", baseCommit, head]).trim();
    } catch (error) {
      throw new GitDiffError("invalid-base", `invalid base ref or no merge base: ${base} (${(error as Error).message})`);
    }
  }

  let entries: ChangeEntry[];
  if (resolvedBase) {
    entries = parseNameStatus(git(root, ["diff", "--cached", "--name-status", "-z", resolvedBase, "--"]), "index");
  } else {
    entries = nulList(git(root, ["ls-files", "--cached", "-z"])).map((path) => ({ path, status: "A", layer: "index" }));
  }

  entries.push(...parseNameStatus(git(root, ["diff", "--name-status", "-z", "--"]), "worktree"));

  for (const path of nulList(git(root, ["ls-files", "--others", "--exclude-standard", "-z"]))) {
    entries.push({ path, status: "A", layer: "untracked" });
  }

  entries = scopeEntries(entries, prefix);
  entries = entries.sort((a, b) => a.path.localeCompare(b.path) || a.layer.localeCompare(b.layer) || a.status.localeCompare(b.status));
  const files = [...new Set(entries.map((entry) => entry.path))];
  return {
    requestedBase: base,
    resolvedBase,
    head,
    files,
    entries,
    fingerprint: fingerprint(target, resolvedBase, entries),
  };
}

/** True when `ancestor` is reachable from `descendant`; false when it is not. Git failures throw. */
export function isAncestorCommit(repo: string, ancestor: string, descendant: string): boolean {
  const tooOld = gitVersionProblem(GIT_REQUIRES.core, "the task-base ancestry check");
  if (tooOld) throw new GitDiffError("git-unsupported", tooOld.message);
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", "--end-of-options", ancestor, descendant], {
      cwd: repo,
      stdio: ["ignore", "ignore", "pipe"],
    });
    return true;
  } catch (error) {
    if ((error as { status?: number }).status === 1) return false;
    throw new GitDiffError("diff-failed", `git merge-base failed: ${errorText(error)}`);
  }
}

/**
 * The environment for a process that must not see the host's git config:
 * no system file and no global one ($HOME/.gitconfig, $XDG_CONFIG_HOME/git/config).
 * The repository's own config and settings passed in the environment
 * (GIT_CONFIG_COUNT, GIT_CONFIG_PARAMETERS) still apply. Needs GIT_REQUIRES.configGlobal.
 */
export function withoutHostGitConfig(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const isolated: NodeJS.ProcessEnv = { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  delete isolated.GIT_CONFIG_SYSTEM;
  return isolated;
}

/** Compatibility helper for callers that only need paths. */
export function changedFiles(repo: string, base = "HEAD"): string[] {
  return collectChanges(repo, base).files;
}

/**
 * Text of one target-relative file as committed in `commit`, or null when the
 * path is absent there or is not a regular blob. Git failures throw.
 */
export function readFileAtCommit(repoInput: string, commit: string, rel: string): string | null {
  const target = canonicalPath(repoInput);
  const root = canonicalPath(gitRoot(target));
  const prefix = targetPrefix(root, target);
  const path = prefix ? `${prefix}/${rel}` : rel;
  const entry = git(root, ["--literal-pathspecs", "ls-tree", "-z", "--full-tree", commit, "--", path]);
  const match = /^\d+ (\w+) ([0-9a-f]+)\t/.exec(entry);
  if (!match || match[1] !== "blob") return null;
  return git(root, ["cat-file", "blob", match[2]]);
}

/** Tracked and non-ignored untracked files under `dir` matching a pathspec glob, relative to `dir`. */
export function listWorktreeFiles(dir: string, glob: string): string[] {
  return nulList(git(dir, ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", `:(glob)${glob}`]));
}
