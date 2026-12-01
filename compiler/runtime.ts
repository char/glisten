import { memory, record, status as statusCode } from "#/abi/mod.ts";
import { func, global, raw, wat, type Def, type Fragment, type Local } from "#/testing/wat/mod.ts";

const recordWordOffset = raw(`offset=${record.word}`);
const pageShift = Math.log2(memory.pageBytes);
const pageRounding = memory.pageBytes - 1;
const maxAddress = 0xffff_ffff;
const injectionLimit = 1 << record.kindShift;
const lastSegmentFlag = (record.kind.segmentCloses ^ record.kind.segment) << record.kindShift;
const namedInjectionKind = record.kind.opensNamed << record.kindShift;
const staticInjectionKind = record.kind.opensStatic << record.kindShift;
const segmentKind = record.kind.segment << record.kindShift;
const groupKind = record.kind.group << record.kindShift;

function hostStyle(base: Fragment, style: Fragment): Fragment {
  return wat`(i32.load16_u (i32.add ${base} (i32.shl ${style} (i32.const 1))))`;
}

// Callable definitions.

/** Exported resource status and the trap path that sets it. */
export const status = global("status", () => wat`(export "status") (mut i32) (i32.const 0)`);
export const fail = func(
  "fail",
  () => wat`(global.set ${status} (i32.const ${statusCode.resource})) (unreachable)`,
);

/**
 * Checked record writes. The caller owns the base address and the room above it, and refreshes
 * `limit` at the start of each call (`init`), after any growth of its own.
 */
export function recordWriters(options: {
  base: Fragment;
  fail: Def;
  /** The last address at which a record may start; by default, the end of memory. */
  writable?: Fragment;
  reserveOutput?: (end: Fragment) => Fragment;
  /**
   * Run `reserveOutput` only when a write reaches the limit, so it may do nothing but make room.
   * Otherwise it runs before every write, and may also charge for the write.
   */
  lazyReserve?: boolean;
}): {
  emit: Def;
  emitRaw: Def;
  limit: Def;
  grow: Def;
  init: Fragment;
  writeFinalSpan: (span: BufferedSpan) => Fragment;
} {
  const { base, fail: failDef, reserveOutput, lazyReserve } = options;
  const limit = global("outLimit", () => wat`(mut i32) (i32.const 0)`);
  const memoryBytes = wat`(i64.shl (i64.extend_i32_u (memory.size)) (i64.const ${pageShift}))`;
  const writable =
    options.writable ?? wat`(i32.sub (i32.wrap_i64 ${memoryBytes}) (i32.const ${record.bytes}))`;
  const refreshLimit = wat`(global.set ${limit} ${writable})`;
  const reserve = reserveOutput?.(wat`(local.get $requiredEnd)`) ?? wat``;
  const pagesToGrow = wat`(i32.wrap_i64
    (i64.shr_u
      (i64.add (i64.sub (local.get $requiredEnd) (local.get $memoryBytes))
        (i64.const ${pageRounding}))
      (i64.const ${pageShift})))`;
  const grow = func(
    "growOutput",
    () => wat`(param $requiredEnd i64)
      (local $memoryBytes i64)
      (if (i64.gt_u (local.get $requiredEnd) (i64.const ${maxAddress})) (then (call ${failDef})))
      ${reserve}
      (local.set $memoryBytes ${memoryBytes})
      (if (i64.gt_u (local.get $requiredEnd) (local.get $memoryBytes))
        (then
          (if (i32.eq (memory.grow ${pagesToGrow}) (i32.const -1))
            (then (call ${failDef})))))
      ${refreshLimit}`,
  );
  const writeRecord = (output: Fragment, end: Fragment, style: Fragment) => {
    const growForRecord = wat`(call ${grow}
      (i64.add (i64.extend_i32_u ${output}) (i64.const ${record.bytes})))`;
    const makeRoom = lazyReserve
      ? wat`(if (i32.ge_u ${output} (global.get ${limit})) (then ${growForRecord}))`
      : growForRecord;
    return wat`${makeRoom}
      (i32.store ${output} ${end})
      (i32.store ${recordWordOffset} ${output} ${style})
      (i32.add ${output} (i32.const ${record.bytes}))`;
  };
  const body = (styleEncoding: "raw" | "mapped") => {
    const index = wat`(local.get $style)`;
    const style = styleEncoding === "raw" ? index : hostStyle(base, index);
    return wat`(param $output i32) (param $end i32) (param $style i32) (result i32)
      ${writeRecord(wat`(local.get $output)`, wat`(local.get $end)`, style)}`;
  };
  return {
    emit: func("emit", () => body("mapped")),
    emitRaw: func("emitRaw", () => body("raw")),
    writeFinalSpan: ({ out, pendingEnd, pendingStyle }) => {
      const style = hostStyle(base, wat`(local.get ${pendingStyle})`);
      return wat`${writeRecord(wat`(local.get ${out})`, wat`(local.get ${pendingEnd})`, style)}
        (local.set ${out})`;
    },
    limit,
    grow,
    init: refreshLimit,
  };
}

/** Mark an emitted injection segment as the last one, unless its address is -1. */
export const sealHost = func(
  "sealHost",
  () => wat`(param $last i32)
    (if (i32.ne (local.get $last) (i32.const -1))
      (then
        (i32.store ${recordWordOffset}
          (local.get $last)
          (i32.or (i32.load ${recordWordOffset} (local.get $last)) (i32.const ${lastSegmentFlag})))))`,
);

/** Inclusive runs of consecutive bytes. */
export function rangesOf(bytes: readonly number[]): [number, number][] {
  const ranges: [number, number][] = [];
  for (const byte of bytes) {
    const last = ranges.at(-1);
    if (last && last[1] === byte - 1) last[1] = byte;
    else ranges.push([byte, byte]);
  }
  return ranges;
}

/** Advance over the UTF-8 sequence at start, stopping at limit or the first invalid continuation. */
export const charEnd = func("charEnd", () => {
  const lead = "(local.get $leadByte)";
  const twoByteLead = byteInRange(lead, ...utf8.lead.two);
  const threeByteLead = byteInRange(lead, ...utf8.lead.three);
  const fourByteLead = byteInRange(lead, ...utf8.lead.four);
  const nextByte = "(i32.load8_u (i32.add (local.get $input) (local.get $end)))";
  const [continuationStart, continuationEnd] = utf8.continuation;
  const continuationRangeWidth = continuationEnd - continuationStart;
  const invalidContinuation = `(i32.gt_u
    (i32.sub ${nextByte} (i32.const ${continuationStart}))
    (i32.const ${continuationRangeWidth}))`;
  return raw(`(param $input i32) (param $start i32) (param $limit i32) (result i32)
    (local $leadByte i32) (local $width i32) (local $end i32)
    (local.set $leadByte (i32.load8_u (i32.add (local.get $input) (local.get $start))))
    (local.set $width
      (if (result i32) ${twoByteLead}
        (then (i32.const 2))
        (else
          (if (result i32) ${threeByteLead}
            (then (i32.const 3))
            (else
              (if (result i32) ${fourByteLead}
                (then (i32.const 4))
                (else (i32.const 1))))))))
    (local.set $end (i32.add (local.get $start) (i32.const 1)))
    (block $done (loop $more
      (br_if $done
        (i32.or
          (i32.ge_u (local.get $end) (local.get $limit))
          (i32.ge_u (i32.sub (local.get $end) (local.get $start)) (local.get $width))))
      (br_if $done ${invalidContinuation})
      (local.set $end (i32.add (local.get $end) (i32.const 1)))
      (br $more)))
    (local.get $end)`);
});

/** Mask of the lanes whose unsigned byte belongs to the sorted set. */
export function vectorByteSet(bytes: readonly number[], chunk: string): string {
  if (!bytes.length) return splat(0);
  if (bytes.length === 256) return splat(255);
  const eq = (byte: number) => `(i8x16.eq ${chunk} ${splat(byte)})`;
  if (bytes.length <= 3) return v128Or(bytes.map(eq));
  if (bytes.length >= 253) {
    const omitted = Array.from({ length: 256 }, (_, i) => i).filter((b) => !bytes.includes(b));
    return `(v128.not ${v128Or(omitted.map(eq))})`;
  }
  const first = bytes[0]!;
  if (bytes.at(-1)! - first + 1 === bytes.length) {
    return `(i8x16.le_u (i8x16.sub ${chunk} ${splat(first)}) ${splat(bytes.length - 1)})`;
  }

  // Index a 16×16 membership matrix by the high and low nibbles. Equal rows
  // share a bit, so most sets need only one pair of shuffle tables.
  const rows = Array<number>(16).fill(0);
  for (const byte of bytes) rows[byte >>> 4]! |= 1 << (byte & 15);
  const patterns = [...new Set(rows)].filter((row) => row !== 0);
  const lo = `(v128.and ${chunk} ${splat(15)})`;
  const hi = `(v128.and (i16x8.shr_u ${chunk} (i32.const 4)) ${splat(15)})`;
  const parts: string[] = [];
  for (let i = 0; i < patterns.length; i += 8) {
    const group = patterns.slice(i, i + 8);
    const low = Array.from({ length: 16 }, (_, bit) =>
      group.reduce((mask, row, j) => (row & (1 << bit) ? mask | (1 << j) : mask), 0),
    );
    const high = rows.map((row) => {
      const j = group.indexOf(row);
      return j < 0 ? 0 : 1 << j;
    });
    parts.push(`(v128.and (i8x16.swizzle (v128.const i8x16 ${low.join(" ")}) ${lo})
      (i8x16.swizzle (v128.const i8x16 ${high.join(" ")}) ${hi}))`);
  }
  return `(i8x16.ne ${v128Or(parts)} ${splat(0)})`;
}

/** Scan [pos, end) for sorted, distinct ASCII stops and, optionally, any high byte. */
export function stopScan(name: string, bytes: readonly number[], high: boolean): Def {
  if (
    (!bytes.length && !high) ||
    bytes.some(
      (byte, i) =>
        !Number.isInteger(byte) || byte < 0 || byte >= 128 || (i > 0 && byte <= bytes[i - 1]!),
    )
  )
    throw new Error(
      "Scan stops must be sorted, distinct ASCII bytes; an empty set requires high-byte stops",
    );
  const asciiVector = bytes.length ? vectorByteSet(bytes, "(local.get $chunk)") : "";
  const scalarTests = rangesOf(bytes).map(([first, last]) =>
    first === last
      ? `(i32.eq (local.get $byte) (i32.const ${first}))`
      : byteInRange("(local.get $byte)", first, last),
  );
  let scalar = i32Or(scalarTests);
  let vector = asciiVector;
  if (high) {
    const highByteVector = `(i8x16.lt_s (local.get $chunk) ${splat(0)})`;
    const highByteScalar = `(i32.ge_u (local.get $byte) (i32.const 128))`;
    vector = v128Or(asciiVector ? [asciiVector, highByteVector] : [highByteVector]);
    scalar = i32Or(scalar ? [scalar, highByteScalar] : [highByteScalar]);
  }
  return func(name, () =>
    raw(`(param $input i32) (param $pos i32) (param $end i32) (result i32)
      (local $chunk v128) (local $mask i32) (local $byte i32)
      (block $done
        (block $tail (loop $vectors
          (br_if $tail (i32.lt_u (i32.sub (local.get $end) (local.get $pos)) (i32.const 16)))
          (local.set $chunk (v128.load (i32.add (local.get $input) (local.get $pos))))
          (local.set $mask (i8x16.bitmask ${vector}))
          (if (local.get $mask)
            (then
              (local.set $pos (i32.add (local.get $pos) (i32.ctz (local.get $mask))))
              (br $done)))
          (local.set $pos (i32.add (local.get $pos) (i32.const 16)))
          (br $vectors)))
        (loop $scalar
          (br_if $done (i32.ge_u (local.get $pos) (local.get $end)))
          (local.set $byte (i32.load8_u (i32.add (local.get $input) (local.get $pos))))
          (br_if $done ${scalar})
          (local.set $pos (i32.add (local.get $pos) (i32.const 1)))
          (br $scalar)))
      (local.get $pos)`),
  );
}

// Inline templates. The caller owns and initializes all locals and globals.

type OutputSpan = { out: Local; pendingStyle: Local };
type BufferedSpan = OutputSpan & { pendingEnd: Local; pendingAddress?: Local };
type StoredSpan = OutputSpan & { pendingAddress: Local; pendingEnd?: never };
type PendingSpan = BufferedSpan | StoredSpan;

export type InjectedSpan = PendingSpan & { pendingAddress: Local };

/** Write the pending span; the caller guarantees that it is present and unflushed. */
function emitPending(span: BufferedSpan, emit: Def): Fragment {
  const { out, pendingEnd, pendingStyle } = span;
  return wat`(local.set ${out}
    (call ${emit} (local.get ${out}) (local.get ${pendingEnd}) (local.get ${pendingStyle})))`;
}

/** Flush an unflushed pending span without clearing the pending state. */
export function flushSpan(span: PendingSpan, emit: Def): Fragment {
  if (!span.pendingEnd) return wat``;
  const { pendingAddress, pendingStyle } = span;
  const pending = pendingAddress
    ? wat`(i32.and
      (i32.ge_s (local.get ${pendingStyle}) (i32.const 0))
      (i32.eq (local.get ${pendingAddress}) (i32.const -1)))`
    : wat`(i32.ge_s (local.get ${pendingStyle}) (i32.const 0))`;
  const write = emitPending(span, emit);
  return wat`(if ${pending} (then ${write}))`;
}

/** Extend the current span, or start a new one when the style changes. */
export function coalesce(span: PendingSpan, end: Local, style: Local, emit: Def): Fragment {
  const { out, pendingAddress, pendingStyle, pendingEnd } = span;
  if (!pendingEnd) {
    return wat`(if (i32.ne (local.get ${pendingStyle}) (local.get ${style}))
      (then
        (local.set ${pendingStyle} (local.get ${style}))
        (local.set ${pendingAddress} (local.get ${out}))
        (local.set ${out}
          (call ${emit} (local.get ${out}) (local.get ${end}) (local.get ${style}))))
      (else (i32.store (local.get ${pendingAddress}) (local.get ${end}))))`;
  }
  const clearAddress = pendingAddress ? wat`(local.set ${pendingAddress} (i32.const -1))` : wat``;
  const updateAddress = pendingAddress
    ? wat`(if (i32.ne (local.get ${pendingAddress}) (i32.const -1))
      (then (i32.store (local.get ${pendingAddress}) (local.get ${end}))))`
    : wat``;
  const flush = flushSpan(span, emit);
  return wat`(if (i32.ne (local.get ${pendingStyle}) (local.get ${style}))
      (then ${flush} ${clearAddress}
        (local.set ${pendingStyle} (local.get ${style}))))
    (local.set ${pendingEnd} (local.get ${end}))
    ${updateAddress}`;
}

export type InjectionState = {
  span: InjectedSpan;
  host: Local;
  hostId: Local;
  hostDepth: Local;
  hostLast: Local;
  hostCurrent: Local;
  depth: Local;
  openAction: Local;
  openStart: Local;
  openEnd: Local;
};

/** Open the staged named (action 1) or static (action 2) injection. */
export function openInjection(
  state: InjectionState,
  defs: { emit: Def; emitRaw: Def; fail: Def; injections: Def },
): Fragment {
  const {
    span,
    host,
    hostId,
    hostDepth,
    hostLast,
    hostCurrent,
    depth,
    openAction,
    openStart,
    openEnd,
  } = state;
  const { out, pendingStyle, pendingAddress } = span;
  const { emit, emitRaw, fail: failDef, injections } = defs;
  const flush = span.pendingEnd
    ? wat`(if
      (i32.and
        (i32.ge_s (local.get ${pendingStyle}) (i32.const 0))
        (i32.eq (local.get ${pendingAddress}) (i32.const -1)))
      (then
        (local.set ${pendingAddress} (local.get ${out}))
        ${emitPending(span, emit)}))`
    : wat``;
  return wat`(if (local.get ${host}) (then (call ${failDef})))
    (if (i32.ge_u (global.get ${injections}) (i32.const ${injectionLimit})) (then (call ${failDef})))
    ${flush}
    (local.set ${hostId} (global.get ${injections}))
    (global.set ${injections} (i32.add (global.get ${injections}) (i32.const 1)))
    (if (i32.eq (local.get ${openAction}) (i32.const ${injectionAction.named}))
      (then
        (local.set ${out}
          (call ${emitRaw}
            (local.get ${out})
            (i32.const 0)
            (i32.or (i32.const ${namedInjectionKind}) (local.get ${hostId}))))
        (local.set ${out}
          (call ${emitRaw} (local.get ${out}) (local.get ${openStart}) (local.get ${openEnd}))))
      (else
        (local.set ${out}
          (call ${emitRaw}
            (local.get ${out})
            (local.get ${openStart})
            (i32.or (i32.const ${staticInjectionKind}) (local.get ${hostId}))))))
    (local.set ${host} (i32.const 1))
    (local.set ${hostDepth} (local.get ${depth}))
    (local.set ${hostLast} (i32.const -1))
    (local.set ${hostCurrent} (i32.const -1))
    (local.set ${openAction} (i32.const ${injectionAction.none}))`;
}

/** Extend the current injection segment, or write a new one after flushing text. */
export function emitSegment(
  state: { span: InjectedSpan; hostId: Local; hostLast: Local; hostCurrent: Local },
  end: Local,
  defs: { emit: Def; emitRaw: Def },
): Fragment {
  const { span, hostId, hostLast, hostCurrent } = state;
  const { out, pendingStyle, pendingAddress } = span;
  const { emit, emitRaw } = defs;
  const flush = flushSpan(span, emit);
  return wat`${flush}
    (local.set ${pendingStyle} (i32.const -1))
    (local.set ${pendingAddress} (i32.const -1))
    (if (i32.ne (local.get ${hostCurrent}) (i32.const -1))
      (then (i32.store (local.get ${hostCurrent}) (local.get ${end})))
      (else
        (local.set ${hostCurrent} (local.get ${out}))
        (local.set ${hostLast} (local.get ${out}))
        (local.set ${out}
          (call ${emitRaw}
            (local.get ${out})
            (local.get ${end})
            (i32.or (i32.const ${segmentKind}) (local.get ${hostId}))))))`;
}

/** Emit a nonempty group and clear the pending span and current segment. */
export function emitGroup(
  state: { span: PendingSpan; wrapStyle: Local; wrapStart: Local } & (
    | { hostCurrent: Local; span: InjectedSpan }
    | { hostCurrent?: never; span: PendingSpan & { pendingAddress?: never } }
  ),
  end: Local,
  base: Fragment,
  defs: { emit: Def; emitRaw: Def; groups: Def },
): Fragment {
  const { span, wrapStyle, wrapStart, hostCurrent } = state;
  const { out, pendingStyle, pendingAddress } = span;
  const { emit, emitRaw, groups } = defs;
  const flush = flushSpan(span, emit);
  const mappedStyle = hostStyle(base, wat`(local.get ${wrapStyle})`);
  const clearHost =
    hostCurrent && pendingAddress
      ? wat`(local.set ${pendingAddress} (i32.const -1)) (local.set ${hostCurrent} (i32.const -1))`
      : wat``;
  return wat`(if
    (i32.and
      (i32.ge_s (local.get ${wrapStyle}) (i32.const 0))
      (i32.lt_u (local.get ${wrapStart}) (local.get ${end})))
    (then ${flush}
      (local.set ${pendingStyle} (i32.const -1))
      ${clearHost}
      (local.set ${out}
        (call ${emitRaw}
          (local.get ${out})
          (local.get ${wrapStart})
          (i32.or
            (i32.const ${groupKind})
            ${mappedStyle})))
      (global.set ${groups} (i32.add (global.get ${groups}) (i32.const 1)))))`;
}

/** An unsigned inclusive range test; `value` is a folded i32 expression. */
export function byteInRange(value: string, first: number, last: number): string {
  return `(i32.le_u (i32.sub ${value} (i32.const ${first})) (i32.const ${last - first}))`;
}

function chain(operator: string, terms: readonly string[], seed: string): string {
  return terms.reduce((left, right) => (left ? `(${operator} ${left} ${right})` : right), seed);
}

/** Left-fold i32 OR; an empty list returns the seed, or an empty string without one. */
export function i32Or(terms: readonly string[], seed = ""): string {
  return chain("i32.or", terms, seed);
}

/** Left-fold i32 AND; an empty list returns the seed, or an empty string without one. */
export function i32And(terms: readonly string[], seed = ""): string {
  return chain("i32.and", terms, seed);
}

/** Left-fold vector OR; an empty list returns the seed, or an empty string without one. */
export function v128Or(terms: readonly string[], seed = ""): string {
  return chain("v128.or", terms, seed);
}

/** Byte ranges for width detection and strict scalar decoding, respectively. */
export const utf8 = {
  continuation: [0x80, 0xbf],
  lead: { two: [0xc0, 0xdf], three: [0xe0, 0xef], four: [0xf0, 0xf7] },
  scalarLead: { two: [0xc2, 0xdf], three: [0xe0, 0xef], four: [0xf0, 0xf4] },
} as const;

/** Values staged in the open-action local before an injection is emitted. */
export const injectionAction = { none: 0, named: 1, static: 2 } as const;

/** A byte splat as a constant vector; engines fold it into the consuming comparison. */
export function splat(byte: number): string {
  return `(v128.const i8x16 ${Array(16).fill(byte).join(" ")})`;
}
