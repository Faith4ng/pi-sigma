import { posix, win32 } from "node:path";
import { isShellProgram, isStringArgv } from "../../sigma/command.ts";
import { inspectShell, SHELL_PREFIXES } from "./shell.ts";

// This is an accidental-command guard, not a shell interpreter or an OS boundary.
const SYSTEM_QUERIES = new Set([
  "status", "show", "cat", "is-active", "is-enabled", "is-failed", "is-system-running",
  "list-units", "list-unit-files", "list-dependencies", "list-jobs", "list-sockets", "list-timers",
]);
const LOGIN_QUERIES = new Set([
  "list-sessions", "list-users", "list-seats", "session-status", "user-status", "seat-status",
  "show-session", "show-user", "show-seat",
]);
const QUERY_FLAGS = new Set([
  "--user", "--system", "--global", "--no-pager", "--no-legend", "--plain", "--full", "-l",
  "--quiet", "-q", "--all", "-a", "--value", "--failed", "--reverse", "--after", "--before",
  "--no-ask-password",
]);
const QUERY_OPTIONS = new Set([
  "--property", "-p", "--type", "-t", "--state", "--output", "-o", "--lines", "-n",
]);
const QUERY_SHORT_VALUE = /^-[pton].+/;
const HOST_CONTROLS = new Set(["systemd-run", "shutdown", "reboot", "poweroff", "halt", "telinit", "init"]);
const BULK_SIGNALS = new Set(["pkill", "killall", "killall5"]);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z_0-9]*=/;
const WRAPPER_OPTIONS = new Map<string, readonly string[]>([
  ["command", []], ["builtin", []], ["exec", ["-a"]], ["nohup", []], ["setsid", []],
  ["env", ["-u", "--unset", "-C", "--chdir", "-a", "--argv0"]],
  ["sudo", ["-u", "--user", "-g", "--group", "-C", "--close-from", "-p", "--prompt"]],
  ["doas", ["-u", "-C"]], ["nice", ["-n", "--adjustment"]], ["time", ["-f", "-o"]],
  ["timeout", ["-s", "--signal", "-k", "--kill-after"]], ["stdbuf", ["-i", "-o", "-e"]],
  ["xargs", ["-a", "--arg-file", "-d", "--delimiter", "-E", "-I", "-L", "--max-lines",
    "-n", "--max-args", "-P", "--max-procs", "-s", "--max-chars"]],
]);
const MANAGER_BUS_NAME = /(?:^|[=/])org[./]freedesktop[./](?:systemd1|login1)(?:[./]|$)/;

function isManagerQuery(args: readonly string[], queries: ReadonlySet<string>): boolean {
  if (args.length === 1 && (args[0] === "--help" || args[0] === "--version")) return true;
  let verb: string | undefined;
  let parseOptions = true;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (parseOptions && arg === "--") {
      parseOptions = false;
      continue;
    }
    if (parseOptions && arg.startsWith("-")) {
      if (QUERY_FLAGS.has(arg) || QUERY_SHORT_VALUE.test(arg)) continue;
      const option = arg.split("=", 1)[0];
      if (!QUERY_OPTIONS.has(option)) return false;
      if (option === arg && ++i === args.length) return false;
      continue;
    }
    verb ??= arg;
  }
  return verb !== undefined && queries.has(verb);
}

function isSignalProbe(args: readonly string[]): boolean {
  if (args.length === 1 && (args[0] === "-l" || args[0] === "--list")) return true;
  const start = args[0] === "-0" || args[0] === "--signal=0" ? 1
    : (args[0] === "-s" || args[0] === "--signal") && args[1] === "0" ? 2 : 0;
  if (!start) return false;
  const targets = args.slice(start + (args[start] === "--" ? 1 : 0));
  return targets.length > 0 && targets.every((target) => target.length > 0 && !target.startsWith("-"));
}

function isCommandLookup(args: readonly string[]): boolean {
  for (const arg of args) {
    if (!/^-[pVv]+$/.test(arg)) break;
    if (/[Vv]/.test(arg)) return true;
  }
  return false;
}

function shellSource(args: readonly string[], stdin: string | undefined): string | undefined {
  let useStdin = false;
  let i = 0;
  for (; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--" || arg === "-") { i++; break; }
    if (!arg.startsWith("-") && !arg.startsWith("+")) break;
    if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(arg) || arg === "--command") return args[i + 1];
    if (/^-[a-zA-Z]*s[a-zA-Z]*$/.test(arg)) useStdin = true;
    if (/^[-+][oO]$/.test(arg) || arg === "--rcfile" || arg === "--init-file") i++;
  }
  return useStdin || i === args.length ? stdin : undefined;
}

function wrapperCommandIndex(program: string, args: readonly string[], valueOptions: readonly string[]): number | undefined {
  let i = 0;
  for (; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") { i++; break; }
    if (program === "env") {
      if (arg === "-" || ASSIGNMENT.test(arg)) continue;
      const option = arg.split("=", 1)[0];
      // GNU env can synthesize argv, including with a unique long-option prefix.
      // Do not try to interpret its split string as Bash source.
      if (/^--[^-]/.test(option) && "--split-string".startsWith(option)) return undefined;
      if (/^-[i0v]*S/.test(arg)) return undefined;
    }
    if (!arg.startsWith("-") || arg === "-") break;
    if (valueOptions.includes(arg) || (program === "env" && /^-[i0v]*[uCa]$/.test(arg))) i++;
  }
  return program === "timeout" ? i + 1 : i;
}

export function blockedArgv(initial: readonly string[], depth = 0, stdin?: string): string | undefined {
  let argv = initial;
  while (argv.length) {
    const [command, ...args] = argv;
    if (SHELL_PREFIXES.has(command) || ASSIGNMENT.test(command)) {
      argv = args;
      continue;
    }
    const program = process.platform === "win32" || /\.exe$/i.test(command)
      ? win32.basename(command).toLowerCase().replace(/\.exe$/, "") : posix.basename(command);
    if (program === "taskkill") return "process signaling";
    if (program === "systemctl" && !isManagerQuery(args, SYSTEM_QUERIES)) return "non-query systemctl operation";
    if (program === "loginctl" && !isManagerQuery(args, LOGIN_QUERIES)) return "non-query loginctl operation";
    if (HOST_CONTROLS.has(program)) return "host systemd or power control";
    if (BULK_SIGNALS.has(program) || (program === "kill" && !isSignalProbe(args))) return "process signaling";
    if (program === "niri" && args.includes("msg") && args.includes("action") &&
      args.some((arg) => arg === "quit" || arg === "power-off-monitors")) return "Niri session control";
    if ((program === "busctl" || program === "gdbus" || program === "dbus-send") &&
      args.some((arg) => MANAGER_BUS_NAME.test(arg)) &&
      (program === "dbus-send" || args.some((arg) => ["call", "emit", "set-property"].includes(arg)))) {
      return "direct service or session manager D-Bus request";
    }
    if (program === "trap" || program === "eval" || isShellProgram(program)) {
      // Check literal inline source, not script files or data generated by a pipe.
      let source: string | undefined;
      if (program === "trap") {
        const offset = args[0] === "--" ? 1 : 0;
        if (args.length > offset + 1 && !args[offset].startsWith("-")) source = args[offset];
      } else if (program === "eval") {
        source = args.slice(args[0] === "--" ? 1 : 0).join(" ");
      } else {
        source = shellSource(args, stdin);
      }
      return source ? blockedShell(source, depth + 1) : undefined;
    }
    const valueOptions = WRAPPER_OPTIONS.get(program);
    if (!valueOptions) return undefined;
    if (program === "command" && isCommandLookup(args)) return undefined;
    const index = wrapperCommandIndex(program, args, valueOptions);
    if (index === undefined) return "env split-string (unsupported command syntax)";
    if (program === "xargs") stdin = undefined;
    argv = args.slice(index);
  }
  return undefined;
}

export function blockedShell(source: string, depth = 0): string | undefined {
  return inspectShell(source, depth, blockedArgv);
}

export function blockedToolCall(tool: string, input: Record<string, unknown>, sigmaFixer = false): string | undefined {
  if (tool === "run" && sigmaFixer) {
    const command = input?.command;
    if (!isStringArgv(command)) {
      return "unrecognized Sigma verification command";
    }
    return blockedArgv(command);
  }
  if (tool === "bash") {
    return typeof input?.command === "string" ? blockedShell(input.command) : "unrecognized shell input";
  }
  if ((tool === "sigma_build" || tool === "sigma_job") && input?.action === "start") {
    const { argv } = input;
    if (!isStringArgv(argv)) {
      return "unrecognized job command";
    }
    return blockedArgv(argv);
  }
  return undefined;
}
