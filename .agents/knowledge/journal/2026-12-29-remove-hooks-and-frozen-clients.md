# `install-hooks --remove`; Cursor and Codex are frozen

Date: 2026-12-29 (0.11.0)

## Problems

1. **There was no way out.** `install-hooks` writes into client configs, the Git hooks directory and, for Codex in a linked worktree, the user's `CODEX_HOME`. Nothing removed any of it. Deleting `.agents/` left the Stop hook in the client config, still blocking; the Codex dispatcher stayed in the user directory.
2. **Three clients were maintained as if all were in use.** The repositories that install the session hooks use them with Claude Code; none uses the Cursor or the Codex hooks. Keeping all three moving in step has a cost, the Codex user-level dispatcher most of all.
3. **`install-hooks` without a selector installs native Git hooks**, not the session gate the documents lead with. The help text said only "default when no selector given".

## Decisions

### 1. `install-hooks --remove`

- **It removes what harness-kit installed and nothing else.** "Its own" is decided the way install and verify decide it: `isInstalledAgentHookCommand` for session hook entries (current and earlier shapes, with or without a `HARNESS_KIT_CMD` prefix), the marker for the runner and for native Git hooks, the marker comment for `[features] hooks = true` in `.codex/config.toml`.
- **Selection mirrors install, except for the bare form.** `--remove --stop` (optionally `--agents`), `--remove --git`, and `--remove` alone for both. Install's bare form means Git hooks only; someone who wants out means everything, and a bare `--remove` that left the session gate in place would repeat problem 1.
- **`--remove --agents` without `--stop` is a usage error** (after review). `--agents` narrows `--stop`; without `--stop` the bare form applied and `--remove --agents claude` also removed the native Git hooks. It now removes nothing and says to add `--stop`. Install with `--agents` and no `--stop` is unchanged.
- **Client configs are edited as text, not re-serialized** (src/json-splice.ts). install-hooks itself rewrites these files with `JSON.stringify`; removal must not, because the promise is that other people's entries, keys and formatting stay byte for byte, also in a file somebody formatted by hand. A container that held only harness-kit's entries goes with them; a file with nothing else left is deleted, and so is the directory if that empties it. A file that is not a JSON object with a `hooks` object is never edited: an error when it mentions the runner, left alone otherwise.
- **Two members with one name anywhere in a config refuse the whole file** (corrected after review, before release). `JSON.parse` keeps the last of them. The first version decided "nothing else is in this file" from the parsed value and only then reached the duplicate check of the text editor, which looks at the levels it walks: with a second `hooks`, or a second `Stop`, somebody's hook in the other member was deleted with the file and the run reported success. The check now runs on the whole text before anything is decided, for project configs and the user-level `hooks.json` alike. A duplicate far from the hooks (inside `permissions`) refuses the file too: what the file means then depends on the reader, and that is no basis for editing it. Whether such a file mentions the runner is read from its text, with `\/` taken as `/`; the same reading decides whether the runner is still called before it is deleted.
- **The Codex feature flag stays while somebody needs it.** harness-kit's marked `hooks = true` is removed only when no hook of anyone is left in `.codex/hooks.json`; otherwise their hooks would silently stop running. The report says why it stayed.
- **The runner is removed last**, and only when it carries the marker and neither a client config (including `.claude/settings.local.json`, which install never writes but a person may) nor a Codex registration of this worktree refers to it.
- **Native Git hooks**: only the marked `pre-commit` / `pre-push` in the repository's own hooks directory, the only place install writes them. A directory shared by several worktrees takes the same `--allow-shared-git-hooks` that installing takes. So does a hooks directory that is a link to a place outside the repository's Git directory (after review): other repositories may link to the same place, which the worktree list cannot show. The test is where the real path is, so a link into the working tree (`.git/hooks -> ../.githooks`) counts as well. This applies to removing only; what install does there is unchanged.
- **Codex user-level dispatcher: not touched without `--allow-user-dispatcher`.**
  - Registrations live in each worktree's Git admin directory. `CODEX_HOME` holds no list of them. So "is this the last registered repository" cannot be answered: other worktrees of the same repository can be found (through the common Git directory), worktrees of other repositories cannot.
  - Default: remove this worktree's registration and write nothing to `CODEX_HOME`. That is enough to switch harness-kit off here, because the dispatcher does nothing for a worktree without a registration. The report names what is left in the user directory and the command that removes it.
  - With `--allow-user-dispatcher`, the confirmation install already requires for writing there: keep the dispatcher while another worktree of this repository holds a registration file (and list them; a file that cannot be read counts, and `git worktree prune` is what clears one whose worktree is gone); otherwise remove the program and the two exact groups from the user-level `hooks.json`, and say that worktrees of other repositories could not be seen.
  - The program stays when `hooks.json` still has an entry that names it without being exactly install's (somebody edited it): removing the program under a live entry would make Codex call a missing file in every repository.
  - `CODEX_HOME` is never created. A layout install never writes to (a symlinked `hooks.json`) is not inspected and not changed: reported as kept by default, a failure when removal was asked for with the flag.
  - Not done: a registry in `CODEX_HOME`. It would make "last one" answerable, but it changes what install writes for a client that is now frozen (below).
- **Exit code**: 0 when everything of harness-kit's that was selected is gone or was never there; 1 when something of its own could not be removed (a refused shared hooks directory, an unreadable config that names the runner, a file that changed while it was being removed). Things kept because they are somebody else's are not failures.
- **Text output only.** install-hooks has no `--json`, and `--remove` does not add one; the commands with `--json` are still the twelve of SPEC-v0.md §7.1.
- **The default of install is unchanged.** No selector still installs native Git hooks. The help text now says so.

### 2. Cursor and Codex are frozen

- **Frozen means**: no code path is removed, behavior does not change, the default of `--agents` is still all three. Breakage and security problems are fixed; no new feature is built for them. `install-hooks --remove` works for all three.
- **Said once**: `src/agent-support.ts`. The install-hooks help text and the line install prints for a frozen client are built from it; README.md and SPEC-v0.md repeat it as a table that `test/agent-support.test.ts` compares with the source.
- **A known Cursor gap is recorded and not fixed**: Cursor fires its session-start hook asynchronously, so an Agent can change files before the hook has recorded the initial state; those changes then count as found, and a later Stop does not block on them. Inferred from Cursor's documentation and this repository's code, not measured.

## Verification

- For each client: a config with only harness-kit's entries (deleted, the repository equal to its state before install), one mixed with other entries (the file byte-identical to what it was before install), one never installed (same inode and mtime). Hand-formatted files, earlier entry shapes and an entry inside somebody else's group.
- Runner, native Git hooks (own and foreign), a hooks directory shared with a linked worktree, the Codex user dispatcher in a temporary `CODEX_HOME` (another worktree still registered; the last one), idempotence, verify / deliver / ci after removal, upgrade not reinstalling.
- The check for "its own" was loosened once to see the tests for other people's entries fail.
- No test and no manual run touches a real `~/.codex`, `~/.claude` or `~/.cursor`: the test sandbox replaces `HOME` and drops a host's `CODEX_HOME`.

## Limits

- A `.codex/config.toml` whose `hooks` setting install changed in place (it was `false`, or the older `codex_hooks`) carries no marker, so `--remove` cannot tell and leaves it.
- The `[features]` header stays in `.codex/config.toml` when anything else is in the file, even if install wrote it: afterwards a header install appended and an empty table that was there before look the same, and the rule is to keep what is not known to be harness-kit's. An empty table sets nothing.
- A native Git hook is harness-kit's when it carries the marker, as for `install-hooks --force`. Lines somebody added to such a hook go with it.
- Removing the user dispatcher with `--allow-user-dispatcher` switches the Codex hooks off for registered worktrees of other repositories without being able to name them.
- State in the Git admin directory (task record, delivery stamps, lifecycle evidence) and the CLI cache are not hooks and are not removed; README.md "完全退出" says how.
