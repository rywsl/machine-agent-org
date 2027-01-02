import { canonicalBytes, digestBytes } from "./legacy/foundation";
import { validateProfessorGrant, type ProfessorGrant } from "./professor-domain";
import { bindProfessorSkill, createProfessorSkill, professorSkillContentDigest, type ProfessorSkill, type ProfessorSkillBinding } from "./professor-skills";

export const professorDelegationToolIds = [
  "delegation.inbox", "delegation.outbox", "delegation.search", "delegation.get",
  "delegation.reply", "delegation.lineage", "delegation.context", "delegation.evidence",
  "delegation.followup", "delegation.history", "delegation.create", "delegation.receipt",
] as const;

export const professorLearningToolIds = [
  "learning.reflect", "learning.ruminate", "learning.meditate", "learning.list",
  "knowledge.query", "skill.evaluate.get", "skill.schedule.get", "adversarial.query", "creative_advisory",
] as const;

export const professorPerfToolIds = [
  "perf.overview", "perf.study", "perf.budget", "perf.benchmark", "perf.baseline", "perf.compare", "perf.profile",
  "perf.verify", "perf.select", "perf.propose", "perf.review", "perf.compatibility", "perf.execute",
  "perf.cancel", "perf.reconcile",
] as const;

export const professorPerfEngineeringToolIds = [
  "code.read", "code.edit", "git.status", "git.diff", "git.branch", "git.commit", "git.push", "test.run", "build.run",
  "mao.action.read", "mao.action.execute", "ssh.machine.call", "project.upload", "production.read", "professor.message", "expert.meeting",
  "research.read", "research.search", "research.fetch",
] as const;

/** Stable platform tool identifiers. They describe control-plane capabilities,
 * while the grant and host still decide whether a call is permitted. */
export const professorToolIds = [
  ...professorDelegationToolIds, ...professorLearningToolIds, ...professorPerfToolIds, ...professorPerfEngineeringToolIds,
  "playwright", "docs.read", "docs.write", "board.read", "board.write",
  "skill.manage",
  "research.browser.open", "research.browser.observe", "research.browser.step", "research.browser.close",
  "factory.sandbox.manage", "factory.unit.design",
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
  if ((binding.toolId.startsWith("delegation.") || binding.toolId.startsWith("perf.") || binding.toolId.startsWith("learning.") ||
    ["knowledge.query", "skill.evaluate.get", "skill.schedule.get", "adversarial.query"].includes(binding.toolId) ||
    ["git.push", "ssh.machine.call", "project.upload"].includes(binding.toolId)) &&
    binding.permission !== commonToolPermissions[binding.toolId]) throw new Error("PROFESSOR_TOOL_PERMISSION_INVALID");
  return binding;
}

export function professorToolBindingDigest(bindings: readonly ProfessorToolBinding[]): string {
  const normalized = bindings.map(validateProfessorToolBinding).sort((a, b) => a.toolId.localeCompare(b.toolId));
  return digestBytes(canonicalBytes(["mao.professor-tool-pack/1", normalized.map(({ professorId, toolId, enabled, permission, revision }) => ({ professorId, toolId, enabled, permission, revision }))]));
}

const commonToolPermissions: Record<ProfessorToolId, ProfessorToolBinding["permission"]> = {
  "learning.reflect": "execute", "learning.ruminate": "execute", "learning.meditate": "execute", "learning.list": "read",
  "knowledge.query": "read", "skill.evaluate.get": "read", "skill.schedule.get": "read", "adversarial.query": "read", "creative_advisory": "execute",
  "perf.overview": "read", "perf.study": "write", "perf.budget": "write", "perf.benchmark": "execute",
  "perf.baseline": "write", "perf.compare": "write", "perf.profile": "read", "perf.verify": "execute",
  "perf.select": "execute", "perf.propose": "write", "perf.review": "write", "perf.compatibility": "read", "perf.execute": "execute",
  "perf.cancel": "execute", "perf.reconcile": "execute",
  "git.push": "write", "ssh.machine.call": "execute", "project.upload": "execute",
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

export function professorToolPermission(toolId: string): ProfessorToolBinding["permission"] | undefined {
  return toolSet.has(toolId) ? commonToolPermissions[toolId as ProfessorToolId] : undefined;
}

const roleToolExtras: Record<string, readonly ProfessorToolId[]> = {
  architect: ["research.read", "board.read"], researcher: ["research.read", "research.search", "research.fetch", "research.browser.open", "research.browser.observe", "research.browser.step", "research.browser.close", "docs.write"], developer: ["code.read", "code.edit", "git.status", "git.diff", "git.commit", "git.branch", "test.run", "build.run", "playwright"],
  backend: ["code.read", "code.edit", "git.status", "git.diff", "git.commit", "git.branch", "test.run", "build.run", "mao.action.read", "mao.action.execute"],
  qa: ["code.read", "git.status", "git.diff", "test.run", "build.run", "playwright", "mao.action.read"],
  devops: ["code.read", "git.status", "git.diff", "git.commit", "git.branch", "build.run", "mao.action.read", "mao.action.execute", "production.read"],
  product: ["docs.read", "docs.write", "board.read", "board.write", "research.read"],
  perf: [...professorPerfToolIds, ...professorPerfEngineeringToolIds],
  specialist: ["factory.sandbox.manage", "factory.unit.design", "factory.line.design", "factory.machine.compose", "factory.operator.compose", "factory.experiment.run", "factory.replay.run", "factory.stress.run", "factory.production.project", "factory.candidate.create", "factory.risk.analyze", "factory.emergency.stop", "factory.rollback"],
  creative_vision: ["code.read", "docs.read", "board.read", "professor.message", "expert.meeting", "playwright",
    "research.read", "research.search", "research.fetch", "research.browser.open", "research.browser.observe",
    "research.browser.step", "research.browser.close"],
};

export function defaultProfessorToolIds(kind: string): ProfessorToolId[] {
  if (kind === "custom") return [...professorDelegationToolIds, ...professorLearningToolIds];
  if (kind === "creative_vision") return [...new Set<ProfessorToolId>([
    ...professorDelegationToolIds, ...professorLearningToolIds, ...roleToolExtras.creative_vision,
  ])];
  const role = Object.hasOwn(roleToolExtras, kind) ? kind : "developer";
  return [...new Set<ProfessorToolId>(["code.read", "docs.read", "board.read", "skill.manage", "professor.message", "expert.meeting", "production.read", ...professorDelegationToolIds, ...professorLearningToolIds, ...roleToolExtras[role]])];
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
  creative_vision: [
    ["mao.skill.creative.vision-framing", "Creative vision framing", "Frame a product or business vision with audience, intent, constraints, opportunities, and a reviewable rationale."],
    ["mao.skill.creative.ideation", "Creative ideation", "Generate and compare bounded concepts using divergent exploration followed by explicit convergence criteria."],
    ["mao.skill.creative.expression", "Expression and narrative", "Shape concepts into clear language, narratives, references, and artifacts that communicate the intended experience."],
    ["mao.skill.creative.heuristics", "Heuristic thinking", "Use structured heuristics to expose assumptions, edge cases, unmet needs, and alternative interpretations without claiming certainty."],
    ["mao.skill.creative.business-scenarios", "Business-scenario exploration", "Connect creative proposals to business scenarios, user outcomes, operational constraints, and measurable acceptance signals."],
    ["mao.skill.creative.visual-direction", "Visual direction", "Turn a product goal into a coherent visual direction with references, constraints, and acceptance evidence."],
    ["mao.skill.creative.design-systems", "Visual design systems", "Define reusable visual tokens, layout rules, component states, and accessibility constraints without changing source code."],
    ["mao.skill.creative.storyboards", "Storyboards and prototypes", "Create bounded storyboards, interaction prototypes, and reviewable visual artifacts linked to the originating requirement."],
    ["mao.skill.creative.asset-review", "Asset review", "Inspect visual assets for consistency, provenance, licensing, responsive behavior, and content risks."],
    ["mao.skill.creative.visual-qa", "Visual acceptance", "Review served visual output against explicit criteria and record reproducible screenshots, diffs, and unresolved questions."],
  ],
  perf: [
    ["mao.skill.perf.baseline", "Reproducible performance baselines",
      "Pin the workload, revision, environment and resource envelope before measuring.\n\nRecord commit, source and dataset digests, compiler flags, runtime, dependencies, Machine revision, hardware, concurrency and timeout. Keep cold startup and warmed samples separate. Save raw measurements, failures and receipt IDs. Rebuild the baseline after a material environment change."],
    ["mao.skill.perf.benchmark", "Benchmark design and experimental statistics",
      "Compare paired trials on equivalent inputs and report uncertainty.\n\nFix work units, output quality, warmup, iteration count and decision limits before running. Alternate baseline and candidate order. Report sample count, median, tail latency, throughput, spread, error rate and peak resources. Recheck noisy or undersampled tails. Measure instrumented and uninstrumented runs separately."],
    ["mao.skill.perf.cpu", "CPU profiling and flame graphs",
      "Locate CPU hotspots and distinguish execution from waiting.\n\nCapture a bounded profile in an authorized sandbox. Align symbols to the build. Inspect wide stacks, then distinguish inclusive samples from self time and correlate with wall-clock traces. Reproduce a suspected bottleneck by changing one factor. Retain the profile artifact and sampling overhead."],
    ["mao.skill.perf.memory", "Memory and lifetime analysis",
      "Separate allocation churn, retained memory, leaks and collection pauses.\n\nMeasure steady-state RSS, peak working set, allocation rate and GC pauses during repeated load and idle phases. Compare heap snapshots by retention path. Bound caches and buffer pools. Recheck resource release after cancellation, failures and shutdown."],
    ["mao.skill.perf.algorithms", "Algorithms, data structures and locality",
      "Compare asymptotic cost and actual memory traffic over the input range.\n\nSweep sizes, skew, duplicates and empty inputs. Estimate work and retained bytes for indexing, incremental updates, batching and cache reuse. Verify invalidation and ordering. Compare packed and pointer-heavy layouts, including conversion cost and worst-case behavior."],
    ["mao.skill.perf.concurrency", "Concurrency and contention",
      "Measure queue wait, lock hold time and scheduler overhead independently.\n\nSweep worker counts under the same CPU quota and arrival rate. Inspect blocked stacks, pool saturation and tail latency. Bound queues and apply backpressure. Exercise races, cancellation, ordering and idempotency before increasing parallelism."],
    ["mao.skill.perf.storage", "Database and storage performance",
      "Expose expensive query plans, excess round trips and storage contention.\n\nReplay a redacted dataset in development. Compare estimated and actual row counts, index coverage, pool waits, transaction duration and write amplification. Count filesystem calls, CAS and archive reads, serialization passes and bytes copied. Verify consistency and recovery after each change."],
    ["mao.skill.perf.network", "Network and I/O efficiency",
      "Measure end-to-end transfer and queueing costs across process and host boundaries.\n\nSeparate handshake, request count, bytes, serialization, compression, congestion and retry time. Compare connection reuse, bounded batching and streaming on both slow and fast links. Check backpressure, cancellation and the effect of partial responses."],
    ["mao.skill.perf.frontend", "Browser and graphics performance",
      "Trace user interactions on desktop and mobile with the same dataset.\n\nCompare the network waterfall, bundle size, React commits, long tasks, DOM layout, heap growth and frame times. For Canvas, WebGL and WebGPU include texture uploads, synchronization and readback. Verify interaction latency and rendered quality on the served build."],
    ["mao.skill.perf.python", "Python hotspot migration",
      "Isolate a measured Python hotspot behind a small tested boundary.\n\nCompare a better algorithm, batching and a native module or isolated Machine. Preserve Python exceptions, type conversions, ownership and cancellation. Measure import time, argument conversion, GIL contention and return copies. Replay golden cases against the Python implementation before switching."],
    ["mao.skill.perf.native", "Rust, C/C++ and platform-native implementations",
      "Select a language and build target from measured constraints and deployment costs.\n\nFor Rust and C/C++ check ownership, memory safety, compiler flags and target features. For Swift or Objective-C check object lifetimes, thread affinity and platform availability. Isolate host-specific binaries in managed extensions or Machines. Verify removal leaves the portable MAO control plane usable."],
    ["mao.skill.perf.abi", "FFI, ABI and cross-language data transfer",
      "Measure the complete foreign call including marshaling, copying and synchronization.\n\nSpecify widths, alignment, byte order, buffer ownership, release, version negotiation and error codes. Compare batched FFI, WASM and a Machine boundary against a no-op call at each payload size. Test incompatible ABIs, invalid lengths, resource cleanup and fallback."],
    ["mao.skill.perf.acceleration", "SIMD and GPU acceleration",
      "Measure crossover points for scalar, vectorized and accelerator variants.\n\nCheck ISA, driver, device memory, alignment and tail elements. Include kernel setup, transfer in both directions and synchronization. Compare precision and quality against declared tolerances. Keep a verified compatible fallback for unsupported instructions or unavailable devices."],
    ["mao.skill.perf.compatibility", "Implementation compatibility and fallback",
      "Map each immutable variant to compatible hosts and a stable logical contract.\n\nCheck OS, architecture, ISA, ABI, dependencies, memory, health, approval and effect scope. Pin the selected revision for each call. Replay decisions under changing load and compare switching cost over a stable window. Reconcile unknown effects before any retry."],
    ["mao.skill.perf.differential", "Differential and property-based verification",
      "Verify equivalent behavior on shared inputs, including quality limits and failures.\n\nUse a versioned golden set, seeded random inputs, boundary cases and concurrent repetitions. Compare schemas, exceptions, ordering, cancellation and effects. Set absolute, relative or perceptual tolerances before the experiment. Keep failing examples and prevent promotion when correctness is uncertain."],
    ["mao.skill.perf.regression", "Performance budgets and regression review",
      "Compare a proposed change with the pinned baseline and applicable budget.\n\nIdentify the metric, units, direction, limit, scope and budget revision. Attach the affected input, raw samples, qualification evidence and PR head to the review. Only an enabled mandatory budget can turn a performance finding into a blocking concern. Preserve QA and Human Lock authority."],
    ["mao.skill.perf.remote", "Cross-host scheduling and SSH Machines",
      "Compare local execution with authorized remote Machines at multiple input sizes.\n\nInclude transfer, startup, queueing, remote computation and result retrieval. Use verified project bundles and bound operations with host identity, lease and generation checks. Track saturated or offline hosts and reconcile uncertain receipts before resubmitting work."],
    ["mao.skill.perf.factory", "Factory throughput and unit cost",
      "Find the limiting production stage using a redacted snapshot and sandbox replay.\n\nTrace each Operator, Machine, unit and line by stable ID. Compare service time, idle wait, queue depth, retries, resource use and cost per accepted product. Change one scheduling or batching rule and measure the whole line under the same arrival pattern."],
    ["mao.skill.perf.agent", "Agent, model and perception cost",
      "Attribute wall time, tokens, cache hits and compute to individual Harness turns.\n\nSeparate startup, model time, tool latency and repeated work. Trace MCU perception and CrossDesk capture, transport and action delays. Compare bounded deterministic scripts, context reuse, batching and quantization with unchanged output quality. Avoid recurring model calls when metrics are stable."],
    ["mao.skill.perf.report", "Optimization study and migration report",
      "Report end-to-end benefit, uncertainty and long-term cost for each candidate.\n\nLink baseline, study, implementation, profile, verification and selection receipts. Preserve regressions, failed trials and inconclusive outcomes. Explain any decision to keep the original. For major migrations include architecture review, compatibility, data protection, rollout, rollback and Principal approval."],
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

function builtinContent(name: string, description: string): string {
  return `# ${name}\n\n${description}\n\n## Evidence and boundaries\n\n- Treat this skill as an implementation contract, not an authority grant.\n- Preserve the input, output, effect, receipt, revision and failure semantics of the operation.\n- Verify claims with reproducible artifacts before promotion.\n- Stop and report blocked, stale or unknown effects instead of guessing.\n\nThis platform skill is immutable at version 1.0.0. Its source and import history are retained in provenance.`;
}

const builtinSkillSource = {
  originalUrl: "https://github.com/rywsl/machine-agent-org/blob/main/backend/src/professor-catalog.ts",
  sourceCommit: "HEAD",
  originalPath: "backend/src/professor-catalog.ts#roleSkills",
  license: "repository-defined",
};

export function builtinProfessorSkills(now: string, createdBy = "mao.platform.catalog"): ProfessorSkill[] {
  const all = new Map<string, readonly [string, string, string]>();
  for (const skill of commonSkills) all.set(skill[0], skill);
  for (const skills of Object.values(roleSkills)) for (const skill of skills) all.set(skill[0], skill);
  return [...all.values()].map(([id, name, description]) => {
    const content = builtinContent(name, description);
    const sourceDigest = professorSkillContentDigest(content);
    return createProfessorSkill({
    id, name, scope: "platform", sourceKind: "builtin", status: "active", createdBy, createdAt: now, version: "1.0.0",
    content, provenance: { sourceKind: "builtin", sourceRef: `mao://builtin-skills/${id}`, sourceDigest, fileDigest: sourceDigest,
      ...builtinSkillSource, importer: "mao.professor-catalog", importedAt: now,
      importHistory: [{ importedAt: now, importer: "mao.professor-catalog", action: "created", sourceRef: `mao://builtin-skills/${id}`, sourceDigest }] },
    });
  });
}

export function builtinSkillIdsForProfessorKind(kind: string): string[] {
  const skills = Object.hasOwn(roleSkills, kind) ? roleSkills[kind] : [];
  const methods = kind === "perf" ? ["mao.skill.research.sources", "mao.skill.research.verify", "mao.skill.research.compare"] : [];
  return [...commonSkills.map(skill => skill[0]), ...skills.map(skill => skill[0]), ...methods];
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
