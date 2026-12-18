import { test } from "node:test";
import assert from "node:assert/strict";
import {
  SESSION_FORMAT_VERSION,
  classifyHeader,
  fromHeaderLine,
  isHeaderLine,
  parseHeaderRecord,
  toHeaderLine,
} from "../src/header.mjs";
import { V4_ORIGIN_WIDENED } from "../src/runtime.mjs";

const good = {
  type: "session",
  version: 0,
  id: "session-test",
  createdAt: 1,
  delegationDepth: 0,
};

test("accepts a legal v0 header", () => {
  assert.equal(isHeaderLine(good), true);
  assert.deepEqual(classifyHeader(good), { ok: true, code: "header-ok", header: fromHeaderLine(good) });
  const rec = parseHeaderRecord(Buffer.from(JSON.stringify(good) + "\n"));
  assert.equal(rec.id, "session-test");
  assert.equal(toHeaderLine(rec).type, "session");
  assert.ok(Number.isSafeInteger(SESSION_FORMAT_VERSION));
});

test("rejects missing delegationDepth", () => {
  const { delegationDepth, ...bad } = good;
  assert.equal(isHeaderLine(bad), false);
  assert.equal(classifyHeader(bad).code, "header-parse-error");
});

test("a version newer than the installed runtime is foreign, not corrupt", () => {
  const future = SESSION_FORMAT_VERSION + 1;
  const extra = future >= 2 ? { isSeeded: false } : {};
  const classified = classifyHeader({ ...good, version: future, ...extra });
  assert.equal(classified.ok, false);
  assert.equal(classified.code, "foreign-version");
  assert.match(classified.error, /upgrade the harness/i);
});

test("v2 physical headers require isSeeded and omit seedLength", () => {
  const v2 = { ...good, version: 2, isSeeded: false };
  assert.equal(isHeaderLine(v2), true);
  assert.equal(isHeaderLine({ ...v2, seedLength: 0 }), false);
  assert.equal(isHeaderLine({ ...good, version: 2 }), false);
});

test("retired policy fields are refused", () => {
  const retired = { ...good, sandboxMode: "danger-full-access" };
  // isHeaderLine does not look at retired fields; classifyHeader does.
  assert.equal(classifyHeader(retired).code, "retired-fields");
});

test("rejects createdAt -0", () => {
  assert.equal(isHeaderLine({ ...good, createdAt: -0 }), false);
});

test("parseHeaderRecord requires exactly one newline-terminated record", () => {
  const line = JSON.stringify(good);
  assert.throws(() => parseHeaderRecord(line), /empty or header-less/);
  assert.throws(() => parseHeaderRecord(line + "\nextra\n"), /empty or header-less/);
  assert.throws(() => parseHeaderRecord("{\n"), /not valid JSON/);
  const rec = parseHeaderRecord(Buffer.from(line + "\n"));
  assert.equal(rec.id, "session-test");
});

test("classifyHeader uses the official not-header message", () => {
  const classified = classifyHeader({ type: "nope" });
  assert.equal(classified.code, "not-header");
  assert.match(classified.error, /corrupt session log: first line is not a session header/);
});

/** A v4 header as the reader sees it (the `type` discriminator is not a header field). */
function v4(extra = {}) {
  return {
    type: "session",
    version: 4,
    id: "session-v4-header",
    createdAt: 1,
    cwd: "/tmp/v4-header",
    isSeeded: false,
    delegationDepth: 0,
    ...extra,
  };
}

test("a v4 header takes only the fields the reader allows", (t) => {
  if (SESSION_FORMAT_VERSION < 4) { t.skip("no v4 runtime"); return; }
  assert.equal(classifyHeader(v4()).ok, true);
  // 0.3.0 widened origin; a side session or a rewind is legal there and must
  // not become a header-parse-error. Earlier harnesses accept only subagent,
  // so the expected result follows the installed runtime.
  assert.equal(classifyHeader(v4({ origin: "subagent" })).ok, true);
  assert.equal(classifyHeader(v4({ origin: "side" })).ok, V4_ORIGIN_WIDENED);
  assert.equal(classifyHeader(v4({ origin: "rewind" })).ok, V4_ORIGIN_WIDENED);
  const bad = classifyHeader(v4({ weirdField: 1 }));
  assert.equal(bad.ok, false);
  assert.equal(bad.code, "header-parse-error");
  assert.match(bad.error, /format v4 header has unexpected field weirdField/);
});

test("a v4 header cwd must be absolute and parentSession a string", (t) => {
  if (SESSION_FORMAT_VERSION < 4) { t.skip("no v4 runtime"); return; }
  const rel = classifyHeader(v4({ cwd: "relative/path" }));
  assert.equal(rel.ok, false);
  assert.match(rel.error, /format v4 header cwd must be absolute/);
  const parent = classifyHeader(v4({ parentSession: 7 }));
  assert.equal(parent.ok, false);
  assert.match(parent.error, /format v4 header parentSession must be a string/);
  assert.equal(classifyHeader(v4({ cwd: undefined })).ok, true);
});

test("an origin outside the widened set is still refused", (t) => {
  if (SESSION_FORMAT_VERSION < 4) { t.skip("no v4 runtime"); return; }
  const bad = classifyHeader(v4({ origin: "bogus" }));
  assert.equal(bad.ok, false);
  assert.equal(bad.code, "header-parse-error");
});
