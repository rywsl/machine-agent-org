import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { MrlKernelError } from "./errors";
import {
  DependentModuleKernel,
  parseDependentModule,
  resolveDependentModules,
} from "./dependent-module";

const errorCode = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    if (error instanceof MrlKernelError) return error.code;
    throw error;
  }
  throw new Error("expected MRL failure");
};

test("dependent modules parse checked definitions and theorem proof terms", () => {
  const module = parseDependentModule(`
    module Prelude.Identity
    def identity : Pi (A:Type0) -> Pi (x:A) -> A := fun (A:Type0) => fun (x:A) => x
    theorem zero_refl : Eq Nat zero zero := rfl
  `);
  expect(module.name).toBe("Prelude.Identity");
  expect(module.imports).toEqual([]);
  expect(module.definitions.map(item => item.name)).toEqual(["identity"]);
  expect(module.theorems.map(item => item.name)).toEqual(["zero_refl"]);

  const kernel = new DependentModuleKernel();
  kernel.add(module);
  expect(kernel.has("identity")).toBe(true);
  expect(kernel.has("zero_refl")).toBe(true);
});

test("dependent module admission is atomic and rejects duplicate or ill-typed declarations", () => {
  const kernel = new DependentModuleKernel();
  const valid = parseDependentModule("module Valid\ndef answer : Nat := zero");
  kernel.add(valid);
  expect(() => kernel.add(parseDependentModule("module Valid\ndef other : Nat := zero"))).toThrow(/duplicate module/);
  expect(() => kernel.add(parseDependentModule("module Bad\ndef broken : Nat := true"))).toThrow(/term type does not match/);
  expect(kernel.has("broken")).toBe(false);
  expect(kernel.has("answer")).toBe(true);
  expect(errorCode(() => kernel.add(parseDependentModule("module BadName\ntheorem broken : Eq Nat zero zero := (fun (x:Nat) => x) zero")))).toBe("MRL-PROOF-TYPE");
  expect(kernel.has("broken")).toBe(false);
});

test("dependent modules require imports to be admitted in dependency order", () => {
  const kernel = new DependentModuleKernel();
  const child = parseDependentModule("module Child\nimport Parent\ndef answer : Nat := zero");
  expect(errorCode(() => kernel.add(child))).toBe("MRL-DEP-MODULE-IMPORT");
  kernel.add(parseDependentModule("module Parent\ndef parent_value : Nat := zero"));
  kernel.add(child);
  expect(kernel.has("answer")).toBe(true);
});

test("dependent module resolver orders imports", async () => {
  const root = await mkdtemp(join(tmpdir(), "mao-mrl-dependent-"));
  try {
    await writeFile(join(root, "Parent.mrl"), "module Parent\ndef parent_value : Nat := zero\n");
    await writeFile(join(root, "Child.mrl"), "module Child\nimport Parent\ndef child_value : Nat := zero\n");
    const ordered = await resolveDependentModules({ root, entries: ["Child"] });
    expect(ordered.map(item => item.name)).toEqual(["Parent", "Child"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("dependent module resolver rejects missing, cyclic and outside-root modules", async () => {
  const root = await mkdtemp(join(tmpdir(), "mao-mrl-dependent-"));
  try {
    await writeFile(join(root, "A.mrl"), "module A\nimport B\n");
    await writeFile(join(root, "B.mrl"), "module B\nimport A\n");
    await writeFile(join(root, "Missing.mrl"), "module Missing\nimport Unknown\n");
    await expect(resolveDependentModules({ root, entries: ["Missing"] })).rejects.toThrow(/module file not found/);
    await expect(resolveDependentModules({ root, entries: ["A"] })).rejects.toThrow(/cyclic import/);
    await expect(resolveDependentModules({ root, entries: [join(root, "..", "outside.mrl")] })).rejects.toThrow(/escapes resolver root/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
