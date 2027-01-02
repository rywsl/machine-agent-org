import type { VaultAccess } from "./vault";
import type { ReleasePipelineAdapter } from "./factory-release-pipeline";

type HostConfig = Required<Pick<ReleasePipelineAdapter, "resolveEvidence" | "authorizeLease">> & {
  endpoint: string;
  vault: Pick<VaultAccess, "get">;
  credentialRef: string;
  timeoutMs?: number;
};

/** Only the host supplies the endpoint and credential. No redirects, no
 * caller-selected URLs and no Vault references in the remote command body. */
export function createHttpReleaseAdapter(config: HostConfig): ReleasePipelineAdapter {
  const base = new URL(config.endpoint);
  const loopback = ["127.0.0.1", "[::1]"].includes(base.hostname);
  if ((base.protocol !== "https:" && !(loopback && base.protocol === "http:")) ||
      base.username || base.password || base.search || base.hash || !config.credentialRef.startsWith("vault://"))
    throw new Error("RELEASE_HOST_CONFIG_INVALID");
  if (!base.pathname.endsWith("/")) base.pathname += "/";
  const { credentialRef, vault, authorizeLease, resolveEvidence } = config;
  const exchange = async (route: string, requestId: string, generation: number, body?: Record<string, unknown>, candidateDigest?: string) => {
    const credential = vault.get(credentialRef);
    if (!credential) throw new Error("RELEASE_CREDENTIAL_MISSING");
    const response = await fetch(new URL(route, base), {
      method: body ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(config.timeoutMs ?? 15_000),
      headers: { authorization: "Bearer " + credential, "content-type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!response.ok) throw new Error("RELEASE_REMOTE_UNCONFIRMED");
    const result = await response.json() as Record<string, unknown>;
    if (result.requestId !== requestId || result.generation !== generation || (candidateDigest && result.candidateDigest !== candidateDigest) ||
        typeof result.receiptId !== "string" || typeof result.receiptDigest !== "string")
      throw new Error("RELEASE_REMOTE_RECEIPT_MISMATCH");
    return { receiptId: result.receiptId, receiptDigest: result.receiptDigest, outcome: result.outcome };
  };
  return {
    resolveEvidence,
    authorizeLease: async fence => Boolean(vault.get(credentialRef)) && await authorizeLease(fence),
    async publish(candidate, attempt) {
      const result = await exchange("publish", attempt.requestId, attempt.expectedGeneration, {
        requestId: attempt.requestId, generation: attempt.expectedGeneration, candidate, leaseToken: attempt.leaseToken,
        previousPublicationId: attempt.previousPublicationId,
      }, candidate.candidateDigest);
      if (result.outcome !== "published") throw new Error("RELEASE_REMOTE_UNCONFIRMED");
      return result;
    },
    async reconcile(candidate, attempt) {
      const { requestId, expectedGeneration: generation } = attempt;
      const { candidateDigest, projectId } = candidate;
      const query = new URLSearchParams({ projectId, requestId, generation: String(generation), candidateDigest });
      const result = await exchange("status?" + query, requestId, generation, undefined, candidateDigest);
      const outcome = result.outcome;
      if (outcome !== "published" && outcome !== "failed" && outcome !== "unknown") throw new Error("RELEASE_REMOTE_UNCONFIRMED");
      return { ...result, requestId, generation, candidateDigest, outcome };
    },
    async rollback(previous, current, action) {
      const result = await exchange("rollback", action.id, action.targetGeneration, {
        action, previous, currentPublicationId: current.id,
      }, previous.candidateDigest);
      if (result.outcome !== "rolled_back") throw new Error("RELEASE_REMOTE_UNCONFIRMED");
      return result;
    },
    async emergency(action) {
      const result = await exchange("emergency", action.id, action.targetGeneration, { action });
      if (result.outcome !== "applied") throw new Error("RELEASE_REMOTE_UNCONFIRMED");
      return result;
    },
    async reconcileEmergency(action, target) {
      const { id: requestId, projectId, targetId, targetGeneration: generation } = action;
      const query = new URLSearchParams({ projectId, requestId, targetId, generation: String(generation), action: action.action });
      const result = await exchange("emergency/status?" + query, requestId, generation, undefined, target?.candidateDigest);
      const outcome = result.outcome === "rolled_back" && action.action === "rollback" ? "applied" : result.outcome;
      if (outcome !== "applied" && outcome !== "failed" && outcome !== "unknown") throw new Error("RELEASE_REMOTE_UNCONFIRMED");
      return { ...result, requestId, generation, outcome };
    },
  };
}
