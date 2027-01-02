import { canonicalBytes, digestBytes } from "./legacy/foundation";

export const professorSkillScopes = ["platform", "group", "project", "personal"] as const;
export type ProfessorSkillScope = typeof professorSkillScopes[number];
export const professorSkillStatuses = ["draft", "trial", "active", "blocked", "trash", "retired"] as const;
export type ProfessorSkillStatus = typeof professorSkillStatuses[number];
export const professorSkillSources = ["builtin", "pstack", "web", "professor", "meeting", "project", "research"] as const;
export type ProfessorSkillSource = typeof professorSkillSources[number];

export type ProfessorSkillVersion = {
  id: string;
  skillId: string;
  version: string;
  contentDigest: string;
  content: string;
  createdBy: string;
  createdAt: string;
  provenance?: ProfessorSkillProvenance;
};

export type ProfessorSkillProvenance = {
  sourceKind: ProfessorSkillSource;
  sourceRef?: string;
  sourceDigest?: string;
  originalPath?: string;
  fileDigest?: string;
  manifestVersion?: string;
  excludedPaths?: string[];
  externalDependencies?: string[];
  importer?: string;
  importedAt?: string;
  reviewedBy?: string;
  reviewedAt?: string;
  reviewReceiptId?: string;
  /** Stable source details retained for review and archive restore. */
  originalUrl?: string;
  sourceCommit?: string;
  license?: string;
  importHistory?: ProfessorSkillImportHistory[];
};

export type ProfessorSkillImportHistory = {
  importedAt: string;
  importer: string;
  action: "created" | "migrated" | "reimported" | "reviewed";
  sourceRef: string;
  sourceDigest: string;
};

export type ProfessorSkill = {
  id: string;
  name: string;
  scope: ProfessorSkillScope;
  ownerProfessorId?: string;
  ownerGroupId?: string;
  projectId?: string;
  sourceKind: ProfessorSkillSource;
  sourceRef?: string;
  status: ProfessorSkillStatus;
  currentVersion: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  versions: ProfessorSkillVersion[];
};

export type ProfessorSkillBinding = {
  professorId: string;
  skillId: string;
  enabled: boolean;
  hiddenByProfessor: boolean;
  pinnedVersion: string;
  reason?: string;
  updatedAt: string;
  /** Optional for compatibility with bindings written before audit revisions. */
  revision?: number;
  updatedBy?: string;
};

export type ProfessorSkillReview = {
  id: string;
  skillId: string;
  versionId: string;
  reviewerId: string;
  decision: "approved" | "rejected";
  receiptId?: string;
  createdAt?: string;
};

const scopeSet = new Set<string>(professorSkillScopes);
const statusSet = new Set<string>(professorSkillStatuses);
const sourceSet = new Set<string>(professorSkillSources);
const nonEmpty = (value: unknown, label: string, max = 512): string => {
  if (typeof value !== "string" || !value.trim() || value.length > max) throw new Error(`PROFESSOR_SKILL_${label.toUpperCase()}_INVALID`);
  return value.trim();
};

export function professorSkillContentDigest(content: string): string {
  return digestBytes(new TextEncoder().encode(content));
}

export function professorSkillVersionId(input: Pick<ProfessorSkillVersion, "skillId" | "version" | "contentDigest">): string {
  return digestBytes(canonicalBytes(["mao.professor-skill-version/1", input.skillId, input.version, input.contentDigest]));
}

export function validateProfessorSkill(skill: ProfessorSkill): ProfessorSkill {
  nonEmpty(skill.id, "id");
  nonEmpty(skill.name, "name", 200);
  if (!scopeSet.has(skill.scope) || !statusSet.has(skill.status) || !sourceSet.has(skill.sourceKind)) throw new Error("PROFESSOR_SKILL_INVALID");
  if (skill.scope === "personal" && !skill.ownerProfessorId) throw new Error("PROFESSOR_SKILL_OWNER_REQUIRED");
  if (skill.scope === "group" && !skill.ownerGroupId) throw new Error("PROFESSOR_SKILL_GROUP_REQUIRED");
  if (skill.scope === "project" && !skill.projectId) throw new Error("PROFESSOR_SKILL_PROJECT_REQUIRED");
  nonEmpty(skill.currentVersion, "current_version");
  nonEmpty(skill.createdBy, "created_by");
  nonEmpty(skill.createdAt, "created_at", 64);
  nonEmpty(skill.updatedAt, "updated_at", 64);
  if (!Array.isArray(skill.versions) || !skill.versions.length) throw new Error("PROFESSOR_SKILL_VERSIONS_REQUIRED");
  for (const version of skill.versions) validateProfessorSkillVersion(version);
  if (!skill.versions.some(version => version.version === skill.currentVersion)) throw new Error("PROFESSOR_SKILL_CURRENT_VERSION_MISSING");
  return skill;
}

export function validateProfessorSkillVersion(version: ProfessorSkillVersion): ProfessorSkillVersion {
  nonEmpty(version.id, "version_id");
  nonEmpty(version.skillId, "skill_id");
  nonEmpty(version.version, "version", 128);
  nonEmpty(version.content, "content", 1_000_000);
  nonEmpty(version.createdBy, "created_by");
  nonEmpty(version.createdAt, "created_at", 64);
  if (version.contentDigest !== professorSkillContentDigest(version.content)) throw new Error("PROFESSOR_SKILL_DIGEST_MISMATCH");
  if (version.id !== professorSkillVersionId(version)) throw new Error("PROFESSOR_SKILL_VERSION_ID_MISMATCH");
  if (version.provenance) validateProfessorSkillProvenance(version.provenance);
  return version;
}

export function validateProfessorSkillProvenance(provenance: ProfessorSkillProvenance): ProfessorSkillProvenance {
  if (!sourceSet.has(provenance.sourceKind)) throw new Error("PROFESSOR_SKILL_PROVENANCE_SOURCE_INVALID");
  for (const key of ["sourceRef", "sourceDigest", "originalPath", "fileDigest", "manifestVersion", "importer", "importedAt", "reviewedBy", "reviewedAt", "reviewReceiptId", "originalUrl", "sourceCommit", "license"] as const) {
    if (provenance[key] !== undefined) nonEmpty(provenance[key], key, 4096);
  }
  for (const key of ["excludedPaths", "externalDependencies"] as const) {
    if (provenance[key] !== undefined && (!Array.isArray(provenance[key]) || provenance[key].some(value => typeof value !== "string" || !value.trim()))) {
      throw new Error("PROFESSOR_SKILL_PROVENANCE_LIST_INVALID");
    }
  }
  if (provenance.importHistory !== undefined && (!Array.isArray(provenance.importHistory) || provenance.importHistory.some(item => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return true;
    const entry = item as ProfessorSkillImportHistory;
    return ![entry.importedAt, entry.importer, entry.sourceRef, entry.sourceDigest].every(value => typeof value === "string" && value.trim())
      || !["created", "migrated", "reimported", "reviewed"].includes(entry.action);
  }))) throw new Error("PROFESSOR_SKILL_PROVENANCE_HISTORY_INVALID");
  return provenance;
}

export function createProfessorSkill(input: Omit<ProfessorSkill, "versions" | "currentVersion" | "updatedAt"> & { content: string; version: string; provenance?: ProfessorSkillProvenance }): ProfessorSkill {
  const content = nonEmpty(input.content, "content", 1_000_000);
  const contentDigest = professorSkillContentDigest(content);
  const version: ProfessorSkillVersion = {
    id: professorSkillVersionId({ skillId: input.id, version: input.version, contentDigest }),
    skillId: input.id,
    version: input.version,
    contentDigest,
    content,
    createdBy: input.createdBy,
    createdAt: input.createdAt,
    ...(input.provenance ? { provenance: validateProfessorSkillProvenance(input.provenance) } : {}),
  };
  validateProfessorSkillVersion(version);
  return validateProfessorSkill({ ...input, currentVersion: version.version, updatedAt: input.createdAt, versions: [version] });
}

export function addProfessorSkillVersion(skill: ProfessorSkill, input: { version: string; content: string; createdBy: string; createdAt: string; provenance?: ProfessorSkillProvenance }): ProfessorSkill {
  validateProfessorSkill(skill);
  if (skill.sourceKind === "builtin") throw new Error("PROFESSOR_BUILTIN_SKILL_IMMUTABLE");
  if (skill.status === "trash" || skill.status === "retired") throw new Error("PROFESSOR_SKILL_IMMUTABLE_STATUS");
  if (skill.versions.some(version => version.version === input.version)) throw new Error("PROFESSOR_SKILL_VERSION_EXISTS");
  const content = nonEmpty(input.content, "content", 1_000_000);
  const contentDigest = professorSkillContentDigest(content);
  const version: ProfessorSkillVersion = { id: professorSkillVersionId({ skillId: skill.id, version: input.version, contentDigest }), skillId: skill.id,
    version: input.version, contentDigest, content, createdBy: input.createdBy, createdAt: input.createdAt,
    ...(input.provenance ? { provenance: validateProfessorSkillProvenance(input.provenance) } : {}) };
  validateProfessorSkillVersion(version);
  return validateProfessorSkill({ ...skill, currentVersion: version.version, updatedAt: input.createdAt, versions: [...skill.versions, version] });
}

export function transitionProfessorSkillStatus(skill: ProfessorSkill, next: ProfessorSkillStatus, actorProfessorId?: string, reviews: readonly ProfessorSkillReview[] = []): ProfessorSkill {
  validateProfessorSkill(skill);
  if (!statusSet.has(next)) throw new Error("PROFESSOR_SKILL_STATUS_INVALID");
  if (skill.status === next) return skill;
  if (next === "active" && skill.status === "trial") {
    const current = skill.versions.find(version => version.version === skill.currentVersion);
    const latest = current && reviews.filter(review => review.skillId === skill.id && review.versionId === current.id)
      .sort((left, right) => `${left.createdAt ?? ""}:${left.id}`.localeCompare(`${right.createdAt ?? ""}:${right.id}`)).at(-1);
    if (!latest || latest.decision !== "approved" || typeof latest.receiptId !== "string" || !latest.receiptId.trim()) throw new Error("PROFESSOR_SKILL_REVIEW_REQUIRED");
  }
  if (next === "trash") {
    if (skill.scope !== "personal") throw new Error("PROFESSOR_SKILL_DELETE_FORBIDDEN");
    if (skill.ownerProfessorId && actorProfessorId !== skill.ownerProfessorId) throw new Error("PROFESSOR_SKILL_OWNER_REQUIRED");
  }
  if (skill.scope === "personal" && skill.ownerProfessorId && actorProfessorId !== skill.ownerProfessorId && next === "blocked") {
    throw new Error("PROFESSOR_SKILL_OWNER_REQUIRED");
  }
  const allowed: Record<ProfessorSkillStatus, readonly ProfessorSkillStatus[]> = {
    draft: ["trial", "trash", "retired"], trial: ["active", "blocked", "trash"], active: ["blocked", "trash", "retired"],
    blocked: ["trial", "trash", "retired"], trash: ["draft", "active"], retired: [],
  };
  if (!allowed[skill.status].includes(next)) throw new Error("PROFESSOR_SKILL_STATUS_TRANSITION_INVALID");
  return { ...skill, status: next };
}

export function bindProfessorSkill(skill: ProfessorSkill, input: Omit<ProfessorSkillBinding, "skillId">): ProfessorSkillBinding {
  validateProfessorSkill(skill);
  nonEmpty(input.professorId, "professor_id");
  nonEmpty(input.pinnedVersion, "pinned_version");
  if (!skill.versions.some(version => version.version === input.pinnedVersion)) throw new Error("PROFESSOR_SKILL_VERSION_MISSING");
  if (skill.status === "trash" || skill.status === "retired") throw new Error("PROFESSOR_SKILL_NOT_BINDABLE");
  if (typeof input.enabled !== "boolean" || typeof input.hiddenByProfessor !== "boolean") throw new Error("PROFESSOR_SKILL_BINDING_INVALID");
  if (input.revision !== undefined && (!Number.isSafeInteger(input.revision) || input.revision < 1)) throw new Error("PROFESSOR_SKILL_BINDING_REVISION_INVALID");
  if (input.updatedBy !== undefined) nonEmpty(input.updatedBy, "binding_updated_by");
  if (input.hiddenByProfessor && !input.enabled) return { ...input, skillId: skill.id };
  return { ...input, skillId: skill.id };
}

export function hideProfessorSkill(binding: ProfessorSkillBinding, professorId: string, reason: string, updatedAt: string): ProfessorSkillBinding {
  if (binding.professorId !== professorId) throw new Error("PROFESSOR_SKILL_BINDING_OWNER_REQUIRED");
  return { ...binding, enabled: false, hiddenByProfessor: true, reason: nonEmpty(reason, "hide_reason", 2_000), revision: (binding.revision ?? 1) + 1, updatedBy: professorId, updatedAt: nonEmpty(updatedAt, "updated_at", 64) };
}

export function restoreProfessorSkill(binding: ProfessorSkillBinding, professorId: string, updatedAt: string): ProfessorSkillBinding {
  if (binding.professorId !== professorId) throw new Error("PROFESSOR_SKILL_BINDING_OWNER_REQUIRED");
  return { ...binding, enabled: true, hiddenByProfessor: false, reason: undefined, revision: (binding.revision ?? 1) + 1, updatedBy: professorId, updatedAt: nonEmpty(updatedAt, "updated_at", 64) };
}

export type ImportedPstackFile = { path: string; digest: string; size: number; content: string };
export type PstackImport = {
  root: string;
  pluginName: string;
  pluginVersion: string;
  sourceDigest: string;
  files: ImportedPstackFile[];
  externalDependencies: string[];
  excludedPaths: string[];
};

export function professorSkillCanDelete(skill: ProfessorSkill, actorProfessorId: string): boolean {
  return skill.scope === "personal" && skill.ownerProfessorId === actorProfessorId;
}

export function assertProfessorSkillCanDelete(skill: ProfessorSkill, actorProfessorId: string): void {
  if (!professorSkillCanDelete(skill, actorProfessorId)) throw new Error("PROFESSOR_SKILL_DELETE_FORBIDDEN");
}

export type ProfessorSkillReference = { kind: string; id: string; active?: boolean };

export function assertProfessorSkillCanTrash(skill: ProfessorSkill, actorProfessorId: string, references: readonly ProfessorSkillReference[] = []): void {
  assertProfessorSkillCanDelete(skill, actorProfessorId);
  if (references.some(reference => reference.active !== false)) throw new Error("PROFESSOR_SKILL_REFERENCES_ACTIVE");
}

/** External packs remain data until every declared dependency is reviewed by
 * the host. This blocks an imported script from acquiring execution or
 * production capabilities through a generic skill review alone. */
export function assertExternalProfessorSkillDependenciesVerified(
  skill: ProfessorSkill,
  dependencies: readonly { dependency?: unknown; status?: unknown }[],
): void {
  const provenance = skill.versions.find(version => version.version === skill.currentVersion)?.provenance;
  if (skill.sourceKind !== "pstack" && provenance?.sourceKind !== "pstack") return;
  const declared = new Set((provenance?.externalDependencies ?? []).filter(value => typeof value === "string" && value.trim()));
  const seen = new Set(dependencies.map(item => String(item.dependency ?? "")));
  if (declared.size !== seen.size || [...declared].some(dependency => !seen.has(dependency) || dependencies.find(item => String(item.dependency) === dependency)?.status !== "verified")) {
    throw new Error("PROFESSOR_SKILL_EXTERNAL_DEPENDENCY_REVIEW_REQUIRED");
  }
}

export function createProfessorSkillFromPstackCandidate(input: {
  id: string;
  candidate: { name: string; version: string; sourceRef: string; sourceDigest: string; content: string; scope: "platform" };
  imported: PstackImport;
  createdBy: string;
  createdAt: string;
}): ProfessorSkill {
  return createProfessorSkill({
    id: input.id,
    name: input.candidate.name,
    scope: input.candidate.scope,
    sourceKind: "pstack",
    sourceRef: input.candidate.sourceRef,
    status: "draft",
    createdBy: input.createdBy,
    createdAt: input.createdAt,
    version: input.candidate.version,
    content: input.candidate.content,
    provenance: {
      sourceKind: "pstack",
      sourceRef: input.candidate.sourceRef,
      sourceDigest: input.imported.sourceDigest,
      originalPath: input.candidate.sourceRef.split("#")[1],
      fileDigest: input.candidate.sourceDigest,
      manifestVersion: input.imported.pluginVersion,
      excludedPaths: input.imported.excludedPaths,
      externalDependencies: input.imported.externalDependencies,
      importer: "mao.pstack-importer",
      importedAt: input.createdAt,
    },
  });
}
