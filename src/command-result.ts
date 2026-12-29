import { writeSync } from "node:fs";
import pkg from "../package.json";
import { locateHarnessTargets } from "./delivery";
import { loadManifest, validateManifest } from "./manifest";
import {
  EVIDENCE_STATE_UNAVAILABLE,
  MANIFEST_INVALID,
  UNEXPECTED_VERIFY_FAILURE,
  VALIDATION_SESSION_INVALID,
  VALIDATION_SESSION_NOT_FOUND,
} from "./report-text";
import { UsageError } from "./util";

/**
 * What `--json` promises, for every command that has it:
 *
 * - stdout is exactly one JSON document, whether the command passed, failed,
 *   returned early or threw; whatever the command printed for people goes to
 *   stderr;
 * - the document carries a `result` object with one vocabulary for all
 *   commands (`outcome`) next to the process exit code, which stays what each
 *   command has always used.
 *
 * Reports keep their own schema, fields and meaning; `result` is added to
 * them. A path that used to print no JSON now prints an error report.
 * SPEC-v0.md has the outcome table and each command's exit codes.
 */
export const RESULT_SCHEMA = "ai-harness/result/v1";
export const ERROR_REPORT_SCHEMA = "ai-harness/error-report/v1";

/**
 * - passed: the command did what it was asked and, where it judges, the change or repository passed.
 * - failed: the change or the repository state was judged and did not pass.
 * - not-adopted: no Harness target covers the directory.
 * - usage-error: the command line is wrong, or names a directory inside a Harness target instead of its root; nothing was judged.
 * - error: the command could not judge or finish: its environment (git, history, unreadable state) or an internal failure.
 */
export const OUTCOMES = ["passed", "failed", "not-adopted", "usage-error", "error"] as const;
export type Outcome = (typeof OUTCOMES)[number];

export interface CommandResult {
  schema: typeof RESULT_SCHEMA;
  /** The command as typed, e.g. "verify"; the program name when no command was recognized. */
  command: string;
  /** The version of the CLI that wrote the document. */
  version: string;
  /** exitCode is 0. */
  ok: boolean;
  outcome: Outcome;
  /** The exit code of the process. Per command, unchanged by this field. */
  exitCode: number;
  /** One line for people; not meant to be parsed. */
  summary: string;
}

/** Printed where a command ends without a report of its own. */
export interface ErrorReport {
  schema: typeof ERROR_REPORT_SCHEMA;
  errors: string[];
  result: CommandResult;
}

type Document = Record<string, unknown>;

interface Finished {
  command: string;
  repo: string;
  exitCode: number;
  document: Document | null;
  thrown: unknown;
}

const SUMMARY_LIMIT = 240;

function oneLine(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > SUMMARY_LIMIT ? `${line.slice(0, SUMMARY_LIMIT - 1)}…` : line;
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function objects(value: unknown): Document[] {
  return Array.isArray(value) ? value.filter((item): item is Document => !!item && typeof item === "object" && !Array.isArray(item)) : [];
}

/** A run-checks report (its own, or the one inside a deliver / ci report) that could not see the change at all. */
function runChecksCouldNotJudge(report: unknown): boolean {
  if (!report || typeof report !== "object") return false;
  const { gaps, errors } = report as Document;
  return (
    objects(gaps).some((gap) => gap.kind === "diff-unavailable") ||
    strings(errors).some((message) => [EVIDENCE_STATE_UNAVAILABLE, VALIDATION_SESSION_INVALID, VALIDATION_SESSION_NOT_FOUND].some((text) => message.startsWith(`${text}:`)))
  );
}

function manifestIsInvalid(repo: string): boolean {
  try {
    return validateManifest(loadManifest(repo)).some((issue) => issue.level === "error");
  } catch {
    return true;
  }
}

/** The command ran in an adopted target and exited non-zero with its own report: was something judged? */
function judged(command: string, document: Document, repo: string): Outcome {
  switch (command) {
    case "ci":
      return document.status === "error" ? "error" : "failed";
    case "deliver":
      return runChecksCouldNotJudge(document.runChecks) ? "error" : "failed";
    case "run-checks":
      return runChecksCouldNotJudge(document) ? "error" : "failed";
    case "plan-checks": {
      // An invalid manifest is the repository's state; anything else here is a diff that could not be computed.
      const errors = strings(document.errors);
      return errors.length && errors.every((message) => message.startsWith(`${MANIFEST_INVALID}:`)) ? "failed" : "error";
    }
    case "verify": {
      const first = objects(document.messages)[0];
      if (typeof first?.text !== "string" || !first.text.startsWith(`${UNEXPECTED_VERIFY_FAILURE}:`)) return "failed";
      // verify can trip over a manifest before it gets to validate it. That is still the
      // repository's state, and plan-checks and run-checks report the same manifest as `failed`.
      return manifestIsInvalid(repo) ? "failed" : "error";
    }
    default:
      // upgrade (blocked / available / incomplete), task (no record), evidence (none or not valid), ...
      return "failed";
  }
}

function outcomeOf(finished: Finished): Outcome {
  if (finished.exitCode === 0) return "passed";
  if (finished.thrown instanceof UsageError) return "usage-error";
  let targets: ReturnType<typeof locateHarnessTargets> | null = null;
  try {
    targets = locateHarnessTargets(finished.repo);
  } catch {
    // Cannot tell: fall through to what the command itself reported.
  }
  if (targets && !targets.adopted) return targets.enclosing ? "usage-error" : "not-adopted";
  if (finished.thrown !== undefined || !finished.document) {
    // An invalid manifest is the repository's state in every command: some report it, the rest throw on it.
    return finished.thrown !== undefined && manifestIsInvalid(finished.repo) ? "failed" : "error";
  }
  return judged(finished.command, finished.document, finished.repo);
}

function firstProblem(document: Document | null, errors: string[]): string {
  if (errors.length) return errors[0]!;
  if (!document) return "";
  const own = strings(document.errors)[0];
  if (own) return own;
  const message = objects(document.messages).find((item) => item.level === "error");
  if (typeof message?.text === "string") return message.text;
  return strings(document.next)[0] ?? "";
}

/** `<command>: <outcome>`, the report's own status when it says more, and the first problem. */
function summaryOf(finished: Finished, outcome: Outcome, errors: string[]): string {
  const status = finished.document?.status;
  const own = typeof status === "string" && status !== outcome ? ` (${status})` : "";
  const problem = outcome === "passed" ? "" : firstProblem(finished.document, errors);
  return oneLine(`${finished.command}: ${outcome}${own}${problem ? ` — ${problem}` : ""}`);
}

export function commandResult(command: string, outcome: Outcome, exitCode: number, summary: string): CommandResult {
  return { schema: RESULT_SCHEMA, command, version: pkg.version, ok: exitCode === 0, outcome, exitCode, summary: oneLine(summary) };
}

function asDocument(text: string): Document | null {
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Document) : null;
  } catch {
    return null;
  }
}

/** The report a command printed, and whatever it printed for people before it. */
function splitOutput(output: string): { human: string; document: Document | null; pretty: boolean } {
  const whole = asDocument(output);
  if (whole) return { human: "", document: whole, pretty: output.trimEnd().includes("\n") };
  const lines = output.split("\n");
  for (let index = 1; index < lines.length; index++) {
    if (!lines[index]!.startsWith("{")) continue;
    const tail = lines.slice(index).join("\n");
    const document = asDocument(tail);
    if (document) return { human: lines.slice(0, index).join("\n") + "\n", document, pretty: tail.trimEnd().includes("\n") };
  }
  return { human: output, document: null, pretty: true };
}

/** `  ERR  message` -> `message`, without the blank and purely decorative lines. */
function messagesIn(human: string): string[] {
  const lines = human.split("\n").map((line) => line.trim()).filter(Boolean);
  const errors = lines.filter((line) => line.startsWith("ERR ")).map((line) => line.replace(/^ERR\s+/, ""));
  return errors.length ? errors : lines;
}

/**
 * Run a command in `--json` mode. Its stdout is held back, so that exactly one
 * document reaches the real stdout: the command's own report with `result`
 * added, or an error report when it printed none. Returns the exit code the
 * command has always had for this case (1 when it throws).
 */
export function runJsonCommand(command: string, repo: string, run: () => number | void): number {
  const chunks: string[] = [];
  const stdout = process.stdout as unknown as { write: (chunk: string | Uint8Array) => boolean };
  const original = stdout.write;
  stdout.write = (chunk: string | Uint8Array) => {
    chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  };
  let exitCode = 0;
  let thrown: unknown;
  try {
    const code = run();
    if (typeof code === "number") exitCode = code;
  } catch (error) {
    thrown = error ?? new Error("unknown failure");
    exitCode = 1;
  } finally {
    stdout.write = original;
  }

  const { human, document, pretty } = splitOutput(chunks.join(""));
  if (human) process.stderr.write(human);
  const thrownMessage = thrown === undefined ? null : thrown instanceof Error ? thrown.message : String(thrown);
  if (thrownMessage !== null) process.stderr.write(`  ERR  ${thrownMessage}\n`);

  const finished: Finished = { command, repo, exitCode, document, thrown };
  const outcome = outcomeOf(finished);
  if (document) {
    const result = commandResult(command, outcome, exitCode, summaryOf(finished, outcome, thrownMessage === null ? [] : [thrownMessage]));
    process.stdout.write(JSON.stringify({ ...document, result }, null, pretty ? 2 : undefined) + "\n");
    return exitCode;
  }
  const errors = thrownMessage !== null ? [thrownMessage] : messagesIn(human);
  if (!errors.length) errors.push(`${command} ended with exit code ${exitCode} and printed no report`);
  const report: ErrorReport = { schema: ERROR_REPORT_SCHEMA, errors, result: commandResult(command, outcome, exitCode, summaryOf(finished, outcome, errors)) };
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  return exitCode;
}

/** `--json` was given on this command line (before a `--` that ends the options). */
export function jsonRequested(argv: readonly string[]): boolean {
  const end = argv.indexOf("--");
  return (end < 0 ? argv : argv.slice(0, end)).includes("--json");
}

/**
 * The error report for a command line commander rejected (unknown option,
 * missing value, missing required option, unknown command). Commander has
 * already written its message to stderr and the process is about to exit, so
 * this writes synchronously.
 */
export function writeUsageErrorReport(command: string, exitCode: number, message: string): void {
  const report: ErrorReport = {
    schema: ERROR_REPORT_SCHEMA,
    errors: [message],
    result: commandResult(command, "usage-error", exitCode, `${command}: usage-error — ${message}`),
  };
  const text = JSON.stringify(report, null, 2) + "\n";
  try {
    writeSync(1, text);
  } catch {
    process.stdout.write(text);
  }
}
