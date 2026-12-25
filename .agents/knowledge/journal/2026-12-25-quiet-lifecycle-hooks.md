# Lifecycle hooks judge changes, not turns

Date: 2026-12-25 (0.10.0)

## Issue

The Stop hook ran on every turn and behaved as if every turn were a delivery. Session records from adopted repositories showed four patterns.

- **Every Stop paid for npx.** The runner called `npx --prefer-offline -y @erzhe/harness-kit@<version> hook-event`. With the package already in npm's cache, that start-up measured about 3 seconds on a development host; `node` on the same single-file CLI measured about 0.06 seconds. A turn that only answered a question waited those seconds for a verdict of "nothing changed".
- **Most blocks were the gate's own outage.** When the registry a host used did not have the pinned version yet, every Stop on a changed worktree was blocked with `npm ETARGET`. None of those blocks led to a verified delivery: the Agent's own `npx ... deliver` failed the same way.
- **A change was blocked on every turn.** After a block, the client's re-run was allowed (`loop-exit`) and the guard was cleared, so the next turn on the same change was blocked again. A conversation that moved on to questions was stopped on each reply. A session that started in a worktree holding someone else's undelivered change was blocked without having edited anything.
- **A repeated SessionStart moved the task base.** Claude Code fires SessionStart again when it resumes or compacts a session. Each one rewrote the task record to the current HEAD, so work the session had already committed fell out of the delivery scope.

## Decisions

1. **The runner starts a cached copy of its pinned CLI with `node`.** The copy lives at `${HARNESS_KIT_CACHE_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/harness-kit}/<version>/harness-kit.cjs`. `hook-event`, `install-hooks --stop` and an `upgrade` that refreshes hooks write it when the running CLI is the published single file under a `node_modules` directory (what npx and npm run). A source checkout or a local build is never cached under a release version. Without a copy, or when the copy exits non-zero, the runner uses npx as before, and that run writes the copy again. Each version needs npx at most once per machine, and an `upgrade` leaves the new version's copy in place before the refreshed runner first runs, so a registry that lags behind a release no longer reaches the hooks on that machine.
2. **A conversation that changed nothing is never blocked.** When the worktree fingerprint equals the one SessionStart recorded (same base, same committed, staged, unstaged and untracked content), the Stop is allowed with no output and recorded as `unchanged`. Like a clean worktree, it proves the hook ran and is not gate evidence. Thin mode checks the stamp first, so a change an accepted stamp still covers is recorded as `stamp`. Execute mode applies the same rule before it reruns the checks. A Stop without a SessionStart session has no baseline and is judged as before.
3. **A change is blocked once per session.** The stop guard now outlives the turn. The first Stop after a block on the same fingerprint is allowed with the "not verified" notice, whether or not the client marks it as a re-run; later Stops on that fingerprint are allowed quietly. Any further change blocks again. The lifecycle reason stays `loop-exit` and the hook state stays DEGRADED until a real delivery.
4. **An outage is the gate's problem.** With no CLI, SessionStart writes the cause to stderr and exits 0 with no stdout. A Stop on a clean worktree is allowed with the cause in the host log only. A Stop on a changed worktree is blocked once per change: the runner reduces HEAD, `git status`, the staged and unstaged diffs and the untracked files' blob ids to one id, kept in `harness-kit/hook-outage-state` in the Git admin directory. Nothing is written to the object database. A SessionStart that hits the outage records the state too, so a change the session found is not held against it.
5. **A repeated SessionStart keeps the task base.** When the session record already exists, `hook-event` does not rewrite the task record. A different session still starts its task at the current HEAD.

## Alternatives rejected

- **Decide "nothing changed" in shell and skip the CLI.** The runner would need its own content fingerprint, and two fingerprints that must agree are a standing source of wrong verdicts. With the CLI started by `node`, the exact fingerprint costs a fraction of a second.
- **Never block during an outage.** When only the hook's environment is broken (no `npx` on the host's PATH), the Agent's own shell can still run `deliver`, and one block is what tells it to. Blocking once per change keeps that and drops the repeats.
- **Detect a mid-task pause and skip the gate.** The Stop payload does not say why the turn ended. Blocking a change once bounds the cost to one extra reply.
- **Change the client config command.** Codex asks the user to trust a changed hook definition again. Only the runner and the CLI changed; `upgrade` refreshes the runner in place.

## Compatibility

0.10.0 (minor): Stop blocks less often, the lifecycle `stop.reason` gains `unchanged`, and the runner reads `HARNESS_KIT_CACHE_DIR`. No command or flag changed. The runner is a managed file, so `doctor` reports a 0.9.x runner as stale and `upgrade` rewrites it. A 0.9.x runner keeps working against its own pinned CLI; nothing has to be upgraded in step. Removing the cache directory is always safe.

## Tests

`test/cli-cache.test.ts` (what is cached, which copy the runner starts, damaged copy, `HARNESS_KIT_CMD` precedence), `test/hook-event.test.ts` (unchanged conversation, once-per-session block, edit then revert, execute mode, repeated SessionStart), `test/install-hooks.test.ts` (outage: SessionStart, clean worktree, once per change).
