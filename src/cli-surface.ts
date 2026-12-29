import type { Argument, Command, Option } from "commander";

/**
 * The text the `cli-interface` contract compares against its baseline
 * (.agents/contracts/cli-interface.snapshot). It is derived from the commander
 * definitions themselves, so no command can be left out by forgetting to list
 * it: every command the program defines, hidden ones included, with
 *
 * - its help exactly as the CLI prints it at 80 columns (usage, description,
 *   every visible option with its description and default), and
 * - a `Definition:` block for what the help does not show: aliases, arguments,
 *   and for every option whether it is required or hidden, its raw default,
 *   preset, choices, environment variable, and whether it has a custom parser.
 *
 * Not in the text, because commander only shows it while parsing: how a
 * command reacts to a malformed command line (exitOverride, unknown options,
 * excess arguments) and what a custom parser accepts. For the commands
 * pipelines call, test/downstream-contract.test.ts pins that behavior.
 *
 * Not part of the bundled CLI: only scripts/cli-interface-snapshot.mjs and the
 * tests import it.
 */
export function renderCliSurface(program: Command): string {
  return collect(program, []).map(renderSection).join("\n\n") + "\n";
}

/** Each command of the surface with the names that lead to it; the program itself has none. */
export interface SurfaceCommand {
  path: string[];
  command: Command;
  hidden: boolean;
}

export function listSurfaceCommands(program: Command): SurfaceCommand[] {
  return collect(program, []);
}

const HELP_WIDTH = 80;

function collect(command: Command, path: string[], hidden = false): SurfaceCommand[] {
  // commander has no getter for the `{ hidden: true }` of .command(): a hidden
  // command is one its parent's help does not list.
  const visible = new Set(command.createHelp().visibleCommands(command));
  return [
    { path, command, hidden },
    ...command.commands.flatMap((child) => collect(child, [...path, child.name()], hidden || !visible.has(child))),
  ];
}

function helpText(command: Command): string {
  const help = command.createHelp();
  // The width and colors the CLI uses when its output is not a terminal.
  help.prepareContext({ error: false, helpWidth: HELP_WIDTH, outputHasColors: false });
  return help.formatHelp(command, help).trimEnd();
}

/** A marker shown only when it applies. */
function mark(label: string, applies: boolean): string[] {
  return applies ? [label] : [];
}

/** A setting shown with its value whenever it is set, `false` included. */
function setting(label: string, value: unknown): string[] {
  return value === undefined ? [] : [`${label}: ${JSON.stringify(value)}`];
}

function attributes(parts: string[]): string {
  return parts.length ? `  [${parts.join("; ")}]` : "";
}

function optionLine(option: Option): string {
  return (
    option.flags +
    attributes([
      ...mark("required", option.mandatory),
      ...mark("hidden", option.hidden),
      ...setting("default", option.defaultValue),
      ...setting("preset", option.presetArg),
      ...setting("choices", option.argChoices),
      ...setting("env", option.envVar),
      // A custom parser decides which values are accepted and whether the option repeats
      // (choices install commander's own, which the choices already describe).
      ...mark("custom parser", typeof option.parseArg === "function" && !option.argChoices),
    ])
  );
}

function argumentLine(argument: Argument): string {
  const name = argument.name() + (argument.variadic ? "..." : "");
  return (
    (argument.required ? `<${name}>` : `[${name}]`) +
    attributes([
      ...setting("default", argument.defaultValue),
      ...setting("choices", argument.argChoices),
      ...mark("custom parser", typeof (argument as { parseArg?: unknown }).parseArg === "function" && !argument.argChoices),
    ])
  );
}

function list(label: string, lines: string[]): string[] {
  return lines.length ? [`  ${label}:`, ...lines.map((line) => `    ${line}`)] : [`  ${label}: (none)`];
}

function renderSection({ path, command, hidden }: SurfaceCommand): string {
  const aliases = command.aliases();
  return [
    `## ${path.length ? path.join(" ") : "root"}${hidden ? " (hidden)" : ""}`,
    helpText(command),
    "",
    "Definition:",
    ...(aliases.length ? [`  aliases: ${aliases.join(", ")}`] : []),
    ...list("arguments", command.registeredArguments.map(argumentLine)),
    ...list("options", command.options.map(optionLine)),
  ].join("\n");
}
