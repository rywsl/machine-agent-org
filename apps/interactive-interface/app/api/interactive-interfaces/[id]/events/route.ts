import { getInteractiveInterfaceBridge, InteractiveInterfaceControlPlaneError } from "../../../../../lib/bridge";
import { actorFromRequest, forwardedAuthorization } from "../../../../../lib/session";

export const dynamic = "force-dynamic";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  try {
    const response = await getInteractiveInterfaceBridge().events(id, actorFromRequest(request), request.signal, forwardedAuthorization(request));
    return new Response(response.body, {
      status: response.status,
      headers: {
        "content-type": response.headers.get("content-type") ?? "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        "x-accel-buffering": "no",
      },
    });
  } catch (error) {
    const status = error instanceof InteractiveInterfaceControlPlaneError ? error.status : 502;
    const code = error instanceof InteractiveInterfaceControlPlaneError ? error.code : "INTERACTIVE_INTERFACE_EVENTS_FAILED";
    return Response.json({ code, message: error instanceof Error ? error.message : "实时状态不可用" }, { status });
  }
}
