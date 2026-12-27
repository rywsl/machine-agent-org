import { expect, test } from "bun:test";
import { tokenize } from "./lexer";

test("MRL lexer accepts only the four specified ASCII whitespace characters", () => {
  expect(tokenize("1 +\t2\r\n").map(token => token.text)).toEqual(["1", "+", "2", ""]);
  expect(() => tokenize("1\u00a0+\u00a02")).toThrow(/illegal character/);
  expect(() => tokenize("1\u2003+\u20032")).toThrow(/illegal character/);
});

test("MRL lexer rejects malformed numeric and string punctuation", () => {
  expect(() => tokenize("01")).toThrow(/leading zero/);
  expect(() => tokenize("1e+")).toThrow(/incomplete exponent/);
  expect(() => tokenize("1 ? ? 2")).not.toThrow();
  expect(() => tokenize("\"bad\\q\"")).toThrow(/unknown escape/);
});
