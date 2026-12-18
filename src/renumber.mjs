/**
 * Seq-coordinate arithmetic for the repairs that have to move events around.
 *
 * Two of them do: `compact` drops a contiguous run of leading turns, and the
 * idle-prune surgery (`prune-tail.mjs`) drops scattered replacement rows. Both
 * leave a log whose `seq` is no longer dense — the released fold refuses that
 * with `format v4 event <n> is not dense` — and both must rewrite every member
 * that names another event by seq, or a surviving row would point at a
 * coordinate that now means something else.
 *
 * The member list below is measured over a real store rather than assumed:
 * `surfaceOp`/`sourceEventSeqs` sit on the event, the rest inside `data`;
 * `throughSeq` (delivery) and `sourceEventSeq` (command/done) are singular, and
 * `protectedHead` is the folded system head.
 * @module dsh-session-surgeon/renumber
 */

/** Members holding an array of seqs (which may mix ints with [start,end] pairs). */
export const SEQ_ARRAY_MEMBERS = ["sourceEventSeqs", "shadowedSeqs", "messageSeqs"];

/** Members holding one seq. */
export const SEQ_SCALAR_MEMBERS = ["protectedHead", "headerSeq", "throughSeq", "sourceEventSeq"];

/** Members holding a `{start, end}` seq range. */
export const SEQ_RANGE_MEMBERS = ["shadowedRange"];

/** Members holding an operation with `startSeq`/`endSeq` bounds. */
export const SEQ_OP_MEMBERS = ["surfaceOp"];

function isSeq(value) {
  return typeof value === "number" && Number.isSafeInteger(value);
}

/**
 * Rebuild `node` with every seq-valued member passed through `map`.
 *
 * `map` answers with the new coordinate, or `undefined` when the event it names
 * is gone. An unanswered member is reported in `unmapped` and left untouched so
 * the caller can refuse: keeping a coordinate that names nothing is how a
 * "repair" would silently retarget a replacement at the wrong row.
 *
 * @param {unknown} node - event-shaped value to rebuild.
 * @param {(value: number) => number | undefined} map - coordinate translation.
 * @param {{path: string, value: number}[]} unmapped - collector for dropped targets.
 * @param {string} [path] - location used in `unmapped` messages.
 * @returns {unknown} a structurally copied value; non-seq members are preserved.
 */
export function mapReferences(node, map, unmapped, path = "event") {
  const move = (value, at) => {
    if (!isSeq(value)) return value;
    const next = map(value);
    if (next === undefined) {
      unmapped.push({ path: at, value });
      return value;
    }
    return next;
  };

  if (Array.isArray(node)) return node.map((item, i) => mapReferences(item, map, unmapped, `${path}[${i}]`));
  if (!node || typeof node !== "object") return node;

  const out = {};
  for (const [key, value] of Object.entries(node)) {
    const at = `${path}.${key}`;
    if (SEQ_ARRAY_MEMBERS.includes(key) && Array.isArray(value)) {
      // A list may carry compressed [start,end] pairs (encodeSeqRanges writes
      // them): expand each pair to its members so every seq gets mapped. Leaving
      // the pair untouched after a drop names the wrong nodes.
      out[key] = value.flatMap((item, i) => {
        if (Array.isArray(item) && item.length === 2 && isSeq(item[0]) && isSeq(item[1]) && item[1] >= item[0]) {
          const members = [];
          for (let seq = item[0]; seq <= item[1]; seq += 1) members.push(move(seq, `${at}[${i}]`));
          return members;
        }
        return [move(item, `${at}[${i}]`)];
      });
    } else if (SEQ_SCALAR_MEMBERS.includes(key) && isSeq(value)) {
      out[key] = move(value, at);
    } else if (SEQ_RANGE_MEMBERS.includes(key) && value && typeof value === "object") {
      const range = { ...value };
      if (isSeq(range.start)) range.start = move(range.start, `${at}.start`);
      if (isSeq(range.end)) range.end = move(range.end, `${at}.end`);
      out[key] = range;
    } else if (SEQ_OP_MEMBERS.includes(key) && value && typeof value === "object") {
      const op = { ...value };
      for (const bound of ["startSeq", "endSeq"]) {
        if (isSeq(op[bound])) op[bound] = move(op[bound], `${at}.${bound}`);
      }
      out[key] = op;
    } else {
      out[key] = mapReferences(value, map, unmapped, at);
    }
  }
  return out;
}

/**
 * Drop the events at `removeSeqs` and renumber the survivors densely from 0.
 *
 * Scattered removal, unlike `compact`'s contiguous cut, shifts each survivor by
 * the number of dropped events before it. A survivor whose seq-valued member
 * names a dropped event has no answer — the two rows are not interchangeable —
 * so the whole drop is refused rather than written with a stale coordinate.
 *
 * @param {object[]} events - the log as decoded, `seq` dense and ascending.
 * @param {number[]} removeSeqs - coordinates of the rows to drop.
 * @returns {{events: object[], dropped: number[], refuse?: undefined} | {refuse: string}}
 */
export function planDenseDrop(events, removeSeqs) {
  const doomed = new Set(removeSeqs.filter(isSeq));
  if (doomed.size === 0) return { refuse: "no row to drop" };
  if (!Array.isArray(events) || events.length === 0) return { refuse: "the log carries no event" };

  const ordered = [...doomed].sort((left, right) => left - right);
  const droppedBefore = (seq) => {
    let low = 0;
    let high = ordered.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (ordered[mid] < seq) low = mid + 1;
      else high = mid;
    }
    return low;
  };

  const unmapped = [];
  const kept = [];
  for (const event of events) {
    if (doomed.has(event.seq)) continue;
    const shifted = mapReferences(event, (value) => (doomed.has(value) ? undefined : value - droppedBefore(value)), unmapped);
    kept.push({ ...shifted, seq: kept.length });
  }
  if (unmapped.length > 0) {
    const shown = unmapped.slice(0, 3).map((hit) => hit.path + " = " + String(hit.value)).join("; ");
    return {
      refuse:
        "a surviving row still names " + String(unmapped.length) +
        " reference(s) to dropped events (" + shown + "), and a dropped row and its replacement are not interchangeable",
    };
  }
  return { events: kept, dropped: ordered };
}
