import { canonicalBytes, digestBytes } from "./legacy/foundation";
import type { ProfessorDevelopmentRepository as Repo } from "./professor-development-store";
import { professorCan, type ProfessorCapability, type ProfessorGrant } from "./professor-domain";
import { withReviewTransaction } from "./human-lock-context";
import { authorizeDelegation, sanitizeDelegationBody, sanitizeDelegationMetadata } from "./delegation-service";
import { deliverProfessorMessage } from "./professor-message-service";
import { professorEngineeringOperations as engineeringOperations } from "./performance-engineering-contract";
import type { ForemanResearchGateway } from "./foreman-research";
import { assertExternalGitGrant, assertRepositoryAction, validateProjectRepository, type ExternalGitGrant } from "./project-repositories";
import { GitProjection, branchName, gitOid } from "./git-projection";
import { loadRepository, type GitGateway } from "./git-gateway";
import { GitConnections, type GitConnectionsOptions } from "./git-connections";
import { restrictedPath, secretContent } from "./git-content-policy";
import { validateFileNames } from "./authored-project-source";
import type { SecretProvider } from "./providers";
import { validateActionDefinition } from "./mao-actions";
import type { MaoActionRuntime } from "./mao-action-runtime";
export { developmentToolInputs } from "./performance-engineering-contract";

type Actor = Parameters<typeof authorizeDelegation>[1];
type Data = Record<string, unknown>;
type Binding = {
  projectId: string; repositoryId: string; gitRepositoryId: string; environmentId: string;
  actions?: { id: string; kind: "build" | "test" | "action"; digest: string; sourceRevision: string }[];
  pushGrant?: ExternalGitGrant;
};
export type EngineeringHost = {
  git: () => Promise<GitGateway>;
  research?: () => ForemanResearchGateway;
  actions: MaoActionRuntime;
  secret: SecretProvider;
  gitOptions?: GitConnectionsOptions;
  bindings: () => readonly Binding[];
};
const hosts = new WeakMap<object, EngineeringHost>();
export function registerPerformanceEngineering(repo: Repo, host: Omit<EngineeringHost, "bindings">, env: Record<string,string | undefined>) {
  hosts.set(repo.stateDatabase(), { ...host, bindings() {
    const config = JSON.parse(env.MAO_PERF_ENGINEERING_BINDINGS_JSON || "[]");
    if (!Array.isArray(config)) throw new Error("ENGINEERING_BINDING_INVALID");
    return config;
  } });
}

const hash = (input: unknown) => digestBytes(canonicalBytes(input));
const reject = (code: string): never => { throw new Error("ENGINEERING_" + code); };
function field(value: unknown, limit = 160): string {
  if (typeof value !== "string" || !value.trim() || value.length > limit || value !== value.trim() ||
    value.includes("\0") || sanitizeDelegationBody(value) !== value || secretContent.test(value)) reject("INPUT_INVALID");
  return value as string;
}
function pathOf(value: unknown) {
  const path = field(value, 1024);
  validateFileNames([path]);
  if (path.split("/").some(part => restrictedPath.test(part) || /^(?:\.github|\.gitlab|\.gitlab-ci\.yml|\.gitattributes|\.gitmodules)$/i.test(part)))
    reject("PATH_FORBIDDEN");
  return path;
}
function changesOf(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return reject("CHANGES_REQUIRED");
  const items = Object.entries(value);
  if (items.length > 64 || canonicalBytes(value).length > 512 * 1024) reject("EDIT_LIMIT");
  validateFileNames(items.map(([path]) => pathOf(path)));
  for (const [,text] of items) {
    if (text === null) continue;
    if (typeof text !== "string" || text.includes("\0") || secretContent.test(text) || sanitizeDelegationBody(text) !== text) reject("EDIT_FORBIDDEN");
  }
  return items as [string,string | null][];
}

async function authorize(repo: Repo, actor: Actor, op: string, projectId: string, capability?: ProfessorCapability) {
  if (!["professor", "foreman"].includes(actor.role)) reject("PRINCIPAL_FORBIDDEN");
  const delegationId = await authorizeDelegation(repo, actor, projectId, "");
  if (actor.role === "foreman") return;
  if (!actor.runId || !actor.generation || !actor.leaseToken || !delegationId) return reject("RUN_REQUIRED");
  const id = actor.principalId;
  const agent = await repo.get("professor_agents", id);
  const run = await repo.get("professor_runs", actor.runId);
  const snapshot = run?.payload.snapshot as { toolBindingIds?: string[] } | undefined;
  const grant = (await repo.list("professor_grants", "professor_id=?", [id])).sort((a,b)=>Number(b.revision)-Number(a.revision))[0]?.payload;
  const binding = (await repo.list("professor_tool_bindings", "professor_id=? AND tool_id=?", [id, op]))[0];
  const permission = !engineeringOperations[op].write ? "read" : op.startsWith("git.") || op === "code.edit" ? "write" : "execute";
  if (agent?.payload.kind !== "perf" || !snapshot?.toolBindingIds?.includes(id + ":" + op) ||
      binding?.status !== "active" || binding.payload.enabled !== true || binding.payload.permission !== permission ||
      binding.payload.professorId !== id || binding.payload.toolId !== op || !grant ||
      capability && !professorCan(grant as ProfessorGrant, capability, { projectId })) reject("TOOL_FORBIDDEN");
}

async function scope(repo: Repo, host: EngineeringHost, projectId: string, repositoryId: string, write: boolean) {
  const matches = host.bindings().filter(b => b.projectId === projectId && b.repositoryId === repositoryId);
  if (matches.length !== 1) return reject("BINDING_REQUIRED");
  const binding = matches[0]!;
  const row = await repo.get("project_repositories", repositoryId);
  const environment = await repo.get("project_environments", field(binding.environmentId));
  const env = environment?.payload;
  if (!row || row.payload.projectId !== projectId || !env || env.projectId !== projectId ||
      !["development", "test"].includes(String(env.kind)) || env.enabled !== true || env.status !== "ready" ||
      !Array.isArray(env.repositoryIds) || !env.repositoryIds.includes(repositoryId)) return reject("ENVIRONMENT_FORBIDDEN");
  const remote = validateProjectRepository({ ...row.payload, id: repositoryId });
  assertRepositoryAction(remote, write ? "write" : "read");
  const gateway = await host.git();
  const git = await loadRepository(gateway.db, field(binding.gitRepositoryId));
  if (git.remote && git.remote.url.replace(/\.git$/, "") !== remote.remoteUrl.replace(/\.git$/, "")) reject("REMOTE_MISMATCH");
  return { binding, remote, gateway, git, environment: String(env.kind), environmentRevision: environment.revision };
}

type Scoped = Awaited<ReturnType<typeof scope>>;
const writable = (s: Scoped, branch: string) => {
  branchName(branch);
  if (!branch.startsWith("perf/") || branch === s.remote.defaultBranch) reject("BRANCH_FORBIDDEN");
};

async function act(repo: Repo, actor: Actor, host: EngineeringHost, op: string, args: Data, s: Scoped, intent: string) {
  const { binding, environment, git } = s;
  await authorize(repo, actor, op, binding.projectId, op === "mao.action.read" ? "project.read" :
    environment === "test" ? "test.execute" : "development.execute");
  const approved = binding.actions ?? [];
  if (op === "mao.action.read" && !args.actionRunId) return { actions: approved.map(({id, kind, sourceRevision}) => ({id,kind,sourceRevision})) };
  if (op === "mao.action.read") {
    const result = await host.actions.get(field(args.actionRunId));
    if (!result || result.projectId !== binding.projectId || result.environment !== environment ||
        !approved.some(a => a.id === result.definitionId && a.sourceRevision === result.repositoryRevisions[binding.repositoryId]))
      return reject("ACTION_FORBIDDEN");
    return { actionRunId: result.id, status: result.status, outputDigest: result.outputDigest, actionReceiptId: result.receiptId };
  }
  const head = git.refs[branchName(field(args.branch))];
  const key = field(args.actionId);
  const row = await repo.get("mao_action_definitions", key);
  const rule = approved.find(a => a.id === key && a.sourceRevision === head);
  if (!row || !rule || !head || args.expectedHead !== head || row.revision !== args.expectedRevision ||
      row.payload.projectId !== binding.projectId || row.payload.environment !== environment ||
      op !== "mao.action.execute" && op !== rule.kind + ".run") return reject("ACTION_FORBIDDEN");
  const definition = validateActionDefinition({ ...row.payload, id: key });
  // Pin both executable recipe and source. The guest never supplies argv, a working directory or an environment.
  if (hash(definition) !== rule.digest) return reject("ACTION_DRIFT");
  const current = await host.actions.start(definition, { actor: actor.role === "foreman" ? "foreman" : "professor",
    input: { intent, environmentRevision: s.environmentRevision }, repositoryRevisions: { [binding.repositoryId]: head } });
  const run = await host.actions.execute(current.id, definition);
  return { actionRunId: run.id, status: run.status, actionReceiptId: run.receiptId, outputDigest: run.outputDigest };
}

async function gitCommand(repo: Repo, actor: Actor, op: string, args: Data, s: Scoped, intent: string, host: EngineeringHost) {
  const { gateway, binding, remote, git } = s;
  const write = engineeringOperations[op].write;
  const projectId = binding.projectId;
  const verify = () => authorize(repo, actor, op, projectId, write ? "repository.write" : "repository.read");
  await verify();
  if (op === "git.status") return { repositoryId: binding.repositoryId, revision: git.generation, defaultBranch: remote.defaultBranch,
    branches: Object.entries(git.refs).filter(([ref]) => ref.startsWith("refs/heads/")).map(([ref,head]) => ({branch:ref.slice(11),head})) };
  const branch = field(op === "git.diff" ? args.to : args.branch);
  const ref = branchName(branch);
  const head = op === "git.branch" ? git.refs[branchName(remote.defaultBranch)] : git.refs[ref];
  if (!head || !gitOid.test(head)) return reject("BRANCH_NOT_FOUND");
  if (write) {
    writable(s, branch);
    if (args.expectedRevision !== git.generation || args.expectedHead !== head) return reject("REVISION_CONFLICT");
  }
  if (op === "git.push") {
    const grant = assertExternalGitGrant({ grant: binding.pushGrant, repository: remote, action: "write", now: repo.now().getTime() });
    if (grant.professorId !== actor.principalId || grant.repository !== remote.name || grant.owner !== remote.owner ||
        !grant.grantedBy || !grant.expiresAt || !git.remote?.write || git.remote.sshRevoked) return reject("PUSH_FORBIDDEN");
    const connections = new GitConnections(gateway, host.secret, gateway.root, gateway.http, host.gitOptions);
    const expectedRemoteOid = args.expectedRemoteOid;
    if (expectedRemoteOid !== null && (typeof expectedRemoteOid !== "string" || !gitOid.test(expectedRemoteOid))) reject("INPUT_INVALID");
    if (args.effectId) {
      const delivery = await gateway.db.query("SELECT * FROM management_git_deliveries WHERE effect_id=?").get(field(args.effectId));
      if (!delivery || delivery.repo_id !== git.id || delivery.branch !== ref || delivery.target_oid !== head) return reject("PUSH_FORBIDDEN");
    }
    await verify();
    const push = await connections.manage(args.effectId ? "reconcile" : "push", git, intent, {
      branch, oid: head, expectedRemoteOid, ...(args.effectId ? { effectId: args.effectId } : {}),
    }, "") as { status: string; effectId: string };
    return { branch, head, status: push.status, effectId: push.effectId };
  }
  return GitProjection.with(gateway.blob, git, async projection => {
    const source = projection.repository;
    if (op === "code.read") {
      const path = args.path === undefined ? undefined : pathOf(args.path);
      const files = await source.files(head, path ? [path] : undefined);
      if (!path) return { branch, head, paths: [...files.keys()].filter(p => !p.split("/").some(part => restrictedPath.test(part))) };
      const entry = files.get(path);
      if (entry?.kind !== "blob" || !entry.data || entry.data.length > 512 * 1024) return reject("FILE_UNAVAILABLE");
      const text = new TextDecoder("utf8", { fatal: true }).decode(entry.data);
      if (secretContent.test(text) || sanitizeDelegationBody(text) !== text) return reject("FILE_FORBIDDEN");
      return { branch, head, path, content: text, digest: digestBytes(entry.data) };
    }
    if (op === "git.diff") {
      const from = git.refs[branchName(field(args.from))];
      if (!from) return reject("BRANCH_NOT_FOUND");
      const files = (await source.diffTree(from, head)).map(f => ({ path: f.path, status: f.status, before: f.before?.oid ?? null, after: f.after?.oid ?? null }));
      return { from, head, files, diffDigest: hash(files) };
    }
    if (op === "code.edit") {
      changesOf(args.changes);
      const content = canonicalBytes(args.changes);
      const patchDigest = digestBytes(content);
      if (await gateway.blob.put(content, patchDigest) !== patchDigest) return reject("CAS_FAILED");
      return { branch, head, patchDigest, revision: git.generation };
    }
    let next = head;
    if (op === "git.commit") {
      const stage = (await repo.get("mao_action_receipts", field(args.stageReceiptId)))?.payload;
      const result = stage?.result as Data | undefined;
      if (stage?.step !== "code.edit" || stage.projectId !== projectId || stage.repositoryId !== binding.repositoryId ||
          stage.principalId !== actor.principalId || stage.effectState !== "completed" ||
          result?.branch !== branch || result.head !== head || result.revision !== git.generation) return reject("STAGE_CONFLICT");
      const patch = await gateway.blob.get(field(result.patchDigest));
      if (digestBytes(patch) !== result.patchDigest) return reject("STAGE_CONFLICT");
      const files = new Map<string,Uint8Array>(), modes = new Map<string,boolean>(), links = new Map<string,string>();
      for (const [path, file] of await source.checkoutFiles(head)) {
        if (file.kind === "gitlink") links.set(path, file.oid);
        else if (file.kind === "blob" && file.data) { files.set(path, file.data); modes.set(path, file.mode === "100755"); }
        else reject("UNSUPPORTED_SOURCE");
      }
      for (const [path, text] of changesOf(JSON.parse(new TextDecoder().decode(patch)))) {
        if (links.has(path)) reject("UNSUPPORTED_SOURCE");
        if (text === null) files.delete(path);
        else files.set(path, Buffer.from(text));
      }
      validateFileNames([...files.keys(),...links.keys()]);
      const tree = (await source.readCommit(await projection.exportRevision(files, intent, [head], modes, links))).tree;
      next = await source.commit({ tree, parents: [head], message: field(args.message, 1024),
        author: "MAO Performance <perf@factory.invalid> " + Math.floor(repo.now().getTime()/1000) + " +0000" });
    } else if (op !== "git.branch") return reject("OPERATION_FORBIDDEN");
    await source.refs.update(ref, next, op === "git.branch" ? null : head);
    const candidate = await projection.snapshot("push");
    await verify();
    const saved = await gateway.publish(git, candidate, op, intent, actor.principalId, async (_db, live) => {
      if (live.generation !== git.generation) reject("REVISION_CONFLICT");
    });
    return { branch, head: next, revision: saved.result.generation };
  });
}

async function dispatch(repo: Repo, actor: Actor, op: string, args: Data, intent: string, host?: EngineeringHost): Promise<Data> {
  const projectId = field(args.projectId);
  if (op === "production.read") {
    await authorize(repo, actor, op, projectId, "production.read");
    const environments = (await repo.list("project_environments", "project_id=?", [projectId]))
      .filter(row => row.payload.kind === "production")
      .map(row => ({ id: row.id, status: row.status, revision: row.revision, enabled: row.payload.enabled === true }));
    return { projectId, environments };
  }
  if (op === "professor.message") {
    await authorize(repo, actor, op, projectId, "professor.message");
    const sent = await deliverProfessorMessage(repo, actor, field(args.recipientPrincipalId), field(args.body, 16_000),
      { projectId, idempotencyKey: intent, now: repo.now().toISOString() });
    return { messageId: sent.messageId, delegationId: sent.delegationId, status: sent.status };
  }
  if (op === "expert.meeting") {
    await authorize(repo, actor, op, projectId, "professor.meeting");
    if (actor.role === "professor" && args.proposerProfessorId !== undefined) return reject("PROPOSER_FORBIDDEN");
    const proposerProfessorId = actor.role === "professor" ? actor.professorId! : field(args.proposerProfessorId);
    const proposer = await repo.get("professor_agents", proposerProfessorId);
    if (proposer?.status !== "active" || proposer.payload.scope === "project" && proposer.payload.projectId !== projectId)
      return reject("PROPOSER_FORBIDDEN");
    const { handleProfessorDevelopmentHttp } = await import("./professor-development-http");
    const path = "/api/v1/expert-meetings";
    const request = new Request("http://localhost" + path, { method: "POST", body: JSON.stringify({
      id: intent, projectId, proposerProfessorId, topic: field(args.topic, 1024), workItemId: field(args.workItemId),
    }) });
    const response = await handleProfessorDevelopmentHttp(request, path, { ...actor, scoped: true, projects: new Set([projectId]) },
      repo, (body,status = 200) => Response.json(body,{status}), "/api/v1");
    if (!response?.ok) return reject("MEETING_FAILED");
    const meeting = await response.json() as { id: string; revision: number; status: string };
    return { meetingId: meeting.id, revision: meeting.revision, status: meeting.status };
  }
  if (!host) return reject("HOST_UNAVAILABLE");
  if (op.startsWith("research.")) {
    const gateway = host.research?.();
    if (!gateway) return reject("RESEARCH_UNAVAILABLE");
    const taskId = op === "research.search" ? "perf-research:" + intent : field(args.taskId);
    const { handleResearchProfessorHttp } = await import("./research-professor-http");
    const ask = async (suffix: string, input?: Data): Promise<Data> => {
      const request = new Request("http://localhost/api/v1/research/tasks" + suffix,
        input ? { method: "POST", body: JSON.stringify(input) } : {});
      const response = await handleResearchProfessorHttp(request, { repository: repo,
        principal: { ...actor, projects: new Set([projectId]), scoped: true },
        researchProfessorId: actor.principalId, researchGateway: gateway, now: () => repo.now().toISOString() });
      if (!response?.ok) return reject("RESEARCH_FAILED");
      return sanitizeDelegationMetadata(await response.json()) as Data;
    };
    if (op === "research.search") {
      const query = field(args.query, 1000);
      const maxResults = args.maxResults ?? 10;
      if (typeof maxResults !== "number" || !Number.isSafeInteger(maxResults) || maxResults < 1 || maxResults > 20)
        return reject("INPUT_INVALID");
      await ask("", { id: taskId, question: query, searchScope: ["performance"], projectId, direct: actor.role === "foreman",
        requestId: intent });
      const response = await ask("/" + taskId + "/search", { query, maxResults });
      return { taskId, sources: response.sources };
    }
    const task = await repo.get("research_tasks", taskId);
    if (task?.payload.projectId !== projectId || actor.role !== "foreman" && task.payload.researchProfessorId !== actor.principalId)
      return reject("RESEARCH_FORBIDDEN");
    const route = "/" + encodeURIComponent(taskId);
    if (op === "research.read") return { taskId, ...await ask(route + "/sources") };
    const source = await repo.get("research_sources", field(args.sourceId));
    if (source?.payload.taskId !== taskId || source.payload.sourceKind !== "search_result") return reject("RESEARCH_FORBIDDEN");
    const response = await ask(route + "/fetch", { url: field(source.payload.url, 2048), method: "GET", maxBytes: 512 * 1024 });
    return { taskId, source: response.source, result: response.result };
  }
  const action = ["build.run", "test.run", "mao.action.read", "mao.action.execute"].includes(op);
  const s = await scope(repo, host, projectId, field(args.repositoryId), !action && engineeringOperations[op].write);
  return action ? act(repo, actor, host, op, args, s, intent) : gitCommand(repo, actor, op, args, s, intent, host);
}

/** Reserve before external work. Interrupted and indeterminate commands never replay effects. */
export async function engineeringCommand(repo: Repo, actor: Actor, op: string, args: Data, host = hosts.get(repo.stateDatabase())) {
  if (!Object.hasOwn(engineeringOperations, op)) return reject("OPERATION_FORBIDDEN");
  const contract = engineeringOperations[op];
  const allowed = new Set([...contract.required, ...contract.optional]);
  if (!args || Object.keys(args).some(key => !allowed.has(key)) || contract.required.some(key => !Object.hasOwn(args, key)))
    return reject("INPUT_INVALID");
  const projectId = field(args.projectId);
  await authorize(repo, actor, op, projectId);
  if (op === "project.upload" || op === "ssh.machine.call") {
    const { performanceSshCommand } = await import("./ssh-machine-http");
    return performanceSshCommand(repo, actor, op, args);
  }
  if (!contract.write) return dispatch(repo, actor, op, args, "", host);
  const requestId = field(args.requestId);
  const principalId = actor.principalId;
  const id = "perf-engineering:" + hash([projectId, principalId, requestId]).slice(7);
  const commandDigest = hash([op, args]);
  const base = { projectId, principalId, principalKind: actor.role, requestId, commandDigest,
    ...(args.repositoryId ? { repositoryId: field(args.repositoryId) } : {}), runId: actor.runId ?? actor.foremanInboxId ?? id,
    ...(actor.generation ? { generation: actor.generation } : {}), step: op, receiptId: id };
  const persist = async (tx: Repo, effectState: string, result: Data, revision: number) => {
    const clean = JSON.parse(JSON.stringify(result)) as Data;
    const at = tx.now().toISOString();
    const payload = { ...base, effectState, result: clean, outputDigest: hash(clean), revision, updatedAt: at };
    const receipt = { ...payload, digest: hash(payload) };
    await tx.saveActionReceipt({ id, status: effectState, revision, payload: receipt, createdAt: at, updatedAt: at });
    await tx.saveProfessorAuditEvent({ id: id + ":" + revision, status: effectState, revision, createdAt: at, updatedAt: at,
      payload: { ...base, actorId: principalId, action: op, target: args.repositoryId ?? projectId, afterRevision: revision, digest: receipt.digest } });
    return { result: clean, receipt };
  };
  const replay = await withReviewTransaction(repo, async tx => {
    const prior = await tx.get("mao_action_receipts", id);
    if (prior) {
      if (prior.payload.commandDigest !== commandDigest) return reject("REQUEST_CONFLICT");
      if (prior.payload.effectState !== "completed") return reject("RECONCILE_REQUIRED");
      return { receipt: prior.payload, result: prior.payload.result as Data };
    }
    await persist(tx, "running", {}, 1);
  });
  if (replay) return replay;
  let result: Data;
  try {
    result = await dispatch(repo, actor, op, args, id, host);
  } catch (error) {
    const code = error instanceof Error && /^[A-Z_]{2,100}$/.test(error.message) ? error.message : "ENGINEERING_COMMAND_FAILED";
    await withReviewTransaction(repo, tx => persist(tx, "blocked", { code }, 2));
    throw new Error(code);
  }
  const effect = ["uncertain", "unknown"].includes(String(result.status)) ? "unknown" :
    ["failed", "cancelled"].includes(String(result.status)) ? "failed" : "completed";
  return withReviewTransaction(repo, tx => persist(tx, effect, result, 2));
}
