import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli";

test("cluster reconcile CLI posts the signed payload to the reconcile endpoint", async () => {
  const root = mkdtempSync(join(tmpdir(), "mao-cluster-cli-"));
  const payloadPath = join(root, "reconcile.json");
  const payload = { projectionId: "projection-1", requestId: "request-1", state: "failed" };
  writeFileSync(payloadPath, JSON.stringify(payload));
  const originalFetch = globalThis.fetch;
  const originalLog = console.log;
  let request: Request | undefined;
  const output: string[] = [];
  try {
    globalThis.fetch = async (input, init) => {
      request = new Request(input, init);
      return Response.json({ reconciled: true }, { status: 200 });
    };
    console.log = value => output.push(String(value));
    expect(await main(["cluster", "reconcile", "https://mao.example/api/v1/capabilities/reconcile", "--payload", payloadPath, "--auth-token", "secret-token"])).toBe(0);
    expect(request?.method).toBe("POST");
    expect(request?.url).toBe("https://mao.example/api/v1/capabilities/reconcile");
    expect(request?.headers.get("authorization")).toBe("Bearer secret-token");
    expect(await request?.json()).toEqual(payload);
    expect(JSON.parse(output[0]!)).toEqual({ reconciled: true });
  } finally {
    globalThis.fetch = originalFetch;
    console.log = originalLog;
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

