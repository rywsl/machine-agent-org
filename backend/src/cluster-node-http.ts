import { ClusterNodeRegistry } from "./cluster-node-registry";
import { FactoryError } from "./legacy/errors";

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
const adminToken = (env: NodeJS.ProcessEnv) => env.MAO_CLUSTER_ADMIN_TOKEN?.trim();
const authorizedAdmin = (request: Request, env: NodeJS.ProcessEnv) => {
  const token = adminToken(env);
  return Boolean(token && request.headers.get("authorization") === `Bearer ${token}`);
};
export const clusterNodeApiPath = /^\/api\/(?:v1|async)\/cluster\/nodes(?:\/(invite|register|heartbeat|revoke|rotate|events))?$/;
export async function handleClusterNodeApi(request: Request, registry: ClusterNodeRegistry, env: NodeJS.ProcessEnv = process.env,
  hooks: { onNodeRevoked?: (nodeId: string, reason: string) => Promise<void> | void } = {}) {
  const url = new URL(request.url), match = clusterNodeApiPath.exec(url.pathname);
  if (!match) return json({ code: "NOT_FOUND" }, 404);
  const op = match[1];
  const body = request.method === "GET" ? {} : await request.json().catch(() => undefined);
  if (!body || typeof body !== "object" || Array.isArray(body)) return json({ code: "CLUSTER_NODE_REQUEST_INVALID" }, 400);
  try {
    if (op === "invite") {
      if (!authorizedAdmin(request, env)) return json({ code: "FORBIDDEN_ROLE" }, 403);
      const value = body as Record<string, unknown>;
      return json(registry.issue({ clusterId: String(value.clusterId ?? ""), expiresAt: String(value.expiresAt ?? ""), ...(value.allowedNodeId === undefined ? {} : { allowedNodeId: String(value.allowedNodeId) }) }), 201);
    }
    if (op === "register") {
      const value = body as Record<string, unknown>;
      return json(registry.register(String(value.inviteToken ?? value.token ?? ""), { nodeId: String(value.nodeId ?? ""), endpoint: String(value.endpoint ?? ""), ...(value.incarnation !== undefined ? { incarnation: Number(value.incarnation) } : {}), ...(value.metadata && typeof value.metadata === "object" && !Array.isArray(value.metadata) ? { metadata: value.metadata as Record<string, unknown> } : {}) }), 201);
    }
    if (op === "heartbeat") {
      const value = body as Record<string, unknown>;
      return json(registry.heartbeat(String(value.nodeId ?? ""), String(value.authToken ?? value.token ?? ""), { ...(value.incarnation !== undefined ? { incarnation: Number(value.incarnation) } : {}), ...(value.endpoint !== undefined ? { endpoint: String(value.endpoint) } : {}) }));
    }
    if (op === "revoke") {
      if (!authorizedAdmin(request, env)) return json({ code: "FORBIDDEN_ROLE" }, 403);
      const value = body as Record<string, unknown>; const nodeId = String(value.nodeId ?? ""), reason = String(value.reason ?? "revoked");
      registry.revoke(nodeId, reason); await hooks.onNodeRevoked?.(nodeId, reason); return json({ ok: true });
    }
    if (op === "rotate") {
      const value = body as Record<string, unknown>; return json(registry.rotateCredential(String(value.nodeId ?? ""), String(value.authToken ?? value.token ?? "")));
    }
    if (op === "events") {
      if (!authorizedAdmin(request, env)) return json({ code: "FORBIDDEN_ROLE" }, 403);
      return json({ events: registry.events(url.searchParams.get("clusterId") ?? undefined) });
    }
    if (request.method !== "GET") return json({ code: "METHOD_NOT_ALLOWED" }, 405);
    if (!authorizedAdmin(request, env)) return json({ code: "FORBIDDEN_ROLE" }, 403);
    return json({ nodes: registry.list(url.searchParams.get("clusterId") ?? undefined) });
  } catch (error) {
    if (error instanceof FactoryError) return json({ code: error.code, message: error.message }, 409);
    return json({ code: "CLUSTER_NODE_REQUEST_INVALID" }, 400);
  }
}
