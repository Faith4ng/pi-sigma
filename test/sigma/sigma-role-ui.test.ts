import assert from "node:assert/strict";
import { test } from "node:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth, type Input } from "@earendil-works/pi-tui";
import { THINKING_EFFORT_LEVELS, type ThinkingEffort } from "../../runtime/sigma/model-default.ts";
import { defaultSettings, type RoleOverrides, type SettingsLanguage } from "../../runtime/sigma/settings.ts";
import { SigmaSettingsUi, type SigmaUiCallbacks } from "../../runtime/sigma/sigma-ui.ts";
import { ROLES, type SigmaRole } from "../../runtime/sigma/roles.ts";

const DOWN = "\x1b[B";
const UP = "\x1b[A";
const ENTER = "\r";
const ESC = "\x1b";
const RIGHT = "\x1b[C";
const LEFT = "\x1b[D";

/** In-memory UI fixture only: no session files, registry, command or global IO. */
function fixture(options: {
  language?: SettingsLanguage;
  defaults?: RoleOverrides;
  session?: RoleOverrides;
  parent?: string | null;
  candidates?: string[];
} = {}) {
  const state = {
    settings: { ...defaultSettings(), language: options.language ?? "zh", roles: structuredClone(options.defaults ?? {}) },
    session: structuredClone(options.session ?? {}),
    sessionResult: "success" as "success" | "failure" | "partial-failure",
    globalResult: true,
    globalWrites: [] as { roles: RoleOverrides; key?: string }[],
    sessionWrites: [] as RoleOverrides[],
    notices: [] as { message: string; level: string }[],
    events: [] as string[],
    renders: 0,
    closes: 0,
    palette: "plain",
  };
  const theme = {
    fg: (_color: string, text: string) => state.palette === "plain" ? text : `\x1b[35m${text}\x1b[0m`,
    bg: (color: string, text: string) => state.palette === "colored" && color === "customMessageBg" ? `\x1b[44m${text}\x1b[49m` : text,
    bold: (text: string) => text,
  } as unknown as Theme;
  const callbacks: SigmaUiCallbacks = {
    theme, configPath: "fixture/中文/pi-sigma.json",
    getSettings: () => { state.events.push("getSettings"); return state.settings; },
    commit: (next, key) => {
      state.globalWrites.push({ roles: structuredClone(next.roles), key });
      if (state.globalResult) state.settings = next;
      return state.globalResult;
    },
    getSessionRoles: () => { state.events.push("getSessionRoles"); return state.session; },
    commitSessionRoles: (next) => {
      state.events.push("commitSessionRoles");
      state.sessionWrites.push(structuredClone(next));
      if (state.sessionResult !== "failure") state.session = next;
      return state.sessionResult === "success";
    },
    parentModel: () => options.parent === null ? undefined : options.parent ?? "parent-provider/parent-model",
    modelCandidates: () => { state.events.push("modelCandidates"); return options.candidates ?? ["alpha/fast-model", "beta/reasoner", "供应商/中文长模型"]; },
    notify: (message, level) => state.notices.push({ message, level }),
    requestRender: () => { state.renders++; },
    close: () => { state.closes++; },
  };
  const ui = new SigmaSettingsUi(callbacks);
  ui.focused = true;
  let role: SigmaRole = "explorer";
  let scope: "session" | "default" = "session";
  const move = (delta: number) => {
    for (let index = 0; index < Math.abs(delta); index++) ui.handleInput(delta > 0 ? DOWN : UP);
  };
  const type = (text: string) => { for (const char of text) ui.handleInput(char); };
  return {
    ui, state, callbacks, type,
    text: (width = 180) => ui.render(width).map((line) => line.trimEnd()).join("\n"),
    chooseRole(next: SigmaRole) {
      move(ROLES.indexOf(next) - ROLES.indexOf(role));
      role = next;
    },
    chooseScope(next: "session" | "default") {
      if (next !== scope) ui.handleInput("s");
      scope = next;
    },
    model(query: string) {
      ui.handleInput(ENTER); type(query); ui.handleInput(ENTER);
    },
    thinking(next: ThinkingEffort | undefined) {
      const values: (ThinkingEffort | undefined)[] = [undefined, ...THINKING_EFFORT_LEVELS];
      const current = (scope === "session" ? state.session : state.settings.roles)[role]?.thinking;
      ui.handleInput("t");
      move(values.indexOf(next) - values.indexOf(current));
      ui.handleInput(ENTER);
    },
    clear() { ui.handleInput("r"); ui.handleInput(ENTER); },
  };
}

test("roles starts with all three rows, session scope and a selected-role preview", () => {
  const f = fixture({ defaults: { explorer: { model: "alpha/default-model", thinking: "high" } } });
  const text = f.text();
  assert.match(text, /编辑范围: 当前会话/);
  for (const role of ROLES) assert.match(text, new RegExp(`^(› |  )${role}\\s+继承\\s+继承$`, "m"));
  assert.match(text, /^› explorer\s/m);
  assert.match(text, /配置预览: alpha\/default-model \(默认配置\) · 思考档位: high \(默认配置\)/);
  assert.equal(f.state.events.filter((event) => event === "getSessionRoles").length, 1);
  assert.ok(!f.state.events.includes("modelCandidates"), "opening the overview does not enumerate models");
});

test("selecting a role and toggling scope do not write; tabs preserve both", () => {
  const f = fixture();
  f.chooseRole("fixer");
  f.chooseScope("default");
  assert.match(f.text(), /^› fixer\s/m);
  assert.match(f.text(), /编辑范围: 默认配置（全局）/);
  f.ui.handleInput(RIGHT);
  assert.match(f.text(), /\[调度上限\]/);
  f.ui.handleInput(LEFT);
  assert.match(f.text(), /^› fixer\s/m);
  assert.match(f.text(), /编辑范围: 默认配置（全局）/);
  f.ui.handleInput("\t");
  assert.match(f.text(), /\[调度上限\]/);
  f.ui.handleInput("\x1b[Z");
  assert.match(f.text(), /\[角色\]/);
  f.ui.handleInput(ENTER);
  assert.match(f.text(), /fixer · 模型/);
  assert.match(f.text(), /编辑范围: 默认配置（全局）/);
  f.ui.handleInput(ESC);
  f.ui.handleInput("t");
  assert.match(f.text(), /fixer · 思考档位/);
  f.ui.handleInput(ESC);
  assert.equal(f.state.globalWrites.length + f.state.sessionWrites.length, 0);
  assert.match(new SigmaSettingsUi(f.callbacks).render(80).join("\n"), /编辑范围: 当前会话/);
});

test("session writes are isolated from defaults and other roles, with independent axes", () => {
  const defaults: RoleOverrides = { explorer: { model: "alpha/default", thinking: "high" } };
  const f = fixture({ defaults, session: { fixer: { model: "beta/other" } } });
  const globalReads = f.state.events.filter((event) => event === "getSettings").length;
  f.model("REASONER");
  f.thinking("low");
  assert.deepEqual(f.state.session, { explorer: { model: "beta/reasoner", thinking: "low" }, fixer: { model: "beta/other" } });
  assert.deepEqual(f.state.settings.roles, defaults);
  assert.equal(f.state.globalWrites.length, 0);
  assert.equal(f.state.events.filter((event) => event === "getSettings").length, globalReads);
  f.model("继承");
  assert.deepEqual(f.state.session.explorer, { thinking: "low" });
  assert.match(f.text(), /配置预览: alpha\/default \(默认配置\) · 思考档位: low \(会话覆盖\)/);
  f.thinking(undefined);
  assert.equal(f.state.session.explorer, undefined);
  assert.deepEqual(f.state.session.fixer, { model: "beta/other" });
});

test("default scope saves only global config; masked defaults never claim immediate effect", () => {
  const session: RoleOverrides = { explorer: { model: "beta/session-model", thinking: "max" } };
  const f = fixture({ session });
  f.chooseScope("default");
  f.model("fast-model");
  f.thinking("high");
  assert.deepEqual(f.state.settings.roles.explorer, { model: "alpha/fast-model", thinking: "high" });
  assert.deepEqual(f.state.session, session);
  assert.equal(f.state.sessionWrites.length, 0);
  assert.deepEqual(f.state.globalWrites.map((write) => write.key), ["roles.explorer.model", "roles.explorer.thinking"]);
  assert.match(f.text(), /^› explorer\s+\* alpha\/fast-model\s+\* high$/m);
  assert.match(f.text(), /默认配置（全局） · \* 会话覆盖/);
  assert.match(f.text(), /配置预览: beta\/session-model \(会话覆盖\) · 思考档位: max \(会话覆盖\)/);
  f.model("父模型");
  assert.deepEqual(f.state.settings.roles.explorer, { thinking: "high" });
  f.thinking(undefined);
  assert.equal(f.state.settings.roles.explorer, undefined);
  assert.deepEqual(f.state.session, session);
});

test("clear requires confirmation and only removes the selected role's session axes", () => {
  const defaults: RoleOverrides = { fixer: { model: "alpha/default", thinking: "low" } };
  const f = fixture({ defaults, session: { explorer: { thinking: "high" }, fixer: { model: "beta/temp", thinking: "max" } } });
  f.chooseRole("fixer");
  f.chooseScope("default");
  f.ui.handleInput("r");
  assert.match(f.text(), /fixer · 清除本角色的会话覆盖/);
  f.ui.handleInput(ESC);
  assert.match(f.text(), /^› fixer\s/m);
  assert.equal(f.state.sessionWrites.length, 0);
  f.clear();
  assert.deepEqual(f.state.session, { explorer: { thinking: "high" } });
  assert.deepEqual(f.state.settings.roles, defaults);
  assert.equal(f.state.globalWrites.length, 0);
  assert.equal(f.state.sessionWrites.length, 1);
  f.ui.handleInput("r");
  assert.equal(f.state.sessionWrites.length, 1, "empty clear is not a write");
  assert.match(f.state.notices.at(-1)!.message, /没有临时覆盖/);
});

test("editing another role preserves prior role values and the default/session boundary", () => {
  const f = fixture({ session: { explorer: { thinking: "low" } } });
  f.chooseRole("librarian");
  f.model("fast-model");
  f.thinking("max");
  assert.deepEqual(f.state.session, { explorer: { thinking: "low" }, librarian: { model: "alpha/fast-model", thinking: "max" } });
  f.chooseRole("explorer");
  assert.match(f.text(), /^› explorer\s+继承\s+low$/m);
  assert.match(f.text(), /^  librarian\s+alpha\/fast-model\s+max$/m);
  assert.equal(f.state.globalWrites.length, 0);
});

test("partial failure while clearing refreshes live state without claiming rollback", () => {
  const f = fixture({ session: { explorer: { model: "beta/temp", thinking: "high" }, fixer: { thinking: "low" } } });
  f.state.sessionResult = "partial-failure";
  f.clear();
  assert.deepEqual(f.state.session, { fixer: { thinking: "low" } });
  assert.match(f.text(), /配置预览: parent-provider\/parent-model/);
  assert.equal(f.state.globalWrites.length, 0);
  assert.ok(f.state.notices.every((notice) => notice.level === "warning"));
  assert.match(f.state.notices[0]!.message, /当前值可能已改变/);
});

test("model picker searches provider or model substring without rebuilding the catalogue", () => {
  const f = fixture();
  f.model("ALPHA");
  assert.equal(f.state.session.explorer?.model, "alpha/fast-model");
  f.ui.handleInput(" "); f.type("reason");
  const text = f.text();
  assert.match(text, /reasoner/);
  assert.match(text, /provider: beta/);
  assert.doesNotMatch(text, /fast-model/);
  assert.equal(f.state.events.filter((event) => event === "modelCandidates").length, 2, "read once per picker open");
  f.ui.handleInput(ENTER);
  assert.equal(f.state.session.explorer?.model, "beta/reasoner");
});

test("inheritance and a session pin to the same model are separate choices", () => {
  const model = "alpha/shared";
  const f = fixture({
    defaults: { explorer: { model, thinking: "high" } },
    session: { explorer: { model, thinking: "low" } },
    candidates: [model],
  });
  f.ui.handleInput(ENTER);
  assert.match(f.text(40), /继承 → \[默认配置\] shared/);
  assert.match(f.text(40), /\[会话覆盖\] \[默认配置\] shared/);
  f.type("继承");
  f.ui.handleInput(ENTER);
  assert.deepEqual(f.state.session.explorer, { thinking: "low" });

  f.ui.handleInput(ENTER);
  f.type(model);
  assert.match(f.text(), /继承 → \[默认配置\] shared/);
  f.ui.handleInput(ENTER);
  assert.deepEqual(f.state.session.explorer, { model, thinking: "low" }, "typing the model selects the explicit candidate");
  assert.deepEqual(f.state.settings.roles.explorer, { model, thinking: "high" });
});

test("the model picker shows inheritance and session overrides outside the candidate list", () => {
  const f = fixture({
    defaults: { explorer: { model: "saved/default" } },
    session: { explorer: { model: "scoped-out/override" } },
    candidates: ["alpha/fast-model"],
  });
  f.ui.handleInput(ENTER);
  f.type("saved/default");
  assert.match(f.text(), /继承 → \[默认配置\] default/);
  assert.match(f.text(), /provider: saved/);
  f.ui.handleInput(ESC);

  f.chooseScope("default");
  f.ui.handleInput(ENTER);
  assert.match(f.text(), /继承 → \[父模型\] parent-model/);
  assert.match(f.text(), /会话覆盖（不在当前候选中）：scoped-out\/override/);
  f.type("scoped-out/override");
  assert.match(f.text(), /无匹配项/);
  f.ui.handleInput(ENTER);
  assert.equal(f.state.globalWrites.length + f.state.sessionWrites.length, 0);
});

test("cancel/no-match never saves; shortcuts belong to search until Esc", () => {
  const f = fixture();
  f.ui.handleInput(ENTER); f.type("qrst-no-such-model");
  assert.match(f.text(), /无匹配项/);
  f.ui.handleInput(ENTER);
  assert.equal(f.state.sessionWrites.length, 0);
  assert.equal(f.state.closes, 0);
  f.ui.handleInput(ESC);
  assert.match(f.text(), /编辑范围: 当前会话/);
  assert.match(f.text(), /^› explorer\s/m);
  assert.equal(f.state.closes, 0);
  f.ui.handleInput("t"); f.ui.handleInput(DOWN); f.ui.handleInput(ESC);
  assert.equal(f.state.sessionWrites.length + f.state.globalWrites.length, 0);
  f.ui.handleInput(ESC);
  assert.equal(f.state.closes, 1);
});

for (const result of ["failure", "partial-failure"] as const) {
  test(`session ${result} re-reads actual live state without a success notification`, () => {
    const f = fixture();
    f.state.sessionResult = result;
    f.model("reasoner");
    const commitAt = f.state.events.lastIndexOf("commitSessionRoles");
    assert.ok(commitAt >= 0);
    const text = f.text();
    assert.ok(f.state.events.slice(commitAt + 1).includes("getSessionRoles"), "the overview re-reads live values");
    assert.equal(f.state.globalWrites.length, 0);
    assert.ok(f.state.notices.length > 0);
    assert.ok(f.state.notices.every((notice) => notice.level === "warning"));
    assert.match(f.state.notices[0]!.message, /当前值可能已改变/);
    assert.doesNotMatch(f.state.notices[0]!.message, /保留原有|成功/);
    if (result === "partial-failure") {
      assert.equal(f.state.session.explorer?.model, "beta/reasoner");
      assert.match(text, /配置预览: beta\/reasoner \(会话覆盖\)/);
    } else {
      assert.equal(f.state.session.explorer, undefined);
      assert.match(text, /配置预览: parent-provider\/parent-model/);
    }
  });
}

test("failed default save re-reads persisted settings and never changes session", () => {
  const f = fixture({ defaults: { explorer: { model: "old/old-model" } } });
  f.state.globalResult = false;
  f.chooseScope("default");
  const reads = f.state.events.filter((event) => event === "getSettings").length;
  f.model("reasoner");
  assert.ok(f.state.events.filter((event) => event === "getSettings").length > reads);
  assert.equal(f.state.settings.roles.explorer?.model, "old/old-model");
  assert.equal(f.state.sessionWrites.length, 0);
  assert.match(f.text(), /配置预览: old\/old-model/);
  assert.ok(f.state.notices.every((notice) => notice.level === "warning"));
});

test("parent/model-default sources and thinking-only inert state are explicit", () => {
  const f = fixture({ parent: "parent/model:medium" });
  assert.match(f.text(), /配置预览: parent\/model \(父模型\) · 思考档位: medium \(模型默认\)/);
  const inert = fixture({ parent: null, session: { explorer: { thinking: "high" } } });
  assert.match(inert.text(), /未生效：无模型/);
  assert.match(inert.text(), /思考档位: high \(会话覆盖\)/);
  inert.ui.handleInput(ENTER);
  assert.match(inert.text(), /继承 → \(pi 默认\)/);
});

test("English labels mark only the masked axis and show what the model inherits", () => {
  const f = fixture({ language: "en", session: { explorer: { thinking: "high" } } });
  assert.match(f.text(), /Scope: Current session/);
  assert.match(f.text(), /Config preview: parent-provider\/parent-model \(Parent model\) · Thinking: high \(Session override\)/);
  f.chooseScope("default");
  assert.match(f.text(), /Scope: Default config \(global\)/);
  assert.match(f.text(), /^› explorer\s+Inherit\s+\* Inherit$/m);
  f.ui.handleInput(ENTER);
  assert.match(f.text(), /Inherit → \[Parent model\] parent-model/);
  f.type("nothing-matches");
  assert.match(f.text(), /no match/);
});

for (const language of ["zh", "en"] as const) {
  test(`${language}: all roles and primary shortcuts fit 40- and 80-column terminals`, () => {
    const f = fixture({
      language,
      defaults: { explorer: { model: "alpha/default-model", thinking: "high" } },
      session: { explorer: { model: "beta/session-model", thinking: "low" } },
    });
    for (const scope of ["session", "default"] as const) {
      f.chooseScope(scope);
      for (const width of [40, 80]) {
        const lines = f.ui.render(width);
        const text = lines.join("\n");
        assert.equal(lines.length, 10, `${language}/${scope}/${width}`);
        for (const line of lines) assert.ok(visibleWidth(line) <= width);
        for (const role of ROLES) assert.match(text, new RegExp(`^(› |  )${role}\\s`, "m"));
        for (const key of ["Tab/←/→", "↑/↓", "Enter", "t ", "s ", "r ", "Esc/q"]) assert.ok(text.includes(key), key);
        assert.match(text, scope === "default" ? /\* high/ : /low/);
        assert.match(text, language === "zh" ? /思考档位: low \(会话覆盖\)/ : /Thinking: low \(Session override\)/);
        assert.match(lines.at(-1)!, /^─+$/);
      }
    }
    assert.equal(f.state.globalWrites.length + f.state.sessionWrites.length, 0);
  });
}

test("background covers the full panel, including blank rows and padding after a style reset", () => {
  const f = fixture();
  f.state.palette = "colored";
  const width = 100;
  const lines = f.ui.render(width);
  assert.ok(lines.every((line) => line.startsWith("\x1b[44m") && visibleWidth(line) === width));
  assert.match(lines[0]!, /\x1b\[35mPi Sigma 设置/);
  assert.match(lines[0]!, /\x1b\[0m\x1b\[44m +\x1b\[49m$/);
  assert.ok(lines.includes(`\x1b[44m${" ".repeat(width)}\x1b[49m`));
});

test("edits and long or empty model results keep the same height and footer", () => {
  const f = fixture({
    defaults: { explorer: { model: "saved/default" } },
    session: { explorer: { model: "outside/override" } },
    candidates: Array.from({ length: 20 }, (_, index) => `catalogue/model-${index + 1}`),
  });
  const frame = (hint: RegExp) => {
    const lines = f.ui.render(80);
    assert.equal(lines.length, 10);
    assert.match(lines.at(-2)!, hint);
    assert.match(lines.at(-1)!, /^─+$/);
    return lines;
  };
  frame(/Esc\/q/);
  f.chooseScope("default");
  f.ui.handleInput(ENTER);
  frame(/Enter 应用 · Esc 返回/);
  for (let index = 0; index < 19; index++) f.ui.handleInput(DOWN);
  const scrolled = frame(/Enter 应用 · Esc 返回/);
  assert.equal(scrolled.filter((line) => line.includes("model-19")).length, 2, "the selected row and its detail are both visible");
  assert.match(scrolled.join("\n"), /\(21\/22\)/);
  assert.match(scrolled.join("\n"), /不在当前候选中.*outside\/override/);
  f.type("no-match");
  assert.match(frame(/Enter 应用 · Esc 返回/).join("\n"), /无匹配项/);
  f.ui.handleInput(ESC);
  frame(/Esc\/q/);
  f.ui.handleInput("t");
  for (let index = 0; index < 6; index++) f.ui.handleInput(DOWN);
  assert.match(frame(/Enter\/Space 应用 · Esc 返回/).join("\n"), /xhigh/);
  f.ui.handleInput(ESC);
  f.ui.handleInput("r");
  frame(/Enter 清除会话值 · Esc 返回/);
  f.ui.handleInput(ESC);
  f.ui.handleInput(RIGHT);
  frame(/\(1\/7\)/);
  f.ui.handleInput(ENTER);
  frame(/Enter 应用 · Esc 取消/);
  f.ui.handleInput(ESC);
  assert.equal(f.state.globalWrites.length + f.state.sessionWrites.length, 0);
});

test("Chinese, long model/provider ids, ANSI theme and all picker views obey render width", () => {
  const long = `供应商${"很长".repeat(30)}/中文模型${"模型".repeat(60)}`;
  const f = fixture({ defaults: { explorer: { model: long } }, candidates: [long] });
  const check = () => {
    for (const width of [0, 1, 2, 7, 18, 40, 64, 100]) {
      for (const line of f.ui.render(width)) assert.ok(visibleWidth(line) <= width, `${visibleWidth(line)} > ${width}`);
    }
  };
  check();
  f.state.palette = "colored";
  f.ui.invalidate();
  assert.match(f.text(), /\x1b\[35m/);
  check();
  f.ui.handleInput("t"); check(); f.ui.handleInput(ESC);
  f.ui.handleInput(ENTER); check(); f.type("中文模型"); check();
  f.ui.handleInput(ENTER);
  assert.equal(f.state.session.explorer?.model, long);
  f.state.palette = "plain";
  f.ui.invalidate();
  assert.doesNotMatch(f.text(), /\x1b\[(35|44)m/, "theme-colored strings must not be cached");
});

test("edits invalidate the component and request rendering, including failed saves", () => {
  const f = fixture();
  let invalidations = 0;
  const invalidate = f.ui.invalidate.bind(f.ui);
  f.ui.invalidate = () => { invalidations++; invalidate(); };
  f.state.sessionResult = "failure";
  f.model("reasoner");
  assert.ok(invalidations > 0);
  assert.equal(invalidations, f.state.renders);
});

test("Focusable propagates to search Input on creation, focus changes and dismissal", () => {
  const f = fixture();
  f.ui.focused = false;
  f.ui.handleInput(ENTER);
  // Narrow white-box assertion: Input focus is the SDK's IME contract.
  const internal = f.ui as unknown as { rolePicker?: { input?: Input } };
  const input = internal.rolePicker?.input;
  assert.ok(input);
  assert.equal(input.focused, false);
  f.ui.focused = true;
  assert.equal(input.focused, true);
  f.type("reasoner");
  assert.equal(input.focused, true);
  f.ui.focused = false;
  assert.equal(input.focused, false);
  f.ui.focused = true;
  f.ui.handleInput(ESC);
  assert.equal(input.focused, false);
  assert.equal(internal.rolePicker, undefined);
  assert.ok(f.state.renders > 0);
});
