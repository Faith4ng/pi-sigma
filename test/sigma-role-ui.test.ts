import assert from "node:assert/strict";
import { test } from "node:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth, type Input } from "@earendil-works/pi-tui";
import { THINKING_EFFORT_LEVELS, type ThinkingEffort } from "../runtime/model-default.ts";
import { defaultSettings, type RoleOverrides, type SettingsLanguage } from "../runtime/settings.ts";
import { SigmaSettingsUi, type SigmaUiCallbacks } from "../runtime/sigma-ui.ts";
import { ROLES, type SigmaRole } from "../runtime/types.ts";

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
    bg: (_color: string, text: string) => text,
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
    modelCandidates: () => options.candidates ?? ["alpha/fast-model", "beta/reasoner", "供应商/中文长模型"],
    notify: (message, level) => state.notices.push({ message, level }),
    requestRender: () => { state.renders++; },
    close: () => { state.closes++; },
  };
  const ui = new SigmaSettingsUi(callbacks);
  ui.focused = true;
  let row = 0;
  let role: SigmaRole = "explorer";
  let scope: "session" | "default" = "session";
  const move = (delta: number) => {
    for (let index = 0; index < Math.abs(delta); index++) ui.handleInput(delta > 0 ? DOWN : UP);
  };
  const field = (index: number) => { move(index - row); row = index; };
  const type = (text: string) => { for (const char of text) ui.handleInput(char); };
  return {
    ui, state, callbacks, field, type,
    text: (width = 180) => ui.render(width).join("\n"),
    chooseRole(next: SigmaRole) {
      field(0); ui.handleInput(ENTER);
      move(ROLES.indexOf(next) - ROLES.indexOf(role));
      ui.handleInput(ENTER); role = next;
    },
    chooseScope(next: "session" | "default") {
      field(1); ui.handleInput(ENTER);
      move(Number(next === "default") - Number(scope === "default"));
      ui.handleInput(ENTER); scope = next;
    },
    model(query: string) {
      field(2); ui.handleInput(ENTER); type(query); ui.handleInput(ENTER);
    },
    thinking(next: ThinkingEffort | undefined) {
      const values: (ThinkingEffort | undefined)[] = [undefined, ...THINKING_EFFORT_LEVELS];
      const current = (scope === "session" ? state.session : state.settings.roles)[role]?.thinking;
      field(3); ui.handleInput(ENTER);
      move(values.indexOf(next) - values.indexOf(current));
      ui.handleInput(ENTER);
    },
    clear() { field(4); ui.handleInput(" "); },
  };
}

test("roles starts with one role, session scope and explicit three-tier sources", () => {
  const f = fixture({ defaults: { explorer: { model: "alpha/default-model", thinking: "high" } } });
  const text = f.text();
  assert.match(text, /角色: explorer/);
  assert.match(text, /编辑范围: 当前会话/);
  assert.match(text, /默认配置: default-model\n  provider: alpha · 思考档位: high/);
  assert.match(text, /临时覆盖: \(沿用默认\)/);
  assert.match(text, /最终生效: default-model/);
  assert.match(text, /来源: 模型 ← 默认配置 · 思考档位 ← 默认配置/);
  assert.doesNotMatch(text, /explorer · 模型|fixer · 思考档位|档案/);
  assert.match(text, /reload\/恢复保留/);
  assert.match(text, /新会话不继承/);
  assert.doesNotMatch(text, /派发仍校验|resume 保留原模型/);
  f.field(2);
  assert.match(f.text(), /resume 保留原模型，除非显式指定/);
  assert.match(f.text(), /派发仍校验模型\/凭据/);
  assert.doesNotMatch(f.text(), /reload\/恢复保留/, "only the selected field's hint is expanded");
});

test("role and scope selectors do not write; tabs keep left/right and Tab navigation", () => {
  const f = fixture();
  f.chooseRole("fixer");
  f.chooseScope("default");
  assert.match(f.text(), /角色: fixer/);
  assert.match(f.text(), /编辑范围: 默认配置/);
  assert.equal(f.state.globalWrites.length + f.state.sessionWrites.length, 0);
  f.ui.handleInput(RIGHT);
  assert.match(f.text(), /\[调度上限\]/);
  f.ui.handleInput(LEFT);
  assert.match(f.text(), /角色: fixer/);
  assert.match(f.text(), /编辑范围: 默认配置/);
  f.ui.handleInput("\t");
  assert.match(f.text(), /\[调度上限\]/);
  f.ui.handleInput("\x1b[Z");
  assert.match(f.text(), /\[角色\]/);
  assert.ok(f.state.renders > 0);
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
  f.model("沿用默认");
  assert.deepEqual(f.state.session.explorer, { thinking: "low" });
  assert.match(f.text(), /来源: 模型 ← 默认配置 · 思考档位 ← 临时覆盖/);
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
  assert.match(f.text(), /保存默认不保证当前生效/);
  assert.match(f.text(), /最终生效: session-model\n  provider: beta · 思考档位: max/);
  assert.match(f.text(), /来源: 模型 ← 临时覆盖 · 思考档位 ← 临时覆盖/);
  f.model("父模型");
  assert.deepEqual(f.state.settings.roles.explorer, { thinking: "high" });
  f.thinking(undefined);
  assert.equal(f.state.settings.roles.explorer, undefined);
  assert.deepEqual(f.state.session, session);
});

test("clear removes only the selected role's session axes even in default scope", () => {
  const defaults: RoleOverrides = { fixer: { model: "alpha/default", thinking: "low" } };
  const f = fixture({ defaults, session: { explorer: { thinking: "high" }, fixer: { model: "beta/temp", thinking: "max" } } });
  f.chooseRole("fixer");
  f.chooseScope("default");
  f.clear();
  assert.deepEqual(f.state.session, { explorer: { thinking: "high" } });
  assert.deepEqual(f.state.settings.roles, defaults);
  assert.equal(f.state.globalWrites.length, 0);
  assert.equal(f.state.sessionWrites.length, 1);
  f.clear();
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
  assert.match(f.text(), /思考档位: low/);
  assert.doesNotMatch(f.text(), /fast-model/);
  assert.equal(f.state.globalWrites.length, 0);
});

test("partial failure while clearing refreshes live state without claiming rollback", () => {
  const f = fixture({ session: { explorer: { model: "beta/temp", thinking: "high" }, fixer: { thinking: "low" } } });
  f.state.sessionResult = "partial-failure";
  f.clear();
  assert.deepEqual(f.state.session, { fixer: { thinking: "low" } });
  assert.match(f.text(), /最终生效: parent-model/);
  assert.equal(f.state.globalWrites.length, 0);
  assert.ok(f.state.notices.every((notice) => notice.level === "warning"));
  assert.match(f.state.notices[0]!.message, /当前值可能已改变/);
});

test("model picker searches provider or model substring and shows separate provider", () => {
  const f = fixture();
  f.model("ALPHA");
  assert.equal(f.state.session.explorer?.model, "alpha/fast-model");
  f.field(2); f.ui.handleInput(" "); f.type("reason");
  const text = f.text();
  assert.match(text, /reasoner/);
  assert.match(text, /provider: beta/);
  assert.doesNotMatch(text, /fast-model/);
  f.ui.handleInput(ENTER);
  assert.equal(f.state.session.explorer?.model, "beta/reasoner");
});

test("cancel/no-match never saves; q belongs to search and Esc returns before closing", () => {
  const f = fixture();
  f.field(2); f.ui.handleInput(ENTER); f.type("q-no-such-model");
  assert.match(f.text(), /无匹配项/);
  f.ui.handleInput(ENTER);
  assert.equal(f.state.sessionWrites.length, 0);
  assert.equal(f.state.closes, 0);
  f.ui.handleInput(ESC);
  assert.match(f.text(), /编辑范围: 当前会话/);
  assert.equal(f.state.closes, 0);
  f.field(0); f.ui.handleInput(ENTER); f.ui.handleInput(DOWN); f.ui.handleInput(ESC);
  assert.match(f.text(), /角色: explorer/);
  f.field(1); f.ui.handleInput(ENTER); f.ui.handleInput(DOWN); f.ui.handleInput(ESC);
  assert.match(f.text(), /编辑范围: 当前会话/);
  f.field(3); f.ui.handleInput(ENTER); f.ui.handleInput(DOWN); f.ui.handleInput(ESC);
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
    assert.ok(f.state.events.slice(commitAt + 1).includes("getSessionRoles"), "must re-read even before the next render");
    assert.equal(f.state.globalWrites.length, 0);
    assert.ok(f.state.notices.length > 0);
    assert.ok(f.state.notices.every((notice) => notice.level === "warning"));
    assert.match(f.state.notices[0]!.message, /当前值可能已改变/);
    assert.doesNotMatch(f.state.notices[0]!.message, /保留原有|成功/);
    const text = f.text();
    if (result === "partial-failure") {
      assert.equal(f.state.session.explorer?.model, "beta/reasoner");
      assert.match(text, /最终生效: reasoner/);
      assert.match(text, /来源: 模型 ← 临时覆盖/);
    } else {
      assert.equal(f.state.session.explorer, undefined);
      assert.match(text, /最终生效: parent-model/);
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
  assert.match(f.text(), /最终生效: old-model/);
  assert.ok(f.state.notices.every((notice) => notice.level === "warning"));
});

test("parent/model-default sources and thinking-only inert state are explicit", () => {
  const f = fixture({ parent: "parent/model:medium" });
  assert.match(f.text(), /来源: 模型 ← 父模型 · 思考档位 ← 模型默认/);
  assert.match(f.text(), /最终生效: model\n  provider: parent · 思考档位: medium/);
  const inert = fixture({ parent: null, session: { explorer: { thinking: "high" } } });
  assert.match(inert.text(), /没有模型可挂载/);
  assert.match(inert.text(), /来源: 模型 ← 无 · 思考档位 ← 临时覆盖/);
  assert.ok(inert.ui.render(80).length <= 24, "both warnings still fit");
});

test("English labels, inheritance and lifecycle text follow the existing language setting", () => {
  const f = fixture({ language: "en", session: { explorer: { thinking: "high" } } });
  const text = f.text();
  assert.match(text, /Scope: Current session/);
  assert.match(text, /Session override/);
  assert.match(text, /source: Model ← parent · Thinking ← session/);
  assert.match(text, /survives reload\/resume/);
  assert.match(text, /saving defaults may not change effective values/);
  f.chooseScope("default");
  assert.match(f.text(), /Scope: Default config/);
  assert.match(f.text(), /Model: \(parent model\)/);
  assert.match(f.text(), /Thinking: \(model default\)/);
  f.field(2); f.ui.handleInput(ENTER); f.type("nothing-matches");
  assert.match(f.text(), /no match/);
});

for (const language of ["zh", "en"] as const) {
  test(`${language}: masked role page fits 80x24 with all five fields and keyboard hints`, () => {
    const f = fixture({
      language,
      defaults: { explorer: { model: "alpha/default-model", thinking: "high" } },
      session: { explorer: { model: "beta/session-model", thinking: "low" } },
    });
    const labels = language === "zh"
      ? ["角色:", "编辑范围:", "模型:", "思考档位:", "清除本角色临时覆盖:"]
      : ["Role:", "Scope:", "Model:", "Thinking:", "Clear this role's session overrides:"];
    for (const scope of ["session", "default"] as const) {
      f.chooseScope(scope);
      for (let field = 0; field < 5; field++) {
        f.field(field);
        for (const width of [80, 40]) {
          const lines = f.ui.render(width);
          assert.ok(lines.length <= 24, `${language}/${scope}/${field}/${width}: ${lines.length} lines`);
          for (const line of lines) assert.ok(visibleWidth(line) <= width);
          const rows = lines.slice(4, 9);
          assert.equal(rows.length, 5);
          if (width === 80) labels.forEach((label, index) => assert.ok(rows[index]!.includes(label), label));
          const text = lines.join("\n");
          for (const key of ["Tab", "←/→", "↑/↓", "Enter/Space", "Esc/q"]) assert.ok(text.includes(key), key);
          assert.match(text, /default-model/);
          assert.match(text, /session-model/);
          assert.match(text, /provider: beta/);
          if (width === 80) {
            assert.match(text, language === "zh"
              ? /来源: 模型 ← 临时覆盖 · 思考档位 ← 临时覆盖/
              : /source: Model ← session · Thinking ← session/);
            assert.match(text, language === "zh"
              ? /保存默认不保证当前生效/
              : /saving defaults may not change effective values/);
          }
          assert.match(lines.at(-1)!, /^─+$/, "height includes the closing border");
        }
        // At 40 columns the four editable fields remain keyboard-reachable.
        if (field < 4) {
          f.ui.handleInput(ENTER);
          assert.ok(f.ui.render(40).length > 0);
          f.ui.handleInput(ESC);
          assert.equal(f.state.closes, 0);
        }
      }
    }
    assert.equal(f.state.globalWrites.length + f.state.sessionWrites.length, 0);
  });
}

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
  for (const index of [0, 1, 2, 3]) {
    f.field(index); f.ui.handleInput(ENTER); check(); f.ui.handleInput(ESC);
  }
  f.field(2); f.ui.handleInput(ENTER); f.type("中文模型"); check();
  f.ui.handleInput(ENTER);
  assert.equal(f.state.session.explorer?.model, long);
  f.state.palette = "plain";
  f.ui.invalidate();
  assert.doesNotMatch(f.text(), /\x1b\[35m/, "theme-colored strings must not be cached");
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
  f.field(2); f.ui.handleInput(ENTER);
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
