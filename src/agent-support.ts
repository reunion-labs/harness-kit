import type { AgentTool } from "./commands/stop-hooks";

/**
 * The one statement of how far each Agent client is supported. The
 * install-hooks help text and its output are built from it; README.md and
 * SPEC-v0.md repeat it in a table that test/agent-support.test.ts compares
 * with this file, so the three cannot drift apart.
 *
 * - supported: the lifecycle gate is developed and maintained for this client.
 * - frozen: the code stays and behaves as it does today. Breakage and security
 *   problems are fixed; nothing new is built for it. `install-hooks --remove`
 *   works for a frozen client like for any other.
 */
export type AgentSupportStatus = "supported" | "frozen";

export const AGENT_SUPPORT: Record<AgentTool, { name: string; status: AgentSupportStatus }> = {
  claude: { name: "Claude Code", status: "supported" },
  cursor: { name: "Cursor", status: "frozen" },
  codex: { name: "Codex", status: "frozen" },
};

export const FROZEN_MEANING = "fixes for breakage and security only, no new features";

function names(status: AgentSupportStatus, among: readonly AgentTool[] = Object.keys(AGENT_SUPPORT) as AgentTool[]): string[] {
  return among.filter((agent) => AGENT_SUPPORT[agent].status === status).map((agent) => AGENT_SUPPORT[agent].name);
}

/** One line for help text: who is fully supported, who is frozen and what that means. */
export function agentSupportSummary(): string {
  return `${names("supported").join(", ")}: fully supported. ${names("frozen").join(", ")}: frozen (${FROZEN_MEANING})`;
}

/** The line install-hooks prints when it installs hooks for a frozen client; null when none of `agents` is frozen. */
export function frozenAgentNotice(agents: readonly AgentTool[]): string | null {
  const frozen = names("frozen", agents);
  if (!frozen.length) return null;
  return `${frozen.join(", ")}: support is frozen at its current behavior (${FROZEN_MEANING}); ${names("supported").join(", ")} is the fully supported client`;
}
