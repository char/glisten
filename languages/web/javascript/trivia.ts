import { byteSet, bytes, choice, except, literal, notNext, repeat } from "#/grammar/mod.ts";

const allBytes = byteSet({ ranges: [[0, 255]] });
const trivia = (sameLine: boolean) =>
  repeat(
    choice(
      [bytes(sameLine ? " \t" : " \t\r\n")],
      ...(sameLine ? [] : [[literal("//"), bytes(except(allBytes, "\r\n"), { min: 0 })]]),
      [
        literal("/*"),
        repeat(
          choice([bytes(except(allBytes, sameLine ? "*\r\n" : "*"))], [literal("*"), notNext("/")]),
        ),
        literal("*/"),
      ],
    ),
  );

export const triviaMatch = trivia(false);
export const sameLineTrivia = trivia(true);
