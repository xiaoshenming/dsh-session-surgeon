import { test } from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { SESSION_FORMAT_VERSION } from "../src/header.mjs";
import { SESSION_MODULE_PATH } from "../src/runtime.mjs";
import { decodeSessionBuffer, messageRoleHits, missingMessageIds } from "../src/decode.mjs";
import { encodeSession } from "../src/encode.mjs";
import { planRepair } from "../src/repair.mjs";

const ev = (t, seq, data, extra = {}) => ({ type: t, seq, time: seq + 1, ...extra, data });
const H = { type: "session", version: 4, id: "session-role", createdAt: 1, cwd: "/tmp/role", isSeeded: false, delegationDepth: 0 };

test("missingMessageIds covers the five message-bearing event types", () => {
  const events = [
    ev("system/message", 0, { message: { role: "system", source: { kind: "system-prompt" }, content: [] } }, { surfaceOp: "append" }),
    ev("developer/message", 1, { message: { role: "developer", source: { kind: "runtime-context" }, content: [] } }, { surfaceOp: "append" }),
    ev("user/message", 2, { role: "user", source: { kind: "user" }, content: [] }, { surfaceOp: "append" }),
    ev("assistant/message", 3, { message: { role: "assistant", source: { kind: "model", provider: "p", model: "m" }, content: [] }, stream: [] }, { surfaceOp: "append" }),
    ev("tool/result", 4, { message: { role: "tool", source: { kind: "tool", callId: "c" }, content: [], toolCallId: "c" } }, { surfaceOp: "append" }),
  ];
  assert.deepEqual(missingMessageIds(events), [0, 1, 2, 3, 4]);
});

test("messageRoleHits reports the role the seed demands per type", () => {
  const wrong = ev("user/message", 0, { id: "u", role: "assistant", source: { kind: "user" }, content: [] }, { surfaceOp: "append" });
  assert.deepEqual(messageRoleHits([wrong]), [{ seq: 0, type: "user/message", expected: "user", actual: "assistant" }]);
  const none = ev("tool/result", 1, { message: { id: "t", source: { kind: "tool", callId: "c" }, content: [], toolCallId: "c" } }, { surfaceOp: "append" });
  assert.equal(messageRoleHits([none])[0].expected, "tool");
  assert.deepEqual(messageRoleHits([ev("user/message", 2, { id: "u", role: "user", source: { kind: "user" }, content: [] })]), []);
});

test("decode reports message-role-invalid and repair makes the log loadable", async (t) => {
  if (SESSION_FORMAT_VERSION < 4) { t.skip("no v4 runtime"); return; }
  const { Session } = await import(pathToFileURL(SESSION_MODULE_PATH).href);
  const events = [
    ev("turn/start", 0, { turn: 1 }),
    ev("step/start", 1, { turn: 1, step: 1 }),
    ev("user/message", 2, { id: "u", role: "assistant", source: { kind: "user" }, content: [{ type: "text", text: "hi" }] }, { surfaceOp: "append" }),
    ev("step/end", 3, { turn: 1, step: 1 }),
    ev("turn/end", 4, { turn: 1, reason: { kind: "completed" } }),
  ];
  const decoded = decodeSessionBuffer(await encodeSession({ header: H, events, packChunks: false }));
  assert.equal(decoded.health, "message-role-invalid");
  const plan = planRepair(decoded);
  assert.equal(plan.mustWrite, true);
  assert.ok(plan.actions.some((a) => a.code === "message-role-invalid"));
  assert.equal(plan.events[2].data.role, "user");
  assert.doesNotThrow(() => Session.fromRestore(H.id, JSON.parse(JSON.stringify(plan.events)), H, 0, "detached", []));
});

test("a message with no id gets one on any of the five types", async (t) => {
  if (SESSION_FORMAT_VERSION < 4) { t.skip("no v4 runtime"); return; }
  const events = [
    ev("turn/start", 0, { turn: 1 }),
    ev("step/start", 1, { turn: 1, step: 1 }),
    ev("developer/message", 2, { turn: 1, step: 1, message: { role: "developer", source: { kind: "runtime-context" }, content: [{ type: "text", text: "d" }] } }, { surfaceOp: "append" }),
    ev("step/end", 3, { turn: 1, step: 1 }),
    ev("turn/end", 4, { turn: 1, reason: { kind: "completed" } }),
  ];
  const decoded = decodeSessionBuffer(await encodeSession({ header: H, events, packChunks: false }));
  assert.equal(decoded.health, "message-missing-id");
  const plan = planRepair(decoded);
  assert.equal(typeof plan.events[2].data.message.id, "string");
  assert.ok(plan.events[2].data.message.id.length > 0);
});