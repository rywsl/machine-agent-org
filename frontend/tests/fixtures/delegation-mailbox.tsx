import { createRoot } from "react-dom/client";
import { DevelopmentPage } from "../../src/components/DevelopmentPage";

const root = createRoot(document.getElementById("root")!);
function mount(projectId: string, principalRole = "viewer") {
  root.render(<DevelopmentPage data={{
    projectId, projectName: "Video Studio", principalId: principalRole === "viewer" ? "user" : "account:research", principalRole,
    workItems: [{ id: "Task+%1", title: "Video production", type: "task", status: "active" }],
    professors: [
      { id: "professor.factory_systems", name: "Factory", kind: "specialist", status: "active" },
      { id: "professor.research", name: "Research", kind: "research", status: "active" },
    ],
  }}/>);
}
mount("P1");
window.addEventListener("switch-project", () => mount("P2"));
window.addEventListener("switch-professor", () => mount("P1", "professor"));
