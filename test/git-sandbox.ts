import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The git environment the tests own. Every test file imports this module
 * first (`import "./git-sandbox";`, enforced by test/git-sandbox.test.ts):
 * importing it rewrites `process.env`, so the git calls made in the test
 * process, by the code under test, and by every CLI or hook subprocess a test
 * starts all read this environment instead of the host's.
 *
 * What the host can no longer influence:
 * - the template directory `git init` copies (`GIT_TEMPLATE_DIR`,
 *   `init.templateDir`): repositories start from the sandbox's own template;
 * - system and global git config (`/etc/gitconfig`, `~/.gitconfig`,
 *   `$XDG_CONFIG_HOME/git/config`, `GIT_CONFIG_SYSTEM`, `GIT_CONFIG_GLOBAL`);
 * - the files git reads from the home directory without any config pointing
 *   at them (`$XDG_CONFIG_HOME/git/ignore`, `.../git/attributes`): `HOME` and
 *   `XDG_CONFIG_HOME` are sandbox directories;
 * - config, repository location and identity passed in the environment
 *   (`GIT_CONFIG_COUNT`, `GIT_DIR`, `GIT_INDEX_FILE`, `GIT_AUTHOR_*`, ...), as
 *   set for example while a git hook runs the test suite;
 * - the user's real client directories: with `HOME` replaced and `CODEX_HOME`
 *   dropped, nothing a test installs or removes can land in `~/.codex`,
 *   `~/.claude` or `~/.cursor`.
 */
export interface GitSandbox {
  root: string;
  /** `HOME`: empty, so no `~/.gitconfig` and no per-user files of other tools. */
  home: string;
  /** `XDG_CONFIG_HOME`: empty, so no `git/config`, `git/ignore` or `git/attributes`. */
  xdgConfigHome: string;
  /** `GIT_CONFIG_GLOBAL`: an empty file the tests may write to with `git config --global`. */
  globalConfig: string;
  /** `GIT_TEMPLATE_DIR`: what every `git init` in the tests copies. */
  templateDir: string;
}

/** `GIT_*` variables that say where git's own programs are, not how a repository behaves. */
const KEPT_GIT_VARIABLES = new Set(["GIT_EXEC_PATH"]);

/**
 * Variables that point a client at the user's real configuration directory.
 * With `HOME` replaced, install-hooks and `--remove` resolve the Codex home
 * under the sandbox; a host that exports one of these must not undo that.
 */
const HOST_CLIENT_HOMES = new Set(["CODEX_HOME", "ORCA_CODEX_HOME", "ORCA_WORKTREE_ID"]);

export function createGitSandbox(): GitSandbox {
  const root = mkdtempSync(join(tmpdir(), "hk-git-sandbox-"));
  const sandbox: GitSandbox = {
    root,
    home: join(root, "home"),
    xdgConfigHome: join(root, "home", ".config"),
    globalConfig: join(root, "gitconfig"),
    templateDir: join(root, "template"),
  };
  mkdirSync(sandbox.xdgConfigHome, { recursive: true });
  writeFileSync(sandbox.globalConfig, "");
  // The two directories git's stock template provides and the tests rely on;
  // no sample hooks, no description, nothing a host template could change.
  mkdirSync(join(sandbox.templateDir, "hooks"), { recursive: true });
  mkdirSync(join(sandbox.templateDir, "info"), { recursive: true });
  return sandbox;
}

/**
 * `base` without the host's git influence and with the sandbox in its place.
 * Pure: returns a new environment, for a subprocess that must not inherit
 * `process.env` as it is.
 */
export function gitSandboxEnv(base: NodeJS.ProcessEnv, sandbox: GitSandbox): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) {
    if (key.startsWith("GIT_") && !KEPT_GIT_VARIABLES.has(key)) continue;
    if (HOST_CLIENT_HOMES.has(key)) continue;
    env[key] = value;
  }
  return {
    ...env,
    HOME: sandbox.home,
    XDG_CONFIG_HOME: sandbox.xdgConfigHome,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: sandbox.globalConfig,
    GIT_TEMPLATE_DIR: sandbox.templateDir,
  };
}

/** The sandbox this test process runs in; set up once, when the module is first imported. */
export const GIT_SANDBOX: GitSandbox = createGitSandbox();

const sandboxed = gitSandboxEnv(process.env, GIT_SANDBOX);
for (const key of Object.keys(process.env)) if (!(key in sandboxed)) delete process.env[key];
Object.assign(process.env, sandboxed);

process.once("exit", () => {
  try {
    rmSync(GIT_SANDBOX.root, { recursive: true, force: true });
  } catch {
    // Best effort: a leftover sandbox in the temp directory is harmless.
  }
});
