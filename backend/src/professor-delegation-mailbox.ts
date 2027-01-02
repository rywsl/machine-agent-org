import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import mailboxClient from "./foreman-mailbox-client.mjs" with { type: "text" };
import mailboxBridge from "./objective-worker-mcp-bridge.mjs" with { type: "text" };
import { CtlServer, type CtlHandler } from "./legacy/factoryctl";
import { operatorMailboxTarget } from "./platform-contract";
import { professorDelegationToolIds, professorPerfEngineeringToolIds, professorPerfToolIds,
  validateProfessorToolBinding, type ProfessorToolBinding } from "./professor-catalog";
import { perfOperations } from "./performance-contract";
import { engineeringOperations, professorEngineeringOperations } from "./performance-engineering-contract";
import { delegationCommand, sanitizeDelegationMetadata } from "./delegation-service";
import { professorSupportToolIds, professorSupportToolInputs, professorSupportCommand } from "./professor-support-tools";
import type { ProfessorDevelopmentRepository } from "./professor-development-store";
import { professorMailboxHelper } from "./professor-mailbox-permission";
import type { ProfessorTurnContext } from "./professor-runtime";

const inputs: Record<typeof professorDelegationToolIds[number], string> = {
  "delegation.inbox": "", "delegation.outbox": "", "delegation.search": "keyword?,status?,taskId?,workItemId?,professorId?,from?,to?",
  "delegation.get": "delegationId", "delegation.reply": "delegationId,replyId?,format?:structured",
  "delegation.lineage": "delegationId,direction?,depth?", "delegation.context": "delegationId",
  "delegation.evidence": "delegationId", "delegation.history": "delegationId",
  "delegation.followup": "delegationId,replyId,question,requestId", "delegation.receipt": "receiptId",
  "delegation.create": "recipientPrincipalId,body,dependencies?,requestId",
};

async function enabledTools(repository: ProfessorDevelopmentRepository, professorId: string, frozen?: readonly string[]) {
  const [professor, bindings] = await Promise.all([
    repository.get("professor_agents", professorId),
    repository.list("professor_tool_bindings", "professor_id=? AND status=?", [professorId, "active"]),
  ]);
  const enabled = new Set<string>();
  for (const { payload } of bindings) {
    if (payload.enabled !== true || payload.professorId !== professorId) continue;
    const rawToolId = String(payload.toolId ?? "");
    if ((professorSupportToolIds as readonly string[]).includes(rawToolId)) {
      if (!frozen || frozen.includes(professorId + ":" + rawToolId)) enabled.add(rawToolId);
      continue;
    }
    const { toolId } = validateProfessorToolBinding(payload as ProfessorToolBinding);
    if (!frozen || frozen.includes(professorId + ":" + toolId)) enabled.add(toolId);
  }
  const tools = new Map<string, string>();
  for (const op of professorDelegationToolIds) if (enabled.has(op)) tools.set(op, inputs[op]);
  for (const op of professorSupportToolIds) if (enabled.has(op)) tools.set(op, professorSupportToolInputs[op]);
  if (professor?.payload.kind === "perf") {
    for (const op of [...professorPerfToolIds, ...professorPerfEngineeringToolIds]) {
      if (!enabled.has(op)) continue;
      const contract = professorPerfEngineeringToolIds.includes(op as typeof professorPerfEngineeringToolIds[number])
        ? professorEngineeringOperations[op]
        : perfOperations[op] ?? engineeringOperations[op];
      if (!contract) continue;
      const { required, optional } = contract;
      tools.set(op, [...required.filter(key => key !== "projectId"), ...optional.map(key => key + "?")].join(","));
    }
  }
  return tools;
}

type ProfessorMailbox = { root?: string; mcp?: boolean; operations?: string[]; env: Record<string, string>; contract: string; close(): Promise<void> };

// Windows' restricted-token Codex sandbox cannot write to a second root.
// Keep the same CtlServer and typed command contract behind one mailbox tool.
function mailboxProtocol(commands: CtlHandler): CtlHandler {
  let initialized = false;
  return { async handle(request) {
    if (request.op !== "mcp") return commands.handle(request);
    const { id, args } = request;
    const message = args.message as Record<string, any> | undefined;
    const rpc = (body: object | null) => ({ id, ok: true, error: null, result: {
      message: body && { jsonrpc: "2.0", id: message?.id ?? null, ...body },
    } });
    const invalid = () => rpc({ error: { code: -32600, message: "Invalid mailbox request" } });
    if (message?.jsonrpc !== "2.0" || typeof message.method !== "string") return invalid();
    if (message.id === undefined) return rpc(null);
    if (message.method === "initialize") {
      initialized = true;
      return rpc({ result: { protocolVersion: "2025-11-25", capabilities: { tools: {} },
        serverInfo: { name: "mao_professor", version: "1" } } });
    }
    if (!initialized) return invalid();
    if (message.method === "ping") return rpc({ result: {} });
    if (message.method === "tools/list") return rpc({ result: { tools: [{
      name: "mailbox", description: "Run one bound Professor command", inputSchema: {
        type: "object", properties: { op: { type: "string" }, args: { type: "object" } },
        required: ["op", "args"], additionalProperties: false,
      },
    }] } });
    if (message.method !== "tools/call" || message.params?.name !== "mailbox") return invalid();
    const value = message.params.arguments;
    if (typeof value?.op !== "string" || !value.args || typeof value.args !== "object" || Array.isArray(value.args)) return invalid();
    const response = await commands.handle({ id, op: value.op, args: value.args });
    return rpc({ result: { isError: !response?.ok, content: [{ type: "text", text: JSON.stringify(response) }] } });
  } };
}

/** A per-turn capability, never a project-wide bearer token. The guest can only
 * submit operation arguments. Actor, project, run and lease stay on the host. */
export async function openProfessorDelegationMailbox(context: ProfessorTurnContext,
  options: { factoryRoot?: string; containerImage?: string; mailboxMcp?: boolean } = {}): Promise<ProfessorMailbox> {
  const { repository, professorId, projectId, leaseToken, runId, generation, signal } = context;
  const empty = { env: {}, contract: "", close: async () => {} };
  if (!repository || !professorId || !projectId || !leaseToken) return empty;
  const tools = await enabledTools(repository, professorId, context.snapshot.toolBindingIds);
  if (!tools.size) return empty;
  signal.throwIfAborted();
  const actor = { role: "professor" as const, professorId, principalId: professorId, principalKind: "agent", projectId, runId, generation, leaseToken };
  let active = true;
  const root = mkdtempSync(join(tmpdir(), "mao-professor-"));
  try {
    if (!options.containerImage) mkdirSync(join(root, "workspace"), { mode: 0o700 });
    mkdirSync(join(root, "requests"), { mode: 0o1777 });
    if (options.containerImage) chmodSync(join(root, "requests"), 0o1777);
    mkdirSync(join(root, "responses"), { mode: 0o755 });
    writeFileSync(professorMailboxHelper(root, false), mailboxClient, { encoding: "utf8", mode: 0o644, flag: "wx" });
    const mcp = options.mailboxMcp && !options.containerImage;
    if (mcp) writeFileSync(join(root, "responses", "professor-bridge.mjs"), mailboxBridge, { encoding: "utf8", mode: 0o644, flag: "wx" });
    const commands: CtlHandler = {
      async handle({ id, op, args }) {
        const denied = (code: string) => ({ id, ok: false, result: null, error: { code, message: code } });
        try {
          const perf = op.startsWith("perf.") && Object.hasOwn(perfOperations, op) ? perfOperations[op] : undefined;
          const support = (professorSupportToolIds as readonly string[]).includes(op);
          if (!active || signal.aborted || !tools.has(op) || args.projectId !== undefined && args.projectId !== projectId
            || op !== "delegation.search" && (Object.hasOwn(args, "professorId") || Object.hasOwn(args, "senderPrincipalId"))
            || ["runId", "generation"].some(key => Object.hasOwn(args, key) && !perf?.required.includes(key) && !perf?.optional.includes(key))
            || ["actor", "senderId", "senderPrincipalKind", "principalId", "principalKind", "leaseToken"]
              .some(key => Object.hasOwn(args, key))) return denied("DELEGATION_FORBIDDEN");
          if (perf) {
            const allowed = new Set([...perf.required, ...perf.optional]);
            if (Object.keys(args).some(key => !allowed.has(key))) return denied("PERF_FORBIDDEN");
            if (perf.required.some(key => key !== "projectId" && (!Object.hasOwn(args, key) || args[key] == null))
              || JSON.stringify(sanitizeDelegationMetadata(args)) !== JSON.stringify(args)) return denied("PERF_REQUEST_INVALID");
          }
          // Each command service rechecks the live binding, grant and host claim.
          // A benchmark's runId is a measured object, never the caller's identity.
          let result;
          if (perf) {
            const { performanceCommand } = await import("./performance-service");
            result = sanitizeDelegationMetadata(await performanceCommand(repository, actor, op, { ...args, projectId }));
          } else if (op.startsWith("delegation.")) {
            result = await delegationCommand(repository, actor, op, { ...args, projectId, requestId: args.requestId ?? id },
              { dispatch: context.dispatchDelegation });
          } else if (support) {
            result = await professorSupportCommand(repository, actor, op as typeof professorSupportToolIds[number], { ...args, projectId });
          } else {
            const { engineeringCommand } = await import("./performance-engineering");
            result = await engineeringCommand(repository, actor, op, { ...args, projectId });
          }
          if (Buffer.byteLength(JSON.stringify(result)) > 1024 * 1024) return denied("DELEGATION_PAGE_TOO_LARGE");
          return { id, ok: true, result, error: null };
        } catch (error) {
          return denied(error instanceof Error && /^(?:DELEGATION|PERF|PERFORMANCE|ENGINEERING|SSH|GIT|BENCHMARK|HUMAN_LOCK|REVIEW|COMMAND|LEARNING|SKILL_EVALUATION|CREATIVE_ADVISORY)_[A-Z_]{1,70}$/.test(error.message)
            ? error.message : "DELEGATION_REQUEST_FAILED");
        }
      },
    };
    const server = new CtlServer(root, mcp ? mailboxProtocol(commands) : commands, { responseMode: 0o644 });
    const target = options.containerImage ? operatorMailboxTarget : root;
    const helper = professorMailboxHelper(root, !!options.containerImage);
    const contract = [
      (mcp ? "mao_professor.mailbox({op,args})" : `bun "${helper}" <operation> '<JSON object>'`) + " → {ok,result,error}; limit?, cursor? ← nextCursor",
      Array.from(tools, ([op, fields]) => `${op}(${fields})`).join(" "),
    ].join("\n");
    void server.start();
    return {
      root, mcp, operations: [...tools.keys()], env: { MAO_PROFESSOR_MAILBOX: target }, contract,
      async close() {
        if (!active) return;
        active = false;
        try { await server.stop(); } finally { rmSync(root, { recursive: true, force: true, maxRetries: 3 }); }
      },
    };
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}
