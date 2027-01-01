import { canonicalBytes, digestBytes, type Clock } from "./legacy/foundation";
import type { ProfessorRuntime, ProfessorRun, ProfessorRunInput, ProfessorRuntimeWorker } from "./professor-runtime";
import type { DevelopmentWorkItem, ProfessorSubscription } from "./development-work-items";
import type { PersistedEntity, ProfessorDevelopmentRepository } from "./professor-development-store";
import { persistedDevelopmentWorkItem } from "./development-subscription-dispatcher";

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

function classifyRun(run: ProfessorRun): { status: ProfessorClaimTerminalStatus; blockerId?: string } {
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

  async dispatchClaim(claimId: string, at = this.options.clock.now().toISOString()): Promise<ProfessorClaimWorkerResult> {
    const claim = await this.repository.get<StoredClaim>("development_work_item_claims", claimId);
    if (!claim) throw new Error("DEVELOPMENT_CLAIM_NOT_FOUND");
    if (claim.status === "completed" || claim.status === "failed" || claim.status === "blocked" || claim.status === "unknown") {
      return { claimId, status: claim.status as ProfessorClaimTerminalStatus, ...(text(claim.payload.runId) ? { runId: text(claim.payload.runId) } : {}), ...(text(claim.payload.receiptId) ? { receiptId: text(claim.payload.receiptId) } : {}) };
    }
    if (!claimLeaseActive(claim, at)) {
      claim.status = "expired";
      claim.payload = { ...claim.payload, status: "expired", expiredAt: at };
      claim.updatedAt = at;
      claim.revision = Number(claim.revision ?? 1) + 1;
      await this.repository.saveClaim(claim);
      return { claimId, status: "expired" };
    }
    const workItemRow = await this.repository.get("development_work_items", String(claim.payload.workItemId ?? ""));
    const subscriptionRow = await this.repository.get("professor_subscriptions", String(claim.payload.subscriptionId ?? ""));
    if (!workItemRow || !subscriptionRow) return this.finish(claim, "blocked", at, undefined, "PROFESSOR_CLAIM_TARGET_MISSING");
    const workItem = persistedDevelopmentWorkItem(workItemRow);
    const subscription = { id: subscriptionRow.id, ...(subscriptionRow.payload as Omit<ProfessorSubscription, "id">) } as ProfessorSubscription;
    const professorRows = await this.repository.list("professor_agents");
    const professorId = claimProfessorId(claim, subscription, professorRows);
    if (!professorId) return this.finish(claim, "blocked", at, undefined, "PROFESSOR_CLAIM_PROFESSOR_UNRESOLVED");

    let run = text(claim.payload.runId) ? await this.runtime.get(text(claim.payload.runId)!) : undefined;
    if (!run) {
      const input = this.options.buildInput?.({ claim, workItem, subscription, professorId, at }) ?? this.defaultInput(claim, workItem, subscription, professorId, at);
      run = await this.runtime.start(input);
      const receiptId = `claim-run:${claim.id}:${run.id}`;
      claim.status = "dispatched";
      claim.payload = { ...claim.payload, status: "dispatched", professorId, runId: run.id, dispatchReceiptId: receiptId, workerId: this.options.workerId ?? "professor-claim-worker" };
      claim.updatedAt = at;
      claim.revision = Number(claim.revision ?? 1) + 1;
      await this.repository.saveClaim(claim);
      await this.saveDelivery(claim, workItem, run, receiptId, at);
    }
    const terminal = await this.runtimeWorker.dispatch(run.id!);
    const classified = classifyRun(terminal);
    return this.finish(claim, classified.status, this.options.clock.now().toISOString(), terminal, classified.blockerId);
  }

  async recover(at = this.options.clock.now().toISOString()): Promise<ProfessorClaimWorkerResult[]> {
    const rows = await this.repository.list<StoredClaim>("development_work_item_claims", "status=? OR status=?", ["claimed", "dispatched"]);
    const results: ProfessorClaimWorkerResult[] = [];
    for (const row of rows) {
      if (!claimLeaseActive(row, at)) {
        results.push(await this.dispatchClaim(row.id, at));
        continue;
      }
      if (row.status === "dispatched" && text(row.payload.runId)) results.push(await this.dispatchClaim(row.id, at));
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

  private async finish(claim: StoredClaim, status: ProfessorClaimTerminalStatus, at: string, run?: ProfessorRun, blockerId?: string): Promise<ProfessorClaimWorkerResult> {
    const receiptId = run?.receiptId ?? `claim:${claim.id}:${status}:${this.options.uuid()}`;
    claim.status = status;
    claim.payload = { ...claim.payload, status, ...(run?.id ? { runId: run.id } : {}), receiptId, ...(blockerId ? { blockerId } : {}), finishedAt: at };
    claim.updatedAt = at;
    claim.revision = Number(claim.revision ?? 1) + 1;
    await this.repository.saveClaim(claim);
    if (run) await this.repository.saveProfessorRunEvent({ id: `claim-event:${claim.id}:${claim.revision}`, payload: { runId: run.id, claimId: claim.id, eventType: `claim.${status}`, receiptId, ...(blockerId ? { blockerId } : {}) }, createdAt: at });
    return { claimId: claim.id, runId: text(claim.payload.runId), status, receiptId, ...(blockerId ? { blockerId } : {}) };
  }

  private async saveDelivery(claim: StoredClaim, workItem: DevelopmentWorkItem, run: ProfessorRun, receiptId: string, at: string): Promise<void> {
    const save = (this.repository as unknown as { saveSubscriptionDelivery?: (value: PersistedEntity) => Promise<unknown> }).saveSubscriptionDelivery;
    if (typeof save !== "function") return;
    await save.call(this.repository, { id: receiptId, status: "dispatched", revision: 1, payload: { claimKey: claim.payload.idempotencyKey ?? claim.payload.claimKey, eventId: claim.payload.eventId ?? `work-item:${workItem.id}`, subscriptionId: claim.payload.subscriptionId, workItemId: workItem.id, runId: run.id, receiptId }, createdAt: at, updatedAt: at });
  }
}
