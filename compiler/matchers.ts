import { type ByteSet, type Matcher, union } from "#/grammar/mod.ts";
import {
  byteStepsOf,
  lowerByteSteps,
  type ByteStep,
  lowerOne,
  lowerCharacter,
  lowerRun,
  lowerSeparatedRun,
  lowerBaseState,
  lowerNotNext,
  lowerLineEnd,
  lowerNotBehind,
  lowerPreviousChar,
} from "./bytes.ts";
import {
  lowerGroup,
  lowerQueueHas,
  lowerQueueNamed,
  lowerQueueFooter,
  lowerQueueText,
  lowerCaptured,
} from "./shell.ts";
import {
  lowerSameRun,
  columnValueMask,
  lowerColumnMatcher,
  lowerCounterZero,
  lowerCounterPositive,
} from "./slots.ts";

type FunctionCode = { name: string; code: string };

export type LowerContext = {
  member: (byte: string, set: ByteSet) => string;
  fresh: (hint: string) => string;
  save: () => string;
  rangesOf: (bytes: number[]) => [number, number][];
  runFunctions: Map<string, FunctionCode>;
  runCounts: Map<string, number>;
  separatedFunctions: Map<string, FunctionCode>;
  names: string[];
  hasSpeculation: boolean;
  runSlots: Map<string, number>;
  counterSlots: Map<string, number>;
  columns: string[];
  tabStop: number;
  frameBytes: number;
  framesOffset: number;
  prefix: PrefixCache;
  getSaves: () => number;
  outerField: () => string;
  needsCallerLocals: (matcher: Matcher) => boolean;
  matcher: (matcher: Matcher, fail: string, knownPrefix?: boolean) => string;
};

const prefixMiss = 0;
const suffixMiss = 1;
const prefixMatched = 2;

export type PrefixCache = {
  caches: Map<string, string>;
  counts: Map<string, number>;
  functions: Map<string, FunctionCode>;
};

export function lowerSequence(
  matchers: readonly Matcher[],
  fail: string,
  context: LowerContext,
  knownFirst = false,
): string {
  const code: string[] = [];
  let steps: ByteStep[] = [];
  const flush = () => {
    if (steps.length) code.push(lowerByteSteps(steps, fail));
    steps = [];
  };
  for (const [i, item] of matchers.entries()) {
    const next = i === 0 && knownFirst ? undefined : byteStepsOf(item);
    if (next) steps.push(...next);
    else {
      flush();
      code.push(context.matcher(item, fail, i === 0 && knownFirst));
    }
  }
  flush();
  return code.join("\n");
}

/** Dispatch on a shared input byte without reordering overlapping alternatives. */
function lowerLiteralChoice(
  alternatives: readonly (readonly Matcher[])[],
  fail: string,
  context: LowerContext,
): string | undefined {
  if (alternatives.length < 6) return;
  const buckets = new Map<number, Matcher[][]>();
  for (const [head, ...tail] of alternatives) {
    if (head?.kind !== "literal" || head.text.length === 0) return;
    const byte = head.text.charCodeAt(0);
    if (byte >= 128) return; // slice(1) must remove exactly one UTF-8 byte
    if (head.text.length > 1) tail.unshift({ kind: "literal", text: head.text.slice(1) });
    let bucket = buckets.get(byte);
    if (!bucket) buckets.set(byte, (bucket = []));
    bucket.push(tail);
  }
  if (buckets.size < 4) return;

  const start = context.save();
  const done = context.fresh("choiceDone");
  const miss = context.fresh("choiceMiss");
  const first = Math.min(...buckets.keys());
  const table = Array<string>(Math.max(...buckets.keys()) - first + 1).fill(miss);
  const blocks = Array.from(buckets, ([byte, tails]) => {
    const label = context.fresh("choiceByte");
    table[byte - first] = label;
    const body =
      tails.length === 1
        ? lowerSequence(tails[0]!, miss, context)
        : lowerEither({ kind: "either", alternatives: tails }, miss, context);
    return { label, body };
  });
  const byte = `(i32.load8_u (i32.add (local.get $input) (local.get ${start})))`;
  const dispatch = `(br_table ${table.join(" ")} ${miss} (i32.sub ${byte} (i32.const ${first})))`;
  const branches = blocks.reduce(
    (inner, { label, body }) => `(block ${label} ${inner}) ${body} (br ${done})`,
    dispatch,
  );
  return `(br_if ${fail} (i32.ge_u (local.get $matchCursor) (local.get $limit)))
    (local.set ${start} (local.get $matchCursor))
    (local.set $matchCursor (i32.add (local.get $matchCursor) (i32.const 1)))
    (block ${done}
      (block ${miss} ${branches})
      (local.set $matchCursor (local.get ${start}))
      (br ${fail}))`;
}

function lowerEither(
  m: Extract<Matcher, { kind: "either" }>,
  fail: string,
  context: LowerContext,
): string {
  const dispatch = lowerLiteralChoice(m.alternatives, fail, context);
  if (dispatch !== undefined) return dispatch;

  const { fresh, save } = context;
  const start = save();
  const done = fresh("either");
  const alternatives = m.alternatives.map((alternative) => {
    const miss = fresh("alternative");
    const matchers = lowerSequence(alternative, miss, context);
    return `(block ${miss} ${matchers}
        (br ${done}))
      (local.set $matchCursor (local.get ${start}))`;
  });
  const choices = alternatives.join("\n");
  return `(local.set ${start} (local.get $matchCursor))
    (block ${done} ${choices}
      (br ${fail}))`;
}

function lowerOpt(
  m: Extract<Matcher, { kind: "opt" }>,
  fail: string,
  context: LowerContext,
): string {
  const { fresh, save } = context;
  const start = save();
  const done = fresh("opt");
  const miss = fresh("miss");
  const matchers = lowerSequence(m.matchers, miss, context);
  return `(local.set ${start} (local.get $matchCursor))
    (block ${done}
      (block ${miss} ${matchers}
        (br ${done}))
      (local.set $matchCursor (local.get ${start})))`;
}

function lowerCachedPrefix(
  m: Extract<Matcher, { kind: "cachedPrefix" }>,
  fail: string,
  knownPrefix: boolean,
  context: LowerContext,
): string {
  const {
    fresh,
    save,
    prefix: { caches: prefixCaches, counts: prefixCounts, functions: prefixFunctions },
    needsCallerLocals,
    matcher,
    getSaves,
  } = context;
  let cache = prefixCaches.get(m.name);
  if (!cache) prefixCaches.set(m.name, (cache = `$prefix${prefixCaches.size}`));
  const prefixKey = JSON.stringify(m);
  const cacheStart = `${cache}Start`;
  const inCachedRange = `(i32.and
    (i32.ge_u (local.get $matchCursor) (local.get ${cacheStart}))
    (i32.lt_u (local.get $matchCursor) (local.get ${cache})))`;
  // Return the end and whether the first byte missed, the suffix missed, or it matched.
  if ((prefixCounts.get(prefixKey) ?? 0) >= 2 && !m.suffix.some(needsCallerLocals)) {
    const functionKey = JSON.stringify([m, knownPrefix]);
    let fn = prefixFunctions.get(functionKey);
    if (!fn) {
      const name = `$cached${prefixFunctions.size}`;
      const first = getSaves();
      const prefix = [
        knownPrefix
          ? `(local.set $matchCursor (i32.add (local.get $matchCursor) (i32.const 1)))`
          : matcher({ kind: "one", set: m.first }, "$miss"),
        matcher({ kind: "run", set: m.rest, min: 0 }, "$miss"),
      ].join("\n");
      const suffix = lowerSequence(m.suffix, "$suffixMiss", context);
      const locals = Array.from({ length: getSaves() - first }, (_, i) => {
        const savedPosition = `$backtrack${first + i}`;
        return `(local ${savedPosition} i32)`;
      });
      const localDeclarations = locals.join(" ");
      fn = {
        name,
        code: `(func ${name} (param $input i32) (param $matchCursor i32) (param $limit i32)
          (param $docStart i32) (result i32 i32)
          (local $matchByte i32) (local $end i32)
          ${localDeclarations}
          (block $miss ${prefix}
            (local.set $end (local.get $matchCursor))
            (block $suffixMiss ${suffix}
              (return (local.get $matchCursor) (i32.const ${prefixMatched})))
            (return (local.get $end) (i32.const ${suffixMiss})))
          (i32.const 0)
          (i32.const ${prefixMiss}))`,
      };
      prefixFunctions.set(functionKey, fn);
    }
    const start = save();
    const status = save();
    const name = fn.name;
    return `(br_if ${fail} ${inCachedRange})
      (local.set ${start} (local.get $matchCursor))
      (call ${name} (local.get $input) (local.get $matchCursor) (local.get $limit) (local.get $docStart))
      (local.set ${status})
      (local.set $matchCursor)
      (if (i32.ne (local.get ${status}) (i32.const ${prefixMatched}))
        (then
          (if (local.get ${status})
            (then
              (local.set ${cacheStart} (local.get ${start}))
              (local.set ${cache} (local.get $matchCursor))))
          (br ${fail})))`;
  }
  const done = fresh("prefixDone");
  const miss = fresh("prefixMiss");
  const end = save();
  const start = save();
  const first = matcher({ kind: "one", set: m.first }, fail);
  const rest = matcher({ kind: "run", set: m.rest, min: 0 }, fail);
  const suffix = lowerSequence(m.suffix, miss, context);
  return `(br_if ${fail} ${inCachedRange})
    (local.set ${start} (local.get $matchCursor))
    ${first}
    ${rest}
    (local.set ${end} (local.get $matchCursor))
    (block ${done}
      (block ${miss} ${suffix}
        (br ${done}))
      (local.set ${cacheStart} (local.get ${start}))
      (local.set ${cache} (local.get ${end}))
      (br ${fail}))`;
}

function lowerNotAhead(
  m: Extract<Matcher, { kind: "notAhead" }>,
  fail: string,
  context: LowerContext,
): string {
  const { fresh, save } = context;
  const start = save();
  const miss = fresh("notAhead");
  const matchers = lowerSequence(m.matchers, miss, context);
  return `(local.set ${start} (local.get $matchCursor))
    (block ${miss} ${matchers}
      (br ${fail}))
    (local.set $matchCursor (local.get ${start}))`;
}

function lowerAhead(
  m: Extract<Matcher, { kind: "ahead" }>,
  fail: string,
  context: LowerContext,
): string {
  const { save } = context;
  const start = save();
  const matchers = lowerSequence(m.matchers, fail, context);
  return `(local.set ${start} (local.get $matchCursor))
    ${matchers}
    (local.set $matchCursor (local.get ${start}))`;
}

const oneSet = (m: Matcher | undefined): ByteSet | undefined =>
  m?.kind === "one" ? m.set : undefined;

const alternativeSet = (alternative: readonly Matcher[]): ByteSet | undefined =>
  alternative.length === 1 ? oneSet(alternative[0]) : undefined;

const maximalRun = (context: LowerContext, set: ByteSet, fail: string) =>
  context.matcher({ kind: "run", set, min: 0 }, fail);

/**
 * if we have a bunch of single-byte matchers in a row,
 * we can lower it to an inline bulk operation
 */
function lowerRepeatedBytes(
  m: { readonly matchers: readonly Matcher[] },
  fail: string,
  context: LowerContext,
): string | undefined {
  if (m.matchers.length !== 1) return undefined;
  const body = m.matchers[0]!;
  const direct = oneSet(body);
  if (direct !== undefined) return maximalRun(context, direct, fail);
  if (body.kind !== "either") return undefined;

  const alternatives = body.alternatives;
  const lead = alternativeSet(alternatives[0] ?? []);
  if (lead === undefined) return undefined;
  // Alternatives that each consume one byte of their own set consume exactly the maximal
  // run of their union.
  const sets: ByteSet[] = [];
  for (const alternative of alternatives) {
    const set = alternativeSet(alternative);
    if (set === undefined) break;
    sets.push(set);
  }
  if (sets.length === alternatives.length) return maximalRun(context, union(...sets), fail);

  const { fresh, save } = context;
  const each = save();
  const done = fresh("repeat");
  const more = fresh("more");
  const miss = `${done}_miss`;
  const choice = lowerEither(
    { kind: "either", alternatives: alternatives.slice(1) },
    miss,
    context,
  );
  return `(block ${done} (loop ${more}
    ${maximalRun(context, lead, fail)}
    (local.set ${each} (local.get $matchCursor))
    (block ${miss}
      ${choice}
      (br_if ${done} (i32.eq (local.get $matchCursor) (local.get ${each})))
      (br ${more}))))`;
}

function lowerMany(
  m: { readonly matchers: readonly Matcher[] },
  fail: string,
  context: LowerContext,
): string {
  const repeated = lowerRepeatedBytes(m, fail, context);
  if (repeated !== undefined) return repeated;
  const { fresh, save } = context;
  const start = save();
  const done = fresh("repeat");
  const more = fresh("more");
  const miss = `${done}_miss`;
  const matchers = lowerSequence(m.matchers, miss, context);
  return `(block ${done} (loop ${more}
    (local.set ${start} (local.get $matchCursor))
    (block ${miss} ${matchers}
      (br_if ${done} (i32.eq (local.get $matchCursor) (local.get ${start})))
      (br ${more}))
    (local.set $matchCursor (local.get ${start}))))`;
}

export function lowerMatcher(
  matcher: Matcher,
  fail: string,
  knownPrefix: boolean,
  context: LowerContext,
): string {
  switch (matcher.kind) {
    case "literal":
      return lowerByteSteps(byteStepsOf(matcher)!, fail);
    case "one": {
      const steps = byteStepsOf(matcher);
      return steps ? lowerByteSteps(steps, fail) : lowerOne(matcher, fail, context.member);
    }
    case "character":
      return lowerCharacter(fail);
    case "run":
      return lowerRun(matcher, fail, context);
    case "previousChar":
      return lowerPreviousChar(matcher, fail);
    case "group":
      return lowerGroup(fail);
    case "queueHas":
      return lowerQueueHas(matcher.mask, matcher.flags, fail);
    case "queueNamed":
      return lowerQueueNamed(fail);
    case "queueFooter":
      return lowerQueueFooter(fail);
    case "queueText":
      return lowerQueueText(fail);
    case "captured":
      return lowerCaptured(fail);
    case "separatedRun":
      return lowerSeparatedRun(matcher, fail, context.member, context.separatedFunctions);
    case "either":
      return lowerEither(matcher, fail, context);
    case "baseState":
      return lowerBaseState(
        matcher,
        fail,
        context.names,
        context.hasSpeculation,
        context.outerField,
      );
    case "sameRun":
      return lowerSameRun(matcher, fail, context);
    case "counterZero":
      return lowerCounterZero(context.counterSlots.get(matcher.slot.name)!, fail);
    case "counterPositive":
      return lowerCounterPositive(context.counterSlots.get(matcher.slot.name)!, fail);
    case "toColumn":
      return lowerColumnMatcher(matcher, fail, context);
    case "opt":
      return lowerOpt(matcher, fail, context);
    case "cachedPrefix":
      return lowerCachedPrefix(matcher, fail, knownPrefix, context);
    case "notAhead":
      return lowerNotAhead(matcher, fail, context);
    case "ahead":
      return lowerAhead(matcher, fail, context);
    case "repeat":
      return lowerMany(matcher, fail, context);
    case "notNext":
      return lowerNotNext(matcher, fail, context.member);
    case "lineEnd":
      return lowerLineEnd(fail);
    case "notBehind":
      return lowerNotBehind(matcher, fail, context.member);
    case "columnAtLeast":
      return `(br_if ${fail}
      (i64.lt_u
        (i64.and (local.get $column) (i64.const ${columnValueMask}))
        (i64.const ${matcher.column})))`;
  }
}
