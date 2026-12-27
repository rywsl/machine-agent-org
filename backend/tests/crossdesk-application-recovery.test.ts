import { expect, test } from "bun:test";
import { FactoryError } from "../src/legacy/errors";
import { applicationContract, applicationProvider, type ApplicationRecipe } from "../src/capabilities/application";
import type { Provider, Source } from "../src/capabilities/common";

test("CrossDesk application MCP failure returns through reviewed configuration and reconnects", async () => {
  const input = { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false };
  let online = false;
  const provider: Provider = {
    actions: [{
      name: "identity", description: "identity", input, binding: { readOnly: true },
      invoke: async () => {
        if (!online) throw new FactoryError("CROSSDESK_APPLICATION_UNAVAILABLE", "CrossDesk 应用 MCP 不可用");
        return { structuredContent: { document: "doc-A" } };
      },
    }],
  };
  const recipe: ApplicationRecipe = {
    revision: "sha256:" + "a".repeat(64),
    contract: applicationContract(provider.actions),
    identity: { name: "identity", input: { id: "current" }, expected: { document: "doc-A" } },
    authorize: async () => "approved",
    inspect: async frame => frame.elements.some(item => item.checked === true) ? "enabled" : "managed_off",
    enable: { type: "enable_checkbox", box: [0, 0, 10, 10] },
    crossdeskApplicationId: "editor",
  };
  let epoch = 1;
  let inputs = 0;
  const target = () => ({ surfaceId: "desktop.local", sourceGeneration: "desktop-v1", controlDomain: "desktop.local", authorityEpoch: epoch });
  const observation = () => ({ input: { width: 1, height: 1, rgb: new Uint8Array([0, 0, 0]) }, sourceSequence: epoch,
    sourceGeneration: "desktop-v1", independent: true, elements: [{ role: "checkbox", box: [0, 0, 10, 10] as [number, number, number, number], enabled: true, checked: online }] });
  const desktop = {
    source: target,
    observe: async () => observation(),
    open: async () => ({
      read: async () => observation(),
      dispatch: async () => { inputs += 1; online = true; epoch += 1; },
      close: async () => {},
    }),
    operate: async <T>(_generation: string, _authority: number, work: () => Promise<T>) => work(),
    applicationCatalog: {
      provider: async () => {
        if (!online) throw new FactoryError("CROSSDESK_APPLICATION_UNAVAILABLE", "CrossDesk 应用 MCP 不可用");
        return provider;
      },
    },
    registerApplicationProvider: () => {},
    clearApplicationProvider: () => {},
  } as any;
  const source: Source = {
    id: "editor", machine: "machine-1", protocol: "mcp",
    allow: { identity: { effect: "read", surface: "cli" } },
    application: { mode: "custom", template: "crossdesk_app_mcp", recipeRef: "editor-recipe", revision: recipe.revision },
  };
  const result = await applicationProvider(source, {
    host: { desktop, resolve: () => recipe },
    scope: { businessSystemId: "business", operatorId: "operator", machineId: "machine-1", unitRunId: "run-1", attempt: 1 },
    remaining: 2, pendingChanges: [], confirmPending: async () => 0, reserve: async () => async () => {}, active: async () => {}, record: async () => {},
  });
  expect(inputs).toBe(1);
  await expect(result.actions[0]!.invoke({ id: "current" })).resolves.toMatchObject({ structuredContent: { document: "doc-A" } });
  online = false;
  await expect(result.actions[0]!.invoke({ id: "current" })).resolves.toMatchObject({ structuredContent: { document: "doc-A" } });
  expect(inputs).toBe(2);
});

test("applicationProvider forwards CrossDesk generation context and fences stale calls", async () => {
  const input = { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false };
  const generation = "desktop-v1";
  const contexts: Array<string | undefined> = [];
  const provider: Provider = {
    actions: [{
      name: "identity", description: "identity", input, binding: { readOnly: true },
      invoke: async (_input, _requestId, context) => {
        contexts.push(context?.sourceGeneration);
        if (context?.sourceGeneration !== undefined && context.sourceGeneration !== generation)
          throw new FactoryError("CROSSDESK_APPLICATION_GENERATION_CHANGED", "CrossDesk 应用已重启");
        return { structuredContent: { document: "doc-A" } };
      },
    }],
  };
  const recipe: ApplicationRecipe = {
    revision: "sha256:" + "b".repeat(64),
    contract: applicationContract(provider.actions),
    identity: { name: "identity", input: { id: "current" }, expected: { document: "doc-A" } },
    authorize: async () => "approved",
    inspect: async () => "enabled",
    enable: { type: "enable_checkbox", box: [0, 0, 10, 10] },
    crossdeskApplicationId: "editor",
  };
  const target = () => ({ surfaceId: "desktop.local", sourceGeneration: generation, controlDomain: "desktop.local", authorityEpoch: 1 });
  const observation = () => ({ input: { width: 1, height: 1, rgb: new Uint8Array([0, 0, 0]) }, sourceSequence: 1,
    sourceGeneration: generation, independent: true, elements: [{ role: "checkbox", box: [0, 0, 10, 10] as [number, number, number, number], enabled: true, checked: true }] });
  const desktop = {
    source: target,
    observe: async () => observation(),
    open: async () => ({
      read: async () => observation(),
      dispatch: async () => {},
      close: async () => {},
    }),
    operate: async <T>(_generation: string, _authority: number, work: () => Promise<T>) => work(),
    applicationCatalog: { provider: async () => provider },
    registerApplicationProvider: () => {},
    clearApplicationProvider: () => {},
  } as any;
  const source: Source = {
    id: "editor", machine: "machine-1", protocol: "mcp",
    allow: { identity: { effect: "read", surface: "cli" } },
    application: { mode: "custom", template: "crossdesk_app_mcp", recipeRef: "editor-recipe", revision: recipe.revision },
  };
  const result = await applicationProvider(source, {
    host: { desktop, resolve: () => recipe },
    scope: { businessSystemId: "business", operatorId: "operator", machineId: "machine-1", unitRunId: "run-1", attempt: 1 },
    remaining: 1, pendingChanges: [], confirmPending: async () => 0, reserve: async () => async () => {}, active: async () => {}, record: async () => {},
  });
  const before = contexts.length;
  await expect(result.actions[0]!.invoke({ id: "current" }, undefined, { sourceGeneration: "desktop-v2" }))
    .rejects.toMatchObject({ code: "CROSSDESK_APPLICATION_GENERATION_CHANGED" });
  expect(contexts.slice(before)).toContain("desktop-v2");
});
