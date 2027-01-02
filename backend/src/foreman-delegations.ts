import { delegationCommand, finishDelegation, recordForemanReply, recordForemanRoot, sanitizeDelegationMetadata } from "./delegation-service";
import { foremanSkillCommand } from "./foreman-skill-catalog";
import { perfOperations } from "./performance-contract";
import { engineeringOperations } from "./performance-engineering-contract";
import { ProfessorDevelopmentRepository, type PersistedEntity } from "./professor-development-store";
import type { StateDatabase } from "./state-database";
import type { ForemanEnvelope } from "./models";
import type { ForemanPlan } from "./foreman-plans";
import { digestBytes } from "./legacy/foundation";
import { professorSupportCommand } from "./professor-support-tools";

type Dispatch = (id: string) => void | Promise<void>;
type Receive = (inboxId: string, projectId: string, body: string) => Promise<void>;
const receivers = new WeakMap<object, Receive>();
const inboundPrefix = "professor-delegation-";

// Only the host can allocate this inbox ID. Never accept a delegation ID from
// talk metadata, which can also be submitted by clients and webhook adapters.
export function inboundProfessorDelegation(inboxId: string) {
  return inboxId.startsWith(inboundPrefix) ? inboxId.slice(inboundPrefix.length) : undefined;
}

export function registerForemanDispatcher(repo: ProfessorDevelopmentRepository, receive: Receive) {
  const key = repo.stateDatabase();
  receivers.set(key, receive);
  return () => { if (receivers.get(key) === receive) receivers.delete(key); };
}

export async function dispatchForemanDelegation(repo: ProfessorDevelopmentRepository, delegationId: string) {
  const receive = receivers.get(repo.stateDatabase());
  if (!receive) throw new Error("FOREMAN_DISPATCH_UNAVAILABLE");
  const record = (await repo.get("delegations", delegationId))?.payload;
  if (!record || record.recipientPrincipalKind !== "foreman" || typeof record.projectId !== "string"
    || typeof record.requestRef !== "string") throw new Error("DELEGATION_NOT_FOUND");
  if (record.status !== "queued") return;
  const request = (await repo.get("delegation_bodies", record.requestRef))?.payload;
  if (request?.projectId !== record.projectId || request.delegationId !== delegationId || request.digest !== record.requestDigest
    || typeof request.body !== "string" || digestBytes(new TextEncoder().encode(request.body)) !== record.requestDigest)
    throw new Error("DELEGATION_BODY_NOT_FOUND");
  await receive(inboundPrefix + delegationId, record.projectId, request.body);
}

export type ForemanDelegationCommand = (op: string, args: Record<string, unknown>, requestId: string) => Promise<unknown>;

export async function foremanDelegationTurn(input: {
  repo: ProfessorDevelopmentRepository;
  envelope: ForemanEnvelope;
  claimToken: string;
  interactionId: string;
  metadata: Record<string, unknown>;
  conversationId?: string;
  projectId?: string;
  businessSystemId?: string;
  dispatch?: Dispatch;
  getPlan: (id: string) => ForemanPlan | undefined | Promise<ForemanPlan | undefined>;
  getMessage: (id: string) => ForemanEnvelope | undefined | Promise<ForemanEnvelope | undefined>;
  now: () => string;
}) {
  const { repo, envelope, metadata, conversationId, dispatch, now } = input;
  const foremanId = "foreman";
  const inbound = inboundProfessorDelegation(envelope.id);
  const consultation = inbound ? (await repo.get("delegations", inbound))?.payload : undefined;
  if (inbound && (!consultation || consultation.projectId !== input.projectId || consultation.recipientPrincipalKind !== "foreman"
    || !["queued", "running"].includes(String(consultation.status)))) throw new Error("DELEGATION_RUN_FENCED");
  const roots = new Map<string, string>();
  const loadedSkills = new Map<string, { projectId: string; skillId: string; versionId: string; digest: string; receiptId: string }>();
  const principalId = metadata.foreman_principal_id;
  const messages = repo.stateDatabase().query<{ id: string; body: string; metadata: string }>(
    "SELECT id,body,metadata FROM business_talk_messages WHERE id=?");
  async function root(projectId: string) {
    if (inbound) return inbound;
    if (typeof principalId !== "string") return;
    if (roots.has(projectId)) return roots.get(projectId);
    const sourceId = typeof metadata.foreman_plan_source === "string" ? metadata.foreman_plan_source : envelope.id;
    const plan = await input.getPlan(sourceId);
    if (sourceId !== envelope.id && (plan?.executionInboxId !== envelope.id
      || plan.version !== metadata.foreman_plan_version || plan.status !== "executing")) throw new Error("FOREMAN_PLAN_STALE");
    const source = sourceId === envelope.id ? envelope : await input.getMessage(sourceId);
    if (!source) throw new Error("FOREMAN_PLAN_SOURCE_UNAVAILABLE");
    const original = await messages.get(source.messageId);
    if (!original) throw new Error("FOREMAN_PLAN_SOURCE_UNAVAILABLE");
    const base = {
      projectId, taskId: envelope.id, foremanId, interactionId: input.interactionId,
      conversationId, businessSystemId: input.businessSystemId,
      planId: plan?.inboxId, planRevision: plan?.version, planBody: plan?.body,
    };
    let record = await recordForemanRoot(repo, {
      ...base, principalId, principalKind: String(metadata.foreman_principal_kind ?? "human"),
      originalBody: original.body, messageId: original.id,
    }, now());
    // Appending keeps the inbox ID and rewrites envelope.text. Follow only
    // the host-stamped predecessor links, never time or text comparisons.
    const pending: { id: string; body: string; principalId: string; principalKind: string }[] = [];
    const seen = new Set<string>();
    let pointer = metadata.foreman_last_append_id;
    while (typeof pointer === "string") {
      if (seen.has(pointer)) throw new Error("FOREMAN_APPEND_LINK_INVALID");
      seen.add(pointer);
      const message = await messages.get(pointer);
      if (!message) throw new Error("FOREMAN_APPEND_LINK_INVALID");
      const meta = JSON.parse(message.metadata) as Record<string, unknown>;
      if (meta.append_to_inbox_id !== envelope.id || meta.inbox_id !== envelope.id) throw new Error("FOREMAN_APPEND_LINK_INVALID");
      pending.push({ id: pointer, body: message.body, principalId: String(meta.foreman_principal_id ?? principalId),
        principalKind: String(meta.foreman_principal_kind ?? "human") });
      pointer = meta.foreman_last_append_id;
    }
    for (const item of pending.reverse()) {
      record = await recordForemanRoot(repo, {
        ...base, principalId: item.principalId, principalKind: item.principalKind, messageId: item.id,
        originalBody: item.body, appendMessageId: item.id, parentDelegationId: record.delegationId,
      }, now());
    }
    roots.set(projectId, record.delegationId);
    return record.delegationId;
  }
  if (input.projectId) await root(input.projectId);
  const command: ForemanDelegationCommand = async (op, args, requestId) => {
    const projectId = String(args.projectId);
    if (input.projectId && projectId !== input.projectId) throw new Error("FORBIDDEN_SCOPE");
    if (inbound && !op.startsWith("delegation.")) throw new Error("FOREMAN_MAILBOX_READ_ONLY");
    const delegationId = op === "delegation.create" || op === "delegation.followup" || op === "foreman.skills.load"
      ? await root(projectId) : inbound ?? roots.get(projectId);
    const actor = {
      role: "foreman", principalId: foremanId, principalKind: "agent", scoped: true, projects: [projectId],
      foremanInboxId: envelope.id, foremanConversationId: conversationId, foremanClaimToken: input.claimToken,
      runId: envelope.id, delegationId, projectId,
    };
    if (op.startsWith("foreman.skills.")) {
      const result = await foremanSkillCommand(repo, actor, op, { ...args, requestId });
      if ("receiptId" in result && typeof result.receiptId === "string") {
        const { skillId, versionId, digest, receiptId } = result;
        loadedSkills.set(receiptId, { projectId, skillId, versionId, digest, receiptId });
      }
      return result;
    }
    if (Object.hasOwn(perfOperations, op)) {
      if (JSON.stringify(sanitizeDelegationMetadata(args)) !== JSON.stringify(args)) throw new Error("PERF_REQUEST_INVALID");
      const { performanceCommand } = await import("./performance-service");
      return sanitizeDelegationMetadata(await performanceCommand(repo, actor, op, args, {
        dispatch: id => dispatch?.(id),
      }));
    }
    if (op === "creative.advisory" || op === "creative_advisory") {
      return professorSupportCommand(repo, actor as Parameters<typeof professorSupportCommand>[1], "creative_advisory", { ...args, requestId });
    }
    if (Object.hasOwn(engineeringOperations, op)) {
      const { engineeringCommand } = await import("./performance-engineering");
      return sanitizeDelegationMetadata(await engineeringCommand(repo, actor, op, args));
    }
    return delegationCommand(repo, actor, op, { ...args, requestId }, { dispatch });
  };
  const targets = () => inbound ? [inbound] : [...roots.values()];
  async function settle(tx: ProfessorDevelopmentRepository, body: string, at: string) {
    for (const id of targets()) {
      const current = (await tx.get("delegations", id))?.payload;
      if (!current || current.recipientPrincipalKind !== "foreman" || current.recipientPrincipalId !== foremanId
        || current.status === "cancelled") throw new Error("DELEGATION_RUN_FENCED");
      if (current.latestReplyId) continue;
      await finishDelegation(tx, id, {
        originalBody: body, runId: envelope.id, generation: Number(current.generation),
        context: [{ kind: "foreman", inboxId: envelope.id, interactionId: input.interactionId, conversationId,
          skills: [...loadedSkills.values()].filter(item => item.projectId === current.projectId) }],
      }, at);
    }
  }
  return {
    command,
    consultation: consultation && { delegationId: inbound, senderPrincipalId: consultation.senderPrincipalId, projectId: input.projectId },
    settle,
    // Bun SQLite cannot suspend a transaction. Stage the immutable first reply,
    // then recheck the exact delegation revision under finishForemanTurn's writer lock.
    prepareSync: async (body: string) => {
      if (!targets().length) return;
      const db = repo.stateDatabase() as StateDatabase;
      const writes: (() => void)[] = [];
      class Batch extends ProfessorDevelopmentRepository {
        override async save(table: string, entity: PersistedEntity, extra: Record<string, unknown> = {}) {
          writes.push(() => { repo.saveImmediate(table, entity, extra); });
          return entity;
        }
      }
      const query = db.query<{ revision: number }>("SELECT revision FROM delegations WHERE id=?");
      const versions = targets().map(id => ({ id, revision: query.get(id)?.revision }));
      await settle(new Batch(db), body, now());
      return () => {
        if (versions.some(item => query.get(item.id)?.revision !== item.revision)) throw new Error("DELEGATION_RUN_FENCED");
        for (const write of writes) write();
      };
    },
    failed: async (reason: string) => {
      for (const id of targets()) await recordForemanReply(repo, id, foremanId, reason, now(), "failed");
    },
  };
}
