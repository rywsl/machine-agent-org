import type { ProfessorDevelopmentRepository } from "./professor-development-store";
import { FactoryError } from "./legacy/errors";
import { withReviewTransaction } from "./human-lock-context";

type Payload = Record<string, unknown>;
export type ReleaseWrite = {
  table: "production_candidates" | "candidate_approvals" | "production_publications_pipeline" | "production_emergency_actions" | "factory_emergency_states" | "professor_audit_events";
  value: Payload & { id: string; projectId: string };
  previous?: Payload;
};

/** The same command fence protects human decisions, the evidence check, the
 * project head, the immutable approval, the durable intent and its audit. */
export async function commitRelease(repository: ProfessorDevelopmentRepository, writes: ReleaseWrite[], at: string,
  guard?: (tx: ProfessorDevelopmentRepository) => Promise<void>) {
  await withReviewTransaction(repository, async tx => {
    await guard?.(tx);
    for (const { table, value, previous } of writes) {
      const current = await tx.get(table, value.id);
      if (JSON.stringify(current?.payload) !== JSON.stringify(previous))
        throw new FactoryError("RELEASE_WRITE_CONFLICT", "发布版本或请求已变更");
      const record = {
        id: value.id, status: String(value.status ?? "approved"), payload: value, createdAt: current?.createdAt ?? String(value.createdAt ?? at),
        updatedAt: at, revision: (current?.revision ?? 0) + 1,
      };
      switch (table) {
        case "production_candidates": await tx.saveProductionCandidate(record); break;
        case "candidate_approvals": await tx.saveCandidateApproval(record); break;
        case "production_publications_pipeline": await tx.saveProductionPublication(record); break;
        case "production_emergency_actions": await tx.saveEmergencyAction(record); break;
        case "factory_emergency_states": await tx.saveFactoryEmergencyState?.(record); break;
        case "professor_audit_events": await tx.saveProfessorAuditEvent?.(record); break;
      }
    }
  });
}
