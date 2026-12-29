import "./git-sandbox";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Command, Option } from "commander";
import pkg from "../package.json";
import { listSurfaceCommands, renderCliSurface } from "../src/cli-surface";
import { runCapture } from "../src/contracts";
import { repoHarnessInvocation } from "../src/harness-cli";
import { loadManifest } from "../src/manifest";
import { buildProgram } from "../src/program";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CONTRACT_ID = "cli-interface";
const BASELINE_REL = `.agents/contracts/${CONTRACT_ID}.snapshot`;

function baseline(): string {
  return readFileSync(join(ROOT, BASELINE_REL), "utf8");
}

function firstDifference(recorded: string, current: string): string {
  const before = recorded.split("\n");
  const after = current.split("\n");
  let line = 0;
  while (line < before.length && line < after.length && before[line] === after[line]) line++;
  return [
    `first difference at line ${line + 1}:`,
    `  baseline: ${before[line] ?? "(end of file)"}`,
    `  current:  ${after[line] ?? "(end of file)"}`,
  ].join("\n");
}

/** Why the surface check failed and what to do, for whoever changed a command. */
function staleBaselineMessage(recorded: string, current: string): string {
  return [
    `The command surface (commands, options, defaults, hidden commands) no longer matches ${BASELINE_REL}.`,
    firstDifference(recorded, current),
    "Not intended: restore the definition in src/program.ts.",
    `Intended: this changes the ${CONTRACT_ID} contract, which every user of the CLI depends on. Record the new surface with`,
    `  ${repoHarnessInvocation(ROOT)} accept-contract --id ${CONTRACT_ID}`,
    `and commit ${BASELINE_REL} with the change.`,
  ].join("\n");
}

/** The snapshot text by section name, e.g. "ci" or "hook-event (hidden)". */
function sections(text: string): Map<string, string> {
  const parts = text.split(/^## (.+)\n/m);
  const found = new Map<string, string>();
  for (let index = 1; index < parts.length; index += 2) found.set(parts[index]!, parts[index + 1]!);
  return found;
}

function definitionLines(section: string): string[] {
  const [, definition] = section.split("\nDefinition:\n");
  assert.ok(definition !== undefined, `no Definition block in:\n${section}`);
  return definition.split("\n").map((line) => line.trim());
}

test("the cli-interface baseline is the command surface the program defines", () => {
  const recorded = baseline();
  const current = renderCliSurface(buildProgram());
  assert.ok(current === recorded, staleBaselineMessage(recorded, current));
});

test("the stale-baseline message says what differs and how to record an intended change", () => {
  // Against the surface as it is now, so this holds while the baseline itself is stale.
  const changed = buildProgram();
  changed.commands.find((command) => command.name() === "ci")!.option("--made-up-flag", "not a real flag");
  const message = staleBaselineMessage(renderCliSurface(buildProgram()), renderCliSurface(changed));
  assert.match(message, /no longer matches \.agents\/contracts\/cli-interface\.snapshot/);
  assert.match(message, /first difference at line \d+:\n {2}baseline: .*\n {2}current: .*--made-up-flag/);
  assert.match(message, /npx -y @erzhe\/harness-kit@\d+\.\d+\.\d+\S* accept-contract --id cli-interface/);
});

test("the cli-interface contract in the manifest prints this same surface", () => {
  const contract = (loadManifest(ROOT).contracts ?? []).find((item) => item.id === CONTRACT_ID);
  assert.ok(contract?.snapshot, `${CONTRACT_ID} must keep a snapshot command: verify and accept-contract read the surface through it`);
  const captured = runCapture(ROOT, contract.snapshot);
  assert.equal(captured.ok, true, captured.error ?? "snapshot command failed");
  assert.equal(captured.stdout, renderCliSurface(buildProgram()));
});

test("the surface has one section per defined command, hidden ones included, with every option", () => {
  const program = buildProgram();
  const commands = listSurfaceCommands(program);
  const found = sections(renderCliSurface(program));
  assert.deepEqual(
    [...found.keys()],
    commands.map(({ path, hidden }) => `${path.join(" ") || "root"}${hidden ? " (hidden)" : ""}`),
  );
  // Nothing is listed by hand: the sections are exactly what commander holds.
  assert.equal(commands.length, 1 + program.commands.length);
  assert.ok(found.has("ci") && found.has("plan-checks") && found.has("root"));
  assert.ok(found.has("hook-event (hidden)"), "the hidden lifecycle adapter is part of the surface: installed hook runners call it");

  let options = 0;
  for (const { path, command, hidden } of commands) {
    const name = `${path.join(" ") || "root"}${hidden ? " (hidden)" : ""}`;
    const lines = definitionLines(found.get(name)!);
    for (const option of command.options) {
      options++;
      const line = lines.find((candidate) => candidate === option.flags || candidate.startsWith(`${option.flags}  [`));
      assert.ok(line, `${name}: ${option.flags} is missing from the Definition block`);
      assert.equal(line.includes("[required"), option.mandatory, `${name}: ${line}`);
      if (option.defaultValue !== undefined) assert.ok(line.includes(`default: ${JSON.stringify(option.defaultValue)}`), `${name}: ${line}`);
      else assert.ok(!line.includes("default:"), `${name}: ${line}`);
    }
  }
  assert.ok(options > 60, `walked only ${options} options`);
  // The version is an option of the program itself; its value is not part of the surface.
  assert.ok(definitionLines(found.get("root")!).includes("-V, --version"));
  assert.ok(!renderCliSurface(program).includes(pkg.version), "a release must not change the surface");
});

test("the surface shows what help leaves out: hidden commands and options, required options, raw defaults", () => {
  const program = new Command("tool").description("fixture");
  program.argument("[target...]", "optional targets", ["all"]);
  program
    .command("build <entry>")
    .alias("b")
    .description("build one entry")
    .requiredOption("--out <dir>", "output directory")
    .option("--no-cache", "skip the cache")
    .option("--jobs <n>", "parallel jobs", (value: string) => Number(value), 4)
    .addOption(new Option("--mode <mode>", "build mode").choices(["dev", "prod"]).default("dev").env("TOOL_MODE"))
    .addOption(new Option("--internal", "not shown in help").hideHelp())
    .command("clean")
    .description("remove build output");
  program.command("debug-dump", { hidden: true }).description("internal").option("--raw", "raw output", false);

  const found = sections(renderCliSurface(program));
  assert.deepEqual([...found.keys()], ["root", "build", "build clean", "debug-dump (hidden)"]);
  assert.match(found.get("root")!, /^Usage: tool \[options\] \[command\] \[target\.\.\.\]$/m);
  assert.deepEqual(definitionLines(found.get("root")!).filter(Boolean), ["arguments:", '[target...]  [default: ["all"]]', "options: (none)"]);
  assert.doesNotMatch(found.get("root")!, /debug-dump/, "help does not list the hidden command; its own section does");

  const build = found.get("build")!;
  assert.doesNotMatch(build.split("\nDefinition:\n")[0]!, /--internal/, "help does not show the hidden option");
  assert.deepEqual(definitionLines(build).filter(Boolean), [
    "aliases: b",
    "arguments:",
    "<entry>",
    "options:",
    "--out <dir>  [required]",
    "--no-cache",
    "--jobs <n>  [default: 4; custom parser]",
    '--mode <mode>  [default: "dev"; choices: ["dev","prod"]; env: "TOOL_MODE"]',
    "--internal  [hidden]",
  ]);
  assert.match(found.get("build clean")!, /^Usage: tool build clean \[options\]$/m);
  assert.deepEqual(definitionLines(found.get("debug-dump (hidden)")!).filter(Boolean), ["arguments: (none)", "options:", "--raw  [default: false]"]);
});

test("every kind of surface change produces a different snapshot", () => {
  const recorded = baseline();
  const changes: Record<string, (program: Command) => void> = {
    "a new command": (program) => void program.command("made-up").description("not a real command"),
    "a new hidden command": (program) => void program.command("made-up", { hidden: true }),
    "a removed command": (program) => void (program.commands as Command[]).splice(program.commands.indexOf(command(program, "plan-checks")), 1),
    "a new option": (program) => void command(program, "ci").option("--made-up-flag"),
    "a removed option": (program) => void (command(program, "ci").options as Option[]).splice(command(program, "ci").options.indexOf(option(program, "ci", "--profile")), 1),
    "an option made required": (program) => void (option(program, "ci", "--base").mandatory = true),
    "a changed default": (program) => void (option(program, "plan-checks", "--base").defaultValue = "main"),
    "a changed description": (program) => void command(program, "ci").description("something else"),
    "a hidden option of a hidden command": (program) => void command(program, "hook-event").addOption(new Option("--made-up").hideHelp()),
  };
  for (const [what, change] of Object.entries(changes)) {
    const program = buildProgram();
    change(program);
    assert.notEqual(renderCliSurface(program), recorded, what);
  }
});

function command(program: Command, name: string): Command {
  const found = program.commands.find((candidate) => candidate.name() === name);
  assert.ok(found, `no ${name} command`);
  return found;
}

function option(program: Command, name: string, long: string): Option {
  const found = command(program, name).options.find((candidate) => candidate.long === long);
  assert.ok(found, `${name} has no ${long}`);
  return found;
}
