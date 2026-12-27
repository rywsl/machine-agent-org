import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli";

async function capture(run: () => Promise<number>): Promise<{ code: number; output: string[]; errors: string[] }> {
  const output: string[] = [], errors: string[] = [];
  const log = console.log, error = console.error;
  console.log = (...values: unknown[]) => output.push(values.join(" "));
  console.error = (...values: unknown[]) => errors.push(values.join(" "));
  try { return { code: await run(), output, errors }; }
  finally { console.log = log; console.error = error; }
}

function openRoot() { return mkdtempSync(join(tmpdir(), "mao-mcp2cli-cli-")); }
function json(result: { output: string[] }) { return JSON.parse(result.output.at(-1)!); }

test("mcp2cli CLI keeps the durable ledger across commands", async () => {
  const root = openRoot();
  try {
    const common = ["mcp2cli", "begin", "--root", root];
    const begin = await capture(() => main([...common, "--request-id", "req-cli-1", "--source-id", "orders", "--machine-id", "machine-a", "--action-id", "orders.write", "--surface", "native", "--revision", "rev-1", "--input", '{"id":"A"}']));
    expect(begin.code).toBe(0);
    expect(json(begin)).toMatchObject({ request_id: "req-cli-1", state: "pending", machine_id: "machine-a" });
    const claim = await capture(() => main(["mcp2cli", "claim", "req-cli-1", "--root", root, "--owner", "operator-a", "--lease-seconds", "30"]));
    expect(claim.code).toBe(0);
    const lease = json(claim);
    expect(lease).toMatchObject({ requestId: "req-cli-1", owner: "operator-a", epoch: 1 });
    const returned = await capture(() => main(["mcp2cli", "return", lease.leaseId, "--root", root, "--owner", "operator-a", "--result", '{"ok":true}']));
    expect(returned.code).toBe(0);
    expect(json(returned)).toMatchObject({ requestId: "req-cli-1", state: "returned", result: { ok: true } });
    const get = await capture(() => main(["mcp2cli", "get", "req-cli-1", "--root", root]));
    expect(json(get)).toMatchObject({ request_id: "req-cli-1", state: "returned" });
    const events = await capture(() => main(["mcp2cli", "events", "req-cli-1", "--root", root]));
    expect(json(events).map((event: { kind: string }) => event.kind)).toEqual(["created", "claimed", "returned"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("mcp2cli CLI records unknown effects and reconciles them", async () => {
  const root = openRoot();
  try {
    const common = ["mcp2cli", "begin", "--root", root];
    await capture(() => main([...common, "--request-id", "req-cli-2", "--source-id", "app", "--action-id", "app.write", "--surface", "cli", "--revision", "rev-1", "--input", '{"id":"B"}']));
    const claim = await capture(() => main(["mcp2cli", "claim", "req-cli-2", "--root", root, "--owner", "operator-b"]));
    const lease = json(claim);
    expect((await capture(() => main(["mcp2cli", "unknown", lease.leaseId, "--root", root, "--owner", "operator-b", "--error-code", "APP_TIMEOUT"]))).code).toBe(0);
    const operation = json(await capture(() => main(["mcp2cli", "get", "req-cli-2", "--root", root])));
    expect(operation.state).toBe("unknown");
    const reconciled = await capture(() => main(["mcp2cli", "reconcile", "req-cli-2", "--root", root, "--reconciliation-id", "recon-2", "--reconciler-id", "foreman-1", "--state", "returned", "--result", '{"id":"B","ok":true}', "--evidence", JSON.stringify({ sourceId: "app", machineId: "app", actionId: "app.write", revision: "rev-1", inputDigest: operation.input_digest })]));
    expect(reconciled.code).toBe(0);
    expect(json(reconciled)).toMatchObject({ requestId: "req-cli-2", state: "returned", reconciled: true });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("mcp2cli CLI rejects malformed or conflicting arguments", async () => {
  const root = openRoot();
  try {
    const common = ["mcp2cli", "begin", "--root", root];
    expect((await capture(() => main([...common, "--request-id", "bad", "--source-id", "app", "--action-id", "app.write", "--surface", "cli", "--revision", "rev", "--input", "{}", "--unknown", "x"]))).code).toBe(2);
    expect((await capture(() => main([...common, "--request-id", "req-cli-3", "--source-id", "app", "--action-id", "app.write", "--surface", "cli", "--revision", "rev", "--input", "{}"]))).code).toBe(0);
    expect((await capture(() => main([...common, "--request-id", "req-cli-3", "--source-id", "app", "--action-id", "app.write", "--surface", "native", "--revision", "rev", "--input", "{}"]))).code).toBe(1);
    expect((await capture(() => main(["mcp2cli", "claim", "req-cli-3", "--root", root, "--owner", "operator", "--lease-seconds", "0"]))).code).toBe(1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
