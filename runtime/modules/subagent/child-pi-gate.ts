import { execFile } from "node:child_process";
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { basename, delimiter, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import { WorkspacePolicyError } from "../../sigma/path-policy.ts";

const execFileAsync = promisify(execFile);
const SUPPORTED_SHELLS = new Set(["sh", "bash", "dash"]);
const CONFIG_TIMEOUT_MS = 5_000;

export const PI_GATE_NPM_SHELL_ENV = "PI_SIGMA_PI_GATE_NPM_SHELL";

/** Only the operator's exact installed extension; never discover one in the workspace. */
export function installedChildPiGate(agentDir: string): { entry: string; npmShell: string } | undefined {
  const directory = resolve(agentDir, "extensions", "pi-gate");
  const entry = join(directory, "index.ts");
  if (!existsSync(entry)) return undefined;
  return { entry, npmShell: join(directory, "npm-script-shell.sh") };
}

function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

type ReadNpmShell = (cwd: string, env: NodeJS.ProcessEnv, signal?: AbortSignal) => Promise<string>;

const readNpmShell: ReadNpmShell = async (cwd, env, signal) => {
  const { stdout } = await execFileAsync("npm", ["--ignore-scripts", "config", "get", "script-shell"], {
    cwd, env, signal, timeout: CONFIG_TIMEOUT_MS, maxBuffer: 4_096, encoding: "utf8",
  });
  return stdout;
};

/** Resolve the real shell before npm prepends the workspace's .bin directories. */
function resolveNpmShell(value: string, path: string | undefined): string {
  const configured = value.trim();
  const name = !configured || configured === "null" || configured === "undefined" ? "sh" : configured;
  if (!SUPPORTED_SHELLS.has(basename(name)) || /[\0\r\n]/.test(name)) {
    throw new WorkspacePolicyError("pi-gate can check npm script-shell only with sh, bash, or dash");
  }
  const candidates = isAbsolute(name) ? [name] : name === basename(name)
    ? (path ?? "/usr/bin:/bin").split(delimiter).filter(isAbsolute).map((dir) => join(dir, name))
    : [];
  const executable = candidates.find(isExecutableFile);
  if (!executable) throw new WorkspacePolicyError("pi-gate could not resolve npm's configured shell to an executable file");
  return executable;
}

/** Override only how npm invokes its script, not script selection or the `run` allowlist. */
export async function prepareGuardedNpm(
  wrapper: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
  queryShell: ReadNpmShell = readNpmShell,
): Promise<{ option: string; env: NodeJS.ProcessEnv }> {
  if (!isAbsolute(wrapper) || !isExecutableFile(wrapper)) {
    throw new WorkspacePolicyError("pi-gate npm script wrapper is missing or not executable");
  }
  let configuredShell: string;
  try {
    configuredShell = await queryShell(cwd, env, signal);
  } catch {
    // Do not forward npm's config output, which can include environment details.
    throw new WorkspacePolicyError("pi-gate could not read npm's script-shell choice; verification was not started");
  }
  return {
    option: `--script-shell=${wrapper}`,
    env: {
      ...env,
      PI_GATE_NPM_NODE: process.execPath,
      PI_GATE_NPM_REAL_SHELL: resolveNpmShell(configuredShell, env.PATH),
    },
  };
}
