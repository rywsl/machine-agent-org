import { canonicalBytes, digestBytes } from "./legacy/foundation";
import { validateProfessorGrant, type ProfessorGrant } from "./professor-domain";
import { bindProfessorSkill, createProfessorSkill, professorSkillContentDigest, type ProfessorSkill, type ProfessorSkillBinding } from "./professor-skills";

export const professorDelegationToolIds = [
  "delegation.inbox", "delegation.outbox", "delegation.search", "delegation.get",
  "delegation.reply", "delegation.lineage", "delegation.context", "delegation.evidence",
  "delegation.followup", "delegation.history", "delegation.create", "delegation.receipt",
] as const;

/** Stable platform tool identifiers. They describe control-plane capabilities,
 * while the grant and host still decide whether a call is permitted. */
export const professorToolIds = [
  ...professorDelegationToolIds,
  "code.read", "code.edit", "git.status", "git.diff", "git.commit", "git.branch",
  "test.run", "build.run", "playwright", "docs.read", "docs.write", "board.read", "board.write",
  "skill.manage", "professor.message", "expert.meeting", "research.read", "research.search", "research.fetch", "mao.action.read",
  "research.browser.open", "research.browser.observe", "research.browser.step", "research.browser.close",
  "mao.action.execute", "production.read", "factory.sandbox.manage", "factory.unit.design",
  "factory.line.design", "factory.machine.compose", "factory.operator.compose", "factory.experiment.run",
  "factory.replay.run", "factory.stress.run", "factory.production.project", "factory.candidate.create",
  "factory.risk.analyze", "factory.emergency.stop", "factory.rollback",
] as const;
export type ProfessorToolId = typeof professorToolIds[number];

export type ProfessorToolBinding = {
  professorId: string;
  toolId: ProfessorToolId;
  enabled: boolean;
  permission: "read" | "write" | "execute";
  revision: number;
  updatedBy: string;
  updatedAt: string;
};

export type ProfessorToolPack = {
  revision: string;
  bindings: ProfessorToolBinding[];
};

const toolSet = new Set<string>(professorToolIds);
const nonEmpty = (value: unknown, field: string, max = 512): string => {
  if (typeof value !== "string" || !value.trim() || value.length > max) throw new Error(`PROFESSOR_TOOL_${field.toUpperCase()}_INVALID`);
  return value.trim();
};

export function validateProfessorToolBinding(binding: ProfessorToolBinding): ProfessorToolBinding {
  nonEmpty(binding.professorId, "professor_id");
  if (!toolSet.has(binding.toolId)) throw new Error("PROFESSOR_TOOL_ID_INVALID");
  if (typeof binding.enabled !== "boolean") throw new Error("PROFESSOR_TOOL_ENABLED_INVALID");
  if (binding.permission !== "read" && binding.permission !== "write" && binding.permission !== "execute") throw new Error("PROFESSOR_TOOL_PERMISSION_INVALID");
  if (!Number.isSafeInteger(binding.revision) || binding.revision < 1) throw new Error("PROFESSOR_TOOL_REVISION_INVALID");
  nonEmpty(binding.updatedBy, "updated_by");
  nonEmpty(binding.updatedAt, "updated_at", 64);
  if (binding.toolId === "production.read" && binding.permission !== "read") throw new Error("PROFESSOR_TOOL_PRODUCTION_WRITE_FORBIDDEN");
  if (binding.toolId.startsWith("delegation.") && binding.permission !== commonToolPermissions[binding.toolId]) throw new Error("PROFESSOR_TOOL_PERMISSION_INVALID");
  return binding;
}

export function professorToolBindingDigest(bindings: readonly ProfessorToolBinding[]): string {
  const normalized = bindings.map(validateProfessorToolBinding).sort((a, b) => a.toolId.localeCompare(b.toolId));
  return digestBytes(canonicalBytes(["mao.professor-tool-pack/1", normalized.map(({ professorId, toolId, enabled, permission, revision }) => ({ professorId, toolId, enabled, permission, revision }))]));
}

const commonToolPermissions: Record<ProfessorToolId, ProfessorToolBinding["permission"]> = {
  "delegation.inbox": "read", "delegation.outbox": "read", "delegation.search": "read", "delegation.get": "read",
  "delegation.reply": "read", "delegation.lineage": "read", "delegation.context": "read", "delegation.evidence": "read",
  "delegation.followup": "execute", "delegation.history": "read", "delegation.create": "execute", "delegation.receipt": "read",
  "code.read": "read", "code.edit": "write", "git.status": "read", "git.diff": "read", "git.commit": "write", "git.branch": "write",
  "test.run": "execute", "build.run": "execute", playwright: "execute", "docs.read": "read", "docs.write": "write", "board.read": "read", "board.write": "write",
  "skill.manage": "write", "professor.message": "execute", "expert.meeting": "execute", "research.read": "read", "research.search": "execute", "research.fetch": "execute", "research.browser.open": "read", "research.browser.observe": "read", "research.browser.step": "execute", "research.browser.close": "execute", "mao.action.read": "read",
  "mao.action.execute": "execute", "production.read": "read", "factory.sandbox.manage": "write", "factory.unit.design": "write",
  "factory.line.design": "write", "factory.machine.compose": "write", "factory.operator.compose": "write", "factory.experiment.run": "execute",
  "factory.replay.run": "execute", "factory.stress.run": "execute", "factory.production.project": "write", "factory.candidate.create": "write",
  "factory.risk.analyze": "read", "factory.emergency.stop": "execute", "factory.rollback": "execute",
};

const roleToolExtras: Record<string, readonly ProfessorToolId[]> = {
  architect: ["research.read", "board.read"], researcher: ["research.read", "research.search", "research.fetch", "research.browser.open", "research.browser.observe", "research.browser.step", "research.browser.close", "docs.write"], developer: ["code.read", "code.edit", "git.status", "git.diff", "git.commit", "git.branch", "test.run", "build.run", "playwright"],
  backend: ["code.read", "code.edit", "git.status", "git.diff", "git.commit", "git.branch", "test.run", "build.run", "mao.action.read", "mao.action.execute"],
  qa: ["code.read", "git.status", "git.diff", "test.run", "build.run", "playwright", "mao.action.read"],
  devops: ["code.read", "git.status", "git.diff", "git.commit", "git.branch", "build.run", "mao.action.read", "mao.action.execute", "production.read"],
  product: ["docs.read", "docs.write", "board.read", "board.write", "research.read"],
  specialist: ["factory.sandbox.manage", "factory.unit.design", "factory.line.design", "factory.machine.compose", "factory.operator.compose", "factory.experiment.run", "factory.replay.run", "factory.stress.run", "factory.production.project", "factory.candidate.create", "factory.risk.analyze", "factory.emergency.stop", "factory.rollback"],
};

export function defaultProfessorToolIds(kind: string): ProfessorToolId[] {
  if (kind === "custom") return [...professorDelegationToolIds];
  const role = Object.hasOwn(roleToolExtras, kind) ? kind : "developer";
  return [...new Set<ProfessorToolId>(["code.read", "docs.read", "board.read", "skill.manage", "professor.message", "expert.meeting", "production.read", ...professorDelegationToolIds, ...roleToolExtras[role]])];
}

function toolBindings(professorId: string, ids: readonly ProfessorToolId[], now: string, actor: string): ProfessorToolBinding[] {
  return ids.map(toolId => validateProfessorToolBinding({ professorId, toolId, enabled: true, permission: commonToolPermissions[toolId], revision: 1, updatedBy: actor, updatedAt: now }));
}

export function professorDelegationToolBindings(professorId: string, now: string, actor = "mao.platform.catalog"): ProfessorToolBinding[] {
  return toolBindings(professorId, professorDelegationToolIds, now, actor);
}

export function professorDelegationGrant(professorId: string, projectIds: ProfessorGrant["projectIds"], actor: string) {
  return {
    id: `grant:${professorId}:mailbox`,
    ...validateProfessorGrant({
      professorId, businessSystemIds: "*", projectIds,
      capabilities: ["project.read", "professor.message"], productionRead: false, productionWrite: false,
      externalGit: "bound-only", revision: "1", grantedBy: actor,
    }),
  };
}

export function defaultProfessorToolBindings(professorId: string, kind: string, now: string, actor = "mao.platform.catalog"): ProfessorToolBinding[] {
  return toolBindings(professorId, defaultProfessorToolIds(kind), now, actor);
}

export function createProfessorToolPack(bindings: readonly ProfessorToolBinding[]): ProfessorToolPack {
  const normalized = bindings.map(validateProfessorToolBinding).sort((a, b) => a.toolId.localeCompare(b.toolId));
  return { revision: professorToolBindingDigest(normalized), bindings: normalized };
}

export function updateProfessorToolBinding(binding: ProfessorToolBinding, input: { enabled?: boolean; permission?: ProfessorToolBinding["permission"]; updatedBy: string; updatedAt: string; expectedRevision: number }): ProfessorToolBinding {
  validateProfessorToolBinding(binding);
  if (binding.revision !== input.expectedRevision) throw new Error("PROFESSOR_TOOL_REVISION_CONFLICT");
  const next = { ...binding, ...(input.enabled === undefined ? {} : { enabled: input.enabled }), ...(input.permission === undefined ? {} : { permission: input.permission }), revision: binding.revision + 1, updatedBy: nonEmpty(input.updatedBy, "updated_by"), updatedAt: nonEmpty(input.updatedAt, "updated_at", 64) };
  return validateProfessorToolBinding(next);
}

const commonSkills = [
  ["mao.skill.common.work-loop", "MAO resident work loop", "Maintain a durable work loop with explicit intake, execution, receipts, recovery, and handoff."],
  ["mao.skill.common.work-items", "Work item decomposition", "Decompose and update Epic, Feature, User Story, Task, and Sub-task while preserving parent links."],
  ["mao.skill.common.change-audit", "Worktree and change audit", "Inspect status, diff, affected contracts, and unrelated changes before editing."],
  ["mao.skill.common.evidence", "Evidence-first verification", "Prefer reproducible evidence, targeted tests, served artifacts, and explicit acceptance receipts."],
  ["mao.skill.common.handoff", "Structured handoff and receipts", "Record decisions, outputs, blockers, unknown effects, and recovery instructions in durable receipts."],
  ["mao.skill.common.failure", "Failure and unknown-effect handling", "Classify failures, preserve unknown effects, reconcile before retry, and never silently treat anomalies as success."],
  ["mao.skill.common.git", "Git change discipline", "Use scoped branches, English Conventional Commits, precise summaries, and verified push state."],
  ["mao.skill.common.security", "Security and permission boundaries", "Respect principal scope, production read-only rules, grants, leases, and audit requirements."],
  ["mao.skill.common.docs", "Documentation and acceptance sync", "Keep specifications, user guides, testing maps, implementation, and acceptance evidence aligned."],
] as const;

const roleSkills: Record<string, readonly [string, string, string][]> = {
  architect: [
    ["mao.skill.architecture.system", "System architecture", "Design bounded components, lifecycle contracts, and durable ownership boundaries."],
    ["mao.skill.architecture.adr", "ADR and design decisions", "Write concise ADRs with alternatives, consequences, invariants, and migration evidence."],
    ["mao.skill.architecture.dependencies", "Dependency analysis", "Map dependency and failure propagation across modules, services, and environments."],
    ["mao.skill.architecture.api", "API and data contracts", "Specify versioned API, persistence, receipts, state transitions, and compatibility contracts."],
    ["mao.skill.architecture.threats", "Threat modeling", "Identify trust boundaries, abuse cases, capability escalation, and mitigations."],
    ["mao.skill.architecture.impact", "Cross-module impact analysis", "Trace changes to callers, stores, workers, UI, docs, tests, and external effects."],
  ],
  researcher: [
    ["mao.skill.research.sources", "Network and repository research", "Research primary sources and code repositories with bounded, auditable evidence."],
    ["mao.skill.research.verify", "Original-source verification", "Verify claims against authoritative source material and record source dates and limits."],
    ["mao.skill.research.compare", "Literature and solution comparison", "Compare approaches using explicit criteria, evidence, and known tradeoffs."],
    ["mao.skill.research.benchmark", "Benchmark design", "Design repeatable benchmarks with workload, metrics, controls, and replay artifacts."],
    ["mao.skill.research.report", "Research reports", "Produce structured findings, open questions, and implementation-ready recommendations."],
  ],
  developer: [
    ["mao.skill.developer.react", "React and TypeScript development", "Implement typed, maintainable React and TypeScript changes with scoped tests."],
    ["mao.skill.developer.design-system", "MAO design system", "Follow existing MAO visual, interaction, accessibility, and responsive conventions."],
    ["mao.skill.developer.a11y", "Accessibility checks", "Check keyboard, semantics, focus, labels, contrast, and screen-reader behavior."],
    ["mao.skill.developer.playwright", "Playwright testing", "Exercise user-visible flows against served builds and preserve stable selectors."],
    ["mao.skill.developer.responsive", "Responsive and mobile interaction", "Keep desktop and ordinary browser layouts coherent with standalone mobile navigation."],
    ["mao.skill.developer.visual", "Visual and served-build verification", "Verify built artifacts, visual regressions, and the actual served bundle."],
  ],
  backend: [
    ["mao.skill.backend.typescript", "TypeScript and Bun backend", "Implement backend contracts with strict validation and Bun-compatible tests."],
    ["mao.skill.backend.api", "API contracts", "Keep sync and async routes aligned with stable status, error, and receipt contracts."],
    ["mao.skill.backend.migrations", "Database migrations", "Design additive migrations, restart compatibility, indexes, and archive coverage."],
    ["mao.skill.backend.concurrency", "Concurrency and lease fencing", "Use generation, lease, CAS, and idempotency fences across workers and retries."],
    ["mao.skill.backend.receipts", "Receipts and reconcile", "Persist side-effect receipts, classify unknown effects, and reconcile read-only before retry."],
    ["mao.skill.backend.security", "Backend security boundaries", "Enforce principal scope, production write denial, secret references, and redaction."],
  ],
  qa: [
    ["mao.skill.qa.test-plan", "Test planning", "Plan unit, integration, browser, external, recovery, and replay coverage."],
    ["mao.skill.qa.test-execution", "Test execution", "Execute the selected test matrix, preserve command output, and distinguish pass, fail, skip, and blocked results."],
    ["mao.skill.qa.unit-integration", "Unit and integration testing", "Execute and interpret unit and integration suites with deterministic fixtures, isolation, and durable test receipts."],
    ["mao.skill.qa.playwright", "Playwright end-to-end testing", "Exercise browser workflows against the served build with stable selectors, desktop coverage, and mobile navigation checks."],
    ["mao.skill.qa.acceptance-criteria", "Acceptance criteria parsing", "Parse user stories and specifications into observable acceptance criteria, boundary cases, and required evidence."],
    ["mao.skill.qa.pr-diff-review", "PR diff review", "Review the complete diff and affected callers for correctness, regressions, security boundaries, and missing tests."],
    ["mao.skill.qa.failure-matrix", "Failure matrix", "Enumerate expected, unexpected, timeout, cancellation, stale, and unknown-effect cases."],
    ["mao.skill.qa.property", "Property-based testing", "Check invariants with generated inputs and minimal counterexamples."],
    ["mao.skill.qa.replay", "Replay and recovery testing", "Exercise restart, duplicate delivery, lease takeover, reconcile, and publication replay."],
    ["mao.skill.qa.receipts-lineage", "Receipt, revision, digest, and lineage", "Trace each result to its request, revision, digest, receipt, source, and parent evidence without inferring links."],
    ["mao.skill.qa.unknown-reconcile", "Unknown, blocked, and reconcile handling", "Keep unknown effects and blocked work explicit, request reconciliation evidence, and prevent blind retries."],
    ["mao.skill.qa.evidence-questions", "Evidence sufficiency questions", "Ask focused questions when evidence is insufficient instead of treating missing evidence as a pass."],
    ["mao.skill.qa.proofs", "Invariants and proof obligations", "Make safety and promotion obligations explicit and independently checkable."],
    ["mao.skill.qa.acceptance-report", "Acceptance reports and review receipts", "Produce a bounded acceptance report with findings, limitations, commands, artifacts, and a durable review receipt."],
    ["mao.skill.qa.production-readonly", "Production read-only acceptance", "Verify production writes are rejected and read-only views remain scoped and auditable."],
  ],
  devops: [
    ["mao.skill.devops.providers", "GitHub and GitLab providers", "Handle provider identities, namespaces, repository binding, and remote verification."],
    ["mao.skill.devops.oauth", "OAuth and token credentials", "Use PKCE sessions, vault references, token fallback, expiry, revocation, and replay-safe callbacks."],
    ["mao.skill.devops.actions", "MAO Action", "Define, run, cancel, reconcile, and record MAO Actions without external control-plane LLM calls."],
    ["mao.skill.devops.environments", "Development, test, production environments", "Keep environment revisions and promotion order explicit, with production read-only Professor access."],
    ["mao.skill.devops.release", "Release, rollback, and reconcile", "Verify artifacts, publish, rollback, and reconcile provider or deployment effects."],
    ["mao.skill.devops.ci", "Build and deployment acceptance", "Validate CI, generated artifacts, deployment state, and served outputs."],
  ],
  product: [
    ["mao.skill.product.decomposition", "Agile hierarchy", "Translate goals into Epic, Feature, User Story, Task, and Sub-task."],
    ["mao.skill.product.acceptance", "Acceptance criteria", "Write observable, testable acceptance criteria and edge cases."],
    ["mao.skill.product.docs", "User documentation", "Keep user-facing guides accurate, concise, and aligned with delivered behavior."],
    ["mao.skill.product.changelog", "Change notes", "Summarize user impact, migration, compatibility, and verification evidence."],
    ["mao.skill.product.board", "Board states and subscriptions", "Use todo, suspend, blocked, and done semantics with explicit subscription rules."],
  ],
  specialist: [
    ["mao.skill.factory.orchestration", "MAO factory orchestration", "Translate a business objective into bounded MAO production units and a production line with explicit ownership and receipts."],
    ["mao.skill.factory.production-unit", "Production Unit design", "Design production units with Machine, Operator, Action, port, retry, and replacement boundaries."],
    ["mao.skill.factory.production-line", "Production Line design", "Compose production units into a deterministic line with explicit edges, material contracts, and join policy."],
    ["mao.skill.factory.machine-compose", "Machine composition", "Compose existing MAO, open-source, web, CLI, and API Machines without crossing environment boundaries."],
    ["mao.skill.factory.operator-compose", "Operator composition", "Bind Operators to Machines and preserve the agent-to-script replacement contract."],
    ["mao.skill.factory.sandbox", "Development sandbox management", "Create isolated development sandboxes with repository, configuration, credential, and data boundaries."],
    ["mao.skill.factory.experiment", "Experiment and replay", "Run bounded experiments, replay recorded inputs, and preserve receipts for every outcome."],
    ["mao.skill.factory.stress", "Stress testing", "Exercise multi-unit lines under load and classify failures, timeouts, and unknown effects."],
    ["mao.skill.factory.environments", "Environment isolation", "Keep development, optional test, and production revisions and mutable state separate."],
    ["mao.skill.factory.production-read", "Production projection reads", "Read redacted production projections and historical snapshots without writing production state."],
    ["mao.skill.factory.action-recipe", "Action recipes", "Define safe MAO Action recipes with input, output, receipt, cancellation, and reconcile contracts."],
    ["mao.skill.factory.capability-profile", "Capability profiles", "Record Machine, Operator, Action, environment, and compatibility capabilities with evidence."],
    ["mao.skill.factory.candidate", "Immutable production candidates", "Freeze source revisions, configuration, permissions, evidence, risks, and rollback data into an immutable candidate."],
    ["mao.skill.factory.risk-rollback", "Risk and rollback analysis", "Identify promotion risks and prepare a rollback target using generation and lease fencing."],
  ],
};

function builtinContent(name: string, description: string): string { return `# ${name}\n\n${description}\n\nThis is a platform builtin skill. Its version is immutable and its provenance is recorded by MAO.`; }

export function builtinProfessorSkills(now: string, createdBy = "mao.platform.catalog"): ProfessorSkill[] {
  const all = new Map<string, readonly [string, string, string]>();
  for (const skill of commonSkills) all.set(skill[0], skill);
  for (const skills of Object.values(roleSkills)) for (const skill of skills) all.set(skill[0], skill);
  return [...all.values()].map(([id, name, description]) => createProfessorSkill({
    id, name, scope: "platform", sourceKind: "builtin", status: "active", createdBy, createdAt: now, version: "1.0.0",
    content: builtinContent(name, description), provenance: { sourceKind: "builtin", sourceRef: `mao://builtin-skills/${id}`, sourceDigest: professorSkillContentDigest(description), importer: "mao.professor-catalog", importedAt: now },
  }));
}

export function builtinSkillIdsForProfessorKind(kind: string): string[] {
  const skills = Object.hasOwn(roleSkills, kind) ? roleSkills[kind] : [];
  return [...commonSkills.map(skill => skill[0]), ...skills.map(skill => skill[0])];
}

export function bindBuiltinProfessorSkills(professorId: string, kind: string, now: string, actor = "mao.platform.catalog"): ProfessorSkillBinding[] {
  const skills = new Map(builtinProfessorSkills(now, actor).map(skill => [skill.id, skill]));
  return builtinSkillIdsForProfessorKind(kind).map(skillId => bindProfessorSkill(skills.get(skillId)!, { professorId, enabled: true, hiddenByProfessor: false, pinnedVersion: "1.0.0", revision: 1, updatedBy: actor, updatedAt: now }));
}

export function professorSkillPackRevision(skills: readonly ProfessorSkill[], bindings: readonly ProfessorSkillBinding[]): string {
  const selected = bindings.filter(binding => binding.enabled && !binding.hiddenByProfessor).map(binding => {
    const skill = skills.find(item => item.id === binding.skillId);
    const version = skill?.versions.find(item => item.version === binding.pinnedVersion);
    if (!skill || !version) throw new Error("PROFESSOR_SKILL_PACK_VERSION_MISSING");
    return { skillId: skill.id, version: version.version, contentDigest: version.contentDigest };
  }).sort((a, b) => a.skillId.localeCompare(b.skillId));
  return digestBytes(canonicalBytes(["mao.professor-skill-pack/1", selected]));
}

export function professorSkillDigests(skills: readonly ProfessorSkill[], bindings: readonly ProfessorSkillBinding[]): string[] {
  return bindings.filter(binding => binding.enabled && !binding.hiddenByProfessor).map(binding => {
    const skill = skills.find(item => item.id === binding.skillId);
    const version = skill?.versions.find(item => item.version === binding.pinnedVersion);
    if (!skill || !version) throw new Error("PROFESSOR_SKILL_BINDING_VERSION_MISSING");
    return version.contentDigest;
  }).sort();
}
