import assert from "node:assert/strict";
import { runNpmScriptShell } from "../../runtime/modules/gate/npm-script-shell.mjs";
import { blockedArgv, blockedShell, blockedToolCall } from "../../runtime/modules/gate/policy.ts";
import { test } from "../temp-dir.ts";

test("allows explicit read-only queries and zero-signal probes", () => {
  for (const command of [
    "systemctl --user --no-pager status niri.service",
    "systemctl -p ActiveState --user show niri.service",
    "systemctl --user show -pActiveState niri.service",
    "systemctl --user is-active niri.service | head -n 1",
    "loginctl show-session 7 --property=LockedHint --value",
    "command -v systemctl",
    'kill -0 "$pid"',
  ]) assert.equal(blockedShell(command), undefined, command);
});

test("blocks desktop controls, bulk signaling and manager writes", () => {
  for (const command of [
    "systemctl --user stop niri.service",
    "systemctl --user restart graphical-session.target",
    "systemctl --user kill niri.service",
    "systemctl --user daemon-reload",
    "systemctl -p status --user restart niri.service",
    "loginctl terminate-session 7",
    "systemd-run --user --unit=debug.service true",
    "niri msg action quit",
    "busctl --user call org.freedesktop.systemd1 /org/freedesktop/systemd1 org.freedesktop.systemd1.Manager StopUnit ss niri.service replace",
    "kill 0",
    "kill -- -2745",
    "kill -TERM 2745",
    "pkill -f niri",
    "killall niri",
  ]) assert.ok(blockedShell(command), command);
});

test("checks compound commands and ordinary executable wrappers", () => {
  for (const command of [
    'cd /tmp && command /run/current-system/sw/bin/systemctl --user stop "niri.service"',
    "if true; then loginctl terminate-user fixture; fi",
    "bash -lc 'env LC_ALL=C systemctl --user exit'",
    "sudo -u root systemctl reboot",
    "timeout --kill-after 1s 2s pkill niri",
    "printf 'a' | xargs -n 1 killall",
    "trap 'kill 0' EXIT; true",
    "eval 'loginctl terminate-session 7'",
    "true;\nsystemctl --user stop \\\nniri.service",
  ]) assert.ok(blockedShell(command), command);
});

test("does not treat words printed or searched for as commands", () => {
  for (const command of [
    "printf '%s\\n' 'systemctl --user stop niri.service; kill 0'",
    "rg -n 'systemctl|loginctl|pkill' README.md",
    "true # kill 0\nprintf '%s\\n' ok",
    "git status --short",
  ]) assert.equal(blockedShell(command), undefined, command);
});

// These are classifier inputs, not commands to execute.
const signal = "kill -TERM 419430400";

test("checks command substitutions without treating quoted text as commands", () => {
  for (const command of [
    `printf '%s\\n' "$(${signal})"`,
    `stdout=$(printf '%s' "$(${signal})")`,
    `printf '%s' "$(case x in (x) ${signal} ;; esac)"`,
    `printf '%s' $(case x in x) ${signal} ;; esac)`,
    "stdout=`" + signal + "`",
    "printf '%s' \"`" + signal + "`\"",
    `value=$((2 + $(${signal})))`,
    `cat <(${signal})`,
    `printf x 2>"$(${signal})"`,
  ]) assert.equal(blockedShell(command), "process signaling", command);
  for (const command of [
    `printf '%s\\n' '$(${signal})'`,
    `printf '%s\\n' "\\$(${signal})"`,
    "printf '%s' \"\\`" + signal + "\\`\"",
    `printf '%s' "<(${signal})"`,
    'printf "%s" "$(printf audit)"',
    'printf "%s" "$(case x in kill) printf no ;; x) printf yes ;; esac)"',
    "value=$((2 + $(printf 1)))",
  ]) assert.equal(blockedShell(command), undefined, command);
});

test("checks the command behind redirections without treating filenames as arguments", () => {
  for (const command of [
    `>/dev/null ${signal}`,
    `2>/dev/null LANG=C ${signal} </dev/null`,
    `&>>/dev/null command -- ${signal}`,
    `if true; then 2>&1 ${signal}; fi`,
  ]) assert.equal(blockedShell(command), "process signaling", command);
  for (const command of [
    '>"kill" printf ok',
    "2>/dev/null kill -0 1",
    "systemctl --user >/dev/null status niri.service",
    ">/dev/null # redirect only",
  ]) assert.equal(blockedShell(command), undefined, command);
});

test("distinguishes here-document text, expansions, and literal shell input", () => {
  for (const command of [
    `cat <<DOC\n'$(${signal})'\nDOC`,
    `cat <<'FIRST' <<SECOND\n${signal}\nFIRST\n$(${signal})\nSECOND`,
    `cat <<'DOC'\ntext\nDOC\n${signal}`,
    `bash <<'DOC'\n${signal}\nDOC`,
    `env LANG=C bash -s -- fixture 0<<-'DOC'\n\t${signal}\n\tDOC`,
    `sh <<< '${signal}'`,
  ]) assert.equal(blockedShell(command), "process signaling", command);
  for (const command of [
    `cat <<'DOC'\n${signal}\n$(${signal})\nDOC`,
    `cat <<\\DOC\n${signal}\n$(${signal})\nDOC`,
    `cat <<-D'O'C\n\t${signal}\n\tDOC`,
    `cat <<DOC\n${signal}\n\\$(${signal})\nDOC`,
    `cat <<DOC\ncontinued \\\nDOC\n${signal}\nD\\\nOC`,
    `python3 - <<'DOC'\nprint('${signal}')\nDOC`,
    `bash -c 'cat' <<'DOC'\n${signal}\nDOC`,
    `bash ./script.sh <<'DOC'\n${signal}\nDOC`,
    `bash <<'FIRST' <<'LAST'\n${signal}\nFIRST\nprintf ok\nLAST`,
  ]) assert.equal(blockedShell(command), undefined, command);
  assert.equal(blockedShell("cat <<'DOC'\ntext"), "unterminated shell here-document");
});

test("allows real command lookups and still checks actual commands", () => {
  for (const command of ["command -p -v kill", "command -Vp -- systemctl", "command -v pkill"]) {
    assert.equal(blockedShell(command), undefined, command);
  }
  assert.equal(blockedShell(`command -p -- ${signal}`), "process signaling");
});

test("permits no-ask-password only on allowlisted manager queries", () => {
  assert.equal(blockedShell("systemctl --user --no-ask-password status niri.service"), undefined);
  assert.equal(blockedShell("loginctl --no-ask-password list-sessions"), undefined);
  assert.equal(blockedShell("systemctl --no-ask-password --user stop niri.service"), "non-query systemctl operation");
  assert.equal(blockedShell("loginctl --no-ask-password terminate-session 7"), "non-query loginctl operation");
});

test("refuses env split-string in Bash and direct argv without blocking ordinary env", () => {
  const reason = "env split-string (unsupported command syntax)";
  for (const argv of [
    ["env", "-S", signal],
    ["/usr/bin/env", "-iS" + signal],
    ["env", "--split-string=" + signal],
    ["env", "--split", "printf ok"],
    ["env", "-u", "FOO", "-S", "printf ok"],
  ]) {
    assert.equal(blockedShell(argv.map((arg) => `'${arg}'`).join(" ")), reason);
    for (const tool of ["sigma_build", "sigma_job"]) {
      assert.equal(blockedToolCall(tool, { action: "start", argv }), reason);
    }
  }
  assert.equal(blockedShell("env LANG=C printf '%s' '-S'"), undefined);
  assert.equal(blockedShell("env -u -S printf ok"), undefined);
  assert.equal(blockedShell(`env - ${signal}`), "process signaling");
});

test("keeps blocking the SID cleanup whether sent together or as separate calls", () => {
  const lookup = "pgrep -x pi-gate-fixture | head -1 | xargs -r ps -o sid= -p | tr -d ' '";
  assert.equal(blockedToolCall("bash", { command: lookup }), undefined);
  for (const command of [`sid=$(${lookup})\nkill -TERM -"$sid"`, 'kill -TERM -"$sid"', "kill -TERM -419430400"]) {
    assert.equal(blockedToolCall("bash", { command }), "process signaling");
  }
});

test("checks run argv only in a Sigma Fixer session", () => {
  assert.equal(blockedToolCall("run", { command: ["kill", "-TERM", "419430400"] }, true), "process signaling");
  assert.equal(blockedToolCall("run", { command: "kill 0" }, true), "unrecognized Sigma verification command");
  assert.equal(blockedToolCall("run", { command: ["npm", "test"] }, true), undefined);
  assert.equal(blockedToolCall("run", { command: ["kill", "-TERM", "419430400"] }), undefined);
});

test("npm wrapper checks the exact script before calling the shell", () => {
  const launched: Array<[string, string[], object]> = [];
  const execute = (program: string, args: string[], options: object) => {
    launched.push([program, args, options]);
    return { status: 17 };
  };
  assert.deepEqual(runNpmScriptShell(["-c", `>/dev/null ${signal}`], "/bin/sh", execute), {
    code: 126, reason: "pi-gate blocked process signaling in a Sigma npm script",
  });
  assert.equal(runNpmScriptShell(["file.sh"], "/bin/sh", execute).code, 126);
  assert.deepEqual(launched, []);
  const safe = ["-c", `printf '%s' '${signal}'`, "fixture", "argument"];
  assert.deepEqual(runNpmScriptShell(safe, "/bin/sh", execute), { code: 17 });
  assert.deepEqual(launched, [["/bin/sh", safe, { stdio: "inherit" }]]);
});

test("checks Sigma starts but leaves status and other orchestration alone", () => {
  for (const tool of ["sigma_build", "sigma_job"]) {
    assert.ok(blockedToolCall(tool, { action: "start", argv: ["/usr/bin/systemctl", "--user", "stop", "niri.service"] }));
    assert.ok(blockedToolCall(tool, { action: "start", argv: ["kill", "0"] }));
    assert.ok(blockedToolCall(tool, { action: "start", argv: ["systemctl", 0] }));
    assert.equal(blockedToolCall(tool, { action: "start", argv: ["ninja", "-C", "build"] }), undefined);
    assert.equal(blockedToolCall(tool, { action: "status", id: "existing-job-id" }), undefined);
  }
  assert.equal(blockedToolCall("subagent", { task: "Review docs about systemctl stop" }), undefined);
  assert.equal(blockedArgv(["git", "diff", "--", "systemctl"]), undefined);
});
