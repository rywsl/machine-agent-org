import { canonicalBytes, digestBytes } from "./legacy/foundation";
import {
  professorSkillContentDigest,
  professorSkillVersionId,
  validateProfessorSkill,
  validateProfessorSkillVersion,
  type ProfessorSkill,
  type ProfessorSkillBinding,
  type ProfessorSkillVersion,
} from "./professor-skills";
import {
  professorToolBindingDigest,
  validateProfessorToolBinding,
  type ProfessorToolBinding,
  type ProfessorToolId,
} from "./professor-catalog";

/** Metadata mounted in the shared Foreman directory. It intentionally omits
 * skill content so a large catalog does not consume the task context. */
export type ProfessorSkillCatalogEntry = {
  skillId: string;
  name: string;
  summary: string;
  scope: ProfessorSkill["scope"];
  sourceKind: ProfessorSkill["sourceKind"];
  status: ProfessorSkill["status"];
  currentVersion: string;
  versionId: string;
  contentDigest: string;
  provenanceDigest?: string;
  bound: boolean;
  enabled: boolean;
  hiddenByProfessor: boolean;
  pinnedVersion?: string;
  bindingRevision?: number;
};

export type ProfessorSkillCatalog = {
  version: 1;
  entries: ProfessorSkillCatalogEntry[];
  digest: string;
};

export type ProfessorSkillDetail = ProfessorSkillCatalogEntry & {
  content: string;
  version: ProfessorSkillVersion;
};

export type ProfessorToolCatalogEntry = {
  toolId: ProfessorToolId;
  summary: string;
  permission: ProfessorToolBinding["permission"];
  effect: "read" | "write" | "execute";
  environmentScope: "development" | "test" | "production-read";
  inputContract: "structured-object";
  outputContract: "structured-result";
  receiptContract: "durable-receipt";
  enabled: boolean;
  revision: number;
  bound: boolean;
};

export type ProfessorToolCatalog = {
  version: 1;
  entries: ProfessorToolCatalogEntry[];
  digest: string;
};

const toolSummaries: Partial<Record<ProfessorToolId, string>> = {
  "learning.reflect": "Record a bounded learning reflection with source evidence.",
  "learning.ruminate": "Connect prior outcomes into a reviewable learning note.",
  "learning.meditate": "Evaluate a learning proposal before it is retained.",
  "learning.list": "List authorized learning records and their revisions.",
  "knowledge.query": "Query authorized durable knowledge by stable reference.",
  "skill.evaluate.get": "Read the latest skill evaluation for a version.",
  "skill.schedule.get": "Read scheduled skill review and maintenance state.",
  "adversarial.query": "Request an adversarial check of a claim or plan.",
  "creative_advisory": "Request an advisory-only creative perspective. It never executes or approves work.",
  "perf.overview": "Read performance studies, measurements and artifacts.",
  "perf.study": "Record a performance question and scope.",
  "perf.budget": "Configure project performance limits.",
  "perf.benchmark": "Measure a bounded workload on the selected host.",
  "perf.baseline": "Pin a measured run as a baseline.",
  "perf.compare": "Compare equivalent measurement runs.",
  "perf.profile": "Read the profiling artifact for a measured run.",
  "perf.verify": "Check the candidate against its functional contract.",
  "perf.select": "Apply the selection policy to compatible approved variants.",
  "perf.propose": "Propose an implementation with supporting evidence.",
  "perf.review": "Record performance findings against the project budget.",
  "perf.compatibility": "Inspect environment and implementation compatibility.",
  "perf.execute": "Run the selected implementation and record the result.",
  "perf.cancel": "Cancel an owned performance operation at the current generation.",
  "perf.reconcile": "Reconcile the observed effect of an owned performance operation.",
  "git.push": "Push a branch through an authorized repository binding.",
  "ssh.machine.call": "Run a bound operation on an authorized SSH Machine.",
  "project.upload": "Transfer a verified project bundle to a bound Machine.",
  "delegation.inbox": "List incoming delegations.",
  "delegation.outbox": "List sent delegations.",
  "delegation.search": "Search authorized project delegations.",
  "delegation.get": "Read the original request by delegation ID.",
  "delegation.reply": "Read an original reply and its structured result.",
  "delegation.lineage": "Trace upstream and downstream IDs and pinned dependencies.",
  "delegation.context": "Read the business context for a delegation.",
  "delegation.evidence": "Inspect source, artifact and receipt references.",
  "delegation.followup": "Ask a Professor a question linked to a previous reply.",
  "delegation.history": "Inspect revisions, follow-ups and dependency changes.",
  "delegation.create": "Delegate work with explicit references to upstream results.",
  "delegation.receipt": "Read a delegation receipt.",
  "code.read": "Read project source and generated artifacts.",
  "code.edit": "Edit project source in the authorized workspace.",
  "git.status": "Inspect repository status and branch state.",
  "git.diff": "Inspect the repository diff and affected files.",
  "git.commit": "Create a scoped repository commit with a receipt.",
  "git.branch": "Create or switch an authorized working branch.",
  "test.run": "Run an authorized test command and collect a receipt.",
  "build.run": "Build an authorized project target and collect a receipt.",
  playwright: "Exercise user-visible browser flows against a served build.",
  "docs.read": "Read project specifications and guides.",
  "docs.write": "Update project specifications and guides.",
  "board.read": "Read development work items and board state.",
  "board.write": "Update development work items within project scope.",
  "skill.manage": "Create, review, bind, hide, restore, or version skills.",
  "professor.message": "Send a structured message to another Professor.",
  "expert.meeting": "Create or participate in an expert meeting.",
  "research.read": "Read research tasks, reports, sources, and receipts.",
  "research.search": "Search external sources through the research gateway.",
  "research.fetch": "Fetch an external source through the research gateway.",
  "research.browser.open": "Open a research browser session.",
  "research.browser.observe": "Observe a research browser session.",
  "research.browser.step": "Perform a bounded research browser step.",
  "research.browser.close": "Close a research browser session.",
  "mao.action.read": "Read MAO Action definitions and receipts.",
  "mao.action.execute": "Execute an authorized MAO Action.",
  "production.read": "Read redacted production projections and snapshots.",
  "factory.sandbox.manage": "Create or update a development factory sandbox.",
  "factory.unit.design": "Design a MAO production unit.",
  "factory.line.design": "Compose a MAO production line.",
  "factory.machine.compose": "Compose Machines into a development design.",
  "factory.operator.compose": "Compose Operators into a development design.",
  "factory.experiment.run": "Run a bounded development experiment.",
  "factory.replay.run": "Replay an experiment from recorded evidence.",
  "factory.stress.run": "Run a bounded stress experiment.",
  "factory.production.project": "Read production projections for factory design.",
  "factory.candidate.create": "Create an immutable production candidate.",
  "factory.risk.analyze": "Analyze candidate risks and rollback options.",
  "factory.emergency.stop": "Invoke a predefined emergency stop action.",
  "factory.rollback": "Invoke a predefined rollback action.",
};

function summaryFromContent(content: string): string {
  const lines = content.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const withoutHeading = lines.find(line => !line.startsWith("#")) ?? "";
  return withoutHeading.length > 280 ? `${withoutHeading.slice(0, 277)}...` : withoutHeading;
}

function currentVersion(skill: ProfessorSkill): ProfessorSkillVersion {
  const version = skill.versions.find(item => item.version === skill.currentVersion);
  if (!version) throw new Error("PROFESSOR_SKILL_CURRENT_VERSION_MISSING");
  validateProfessorSkillVersion(version);
  return version;
}

function selectedVersion(skill: ProfessorSkill, binding?: ProfessorSkillBinding): ProfessorSkillVersion {
  const versionName = binding?.pinnedVersion ?? skill.currentVersion;
  const version = skill.versions.find(item => item.version === versionName);
  if (!version) throw new Error("PROFESSOR_SKILL_BINDING_VERSION_MISSING");
  validateProfessorSkillVersion(version);
  return version;
}

function bindingMap(bindings: readonly ProfessorSkillBinding[]): Map<string, ProfessorSkillBinding> {
  const result = new Map<string, ProfessorSkillBinding>();
  for (const binding of bindings) {
    if (!binding.skillId || result.has(binding.skillId)) continue;
    result.set(binding.skillId, binding);
  }
  return result;
}

/** Build the complete metadata index. No skill body is returned. */
export function summarizeProfessorSkills(
  skills: readonly ProfessorSkill[],
  bindings: readonly ProfessorSkillBinding[] = [],
  options: { includeInactive?: boolean } = {},
): ProfessorSkillCatalog {
  const bySkill = bindingMap(bindings);
  const entries = skills.filter(skill => options.includeInactive || (skill.status !== "trash" && skill.status !== "retired"))
    .map(skill => {
      validateProfessorSkill(skill);
      const binding = bySkill.get(skill.id);
      const version = binding ? selectedVersion(skill, binding) : currentVersion(skill);
      return {
        skillId: skill.id,
        name: skill.name,
        summary: summaryFromContent(version.content),
        scope: skill.scope,
        sourceKind: skill.sourceKind,
        status: skill.status,
        currentVersion: skill.currentVersion,
        versionId: version.id,
        contentDigest: version.contentDigest,
        ...(version.provenance ? { provenanceDigest: digestBytes(canonicalBytes(version.provenance)) } : {}),
        bound: Boolean(binding),
        enabled: binding?.enabled ?? false,
        hiddenByProfessor: binding?.hiddenByProfessor ?? false,
        ...(binding ? { pinnedVersion: binding.pinnedVersion, bindingRevision: binding.revision ?? 1 } : {}),
      } satisfies ProfessorSkillCatalogEntry;
    })
    .sort((a, b) => a.skillId.localeCompare(b.skillId));
  return { version: 1, entries, digest: digestBytes(canonicalBytes(["mao.professor-skill-catalog/1", entries])) };
}

/** Load only requested skill bodies. An empty request is deliberately empty. */
export function loadProfessorSkillDetails(
  skills: readonly ProfessorSkill[],
  bindings: readonly ProfessorSkillBinding[],
  requestedSkillIds: readonly string[],
  options: { requireBinding?: boolean } = {},
): ProfessorSkillDetail[] {
  const bySkill = new Map(skills.map(skill => [skill.id, skill]));
  const byBinding = bindingMap(bindings);
  const ids = [...new Set(requestedSkillIds.map(id => id.trim()).filter(Boolean))].sort();
  const details: ProfessorSkillDetail[] = [];
  for (const skillId of ids) {
    const skill = bySkill.get(skillId);
    if (!skill) throw new Error("PROFESSOR_SKILL_NOT_FOUND");
    validateProfessorSkill(skill);
    const binding = byBinding.get(skillId);
    if (options.requireBinding !== false && (!binding || !binding.enabled || binding.hiddenByProfessor)) throw new Error("PROFESSOR_SKILL_NOT_BOUND");
    const version = selectedVersion(skill, binding);
    const entry = summarizeProfessorSkills([skill], binding ? [binding] : [], { includeInactive: true }).entries[0]!;
    details.push({ ...entry, content: version.content, version });
  }
  return details;
}

/** Build a compact tool directory. It contains contracts and bindings, never
 * implementation-specific schemas or execution details. */
export function summarizeProfessorTools(
  bindings: readonly ProfessorToolBinding[],
  options: { includeDisabled?: boolean } = {},
): ProfessorToolCatalog {
  const entries = bindings.map(validateProfessorToolBinding)
    .filter(binding => options.includeDisabled || binding.enabled)
    .map(binding => ({
      toolId: binding.toolId,
      summary: toolSummaries[binding.toolId] ?? "Authorized Professor capability.",
      permission: binding.permission,
      effect: binding.permission,
      environmentScope: binding.toolId === "production.read" ? "production-read" : "development",
      inputContract: "structured-object",
      outputContract: "structured-result",
      receiptContract: "durable-receipt",
      enabled: binding.enabled,
      revision: binding.revision,
      bound: true,
    } satisfies ProfessorToolCatalogEntry))
    .sort((a, b) => a.toolId.localeCompare(b.toolId));
  return { version: 1, entries, digest: professorToolBindingDigest(bindings) };
}

export function professorToolSummary(toolId: ProfessorToolId): string {
  return toolSummaries[toolId] ?? "Authorized Professor capability.";
}

/** Useful when a run snapshot must prove exactly which detail fragments were
 * loaded from a catalog. */
export function professorLoadedSkillDigest(details: readonly ProfessorSkillDetail[]): string {
  return digestBytes(canonicalBytes(["mao.professor-loaded-skills/1", details.map(detail => ({
    skillId: detail.skillId,
    versionId: detail.versionId,
    contentDigest: detail.contentDigest,
  })).sort((a, b) => a.skillId.localeCompare(b.skillId))]));
}

export function assertSkillDetailIntegrity(detail: ProfessorSkillDetail): void {
  if (detail.contentDigest !== professorSkillContentDigest(detail.content)) throw new Error("PROFESSOR_SKILL_DIGEST_MISMATCH");
  if (detail.versionId !== professorSkillVersionId(detail.version)) throw new Error("PROFESSOR_SKILL_VERSION_ID_MISMATCH");
}
