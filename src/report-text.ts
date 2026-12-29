/**
 * Texts a command writes into its report and src/command-result.ts reads back
 * to tell "could not judge" (outcome `error`) from "judged, did not pass"
 * (`failed`). Both sides use these constants, so the wording cannot change on
 * one side only; test/json-result.test.ts runs each case end to end.
 */

/** verify: an exception no check accounted for. First message of the report. */
export const UNEXPECTED_VERIFY_FAILURE = "unexpected verification failure";
/** run-checks `errors`: the validation state in the Git admin directory could not be read or written. */
export const EVIDENCE_STATE_UNAVAILABLE = "evidence state unavailable";
/** run-checks `errors`: `--session` is not a session token. */
export const VALIDATION_SESSION_INVALID = "validation session invalid";
/** run-checks `errors`: `--session` names no session. */
export const VALIDATION_SESSION_NOT_FOUND = "validation session not found";
/** plan-checks / run-checks `errors`: the manifest could not be loaded or did not validate. The repository's state, not the tool's. */
export const MANIFEST_INVALID = "manifest-invalid";
