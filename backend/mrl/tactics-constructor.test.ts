import { expect, test } from "bun:test";
import { parseDependentTerm } from "./dependent";
import { MrlKernelError } from "./errors";
import { elaborateTacticScript } from "./tactics";

const term = (source: string) => parseDependentTerm(source);

test("constructor builds a checked And proof from two sub-tactics", () => {
  const result = elaborateTacticScript("constructor; rfl; rfl", term("And (Eq Nat zero zero) (Eq Nat zero zero)"));
  expect(result.proof.kind).toBe("app");
});

test("constructor supports assumptions for both premises", () => {
  const proposition = term("And (Eq Nat zero zero) (Eq Nat zero zero)");
  const context = new Map([
    ["left", term("Eq Nat zero zero")],
    ["right", term("Eq Nat zero zero")],
  ]);
  const result = elaborateTacticScript("constructor; assumption; assumption", proposition, context);
  expect(result.proof.kind).toBe("app");
});

test("constructor rejects non-And, wrong arity and failed subproofs", () => {
  expect(() => elaborateTacticScript("constructor; rfl; rfl", term("Eq Nat zero zero"))).toThrow(/And target/);
  expect(() => elaborateTacticScript("constructor; rfl", term("And (Eq Nat zero zero) (Eq Nat zero zero)"))).toThrow(/exactly two/);
  try {
    elaborateTacticScript("constructor; rfl; assumption", term("And (Eq Nat zero zero) (Eq Nat zero zero)"));
  } catch (error) {
    expect(error).toBeInstanceOf(MrlKernelError);
    expect((error as MrlKernelError).code).toBe("MRL-TACTIC-ASSUMPTION");
    return;
  }
  throw new Error("expected constructor subproof failure");
});
