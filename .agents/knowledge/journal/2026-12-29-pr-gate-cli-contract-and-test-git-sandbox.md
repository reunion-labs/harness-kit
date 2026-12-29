# A pull request gate, a contract for what pipelines call, and tests that own their git environment

Date: 2026-12-29 (0.11.0; CLI behavior unchanged by this entry)

## Problems

1. **Tests ran only when a tag was pushed.** `publish.yml` was the only workflow, so a pull request could merge without typecheck, tests or the repository's own gate ever running on it.
2. **Nothing held the interface downstream pipelines call.** A pipeline reads the version from `.agents/harness.lock.json` and runs `ci` (and `plan-checks`, `--version`) of that version directly. The merge request that upgrades the lock is judged by the new version, so a changed argument, exit code or report field breaks exactly that merge request. The existing tests covered behavior, not "what a pipeline relies on".
3. **The `cli-interface` snapshot came from a list kept by hand.** `scripts/cli-interface-snapshot.mjs` named 19 commands and captured each one's `--help`. The options of those commands were covered through the help text. A command missing from the list was not: the hidden `hook-event`, which every installed hook runner calls, had no section. Help also does not show which options are required.
4. **Tests read the host's git setup.** Four tests write into `.git/hooks` or `.git/info` right after `git init` and failed on a host whose template directory is empty (`init.templateDir` pointing at an empty directory). Every `git init`, commit and CLI subprocess in the suite also read the host's global and system config.

## Decisions

1. **`.github/workflows/ci.yml` on pull requests and pushes to main.** `pnpm install --frozen-lockfile`, typecheck, test, build, then `node dist/harness-kit.cjs ci`: the build of the change judges the change.
   - Node.js 18 (the `engines.node` minimum) and 24 (what `publish.yml` publishes with). `test/workflows.test.ts` reads both numbers from their sources, so the matrix cannot fall behind.
   - `permissions: contents: read`, no secret. A new run for the same pull request cancels the older one; pushes to main are grouped by commit and never cancelled.
   - `fetch-depth: 0`, as `examples/ci/github-actions.yml` asks of downstream repositories.
   - The file is declared in `validation.ci_configs`, so verify fails if its `ci` call is removed.
   - The suite runs twice per job when the change selects the `test` check (once as its own step, once inside `ci`). Kept: the step shows the test result on its own, and `ci` runs tests only when the change maps to them.
2. **`src/cli.ts` is split into "build the program" and "parse and run".** `src/program.ts` exports `buildProgram()`; `src/cli.ts` calls `buildProgram().parseAsync()`. The bundled CLI is unchanged: `--version`, `--help`, every command's `--help` and every usage error were compared byte for byte (stdout, stderr, exit code) before and after.
3. **The `cli-interface` snapshot is generated from the commander definitions.** `src/cli-surface.ts` walks the program: one section per command in definition order, hidden ones marked `(hidden)`, each with its help at 80 columns followed by a `Definition:` block (aliases, arguments, every option with `required` / `hidden` / raw default / choices / env / custom parser).
   - The help text of the 20 sections the old snapshot had is unchanged; the new baseline adds `hook-event (hidden)` and the `Definition:` blocks, and its sections follow the definition order instead of the old list's.
   - The contract's command stays `node scripts/cli-interface-snapshot.mjs`; the script now only prints `renderCliSurface(buildProgram())`.
   - `test/cli-surface.test.ts` compares the same text with the baseline and, on a difference, prints the first differing line and the `accept-contract --id cli-interface` command. It also checks that the manifest's snapshot command prints this text, and that the sections are exactly the commands commander holds.
   - The version is not in the snapshot, and the width is fixed, so a release or a terminal cannot change it.
4. **`test/downstream-contract.test.ts` pins what pipelines call.**
   - The `ci` invocations come from `examples/ci/` (both templates' command lines, the option their comments say to append, the fallback in the README) and the options the README documents. A template that starts calling the CLI differently fails the test until the new call is covered.
   - `ci`: 0 passed, 1 the change failed, 2 not judged (no base, and a malformed command line); the `ai-harness/ci-report/v1` fields and their types. Fields may be added; a removed, renamed or retyped field fails.
   - `plan-checks`: its options and defaults; 0 when a plan was computed (gaps included), 1 when none could be or the command line is malformed; the `ai-harness/plan-checks/v1` fields.
   - `--version`: stdout is exactly the package version.
   - No CI template in this repository calls `plan-checks` or `--version`. For those the test follows SPEC-v0.md's command table, the demo-run playbook, and the equality check `publish.yml` makes on `--version`.
5. **Tests own their git environment (`test/git-sandbox.ts`).** Every test file imports it first. On import it rewrites `process.env`, which the test's own git calls, the code under test and every subprocess inherit:
   - `HOME` and `XDG_CONFIG_HOME` are empty sandbox directories. git reads `$XDG_CONFIG_HOME/git/ignore` and `git/attributes` without any config pointing at them, so replacing the config files alone is not enough.
   - `GIT_CONFIG_NOSYSTEM=1`, `GIT_ATTR_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL` = an empty sandbox file, `GIT_TEMPLATE_DIR` = a sandbox template with empty `hooks/` and `info/` (the two directories the four tests need) and nothing else.
   - Every other `GIT_*` variable is removed (`GIT_DIR`, `GIT_INDEX_FILE`, `GIT_CONFIG_COUNT`, `GIT_AUTHOR_*`, ...), as git's own test suite does: they are set, for example, while a git hook runs the tests. `GIT_EXEC_PATH` stays; it says where git's programs are.
   - No identity and no `init.defaultBranch` are provided: the tests already pass both where they matter, and the sandbox adds nothing a test could come to depend on.
   - A side effect import in each file rather than a `--import` flag in the `test` script: a single file run by hand, or by the `manifest-schema` contract check, is isolated too. `test/git-sandbox.test.ts` fails when a test file does not import it first.
   - The proof is a hostile host in a child test runner: a template and a global `core.hooksPath` whose hooks always fail, forced signing with a failing gpg, a global ignore of every file, an odd `init.defaultBranch`, `user.useConfigOnly`, in the system config, both global config locations and the environment, plus the `GIT_DIR` / `GIT_INDEX_FILE` of some other repository. The control shows plain git breaks there; `test/git.test.ts`, `test/install-hooks.test.ts` and the tests that had depended on the host pass unchanged.

## Verification

- Each guard was broken once and seen to fail: an option removed from `ci`, the exit code for errors and for usage errors changed, the report schema renamed, a report field dropped, `plan-checks`' default base, exit code and a field changed, `--version` given a prefix, a template calling `ci` with another option, `hook-event` no longer hidden, a `hook-event` option no longer required, the snapshot script dropping the hidden section, the sandbox not applied, one test file without the import, and in the workflow: the test step removed, a shallow checkout, a write permission, the minimum Node.js dropped from the matrix, the `ci` call removed (the workflow test and verify both fail).
- The workflow's commands, run in order on a fresh full clone holding the change as one commit on top of main, with a pull request's `GITHUB_*` variables set: frozen install, typecheck, `pnpm test` (470 tests, 447 before), build, `node dist/harness-kit.cjs ci` (base from `GITHUB_BASE_REF`, merge-base found, `test` and `typecheck` selected and passed, verify passed, exit 0). On Node.js 22, and again on 18 without the final `ci` step (the bundled CLI's `verify` and `doctor` ran there).
- The new test files also pass on Node.js 20 and 24.

## Not verified

- The workflow has not run on GitHub.
- The whole suite was not run on Node.js 24 locally (only the new test files were); `publish.yml` has been running the earlier suite on 24.
- A push to main (base from the event's `before`) was not run end to end; `test/ci.test.ts` covers how that base is read.

## Limits of the sandbox

- It does not set a locale. Tests that match git's own messages still assume English output.
- It provides no `safe.directory`. If the checkout belongs to another user than the one running the tests, git calls inside the checkout itself are refused, where a host's global config may have allowed them.
- `verify` matches a declared CI config as text, so a comment or a step name that reads like the `ci` call satisfies it. `test/workflows.test.ts` checks that in `ci.yml` only the command itself does.
