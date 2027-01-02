import { canonicalBytes, digestBytes, type Clock } from "./legacy/foundation";
import type { ProfessorRuntime, ProfessorRun, ProfessorRunInput, ProfessorRuntimeWorker } from "./professor-runtime";
import { matchesProfessorSubscription, type DevelopmentWorkItem, type ProfessorSubscription } from "./development-work-items";
import type { PersistedEntity, ProfessorDevelopmentRepository } from "./professor-development-store";
import { persistedDevelopmentWorkItem, workItemAutomationGate } from "./development-subscription-dispatcher";
import { withReviewTransaction } from "./human-lock-context";

export type ProfessorClaimTerminalStatus = "completed" | "failed" | "blocked" | "unknown";
export type ProfessorClaimWorkerResult = {
  claimId: string;
  runId?: string;
  status: ProfessorClaimTerminalStatus | "expired" | "dispatched";
  receiptId?: string;
  blockerId?: string;
};

type StoredClaim = PersistedEntity & { payload: Record<string, unknown> };

const text = (value: unknown): string | undefined => typeof value === "string" && value.trim() ? value.trim() : undefined;
const claimLeaseActive = (claim: StoredClaim, at: string) => claim.status === "claimed" || claim.status === "dispatched"
  ? typeof (claim.payload.leaseUntil ?? claim.payload.expiresAt) === "string" && Date.parse(String(claim.payload.leaseUntil ?? claim.payload.expiresAt)) > Date.parse(at)
  : false;

function claimProfessorId(claim: StoredClaim, subscription: ProfessorSubscription, professors: readonly PersistedEntity[]): string | undefined {
  const direct = text(claim.payload.professorId) ?? text(subscription.professorId);
  if (direct) return direct;
  const groupId = text(claim.payload.groupId) ?? text(subscription.groupId);
  if (!groupId) return undefined;
  const member = professors.find(row => {
    const payload = row.payload ?? {};
    const groups = Array.isArray(payload.groupIds) ? payload.groupIds.map(String) : [];
    return payload.groupId === groupId || groups.includes(groupId);
  });
  return member?.id;
}

const humanBlocked = (error?: string) => error === "HUMAN_LOCK_FINAL_DECISION_REQUIRED"
  || error === "HUMAN_LOCK_SNAPSHOT_STALE" || error === "HUMAN_REVIEW_REQUIRED";

function classifyRun(run: ProfessorRun): { status: ProfessorClaimTerminalStatus; blockerId?: string } {
  if (humanBlocked(run.error)) return { status: "blocked", blockerId: run.error };
  if (run.status === "completed") {
    const output = run.output && typeof run.output === "object" && !Array.isArray(run.output) ? run.output as Record<string, unknown> : undefined;
    if (output?.kind === "blocked") return { status: "blocked", blockerId: text(output.blockerId) };
    if (output?.kind === "unknown") return { status: "unknown" };
    return { status: "completed" };
  }
  if (run.status === "cancelled") return { status: "failed" };
  return { status: "failed" };
}

/**
 * Bridges a durable subscription claim to one Professor runtime run. It is
 * deliberately separate from the HTTP dispatcher so todo events, meeting
 * approvals and recovery all use the same claim-to-run receipt path.
 */
export class ProfessorClaimWorker {
  constructor(
    private readonly repository: ProfessorDevelopmentRepository,
    private readonly runtime: ProfessorRuntime,
    private readonly runtimeWorker: ProfessorRuntimeWorker,
    private readonly options: {
      clock: Clock;
      uuid: () => string;
      workerId?: string;
      buildInput?: (input: { claim: StoredClaim; workItem: DevelopmentWorkItem; subscription: ProfessorSubscription; professorId: string; at: string }) => ProfessorRunInput;
    },
  ) {}

  private readonly pending = new Map<string, Promise<ProfessorClaimWorkerResult>>();

  async dispatchClaim(claimId: string, at = this.options.clock.now().toISOString()): Promise<ProfessorClaimWorkerResult> {
    const existing = this.pending.get(claimId);
    if (existing) return existing;
    const pending = this.dispatchOnce(claimId, at);
    this.pending.set(claimId, pending);
    try { return await pending; }
    finally { this.pending.delete(claimId); }
  }

  private async dispatchOnce(claimId: string, at: string): Promise<ProfessorClaimWorkerResult> {
    const claim = await this.repository.get<StoredClaim>("development_work_item_claims", claimId);
    if (!claim) throw new Error("DEVELOPMENT_CLAIM_NOT_FOUND");
    if (claim.status === "completed" || claim.status === "failed" || claim.status === "blocked" || claim.status === "unknown") {
      return { claimId, status: claim.status as ProfessorClaimTerminalStatus, ...(text(claim.payload.runId) ? { runId: text(claim.payload.runId) } : {}), ...(text(claim.payload.receiptId) ? { receiptId: text(claim.payload.receiptId) } : {}) };
    }
    if (!claimLeaseActive(claim, at)) {
      if (claim.status === "dispatched" || text(claim.payload.runId)) {
        const run = claim.payload.runId ? await this.runtime.get(String(claim.payload.runId)) : undefined;
        if (run && ["completed", "cancelled", "failed"].includes(run.status)) {
          const result = classifyRun(run);
          return this.finish(claim, result.status, at, run, result.blockerId);
        }
        return this.finish(claim, "unknown", at, run, "PROFESSOR_CLAIM_RECONCILE_REQUIRED");
      }
      await this.updateClaim(claim, "expired", { expiredAt: at }, at);
      return { claimId, status: "expired" };
    }
    const workItemRow = await this.repository.get("development_work_items", String(claim.payload.workItemId ?? ""));
    const subscriptionRow = await this.repository.get("professor_subscriptions", String(claim.payload.subscriptionId ?? ""));
    if (!workItemRow || !subscriptionRow) return this.finish(claim, "blocked", at, undefined, "PROFESSOR_CLAIM_TARGET_MISSING");
    const workItem = persistedDevelopmentWorkItem(workItemRow);
    const subscription = { ...subscriptionRow.payload, id: subscriptionRow.id } as ProfessorSubscription;
    if ((subscriptionRow.status && subscriptionRow.status !== "active") || !matchesProfessorSubscription(workItem, subscription, text(claim.payload.eventType))
        || claim.payload.projectId !== workItem.projectId || claim.payload.workItemRevision !== workItem.revision
        || claim.payload.groupId !== subscription.groupId || !subscription.groupId && claim.payload.professorId !== subscription.professorId) {
      return this.finish(claim, "blocked", at, undefined, "PROFESSOR_CLAIM_TARGET_STALE");
    }
    const gate = await workItemAutomationGate(this.repository, workItem, this.options.clock.now().toISOString(), subscription.id);
    if (gate.reason || gate.snapshotDigest !== claim.payload.humanLockSnapshotDigest) {
      return this.finish(claim, "blocked", at, undefined, gate.reason ?? "HUMAN_LOCK_SNAPSHOT_STALE");
    }
    const professorRows = await this.repository.list("professor_agents");
    const professorId = claimProfessorId(claim, subscription, professorRows);
    if (!professorId) return this.finish(claim, "blocked", at, undefined, "PROFESSOR_CLAIM_PROFESSOR_UNRESOLVED");

    let run = text(claim.payload.runId) ? await this.runtime.get(text(claim.payload.runId)!) : undefined;
    if (!run) {
      if (claim.status === "dispatched" || claim.payload.runId) return this.finish(claim, "unknown", at, undefined, "PROFESSOR_CLAIM_RECONCILE_REQUIRED");
      const input = this.options.buildInput?.({ claim, workItem, subscription, professorId, at }) ?? this.defaultInput(claim, workItem, subscription, professorId, at);
      try {
        run = await this.runtime.start({
          ...input, professorId, projectId: workItem.projectId, taskId: workItem.id, workItemId: workItem.id,
          claimId, workItemRevision: String(workItem.revision), workItemType: workItem.type, executionSource: "work-item",
          input: { ...input.input, workItem, subscriptionId: subscription.id, claimId },
        });
      } catch (error) {
        if (error instanceof Error && humanBlocked(error.message)) return this.finish(claim, "blocked", at, undefined, error.message);
        throw error;
      }
      const receiptId = `claim-run:${claim.id}:${run.id}`;
      await this.updateClaim(claim, "dispatched", { professorId, runId: run.id, dispatchReceiptId: receiptId, workerId: this.options.workerId ?? "professor-claim-worker" }, at);
      await this.saveDelivery(claim, workItem, run, receiptId, at);
    }
    const terminal = ["completed", "cancelled", "failed"].includes(run.status) ? run : await this.runtimeWorker.dispatch(run.id!);
    const classified = classifyRun(terminal);
    return this.finish(claim, classified.status, this.options.clock.now().toISOString(), terminal, classified.blockerId);
  }

  async recover(at = this.options.clock.now().toISOString()): Promise<ProfessorClaimWorkerResult[]> {
    const rows = await this.repository.list<StoredClaim>("development_work_item_claims", "status=? OR status=?", ["claimed", "dispatched"]);
    const results: ProfessorClaimWorkerResult[] = [];
    for (const row of rows) {
      if (row.status === "dispatched" && row.payload.runId) {
        const runId = String(row.payload.runId);
        let run = await this.runtime.get(runId);
        if (run?.status === "running") {
          if (await this.runtime.recoverRunning(run) > 0) continue;
          run = await this.runtime.get(runId);
        }
        if (run?.status === "paused") {
          if (run.error === "PROFESSOR_CLAIM_RECONCILE_REQUIRED") results.push(await this.finish(row, "unknown", at, run, run.error));
          continue;
        }
      }
      if (row.status === "claimed" || row.status === "dispatched") results.push(await this.dispatchClaim(row.id, at));
    }
    return results;
  }

  private defaultInput(claim: StoredClaim, workItem: DevelopmentWorkItem, subscription: ProfessorSubscription, professorId: string, at: string): ProfessorRunInput {
    const task = `${workItem.type} ${workItem.id}: ${workItem.title}`;
    const prompt = `Process the subscribed work item. Keep production read-only and return structured output.\n${task}`;
    return {
      professorId,
      task,
      taskId: workItem.id,
      projectId: workItem.projectId,
      promptLayers: [{ id: `subscription:${subscription.id}`, scope: "work-item", body: prompt, digest: digestBytes(canonicalBytes(prompt)), revision: Number(subscription.revision ?? 1), enabled: true, updatedBy: "professor-claim-worker", updatedAt: at }],
      skillDigests: [],
      permissionDigest: digestBytes(canonicalBytes({ professorId, projectId: workItem.projectId, subscriptionId: subscription.id })),
      effort: "high",
      executionIntent: "complex_work",
      executionSource: "work-item",
      workItemType: workItem.type,
      workItemRevision: String(workItem.revision),
      input: { workItem, subscriptionId: subscription.id, claimId: claim.id },
    };
  }

  private async updateClaim(claim: StoredClaim, status: string, fields: Record<string, unknown>, at: string) {
    const next = await withReviewTransaction(this.repository, async tx => {
      const live = await tx.get("development_work_item_claims", claim.id);
      if (!live || live.status !== claim.status || live.payload.revision !== claim.payload.revision ||
          live.payload.leaseToken !== claim.payload.leaseToken) {
        throw new Error("PROFESSOR_CLAIM_LEASE_FENCED");
      }
      const revision = Number(claim.payload.revision ?? 1) + 1;
      const value = { ...claim, status, updatedAt: at, revision, payload: { ...claim.payload, status, revision, ...fields } };
      await tx.saveClaim(value);
      return value;
    });
    Object.assign(claim, next);
  }

  private async finish(claim: StoredClaim, status: ProfessorClaimTerminalStatus, at: string, run?: ProfessorRun, blockerId?: string): Promise<ProfessorClaimWorkerResult> {
    const receiptId = run?.receiptId ?? `claim:${claim.id}:${status}:${this.options.uuid()}`;
    await this.updateClaim(claim, status, { ...(run?.id ? { runId: run.id } : {}), receiptId, ...(blockerId ? { blockerId } : {}), finishedAt: at }, at);
    if (run) await this.repository.saveProfessorRunEvent({ id: `claim-event:${claim.id}:${claim.revision}`, payload: { runId: run.id, claimId: claim.id, eventType: `claim.${status}`, receiptId, ...(blockerId ? { blockerId } : {}) }, createdAt: at });
    return { claimId: claim.id, runId: text(claim.payload.runId), status, receiptId, ...(blockerId ? { blockerId } : {}) };
  }

  private async saveDelivery(claim: StoredClaim, workItem: DevelopmentWorkItem, run: ProfessorRun, receiptId: string, at: string): Promise<void> {
    const save = (this.repository as unknown as { saveSubscriptionDelivery?: (value: PersistedEntity) => Promise<unknown> }).saveSubscriptionDelivery;
    if (typeof save !== "function") return;
    await save.call(this.repository, { id: receiptId, status: "dispatched", revision: 1, payload: { claimKey: claim.payload.idempotencyKey ?? claim.payload.claimKey, eventId: claim.payload.eventId ?? `work-item:${workItem.id}`, subscriptionId: claim.payload.subscriptionId, workItemId: workItem.id, runId: run.id, receiptId }, createdAt: at, updatedAt: at });
  }
}
