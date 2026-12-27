import { expect, test } from "bun:test";
import { parseDependentTerm } from "./dependent";
import type { DTerm } from "./dependent";
import { MrlKernelError } from "./kernel";
import { boolDeclaration, InductiveKernel, natDeclaration, type InductiveCase, type InductiveDeclaration, type InductiveTerm } from "./inductive";

const zero: InductiveTerm = { kind: "ctor", name: "zero", args: [] };
const succ = (value: InductiveTerm): InductiveTerm => ({ kind: "ctor", name: "succ", args: [value] });

test("inductive kernel checks Nat and Bool constructors", () => {
  const kernel = new InductiveKernel();
  expect(kernel.infer(zero)).toEqual({ kind: "var", name: "Nat" });
  expect(kernel.infer({ kind: "ctor", name: "true", args: [] })).toEqual({ kind: "var", name: "Bool" });
  expect(() => kernel.infer({ kind: "ctor", name: "succ", args: [zero, zero] })).toThrow(/expects/);
  expect(() => kernel.infer({ kind: "ctor", name: "succ", args: [{ kind: "ctor", name: "true", args: [] }] })).toThrow(/wrong type/);
});

test("inductive eliminators require total coverage and normalize constructor branches", () => {
  const kernel = new InductiveKernel();
  const value = succ(zero);
  const cases = [
    { pattern: { constructor: "zero", binders: [] }, body: { kind: "ctor", name: "true", args: [] } as InductiveTerm },
    { pattern: { constructor: "succ", binders: ["n"] }, body: { kind: "ctor", name: "false", args: [] } as InductiveTerm },
  ];
  const term: InductiveTerm = { kind: "match", scrutinee: value, cases };
  kernel.check(term, parseDependentTerm("Bool"));
  expect(kernel.normalize(term)).toEqual({ kind: "ctor", name: "false", args: [] });
  expect(kernel.eliminate(value, cases)).toEqual({ kind: "ctor", name: "false", args: [] });
  expect(() => kernel.infer({ kind: "match", scrutinee: value, cases: [cases[0]] })).toThrow(/non-exhaustive/);
  expect(() => kernel.infer({ kind: "match", scrutinee: value, cases: [...cases, cases[1]] })).toThrow(/duplicate|redundant/);
});

test("inductive branch binders carry constructor field types", () => {
  const kernel = new InductiveKernel([natDeclaration, boolDeclaration]);
  const cases = [
    { pattern: { constructor: "zero", binders: [] }, body: zero as InductiveTerm },
    { pattern: { constructor: "succ", binders: ["n"] }, body: { kind: "var", name: "n" } as InductiveTerm },
  ];
  const term: InductiveTerm = { kind: "induction", value: succ(zero), cases };
  expect(kernel.infer(term)).toEqual({ kind: "var", name: "Nat" });
  expect(kernel.normalize(term)).toEqual(zero);
  expect(() => kernel.infer({ kind: "match", scrutinee: succ(zero), cases: [
    { pattern: { constructor: "zero", binders: [] }, body: zero },
    { pattern: { constructor: "succ", binders: [] }, body: zero },
  ] })).toThrow(/binder count|arity|expects/);
});

test("induction exposes direct recursive hypotheses and normalizes them", () => {
  const kernel = new InductiveKernel();
  const cases = [
    { pattern: { constructor: "zero", binders: [] }, body: zero as InductiveTerm },
    {
      pattern: { constructor: "succ", binders: ["n"], inductionBinders: ["ih"] },
      body: { kind: "var", name: "ih" } as InductiveTerm,
    },
  ];
  const term: InductiveTerm = { kind: "induction", value: succ(succ(zero)), cases };
  expect(kernel.infer(term)).toEqual({ kind: "var", name: "Nat" });
  expect(kernel.normalize(term)).toEqual(zero);
  expect(kernel.eliminate(succ(zero), cases)).toEqual(zero);
  expect(() => kernel.infer({
    kind: "match",
    scrutinee: succ(zero),
    cases,
  })).toThrow(/only valid in induction/);
});

test("bounded dependent induction checks an explicit motive at each constructor", () => {
  const kernel = new InductiveKernel();
  const motive = parseDependentTerm("fun (n: Nat) => Bool");
  const cases: InductiveCase[] = [
    { pattern: { constructor: "zero", binders: [] }, body: { kind: "ctor", name: "true", args: [] } },
    {
      pattern: { constructor: "succ", binders: ["n"], inductionBinders: ["ih"] },
      body: { kind: "var", name: "ih" },
    },
  ];
  const term: InductiveTerm = { kind: "induction", value: succ(zero), cases, motive };
  expect(kernel.infer(term)).toEqual({ kind: "var", name: "Bool" });
  expect(kernel.normalize(term)).toEqual({ kind: "ctor", name: "true", args: [] });
  expect(() => kernel.infer({ ...term, motive: parseDependentTerm("fun (n: Bool) => Bool") })).toThrow(/motive/);
  expect(() => kernel.infer({ ...term, motive: parseDependentTerm("Bool") })).toThrow(/motive/);
});

test("induction rejects an unsupported all-recursive motive", () => {
  const loopDeclaration: InductiveDeclaration = {
    name: "Loop",
    constructors: [{ name: "step", fields: [{ name: "next", type: { kind: "var", name: "Loop" } }] }],
  };
  const kernel = new InductiveKernel([loopDeclaration]);
  expect(() => kernel.infer({
    kind: "induction",
    value: { kind: "ctor", name: "step", args: [{ kind: "ctor", name: "step", args: [{ kind: "var", name: "x" }] }] },
    cases: [{
      pattern: { constructor: "step", binders: ["n"], inductionBinders: ["ih"] },
      body: { kind: "var", name: "ih" },
    }],
  }, new Map([["x", { kind: "var", name: "Loop" }]]))).toThrow(/non-recursive branch/);
});

test("inductive declarations reject unknown and non-type field declarations", () => {
  const codeOf = (run: () => unknown): string => {
    try { run(); } catch (error) { return error instanceof MrlKernelError ? error.code : "unexpected"; }
    return "none";
  };
  expect(codeOf(() => new InductiveKernel([{
    name: "BadReference",
    constructors: [{ name: "bad", fields: [{ type: { kind: "var", name: "Missing" } }] }],
  }]))).toBe("MRL-IND-FIELD");
  expect(codeOf(() => new InductiveKernel([{
    name: "BadValue",
    constructors: [{ name: "bad", fields: [{ type: parseDependentTerm("zero") }] }],
  }]))).toBe("MRL-IND-FIELD");
  expect(codeOf(() => new InductiveKernel([{
    name: "BadFieldName",
    constructors: [{ name: "bad", fields: [
      { name: "value", type: parseDependentTerm("Nat") },
      { name: "value", type: parseDependentTerm("Nat") },
    ] }],
  }]))).toBe("MRL-IND-FIELD");
});

test("mutual inductive declarations resolve cross-group fields atomically", () => {
  const kernel = new InductiveKernel();
  kernel.addMutual([
    { name: "Even", constructors: [{ name: "evenZero", fields: [] }, { name: "evenNext", fields: [{ name: "odd", type: { kind: "var", name: "Odd" } }] }] },
    { name: "Odd", constructors: [{ name: "oddNext", fields: [{ name: "even", type: { kind: "var", name: "Even" } }] }] },
  ]);
  expect(kernel.infer({ kind: "ctor", name: "evenZero", args: [] })).toEqual({ kind: "var", name: "Even" });
  expect(kernel.infer({ kind: "ctor", name: "oddNext", args: [{ kind: "ctor", name: "evenZero", args: [] }] })).toEqual({ kind: "var", name: "Odd" });
  expect(() => new InductiveKernel().addMutual([
    { name: "MutualA", constructors: [{ name: "a", fields: [] }] },
    { name: "MutualA", constructors: [{ name: "b", fields: [] }] },
  ])).toThrow(/duplicate inductive/);
});

test("inductive declarations enforce bounded strict positivity", () => {
  const codeOf = (run: () => unknown): string => {
    try { run(); } catch (error) { return error instanceof MrlKernelError ? error.code : "unexpected"; }
    return "none";
  };
  expect(codeOf(() => new InductiveKernel([{
    name: "Positive",
    constructors: [{ name: "wrap", fields: [{ type: parseDependentTerm("Nat -> Positive") }] }],
  }]))).toBe("none");
  expect(codeOf(() => new InductiveKernel([{
    name: "Negative",
    constructors: [{ name: "unwrap", fields: [{ type: parseDependentTerm("Negative -> Nat") }] }],
  }]))).toBe("MRL-IND-POSITIVITY");
  const atomic = new InductiveKernel();
  expect(codeOf(() => atomic.addMutual([
    { name: "MutualPositive", constructors: [{ name: "positive", fields: [{ type: parseDependentTerm("Nat -> MutualNegative") }] }] },
    { name: "MutualNegative", constructors: [{ name: "negative", fields: [{ type: parseDependentTerm("MutualPositive -> Nat") }] }] },
  ]))).toBe("MRL-IND-POSITIVITY");
  expect(atomic.declaration("MutualPositive")).toBeUndefined();
});

test("match and induction use nested bounded pattern coverage", () => {
  const optionBool: InductiveDeclaration = {
    name: "OptionBool",
    constructors: [
      { name: "none", fields: [] },
      { name: "some", fields: [{ name: "value", type: parseDependentTerm("Bool") }] },
    ],
  };
  const kernel = new InductiveKernel([natDeclaration, boolDeclaration, optionBool]);
  const complete: InductiveCase[] = [
    { pattern: { constructor: "none", binders: [] }, body: { kind: "ctor", name: "true", args: [] } as InductiveTerm },
    { pattern: { constructor: "some", binders: ["value"], subpatterns: [{ kind: "ctor", name: "true", args: [] }] }, body: { kind: "ctor", name: "true", args: [] } as InductiveTerm },
    { pattern: { constructor: "some", binders: ["value"], subpatterns: [{ kind: "ctor", name: "false", args: [] }] }, body: { kind: "ctor", name: "false", args: [] } as InductiveTerm },
  ];
  expect(kernel.infer({ kind: "match", scrutinee: { kind: "ctor", name: "none", args: [] }, cases: complete })).toEqual({ kind: "var", name: "Bool" });
  expect(kernel.normalize({ kind: "match", scrutinee: { kind: "ctor", name: "some", args: [{ kind: "ctor", name: "false", args: [] }] }, cases: complete })).toEqual({ kind: "ctor", name: "false", args: [] });
  expect(() => kernel.infer({
    kind: "induction",
    value: { kind: "ctor", name: "some", args: [{ kind: "ctor", name: "true", args: [] }] },
    cases: complete.slice(0, 2),
  })).toThrow(/non-exhaustive/);
});

const app = (fn: DTerm, arg: DTerm): DTerm => ({ kind: "app", fn, arg });
const family = (name: string, ...args: DTerm[]): DTerm => args.reduce<DTerm>(app, { kind: "var", name });

test("indexed Vec constructors check parameter and index arguments and return family results", () => {
  const alpha = { kind: "var", name: "α" } as DTerm;
  const n = { kind: "var", name: "n" } as DTerm;
  const vec: InductiveDeclaration = {
    name: "Vec",
    parameters: [{ name: "α", type: { kind: "sort", level: 0 } }],
    indices: [{ name: "n", type: { kind: "var", name: "Nat" } }],
    constructors: [
      { name: "vnil", fields: [], result: family("Vec", alpha, { kind: "var", name: "zero" }) },
      {
        name: "vcons",
        fields: [
          { name: "head", type: alpha },
          { name: "tail", type: family("Vec", alpha, n) },
        ],
        result: family("Vec", alpha, app({ kind: "var", name: "succ" }, n)),
      },
    ],
  };
  const kernel = new InductiveKernel([natDeclaration, boolDeclaration, vec]);
  const nil = { kind: "ctor", name: "vnil", args: [], typeArgs: [{ kind: "var", name: "Nat" }, { kind: "ctor", name: "zero", args: [] }] } as InductiveTerm;
  const nilType = kernel.infer(nil);
  expect(nilType).toEqual(family("Vec", { kind: "var", name: "Nat" }, { kind: "var", name: "zero" }));
  const tail = { kind: "var", name: "tail" } as InductiveTerm;
  const cons = { kind: "ctor", name: "vcons", typeArgs: [{ kind: "var", name: "Nat" }, { kind: "var", name: "n" }], args: [zero, tail] } as InductiveTerm;
  expect(kernel.infer(cons, new Map([
    ["n", { kind: "var", name: "Nat" }],
    ["tail", family("Vec", { kind: "var", name: "Nat" }, n)],
  ]))).toEqual(family("Vec", { kind: "var", name: "Nat" }, app({ kind: "var", name: "succ" }, n)));
  expect(() => kernel.infer({ ...nil, typeArgs: [{ kind: "ctor", name: "zero", args: [] }, { kind: "ctor", name: "zero", args: [] }] } as InductiveTerm)).toThrow(/type argument/);
  expect(() => kernel.infer({ ...nil, typeArgs: [{ kind: "var", name: "Nat" }, { kind: "ctor", name: "true", args: [] }] } as InductiveTerm)).toThrow(/type argument/);
});

test("indexed match instantiates branch field types from the scrutinee family", () => {
  const alpha = { kind: "var", name: "α" } as DTerm;
  const n = { kind: "var", name: "n" } as DTerm;
  const vec: InductiveDeclaration = {
    name: "Vec2",
    parameters: [{ name: "α", type: { kind: "sort", level: 0 } }],
    indices: [{ name: "n", type: { kind: "var", name: "Nat" } }],
    constructors: [
      { name: "empty2", fields: [], result: family("Vec2", alpha, { kind: "var", name: "zero" }) },
      { name: "push2", fields: [{ name: "head", type: alpha }, { name: "tail", type: family("Vec2", alpha, n) }], result: family("Vec2", alpha, app({ kind: "var", name: "succ" }, n)) },
    ],
  };
  const kernel = new InductiveKernel([natDeclaration, boolDeclaration, vec]);
  const scrutineeType = family("Vec2", { kind: "var", name: "Nat" }, app({ kind: "var", name: "succ" }, { kind: "var", name: "zero" }));
  const term: InductiveTerm = { kind: "match", scrutinee: { kind: "var", name: "v" }, cases: [
    { pattern: { constructor: "empty2", binders: [] }, body: zero },
    { pattern: { constructor: "push2", binders: ["head", "tail"] }, body: { kind: "var", name: "head" } },
  ] };
  expect(kernel.infer(term, new Map([["v", scrutineeType]]))).toEqual({ kind: "var", name: "Nat" });
});

test("indexed dependent induction checks the motive at constructor results", () => {
  const alpha = { kind: "var", name: "α" } as DTerm;
  const n = { kind: "var", name: "n" } as DTerm;
  const vec: InductiveDeclaration = {
    name: "Vec3",
    parameters: [{ name: "α", type: { kind: "sort", level: 0 } }],
    indices: [{ name: "n", type: { kind: "var", name: "Nat" } }],
    constructors: [
      { name: "nil3", fields: [], result: family("Vec3", alpha, { kind: "var", name: "zero" }) },
      { name: "cons3", fields: [{ name: "head", type: alpha }, { name: "tail", type: family("Vec3", alpha, n) }], result: family("Vec3", alpha, app({ kind: "var", name: "succ" }, n)) },
    ],
  };
  const kernel = new InductiveKernel([natDeclaration, boolDeclaration, vec]);
  const scrutineeType = family("Vec3", { kind: "var", name: "Nat" }, n);
  const motive = { kind: "lam", param: "v", paramType: scrutineeType, body: { kind: "var", name: "Bool" } } as DTerm;
  const term: InductiveTerm = { kind: "induction", value: { kind: "var", name: "v" }, motive, cases: [
    { pattern: { constructor: "nil3", binders: [] }, body: { kind: "ctor", name: "true", args: [] } },
    { pattern: { constructor: "cons3", binders: ["head", "tail"], inductionBinders: ["ih"] }, body: { kind: "var", name: "ih" } },
  ] };
  expect(kernel.infer(term, new Map([["v", scrutineeType], ["n", { kind: "var", name: "Nat" }]]))).toEqual({ kind: "var", name: "Bool" });
});

test("indexed inductives check family arguments and constructor result indices", () => {
  const app = (fn: DTerm, arg: DTerm): DTerm => ({ kind: "app", fn, arg });
  const variable = (name: string): DTerm => ({ kind: "var", name });
  const vector: InductiveDeclaration = {
    name: "Vec",
    parameters: [{ name: "A", type: { kind: "sort", level: 0 } }],
    indices: [{ name: "n", type: variable("Nat") }],
    constructors: [
      { name: "vnil", fields: [], result: app(app(variable("Vec"), variable("A")), variable("zero")) },
      {
        name: "vcons",
        fields: [
          { name: "head", type: variable("A") },
          { name: "tail", type: app(app(variable("Vec"), variable("A")), variable("n")) },
        ],
        result: app(app(variable("Vec"), variable("A")), app(variable("succ"), variable("n"))),
      },
    ],
  };
  const kernel = new InductiveKernel();
  kernel.add(vector);
  const boolType = variable("Bool");
  const boolTypeTerm: InductiveTerm = { kind: "var", name: "Bool" };
  const zeroValue: InductiveTerm = { kind: "ctor", name: "zero", args: [] };
  const nil: InductiveTerm = { kind: "ctor", name: "vnil", args: [], typeArgs: [boolTypeTerm, zeroValue] };
  expect(kernel.infer(nil)).toEqual(app(app(variable("Vec"), boolType), variable("zero")));
  expect(kernel.infer({
    kind: "ctor",
    name: "vcons",
    typeArgs: [boolTypeTerm, zeroValue],
    args: [{ kind: "ctor", name: "true", args: [] }, nil],
  })).toEqual(app(app(variable("Vec"), boolType), app(variable("succ"), variable("zero"))));
  expect(() => kernel.infer({ kind: "ctor", name: "vnil", args: [], typeArgs: [boolTypeTerm] })).toThrow(/expects 2/);
  expect(() => kernel.infer({ kind: "ctor", name: "vnil", args: [], typeArgs: [boolTypeTerm, { kind: "ctor", name: "true", args: [] }] })).toThrow(/wrong type/);
});

test("indexed constructor result scope does not leak fields across constructors", () => {
  const app = (fn: DTerm, arg: DTerm): DTerm => ({ kind: "app", fn, arg });
  const variable = (name: string): DTerm => ({ kind: "var", name });
  expect(() => new InductiveKernel([{
    name: "ScopedVec",
    indices: [{ name: "n", type: variable("Nat") }],
    constructors: [
      { name: "scopedHead", fields: [{ name: "x", type: variable("Nat") }], result: app(variable("ScopedVec"), variable("x")) },
      { name: "scopedEmpty", fields: [], result: app(variable("ScopedVec"), variable("x")) },
    ],
  }])).toThrow(/unknown type x/);
});
