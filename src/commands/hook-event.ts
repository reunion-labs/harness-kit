import { readFileSync } from "node:fs";
import { cacheRunningCli } from "../cli-cache";
import {
  coveringStampEvidence,
  movedStampEvidence,
  readTaskRecord,
  resolveChangeScope,
  startTaskRecord,
  type ChangeScope,
} from "../delivery";
import { collectChanges, EMPTY_TREE_BASE, gitRoot } from "../git";
import { repoHarnessInvocation } from "../harness-cli";
import { agentHookConfigurationFingerprint, foreignHookConfigurationFingerprint } from "../hook-status";
import {
  clearStopGuard,
  clearValidationEvidence,
  markLatestVerifyResult,
  pruneOutageRecords,
  readStopGuard,
  readValidationSession,
  rebindValidationSessionHooks,
  recordStopObservation,
  startValidationSession,
  validationSessionToken,
  writeStopGuard,
  type HookAgent,
  type StopObservation,
  type ValidationEvidence,
} from "../validation-state";
import { deliverCmd } from "./deliver";
import { runChecksCmd, type RunChecksReport } from "./run-checks";
import { verifyCmd } from "./verify";

export interface HookEventOpts {
  agent: Exclude<HookAgent, "manual">;
  event: "session-start" | "stop";
}

interface HookPayload {
  session_id?: string;
  conversation_id?: string;
  turn_id?: string;
  status?: string;
  stop_hook_active?: boolean;
  loop_count?: number;
  /** SessionStart only, when the client sends it (Claude Code: startup, resume, clear, compact or fork). */
  source?: string;
}

/**
 * SessionStart sources that continue a conversation which already ran. When the
 * hook has no record of it (hooks installed mid-session, an outage at its first
 * SessionStart, or a fork under a new id), changes in the worktree may be the
 * conversation's own work.
 */
const CONTINUED_SOURCES = ["compact", "resume", "fork"];
/** Stops that left nothing of the session's own unjudged. */
const SETTLED_STOP_REASONS: StopObservation["reason"][] = ["clean", "stamp", "unchanged"];

const MAX_HOOK_VERIFY_BUDGET_MS = 2 * 60 * 1000;

function hookVerifyBudgetMs(): number {
  const configured = Number(process.env.HARNESS_KIT_VERIFY_BUDGET_MS);
  if (!Number.isFinite(configured) || configured <= 0) return MAX_HOOK_VERIFY_BUDGET_MS;
  return Math.min(configured, MAX_HOOK_VERIFY_BUDGET_MS);
}

/** thin (default): check delivery stamp. execute: run full deliver/legacy gates in-hook. */
function stopMode(): "thin" | "execute" {
  const raw = (process.env.HARNESS_KIT_STOP_MODE ?? "thin").trim().toLowerCase();
  return raw === "execute" || raw === "thick" ? "execute" : "thin";
}

function readPayload(): HookPayload {
  const raw = readFileSync(0, "utf8").trim();
  if (!raw) return {};
  const value = JSON.parse(raw);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("hook stdin must be a JSON object");
  return value as HookPayload;
}

function sessionId(payload: HookPayload): string | null {
  return payload.session_id ?? payload.conversation_id ?? payload.turn_id ?? null;
}

function captureStdout(fn: () => number): { code: number; output: string } {
  const chunks: string[] = [];
  const original = process.stdout.write.bind(process.stdout);
  (process.stdout as unknown as { write: (chunk: string | Uint8Array) => boolean }).write = (chunk: string | Uint8Array) => {
    chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  };
  let code = 1;
  try {
    code = fn();
  } catch (error) {
    chunks.push(`command threw: ${(error as Error).message}\n`);
  } finally {
    (process.stdout as unknown as { write: typeof process.stdout.write }).write = original;
  }
  return { code, output: chunks.join("") };
}

function allow(agent: HookEventOpts["agent"]): number {
  if (agent === "cursor") process.stdout.write("{}\n");
  return 0;
}

/**
 * SessionStart is allowed, with one thing the new conversation should know.
 * Each client reads it where its SessionStart takes context: Cursor as
 * `additional_context`, Claude Code and Codex as `additionalContext` (for the
 * Agent) with `systemMessage` (shown to the user).
 */
function allowSessionWithNotice(agent: HookEventOpts["agent"], notice: string): number {
  process.stderr.write(notice + "\n");
  if (agent === "cursor") process.stdout.write(JSON.stringify({ additional_context: notice }) + "\n");
  else
    process.stdout.write(
      JSON.stringify({ systemMessage: notice, hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: notice } }) + "\n",
    );
  return 0;
}

function block(agent: HookEventOpts["agent"], event: HookEventOpts["event"], reason: string): number {
  if (event === "stop" && agent === "cursor") {
    process.stdout.write(JSON.stringify({ followup_message: reason }) + "\n");
    return 0;
  }
  if (event === "stop") {
    process.stdout.write(JSON.stringify({ decision: "block", reason }) + "\n");
    return 0;
  }
  process.stderr.write(reason.trimEnd() + "\n");
  return 2;
}

function parseRunReport(output: string): RunChecksReport | null {
  try {
    return JSON.parse(output) as RunChecksReport;
  } catch {
    return null;
  }
}

// The agent's cwd may sit in a nested target; name the gated root explicitly.
function repoArgument(repo: string): string {
  return /^[A-Za-z0-9_./@%+=:,-]+$/.test(repo) ? repo : `'${repo.replace(/'/g, `'"'"'`)}'`;
}

const LOOP_EXIT_HINT =
  "If deliver cannot run in this session, stop and say the change is not verified; the same change is blocked only once per session.";

function deliverBlockMessage(cli: string, repo: string, extra = ""): string {
  const lines = [
    "harness-kit: delivery is not verified; continue working before stopping.",
    `Run: ${cli} deliver --repo ${repoArgument(repo)}`,
    "Only status=accepted (or no-change with a clean tree) may finish.",
    "Fix failures from deliver, then finish again.",
    LOOP_EXIT_HINT,
  ];
  if (extra.trim()) lines.splice(1, 0, extra.trim());
  return lines.join("\n");
}

function failureMessage(report: RunChecksReport | null, verifyOutput: string, token: string, cli: string, repo: string): string {
  const lines = ["harness-kit: delivery is not verified; continue working before stopping."];
  if (!report) lines.push("run-checks did not return valid evidence.");
  else {
    for (const message of report.errors.slice(0, 5)) lines.push(`- ${message}`);
    for (const failure of report.failed.slice(0, 5)) {
      lines.push(`- check ${failure.id} failed (exit ${failure.code})`);
      lines.push(`  run: ${failure.cmd}`);
      const tail = failure.logTail.split("\n").filter(Boolean).slice(-5);
      if (tail.length) {
        lines.push("  output (tail):");
        for (const line of tail) lines.push(`    ${line}`);
      }
    }
    for (const skipped of report.skipped.slice(0, 5)) lines.push(`- check ${skipped.id} was not run: ${skipped.reason}`);
    for (const gap of report.gaps.filter((item) => item.severity === "blocking").slice(0, 5))
      lines.push(`- [${gap.kind}] ${gap.where ? `${gap.where}: ` : ""}${gap.why}`);
  }
  if (verifyOutput.trim()) {
    const outputLines = verifyOutput.trim().split("\n");
    const actionable = outputLines.filter((line) => /\bERR\b|timed out|budget exhausted|verify: FAILED/.test(line));
    lines.push(`- verify: ${(actionable.length ? actionable.slice(-8) : outputLines.slice(-8)).join(" | ")}`);
  }
  lines.push(`Prefer: ${cli} deliver --repo ${repoArgument(repo)}  (then finish again)`);
  lines.push(
    `For a genuine non-goal coverage gap only: ${cli} run-checks --repo ${repoArgument(repo)} --session ${token} --waive <kind> --where <scope> --reason "<why>"`,
  );
  lines.push(LOOP_EXIT_HINT);
  return lines.join("\n");
}

/**
 * Lifecycle proof is best-effort bookkeeping: it must never change the Stop
 * decision, and a Stop without a SessionStart session records nothing.
 */
function observeStop(
  repo: string,
  token: string,
  observation: Omit<StopObservation, "at">,
  evidence?: ValidationEvidence | null,
): void {
  try {
    recordStopObservation(repo, token, { at: new Date().toISOString(), ...observation }, evidence);
  } catch {
    // Unwritable Git admin state only loses the observation.
  }
}

interface StopContext {
  repo: string;
  agent: HookEventOpts["agent"];
  token: string;
  cli: string;
  /** This Stop moved the session onto a refreshed Harness hook configuration. */
  rebound: boolean;
}

/**
 * An upgrade or install-hooks during a session replaces the runner (and maybe
 * Harness's own config entries) after SessionStart bound the old ones. This
 * Stop runs the CLI the current runner pins, and agentHookConfigurationFingerprint
 * only exists when that runner is this exact version's managed script, so the
 * new configuration is demonstrably executing. If everything else in the
 * client config is unchanged since SessionStart (from the session, or for
 * sessions started before 0.8.1 from the session base commit), the session is
 * rebound and can still prove hookActive. Any third-party hook edit, a linked
 * Codex dispatcher, or unreadable config keeps the old rule: prove it in a
 * fresh session.
 */
function rebindRefreshedHooks(ctx: StopContext): boolean {
  try {
    const session = readValidationSession(ctx.repo, ctx.token);
    if (!session?.hookConfigFingerprint) return false;
    const current = agentHookConfigurationFingerprint(ctx.repo, ctx.agent);
    if (!current || current === session.hookConfigFingerprint) return false;
    const foreignNow = foreignHookConfigurationFingerprint(ctx.repo, ctx.agent);
    const foreignThen =
      session.hookForeignFingerprint ??
      (session.baseSha ? foreignHookConfigurationFingerprint(ctx.repo, ctx.agent, session.baseSha) : null);
    if (!foreignNow || foreignNow !== foreignThen) return false;
    return rebindValidationSessionHooks(ctx.repo, ctx.token, current, foreignNow);
  } catch {
    return false;
  }
}

function allowStop(ctx: StopContext): number {
  clearStopGuard(ctx.repo, ctx.token);
  return allow(ctx.agent);
}

/** Allowed without gate evidence: tell the user, never pretend it was verified. */
function allowUnverified(agent: HookEventOpts["agent"], notice: string): number {
  process.stderr.write(notice + "\n");
  if (agent === "cursor") process.stdout.write("{}\n");
  else if (agent === "claude") process.stdout.write(JSON.stringify({ systemMessage: notice }) + "\n");
  return 0;
}

/**
 * Block this Stop, unless this session already blocked the byte-for-byte same
 * change. A change is blocked once per session, not once per turn: an Agent
 * that cannot deliver here (no tool access, CLI unreachable) would otherwise
 * loop forever, and a conversation that moves on to questions would be stopped
 * again on every reply. The first Stop after the block is allowed with a notice
 * that the change is not verified; later Stops on that same change are allowed
 * quietly. Progress (any change) blocks again. The exit is recorded as
 * lifecycle evidence `loop-exit`, which never counts as gate evidence.
 */
function blockStop(ctx: StopContext, mode: StopObservation["mode"], fingerprint: string, reason: string): number {
  let previous: ReturnType<typeof readStopGuard> = null;
  try {
    previous = readStopGuard(ctx.repo, ctx.token);
  } catch {
    previous = null;
  }
  if (previous?.fingerprint === fingerprint) {
    observe(ctx, { mode, decision: "allow", reason: "loop-exit", fingerprint }, null);
    if (previous.notified) return allow(ctx.agent);
    try {
      writeStopGuard(ctx.repo, ctx.token, fingerprint, true);
    } catch {
      // Unwritable Git admin state only repeats this notice on the next Stop.
    }
    return allowUnverified(
      ctx.agent,
      "harness-kit: Stop allowed WITHOUT verified delivery: nothing changed since the previous block. " +
        `Say in your reply that this change is not verified; run ${ctx.cli} deliver --repo ${repoArgument(ctx.repo)} when you can.`,
    );
  }
  try {
    writeStopGuard(ctx.repo, ctx.token, fingerprint);
  } catch {
    // Unwritable Git admin state only loses the loop exit; the block stands.
  }
  return block(ctx.agent, "stop", reason);
}

/**
 * True when the worktree is exactly as this session's SessionStart found it:
 * same base, same committed, staged, unstaged and untracked content. The
 * conversation then has nothing of its own to deliver, whatever an earlier
 * session left behind. Without a SessionStart session, or on any Git failure,
 * the answer is false and the Stop is judged as before.
 */
function unchangedSinceSessionStart(ctx: StopContext): string | null {
  try {
    const session = readValidationSession(ctx.repo, ctx.token);
    if (!session || session.agent === "manual" || !session.initialFingerprint) return null;
    const current = collectChanges(ctx.repo, session.baseSha ?? EMPTY_TREE_BASE, { mode: "exact" });
    return current.fingerprint === session.initialFingerprint ? current.fingerprint : null;
  } catch {
    return null;
  }
}

/**
 * Identity of the change for the stop guard. When the scope itself cannot be
 * resolved (the task base commit is gone), the worktree relative to HEAD still
 * tells one change from the next, so "blocked once" never turns into "any
 * later change passes". Only when Git cannot answer at all is it a constant.
 */
function scopeFingerprint(repo: string, base?: string | null): string {
  try {
    return base ? collectChanges(repo, base, { mode: "exact" }).fingerprint : resolveChangeScope(repo).changes.fingerprint;
  } catch {
    try {
      return `(scope-error) ${collectChanges(repo, "HEAD", { mode: "exact" }).fingerprint}`;
    } catch {
      return "(scope-error)";
    }
  }
}

function observe(ctx: StopContext, observation: Omit<StopObservation, "at">, evidence?: ValidationEvidence | null): void {
  observeStop(ctx.repo, ctx.token, ctx.rebound ? { ...observation, rebound: true } : observation, evidence);
}

function thinStop(ctx: StopContext): number {
  const { repo, token, cli } = ctx;
  let scope;
  try {
    scope = resolveChangeScope(repo);
  } catch (error) {
    observe(ctx, { mode: "thin", decision: "block", reason: "scope-error" }, null);
    return blockStop(ctx, "thin", scopeFingerprint(repo), deliverBlockMessage(cli, repo, `cannot resolve changes: ${(error as Error).message}`));
  }
  const fingerprint = scope.changes.fingerprint;
  if (scope.changes.files.length === 0) {
    observe(ctx, { mode: "thin", decision: "allow", reason: "clean", fingerprint }, null);
    return allowStop(ctx);
  }
  // The accepted deliver stamp this Stop relied on becomes the session's gate
  // evidence, so the default thin mode can prove the gate (hookActive / ACTIVE).
  const stamp = coveringStampEvidence(repo, scope);
  if (stamp) {
    observe(ctx, { mode: "thin", decision: "allow", reason: "stamp", fingerprint }, { ...stamp, source: "deliver-stamp" });
    return allowStop(ctx);
  }
  // The delivered content, staged or committed since: same bytes, same verdict.
  const moved = movedStampEvidence(repo, scope);
  if (moved) {
    observe(ctx, { mode: "thin", decision: "allow", reason: "stamp", fingerprint }, { ...moved, source: "deliver-stamp" });
    return allowStop(ctx);
  }
  // Whatever is in the worktree was there before this conversation began.
  const untouched = unchangedSinceSessionStart(ctx);
  if (untouched) {
    observe(ctx, { mode: "thin", decision: "allow", reason: "unchanged", fingerprint: untouched }, null);
    return allow(ctx.agent);
  }
  observe(ctx, { mode: "thin", decision: "block", reason: "no-stamp", fingerprint }, null);
  return blockStop(
    ctx,
    "thin",
    fingerprint,
    deliverBlockMessage(
      cli,
      repo,
      `scope=${scope.kind} base=${scope.base} changed=${scope.changes.files.length} file(s); no matching accepted delivery stamp.`,
    ),
  );
}

function executeStop(ctx: StopContext): number {
  const { repo, agent, token, cli } = ctx;
  let session;
  try {
    session = readValidationSession(repo, token);
  } catch (error) {
    return blockStop(ctx, "execute", scopeFingerprint(repo), deliverBlockMessage(cli, repo, `validation session unreadable: ${(error as Error).message}`));
  }

  // No SessionStart: still deliver via shared engine (do NOT demand a new session).
  if (!session) {
    const delivered = captureStdout(() => deliverCmd(repo, { json: true }));
    if (delivered.code === 0) return allowStop(ctx);
    let detail = "";
    try {
      const body = JSON.parse(delivered.output) as { errors?: string[]; status?: string };
      detail = `deliver status=${body.status ?? "needs-work"}; ${(body.errors ?? []).slice(0, 3).join("; ")}`;
    } catch {
      detail = delivered.output.trim().slice(0, 500);
    }
    return blockStop(ctx, "execute", scopeFingerprint(repo), deliverBlockMessage(cli, repo, detail));
  }

  // Config fingerprint change: do not trust lifecycle binding, but still accept a fresh deliver stamp path.
  if (
    session.hookConfigFingerprint &&
    agentHookConfigurationFingerprint(repo, agent) !== session.hookConfigFingerprint
  ) {
    // Fall through to deliver-based acceptance for current scope rather than "start a new session".
    const delivered = captureStdout(() => deliverCmd(repo, { json: true }));
    if (delivered.code === 0) return allowStop(ctx);
    return blockStop(
      ctx,
      "execute",
      scopeFingerprint(repo),
      deliverBlockMessage(
        cli,
        repo,
        "project hook configuration changed after SessionStart; lifecycle proof was discarded. Run deliver to re-accept the current change.",
      ),
    );
  }

  // A conversation that changed nothing has no checks of its own to rerun.
  const untouched = unchangedSinceSessionStart(ctx);
  if (untouched) {
    observe(ctx, { mode: "execute", decision: "allow", reason: "unchanged", fingerprint: untouched }, null);
    return allow(agent);
  }

  try {
    clearValidationEvidence(repo, session);
  } catch (error) {
    return blockStop(ctx, "execute", scopeFingerprint(repo, session.baseSha ?? EMPTY_TREE_BASE), deliverBlockMessage(cli, repo, `could not start a fresh validation attempt: ${(error as Error).message}`));
  }

  const run = captureStdout(() => runChecksCmd(repo, { session: token, json: true, budgetMs: 0 }));
  const report = parseRunReport(run.output);
  // Same task-scoped freshness rule as deliver: staleness already on the session base is not this session's failure.
  const verify = captureStdout(() =>
    verifyCmd(repo, {
      budgetMs: hookVerifyBudgetMs(),
      recordManualEvidence: false,
      ...(session.baseSha ? { contextBase: session.baseSha } : {}),
    }),
  );
  let finalFingerprintError = "";
  if (report?.fingerprint) {
    try {
      const current = collectChanges(repo, session.baseSha ?? EMPTY_TREE_BASE, { mode: "exact" });
      if (current.fingerprint !== report.fingerprint)
        finalFingerprintError = "change fingerprint changed during final verification; rerun deliver on the stable change";
    } catch (error) {
      finalFingerprintError = `final fingerprint failed: ${(error as Error).message}`;
    }
  }
  const verifyPassed = verify.code === 0 && !finalFingerprintError;
  let evidencePersisted = false;
  try {
    evidencePersisted = markLatestVerifyResult(repo, token, verifyPassed, report?.fingerprint, report?.planFingerprint);
  } catch (error) {
    return blockStop(ctx, "execute", scopeFingerprint(repo, session.baseSha ?? EMPTY_TREE_BASE), deliverBlockMessage(cli, repo, `could not persist verify result: ${(error as Error).message}`));
  }
  const passed = run.code === 0 && !!report?.ok && verifyPassed && evidencePersisted;
  const fingerprint = report?.fingerprint ?? scopeFingerprint(repo, session.baseSha ?? EMPTY_TREE_BASE);
  observe(ctx, {
    mode: "execute",
    decision: passed ? "allow" : "block",
    reason: "checks",
    ...(report?.fingerprint ? { fingerprint: report.fingerprint } : {}),
  });
  if (passed) return allowStop(ctx);
  const verifyDetails = [
    verify.code === 0 ? "" : verify.output.trim(),
    finalFingerprintError,
    evidencePersisted ? "" : "matching final evidence was not persisted; refusing to allow Stop",
  ]
    .filter(Boolean)
    .join("\n");
  return blockStop(ctx, "execute", fingerprint, failureMessage(report, verifyDetails, token, cli, repo));
}

const HOOK_AGENTS: readonly string[] = ["claude", "cursor", "codex"];

/**
 * What a new session is told, once, about the session before it in this
 * worktree: that one's last Stop was let go unverified (or it ended while
 * blocked), and the change it stopped on is still here byte for byte with no
 * accepted delivery. The new session starts from the current HEAD, so nothing
 * else would ever mention that change again. It is a notice, never a block.
 *
 * Read from what already exists: the task record names the session that wrote
 * it, and that session's record holds the fingerprint its last Stop judged.
 * The fingerprint must still be equal, so commits that arrived since (a pull,
 * someone else's work) end the notice instead of being blamed on that session.
 * Must run before this SessionStart replaces the task record.
 */
function unverifiedLeftover(repo: string, agent: HookEventOpts["agent"], id: string, cli: string): string | null {
  try {
    const task = readTaskRecord(repo);
    if (!task?.hostSessionId || !task.agent || !HOOK_AGENTS.includes(task.agent)) return null;
    if (task.agent === agent && task.hostSessionId === id) return null;
    const stop = readValidationSession(repo, validationSessionToken(task.agent as HookEventOpts["agent"], task.hostSessionId))?.lastStop;
    if (!stop?.fingerprint || !(stop.reason === "loop-exit" || stop.decision === "block")) return null;
    const changes = collectChanges(repo, task.baseSha, { mode: "exact" });
    if (!changes.files.length || changes.fingerprint !== stop.fingerprint) return null;
    const scope: ChangeScope = { kind: "task", base: task.baseSha, mode: "exact", changes, task };
    if (coveringStampEvidence(repo, scope) || movedStampEvidence(repo, scope)) return null;
    const shown = changes.files.slice(0, 5).join(", ") + (changes.files.length > 5 ? `, … (+${changes.files.length - 5})` : "");
    return (
      `harness-kit: the previous session in this worktree (${task.agent}) ended with a change that was never accepted: ` +
      `${changes.files.length} file(s) since ${task.baseSha.slice(0, 12)} (${shown}). This session is not blocked for it and starts from the current HEAD. ` +
      `To verify that change: ${cli} deliver --repo ${repoArgument(repo)} --base ${task.baseSha}`
    );
  } catch {
    return null; // the notice is a courtesy; SessionStart never fails for it
  }
}

export function hookEventCmd(repoInput: string, opts: HookEventOpts): number {
  let payload: HookPayload;
  try {
    payload = readPayload();
  } catch (error) {
    return block(opts.agent, opts.event, `harness-kit hook input invalid: ${(error as Error).message}`);
  }
  const id = sessionId(payload);
  if (!id) return block(opts.agent, opts.event, "harness-kit hook input has no session/conversation id");

  let repo: string;
  try {
    repo = gitRoot(repoInput);
  } catch (error) {
    return block(opts.agent, opts.event, `harness-kit cannot resolve repository root: ${(error as Error).message}`);
  }

  // Lets the runner start this exact CLI with `node` next time instead of npx.
  cacheRunningCli();

  if (opts.event === "session-start") {
    pruneOutageRecords(repo);
    try {
      const initial = collectChanges(repo, "HEAD", { mode: "exact" });
      const prior = readValidationSession(repo, validationSessionToken(opts.agent, id));
      const source = typeof payload.source === "string" ? payload.source : "";
      const dirty = initial.files.length > 0;
      // The client fires SessionStart again for the same session. A compaction
      // is the middle of the work: the base and initial state stay the first
      // ones, so what the session already committed stays in scope. A resume
      // may come days later, after other people's commits moved HEAD; when the
      // session had settled (its last Stop was a plain allow) and the worktree
      // is clean, nothing of its own is pending and it starts over from here.
      // Anything else, a repeat without a source included, keeps the first
      // base: one block is better than work silently leaving the scope.
      const settled = prior?.lastStop?.decision === "allow" && SETTLED_STOP_REASONS.includes(prior.lastStop.reason);
      const restart = prior !== null && source === "resume" && settled && !dirty;
      // No record of a conversation that already ran: do not take a worktree
      // that may hold its own work for the state it found.
      const unseenPast = prior === null && CONTINUED_SOURCES.includes(source) && dirty;
      // Only a session the hook has not seen yet: a repeated SessionStart is the same conversation.
      // And not a continued conversation on a dirty worktree: the Stop gate still judges that one.
      const leftover = prior === null && !unseenPast ? unverifiedLeftover(repo, opts.agent, id, repoHarnessInvocation(repo)) : null;
      startValidationSession({
        repo,
        agent: opts.agent,
        sessionId: id,
        baseSha: initial.head,
        initialFingerprint: unseenPast ? "" : initial.fingerprint,
        initialDirty: initial.files,
        hookConfigFingerprint: agentHookConfigurationFingerprint(repo, opts.agent) ?? undefined,
        hookForeignFingerprint: foreignHookConfigurationFingerprint(repo, opts.agent) ?? undefined,
        restart,
      });
      // Optimize: auto task base so deliver can cover commits after session start.
      // A repeated SessionStart keeps the task base it has, unless the session
      // starts over or never got one (its first SessionStart had no commit yet).
      if (initial.head && (prior === null || restart || !readTaskRecord(repo))) {
        try {
          startTaskRecord({
            repo,
            baseSha: initial.head,
            hostSessionId: id,
            agent: opts.agent,
            note: "auto from SessionStart",
          });
        } catch {
          // Task start is an optimization; never fail SessionStart for it.
        }
      }
      return leftover ? allowSessionWithNotice(opts.agent, leftover) : allow(opts.agent);
    } catch (error) {
      return block(opts.agent, opts.event, `harness-kit could not capture the session baseline: ${(error as Error).message}`);
    }
  }

  if (opts.agent === "cursor" && ["aborted", "error"].includes(payload.status ?? "")) return allow(opts.agent);

  const ctx: StopContext = {
    repo,
    agent: opts.agent,
    token: validationSessionToken(opts.agent, id),
    cli: repoHarnessInvocation(repo),
    rebound: false,
  };
  ctx.rebound = rebindRefreshedHooks(ctx);
  if (stopMode() === "thin") return thinStop(ctx);
  return executeStop(ctx);
}
