import { findDuplicateJsonMember, removeJsonPaths, type JsonPath } from "./json-splice";

/**
 * What taking harness-kit's own entries out of one client hook config comes
 * to. Pure: the caller reads the file, decides with one of the planners below,
 * and writes or deletes. Everything that is not harness-kit's stays byte for
 * byte (src/json-splice.ts); a key that only held harness-kit's entries goes
 * with them, and a file left with nothing else is deleted rather than kept
 * as an empty shell.
 */
export interface HookConfigRemoval {
  /** Entries of harness-kit found in the file. 0: nothing to do, the file is not touched. */
  managed: number;
  /** The new content; null when nothing but harness-kit's entries was in the file, so it is deleted. */
  after: string | null;
  /** Hook entries of others that stay. */
  otherHooks: number;
  /** Top-level keys of others that stay (e.g. `permissions` in .claude/settings.json). */
  otherKeys: string[];
}

/**
 * The file is not edited at all, and why: it is not what the client reads as a
 * hook config, or one of its objects has two members with one name. The
 * caller reports it; whether that is a failure depends on whether something of
 * harness-kit's is in the file.
 */
export interface HookConfigRefusal {
  refused: string;
}

export function isRefusal(plan: HookConfigRemoval | HookConfigRefusal): plan is HookConfigRefusal {
  return "refused" in plan;
}

const NOT_A_HOOK_CONFIG: HookConfigRefusal = { refused: "not a JSON object with a `hooks` object" };

export type LifecycleEvent = "session-start" | "stop";

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** null when `text` is not a JSON object: the caller leaves such a file alone. */
function parseObject(text: string): Record<string, unknown> | null {
  try {
    return asObject(JSON.parse(text));
  } catch {
    return null;
  }
}

/**
 * Checked before anything is decided from the parsed value. `JSON.parse` keeps
 * only the last of two members with one name, so with a second `hooks`, a
 * second `Stop` or a second `command` the parsed value can say "nothing but
 * ours is in here" about a file that holds somebody's hook. Any duplicate,
 * anywhere in the file, refuses the whole file: which member a reader takes is
 * then a guess, and a guess is not a basis for deleting.
 */
function duplicateRefusal(text: string): HookConfigRefusal | null {
  const duplicate = findDuplicateJsonMember(text);
  if (!duplicate) return null;
  const where = duplicate.path.length ? `in ${duplicate.path.map((part) => (typeof part === "number" ? `[${part}]` : part)).join(".").replace(/\.\[/g, "[")}` : "at the top level";
  return { refused: `two members are named ${JSON.stringify(duplicate.name)} ${where}, and JSON readers keep only one of them` };
}

/**
 * Remove the entries `drop` names from `hooks.<event>` arrays, then every
 * container that held nothing else: the event key, `hooks` itself, the file.
 * `emptyKeys` are top-level keys that do not count as content of their own.
 */
function finish(
  text: string,
  json: Record<string, unknown>,
  events: readonly string[],
  drop: Map<string, { whole: number[]; inner: JsonPath[]; managed: number; otherHooks: number }>,
  emptyKeys: (json: Record<string, unknown>) => string[],
): HookConfigRemoval {
  const managed = [...drop.values()].reduce((sum, item) => sum + item.managed, 0);
  // Entries of the lifecycle events that are not ours, plus everything under any other event.
  const elsewhere = Object.entries(asObject(json.hooks) ?? {})
    .filter(([event]) => !events.includes(event))
    .flatMap(([, value]) => (Array.isArray(value) ? value : [value]))
    .reduce((sum: number, item) => sum + (Array.isArray(asObject(item)?.hooks) ? (asObject(item)!.hooks as unknown[]).length : 1), 0);
  const otherHooks = [...drop.values()].reduce((sum, item) => sum + item.otherHooks, elsewhere);
  const boilerplate = new Set(emptyKeys(json));
  const otherKeys = Object.keys(json).filter((key) => key !== "hooks" && !boilerplate.has(key));
  if (!managed) return { managed, after: text, otherHooks, otherKeys };

  const hooks = asObject(json.hooks)!;
  const paths: JsonPath[] = [];
  const emptied: string[] = [];
  for (const event of events) {
    const item = drop.get(event);
    if (!item) continue;
    const array = hooks[event] as unknown[];
    // An array that was already empty before is not harness-kit's to remove.
    if (item.managed && item.whole.length === array.length) emptied.push(event);
    else paths.push(...item.whole.map((index): JsonPath => ["hooks", event, index]), ...item.inner);
  }
  const hooksEmptied = emptied.length === Object.keys(hooks).length;
  if (hooksEmptied && !otherKeys.length) return { managed, after: null, otherHooks, otherKeys };
  if (hooksEmptied) paths.push(["hooks"]);
  else paths.push(...emptied.map((event): JsonPath => ["hooks", event]));
  return { managed, after: removeJsonPaths(text, paths), otherHooks, otherKeys };
}

/**
 * Claude Code / Codex layout: `hooks.<Event>` is an array of groups, each with
 * a `hooks` array of entries. `managedIn` says which entries of a group are
 * harness-kit's: all of them ("group"), some (their indices), or none (null).
 * A group that only held harness-kit's entries is removed whole, as
 * install-hooks does when it replaces its entry.
 */
export function planGroupStyleRemoval(
  text: string,
  managedIn: (group: Record<string, unknown>, event: LifecycleEvent) => "group" | number[] | null,
): HookConfigRemoval | HookConfigRefusal {
  const json = parseObject(text);
  if (!json) return NOT_A_HOOK_CONFIG;
  const duplicate = duplicateRefusal(text);
  if (duplicate) return duplicate;
  const hooks = json.hooks === undefined ? {} : asObject(json.hooks);
  if (!hooks) return NOT_A_HOOK_CONFIG;
  const drop = new Map<string, { whole: number[]; inner: JsonPath[]; managed: number; otherHooks: number }>();
  for (const [event, semantic] of [["SessionStart", "session-start"], ["Stop", "stop"]] as const) {
    const groups = hooks[event];
    if (!Array.isArray(groups)) continue;
    const item = { whole: [] as number[], inner: [] as JsonPath[], managed: 0, otherHooks: 0 };
    groups.forEach((raw, index) => {
      const group = asObject(raw);
      const entries = Array.isArray(group?.hooks) ? (group!.hooks as unknown[]) : null;
      const ours = group && entries ? managedIn(group, semantic) : null;
      if (!group || !entries || ours === null || (ours !== "group" && !ours.length)) {
        item.otherHooks += entries?.length ?? 1;
        return;
      }
      if (ours === "group" || ours.length === entries.length) {
        item.whole.push(index);
        item.managed += entries.length;
        return;
      }
      item.managed += ours.length;
      item.otherHooks += entries.length - ours.length;
      item.inner.push(...ours.map((entry): JsonPath => ["hooks", event, index, "hooks", entry]));
    });
    drop.set(event, item);
  }
  return finish(text, json, ["SessionStart", "Stop"], drop, () => []);
}

/**
 * Cursor layout: `hooks.sessionStart` and `hooks.stop` are flat arrays of
 * entries. install-hooks adds `"version": 1` when the file has none, so that
 * key alone is not content worth keeping a file for.
 */
export function planCursorRemoval(text: string, isManaged: (hook: unknown, event: LifecycleEvent) => boolean): HookConfigRemoval | HookConfigRefusal {
  const json = parseObject(text);
  if (!json) return NOT_A_HOOK_CONFIG;
  const duplicate = duplicateRefusal(text);
  if (duplicate) return duplicate;
  const hooks = json.hooks === undefined ? {} : asObject(json.hooks);
  if (!hooks) return NOT_A_HOOK_CONFIG;
  const drop = new Map<string, { whole: number[]; inner: JsonPath[]; managed: number; otherHooks: number }>();
  for (const [event, semantic] of [["sessionStart", "session-start"], ["stop", "stop"]] as const) {
    const entries = hooks[event];
    if (!Array.isArray(entries)) continue;
    const whole = entries.flatMap((entry, index) => (isManaged(entry, semantic) ? [index] : []));
    drop.set(event, { whole, inner: [], managed: whole.length, otherHooks: entries.length - whole.length });
  }
  return finish(text, json, ["sessionStart", "stop"], drop, (value) => (value.version === 1 ? ["version"] : []));
}

/** Why a group-style hook config would not be edited at all, or null when it can be read member by member. */
export function hookConfigRefusal(text: string): string | null {
  const plan = planGroupStyleRemoval(text, () => null);
  return isRefusal(plan) ? plan.refused : null;
}

/** Whether any hook entry, of any event, is left in a group-style or Cursor hook config. Unreadable counts as yes. */
export function hasHookEntries(text: string): boolean {
  const json = parseObject(text);
  if (!json || findDuplicateJsonMember(text)) return true;
  if (json.hooks === undefined) return false;
  const hooks = asObject(json.hooks);
  return !hooks || Object.values(hooks).some((value) => !Array.isArray(value) || value.length > 0);
}

const CODEX_FEATURE_MARK = "# harness-kit: required for project lifecycle hooks";

export interface CodexConfigRemoval {
  /**
   * removed: the marked `hooks = true` was taken out (`after` null: the file held nothing else).
   * unmarked: `[features] hooks` is set but carries no harness-kit marker, so it is not known to be ours.
   * absent: no such setting.
   */
  state: "removed" | "unmarked" | "absent";
  after: string | null;
}

/**
 * `.codex/config.toml`: install-hooks enables `[features] hooks = true` and
 * marks the line it adds with a comment. Only that marked pair is removed.
 * The `[features]` header stays even when the table is then empty: install
 * writes the header only when the file has none, and afterwards nothing tells
 * a header it wrote from one that was there. An empty table sets nothing. The
 * one exception is a file that holds nothing else at all, which is deleted.
 */
export function planCodexConfigRemoval(text: string): CodexConfigRemoval {
  const lines = text.split("\n");
  const table = /^\s*\[.+\]\s*(?:#.*)?$/;
  const features = /^\s*\[features\]\s*(?:#.*)?$/;
  const enclosing = (index: number): number => {
    let header = index;
    while (header >= 0 && !table.test(lines[header]!)) header--;
    return header;
  };
  const mark = lines.findIndex(
    (line, index) =>
      line.trim() === CODEX_FEATURE_MARK &&
      /^\s*hooks\s*=\s*true\s*(?:#.*)?$/.test(lines[index + 1] ?? "") &&
      enclosing(index) >= 0 &&
      features.test(lines[enclosing(index)]!),
  );
  if (mark < 0) {
    let inFeatures = false;
    for (const line of lines) {
      if (table.test(line)) inFeatures = features.test(line);
      else if (inFeatures && /^\s*(?:hooks|codex_hooks)\s*=/.test(line)) return { state: "unmarked", after: text };
    }
    return { state: "absent", after: text };
  }
  lines.splice(mark, 2);
  // Nothing but the header is left: the file was install-hooks' own three lines.
  if (lines.every((line) => line.trim() === "" || features.test(line)) && lines.filter((line) => features.test(line)).length === 1)
    return { state: "removed", after: null };
  return { state: "removed", after: lines.join("\n") };
}
