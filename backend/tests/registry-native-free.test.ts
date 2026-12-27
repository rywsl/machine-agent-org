import { expect, test } from "bun:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initializeConstitutionAuthority, readConstitutionAuthority } from "../src/constitution-authority";
import { GitRepository } from "../src/git-core/repository";
import { sshString, sshU32 } from "../src/git-core/ssh/wire";
import { SHA1_FORMAT, SHA256_FORMAT, type GitObjectFormat } from "../src/git-core/types";
import { AsyncRegistrySnapshots } from "../src/legacy/async-registry-snapshots";
import { ChangeSetStore } from "../src/legacy/changesets";
import { Context } from "../src/legacy/context";
import { CounterIds, FakeClock } from "../src/legacy/foundation";
import { EpochStore } from "../src/legacy/registry-epochs";
import { readRegistryTree } from "../src/legacy/snapshot";
import { LocalBlobProvider } from "../src/providers";
import { AsyncProviderStateDatabase } from "../src/state-database";
import { BunSqliteStateProvider } from "../src/storage-bun-sql";

const fixture = join(import.meta.dir, "../../tests/fixtures/registry-m2");
const author = "Registry Test <registry@example.invalid> 1770000000 +0000";
const by = "human:acceptance";
const options = { timeout: 90_000 };

async function fixtureTree(repo: GitRepository, edits: Record<string, string> = {}, prefix = ""): Promise<string> {
  const entries: Buffer[] = [];
  const names = readdirSync(join(fixture, prefix), { withFileTypes: true });
  const order = (entry: { name: string; isDirectory(): boolean }) => Buffer.from(entry.name + (entry.isDirectory() ? "/" : ""));
  for (const entry of names.sort((a, b) => Buffer.compare(order(a), order(b)))) {
    const path = prefix + entry.name;
    const directory = entry.isDirectory();
    const oid = directory ? await fixtureTree(repo, edits, path + "/")
      : await repo.objects.write({ kind: "blob", body: edits[path] === undefined ? readFileSync(join(fixture, path)) : Buffer.from(edits[path]) });
    entries.push(Buffer.from((directory ? "40000 " : "100644 ") + entry.name + "\0"), Buffer.from(oid, "hex"));
  }
  return repo.objects.write({ kind: "tree", body: Buffer.concat(entries) });
}

async function registryWorld(root: string, context: Context, format: GitObjectFormat) {
  const registry = join(root, "registry");
  const repo = await GitRepository.init(join(registry, ".git"), format);
  const base = await repo.commit({ tree: await fixtureTree(repo), author, message: "Registry baseline\n" });
  await repo.refs.update("refs/heads/main", base, null);
  const configure = (keys?: string[], algorithms?: string[]) => writeFileSync(join(root, "factory.json"), JSON.stringify({
    governance: { registry: "registry", git_signature_public_keys: keys, git_signature_algorithms: algorithms },
  }));
  configure();
  const epochs = await EpochStore.open(context);
  return { root, registry, context, repo, base, configure, epochs };
}

async function withoutGit(format: GitObjectFormat, work: (world: Awaited<ReturnType<typeof registryWorld>>) => Promise<void>) {
  const previous = new Map(["PATH", "Path", "MAO_CONSTITUTION_AUTHORITY_DIR", "MAO_CONSTITUTION_AUTHORITY_MIN_VERSION"]
    .map(name => [name, process.env[name]] as const));
  const root = mkdtempSync(join(tmpdir(), "mao-registry-test-"));
  const context = Context.open(root, { clock: new FakeClock(), ids: new CounterIds() });
  try {
    for (const name of previous.keys()) {
      if (name.toUpperCase() === "PATH") process.env[name] = "";
      else delete process.env[name];
    }
    await work(await registryWorld(root, context, format));
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    context.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
}

test("freezes concurrent SHA-1 and SHA-256 Registry commits and restores their CAS bytes without Git", options, async () => {
  const tree = await readRegistryTree(fixture);
  for (const format of [SHA1_FORMAT, SHA256_FORMAT]) await withoutGit(format, async ({ root, registry, repo, base }) => {
    const db = AsyncProviderStateDatabase.from(new BunSqliteStateProvider({ dsn: "sqlite://:memory:" }));
    try {
      const snapshots = new AsyncRegistrySnapshots(db, new LocalBlobProvider(join(root, "cas")));
      await snapshots.init();
      mkdirSync(join(registry, "stations"));
      writeFileSync(join(registry, "stations", "upper.yaml"), "uncommitted: [");
      const captured = await Promise.all([snapshots.capture(registry, base), snapshots.capture(repo.root, base)]);
      expect(captured.map(snapshot => snapshot.epoch)).toEqual([base, base]);
      expect(await db.query("SELECT epoch,tree_digest FROM registry_snapshots").all()).toEqual([{ epoch: base, tree_digest: tree.digest }]);
      expect(await db.query("SELECT epoch FROM async_registry_files").all()).toEqual([{ epoch: base }]);
      expect((await snapshots.readFrozen(base))?.spec("Station:upper@1").limits.timeout).toBe("60s");
      for (const bad of ["", "a".repeat(format.name === "sha1" ? 64 : 40)]) {
        await expect(snapshots.capture(registry, bad)).rejects.toMatchObject({ code: "EPOCH_CORRUPT" });
      }
      await expect(snapshots.capture(registry, "a".repeat(format.oidHexLength))).rejects.toMatchObject({ code: "EPOCH_NOT_FOUND" });
      const blob = await repo.objects.write({ kind: "blob", body: Buffer.from("../outside") });
      const badTree = await repo.objects.write({ kind: "tree", body: Buffer.concat([Buffer.from("120000 link\0"), Buffer.from(blob, "hex")]) });
      const unsafe = await repo.commit({ tree: badTree, author, message: "link" });
      await expect(snapshots.capture(registry, unsafe)).rejects.toMatchObject({ code: "EPOCH_CORRUPT" });
      expect(await snapshots.has(unsafe)).toBe(false);
      rmSync(registry, { recursive: true, force: true, maxRetries: 5 });
      const stage = await snapshots.withSnapshot(base, async snapshot => {
        expect((await readRegistryTree(snapshot.root)).digest).toBe(tree.digest);
        return snapshot.root;
      });
      expect(existsSync(stage)).toBe(false);
      await db.query("UPDATE async_registry_files SET files=? WHERE epoch=?").run("{}", base);
      await expect(snapshots.readFrozen(base)).rejects.toMatchObject({ code: "EPOCH_CORRUPT" });
      await expect(snapshots.withSnapshot(base, async () => true)).rejects.toMatchObject({ code: "EPOCH_CORRUPT" });
    } finally { await db.close(); }
  });
});

test("pins protected async snapshots to the source commit and rejects a corrupted digest mapping", options, async () => {
  await withoutGit(SHA256_FORMAT, async ({ root, registry, base }) => {
    const db = AsyncProviderStateDatabase.from(new BunSqliteStateProvider({ dsn: "sqlite://:memory:" }));
    try {
      const snapshots = new AsyncRegistrySnapshots(db, new LocalBlobProvider(join(root, "cas")));
      await snapshots.init();
      const directory = join(root, "authority");
      initializeConstitutionAuthority(directory, generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }));
      const authority = readConstitutionAuthority(directory);
      const protectedSnapshot = await snapshots.capture(registry, base, authority);
      expect(protectedSnapshot.epoch).not.toBe(base);
      expect(await db.query("SELECT source_oid,epoch FROM async_registry_sources").all()).toEqual([{ source_oid: base, epoch: protectedSnapshot.epoch }]);
      await db.query("UPDATE async_registry_sources SET payload_digest='wrong'").run();
      await expect(snapshots.capture(registry, base, authority)).rejects.toMatchObject({ code: "EPOCH_MISMATCH" });
    } finally { await db.close(); }
  });
});

test("repairs symbolic epoch refs atomically and preserves their branch when a ref lock conflicts", options, async () => {
  await withoutGit(SHA256_FORMAT, async ({ repo, base, epochs }) => {
    expect(await epochs.init(base.slice(0, 12), by)).toBe(base);
    const refs = join(repo.root, "refs", "factory");
    const other = await repo.commit({ tree: (await repo.readCommit(base)).tree, parents: [base], author, message: "new HEAD" });
    await repo.refs.update("refs/heads/main", other, base);
    for (const name of ["active", "candidate"]) writeFileSync(join(refs, name), "ref: refs/heads/main\n");
    writeFileSync(join(refs, "candidate.lock"), "held");
    await expect(epochs.syncRefs()).rejects.toMatchObject({ code: "GIT_REF_LOCKED" });
    expect(await repo.refs.readDirect("refs/factory/active")).toBe("ref: refs/heads/main");
    expect(await repo.refs.readDirect("refs/factory/candidate")).toBe("ref: refs/heads/main");
    expect(existsSync(join(refs, "active.lock"))).toBe(false);
    rmSync(join(refs, "candidate.lock"));
    await epochs.syncRefs();
    expect(await repo.refs.readDirect("refs/factory/active")).toBe(base);
    expect(await repo.refs.readDirect("refs/factory/candidate")).toBeNull();
    expect(await repo.refs.readDirect("refs/heads/main")).toBe(other);
  });
});

test("writes SHA-256 ChangeSet commits and rolls back Registry pointers without Git", options, async () => {
  await withoutGit(SHA256_FORMAT, async ({ context, repo, base, epochs }) => {
    await epochs.init(base, by);
    const path = "stations/upper.yaml";
    const tree = await fixtureTree(repo, { [path]: readFileSync(join(fixture, path), "utf8").replace("60s", "30s") });
    const source = await repo.commit({ tree, parents: [base], author, message: "shorter timeout" });
    const changes = new ChangeSetStore(context, epochs);
    const document = (base_epoch: string) => ({
      apiVersion: "mao/v1", kind: "ChangeSet", metadata: { name: "candidate", proposer: "test" },
      spec: { base_epoch, intent: "shorter timeout", changes: [{ op: "upsert", kind: "Station", name: "upper" }] },
    });
    await expect(changes.propose(document(base.slice(0, 40)), source, { by })).rejects.toMatchObject({ code: "CHANGESET_STALE" });
    const proposed = await changes.propose(document(base), source, { by });
    expect(proposed.commit).toMatch(/^[a-f0-9]{64}$/);
    expect(await repo.refs.read("refs/changesets/" + proposed.id)).toBe(proposed.commit);
    const commit = await repo.readCommit(proposed.commit);
    expect(commit).toMatchObject({ tree, parents: [base], author: commit.committer });
    expect(commit.headers.map(([name]) => name)).toEqual(["tree", "parent", "author", "committer"]);
    expect((await epochs.materialize(proposed.commit)).spec("Station:upper@1").limits.timeout).toBe("30s");
    expect(epochs.updateRolloutPointers(base, proposed.commit, "stage")).toBe(true);
    await epochs.syncRefs();
    expect(epochs.updateRolloutPointers(base, proposed.commit, "promote")).toBe(true);
    await epochs.syncRefs();
    expect(await repo.refs.read("refs/factory/active")).toBe(proposed.commit);
    expect(await repo.refs.read("refs/factory/candidate")).toBeNull();
    expect(await epochs.rollback(undefined, by)).toBe(base);
    expect(await repo.refs.read("refs/factory/previous")).toBe(proposed.commit);
    expect(await repo.refs.read("refs/factory/active")).toBe(base);
  });
});

function signedCommit(body: Buffer, header: string) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const der = publicKey.export({ type: "spki", format: "der" });
  const keyBlob = Buffer.concat([sshString("ssh-ed25519"), sshString(der.subarray(-32))]);
  const digest = createHash("sha256").update(body).digest();
  const fields = [sshString("git"), sshString(""), sshString("sha256")];
  const signature = sign(null, Buffer.concat([Buffer.from("SSHSIG"), ...fields, sshString(digest)]), privateKey);
  const blob = Buffer.concat([sshString("ssh-ed25519"), sshString(signature)]);
  const wire = Buffer.concat([Buffer.from("SSHSIG"), sshU32(1), sshString(keyBlob), ...fields, sshString(blob)]);
  const armor = "-----BEGIN SSH SIGNATURE-----\n " + wire.toString("base64") + "\n -----END SSH SIGNATURE-----";
  const signed = Buffer.from(body.toString().replace("\n\n", "\n" + header + " " + armor + "\n\n"));
  return { signed, publicKey: publicKey.export({ type: "spki", format: "pem" }), keyFingerprint: createHash("sha256").update(der).digest("hex") };
}

test("adopts only a verified Registry commit and records host trust evidence without signature material", options, async () => {
  for (const format of [SHA1_FORMAT, SHA256_FORMAT]) await withoutGit(format, async ({ root, repo, base, context, epochs, configure }) => {
    await epochs.init(base, by);
    const path = "constitution/invariants.mrl";
    const tree = await fixtureTree(repo, { [path]: readFileSync(join(fixture, path), "utf8") + "\n// audited update\n" });
    const unsigned = await repo.commit({ tree, parents: [base], author, message: "approved\n" });
    const body = (await repo.readCommit(unsigned)).body;
    const signer = signedCommit(body, format.name === "sha256" ? "gpgsig-sha256" : "gpgsig");
    const signed = await repo.objects.write({ kind: "commit", body: signer.signed });
    const tampered = await repo.objects.write({ kind: "commit", body: Buffer.from(signer.signed.toString().replace("approved", "different")) });
    const forged = await repo.objects.write({ kind: "commit", body: Buffer.from(body.toString().replace("\n\n", "\ngpgsig forged\n\n")) });
    const merge = await repo.commit({ tree, parents: [base, unsigned], author, message: "merge" });
    const reject = (commit: string, reason: string) => expect(epochs.adopt(commit, by)).rejects.toMatchObject({ code: "EPOCH_ADOPT_INVALID", detail: { reason } });
    await reject(merge, "parent");
    await reject(unsigned, "unsigned");
    await reject(forged, "invalid");
    await expect(epochs.adopt(signed, by)).rejects.toMatchObject({
      code: "EPOCH_ADOPT_INVALID", detail: { reason: "unsupported", code: "GIT_SIGNATURE_UNSUPPORTED" },
    });
    configure([generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" })]);
    await reject(signed, "invalid");
    configure([signer.publicKey], ["rsa-sha2-512"]);
    await reject(signed, "unsupported");
    configure([signer.publicKey], ["ssh-ed25519"]);
    await reject(tampered, "invalid");
    expect(epochs.current()).toBe(base);
    expect(epochs.list().map(epoch => epoch.commit)).toEqual([base]);
    expect(await epochs.adopt(signed, by)).toBe(signed);
    expect(epochs.pointers()).toEqual({ active: signed, candidate: null, previous: base });
    const rows = context.db.query<{ data: string }>("SELECT data FROM events WHERE kind='epoch.signature' ORDER BY seq").all();
    expect(rows.map(row => JSON.parse(row.data).signature.status)).toEqual(["unsigned", "invalid", "unsupported", "invalid", "unsupported", "invalid", "valid"]);
    expect(JSON.parse(rows.at(-1)!.data)).toEqual({ commit: signed, by,
      signature: { status: "valid", format: "sshsig", algorithm: "ssh-ed25519", keyFingerprint: signer.keyFingerprint } });
    expect(JSON.stringify(rows)).not.toContain("-----BEGIN");
    expect(JSON.stringify(rows)).not.toContain("approved");
    const authority = join(root, "authority");
    initializeConstitutionAuthority(authority, signer.publicKey);
    process.env.MAO_CONSTITUTION_AUTHORITY_DIR = authority;
    await expect(epochs.adopt(signed, by)).rejects.toMatchObject({ code: "CONSTITUTION_HOST_SIGNATURE_REQUIRED" });
  });
});
