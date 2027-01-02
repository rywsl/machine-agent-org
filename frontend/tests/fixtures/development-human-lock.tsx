import { createRoot } from "react-dom/client";
import { createHumanLock, decideHumanLock, getDevelopmentProject, unlockHumanLock } from "../../src/api";
import { DevelopmentPage } from "../../src/components/DevelopmentPage";
import { developmentLockProjection } from "../../src/development-human-lock";

const root = createRoot(document.getElementById("root")!);
const projectId = "project:lock-browser";
async function refresh() {
  const projection = await getDevelopmentProject(projectId);
  const data = { projectId, projectName: "Human Lock", ...developmentLockProjection(projection, projectId) };
  root.render(<DevelopmentPage data={data}
    onHumanLockCreate={async body => { await createHumanLock(body); await refresh(); }}
    onHumanLockDecision={async (rule, decision, reason, context) => {
      await decideHumanLock(rule.id, { ...context, decision, reason });
      await refresh();
    }}
    onHumanLockUnlock={async (rule, reason) => {
      await unlockHumanLock(rule.id, { reason, expectedRevision: rule.revision });
      await refresh();
    }}
  />);
}
void refresh();
