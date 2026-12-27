import { InteractiveInterfaceDashboard } from "../../../components/interactive-interface-dashboard";
import { getInteractiveInterfaceBridge } from "../../../lib/bridge";
import { actorFromRequest } from "../../../lib/session";
import type { InteractiveInterfaceSnapshot } from "../../../types/contracts";

export const dynamic = "force-dynamic";

function fallbackSnapshot(interfaceId: string): InteractiveInterfaceSnapshot {
  return {
    interfaceId, name: "示例交互界面", description: "等待控制面连接",
    lifecycle: "starting", observed: "starting", generation: "local-preview",
    bindings: [], state: {}, updatedAt: new Date().toISOString(),
  };
}

export default async function InteractiveInterfacePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  let snapshot: InteractiveInterfaceSnapshot;
  let loadError: string | undefined;
  try {
    snapshot = await getInteractiveInterfaceBridge().getSnapshot(id, actorFromRequest(new Request("http://localhost")));
  } catch (error) {
    snapshot = fallbackSnapshot(id);
    loadError = error instanceof Error ? error.message : "交互界面状态暂不可用";
  }
  return <InteractiveInterfaceDashboard initialSnapshot={snapshot} loadError={loadError} />;
}
