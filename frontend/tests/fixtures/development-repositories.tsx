import { useState } from "react";
import { createRoot } from "react-dom/client";
import { DevelopmentPage, type DevelopmentRepositorySummary } from "../../src/components/DevelopmentPage";
import { repositorySummary } from "../../src/components/RepositoryBindingPanel";

function Project() {
  const [repositories, setRepositories] = useState<DevelopmentRepositorySummary[]>([]);
  return <DevelopmentPage data={{ projectName: "Video", projectId: "project:video", principalRole: "admin", repositories }}
    onRepositoriesChanged={rows => setRepositories(rows.map(repositorySummary))}/>;
}
createRoot(document.getElementById("root")!).render(<Project/>);
