import { createRoot } from "react-dom/client";
import { DevelopmentPage } from "../../src/components/DevelopmentPage";

const root = createRoot(document.getElementById("root")!);
const display = (projectId: string) => root.render(<DevelopmentPage data={{
  projectId, projectName: "Video Studio", principalId: "human-1", principalRole: "admin",
  workItems: [{ id: "work-perf", title: "Improve video latency", type: "task", status: "active" }],
  professors: [{ id: "professor.perf", name: "性能优化教授", kind: "perf", status: "active", skillCount: 9, toolCount: 11 }],
}}/>);
display("perf-ui");
window.addEventListener("switch-project", () => display("perf-ui-2"));
