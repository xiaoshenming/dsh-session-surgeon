import { test } from "node:test";
import assert from "node:assert/strict";
import { SESSION_FORMAT_VERSION } from "../src/header.mjs";
import { decodeSessionBuffer } from "../src/decode.mjs";
import { encodeSession } from "../src/encode.mjs";
import { seedMarkerHits } from "../src/integrity.mjs";

const ev = (t, seq, data, extra = {}) => ({ type: t, seq, time: seq + 1, ...extra, data });
const marker = (seq) => ev("session/end-seed", seq, { inherited: true });

test("a seeded header needs an inherited end-seed marker, an unseeded one must not have it", () => {
  assert.deepEqual(seedMarkerHits({ isSeeded: true }, []), [{ seq: null, kind: "missing" }]);
  assert.deepEqual(seedMarkerHits({ isSeeded: false }, [marker(3)]), [{ seq: 3, kind: "unexpected" }]);
  assert.deepEqual(seedMarkerHits({ isSeeded: true }, [marker(3)]), []);
  assert.deepEqual(seedMarkerHits({ isSeeded: false }, []), []);
  // A non-inherited end-seed is not a marker.
  assert.deepEqual(seedMarkerHits({ isSeeded: false }, [ev("session/end-seed", 3, {})]), []);
  assert.deepEqual(seedMarkerHits({ isSeeded: true }, [ev("session/end-seed", 3, { inherited: false })]), [{ seq: null, kind: "missing" }]);
});

test("decode reports the mismatch the reader refuses on", async (t) => {
  if (SESSION_FORMAT_VERSION < 4) {
    t.skip("no v4 runtime");
    return;
  }
  const base = [
    ev("turn/start", 0, { turn: 1 }), ev("step/start", 1, { turn: 1, step: 1 }),
    ev("user/message", 2, { id: "u", role: "user", source: { kind: "user" }, content: [{ type: "text", text: "hi" }] }, { surfaceOp: "append" }),
    ev("step/end", 3, { turn: 1, step: 1 }), ev("turn/end", 4, { turn: 1, reason: { kind: "completed" } }),
  ];
  const header = (isSeeded) => ({ type: "session", version: 4, id: "session-seed", createdAt: 1, cwd: "/tmp/seed", isSeeded, delegationDepth: 0 });
  const decode = async (isSeeded, events) => decodeSessionBuffer(await encodeSession({ header: header(isSeeded), events, packChunks: false }));
  const unseeded = await decode(false, [...base, marker(5)]);
  assert.equal(unseeded.health, "seed-marker-mismatch");
  assert.match(unseeded.issues[0].message, /released v2 unseeded Session contains an inherited end-seed marker/);
  const seeded = await decode(true, base);
  assert.equal(seeded.health, "seed-marker-mismatch");
  assert.match(seeded.issues[0].message, /released v2 seeded Session lacks an inherited end-seed marker/);
  assert.equal((await decode(true, [...base, marker(5)])).health, "ok");
  assert.equal((await decode(false, base)).health, "ok");
});