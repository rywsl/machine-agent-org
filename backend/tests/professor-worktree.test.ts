import { expect, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { assertProfessorWorktreeLease, createProfessorWorktreeLease, releaseProfessorWorktreeLease } from "../src/professor-worktree";

test("parallel Professor runs receive isolated private worktrees and owner fencing", async () => {
  const root = mkdtempSync(join(tmpdir(), "mao-professor-worktrees-"));
  try {
    const [one, two] = await Promise.all([
      createProfessorWorktreeLease({ root, projectId: "project-1", professorId: "professor.backend", runId: "run-1" }),
      createProfessorWorktreeLease({ root, projectId: "project-1", professorId: "professor.frontend", runId: "run-2" }),
    ]);
    expect(one.root).not.toBe(two.root);
    expect(one.ownerToken).not.toBe(two.ownerToken);
    await assertProfessorWorktreeLease(one);
    await assertProfessorWorktreeLease(two);
    await expect(assertProfessorWorktreeLease({ ...one, ownerToken: two.ownerToken })).rejects.toThrow("PROFESSOR_WORKTREE_OWNER_MISMATCH");
    await releaseProfessorWorktreeLease(one);
    expect(existsSync(one.root)).toBe(false);
    expect(existsSync(two.root)).toBe(true);
    await releaseProfessorWorktreeLease(two);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});
