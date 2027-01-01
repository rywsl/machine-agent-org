import { expect, test } from "bun:test";
import { createProjectEnvironments, assertEnvironmentPromotionOrder, transitionEnvironment } from "../src/development-environments";
import { assertActionPermission, assertActionPromotion, transitionActionRun, validateActionDefinition, type ActionRun } from "../src/mao-actions";

test("project environments use default tags and allow an optional test environment", () => {
  const all = createProjectEnvironments({ projectId: "project-1" });
  expect(all.map(item => item.tagName)).toEqual(["mao/dev", "mao/test", "mao/prod"]);
  const withoutTest = createProjectEnvironments({ projectId: "project-2", includeTest: false, tags: { development: "develop", production: "release" } });
  expect(withoutTest.map(item => item.kind)).toEqual(["development", "production"]);
  expect(withoutTest.map(item => item.tagName)).toEqual(["develop", "release"]);
  expect(withoutTest.find(item => item.kind === "production")?.dataPolicy).toBe("read-only");
});

test("environment transitions require a received revision and promotion order", () => {
  let [development, testEnvironment, production] = createProjectEnvironments({ projectId: "project-1" });
  expect(() => assertEnvironmentPromotionOrder([development, testEnvironment, production], "production")).toThrow();
  development = transitionEnvironment(development, { type: "build_started" });
  development = transitionEnvironment(development, { type: "action_succeeded", revision: "sha256:dev" });
  development = transitionEnvironment(development, { type: "promote", revision: "sha256:dev" });
  testEnvironment = transitionEnvironment(testEnvironment, { type: "build_started" });
  testEnvironment = transitionEnvironment(testEnvironment, { type: "action_succeeded", revision: "sha256:test" });
  testEnvironment = transitionEnvironment(testEnvironment, { type: "promote", revision: "sha256:test" });
  expect(() => assertEnvironmentPromotionOrder([development, testEnvironment, production], "production")).not.toThrow();
  expect(() => transitionEnvironment(production, { type: "promote", revision: "sha256:prod" })).toThrow();
});

test("MAO Action definitions require typed argv and reject shell execution", () => {
  const definition = validateActionDefinition({ id: "action-1", projectId: "project-1", name: "build", revision: "rev-1", environment: "development", enabled: true,
    inputSchema: { type: "object" }, outputSchema: { type: "object" }, steps: [{ id: "build", argv: ["bun", "run", "build"], timeoutMs: 30_000 }] });
  expect(definition.steps[0]?.argv).toEqual(["bun", "run", "build"]);
  expect(() => validateActionDefinition({ ...definition, steps: [{ id: "bad", command: "bun run build", argv: ["bun"] }] })).toThrow();
  expect(() => validateActionDefinition({ ...definition, steps: [{ id: "bad", argv: ["bun"], shell: true }] })).toThrow();
});

test("Action runs retain unknown until explicit reconciliation", () => {
  const run: ActionRun = { id: "run-1", definitionId: "action-1", definitionRevision: "rev-1", projectId: "project-1", environment: "development", repositoryRevisions: { repo: "sha" }, status: "queued", inputDigest: "sha256:" + "a".repeat(64) };
  const running = transitionActionRun(run, { type: "start" });
  const unknown = transitionActionRun(running, { type: "unknown", error: "lost receipt" });
  expect(unknown.status).toBe("unknown");
  expect(() => transitionActionRun(unknown, { type: "start" })).toThrow();
  const recovered = transitionActionRun(unknown, { type: "reconcile", outcome: "succeeded", outputDigest: "sha256:" + "b".repeat(64), receiptId: "receipt-1" });
  expect(recovered.status).toBe("succeeded");
});

test("production Action permissions require Foreman approval and bound Operator", () => {
  expect(() => assertActionPermission("professor", "production")).toThrow();
  expect(() => assertActionPermission("operator", "production")).toThrow();
  expect(() => assertActionPermission("operator", "production", { productionApproved: true, boundOperator: true })).not.toThrow();
  expect(() => assertActionPermission("professor", "test")).not.toThrow();
});

test("promotion requires matching successful Action revision and environment", () => {
  const definition = validateActionDefinition({ id: "action-1", projectId: "project-1", name: "build", revision: "rev-1", environment: "development", enabled: true,
    inputSchema: {}, outputSchema: {}, steps: [{ id: "build", argv: ["bun", "run", "build"] }] });
  const run: ActionRun = { id: "run-1", definitionId: "action-1", definitionRevision: "rev-1", projectId: "project-1", environment: "development", repositoryRevisions: {}, status: "succeeded", inputDigest: "sha256:" + "a".repeat(64), outputDigest: "sha256:" + "b".repeat(64), receiptId: "r" };
  expect(() => assertActionPromotion(definition, run, "development")).not.toThrow();
  expect(() => assertActionPromotion(definition, { ...run, status: "failed" }, "development")).toThrow();
  expect(() => assertActionPromotion(definition, { ...run, projectId: "project-2" }, "development")).toThrow();
  expect(() => assertActionPromotion(definition, { ...run, environment: "test" }, "development")).toThrow();
  expect(() => assertActionPromotion(definition, { ...run, outputDigest: undefined }, "development")).toThrow();
  expect(() => assertActionPromotion(definition, { ...run, receiptId: undefined }, "development")).toThrow();
  expect(() => assertActionPromotion(definition, run, "production")).toThrow();
});

