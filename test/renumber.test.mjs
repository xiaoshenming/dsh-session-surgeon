import { test } from "node:test";
import assert from "node:assert/strict";
import { planDenseDrop } from "../src/renumber.mjs";

const ev = (type, seq, data = {}) => ({ type, seq, time: seq + 1, data });

test("a scattered drop renumbers densely and keeps the surviving refs", () => {
  const events = [
    ev("system/message", 0),
    ev("user/message", 1),
    ev("assistant/message", 2, { turn: 1, step: 1 }),
    ev("tool/result", 3, { turn: 1, step: 1 }),
    ev("compaction/prune", 4, { shadowedRange: { start: 1, end: 1 }, shadowedSeqs: [1] }),
    ev("tool/result", 5, { turn: 1, step: 1 }),
    ev("user/message", 6, { id: "u6" }),
  ];
  const planned = planDenseDrop(events, [3, 5]);
  assert.equal(planned.refuse, undefined);
  assert.deepEqual(planned.dropped, [3, 5]);
  assert.deepEqual(planned.events.map((event) => event.seq), [0, 1, 2, 3, 4]);
  // Both refs name seq 1, which sits before every drop, so neither moves.
  assert.deepEqual(planned.events[3].data.shadowedRange, { start: 1, end: 1 });
  assert.deepEqual(planned.events[3].data.shadowedSeqs, [1]);
  assert.equal(planned.events[4].data.id, "u6", "the row after both drops keeps its payload");
});

test("a reference into a dropped row refuses the drop instead of retargeting it", () => {
  const events = [
    ev("user/message", 0),
    ev("tool/result", 1, { turn: 1, step: 1 }),
    ev("compaction/prune", 2, { shadowedRange: { start: 1, end: 1 }, shadowedSeqs: [1] }),
  ];
  const planned = planDenseDrop(events, [1]);
  assert.match(planned.refuse, /still names 3 reference\(s\) to dropped events/);
  assert.match(planned.refuse, /shadowedRange\.start = 1/);
});

test("seq-valued members move with the surface operation they belong to", () => {
  const events = [
    ev("system/message", 0),
    ev("user/message", 1, { id: "u1" }),
    ev("user/message", 2, { id: "u2" }),
    ev("tool/result", 3, { turn: 1, step: 1, message: { id: "r3" } }),
  ];
  events[3].surfaceOp = { op: "replace", startSeq: 1, endSeq: 2 };
  events[3].sourceEventSeqs = [1, 2];
  const planned = planDenseDrop(events, [0]);
  assert.equal(planned.refuse, undefined);
  assert.deepEqual(planned.events.map((event) => event.seq), [0, 1, 2]);
  assert.deepEqual(planned.events[2].surfaceOp, { op: "replace", startSeq: 0, endSeq: 1 });
  assert.deepEqual(planned.events[2].sourceEventSeqs, [0, 1]);
});

test("dropping nothing is refused rather than reporting a no-op repair", () => {
  assert.match(planDenseDrop([ev("user/message", 0)], []).refuse, /no row to drop/);
});

test("a compressed [start,end] sourceEventSeqs list is expanded and shifts with the drop", () => {
  const events = [
    ev("user/message", 0), ev("user/message", 1), ev("user/message", 2), ev("user/message", 3),
    ev("user/message", 4),
    { ...ev("user/message", 5, { id: "u5" }), sourceEventSeqs: [[2, 4]] },
  ];
  const planned = planDenseDrop(events, [1]);
  assert.equal(planned.refuse, undefined);
  assert.deepEqual(planned.events[4].sourceEventSeqs, [1, 2, 3]);
});

test("a compressed range that includes a dropped seq refuses the drop", () => {
  const events = [
    ev("user/message", 0), ev("user/message", 1), ev("user/message", 2), ev("user/message", 3),
    ev("user/message", 4),
    { ...ev("user/message", 5, { id: "u5" }), sourceEventSeqs: [[2, 4]] },
  ];
  assert.match(planDenseDrop(events, [3]).refuse, /reference/);
});
