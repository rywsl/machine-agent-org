import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MachineWebPlatform } from "../src/machine-web-platform";
import { startServer } from "../src/server";

test("static and browser requests do not wait for slow Machine gateway recovery", async () => {
  const root = mkdtempSync(join(tmpdir(), "mao-startup-gateway-"));
  const previousAttach = MachineWebPlatform.prototype.attach;
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  MachineWebPlatform.prototype.attach = async function (port: number) {
    await blocked;
    return previousAttach.call(this, port);
  };
  const app = startServer({
    storageRoot: root,
    dbPath: join(root, "state.db"),
    legacyPath: join(root, "legacy.db"),
    hostname: "127.0.0.1",
    port: 0,
    dispatchWork: false,
  });
  const requestBeforeGateway = (path: string) => fetch(new URL(path, app.server.url));
  try {
    const responses = await Promise.all([
      requestBeforeGateway("/"),
      requestBeforeGateway("/api/web/bootstrap?assetLimit=1"),
      fetch(new URL("/api/v1/browser/socket-ticket", app.server.url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      }),
    ]);
    expect(responses.map(response => response.status)).toEqual([200, 200, 200]);
  } finally {
    release();
    await app.shutdown();
    MachineWebPlatform.prototype.attach = previousAttach;
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
});
