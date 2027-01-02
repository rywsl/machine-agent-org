import { canonicalBytes, digestBytes, randomUuid } from "./legacy/foundation";
import { authorizeDelegation, createDelegation, sanitizeDelegationMetadata } from "./delegation-service";
import { withReviewTransaction } from "./human-lock-context";
import type { ProfessorDevelopmentRepository as Repo } from "./professor-development-store";
import { perfOperations } from "./performance-contract";
import { performanceRecordDigest, savePerformanceRecord, type PerformanceRecord as Row } from "./performance-store";
import { compareBenchmarks, measureBenchmark, verifyImplementations, isBenchmarkRun,
  type BenchmarkComparison, type BenchmarkVerification, type BenchmarkRun } from "./performance-benchmark";
import { evaluatePerformanceBudget, reviewPerformance, type PerformanceBudget, type PerformanceReviewInput } from "./performance-review";
import { validateVariant, type PerformanceExecution, type PerformanceVariant } from "./performance-selection";
import type { PerformanceRuntimeHost } from "./performance-host";
import type { PerformanceReleaseProof } from "./performance-release";

type Data = Record<string, unknown>;
type Actor = Parameters<typeof authorizeDelegation>[1];
type Hooks = { dispatch?: (id:string) => void | Promise<void> };
const hash = (value:unknown) => digestBytes(canonicalBytes(JSON.parse(JSON.stringify(value))));
const key = (type:string, ...parts:unknown[]) => "perf-" + type + "-" + hash(parts).slice(7);
const fail = (reason:string):never => { throw new Error("PERFORMANCE_" + reason); };
const text = (value:unknown, limit=512) => typeof value === "string" && !!value.trim() && value.length <= limit ? value : fail("INPUT_INVALID");
const integer = (v:unknown, min:number, max:number, fallback:number):number =>
  v === undefined ? fallback : typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max ? v : fail("INPUT_INVALID");
const boolean = (v:unknown, fallback=false):boolean => v === undefined ? fallback : typeof v === "boolean" ? v : fail("INPUT_INVALID");
const protectedOps = ["perf.activate","perf.revoke","perf.rollback","perf.policy","perf.patrol"];
const releases = new Set(["perf.activate","perf.revoke","perf.rollback"]);
const controllers = new WeakMap<object,Map<string,AbortController>>();
function sessions(repo:Repo) {
  const db = repo.stateDatabase();
  let live = controllers.get(db);
  if (!live) { live = new Map(); controllers.set(db,live); }
  return live;
}

async function authorize(repo:Repo, actor:Actor, op:string, projectId:string) {
  if (!actor.principalId || actor.projectId && actor.projectId !== projectId ||
      actor.scoped && !actor.projects?.some(p=>p === projectId || p === "*")) fail("SCOPE_FORBIDDEN");
  if (actor.role === "service" && op === "perf.patrol" && actor.principalId === "mao.perf.patrol") return;
  if (actor.role === "viewer" || actor.role === "user") {
    if (!actor.scoped || actor.principalKind !== "human" ||
      perfOperations[op].write && !(actor.role === "user" && ["perf.study","perf.budget"].includes(op))) fail("FORBIDDEN");
    return;
  }
  if (actor.role === "admin" && actor.principalKind !== "human" || actor.role === "professor" && protectedOps.includes(op)) fail("FORBIDDEN");
  try { return await authorizeDelegation(repo,actor,projectId,op); }
  catch { return fail("FORBIDDEN"); }
}
async function record(repo:Repo, projectId:string, id:unknown, kind?:string) {
  const row = (await repo.get("performance_records",text(id)))?.payload as Row|undefined;
  if (!row || row.projectId !== projectId || kind && row.kind !== kind) return fail("RECORD_NOT_FOUND");
  if (row.digest !== performanceRecordDigest(row)) fail("RECORD_INTEGRITY");
  return row;
}
async function scoped(repo:Repo,projectId:string,kind:string) {
  return (await repo.list("performance_records","project_id=? AND kind=?",[projectId,kind])).map(row=>row.payload as Row);
}
function measurement(row:Row):BenchmarkRun {
  if (!isBenchmarkRun(row.measurement) || row.status !== row.measurement.status) return fail("RUN_INVALID");
  return row.measurement;
}
async function readOverview(repo:Repo,actor:Actor,projectId:string,args:Data,runtime:PerformanceRuntimeHost) {
  const limit = integer(args.limit,1,100,100);
  const where = ["project_id=?"];
  const params = [projectId];
  if (args.kind) { where.push("kind=?"); params.push(text(args.kind)); }
  if (args.cursor) {
    const last = await record(repo,projectId,args.cursor);
    where.push("(updated_at<? OR (updated_at=? AND id<?))");
    params.push(last.updatedAt,last.updatedAt,last.id);
  }
  const rows = (await repo.list("performance_records",where.join(" AND "),params))
    .filter(({payload:p}) => (!args.studyId || p.studyId === args.studyId || p.id === args.studyId) &&
      (!args.capabilityId || p.capabilityId === args.capabilityId));
  const items = rows.slice(0,limit).map(({payload})=>{
    const { measurement, result, ...data } = payload;
    return data;
  });
  return {items, nextCursor: rows.length > limit ? rows[limit-1].id : undefined,
    canManage:actor.role !== "viewer", capabilities:runtime.implementations.map(i=>({
      capabilityId:i.capabilityId,implementationId:i.implementationId,revision:i.revision,machineId:i.machineId,
      compatibility:i.compatibility,sourceRevision:i.sourceRevision,artifactDigest:i.artifactDigest,
    }))};
}

type Command = {projectId:string;requestId:string;operationId:string;principalId:string;principalKind:string;op:string;args:Data;
  delegationId?:string;runSnapshotDigest?:string;requestDigest:string};
function writer(repo:Repo,c:Command,at:string) {
  return async (kind:string,subjectId:string,data:Data,id=key(kind,c.operationId),previous?:Row) => {
    const revision = (previous?.revision ?? 0)+1;
    const row = { ...data,id,kind,subjectId,projectId:c.projectId,requestId:c.requestId,principalId:c.principalId,
      principalKind:c.principalKind,operationId:c.operationId,delegationId:c.delegationId,
      revision,generation:previous ? previous.generation + 1 : 1,
      status:String(data.status ?? "completed"),createdAt:previous?.createdAt ?? at,updatedAt:at };
    return savePerformanceRecord(repo,row);
  };
}
type Write = ReturnType<typeof writer>;
async function finish(repo:Repo,c:Command,at:string,result:Row,prior?:Row) {
  const receipt = {op:c.op,requestDigest:c.requestDigest,resultId:result.id,resultDigest:result.digest,
    status:result.status,runSnapshotDigest:c.runSnapshotDigest,operationId:c.operationId};
  const saved = await writer(repo,c,at)("receipt",c.operationId,receipt,c.operationId,prior);
  const action = {projectId:c.projectId,actorId:c.principalId,principalKind:c.principalKind,action:c.op,
    target:result.id,afterRevision:result.revision,receiptId:saved.id,resultDigest:result.digest,delegationId:c.delegationId};
  await repo.saveProfessorAuditEvent({id:"audit-"+saved.id,payload:{...action,digest:hash(action)},createdAt:at,updatedAt:at});
  if (c.delegationId) {
    const refId = "evidence-"+saved.id;
    await repo.save("delegation_evidence_refs",{id:refId,createdAt:at,updatedAt:at,payload:{
      kind:"performance",projectId:c.projectId,delegationId:c.delegationId,refId,receiptId:saved.id,
      recordId:result.id,recordDigest:result.digest,recordKind:result.kind,revision:result.revision,operation:c.op,
    }},{project_id:c.projectId,delegation_id:c.delegationId});
  }
  return {...result,receiptId:saved.id};
}

async function resolveRun(repo:Repo,projectId:string,value:unknown) {
  return measurement(await record(repo,projectId,value,"run"));
}
async function loadBudget(repo:Repo,projectId:string,capabilityId:string) {
  const id = key("budget",projectId,capabilityId);
  return await repo.get("performance_records",id) ? record(repo,projectId,id,"budget") : undefined;
}
async function scopedRef(repo:Repo,projectId:string,table:string,value:unknown) {
  if (value === undefined) return;
  const target = await repo.get(table,text(value));
  if (!target || target.payload.projectId !== projectId) return fail("REFERENCE_NOT_FOUND");
  return target;
}
async function configure(repo:Repo,c:Command,write:Write) {
  const {op,args,projectId} = c;
  const kind = op.slice(5);
  if (kind === "study") {
    const item = await scopedRef(repo,projectId,"development_work_items",args.workItemId);
    const source = await scopedRef(repo,projectId,"project_repositories",args.repositoryId);
    return write("study",item?.id ?? c.operationId,{title:text(args.title),description:args.description ? text(args.description,16_384):"",
      capabilityId:args.capabilityId,workItemId:item?.id,workItemRevision:item?.revision,repositoryId:source?.id,
      repositoryRevision:source?.payload.currentRevision,status:"active"});
  }
  const run = kind === "baseline" ? await resolveRun(repo,projectId,args.runId) : undefined;
  if (run && run.status !== "completed") fail("BASELINE_INVALID");
  const capabilityId = run?.capabilityId ?? text(args.capabilityId);
  const id = run ? key(kind,projectId,capabilityId,run.environment) : key(kind,projectId,capabilityId);
  const prior = await repo.get("performance_records",id) ? await record(repo,projectId,id,kind) : undefined;
  if ((prior?.revision ?? 0) !== args.expectedRevision) fail("REVISION_CONFLICT");
  let data:Data;
  if (run) data = {runId:run.runId,environment:run.environment,runDigest:run.digest,metrics:run.metrics,workloadDigest:run.workloadDigest};
  else if (kind === "budget") {
    if (!args.limits || typeof args.limits !== "object" || !Object.keys(args.limits).length) fail("BUDGET_INVALID");
    const budget = {limits:args.limits as PerformanceBudget["limits"],enabled:boolean(args.enabled,true),mandatory:boolean(args.mandatory)};
    evaluatePerformanceBudget(budget,{});
    data = {...budget,autoClaim:boolean(args.autoClaim),
      patrolIntervalMs:integer(args.patrolIntervalMs,60_000,86_400_000,0)};
  } else {
    data = {autoSwitch:boolean(args.autoSwitch),preferredImplementationId:args.preferredImplementationId,
      minimumGainPct:integer(args.minimumGainPct,0,100,5),stableWindowMs:integer(args.stableWindowMs,0,86_400_000,5000)};
  }
  return write(kind,capabilityId,{...data,capabilityId,status:"active"},id,prior);
}


async function measure(repo:Repo,c:Command,runtime:PerformanceRuntimeHost,signal:AbortSignal) {
  const {projectId,args,op} = c;
  const environment = args.environment ?? "development";
  if (environment !== "development" && environment !== "test") return fail("ENVIRONMENT_FORBIDDEN");
  const find = (name:unknown) => runtime.implementations.find(i=>i.implementationId === name &&
    (!i.projectId || i.projectId === projectId) && (!i.environment || i.environment === environment)) ?? fail("IMPLEMENTATION_NOT_FOUND");
  const impl = find(args.implementationId);
  const study = args.studyId ? await record(repo,projectId,args.studyId,"study") : undefined;
  if (study?.capabilityId && study.capabilityId !== impl.capabilityId) fail("STUDY_SCOPE_MISMATCH");
  const inputSize = integer(args.inputSize,1,65536,4096);
  const reference = op === "perf.verify" ? find(args.referenceId) : impl;
  if (reference.capabilityId !== impl.capabilityId || reference.inputContract !== impl.inputContract ||
      reference.outputContract !== impl.outputContract || impl.effectContract !== "pure") fail("INCOMPATIBLE");
  const definition = {projectId,environment,environmentRevision:runtime.environmentRevision,hostId:runtime.host.hostId,
    commit:impl.sourceRevision,repositoryId:study?.repositoryId as string|undefined,inputs:reference.inputs(inputSize),
    workload:args.workload ? text(args.workload) : impl.capabilityId,actorPrincipalId:c.principalId,
    runSnapshotDigest:c.runSnapshotDigest,signal,iterations:integer(args.iterations,1,100,1),
    samples:integer(args.samples,1,64,11),concurrency:integer(args.concurrency,1,16,1),
    warmup:integer(args.warmup,0,32,2),timeoutMs:integer(args.timeoutMs,1,60000,15000)};
  const base = {inputSize,studyId:study?.id,implementationId:impl.implementationId,implementationRevision:impl.revision,
    artifactDigest:impl.artifactDigest,capabilityId:impl.capabilityId,machineId:impl.machineId,environment};
  if (op === "perf.verify") {
    const verification = await verifyImplementations(reference,impl,definition);
    return async (write:Write) => write("verification",impl.implementationId,{...base,...verification,
      verification,referenceId:reference.implementationId});
  }
  const run = await measureBenchmark(impl,definition);
  return async (write:Write) => {
    const def = await write("definition",impl.capabilityId,{...base,workload:run.workload,workloadDigest:run.workloadDigest,
      inputDigest:run.inputDigest,iterations:run.iterations,samples:run.samples,concurrency:run.concurrency,
      warmup:run.warmup,timeoutMs:run.timeoutMs,resourceBudget:run.resourceBudget,environmentRevision:run.environmentRevision});
    const suite = await write("suite",study?.id ?? impl.capabilityId,{...base,definitionIds:[def.id],runIds:[run.runId]});
    const artifact = await write("profile",run.runId,{...base,runId:run.runId,profile:run.profile,artifactDigest:run.profile.digest});
    return write("run",impl.implementationId,{...base,...run,measurement:run,
      profileId:artifact.id,definitionId:def.id,suiteId:suite.id},run.runId);
  };
}

async function analyze(repo:Repo,c:Command,runtime:PerformanceRuntimeHost,write:Write,at:string) {
  const {args,projectId,op} = c;
  const proposal = op === "perf.propose";
  const compared = args.comparisonId ? await record(repo,projectId,args.comparisonId,"comparison") : undefined;
  const runRow = await record(repo,projectId,args.runId ?? compared?.runId,"run");
  const run = measurement(runRow);
  const verificationId = args.verificationId ?? compared?.verificationId;
  const verification = verificationId ? (await record(repo,projectId,verificationId,"verification")).verification as BenchmarkVerification : undefined;
  const budget = await loadBudget(repo,projectId,run.capabilityId);
  const common = {runId:run.runId,implementationId:run.implementationId,capabilityId:run.capabilityId,
    studyId:runRow.studyId,verificationId,artifactDigest:run.artifactDigest,implementationRevision:run.revision};
  if (op === "perf.compare") {
    const baseline = await record(repo,projectId,args.baselineId,"baseline");
    const reference = await resolveRun(repo,projectId,baseline.runId);
    if (reference.digest !== baseline.runDigest) fail("BASELINE_STALE");
    const comparison = compareBenchmarks(reference,run,{verification});
    return write("comparison",run.runId,{...common,...comparison,comparison,status:comparison.outcome,
      baselineId:baseline.id,baselineRevision:baseline.revision,baselineRunId:reference.runId});
  }
  const comparison = compared?.comparison as BenchmarkComparison|undefined;
  if (op === "perf.review") {
    const result = await reviewPerformance(repo,{projectId,principalId:c.principalId,principalKind:c.principalKind,
      requestId:c.requestId,subjectType:text(args.subjectType) as PerformanceReviewInput["subjectType"],
      subjectId:text(args.subjectId),subjectRevision:integer(args.subjectRevision,1,Number.MAX_SAFE_INTEGER,1),
      run,verification,comparison,budget:budget as PerformanceBudget,workItemId:args.workItemId as string|undefined,
      repositoryId:args.repositoryId as string|undefined,headCommit:run.commit},at);
    if (result.blocking) await write("regression",run.runId,{...common,...result});
    return write("review",text(args.subjectId),{...common,...result,subjectType:args.subjectType,subjectRevision:args.subjectRevision});
  }
  if (!proposal || !compared || !comparison || !verification || !verification.passed ||
      verification.candidateDigest !== run.implementationDigest || verification.workloadDigest !== run.workloadDigest ||
      comparison.verificationDigest !== verification.digest || comparison.candidateDigest !== run.digest) return fail("EVIDENCE_STALE");
  const reference = await resolveRun(repo,projectId,compared.baselineRunId);
  if (compareBenchmarks(reference,run,{verification}).digest !== comparison.digest) fail("COMPARISON_STALE");
  const evaluation = evaluatePerformanceBudget(budget as PerformanceBudget,{metrics:run.metrics,improvementPct:comparison.improvementPct});
  const adopt = comparison.outcome === "confirmed_improvement" && !(evaluation.mandatory && !evaluation.passed);
  const impl = runtime.implementations.find(i=>i.implementationId === run.implementationId && i.revision === run.revision &&
    i.artifactDigest === run.artifactDigest && i.sourceDigest === run.sourceDigest);
  if (!impl || run.environmentRevision !== runtime.environmentRevision || runtime.host.hostId !== run.hostId) return fail("IMPLEMENTATION_STALE");
  const workItem = await scopedRef(repo,projectId,"development_work_items",args.workItemId);
  const variantId = key("variant",projectId,impl.implementationId,impl.revision);
  if (adopt) {
    const variant = validateVariant({projectId,capabilityId:impl.capabilityId,implementationId:impl.implementationId,
      revision:impl.revision,sourceRevision:impl.sourceRevision,sourceDigest:impl.sourceDigest,artifactDigest:impl.artifactDigest,
      machineId:impl.machineId,scope:impl.scope,environment:run.environment as "development"|"test",
      ...(impl.scope === "environment" ? {hostId:run.hostId}:{}),compatibility:impl.compatibility,resources:impl.resources,
      inputContract:impl.inputContract,outputContract:impl.outputContract,effectContract:impl.effectContract,
      benchmark:{evidenceDigest:run.digest,startupMs:run.metrics.coldStartMs,
        msPerUnit:run.metrics.p50Ms/Number(runRow.inputSize),cost:run.metrics.executionCost},
      correctnessDigest:verification.digest,approvalStatus:"verified"});
    const existing = (await repo.get("performance_records",variantId))?.payload as Row|undefined;
    if (existing && (existing.status !== "needs_revalidation" || existing.artifactDigest !== impl.artifactDigest)) fail("VARIANT_CONFLICT");
    await write("variant",impl.implementationId,{...common,variant,native:impl.native === true,status:"verified",machineId:impl.machineId,
      comparisonId:compared.id},variantId,existing);
  }
  return write("proposal",run.runId,{...common,status:adopt?"proposed":"retained_baseline",machineId:impl.machineId,
    comparisonId:compared.id,workItemId:workItem?.id,workItemRevision:workItem?.revision,variantId:adopt ? variantId:undefined,
    rationale:args.rationale,reviewId:args.reviewId,evaluation,outcome:comparison.outcome,reasons:comparison.reasons});
}
async function patrol(repo:Repo,c:Command,write:Write,at:string) {
  const {projectId,args} = c;
  const capabilityId = text(args.capabilityId);
  const budget = await loadBudget(repo,projectId,capabilityId);
  const runRow = args.runId ? await record(repo,projectId,args.runId,"run") :
    (await scoped(repo,projectId,"run")).find(row=>row.capabilityId === capabilityId);
  if (!runRow || !budget?.enabled) return write("patrol",capabilityId,{capabilityId,status:"no_data"});
  const run = measurement(runRow);
  if (run.capabilityId !== capabilityId) fail("SCOPE_FORBIDDEN");
  const evaluation = evaluatePerformanceBudget(budget as PerformanceBudget,run.metrics);
  const facts = {capabilityId,runId:run.runId,budgetId:budget.id,budgetRevision:budget.revision,evaluation};
  if (!evaluation.violations.length) return write("patrol",capabilityId,{...facts,status:evaluation.status});
  const regression = key("regression",projectId,capabilityId,run.runId,budget.digest);
  if (await repo.get("performance_records",regression))
    return write("patrol",capabilityId,{...facts,status:"unchanged",regressionId:regression});
  let delegationId:string|undefined;
  if (budget.autoClaim === true) {
    const d = await createDelegation(repo,{projectId,recipientPrincipalId:"professor.perf",recipientPrincipalKind:"professor",
      senderPrincipalId:c.principalId,senderPrincipalKind:c.principalKind,requestId:regression,
      body:"Investigate the recorded performance budget violations for " + capabilityId + ". Benchmark " + run.runId,
      context:[{kind:"performance_regression",...facts,regressionId:regression}]},at);
    delegationId = d.delegationId;
  }
  await write("regression",run.runId,{...facts,status:"regression",assignedDelegationId:delegationId},regression);
  return write("patrol",capabilityId,{...facts,status:"regression",regressionId:regression,assignedDelegationId:delegationId});
}

type Produce = (write:Write) => Promise<Row>;
async function effect(repo:Repo,c:Command,runtime:PerformanceRuntimeHost,signal:AbortSignal,at:string):Promise<Produce> {
  const {op,args,projectId} = c;
  if (op === "perf.benchmark" || op === "perf.verify") return measure(repo,c,runtime,signal);
  if (releases.has(op)) {
    const {governPerformanceRelease,requiresPerformanceExtension,requestPerformanceExtension} = await import("./performance-release");
    const saved = await record(repo,projectId,args.variantId,"variant");
    const variant = saved.variant as PerformanceVariant;
    const context = {projectId,host:runtime.host,variant,record:saved,actorId:c.principalId,
      requestId:c.requestId,extensionMachine:runtime.extensionMachine};
    const decision = await governPerformanceRelease(repo,op,args,context,at);
    let extension: { status: string; receiptId?: string; [key: string]: unknown } | undefined;
    if (requiresPerformanceExtension(saved,variant)) {
      if (!runtime.extensionMachine) return fail("EXTENSION_MACHINE_REQUIRED");
      extension = await requestPerformanceExtension(runtime.extensionMachine,{
        operation:op === "perf.activate" ? "load":"unload",requestId:c.requestId,host:runtime.host,
        proof:decision.proof as PerformanceReleaseProof,variant:decision.variant as PerformanceVariant},at);
      const completedExtension = extension;
      if (completedExtension && completedExtension.status !== "completed") {
        return write => write("extension", saved.id, { status: completedExtension.status, extension: completedExtension });
      }
    }
    const {restoredRecord,...change} = decision;
    const receipt = extension;
    return async write=>{
      if (restoredRecord) {
        const restored = restoredRecord as Row;
        await write("variant",restored.subjectId,restored,restored.id,restored);
      }
      return write("variant",saved.subjectId,{...saved,...change,extension:receipt},saved.id,saved);
    };
  }
  const {performanceRoute} = await import("./performance-routing");
  let prior:PerformanceExecution|undefined;
  if (op === "perf.reconcile") {
    const operation = await record(repo,projectId,args.operationId,"receipt");
    if (actorMismatch(c,operation) || operation.generation !== args.generation) fail("GENERATION_CONFLICT");
    const result = await record(repo,projectId,operation.resultId,"execution");
    if (!["unknown","needs_reconcile"].includes(result.status)) fail("RECONCILE_FORBIDDEN");
    prior = result.execution as PerformanceExecution;
  }
  const routed = await performanceRoute(repo,op,{...args,originalRequestId:prior?.selection.requestId},runtime,at,signal,prior);
  const execution = routed.execution as PerformanceExecution|undefined;
  const selection = execution?.selection ?? routed.selection as PerformanceExecution["selection"];
  return async write=>{
    const stored = await write("selection",selection.capabilityId,{...selection,implementationRevision:selection.revision,selection});
    if (!execution) return stored;
    const sanitized = sanitizeDelegationMetadata(execution) as PerformanceExecution;
    return write("execution",selection.capabilityId,{...sanitized,execution:sanitized,capabilityId:selection.capabilityId,
      selectionId:stored.id,reconciles:args.operationId,implementationId:selection.implementationId});
  };
}
function actorMismatch(c:Command,row:Row) {
  return c.principalKind === "agent" && c.principalId !== "foreman" && row.principalId !== c.principalId;
}
async function replay(repo:Repo,c:Command) {
  if (!await repo.get("performance_records",c.operationId)) return;
  const saved = await record(repo,c.projectId,c.operationId,"receipt");
  if (saved.requestDigest !== c.requestDigest || saved.principalId !== c.principalId || saved.op !== c.op) fail("REQUEST_CONFLICT");
  if (!saved.resultId) return {...saved,receiptId:saved.id,
    status:saved.status === "running" && !sessions(repo).has(c.operationId) ? "needs_reconcile":saved.status};
  const result = await record(repo,c.projectId,saved.resultId);
  if (result.digest !== saved.resultDigest) return {...saved,receiptId:saved.id};
  return {...result,receiptId:saved.id};
}

/** All transports share this command edge. Slow computations and Machine
 * effects happen after a durable intent and outside the writer transaction. */
export async function performanceCommand(repo:Repo,actor:Actor,op:string,args:Data,hooks:Hooks={}):Promise<any> {
  const spec = perfOperations[op];
  if (!spec || spec.required.some(k=>args[k] == null) ||
      Object.keys(args).some(k=>!spec.required.includes(k) && !spec.optional.includes(k) && k !== "requestId") ||
      JSON.stringify(sanitizeDelegationMetadata(args)) !== JSON.stringify(args)) fail("INPUT_INVALID");
  const projectId = text(args.projectId);
  const delegationId = await authorize(repo,actor,op,projectId);
  const {performanceHost} = await import("./performance-host");
  const runtime = performanceHost(repo,projectId);
  const at = repo.now().toISOString();
  if (op === "perf.overview") return readOverview(repo,actor,projectId,args,runtime);
  if (op === "perf.profile") {
    const run = await resolveRun(repo,projectId,args.runId);
    return {runId:run.runId,profile:run.profile,metrics:run.metrics,artifactDigest:run.profile.digest};
  }
  if (op === "perf.compatibility") return (await import("./performance-routing")).performanceRoute(repo,op,args,runtime,at);
  const requestId = text(args.requestId,256);
  const operationId = key("command",projectId,actor.principalId,requestId);
  const snapshot = actor.role === "professor" && actor.runId ?
    (await repo.get("professor_runs",actor.runId))?.payload.snapshot as Data : undefined;
  const c:Command = {args,projectId,requestId,operationId,op,principalId:actor.principalId,
    principalKind:actor.principalKind ?? (actor.role === "foreman" ? "agent":actor.role),
    delegationId,requestDigest:hash([op,args]),runSnapshotDigest:snapshot?.snapshotDigest as string|undefined};
  const previous = await replay(repo,c);
  if (previous) return previous;
  const long = releases.has(op) || ["perf.benchmark","perf.verify","perf.execute","perf.select","perf.reconcile"].includes(op);
  const live = sessions(repo);
  const controller = new AbortController();
  let intent:Row|undefined;
  let perform:Produce|undefined;
  const command = async () => {
    if (long) {
      const accepted = await withReviewTransaction(repo,async tx=>{
        await authorize(tx,actor,op,projectId);
        if (await tx.get("performance_records",operationId)) return;
        if (releases.has(op)) {
          const target = await record(tx,projectId,args.variantId,"variant");
          if (target.generation !== args.generation || target.revision !== args.expectedRevision) fail("GENERATION_CONFLICT");
          if ((await tx.list("performance_records","project_id=? AND kind=? AND status=?",[projectId,"receipt","running"]))
            .some(r=>r.payload.variantId === target.id)) fail("RELEASE_CONFLICT");
        }
        return writer(tx,c,at)("receipt",operationId,{op,status:"running",requestDigest:c.requestDigest,variantId:args.variantId,
          capabilityId:args.capabilityId,implementationId:args.implementationId,runSnapshotDigest:c.runSnapshotDigest},operationId);
      });
      if (!accepted) return replay(repo,c);
      intent = accepted;
      live.set(operationId,controller);
      perform = await effect(repo,c,runtime,controller.signal,at);
    }
    const answer = await withReviewTransaction(repo,async tx=>{
      await authorize(tx,actor,op,projectId);
      if (intent) {
        const pending = await record(tx,projectId,operationId,"receipt");
        if (pending.status !== "running" || pending.digest !== intent.digest) return pending;
      } else if (await tx.get("performance_records",operationId)) return replay(tx,c);
      const now = tx.now().toISOString();
      const write = writer(tx,c,now);
      let result:Row;
      if (perform) result = await perform(write);
      else if (op === "perf.cancel") {
        const running = await record(tx,projectId,args.operationId,"receipt");
        if (actorMismatch(c,running) || args.generation !== running.generation || running.status !== "running" ||
          !["perf.benchmark","perf.verify"].includes(String(running.op))) return fail("CANCEL_CONFLICT");
        result = await savePerformanceRecord(tx,{...running,status:"cancelled",revision:running.revision+1,
          generation:running.generation+1,updatedAt:now});
      } else if (op === "perf.patrol") result = await patrol(tx,c,write,now);
      else if (["perf.study","perf.budget","perf.policy","perf.baseline"].includes(op)) result = await configure(tx,c,write);
      else result = await analyze(tx,c,runtime,write,now);
      return finish(tx,c,now,result,intent);
    });
    if (op === "perf.cancel") live.get(String(args.operationId))?.abort();
    const assignedDelegationId = (answer as Record<string, unknown> | undefined)?.assignedDelegationId;
    if (op === "perf.patrol" && typeof assignedDelegationId === "string" && hooks.dispatch)
      await hooks.dispatch(assignedDelegationId);
    return answer;
  };
  try { return await command(); }
  catch (error) {
    if (error instanceof Error && error.message === "COMMAND_REVISION_CONFLICT" && !intent) {
      const found = await replay(repo,c);
      if (found) return found;
    }
    if (intent) {
      const pending = intent;
      await withReviewTransaction(repo,async tx=>{
        const current = await record(tx,projectId,operationId,"receipt");
        if (current.digest !== pending.digest) return;
        const uncertain = op === "perf.execute" || releases.has(op);
        const reason = error instanceof Error && /^[A-Z_]+$/.test(error.message) ? error.message : "PERFORMANCE_COMMAND_FAILED";
        const failed = await writer(tx,c,at)("failure",operationId,{status:uncertain ? "needs_reconcile":"failed",reason});
        await finish(tx,c,at,failed,current);
      });
    }
    throw error;
  } finally {
    if (live.get(operationId) === controller) live.delete(operationId);
  }
}
