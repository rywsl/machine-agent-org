import { expect, test } from "bun:test";
import { AsyncBusinessStore } from "../src/async-db";
import { SqliteStore } from "../src/db";
import { AsyncProviderStateDatabase } from "../src/state-database";
import { BunSqliteStateProvider } from "../src/storage-bun-sql";

test("sync artifact file grants reject invalid CAS identity and missing artifacts", () => {
  const store = new SqliteStore(":memory:", ":memory:");
  try {
    store.db.query("INSERT INTO artifacts(id,project_id,kind,ref,metadata,created_at) VALUES (?,?,?,?,?,?)")
      .run("artifact-1", "project-1", "file", "artifact://one", "{}", store.timestamp());
    expect(() => store.registerArtifactFiles("missing", [{ position: 0, digest: "sha256:" + "a".repeat(64), size: 1 }])).toThrow(/target does not exist/);
    expect(() => store.registerArtifactFiles("artifact-1", [{ position: -1, digest: "sha256:" + "a".repeat(64), size: 1 }])).toThrow(/position/);
    expect(() => store.registerArtifactFiles("artifact-1", [{ position: 0, digest: "sha256:bad", size: 1 }])).toThrow(/digest/);
    expect(() => store.registerArtifactFiles("artifact-1", [
      { position: 0, digest: "sha256:" + "a".repeat(64), size: 1 },
      { position: 0, digest: "sha256:" + "b".repeat(64), size: 2 },
    ])).toThrow(/duplicate/);
  } finally { store.close(); }
});

test("async artifact file grants reject invalid CAS identity and missing artifacts", async () => {
  const provider = new BunSqliteStateProvider({ dsn: "sqlite://:memory:" });
  const store = await AsyncBusinessStore.open(AsyncProviderStateDatabase.from(provider));
  try {
    const system = await store.createBusinessSystem({ name: "Grant test" });
    const project = await store.createProject({ businessSystemId: system.id, name: "Grant project" });
    const artifact = await store.createArtifact({ projectId: project.id, kind: "file", ref: "artifact://one", metadata: {} });
    await expect(store.registerArtifactFiles("missing", [{ position: 0, digest: "sha256:" + "a".repeat(64), size: 1 }])).rejects.toThrow(/target does not exist/);
    await expect(store.registerArtifactFiles(artifact.id, [{ position: 0, digest: "sha256:bad", size: 1 }])).rejects.toThrow(/digest/);
    await expect(store.registerArtifactFiles(artifact.id, [
      { position: 0, digest: "sha256:" + "a".repeat(64), size: 1 },
      { position: 0, digest: "sha256:" + "b".repeat(64), size: 2 },
    ])).rejects.toThrow(/duplicate/);
  } finally { await store.close(); }
});
