/**
 * First-class dependent MRL modules.
 *
 * The original dependent kernel was exposed only through an opt-in bridge on
 * `MrlKernel`. This module gives that kernel a small declaration surface so a
 * checked dependent definition or theorem can be kept in a named module and
 * imported by later checks. The surface is intentionally strict. Definitions
 * are checked before their names enter the environment, so recursive
 * definitions require a future termination extension instead of being
 * silently admitted.
 */

import { readFile } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { MrlKernelError } from "./errors";
import {
  checkDependentTerm,
  dependentPrelude,
  inferDependentType,
  parseDependentTerm,
  type DependentGlobals,
  type DTerm,
} from "./dependent";
import { elaborateTheorem, parseProofTerm, proofPrelude, type ProofTerm } from "./proof-terms";
import { elaborateTacticScript } from "./tactics";

export type DependentDefinition = { name: string; type: DTerm; value: DTerm };
export type DependentTheorem = { name: string; proposition: DTerm; proof?: ProofTerm; tactic?: string };
export type DependentModule = {
  name: string;
  imports: string[];
  definitions: DependentDefinition[];
  theorems: DependentTheorem[];
};

const fail = (code: string, message: string): never => { throw new MrlKernelError(code, message); };
const namePattern = /^[A-Za-z_][A-Za-z0-9_.]*$/;

function declaration(line: string, kind: "def" | "theorem") {
  const prefix = kind === "def" ? "def" : "theorem";
  const match = new RegExp(`^${prefix}\\s+([A-Za-z_][A-Za-z0-9_.]*)\\s*:\\s*(.+?)\\s*:=\\s*(.+)$`).exec(line);
  if (!match) fail("MRL-DEP-MODULE-SYNTAX", `invalid ${kind} declaration`);
  const checked = match!;
  if (!namePattern.test(checked[1])) fail("MRL-DEP-MODULE-SYNTAX", `invalid ${kind} declaration`);
  return { name: checked[1], type: checked[2].trim(), body: checked[3].trim() };
}

/** Parse the bounded dependent module surface. One declaration occupies a line. */
export function parseDependentModule(source: string): DependentModule {
  const lines = source.replace(/--.*$/gm, "").split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const moduleLine = lines.find(line => line.startsWith("module "));
  if (!moduleLine) fail("MRL-DEP-MODULE-SYNTAX", "module declaration is required");
  const checkedModuleLine = moduleLine!;
  const moduleName = checkedModuleLine.slice("module ".length).replace(/\.$/, "").trim();
  if (!namePattern.test(moduleName)) fail("MRL-DEP-MODULE-SYNTAX", "invalid module name");
  const imports: string[] = [];
  const definitions: DependentDefinition[] = [];
  const theorems: DependentTheorem[] = [];
  for (const line of lines) {
    if (line === checkedModuleLine) continue;
    if (line.startsWith("import ")) {
      const imported = line.slice("import ".length).replace(/\.$/, "").trim();
      if (!namePattern.test(imported)) fail("MRL-DEP-MODULE-SYNTAX", "invalid import name");
      imports.push(imported);
      continue;
    }
    if (line.startsWith("def ")) {
      const item = declaration(line, "def");
      definitions.push({ name: item.name, type: parseDependentTerm(item.type), value: parseDependentTerm(item.body) });
      continue;
    }
    if (line.startsWith("theorem ")) {
      const item = declaration(line, "theorem");
      const proofSource = item.body.startsWith("by ") ? item.body.slice(3).trim() : item.body;
      const tactic = item.body.startsWith("by ") && /^(?:rfl|assumption|exact\s|intro\s)/.test(proofSource)
        ? proofSource : undefined;
      theorems.push({ name: item.name, proposition: parseDependentTerm(item.type), ...(tactic ? { tactic } : { proof: parseProofTerm(proofSource) }) });
      continue;
    }
    fail("MRL-DEP-MODULE-SYNTAX", `unknown declaration: ${line}`);
  }
  return { name: moduleName, imports, definitions, theorems };
}

function assertType(type: DTerm, globals: DependentGlobals): void {
  const inferred = inferDependentType(type, new Map(), globals);
  if (inferred.kind !== "sort") fail("MRL-DEP-MODULE-TYPE", "declaration type must inhabit a universe");
}

/** Checked declaration environment for the first-class dependent module path. */
export class DependentModuleKernel {
  private readonly globalsMap = new Map<string, DTerm>(proofPrelude);
  private readonly modules = new Map<string, DependentModule>();

  constructor(modules: DependentModule[] = []) {
    for (const module of modules) this.add(module);
  }

  globals(): DependentGlobals { return new Map(this.globalsMap); }
  has(name: string): boolean { return this.globalsMap.has(name); }

  add(module: DependentModule): void {
    if (this.modules.has(module.name)) fail("MRL-DEP-MODULE-DUP", `duplicate module ${module.name}`);
    for (const imported of module.imports) {
      if (!this.modules.has(imported)) fail("MRL-DEP-MODULE-IMPORT", `module ${module.name} imports unavailable module ${imported}`);
    }
    const staged = new Map(this.globalsMap);
    const local = new Set<string>();
    const reserve = (name: string) => {
      if (local.has(name) || staged.has(name)) fail("MRL-DEP-MODULE-DUP", `duplicate declaration ${name}`);
      local.add(name);
    };
    for (const item of module.definitions) {
      reserve(item.name);
      assertType(item.type, staged);
      checkDependentTerm(item.value, item.type, new Map(), staged);
      staged.set(item.name, item.type);
    }
    for (const item of module.theorems) {
      reserve(item.name);
      assertType(item.proposition, staged);
      const proof = item.tactic
        ? elaborateTacticScript(item.tactic, item.proposition, new Map(), staged).proof
        : item.proof;
      const checkedProof = proof ?? fail("MRL-DEP-MODULE-SYNTAX", `theorem ${item.name} has no proof`);
      elaborateTheorem({ name: item.name, proposition: item.proposition, proof: checkedProof }, new Map(), staged);
      staged.set(item.name, item.proposition);
    }
    for (const [name, value] of staged) this.globalsMap.set(name, value);
    this.modules.set(module.name, module);
  }
}

export type DependentModuleResolverOptions = { root: string; entries: string[] };

function modulePath(root: string, name: string): string {
  if (!namePattern.test(name)) fail("MRL-DEP-MODULE-IMPORT", `invalid module name ${name}`);
  const candidate = resolve(root, ...name.split(".")) + ".mrl";
  const rel = relative(root, candidate);
  if (rel.startsWith(".." + sep) || isAbsolute(rel)) fail("MRL-DEP-MODULE-IMPORT", `module escapes resolver root: ${name}`);
  return candidate;
}

/** Resolve a dependent module graph with the same root and cycle guarantees as the legacy kernel. */
export async function resolveDependentModules(options: DependentModuleResolverOptions): Promise<DependentModule[]> {
  const root = resolve(options.root);
  if (!Array.isArray(options.entries) || !options.entries.length) fail("MRL-DEP-MODULE-IMPORT", "at least one module entry is required");
  const loaded = new Map<string, DependentModule>();
  const loadedFiles = new Map<string, string>();
  const visiting = new Set<string>();
  const visit = async (fileOrName: string): Promise<void> => {
    const file = isAbsolute(fileOrName) || fileOrName.includes(sep) || fileOrName.endsWith(".mrl")
      ? resolve(fileOrName) : modulePath(root, fileOrName);
    if (!file.startsWith(root + sep) && file !== root) fail("MRL-DEP-MODULE-IMPORT", `module path escapes resolver root: ${fileOrName}`);
    const source = await readFile(file, "utf8").catch(() => fail("MRL-DEP-MODULE-IMPORT", `module file not found: ${fileOrName}`));
    const module = parseDependentModule(source);
    const previousFile = loadedFiles.get(module.name);
    if (previousFile) {
      if (previousFile === file) return;
      fail("MRL-DEP-MODULE-DUP", `duplicate module ${module.name}`);
    }
    if (visiting.has(module.name)) fail("MRL-DEP-MODULE-IMPORT", `cyclic import: ${module.name}`);
    visiting.add(module.name);
    for (const imported of module.imports) await visit(modulePath(root, imported));
    visiting.delete(module.name);
    loadedFiles.set(module.name, file);
    loaded.set(module.name, module);
  };
  for (const entry of options.entries) await visit(entry);
  return [...loaded.values()];
}
