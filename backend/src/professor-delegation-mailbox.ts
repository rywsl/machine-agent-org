import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import mailboxClient from "./foreman-mailbox-client.mjs" with { type: "text" };
import mailboxBridge from "./objective-worker-mcp-bridge.mjs" with { type: "text" };
import { CtlServer, type CtlHandler } from "./legacy/factoryctl";
import { operatorMailboxTarget } from "./platform-contract";
import { professorDelegationToolIds } from "./professor-catalog";
import type { ProfessorDevelopmentRepository } from "./professor-development-store";
import { professorMailboxHelper } from "./professor-mailbox-permission";
import type { ProfessorTurnContext } from "./professor-runtime";

type Tool = typeof professorDelegationToolIds[number];
const inputs: Record<Tool, string> = {
  "delegation.inbox": "", "delegation.outbox": "", "delegation.search": "keyword?,status?,taskId?,workItemId?,professorId?,from?,to?",
  "delegation.get": "delegationId", "delegation.reply": "delegationId,replyId?,format?:structured",
  "delegation.lineage": "delegationId,direction?,depth?", "delegation.context": "delegationId",
  "delegation.evidence": "delegationId", "delegation.history": "delegationId",
  "delegation.followup": "delegationId,replyId,question,requestId", "delegation.receipt": "receiptId",
  "delegation.create": "recipientPrincipalId,body,dependencies?,requestId",
};

async function enabledTools(repository: ProfessorDevelopmentRepository, professorId: string) {
  const bindings = await repository.list("professor_tool_bindings", "professor_id=? AND status=?", [professorId, "active"]);
  return professorDelegationToolIds.filter(op => bindings.some(({ payload }) => payload.enabled === true
    && payload.professorId === professorId && payload.toolId === op
    && payload.permission === (op === "delegation.create" || op === "delegation.followup" ? "execute" : "read")));
}

type ProfessorMailbox = { root?: string; mcp?: boolean; env: Record<string, string>; contract: string; close(): Promise<void> };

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
      name: "mailbox", description: "Run one Professor delegation command", inputSchema: {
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
  const tools = await enabledTools(repository, professorId);
  if (!tools.length) return empty;
  signal.throwIfAborted();
  const actor = { role: "professor" as const, professorId, principalId: professorId, projectId, runId, generation, leaseToken };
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
          if (!active || signal.aborted || !tools.includes(op as Tool) || args.projectId !== undefined && args.projectId !== projectId
            || op !== "delegation.search" && (Object.hasOwn(args, "professorId") || Object.hasOwn(args, "senderPrincipalId"))
            || ["actor", "senderId", "senderPrincipalKind", "principalId", "principalKind", "runId", "generation", "leaseToken"]
              .some(key => Object.hasOwn(args, key))) return denied("DELEGATION_FORBIDDEN");
          // delegationCommand rechecks the live grant, binding and run lease on every call.
          const { delegationCommand } = await import("./delegation-service");
          const result = await delegationCommand(repository, actor, op, { ...args, projectId, requestId: args.requestId ?? id },
            { dispatch: context.dispatchDelegation });
          if (Buffer.byteLength(JSON.stringify(result)) > 1024 * 1024) return denied("DELEGATION_PAGE_TOO_LARGE");
          return { id, ok: true, result, error: null };
        } catch (error) {
          return denied(error instanceof Error && /^DELEGATION_[A-Z_]{1,70}$/.test(error.message) ? error.message : "DELEGATION_REQUEST_FAILED");
        }
      },
    };
    const server = new CtlServer(root, mcp ? mailboxProtocol(commands) : commands, { responseMode: 0o644 });
    const target = options.containerImage ? operatorMailboxTarget : root;
    const helper = professorMailboxHelper(root, !!options.containerImage);
    const contract = [
      (mcp ? "mao_professor.mailbox({op,args})" : `bun "${helper}" <operation> '<JSON object>'`) + " → {ok,result,error}; limit?, cursor? ← nextCursor",
      tools.map(op => `${op}(${inputs[op]})`).join(" "),
    ].join("\n");
    void server.start();
    return {
      root, mcp, env: { MAO_PROFESSOR_MAILBOX: target }, contract,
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
