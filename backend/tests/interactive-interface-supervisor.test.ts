import { expect, test } from "bun:test";
import { createApp } from "../src/server";
import { FactoryError } from "../src/legacy/errors";
import { InteractiveInterfaceSupervisor, type InteractiveInterfaceInstance } from "../src/interactive-interface-supervisor";

function instance(releaseId: string, generation: number, port = 4100): InteractiveInterfaceInstance {
  let closed = false;
  return {
    instanceRef: `sha256:${releaseId}-${generation}`,
    releaseId, generation, endpoint: `http://127.0.0.1:${port}`, port,
    alive: async () => !closed,
    close: async () => { closed = true; },
  };
}

function release(id: string, manifest: Record<string, unknown> = {}, interfaceId = "ui-supervisor") {
  return {
    id, interfaceId, sourceRef: "cas://sha256:" + "a".repeat(64), runtime: "bun" as const,
    manifest: { entrypoint: "server.ts", healthPath: "/health", ...manifest }, publishedBy: "test", publishedAt: new Date().toISOString(),
  };
}

test("interactive interface supervisor blocks a running interface without an active release", async () => {
  const app = createApp({ dbPath: ":memory:", dispatchWork: false });
  try {
    app.store.createInteractiveInterface({ id: "ui-supervisor", name: "Supervisor", status: "published", desiredStatus: "running", metadata: {} });
    const supervisor = new InteractiveInterfaceSupervisor({ store: app.store, root: ".", start: async () => { throw new Error("must not start"); } });
    await supervisor.reconcile("ui-supervisor");
    expect(app.store.getInteractiveInterface("ui-supervisor")?.runtime).toMatchObject({ observedStatus: "blocked", runtimeError: "INTERACTIVE_INTERFACE_RELEASE_MISSING" });
    expect(app.store.getInteractiveInterface("ui-supervisor")?.runtime?.endpoint).toBeUndefined();
    await supervisor.close();
  } finally { app.store.close(); }
});

test("interactive interface supervisor persists ready endpoint and fences generations", async () => {
  const app = createApp({ dbPath: ":memory:", dispatchWork: false });
  const closed: string[] = [];
  try {
    app.store.createInteractiveInterface({ id: "ui-supervisor", name: "Supervisor", status: "published", desiredStatus: "running", metadata: {} });
    app.store.createInteractiveInterfaceRelease(release("release-1"));
    const supervisor = new InteractiveInterfaceSupervisor({
      store: app.store, root: ".",
      start: async input => {
        const current = instance(input.release.id, input.generation, 4100 + input.generation);
        const close = current.close;
        current.close = async () => { closed.push(input.release.id); await close(); };
        return current;
      },
    });
    const first = await supervisor.start("ui-supervisor");
    expect(first).toMatchObject({ observedStatus: "ready", generation: 1, endpoint: "http://127.0.0.1:4101", port: 4101 });
    const projection = app.store.getInteractiveInterface("ui-supervisor");
    expect(projection?.runtime).toMatchObject({ observedStatus: "ready", generation: 1, releaseId: "release-1", endpoint: "http://127.0.0.1:4101", port: 4101 });
    app.store.createInteractiveInterfaceRelease(release("release-2"));
    await supervisor.reconcile("ui-supervisor");
    expect(closed).toEqual(["release-1"]);
    expect(app.store.getInteractiveInterface("ui-supervisor")?.runtime).toMatchObject({ observedStatus: "ready", generation: 2, releaseId: "release-2", port: 4102 });
    await supervisor.stop("ui-supervisor");
    expect(app.store.getInteractiveInterface("ui-supervisor")?.runtime).toMatchObject({ observedStatus: "stopped", generation: 2 });
    expect(app.store.getInteractiveInterface("ui-supervisor")?.runtime?.endpoint).toBeUndefined();
  } finally { app.store.close(); }
});

test("interactive interface supervisor records a stable blocked failure without a ready proof", async () => {
  const app = createApp({ dbPath: ":memory:", dispatchWork: false });
  try {
    app.store.createInteractiveInterface({ id: "ui-supervisor", name: "Supervisor", status: "published", desiredStatus: "running", metadata: {} });
    app.store.createInteractiveInterfaceRelease(release("release-failed"));
    const supervisor = new InteractiveInterfaceSupervisor({ store: app.store, root: ".", start: async () => { throw new FactoryError("INTERACTIVE_INTERFACE_HEALTH_FAILED", "health failed"); } });
    await supervisor.reconcile("ui-supervisor");
    expect(app.store.getInteractiveInterface("ui-supervisor")?.runtime).toMatchObject({ observedStatus: "blocked", runtimeError: "INTERACTIVE_INTERFACE_HEALTH_FAILED", generation: 1, releaseId: "release-failed" });
    expect(app.store.getInteractiveInterface("ui-supervisor")?.runtime?.endpoint).toBeUndefined();
    expect(app.store.getInteractiveInterface("ui-supervisor")?.runtime?.port).toBeUndefined();
    await supervisor.close();
  } finally { app.store.close(); }
});

test("interactive interface supervisor persists an explicit public endpoint separately from its loopback health endpoint", async () => {
  const app = createApp({ dbPath: ":memory:", dispatchWork: false });
  try {
    app.store.createInteractiveInterface({ id: "ui-public", name: "Public", status: "published", desiredStatus: "running", metadata: {} });
    app.store.createInteractiveInterfaceRelease(release("release-public", { publicEndpoint: "https://ui.example.test/interfaces/public" }, "ui-public"));
    const supervisor = new InteractiveInterfaceSupervisor({
      store: app.store, root: ".", start: async input => ({ ...instance(input.release.id, input.generation, 4300 + input.generation), publicEndpoint: String(input.release.manifest.publicEndpoint) }),
    });
    const runtime = await supervisor.start("ui-public");
    expect(runtime).toMatchObject({ observedStatus: "ready", endpoint: "http://127.0.0.1:4301", publicEndpoint: "https://ui.example.test/interfaces/public" });
    expect(app.store.getInteractiveInterface("ui-public")?.runtime).toMatchObject({ observedStatus: "ready", endpoint: "http://127.0.0.1:4301", publicEndpoint: "https://ui.example.test/interfaces/public" });
    await supervisor.stop("ui-public");
    expect(app.store.getInteractiveInterface("ui-public")?.runtime?.publicEndpoint).toBeUndefined();
    await supervisor.close();
  } finally { app.store.close(); }
});

test("interactive interface supervisor rejects an insecure non-loopback public endpoint", async () => {
  const app = createApp({ dbPath: ":memory:", dispatchWork: false });
  try {
    app.store.createInteractiveInterface({ id: "ui-public-invalid", name: "Public", status: "published", desiredStatus: "running", metadata: {} });
    app.store.createInteractiveInterfaceRelease(release("release-public-invalid", { publicEndpoint: "http://ui.example.test/interfaces/public" }, "ui-public-invalid"));
    const supervisor = new InteractiveInterfaceSupervisor({ store: app.store, root: ".", blob: { get: async () => new Uint8Array() } as any });
    await supervisor.reconcile("ui-public-invalid");
    expect(app.store.getInteractiveInterface("ui-public-invalid")?.runtime).toMatchObject({ observedStatus: "blocked", runtimeError: "INTERACTIVE_INTERFACE_MANIFEST_INVALID" });
    expect(app.store.getInteractiveInterface("ui-public-invalid")?.runtime?.publicEndpoint).toBeUndefined();
    await supervisor.close();
  } finally { app.store.close(); }
});
