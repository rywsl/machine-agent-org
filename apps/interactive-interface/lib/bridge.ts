import "server-only";

import type {
  InteractiveInterfaceOperation,
  InteractiveInterfaceOperationResult,
  InteractiveInterfaceSnapshot,
} from "@/types/contracts";

export type InteractiveInterfaceActor = {
  subject: string;
  role: "admin" | "foreman" | "operator" | "viewer";
  businessSystemIds?: string[];
};

export interface InteractiveInterfaceBridge {
  getSnapshot(interfaceId: string, actor: InteractiveInterfaceActor, authorization?: string): Promise<InteractiveInterfaceSnapshot>;
  execute(
    interfaceId: string,
    actor: InteractiveInterfaceActor,
    operation: InteractiveInterfaceOperation,
    authorization?: string,
  ): Promise<InteractiveInterfaceOperationResult>;
  events(interfaceId: string, actor: InteractiveInterfaceActor, signal?: AbortSignal, authorization?: string): Promise<Response>;
}

export class InteractiveInterfaceControlPlaneError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = "InteractiveInterfaceControlPlaneError";
  }
}

const controlPlaneUrl = process.env.MAO_CONTROL_PLANE_URL?.replace(/\/$/, "");
const controlPlaneToken = process.env.MAO_CONTROL_PLANE_TOKEN;

function headers(authorization?: string): HeadersInit {
  const effectiveAuthorization = process.env.MAO_INTERFACE_FORWARD_AUTH === "1"
    ? authorization
    : controlPlaneToken ? `Bearer ${controlPlaneToken}` : undefined;
  return {
    accept: "application/json",
    "content-type": "application/json",
    ...(effectiveAuthorization ? { authorization: effectiveAuthorization } : {}),
  };
}

async function controlPlaneRequest<T>(path: string, init: RequestInit, authorization?: string): Promise<T> {
  if (!controlPlaneUrl) {
    throw new Error("MAO_CONTROL_PLANE_URL is not configured");
  }
  const response = await fetch(`${controlPlaneUrl}${path}`, {
    ...init,
    headers: { ...headers(authorization), ...(init.headers ?? {}) },
    cache: "no-store",
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    let code = `CONTROL_PLANE_${response.status}`;
    let message = detail.slice(0, 240);
    try {
      const parsed = JSON.parse(detail) as { code?: unknown; message?: unknown };
      if (typeof parsed.code === "string") code = parsed.code;
      if (typeof parsed.message === "string") message = parsed.message;
    } catch { /* preserve the raw response text */ }
    throw new InteractiveInterfaceControlPlaneError(response.status, code, message || code);
  }
  return response.json() as Promise<T>;
}

/**
 * The server-only transport boundary for one interactive interface.
 *
 * The control-plane endpoint is intentionally kept behind this module. Page
 * code and browser bundles should never receive a Machine URL or control-plane
 * credential. A local fixture can replace this bridge in tests.
 */
export function createHttpInteractiveInterfaceBridge(): InteractiveInterfaceBridge {
  return {
    getSnapshot: (interfaceId, actor, authorization) => controlPlaneRequest<InteractiveInterfaceSnapshot>(
      `/api/v1/interactive-interfaces/${encodeURIComponent(interfaceId)}/snapshot`,
      { method: "POST", body: JSON.stringify({ actor }) },
      authorization,
    ),
    execute: (interfaceId, actor, operation, authorization) => controlPlaneRequest<InteractiveInterfaceOperationResult>(
      `/api/v1/interactive-interfaces/${encodeURIComponent(interfaceId)}/operations`,
      { method: "POST", body: JSON.stringify({ actor, ...operation }) },
      authorization,
    ),
    events: async (interfaceId, actor, signal, authorization) => {
      if (!controlPlaneUrl) throw new Error("MAO_CONTROL_PLANE_URL is not configured");
      const response = await fetch(`${controlPlaneUrl}/api/v1/interactive-interfaces/${encodeURIComponent(interfaceId)}/events`, {
        method: "GET",
        headers: { ...headers(authorization), "x-mao-interface-actor": actor.subject },
        cache: "no-store",
        signal,
      });
      if (!response.ok) {
        const detail = await response.text().catch(() => "");
        throw new InteractiveInterfaceControlPlaneError(response.status, `CONTROL_PLANE_${response.status}`, detail.slice(0, 240));
      }
      return response;
    },
  };
}

let bridge: InteractiveInterfaceBridge | undefined;

export function getInteractiveInterfaceBridge(): InteractiveInterfaceBridge {
  return bridge ??= createHttpInteractiveInterfaceBridge();
}

export function setInteractiveInterfaceBridgeForTests(value: InteractiveInterfaceBridge | undefined): void {
  bridge = value;
}

