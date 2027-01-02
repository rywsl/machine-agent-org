import { digestBytes, randomUuid } from "./legacy/foundation";
import { authorizeDelegation, delegationCommand, sanitizeDelegationBody } from "./delegation-service";
import { withReviewTransaction } from "./human-lock-context";
import type { PersistedEntity, ProfessorDevelopmentRepository as Repository } from "./professor-development-store";

type Actor = Parameters<typeof authorizeDelegation>[1];
type Message = Record<string, unknown>;

/** A project message is a compatibility view over one immutable request body.
 * Earlier rows have their own body but no reliable call parent. */
async function messageBody(repo: Repository, payload: Message): Promise<Message> {
  if (!payload.delegationId || !payload.bodyRef) return JSON.parse(sanitizeDelegationBody(JSON.stringify(payload))) as Message;
  const record = (await repo.get("delegation_bodies", String(payload.bodyRef)))?.payload;
  if (!record || record.projectId !== payload.projectId || record.delegationId !== payload.delegationId ||
    typeof record.body !== "string" || digestBytes(new TextEncoder().encode(record.body)) !== payload.bodyDigest) {
    throw new Error("DELEGATION_BODY_INVALID");
  }
  return { ...payload, body: payload.structured ? JSON.parse(record.body) : record.body };
}

export async function listProfessorMessages(repo: Repository, actor: Actor, professorId: string, projectId?: string) {
  if (actor.role === "professor" && actor.principalId !== professorId) throw new Error("DELEGATION_FORBIDDEN");
  if (projectId) await authorizeDelegation(repo, actor, projectId, "delegation.get");
  else if (actor.scoped || actor.role !== "admin") throw new Error("DELEGATION_FORBIDDEN");
  const rows = await repo.list("professor_messages", "recipient_id=? OR sender_id=?", [professorId, professorId]);
  const allowed = new Set<string>();
  const visible: PersistedEntity[] = [];
  for (const row of rows) {
    if (projectId && row.payload.projectId !== projectId) continue;
    if (actor.role === "professor") {
      const direction = row.payload.senderId === professorId ? "delegation.outbox" : "delegation.inbox";
      if (!allowed.has(direction)) {
        await authorizeDelegation(repo, actor, projectId!, direction);
        allowed.add(direction);
      }
    }
    visible.push({ ...row, payload: await messageBody(repo, row.payload) });
  }
  return visible;
}

export async function deliverProfessorMessage(repo: Repository, actor: Actor, recipientId: string, body: unknown,
  options: { projectId?: string; idempotencyKey?: string; now: string }) {
  const senderId = actor.principalId;
  if (!senderId || !recipientId || senderId === recipientId) throw new Error("PROFESSOR_MESSAGE_PARTICIPANTS_INVALID");
  const { projectId, now } = options;
  const key = options.idempotencyKey?.trim();
  const messageId = "pmsg-" + randomUuid();
  const text = typeof body === "string" ? body : JSON.stringify(body);
  if (!text?.trim()) throw new Error("DELEGATION_BODY_REQUIRED");
  const deliver = async (tx: Repository) => {
    if (key) {
      const existing = (await tx.list("professor_messages", "sender_id=? AND recipient_id=?", [senderId, recipientId]))
        .find(row => row.payload.projectId === projectId && row.payload.idempotencyKey === key);
      if (existing) {
        if (projectId) {
          await authorizeDelegation(tx, actor, projectId, "delegation.create");
          await authorizeDelegation(tx, actor, projectId, "delegation.get");
        }
        return messageBody(tx, existing.payload);
      }
    }
    const message: Message = {
      messageId, senderId, recipientId, status: "delivered", deliveredAt: now,
      ...(key && { idempotencyKey: key }),
    };
    if (projectId) {
      const { delegation } = await delegationCommand(tx, { ...actor, professorMessageId: messageId }, "delegation.create", {
        projectId, recipientPrincipalId: recipientId, requestId: key ?? messageId, body: text,
      });
      Object.assign(message, { projectId, delegationId: delegation.delegationId, receiptId: delegation.receiptId,
        bodyRef: delegation.requestRef, bodyDigest: delegation.requestDigest, structured: typeof body !== "string" });
    } else {
      // In-process compatibility only. Without a project there is no safe
      // shared scope, so this message must never appear in project search.
      const original = sanitizeDelegationBody(text);
      Object.assign(message, { kind: "legacy_unlinked", body: typeof body === "string" ? original : JSON.parse(original) });
    }
    await tx.saveProfessorMessage({ id: messageId, status: "delivered", revision: 1, payload: message, createdAt: now, updatedAt: now });
    return projectId ? messageBody(tx, message) : message;
  };
  try { return await withReviewTransaction(repo, deliver); }
  catch (error) {
    if (!(error instanceof Error && error.message === "COMMAND_REVISION_CONFLICT" && key)) throw error;
    return withReviewTransaction(repo, deliver);
  }
}
