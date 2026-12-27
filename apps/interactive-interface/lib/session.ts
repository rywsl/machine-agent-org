import "server-only";

import type { InteractiveInterfaceActor } from "@/lib/bridge";

function configuredActor(): InteractiveInterfaceActor {
  const raw = process.env.MAO_INTERFACE_ACTOR_JSON?.trim();
  if (raw) {
    try {
      const value = JSON.parse(raw) as Partial<InteractiveInterfaceActor>;
      if (typeof value.subject === "string" && ["admin", "foreman", "operator", "viewer"].includes(String(value.role))) {
        return {
          subject: value.subject,
          role: value.role as InteractiveInterfaceActor["role"],
          ...(Array.isArray(value.businessSystemIds) ? { businessSystemIds: value.businessSystemIds.filter((item): item is string => typeof item === "string" && item.length > 0) } : {}),
        };
      }
    } catch { /* use the read-only server identity */ }
  }
  return { subject: "interactive-interface-server", role: "viewer" };
}

/** Browser-provided role and subject headers are deliberately ignored. The
 * Next process uses its server-side actor configuration and the MAO Bearer
 * credential to let the control plane perform the authoritative scope check. */
export function actorFromRequest(_request: Request): InteractiveInterfaceActor {
  return configuredActor();
}

/**
 * Opt-in forwarding for deployments where the reverse proxy authenticates each
 * browser request with a MAO bearer token. The token is kept in the server-side
 * request header and is never included in the actor JSON body. When forwarding
 * is enabled, missing or malformed credentials are left absent so the control
 * plane can reject the request instead of silently falling back to a shared
 * server identity.
 */
export function forwardedAuthorization(request: Request): string | undefined {
  if (process.env.MAO_INTERFACE_FORWARD_AUTH !== "1") return undefined;
  const value = request.headers.get("authorization")?.trim();
  return value && /^Bearer [^\s]{1,4096}$/i.test(value) ? value : undefined;
}
