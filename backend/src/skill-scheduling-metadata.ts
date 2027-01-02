import { canonicalBytes, digestBytes } from "./legacy/foundation";
import type { ProfessorSubscription } from "./development-work-items";

export type SkillSchedulingMetadata = {
  skillId: string;
  skillVersion: string;
  skillDigest: string;
  eventTypes: string[];
  priority: number;
  cooldownSeconds: number;
  maxConcurrent: number;
  enabled: boolean;
  deferStatuses: string[];
};

const text = (value: unknown, field: string, max = 512) => {
  if (typeof value !== "string" || !value.trim() || value.length > max || /[\x00-\x1f]/.test(value)) {
    throw new Error(`SKILL_SCHEDULING_${field.toUpperCase()}_INVALID`);
  }
  return value.trim();
};
const integer = (value: unknown, field: string, fallback: number, min: number, max: number) =>
  value === undefined ? fallback : typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max
    ? value : (() => { throw new Error(`SKILL_SCHEDULING_${field.toUpperCase()}_INVALID`); })();

export function normalizeSkillSchedulingMetadata(input: Partial<SkillSchedulingMetadata> & { skillId: string; skillVersion?: string; skillDigest?: string }): SkillSchedulingMetadata {
  const eventTypes = [...new Set((input.eventTypes ?? ["work_item.created", "work_item.todo", "work_item.updated"]).map(value => text(value, "event_type")))].sort();
  const deferStatuses = [...new Set((input.deferStatuses ?? []).map(value => text(value, "defer_status")))].sort();
  return {
    skillId: text(input.skillId, "skill_id"),
    skillVersion: text(input.skillVersion ?? "1.0.0", "skill_version"),
    skillDigest: text(input.skillDigest ?? "unknown", "skill_digest", 2048),
    eventTypes,
    priority: integer(input.priority, "priority", 0, -100_000, 100_000),
    cooldownSeconds: integer(input.cooldownSeconds, "cooldown_seconds", 0, 0, 86_400 * 365),
    maxConcurrent: integer(input.maxConcurrent, "max_concurrent", 1, 1, 10_000),
    enabled: input.enabled !== false,
    deferStatuses,
  };
}

export function skillSchedulingMetadataDigest(metadata: SkillSchedulingMetadata): string {
  return digestBytes(canonicalBytes(["mao.skill-scheduling/1", normalizeSkillSchedulingMetadata(metadata)]));
}

export function subscriptionSkillSchedulingMetadata(subscription: ProfessorSubscription): SkillSchedulingMetadata | undefined {
  const payload = subscription as ProfessorSubscription & { skillId?: string; skillVersion?: string; skillDigest?: string; scheduling?: Partial<SkillSchedulingMetadata> };
  const value = payload.scheduling ?? (payload.skillId ? payload : undefined);
  return value?.skillId ? normalizeSkillSchedulingMetadata(value as SkillSchedulingMetadata & { skillId: string }) : undefined;
}

export function compareSkillSchedulingMetadata(left: SkillSchedulingMetadata, right: SkillSchedulingMetadata): number {
  return right.priority - left.priority || left.skillId.localeCompare(right.skillId) || left.skillVersion.localeCompare(right.skillVersion);
}
