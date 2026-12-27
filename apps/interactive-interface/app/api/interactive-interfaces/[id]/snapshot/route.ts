import { NextResponse } from "next/server";
import { getInteractiveInterfaceBridge } from "@/lib/bridge";
import { actorFromRequest } from "@/lib/session";

export const dynamic = "force-dynamic";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  try {
    const snapshot = await getInteractiveInterfaceBridge().getSnapshot(id, actorFromRequest(request));
    return NextResponse.json(snapshot, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    return NextResponse.json({ code: "INTERACTIVE_INTERFACE_SNAPSHOT_FAILED", message: error instanceof Error ? error.message : "状态读取失败" }, { status: 502 });
  }
}
