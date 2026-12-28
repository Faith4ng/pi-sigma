import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { THINKING_EFFORT_LEVELS } from "../runtime/sigma/model-default.ts";

/** Real keyboard operations; callers bind every operation to one owned pane. */
export async function exerciseRoleAxes(options: {
  command: (text: string) => Promise<void>;
  key: (value: string) => Promise<void>;
  screen: () => Promise<string>;
  inspect: () => Promise<any>;
  until: (check: () => boolean | Promise<boolean>) => Promise<void>;
  model: string;
  configPath: string;
  pass: (name: string) => void;
}): Promise<void> {
  const { command, key, screen, inspect, until, model, configPath, pass } = options;
  const file = () => existsSync(configPath) ? readFileSync(configPath, "utf8") : undefined;
  const open = async () => { await command("/pi-sigma"); await until(async () => /Pi Sigma/.test(await screen())); };
  const modelPicker = async () => {
    await key("enter");
    await until(async () => /输入以筛选|type to filter/i.test(await screen()));
    for (const char of model) await key(char);
    await key("enter");
  };
  const before = file();
  await open();
  await key("enter"); await key("down"); await key("enter"); // librarian
  await key("down"); await key("down"); await key("down"); // thinking
  await key("enter"); await key("down"); await key("enter"); // off
  await key("esc");
  const independent = await inspect();
  assert.equal(independent.roles.librarian.thinking, "off");
  assert.equal(independent.roles.librarian.model, undefined);
  assert.equal(independent.roles.explorer.model, model);
  assert.equal(file(), before);
  pass("real role UI edits a second role's thinking axis without copying the model axis or changing defaults");

  await open();
  await key("down"); await key("enter"); await key("down"); await key("enter"); // default scope
  await key("down"); await modelPicker();
  await key("down"); await key("enter");
  const choices = [undefined, ...THINKING_EFFORT_LEVELS];
  const currentThinking = JSON.parse(file()!).roles.explorer.thinking;
  const currentIndex = choices.indexOf(currentThinking), targetIndex = choices.indexOf("high");
  const down = (targetIndex - currentIndex + choices.length) % choices.length;
  const up = (currentIndex - targetIndex + choices.length) % choices.length;
  for (let i = 0; i < Math.min(up, down); i++) await key(up < down ? "up" : "down");
  await key("enter"); // high
  await until(async () => /临时覆盖优先|Session overrides take precedence/i.test(await screen()));
  const defaults = JSON.parse(file()!);
  assert.deepEqual(defaults.roles.explorer, { model, thinking: "high" });
  pass("real role UI saves independent persistent axes and displays the session-shadowing warning");

  // Back to session scope, then clear only explorer's temporary values.
  await key("up"); await key("up"); await key("enter"); await key("up"); await key("enter");
  await key("down"); await key("down"); await key("down"); await key("enter");
  await key("esc");
  const cleared = await inspect();
  assert.equal(cleared.roles.explorer, undefined);
  assert.equal(cleared.roles.librarian.thinking, "off");
  assert.deepEqual(JSON.parse(file()!).roles.explorer, { model, thinking: "high" });
  pass("real clear-session action preserves another role and the saved persistent defaults");

  // Restore explorer's temporary model for the later reload/resume/fork checks.
  await open(); await key("down"); await key("down"); await modelPicker();
  await key("tab");
  await until(async () => /并发子任务上限|Concurrent children/.test(await screen()));
  await key("esc");
  const restored = await inspect();
  assert.equal(restored.roles.explorer.model, model);
  assert.equal(restored.roles.librarian.thinking, "off");
  assert.deepEqual(JSON.parse(file()!).roles.explorer, { model, thinking: "high" });
  pass("real tab navigation preserves role edits while non-role tabs remain usable");
}
