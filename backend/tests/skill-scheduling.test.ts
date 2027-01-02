import { expect, test } from "bun:test";
import { createDevelopmentWorkItem } from "../src/development-work-items";
import { deterministicSkillSchedule } from "../src/skill-scheduling-dispatcher";
import { normalizeSkillSchedulingMetadata, skillSchedulingMetadataDigest } from "../src/skill-scheduling-metadata";
import { createForemanSchedulingSnapshot, schedulingSnapshotMatches } from "../src/scheduling-snapshot";

const item = createDevelopmentWorkItem({ id: "task-1", projectId: "project-1", type: "task", title: "Optimize", createdBy: "human", at: "2027-01-02T00:00:00.000Z" });

test("skill scheduling metadata has stable normalized digest and bounded defaults", () => {
  const metadata = normalizeSkillSchedulingMetadata({ skillId: "mao.skill.perf.baseline", eventTypes: ["work_item.todo", "work_item.todo"], priority: 4 });
  expect(metadata).toMatchObject({ skillVersion: "1.0.0", priority: 4, cooldownSeconds: 0, maxConcurrent: 1, enabled: true });
  expect(metadata.eventTypes).toEqual(["work_item.todo"]);
  expect(skillSchedulingMetadataDigest(metadata)).toBe(skillSchedulingMetadataDigest({ ...metadata, eventTypes: ["work_item.todo", "work_item.todo"] }));
  expect(() => normalizeSkillSchedulingMetadata({ skillId: "x", maxConcurrent: 0 })).toThrow("SKILL_SCHEDULING_MAX_CONCURRENT_INVALID");
});

test("deterministic skill scheduling sorts priority and never calls an LLM", () => {
  const subscriptions = [
    { id: "sub-low", professorId: "professor.perf", enabled: true, priority: 1, revision: 1, types: ["task" as const], scheduling: { skillId: "skill.low", priority: 1 } },
    { id: "sub-high", professorId: "professor.perf", enabled: true, priority: 10, revision: 1, types: ["task" as const], scheduling: { skillId: "skill.high", priority: 10 } },
  ];
  const result = deterministicSkillSchedule(item, "work_item.todo", subscriptions);
  expect(result.map(row => row.subscription.id)).toEqual(["sub-high", "sub-low"]);
  expect(result.every(row => row.reason === "matched")).toBe(true);
});

test("Foreman scheduling snapshot is immutable and detects revision drift", () => {
  const subscriptions = [{ id: "sub", professorId: "professor.perf", enabled: true, priority: 5, revision: 1,
    scheduling: { skillId: "skill", skillVersion: "2.0.0", skillDigest: "digest" } }];
  const snapshot = createForemanSchedulingSnapshot({ id: "schedule:1", item, eventType: "work_item.todo", subscriptions, generatedAt: "2027-01-02T00:00:00.000Z" });
  expect(snapshot.entries[0]).toMatchObject({ subscriptionId: "sub", skill: { skillId: "skill", skillVersion: "2.0.0" } });
  expect(schedulingSnapshotMatches(snapshot, item, "work_item.todo")).toBe(true);
  expect(schedulingSnapshotMatches(snapshot, { ...item, revision: 2 }, "work_item.todo")).toBe(false);
});
