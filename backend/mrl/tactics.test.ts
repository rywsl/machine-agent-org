import { expect, test } from "bun:test";
import { parseDependentTerm } from "./dependent";
import { MrlKernelError } from "./errors";
import { elaborateTacticScript } from "./tactics";
import { parseDependentModule, DependentModuleKernel } from "./dependent-module";

const term = (source: string) => parseDependentTerm(source);

test("bounded tactics elaborate rfl, exact and assumption through the proof kernel", () => {
  const proposition = term("Eq Nat zero zero");
  expect(elaborateTacticScript("rfl", proposition).proof).toEqual({ kind: "rfl" });
  const context = new Map([["h", proposition]]);
  expect(elaborateTacticScript("assumption", proposition, context).proof).toEqual({ kind: "var", name: "h" });
  expect(elaborateTacticScript("exact h", proposition, context).proof).toEqual({ kind: "var", name: "h" });
});

test("intro composes with assumption and rejects unsupported or unsafe scripts", () => {
  const proposition = term("Pi (p:Eq Nat zero zero) -> Eq Nat zero zero");
  const result = elaborateTacticScript("intro proof; assumption", proposition);
  expect(result.proof.kind).toBe("lam");
  expect(() => elaborateTacticScript("assumption", proposition)).toThrow(/no local assumption/);
  expect(() => elaborateTacticScript("exact missing", term("Eq Nat zero zero"))).toThrow(/unbound proof variable/);
  expect(() => elaborateTacticScript("simp", term("Eq Nat zero zero"))).toThrow(MrlKernelError);
});

test("dependent modules admit checked tactic theorem bodies atomically", () => {
  const module = parseDependentModule(`
    module Tactics
    theorem identity : Pi (p:Eq Nat zero zero) -> Eq Nat zero zero := by intro p; assumption
  `);
  const kernel = new DependentModuleKernel();
  kernel.add(module);
  expect(kernel.has("identity")).toBe(true);
  expect(() => kernel.add(parseDependentModule(`
    module BadTactics
    theorem broken : Eq Nat zero zero := by assumption
  `))).toThrow(/no local assumption/);
  expect(kernel.has("broken")).toBe(false);
});

