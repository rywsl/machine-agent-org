/**
 * Bounded proof tactics for the dependent MRL kernel.
 *
 * Tactics are only a checked front-end over the existing proof-term kernel.
 * Every generated term is passed through `checkProofTerm`, so this module
 * does not add an untrusted proof escape hatch. The supported script is
 * deliberately small and deterministic: `rfl`, `assumption`, `exact TERM`,
 * `apply NAME; ...`, `constructor; LEFT; RIGHT`, and `intro NAME; ...`.
 * `apply` accepts a finite list of non-dependent premises. Dependent premise
 * substitution still requires an explicit proof term that can be embedded in
 * the kernel term language.
 */

import { MrlKernelError } from "./errors";
import {
  dependentEqual,
  normalizeDependent,
  substituteDependent,
  inferDependentType,
  type DTerm,
  type DependentContext,
  type DependentGlobals,
} from "./dependent";
import { checkProofTerm, parseProofTerm, proofPrelude, proofTermAsDependent, type ProofTerm } from "./proof-terms";

export type TacticProof = { proof: ProofTerm; proposition: DTerm };

const fail = (code: string, message: string): never => { throw new MrlKernelError(code, message); };

function splitScript(source: string): string[] {
  const input = source.trim();
  if (!input) fail("MRL-TACTIC-SYNTAX", "empty tactic script");
  const parts = input.split(";").map(item => item.trim()).filter(Boolean);
  if (!parts.length || parts.some(item => item.includes("\n"))) {
    fail("MRL-TACTIC-SYNTAX", "tactics must be separated by semicolons");
  }
  return parts;
}

function assumption(expected: DTerm, context: DependentContext): ProofTerm {
  for (const [name, type] of context) {
    if (dependentEqual(type, expected)) return { kind: "var", name };
  }
  return fail("MRL-TACTIC-ASSUMPTION", "no local assumption matches the target proposition");
}

function applicationParts(term: DTerm): { head: DTerm; args: DTerm[] } {
  const args: DTerm[] = [];
  let current = term;
  while (current.kind === "app") {
    args.unshift(current.arg);
    current = current.fn;
  }
  return { head: current, args };
}

function references(term: DTerm, name: string): boolean {
  if (term.kind === "var") return term.name === name;
  if (term.kind === "app") return references(term.fn, name) || references(term.arg, name);
  if (term.kind === "ann") return references(term.term, name) || references(term.type, name);
  if (term.kind === "pi" || term.kind === "lam") {
    return references(term.paramType, name) || (term.param === name ? false : references(term.body, name));
  }
  return false;
}

function run(parts: string[], expected: DTerm, context: DependentContext, globals: DependentGlobals): ProofTerm {
  const [head, ...rest] = parts;
  if (!head) fail("MRL-TACTIC-SYNTAX", "missing tactic");
  if (head === "rfl") {
    if (rest.length) fail("MRL-TACTIC-SYNTAX", "rfl does not take further tactics");
    const proof: ProofTerm = { kind: "rfl" };
    checkProofTerm(proof, expected, context, globals);
    return proof;
  }
  if (head === "assumption") {
    if (rest.length) fail("MRL-TACTIC-SYNTAX", "assumption does not take further tactics");
    const proof = assumption(expected, context);
    checkProofTerm(proof, expected, context, globals);
    return proof;
  }
  if (head.startsWith("exact ")) {
    if (rest.length) fail("MRL-TACTIC-SYNTAX", "exact does not take further tactics");
    const proof = parseProofTerm(head.slice("exact ".length).trim());
    checkProofTerm(proof, expected, context, globals);
    return proof;
  }
  if (head.startsWith("apply ")) {
    const name = head.slice("apply ".length).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_.]*$/.test(name)) return fail("MRL-TACTIC-SYNTAX", "apply requires a valid proof name");
    if (!rest.length) return fail("MRL-TACTIC-APPLY", "apply requires a tactic for its premise");
    let currentType = normalizeDependent(context.get(name) ?? globals.get(name) ?? fail("MRL-TACTIC-APPLY", `unknown proof name ${name}`));
    if (currentType.kind !== "pi") return fail("MRL-TACTIC-APPLY", `proof ${name} is not applicable`);
    let proof: ProofTerm = { kind: "var", name };
    let consumed = 0;
    while (currentType.kind === "pi") {
      if (consumed >= rest.length) return fail("MRL-TACTIC-APPLY", `apply ${name} requires ${consumed + 1} premise tactics`);
      const argument = run([rest[consumed]!], currentType.paramType, context, globals);
      proof = { kind: "app", fn: proof, arg: argument };
      const value = proofTermAsDependent(argument);
      if (!value && references(currentType.body, currentType.param)) {
        return fail("MRL-TACTIC-APPLY", "dependent apply premises require explicit proof terms");
      }
      currentType = normalizeDependent(substituteDependent(currentType.body, currentType.param, value ?? currentType.paramType));
      consumed += 1;
    }
    if (consumed !== rest.length) return fail("MRL-TACTIC-APPLY", `apply ${name} accepts ${consumed} premise tactics`);
    try {
      checkProofTerm(proof, expected, context, globals);
    } catch (error) {
      if (error instanceof MrlKernelError) return fail("MRL-TACTIC-APPLY", `proof ${name} conclusion does not match the target`);
      throw error;
    }
    return proof;
  }
  if (head === "constructor") {
    if (rest.length !== 2) return fail("MRL-TACTIC-CONSTRUCTOR", "constructor requires exactly two sub-tactics");
    const target = applicationParts(normalizeDependent(expected));
    if (target.head.kind !== "var" || target.head.name !== "And" || target.args.length !== 2)
      return fail("MRL-TACTIC-CONSTRUCTOR", "constructor supports only an And target");
    const [leftTarget, rightTarget] = target.args;
    const left = run([rest[0]!], leftTarget!, context, globals);
    const right = run([rest[1]!], rightTarget!, context, globals);
    const proof: ProofTerm = {
      kind: "app", fn: {
        kind: "app", fn: {
          kind: "app", fn: {
            kind: "app", fn: { kind: "var", name: "AndIntro" }, arg: { kind: "term", term: leftTarget! },
          }, arg: { kind: "term", term: rightTarget! },
        }, arg: left,
      }, arg: right,
    };
    checkProofTerm(proof, expected, context, globals);
    return proof;
  }
  if (head.startsWith("intro ")) {
    const name = head.slice("intro ".length).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) fail("MRL-TACTIC-SYNTAX", "intro requires a valid binder name");
    const target = normalizeDependent(expected);
    if (target.kind !== "pi") return fail("MRL-TACTIC-INTRO", "intro requires a Pi target");
    if (!rest.length) fail("MRL-TACTIC-SYNTAX", "intro requires a following tactic");
    const body = run(rest, target.body, new Map([...context, [name, target.paramType]]), globals);
    const proof: ProofTerm = { kind: "lam", param: name, paramType: target.paramType, body };
    checkProofTerm(proof, expected, context, globals);
    return proof;
  }
  return fail("MRL-TACTIC-UNKNOWN", `unknown tactic ${head.split(/\s+/, 1)[0]}`);
}

export function elaborateTacticScript(
  source: string,
  proposition: DTerm,
  context: DependentContext = new Map(),
  globals: DependentGlobals = proofPrelude,
): TacticProof {
  const proof = run(splitScript(source), proposition, context, globals);
  return { proof, proposition };
}

