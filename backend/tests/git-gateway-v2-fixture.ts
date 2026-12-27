import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { createGitGateway, loadRepository } from "../src/git-gateway";
import { GitRepository } from "../src/git-core/repository";
import { SHA1_FORMAT, type GitObjectFormat } from "../src/git-core/types";
import { digestBytes } from "../src/legacy/foundation";
import { CommandLedger } from "../src/management-command";
import { ResourceManager } from "../src/management-resources";
import { LocalBlobProvider, type SecretProvider } from "../src/providers";
import { AsyncProviderStateDatabase } from "../src/state-database";
import { BunSqliteStateProvider } from "../src/storage-bun-sql";

export async function gitGatewayFixture(format: GitObjectFormat = SHA1_FORMAT) {
  const root = await mkdtemp(join(tmpdir(), "mao-http-gateway-v2-"));
  const db = AsyncProviderStateDatabase.from(new BunSqliteStateProvider({ dsn: "sqlite://:memory:" }));
  const blob = new LocalBlobProvider(join(root, "cas"));
  const secret: SecretProvider = {
    kind: "local", status: () => ({ kind: "local", mode: "local", available: true }),
    put: async () => {}, delete: async () => false, has: async () => false, get: async () => undefined,
  };
  const ledger = new CommandLedger(db);
  const gateway = await createGitGateway(db, blob, secret, root, ledger, new ResourceManager(ledger, blob));
  const send = async (op: string, data: object = {}) => {
    const req = new Request("http://localhost/api/v1/git/" + op, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ repoId: "orders", requestId: randomUUID(), ...data }),
    });
    const response = await gateway.handle(req, true);
    if (!response?.ok) throw Error("Git management fixture failed for " + op);
    return await response.json() as { token: string; result: { tokenId: string } };
  };
  await send("repositories", { objectFormat: format.name });
  const grant = await send("tokens", { write: true });
  const headers = { authorization: "Bearer " + grant.token, "git-protocol": "version=2" };
  const calls: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/git/orders.git/")) return new Response(null, { status: 404 });
    const service = url.searchParams.get("service") ?? url.pathname.split("/").at(-1);
    let command: string | undefined;
    if (request.method === "POST" && service === "git-upload-pack") {
      const packet = Buffer.from(await request.clone().arrayBuffer());
      command = /^command=([a-z-]+)/.exec(packet.toString("utf8", 4, 36))?.[1];
    }
    calls.push([request.method, service, request.headers.get("git-protocol"), command].filter(Boolean).join(" "));
    return (await gateway.handle(request, false)) ?? new Response(null, { status: 404 });
  } });
  const url = new URL("/git/orders.git", server.url).href;
  const auth = { kind: "http-bearer", origin: new URL(url).origin, identityId: "fixture", credential: { kind: "bearer", secret: grant.token } } as const;
  const state = () => loadRepository(db, "orders");
  const source = await GitRepository.init(join(root, "source"), format);
  const append = async (name: string) => {
    const previous = await source.refs.read("refs/heads/main");
    const data = await source.objects.write({ kind: "blob", body: Buffer.from(name + "\n") });
    const tree = await source.objects.write({ kind: "tree", body: Buffer.concat([Buffer.from("100644 data.txt\0"), Buffer.from(data, "hex")]) });
    const id = await source.commit({ tree, author: "Fixture <test@example.invalid> 1700000000 +0000", message: name + "\n", parents: previous ? [previous] : [] });
    await source.refs.update("refs/heads/main", id, previous);
    return { id, data };
  };
  async function publish() {
    const bundle = await source.createBundle({ includeHead: true });
    const digest = digestBytes(bundle);
    await blob.put(bundle, digest);
    await gateway.publish(await state(), { bundleRef: "cas://" + digest, refs: Object.fromEntries(await source.refs.list()) },
      "git.receive", randomUUID(), "administrator", async () => {});
  }
  return {
    root, auth, headers, url, calls, append, publish, state, source,
    revoke: () => send("revoke", { tokenId: grant.result.tokenId }),
    async close() {
      await server.stop(true);
      await db.close();
      await rm(root, { recursive: true, force: true, maxRetries: 4 });
    },
  };
}
