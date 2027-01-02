import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve, relative, sep } from "node:path";
import { randomUuid, SystemClock, type Clock } from "./legacy/foundation";

export type ProfessorWorktreeLease = {
  leaseId: string;
  root: string;
  projectId: string;
  professorId: string;
  runId: string;
  ownerToken: string;
  createdAt: string;
};

const safe = (value: string, field: string) => {
  if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(value)) throw new Error("PROFESSOR_WORKTREE_" + field.toUpperCase() + "_INVALID");
  return value;
};
const contained = (parent: string, child: string) => {
  const rel = relative(resolve(parent), resolve(child));
  return Boolean(rel && rel !== ".." && !rel.startsWith(".." + sep));
};

/** Allocates one private directory per Professor run. A run can never reuse
 * another Professor's workspace, even when projects execute in parallel. */
export async function createProfessorWorktreeLease(input: {
  root: string; projectId: string; professorId: string; runId: string; now?: string; clock?: Clock;
}): Promise<ProfessorWorktreeLease> {
  const root = resolve(input.root);
  const projectId = safe(input.projectId, "project");
  const professorId = safe(input.professorId, "professor");
  const runId = safe(input.runId, "run");
  await mkdir(root, { recursive: true, mode: 0o700 });
  const leaseId = "worktree:" + randomUuid();
  const directory = await mkdtemp(join(root, "run-" + runId.replace(/[^A-Za-z0-9_.-]/g, "_") + "-"));
  if (!contained(root, directory)) throw new Error("PROFESSOR_WORKTREE_SCOPE_INVALID");
  const ownerToken = randomUuid();
  await writeFile(join(directory, ".mao-worktree-lease"), JSON.stringify({ leaseId, projectId, professorId, runId, ownerToken }), { encoding: "utf8", mode: 0o600, flag: "wx" });
  return { leaseId, root: directory, projectId, professorId, runId, ownerToken, createdAt: input.now ?? (input.clock ?? new SystemClock()).now().toISOString() };
}

export async function assertProfessorWorktreeLease(lease: ProfessorWorktreeLease): Promise<void> {
  const marker = JSON.parse(await readFile(join(lease.root, ".mao-worktree-lease"), "utf8")) as Record<string, unknown>;
  if (marker.leaseId !== lease.leaseId || marker.projectId !== lease.projectId || marker.professorId !== lease.professorId
    || marker.runId !== lease.runId || marker.ownerToken !== lease.ownerToken) throw new Error("PROFESSOR_WORKTREE_OWNER_MISMATCH");
  if (!contained(resolve(lease.root, ".."), lease.root)) throw new Error("PROFESSOR_WORKTREE_SCOPE_INVALID");
}

export async function releaseProfessorWorktreeLease(lease: ProfessorWorktreeLease): Promise<void> {
  await assertProfessorWorktreeLease(lease);
  await rm(lease.root, { recursive: true, force: true, maxRetries: 3 });
}
