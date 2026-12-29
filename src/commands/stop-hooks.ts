import { chmodSync, existsSync } from "node:fs";
import { join } from "node:path";
import pkg from "../../package.json";
import { frozenAgentNotice } from "../agent-support";
import { cacheRunningCli } from "../cli-cache";
import {
  commitCodexLinkedInstall,
  isLinkedGitWorktree,
  prepareCodexLinkedInstall,
  type CodexLinkedInstallPlan,
  type CodexLinkedInstallTestHooks,
} from "../codex-linked-hooks";
import { gitRoot } from "../git";
import { repoHarnessInvocation } from "../harness-cli";
import { inspectManagedFiles, writeManagedFiles, type ManagedFileInspection } from "../managed-files";
import { err, info, ok, warn } from "../util";

export type AgentTool = "claude" | "cursor" | "codex";
export const ALL_AGENTS: AgentTool[] = ["claude", "cursor", "codex"];

export const AGENT_HOOK_RUNNER_REL = ".agents/hooks/harness-agent-hook.sh";
const SCRIPT_REL = AGENT_HOOK_RUNNER_REL;
export const AGENT_HOOK_RUNNER_MARK = "harness-kit-managed-hook (agent-lifecycle)";
const SCRIPT_MARK = AGENT_HOOK_RUNNER_MARK;

// The client config cannot know the lock version, so it points at the pinned
// command in AGENTS.md instead of naming a bare `harness-kit` that is not on PATH.
const HOOK_FAILURE_MESSAGE = "harness-kit hook runner is missing or failed; run the pinned deliver command from AGENTS.md manually";
// Written by 0.7.1 and earlier. Still recognized as managed so install-hooks
// replaces it in place instead of adding a second Harness entry.
const LEGACY_HOOK_FAILURE_MESSAGES = [
  "harness-kit hook runner is missing or failed; run harness-kit run-checks and harness-kit verify manually",
];

// The client config reads the hook input once and hands the runner a copy, so
// the fallback sees the client's re-run marker however the runner failed
// (missing file, or a crash after it read stdin): it blocks a turn only once,
// and the re-run it lets through says the change is not verified, as the
// runner's own exits do. Cursor bounds its own loop with loop_limit.
const STOP_RERUN_GUARD = `grep -Eq '"stop_hook_active"[[:space:]]*:[[:space:]]*true'`;
const STOP_BLOCK_TAIL = "If it cannot run here, stop again and say the change is not verified; this blocks a turn only once.";
const STOP_ALLOW_NOTICE =
  "harness-kit hook runner is missing or failed; Stop allowed WITHOUT a delivery check, so the change is not verified; " +
  "run the pinned deliver command from AGENTS.md";
const READ_INPUT = `INPUT="$(cat)"; `;
const PASS_INPUT = `printf '%s' "$INPUT" | `;

// buffered: 0.8.2+. guarded (0.8.1) re-read stdin after the runner, which a
// runner that already read it leaves empty; unconditional (0.8.0 and earlier)
// blocked every time. Both stay managed so install-hooks / upgrade replace them.
type StopFallbackShape = "buffered" | "guarded" | "unconditional";

function hookCommand(
  agent: AgentTool,
  event: "session-start" | "stop",
  message = HOOK_FAILURE_MESSAGE,
  shape: StopFallbackShape = "buffered",
): string {
  const run = `bash "$(git rev-parse --show-toplevel)/${SCRIPT_REL}" ${agent} ${event}`;
  if (event !== "stop") return `${run} || { echo '${message}' >&2; exit 2; }`;
  if (agent === "cursor") return `${run} || printf '%s\\n' '{"followup_message":"${message}"}'`;
  const reason = shape === "buffered" ? `${message}. ${STOP_BLOCK_TAIL}` : message;
  const block = `printf '%s\\n' '{"decision":"block","reason":"${reason}"}'`;
  if (shape === "unconditional") return `${run} || ${block}`;
  if (shape === "guarded") return `${run} || ${STOP_RERUN_GUARD} || ${block}`;
  const notice =
    agent === "claude" ? `printf '%s\\n' '{"systemMessage":"${STOP_ALLOW_NOTICE}"}'` : `echo '${STOP_ALLOW_NOTICE}' >&2`;
  return `${READ_INPUT}${PASS_INPUT}${run} || { ${PASS_INPUT}${STOP_RERUN_GUARD} && ${notice}; } || ${block}`;
}

// This prefix is only a compatibility affordance for project-local development.
// Treat it as a path/command-word declaration, never as general shell syntax.
const SAFE_LOCAL_CLI_VALUE = String.raw`(?:"[-A-Za-z0-9_./:@%+,=]+"|'[-A-Za-z0-9_./:@%+,=]+'|[-A-Za-z0-9_./:@%+,=]+)`;
const LOCAL_CLI_OVERRIDE = new RegExp(
  String.raw`^(?:(?:env[ \t]+)?HARNESS_KIT_CMD=${SAFE_LOCAL_CLI_VALUE}[ \t]+)`,
);

/** Recognize only the command shape emitted by this installer. The optional
 * HARNESS_KIT_CMD assignment is a supported local-development override; the
 * runner invocation and client-specific failure fallback remain exact. */
export function isInstalledAgentHookCommand(
  command: string,
  agent: AgentTool,
  event: "session-start" | "stop",
): boolean {
  const trimmed = command.trim();
  const current = hookCommand(agent, event);
  if (trimmed === current) return true;
  // The buffered Stop command starts by reading stdin, so a local override sits
  // where the runner starts; up front it would never reach the runner.
  const buffered = event === "stop" && agent !== "cursor";
  const head = READ_INPUT + PASS_INPUT;
  if (buffered && trimmed.startsWith(head)) {
    const override = trimmed.slice(head.length).match(LOCAL_CLI_OVERRIDE);
    return !!override && head + trimmed.slice(head.length + override[0].length) === current;
  }
  let candidate = trimmed;
  const override = candidate.match(LOCAL_CLI_OVERRIDE);
  if (override) candidate = candidate.slice(override[0].length).trim();
  if (!buffered && candidate === current) return true;
  return [HOOK_FAILURE_MESSAGE, ...LEGACY_HOOK_FAILURE_MESSAGES].some((message) =>
    (["guarded", "unconditional"] as const).some((shape) => candidate === hookCommand(agent, event, message, shape)),
  );
}

export function installedAgentHookRunnerScript(): string {
  return `#!/bin/sh
# ${SCRIPT_MARK}
# Written by harness-kit install-hooks; upgrade refreshes it in place. Do not edit:
# doctor expects these exact bytes.
AGENT="$1"
EVENT="$2"
ROOT=""
# Why the CLI could not judge the change; shown to the Agent, not only to the host log.
CAUSE=""
# Clients always pipe the hook input; a manual probe from a terminal gets {}.
if [ -t 0 ]; then PAYLOAD="{}"; else PAYLOAD="$(cat)"; fi

# Text placed inside a JSON string: no control characters, escaped \\ and ".
json_text() {
  printf '%s' "$1" | tr '\\n\\r\\t' '   ' | tr -d '\\000-\\037' | sed 's/\\\\/\\\\\\\\/g; s/"/\\\\"/g'
}

# The client re-runs Stop after a block with stop_hook_active (Claude Code,
# Codex) or a loop_count (Cursor); the host's own JSON, so a text match is enough.
stop_continuing() {
  printf '%s' "$PAYLOAD" | grep -Eq '"stop_hook_active"[[:space:]]*:[[:space:]]*true' && return 0
  printf '%s' "$PAYLOAD" | grep -Eq '"loop_count"[[:space:]]*:[[:space:]]*[1-9]'
}

worktree_clean() {
  [ -n "$ROOT" ] || return 1
  changes=$(git -C "$ROOT" status --porcelain --untracked-files=all 2>/dev/null) || return 1
  [ -z "$changes" ]
}

# The session this hook input belongs to, as a file-safe key; fails when the
# input names none. The host's own JSON, so a text match is enough.
session_key() {
  sid=$(printf '%s' "$PAYLOAD" | sed -n 's/.*"session_id"[[:space:]]*:[[:space:]]*"\\([^"\\\\]*\\)".*/\\1/p' | head -n 1)
  [ -n "$sid" ] || sid=$(printf '%s' "$PAYLOAD" | sed -n 's/.*"conversation_id"[[:space:]]*:[[:space:]]*"\\([^"\\\\]*\\)".*/\\1/p' | head -n 1)
  [ -n "$sid" ] || return 1
  printf '%s:%s' "$AGENT" "$sid" | git hash-object --stdin 2>/dev/null
}

# Where this session's outage record lives, in the Git admin directory. One per
# session: another session's SessionStart or Stop never answers for this one.
outage_marker() {
  [ -n "$ROOT" ] || return 1
  key=$(session_key) || return 1
  [ -n "$key" ] || return 1
  admin=$(git -C "$ROOT" rev-parse --absolute-git-dir 2>/dev/null) || return 1
  printf '%s/harness-kit/outage/%s\\n' "$admin" "$key"
}

# Untracked paths git can hash: readable regular files. A nested repository or
# a dangling link would end git hash-object --stdin-paths before the files
# listed after it.
hashable() {
  [ -f "$1" ] && [ -r "$1" ]
}

# HEAD, the changed paths, and the content behind them (staged, unstaged, and
# untracked files as blob ids), reduced to one id. Nothing is written to Git.
# Untracked entries that cannot be hashed are listed by name, first, so the
# id does not depend on how two output streams interleave.
worktree_state() {
  untracked=$(git -C "$ROOT" -c core.quotePath=false ls-files --others --exclude-standard 2>/dev/null)
  {
    git -C "$ROOT" rev-parse HEAD 2>/dev/null
    git -C "$ROOT" status --porcelain --untracked-files=all 2>/dev/null
    git -C "$ROOT" diff --cached --no-ext-diff --binary 2>/dev/null
    git -C "$ROOT" diff --no-ext-diff --binary 2>/dev/null
    [ -z "$untracked" ] || (
      cd "$ROOT" || exit 0
      printf '%s\\n' "$untracked" | while IFS= read -r path; do hashable "$path" || printf 'unhashed %s\\n' "$path"; done
      printf '%s\\n' "$untracked" | while IFS= read -r path; do ! hashable "$path" || printf '%s\\n' "$path"; done | git hash-object --stdin-paths 2>/dev/null
    )
  } | git hash-object --stdin 2>/dev/null
}

write_outage() {
  mkdir -p "\${1%/*}" 2>/dev/null && printf '%s\\n' "$2" >"$1" 2>/dev/null
  return 0
}

# A conversation that begins now, by the client's own word (startup, clear). A
# compacted, resumed or forked one, or an input that does not say, may already
# hold changes of its own.
session_begins() {
  printf '%s' "$PAYLOAD" | grep -Eq '"source"[[:space:]]*:[[:space:]]*"(startup|clear)"'
}

allow_quietly() {
  echo "$1" >&2
  [ "$AGENT" = "cursor" ] && printf '{}\\n'
  exit 0
}

allow_with_notice() {
  echo "$1" >&2
  if [ "$AGENT" = "cursor" ]; then
    printf '{}\\n'
  elif [ "$AGENT" = "claude" ]; then
    printf '{"systemMessage":"%s"}\\n' "$(json_text "$1")"
  fi
  exit 0
}

# Without the CLI (registry or npx unreachable) the gate cannot judge the
# change. That is the gate's outage, not the Agent's. SessionStart never fails
# for it. A Stop is silent only when the worktree is exactly what this session
# recorded: the state its SessionStart found, or one it already reported. A new
# change is blocked once, so the Agent can run deliver from its own shell, and
# passes with a notice the next time. Whenever it is unclear whose change it is
# (no session id, no record of how the session began), the answer is one notice
# or one block, never silence.
infrastructure_failure() {
  message="harness-kit hook infrastructure failed\${CAUSE:+ ($CAUSE)}; run npx -y @erzhe/harness-kit@${pkg.version} deliver manually"
  marker=$(outage_marker) || marker=""
  state=""
  [ -z "$marker" ] || state=$(worktree_state)
  [ -n "$state" ] || marker=""
  if [ "$EVENT" != "stop" ]; then
    if [ -n "$marker" ] && [ ! -e "$marker" ] && session_begins; then write_outage "$marker" "$state"; fi
    echo "$message" >&2
    exit 0
  fi
  recorded=""
  [ -z "$marker" ] || recorded=$(cat "$marker" 2>/dev/null)
  if [ -n "$marker" ] && [ "$recorded" = "$state" ]; then
    allow_quietly "$message. Stop allowed WITHOUT a delivery check: the worktree is as this session last recorded it."
  fi
  unverified="$message. Stop allowed WITHOUT a delivery check; say in your reply that the change is not verified."
  if worktree_clean; then
    # Nothing uncommitted, but commits this session made cannot be seen from here.
    [ -z "$marker" ] || write_outage "$marker" "$state"
    allow_with_notice "$message. Stop allowed WITHOUT a delivery check: the worktree is clean, so only commits made in this session can be unverified; say so in your reply if it made any."
  fi
  if [ -n "$marker" ]; then
    if [ "$recorded" = "$state pending" ] || stop_continuing; then
      write_outage "$marker" "$state"
      allow_with_notice "$unverified"
    fi
    write_outage "$marker" "$state pending"
  elif stop_continuing; then
    # No session to remember by: the client's re-run marker bounds the loop.
    allow_with_notice "$unverified"
  fi
  message="$message. If it cannot run here, stop again and say the change is not verified; this outage blocks a change only once."
  if [ "$AGENT" = "cursor" ]; then
    printf '{"followup_message":"%s"}\\n' "$(json_text "$message")"
  else
    printf '{"decision":"block","reason":"%s"}\\n' "$(json_text "$message")"
  fi
  exit 0
}

# A host can start hooks without the login shell's PATH: Cursor opened from the
# macOS Dock or Finder, or a Remote-SSH server started by a non-interactive
# shell, has no nvm, Volta, fnm, asdf, mise or Homebrew entry, so npx is
# "command not found". Only then, look in those locations; an npx already on
# PATH always wins.
find_npx() {
  command -v npx >/dev/null 2>&1 && return 0
  nvm_dir="\${NVM_DIR:-$HOME/.nvm}"
  if [ -s "$nvm_dir/nvm.sh" ]; then
    # nvm.sh switches to the user's default version when it is sourced.
    . "$nvm_dir/nvm.sh" >/dev/null 2>&1
    command -v npx >/dev/null 2>&1 && return 0
  fi
  newest=$(ls -1 "$nvm_dir/versions/node" 2>/dev/null | sed -n 's/^v\\([0-9][0-9.]*\\)$/\\1/p' | sort -t. -k1,1n -k2,2n -k3,3n | tail -n 1)
  for dir in \${newest:+"$nvm_dir/versions/node/v$newest/bin"} "$HOME/.volta/bin" \\
    "$HOME/.local/share/fnm/aliases/default/bin" "$HOME/Library/Application Support/fnm/aliases/default/bin" \\
    "$HOME/.asdf/shims" "$HOME/.local/share/mise/shims" /opt/homebrew/bin /usr/local/bin; do
    if [ -x "$dir/npx" ]; then
      PATH="$dir:$PATH"
      export PATH
      return 0
    fi
  done
  return 1
}

# npm ends its output with where its log is and Node with its own version, so
# the last line rarely says what failed. Prefer npm's error code with its first
# description, then the first JavaScript Error line, then the last line that is
# none of those endings.
failure_detail() {
  npm_code=$(sed -n -E 's/^npm (error|ERR!) code ([^ ]+).*$/\\2/p' "$1" | head -n 1)
  if [ -n "$npm_code" ]; then
    npm_text=$(sed -n -E '/^npm (error|ERR!) (code|syscall|errno|path|dest|A complete log)( |$)/d; s/^npm (error|ERR!) +//p' "$1" | grep -v -E '^[[:space:]]*$|^/' | head -n 1)
    printf 'npm %s%s\\n' "$npm_code" "\${npm_text:+: $npm_text}"
    return 0
  fi
  js_error=$(grep -E '^[A-Za-z]*(Error|Exception)( \\[[A-Za-z0-9_]+\\])?:' "$1" | head -n 1)
  if [ -n "$js_error" ]; then
    printf '%s\\n' "$js_error"
    return 0
  fi
  grep -v -E '^[[:space:]]*$|A complete log of this run|^Node\\.js v[0-9]|^npm (error|ERR!)[[:space:]]*(/.*)?$' "$1" | tail -n 1 | sed 's/^[[:space:]]*//'
}

ROOT="$(git rev-parse --show-toplevel 2>/dev/null)" || { CAUSE="not inside a Git work tree"; infrastructure_failure; }
cd "$ROOT" || { CAUSE="cannot enter $ROOT"; infrastructure_failure; }
[ -f .agents/manifest.yaml ] || { CAUSE=".agents/manifest.yaml is missing"; infrastructure_failure; }

if [ -n "\${HARNESS_KIT_CMD:-}" ]; then
  output=$(printf '%s' "$PAYLOAD" | \$HARNESS_KIT_CMD hook-event --repo "$ROOT" --agent "$AGENT" --event "$EVENT")
  code=$?
  [ "$code" -eq 0 ] || CAUSE="HARNESS_KIT_CMD exited $code"
else
  find_npx
  have_npx=$?
  code=""
  # The pinned CLI, cached by an earlier run of this exact version: no npm
  # start-up and no registry round trip on every turn. A missing or damaged
  # copy falls back to npx, whose run writes the copy again.
  # Absolute directories only: a relative one would mean a different place
  # here than where the CLI wrote the copy.
  cache_root="\${XDG_CACHE_HOME:-}"
  case "$cache_root" in /*) ;; *) cache_root="$HOME/.cache" ;; esac
  cache_dir="\${HARNESS_KIT_CACHE_DIR:-}"
  case "$cache_dir" in /*) ;; *) cache_dir="$cache_root/harness-kit" ;; esac
  cached="$cache_dir/${pkg.version}/harness-kit.cjs"
  if [ -s "$cached" ] && command -v node >/dev/null 2>&1; then
    output=$(printf '%s' "$PAYLOAD" | node "$cached" hook-event --repo "$ROOT" --agent "$AGENT" --event "$EVENT")
    code=$?
    [ "$code" -eq 0 ] || code=""
  fi
  if [ -z "$code" ]; then
    [ "$have_npx" -eq 0 ] || {
      CAUSE="npx is not on this hook's PATH and was not found under nvm, Volta, fnm, asdf, mise or Homebrew; the host started the hook without your shell environment"
      infrastructure_failure
    }
    # Resolve the pinned package outside the target repository. npm otherwise
    # mistakes a same-named source checkout for the requested published package.
    # The pinned version never changes, so a cached copy needs no registry round trip.
    # npx's stderr reaches the host as it is written, so a host that kills a slow
    # hook still logs what npm said; a private copy names the cause.
    tmp_dir=$(mktemp -d "\${TMPDIR:-/tmp}/harness-kit-hook.XXXXXX" 2>/dev/null) || tmp_dir=""
    if [ -n "$tmp_dir" ]; then
      trap 'rm -f "$tmp_dir/stderr" "$tmp_dir/status"; rmdir "$tmp_dir" 2>/dev/null' EXIT
      trap 'exit 129' HUP
      trap 'exit 130' INT
      trap 'exit 143' TERM
      output=$( { { cd "\${TMPDIR:-/tmp}" && printf '%s' "$PAYLOAD" | npx --prefer-offline -y @erzhe/harness-kit@${pkg.version} hook-event --repo "$ROOT" --agent "$AGENT" --event "$EVENT" 2>&1 1>&4 4>&-; echo "$?" >"$tmp_dir/status"; } | tee "$tmp_dir/stderr" >&2 4>&-; } 4>&1 )
      code=$(cat "$tmp_dir/status" 2>/dev/null)
      [ -n "$code" ] || code=1
      detail=$(failure_detail "$tmp_dir/stderr" | cut -c1-300)
    else
      output=$(cd "\${TMPDIR:-/tmp}" && printf '%s' "$PAYLOAD" | npx --prefer-offline -y @erzhe/harness-kit@${pkg.version} hook-event --repo "$ROOT" --agent "$AGENT" --event "$EVENT")
      code=$?
      detail=""
    fi
    [ "$code" -eq 0 ] || CAUSE="npx exited $code\${detail:+: $detail}"
  fi
fi
[ "$code" -eq 0 ] || infrastructure_failure
[ -n "$output" ] && printf '%s\\n' "$output"
exit 0
`;
}

function readJson(raw: string | null): Record<string, unknown> | null {
  if (raw == null) return {};
  try {
    const value = JSON.parse(raw);
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** A hook entry of a Claude Code / Codex group that this installer wrote, current or legacy shape. */
export function isManagedHook(hook: unknown, agent: "claude" | "codex", event: "session-start" | "stop"): boolean {
  return (hook as { type?: unknown })?.type === "command" &&
    typeof (hook as { command?: unknown })?.command === "string" &&
    isInstalledAgentHookCommand((hook as { command: string }).command, agent, event);
}

function withoutManagedGroupHooks(
  groups: unknown[],
  agent: "claude" | "codex",
  event: "session-start" | "stop",
): unknown[] {
  const result: unknown[] = [];
  for (const group of groups) {
    if (!group || typeof group !== "object" || Array.isArray(group)) {
      result.push(group);
      continue;
    }
    const hooks = (group as { hooks?: unknown }).hooks;
    if (!Array.isArray(hooks) || !hooks.some((hook) => isManagedHook(hook, agent, event))) {
      result.push(group);
      continue;
    }
    const remaining = hooks.filter((hook) => !isManagedHook(hook, agent, event));
    if (remaining.length) result.push({ ...(group as Record<string, unknown>), hooks: remaining });
  }
  return result;
}

function renderGroupStyle(
  current: string | null,
  rel: string,
  tool: "claude" | "codex",
  installManaged = true,
): string {
  const json = readJson(current);
  if (json == null) {
    throw new Error(`${tool}: ${rel} exists but is not valid JSON`);
  }
  if (json.hooks !== undefined && (!json.hooks || typeof json.hooks !== "object" || Array.isArray(json.hooks)))
    throw new Error(`${tool}: ${rel} hooks must be an object; refusing to replace an unknown existing shape`);
  const hooks = (json.hooks as Record<string, unknown> | undefined) ?? {};
  for (const [event, semanticEvent, command] of [
    ["SessionStart", "session-start", hookCommand(tool, "session-start")],
    ["Stop", "stop", hookCommand(tool, "stop")],
  ] as const) {
    if (hooks[event] !== undefined && !Array.isArray(hooks[event]))
      throw new Error(`${tool}: ${rel} hooks.${event} must be an array; refusing to replace an unknown existing shape`);
    const existing = Array.isArray(hooks[event]) ? (hooks[event] as unknown[]) : [];
    const foreign = withoutManagedGroupHooks(existing, tool, semanticEvent);
    hooks[event] = installManaged
      ? [...foreign, { hooks: [{ type: "command", command, timeout: 600 }] }]
      : foreign;
  }
  json.hooks = hooks;
  return JSON.stringify(json, null, 2) + "\n";
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
}

/**
 * A client config with Harness's own hook entries removed: the part a Harness
 * refresh (install-hooks or upgrade) must leave untouched. null when the bytes
 * cannot be parsed; "(missing)" when the file does not exist.
 */
export function foreignAgentHookConfig(rel: string, content: string | null, agent: AgentTool): string | null {
  if (content === null) return "(missing)";
  if (rel.endsWith(".toml")) return content;
  const json = readJson(content);
  if (json == null) return null;
  const hooks = json.hooks;
  if (hooks !== undefined && (!hooks || typeof hooks !== "object" || Array.isArray(hooks))) return null;
  const foreign: Record<string, unknown> = { ...((hooks as Record<string, unknown> | undefined) ?? {}) };
  if (agent === "cursor") {
    for (const [event, semantic] of [["sessionStart", "session-start"], ["stop", "stop"]] as const)
      if (Array.isArray(foreign[event])) foreign[event] = (foreign[event] as unknown[]).filter((hook) => !cursorHasOurs(hook, semantic));
  } else {
    for (const [event, semantic] of [["SessionStart", "session-start"], ["Stop", "stop"]] as const)
      if (Array.isArray(foreign[event])) foreign[event] = withoutManagedGroupHooks(foreign[event] as unknown[], agent, semantic);
  }
  return canonicalJson({ ...json, hooks: foreign });
}

/** A Cursor hook entry that this installer wrote, current or legacy shape. */
export function cursorHasOurs(hook: unknown, event: "session-start" | "stop"): boolean {
  return typeof (hook as { command?: unknown })?.command === "string" &&
    isInstalledAgentHookCommand((hook as { command: string }).command, "cursor", event);
}

function renderCursor(current: string | null): string {
  const rel = ".cursor/hooks.json";
  const json = readJson(current);
  if (json == null) {
    throw new Error(`cursor: ${rel} exists but is not valid JSON`);
  }
  if (json.version == null) json.version = 1;
  if (json.hooks !== undefined && (!json.hooks || typeof json.hooks !== "object" || Array.isArray(json.hooks)))
    throw new Error(`cursor: ${rel} hooks must be an object; refusing to replace an unknown existing shape`);
  const hooks = (json.hooks as Record<string, unknown> | undefined) ?? {};
  if (hooks.sessionStart !== undefined && !Array.isArray(hooks.sessionStart))
    throw new Error(`cursor: ${rel} hooks.sessionStart must be an array; refusing to replace an unknown existing shape`);
  if (hooks.stop !== undefined && !Array.isArray(hooks.stop))
    throw new Error(`cursor: ${rel} hooks.stop must be an array; refusing to replace an unknown existing shape`);
  const sessionStart = Array.isArray(hooks.sessionStart) ? (hooks.sessionStart as unknown[]) : [];
  const stop = Array.isArray(hooks.stop) ? (hooks.stop as unknown[]) : [];
  hooks.sessionStart = [
    ...sessionStart.filter((hook) => !cursorHasOurs(hook, "session-start")),
    { command: hookCommand("cursor", "session-start"), timeout: 600 },
  ];
  hooks.stop = [
    ...stop.filter((hook) => !cursorHasOurs(hook, "stop")),
    { command: hookCommand("cursor", "stop"), timeout: 600, loop_limit: 8 },
  ];
  json.hooks = hooks;
  return JSON.stringify(json, null, 2) + "\n";
}

function renderCodexConfig(current: string | null): string {
  const raw = current ?? "";
  const lines = raw ? raw.replace(/\n$/, "").split("\n") : [];
  let featuresStart = -1;
  let featuresEnd = lines.length;
  for (let index = 0; index < lines.length; index++) {
    if (/^\s*\[features\]\s*(?:#.*)?$/.test(lines[index]!)) {
      featuresStart = index;
      continue;
    }
    if (featuresStart >= 0 && /^\s*\[.+\]\s*(?:#.*)?$/.test(lines[index]!)) {
      featuresEnd = index;
      break;
    }
  }

  if (featuresStart < 0) {
    if (lines.length && lines.at(-1) !== "") lines.push("");
    lines.push("[features]", "# harness-kit: required for project lifecycle hooks", "hooks = true");
  } else {
    const featureKeys: number[] = [];
    for (let index = featuresStart + 1; index < featuresEnd; index++) {
      if (/^\s*(?:hooks|codex_hooks)\s*=/.test(lines[index]!)) featureKeys.push(index);
    }
    if (featureKeys.length) {
      const first = featureKeys[0]!;
      const indent = lines[first]!.match(/^\s*/)?.[0] ?? "";
      lines[first] = `${indent}hooks = true`;
      for (const duplicate of featureKeys.slice(1).reverse()) lines.splice(duplicate, 1);
    } else {
      lines.splice(featuresStart + 1, 0, "# harness-kit: required for project lifecycle hooks", "hooks = true");
    }
  }
  return lines.join("\n") + "\n";
}

function currentByPath(inspections: readonly ManagedFileInspection[]): Map<string, string | null> {
  return new Map(inspections.map((inspection) => [inspection.relativePath, inspection.currentContent]));
}

function assertRenderedSourcesUnchanged(
  renderedFrom: readonly ManagedFileInspection[],
  transactionPreflight: readonly ManagedFileInspection[],
): void {
  const before = new Map(renderedFrom.map((inspection) => [inspection.relativePath, inspection]));
  if (before.size !== transactionPreflight.length)
    throw new Error("Agent hook target set changed after render");
  for (const current of transactionPreflight) {
    const previous = before.get(current.relativePath);
    if (
      !previous ||
      previous.absolutePath !== current.absolutePath ||
      previous.kind !== current.kind ||
      previous.currentContent !== current.currentContent ||
      previous.linkTarget !== current.linkTarget
    ) {
      throw new Error(`Agent hook source changed after render: ${current.relativePath}`);
    }
  }
}

/**
 * Runner plus each selected client's project config, rendered from current
 * bytes. Shared by install-hooks and upgrade's in-place refresh. Throws on a
 * foreign runner or an unknown config shape; never writes.
 */
export function renderAgentHookTargets(
  current: ReadonlyMap<string, string | null>,
  agents: readonly AgentTool[],
  linkedCodex: boolean,
): Array<readonly [string, string]> {
  assertRunnerReplaceable(current.get(SCRIPT_REL) ?? null, false);
  const targets: Array<readonly [string, string]> = [[SCRIPT_REL, installedAgentHookRunnerScript()]];
  if (agents.includes("claude"))
    targets.push([".claude/settings.json", renderGroupStyle(current.get(".claude/settings.json") ?? null, ".claude/settings.json", "claude")]);
  if (agents.includes("cursor")) targets.push([".cursor/hooks.json", renderCursor(current.get(".cursor/hooks.json") ?? null)]);
  if (agents.includes("codex")) {
    targets.push([".codex/config.toml", renderCodexConfig(current.get(".codex/config.toml") ?? null)]);
    targets.push([
      ".codex/hooks.json",
      renderGroupStyle(current.get(".codex/hooks.json") ?? null, ".codex/hooks.json", "codex", !linkedCodex),
    ]);
  }
  return targets;
}

/** The exact install-hooks call for these clients, including the linked-worktree Codex flag. */
export function installHooksCommand(repo: string, agents: readonly AgentTool[], cli = repoHarnessInvocation(repo)): string {
  const dispatcher = agents.includes("codex") && isLinkedGitWorktree(repo) ? " --allow-user-dispatcher" : "";
  return `${cli} install-hooks --repo . --stop --agents ${agents.join(",")}${dispatcher}`;
}

export function hookTargetPaths(agents: readonly AgentTool[]): string[] {
  const targets = [SCRIPT_REL];
  if (agents.includes("claude")) targets.push(".claude/settings.json");
  if (agents.includes("cursor")) targets.push(".cursor/hooks.json");
  if (agents.includes("codex")) targets.push(".codex/config.toml", ".codex/hooks.json");
  return targets;
}

function assertRunnerReplaceable(current: string | null, _force: boolean): void {
  if (current !== null && !current.includes(SCRIPT_MARK)) {
    throw new Error(`${SCRIPT_REL} exists and is not harness-kit-managed; --force never replaces foreign hooks`);
  }
}

export interface StopHookInstallTestHooks extends CodexLinkedInstallTestHooks {
  /** Deterministic seam for reproducing a concurrent edit after render. */
  beforeTransaction?: () => void;
}

export interface StopHookInstallOptions {
  force?: boolean;
  allowUserDispatcher?: boolean;
  testHooks?: StopHookInstallTestHooks;
}

export function installStopHooks(
  repo: string,
  agents: AgentTool[],
  opts: StopHookInstallOptions = {},
): number {
  const testHooks = opts.testHooks ?? {};
  if (!agents.length || agents.some((agent) => !ALL_AGENTS.includes(agent))) {
    err(`invalid --agents value; supported: ${ALL_AGENTS.join(",")}`);
    return 1;
  }
  try {
    repo = gitRoot(repo);
  } catch (error) {
    err(`agent hooks require a Git worktree: ${(error as Error).message}`);
    return 1;
  }
  if (!existsSync(join(repo, ".agents", "manifest.yaml"))) {
    err("agent hooks require .agents/manifest.yaml — onboard the repository first");
    return 1;
  }
  const linkedCodex = agents.includes("codex") && isLinkedGitWorktree(repo);
  if (linkedCodex && !opts.allowUserDispatcher) {
    err(
      "codex project hooks are not a reliable single lifecycle path in linked worktrees; " +
        `no Agent hook files changed. Retry with \`${repoHarnessInvocation(repo)} install-hooks --repo . --stop --agents codex --allow-user-dispatcher\``,
    );
    return 1;
  }
  let linkedPlan: CodexLinkedInstallPlan | null = null;
  if (linkedCodex) {
    try {
      linkedPlan = prepareCodexLinkedInstall(repo, installedAgentHookRunnerScript());
    } catch (error) {
      err(`codex linked-worktree dispatcher not installed: ${(error as Error).message} — no Agent hook files changed`);
      return 1;
    }
  }
  const rels = hookTargetPaths(agents);
  let inspections: ManagedFileInspection[];
  try {
    inspections = inspectManagedFiles(repo, rels.map((rel) => [rel, ""] as const));
  } catch (error) {
    err(`agent hooks not installed: ${(error as Error).message}`);
    return 1;
  }
  const current = currentByPath(inspections);
  let targets: Array<readonly [string, string]>;
  try {
    targets = renderAgentHookTargets(current, agents, linkedCodex);
  } catch (error) {
    err((error as Error).message + " — no Agent hook files changed");
    return 1;
  }

  try {
    testHooks.beforeTransaction?.();
    writeManagedFiles(repo, targets, {
      authorize: (transactionPreflight) => assertRenderedSourcesUnchanged(inspections, transactionPreflight),
    });
    chmodSync(join(repo, SCRIPT_REL), 0o755);
  } catch (error) {
    err(`agent hooks not installed: ${(error as Error).message}`);
    return 1;
  }

  if (linkedPlan) {
    try {
      commitCodexLinkedInstall(linkedPlan, {
        beforeUserTransaction: testHooks.beforeUserTransaction,
        beforeRegistrationTransaction: testHooks.beforeRegistrationTransaction,
      });
    } catch (error) {
      err(
        `codex linked-worktree dispatcher not activated: ${(error as Error).message}; ` +
          "project files may be present, but no new registration was activated; any prior registration remains fail-closed — rerun install-hooks",
      );
      return 1;
    }
  }

  // The runner pins this version: leave it a copy to start with `node` instead of npx.
  cacheRunningCli();

  ok(`${(current.get(SCRIPT_REL) ?? null) === null ? "installed" : "updated"} agent hook runner -> ${SCRIPT_REL}`);
  if (agents.includes("claude")) ok("claude: installed SessionStart + Stop hooks -> .claude/settings.json");
  if (agents.includes("cursor")) ok("cursor: installed sessionStart + stop hooks -> .cursor/hooks.json");
  if (agents.includes("codex")) {
    ok("codex: enabled project hooks -> .codex/config.toml");
    if (linkedPlan) {
      ok("codex: removed project Harness hooks so the user dispatcher is the only lifecycle path -> .codex/hooks.json");
      ok(`codex: installed linked-worktree dispatcher source -> ${join(linkedPlan.codexHome, "harness-kit", "codex-linked-dispatch-v1.cjs")}`);
      ok(`codex: registered this worktree -> ${join(linkedPlan.gitDir, "harness-kit", "codex-linked-dispatch-v1.json")}`);
    } else {
      ok("codex: installed SessionStart + Stop hooks -> .codex/hooks.json");
    }
  }

  // Says so and changes nothing else: a frozen client installs and exits exactly as before.
  const frozen = frozenAgentNotice(agents);
  if (frozen) warn(frozen);

  if (agents.includes("codex")) {
    warn(
      linkedPlan?.requiresRuntimeRefresh
        ? "codex: Orca mirrors this user Hook source into new terminals; start a fresh Orca Agent session, then review `/hooks` once"
        : linkedPlan
        ? "codex: run `/hooks` once to review and trust the Harness user dispatcher before it can run"
        : "codex: run `/hooks` to review and trust the new project hooks before they can run",
    );
  }
  info(
    "\nSessionStart records the exact task base. By default (thin) a Stop requires an accepted deliver stamp for the current change; " +
      "a Stop that finds the worktree exactly as its SessionStart did is not blocked, and the same change is blocked once per session. " +
      "HARNESS_KIT_STOP_MODE=execute makes Stop rerun run-checks + verify itself. Every Stop is recorded as lifecycle evidence.",
  );
  info(
    `Prove it: in a fresh Agent session, deliver a change and finish the turn, then \`${repoHarnessInvocation(repo)} evidence --repo . --json\` ` +
      "must show hookActive: true. No lifecycle record means that client surface did not execute project hooks.",
  );
  info(
    `Runner is pinned to @erzhe/harness-kit@${pkg.version}: it starts the copy cached under ${"${XDG_CACHE_HOME:-~/.cache}"}/harness-kit ` +
      "(HARNESS_KIT_CACHE_DIR to move it) and falls back to npx; override with HARNESS_KIT_CMD for local development.",
  );
  if (agents.includes("claude"))
    warn(
      "claude: whether Claude Code runs these hooks in the session that installed them depends on the client. If it does, " +
        `its next Stop needs an accepted deliver for the whole worktree change: run \`${repoHarnessInvocation(repo)} deliver --repo .\` ` +
        "before ending this turn. A session whose SessionStart ran under the previous runner is rebound on that Stop when only " +
        "Harness's own hook entries changed, so it can still prove hookActive; a session without SessionStart, or with third-party " +
        "hook edits, proves it in a fresh session. Install hooks last during onboarding.",
    );
  return 0;
}
