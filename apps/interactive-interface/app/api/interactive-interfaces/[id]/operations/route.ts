import { NextResponse } from "next/server";
import { getInteractiveInterfaceBridge, InteractiveInterfaceControlPlaneError } from "../../../../../lib/bridge";
import { actorFromRequest, forwardedAuthorization } from "../../../../../lib/session";
import type { InteractiveInterfaceOperation } from "../../../../../types/contracts";

export const dynamic = "force-dynamic";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const input = await request.json().catch(() => null) as Partial<InteractiveInterfaceOperation> | null;
  if (!input || typeof input.operation !== "string" || typeof input.requestId !== "string" || !input.requestId) {
    return NextResponse.json({ code: "INTERACTIVE_INTERFACE_OPERATION_INVALID" }, { status: 400 });
  }
  try {
    const result = await getInteractiveInterfaceBridge().execute(id, actorFromRequest(request), {
      operation: input.operation,
      requestId: input.requestId,
      ...(input.args && { args: input.args }),
      ...(input.bindingId && { bindingId: input.bindingId }),
      ...(input.productionUnitId && { productionUnitId: input.productionUnitId }),
      ...(input.machineId && { machineId: input.machineId }),
      ...(input.instanceRef && { instanceRef: input.instanceRef }),
      ...(input.apiRevision && { apiRevision: input.apiRevision }),
    }, forwardedAuthorization(request));
    return NextResponse.json(result, { status: result.state === "accepted" ? 202 : result.state === "failed" ? 409 : 200, headers: { "cache-control": "no-store" } });
  } catch (error) {
    const status = error instanceof InteractiveInterfaceControlPlaneError ? error.status : 502;
    const code = error instanceof InteractiveInterfaceControlPlaneError ? error.code : "INTERACTIVE_INTERFACE_BRIDGE_FAILED";
    return NextResponse.json({ code, message: error instanceof Error ? error.message : "操作失败" }, { status, headers: { "cache-control": "no-store" } });
  }
}
