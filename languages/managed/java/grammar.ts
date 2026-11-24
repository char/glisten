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
  oneOf,
  optional,
  paint,
  popState,
  pushState,
  range,
  redispatch,
  repeat,
  setState,
  token,
  union,
} from "#/grammar/mod.ts";
import type { Style } from "#/grammar/styles.ts";

const digit = range("0", "9");
const hex = union(digit, range("a", "f"), range("A", "F"));
const start = union("_$", range("a", "z"), range("A", "Z"), byteSet({ ranges: [[128, 255]] }));
const rest = union(start, digit);
const ident = [byte(start), bytes(rest, { min: 0 })];
const digits = (set: typeof digit) => [byte(set), repeat(bytes("_", { min: 0 }), byte(set))];
const dec = digits(digit);
const hexd = digits(hex);
const exp = [byte("eE"), optional(byte("+-")), ...dec];
const binexp = [byte("pP"), optional(byte("+-")), ...dec];
const keywords = `
  abstract assert break case catch class const continue default do else enum extends final
  finally for goto if implements import instanceof interface native new package private
  protected public return static strictfp super switch synchronized this throw throws
  transient try volatile while _
`
  .trim()
  .split(/\s+/);
const primitiveTypes = "boolean byte char double float int long short".split(" ");
const cases = [
  ...keywordTable(
    keywords.filter((word) => !["class", "interface", "for", "case"].includes(word)),
    "keyword",
  ),
  ...["class", "interface"].map((text) => ({
    text,
    then: [paint("keyword"), pushState("typeName")],
  })),
  { text: "for", then: [paint("keyword"), pushState("forHead")] },
  { text: "case", then: [paint("keyword"), pushState("caseHead")] },
  ...keywordTable([...primitiveTypes, "void"], "type"),
  ...keywordTable(["true", "false", "null"], "constant.builtin"),
];
const escape = on(
  "\\",
  literal("\\"),
  choice(
    [bytes("u"), bytes(hex, { min: 4, max: 4 })],
    [byte("0123"), optional(byte("01234567")), optional(byte("01234567"))],
    [byte("4567"), optional(byte("01234567"))],
    [byte("btnfrs\\\"'")],
  ),
  paint("string.escape"),
);
const comments = [
  token("//", "comment", pushState("lineComment")),
  token("/*", "comment", pushState("blockComment")),
];
const trivia = [on(" \t\r\n\f", bytes(" \t\r\n\f"), paint("plain")), ...comments];
const attribute = [literal("@"), ...ident, repeat(literal("."), ...ident)];
const words = (table = cases, next?: string) => {
  const styled = (style: Style) => (next ? [paint(style), setState(next)] : [paint(style)]);
  return [
    on(
      start,
      ...ident,
      lookahead(bytes(" \t\r\n", { min: 0 }), literal("(")),
      classify(table, styled("function")),
    ),
    on(range("A", "Z"), ...ident, classify(table, styled("type"))),
    on(start, ...ident, classify(table, styled("variable"))),
  ];
};
const code = [
  ...comments,
  on(
    '"',
    literal('"""'),
    bytes(" \t\f", { min: 0 }),
    choice([literal("\r\n")], [byte("\r\n")]),
    paint("string"),
    pushState("textBlock"),
  ),
  token('"', "string", pushState("string")),
  token("'", "string", pushState("char")),
  on("@", literal("@interface"), notNext(rest), paint("keyword")),
  on("@", ...attribute, paint("attribute")),
  on(
    ".0123456789",
    choice(
      [
        literal("0"),
        byte("xX"),
        choice([...hexd, optional(literal("."), optional(...hexd))], [literal("."), ...hexd]),
        ...binexp,
        optional(byte("fFdD")),
      ],
      [literal("0"), byte("xX"), ...hexd, optional(byte("lL"))],
      [literal("0"), byte("bB"), ...digits(byteSet({ bytes: [48, 49] })), optional(byte("lL"))],
      [...dec, literal("."), optional(...dec), optional(...exp), optional(byte("fFdD"))],
      [literal("."), ...dec, optional(...exp), optional(byte("fFdD"))],
      [...dec, ...exp, optional(byte("fFdD"))],
      [...dec, byte("fFdD")],
      [...dec, optional(byte("lL"))],
    ),
    paint("number"),
  ),
  on(
    "r",
    literal("record"),
    notNext(rest),
    lookahead(bytes(" \t\r\n"), ...ident, bytes(" \t\r\n", { min: 0 }), literal("(")),
    paint("keyword"),
  ),
  on(
    "s",
    literal("sealed"),
    notNext(rest),
    lookahead(bytes(" \t\r\n"), choice([literal("class")], [literal("interface")]), notNext(rest)),
    paint("keyword"),
  ),
  on(
    "n",
    literal("non-sealed"),
    notNext(rest),
    lookahead(bytes(" \t\r\n"), choice([literal("class")], [literal("interface")]), notNext(rest)),
    paint("keyword"),
  ),
  ...words(),
  token("->", "operator"),
  token("::", "operator"),
  token(oneOf("[]"), "punctuation.bracket"),
  token(oneOf(".,;:"), "punctuation.delimiter"),
  token(oneOf("+-*/%=!<>&|^~?"), "operator"),
];
const varType = on(
  "v",
  literal("var"),
  notNext(rest),
  lookahead(bytes(" \t\r\n"), ...ident, bytes(" \t\r\n", { min: 0 }), byte("=:")),
  paint("keyword"),
  setState("root"),
);
const yieldStatement = on(
  "y",
  literal("yield"),
  notNext(rest),
  lookahead(bytes(" \t\r\n"), byte(union(start, digit, "\"'(!~+-"))),
  paint("keyword"),
  setState("root"),
);
const braces = (parent: "root" | "paren") => [
  token(
    "{",
    "punctuation.bracket",
    setState(parent === "root" ? "statement" : "paren"),
    pushState("statement"),
  ),
  token("}", "punctuation.bracket", popState()),
  token("(", "punctuation.bracket", pushState("paren")),
];
// Reserved words such as `instanceof` cannot serve as a type name or binding.
const caseWords = (next: "casePatternTail" | "caseGuard", allowed: readonly string[]) =>
  words(
    cases.map(({ text, then }) => ({
      text,
      then: [setState(allowed.includes(text) ? next : "caseLabel"), ...then],
    })),
    next,
  );
const patternAnnotation = on("@", ...attribute, paint("attribute"), pushState("caseAnnotation"));
const typeArguments = on(
  "<",
  literal("<"),
  notNext("=<"),
  paint("operator"),
  pushState("caseTypeArgs"),
);

export default defineGrammar({
  name: "java",
  extensions: ["java"],
  initial: "statement",
  states: {
    root: {
      style: "plain",
      arms: [
        ...braces("root"),
        token(";", "punctuation.delimiter", setState("statement")),
        on(
          "d",
          literal("default"),
          notNext(rest),
          lookahead(bytes(" \t\r\n", { min: 0 }), literal(":")),
          paint("keyword"),
          pushState("defaultLabel"),
        ),
        ...code,
      ],
    },
    statement: {
      style: "plain",
      arms: [
        on(" \t\r\n\f", bytes(" \t\r\n\f"), paint("plain")),
        token("//", "comment", pushState("lineComment")),
        token("/*", "comment", pushState("blockComment")),
        varType,
        yieldStatement,
      ],
      otherwise: [setState("root")],
    },
    paren: {
      style: "plain",
      arms: [token(")", "punctuation.bracket", popState()), ...braces("paren"), ...code],
    },
    forHead: {
      style: "plain",
      arms: [
        on(" \t\r\n\f", bytes(" \t\r\n\f"), paint("plain")),
        token("//", "comment", pushState("lineComment")),
        token("/*", "comment", pushState("blockComment")),
        token("(", "punctuation.bracket", setState("forInit")),
      ],
      otherwise: [popState()],
    },
    forInit: {
      style: "plain",
      arms: [
        on(" \t\r\n\f", bytes(" \t\r\n\f"), paint("plain")),
        token("//", "comment", pushState("lineComment")),
        token("/*", "comment", pushState("blockComment")),
        on(
          "v",
          literal("var"),
          notNext(rest),
          lookahead(bytes(" \t\r\n"), ...ident, bytes(" \t\r\n", { min: 0 }), byte("=:")),
          paint("keyword"),
          setState("paren"),
        ),
      ],
      otherwise: [setState("paren")],
    },
    defaultLabel: {
      style: "plain",
      arms: [
        on(" \t\r\n", bytes(" \t\r\n"), paint("plain")),
        token(":", "punctuation.delimiter", popState(), setState("statement")),
      ],
      otherwise: [popState()],
    },
    caseHead: {
      style: "plain",
      arms: [
        ...trivia,
        on("f", literal("final"), notNext(rest), paint("keyword")),
        patternAnnotation,
        ...caseWords("casePatternTail", primitiveTypes),
      ],
      otherwise: [setState("caseLabel")],
    },
    casePatternTail: {
      style: "plain",
      arms: [
        ...trivia,
        token(".", "punctuation.delimiter", setState("caseHead")),
        typeArguments,
        patternAnnotation,
        token("[", "punctuation.bracket", setState("caseArrayDim")),
        token("(", "punctuation.bracket", setState("caseGuard"), pushState("paren")),
        ...caseWords("caseGuard", ["_"]),
      ],
      otherwise: [setState("caseLabel")],
    },
    caseTypeArgs: {
      style: "plain",
      arms: [
        ...trivia,
        patternAnnotation,
        typeArguments,
        token(">", "operator", popState()),
        token(oneOf("[]"), "punctuation.bracket"),
        token(oneOf(",."), "punctuation.delimiter"),
        token("?", "operator"),
        ...words(),
      ],
      otherwise: [popState()],
    },
    caseArrayDim: {
      style: "plain",
      arms: [...trivia, token("]", "punctuation.bracket", setState("casePatternTail"))],
      otherwise: [setState("caseLabel")],
    },
    caseAnnotation: {
      style: "plain",
      arms: [...trivia, token("(", "punctuation.bracket", setState("paren"))],
      otherwise: [popState()],
    },
    // Only a consumed binding or a closed record pattern can lead to a guard.
    caseGuard: {
      style: "plain",
      arms: [
        ...trivia,
        on("w", literal("when"), notNext(rest), paint("keyword"), setState("caseLabel")),
        token(",", "punctuation.delimiter", setState("caseHead")),
      ],
      otherwise: [setState("caseLabel")],
    },
    caseLabel: {
      style: "plain",
      arms: [
        token(":", "punctuation.delimiter", popState(), setState("statement")),
        token("->", "operator", popState()),
        token("(", "punctuation.bracket", pushState("paren")),
        ...code,
      ],
    },
    typeName: {
      style: "plain",
      arms: [
        on(" \t\r\n\f", bytes(" \t\r\n\f"), paint("plain")),
        token("//", "comment", pushState("lineComment")),
        token("/*", "comment", pushState("blockComment")),
        on(start, ...ident, paint("type"), setState("typeHeader")),
      ],
      otherwise: [popState()],
    },
    typeHeader: {
      style: "plain",
      arms: [
        redispatch("{;", popState()),
        on(
          "p",
          literal("permits"),
          notNext(rest),
          lookahead(bytes(" \t\r\n"), ...ident),
          paint("keyword"),
        ),
        ...code,
      ],
    },
    lineComment: { style: "comment", arms: [redispatch("\r\n", popState())] },
    blockComment: { style: "comment", arms: [token("*/", "comment", popState())] },
    string: {
      style: "string",
      arms: [escape, token('"', "string", popState()), redispatch("\r\n", popState())],
    },
    char: {
      style: "string",
      arms: [escape, token("'", "string", popState()), redispatch("\r\n", popState())],
    },
    textBlock: {
      style: "string",
      arms: [
        token("\\\r\n", "string.escape"),
        token("\\\n", "string.escape"),
        token("\\\r", "string.escape"),
        escape,
        token('"""', "string", popState()),
      ],
    },
  },
});
