import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { readSessionRoleOverrides, writeSessionRoleOverrides, SESSION_ROLE_CUSTOM_TYPE } from "../../runtime/sigma/session-role-settings.ts";
import { test, tempDir } from "../temp-dir.ts";

const writer = (manager: SessionManager) => ({
  appendEntry<T>(type: string, data?: T) { manager.appendCustomEntry(type, data); },
});

test("real Pi SDK keeps role setup memory-only until the first user message, then restores its raw snapshot", () => {
  const root = tempDir("pi-sigma-session-sdk-");
  const manager = SessionManager.create(root, join(root, "sessions"));
  const roles = { explorer: { model: "fixture/model", thinking: "high" as const } };
  const file = manager.getSessionFile()!;
  assert.equal(existsSync(file), false, "an allocated name is not a persisted session");
  assert.deepEqual(writeSessionRoleOverrides(writer(manager), manager, roles), { ok: true, durable: false });
  assert.deepEqual(readSessionRoleOverrides(manager), roles);
  assert.equal(existsSync(file), false, "setup must not create an empty recoverable chat");
  manager.appendMessage({ role: "user", content: "first local message, no model call", timestamp: Date.now() });
  assert.equal(existsSync(file), true);
  assert.match(readFileSync(file, "utf8"), new RegExp(SESSION_ROLE_CUSTOM_TYPE));
  const restored = SessionManager.open(file, join(root, "sessions"));
  assert.equal(restored.getSessionId(), manager.getSessionId());
  assert.deepEqual(readSessionRoleOverrides(restored), roles);
  assert.deepEqual(writeSessionRoleOverrides(writer(restored), restored, {}), { ok: true, durable: true });
  assert.deepEqual(readSessionRoleOverrides(SessionManager.open(file)), {}, "a durable clear cannot resurrect the old snapshot");
});

test("real Pi SDK branch navigation keeps the latest session snapshot while a copied fork rejects its old owner", () => {
  const root = tempDir("pi-sigma-session-sdk-");
  const manager = SessionManager.create(root, join(root, "sessions"));
  const anchor = manager.appendMessage({ role: "user", content: "branch anchor", timestamp: Date.now() });
  writeSessionRoleOverrides(writer(manager), manager, { explorer: { model: "fixture/old" } });
  manager.branch(anchor);
  const latest = { librarian: { thinking: "low" as const } };
  writeSessionRoleOverrides(writer(manager), manager, latest);
  const leaf = manager.getLeafId()!;
  manager.branch(anchor);
  assert.deepEqual(readSessionRoleOverrides(manager), latest, "navigation is not a session-settings rollback");
  const originalId = manager.getSessionId();
  const fork = manager.createBranchedSession(leaf);
  assert.ok(fork && existsSync(fork));
  assert.notEqual(manager.getSessionId(), originalId);
  assert.ok(manager.getEntries().some((entry) => entry.type === "custom" && entry.customType === SESSION_ROLE_CUSTOM_TYPE),
    "the fork really copied an override entry, rather than passing on an empty fixture");
  assert.deepEqual(readSessionRoleOverrides(manager), {});
  assert.deepEqual(readSessionRoleOverrides(SessionManager.open(fork)), {});
  const empty = SessionManager.create(root, join(root, "sessions"));
  assert.deepEqual(readSessionRoleOverrides(empty), {});
  assert.equal(existsSync(empty.getSessionFile()!), false);
});
