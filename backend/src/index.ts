export * from "./models";
export * from "./db";
export * from "./async-db";
export * from "./async-server";
export * from "./runtime-revisions";
export * from "./platform-contract";
export * from "./event-bus";
export * from "./server";
export * from "./harness";
export * from "./harness-interfaces";
export * from "./acp";
export * from "./foreman";
export * from "./operator";
export * from "./storage";
export * from "./crossdesk-dev-release";
export { CrossDeskRelease } from "./crossdesk-release";
export { openCrossDeskWindowCapture } from "./crossdesk-local";
export { crossDeskMcu } from "./crossdesk-mcu";
// The Bun control plane exposes the MRL boundary so business projections and
// Foreman adapters can validate predicates without importing the Python tree.
export * from "../mrl";
export * from "../runtime/kiri";
import { ProviderError } from "./provider-errors";
import { resolveStorageProviderConfig } from "./providers";

export function controlPlaneMode(env: NodeJS.ProcessEnv = process.env): "full" | "async" {
  const storage = resolveStorageProviderConfig(env);
  if (storage.mode === "production" && storage.state !== "sqlite" && env.MAO_ASYNC_SQL !== "1") {
    throw new ProviderError(
      "PROVIDER_CONFIG_INVALID",
      "production PostgreSQL/MySQL state requires MAO_ASYNC_SQL=1",
      { state: storage.state, required: "MAO_ASYNC_SQL=1" },
    );
  }
  return env.MAO_ASYNC_SQL === "1" ? "async" : "full";
}

import { startServer } from "./server";
import { startAsyncServer } from "./async-server";

if (import.meta.main) {
  // MAO_ASYNC_SQL selects the Promise-only control plane and its built-in
  // Foreman, Operator and Registry workers.
  const { resolve } = await import("node:path");
  const { prepareLocalCrossDeskRelease } = await import("./crossdesk-dev-release");
  const storageRoot = resolve(process.env.FACTORY_ROOT ?? ".factory");
  const options = { crossdeskRelease: () => prepareLocalCrossDeskRelease(storageRoot) };
  const app = controlPlaneMode() === "async" ? await startAsyncServer(options) : startServer(options);
  console.log(`backend listening on ${app.server.url}`);
}

export * from "./cluster-node-registry";
export * from "./cluster-node";
export * from "./cluster-node-http";
export * from "./interactive-interface-bridge";
