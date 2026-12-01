import type { Manifest } from "#/abi/mod.ts";
import type { WordEffect, Effect } from "#/grammar/mod.ts";

type WordSelectionOptions = {
  styles: string[];
  names: string[];
  shapeOf: (ops: Effect[]) => string;
  actions: (words: number[]) => number;
};

export function lowerWordSelection(
  classification: WordEffect,
  lookup: (cases: WordEffect["cases"], results: readonly number[], caseless?: boolean) => string,
  branch: (effects: readonly Effect[]) => string,
  options: WordSelectionOptions,
): string {
  const groups = new Map<string, readonly Effect[]>();
  for (const { then } of classification.cases) groups.set(JSON.stringify(then), then);
  const keys = [...groups.keys()];
  const results = classification.cases.map(({ then }) => keys.indexOf(JSON.stringify(then)));
  const lookupName = lookup(classification.cases, results, classification.caseless);

  const effectsByGroup = [...groups.values()];
  const branches =
    lowerPackedSelection(effectsByGroup, options) ??
    effectsByGroup
      .map(
        (effects, i) =>
          `(if (i32.eq (local.get $word) (i32.const ${i})) (then ${branch(effects)}))`,
      )
      .join("\n");
  return `(local.set $word (call ${lookupName} (local.get $input) (local.get $pos) (local.get $matchCursor)))
    ${branches}
    ${branch(classification.otherwise)}`;
}

function lowerPackedSelection(
  groups: readonly (readonly Effect[])[],
  { styles, names, shapeOf, actions }: WordSelectionOptions,
): string | undefined {
  if (groups.length < 8 || styles.length > 256 || names.length > 256) return;
  if (
    !groups.every((effects) => {
      const paints = effects.filter((effect) => effect.kind === "paint");
      const ops = effects.filter((effect) => effect.kind !== "paint");
      return (
        paints.length === 1 &&
        ops.length <= 2 &&
        ops.every((op) => op.kind === "goto" || op.kind === "push" || op.kind === "pop")
      );
    })
  )
    return;

  const destinations: string[] = [];
  const usesTarget = [false, false];
  const words = groups.map((effects) => {
    const ops = effects.filter((effect) => effect.kind !== "paint");
    const destination = ops.length ? shapeOf(ops) : "$paint";
    let destIndex = destinations.indexOf(destination);
    if (destIndex === -1) destIndex = destinations.push(destination) - 1;

    const paint = effects.find((effect) => effect.kind === "paint")!;
    const targets = ops.map((op, i) => {
      const target =
        op.kind === "goto" || op.kind === "push"
          ? op.state
          : op.kind === "pop"
            ? op.fallback
            : undefined;
      if (target === undefined) return 0;
      usesTarget[i] = true;
      return names.indexOf(target);
    });
    return (
      (destIndex |
        (styles.indexOf(paint.style) << 8) |
        ((targets[0] ?? 0) << 16) |
        ((targets[1] ?? 0) << 24)) >>>
      0
    );
  });
  if (destinations.length > 128) return;

  const start = actions(words);
  const index = start ? `(i32.add (local.get $word) (i32.const ${start}))` : "(local.get $word)";
  const targets = [
    usesTarget[0]
      ? `(local.set $target0 (i32.and (i32.shr_u (local.get $word) (i32.const 16)) (i32.const 255)))`
      : "",
    usesTarget[1] ? `(local.set $target1 (i32.shr_u (local.get $word) (i32.const 24)))` : "",
  ].join("\n");
  const dispatch =
    destinations.length === 1
      ? `(br ${destinations[0]})`
      : `(local.set $word (i32.and (local.get $word) (i32.const 255)))
        ${destinations
          .slice(0, -1)
          .map(
            (destination, i) =>
              `(br_if ${destination} ${i === 0 ? "(i32.eqz (local.get $word))" : `(i32.eq (local.get $word) (i32.const ${i}))`})`,
          )
          .join("\n")}
        (br ${destinations.at(-1)!})`;

  return `(if (i32.ge_s (local.get $word) (i32.const 0))
    (then
      (local.set $word (call $wordAction ${index}))
      (local.set $style (i32.and (i32.shr_u (local.get $word) (i32.const 8)) (i32.const 255)))
      ${targets}
      ${dispatch}))`;
}

const encoder = new TextEncoder();
const fnvOffset = 0x811c9dc5;
const fnvPrime = 0x01000193;
const bucketCount = 256;
const bucketMask = bucketCount - 1;
const bucketOffsetBytes = 2;
const maxTableSize = 0xffff;
const uppercaseA = "A".charCodeAt(0);
const lowercaseA = "a".charCodeAt(0);
const lowercaseZ = "z".charCodeAt(0);
const asciiCaseBit = lowercaseA - uppercaseA;
const asciiLetterCount = 26;

function hashWord(bytes: readonly number[]): number {
  return (
    bytes.reduce((hash, byte) => Math.imul(hash ^ byte, fnvPrime) >>> 0, fnvOffset) & bucketMask
  );
}
const foldASCII = (value: string) =>
  `(i32.or ${value}
    (select
      (i32.const ${asciiCaseBit})
      (i32.const 0)
      (i32.lt_u (i32.sub ${value} (i32.const ${uppercaseA})) (i32.const ${asciiLetterCount}))))`;

const foldByte = (byte: number, caseless: boolean) =>
  caseless && byte >= uppercaseA && byte < uppercaseA + asciiLetterCount
    ? byte + asciiCaseBit
    : byte;

/**
 * A word table's bucket: the hash of a word's length and its first and last bytes (folded when
 * caseless), so the lookup hashes three values instead of the whole word.
 */
function outerBucket(bytes: Uint8Array, caseless: boolean): number {
  const keys = [bytes.length, foldByte(bytes[0]!, caseless), foldByte(bytes.at(-1)!, caseless)];
  return keys.reduce((hash, key) => Math.imul(hash ^ key, fnvPrime) >>> 0, fnvOffset) & bucketMask;
}

/** `outerBucket` over the input word, unmasked. */
function outerBucketInput(caseless: boolean): string {
  const firstByte = "(i32.load8_u (i32.add (local.get $input) (local.get $start)))";
  const lastByte =
    "(i32.load8_u (i32.add (local.get $input) (i32.sub (local.get $end) (i32.const 1))))";
  const keys = [
    "(local.get $length)",
    caseless ? foldASCII(firstByte) : firstByte,
    caseless ? foldASCII(lastByte) : lastByte,
  ];
  return keys.reduce(
    (hash, key) => `(i32.mul (i32.xor ${hash} ${key}) (i32.const ${fnvPrime}))`,
    `(i32.const ${fnvOffset | 0})`,
  );
}

const samplePrime = 0x9e3779b1;
const sampleCaseMask = 0x20202020;

// Large tables need more entropy than length and the two end bytes (which often share an affix).
// Setting all four case bits is safe for bucket selection: exact comparison still folds only A–Z.
function sampledBucket(bytes: Uint8Array, caseless: boolean, bits: number): number {
  const length = bytes.length;
  const head = bytes[0]! | ((bytes[1] ?? 0) << 8);
  const tail = length < 2 ? 0 : bytes[length - 2]! | (bytes[length - 1]! << 8);
  const sample = head | (tail << 16) | (caseless ? sampleCaseMask : 0);
  return Math.imul(sample ^ length, samplePrime) >>> (32 - bits);
}

function sampledBucketInput(caseless: boolean, bits: number, min: number): string {
  const start = "(i32.add (local.get $input) (local.get $start))";
  const tail = "(i32.add (local.get $input) (i32.sub (local.get $end) (i32.const 2)))";
  const pair = `(i32.or (i32.load16_u ${start}) (i32.shl (i32.load16_u ${tail}) (i32.const 16)))`;
  const sample =
    min >= 2
      ? pair
      : `(if (result i32) (i32.ge_u (local.get $length) (i32.const 2))
          (then ${pair}) (else (i32.load8_u ${start})))`;
  const folded = caseless ? `(i32.or ${sample} (i32.const ${sampleCaseMask}))` : sample;
  return `(i32.shr_u (i32.mul (i32.xor ${folded} (local.get $length))
    (i32.const ${samplePrime})) (i32.const ${32 - bits}))`;
}

function hashInput(caseless: boolean): string {
  const inputByte = "(i32.load8_u (i32.add (local.get $input) (local.get $cursor)))";
  const hashByte = caseless ? foldASCII(inputByte) : inputByte;
  const initial = fnvOffset | 0;
  return `(local.set $hash (i32.const ${initial}))
    (local.set $cursor (local.get $start))
    (block $hashed (loop $hashNextByte
      (br_if $hashed (i32.ge_u (local.get $cursor) (local.get $end)))
      (local.set $hash (i32.mul (i32.xor (local.get $hash) ${hashByte}) (i32.const ${fnvPrime})))
      (local.set $cursor (i32.add (local.get $cursor) (i32.const 1)))
      (br $hashNextByte)))`;
}

/** Lower a completed-word lookup to a function returning its branch index or -1. */
export function wordFunction(
  name: string,
  cases: WordEffect["cases"],
  results: readonly number[],
  strategy: "auto" | "packed" | "hash" = "auto",
  caseless = false,
): string {
  const words = cases.map(({ text }) => [...encoder.encode(text)]);
  const compare = (bytes: number[], index: number, length: "known" | "checked" = "checked") => {
    const tests =
      length === "known"
        ? []
        : [`(i32.eq (i32.sub (local.get $end) (local.get $start)) (i32.const ${bytes.length}))`];
    for (let at = 0; at < bytes.length;) {
      const width = bytes.length - at >= 4 ? 4 : bytes.length - at >= 2 ? 2 : 1;
      const value = bytes.slice(at, at + width).reduceRight((v, b) => v * 256 + b, 0) | 0;
      const load = width === 4 ? "i32.load" : width === 2 ? "i32.load16_u" : "i32.load8_u";
      const offset = `offset=${at}`;
      const loaded = `(${load} ${offset} (i32.add (local.get $input) (local.get $start)))`;
      const mask = bytes
        .slice(at, at + width)
        .reduce(
          (m, b, i) => m | (b >= lowercaseA && b <= lowercaseZ ? asciiCaseBit << (8 * i) : 0),
          0,
        );
      const actual = caseless && mask ? `(i32.or ${loaded} (i32.const ${mask}))` : loaded;
      tests.push(`(i32.eq ${actual} (i32.const ${value}))`);
      at += width;
    }
    // Nested tests preserve the length guard before any loads.
    const result = results[index];
    return tests.reduceRight(
      (inner, condition) => `(if ${condition} (then ${inner}))`,
      `(return (i32.const ${result}))`,
    );
  };
  const packed = strategy === "packed" || (strategy === "auto" && words.length < 32);
  const byLength = new Map<number, number[]>();
  for (const [index, bytes] of words.entries())
    byLength.set(bytes.length, [...(byLength.get(bytes.length) ?? []), index]);
  // Enough words of several lengths: dispatch on the length once, then compare without it.
  if (packed && words.length >= 6 && byLength.size >= 2) {
    const lengths = [...byLength].sort(([a], [b]) => a - b);
    const shortest = lengths[0]![0];
    const span = lengths.at(-1)![0] - shortest + 1;
    const labels = new Map(lengths.map(([length], i) => [length, `$length${i}`]));
    const table = Array.from({ length: span }, (_, i) => labels.get(shortest + i) ?? "$miss");
    const dispatch = `(br_table ${table.join(" ")} $miss
      (i32.sub (local.get $length) (i32.const ${shortest})))`;
    const body = lengths.reduce((inner, [, indexes], i) => {
      const comparisons = indexes.map((index) => compare(words[index]!, index, "known")).join("\n");
      return `(block $length${i} ${inner})
        ${comparisons}
        (br $miss)`;
    }, dispatch);
    return `(func ${name} (param $input i32) (param $start i32) (param $end i32) (result i32)
      (local $length i32)
      (local.set $length (i32.sub (local.get $end) (local.get $start)))
      (block $miss ${body})
      (i32.const -1))`;
  }
  if (packed) {
    const comparisons = words.map((bytes, index) => compare(bytes, index)).join("\n");
    return `(func ${name} (param $input i32) (param $start i32) (param $end i32) (result i32)
      ${comparisons}
      (i32.const -1))`;
  }

  const buckets = new Map<number, number[]>();
  words.forEach((bytes, i) => {
    const h = hashWord(bytes);
    buckets.set(h, [...(buckets.get(h) ?? []), i]);
  });
  const entries = [...buckets];
  const labels = new Map(entries.map(([h], i) => [h, `$bucket${i}`]));
  const table = Array.from({ length: bucketCount }, (_, i) => labels.get(i) ?? "$miss");
  const tableLabels = table.join(" ");
  const dispatch = `(br_table ${tableLabels} $miss (i32.and (local.get $hash) (i32.const ${bucketMask})))`;
  const body = entries.reduce((inner, [, indexes], i) => {
    const label = `$bucket${i}`;
    const comparisons = indexes.map((index) => compare(words[index]!, index)).join("\n");
    return `(block ${label} ${inner})
      ${comparisons}
      (br $miss)`;
  }, dispatch);
  const min = Math.min(...words.map((bytes) => bytes.length));
  const max = Math.max(...words.map((bytes) => bytes.length));
  const hash = hashInput(caseless);
  return `(func ${name} (param $input i32) (param $start i32) (param $end i32) (result i32)
    (local $hash i32) (local $cursor i32)
    (if
      (i32.or
        (i32.lt_u (i32.sub (local.get $end) (local.get $start)) (i32.const ${min}))
        (i32.gt_u (i32.sub (local.get $end) (local.get $start)) (i32.const ${max})))
      (then (return (i32.const -1))))
    ${hash}
    (block $miss ${body})
    (i32.const -1))`;
}

/** Lower a large classification to exact-checked hash buckets in module scratch. */
export function wordTable(
  name: string,
  cases: WordEffect["cases"],
  results: readonly number[],
  offset: number,
  caseless = false,
): { code: string; data: string; size: number } | undefined {
  const words = cases.map(({ text }) => encoder.encode(text));
  if (!words.length) return;
  let min = Infinity;
  let max = 0;
  let textBytes = 0;
  for (const bytes of words) {
    if (!bytes.length) return;
    min = Math.min(min, bytes.length);
    max = Math.max(max, bytes.length);
    textBytes += bytes.length;
  }

  const large = words.length >= 2 * bucketCount;
  const firstResult = results[0]! | 0;
  const maxResult = results.reduce((max, result) => Math.max(max, result >>> 0), 0);
  const resultBytes = results.every((result) => (result | 0) === firstResult)
    ? 0
    : maxResult <= 0xff
      ? 1
      : maxResult <= 0xffff
        ? 2
        : 4;
  const lengthBytes = max <= 0xff ? 1 : 2;
  const textAt = lengthBytes + resultBytes;
  const payloadSize = words.length * textAt + textBytes;
  // Adjacent offsets delimit each bucket, including the last one.
  const availableBuckets = (maxTableSize - payloadSize) / bucketOffsetBytes - 1;
  if (availableBuckets < bucketCount) return;
  const bits = large
    ? Math.min(Math.ceil(Math.log2(words.length)), Math.floor(Math.log2(availableBuckets)))
    : Math.log2(bucketCount);
  const headerSize = (2 ** bits + 1) * bucketOffsetBytes;
  const size = headerSize + payloadSize;
  const data = new Uint8Array(size);
  const view = new DataView(data.buffer);
  const buckets: number[][] = Array.from({ length: 2 ** bits }, () => []);
  for (const [i, bytes] of words.entries()) {
    const bucket = large ? sampledBucket(bytes, caseless, bits) : outerBucket(bytes, caseless);
    buckets[bucket]!.push(i);
  }
  let entry = headerSize;
  for (const [bucket, indexes] of buckets.entries()) {
    view.setUint16(bucket * bucketOffsetBytes, entry, true);
    // Preserve the lookup order of the prepended chains.
    for (const i of indexes.reverse()) {
      const bytes = words[i]!;
      if (lengthBytes === 1) view.setUint8(entry, bytes.length);
      else view.setUint16(entry, bytes.length, true);
      const result = results[i]!;
      if (resultBytes === 1) view.setUint8(entry + lengthBytes, result);
      else if (resultBytes === 2) view.setUint16(entry + lengthBytes, result, true);
      else if (resultBytes === 4) view.setInt32(entry + lengthBytes, result, true);
      data.set(bytes, entry + textAt);
      entry += textAt + bytes.length;
    }
  }
  view.setUint16(headerSize - bucketOffsetBytes, size, true);
  const compareByte =
    "(i32.load8_u (i32.add (local.get $input) (i32.add (local.get $start) (local.get $byteIndex))))";
  const inputCompareByte = caseless ? foldASCII(compareByte) : compareByte;
  const segment = `$${name.slice(1)}data`;
  const ready = `$${name.slice(1)}ready`;
  const addr = `(i32.add (global.get $base) (i32.const ${offset}))`;
  const bucketIndex = large
    ? sampledBucketInput(caseless, bits, min)
    : `(i32.and ${outerBucketInput(caseless)} (i32.const ${bucketMask}))`;
  const loadLength = `(i32.load${8 * lengthBytes}_u (local.get $entry))`;
  const result =
    resultBytes === 0
      ? `(i32.const ${firstResult})`
      : `(i32.load${resultBytes === 4 ? "" : `${8 * resultBytes}_u`} offset=${lengthBytes} (local.get $entry))`;
  const encoded = `"${Array.from(data, (byte) => `\\${byte.toString(16).padStart(2, "0")}`).join("")}"`;
  return {
    size,
    data: `(data ${segment} ${encoded}) \n (global ${ready} (mut i32) (i32.const 0))`,
    code: `(func ${name} (param $input i32) (param $start i32) (param $end i32) (result i32)
      (local $length i32) (local $bucketAt i32) (local $entry i32) (local $limit i32)
      (local $entryLength i32) (local $byteIndex i32)
      (local.set $length (i32.sub (local.get $end) (local.get $start)))
      (if
        (i32.or
          (i32.lt_u (local.get $length) (i32.const ${min}))
          (i32.gt_u (local.get $length) (i32.const ${max})))
        (then (return (i32.const -1))))
      (if (i32.eqz (global.get ${ready}))
        (then
          (memory.init ${segment} ${addr} (i32.const 0) (i32.const ${size}))
          (global.set ${ready} (i32.const 1))))
      (local.set $bucketAt (i32.add ${addr} (i32.shl ${bucketIndex} (i32.const 1))))
      (local.set $entry (i32.add ${addr} (i32.load16_u (local.get $bucketAt))))
      (local.set $limit (i32.add ${addr} (i32.load16_u offset=${bucketOffsetBytes} (local.get $bucketAt))))
      (block $miss
        (br_if $miss (i32.eq (local.get $entry) (local.get $limit)))
        (loop $bucket
          (local.set $entryLength ${loadLength})
          (if (i32.eq (local.get $entryLength) (local.get $length))
            (then
              (local.set $byteIndex (i32.const 0))
              (block $different (loop $compare
                (br_if $different
                  (i32.ne ${inputCompareByte}
                    (i32.load8_u offset=${textAt} (i32.add (local.get $entry) (local.get $byteIndex)))))
                (local.set $byteIndex (i32.add (local.get $byteIndex) (i32.const 1)))
                (br_if $compare (i32.lt_u (local.get $byteIndex) (local.get $length))))
                (return ${result}))))
          (local.set $entry (i32.add (i32.add (local.get $entry) (local.get $entryLength)) (i32.const ${textAt})))
          (br_if $bucket (i32.ne (local.get $entry) (local.get $limit)))))
      (i32.const -1))`,
  };
}

export function wordFunctions(offset: number, manifest: Manifest) {
  let wordOffset = offset;
  const actionWords: number[] = [];
  const actionSlices = new Map<string, number>();
  const actions = (words: number[]) => {
    const key = JSON.stringify(words);
    let start = actionSlices.get(key);
    if (start === undefined) {
      start = actionWords.length;
      actionWords.push(...words);
      actionSlices.set(key, start);
    }
    return start;
  };
  const functions = new Map<string, { name: string; code: string; data?: string }>();
  const lookup = (cases: WordEffect["cases"], results: readonly number[], caseless = false) => {
    const key =
      JSON.stringify([cases.map(({ text }) => text), results]) + (caseless ? ":caseless" : "");
    let entry = functions.get(key);
    if (!entry) {
      const name = `$word${functions.size}`;
      const table =
        cases.length >= 32 ? wordTable(name, cases, results, wordOffset, caseless) : undefined;
      if (table) {
        wordOffset += table.size;
        manifest.areaBytes = Math.ceil(wordOffset / 16) * 16;
      }
      functions.set(
        key,
        (entry = {
          name,
          code: table?.code ?? wordFunction(name, cases, results, "auto", caseless),
          data: table?.data,
        }),
      );
    }
    return entry.name;
  };
  const finalize = () => {
    if (!actionWords.length) return { data: "", code: "" };
    const actionsOffset = Math.ceil(wordOffset / 4) * 4;
    const bytes = actionWords.flatMap((word) => [
      word & 255,
      (word >>> 8) & 255,
      (word >>> 16) & 255,
      word >>> 24,
    ]);
    const encoded = bytes.map((byte) => `\\${byte.toString(16).padStart(2, "0")}`).join("");
    manifest.areaBytes = Math.ceil((actionsOffset + bytes.length) / 16) * 16;
    return {
      data: `(data $wordActions "${encoded}") (global $wordActionsReady (mut i32) (i32.const 0))`,
      code: `(func $wordAction (param $index i32) (result i32)
        (if (i32.eqz (global.get $wordActionsReady))
          (then
            (memory.init $wordActions (i32.add (global.get $base) (i32.const ${actionsOffset})) (i32.const 0) (i32.const ${bytes.length}))
            (global.set $wordActionsReady (i32.const 1))))
        (i32.load offset=${actionsOffset}
          (i32.add (global.get $base) (i32.shl (local.get $index) (i32.const 2)))))`,
    };
  };
  return { functions, lookup, actions, finalize };
}
