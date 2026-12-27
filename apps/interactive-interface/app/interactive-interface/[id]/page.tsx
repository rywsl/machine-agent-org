import { InteractiveInterfaceDashboard } from "../../../components/interactive-interface-dashboard";
import { getInteractiveInterfaceBridge } from "../../../lib/bridge";
import { actorFromRequest, forwardedAuthorization } from "../../../lib/session";
import type { InteractiveInterfaceSnapshot } from "../../../types/contracts";
import { headers as nextHeaders } from "next/headers";

export const dynamic = "force-dynamic";

function fallbackSnapshot(interfaceId: string): InteractiveInterfaceSnapshot {
  return {
    interfaceId, name: "交互界面暂不可用", description: "尚未连接到控制面，当前没有可用的生产状态",
    lifecycle: "starting", observed: "starting", generation: "local-preview",
    bindings: [], state: {}, updatedAt: new Date().toISOString(),
  };
}

export default async function InteractiveInterfacePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  let snapshot: InteractiveInterfaceSnapshot;
  let loadError: string | undefined;
  try {
    const incoming = await nextHeaders();
    const request = new Request("http://localhost", { headers: incoming });
    snapshot = await getInteractiveInterfaceBridge().getSnapshot(id, actorFromRequest(request), forwardedAuthorization(request));
  } catch (error) {
    snapshot = fallbackSnapshot(id);
    loadError = error instanceof Error ? error.message : "交互界面状态暂不可用";
  }
  return <InteractiveInterfaceDashboard initialSnapshot={snapshot} loadError={loadError} />;
}
