import { canonicalBytes, digestBytes } from "./legacy/foundation";
import { performanceRecordDigest, type PerformanceRecord } from "./performance-store";
import type { ProfessorDevelopmentRepository as Repository } from "./professor-development-store";
import { qaRepositoryHead, qaTask } from "./qa-professor-evidence";

type Budget = PerformanceRecord & { capabilityId: string; patrolIntervalMs: number; autoClaim: boolean };
type Options = {
  active: () => boolean | Promise<boolean>;
  dispatch: (delegationId: string) => void | Promise<void>;
};
type Result = { checked: number; failed: number };

async function budgets(repo: Repository, projectId?: string) {
  const rows = await repo.stateDatabase().query<{
    id: string; project_id: string; subject_id: string; revision: number; generation: number; payload: string; digest: string;
  }>(`SELECT id,project_id,subject_id,revision,generation,payload,digest FROM performance_records
      WHERE kind='budget' AND status='active'${projectId ? " AND project_id=?" : ""}`)
    .all(...(projectId ? [projectId] : []));
  const active: Budget[] = [];
  for (const row of rows) {
    try {
      const item = JSON.parse(row.payload) as Budget;
      if (item.id !== row.id || item.kind !== "budget" || item.status !== "active" || item.enabled !== true ||
          item.projectId !== row.project_id || item.capabilityId !== row.subject_id || item.subjectId !== row.subject_id ||
          item.revision !== Number(row.revision) || item.generation !== Number(row.generation) ||
          item.digest !== row.digest || performanceRecordDigest(item) !== row.digest) continue;
      active.push(item);
    } catch { /* Invalid evidence never authorizes a wake. Other projects can still run. */ }
  }
  return active;
}

/** Driven by the existing writer-only recovery loop. A process-local guard
 * coalesces overlapping sweeps. The command receipt fences restarts and peers. */
export class PerformancePatrol {
  private readonly last = new Map<string, number>();
  private running?: Promise<Result>;
  constructor(private readonly options: Options) {}

  tick(repo: Repository, now: number) {
    return this.running ??= this.sweep(repo, now).finally(() => { this.running = undefined; });
  }

  async drain() { await this.running; }

  private async sweep(repo: Repository, now: number) {
    const result = { checked: 0, failed: 0 };
    if (!await this.options.active()) return result;
    const active = await budgets(repo);
    const keys = new Set(active.map(item => item.id));
    for (const key of this.last.keys()) if (!keys.has(key)) this.last.delete(key);
    for (const budget of active) {
      const interval = budget.patrolIntervalMs;
      if (!Number.isSafeInteger(interval) || interval < 60_000 || interval > 86_400_000) continue;
      const previous = this.last.get(budget.id);
      if (previous !== undefined && now - previous < interval) continue;
      if (!await this.options.active()) break;
      try {
        await this.check(repo, budget, ["schedule", Math.floor(now / interval)]);
        this.last.set(budget.id, now);
        result.checked++;
      } catch { result.failed++; }
    }
    return result;
  }

  /** Only committed QA evidence and current work-item labels can select
   * project budgets. This asks the same metric rule, with no direct LLM call. */
  async review(repo: Repository, snapshotId: string) {
    if (!await this.options.active()) return;
    const snapshot = (await repo.get("qa_reviewer_snapshots", snapshotId))?.payload;
    if (!snapshot || typeof snapshot.projectId !== "string" || typeof snapshot.taskId !== "string" ||
        typeof snapshot.repositoryId !== "string" || !snapshot.prId || !snapshot.headCommit || !snapshot.diffDigest) return;
    const task = await qaTask(repo, snapshot.projectId, snapshot.taskId);
    const labels = task.task.payload.labels;
    if (snapshot.workItemRevision !== task.workItemRevision || !Array.isArray(labels) ||
        await qaRepositoryHead(repo, task, snapshot.repositoryId) !== snapshot.headCommit) return;
    const tags = new Set(labels.filter(label => typeof label === "string").map(label => label.trim().toLowerCase()));
    for (const budget of await budgets(repo, snapshot.projectId)) {
      if (!budget.autoClaim || !["perf", "performance", "性能优化", "perf:" + budget.capabilityId.toLowerCase()]
        .some(label => tags.has(label))) continue;
      if (!await this.options.active()) break;
      await this.check(repo, budget, ["pr", snapshot.repositoryId, snapshot.prId, snapshot.headCommit,
        snapshot.diffDigest, snapshot.taskId, snapshot.workItemRevision], snapshotId);
    }
  }

  private async check(repo: Repository, budget: Budget, trigger: unknown[], reviewerSnapshotId?: string) {
    const { performanceCommand } = await import("./performance-service");
    const { projectId, capabilityId } = budget;
    const requestId = "patrol-" + digestBytes(canonicalBytes([projectId, capabilityId, budget.revision, ...trigger])).slice(7);
    const hooks = { reviewerSnapshotId, dispatch: async (id: string) => {
      if (budget.autoClaim === true && await this.options.active()) await this.options.dispatch(id);
    } };
    await performanceCommand(repo, { role: "service", principalId: "mao.perf.patrol", projectId }, "perf.patrol",
      { projectId, capabilityId, requestId }, hooks);
  }
}
