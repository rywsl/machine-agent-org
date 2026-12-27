/**
 * MRL inductive data and eliminator Stage 5 vertical slice.
 *
 * This module is intentionally isolated from the Stage 3 lambda calculus. It
 * adds checked finite inductive declarations, constructor application and a
 * total constructor eliminator. The eliminator is proof-term friendly and
 * deterministic, but this slice does not claim general Lean induction or
 * dependent pattern elaboration.
 */

import { MrlKernelError } from "./errors";
import { dependentEqual, dependentPrelude, inferDependentType, normalizeDependent, type DTerm } from "./dependent";
import { PatternCoverageKernel, type CoverageCase, type CoverageDeclaration, type CoveragePattern } from "./pattern-coverage";

export type InductiveField = { name?: string; type: DTerm };
/** Parameters are ordinary uniform arguments, while indices may vary per constructor. */
export type InductiveDeclaration = {
  name: string;
  constructors: InductiveConstructor[];
  parameters?: InductiveField[];
  indices?: InductiveField[];
};
/** `result` is the complete family application returned by an indexed constructor. */
export type InductiveConstructor = { name: string; fields: InductiveField[]; result?: DTerm };

export type InductiveTerm =
  | { kind: "var"; name: string }
  | { kind: "ctor"; name: string; args: InductiveTerm[]; typeArgs?: InductiveTerm[] }
  | { kind: "match"; scrutinee: InductiveTerm; cases: InductiveCase[] }
  | { kind: "induction"; value: InductiveTerm; cases: InductiveCase[]; motive?: DTerm };

/**
 * `inductionBinders` names one induction hypothesis for each direct recursive
 * constructor field, in field order.  It is accepted only by `induction`
 * terms.  This is deliberately a small non-dependent motive slice rather than
 * Lean's general recursor elaboration.
 */
export type InductivePattern = {
  constructor: string;
  binders: string[];
  inductionBinders?: string[];
  /** Optional nested constructor patterns used by the bounded coverage checker. */
  subpatterns?: CoveragePattern[];
};
export type InductiveCase = { pattern: InductivePattern; body: InductiveTerm };
export type InductiveContext = ReadonlyMap<string, DTerm>;

const error = (code: string, message: string): never => {
  throw new MrlKernelError(code, message);
};
const variable = (name: string): DTerm => ({ kind: "var", name });
const sort = (level: 0 | 1): DTerm => ({ kind: "sort", level });

export const natDeclaration: InductiveDeclaration = {
  name: "Nat",
  constructors: [
    { name: "zero", fields: [] },
    { name: "succ", fields: [{ name: "value", type: variable("Nat") }] },
  ],
};

export const boolDeclaration: InductiveDeclaration = {
  name: "Bool",
  constructors: [
    { name: "true", fields: [] },
    { name: "false", fields: [] },
  ],
};

function substituteType(type: DTerm, bindings: Map<string, InductiveTerm>): DTerm {
  if (type.kind === "var") {
    const value = bindings.get(type.name);
    if (!value) return type;
    return value.kind === "var" ? variable(value.name) : type;
  }
  if (type.kind === "app") return { kind: "app", fn: substituteType(type.fn, bindings), arg: substituteType(type.arg, bindings) };
  if (type.kind === "ann") return { kind: "ann", term: substituteType(type.term, bindings), type: substituteType(type.type, bindings) };
  if (type.kind === "pi" || type.kind === "lam") {
    if (bindings.has(type.param)) return type;
    return { ...type, paramType: substituteType(type.paramType, bindings), body: substituteType(type.body, bindings) };
  }
  return type;
}

function substituteDTerm(type: DTerm, bindings: Map<string, DTerm>): DTerm {
  if (type.kind === "var") return bindings.get(type.name) ?? type;
  if (type.kind === "sort") return type;
  if (type.kind === "app") return { kind: "app", fn: substituteDTerm(type.fn, bindings), arg: substituteDTerm(type.arg, bindings) };
  if (type.kind === "ann") return { kind: "ann", term: substituteDTerm(type.term, bindings), type: substituteDTerm(type.type, bindings) };
  if (bindings.has(type.param)) return type;
  return { ...type, paramType: substituteDTerm(type.paramType, bindings), body: substituteDTerm(type.body, bindings) };
}

function applicationParts(term: DTerm): DTerm[] {
  const parts: DTerm[] = [];
  let current = term;
  while (current.kind === "app") {
    parts.unshift(current.arg);
    current = current.fn;
  }
  parts.unshift(current);
  return parts;
}

function familyApplication(name: string, args: DTerm[]): DTerm {
  return args.reduce<DTerm>((fn, arg) => ({ kind: "app", fn, arg }), variable(name));
}

function termToDependent(term: InductiveTerm): DTerm {
  if (term.kind === "var") return variable(term.name);
  if (term.kind === "ctor") {
    const head = variable(term.name);
    const withParameters = (term.typeArgs ?? []).reduce<DTerm>((fn, arg) => ({ kind: "app", fn, arg: termToDependent(arg) }), head);
    return term.args.reduce<DTerm>((fn, arg) => ({ kind: "app", fn, arg: termToDependent(arg) }), withParameters);
  }
  return error("MRL-IND-TERM", "dependent family expressions must be constructor or variable terms");
}

function substituteTerm(term: InductiveTerm, bindings: Map<string, InductiveTerm>): InductiveTerm {
  if (term.kind === "var") return bindings.get(term.name) ?? term;
  if (term.kind === "ctor") return {
    kind: "ctor",
    name: term.name,
    args: term.args.map(arg => substituteTerm(arg, bindings)),
    ...(term.typeArgs ? { typeArgs: term.typeArgs.map(arg => substituteTerm(arg, bindings)) } : {}),
  };
  const cases = term.cases.map(item => {
    const scoped = new Map(bindings);
    for (const binder of item.pattern.binders) scoped.delete(binder);
    for (const binder of item.pattern.inductionBinders ?? []) scoped.delete(binder);
    return { ...item, body: substituteTerm(item.body, scoped) };
  });
  const scrutinee = term.kind === "match" ? term.scrutinee : term.value;
  const value = substituteTerm(scrutinee, bindings);
  return term.kind === "match" ? { kind: "match", scrutinee: value, cases } : { kind: "induction", value, cases, ...(term.motive ? { motive: term.motive } : {}) };
}

export class InductiveKernel {
  private readonly declarations = new Map<string, InductiveDeclaration>();
  private readonly constructors = new Map<string, { declaration: InductiveDeclaration; constructor: InductiveConstructor }>();

  constructor(declarations: InductiveDeclaration[] = [natDeclaration, boolDeclaration]) {
    for (const declaration of declarations) this.add(declaration);
  }

  add(declaration: InductiveDeclaration): void {
    this.addMutual([declaration]);
  }

  addMutual(declarations: InductiveDeclaration[]): void {
    if (!declarations.length) error("MRL-IND-DECL", "inductive declaration group is empty");
    const groupNames = new Set<string>();
    const knownNames = new Set([...this.declarations.keys(), ...declarations.map(item => item.name)]);
    const recursiveNames = new Set(declarations.map(item => item.name));
    const constructorNames = new Set(this.constructors.keys());
    for (const declaration of declarations) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(declaration.name) || !declaration.constructors.length) {
      error("MRL-IND-DECL", `invalid inductive declaration ${declaration.name}`);
    }
    if (this.declarations.has(declaration.name) || groupNames.has(declaration.name)) error("MRL-IND-DUP", `duplicate inductive ${declaration.name}`);
    groupNames.add(declaration.name);
    const parameterNames = new Set<string>();
    for (const parameter of declaration.parameters ?? []) {
      if (parameter.name === undefined) error("MRL-IND-PARAM", `invalid or duplicated parameter in ${declaration.name}`);
      const name = parameter.name!;
      if (parameterNames.has(name)) error("MRL-IND-PARAM", `invalid or duplicated parameter in ${declaration.name}`);
      parameterNames.add(name);
      this.validateField(parameter, declaration.name, new Set([...knownNames, ...parameterNames]), recursiveNames);
    }
    const indexNames = new Set<string>();
    for (const index of declaration.indices ?? []) {
      if (index.name === undefined) error("MRL-IND-INDEX", `invalid or duplicated index in ${declaration.name}`);
      const name = index.name!;
      if (parameterNames.has(name) || indexNames.has(name)) error("MRL-IND-INDEX", `invalid or duplicated index in ${declaration.name}`);
      indexNames.add(name);
      this.validateField(index, declaration.name, new Set([...knownNames, ...parameterNames, ...indexNames]), recursiveNames);
    }
    const familyMembers = new Set([...knownNames, ...parameterNames, ...indexNames]);
    const names = new Set<string>();
    for (const item of declaration.constructors) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(item.name) || names.has(item.name) || constructorNames.has(item.name)) {
        error("MRL-IND-DUP", `duplicate constructor ${item.name}`);
      }
      names.add(item.name);
      constructorNames.add(item.name);
      const fieldNames = new Set<string>();
      const constructorMembers = new Set(familyMembers);
      for (const field of item.fields) {
        if (field.name !== undefined) {
          if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(field.name) || fieldNames.has(field.name)) {
            error("MRL-IND-FIELD", `field name ${field.name} in ${item.name} is invalid or duplicated`);
          }
          fieldNames.add(field.name);
        }
        this.validateField(field, declaration.name, constructorMembers, recursiveNames);
        if (field.name) constructorMembers.add(field.name);
      }
      if ((declaration.indices?.length ?? 0) > 0) {
        const result = item.result;
        if (!result) error("MRL-IND-RESULT", `indexed constructor ${item.name} must declare a family result`);
        const checkedResult = result!;
        this.validateFieldShape(checkedResult, new Set(), declaration.name, new Set([...constructorMembers, declaration.name, ...constructorNames]));
        const parts = applicationParts(checkedResult);
        if (parts[0]?.kind !== "var" || parts[0].name !== declaration.name
          || parts.length !== (declaration.parameters?.length ?? 0) + (declaration.indices?.length ?? 0) + 1) {
          error("MRL-IND-RESULT", `constructor ${item.name} result must apply ${declaration.name} to all parameters and indices`);
        }
      }
    }
    }
    for (const declaration of declarations) {
      this.declarations.set(declaration.name, declaration);
      for (const item of declaration.constructors) this.constructors.set(item.name, { declaration, constructor: item });
    }
  }

  private validateField(
    field: InductiveField,
    owner: string,
    knownNames = new Set([...this.declarations.keys(), owner]),
    recursiveNames = new Set([owner]),
  ): void {
    if (!field || typeof field !== "object" || !field.type || typeof field.type !== "object") {
      error("MRL-IND-FIELD", `field of ${owner} has no valid type declaration`);
    }
    const globals = new Map(dependentPrelude);
    for (const name of knownNames) globals.set(name, sort(0));
    try {
      this.validateFieldShape(field.type, new Set(), owner, knownNames);
      try {
        const inferred = normalizeDependent(inferDependentType(field.type, new Map(), globals));
        if (inferred.kind !== "sort") error("MRL-IND-FIELD", `field of ${owner} is not a type expression`);
      } catch (cause) {
        const head = applicationParts(field.type)[0];
        if (!(head?.kind === "var" && knownNames.has(head.name))) throw cause;
      }
      this.validateStrictPositivity(field.type, new Set(), owner, recursiveNames, 1);
    } catch (cause) {
      if (cause instanceof MrlKernelError && (cause.code === "MRL-IND-FIELD" || cause.code === "MRL-IND-POSITIVITY")) throw cause;
      const detail = cause instanceof Error ? cause.message : "invalid field type";
      error("MRL-IND-FIELD", `field of ${owner} has an invalid type declaration: ${detail}`);
    }
  }

  /**
   * Check the bounded strict-positivity boundary for the declarations being
   * admitted together. A recursive name may occur in a constructor field, but
   * never in the domain of a Pi or lambda. This is intentionally a structural
   * declaration check. It does not implement Lean's full positivity checker for
   * arbitrary reducible type constructors or higher-order elaborated terms.
   */
  private validateStrictPositivity(
    term: DTerm,
    bound: Set<string>,
    owner: string,
    recursiveNames: Set<string>,
    polarity: 1 | -1,
  ): void {
    if (term.kind === "var") {
      if (!bound.has(term.name) && recursiveNames.has(term.name) && polarity < 0) {
        error("MRL-IND-POSITIVITY", `field of ${owner} contains a recursive type in a negative position`);
      }
      return;
    }
    if (term.kind === "sort") return;
    if (term.kind === "app") {
      this.validateStrictPositivity(term.fn, bound, owner, recursiveNames, polarity);
      this.validateStrictPositivity(term.arg, bound, owner, recursiveNames, polarity);
      return;
    }
    if (term.kind === "ann") {
      this.validateStrictPositivity(term.term, bound, owner, recursiveNames, polarity);
      this.validateStrictPositivity(term.type, bound, owner, recursiveNames, polarity);
      return;
    }
    this.validateStrictPositivity(term.paramType, bound, owner, recursiveNames, polarity === 1 ? -1 : 1);
    const nested = new Set(bound);
    nested.add(term.param);
    this.validateStrictPositivity(term.body, nested, owner, recursiveNames, polarity);
  }

  private validateFieldShape(term: DTerm, bound: Set<string>, owner: string, knownNames: Set<string>): void {
    if (term.kind === "var") {
      if (!bound.has(term.name) && !knownNames.has(term.name) && !dependentPrelude.has(term.name)) {
        error("MRL-IND-FIELD", `field of ${owner} references unknown type ${term.name}`);
      }
      return;
    }
    if (term.kind === "sort") {
      if (term.level !== 0 && term.level !== 1) error("MRL-IND-FIELD", `field of ${owner} has an unsupported universe`);
      return;
    }
    if (term.kind === "pi" || term.kind === "lam") {
      this.validateFieldShape(term.paramType, bound, owner, knownNames);
      const nested = new Set(bound);
      nested.add(term.param);
      this.validateFieldShape(term.body, nested, owner, knownNames);
      return;
    }
    if (term.kind === "app") {
      this.validateFieldShape(term.fn, bound, owner, knownNames);
      this.validateFieldShape(term.arg, bound, owner, knownNames);
      return;
    }
    this.validateFieldShape(term.term, bound, owner, knownNames);
    this.validateFieldShape(term.type, bound, owner, knownNames);
  }

  declaration(name: string): InductiveDeclaration | undefined { return this.declarations.get(name); }

  private familyType(declaration: InductiveDeclaration): DTerm {
    const parameters = declaration.parameters ?? [];
    const indices = declaration.indices ?? [];
    let result: DTerm = sort(0);
    for (let index = indices.length - 1; index >= 0; index -= 1) {
      const item = indices[index];
      result = { kind: "pi", param: item.name!, paramType: item.type, body: result };
    }
    for (let index = parameters.length - 1; index >= 0; index -= 1) {
      const item = parameters[index];
      result = { kind: "pi", param: item.name!, paramType: item.type, body: result };
    }
    return result;
  }

  private familyParts(type: DTerm, declaration: InductiveDeclaration): { parameters: DTerm[]; indices: DTerm[] } | undefined {
    const parts = applicationParts(normalizeDependent(type));
    if (parts[0]?.kind !== "var" || parts[0].name !== declaration.name) return undefined;
    const parameterCount = declaration.parameters?.length ?? 0;
    const indexCount = declaration.indices?.length ?? 0;
    if (parts.length !== parameterCount + indexCount + 1) return undefined;
    return { parameters: parts.slice(1, parameterCount + 1), indices: parts.slice(parameterCount + 1) };
  }

  private fromDependentTerm(term: DTerm): InductiveTerm {
    if (term.kind === "var") return { kind: "var", name: term.name };
    if (term.kind === "app") {
      const parts = applicationParts(term);
      if (parts[0]?.kind === "var") return {
        kind: "ctor",
        name: parts[0].name,
        args: parts.slice(1).map(part => this.fromDependentTerm(part)),
      };
    }
    return error("MRL-IND-TERM", "unsupported dependent family argument");
  }

  private branchParameterBindings(declaration: InductiveDeclaration, constructor: InductiveConstructor, scrutineeType?: DTerm, context: InductiveContext = new Map()): Map<string, DTerm> {
    const family = scrutineeType ? this.familyParts(scrutineeType, declaration) : undefined;
    if (!family) return new Map();
    return this.constructorSubstitution(declaration, constructor, [...family.parameters, ...family.indices].map(value => this.fromDependentTerm(value)), context);
  }

  private sameFamilyType(left: DTerm, right: DTerm, declaration: InductiveDeclaration): boolean {
    const a = this.familyParts(left, declaration);
    const b = this.familyParts(right, declaration);
    if (!a || !b || a.parameters.length !== b.parameters.length || a.indices.length !== b.indices.length) return false;
    return [...a.parameters, ...a.indices].every((value, index) => dependentEqual(value, [...b.parameters, ...b.indices][index]));
  }

  private constructorSubstitution(declaration: InductiveDeclaration, constructor: InductiveConstructor, typeArgs: InductiveTerm[] | undefined, context: InductiveContext = new Map()): Map<string, DTerm> {
    const parameters = declaration.parameters ?? [];
    const indices = declaration.indices ?? [];
    const binders = [...parameters, ...indices];
    if (!binders.length) {
      if (typeArgs?.length) error("MRL-IND-TYPEARGS", `constructor ${constructor.name} does not accept type arguments`);
      return new Map();
    }
    if (!typeArgs || typeArgs.length !== binders.length) error("MRL-IND-TYPEARGS", `constructor ${constructor.name} expects ${binders.length} type argument(s)`);
    const args = typeArgs!;
    const bindings = new Map<string, DTerm>();
    for (let index = 0; index < binders.length; index += 1) {
      const expected = substituteDTerm(binders[index].type, bindings);
      const actual = termToDependent(args[index]);
      const globals = this.inductiveGlobals();
      const actualType = inferDependentType(actual, context, globals);
      if (!dependentEqual(actualType, expected)) error("MRL-IND-TYPEARGS", `constructor ${constructor.name} type argument ${index + 1} has the wrong type`);
      bindings.set(binders[index].name!, actual);
    }
    return bindings;
  }

  private constructorResultType(declaration: InductiveDeclaration, constructor: InductiveConstructor, bindings: Map<string, DTerm>, fields: InductiveTerm[]): DTerm {
    const parameters = declaration.parameters ?? [];
    const indices = declaration.indices ?? [];
    if (!indices.length) return parameters.length ? familyApplication(declaration.name, parameters.map(item => bindings.get(item.name!) ?? variable(item.name!))) : variable(declaration.name);
    const result = constructor.result;
    if (!result) error("MRL-IND-RESULT", `indexed constructor ${constructor.name} has no result`);
    const checkedResult = result!;
    const fieldBindings = new Map(bindings);
    fields.forEach((field, index) => {
      const name = constructor.fields[index]?.name;
      if (name) fieldBindings.set(name, termToDependent(field));
    });
    return substituteDTerm(checkedResult, fieldBindings);
  }

  infer(term: InductiveTerm, context: InductiveContext = new Map()): DTerm {
    if (term.kind === "var") {
      const type = context.get(term.name);
      if (!type) return error("MRL-IND-UNBOUND", `unbound inductive term ${term.name}`);
      return type;
    }
    if (term.kind === "ctor") {
      const info = this.constructors.get(term.name);
      if (!info) return error("MRL-IND-CONSTRUCTOR", `unknown constructor ${term.name}`);
      if (term.args.length !== info.constructor.fields.length) error("MRL-IND-ARITY", `constructor ${term.name} expects ${info.constructor.fields.length} field(s)`);
      const bindings = this.constructorSubstitution(info.declaration, info.constructor, term.typeArgs, context);
      for (let index = 0; index < term.args.length; index += 1) {
        const actual = this.infer(term.args[index], context);
        const field = info.constructor.fields[index];
        const expected = substituteDTerm(field.type, bindings);
        if (!dependentEqual(actual, expected)) error("MRL-IND-TYPE", `constructor ${term.name} field ${index + 1} has the wrong type`);
        if (field.name) bindings.set(field.name, termToDependent(term.args[index]));
      }
      return this.constructorResultType(info.declaration, info.constructor, bindings, term.args);
    }
    const scrutinee = term.kind === "match" ? term.scrutinee : term.value;
    const scrutineeType = normalizeDependent(this.infer(scrutinee, context));
    const head = applicationParts(scrutineeType)[0];
    if (head?.kind !== "var") return error("MRL-IND-SCRUTINEE", "inductive eliminator requires an inductive value");
    const declaration = this.declarations.get(head.name);
    if (!declaration || !this.familyParts(scrutineeType, declaration)) return error("MRL-IND-SCRUTINEE", `unknown or malformed inductive type ${head.name}`);
    this.checkCoverage(declaration, term.cases);
    return term.kind === "induction"
      ? this.inferInduction(declaration, term.value, term.cases, context, term.motive, scrutineeType)
      : this.inferMatch(declaration, term.cases, context, scrutineeType);
  }

  check(term: InductiveTerm, expected: DTerm, context: InductiveContext = new Map()): void {
    const actual = this.infer(term, context);
    if (!dependentEqual(actual, expected)) error("MRL-IND-TYPE", "inductive term type does not match the expected type");
  }

  normalize(term: InductiveTerm, fuel = 1000): InductiveTerm {
    if (fuel <= 0) error("MRL-IND-FUEL", "inductive normalization fuel exhausted");
    if (term.kind === "var") return term;
    if (term.kind === "ctor") return { kind: "ctor", name: term.name, args: term.args.map(arg => this.normalize(arg, fuel - 1)) };
    const scrutinee = this.normalize(term.kind === "match" ? term.scrutinee : term.value, fuel - 1);
    if (scrutinee.kind !== "ctor") return term.kind === "match" ? { ...term, scrutinee } : { ...term, value: scrutinee };
    const branch = term.cases.find(item => item.pattern.constructor === scrutinee.name
      && this.matchesSubpatterns(scrutinee, item.pattern.subpatterns));
      if (!branch) return error("MRL-IND-COVERAGE", `missing eliminator branch for ${scrutinee.name}`);
    const bindings = new Map<string, InductiveTerm>();
    branch.pattern.binders.forEach((name, index) => bindings.set(name, scrutinee.args[index]));
    if (term.kind === "induction") {
      const info = this.constructors.get(scrutinee.name);
      if (!info) return error("MRL-IND-CONSTRUCTOR", `unknown constructor ${scrutinee.name}`);
      const recursiveIndexes = this.recursiveFieldIndexes(info.declaration, info.constructor);
      const inductionBinders = branch.pattern.inductionBinders ?? [];
      recursiveIndexes.forEach((fieldIndex, hypothesisIndex) => {
        const hypothesisName = inductionBinders[hypothesisIndex];
        if (hypothesisName) {
          bindings.set(hypothesisName, this.normalize({
            kind: "induction",
            value: scrutinee.args[fieldIndex],
            cases: term.cases,
            ...(term.motive ? { motive: term.motive } : {}),
          }, fuel - 1));
        }
      });
    }
    return this.normalize(substituteTerm(branch.body, bindings), fuel - 1);
  }

  eliminate(value: InductiveTerm, cases: InductiveCase[], context: InductiveContext = new Map()): InductiveTerm {
    const term: InductiveTerm = { kind: "induction", value, cases };
    this.infer(term, context);
    return this.normalize(term);
  }

  private checkCoverage(declaration: InductiveDeclaration, cases: InductiveCase[]): void {
    const declarations: CoverageDeclaration[] = [...this.declarations.values()].map(item => ({
      name: item.name,
      constructors: item.constructors.map(candidate => ({
        name: candidate.name,
        fields: candidate.fields.map(field => ({ type: field.type.kind === "var" ? field.type.name : undefined })),
      })),
    }));
    if (!declarations.some(item => item.name === declaration.name)) {
      declarations.push({
        name: declaration.name,
        constructors: declaration.constructors.map(candidate => ({
          name: candidate.name,
          fields: candidate.fields.map(field => ({ type: field.type.kind === "var" ? field.type.name : undefined })),
        })),
      });
    }
    const coverageCases: CoverageCase[] = cases.map(item => ({ pattern: this.toCoveragePattern(item) }));
    new PatternCoverageKernel(declarations).check(declaration.name, coverageCases);
  }

  private toCoveragePattern(item: InductiveCase): CoveragePattern {
    return {
      kind: "ctor",
      name: item.pattern.constructor,
      args: item.pattern.subpatterns ?? item.pattern.binders.map(() => ({ kind: "wild" as const })),
    };
  }

  private matchesSubpatterns(value: InductiveTerm, patterns: CoveragePattern[] | undefined): boolean {
    if (!patterns) return true;
    if (value.kind !== "ctor" || value.args.length !== patterns.length) return false;
    return patterns.every((pattern, index) => this.matchesCoveragePattern(value.args[index], pattern));
  }

  private matchesCoveragePattern(value: InductiveTerm, pattern: CoveragePattern): boolean {
    if (pattern.kind === "wild" || pattern.kind === "var") return true;
    if (value.kind !== "ctor" || value.name !== pattern.name || value.args.length !== pattern.args.length) return false;
    return pattern.args.every((child, index) => this.matchesCoveragePattern(value.args[index], child));
  }

  private inferMatch(declaration: InductiveDeclaration, cases: InductiveCase[], context: InductiveContext, scrutineeType: DTerm): DTerm {
    const family = this.familyParts(scrutineeType, declaration)!;
    let branchType: DTerm | undefined;
    for (const item of cases) {
      const constructor = declaration.constructors.find(candidate => candidate.name === item.pattern.constructor)!;
      this.checkPatternBindings(declaration, constructor, item.pattern, false);
      const branchContext = new Map(context);
      const bindings = this.constructorSubstitution(declaration, constructor, [...family.parameters, ...family.indices].map(value => this.fromDependentTerm(value)), context);
      constructor.fields.forEach((field, index) => branchContext.set(item.pattern.binders[index], substituteDTerm(field.type, bindings)));
      const current = this.infer(item.body, branchContext);
      if (!branchType) branchType = current;
      else if (!dependentEqual(branchType, current)) error("MRL-IND-BRANCH", "inductive branches have different types");
    }
    return branchType!;
  }

  private inferInduction(declaration: InductiveDeclaration, value: InductiveTerm, cases: InductiveCase[], context: InductiveContext, explicitMotive?: DTerm, scrutineeType?: DTerm): DTerm {
    if (explicitMotive) return this.inferDependentInduction(declaration, value, cases, context, explicitMotive, scrutineeType);
    // Establish a non-dependent motive from a non-recursive constructor first.
    // This keeps the vertical slice deterministic without introducing motive
    // syntax or higher-order unification.
    let branchType: DTerm | undefined;
    for (const item of cases) {
      const constructor = declaration.constructors.find(candidate => candidate.name === item.pattern.constructor)!;
      this.checkPatternBindings(declaration, constructor, item.pattern, true);
      if (this.recursiveFieldIndexes(declaration, constructor).length) continue;
      const branchContext = new Map(context);
      const bindings = this.branchParameterBindings(declaration, constructor, scrutineeType, context);
      constructor.fields.forEach((field, index) => branchContext.set(item.pattern.binders[index], substituteDTerm(field.type, bindings)));
      const current = this.infer(item.body, branchContext);
      if (!branchType) branchType = current;
      else if (!dependentEqual(branchType, current)) error("MRL-IND-BRANCH", "inductive branches have different types");
    }
    const motive: DTerm = branchType ?? error("MRL-IND-MOTIVE", "induction requires a non-recursive branch to establish its motive");

    for (const item of cases) {
      const constructor = declaration.constructors.find(candidate => candidate.name === item.pattern.constructor)!;
      const branchContext = new Map(context);
      const bindings = this.branchParameterBindings(declaration, constructor, scrutineeType, context);
      constructor.fields.forEach((field, index) => branchContext.set(item.pattern.binders[index], substituteDTerm(field.type, bindings)));
      const recursiveIndexes = this.recursiveFieldIndexes(declaration, constructor);
      const inductionBinders = item.pattern.inductionBinders ?? [];
      recursiveIndexes.forEach((_, index) => {
        const hypothesisName = inductionBinders[index];
        if (hypothesisName) branchContext.set(hypothesisName, motive);
      });
      const current = this.infer(item.body, branchContext);
      if (!dependentEqual(motive, current)) error("MRL-IND-BRANCH", "inductive branches have different types");
    }
    return motive;
  }

  /**
   * A bounded dependent-motive extension. The motive must be a lambda whose
   * domain is the eliminated inductive and whose body is a type. Branches are
   * checked against the motive instantiated at their constructor pattern. This
   * deliberately leaves general recursor syntax, indexed families, and motive
   * inference outside the vertical slice.
   */
  private inferDependentInduction(declaration: InductiveDeclaration, value: InductiveTerm, cases: InductiveCase[], context: InductiveContext, motive: DTerm, scrutineeType?: DTerm): DTerm {
    const globals = this.inductiveGlobals();
    const motiveType = normalizeDependent(inferDependentType(motive, context, globals));
    const familyType = scrutineeType ? normalizeDependent(scrutineeType) : variable(declaration.name);
    if (motiveType.kind !== "pi" || !this.sameFamilyType(motiveType.paramType, familyType, declaration)
      || normalizeDependent(motiveType.body).kind !== "sort") {
      error("MRL-IND-MOTIVE", `induction motive must be a function from ${declaration.name}`);
    }
    for (const item of cases) {
      const constructor = declaration.constructors.find(candidate => candidate.name === item.pattern.constructor)!;
      this.checkPatternBindings(declaration, constructor, item.pattern, true);
      const branchContext = new Map(context);
      const bindings = this.branchParameterBindings(declaration, constructor, scrutineeType, context);
      constructor.fields.forEach((field, index) => branchContext.set(item.pattern.binders[index], substituteDTerm(field.type, bindings)));
      const constructorValue: InductiveTerm = {
        kind: "ctor",
        name: constructor.name,
        args: item.pattern.binders.map(name => ({ kind: "var", name } as InductiveTerm)),
        ...(declaration.parameters || declaration.indices ? {
          typeArgs: [...(declaration.parameters ?? []), ...(declaration.indices ?? [])]
            .map(item => this.fromDependentTerm(bindings.get(item.name!) ?? variable(item.name!))),
        } : {}),
      };
      const branchExpected = this.motiveAt(motive, constructorValue);
      const recursiveIndexes = this.recursiveFieldIndexes(declaration, constructor);
      const inductionBinders = item.pattern.inductionBinders ?? [];
      recursiveIndexes.forEach((fieldIndex, index) => {
        const hypothesisName = inductionBinders[index];
        if (hypothesisName) {
          branchContext.set(hypothesisName, this.motiveAt(motive, { kind: "var", name: item.pattern.binders[fieldIndex]! }));
        }
      });
      const current = this.infer(item.body, branchContext);
      if (!dependentEqual(branchExpected, current)) error("MRL-IND-BRANCH", "inductive branch does not match the dependent motive");
    }
    return this.motiveAt(motive, value);
  }

  private inductiveGlobals(): Map<string, DTerm> {
    const globals = new Map(dependentPrelude);
    for (const [name, declaration] of this.declarations) globals.set(name, this.familyType(declaration));
    for (const [name, info] of this.constructors) {
      const declaration = info.declaration;
      const constructor = info.constructor;
      const bindings = new Map<string, DTerm>();
      const parameters = declaration.parameters ?? [];
      const indices = declaration.indices ?? [];
      let result: DTerm = declaration.indices?.length
        ? substituteDTerm(constructor.result!, new Map([...parameters, ...indices].map(item => [item.name!, variable(item.name!)])))
        : parameters.length ? familyApplication(declaration.name, parameters.map(item => variable(item.name!))) : variable(declaration.name);
      for (let index = constructor.fields.length - 1; index >= 0; index -= 1) {
        const field = constructor.fields[index];
        result = { kind: "pi", param: field.name ?? `_field${index}`, paramType: substituteDTerm(field.type, bindings), body: result };
      }
      for (let index = indices.length - 1; index >= 0; index -= 1) {
        const item = indices[index];
        result = { kind: "pi", param: item.name!, paramType: substituteDTerm(item.type, bindings), body: result };
      }
      for (let index = parameters.length - 1; index >= 0; index -= 1) {
        const item = parameters[index];
        result = { kind: "pi", param: item.name!, paramType: item.type, body: result };
      }
      globals.set(name, result);
    }
    return globals;
  }

  private motiveAt(motive: DTerm, value: InductiveTerm): DTerm {
    return normalizeDependent({ kind: "app", fn: motive, arg: this.toDependentTerm(value) });
  }

  private toDependentTerm(term: InductiveTerm): DTerm {
    if (term.kind === "var") return variable(term.name);
    if (term.kind === "ctor") {
      return term.args.reduce<DTerm>((fn, arg) => ({ kind: "app", fn, arg: this.toDependentTerm(arg) }), variable(term.name));
    }
    return error("MRL-IND-MOTIVE", "dependent motive patterns must be constructor values");
  }

  private checkPatternBindings(declaration: InductiveDeclaration, constructor: InductiveConstructor, pattern: InductivePattern, induction: boolean): void {
    if (pattern.binders.length !== constructor.fields.length) error("MRL-IND-PATTERN", `constructor ${constructor.name} binder count does not match its fields`);
    const recursiveCount = this.recursiveFieldIndexes(declaration, constructor).length;
    const inductionBinders = pattern.inductionBinders ?? [];
    if (!induction && inductionBinders.length) error("MRL-IND-IH", "induction hypotheses are only valid in induction branches");
    if (induction && inductionBinders.length !== 0 && inductionBinders.length !== recursiveCount) {
      error("MRL-IND-IH", `constructor ${constructor.name} expects ${recursiveCount} induction hypothesis binder(s)`);
    }
    const names = new Set(pattern.binders);
    for (const name of inductionBinders) {
      if (!name || names.has(name)) error("MRL-IND-IH", `induction hypothesis binder ${name} conflicts with a constructor binder`);
      names.add(name);
    }
  }

  private recursiveFieldIndexes(declaration: InductiveDeclaration, constructor: InductiveConstructor): number[] {
    return constructor.fields.flatMap((field, index) => {
      const normalized = normalizeDependent(field.type);
      const parts = applicationParts(normalized);
      return parts[0]?.kind === "var" && parts[0].name === declaration.name ? [index] : [];
    });
  }
}

