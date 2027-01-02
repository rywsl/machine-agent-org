import { canonicalBytes, digestBytes } from "./legacy/foundation";
import { sanitizeDelegationBody } from "./delegation-service";
import { withReviewTransaction } from "./human-lock-context";
import { summarizeProfessorSkills, loadProfessorSkillDetails } from "./professor-capability-pack";
import { professorCan, type ProfessorGrant } from "./professor-domain";
import type { ProfessorDevelopmentRepository } from "./professor-development-store";
import type { ProfessorSkill, ProfessorSkillBinding } from "./professor-skills";

type Turn = { projectId: string; principalId: string; foremanInboxId: string; foremanClaimToken: string };
type Args = Record<string, unknown>;
type Entry = { professor_id: string; skill_id: string; skill: string; binding: string; grant_data: string };
type Summary = {
  skillId: string; name: string; summary: string; scope: ProfessorSkill["scope"]; source: ProfessorSkill["sourceKind"];
  version: string; versionId: string; digest: string; delegable: boolean; recommendedProfessorId: string;
};
type SkillPage = { entries: Summary[]; nextCursor?: string };
type LoadedSkill = Summary & { receiptId: string; content: string };
const digest = (value: unknown) => digestBytes(canonicalBytes(value));

/** Resolve active, project-visible bindings at call time. The metadata list
 * and the detail lookup use the same version and permission checks. */
export async function foremanSkillCommand(repo: ProfessorDevelopmentRepository, actor: Turn, op: string, args: Args): Promise<SkillPage | LoadedSkill> {
  const load = op === "foreman.skills.load";
  const limit = Number(args.limit ?? 20);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw new Error("FOREMAN_SKILL_LIMIT_INVALID");
  return withReviewTransaction(repo, async tx => {
    const db = tx.stateDatabase();
    if (!await db.query("SELECT 1 FROM foreman_outbox WHERE id=? AND status='claimed' AND claim_token=?")
      .get(actor.foremanInboxId, actor.foremanClaimToken)) throw new Error("FOREMAN_CLAIM_LOST");
    let after = ["", ""];
    if (args.cursor !== undefined) {
      try { after = JSON.parse(String(args.cursor)); } catch { throw new Error("FOREMAN_SKILL_CURSOR_INVALID"); }
      if (!Array.isArray(after) || after.length !== 2 || after.some(v => typeof v !== "string" || v.length > 512))
        throw new Error("FOREMAN_SKILL_CURSOR_INVALID");
    }
    const filter = args.professorId === undefined ? "" : " AND b.professor_id=?";
    const rows = db.query<Entry>(`SELECT b.professor_id,b.skill_id,s.payload AS skill,b.payload AS binding,g.payload AS grant_data
      FROM professor_skill_bindings b
      JOIN professor_agents a ON a.id=b.professor_id AND a.status='active'
      JOIN professor_skills s ON s.id=b.skill_id AND s.status='active'
      JOIN professor_grants g ON g.professor_id=b.professor_id AND g.id=(
        SELECT c.id FROM professor_grants c WHERE c.professor_id=b.professor_id
        ORDER BY c.revision DESC,c.updated_at DESC,c.id DESC LIMIT 1)
      WHERE b.status='active' AND (a.scope='platform' OR a.project_id=?) AND s.scope IN ('platform','project')
        AND (b.skill_id>? OR (b.skill_id=? AND b.professor_id>?))${filter}${load ? " AND b.skill_id=?" : ""}
      ORDER BY b.skill_id,b.professor_id LIMIT 64`);
    const entries: Summary[] = [];
    for (;;) {
      const page = await rows.all(actor.projectId, after[0], after[0], after[1],
        ...(args.professorId === undefined ? [] : [String(args.professorId)]), ...(load ? [String(args.skillId)] : []));
      for (const row of page) {
        after = [row.skill_id, row.professor_id];
        const binding = JSON.parse(row.binding) as ProfessorSkillBinding;
        const skill = JSON.parse(row.skill) as ProfessorSkill;
        const grant = JSON.parse(row.grant_data);
        if (!binding.enabled || binding.hiddenByProfessor || binding.professorId !== row.professor_id
          || binding.skillId !== row.skill_id || skill.id !== row.skill_id || skill.status !== "active"
          || !(skill.scope === "platform" && !skill.projectId || skill.scope === "project" && skill.projectId === actor.projectId)
          || grant.professorId !== row.professor_id || grant.enabled === false || grant.revokedAt
          || grant.expiresAt && !(Date.parse(String(grant.expiresAt)) > repo.now().getTime())
          || !professorCan(grant as ProfessorGrant, "project.read", { projectId: actor.projectId })) continue;
        if (entries.length === limit) {
          const last = entries.at(-1)!;
          return { entries, nextCursor: JSON.stringify([last.skillId, last.recommendedProfessorId]) };
        }
        const summary = summarizeProfessorSkills([skill], [binding]).entries[0]!;
        const entry = {
          skillId: skill.id, name: sanitizeDelegationBody(skill.name), summary: sanitizeDelegationBody(summary.summary),
          scope: skill.scope, source: skill.sourceKind, version: binding.pinnedVersion, versionId: summary.versionId,
          digest: summary.contentDigest, delegable: true, recommendedProfessorId: row.professor_id,
        };
        if (!load) { entries.push(entry); continue; }
        if (entry.digest !== args.digest || entry.versionId !== args.versionId) throw new Error("FOREMAN_SKILL_STALE");
        const detail = loadProfessorSkillDetails([skill], [binding], [skill.id])[0]!;
        const requestId = String(args.requestId);
        const key = digest([actor.projectId, actor.foremanInboxId, requestId]);
        const id = "audit:foreman-skill:" + key;
        const receiptId = "foreman-skill:" + key;
        const event = {
          action: "foreman.skill.load", target: skill.id, version: entry.version, versionId: entry.versionId,
          contentDigest: entry.digest, professorId: row.professor_id, actorId: actor.principalId,
          projectId: actor.projectId, runId: actor.foremanInboxId, requestId, receiptId,
        };
        const previous = await tx.get("professor_audit_events", id);
        if (previous && previous.payload.digest !== digest(event)) throw new Error("FOREMAN_SKILL_REQUEST_CONFLICT");
        if (!previous) await tx.saveProfessorAuditEvent({ id, payload: { ...event, digest: digest(event) }, createdAt: repo.now().toISOString() });
        return { ...entry, content: sanitizeDelegationBody(detail.content), receiptId };
      }
      if (page.length < 64) break;
    }
    if (load) throw new Error("FOREMAN_SKILL_NOT_FOUND");
    return { entries };
  });
}
