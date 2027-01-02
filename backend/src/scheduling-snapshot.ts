import { canonicalBytes, digestBytes } from "./legacy/foundation";
import type { DevelopmentWorkItem, ProfessorSubscription } from "./development-work-items";
import { subscriptionSkillSchedulingMetadata, skillSchedulingMetadataDigest, type SkillSchedulingMetadata } from "./skill-scheduling-metadata";
import type { ProfessorDevelopmentRepository, PersistedEntity } from "./professor-development-store";

export type SchedulingSnapshotEntry = {
  subscriptionId: string;
  professorId?: string;
  groupId?: string;
  priority: number;
  skill?: SkillSchedulingMetadata;
  skillDigest?: string;
};
export type ForemanSchedulingSnapshot = {
  id: string;
  projectId: string;
  workItemId: string;
  workItemRevision: number;
  eventType: string;
  generatedAt: string;
  entries: SchedulingSnapshotEntry[];
  digest: string;
};

export function createForemanSchedulingSnapshot(input: {
  id: string; item: DevelopmentWorkItem; eventType: string; subscriptions: readonly ProfessorSubscription[]; generatedAt: string;
}): ForemanSchedulingSnapshot {
  const entries = input.subscriptions.map(subscription => {
    const skill = subscriptionSkillSchedulingMetadata(subscription);
    return {
      subscriptionId: subscription.id,
      ...(subscription.professorId ? { professorId: subscription.professorId } : {}),
      ...(subscription.groupId ? { groupId: subscription.groupId } : {}),
      priority: subscription.priority,
      ...(skill ? { skill, skillDigest: skillSchedulingMetadataDigest(skill) } : {}),
    };
  }).sort((left, right) => right.priority - left.priority || left.subscriptionId.localeCompare(right.subscriptionId));
  const body = { id: input.id, projectId: input.item.projectId, workItemId: input.item.id, workItemRevision: input.item.revision,
    eventType: input.eventType, generatedAt: input.generatedAt, entries };
  return { ...body, digest: digestBytes(canonicalBytes(["mao.foreman-scheduling-snapshot/1", body])) };
}

export async function saveForemanSchedulingSnapshot(repository: ProfessorDevelopmentRepository, snapshot: ForemanSchedulingSnapshot) {
  const entity: PersistedEntity = { id: snapshot.id, status: "active", revision: 1, payload: snapshot,
    createdAt: snapshot.generatedAt, updatedAt: snapshot.generatedAt };
  await repository.save("foreman_scheduling_snapshots", entity);
  return snapshot;
}

export function schedulingSnapshotMatches(snapshot: ForemanSchedulingSnapshot, item: DevelopmentWorkItem, eventType: string) {
  const body = { id: snapshot.id, projectId: snapshot.projectId, workItemId: snapshot.workItemId, workItemRevision: snapshot.workItemRevision,
    eventType: snapshot.eventType, generatedAt: snapshot.generatedAt, entries: snapshot.entries };
  return snapshot.projectId === item.projectId && snapshot.workItemId === item.id && snapshot.workItemRevision === item.revision
    && snapshot.eventType === eventType && snapshot.digest === digestBytes(canonicalBytes(["mao.foreman-scheduling-snapshot/1", body]));
}
