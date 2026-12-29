import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

/** Locate the current SDK without copying packages or writing through a link. */
export function managedPi(install = process.env.PI_MANAGED_INSTALL_ROOT || join(homedir(), ".pi", "agent", "install")) {
  const pointer = resolve(install, "current-version");
  let version: string;
  try { version = readFileSync(pointer, "utf8").trim(); }
  catch (cause) {
    throw new Error(`Cannot read ${pointer}. Install Pi or set PI_MANAGED_INSTALL_ROOT to its install directory.`, { cause });
  }
  if (!/^[a-zA-Z0-9_+-][a-zA-Z0-9._+-]*$/.test(version)) throw new Error(`Invalid Pi release in ${pointer}`);
  const release = resolve(install, "releases", version);
  const packages = join(release, "node_modules", "@earendil-works");
  const agent = join(packages, "pi-coding-agent");
  if (!existsSync(join(agent, "package.json"))) throw new Error(`Missing managed Pi SDK at ${agent}`);
  const view = join(agent, "dist", "core", "extensions", "pi-ai-extension-view.js");
  return { release, packages, view: existsSync(view) ? view : undefined };
}
