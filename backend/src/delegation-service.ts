import { canonicalBytes, digestBytes, randomUuid } from "./legacy/foundation";
import { withReviewTransaction } from "./human-lock-context";
import { professorToolPermission } from "./professor-catalog";
import type { ProfessorDevelopmentRepository as Repo } from "./professor-development-store";
import type { ProfessorRun, ProfessorRunInput, ProfessorRuntime, ProfessorRuntimeWorker } from "./professor-runtime";
import { professorCan, type ProfessorGrant } from "./professor-domain";

type Data = Record<string, unknown>;
type Dependency = { delegationId: string; replyId?: string; artifactId?: string; relation: string };
export type DelegationInput = {
  projectId: string; senderPrincipalId: string; senderPrincipalKind: string; recipientPrincipalId: string;
  recipientPrincipalKind: string; requestId: string; body: string; rootTaskId?: string; workItemId?: string;
  businessSystemId?: string; parentDelegationId?: string; dependencies?: Dependency[]; context?: Data[];
  senderRunId?: string; recipientRunId?: string; status?: string;
};
export type Delegation = Omit<DelegationInput, "body" | "context" | "dependencies"> & {
  delegationId: string; rootDelegationId: string; rootTaskId: string; status: string; requestDigest: string;
  requestRef: string; receiptId: string; generation: number; revision: number; createdAt: string; updatedAt: string;
  latestReplyId?: string; completedAt?: string; dependencyStale?: boolean; commandDigest: string; requestReceiptId?: string;
};
type Result = {
  originalBody: string; structuredResult?: unknown; evidence?: Data[]; context?: Data[]; status?: string;
  runId?: string; runSnapshotDigest?: string; artifactRefs?: string[]; supersedesReplyId?: string;
  generation?: number; sourceReceiptId?: string;
};
type Actor = {
  role: string; principalId: string; principalKind?: string; professorId?: string; projectId?: string;
  projects?: readonly string[]; scoped?: boolean; runId?: string; delegationId?: string; generation?: number;
  leaseToken?: string; foremanInboxId?: string; foremanClaimToken?: string; foremanConversationId?: string;
  professorMessageId?: string;
};
const digest = (value: unknown) => digestBytes(canonicalBytes(JSON.parse(JSON.stringify(value))));
const hash = (body: string) => digestBytes(new TextEncoder().encode(body));
const id = (kind: string) => kind + "-" + randomUuid();
const denied = (): never => { throw new Error("DELEGATION_FORBIDDEN"); };
const missing = (): never => { throw new Error("DELEGATION_NOT_FOUND"); };
const conflict = (): never => { throw new Error("DELEGATION_REQUEST_CONFLICT"); };
const relations = new Set(["depends_on","research_basis","architecture_basis","product_requirement","implementation_basis",
  "review_basis","verification_basis","experiment_basis","followup","rework","supersedes","derived_from"]);
const internal = /^(?:hiddenReasoning|chainOfThought|reasoningContent|systemPrompt|privateInstructions|credentials?|privat[e_]+key|cookies?|authorization|(?:access|refresh|lease|api)?[_-]?token|password|api[_-]?key|secret|vault(?:Ref|Reference)?)$/i;
function cleanText(text: string) {
  return text.replace(/-----BEGIN [^-\r\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\r\n]*PRIVATE KEY-----|$)/gi, "[redacted]")
    .replace(/\b(?:vault:\/\/|vault:|Bearer\s+|gh[pousr]_|glpat-|sk-(?=[\w-]{12}))[\w.+:/=~@%-]+/gi, "[redacted]")
    .replace(/(https?:\/\/)[^/\s@]+@/gi, "$1[redacted]@")
    .replace(/((?:cookie|set-cookie|authorization)\s*:\s*)[^\r\n]+/gi, "$1[redacted]")
    .replace(/((?:password|credential|secret|api[_-]?key|token|cookie|private[_-]?key|vaultRef)["']?\s*[:=]\s*["']?)[^"'\s,;&}]+/gi, "$1[redacted]");
}
function safe(value: unknown): unknown {
  if (typeof value === "string") return cleanText(value);
  if (Array.isArray(value)) return value.map(safe);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key,v]) => [key, internal.test(key) ? "[redacted]" : safe(v)]));
}
export function sanitizeDelegationBody(text: string) {
  // Preserve formatting, including CRLF and surrounding whitespace. Sensitive
  // JSON fields are removed even if they contain whitespace or nested objects.
  if (/^\s*[\[{]/.test(text)) {
    try {
      const value = JSON.parse(text);
      const sanitized = JSON.stringify(safe(value));
      if (sanitized !== JSON.stringify(value)) return sanitized;
      return text;
    } catch { /* markdown or plain text */ }
  }
  return cleanText(text);
}
function required(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > 512 || value !== cleanText(value))
    throw new Error("DELEGATION_FIELD_INVALID");
  return value;
}
async function put(repo: Repo, table: string, key: string, payload: Data, at: string) {
  const extra = table === "delegations" ? { sender_id: payload.senderPrincipalId, recipient_id: payload.recipientPrincipalId,
    request_id: payload.requestId } : { delegation_id: payload.delegationId,
    ...(table === "delegation_relations" ? { upstream_id: payload.upstreamDelegationId } : {}) };
  await repo.save(table, { id: key, status: String(payload.status ?? "active"), revision: Number(payload.revision ?? 1),
    createdAt: String(payload.createdAt ?? at), updatedAt: at, payload }, { project_id: payload.projectId, ...extra });
}
async function load(repo: Repo, key: string, projectId?: string) {
  const value = (await repo.get("delegations", key))?.payload as Delegation | undefined;
  if (!value || (projectId !== undefined && value.projectId !== projectId)) return missing();
  return value;
}
async function bodyRef(repo: Repo, d: Delegation, ref: string, body: string, at: string) {
  await put(repo, "delegation_bodies", ref, { projectId: d.projectId, delegationId: d.delegationId, body, digest: hash(body) }, at);
}
async function event(repo: Repo, d: Delegation, kind: string, at: string, detail: Data = {}) {
  const record = { ...detail, kind, receiptId: d.receiptId, projectId: d.projectId, delegationId: d.delegationId,
    senderPrincipalId: d.senderPrincipalId, recipientPrincipalId: d.recipientPrincipalId, requestId: d.requestId,
    requestDigest: d.requestDigest, runId: d.recipientRunId, generation: d.generation, revision: d.revision,
    status: d.status, createdAt: at };
  await put(repo, "delegation_receipts", d.receiptId, { ...record, digest: digest(record) }, at);
  await put(repo, "delegations", d.delegationId, d, at);
}
async function refs(repo: Repo, d: Delegation, items: Data[], at: string, replyId?: string, evidence = false) {
  const keys: string[] = [];
  for (const item of items) {
    const refId = id(evidence ? "devidence" : "dcontext");
    const payload = { ...safe(item) as Data, refId, projectId: d.projectId, delegationId: d.delegationId,
      replyId, createdAt: at };
    await put(repo, evidence ? "delegation_evidence_refs" : "delegation_context_snapshots", refId,
      { ...payload, refDigest: digest(payload) }, at);
    keys.push(refId);
  }
  return keys;
}

/** Internal writer. Every caller owns a withReviewTransaction transaction.
 * Edges can only point from a newly allocated node to pre-existing nodes. */
export async function createDelegation(repo: Repo, input: DelegationInput, at: string): Promise<Delegation> {
  const { body, dependencies = [], context = [], ...meta } = input;
  const { projectId, senderPrincipalId, requestId, parentDelegationId } = meta;
  for (const key of [projectId, senderPrincipalId, requestId, meta.recipientPrincipalId]) required(key);
  const commandDigest = digest(input);
  const previous = (await repo.list("delegations","project_id=? AND sender_id=? AND request_id=?",
    [projectId, senderPrincipalId, requestId]))[0]?.payload as Delegation | undefined;
  if (previous) return previous.commandDigest === commandDigest ? previous : conflict();
  if (!Array.isArray(dependencies) || dependencies.length > 128 || typeof body !== "string") throw new Error("DELEGATION_INPUT_INVALID");
  const parent = parentDelegationId ? await load(repo, parentDelegationId, projectId) : undefined;
  const delegationId = id("delegation");
  const text = sanitizeDelegationBody(body);
  const d: Delegation = { ...meta, delegationId, requestRef: id("dbody"), requestDigest: hash(text), commandDigest,
    rootTaskId: parent?.rootTaskId ?? meta.rootTaskId ?? meta.workItemId ?? delegationId,
    rootDelegationId: parent?.rootDelegationId ?? delegationId, businessSystemId: parent?.businessSystemId ?? meta.businessSystemId,
    status: meta.status ?? "queued", receiptId: id("dreceipt"), generation: 1, revision: 1, createdAt: at, updatedAt: at };
  d.requestReceiptId = d.receiptId;
  const links = new Set<string>();
  async function edge(source: Dependency, upstream: Delegation) {
    const { delegationId: upstreamDelegationId, replyId, relation, artifactId } = source;
    const key = JSON.stringify([upstreamDelegationId,replyId,relation,artifactId]);
    if (links.has(key)) return;
    links.add(key);
    if (replyId) {
      const reply = (await repo.get("delegation_replies", required(replyId)))?.payload;
      if (!reply || reply.projectId !== projectId || reply.delegationId !== upstreamDelegationId ||
          artifactId && !(Array.isArray(reply.artifactRefs) && reply.artifactRefs.includes(artifactId))) missing();
      if (relation !== "followup" && relation !== "supersedes" && replyId !== upstream.latestReplyId) d.dependencyStale = true;
    } else if (artifactId || relation === "followup" || relation === "supersedes") throw new Error("DELEGATION_REPLY_REQUIRED");
    if (upstream.dependencyStale && relation !== "followup" && relation !== "supersedes") d.dependencyStale = true;
    const relationId = id("dlink");
    await put(repo, "delegation_relations", relationId, { projectId, delegationId, relationId, relation,
      upstreamDelegationId, replyId, artifactId, revision: upstream.revision, createdAt: at }, at);
  }
  if (parent) await edge({ delegationId: parent.delegationId, relation: "parent" }, parent);
  for (const dep of dependencies) {
    if (!dep || !relations.has(dep.relation)) throw new Error("DELEGATION_RELATION_INVALID");
    await edge(dep, await load(repo, required(dep.delegationId), projectId));
  }
  await bodyRef(repo, d, d.requestRef, text, at);
  await refs(repo,d,context,at);
  await event(repo,d,"request",at);
  return d;
}

function advance(d: Delegation, at: string, change: Partial<Delegation>): Delegation {
  return { ...d, ...change, revision: d.revision + 1, updatedAt: at, receiptId: id("dreceipt") };
}
async function invalidate(repo: Repo, source: Delegation, prior: string, at: string) {
  const visited = new Set([source.delegationId]);
  const pending = [source.delegationId];
  for (const key of pending) {
    const links = await repo.list("delegation_relations", "project_id=? AND upstream_id=?", [source.projectId,key]);
    for (const {payload: link} of links) {
      if (["followup","supersedes"].includes(String(link.relation)) ||
          key === source.delegationId && link.replyId !== prior) continue;
      const child = String(link.delegationId);
      if (visited.has(child)) continue;
      visited.add(child);
      pending.push(child);
      const downstream = await load(repo,child,source.projectId);
      const next = advance(downstream,at,{ dependencyStale:true });
      await event(repo,next,"dependency_stale",at,{ upstreamDelegationId:source.delegationId,
        replyId:prior, replacementReplyId:source.latestReplyId });
    }
  }
}
export async function assertFreshDelegation(repo: Repo, projectId: string, delegationId: string) {
  const d = await load(repo,delegationId,projectId);
  if (d.dependencyStale) throw new Error("DELEGATION_DEPENDENCY_STALE");
  return d;
}
export async function finishDelegation(repo: Repo, delegationId: string, result: Result, at: string) {
  const d = await load(repo,delegationId);
  const previous = d.latestReplyId ? (await repo.get("delegation_replies",d.latestReplyId))?.payload : undefined;
  const text = sanitizeDelegationBody(result.originalBody);
  const structured = result.structuredResult === undefined ? undefined : JSON.stringify(safe(result.structuredResult));
  if (result.supersedesReplyId && result.supersedesReplyId !== d.latestReplyId) conflict();
  if (result.generation !== undefined && result.generation !== d.generation) conflict();
  if (d.status === "cancelled") conflict();
  const replyId = id("dreply");
  const status = result.status ?? "completed";
  const next = advance(d,at,{ latestReplyId:replyId, status, completedAt:at });
  const originalBodyRef = id("dbody");
  await bodyRef(repo,next,originalBodyRef,text,at);
  const structuredResultRef = structured === undefined ? undefined : id("dresult");
  if (structuredResultRef && structured !== undefined) await bodyRef(repo,next,structuredResultRef,structured,at);
  const context = await refs(repo,next,result.context ?? [],at,replyId);
  const evidence = await refs(repo,next,result.evidence ?? [],at,replyId,true);
  const reply = { projectId:d.projectId, delegationId, replyId, originalBodyRef, originalBodyDigest:hash(text),
    structuredResultRef, structuredResultDigest: structured === undefined ? undefined : hash(structured),
    artifactRefs: safe(result.artifactRefs ?? []) as string[], evidenceRefs:evidence, contextSnapshotRef:context[0],
    senderPrincipalId:d.recipientPrincipalId, recipientPrincipalId:d.senderPrincipalId,
    runId:result.runId ?? d.recipientRunId, runSnapshotDigest:result.runSnapshotDigest, status,
    supersedesReplyId:d.latestReplyId, revision:Number(previous?.revision ?? 0) + 1, createdAt:at, receiptId:next.receiptId };
  await put(repo,"delegation_replies",replyId,reply,at);
  await event(repo,next,"reply",at,{replyId, originalBodyDigest:reply.originalBodyDigest,
    sourceReceiptId:result.sourceReceiptId, runSnapshotDigest:result.runSnapshotDigest});
  if (d.latestReplyId) await invalidate(repo,next,d.latestReplyId,at);
  return reply;
}

export async function recordForemanRoot(repo: Repo, input: {
  projectId:string; taskId:string; principalId:string; foremanId:string; originalBody:string; conversationId?:string;
  businessSystemId?:string; planId?:string; planRevision?:number|string; planBody?:string;
  principalKind?:string; messageId?:string; parentDelegationId?:string; appendMessageId?:string; interactionId?:string;
}, at:string) {
  const { projectId,taskId,principalId,principalKind,foremanId,originalBody,businessSystemId,parentDelegationId,...context } = input;
  const requestId = input.appendMessageId ? "foreman-append:" + input.appendMessageId : "foreman:" + taskId;
  return withReviewTransaction(repo, async tx => {
    // An approved plan can resume the same host inbox. Its original request
    // and previously recorded execution context remain immutable on recovery.
    const prior = (await tx.list("delegations","project_id=? AND sender_id=? AND request_id=?",
      [projectId,principalId,requestId]))[0]?.payload as Delegation | undefined;
    if (prior) {
      if (prior.recipientRunId !== taskId || prior.recipientPrincipalId !== foremanId
        || prior.requestDigest !== hash(sanitizeDelegationBody(originalBody))) conflict();
      return prior;
    }
    const source = input.planId && input.planId !== taskId && !parentDelegationId
      ? (await tx.list("delegations","project_id=? AND sender_id=? AND request_id=?",
        [projectId,principalId,"foreman:" + input.planId]))[0]?.id : undefined;
    return createDelegation(tx, {
      projectId,senderPrincipalId:principalId,senderPrincipalKind:principalKind ?? "human",recipientPrincipalId:foremanId,
      recipientPrincipalKind:"foreman",recipientRunId:taskId,requestId,rootTaskId:taskId,
      parentDelegationId:parentDelegationId ?? source,
      businessSystemId,body:originalBody,status:"running",context:[{kind:"foreman",inboxId:taskId,...context}],
    },at);
  });
}
export async function recordForemanReply(repo: Repo,key:string,foremanId:string,body:string,at:string,status:string) {
  return withReviewTransaction(repo,async tx => {
    const d = await load(tx,key);
    if (d.recipientPrincipalKind !== "foreman" || d.recipientPrincipalId !== foremanId) return denied();
    if (!d.latestReplyId) await finishDelegation(tx,key,{originalBody:body,status},at);
  });
}
export function recordActionDelegation(repo: Repo, action: Data, at:string) {
  return createDelegation(repo,{
    projectId:required(action.projectId),senderPrincipalId:required(action.requestedByPrincipalId),senderPrincipalKind:"human",
    recipientPrincipalId:required(action.targetId),recipientPrincipalKind:action.targetKind === "expert_group" ? "expert_group" : "professor",
    body:String(action.reason ?? action.action), status:"in_progress", requestId:"human-lock:"+required(action.receiptId),
    rootTaskId:String(action.subjectId),context:[{kind:"human_lock",action:action.action,actionRequestId:action.actionRequestId,
      subjectId:action.subjectId,subjectRevision:action.subjectRevision,reviewCycleId:action.reviewCycleId,
      lockId:action.lockId,receiptId:action.receiptId,snapshotDigest:action.snapshotDigest}],
  },at);
}
export async function recordActionResult(repo: Repo,action:Data,body:string,evidence:string[],at:string) {
  const d = await load(repo,required(action.delegationId),required(action.projectId));
  if (d.recipientPrincipalId !== action.targetId) return denied();
  return finishDelegation(repo,d.delegationId,{originalBody:body,
    evidence:evidence.map(reference=>({kind:"human_lock_result",reference})),
    context:[{kind:"action",actionRequestId:action.actionRequestId,reviewCycleId:action.reviewCycleId,
      claimedByPrincipalId:action.claimedByPrincipalId}]},at);
}
function runContext(run: ProfessorRun): Data {
  const {snapshotDigest,skillDigests,skillVersionIds,codeRevisions,workItemId,workItemRevision,environmentRevision,claimId,
    humanLockSnapshotDigest,toolBindingIds,permissionDigest} = run.snapshot;
  return {kind:"professor_run",runId:run.id,parentRunId:run.parentRunId,generation:run.generation,taskId:run.taskId,
    snapshotDigest,skillDigests,skillVersionIds,codeRevisions,workItemId,workItemRevision,environmentRevision,
    claimId,humanLockSnapshotDigest,toolBindingIds,permissionDigest,runReceiptId:run.receiptId,status:run.status,error:run.error};
}
export async function recordRunDelegation(repo: Repo,run:ProfessorRun,input:ProfessorRunInput,at:string) {
  if (!run.projectId) return {};
  let d: Delegation;
  if (input.delegationId) {
    const current = await load(repo,input.delegationId,run.projectId);
    if (current.recipientPrincipalId !== run.professorId || current.requestDigest !== hash(sanitizeDelegationBody(run.task ?? ""))) conflict();
    if (current.recipientRunId) {
      const parent = run.parentRunId && await repo.get("professor_runs",run.parentRunId);
      if (!parent || parent.payload.escalatedRunId !== run.id || current.recipientRunId !== run.parentRunId) conflict();
    } else if (current.status !== "queued") conflict();
    d = advance(current,at,{recipientRunId:run.id,status:run.status,generation:run.generation});
    await event(repo,d,"claimed",at,{runSnapshotDigest:run.snapshot.snapshotDigest});
  } else {
    d = await createDelegation(repo,{projectId:run.projectId,requestId:input.requestId ?? "run:"+run.id,
      senderPrincipalId:input.senderPrincipalId ?? (input.executionSource === "foreman" ? "foreman" : "mao.host"),
      senderPrincipalKind:input.senderPrincipalKind ?? (input.executionSource === "foreman" ? "foreman" : "host"),
      recipientPrincipalId:run.professorId,recipientPrincipalKind:"professor",senderRunId:input.senderRunId,recipientRunId:run.id,
      rootTaskId:input.rootTaskId ?? input.taskId,workItemId:run.snapshot.workItemId,businessSystemId:input.businessSystemId,
      parentDelegationId:input.parentDelegationId,dependencies:input.dependencies,body:run.task ?? "",status:run.status},at);
  }
  await refs(repo,d,[runContext(run)],at);
  return {delegationId:d.delegationId,senderPrincipalId:d.senderPrincipalId,senderPrincipalKind:d.senderPrincipalKind};
}
export async function recordRunProgress(repo:Repo,run:ProfessorRun,at:string,originalBody?:string) {
  const d = await load(repo,run.delegationId!,run.projectId);
  if (d.recipientRunId !== run.id || run.generation < d.generation) throw new Error("DELEGATION_RUN_FENCED");
  if (run.status === "completed" || run.status === "failed") {
    const output = run.output as Data | undefined;
    const evidence:Data[] = [];
    for (const name of ["sources","evidence","tests","experiments","artifacts","receipts"]) {
      const values = output?.[name];
      if (Array.isArray(values)) for (const value of values) evidence.push({kind:name,value});
    }
    const outcome = output?.kind ?? output?.status;
    const status = run.status === "completed" && typeof outcome === "string" &&
      ["blocked","unknown","unknown_effect","failed","needs_reconcile","needs_clarification"].includes(outcome)
      ? outcome : run.status;
    await finishDelegation(repo,d.delegationId,{
      originalBody:originalBody ?? (typeof run.output === "string" ? run.output : JSON.stringify(run.output) ?? ""),
      structuredResult:run.output,artifactRefs:run.artifacts,evidence,context:[runContext(run)],
      runId:run.id,generation:run.generation,runSnapshotDigest:run.snapshot.snapshotDigest,sourceReceiptId:run.receiptId,status,
    },at);
  } else {
    const next = advance(d,at,{status:run.status,generation:run.generation,completedAt:run.terminalAt});
    await event(repo,next,run.status,at,{sourceReceiptId:run.receiptId,runSnapshotDigest:run.snapshot.snapshotDigest});
  }
}

export { safe as sanitizeDelegationMetadata };

async function authorizeProfessor(repo:Repo, professorId:string,projectId:string, op?:string) {
  const agent = await repo.get("professor_agents",professorId);
  const grants = await repo.list("professor_grants","professor_id=?",[professorId]);
  const grant = grants.sort((a,b)=>Number(b.revision)-Number(a.revision))[0]?.payload;
  const write = op === "delegation.create" || op === "delegation.followup";
  if (agent?.status !== "active" || agent.payload.status !== "active" ||
      (agent.payload.scope === "project" && agent.payload.projectId !== projectId) ||
      !grant || grant.professorId !== professorId || grant.enabled === false || grant.revokedAt ||
      (grant.expiresAt && !(Date.parse(String(grant.expiresAt)) > repo.now().getTime())) ||
      !professorCan(grant as ProfessorGrant,write ? "professor.message" : "project.read",{projectId})) return denied();
  if (op) {
    const tool = op === "delegation.stale" ? "delegation.history" : op;
    const binding = (await repo.list("professor_tool_bindings","professor_id=? AND tool_id=?",[professorId,tool]))[0];
    if (binding?.status !== "active" || binding.payload.enabled !== true || binding.payload.professorId !== professorId ||
        binding.payload.toolId !== tool || !professorToolPermission(tool) || binding.payload.permission !== professorToolPermission(tool)) denied();
  }
  return grant;
}
async function authorized(repo:Repo,actor:Actor,projectId:string,op:string) {
  if (!actor.principalId || actor.projectId && actor.projectId !== projectId ||
      actor.scoped && !actor.projects?.some(key=>key === projectId || key === "*")) return denied();
  if (actor.role === "professor") {
    if (actor.professorId !== actor.principalId) return denied();
    await authorizeProfessor(repo,actor.principalId,projectId,op);
    if (actor.runId) {
      const run = await repo.get("professor_runs",actor.runId);
      const claim = (await repo.get("professor_run_claims",actor.runId+":"+actor.generation))?.payload;
      if (run?.status !== "running" || run.payload.projectId !== projectId || run.payload.professorId !== actor.principalId ||
        run.payload.generation !== actor.generation || !actor.leaseToken || claim?.leaseToken !== actor.leaseToken ||
        claim.runId !== actor.runId || claim.generation !== actor.generation ||
        claim.status !== "running" || !(Date.parse(String(claim.leaseUntil)) > repo.now().getTime())) throw new Error("DELEGATION_RUN_FENCED");
      return required(run.payload.delegationId);
    }
  } else if (actor.role === "foreman") {
    if (actor.foremanClaimToken && !await repo.stateDatabase().query(
      "SELECT id FROM foreman_outbox WHERE id=? AND status='claimed' AND claim_token=?"
    ).get(actor.foremanInboxId,actor.foremanClaimToken)) throw new Error("DELEGATION_RUN_FENCED");
    return actor.delegationId;
  } else if (actor.role !== "admin" && !(["viewer","user"].includes(actor.role) && actor.principalKind === "human" &&
    actor.scoped && !["delegation.create","delegation.followup","delegation.cancel","delegation.dispatch"].includes(op))) denied();
}

type Hooks = {
  dispatch?: (id:string)=>void|Promise<void>;
  cancel?: (id:string,generation:number,onCancelled:(repo:Repo)=>Promise<void>)=>void|Promise<void>;
};
async function submit(repo:Repo,actor:Actor,projectId:string,op:string,args:Data,at:string) {
  const parentDelegationId = await authorized(repo,actor,projectId,op);
  if (["senderId","senderPrincipalId","senderPrincipalKind","parentDelegationId","recipientId","runId","leaseToken","rootDelegationId"]
    .some(field=>Object.hasOwn(args,field))) return denied();
  const requestId = required(args.requestId);
  const followup = op === "delegation.followup";
  const source = followup ? await load(repo,required(args.delegationId),projectId) : undefined;
  const target = source?.recipientPrincipalId ?? required(args.recipientPrincipalId);
  if (target !== "foreman") await authorizeProfessor(repo,target,projectId);
  const body = followup ? args.question : args.body;
  if (typeof body !== "string" || !body.trim()) throw new Error("DELEGATION_BODY_REQUIRED");
  const workItemId = args.workItemId === undefined ? undefined : required(args.workItemId);
  if (workItemId && (await repo.get("development_work_items",workItemId))?.payload.projectId !== projectId) missing();
  const dependencies: Dependency[] = source ?
    [{delegationId:source.delegationId,replyId:required(args.replyId),relation:"followup"}] :
    (args.dependencies ?? []) as Dependency[];
  // A host-established call edge is distinct from a caller's result references.
  if (!Array.isArray(dependencies) || dependencies.some(dep => !dep || ["parent","supersedes"].includes(dep.relation))) return denied();
  const d = await createDelegation(repo,{
    projectId, senderPrincipalId:actor.principalId,senderPrincipalKind:actor.role === "admin" ? actor.principalKind ?? "human" : actor.role,
    recipientPrincipalId:target,recipientPrincipalKind:target === "foreman" ? "foreman" : "professor",
    body,requestId,parentDelegationId,senderRunId:actor.runId,dependencies,workItemId,rootTaskId:source?.rootTaskId,
    context:actor.foremanInboxId ? [{kind:"foreman",inboxId:actor.foremanInboxId,conversationId:actor.foremanConversationId}] :
      actor.professorMessageId ? [{kind:"professor_message",messageId:actor.professorMessageId}] : [],
  },at);
  return {delegation:d,receiptId:d.requestReceiptId ?? d.receiptId};
}
export async function delegationCommand(repo:Repo,actor:Actor,op:string,args:Data,hooks:Hooks={}):Promise<any> {
  const projectId = required(args.projectId);
  const at = repo.now().toISOString();
  if (op === "delegation.create" || op === "delegation.followup") {
    let result;
    try { result = await withReviewTransaction(repo,tx=>submit(tx,actor,projectId,op,args,at)); }
    catch (error) {
      if (!(error instanceof Error && error.message === "COMMAND_REVISION_CONFLICT")) throw error;
      result = await withReviewTransaction(repo,tx=>submit(tx,actor,projectId,op,args,at));
    }
    if (hooks.dispatch && result.delegation.status === "queued" && !result.delegation.recipientRunId)
      await hooks.dispatch(result.delegation.delegationId);
    return result;
  }
  if (op === "delegation.cancel" || op === "delegation.dispatch") {
    const command = required(args.requestId);
    const key = required(args.delegationId);
    const commandKey = "dcommand-" + digest([projectId,actor.principalId,op,command]);
    const saveCommand = async (tx:Repo) => {
      const d = await load(tx,key,projectId);
      const record = {projectId,delegationId:key,receiptId:commandKey,kind:op,requestId:command,
        principalId:actor.principalId,generation:args.generation,status:d.status,revision:d.revision,
        sourceReceiptId:d.receiptId,createdAt:at};
      await put(tx,"delegation_receipts",commandKey,{...record,digest:digest(record)},at);
    };
    const {d,replay} = await withReviewTransaction(repo,async tx=>{
      await authorized(tx,actor,projectId,op);
      const current = await load(tx,key,projectId);
      if (current.senderPrincipalId !== actor.principalId && actor.role !== "admin") denied();
      const prior = (await tx.get("delegation_receipts",commandKey))?.payload;
      if (prior) {
        if (prior.projectId !== projectId || prior.delegationId !== key || prior.generation !== args.generation ||
          prior.principalId !== actor.principalId || prior.requestId !== command || prior.kind !== op) conflict();
        return {d:current,replay:true};
      }
      if (current.generation !== args.generation) throw new Error("DELEGATION_GENERATION_CONFLICT");
      if (op === "delegation.cancel" && current.status === "queued" && !current.recipientRunId) {
        const next = advance(current,at,{status:"cancelled",completedAt:at});
        await event(tx,next,"cancelled",at,{commandRequestId:command});
        await saveCommand(tx);
        return {d:next,replay:false};
      }
      if (op === "delegation.dispatch" || !current.recipientRunId || !["running","queued","paused"].includes(current.status))
        await saveCommand(tx);
      return {d:current,replay:false};
    });
    if (op === "delegation.dispatch" && !d.recipientRunId && d.status === "queued") {
      if (!hooks.dispatch) throw new Error("DELEGATION_WORKER_UNAVAILABLE");
      await hooks.dispatch(d.delegationId);
    }
    if (!replay && op === "delegation.cancel" && d.recipientRunId && ["queued","running","paused"].includes(d.status)) {
      if (!hooks.cancel) throw new Error("DELEGATION_WORKER_UNAVAILABLE");
      await hooks.cancel(d.recipientRunId,d.generation,saveCommand);
    }
    const delegation = await load(repo,d.delegationId,projectId);
    return {delegation,receiptId:commandKey};
  }
  await authorized(repo,actor,projectId,op);
  const {readDelegation} = await import("./delegation-query");
  return readDelegation(repo,actor,projectId,op,args);
}

export async function dispatchDelegation(repo:Repo,key:string,runtime:ProfessorRuntime,worker:ProfessorRuntimeWorker) {
  const d = await load(repo,key);
  if (d.status !== "queued" || d.recipientRunId) return;
  if (d.recipientPrincipalKind === "foreman") {
    const {dispatchForemanDelegation} = await import("./foreman-delegations");
    return dispatchForemanDelegation(repo,key);
  }
  if (d.recipientPrincipalKind !== "professor") return denied();
  const professorId = d.recipientPrincipalId;
  const grant = await authorizeProfessor(repo,professorId,d.projectId);
  const body = (await repo.get("delegation_bodies",d.requestRef))?.payload;
  if (body?.delegationId !== key || body.projectId !== d.projectId || typeof body.body !== "string" ||
      hash(body.body) !== d.requestDigest) throw new Error("DELEGATION_BODY_INVALID");
  const skills = await repo.list("professor_skill_bindings","professor_id=? AND status=?",[professorId,"active"]);
  const versions = [];
  for (const {payload:b} of skills) {
    if (b.enabled === false || b.hiddenByProfessor) continue;
    const version = (await repo.list("professor_skill_versions","skill_id=? AND version=?",[b.skillId,b.pinnedVersion]))[0];
    if (version) versions.push(version);
  }
  let run;
  try {
    run = await runtime.start({professorId,projectId:d.projectId,delegationId:key,task:body.body,
      workItemId:d.workItemId,permissionDigest:digest(grant),effort:"high",executionSource:"delegation",
      skillVersionIds:versions.map(v=>v.id),skillDigests:versions.map(v=>String(v.payload.contentDigest))});
  } catch (error) {
    if (error instanceof Error && error.message === "DELEGATION_REQUEST_CONFLICT" && (await load(repo,key)).recipientRunId) return;
    throw error;
  }
  // A child can queue behind the caller on the same worker. Waiting here
  // would deadlock single-slot Harnesses. The durable run owns completion.
  void worker.dispatch(run.id!).catch(()=>undefined);
}

export { authorized as authorizeDelegation };

export async function cancelDelegation(repo:Repo,key:string,projectId:string,at:string,reason:string) {
  const current = await load(repo,key,projectId);
  if (current.completedAt || current.status === "cancelled") return current;
  const next = advance(current,at,{status:"cancelled",completedAt:at});
  await event(repo,next,"cancelled",at,{reason:cleanText(reason)});
  return next;
}
