// Prints the snapshot of the `cli-interface` contract (.agents/manifest.yaml):
// the whole command surface, read from the commander definitions in
// src/program.ts and rendered by src/cli-surface.ts. Nothing is listed by hand
// here, so a new command, option or hidden command is covered as soon as it is
// defined. `verify` compares this output with
// .agents/contracts/cli-interface.snapshot; `accept-contract --id cli-interface`
// records it after an intended change.
import { register } from "tsx/esm/api";

register();
const { buildProgram } = await import("../src/program.ts");
const { renderCliSurface } = await import("../src/cli-surface.ts");
process.stdout.write(renderCliSurface(buildProgram()));
