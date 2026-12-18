# Lifecycle runner finds Node outside the login PATH and names why the CLI did not run

Date: 2026-12-18 (0.9.2)

## Issue

In Cursor, a Stop on an undelivered change answered `harness-kit hook infrastructure failed; run npx -y @erzhe/harness-kit@0.9.1 deliver manually`. The repository and the CLI were fine. The runner itself could not find `npx`.

- A host can start hooks without the login shell's environment. Cursor opened from the macOS Dock or Finder gets launchd's PATH (`/usr/bin:/bin:/usr/sbin:/sbin`). A Remote-SSH server started by a non-interactive shell gets no nvm either: Debian's default `.bashrc` returns before nvm loads when the shell is not interactive.
- nvm, Volta, fnm, asdf, mise and Apple-silicon Homebrew all install `npx` outside those directories. So `npx` was "command not found" (exit 127), and the runner reported its generic infrastructure failure.
- The real cause only went to stderr, which Cursor keeps in its hook log. The Agent and the user saw a message that did not say what failed.

Reproduced on a downstream repository copy (0.9.1 runner, one changed file, Cursor's Stop payload):

- With the login PATH, the runner blocks with the normal "run deliver" message.
- With `env -i HOME=$HOME PATH=/usr/bin:/bin:/usr/sbin:/sbin`, the runner prints `npx: command not found` to stderr and blocks with the infrastructure-failed message.

A sibling hook installer in the same organization had already met this. Its loader starts with "Cursor GUI launches with minimal PATH (no nvm/brew)" and sources nvm and adds Homebrew before calling node.

## Decisions

1. **The runner looks for `npx` only when PATH has none.**
   - An `npx` already on PATH always wins, so a terminal-started client behaves exactly as before.
   - Otherwise the runner sources `${NVM_DIR:-$HOME/.nvm}/nvm.sh`, which switches to the user's default version. Then it tries, in order: the highest installed nvm version, `~/.volta/bin`, fnm's default alias (Linux and macOS locations), `~/.asdf/shims`, `~/.local/share/mise/shims`, `/opt/homebrew/bin`, `/usr/local/bin`. The first directory with an executable `npx` goes to the front of PATH.
   - nvm versions are compared numerically (`sort -t. -k1,1n …`): BSD sort on older macOS has no `-V`, and a lexical order puts `v9` above `v20`.
   - Sourcing nvm.sh runs the user's own script as the user, as the user's shell does. Its output is discarded.
   - Not done: reading the user's shell rc files, or caching a found path. rc files can prompt, print, or be slow. A cache would keep a removed Node.
2. **An infrastructure failure names its cause.**
   - The message becomes `harness-kit hook infrastructure failed (<cause>); run … deliver manually`. Without a cause the text is unchanged.
   - Causes: not inside a Git work tree, `.agents/manifest.yaml` missing, `npx` not found (with the locations searched and the reason), `npx exited <code>: <last stderr line>`, `HARNESS_KIT_CMD exited <code>`.
   - npx's stderr is captured in a temp file under `${TMPDIR:-/tmp}`, then still written to the host's stderr. Only its last non-empty line, cut to 300 characters, goes into the message. If `mktemp` fails the runner falls back to the old uncaptured call.
   - The text goes through `json_text` (control characters dropped, `\` and `"` escaped) before it is placed in the client's JSON. Before this, the runner's messages were constant and needed no escaping.
3. **Nothing else about the Stop protocol changes.** A clean worktree is still allowed, a dirty one is blocked once, and the client's re-run (`stop_hook_active` / Cursor `loop_count`) is allowed with "not verified".

## Version

0.9.2 (patch). The runner is a managed file, so its bytes change with the version. Doctor reports 0.9.1 runners as pinned to an older version, and `upgrade` refreshes them in place. No command, flag, JSON field or manifest field changed.

## Verification

- Unit tests (`test/install-hooks.test.ts`) run the runner with a PATH holding only the tools it uses and a temporary HOME:
  - The highest nvm version is chosen numerically.
  - The version nvm.sh selects wins over the highest installed one.
  - An `npx` on PATH wins over every fallback.
  - The npx exit code and last stderr line (with quotes and a backslash) reach the Agent as valid JSON and still reach stderr.
  - With no Node anywhere, the message names the cause. This case is skipped on a machine with a system `npx` in `/opt/homebrew/bin` or `/usr/local/bin`.
  - Three of the four tests fail on the 0.9.1 runner. The PATH-wins test passes on both and guards the unchanged path.
- The same downstream copy with the new runner under the minimal PATH finds nvm's Node, runs `hook-event`, and blocks with the normal "run deliver" message.

## Open

The report also said that a manual `npx -y @erzhe/harness-kit@0.9.1 deliver` in Cursor ended as "Aborted". That is Cursor's agent terminal, not the hook. It is not reproduced here and not changed by this entry.
