import { promptResources } from "./prompt-resources";

export const defaultProfessorPromptIds = [
  "professor.chief_architect",
  "professor.research",
  "professor.factory_systems",
  "professor.frontend_developer",
  "professor.backend_developer",
  "professor.qa_verification",
  "professor.devops_release",
  "professor.product_documentation",
  "professor.creative_vision",
  "professor.perf",
] as const;

export type DefaultProfessorPromptId = typeof defaultProfessorPromptIds[number];
export type StaticProfessorPromptRecord = {
  id: string;
  version: number;
  metadata: { role: string; name: string; category: string };
  content: Record<string, string>;
};

const resourcePath = (id: string) => `prompts/professor/${id.replace(/^professor\./, "")}.yaml`;

export function readStaticProfessorPrompt(id: string): StaticProfessorPromptRecord {
  if (!defaultProfessorPromptIds.includes(id as DefaultProfessorPromptId)) throw new Error("PROFESSOR_STATIC_PROMPT_NOT_FOUND");
  const path = resourcePath(id);
  const raw = promptResources[path];
  if (typeof raw !== "string") throw new Error("PROFESSOR_STATIC_PROMPT_RESOURCE_MISSING");
  const record = Bun.YAML.parse(raw) as StaticProfessorPromptRecord;
  if (record.id !== id || record.metadata?.category !== "professor" || !Number.isSafeInteger(record.version) || record.version < 1) {
    throw new Error("PROFESSOR_STATIC_PROMPT_INVALID");
  }
  if (!record.content || typeof record.content["en-US"] !== "string" || !record.content["en-US"].trim()) throw new Error("PROFESSOR_STATIC_PROMPT_CONTENT_MISSING");
  return record;
}

export function staticProfessorPromptBody(id: string, locale = "en-US"): string {
  const record = readStaticProfessorPrompt(id);
  const body = record.content[locale] ?? record.content["en-US"];
  if (typeof body !== "string" || !body.trim()) throw new Error("PROFESSOR_STATIC_PROMPT_CONTENT_MISSING");
  return body.trim();
}

export function staticProfessorPromptVersion(id: string): string {
  return `1.0.${Math.max(0, readStaticProfessorPrompt(id).version - 1)}`;
}
