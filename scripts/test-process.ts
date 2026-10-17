import { spawn } from "node:child_process";

/** Bounded test command; timeout must not leave the real runner alive. */
export async function runTestProcess(command: string, args: string[], timeoutMs = 300_000): Promise<{ status: number | null; error?: NodeJS.ErrnoException }> {
  const child = spawn(command, args, {
    cwd: process.cwd(), stdio: "inherit",
    detached: process.platform !== "win32",
  });
  let error: NodeJS.ErrnoException | undefined;
  const timer = setTimeout(() => {
    error = Object.assign(new Error(`test command exceeded ${timeoutMs}ms`), { code: "ETIMEDOUT" });
    if (!child.pid) return;
    // Timeout must stop the wrapper AND node --test below it before leakage is checked.
    // This detached process group contains only this invocation's descendants.
    try {
      if (process.platform === "win32") child.kill("SIGKILL");
      else process.kill(-child.pid, "SIGKILL");
    } catch (killError: any) { if (killError?.code !== "ESRCH") error = killError; }
  }, timeoutMs);
  const status = await new Promise<number | null>((resolve) => {
    child.once("error", (cause) => { error = cause; });
    child.once("close", (code) => resolve(code));
  });
  clearTimeout(timer);
  return { status, error };
}
