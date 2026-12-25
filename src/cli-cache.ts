import { randomUUID } from "node:crypto";
import { copyFileSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, sep } from "node:path";
import pkg from "../package.json";

/** File name of the published single-file CLI (package.json `bin`). */
const BUNDLE_NAME = "harness-kit.cjs";

/**
 * Where the lifecycle Hook runner looks for the pinned CLI before it falls back
 * to npx. The runner script computes the same path in shell: keep both in step
 * (HARNESS_KIT_CACHE_DIR, then XDG_CACHE_HOME, then ~/.cache). Only absolute
 * directories count: the CLI and the runner resolve a relative one against
 * different working directories and would never meet.
 */
export function hookCliCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.HARNESS_KIT_CACHE_DIR;
  if (override && isAbsolute(override)) return override;
  const xdg = env.XDG_CACHE_HOME;
  return join(xdg && isAbsolute(xdg) ? xdg : join(env.HOME || homedir(), ".cache"), "harness-kit");
}

export function hookCliCachePath(version: string = pkg.version, env: NodeJS.ProcessEnv = process.env): string {
  return join(hookCliCacheDir(env), version, BUNDLE_NAME);
}

export type CliCacheResult = "cached" | "present" | "skipped";

export interface CacheRunningCliOptions {
  /** The script Node is executing; defaults to process.argv[1]. */
  source?: string;
  version?: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * Copy the CLI that is running right now into the Hook runner's cache, so the
 * next lifecycle Hook starts it with `node` instead of resolving the package
 * through npx (seconds per turn, and a registry that may not have the pinned
 * version). Only an installed package qualifies: the published single file
 * under a `node_modules` directory, which is what npx and npm run. A source
 * checkout or a local build is never cached under a release version.
 * Best-effort: any failure leaves the runner on its npx fallback.
 */
export function cacheRunningCli(opts: CacheRunningCliOptions = {}): CliCacheResult {
  const env = opts.env ?? process.env;
  const input = opts.source ?? process.argv[1];
  if (!input) return "skipped";
  try {
    const source = realpathSync(input);
    if (basename(source) !== BUNDLE_NAME || !source.split(sep).includes("node_modules")) return "skipped";
    const sourceStat = statSync(source);
    if (!sourceStat.isFile() || sourceStat.size === 0) return "skipped";
    const target = hookCliCachePath(opts.version ?? pkg.version, env);
    try {
      // Byte for byte, not by size: a damaged copy of the right length would
      // otherwise fail every hook once and never be repaired.
      const targetStat = lstatSync(target);
      if (targetStat.isFile() && targetStat.size === sourceStat.size && readFileSync(target).equals(readFileSync(source))) return "present";
    } catch {
      // Not cached yet.
    }
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    const temp = `${target}.${process.pid}.${randomUUID()}.tmp`;
    try {
      copyFileSync(source, temp);
      renameSync(temp, target);
    } catch (error) {
      try {
        unlinkSync(temp);
      } catch {
        // Best-effort cleanup.
      }
      throw error;
    }
    return "cached";
  } catch {
    return "skipped";
  }
}
