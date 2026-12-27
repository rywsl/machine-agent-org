import { NextResponse } from "next/server";
import { getInteractiveInterfaceBridge, InteractiveInterfaceControlPlaneError } from "../../../../../lib/bridge";
import { actorFromRequest, forwardedAuthorization } from "../../../../../lib/session";

export const dynamic = "force-dynamic";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  try {
    const snapshot = await getInteractiveInterfaceBridge().getSnapshot(id, actorFromRequest(request), forwardedAuthorization(request));
    return NextResponse.json(snapshot, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    const status = error instanceof InteractiveInterfaceControlPlaneError ? error.status : 502;
    const code = error instanceof InteractiveInterfaceControlPlaneError ? error.code : "INTERACTIVE_INTERFACE_SNAPSHOT_FAILED";
    return NextResponse.json({ code, message: error instanceof Error ? error.message : "状态读取失败" }, { status, headers: { "cache-control": "no-store" } });
  }
}
