# A change nothing tested is not accepted

Date: 2026-12-29 (0.10.1)

## Issue

A review of 0.10.0 found four places where the gate said less than it knew, or more. Three are fixed here; the third one below is left open, and what was tried for it is recorded further down.

- **A change whose tests fail was ACCEPTED.** Since 0.7.2 the starter manifest declares `validation.defaults.no_match: [diff_check]` so that a fresh starter is deliverable (old H4, 2026-11-25 decision 4). `diff_check` is `git diff --check`: it looks at whitespace. In a repository with no `modules[]` yet, or for a source file no module owns, that was the only check selected. Reproduced with the published 0.10.0: `init`, `sync --create-entry`, commit, break a source file so `npm test` exits 1, `deliver` prints `ACCEPTED` and exits 0.
- **A changed contract was answered with "re-run".** When a registered contract's snapshot drifts, `verify` fails and `deliver` listed `re-run: … deliver` as the next step. Re-running never clears a drift. The command that does, `accept-contract --id <id>`, was only inside the error text.
- **An unverified commit was forgotten by the next session.** A session that is blocked once and then let go (`loop-exit`) leaves its change unverified. The next session records its base at the current HEAD (0.10.0 decision 2 and 4), so that commit is outside every later scope and nothing mentions it again on this machine.
- **A test depended on a 500 ms window.** `test/install-hooks.test.ts` killed the hook runner 500 ms after starting it and expected npx's warning to be in the host log by then. On a loaded machine the runner had not reached npx yet.

## Decisions

1. **Code no module owns needs the repository's tests.** The planner applies one rule after the usual selection: when a change includes a file that maps to no module, is not a Harness path and is not a document or repository metadata, and every selected check only looks at whitespace, it adds `capabilities.test` with reason `untested`. The rule lives in the planner, so `deliver`, `run-checks`, `ci`, `plan-checks` and the execute-mode Stop judge alike.
   - "Only looks at whitespace" is decided from the command, with the parser `diffCheckWithoutBase` already uses: every segment of `run` is a `git diff … --check`.
   - Documents and metadata are a fixed list: `*.md`, `*.mdx`, `*.markdown`, `*.rst`, `*.adoc`; `LICENSE`, `NOTICE`, `CHANGELOG`, `CODEOWNERS` and the like; `.gitignore`, `.gitattributes`, `.editorconfig` and the like. A change made only of these keeps the whitespace check alone, so the starter stays deliverable for what the 0.7.2 decision was about.
   - The fallback is the `test` capability and nothing else. `init` detects it from the repository's own scripts, and the onboarding skill has the Agent confirm it. `typecheck`, `lint` or `build` are not picked as a substitute: none of them is a claim that the code works.
2. **With no test to run, only code is refused, and an acceptance without a test says so.** When `test` is not declared, or cannot run automatically (`mutating`, `background`, or itself a whitespace check), what happens depends on what the unowned files are.
   - **The change includes code:** the plan carries a blocking gap `no-behavior-check`. `where` lists the code files, `suggestion` names `capabilities.test`, says to list the capability that runs the tests in `no_match` when it has another name, and gives the module declaration for files that have nothing to execute. It proposes no declared capability by name: in the acceptance run a first version offered `setup` (`npm install`) as a check that could judge the change. It cannot be waived, like `no-checks-selected`.
   - **Plain text, data and configuration only:** the change is accepted on the whitespace check, as in 0.10.0, and the plan carries the same gap kind as an advisory that says only whitespace was checked and no test ran. `deliver` prints it as a `WARN` line next to the verdict. The first version of this rule refused these changes too; an independent review showed that a repository without a test command could no longer deliver a `.prettierrc`, a `docs/usage.txt` or a `.vscode/settings.json`, which 0.10.0 accepted and which no test command could have judged anyway.
   - **What is not code is a fixed list:** `*.txt`; the data and configuration formats `*.json`, `*.jsonc`, `*.json5`, `*.yaml`, `*.yml`, `*.toml`, `*.ini`, `*.cfg`, `*.conf`, `*.properties`, `*.xml`, `*.csv`, `*.tsv`, `*.lock`; dotfile configuration (`.*rc`, `.*ignore`, `.env`, `.env.*`, `.*-version`, `.tool-versions`); common image formats and PDF.
   - **A file neither list names counts as code** (`Makefile`, `Dockerfile`, a script without an extension, a language the list does not know; `CMakeLists.txt` is a build script and counts as code too). The reason: refusing a file that was not code costs one declaration in the manifest, while accepting code nothing tested is the defect this record is about.
   - With a `test` capability none of this applies: every unowned change that is not a document runs the tests, as decision 1 says.
   - `doctor` warns about a manifest with no test to fall back to before any change is made, and `init` warns when it detects no test command.
3. **Nothing else about the plan changes.** The rule applies only when at least one check was selected and all of them are whitespace checks. A change that reaches a module's own checks, a manifest with a real check in `no_match` or `always`, a `--profile` run, a Harness-only change and a change with no check at all (`no-checks-selected`) produce byte-identical plans, so their plan fingerprints and stamps stay valid. The rule only ever adds a check or a gap: nothing 0.10.0 rejected is accepted now.
4. **Existing manifests are not rewritten.** There is no upgrade migration. A repository adopted with `no_match: [diff_check]` gets the rule from the CLI it runs: after `upgrade` to 0.10.1 the manifest is byte-identical and a broken source file is `needs-work`. The starter template keeps the line and its comment now says what happens.
5. **A drifted contract's next step is the command that resolves it.** `verify` puts a structured action first: id `accept-contract-changes`, `required | agent`, with one `accept-contract --repo . --id <id>` command per drifted contract, and the reason says that re-running does not clear it and that an unintended change is undone by restoring the interface. `deliver` carries that action into its `nextActions` and prints the command in `NEXT` before the re-run line. Its `run-checks:` line also names the checks that passed, so an ACCEPTED line shows what it rests on.
6. **The flaky test waits for the event instead of a clock.** The fake npx prints its warning and then waits for a release file. The test waits until the warning is in the runner's stderr, checks that npx is still running at that moment (the line was streamed, not buffered), sends SIGTERM and then releases npx. What it protects is unchanged: the host log has the line while npx runs, the runner dies from the signal, and no temporary directory is left.

## Alternatives rejected

- **Change the starter to `no_match: [diff_check, test]`.** It fixes new adoptions only, and every repository adopted since 0.7.2 keeps accepting untested code. It also runs the tests for a README change.
- **A migration that rewrites `no_match` in adopted manifests.** `no_match` is hand-written policy. The migrations so far only fix a line that is exactly the generated one, and a rewritten policy line cannot be told from a deliberate choice.
- **Run `test` for every unmapped change.** That brings back what the 0.7.2 decision solved: a starter with no test command could not deliver a document change.
- **Fall back to any declared capability (`typecheck`, `lint`, `build`).** Which one says "the code works" differs per repository. Guessing would turn a build into an acceptance. The gap leaves the choice to the manifest.
- **Make `no-behavior-check` advisory for code.** An advisory gap still ends in ACCEPTED, which is the reported defect.
- **Refuse everything that is not a document when there is no test.** This was the first version (see decision 2). It turned the missing test command into a block on changes that have nothing to test.
- **List the code instead of the non-code.** A list of source extensions is never complete, and every language it misses is accepted untested. A list of data formats that is incomplete only refuses a file it should not, and says how to declare it.
- **A manifest key for "paths that need no test".** A module that owns such paths and declares its checks already says that; a second way to say it is one more thing to keep in step.
- **Raise the test's 500 ms.** A longer window still races the machine.

## Tried and withdrawn: a notice at the next session's start

For the unverified commit the next session forgets, a notice was built on this branch and taken out again before the release (the hook source and its tests are byte-identical to 0.10.0).

What was tried: at the first SessionStart of a session, before the task record is rewritten, read the records that already exist: which session wrote the task record and from which base, and the fingerprint that session's last Stop judged. When that Stop was `loop-exit` or a block, the change relative to that base still had exactly that fingerprint and no accepted stamp covered it, print one notice with the files and a `deliver --repo <target> --base <that base>` command. Never a block, and no new state file.

Why it was not kept. An independent review ran two ordinary sequences against it:

- **It reported a colleague's commit.** The fingerprint covers everything between the task base and the worktree. A commit that is fast-forwarded in during the session, before its last Stop, is part of it. The session is blocked once for it and let go, as in 0.10.0, and the next session was then told that the previous one had left that colleague's file unverified. The records can tell whether the change moved after the last Stop. They cannot tell who made it.
- **It stayed silent on the documented path.** `task-start`, which the generated `AGENTS.md` recommends before editing, rewrites the task record without the session's identity, so there was nothing to read and no notice.

Telling a session's own edits from commits that arrived means recording what the session itself changed, which is new state. The condition for building the notice was that it needs no new state file and never reports other people's commits. It met the first and failed the second, and fixing the second breaks the first. Blocking the new session instead was never an option: 0.10.0 decided that a session is judged for its own change.

Left open: a commit a session was let go with is not mentioned again on that machine. `harness-kit ci` on the merge request still judges it.

## Compatibility

0.10.1 (patch). No command or flag changed (the `cli-interface` snapshot is unchanged) and the manifest schema is unchanged. The JSON additions are additive: gap kind `no-behavior-check`, check reason `untested` and next-action id `accept-contract-changes`. The lifecycle hooks behave as in 0.10.0. The behavior change is a check that now runs where it should have; 0.9.1 made the same kind of change as a patch.

Who is affected:

- A repository whose `no_match` (and `always`) holds only whitespace checks, for a change that touches code no module owns: `capabilities.test` now runs. If the tests fail, `deliver` and `ci` report `needs-work` where they reported ACCEPTED.
- The same repository without a usable `test` capability: a change that includes code is `needs-work` with `no-behavior-check` until the manifest declares one (`doctor` warns in advance). A change made only of plain text, data or configuration is accepted as before; its plan carries one more advisory, so a stamp 0.10.0 wrote for it reads as stale once.
- Not affected: changes that select a module's checks, manifests with a real check in `no_match` or `always`, `--profile` runs, document-only, metadata-only and Harness-only changes. Their plans and stamps are those of 0.10.0.

A stamp written by 0.10.0 for a change the rule now applies to has a different plan fingerprint and reads as stale; the next `deliver` replaces it. Upgrading needs no manifest edit: `upgrade` moves the lock and refreshes generated files and installed hooks. To go back, set `version` in `.agents/harness.lock.json` to `0.10.0` again and run that version's `sync` (0.10.1 adds no migration, so the rest of the lock is the same); with project hooks installed, run that version's `install-hooks --stop` as well so the runner pins it. No state written by 0.10.1 has to be removed.

## Tests

`test/planner.test.ts` (fallback, inert paths, `no-behavior-check` for code and for text or configuration, plans identical to 0.10.0, Harness paths), `test/delivery.test.ts` (starter with failing then passing tests, document-only change, no judging check, configuration and plain text without a test command, contract drift to ACCEPTED by following NEXT), `test/upgrade.test.ts` (0.10.0 starter upgraded without a manifest edit), `test/doctor.test.ts` (whitespace-only detection, the warning), `test/verify.test.ts` (the contract action), `test/cli.test.ts` (starter comment, Go starter plan), `test/install-hooks.test.ts` (the rewritten streaming test).
