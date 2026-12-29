# A stale review is advisory; `--json` gets one result vocabulary

Date: 2026-12-29 (not released yet; the version is decided with the next change)

## Problems

1. **The gate was blocking on its own bookkeeping.** A recorded context review goes stale as soon as the knowledge document or a bound source changes by one byte, and a stale review failed `verify`, so `deliver` returned needs-work and `ci` failed. In use, about half of all needs-work results were stale reviews, and most of those had no other cause; real problems such as failing tests or type errors were about one in ten. The change under review was fine in those cases. What was behind was the record.
2. **`--json` was not a protocol, and exit codes could not be compared across commands.**
   - `guard()` wrote one text line to stderr and exited 1 when a command threw, with or without `--json`: nothing on stdout to parse. Several commands also returned early with a text line on stdout (`task-start`, `evidence`, `deliver` when the scope could not be resolved).
   - The same situation has different exit codes in different commands. A repository that is not adopted is 1 in `verify`, 2 in `ci`, 3 in `deliver`. A caller could tell neither from the exit code nor from stdout what had happened.

## Decisions

### 1. Stale reviews are reported, not judged

| `code` | Before | Now |
| --- | --- | --- |
| `content-changed`: the knowledge or module card changed after its review | fails | advisory |
| `sources-changed`: a bound source changed after the review | fails | advisory |
| `review-missing`: an `authority` was declared and never reviewed | fails | fails |
| `source-missing`: a bound source does not exist | fails | fails |
| `authority-changed`: the `authority` changed after the review | fails | fails |
| `orphan-review`: a reviewed knowledge item lost its `binds` / `authority` | fails | fails |
| unreadable review state | error | error |
| `legacy-baseline-changed`, `retired-review` | advisory | advisory |

- **Why these two and not the rest.** A stale review means a review existed and the record has fallen behind. The three that still fail mean the review does not hold at all: nobody ever reviewed it, it points at a file that is not there, or the direction it was reviewed in has changed. `orphan-review` was not part of the request; it stays as it was, for the same reason.
- **Advisory still means visible.**
  - `verify` prints the issue as a WARN that ends with `advisory: the recorded review is out of date; this does not change the result`, followed by the command that clears it. `doctor` prints the same and stays healthy.
  - `deliver` returns `accepted` and stamps as usual; the issues are listed in a block of their own and in the new `staleContext` field. `ci` passes and lists them in `warnings`.
  - In `--json` the issue is still in `context` with the same `code`; `severity` is `advisory`.
  - The next action keeps its id, `record-context-reviews`, and its command; its priority is `recommended` instead of `required`. When a report has both a blocking review issue and a stale one, it lists the action twice, once per priority. `record-context-review` itself is unchanged; recording the review removes the warning.
- **Inheritance is kept for stale reviews.** `deliver` and `ci` still tell a stale review that was already on the task base (`inheritedContext`, a maintenance action, "keep it out of this task's diff") from one the change caused (`staleContext`, "re-review now if the change altered what the document says"). Neither fails; the advice differs.
- **The execute-mode Stop hook follows `verify`**: a stale review no longer blocks a Stop.
- **`prepare-adoption` still names stale reviews** in its preconditions. A review recorded after the audit changes landing evidence and makes the receipt stale, whether the review was required or not, so the note now says "if you are going to re-review it, do it before preparing".
- **No switch to turn blocking back on, and no manifest schema change.** Neither was asked for. A switch would mean two behaviors to keep working, test and document; if a hard rule for stale reviews is wanted again, that is a decision to bring back here, not a per-repository setting.

### 2. One JSON document on stdout, with a uniform `result`

- **`result` is added to every `--json` document** (`ai-harness/result/v1`): `command`, `version`, `ok`, `outcome`, `exitCode`, `summary`.
- **`outcome` is one table for all commands**: `passed`, `failed` (judged, did not pass), `not-adopted`, `usage-error`, `error` (could not judge or finish). A caller compares `outcome`, not exit codes.
- **No exit code changed, and no report lost or renamed a field.** `result.exitCode` is the code the process exits with. SPEC-v0.md §7.1 records every command's codes as they are.
- **Where it is done.** `run()` in src/program.ts replaces `guard()` for the 12 commands with `--json`. In JSON mode `runJsonCommand` (src/command-result.ts) holds back the command's stdout, then writes exactly one document: the command's own report with `result` appended, or an `ai-harness/error-report/v1` when the command threw or printed only text. Text for people goes to stderr. Commands were not rewritten to return objects; the wrapper catches every path, including ones added later.
- **How `outcome` is decided**, in order: exit code 0 is `passed`; a `UsageError` is `usage-error`; no Harness target covering the directory is `not-adopted`, a directory inside a target is `usage-error`; then the command's own report decides between `failed` and `error` (for example `ci` status `error`, a `diff-unavailable` gap, a `plan-checks` error that is not `manifest-invalid`).
- **`UsageError`** (src/util.ts) marks validation of the command line itself: a missing selector, an empty `--reason`, a `--verdict` that is neither pass nor fail, a `--path` / `--module` that selects nothing reviewable. Same message, same exit code; only the class differs.
- **Usage errors commander reports** (unknown option, missing value, missing required option, unknown command): when the command line contains `--json`, stdout gets an error report with outcome `usage-error`. stderr and the exit code are what they were. `--help` and `--version` print text even with `--json`.
- **Reports inside reports have no `result`**: `ci.verify`, `ci.runChecks`, `deliver.runChecks` are produced in process, not printed by a command.

## Verification

- The build before and the build after were run over the same 69 scenarios (every `--json` command: passing, failing, not adopted, not a git repository, inside a target, malformed command line). Exit codes are identical in all 69; no field of a report that existed is missing or has another type; 47 reports gained `result` (5 of them also `staleContext`); 22 paths that printed no JSON now print an error report.
- Without `--json`, help, usage errors and their exit codes are byte-identical (92 invocations), and the `cli-interface` snapshot did not change.
- Each change was undone once to see its tests fail: the two codes made blocking again; `run()` replaced by `guard()` for one command; the usage-error report removed.

## Limits

- `failed` and `error` are coarse for the commands that do something rather than judge (`prepare-adoption`, `record-adoption-audit`, `record-context-review`, `task-start`): what they throw is `error` unless it is a listed usage error or an invalid manifest.
- `run-checks --waive` with a missing reason or scope is reported in its `errors` and counts as `failed`, not `usage-error`.
- An unknown `--profile` is a blocking gap (`unknown-profile`), so it is `failed`.
