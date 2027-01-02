import type { AsyncStateDatabase, StateDatabase } from "./state-database";
import { randomUuid, SystemClock, type Clock } from "./legacy/foundation";
import { sshMachineSchema } from "./ssh-machine";

/** Additive persistence schema for Professor and development orchestration. */
export const professorDevelopmentSchema = `
  ${sshMachineSchema}
  CREATE TABLE IF NOT EXISTS learning_records (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL, kind TEXT NOT NULL, subject_type TEXT NOT NULL, subject_id TEXT NOT NULL,
    request_id TEXT NOT NULL, status TEXT NOT NULL, revision INTEGER NOT NULL, generation INTEGER NOT NULL,
    digest TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS learning_records_scope ON learning_records(project_id,kind,updated_at,id);
  CREATE INDEX IF NOT EXISTS learning_records_subject ON learning_records(project_id,subject_type,subject_id,updated_at,id);
  CREATE TABLE IF NOT EXISTS creative_advisories (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL, caller_id TEXT NOT NULL, request_id TEXT NOT NULL,
    subject_id TEXT, run_id TEXT, delegation_id TEXT, status TEXT NOT NULL, revision INTEGER NOT NULL,
    receipt_id TEXT NOT NULL, digest TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    UNIQUE(project_id,caller_id,request_id)
  );
  CREATE INDEX IF NOT EXISTS creative_advisories_scope ON creative_advisories(project_id,subject_id,created_at,id);
  CREATE TABLE IF NOT EXISTS ideas (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL, subject_type TEXT NOT NULL, subject_id TEXT NOT NULL,
    request_id TEXT NOT NULL, status TEXT NOT NULL, revision INTEGER NOT NULL, generation INTEGER NOT NULL,
    digest TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS ideas_scope ON ideas(project_id,status,updated_at,id);
  CREATE INDEX IF NOT EXISTS ideas_subject ON ideas(project_id,subject_type,subject_id,updated_at,id);
  CREATE TABLE IF NOT EXISTS idea_revisions (
    id TEXT PRIMARY KEY, idea_id TEXT NOT NULL, project_id TEXT NOT NULL, idea_revision INTEGER NOT NULL,
    subject_type TEXT NOT NULL, subject_id TEXT NOT NULL, digest TEXT NOT NULL, status TEXT NOT NULL,
    payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    UNIQUE(idea_id,idea_revision)
  );
  CREATE INDEX IF NOT EXISTS idea_revisions_scope ON idea_revisions(project_id,idea_id,idea_revision);
  CREATE TABLE IF NOT EXISTS idea_receipts (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL, idea_id TEXT NOT NULL, request_id TEXT NOT NULL,
    operation TEXT NOT NULL, status TEXT NOT NULL, receipt_digest TEXT NOT NULL, payload TEXT NOT NULL,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idea_receipts_scope ON idea_receipts(project_id,idea_id,created_at,id);
  CREATE TABLE IF NOT EXISTS performance_records (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL, kind TEXT NOT NULL, subject_id TEXT NOT NULL,
    request_id TEXT NOT NULL, status TEXT NOT NULL, revision INTEGER NOT NULL, generation INTEGER NOT NULL,
    digest TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS performance_records_scope ON performance_records(project_id,kind,subject_id,updated_at);
  CREATE INDEX IF NOT EXISTS performance_records_request ON performance_records(project_id,request_id,kind);
  CREATE INDEX IF NOT EXISTS performance_records_patrol ON performance_records(kind,project_id,id);
  CREATE TABLE IF NOT EXISTS adversarial_reviews (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL, subject_type TEXT NOT NULL, subject_id TEXT NOT NULL,
    subject_revision INTEGER NOT NULL, request_id TEXT NOT NULL, status TEXT NOT NULL, revision INTEGER NOT NULL,
    digest TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    UNIQUE(project_id,subject_id,subject_revision,request_id)
  );
  CREATE INDEX IF NOT EXISTS adversarial_reviews_scope ON adversarial_reviews(project_id,subject_type,subject_id,subject_revision);
  CREATE TABLE IF NOT EXISTS diagnostic_envelopes (
    id TEXT PRIMARY KEY, project_id TEXT, category TEXT NOT NULL, code TEXT NOT NULL,
    status TEXT NOT NULL, revision INTEGER NOT NULL, payload TEXT NOT NULL,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS diagnostic_envelopes_scope ON diagnostic_envelopes(project_id,category,created_at,id);
  CREATE TABLE IF NOT EXISTS delegations (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, sender_id TEXT NOT NULL, recipient_id TEXT NOT NULL, request_id TEXT NOT NULL, status TEXT NOT NULL, revision INTEGER NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(project_id,sender_id,request_id));
  CREATE INDEX IF NOT EXISTS idx_delegations_scope ON delegations(project_id,created_at);
  CREATE TABLE IF NOT EXISTS delegation_bodies (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, delegation_id TEXT NOT NULL, status TEXT NOT NULL, revision INTEGER NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS idx_delegation_bodies_scope ON delegation_bodies(project_id,delegation_id);
  CREATE TABLE IF NOT EXISTS delegation_replies (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, delegation_id TEXT NOT NULL, status TEXT NOT NULL, revision INTEGER NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS idx_delegation_replies_scope ON delegation_replies(project_id,delegation_id);
  CREATE TABLE IF NOT EXISTS delegation_relations (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, delegation_id TEXT NOT NULL, upstream_id TEXT NOT NULL, status TEXT NOT NULL, revision INTEGER NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS idx_delegation_relations_scope ON delegation_relations(project_id,delegation_id);
  CREATE TABLE IF NOT EXISTS delegation_context_snapshots (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, delegation_id TEXT NOT NULL, status TEXT NOT NULL, revision INTEGER NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS idx_delegation_context_snapshots_scope ON delegation_context_snapshots(project_id,delegation_id);
  CREATE TABLE IF NOT EXISTS delegation_evidence_refs (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, delegation_id TEXT NOT NULL, status TEXT NOT NULL, revision INTEGER NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS idx_delegation_evidence_refs_scope ON delegation_evidence_refs(project_id,delegation_id);
  CREATE TABLE IF NOT EXISTS delegation_receipts (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, delegation_id TEXT NOT NULL, status TEXT NOT NULL, revision INTEGER NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS idx_delegation_receipts_scope ON delegation_receipts(project_id,delegation_id);
  CREATE INDEX IF NOT EXISTS idx_delegation_downstream ON delegation_relations(project_id,upstream_id);
  CREATE TABLE IF NOT EXISTS professor_agents (id TEXT PRIMARY KEY, scope TEXT NOT NULL, project_id TEXT, status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS professor_groups (id TEXT PRIMARY KEY, scope TEXT NOT NULL, project_id TEXT, status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS professor_grants (id TEXT PRIMARY KEY, professor_id TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS professor_prompt_revisions (id TEXT PRIMARY KEY, scope TEXT NOT NULL, scope_id TEXT, revision INTEGER NOT NULL, digest TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS professor_runs (id TEXT PRIMARY KEY, professor_id TEXT NOT NULL, status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS professor_run_events (id TEXT PRIMARY KEY, run_id TEXT NOT NULL, event_type TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS professor_messages (id TEXT PRIMARY KEY, sender_id TEXT NOT NULL, recipient_id TEXT NOT NULL, status TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS professor_skills (id TEXT PRIMARY KEY, scope TEXT NOT NULL, owner_id TEXT, status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS professor_skill_versions (id TEXT PRIMARY KEY, skill_id TEXT NOT NULL, version TEXT NOT NULL, content_digest TEXT NOT NULL, source_digest TEXT, status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(skill_id, version));
  CREATE TABLE IF NOT EXISTS professor_skill_trash (id TEXT PRIMARY KEY, skill_id TEXT NOT NULL, actor_id TEXT NOT NULL, reason TEXT, restore_status TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS professor_skill_reviews (id TEXT PRIMARY KEY, skill_id TEXT NOT NULL, version_id TEXT NOT NULL, reviewer_id TEXT NOT NULL, decision TEXT NOT NULL, receipt_id TEXT, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS professor_skill_dependencies (id TEXT PRIMARY KEY, skill_id TEXT NOT NULL, dependency TEXT NOT NULL, status TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(skill_id, dependency));
  CREATE TABLE IF NOT EXISTS professor_skill_bindings (professor_id TEXT NOT NULL, skill_id TEXT NOT NULL, status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (professor_id, skill_id));
  CREATE TABLE IF NOT EXISTS professor_tool_bindings (professor_id TEXT NOT NULL, tool_id TEXT NOT NULL, status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (professor_id, tool_id));
  CREATE TABLE IF NOT EXISTS development_work_items (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, parent_id TEXT, item_type TEXT NOT NULL, status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS development_work_item_events (id TEXT PRIMARY KEY, work_item_id TEXT NOT NULL, event_type TEXT NOT NULL, revision INTEGER NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS professor_subscriptions (id TEXT PRIMARY KEY, professor_id TEXT, group_id TEXT, project_id TEXT, status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS development_work_item_claims (id TEXT PRIMARY KEY, work_item_id TEXT NOT NULL, subscription_id TEXT NOT NULL, claim_key TEXT NOT NULL UNIQUE, status TEXT NOT NULL, lease_until TEXT, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS project_repositories (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, provider TEXT NOT NULL, purpose TEXT NOT NULL, status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS project_repository_auth (id TEXT PRIMARY KEY, repository_id TEXT NOT NULL UNIQUE, auth_kind TEXT NOT NULL, status TEXT NOT NULL, state_hash TEXT, cookie_hash TEXT, verifier_ref TEXT, vault_ref TEXT, expires_at INTEGER, revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS project_environments (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, environment_kind TEXT NOT NULL, status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(project_id, environment_kind));
  CREATE TABLE IF NOT EXISTS mao_action_definitions (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, environment_kind TEXT NOT NULL, status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS mao_action_runs (id TEXT PRIMARY KEY, definition_id TEXT NOT NULL, project_id TEXT NOT NULL, environment_kind TEXT NOT NULL, status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS mao_action_events (id TEXT PRIMARY KEY, run_id TEXT NOT NULL, event_type TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS expert_meetings (id TEXT PRIMARY KEY, project_id TEXT, work_item_id TEXT, status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS expert_meeting_forks (id TEXT PRIMARY KEY, meeting_id TEXT NOT NULL, professor_id TEXT NOT NULL, fork_digest TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS expert_meeting_messages (id TEXT PRIMARY KEY, meeting_id TEXT NOT NULL, fork_id TEXT NOT NULL, author_professor_id TEXT NOT NULL, sequence INTEGER NOT NULL, body_digest TEXT NOT NULL, receipt_id TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(meeting_id, sequence));
  CREATE TABLE IF NOT EXISTS expert_meeting_decision_receipts (id TEXT PRIMARY KEY, meeting_id TEXT NOT NULL, work_item_id TEXT, decision_digest TEXT NOT NULL, receipt_digest TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS review_comments (id TEXT PRIMARY KEY, comment_id TEXT NOT NULL, subject_type TEXT NOT NULL, subject_id TEXT NOT NULL, project_id TEXT NOT NULL, review_cycle_id TEXT, subject_revision INTEGER NOT NULL, author_principal_id TEXT NOT NULL, author_kind TEXT NOT NULL, status TEXT NOT NULL, revision INTEGER NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS review_comment_revisions (id TEXT PRIMARY KEY, comment_id TEXT NOT NULL, revision INTEGER NOT NULL, subject_type TEXT NOT NULL, subject_id TEXT NOT NULL, project_id TEXT NOT NULL, body_digest TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(comment_id, revision));
  CREATE TABLE IF NOT EXISTS review_cycles (id TEXT PRIMARY KEY, subject_type TEXT NOT NULL, subject_id TEXT NOT NULL, project_id TEXT NOT NULL, subject_revision INTEGER NOT NULL, reviewer_fork_digest TEXT NOT NULL, criteria_digest TEXT NOT NULL, status TEXT NOT NULL, attempt INTEGER NOT NULL, valid_failure_count INTEGER NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS review_records (id TEXT PRIMARY KEY, review_cycle_id TEXT NOT NULL, subject_type TEXT NOT NULL, subject_id TEXT NOT NULL, project_id TEXT NOT NULL, subject_revision INTEGER NOT NULL, reviewer_principal_id TEXT NOT NULL, reviewer_fork_digest TEXT NOT NULL, criteria_digest TEXT NOT NULL, attempt INTEGER NOT NULL, decision TEXT NOT NULL, review_receipt_id TEXT NOT NULL, review_receipt_digest TEXT NOT NULL, valid_failure INTEGER NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(review_cycle_id, subject_revision, reviewer_fork_digest, criteria_digest));
  CREATE TABLE IF NOT EXISTS review_rework_tasks (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, subject_type TEXT NOT NULL, subject_id TEXT NOT NULL, subject_revision INTEGER NOT NULL, review_id TEXT NOT NULL, review_cycle_id TEXT NOT NULL, assigned_principal_id TEXT NOT NULL, status TEXT NOT NULL, attempt INTEGER NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS human_review_blockers (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, subject_type TEXT NOT NULL, subject_id TEXT NOT NULL, review_cycle_id TEXT NOT NULL, state TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS review_receipts (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, subject_type TEXT NOT NULL, subject_id TEXT NOT NULL, review_cycle_id TEXT NOT NULL, review_id TEXT, status TEXT NOT NULL, receipt_digest TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS professor_command_fence (id TEXT PRIMARY KEY);
  CREATE TABLE IF NOT EXISTS human_locks (id TEXT PRIMARY KEY, project_id TEXT, selector_type TEXT NOT NULL, subject_type TEXT, subject_id TEXT, enabled INTEGER NOT NULL, revision INTEGER NOT NULL, digest TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS human_lock_receipts (id TEXT PRIMARY KEY, lock_id TEXT NOT NULL, project_id TEXT, subject_id TEXT NOT NULL, subject_revision INTEGER NOT NULL, principal_id TEXT NOT NULL, principal_kind TEXT NOT NULL, decision TEXT NOT NULL, digest TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS human_lock_action_requests (id TEXT PRIMARY KEY, lock_id TEXT NOT NULL, project_id TEXT, subject_type TEXT NOT NULL, subject_id TEXT NOT NULL, subject_revision INTEGER NOT NULL, review_cycle_id TEXT NOT NULL DEFAULT '', action TEXT NOT NULL, requested_by_principal_id TEXT NOT NULL, requested_by_principal_kind TEXT NOT NULL, target_kind TEXT NOT NULL, target_id TEXT NOT NULL, status TEXT NOT NULL, receipt_id TEXT NOT NULL, digest TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(lock_id, subject_id, subject_revision, review_cycle_id, action));
  CREATE TABLE IF NOT EXISTS professor_audit_events (id TEXT PRIMARY KEY, project_id TEXT, actor_id TEXT NOT NULL, action TEXT NOT NULL, target TEXT NOT NULL, before_revision INTEGER, after_revision INTEGER, receipt_id TEXT, digest TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS qa_task_publications (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(task_id, revision));
  CREATE TABLE IF NOT EXISTS qa_reviewer_snapshots (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id TEXT NOT NULL, pr_id TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS qa_questions (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id TEXT NOT NULL, status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS qa_acceptances (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id TEXT NOT NULL, status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS qa_verification_receipts (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id TEXT NOT NULL, acceptance_id TEXT NOT NULL, receipt_digest TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS production_candidates (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS candidate_approvals (id TEXT PRIMARY KEY, candidate_id TEXT NOT NULL, project_id TEXT NOT NULL, status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS production_publications_pipeline (id TEXT PRIMARY KEY, candidate_id TEXT NOT NULL, project_id TEXT NOT NULL, status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS production_emergency_actions (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, target_id TEXT NOT NULL, status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS professor_development_outbox (id TEXT PRIMARY KEY, project_id TEXT, event_type TEXT NOT NULL, aggregate_id TEXT NOT NULL, status TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS foreman_scheduling_snapshots (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, work_item_id TEXT NOT NULL, work_item_revision INTEGER NOT NULL, event_type TEXT NOT NULL, digest TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS foreman_scheduling_snapshots_scope ON foreman_scheduling_snapshots(project_id, work_item_id, work_item_revision, event_type);
  CREATE TABLE IF NOT EXISTS professor_run_claims (id TEXT PRIMARY KEY, run_id TEXT NOT NULL, generation INTEGER NOT NULL, lease_token TEXT NOT NULL, worker_id TEXT NOT NULL, lease_until TEXT, terminal_receipt TEXT, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS development_subscription_deliveries (id TEXT PRIMARY KEY, event_id TEXT NOT NULL, claim_key TEXT NOT NULL, attempt INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL, lease_until TEXT, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS git_provider_sessions (id TEXT PRIMARY KEY, project_id TEXT, provider TEXT NOT NULL, remote TEXT, state_hash TEXT NOT NULL, cookie_hash TEXT, verifier_ref TEXT, expires_at INTEGER, callback_receipt TEXT, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS mao_action_receipts (id TEXT PRIMARY KEY, project_id TEXT, run_id TEXT NOT NULL, step TEXT NOT NULL, attempt INTEGER NOT NULL DEFAULT 1, effect_state TEXT NOT NULL, output_digest TEXT, error_class TEXT, reconcile_receipt TEXT, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS operator_perception_structures (id TEXT PRIMARY KEY, project_id TEXT, machine_id TEXT NOT NULL, source_generation TEXT NOT NULL, schema_version TEXT NOT NULL, structure_revision_id TEXT NOT NULL, structure_digest TEXT NOT NULL, labels TEXT NOT NULL DEFAULT '{}', capture_receipt TEXT, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS operator_script_bindings (id TEXT PRIMARY KEY, project_id TEXT, script_version_id TEXT NOT NULL, entry TEXT NOT NULL, structure_revision_id TEXT NOT NULL, compatibility_digest TEXT NOT NULL, verified_by TEXT, verified_at TEXT, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS human_action_blockers (id TEXT PRIMARY KEY, business_id TEXT, project_id TEXT, machine_id TEXT, run_id TEXT, attempt INTEGER, resource_kind TEXT NOT NULL, message_digest TEXT NOT NULL, state TEXT NOT NULL, foreman_receipt TEXT, user_receipt TEXT, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS professor_archive_rebind_tasks (id TEXT PRIMARY KEY, project_id TEXT, archive_path TEXT NOT NULL, resource_kind TEXT NOT NULL, state TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS research_tasks (id TEXT PRIMARY KEY, project_id TEXT, research_professor_id TEXT NOT NULL, status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS research_sources (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, normalized_url TEXT NOT NULL, source_digest TEXT NOT NULL, verification_status TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS research_evidence (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, source_id TEXT NOT NULL, evidence_digest TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS research_reports (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, status TEXT NOT NULL, report_digest TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS research_receipts (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, research_professor_id TEXT NOT NULL, status TEXT NOT NULL, receipt_digest TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS research_delegations (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, foreman_id TEXT NOT NULL, professor_id TEXT NOT NULL, status TEXT NOT NULL, request_digest TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS research_browser_receipts (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, operation TEXT NOT NULL, session_id TEXT, status TEXT NOT NULL, request_digest TEXT NOT NULL, result_digest TEXT, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS research_fetch_receipts (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, status TEXT NOT NULL, request_digest TEXT NOT NULL, result_digest TEXT, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS factory_sandboxes (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, environment_kind TEXT NOT NULL, status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS factory_production_units (id TEXT PRIMARY KEY, sandbox_id TEXT NOT NULL, project_id TEXT NOT NULL, status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS factory_production_lines (id TEXT PRIMARY KEY, sandbox_id TEXT NOT NULL, project_id TEXT NOT NULL, status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS factory_experiments (id TEXT PRIMARY KEY, sandbox_id TEXT NOT NULL, project_id TEXT NOT NULL, line_id TEXT NOT NULL, status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS factory_production_candidates (id TEXT PRIMARY KEY, sandbox_id TEXT NOT NULL, project_id TEXT NOT NULL, status TEXT NOT NULL, candidate_digest TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS factory_receipts (id TEXT PRIMARY KEY, project_id TEXT, action TEXT NOT NULL, actor_id TEXT NOT NULL, request_id TEXT NOT NULL, outcome TEXT NOT NULL, payload_digest TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS factory_emergency_states (id TEXT PRIMARY KEY, project_id TEXT, target_kind TEXT NOT NULL, target_id TEXT NOT NULL, generation INTEGER NOT NULL, status TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS professor_agents_scope ON professor_agents(scope, project_id, status);
  CREATE INDEX IF NOT EXISTS professor_runs_owner ON professor_runs(professor_id, status, updated_at);
  CREATE INDEX IF NOT EXISTS professor_run_events_run ON professor_run_events(run_id, created_at, id);
  CREATE INDEX IF NOT EXISTS development_work_items_project ON development_work_items(project_id, status, updated_at);
  CREATE INDEX IF NOT EXISTS development_claims_item ON development_work_item_claims(work_item_id, status, lease_until);
  CREATE INDEX IF NOT EXISTS project_repositories_project ON project_repositories(project_id, purpose, status);
  CREATE INDEX IF NOT EXISTS mao_action_runs_project ON mao_action_runs(project_id, environment_kind, status, updated_at);
  CREATE INDEX IF NOT EXISTS mao_action_events_run ON mao_action_events(run_id, created_at, id);
  CREATE INDEX IF NOT EXISTS expert_meetings_work_item ON expert_meetings(work_item_id, status);
  CREATE INDEX IF NOT EXISTS expert_meeting_messages_meeting ON expert_meeting_messages(meeting_id, sequence);
  CREATE INDEX IF NOT EXISTS expert_meeting_decision_receipts_meeting ON expert_meeting_decision_receipts(meeting_id, created_at);
  CREATE INDEX IF NOT EXISTS professor_audit_project ON professor_audit_events(project_id, created_at, id);
  CREATE INDEX IF NOT EXISTS professor_development_outbox_status ON professor_development_outbox(status, created_at, id);
  CREATE INDEX IF NOT EXISTS professor_run_claims_run ON professor_run_claims(run_id, generation, lease_until);
  CREATE INDEX IF NOT EXISTS subscription_deliveries_claim ON development_subscription_deliveries(claim_key, status, lease_until);
  CREATE INDEX IF NOT EXISTS mao_action_receipts_run ON mao_action_receipts(run_id, created_at, id);
  CREATE INDEX IF NOT EXISTS perception_structures_machine ON operator_perception_structures(machine_id, structure_revision_id);
  CREATE INDEX IF NOT EXISTS script_bindings_version ON operator_script_bindings(script_version_id, structure_revision_id);
  CREATE INDEX IF NOT EXISTS human_action_blockers_state ON human_action_blockers(state, updated_at, id);
  CREATE INDEX IF NOT EXISTS archive_rebind_tasks_state ON professor_archive_rebind_tasks(state, updated_at, id);
`;

type Row = { id?: string; payload: string; revision?: number; status?: string; created_at?: string; updated_at?: string; [key: string]: unknown };
const encode = (value: unknown) => JSON.stringify(value ?? {});
const decode = <T>(value: string): T => JSON.parse(value) as T;
const defaultClock = new SystemClock();

const tableConfigs = {
  learning_records: { columns: ["id", "project_id", "kind", "subject_type", "subject_id", "request_id", "status", "revision", "generation", "digest", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  creative_advisories: { columns: ["id", "project_id", "caller_id", "request_id", "subject_id", "run_id", "delegation_id", "status", "revision", "receipt_id", "digest", "payload", "created_at", "updated_at"], keys: ["id"], sort: "created_at" },
  ideas: { columns: ["id", "project_id", "subject_type", "subject_id", "request_id", "status", "revision", "generation", "digest", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  idea_revisions: { columns: ["id", "idea_id", "project_id", "idea_revision", "subject_type", "subject_id", "digest", "status", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  idea_receipts: { columns: ["id", "project_id", "idea_id", "request_id", "operation", "status", "receipt_digest", "payload", "created_at", "updated_at"], keys: ["id"], sort: "created_at" },
  performance_records: { columns: ["id", "project_id", "kind", "subject_id", "request_id", "status", "revision", "generation", "digest", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  adversarial_reviews: { columns: ["id", "project_id", "subject_type", "subject_id", "subject_revision", "request_id", "status", "revision", "digest", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  diagnostic_envelopes: { columns: ["id", "project_id", "category", "code", "status", "revision", "payload", "created_at", "updated_at"], keys: ["id"], sort: "created_at" },
  delegations: { columns: ["id", "project_id", "sender_id", "recipient_id", "request_id", "status", "revision", "payload", "created_at", "updated_at"], keys: ["id"], sort: "created_at" },
  delegation_bodies: { columns: ["id", "project_id", "delegation_id", "status", "revision", "payload", "created_at", "updated_at"], keys: ["id"], sort: "created_at" },
  delegation_replies: { columns: ["id", "project_id", "delegation_id", "status", "revision", "payload", "created_at", "updated_at"], keys: ["id"], sort: "created_at" },
  delegation_relations: { columns: ["id", "project_id", "delegation_id", "upstream_id", "status", "revision", "payload", "created_at", "updated_at"], keys: ["id"], sort: "created_at" },
  delegation_context_snapshots: { columns: ["id", "project_id", "delegation_id", "status", "revision", "payload", "created_at", "updated_at"], keys: ["id"], sort: "created_at" },
  delegation_evidence_refs: { columns: ["id", "project_id", "delegation_id", "status", "revision", "payload", "created_at", "updated_at"], keys: ["id"], sort: "created_at" },
  delegation_receipts: { columns: ["id", "project_id", "delegation_id", "status", "revision", "payload", "created_at", "updated_at"], keys: ["id"], sort: "created_at" },
  professor_agents: { columns: ["id", "scope", "project_id", "status", "revision", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  professor_groups: { columns: ["id", "scope", "project_id", "status", "revision", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  professor_grants: { columns: ["id", "professor_id", "revision", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  professor_prompt_revisions: { columns: ["id", "scope", "scope_id", "revision", "digest", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  professor_runs: { columns: ["id", "professor_id", "status", "revision", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  professor_run_events: { columns: ["id", "run_id", "event_type", "payload", "created_at"], keys: ["id"], sort: "created_at" },
  professor_messages: { columns: ["id", "sender_id", "recipient_id", "status", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  professor_skills: { columns: ["id", "scope", "owner_id", "status", "revision", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  professor_skill_versions: { columns: ["id", "skill_id", "version", "content_digest", "source_digest", "status", "revision", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  professor_skill_trash: { columns: ["id", "skill_id", "actor_id", "reason", "restore_status", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  professor_skill_reviews: { columns: ["id", "skill_id", "version_id", "reviewer_id", "decision", "receipt_id", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  professor_skill_dependencies: { columns: ["id", "skill_id", "dependency", "status", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  professor_skill_bindings: { columns: ["professor_id", "skill_id", "status", "revision", "payload", "created_at", "updated_at"], keys: ["professor_id", "skill_id"], sort: "updated_at" },
  professor_tool_bindings: { columns: ["professor_id", "tool_id", "status", "revision", "payload", "created_at", "updated_at"], keys: ["professor_id", "tool_id"], sort: "updated_at" },
  development_work_items: { columns: ["id", "project_id", "parent_id", "item_type", "status", "revision", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  development_work_item_events: { columns: ["id", "work_item_id", "event_type", "revision", "payload", "created_at"], keys: ["id"], sort: "created_at" },
  professor_subscriptions: { columns: ["id", "professor_id", "group_id", "project_id", "status", "revision", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  development_work_item_claims: { columns: ["id", "work_item_id", "subscription_id", "claim_key", "status", "lease_until", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  project_repositories: { columns: ["id", "project_id", "provider", "purpose", "status", "revision", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  project_repository_auth: { columns: ["id", "repository_id", "auth_kind", "status", "state_hash", "cookie_hash", "verifier_ref", "vault_ref", "expires_at", "revision", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  project_environments: { columns: ["id", "project_id", "environment_kind", "status", "revision", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  mao_action_definitions: { columns: ["id", "project_id", "environment_kind", "status", "revision", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  mao_action_runs: { columns: ["id", "definition_id", "project_id", "environment_kind", "status", "revision", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  mao_action_events: { columns: ["id", "run_id", "event_type", "payload", "created_at"], keys: ["id"], sort: "created_at" },
  expert_meetings: { columns: ["id", "project_id", "work_item_id", "status", "revision", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  expert_meeting_forks: { columns: ["id", "meeting_id", "professor_id", "fork_digest", "payload", "created_at"], keys: ["id"], sort: "created_at" },
  expert_meeting_messages: { columns: ["id", "meeting_id", "fork_id", "author_professor_id", "sequence", "body_digest", "receipt_id", "payload", "created_at"], keys: ["id"], sort: "created_at" },
  expert_meeting_decision_receipts: { columns: ["id", "meeting_id", "work_item_id", "decision_digest", "receipt_digest", "payload", "created_at"], keys: ["id"], sort: "created_at" },
  review_comments: { columns: ["id", "comment_id", "subject_type", "subject_id", "project_id", "review_cycle_id", "subject_revision", "author_principal_id", "author_kind", "status", "revision", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  review_comment_revisions: { columns: ["id", "comment_id", "revision", "subject_type", "subject_id", "project_id", "body_digest", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  review_cycles: { columns: ["id", "subject_type", "subject_id", "project_id", "subject_revision", "reviewer_fork_digest", "criteria_digest", "status", "attempt", "valid_failure_count", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  review_records: { columns: ["id", "review_cycle_id", "subject_type", "subject_id", "project_id", "subject_revision", "reviewer_principal_id", "reviewer_fork_digest", "criteria_digest", "attempt", "decision", "review_receipt_id", "review_receipt_digest", "valid_failure", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  review_rework_tasks: { columns: ["id", "project_id", "subject_type", "subject_id", "subject_revision", "review_id", "review_cycle_id", "assigned_principal_id", "status", "attempt", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  human_review_blockers: { columns: ["id", "project_id", "subject_type", "subject_id", "review_cycle_id", "state", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  review_receipts: { columns: ["id", "project_id", "subject_type", "subject_id", "review_cycle_id", "review_id", "status", "receipt_digest", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  human_locks: { columns: ["id", "project_id", "selector_type", "subject_type", "subject_id", "enabled", "revision", "digest", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  human_lock_receipts: { columns: ["id", "lock_id", "project_id", "subject_id", "subject_revision", "principal_id", "principal_kind", "decision", "digest", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  human_lock_action_requests: { columns: ["id", "lock_id", "project_id", "subject_type", "subject_id", "subject_revision", "review_cycle_id", "action", "requested_by_principal_id", "requested_by_principal_kind", "target_kind", "target_id", "status", "receipt_id", "digest", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  ssh_servers: { columns: ["id", "project_id", "host", "port", "user_name", "credential_ref", "host_key_pin", "status", "revision", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  ssh_machines: { columns: ["id", "project_id", "server_id", "transport_kind", "transport_revision", "skill_pack_revision", "status", "capability_profile", "revision", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  ssh_machine_skills: { columns: ["id", "machine_id", "skill_id", "skill_version", "operations", "status", "revision", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  ssh_transfers: { columns: ["id", "project_id", "machine_id", "server_id", "source_revision", "archive_digest", "remote_path", "request_id", "host_key_fingerprint", "connection_generation", "lease_token", "status", "revision", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  ssh_call_receipts: { columns: ["id", "project_id", "machine_id", "server_id", "request_id", "operation", "status", "effect_state", "generation", "lease_token", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  professor_audit_events: { columns: ["id", "project_id", "actor_id", "action", "target", "before_revision", "after_revision", "receipt_id", "digest", "payload", "created_at"], keys: ["id"], sort: "created_at" },
  qa_task_publications: { columns: ["id", "project_id", "task_id", "revision", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  qa_reviewer_snapshots: { columns: ["id", "project_id", "task_id", "pr_id", "revision", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  qa_questions: { columns: ["id", "project_id", "task_id", "status", "revision", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  qa_acceptances: { columns: ["id", "project_id", "task_id", "status", "revision", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  qa_verification_receipts: { columns: ["id", "project_id", "task_id", "acceptance_id", "receipt_digest", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  production_candidates: { columns: ["id", "project_id", "status", "revision", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  candidate_approvals: { columns: ["id", "candidate_id", "project_id", "status", "revision", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  production_publications_pipeline: { columns: ["id", "candidate_id", "project_id", "status", "revision", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  production_emergency_actions: { columns: ["id", "project_id", "target_id", "status", "revision", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  professor_development_outbox: { columns: ["id", "project_id", "event_type", "aggregate_id", "status", "payload", "created_at", "updated_at"], keys: ["id"], sort: "created_at" },
  foreman_scheduling_snapshots: { columns: ["id", "project_id", "work_item_id", "work_item_revision", "event_type", "digest", "payload", "created_at", "updated_at"], keys: ["id"], sort: "created_at" },
  professor_run_claims: { columns: ["id", "run_id", "generation", "lease_token", "worker_id", "lease_until", "terminal_receipt", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  development_subscription_deliveries: { columns: ["id", "event_id", "claim_key", "attempt", "status", "lease_until", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  git_provider_sessions: { columns: ["id", "project_id", "provider", "remote", "state_hash", "cookie_hash", "verifier_ref", "expires_at", "callback_receipt", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  mao_action_receipts: { columns: ["id", "project_id", "run_id", "step", "attempt", "effect_state", "output_digest", "error_class", "reconcile_receipt", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  operator_perception_structures: { columns: ["id", "project_id", "machine_id", "source_generation", "schema_version", "structure_revision_id", "structure_digest", "labels", "capture_receipt", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  operator_script_bindings: { columns: ["id", "project_id", "script_version_id", "entry", "structure_revision_id", "compatibility_digest", "verified_by", "verified_at", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  human_action_blockers: { columns: ["id", "business_id", "project_id", "machine_id", "run_id", "attempt", "resource_kind", "message_digest", "state", "foreman_receipt", "user_receipt", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  professor_archive_rebind_tasks: { columns: ["id", "project_id", "archive_path", "resource_kind", "state", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  research_tasks: { columns: ["id", "project_id", "research_professor_id", "status", "revision", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  research_sources: { columns: ["id", "task_id", "normalized_url", "source_digest", "verification_status", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  research_evidence: { columns: ["id", "task_id", "source_id", "evidence_digest", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  research_reports: { columns: ["id", "task_id", "status", "report_digest", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  research_receipts: { columns: ["id", "task_id", "research_professor_id", "status", "receipt_digest", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  research_delegations: { columns: ["id", "task_id", "foreman_id", "professor_id", "status", "request_digest", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  research_browser_receipts: { columns: ["id", "task_id", "operation", "session_id", "status", "request_digest", "result_digest", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  research_fetch_receipts: { columns: ["id", "task_id", "status", "request_digest", "result_digest", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  factory_sandboxes: { columns: ["id", "project_id", "environment_kind", "status", "revision", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  factory_production_units: { columns: ["id", "sandbox_id", "project_id", "status", "revision", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  factory_production_lines: { columns: ["id", "sandbox_id", "project_id", "status", "revision", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  factory_experiments: { columns: ["id", "sandbox_id", "project_id", "line_id", "status", "revision", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  factory_production_candidates: { columns: ["id", "sandbox_id", "project_id", "status", "candidate_digest", "revision", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  factory_receipts: { columns: ["id", "project_id", "action", "actor_id", "request_id", "outcome", "payload_digest", "revision", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  factory_emergency_states: { columns: ["id", "project_id", "target_kind", "target_id", "generation", "status", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
} as const;
type TableName = keyof typeof tableConfigs;
const tableName = (table: string): TableName => {
  if (!(table in tableConfigs)) throw new Error("PROFESSOR_DEVELOPMENT_TABLE_INVALID");
  return table as TableName;
};

export type PersistedEntity = { id: string; status?: string; revision?: number; payload: Record<string, unknown>; createdAt?: string; updatedAt?: string };
function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return !!value && (typeof value === "object" || typeof value === "function") && typeof (value as { then?: unknown }).then === "function";
}

export class ProfessorDevelopmentRepository {
  constructor(private readonly db: StateDatabase | AsyncStateDatabase, private readonly options: { clock?: Clock; uuid?: () => string } = {}) {}
  /** Explicit database boundary for shared command services. */
  stateDatabase(): StateDatabase | AsyncStateDatabase { return this.db; }
  now(): Date { return (this.options.clock ?? defaultClock).now(); }
  /** Explicitly supports both legacy sync providers and Promise-only providers. */
  private async resolve<T>(value: T | Promise<T>): Promise<T> {
    return isPromiseLike(value) ? await value : value;
  }
  private rowValues(table: TableName, input: PersistedEntity, extra: Record<string, unknown>) {
    const at = input.updatedAt ?? (this.options.clock ?? defaultClock).now().toISOString();
    const created = input.createdAt ?? at;
    const row: Record<string, unknown> = {
      id: input.id,
      status: input.status ?? "active",
      revision: input.revision ?? 1,
      payload: encode(input.payload),
      created_at: created,
      updated_at: at,
      ...extra,
    };
    const config = tableConfigs[table];
    const missing = config.columns.filter(column => row[column] === undefined && !["status", "revision", "updated_at"].includes(column));
    if (missing.length) throw new Error(`PROFESSOR_DEVELOPMENT_FIELD_REQUIRED:${table}:${missing.join(",")}`);
    return { config, row };
  }
  async save(table: string, input: PersistedEntity, extra: Record<string, unknown> = {}): Promise<PersistedEntity> {
    const safeTable = tableName(table); const { config, row } = this.rowValues(safeTable, input, extra);
    const columns = config.columns;
    const placeholders = columns.map(() => "?").join(",");
    const keyColumns = config.keys as readonly string[];
    const updates = columns.filter(column => !keyColumns.includes(column) && column !== "created_at").map(column => `${column}=excluded.${column}`).join(",");
    const conflict = config.keys.join(",");
    const sql = `INSERT INTO ${safeTable} (${columns.join(",")}) VALUES (${placeholders}) ON CONFLICT(${conflict}) DO UPDATE SET ${updates}`;
    await this.resolve(this.db.query(sql).run(...columns.map(column => row[column])) as any);
    return input;
  }
  /** Execute a single repository write without awaiting. This is used only by
   * a synchronous transaction callback. Async providers must use save(). */
  saveImmediate(table: string, input: PersistedEntity, extra: Record<string, unknown> = {}): PersistedEntity {
    const safeTable = tableName(table); const { config, row } = this.rowValues(safeTable, input, extra);
    const columns = config.columns;
    const placeholders = columns.map(() => "?").join(",");
    const keyColumns = config.keys as readonly string[];
    const updates = columns.filter(column => !keyColumns.includes(column) && column !== "created_at").map(column => `${column}=excluded.${column}`).join(",");
    const conflict = config.keys.join(",");
    const sql = `INSERT INTO ${safeTable} (${columns.join(",")}) VALUES (${placeholders}) ON CONFLICT(${conflict}) DO UPDATE SET ${updates}`;
    const result = this.db.query(sql).run(...columns.map(column => row[column])) as any;
    if (isPromiseLike(result)) throw new Error("PROFESSOR_DEVELOPMENT_SYNC_TRANSACTION_REQUIRED");
    return input;
  }
  /** Run an atomic command against the same provider transaction. */
  async transaction<T>(work: (repository: ProfessorDevelopmentRepository) => Promise<T>): Promise<T> {
    const probe = this.db.query<{ value: number }>("SELECT 1 AS value").get() as any;
    if (!isPromiseLike(probe)) throw new Error("PROFESSOR_DEVELOPMENT_SYNC_TRANSACTION_REQUIRED");
    return (this.db as AsyncStateDatabase).transaction(async tx => work(new ProfessorDevelopmentRepository(tx, this.options)));
  }
  /** Synchronous counterpart for SQLite/provider transactions. */
  transactionSync<T>(work: (repository: ProfessorDevelopmentRepository) => T): T {
    const probe = this.db.query<{ value: number }>("SELECT 1 AS value").get() as any;
    if (isPromiseLike(probe)) throw new Error("PROFESSOR_DEVELOPMENT_ASYNC_TRANSACTION_REQUIRED");
    return (this.db as StateDatabase).transaction(() => work(new ProfessorDevelopmentRepository(this.db as StateDatabase, this.options))).immediate();
  }
  private mapRow<T extends Record<string, unknown>>(row: Row): PersistedEntity & T {
    return { id: row.id ?? "", status: row.status, revision: row.revision, payload: decode<T>(row.payload), createdAt: row.created_at, updatedAt: row.updated_at } as PersistedEntity & T;
  }
  async get<T extends Record<string, unknown> = Record<string, unknown>>(table: string, id: string): Promise<(PersistedEntity & T) | undefined> {
    const safeTable = tableName(table); const config = tableConfigs[safeTable];
    if (config.keys.length !== 1) throw new Error(`PROFESSOR_DEVELOPMENT_COMPOSITE_KEY_REQUIRED:${safeTable}`);
    const safeColumn = identifier(config.keys[0]);
    const row = await this.resolve(this.db.query<Row>(`SELECT * FROM ${safeTable} WHERE ${safeColumn}=?`).get(id) as any);
    return row ? this.mapRow<T>(row) : undefined;
  }
  async list<T extends Record<string, unknown> = Record<string, unknown>>(table: string, where = "1=1", params: readonly unknown[] = []): Promise<Array<PersistedEntity & T>> {
    const safeTable = tableName(table); const config = tableConfigs[safeTable];
    const safeSort = identifier(config.sort);
    const safeKeys = config.keys.map(key => `${identifier(key)} DESC`).join(",");
    const rows = await this.resolve(this.db.query<Row>(`SELECT * FROM ${safeTable} WHERE ${where} ORDER BY ${safeSort} DESC,${safeKeys}`).all(...params) as any) as Row[];
    return rows.map(row => this.mapRow<T>(row));
  }
  async remove(table: string, id: string): Promise<boolean> {
    const safeTable = tableName(table); const config = tableConfigs[safeTable];
    if (config.keys.length !== 1) throw new Error(`PROFESSOR_DEVELOPMENT_COMPOSITE_KEY_REQUIRED:${safeTable}`);
    const safeColumn = identifier(config.keys[0]);
    const result = await this.resolve(this.db.query(`DELETE FROM ${safeTable} WHERE ${safeColumn}=?`).run(id) as any);
    return Number(result?.changes ?? 0) > 0;
  }
  async saveProfessorAgent(entity: PersistedEntity) { return this.save("professor_agents", entity, { scope: String(entity.payload.scope ?? "platform"), project_id: entity.payload.projectId ?? null }); }
  async saveProfessorGroup(entity: PersistedEntity) { return this.save("professor_groups", entity, { scope: String(entity.payload.scope ?? "platform"), project_id: entity.payload.projectId ?? null }); }
  async saveProfessorGrant(entity: PersistedEntity) { return this.save("professor_grants", entity, { professor_id: String(entity.payload.professorId ?? "") }); }
  async saveProfessorPromptRevision(entity: PersistedEntity) { return this.save("professor_prompt_revisions", entity, { scope: String(entity.payload.scope ?? "global"), scope_id: entity.payload.scopeId ?? null, digest: String(entity.payload.digest ?? "") }); }
  async saveProfessorRun(entity: PersistedEntity) { return this.save("professor_runs", entity, { professor_id: String(entity.payload.professorId ?? "") }); }
  async saveProfessorRunEvent(entity: PersistedEntity) { return this.save("professor_run_events", entity, { run_id: String(entity.payload.runId ?? ""), event_type: String(entity.payload.eventType ?? "") }); }
  async saveProfessorMessage(entity: PersistedEntity) { return this.save("professor_messages", entity, { sender_id: String(entity.payload.senderId ?? ""), recipient_id: String(entity.payload.recipientId ?? "") }); }
  async saveProfessorSkill(entity: PersistedEntity) { return this.save("professor_skills", entity, { scope: String(entity.payload.scope ?? "personal"), owner_id: entity.payload.ownerProfessorId ?? null }); }
  async saveProfessorSkillVersion(entity: PersistedEntity) {
    return this.save("professor_skill_versions", entity, {
      skill_id: String(entity.payload.skillId ?? ""), version: String(entity.payload.version ?? ""),
      content_digest: String(entity.payload.contentDigest ?? ""), source_digest: entity.payload.provenance && typeof entity.payload.provenance === "object" ? (entity.payload.provenance as Record<string, unknown>).sourceDigest ?? null : null,
    });
  }
  async saveProfessorSkillTrash(entity: PersistedEntity) { return this.save("professor_skill_trash", entity, { skill_id: String(entity.payload.skillId ?? ""), actor_id: String(entity.payload.actorId ?? ""), reason: entity.payload.reason ?? null, restore_status: String(entity.payload.restoreStatus ?? "draft") }); }
  async saveProfessorSkillReview(entity: PersistedEntity) { return this.save("professor_skill_reviews", entity, { skill_id: String(entity.payload.skillId ?? ""), version_id: String(entity.payload.versionId ?? ""), reviewer_id: String(entity.payload.reviewerId ?? ""), decision: String(entity.payload.decision ?? "pending"), receipt_id: entity.payload.receiptId ?? null }); }
  async saveProfessorSkillDependency(entity: PersistedEntity) { return this.save("professor_skill_dependencies", entity, { skill_id: String(entity.payload.skillId ?? ""), dependency: String(entity.payload.dependency ?? ""), status: String(entity.payload.status ?? "required") }); }
  async saveProfessorSkillBinding(entity: PersistedEntity) {
    return this.save("professor_skill_bindings", entity, { professor_id: String(entity.payload.professorId ?? ""), skill_id: String(entity.payload.skillId ?? "") });
  }
  async saveProfessorToolBinding(entity: PersistedEntity) {
    return this.save("professor_tool_bindings", entity, { professor_id: String(entity.payload.professorId ?? ""), tool_id: String(entity.payload.toolId ?? "") });
  }
  async saveWorkItem(entity: PersistedEntity) { return this.save("development_work_items", entity, { project_id: String(entity.payload.projectId ?? ""), parent_id: entity.payload.parentId ?? null, item_type: String(entity.payload.type ?? "task") }); }
  async saveWorkItemEvent(entity: PersistedEntity) { return this.save("development_work_item_events", entity, { work_item_id: String(entity.payload.workItemId ?? ""), event_type: String(entity.payload.eventType ?? "") }); }
  async saveSubscription(entity: PersistedEntity) { return this.save("professor_subscriptions", entity, { professor_id: entity.payload.professorId ?? null, group_id: entity.payload.groupId ?? null, project_id: entity.payload.projectId ?? null }); }
  async saveClaim(entity: PersistedEntity) { return this.save("development_work_item_claims", entity, { work_item_id: String(entity.payload.workItemId ?? ""), subscription_id: String(entity.payload.subscriptionId ?? ""), claim_key: String(entity.payload.claimKey ?? entity.id), lease_until: entity.payload.leaseUntil ?? null }); }
  async saveRepository(entity: PersistedEntity) { return this.save("project_repositories", entity, { project_id: String(entity.payload.projectId ?? ""), provider: String(entity.payload.provider ?? ""), purpose: String(entity.payload.purpose ?? "other") }); }
  async saveRepositoryAuth(entity: PersistedEntity) { return this.save("project_repository_auth", entity, { repository_id: String(entity.payload.repositoryId ?? ""), auth_kind: String(entity.payload.authKind ?? "token"), state_hash: entity.payload.stateHash ?? null, cookie_hash: entity.payload.cookieHash ?? null, verifier_ref: entity.payload.verifierRef ?? null, vault_ref: entity.payload.vaultRef ?? null, expires_at: entity.payload.expiresAt ?? null }); }
  async saveEnvironment(entity: PersistedEntity) { return this.save("project_environments", entity, { project_id: String(entity.payload.projectId ?? ""), environment_kind: String(entity.payload.kind ?? "development") }); }
  async saveActionDefinition(entity: PersistedEntity) { return this.save("mao_action_definitions", entity, { project_id: String(entity.payload.projectId ?? ""), environment_kind: String(entity.payload.environment ?? "development") }); }
  async saveActionRun(entity: PersistedEntity) { return this.save("mao_action_runs", entity, { project_id: String(entity.payload.projectId ?? ""), definition_id: String(entity.payload.definitionId ?? ""), environment_kind: String(entity.payload.environment ?? "development") }); }
  async saveActionEvent(entity: PersistedEntity) { return this.save("mao_action_events", entity, { run_id: String(entity.payload.runId ?? ""), event_type: String(entity.payload.eventType ?? "") }); }
  async saveExpertMeeting(entity: PersistedEntity) { return this.save("expert_meetings", entity, { project_id: entity.payload.projectId ?? null, work_item_id: entity.payload.workItemId ?? null }); }
  async saveExpertMeetingFork(entity: PersistedEntity) { return this.save("expert_meeting_forks", entity, { meeting_id: String(entity.payload.meetingId ?? ""), professor_id: String(entity.payload.professorId ?? ""), fork_digest: String(entity.payload.forkDigest ?? "") }); }
  async saveExpertMeetingMessage(entity: PersistedEntity) { return this.save("expert_meeting_messages", entity, { meeting_id: String(entity.payload.meetingId ?? ""), fork_id: String(entity.payload.forkId ?? ""), author_professor_id: String(entity.payload.authorProfessorId ?? ""), sequence: Number(entity.payload.sequence ?? 0), body_digest: String(entity.payload.bodyDigest ?? ""), receipt_id: String(entity.payload.receiptId ?? entity.id) }); }
  async saveExpertMeetingDecisionReceipt(entity: PersistedEntity) { return this.save("expert_meeting_decision_receipts", entity, { meeting_id: String(entity.payload.meetingId ?? ""), work_item_id: entity.payload.workItemId ?? null, decision_digest: String(entity.payload.decisionDigest ?? ""), receipt_digest: String(entity.payload.receiptDigest ?? "") }); }
  async saveSshServer(entity: PersistedEntity) { return this.save("ssh_servers", entity, { project_id: String(entity.payload.projectId ?? ""), host: String(entity.payload.host ?? ""), port: Number(entity.payload.port ?? 22), user_name: String(entity.payload.user ?? entity.payload.userName ?? ""), credential_ref: String(entity.payload.credentialRef ?? ""), host_key_pin: JSON.stringify(entity.payload.hostKeyPin ?? ""), status: String(entity.payload.status ?? entity.status ?? "registered") }); }
  async saveSshMachine(entity: PersistedEntity) { return this.save("ssh_machines", entity, { project_id: String(entity.payload.projectId ?? ""), server_id: String(entity.payload.serverId ?? ""), transport_kind: String(entity.payload.transportKind ?? "ssh"), transport_revision: Number(entity.payload.transportRevision ?? 1), skill_pack_revision: Number(entity.payload.skillPackRevision ?? 1), status: String(entity.payload.status ?? entity.status ?? "active"), capability_profile: JSON.stringify(entity.payload.capabilityProfile ?? {}) }); }
  async saveSshMachineSkill(entity: PersistedEntity) { return this.save("ssh_machine_skills", entity, { machine_id: String(entity.payload.machineId ?? ""), skill_id: String(entity.payload.skillId ?? ""), skill_version: String(entity.payload.skillVersion ?? entity.payload.version ?? ""), operations: JSON.stringify(entity.payload.operations ?? entity.payload.operation ?? []) , status: String(entity.payload.status ?? entity.status ?? "active") }); }
  async saveSshTransfer(entity: PersistedEntity) { return this.save("ssh_transfers", entity, { project_id: String(entity.payload.projectId ?? ""), machine_id: String(entity.payload.machineId ?? ""), server_id: String(entity.payload.serverId ?? ""), source_revision: Number(entity.payload.sourceRevision ?? 1), archive_digest: String(entity.payload.archiveDigest ?? ""), remote_path: String(entity.payload.remotePath ?? ""), request_id: String(entity.payload.requestId ?? entity.id), host_key_fingerprint: String(entity.payload.hostKeyFingerprint ?? ""), connection_generation: Number(entity.payload.connectionGeneration ?? 1), lease_token: String(entity.payload.leaseToken ?? ""), status: String(entity.payload.status ?? entity.status ?? "queued") }); }
  async saveSshCallReceipt(entity: PersistedEntity) { return this.save("ssh_call_receipts", entity, { project_id: String(entity.payload.projectId ?? ""), machine_id: String(entity.payload.machineId ?? ""), server_id: String(entity.payload.serverId ?? ""), request_id: String(entity.payload.requestId ?? entity.id), operation: String(entity.payload.operation ?? ""), status: String(entity.payload.status ?? entity.status ?? "completed"), effect_state: String(entity.payload.effectState ?? "none"), generation: Number(entity.payload.generation ?? 1), lease_token: String(entity.payload.leaseToken ?? "") }); }
  async saveReviewComment(entity: PersistedEntity) { return this.save("review_comments", entity, { comment_id: String(entity.payload.commentId ?? entity.id), subject_type: String(entity.payload.subjectType ?? "other"), subject_id: String(entity.payload.subjectId ?? ""), project_id: String(entity.payload.projectId ?? ""), review_cycle_id: entity.payload.reviewCycleId ?? null, subject_revision: Number(entity.payload.subjectRevision ?? 1), author_principal_id: String(entity.payload.authorPrincipalId ?? ""), author_kind: String(entity.payload.authorKind ?? ""), status: String(entity.payload.status ?? "active") }); }
  async saveReviewCommentRevision(entity: PersistedEntity) { return this.save("review_comment_revisions", entity, { comment_id: String(entity.payload.commentId ?? ""), revision: Number(entity.payload.revision ?? 1), subject_type: String(entity.payload.subjectType ?? "other"), subject_id: String(entity.payload.subjectId ?? ""), project_id: String(entity.payload.projectId ?? ""), body_digest: String(entity.payload.bodyDigest ?? "") }); }
  async saveReviewCycle(entity: PersistedEntity) { return this.save("review_cycles", entity, { subject_type: String(entity.payload.subjectType ?? "other"), subject_id: String(entity.payload.subjectId ?? ""), project_id: String(entity.payload.projectId ?? ""), subject_revision: Number(entity.payload.subjectRevision ?? 1), reviewer_fork_digest: String(entity.payload.reviewerForkDigest ?? ""), criteria_digest: String(entity.payload.criteriaDigest ?? ""), status: String(entity.payload.status ?? "submitted"), attempt: Number(entity.payload.attempt ?? 0), valid_failure_count: Number(entity.payload.validFailureCount ?? 0) }); }
  async saveReviewRecord(entity: PersistedEntity) { return this.save("review_records", entity, { review_cycle_id: String(entity.payload.reviewCycleId ?? ""), subject_type: String(entity.payload.subjectType ?? "other"), subject_id: String(entity.payload.subjectId ?? ""), project_id: String(entity.payload.projectId ?? ""), subject_revision: Number(entity.payload.subjectRevision ?? 1), reviewer_principal_id: String(entity.payload.reviewerPrincipalId ?? ""), reviewer_fork_digest: String(entity.payload.reviewerForkDigest ?? ""), criteria_digest: String(entity.payload.criteriaDigest ?? ""), attempt: Number(entity.payload.attempt ?? 0), decision: String(entity.payload.decision ?? "submitted"), review_receipt_id: String(entity.payload.reviewReceiptId ?? entity.id), review_receipt_digest: String(entity.payload.reviewReceiptDigest ?? ""), valid_failure: entity.payload.validFailure === true ? 1 : 0 }); }
  async saveReviewReworkTask(entity: PersistedEntity) { return this.save("review_rework_tasks", entity, { project_id: String(entity.payload.projectId ?? ""), subject_type: String(entity.payload.subjectType ?? "other"), subject_id: String(entity.payload.subjectId ?? ""), subject_revision: Number(entity.payload.subjectRevision ?? 1), review_id: String(entity.payload.reviewId ?? ""), review_cycle_id: String(entity.payload.reviewCycleId ?? ""), assigned_principal_id: String(entity.payload.assignedPrincipalId ?? ""), status: String(entity.payload.status ?? "assigned"), attempt: Number(entity.payload.attempt ?? 1) }); }
  async saveHumanReviewBlocker(entity: PersistedEntity) { return this.save("human_review_blockers", entity, { project_id: String(entity.payload.projectId ?? ""), subject_type: String(entity.payload.subjectType ?? "other"), subject_id: String(entity.payload.subjectId ?? ""), review_cycle_id: String(entity.payload.reviewCycleId ?? ""), state: String(entity.payload.state ?? "pending") }); }
  async saveReviewReceipt(entity: PersistedEntity) { return this.save("review_receipts", entity, { project_id: String(entity.payload.projectId ?? ""), subject_type: String(entity.payload.subjectType ?? "other"), subject_id: String(entity.payload.subjectId ?? ""), review_cycle_id: String(entity.payload.reviewCycleId ?? ""), review_id: entity.payload.reviewId ?? null, status: String(entity.payload.status ?? "completed"), receipt_digest: String(entity.payload.receiptDigest ?? "") }); }
  async saveHumanLock(entity: PersistedEntity) { return this.save("human_locks", entity, { project_id: entity.payload.projectId ?? null, selector_type: String(entity.payload.selectorType ?? "subject"), subject_type: entity.payload.subjectType ?? null, subject_id: entity.payload.subjectId ?? null, enabled: entity.payload.enabled === false ? 0 : 1, revision: Number(entity.payload.revision ?? 1), digest: String(entity.payload.digest ?? "") }); }
  async saveHumanLockReceipt(entity: PersistedEntity) { return this.save("human_lock_receipts", entity, { lock_id: String(entity.payload.lockId ?? ""), project_id: entity.payload.projectId ?? null, subject_id: String(entity.payload.subjectId ?? ""), subject_revision: Number(entity.payload.subjectRevision ?? 1), principal_id: String(entity.payload.principalId ?? ""), principal_kind: String(entity.payload.principalKind ?? "human"), decision: String(entity.payload.decision ?? ""), digest: String(entity.payload.digest ?? "") }); }  async saveProfessorAuditEvent(entity: PersistedEntity) { return this.save("professor_audit_events", entity, { project_id: entity.payload.projectId ?? null, actor_id: String(entity.payload.actorId ?? ""), action: String(entity.payload.action ?? ""), target: String(entity.payload.target ?? ""), before_revision: entity.payload.beforeRevision ?? null, after_revision: entity.payload.afterRevision ?? null, receipt_id: entity.payload.receiptId ?? null, digest: String(entity.payload.digest ?? "") }); }
  async saveHumanLockActionRequest(entity: PersistedEntity) { return this.save("human_lock_action_requests", entity, { lock_id: String(entity.payload.lockId ?? ""), project_id: entity.payload.projectId ?? null, subject_type: String(entity.payload.subjectType ?? "other"), subject_id: String(entity.payload.subjectId ?? ""), subject_revision: Number(entity.payload.subjectRevision ?? 1), review_cycle_id: String(entity.payload.reviewCycleId ?? ""), action: String(entity.payload.action ?? ""), requested_by_principal_id: String(entity.payload.requestedByPrincipalId ?? ""), requested_by_principal_kind: String(entity.payload.requestedByPrincipalKind ?? "human"), target_kind: String(entity.payload.targetKind ?? ""), target_id: String(entity.payload.targetId ?? ""), status: String(entity.payload.status ?? "pending"), receipt_id: String(entity.payload.receiptId ?? ""), digest: String(entity.payload.digest ?? "") }); }
  async saveQaTaskPublication(entity: PersistedEntity) { return this.save("qa_task_publications", entity, { project_id: String(entity.payload.projectId ?? ""), task_id: String(entity.payload.taskId ?? "") }); }
  async saveQaReviewerSnapshot(entity: PersistedEntity) { return this.save("qa_reviewer_snapshots", entity, { project_id: String(entity.payload.projectId ?? ""), task_id: String(entity.payload.taskId ?? ""), pr_id: String(entity.payload.prId ?? "") }); }
  async saveQaQuestion(entity: PersistedEntity) { return this.save("qa_questions", entity, { project_id: String(entity.payload.projectId ?? ""), task_id: String(entity.payload.taskId ?? ""), status: String(entity.payload.status ?? "open") }); }
  async saveQaAcceptance(entity: PersistedEntity) { return this.save("qa_acceptances", entity, { project_id: String(entity.payload.projectId ?? ""), task_id: String(entity.payload.taskId ?? ""), status: String(entity.payload.status ?? "pending") }); }
  async saveQaVerificationReceipt(entity: PersistedEntity) { return this.save("qa_verification_receipts", entity, { project_id: String(entity.payload.projectId ?? ""), task_id: String(entity.payload.taskId ?? ""), acceptance_id: String(entity.payload.acceptanceId ?? ""), receipt_digest: String(entity.payload.receiptDigest ?? "") }); }
  async saveProductionCandidate(entity: PersistedEntity) { return this.save("production_candidates", entity, { project_id: String(entity.payload.projectId ?? "") }); }
  async saveCandidateApproval(entity: PersistedEntity) { return this.save("candidate_approvals", entity, { candidate_id: String(entity.payload.candidateId ?? ""), project_id: String(entity.payload.projectId ?? "") }); }
  async saveProductionPublication(entity: PersistedEntity) { return this.save("production_publications_pipeline", entity, { candidate_id: String(entity.payload.candidateId ?? ""), project_id: String(entity.payload.projectId ?? "") }); }
  async saveEmergencyAction(entity: PersistedEntity) { return this.save("production_emergency_actions", entity, { project_id: String(entity.payload.projectId ?? ""), target_id: String(entity.payload.targetId ?? "") }); }
  async saveProfessorDevelopmentOutbox(entity: PersistedEntity) { return this.save("professor_development_outbox", entity, { project_id: entity.payload.projectId ?? null, event_type: String(entity.payload.eventType ?? ""), aggregate_id: String(entity.payload.aggregateId ?? ""), status: String(entity.payload.status ?? "pending") }); }
  async saveForemanSchedulingSnapshot(entity: PersistedEntity) { return this.save("foreman_scheduling_snapshots", entity, { project_id: String(entity.payload.projectId ?? ""), work_item_id: String(entity.payload.workItemId ?? ""), work_item_revision: Number(entity.payload.workItemRevision ?? 1), event_type: String(entity.payload.eventType ?? ""), digest: String(entity.payload.digest ?? "") }); }
  async saveLearningRecord(entity: PersistedEntity) { return this.save("learning_records", entity, { project_id: String(entity.payload.projectId ?? ""), kind: String(entity.payload.kind ?? ""), subject_type: String(entity.payload.subjectType ?? ""), subject_id: String(entity.payload.subjectId ?? ""), request_id: String(entity.payload.requestId ?? ""), generation: Number(entity.payload.generation ?? 0), digest: String(entity.payload.digest ?? "") }); }
  async saveIdea(entity: PersistedEntity) { return this.save("ideas", entity, { project_id: String(entity.payload.projectId ?? ""), subject_type: String(entity.payload.subjectType ?? "project"), subject_id: String(entity.payload.subjectId ?? ""), request_id: String(entity.payload.requestId ?? ""), generation: Number(entity.payload.generation ?? 0), digest: String(entity.payload.digest ?? "") }); }
  async saveIdeaRevision(entity: PersistedEntity) { const fallback = String(entity.id).replace(/^idea-revision:/, "").replace(/:\\d+$/, ""); return this.save("idea_revisions", entity, { idea_id: String(entity.payload.ideaId ?? entity.payload.idea_id ?? fallback), project_id: String(entity.payload.projectId ?? ""), idea_revision: Number(entity.payload.revision ?? 1), subject_type: String(entity.payload.subjectType ?? "project"), subject_id: String(entity.payload.subjectId ?? ""), digest: String(entity.payload.digest ?? ""), status: String(entity.payload.status ?? entity.status ?? "active") }); }
  async saveIdeaReceipt(entity: PersistedEntity) { return this.save("idea_receipts", entity, { project_id: String(entity.payload.projectId ?? ""), idea_id: String(entity.payload.ideaId ?? ""), request_id: String(entity.payload.requestId ?? entity.id), operation: String(entity.payload.operation ?? "idea.write"), status: String(entity.payload.status ?? entity.status ?? "completed"), receipt_digest: String(entity.payload.receiptDigest ?? entity.payload.digest ?? "") }); }
  async saveDiagnosticEnvelope(entity: PersistedEntity) { return this.save("diagnostic_envelopes", entity, { project_id: entity.payload.projectId ?? null, category: String(entity.payload.category ?? "unknown"), code: String(entity.payload.code ?? ""), status: String(entity.payload.status ?? "open") }); }
  async saveProfessorRunClaim(entity: PersistedEntity) { return this.save("professor_run_claims", entity, { run_id: String(entity.payload.runId ?? ""), generation: Number(entity.payload.generation ?? 1), lease_token: String(entity.payload.leaseToken ?? ""), worker_id: String(entity.payload.workerId ?? ""), lease_until: entity.payload.leaseUntil ?? null, terminal_receipt: entity.payload.terminalReceipt ?? null }); }
  async saveSubscriptionDelivery(entity: PersistedEntity) { return this.save("development_subscription_deliveries", entity, { event_id: String(entity.payload.eventId ?? ""), claim_key: String(entity.payload.claimKey ?? ""), attempt: Number(entity.payload.attempt ?? 1), lease_until: entity.payload.leaseUntil ?? null }); }
  async saveGitProviderSession(entity: PersistedEntity) { return this.save("git_provider_sessions", entity, { project_id: entity.payload.projectId ?? null, provider: String(entity.payload.provider ?? ""), remote: entity.payload.remote ?? null, state_hash: String(entity.payload.stateHash ?? ""), cookie_hash: entity.payload.cookieHash ?? null, verifier_ref: entity.payload.verifierRef ?? null, expires_at: entity.payload.expiresAt ?? null, callback_receipt: entity.payload.callbackReceipt ?? null }); }
  async saveActionReceipt(entity: PersistedEntity) { return this.save("mao_action_receipts", entity, { project_id: entity.payload.projectId ?? null, run_id: String(entity.payload.runId ?? ""), step: String(entity.payload.step ?? ""), attempt: Number(entity.payload.attempt ?? 1), effect_state: String(entity.payload.effectState ?? "unknown"), output_digest: entity.payload.outputDigest ?? null, error_class: entity.payload.errorClass ?? null, reconcile_receipt: entity.payload.reconcileReceipt ?? null }); }
  async savePerceptionStructure(entity: PersistedEntity) { return this.save("operator_perception_structures", entity, { project_id: entity.payload.projectId ?? null, machine_id: String(entity.payload.machineId ?? ""), source_generation: String(entity.payload.sourceGeneration ?? ""), schema_version: String(entity.payload.schemaVersion ?? ""), structure_revision_id: String(entity.payload.structureRevisionId ?? ""), structure_digest: String(entity.payload.structureDigest ?? ""), labels: JSON.stringify(entity.payload.labels ?? {}), capture_receipt: entity.payload.captureReceipt ?? null }); }
  async saveScriptBinding(entity: PersistedEntity) { return this.save("operator_script_bindings", entity, { project_id: entity.payload.projectId ?? null, script_version_id: String(entity.payload.scriptVersionId ?? ""), entry: String(entity.payload.entry ?? ""), structure_revision_id: String(entity.payload.structureRevisionId ?? ""), compatibility_digest: String(entity.payload.compatibilityDigest ?? ""), verified_by: entity.payload.verifiedBy ?? null, verified_at: entity.payload.verifiedAt ?? null }); }
  async saveHumanActionBlocker(entity: PersistedEntity) { return this.save("human_action_blockers", entity, { business_id: entity.payload.businessId ?? null, project_id: entity.payload.projectId ?? null, machine_id: entity.payload.machineId ?? null, run_id: entity.payload.runId ?? null, attempt: entity.payload.attempt ?? null, resource_kind: String(entity.payload.resourceKind ?? "resource_required"), message_digest: String(entity.payload.messageDigest ?? ""), state: String(entity.payload.state ?? "pending"), foreman_receipt: entity.payload.foremanReceipt ?? null, user_receipt: entity.payload.userReceipt ?? null }); }
  async saveArchiveRebindTask(entity: PersistedEntity) { return this.save("professor_archive_rebind_tasks", entity, { project_id: entity.payload.projectId ?? null, archive_path: String(entity.payload.archivePath ?? ""), resource_kind: String(entity.payload.resourceKind ?? "credential"), state: String(entity.payload.state ?? "pending") }); }
  async saveResearchTask(entity: PersistedEntity) { return this.save("research_tasks", entity, { project_id: entity.payload.projectId ?? null, research_professor_id: String(entity.payload.researchProfessorId ?? ""), status: String(entity.payload.status ?? entity.status ?? "pending") }); }
  async saveResearchSource(entity: PersistedEntity) { return this.save("research_sources", entity, { task_id: String(entity.payload.taskId ?? ""), normalized_url: String(entity.payload.normalizedUrl ?? ""), source_digest: String(entity.payload.sourceDigest ?? ""), verification_status: String(entity.payload.verificationStatus ?? "unverified") }); }
  async saveResearchEvidence(entity: PersistedEntity) { return this.save("research_evidence", entity, { task_id: String(entity.payload.taskId ?? ""), source_id: String(entity.payload.sourceId ?? ""), evidence_digest: String(entity.payload.evidenceDigest ?? "") }); }
  async saveResearchReport(entity: PersistedEntity) { return this.save("research_reports", entity, { task_id: String(entity.payload.taskId ?? ""), status: String(entity.payload.status ?? "completed"), report_digest: String(entity.payload.reportDigest ?? "") }); }
  async saveResearchReceipt(entity: PersistedEntity) { return this.save("research_receipts", entity, { task_id: String(entity.payload.taskId ?? ""), research_professor_id: String(entity.payload.researchProfessorId ?? ""), status: String(entity.payload.status ?? "completed"), receipt_digest: String(entity.payload.receiptDigest ?? "") }); }
  async saveResearchDelegation(entity: PersistedEntity) { return this.save("research_delegations", entity, { task_id: String(entity.payload.taskId ?? ""), foreman_id: String(entity.payload.foremanId ?? ""), professor_id: String(entity.payload.professorId ?? ""), status: String(entity.payload.status ?? "pending"), request_digest: String(entity.payload.requestDigest ?? "") }); }
  async saveResearchBrowserReceipt(entity: PersistedEntity) { return this.save("research_browser_receipts", entity, { task_id: String(entity.payload.taskId ?? ""), operation: String(entity.payload.operation ?? ""), session_id: entity.payload.sessionId ?? null, status: String(entity.payload.status ?? "completed"), request_digest: String(entity.payload.requestDigest ?? ""), result_digest: entity.payload.resultDigest ?? null }); }
  async saveResearchFetchReceipt(entity: PersistedEntity) { return this.save("research_fetch_receipts", entity, { task_id: String(entity.payload.taskId ?? ""), status: String(entity.payload.status ?? "completed"), request_digest: String(entity.payload.requestDigest ?? ""), result_digest: entity.payload.resultDigest ?? null }); }
  async saveFactorySandbox(entity: PersistedEntity) { return this.save("factory_sandboxes", entity, { project_id: String(entity.payload.projectId ?? ""), environment_kind: "development" }); }
  async saveFactoryProductionUnit(entity: PersistedEntity) { return this.save("factory_production_units", entity, { sandbox_id: String(entity.payload.sandboxId ?? ""), project_id: String(entity.payload.projectId ?? "") }); }
  async saveFactoryProductionLine(entity: PersistedEntity) { return this.save("factory_production_lines", entity, { sandbox_id: String(entity.payload.sandboxId ?? ""), project_id: String(entity.payload.projectId ?? "") }); }
  async saveFactoryExperiment(entity: PersistedEntity) { return this.save("factory_experiments", entity, { sandbox_id: String(entity.payload.sandboxId ?? ""), project_id: String(entity.payload.projectId ?? ""), line_id: String(entity.payload.lineId ?? "") }); }
  async saveFactoryProductionCandidate(entity: PersistedEntity) { return this.save("factory_production_candidates", entity, { sandbox_id: String(entity.payload.sandboxId ?? ""), project_id: String(entity.payload.projectId ?? ""), candidate_digest: String(entity.payload.candidateDigest ?? "") }); }
  async saveFactoryReceipt(entity: PersistedEntity) { return this.save("factory_receipts", entity, { project_id: entity.payload.projectId ?? null, action: String(entity.payload.action ?? ""), actor_id: String(entity.payload.actorId ?? ""), request_id: String(entity.payload.requestId ?? entity.id), outcome: String(entity.payload.outcome ?? "unknown"), payload_digest: String(entity.payload.payloadDigest ?? "") }); }
  async saveFactoryEmergencyState(entity: PersistedEntity) { return this.save("factory_emergency_states", entity, { project_id: entity.payload.projectId ?? null, target_kind: String(entity.payload.targetKind ?? "unit"), target_id: String(entity.payload.targetId ?? entity.id), generation: Number(entity.payload.generation ?? 1) }); }
}

function identifier(value: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) throw new Error("PROFESSOR_DEVELOPMENT_IDENTIFIER_INVALID");
  return value;
}

export function professorDevelopmentRepository(db: StateDatabase | AsyncStateDatabase, options: { clock?: Clock; uuid?: () => string } = {}) {
  return new ProfessorDevelopmentRepository(db, { clock: options.clock ?? defaultClock, uuid: options.uuid ?? randomUuid });
}


