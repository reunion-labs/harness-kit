import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync, realpathSync, rmdirSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  existingCodexHookSourceHome,
  hasCodexLinkedRegistration,
  inspectCodexUserDispatcher,
  otherCodexRegistrations,
  removeCodexLinkedRegistration,
  removeCodexUserDispatcher,
} from "../codex-linked-hooks";
import { gitRoot } from "../git";
import { repoHarnessInvocation } from "../harness-cli";
import { hasHookEntries, hookConfigRefusal, isRefusal, planCodexConfigRemoval, planCursorRemoval, planGroupStyleRemoval, type HookConfigRemoval } from "../hook-removal";
import { inspectManagedFiles, removeManagedFile, writeManagedFiles } from "../managed-files";
import { err, info, ok } from "../util";
import { MANAGED_GIT_HOOK_MARK, MANAGED_GIT_HOOKS } from "./install-hooks";
import { AGENT_HOOK_RUNNER_MARK, AGENT_HOOK_RUNNER_REL, ALL_AGENTS, cursorHasOurs, isManagedHook, type AgentTool } from "./stop-hooks";

export interface RemoveHooksOpts {
  /** Native Git hooks. With neither `git` nor `stop`, both kinds are removed. */
  git?: boolean;
  /** Agent SessionStart + Stop hooks. */
  stop?: boolean;
  agents?: AgentTool[];
  /** Native hooks are shared by every worktree of the repository: say so before removing them there. */
  allowSharedGitHooks?: boolean;
  /** Also remove the Codex dispatcher from CODEX_HOME, which every registered worktree of the user shares. */
  allowUserDispatcher?: boolean;
}

type State = "removed" | "kept" | "absent" | "failed";

/** What was removed, what was left and why, what was never there: printed as it happens, counted at the end. */
class Report {
  private counts: Record<State, number> = { removed: 0, kept: 0, absent: 0, failed: 0 };

  add(state: State, what: string, note: string): void {
    this.counts[state]++;
    const line = `${what}: ${note}`;
    if (state === "removed") ok(`removed  ${line}`);
    else if (state === "failed") err(`not removed  ${line}`);
    else info(`       ${state.padEnd(8)} ${line}`);
  }

  count(state: State): number {
    return this.counts[state];
  }
}

const CLIENT_NAME: Record<AgentTool, string> = { claude: "Claude Code", cursor: "Cursor", codex: "Codex" };

/** The linked-worktree Codex install leaves the project file exactly like this: no hooks of its own, none of others. */
const CODEX_LINKED_RESIDUE = JSON.stringify({ hooks: { SessionStart: [], Stop: [] } }, null, 2) + "\n";

function read(root: string, rel: string): string | null {
  return inspectManagedFiles(root, [[rel, ""]])[0]!.currentContent;
}

/**
 * Whether a config's text refers to the runner. Asked of files that are not
 * edited (not readable as a hook config, two members of one name, a symlink)
 * and before the runner is deleted, so it reads the raw text; `\/` is the same
 * path to every JSON reader, and some serializers write slashes that way.
 */
function mentionsRunner(text: string): boolean {
  return text.replace(/\\(?:\/|u002[fF])/g, "/").includes(AGENT_HOOK_RUNNER_REL);
}

function removeEmptyDirectory(path: string): void {
  try {
    rmdirSync(path);
  } catch {
    // Not empty, or not there.
  }
}

function others(plan: HookConfigRemoval): string {
  const parts: string[] = [];
  if (plan.otherHooks) parts.push(`${plan.otherHooks} other hook(s)`);
  if (plan.otherKeys.length) parts.push(`the key(s) ${plan.otherKeys.join(", ")}`);
  return parts.join(" and ");
}

/** Apply one planned change to a client config: rewrite it without harness-kit's entries, or delete it. */
function apply(root: string, rel: string, before: string, after: string | null): void {
  if (after === null) {
    removeManagedFile(root, rel, before);
    removeEmptyDirectory(dirname(join(root, rel)));
    return;
  }
  writeManagedFiles(root, [[rel, after]], {
    authorize: (current) => {
      if (current[0]?.currentContent !== before) throw new Error(`${rel} changed after it was inspected`);
    },
  });
}

/** harness-kit's SessionStart + Stop entries in one client's project config. Returns false when the file could not be handled. */
function removeClientEntries(root: string, agent: AgentTool, rel: string, report: Report): boolean {
  const client = CLIENT_NAME[agent];
  let before: string | null;
  try {
    before = read(root, rel);
  } catch (error) {
    // A symlink or another shape install-hooks never writes through. Not edited; a failure only if our entry is behind it.
    let behind = "";
    try {
      behind = readFileSync(join(root, rel), "utf8");
    } catch {
      // Unreadable: nothing to go by.
    }
    const reason = (error as Error).message;
    if (mentionsRunner(behind)) {
      report.add("failed", rel, `${reason}; it mentions the harness-kit runner, so take that entry out by hand`);
      return false;
    }
    report.add("kept", rel, `${reason}; install-hooks never writes there, left untouched`);
    return true;
  }
  if (before === null) {
    report.add("absent", rel, `no ${client} hook config`);
    return true;
  }
  const plan = agent === "cursor"
    ? planCursorRemoval(before, cursorHasOurs)
    : planGroupStyleRemoval(before, (group, event) => {
        const entries = (group.hooks as unknown[]).flatMap((hook, index) => (isManagedHook(hook, agent, event) ? [index] : []));
        return entries.length ? entries : null;
      });
  if (isRefusal(plan)) {
    // An entry of ours may be in there, but a file that cannot be read the way the client reads it,
    // or whose meaning depends on which of two same-named members a reader takes, is not safe to edit.
    if (mentionsRunner(before)) {
      report.add("failed", rel, `${plan.refused}, yet it mentions the harness-kit runner; the file was not changed: fix it or take the entry out by hand`);
      return false;
    }
    report.add("kept", rel, `${plan.refused}; left untouched`);
    return true;
  }
  if (!plan.managed) {
    if (agent === "codex" && before === CODEX_LINKED_RESIDUE) {
      apply(root, rel, before, null);
      report.add("removed", rel, "the empty hook lists a linked-worktree install left; nothing else was in the file, so it is deleted");
      return true;
    }
    report.add("absent", rel, `no harness-kit entries${others(plan) ? ` (${others(plan)} of others, untouched)` : ""}`);
    return true;
  }
  apply(root, rel, before, plan.after);
  const entries = `harness-kit's ${plan.managed} ${client} hook entr${plan.managed === 1 ? "y" : "ies"}`;
  report.add("removed", rel, plan.after === null ? `${entries}; nothing else was in the file, so it is deleted` : `${entries}; ${others(plan) || "the rest"} left byte for byte`);
  return true;
}

/** `.codex/config.toml`: the `hooks = true` install-hooks marked as its own, unless other Codex project hooks still need it. */
function removeCodexFeature(root: string, report: Report): void {
  const rel = ".codex/config.toml";
  const before = read(root, rel);
  if (before === null) {
    report.add("absent", rel, "no Codex project config");
    return;
  }
  const plan = planCodexConfigRemoval(before);
  if (plan.state === "absent") {
    report.add("absent", rel, "no `[features] hooks` setting");
    return;
  }
  if (plan.state === "unmarked") {
    report.add("kept", rel, "`[features] hooks` carries no harness-kit marker (it was set before, or install-hooks changed an existing line), so it is not known to be harness-kit's");
    return;
  }
  const hooks = read(root, ".codex/hooks.json");
  const unreliable = hooks === null ? null : hookConfigRefusal(hooks);
  if (unreliable) {
    report.add("kept", rel, `\`[features] hooks = true\`: .codex/hooks.json was left untouched (${unreliable}), so whether Codex still needs it cannot be told`);
    return;
  }
  if (hooks !== null && hasHookEntries(hooks)) {
    report.add("kept", rel, "`[features] hooks = true`: other Codex hooks in .codex/hooks.json still need it");
    return;
  }
  apply(root, rel, before, plan.after);
  report.add("removed", rel, plan.after === null ? "the `[features] hooks = true` harness-kit added; nothing else was in the file, so it is deleted" : "the `[features] hooks = true` harness-kit added; the rest left byte for byte");
}

/** The Codex linked-worktree path: this worktree's registration, and, only when allowed, the dispatcher in CODEX_HOME. */
function removeCodexLinked(root: string, opts: RemoveHooksOpts, report: Report, cli: string): void {
  let registeredHome: string | null = null;
  let wasRegistered = false;
  try {
    const { item, codexHome } = removeCodexLinkedRegistration(root);
    registeredHome = codexHome;
    wasRegistered = item.state === "removed";
    report.add(item.state, item.what, item.note);
  } catch (error) {
    report.add("failed", "$GIT_DIR/harness-kit/codex-linked-dispatch-v1.json", (error as Error).message);
    return;
  }
  const codexHome = registeredHome ?? existingCodexHookSourceHome();
  if (!codexHome) {
    report.add("absent", "Codex user dispatcher", "no CODEX_HOME directory");
    return;
  }
  const what = `Codex user dispatcher in ${codexHome}`;
  let present: ReturnType<typeof inspectCodexUserDispatcher>;
  try {
    present = inspectCodexUserDispatcher(codexHome);
  } catch (error) {
    // A user directory laid out in a way install-hooks never writes to (a symlinked hooks.json, say).
    // Without the flag nothing there was going to change; with it, the request cannot be carried out.
    report.add(opts.allowUserDispatcher ? "failed" : "kept", what, `cannot be inspected (${(error as Error).message}); nothing there was changed`);
    return;
  }
  if (present.dispatcher === "absent" && !present.hookGroups) {
    report.add("absent", what, "no dispatcher program and no dispatcher entries in hooks.json");
    return;
  }
  if (!opts.allowUserDispatcher) {
    const command = `${cli} install-hooks --repo . --remove --stop --agents codex --allow-user-dispatcher`;
    report.add(
      "kept",
      what,
      wasRegistered
        ? `it is shared by every worktree this user registered, and does nothing for a worktree that is not registered. To remove it as well: ${command}`
        : `this worktree is not registered with it; it serves the worktrees this user did register. Only if none of them uses Codex hooks any more: ${command}`,
    );
    return;
  }
  const stillRegistered = otherCodexRegistrations(root, codexHome);
  if (stillRegistered.length) {
    report.add(
      "kept",
      what,
      `${stillRegistered.length} other worktree(s) of this repository still hold a registration: ${stillRegistered.join(", ")}. ` +
        "Run --remove there first, or `git worktree prune` if a worktree is gone",
    );
    return;
  }
  try {
    const items = removeCodexUserDispatcher(codexHome);
    for (const item of items) report.add(item.state, item.what, item.note);
    // Said only when something was taken out: a refused hooks.json leaves every registered worktree working.
    if (items.some((item) => item.state === "removed"))
      info(
        "       note     registrations are kept in each worktree's Git directory, so worktrees of OTHER repositories cannot be seen from here; " +
          "any that were registered with this dispatcher no longer run harness-kit hooks under Codex until install-hooks is run there again",
      );
  } catch (error) {
    report.add("failed", what, (error as Error).message);
  }
}

/** The runner script: harness-kit's own, and only once nothing calls it any more. */
function removeRunner(root: string, report: Report): void {
  const before = read(root, AGENT_HOOK_RUNNER_REL);
  if (before === null) {
    report.add("absent", AGENT_HOOK_RUNNER_REL, "no hook runner");
    return;
  }
  if (!before.includes(AGENT_HOOK_RUNNER_MARK)) {
    report.add("kept", AGENT_HOOK_RUNNER_REL, "not written by harness-kit");
    return;
  }
  const referencedBy = [".claude/settings.json", ".claude/settings.local.json", ".cursor/hooks.json", ".codex/hooks.json"].filter((rel) => {
    try {
      return mentionsRunner(readFileSync(join(root, rel), "utf8"));
    } catch {
      return false;
    }
  });
  if (hasCodexLinkedRegistration(root)) referencedBy.push("the Codex linked-worktree registration of this worktree");
  if (referencedBy.length) {
    report.add("kept", AGENT_HOOK_RUNNER_REL, `still called by ${referencedBy.join(", ")}`);
    return;
  }
  removeManagedFile(root, AGENT_HOOK_RUNNER_REL, before);
  removeEmptyDirectory(join(root, ".agents", "hooks"));
  report.add("removed", AGENT_HOOK_RUNNER_REL, "the hook runner; no client config calls it any more");
}

function removeSessionHooks(root: string, agents: AgentTool[], opts: RemoveHooksOpts, report: Report, cli: string): void {
  info(`Session hooks (${agents.map((agent) => CLIENT_NAME[agent]).join(", ")}):`);
  const step = (what: string, fn: () => void): void => {
    try {
      fn();
    } catch (error) {
      report.add("failed", what, (error as Error).message);
    }
  };
  if (agents.includes("claude")) step(".claude/settings.json", () => void removeClientEntries(root, "claude", ".claude/settings.json", report));
  if (agents.includes("cursor")) step(".cursor/hooks.json", () => void removeClientEntries(root, "cursor", ".cursor/hooks.json", report));
  if (agents.includes("codex")) {
    let handled = false;
    step(".codex/hooks.json", () => void (handled = removeClientEntries(root, "codex", ".codex/hooks.json", report)));
    if (handled) step(".codex/config.toml", () => removeCodexFeature(root, report));
    step("Codex linked-worktree dispatcher", () => removeCodexLinked(root, opts, report, cli));
  }
  // Last: every reference to the runner that this run removes is gone by now.
  step(AGENT_HOOK_RUNNER_REL, () => removeRunner(root, report));
}

function git(repo: string, args: string[]): string | null {
  const result = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
  return result.status === 0 ? result.stdout : null;
}

function removeGitHooks(repo: string, opts: RemoveHooksOpts, report: Report): void {
  info("Native Git hooks:");
  const common = git(repo, ["rev-parse", "--git-common-dir"]);
  const listed = git(repo, ["worktree", "list", "--porcelain"]);
  if (common === null || listed === null) {
    report.add("absent", "native Git hooks", "not a Git worktree");
    return;
  }
  const scope = {
    worktrees: listed.split(/\r?\n/).filter((line) => line.startsWith("worktree ")).map((line) => line.slice("worktree ".length)),
  };
  // install-hooks only ever writes to the repository's own hooks directory, never to a core.hooksPath.
  const commonDir = resolve(repo, common.trim());
  const hooksDir = join(commonDir, "hooks");
  // A hooks directory that is a link to somewhere outside this repository's Git directory may be
  // the hooks directory of other repositories as well; git's worktree list cannot show that.
  let outside: string | null = null;
  try {
    const real = realpathSync(hooksDir);
    const within = relative(realpathSync(commonDir), real);
    if (within === ".." || within.startsWith(`..${sep}`) || isAbsolute(within)) outside = real;
  } catch {
    // No hooks directory: nothing is found below either.
  }
  // One read per hook: what is judged to be harness-kit's is the content that is then deleted.
  const managed: Array<{ name: string; content: string }> = [];
  for (const name of MANAGED_GIT_HOOKS) {
    const path = join(hooksDir, name);
    let content: string | null = null;
    let regular = false;
    try {
      regular = lstatSync(path).isFile();
      if (regular) content = readFileSync(path, "utf8");
    } catch {
      report.add("absent", path, `no ${name} hook`);
      continue;
    }
    if (regular && content !== null && content.includes(MANAGED_GIT_HOOK_MARK)) managed.push({ name, content });
    else report.add("kept", path, "not written by harness-kit");
  }
  if (!managed.length) return;
  const shared =
    scope.worktrees.length > 1
      ? `${scope.worktrees.length} worktrees share this hooks directory (${scope.worktrees.join(", ")})`
      : outside
        ? `this hooks directory is a link to ${outside}, outside the repository's Git directory, so other repositories may share it`
        : null;
  if (shared && !opts.allowSharedGitHooks) {
    for (const { name } of managed)
      report.add("failed", join(hooksDir, name), `${shared}; removing it changes all of them. Pass --allow-shared-git-hooks to do that`);
    return;
  }
  for (const { name, content } of managed) {
    try {
      removeManagedFile(hooksDir, name, content);
      const scopeNote = scope.worktrees.length > 1 ? ` (for all ${scope.worktrees.length} worktrees)` : outside ? ` (in the shared directory ${outside})` : "";
      report.add("removed", join(hooksDir, name), `harness-kit's ${name} hook${scopeNote}`);
    } catch (error) {
      report.add("failed", join(hooksDir, name), (error as Error).message);
    }
  }
}

/**
 * `install-hooks --remove`: take out what install-hooks put in, and nothing
 * else. With `stop` only session hooks, with `git` only native Git hooks, with
 * neither both. Entries, keys and files of others stay byte for byte; a file
 * that held nothing but harness-kit's entries is deleted. Safe to repeat: a
 * second run finds nothing and exits 0. Exits 1 when something of
 * harness-kit's could not be removed.
 */
export function removeHooksCmd(repo: string, opts: RemoveHooksOpts = {}): number {
  const agents = opts.agents?.length ? opts.agents : ALL_AGENTS;
  if (agents.some((agent) => !ALL_AGENTS.includes(agent))) {
    err(`invalid --agents value; supported: ${ALL_AGENTS.join(",")}`);
    return 1;
  }
  const both = !opts.git && !opts.stop;
  let root = resolve(repo);
  try {
    root = gitRoot(repo);
  } catch {
    // The files can be taken out of a directory that is not (or no longer) a Git worktree.
  }
  const cli = repoHarnessInvocation(root);
  const report = new Report();
  if (both || opts.stop) removeSessionHooks(root, agents, opts, report, cli);
  if (both || opts.git) {
    if (both || opts.stop) info("");
    removeGitHooks(root, opts, report);
  }

  info("");
  const removed = report.count("removed");
  const kept = report.count("kept");
  const failed = report.count("failed");
  if (failed) {
    err(`install-hooks --remove: ${failed} item(s) of harness-kit's could not be removed (${removed} removed, ${kept} kept); see the lines above`);
    return 1;
  }
  if (!removed) ok(`nothing to remove: no harness-kit hooks of the selected kind are installed here${kept ? ` (${kept} item(s) of others or still in use were left as they are)` : ""}`);
  else ok(`removed ${removed} item(s)${kept ? `; ${kept} kept, each with its reason above` : ""}`);
  return 0;
}
