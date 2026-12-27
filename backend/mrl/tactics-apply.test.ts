import { expect, test } from "bun:test";
import { parseDependentTerm } from "./dependent";
import { MrlKernelError } from "./errors";
import { elaborateTacticScript } from "./tactics";

const term = (source: string) => parseDependentTerm(source);

test("apply consumes one local Pi premise and checks the generated application", () => {
  const proposition = term("Eq Nat zero zero");
  const context = new Map([
    ["finish", term("Pi (p:Eq Nat zero zero) -> Eq Nat zero zero")],
  ]);
  const result = elaborateTacticScript("apply finish; rfl", proposition, context);
  expect(result.proof).toEqual({ kind: "app", fn: { kind: "var", name: "finish" }, arg: { kind: "rfl" } });
});

test("apply consumes multiple Pi premises in order", () => {
  const proposition = term("Eq Nat zero zero");
  const context = new Map([["both", term("Pi (a:Eq Nat zero zero) -> Pi (b:Eq Nat zero zero) -> Eq Nat zero zero")]]);
  const result = elaborateTacticScript("apply both; rfl; rfl", proposition, context);
  expect(result.proof.kind).toBe("app");
});

test("apply rejects unknown, incomplete multi-premise and mismatched conclusions", () => {
  const proposition = term("Eq Nat zero zero");
  expect(() => elaborateTacticScript("apply missing; rfl", proposition)).toThrow(/unknown proof name/);
  const context = new Map([
    ["two", term("Pi (a:Eq Nat zero zero) -> Pi (b:Eq Nat zero zero) -> Eq Nat zero zero")],
    ["wrong", term("Pi (p:Eq Nat zero zero) -> Eq Bool true true")],
  ]);
  expect(() => elaborateTacticScript("apply two; exact h", proposition, new Map([...context, ["h", term("Eq Nat zero zero")]]))).toThrow(/requires 2 premise tactics/);
  expect(() => elaborateTacticScript("apply wrong; rfl", proposition, context)).toThrow(/conclusion does not match/);
});

test("apply failures use a stable tactic diagnostic", () => {
  const context = new Map([["value", term("Nat")]]);
  try { elaborateTacticScript("apply value; rfl", term("Nat"), context); }
  catch (error) { expect(error).toBeInstanceOf(MrlKernelError); expect((error as MrlKernelError).code).toBe("MRL-TACTIC-APPLY"); return; }
  throw new Error("expected tactic failure");
});
