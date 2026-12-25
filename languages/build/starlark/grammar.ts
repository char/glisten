import {
  byte,
  byteSet,
  bytes,
  choice,
  classify,
  defineGrammar,
  keywordTable,
  literal,
  lookahead,
  notNext,
  on,
  optional,
  paint,
  popState,
  pushState,
  range,
  redispatch,
  setState,
  token,
  union,
} from "#/grammar/mod.ts";

const digit = range("0", "9");
const upper = range("A", "Z");
const hex = union(digit, range("a", "f"), range("A", "F"));
const start = union("_", range("a", "z"), range("A", "Z"), byteSet({ ranges: [[128, 255]] }));
const rest = union(start, digit);
const ident = [byte(start), bytes(rest, { min: 0 })];

const constants = ["False", "None", "True"];
const keywords = `
  and as assert async await break class continue def del elif else except finally for from global
  if import in is lambda load nonlocal not or pass raise return try while with yield
`
  .trim()
  .split(/\s+/);
const builtins = `
  abs all any bool bytes dict dir enumerate fail float getattr hasattr hash int len list max min
  print range repr reversed set sorted str tuple type zip
`
  .trim()
  .split(/\s+/);

const decimals = [byte(digit), bytes(digit, { min: 0 })];
const exponent = [byte("eE"), optional(byte("+-")), ...decimals];
const number = on(
  ".0123456789",
  choice(
    [literal("0"), byte("xX"), byte(hex), bytes(hex, { min: 0 })],
    [literal("0"), byte("oO"), byte("01234567"), bytes("01234567", { min: 0 })],
    [...decimals, literal("."), optional(...decimals), optional(...exponent)],
    [literal("."), ...decimals, optional(...exponent)],
    [...decimals, ...exponent],
    [byte(range("1", "9")), bytes(digit, { min: 0 })],
    [literal("0")],
  ),
  paint("number"),
);

const quoteStyles = [
  ["'''", "TripleSingle"],
  ['"""', "TripleDouble"],
  ["'", "Single"],
  ['"', "Double"],
] as const;
const stringOpeners = quoteStyles.flatMap(([quote, suffix]) => [
  on(
    "rRbB",
    choice([byte("rR"), byte("bB")], [byte("bB"), byte("rR")]),
    literal(quote),
    paint("string"),
    pushState("raw" + suffix),
  ),
  on("rR", byte("rR"), literal(quote), paint("string"), pushState("raw" + suffix)),
  on("bB", byte("bB"), literal(quote), paint("string"), pushState("s" + suffix)),
  on("'\"", literal(quote), paint("string"), pushState("s" + suffix)),
]);
const escape = on(
  "\\",
  literal("\\"),
  choice(
    [literal("\r\n")],
    [literal("x"), bytes(hex, { min: 2, max: 2 })],
    [literal("u"), bytes(hex, { min: 4, max: 4 })],
    [literal("U"), bytes(hex, { min: 8, max: 8 })],
    [byte("01234567"), bytes("01234567", { min: 0, max: 2 })],
    [byte("\\'\"abfnrtv\n")],
  ),
  paint("string.escape"),
);
const lineJoin = on(
  "\\",
  literal("\\"),
  choice([literal("\r\n")], [literal("\n")]),
  paint("escape"),
);

const keywordCases = keywords.map((text) => ({
  text,
  then: [
    paint("keyword" as const),
    ...(text === "def"
      ? [pushState("functionName" as const)]
      : text === "lambda"
        ? [pushState("lambdaParameters" as const)]
        : []),
  ],
}));
const constantCases = keywordTable(constants, "constant.builtin");
const builtinCases = (call: boolean) =>
  builtins.map((text) => ({
    text,
    then: [paint("function" as const), ...(call ? [pushState("callHead" as const)] : [])],
  }));

const code = (end?: string) => [
  ...(end ? [token(end, "punctuation.bracket", popState())] : []),
  token("#", "comment", pushState("comment")),
  lineJoin,
  ...stringOpeners,
  number,
  on(
    start,
    ...ident,
    lookahead(bytes(" \t", { min: 0 }), literal("(")),
    classify(
      [...constantCases, ...keywordCases, ...builtinCases(true)],
      [paint("function"), pushState("callHead")],
    ),
  ),
  on(
    upper,
    byte(upper),
    bytes(union(upper, digit, "_"), { min: 0 }),
    notNext(rest),
    paint("constant"),
  ),
  on(upper, ...ident, classify(constantCases, [paint("type")])),
  on(
    start,
    ...ident,
    classify([...constantCases, ...keywordCases, ...builtinCases(false)], [paint("variable")]),
  ),
  ...[
    "//=",
    "<<=",
    ">>=",
    "+=",
    "-=",
    "*=",
    "/=",
    "%=",
    "&=",
    "|=",
    "^=",
    "**",
    "//",
    "<<",
    ">>",
    "==",
    "!=",
    "<=",
    ">=",
    "+",
    "-",
    "*",
    "/",
    "%",
    "~",
    "&",
    "|",
    "^",
    "<",
    ">",
    "=",
  ].map((text) => token(text, "operator")),
  token("(", "punctuation.bracket", pushState("paren")),
  token("[", "punctuation.bracket", pushState("square")),
  token("{", "punctuation.bracket", pushState("brace")),
  ...["}", "]", ")"].map((text) => token(text, "punctuation.bracket")),
  token(".", "punctuation.delimiter", pushState("member")),
  ...[",", ":", ";"].map((s) => token(s, "punctuation.delimiter")),
];

export default defineGrammar<string>({
  name: "starlark",
  aliases: ["bzl", "bazel"],
  extensions: ["bzl"],
  filenames: [
    "BUILD",
    "BUILD.bazel",
    "MODULE.bazel",
    "REPO.bazel",
    "VENDOR.bazel",
    "WORKSPACE",
    "WORKSPACE.bazel",
    "WORKSPACE.bzlmod",
  ],
  initial: "root",
  states: {
    root: { style: "plain", arms: code() },
    paren: { style: "plain", arms: code(")") },
    square: { style: "plain", arms: code("]") },
    brace: { style: "plain", arms: code("}") },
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
          start,
          ...ident,
          lookahead(bytes(" \t", { min: 0 }), literal("="), notNext("=")),
          paint("property"),
        ),
        ...code(),
      ],
    },
    lambdaParameters: {
      style: "plain",
      arms: [
        token(":", "punctuation.delimiter", popState()),
        redispatch(";)]}", popState()),
        ...code(),
      ],
    },
    comment: { style: "comment", arms: [redispatch("\r\n", popState())] },
    functionName: {
      style: "plain",
      arms: [
        on(" \t", bytes(" \t"), paint("plain")),
        on(start, ...ident, paint("function"), setState("defHead")),
      ],
      otherwise: [popState()],
    },
    defHead: {
      style: "plain",
      arms: [
        on(" \t\r\n", bytes(" \t\r\n"), paint("plain")),
        token("(", "punctuation.bracket", setState("parameters")),
      ],
      otherwise: [popState()],
    },
    parameters: { style: "plain", arms: code(")") },
    member: {
      style: "plain",
      arms: [
        on(
          start,
          ...ident,
          lookahead(bytes(" \t", { min: 0 }), literal("(")),
          paint("function"),
          popState(),
          pushState("callHead"),
        ),
        on(start, ...ident, paint("property"), popState()),
      ],
      otherwise: [popState()],
    },
    ...Object.fromEntries(
      quoteStyles.flatMap(([quote, suffix]) =>
        ["s", "raw"].map((kind) => [
          kind + suffix,
          {
            style: "string" as const,
            arms: [
              ...(kind === "raw"
                ? [
                    on(
                      "\\",
                      literal("\\"),
                      choice([literal("\r\n")], [byte(union("\\\r\n", quote.charAt(0)))]),
                      paint("string"),
                    ),
                  ]
                : [escape]),
              token(quote, "string", popState()),
              ...(quote.length === 1 ? [redispatch("\r\n", popState())] : []),
            ],
          },
        ]),
      ),
    ),
  },
});
