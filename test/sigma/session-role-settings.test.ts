import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import {
  SESSION_ROLE_CUSTOM_TYPE,
  SESSION_ROLE_VERSION,
  readSessionRoleOverrides,
  writeSessionRoleOverrides,
  type AppendEntryTarget,
  type SessionEntriesSource,
} from "../../runtime/sigma/session-role-settings.ts";
import { tempDir, test } from "../temp-dir.ts";

/**
 * Temporary, session-local role overrides. These tests use hand-built session
 * entries only — no real session file, no JSONL, no `ctx`.
 */

type SessionEntry = ReturnType<ExtensionCommandContext["sessionManager"]["getEntries"]>[number];
type CustomEntry = Extract<SessionEntry, { type: "custom" }>;
const message: SessionEntry = {
  type: "message", id: "message", parentId: null, timestamp: "2026-01-01T00:00:00.000Z",
  message: { role: "user", content: "Synthetic fixture", timestamp: 0 },
};

/** Shallow copy like pi; the path is metadata, never an actual session read. */
function manager(sessionId: string, entries: SessionEntry[], file: string | null = "/fixture/parent.jsonl") {
  return {
    getSessionId: () => sessionId,
    getEntries: () => entries.slice(),
    getSessionFile: () => file,
  };
}

function record(ownerSessionId: string, roles: unknown, overrides: Partial<CustomEntry> = {}): CustomEntry {
  return {
    type: "custom",
    customType: SESSION_ROLE_CUSTOM_TYPE,
    data: { version: SESSION_ROLE_VERSION, ownerSessionId, roles },
    id: overrides.id ?? "entry",
    parentId: overrides.parentId ?? null,
    timestamp: overrides.timestamp ?? "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

test("no matching entry reads as no temporary overrides", () => {
  assert.deepEqual(readSessionRoleOverrides(manager("s1", [])), {});
});

test("the latest record owned by the current session wins", () => {
  const entries = [
    record("s1", { explorer: { model: "a/one" } }, { id: "old" }),
    record("s1", { explorer: { model: "a/two" }, fixer: { thinking: "max" } }, { id: "new" }),
  ];
  assert.deepEqual(readSessionRoleOverrides(manager("s1", entries)), {
    explorer: { model: "a/two" },
    fixer: { thinking: "max" },
  });
});

test("a record survives a manager rebuild with the same session id (reload/resume)", () => {
  const entries = [record("s1", { librarian: { model: "p/m", thinking: "high" } }, { id: "e1" })];
  const expected = { librarian: { model: "p/m", thinking: "high" } };
  assert.deepEqual(readSessionRoleOverrides(manager("s1", entries)), expected);
  // Reload rebuilds the manager; restore also reconstructs serialized entries.
  assert.deepEqual(readSessionRoleOverrides(manager("s1", entries.slice())), expected);
  assert.deepEqual(readSessionRoleOverrides(manager("s1", JSON.parse(JSON.stringify(entries)))), expected);
});

test("a fork/new session id does not inherit the source session's temporary value", () => {
  // A fork copies the entries verbatim but mints a new session id; the owner
  // stamp is what keeps the copy from applying.
  const entries = [record("s1", { explorer: { model: "a/one" } }, { id: "forked" })];
  assert.deepEqual(readSessionRoleOverrides(manager("s1", entries)), { explorer: { model: "a/one" } });
  assert.deepEqual(readSessionRoleOverrides(manager("s2", entries)), {});
});

test("another session's newer record does not poison this session's read", () => {
  // Branch navigation can leave foreign-branch records interleaved; only the
  // owner's records are considered, and they are scanned newest-first.
  const entries = [
    record("s1", { explorer: { model: "a/mine" } }, { id: "mine" }),
    record("s2", { explorer: { model: "b/theirs" } }, { id: "theirs" }),
  ];
  assert.deepEqual(readSessionRoleOverrides(manager("s1", entries)), { explorer: { model: "a/mine" } });
});

test("entries before a compaction count, because getEntries is session-wide", () => {
  // `getEntries()` returns every branch including pre-compaction entries: the
  // newest matching record is the value in force, even if a compaction follows.
  const entries: SessionEntry[] = [
    record("s1", { explorer: { model: "a/old" } }, { id: "old-branch" }),
    record("s1", { explorer: { model: "a/new" } }, { id: "pre-compaction", parentId: "old-branch" }),
    { type: "compaction", summary: "Synthetic summary", firstKeptEntryId: "old-branch", tokensBefore: 100,
      id: "compact", parentId: "pre-compaction", timestamp: "2026-01-01T00:00:00.000Z" },
  ];
  const source = { ...manager("s1", entries), getBranch: () => [entries[0]!] };
  assert.deepEqual(readSessionRoleOverrides(source), { explorer: { model: "a/new" } });
});

test("an explicit clear is authoritative and never revives an older value", () => {
  const entries = [
    record("s1", { explorer: { model: "a/old" } }, { id: "old" }),
    record("s1", {}, { id: "cleared" }),
  ];
  assert.deepEqual(readSessionRoleOverrides(manager("s1", entries)), {});
});

test("repeated clear snapshots remain cleared after reload and do not merge", () => {
  const entries = [record("s1", { explorer: { model: "a/old" } })];
  const pi: AppendEntryTarget = {
    appendEntry: (customType, data) => { entries.push({ ...record("s1", {}), customType, data }); },
  };
  const source = manager("s1", entries);
  writeSessionRoleOverrides(pi, source, {});
  writeSessionRoleOverrides(pi, source, {});
  assert.deepEqual(readSessionRoleOverrides(manager("s1", entries.slice())), {});
});

test("an invalid schema closes instead of resurrecting an older record", () => {
  const base = record("s1", { explorer: { model: "a/old" } }, { id: "old" });

  for (const roles of [null, [], "bad", 42, { explorer: null }, { explorer: { thinking: "extreme" } }]) {
    assert.deepEqual(readSessionRoleOverrides(manager("s1", [base, record("s1", roles)])), {});
  }
  // Wrong version.
  assert.deepEqual(
    readSessionRoleOverrides(manager("s1", [base, { ...record("s1", {}, { id: "v2" }), data: { version: 2, ownerSessionId: "s1", roles: {} } }])),
    {},
  );
  // `data` not an object.
  assert.deepEqual(
    readSessionRoleOverrides(manager("s1", [base, { ...record("s1", {}, { id: "bad" }), data: "nope" }])),
    {},
  );
  // No attributable owner.
  assert.deepEqual(
    readSessionRoleOverrides(manager("s1", [base, { ...record("s1", {}, { id: "noid" }), data: { version: 1, roles: {} } }])),
    {},
  );
});

test("invalid role fields inside an otherwise valid record are normalized, not retro-revived", () => {
  const entries = [
    record("s1", { explorer: { model: "a/old" } }, { id: "old" }),
    record("s1", {
      explorer: { model: "bare-id", thinking: "high" },
      wizard: { model: "a/b" },
      librarian: { thinking: "extreme" },
    }, { id: "new" }),
  ];
  // The newest record is authoritative; its bad fields drop and its legal
  // siblings survive — the older `a/old` must not come back for explorer.
  assert.deepEqual(readSessionRoleOverrides(manager("s1", entries)), { explorer: { thinking: "high" } });
});

test("a foreign custom type is ignored entirely", () => {
  const entries = [
    record("s1", { explorer: { model: "a/old" } }, { id: "ours" }),
    { type: "custom", customType: "pi-sigma-other", data: { ownerSessionId: "s1" }, id: "x", parentId: null, timestamp: "t" } as CustomEntry,
  ];
  assert.deepEqual(readSessionRoleOverrides(manager("s1", entries)), { explorer: { model: "a/old" } });
});

test("a read failure degrades to no overrides instead of writing settings or throwing", (context: TestContext) => {
  const dir = tempDir("sigma-session-role-read-");
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  context.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  });

  const throwing: SessionEntriesSource = {
    getSessionId: () => { throw new Error("no session"); },
    getEntries: () => [],
  };
  assert.deepEqual(readSessionRoleOverrides(throwing), {});
  // A read problem must never create the global settings file as a substitute.
  assert.equal(existsSync(join(dir, "pi-sigma.json")), false);
});

test("a write appends exactly one custom entry and never touches the settings file", (context: TestContext) => {
  const dir = tempDir("sigma-session-role-write-");
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  context.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  });

  const appended: Array<{ customType: string; data: unknown }> = [];
  const pi: AppendEntryTarget = {
    appendEntry: (customType, data) => { appended.push({ customType, data }); },
  };
  const outcome = writeSessionRoleOverrides(pi, manager("s1", [message]), {
    explorer: { model: "a/one", thinking: "high" },
  });
  assert.deepEqual(outcome, { ok: true, durable: true });
  assert.equal(appended.length, 1);
  assert.equal(appended[0]!.customType, SESSION_ROLE_CUSTOM_TYPE);
  assert.deepEqual(appended[0]!.data, {
    version: SESSION_ROLE_VERSION,
    ownerSessionId: "s1",
    roles: { explorer: { model: "a/one", thinking: "high" } },
  });
  // The temporary value is a session entry, not a global configuration write.
  assert.equal(existsSync(join(dir, "pi-sigma.json")), false);
});

test("a write normalizes invalid roles to the minimal valid snapshot", () => {
  const appended: unknown[] = [];
  const pi: AppendEntryTarget = { appendEntry: (_type, data) => { appended.push(data); } };
  writeSessionRoleOverrides(pi, manager("s1", []), {
    explorer: { model: "bad" },
    fixer: { thinking: "max" },
  } as never);
  assert.deepEqual((appended[0] as { roles: unknown }).roles, { fixer: { thinking: "max" } });
});

test("a path allocated before the first message does not prove persistence", () => {
  const pi: AppendEntryTarget = { appendEntry: () => {} };
  for (const file of [null, "/fixture/not-yet-flushed.jsonl"]) {
    const outcome = writeSessionRoleOverrides(pi, manager("s1", [], file), { explorer: { model: "a/b" } });
    assert.deepEqual(outcome, { ok: true, durable: false });
  }
});

test("appendEntry throwing reports unconfirmed persistence, never a rollback claim", () => {
  const entries: SessionEntry[] = [message];
  const pi: AppendEntryTarget = {
    appendEntry: (customType, data) => {
      entries.push({ ...record("s1", {}), customType, data });
      throw new Error("EACCES: permission denied");
    },
  };
  const source = manager("s1", entries);
  const outcome = writeSessionRoleOverrides(pi, source, { explorer: { model: "a/b" } });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.durable, false);
  assert.match(outcome.error ?? "", /EACCES/);
  assert.deepEqual(readSessionRoleOverrides(source), { explorer: { model: "a/b" } });
});

test("a missing session id refuses the write instead of writing to the wrong session", () => {
  const pi: AppendEntryTarget = { appendEntry: () => { throw new Error("must not be called"); } };
  for (const bad of ["", undefined] as unknown as string[]) {
    const outcome = writeSessionRoleOverrides(pi, {
      getSessionId: () => bad,
      getEntries: () => [],
    }, {});
    assert.equal(outcome.ok, false);
    assert.match(outcome.error ?? "", /no id/);
  }
});

test("the schema round-trips through write then read", () => {
  const appended: CustomEntry[] = [];
  const pi: AppendEntryTarget = {
    appendEntry: (customType, data) => {
      appended.push({ type: "custom", customType, data, id: "w", parentId: null, timestamp: "t" });
    },
  };
  writeSessionRoleOverrides(pi, manager("s1", []), { librarian: { model: "p/m", thinking: "low" }, fixer: { thinking: "off" } });
  assert.deepEqual(readSessionRoleOverrides(manager("s1", appended)), {
    librarian: { model: "p/m", thinking: "low" },
    fixer: { thinking: "off" },
  });
});
