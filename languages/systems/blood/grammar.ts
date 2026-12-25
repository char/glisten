import {
  byte,
  bytes,
  character,
  choice,
  classify,
  defineGrammar,
  keywordTable,
  literal,
  lookahead,
  matchRun,
  notLookahead,
  notNext,
  on,
  oneOf,
  optional,
  paint,
  popState,
  pushState,
  range,
  redispatch,
  repeat,
  saveRun,
  setState,
  slot,
  token,
  union,
} from "#/grammar/mod.ts";

const digit = range("0", "9");
const upper = range("A", "Z");
const hex = union(digit, range("a", "f"), range("A", "F"));
const lower = union("_", range("a", "z"));
const start = union(lower, upper);
const rest = union(start, digit);
const ident = [byte(start), bytes(rest, { min: 0 })];
const callOpen = [bytes(" \t", { min: 0 }), literal("(")];
const rawHashes = slot.run("rawHashes");

const keywords = `
  namespace struct enum const test prop trait impl type service shareable extern default layer
  bundle linear dyn requires ensures needs fails where let mut move view is in from catch provide
  defer errdefer fn if else match loop while for continue return break try assert fail scope fork
  all race race_ok with_timeout pub priv
`
  .trim()
  .split(/\s+/);
const types = `
  bool str u8 u16 u32 u64 i8 i16 i32 i64 f16 f32 f64 simd buf
`
  .trim()
  .split(/\s+/);
const constants = ["true", "false"];
const keywordCases = keywords.map((text) => ({
  text,
  then: [
    paint("keyword" as const),
    ...(text === "fn"
      ? [pushState("functionName" as const)]
      : text === "struct"
        ? [pushState("structHead" as const)]
        : text === "enum"
          ? [pushState("enumHead" as const)]
          : []),
  ],
}));
const constantCases = keywordTable(constants, "constant.builtin");
const typeCases = keywordTable(types, "type");
const cases = [
  ...constantCases,
  ...keywordCases,
  ...typeCases,
  { text: "self", then: [paint("variable" as const)] },
];

const escape = on(
  "\\",
  literal("\\"),
  choice(
    [literal("x"), bytes(hex, { min: 2, max: 2 })],
    [literal("u{"), optional(literal("+")), bytes(hex, { min: 1 }), literal("}")],
    [notNext("xu\n"), character()],
  ),
  paint("string.escape"),
);
const stringInterpolation = [
  token("$$", "string.escape"),
  token("${", "punctuation.special", pushState("interpExpr")),
  on("$", literal("$"), ...ident, paint("punctuation.special")),
];
const singleLineString = (close: string) => [
  escape,
  token(close, "string", popState()),
  redispatch("\r\n", popState()),
];
const intSuffix = [
  byte("ui"),
  choice([literal("8")], [literal("16")], [literal("32")], [literal("64")]),
  notNext(rest),
];
const floatSuffix = [literal("f"), choice([literal("32")], [literal("64")]), notNext(rest)];
const decimals = [byte(digit), bytes(union(digit, "_"), { min: 0 })];
const exponent = [byte("eE"), optional(byte("+-")), ...decimals];
const number = on(
  digit,
  choice(
    [
      literal("0"),
      choice(
        [byte("xX"), byte(hex), bytes(union(hex, "_"), { min: 0 })],
        [byte("oO"), byte("01234567"), bytes("01234567_", { min: 0 })],
        [byte("bB"), byte("01"), bytes("01_", { min: 0 })],
      ),
      optional(...intSuffix),
    ],
    [
      ...decimals,
      optional(
        choice(
          [literal("."), ...decimals, optional(...exponent), optional(...floatSuffix)],
          [...exponent, optional(...floatSuffix)],
          intSuffix,
          floatSuffix,
        ),
      ),
    ],
  ),
  paint("number"),
);

const code = [
  token("//", "comment", pushState("lineComment")),
  token("#!", "comment", pushState("lineComment")),
  token('"""', "string", pushState("blockString")),
  token('"', "string", pushState("string")),
  token('b"', "string", pushState("bytesString")),
  token('c"', "string", pushState("bytesString")),
  token("'", "string", pushState("char")),
  token('r"', "string", pushState("rawString")),
  on(
    "r",
    literal("r"),
    bytes("#"),
    lookahead(literal('"')),
    saveRun(rawHashes),
    paint("string"),
    pushState("rawOpen"),
  ),
  on(
    "r",
    literal("r#"),
    ...ident,
    lookahead(...callOpen),
    paint("function"),
    pushState("callHead"),
  ),
  on("r", literal("r#"), ...ident, paint("variable")),
  number,
  on("@", literal("@#"), bytes(hex), paint("attribute")),
  on("@", literal("@"), ...ident, repeat(literal("."), ...ident), paint("attribute")),
  token("$(", "punctuation.special", pushState("paren")),
  on("$", literal("$"), ...ident, paint("punctuation.special")),
  on(
    "q",
    literal("quote"),
    notNext(rest),
    lookahead(bytes(" \t\r\n", { min: 0 }), literal("{")),
    paint("keyword"),
  ),
  on(lower, ...ident, notLookahead(...callOpen), classify(cases, [paint("variable")])),
  on(lower, ...ident, classify(cases, [paint("function"), pushState("callHead")])),
  on(upper, ...ident, lookahead(...callOpen), paint("function"), pushState("callHead")),
  on(
    "P",
    literal("Package"),
    notNext(rest),
    lookahead(bytes(" \t\r\n", { min: 0 }), literal("{")),
    paint("type"),
    pushState("manifestHead"),
  ),
  on(
    "W",
    literal("Workspace"),
    notNext(rest),
    lookahead(bytes(" \t\r\n", { min: 0 }), literal("{")),
    paint("type"),
    pushState("manifestHead"),
  ),
  on(
    upper,
    byte(upper),
    bytes(union(upper, digit, "_"), { min: 0 }),
    notNext(rest),
    paint("constant"),
  ),
  on(upper, ...ident, paint("type")),
  ...["...", "..=", "..", "->", "=>", "<<=", ">>=", "<<", ">>", "&&", "||", "??"].map((text) =>
    token(text, "operator"),
  ),
  on("=!<>+-*/%&|^", byte("=!<>+-*/%&|^"), literal("="), paint("operator")),
  token(oneOf("=<>?+-*/%&|^!~"), "operator"),
  token("(", "punctuation.bracket", pushState("paren")),
  token("[", "punctuation.bracket", pushState("bracket")),
  token("{", "punctuation.bracket", pushState("brace")),
  token(oneOf("}])"), "punctuation.bracket"),
  token(".", "punctuation.delimiter", pushState("member")),
  token("::", "punctuation.delimiter"),
  token(oneOf(",:;"), "punctuation.delimiter"),
];

export default defineGrammar<string>({
  name: "blood",
  extensions: ["blood"],
  initial: "root",
  states: {
    root: { style: "plain", arms: code },
    paren: { style: "plain", arms: [token(")", "punctuation.bracket", popState()), ...code] },
    bracket: { style: "plain", arms: [token("]", "punctuation.bracket", popState()), ...code] },
    brace: { style: "plain", arms: [token("}", "punctuation.bracket", popState()), ...code] },
    callHead: {
      style: "plain",
      arms: [
        on(" \t", bytes(" \t"), paint("plain")),
        token("(", "punctuation.bracket", setState("call")),
      ],
      otherwise: [popState()],
    },
    call: {
      style: "plain",
      arms: [
        token(")", "punctuation.bracket", popState()),
        on(
          "r",
          literal("r#"),
          ...ident,
          lookahead(bytes(" \t", { min: 0 }), literal(":"), notNext(":")),
          paint("property"),
        ),
        on(
          start,
          ...ident,
          lookahead(bytes(" \t", { min: 0 }), literal(":"), notNext(":")),
          paint("property"),
        ),
        ...code,
      ],
    },
    member: {
      style: "plain",
      arms: [
        on(" \t\r\n", bytes(" \t\r\n"), paint("plain")),
        on(
          "r",
          literal("r#"),
          ...ident,
          lookahead(...callOpen),
          paint("function"),
          setState("callHead"),
        ),
        on("r", literal("r#"), ...ident, paint("property"), popState()),
        on(lower, ...ident, lookahead(...callOpen), paint("function"), setState("callHead")),
        on(upper, ...ident, lookahead(...callOpen), paint("type"), setState("callHead")),
        on(upper, ...ident, paint("type"), popState()),
        on(lower, ...ident, paint("property"), popState()),
        on(digit, bytes(digit), paint("number"), popState()),
      ],
      otherwise: [popState()],
    },
    functionName: {
      style: "plain",
      arms: [
        on(" \t\r\n", bytes(" \t\r\n"), paint("plain")),
        token("//", "comment", pushState("lineComment")),
        on(
          "r",
          literal("r#"),
          ...ident,
          lookahead(bytes(" \t", { min: 0 }), literal(".")),
          paint("type"),
          setState("functionDot"),
        ),
        on("r", literal("r#"), ...ident, paint("function"), popState()),
        on(
          start,
          ...ident,
          lookahead(bytes(" \t", { min: 0 }), literal(".")),
          paint("type"),
          setState("functionDot"),
        ),
        on(start, ...ident, paint("function"), popState()),
      ],
      otherwise: [popState()],
    },
    functionDot: {
      style: "plain",
      arms: [
        on(" \t", bytes(" \t"), paint("plain")),
        token(".", "punctuation.delimiter", setState("functionName")),
      ],
      otherwise: [popState()],
    },
    structHead: {
      style: "plain",
      arms: [
        on(" \t\r\n", bytes(" \t\r\n"), paint("plain")),
        token("{", "punctuation.bracket", setState("fieldBody")),
        ...code,
      ],
    },
    enumHead: {
      style: "plain",
      arms: [
        on(" \t\r\n", bytes(" \t\r\n"), paint("plain")),
        token("{", "punctuation.bracket", setState("enumBody")),
        ...code,
      ],
    },
    manifestHead: {
      style: "plain",
      arms: [
        on(" \t\r\n", bytes(" \t\r\n"), paint("plain")),
        token("//", "comment", pushState("lineComment")),
        token("{", "punctuation.bracket", setState("fieldBody")),
      ],
    },
    enumBody: {
      style: "plain",
      arms: [
        token("}", "punctuation.bracket", popState()),
        token("{", "punctuation.bracket", pushState("fieldBody")),
        ...code,
      ],
    },
    fieldBody: {
      style: "plain",
      arms: [
        token("}", "punctuation.bracket", popState()),
        on(
          "r",
          literal("r#"),
          ...ident,
          lookahead(bytes(" \t\r\n", { min: 0 }), literal(":"), notNext(":")),
          paint("property"),
        ),
        on(
          start,
          ...ident,
          lookahead(bytes(" \t\r\n", { min: 0 }), literal(":"), notNext(":")),
          paint("property"),
        ),
        ...code,
      ],
    },
    interpExpr: {
      style: "plain",
      arms: [token("}", "punctuation.special", popState()), ...code],
    },
    lineComment: { style: "comment", arms: [redispatch("\r\n", popState())] },
    string: {
      style: "string",
      arms: [escape, ...stringInterpolation, token('"', "string", popState())],
    },
    blockString: {
      style: "string",
      arms: [escape, ...stringInterpolation, token('"""', "string", popState())],
    },
    bytesString: { style: "string", arms: singleLineString('"') },
    char: { style: "string", arms: singleLineString("'") },
    rawString: { style: "string", arms: [token('"', "string", popState())] },
    rawOpen: {
      style: "string",
      arms: [token('"', "string", popState(), pushState("rawHashes"))],
      otherwise: [popState()],
    },
    rawHashes: {
      style: "string",
      arms: [
        on(
          '"',
          literal('"'),
          matchRun(rawHashes, { relation: "prefix" }),
          paint("string"),
          popState(),
        ),
      ],
    },
  },
});
