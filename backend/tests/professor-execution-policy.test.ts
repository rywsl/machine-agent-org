import { expect, test } from "bun:test";
import { classifyProfessorExecution, resolveProfessorExecutionPolicy } from "../src/professor-execution-policy";

test("complex Professor work selects the highest available effort and enables subagents", () => {
  const policy = resolveProfessorExecutionPolicy({
    intent: "complex_work",
    configuredEffort: "high",
    professorSubagentsEnabled: true,
    harnessTarget: { runtime: "codex", model: "gpt-6.2-astra", base_url: "https://api.openai.com", execution_mode: "native_host" },
  });
  expect(policy).toMatchObject({ intent: "complex_work", effort: "ultra", subagentsEnabled: true, effortSelection: "highest_available" });
});

test("ordinary delegation keeps the highest non-subagent effort", () => {
  const policy = resolveProfessorExecutionPolicy({
    intent: "ordinary_delegation",
    configuredEffort: "high",
    professorSubagentsEnabled: true,
    harnessTarget: { runtime: "codex", model: "gpt-6.2-astra", base_url: "https://api.openai.com", execution_mode: "native_host" },
  });
  expect(policy).toMatchObject({ intent: "ordinary_delegation", effort: "max", subagentsEnabled: false, effortSelection: "highest_without_subagent_tier" });
});

test("ordinary delegation uses explicit Harness no-subagent metadata", () => {
  const policy = resolveProfessorExecutionPolicy({
    intent: "ordinary_delegation",
    configuredEffort: "low",
    professorSubagentsEnabled: true,
    harnessOptions: ["low", "high", "ultra"],
    harnessNoSubagentOptions: ["low", "high"],
  });
  expect(policy).toMatchObject({ effort: "high", subagentsEnabled: false, effortSelection: "highest_without_subagent_tier" });
});

test("durable board facts outweigh delegation defaults; disabled and direct runs use compatible tiers", () => {
  const harnessTarget = { runtime: "codex", model: "gpt-6.2-astra", base_url: "https://api.openai.com", execution_mode: "native_host" };
  expect(resolveProfessorExecutionPolicy({ source: "professor", workItemType: "epic", harnessTarget }))
    .toMatchObject({ intent: "complex_work", effort: "ultra", subagentsEnabled: true });
  expect(resolveProfessorExecutionPolicy({ source: "foreman", workItemId: "task:2", professorSubagentsEnabled: false, harnessTarget }))
    .toMatchObject({ intent: "complex_work", effort: "max", subagentsEnabled: false, allowAutonomousEscalation: false });
  expect(resolveProfessorExecutionPolicy({ intent: "simple_work", configuredEffort: "ultra", harnessTarget }))
    .toMatchObject({ effort: "max", subagentsEnabled: false });
});

test("task classification recognizes work-item transformation and simple consultation", () => {
  expect(classifyProfessorExecution({ workItemType: "user_story" })).toBe("complex_work");
  expect(classifyProfessorExecution({ task: "convert this Epic into user stories" })).toBe("complex_work");
  expect(classifyProfessorExecution({ source: "foreman", task: "advise on the architecture" })).toBe("ordinary_delegation");
  expect(classifyProfessorExecution({ task: "simple lookup" })).toBe("simple_work");
});

test("simple Professor work stays direct at the configured effort", () => {
  const policy = resolveProfessorExecutionPolicy({
    task: "simple lookup",
    configuredEffort: "medium",
    professorSubagentsEnabled: true,
    harnessOptions: ["low", "medium", "high", "max"],
  });
  expect(policy).toMatchObject({ intent: "simple_work", effort: "medium", subagentsEnabled: false, effortSelection: "configured" });
});

test("a disabled Professor binding prevents default subagents even for complex work", () => {
  const policy = resolveProfessorExecutionPolicy({ intent: "complex_work", professorSubagentsEnabled: false, harnessOptions: ["high", "max", "ultra"] });
  expect(policy.subagentsEnabled).toBe(false);
  expect(policy.effort).toBe("ultra");
});

test("all board work-item transformations default to complex execution", () => {
  for (const workItemType of ["epic", "feature", "user_story", "task", "sub_task"]) {
    const policy = resolveProfessorExecutionPolicy({
      workItemType,
      configuredEffort: "low",
      professorSubagentsEnabled: true,
      harnessOptions: ["medium", "high", "max", "ultra"],
    });
    expect(policy).toMatchObject({
      intent: "complex_work",
      effort: "ultra",
      subagentsEnabled: true,
      effortSelection: "highest_available",
    });
  }
});

test("Professor can keep a simple task direct even when its binding permits subagents", () => {
  const policy = resolveProfessorExecutionPolicy({
    task: "answer one factual question",
    professorSubagentsEnabled: true,
    harnessOptions: ["low", "medium", "high", "max", "ultra"],
  });
  expect(policy).toMatchObject({
    intent: "simple_work",
    subagentsEnabled: false,
    effortSelection: "configured",
  });
});

test("natural-language board work in Chinese defaults to complex execution", () => {
  for (const task of ["实现一个看板任务", "把史诗转化为用户故事", "完成用户故事的实现"]) {
    const policy = resolveProfessorExecutionPolicy({
      task,
      configuredEffort: "low",
      professorSubagentsEnabled: true,
      harnessOptions: ["medium", "high", "max", "ultra"],
    });
    expect(policy).toMatchObject({
      intent: "complex_work",
      effort: "ultra",
      subagentsEnabled: true,
      effortSelection: "highest_available",
    });
  }
});

test("explicit Chinese direct-work wording keeps implementation prose simple", () => {
  const policy = resolveProfessorExecutionPolicy({
    task: "简单实现一个小查询，不需要拆分步骤",
    configuredEffort: "medium",
    professorSubagentsEnabled: true,
    harnessOptions: ["low", "medium", "high", "max", "ultra"],
  });
  expect(policy).toMatchObject({
    intent: "simple_work",
    effort: "medium",
    subagentsEnabled: false,
    effortSelection: "configured",
  });
});
