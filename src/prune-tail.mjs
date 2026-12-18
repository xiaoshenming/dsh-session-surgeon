/**
 * An idle prune pass that lands outside any open turn (#8812).
 *
 * The tool-result pruner rewrites old results in a background/idle pass, i.e.
 * with no turn open: it appends `compaction/prune` rows followed by replacement
 * `tool/result` rows whose `surfaceOp` is a replace range. The reader's
 * lifecycle fold routes every non-append `tool/result` through `requireTurn()`,
 * which throws `tool/result is outside an open turn` once `turn/end` has been
 * seen — so the writer emits a log its own reader refuses, and the session
 * stops loading for good (`assertReleasedV4Relationships`, reached from both
 * the v3→v4 walker and `readStoredLog`).
 *
 * A prune pass is pure surface metadata: every replacement shadows surface
 * nodes that are still in the log, and `sourceEventSeqs` names exactly those
 * nodes (the fold checks that). Dropping the tail after the last `turn/end`
 * therefore restores the pre-prune surface and loses no message, turn or tool
 * result — which is what makes this repairable where a turn that simply kept
 * going past its `turn/end` (#7824) is not: there the rows are real work.
 *
 * The cut is only available when the pass is the whole tail. A pass that lands
 * between two closed turns — the idle pruner running while the user is away, so
 * the next turn is already in the log — leaves real work after it, and cutting
 * back to its own `turn/end` would drop every later turn. There the repair
 * still does not have to give up: only the replacement `tool/result` rows are
 * unreadable, everything else the pass wrote (its `compaction/*` rows and the
 * replacement `user/message` rows) is legal outside a turn, so dropping exactly
 * those rows restores the same pre-prune surface. `seq` then has to be dense
 * again, which is what `planDenseDrop` is for.
 */

import { mapReferences, planDenseDrop } from "./renumber.mjs";

/** Event types a prune pass is allowed to append after the last `turn/end`. */
const DROPPABLE_TYPES = new Set(["compaction/prune"]);

/** The fold's own test: anything that is not the literal `"append"` is a replacement. */
function isReplacement(event) {
  const surfaceOp = event?.surfaceOp;
  return surfaceOp !== undefined && surfaceOp !== "append" && typeof surfaceOp === "object" && surfaceOp !== null;
}

function isDroppable(event) {
  if (!event || typeof event.type !== "string") return false;
  return DROPPABLE_TYPES.has(event.type) || (event.type === "tool/result" && isReplacement(event));
}

/**
 * Replacement `tool/result` rows the fold evaluates while no turn is open.
 * @returns {{seq:number,type:string}[]}
 */
export function prunePassHits(events) {
  const hits = [];
  let openTurn = false;
  for (const event of events ?? []) {
    if (!event || typeof event.type !== "string") continue;
    if (event.type === "turn/start") {
      openTurn = true;
      continue;
    }
    if (event.type === "turn/end") {
      openTurn = false;
      continue;
    }
    if (!openTurn && event.type === "tool/result" && isReplacement(event)) {
      hits.push({ seq: event.seq, type: event.type });
    }
  }
  return hits;
}

/**
 * Cut the log back to the `turn/end` the prune pass followed, but only while
 * the dropped tail is the prune pass itself.
 * @returns {{cutIndex:number,cutSeq:number,dropped:number,types:string[]}|{refuse:string}}
 */
export function planPruneTail(events) {
  const list = Array.isArray(events) ? events : [];
  const hits = prunePassHits(list);
  if (hits.length === 0) return { refuse: "no replacement tool/result outside an open turn" };
  const firstHit = list.findIndex((event) => event?.seq === hits[0].seq && event.type === hits[0].type);
  let cutIndex = -1;
  for (let i = firstHit - 1; i >= 0; i--) {
    if (list[i]?.type === "turn/end") {
      cutIndex = i;
      break;
    }
  }
  if (cutIndex < 0) {
    return { refuse: "the prune pass follows no turn/end, so there is no closed boundary to cut back to" };
  }
  const cutSeq = list[cutIndex].seq;
  const tail = list.slice(cutIndex + 1);
  const stray = tail.filter((event) => !isDroppable(event));
  if (stray.length > 0) {
    const types = [...new Set(stray.map((event) => String(event?.type)))].join(", ");
    return {
      refuse:
        "the tail after turn/end at seq " + String(cutSeq) + " carries " + String(stray.length) +
        " event(s) a prune pass did not write (" + types + "), so truncating would drop real work",
    };
  }
  const danglingSource = tail.find((event) =>
    Array.isArray(event?.sourceEventSeqs) &&
    event.sourceEventSeqs.some((seq) => typeof seq !== "number" || seq > cutSeq));
  if (danglingSource !== undefined) {
    return {
      refuse:
        "a replacement after turn/end at seq " + String(cutSeq) +
        " shadows a surface node at or after the cut, so the originals are not all retained",
    };
  }
  return { cutIndex, cutSeq, dropped: tail.length, types: [...new Set(tail.map((event) => String(event?.type)))] };
}

/**
 * Repair a pass the cut cannot take, by dropping only the rows the fold refuses.
 *
 * The replacement `tool/result` rows are the only part of an idle pass the
 * reader cannot accept outside a turn; its `compaction/*` rows and replacement
 * `user/message` rows are legal there, and the surface nodes the tool results
 * shadowed are still in the log. Dropping exactly those rows therefore restores
 * the pre-pass surface without cutting the turns after the pass — but the
 * survivors must be renumbered, because v4 requires `event.seq === index`.
 *
 * A later pass can shadow an earlier pass's replacement, so a surviving
 * `compaction/prune` or `compaction/summary` may name a row that is about to
 * go. Those references are **retargeted at the node the dropped replacement had
 * shadowed**: the replacement sat exactly where that node sits on the surface,
 * so the moved reference still names the same slot, and the later pass keeps
 * its meaning. A dropped replacement that shadows a span rather than one node,
 * or one that shadows another row this repair also drops, has no single target
 * and is refused rather than guessed.
 *
 * @param {object[]} events - the log as decoded.
 * @returns {{events: object[], dropped: number[], seqs: number[], retargeted: number, refuse?: undefined} | {refuse: string}}
 */
export function planPruneSurgery(events) {
  const hits = prunePassHits(events);
  if (hits.length === 0) return { refuse: "no replacement tool/result outside an open turn" };

  const bySeq = new Map(events.map((event) => [event.seq, event]));
  const dropped = new Set(hits.map((hit) => hit.seq));
  const retarget = new Map();
  for (const seq of dropped) {
    // A later idle pass can shadow a replacement an earlier pass wrote, so the
    // target may itself be dropped: follow the chain to the surviving node.
    let current = seq;
    const seen = new Set();
    for (;;) {
      const operation = bySeq.get(current)?.surfaceOp;
      const startSeq = operation && typeof operation === "object" ? operation.startSeq : undefined;
      const endSeq = operation && typeof operation === "object" ? operation.endSeq : undefined;
      if (!Number.isSafeInteger(startSeq) || startSeq !== endSeq) {
        return {
          refuse:
            "the replacement at seq " + String(current) +
            " shadows a span rather than one node, so a later pass's reference to it has no single target",
        };
      }
      if (seen.has(current)) {
        return { refuse: "the replacement chain at seq " + String(seq) + " loops and has no surviving anchor" };
      }
      seen.add(current);
      if (!dropped.has(startSeq)) {
        if (!bySeq.has(startSeq)) {
          return {
            refuse: "the replacement at seq " + String(seq) + " names seq " + String(startSeq) + ", which is not in the log",
          };
        }
        retarget.set(seq, startSeq);
        break;
      }
      current = startSeq;
    }
  }

  const kept = [];
  for (const event of events) {
    if (dropped.has(event.seq)) continue;
    kept.push(mapReferences(event, (value) => retarget.get(value) ?? value, []));
  }
  for (const event of kept) {
    const seqs = event?.data?.shadowedSeqs;
    if (Array.isArray(seqs) && new Set(seqs).size !== seqs.length) {
      return {
        refuse:
          "retargeting the replacements collapses two entries of a shadowed-seq list onto one node, so the span no longer matches the surface",
      };
    }
  }

  const planned = planDenseDrop(kept, [...dropped]);
  if (planned.refuse !== undefined) return { refuse: planned.refuse };
  return {
    events: planned.events,
    dropped: planned.dropped.length,
    seqs: planned.dropped,
    retargeted: retarget.size,
  };
}
