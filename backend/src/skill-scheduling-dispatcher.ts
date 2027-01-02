import type { ProfessorSubscription, DevelopmentWorkItem } from "./development-work-items";
import { matchesProfessorSubscription } from "./development-work-items";
import { compareSkillSchedulingMetadata, subscriptionSkillSchedulingMetadata } from "./skill-scheduling-metadata";

export type DeterministicSchedulingDecision = {
  subscription: ProfessorSubscription;
  priority: number;
  skillId?: string;
  skillVersion?: string;
  reason: "matched" | "disabled" | "deferred";
};

export function deterministicSkillSchedule(item: DevelopmentWorkItem, eventType: string, subscriptions: readonly ProfessorSubscription[]): DeterministicSchedulingDecision[] {
  return subscriptions.map(subscription => {
    const skill = subscriptionSkillSchedulingMetadata(subscription);
    if (!subscription.enabled) return { subscription, priority: subscription.priority, ...(skill && { skillId: skill.skillId, skillVersion: skill.skillVersion }), reason: "disabled" as const };
    if (skill?.deferStatuses.includes(item.status)) return { subscription, priority: subscription.priority, skillId: skill.skillId, skillVersion: skill.skillVersion, reason: "deferred" as const };
    return { subscription, priority: subscription.priority, ...(skill && { skillId: skill.skillId, skillVersion: skill.skillVersion }),
      reason: matchesProfessorSubscription(item, subscription, eventType) ? "matched" as const : "deferred" as const };
  }).sort((left, right) => {
    const l = subscriptionSkillSchedulingMetadata(left.subscription), r = subscriptionSkillSchedulingMetadata(right.subscription);
    return l && r ? compareSkillSchedulingMetadata(l, r) : right.priority - left.priority || left.subscription.id.localeCompare(right.subscription.id);
  });
}
