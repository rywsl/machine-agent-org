import type { professorPerfEngineeringToolIds } from "./professor-catalog";
type Contract = { required: string[]; optional: string[]; write: boolean };
const operation = (write: boolean, required: string[], optional: string[] = []): Contract => ({
  required: ["projectId", ...(write ? ["requestId"] : []), ...required], optional, write,
});
const gitWrite = ["repositoryId", "branch", "expectedRevision", "expectedHead"];
const run = operation(true, ["repositoryId", "actionId", "expectedRevision", "branch", "expectedHead"]);
const common = {
  "research.read": operation(false, ["taskId"]),
  "code.read": operation(false, ["repositoryId", "branch"], ["path"]),
  "code.edit": operation(true, [...gitWrite, "changes"]),
  "git.status": operation(false, ["repositoryId"]),
  "git.diff": operation(false, ["repositoryId", "from", "to"]),
  "git.branch": operation(true, gitWrite),
  "git.commit": operation(true, [...gitWrite, "stageReceiptId", "message"]),
  "git.push": operation(true, [...gitWrite, "expectedRemoteOid"], ["effectId"]),
  "test.run": run, "build.run": run, "mao.action.execute": run,
  "mao.action.read": operation(false, ["repositoryId"], ["actionRunId"]),
  "ssh.machine.call": operation(true, ["machineId", "transferId"]),
  "project.upload": operation(true, ["machineId", "sourceRevision"]),
  "production.read": operation(false, []),
  "professor.message": operation(true, ["recipientPrincipalId", "body"]),
  "expert.meeting": operation(true, ["topic", "workItemId"], ["proposerProfessorId"]),
};
export const professorEngineeringOperations: Readonly<Record<string, Contract>> = {
  ...common,
  "research.search": operation(true, ["query"], ["maxResults"]),
  "research.fetch": operation(true, ["taskId", "sourceId"]),
} satisfies Record<typeof professorPerfEngineeringToolIds[number], Contract>;
/** Foreman keeps the native research.search/fetch contracts. Only research.read
 * is exposed through the engineering catalog for compatibility with Perf's
 * compact tool inventory. */
export const engineeringOperations: Readonly<Record<string, Contract>> = {
  "research.read": common["research.read"],
  ...Object.fromEntries(Object.entries(common).filter(([key]) => !key.startsWith("research."))),
};
export const developmentToolInputs: Record<string, string> = Object.fromEntries(Object.entries(professorEngineeringOperations)
  .map(([op, { required, optional }]) => [op, [...required, ...optional.map(name => name + "?")].join(",")]));
