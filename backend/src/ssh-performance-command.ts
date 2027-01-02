import { createHash } from "node:crypto";
import type { ProfessorDevelopmentRepository as Repo } from "./professor-development-store";
import { professorCan, type ProfessorGrant } from "./professor-domain";
import { handleSshMachineHttp, type SshMachineService } from "./ssh-machine-http";

type Actor = { role: string; principalId: string; principalKind?: string; professorId?: string; projectId?: string; projects?: readonly string[];
  scoped?: boolean; runId?: string; generation?: number; leaseToken?: string; foremanInboxId?: string; foremanClaimToken?: string };
type Scope = { environmentId: string; kind: "development" | "test"; revision: number };
type Grant = { skillId: string; skillVersion: string; scriptVersionId: string; scriptBundleDigest: string; leaseToken: string; generation: number };
export type PerformanceSshAccess = {
  environment: (projectId: string, machineId: string) => Scope | undefined;
  /** Returns a live promoted Operator script grant. The SSH service separately
   * verifies this authorization before every connection and wire effect. */
  authorizePerformanceCommand: (input: { projectId: string; machineId: string; environment: Scope; principalId: string; runId?: string;
    operation: "project.upload" | "perf.benchmark"; requestId: string; args: Record<string, unknown> }) => Promise<Grant | undefined>;
};
const registry = new WeakMap<object, { service: SshMachineService; access: PerformanceSshAccess }>();
export function registerPerformanceSsh(repo: Repo, service: SshMachineService, access: PerformanceSshAccess) {
  registry.set(repo.stateDatabase(), { service, access });
}

export async function assertSshBenchmarkEnvironment(repo: Repo, projectId: string, scope?: Scope) {
  if (!scope || !["development", "test"].includes(scope.kind) || !Number.isSafeInteger(scope.revision) || scope.revision < 1) {
    throw new Error("SSH_PERF_ENVIRONMENT_FORBIDDEN");
  }
  const row = await repo.get("project_environments", scope.environmentId);
  if (!row || row.status !== "ready" || row.revision !== scope.revision || row.payload.enabled !== true
    || row.payload.projectId !== projectId || row.payload.kind !== scope.kind) throw new Error("SSH_PERF_ENVIRONMENT_FORBIDDEN");
  return scope;
}

async function authorize(repo: Repo, actor: Actor, projectId: string, op: string, environment: Scope) {
  if (!actor.principalId || actor.projectId && actor.projectId !== projectId || actor.scoped && !actor.projects?.some(p => p === "*" || p === projectId)) {
    throw new Error("SSH_PROJECT_SCOPE_FORBIDDEN");
  }
  if (actor.role === "foreman") {
    if (actor.foremanClaimToken && !await repo.stateDatabase().query("SELECT id FROM foreman_outbox WHERE id=? AND status='claimed' AND claim_token=?")
      .get(actor.foremanInboxId, actor.foremanClaimToken)) throw new Error("SSH_PERF_RUN_FENCED");
    return;
  }
  if (actor.role !== "professor" || actor.professorId !== actor.principalId || !actor.runId || !actor.leaseToken || !actor.generation) {
    throw new Error("SSH_PERF_PRINCIPAL_FORBIDDEN");
  }
  const id = actor.professorId;
  const agent = await repo.get("professor_agents", id);
  const grants = await repo.list("professor_grants", "professor_id=?", [id]);
  const grant = grants.sort((a,b) => Number(b.revision) - Number(a.revision))[0]?.payload;
  const binding = (await repo.list("professor_tool_bindings", "professor_id=? AND tool_id=?", [id, op]))[0];
  if (agent?.status !== "active" || agent.payload.status !== "active" || agent.payload.scope === "project" && agent.payload.projectId !== projectId
    || !grant || grant.professorId !== id || grant.enabled === false || grant.revokedAt || grant.expiresAt && !(Date.parse(String(grant.expiresAt)) > repo.now().getTime())
    || !professorCan(grant as ProfessorGrant, environment.kind === "development" ? "development.execute" : "test.execute", { projectId })
    || binding?.status !== "active" || binding.payload.professorId !== id || binding.payload.toolId !== op ||
    binding.payload.enabled !== true || binding.payload.permission !== "execute") throw new Error("SSH_PERF_GRANT_REQUIRED");
  const run = await repo.get("professor_runs", actor.runId);
  const snapshot = run?.payload.snapshot as { toolBindingIds?: string[] } | undefined;
  if (agent.payload.kind !== "perf" || !snapshot?.toolBindingIds?.includes(id + ":" + op)) throw new Error("SSH_PERF_GRANT_REQUIRED");
  const claim = (await repo.get("professor_run_claims", actor.runId + ":" + actor.generation))?.payload;
  if (run?.status !== "running" || run.payload.projectId !== projectId || run.payload.professorId !== id || run.payload.generation !== actor.generation
    || !claim || claim.runId !== actor.runId || claim.status !== "running" || claim.generation !== actor.generation
    || claim.leaseToken !== actor.leaseToken || !(Date.parse(String(claim.leaseUntil)) > repo.now().getTime())) throw new Error("SSH_PERF_RUN_FENCED");
}

/** Harness bridge. Neither the caller nor a tool payload supplies the promotion,
 * Operator lease, environment, path, credential or executable. */
export async function performanceSshCommand(repo: Repo, actor: Actor, op: string, args: Record<string, unknown>) {
  const upload = op === "project.upload";
  const { projectId, machineId, requestId, sourceRevision, transferId } = args;
  const allowed = new Set(["projectId", "machineId", "requestId", upload ? "sourceRevision" : "transferId"]);
  if ((!upload && op !== "ssh.machine.call") || Object.keys(args).some(k => !allowed.has(k))
    || typeof projectId !== "string" || !projectId || typeof machineId !== "string" || !machineId || typeof requestId !== "string"
    || !/^[\w.:-]{1,128}$/.test(requestId) || (upload ? !Number.isSafeInteger(sourceRevision) || Number(sourceRevision) <= 0 : typeof transferId !== "string" || !transferId)) {
    throw new Error("SSH_PERF_INPUT_INVALID");
  }
  const binding = registry.get(repo.stateDatabase());
  if (!binding) throw new Error("SSH_SERVICE_UNAVAILABLE");
  const { service, access } = binding;
  const environment = await assertSshBenchmarkEnvironment(repo, projectId, access.environment(projectId, machineId));
  await authorize(repo, actor, projectId, op, environment);
  const operation = upload ? "project.upload" : "perf.benchmark";
  const parameters = upload ? { sourceRevision } : { transferId };
  const machine = await repo.get("ssh_machines", machineId);
  if (machine?.payload.projectId !== projectId || machine.status !== "ready") throw new Error("SSH_PROJECT_SCOPE_FORBIDDEN");
  const grant = await access.authorizePerformanceCommand({ projectId, machineId, requestId, environment, principalId: actor.principalId,
    runId: actor.runId, operation, args: parameters });
  if (!grant || grant.generation !== machine.payload.generation) throw new Error("SSH_SCRIPT_GRANT_REQUIRED");
  const previous = (await repo.list("ssh_call_receipts", "project_id=? AND machine_id=? AND request_id=?", [projectId, machineId, requestId]))[0]?.payload;
  if (previous) {
    if (previous.skillOperation !== operation || previous.scriptBundleDigest !== grant.scriptBundleDigest || previous.scriptVersionId !== grant.scriptVersionId
      || previous.generation !== grant.generation || (previous.actor as Actor)?.principalId !== actor.principalId
      || previous.argsDigest !== "sha256:" + createHash("sha256").update(JSON.stringify(parameters)).digest("hex")) throw new Error("SSH_REQUEST_CONFLICT");
    if (previous.status !== "completed") throw new Error("SSH_RECONCILE_REQUIRED");
    return { receipt: previous, result: previous.result };
  }
  const fence = async () => {
    const current = await assertSshBenchmarkEnvironment(repo, projectId, access.environment(projectId, machineId));
    if (current.environmentId !== environment.environmentId || current.kind !== environment.kind || current.revision !== environment.revision) throw new Error("SSH_PERF_ENVIRONMENT_FORBIDDEN");
    await authorize(repo, actor, projectId, op, environment);
  };
  await fence();
  const path = "/api/v1/ssh/machines/" + encodeURIComponent(machineId) + "/call";
  const request = new Request("http://localhost" + path, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...grant, requestId, projectId, operation, args: parameters }) });
  const response = await handleSshMachineHttp(request, path, { ...actor, projects: new Set([projectId]), scoped: true },
    repo, (body, status = 200) => Response.json(body, { status }), "/api/v1", { service, fence, runId: actor.runId });
  const result = await response?.json();
  if (!response?.ok || result?.receipt?.status !== "completed") throw new Error(result?.code ?? "SSH_PERF_NOT_COMPLETED");
  return result;
}
