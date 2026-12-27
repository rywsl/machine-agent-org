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
  getSnapshot(interfaceId: string, actor: InteractiveInterfaceActor): Promise<InteractiveInterfaceSnapshot>;
  execute(
    interfaceId: string,
    actor: InteractiveInterfaceActor,
    operation: InteractiveInterfaceOperation,
  ): Promise<InteractiveInterfaceOperationResult>;
}

const controlPlaneUrl = process.env.MAO_CONTROL_PLANE_URL?.replace(/\/$/, "");
const controlPlaneToken = process.env.MAO_CONTROL_PLANE_TOKEN;

function headers(): HeadersInit {
  return {
    accept: "application/json",
    "content-type": "application/json",
    ...(controlPlaneToken ? { authorization: `Bearer ${controlPlaneToken}` } : {}),
  };
}

async function controlPlaneRequest<T>(path: string, init: RequestInit): Promise<T> {
  if (!controlPlaneUrl) {
    throw new Error("MAO_CONTROL_PLANE_URL is not configured");
  }
  const response = await fetch(`${controlPlaneUrl}${path}`, {
    ...init,
    headers: { ...headers(), ...(init.headers ?? {}) },
    cache: "no-store",
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(`CONTROL_PLANE_${response.status}${detail ? `: ${detail.slice(0, 240)}` : ""}`);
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
    getSnapshot: (interfaceId, actor) => controlPlaneRequest<InteractiveInterfaceSnapshot>(
      `/api/v1/interactive-interfaces/${encodeURIComponent(interfaceId)}/snapshot`,
      { method: "POST", body: JSON.stringify({ actor }) },
    ),
    execute: (interfaceId, actor, operation) => controlPlaneRequest<InteractiveInterfaceOperationResult>(
      `/api/v1/interactive-interfaces/${encodeURIComponent(interfaceId)}/operations`,
      { method: "POST", body: JSON.stringify({ actor, ...operation }) },
    ),
  };
}

let bridge: InteractiveInterfaceBridge | undefined;

export function getInteractiveInterfaceBridge(): InteractiveInterfaceBridge {
  return bridge ??= createHttpInteractiveInterfaceBridge();
}

export function setInteractiveInterfaceBridgeForTests(value: InteractiveInterfaceBridge | undefined): void {
  bridge = value;
}
