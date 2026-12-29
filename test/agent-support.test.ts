import "./git-sandbox";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { AGENT_SUPPORT, agentSupportSummary, frozenAgentNotice, type AgentSupportStatus } from "../src/agent-support";
import { ALL_AGENTS } from "../src/commands/stop-hooks";
import { buildProgram } from "../src/program";

// Which clients are fully supported and which are frozen is said once, in
// src/agent-support.ts. The help text is built from it; README.md and
// SPEC-v0.md repeat it as a table, and this file keeps the three from saying
// different things.

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const LABEL: Record<string, AgentSupportStatus> = { 完整支持: "supported", 冻结: "frozen" };
const FROZEN_MEANING_ZH = "代码保留、行为不变；只修会坏的和安全相关的问题，不加新功能";

/** The support table of a document: client name -> [status, what the row says it means]. */
function supportTable(markdown: string): Record<string, [AgentSupportStatus | undefined, string]> {
  const start = markdown.indexOf("| 客户端 | 状态 | 含义 |");
  assert.ok(start >= 0, "no support table (| 客户端 | 状态 | 含义 |)");
  const rows: Record<string, [AgentSupportStatus | undefined, string]> = {};
  for (const line of markdown.slice(start).split("\n").slice(2)) {
    if (!line.startsWith("|")) break;
    const [name, status, meaning] = line.split("|").slice(1, 4).map((cell) => cell.trim());
    rows[name!] = [LABEL[status!], meaning!];
  }
  return rows;
}

test("the support status covers every client install-hooks knows, and only Claude Code is fully supported", () => {
  assert.deepEqual(Object.keys(AGENT_SUPPORT).sort(), [...ALL_AGENTS].sort());
  assert.deepEqual(
    Object.fromEntries(ALL_AGENTS.map((agent) => [agent, AGENT_SUPPORT[agent].status])),
    { claude: "supported", cursor: "frozen", codex: "frozen" },
  );
  assert.equal(agentSupportSummary(), "Claude Code: fully supported. Cursor, Codex: frozen (fixes for breakage and security only, no new features)");
});

test("install-hooks --help states the support status in the words of the one source", () => {
  const installHooks = buildProgram().commands.find((command) => command.name() === "install-hooks")!;
  const stop = installHooks.options.find((option) => option.long === "--stop")!;
  assert.ok(stop.description.endsWith(agentSupportSummary()), stop.description);
  // Freezing changes neither the default set of clients nor the option that selects them.
  assert.match(installHooks.options.find((option) => option.long === "--agents")!.description, /claude,cursor,codex \(default: all\)/);
});

for (const document of ["README.md", "SPEC-v0.md"]) {
  test(`${document} gives the same support status as the source`, () => {
    const text = readFileSync(join(ROOT, document), "utf8");
    const table = supportTable(text);
    assert.deepEqual(Object.keys(table).sort(), ALL_AGENTS.map((agent) => AGENT_SUPPORT[agent].name).sort());
    for (const agent of ALL_AGENTS) {
      const [status, meaning] = table[AGENT_SUPPORT[agent].name]!;
      assert.equal(status, AGENT_SUPPORT[agent].status, `${document}: ${AGENT_SUPPORT[agent].name}`);
      if (status === "frozen") assert.equal(meaning, FROZEN_MEANING_ZH, `${document}: ${AGENT_SUPPORT[agent].name}`);
    }
    assert.ok(text.includes("src/agent-support.ts"), `${document} names where the status comes from`);
    // Frozen does not mean stuck: both documents say --remove works for all three.
    assert.match(text, /`install-hooks --remove` 对三个客户端都(?:能用|可用)/);
  });
}

test("the Cursor gap that was not fixed is written down as inferred, not measured", () => {
  const spec = readFileSync(join(ROOT, "SPEC-v0.md"), "utf8");
  assert.match(spec, /\*\*Cursor 的一个已知缺口，没有修\*\*：.*`sessionStart`.*异步触发.*没有实测。/);
});

test("the frozen notice names exactly the frozen clients being installed", () => {
  assert.equal(frozenAgentNotice(["claude"]), null);
  assert.equal(
    frozenAgentNotice(["claude", "cursor", "codex"]),
    "Cursor, Codex: support is frozen at its current behavior (fixes for breakage and security only, no new features); Claude Code is the fully supported client",
  );
  assert.match(frozenAgentNotice(["codex"])!, /^Codex: support is frozen /);
});
