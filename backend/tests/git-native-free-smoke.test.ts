import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startAsyncServer } from "../src/async-server";
import { createGitGateway } from "../src/git-gateway";
import { GitProjection } from "../src/git-projection";
import { CommandLedger } from "../src/management-command";
import { ResourceManager } from "../src/management-resources";
import { LocalBlobProvider, type SecretProvider } from "../src/providers";
import { startServer } from "../src/server";
import { SourceFetcher } from "../src/source-fetcher";
import { AsyncProviderStateDatabase } from "../src/state-database";
import { BunSqliteStateProvider } from "../src/storage-bun-sql";

test("control planes serve healthz and readyz over loopback", { timeout: 30_000 }, async () => {
  const previous = process.env.MAO_STATE_ROOT;
  const root = await mkdtemp(join(tmpdir(), "mao-git-startup-"));
  try {
    for (const asynchronous of [false, true]) {
      const state = join(root, asynchronous ? "async" : "full");
      // The synchronous cluster node reads this setting directly from process.env.
      process.env.MAO_STATE_ROOT = state;
      const database = join(state, "factory.db");
      const listen = { port: 0, hostname: "127.0.0.1", desktopAutoStart: false };
      const app = asynchronous
        ? await startAsyncServer({ ...listen, root: state, dispatchers: {}, env: {
          MAO_STORAGE_MODE: "local", MAO_SQLITE_DSN: "sqlite://" + database, FACTORY_ROOT: state,
        } })
        : startServer({ ...listen, storageRoot: state, dbPath: database, legacyPath: database, dispatchWork: false });
      try {
        for (const endpoint of ["/healthz", "/readyz"]) {
          const response = await fetch(new URL(endpoint, app.server.url), { signal: AbortSignal.timeout(10_000) });
          expect(response.status).toBe(200);
          expect(await response.json()).toMatchObject(asynchronous && endpoint === "/readyz" ? { ready: true } : { ok: true });
        }
      } finally {
        await app.shutdown();
      }
    }
  } finally {
    if (previous === undefined) delete process.env.MAO_STATE_ROOT;
    else process.env.MAO_STATE_ROOT = previous;
    await rm(root, { recursive: true, force: true, maxRetries: 4 });
  }
});

test("SourceFetcher checks out GitHub and GitLab PAT sources through Smart HTTP", { timeout: 30_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "mao-git-pat-"));
  const db = AsyncProviderStateDatabase.from(new BunSqliteStateProvider({ dsn: "sqlite://:memory:" }));
  try {
    const blob = new LocalBlobProvider(join(root, "cas"));
    const values = new Map<string, string>();
    const secret: SecretProvider = {
      kind: "local", status: () => ({ kind: "local", mode: "local", available: true }),
      put: async (key, value) => { values.set(key, value); }, delete: async key => values.delete(key),
      has: async key => values.has(key), get: async key => values.get(key),
    };
    const ledger = new CommandLedger(db);
    const gateway = await createGitGateway(db, blob, secret, root, ledger, new ResourceManager(ledger, blob));
    await GitProjection.with(blob, { bundleRef: null, refs: {} }, async projection => {
      const repo = projection.repository;
      const file = await repo.objects.write({ kind: "blob", body: Buffer.from("private source\n") });
      const tree = await repo.objects.write({ kind: "tree", body: Buffer.concat([Buffer.from("100644 file.txt\0"), Buffer.from(file, "hex")]) });
      const revision = await repo.commit({ tree, author: "Fixture <fixture@example.invalid> 946684800 +0000", message: "Source" });
      await repo.refs.update("refs/heads/main", revision, null);
      for (const [provider, host, account] of [
        ["github", "github.com", "alice"],
        ["gitlab", "gitlab.com", ""],
        ["gitlab", "gitlab.corp.example", ""],
      ]) {
        const token = "fixture-token-" + host;
        const identity = await gateway.identities.create("register-" + host, { provider, host, account, token });
        const expected = "Basic " + Buffer.from((account || "oauth2") + ":" + token).toString("base64");
        const remote = "https://" + host + "/team/private.git";
        const calls: string[] = [];
        const fixture = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
          const url = new URL(request.url);
          calls.push(request.method + " " + url.pathname + url.search);
          if (request.headers.get("authorization") !== expected) return new Response(null, { status: 401 });
          const advertise = request.method === "GET";
          const body = advertise ? undefined : new Uint8Array(await request.arrayBuffer());
          return new Response(new Uint8Array(await projection.service("git-upload-pack", advertise, body)), {
            headers: { "content-type": "application/x-git-upload-pack-" + (advertise ? "advertisement" : "result") },
          });
        } });
        try {
          const source = new SourceFetcher({
            cacheRoot: join(root, "cache"),
            authResolver: (url, id) => gateway.sourceAuthMaterials(url, id),
            identitySuccess: (url, id) => gateway.recordSourceCredential(url, id),
            // Keep credential resolution and the Git transport intact. Only route the wire to loopback.
            fetcher: async (input, init) => {
              const url = new URL(String(input));
              if (url.origin !== "https://" + host) throw new Error("unexpected source origin");
              return fetch(new URL(url.pathname + url.search, fixture.url), init);
            },
          });
          const result = await source.fetch(remote);
          expect(result).toMatchObject({ tool: "git", revision });
          expect(await Bun.file(join(result.checkout, "file.txt")).text()).toBe("private source\n");
          expect(await Bun.file(join(result.checkout, ".mao-source.json")).text()).not.toContain(token);
          expect(await source.fetch(remote)).toEqual(result);
          expect(calls).toEqual(["GET /team/private.git/info/refs?service=git-upload-pack", "POST /team/private.git/git-upload-pack"]);
          const recorded = (await gateway.identities.list()).find(item => item.id === identity.result.identityId);
          expect(recorded?.lastUsedAt).toBeDefined();
        } finally {
          await fixture.stop(true);
        }
      }
    });
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true, maxRetries: 4 });
  }
});
