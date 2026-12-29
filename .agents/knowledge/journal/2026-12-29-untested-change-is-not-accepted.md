# A change nothing tested is not accepted

Date: 2026-12-29 (0.10.1)

## Issue

A review of 0.10.0 found four places where the gate said less than it knew, or more.

- **A change whose tests fail was ACCEPTED.** Since 0.7.2 the starter manifest declares `validation.defaults.no_match: [diff_check]` so that a fresh starter is deliverable (old H4, 2026-11-25 decision 4). `diff_check` is `git diff --check`: it looks at whitespace. In a repository with no `modules[]` yet, or for a source file no module owns, that was the only check selected. Reproduced with the published 0.10.0: `init`, `sync --create-entry`, commit, break a source file so `npm test` exits 1, `deliver` prints `ACCEPTED` and exits 0.
- **A changed contract was answered with "re-run".** When a registered contract's snapshot drifts, `verify` fails and `deliver` listed `re-run: … deliver` as the next step. Re-running never clears a drift. The command that does, `accept-contract --id <id>`, was only inside the error text.
- **An unverified commit was forgotten by the next session.** A session that is blocked once and then let go (`loop-exit`) leaves its change unverified. The next session records its base at the current HEAD (0.10.0 decision 2 and 4), so that commit is outside every later scope and nothing mentions it again on this machine.
- **A test depended on a 500 ms window.** `test/install-hooks.test.ts` killed the hook runner 500 ms after starting it and expected npx's warning to be in the host log by then. On a loaded machine the runner had not reached npx yet.

## Decisions

1. **Code no module owns needs the repository's tests.** The planner applies one rule after the usual selection: when a change includes a file that maps to no module, is not a Harness path and is not a document or repository metadata, and every selected check only looks at whitespace, it adds `capabilities.test` with reason `untested`. The rule lives in the planner, so `deliver`, `run-checks`, `ci`, `plan-checks` and the execute-mode Stop judge alike.
   - "Only looks at whitespace" is decided from the command, with the parser `diffCheckWithoutBase` already uses: every segment of `run` is a `git diff … --check`.
   - Documents and metadata are a fixed list: `*.md`, `*.mdx`, `*.markdown`, `*.rst`, `*.adoc`; `LICENSE`, `NOTICE`, `CHANGELOG`, `CODEOWNERS` and the like; `.gitignore`, `.gitattributes`, `.editorconfig` and the like. A change made only of these keeps the whitespace check alone, so the starter stays deliverable for what the 0.7.2 decision was about.
   - The fallback is the `test` capability and nothing else. `init` detects it from the repository's own scripts, and the onboarding skill has the Agent confirm it. `typecheck`, `lint` or `build` are not picked as a substitute: none of them is a claim that the code works.
2. **With no check that can judge the code, deliver says what is missing.** When `test` is not declared, or cannot run automatically (`mutating`, `background`, or itself a whitespace check), the plan carries a blocking gap `no-behavior-check`: `where` lists the files, `suggestion` names `capabilities.test`, says to list the capability that runs the tests in `no_match` when it has another name, and gives the module declaration for files that have nothing to execute. It proposes no declared capability by name: in the acceptance run a first version offered `setup` (`npm install`) as a check that could judge the change. It cannot be waived, like `no-checks-selected`. `doctor` warns about such a manifest before any change is made, and `init` warns when it detects no test command.
3. **Nothing else about the plan changes.** The rule applies only when at least one check was selected and all of them are whitespace checks. A change that reaches a module's own checks, a manifest with a real check in `no_match` or `always`, a `--profile` run, a Harness-only change and a change with no check at all (`no-checks-selected`) produce byte-identical plans, so their plan fingerprints and stamps stay valid. The rule only ever adds a check or a blocking gap: nothing 0.10.0 rejected is accepted now.
4. **Existing manifests are not rewritten.** There is no upgrade migration. A repository adopted with `no_match: [diff_check]` gets the rule from the CLI it runs: after `upgrade` to 0.10.1 the manifest is byte-identical and a broken source file is `needs-work`. The starter template keeps the line and its comment now says what happens.
5. **A drifted contract's next step is the command that resolves it.** `verify` puts a structured action first: id `accept-contract-changes`, `required | agent`, with one `accept-contract --repo . --id <id>` command per drifted contract, and the reason says that re-running does not clear it and that an unintended change is undone by restoring the interface. `deliver` carries that action into its `nextActions` and prints the command in `NEXT` before the re-run line. Its `run-checks:` line also names the checks that passed, so an ACCEPTED line shows what it rests on.
6. **A new session is told once about the change the previous one left unverified. It is never blocked for it.** At the first SessionStart of a session, before the task record is rewritten, the hook reads what already exists: the task record (which session wrote it and from which base) and that session's record (the fingerprint its last Stop judged). It prints a notice only when all of these hold: the record belongs to another Agent session; that session's last Stop was `loop-exit` or a block; the change relative to that task base has exactly the same fingerprint now; no accepted stamp covers it. The notice lists the files and one command, `deliver --repo <target> --base <that base>`. Claude Code and Codex receive `systemMessage` plus `hookSpecificOutput.additionalContext`, Cursor receives `additional_context`; the exit code is 0 and the session's Stops are judged as in 0.10.0.
   - No new state: the new session then rewrites the task record, which is what makes the notice appear once.
   - Other people's commits are not blamed on that session: any commit or edit after its last Stop changes the fingerprint, and the notice is not shown.
   - A repeated SessionStart of a known session prints nothing. Neither does a continued conversation the hook never saw (`compact` / `resume` / `fork`) on a dirty worktree: its own Stop still judges that change, so a notice could not promise "not blocked".
7. **The flaky test waits for the event instead of a clock.** The fake npx prints its warning and then waits for a release file. The test waits until the warning is in the runner's stderr, checks that npx is still running at that moment (the line was streamed, not buffered), sends SIGTERM and then releases npx. What it protects is unchanged: the host log has the line while npx runs, the runner dies from the signal, and no temporary directory is left.

## Alternatives rejected

- **Change the starter to `no_match: [diff_check, test]`.** It fixes new adoptions only, and every repository adopted since 0.7.2 keeps accepting untested code. It also runs the tests for a README change.
- **A migration that rewrites `no_match` in adopted manifests.** `no_match` is hand-written policy. The migrations so far only fix a line that is exactly the generated one, and a rewritten policy line cannot be told from a deliberate choice.
- **Run `test` for every unmapped change.** That brings back what the 0.7.2 decision solved: a starter with no test command could not deliver a document change.
- **Fall back to any declared capability (`typecheck`, `lint`, `build`).** Which one says "the code works" differs per repository. Guessing would turn a build into an acceptance. The gap leaves the choice to the manifest.
- **Make `no-behavior-check` advisory.** An advisory gap still ends in ACCEPTED, which is the reported defect.
- **Block the new session for the previous one's commit.** 0.10.0 decided that a session is judged for its own change. The task set the same limit: a notice, not a block.
- **Remember unverified commits in a new state file.** It could report changes whose fingerprint no longer matches, at the price of a second record that has to agree with the task record and the stamps. The existing records answer the common case (blocked, let go, session closed). What they cannot answer is left to `harness-kit ci`: a session that was blocked, edited again and was closed before another Stop leaves no notice.
- **Raise the test's 500 ms.** A longer window still races the machine.

## Compatibility

0.10.1 (patch). No command or flag changed (the `cli-interface` snapshot is unchanged) and the manifest schema is unchanged. The JSON additions are additive: gap kind `no-behavior-check`, check reason `untested`, next-action id `accept-contract-changes`, and SessionStart stdout that was empty before. The behavior change is a check that now runs where it should have; 0.9.1 made the same kind of change as a patch.

Who is affected:

- A repository whose `no_match` (and `always`) holds only whitespace checks, for a change that touches code no module owns: `capabilities.test` now runs. If the tests fail, `deliver` and `ci` report `needs-work` where they reported ACCEPTED.
- The same repository without a usable `test` capability: such a change is `needs-work` with `no-behavior-check` until the manifest declares one. `doctor` warns in advance.
- Not affected: changes that select a module's checks, manifests with a real check in `no_match` or `always`, `--profile` runs, document-only, metadata-only and Harness-only changes. Their plans and stamps are those of 0.10.0.

A stamp written by 0.10.0 for a change the rule now applies to has a different plan fingerprint and reads as stale; the next `deliver` replaces it. Upgrading needs no manifest edit: `upgrade` moves the lock and refreshes generated files and installed hooks. To go back, set `version` in `.agents/harness.lock.json` to `0.10.0` again and run that version's `sync` (0.10.1 adds no migration, so the rest of the lock is the same); with project hooks installed, run that version's `install-hooks --stop` as well so the runner pins it. No state written by 0.10.1 has to be removed.

## Tests

`test/planner.test.ts` (fallback, inert paths, `no-behavior-check`, plans identical to 0.10.0, Harness paths), `test/delivery.test.ts` (starter with failing then passing tests, document-only change, no judging check, contract drift to ACCEPTED by following NEXT), `test/upgrade.test.ts` (0.10.0 starter upgraded without a manifest edit), `test/doctor.test.ts` (whitespace-only detection, the warning), `test/verify.test.ts` (the contract action), `test/cli.test.ts` (starter comment, Go starter plan), `test/hook-event.test.ts` (the notice per client, once, never a block; no notice after a delivery, after HEAD moved, after a clean session, for an unseen continued conversation), `test/install-hooks.test.ts` (the rewritten streaming test).
