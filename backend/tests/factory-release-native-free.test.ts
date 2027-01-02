import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { verifyBackup } from "../src/backup";
import { initializeConstitutionAuthority } from "../src/constitution-authority";
import { checkBunReleaseArtifacts, prepareSourceRelease, registeredCandidate, validateSourceRelease, type SourceReleaseRegistration } from "../src/factory-release-builder";
import { FactoryReleases, releaseManifest } from "../src/factory-releases";
import { FactorySourceCandidates } from "../src/factory-source-candidates";
import { GitRepository } from "../src/git-core/repository";
import { SHA1_FORMAT, SHA256_FORMAT, type GitObjectFormat } from "../src/git-core/types";
import { Context } from "../src/legacy/context";
import { digestBytes, FakeClock } from "../src/legacy/foundation";
import { ManagedDatabase } from "../src/sqlite";

const entry = (mode: string, name: string, oid: string) => Buffer.concat([Buffer.from(mode + " " + name + "\0"), Buffer.from(oid, "hex")]);
const author = "Fixture <fixture@example.invalid> 946684800 +0000";
const file = "src/main.ts";

async function fixture(root: string, format: GitObjectFormat, submodule = false) {
  const directory = (name: string) => {
    const path = join(root, name);
    mkdirSync(path);
    return path;
  };
  const repository = directory("source");
  const source = await GitRepository.init(join(repository, ".git"), format);
  const original = await source.objects.write({ kind: "blob", body: Buffer.from("original\n") });
  const src = await source.objects.write({ kind: "tree", body: Buffer.concat([
    entry("100755", "main.ts", original), entry("100644", "obsolete.ts", original),
  ]) });
  const tree = await source.objects.write({ kind: "tree", body: Buffer.concat([
    entry("100644", "src.txt", original), entry("40000", "src", src),
    ...(submodule ? [entry("160000", "vendor", "a".repeat(format.oidHexLength))] : []),
    entry("100644", "z.txt", original),
  ]) });
  const initial = await source.commit({ tree, author, message: "Original source" });
  const sourceRef = "refs/heads/main";
  writeFileSync(join(source.root, "packed-refs"), initial + " " + sourceRef + "\n");
  const reg: SourceReleaseRegistration = {
    repository, sourceRef, initial, resource: "factory", candidateRepository: directory("candidates"),
    candidatePaths: ["src"], candidateNonDataPaths: ["src"], approvals: directory("approvals"),
    inventory: directory("inventory"), slots: directory("slots"), factoryRoot: directory("factory"),
    checkpoints: directory("checkpoints"), authority: join(root, "authority"),
    image: "sha256:" + "a".repeat(64), podman: join(root, "podman"),
    revisionProbe: "http://localhost/healthz", readinessProbe: "http://localhost/readyz",
    businessProbe: "http://localhost/status", businessField: "system", businessValue: "fixture",
  };
  return { source, reg, base: initial };
}

async function verifyCandidate(format: GitObjectFormat) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mao-source-candidate-")));
  const db = new ManagedDatabase(":memory:");
  try {
    const { source, reg, base } = await fixture(root, format, true);
    const candidates = new FactorySourceCandidates(db, reg, () => base);
    await candidates.begin("owner", "changes", base);
    const local = new GitRepository(reg.candidateRepository!);
    expect(local.format().name).toBe(format.name);
    const ref = "refs/candidates/changes";
    const receipt = () => db.query("SELECT revision,request FROM release_source_workspaces WHERE id='changes'").get();
    const { digest } = await candidates.read("owner", "changes", file);
    const edit = { path: file, expected: digest, content: "changed\n" };
    const publish = () => candidates.commit("owner", "changes", base, "Repair", [edit,
      { path: "src/sub/new.ts", expected: null, content: "new\n" },
      { path: "src/obsolete.ts", expected: digest, content: null },
    ]);
    for (const path of ["src/.git/config", "src/.env", "src/secrets.pem", "src/../other", "src/con"]) {
      await expect(candidates.read("owner", "changes", path)).rejects.toThrow("candidate-path-forbidden");
    }
    for (const [change, error] of [
      [{ ...edit, expected: null }, "candidate-file-changed"],
      [{ ...edit, content: "access_token=fixture-credential" }, "candidate-content-forbidden"],
      [{ ...edit, path: "src/main.ts/new", expected: null }, "candidate-edit-conflict"],
      [{ ...edit, path: "src/MAIN.ts", expected: null }, "candidate-edit-conflict"],
    ] as const) {
      await expect(candidates.commit("owner", "changes", base, "Repair", [change])).rejects.toThrow(error);
    }
    await local.refs.update(ref, base, null);
    await expect(publish()).rejects.toThrow("candidate-workspace-conflict");
    expect(await local.refs.read(ref)).toBe(base);
    await local.refs.delete(ref, base);
    db.exec("CREATE TRIGGER fail_receipt BEFORE UPDATE ON release_source_workspaces BEGIN SELECT RAISE(ABORT, 'receipt failed'); END");
    await expect(publish()).rejects.toThrow("receipt failed");
    expect(await local.refs.read(ref)).toBeNull();
    expect(receipt()).toEqual({ revision: null, request: null });
    db.exec("DROP TRIGGER fail_receipt");
    const committed = await publish();
    expect(committed.revision).toHaveLength(format.oidHexLength);
    expect(await local.refs.read(ref)).toBe(committed.revision);
    const commit = await local.readCommit(committed.revision);
    expect(commit.parents).toEqual([base]);
    expect((await local.readTree(commit.tree)).map(item => item.name)).toEqual(["src.txt", "src", "vendor", "z.txt"]);
    const files = await local.files(committed.revision);
    expect(files.get("vendor")).toMatchObject({ mode: "160000", oid: "a".repeat(format.oidHexLength) });
    expect(files.get(file)?.mode).toBe("100755");
    expect(files.get("src/sub/new.ts")?.mode).toBe("100644");
    expect(files.has("src/obsolete.ts")).toBe(false);
    expect(await source.resolve("HEAD")).toBe(base);
    expect(existsSync(join(local.root, "index"))).toBe(false);
    // Reproduce the crash window after the ref CAS but before the receipt.
    db.exec("UPDATE release_source_workspaces SET revision=NULL,request=NULL");
    expect(await publish()).toEqual(committed);
    expect(receipt()?.revision).toBe(committed.revision);
    expect(await publish()).toEqual(committed);
    await local.refs.update(ref, base, committed.revision);
    await expect(publish()).rejects.toThrow("candidate-workspace-conflict");
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 4 });
  }
}

test("candidate sha1 preserves modes and gitlinks, guards edits and reconciles its receipt", { timeout: 90_000 }, () => verifyCandidate(SHA1_FORMAT));
test("candidate sha256 preserves modes and gitlinks, guards edits and reconciles its receipt", { timeout: 90_000 }, () => verifyCandidate(SHA256_FORMAT));

const requiredArtifacts = [
  "backend/src/index.ts", "backend/src/cli.ts", "backend/src/legacy/factoryctl.ts",
  "backend/src/browser-host.mjs", "backend/src/operator-machine-client.mjs", "backend/src/prompt-resources.ts",
  "deploy/mao-foreman.Containerfile", "spec/mrl/constitution/invariants.mrl", "tools/prompt-index.ts",
  "node_modules/rebrowser-puppeteer-core/package.json", "frontend/dist/index.html", "package.json", "bun.lock",
  "shared/locales.ts", "shared/api-messages.ts", "prompts/manifest.yaml",
  "skills/mao-factory/SKILL.md", "skills/mao-foreman/SKILL.md", "skills/mao-operator/SKILL.md",
  ...["native-release.ts", "container-launchers.mjs", "zcode-bun.mjs", "deepseek-bun.mjs", "deepseek-ptc.mjs", "deepseek-ptc-types.mjs"]
    .map(name => "deploy/harness/" + name),
];

test("source release builds a packed ref and candidate, checks the sealed slot and rehearses rollback", { timeout: 90_000 }, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mao-release-")));
  const db = new ManagedDatabase(":memory:");
  const clock = new FakeClock();
  try {
    const { source, reg, base } = await fixture(root, SHA256_FORMAT);
    Context.open(reg.factoryRoot).close();
    initializeConstitutionAuthority(reg.authority, generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" },
    }).publicKey);
    expect(validateSourceRelease(reg)).toBe(reg);
    const obsolete = { ...reg, git: join(root, "git") };
    expect(() => validateSourceRelease(obsolete)).toThrow("source-release-registration-invalid");
    expect(() => validateSourceRelease({ ...reg, sourceRef: "refs/heads/../../HEAD" })).toThrow("source-release-registration-invalid");
    for (const helper of ["git", "Git.EXE", "git-lfs", "git-credential-manager.exe", "ssh", "ssh-keygen"]) {
      expect(() => validateSourceRelease({ ...reg, podman: join(root, helper) })).toThrow("source-release-registration-invalid");
      expect(() => checkBunReleaseArtifacts([{ path: "deploy/bin/" + helper }])).toThrow("source-release-native-helper");
    }
    expect(await registeredCandidate(reg)).toBe(base);
    const archives: Buffer[] = [];
    // Only the isolated Podman commands are simulated. The production builder owns the
    // source export, staging, backup, restore rehearsal and inventory publication.
    const container = async (executable: string, args: string[], cwd: string) => {
      expect(executable).toBe(reg.podman);
      expect(cwd).toBe(reg.repository);
      if (args[0] === "info") return "true";
      expect(args[0]).toBe("run");
      expect(args).toContain("--network=none");
      const mounts = args.filter(arg => arg.startsWith("type=bind,source=")).map(arg => arg.slice("type=bind,source=".length).split(",destination=")[0]);
      const bytes = readFileSync(mounts[0]);
      archives.push(bytes);
      const files = await new Bun.Archive(bytes).files();
      const content = await files.get(file)!.text();
      for (const name of requiredArtifacts) {
        const path = join(mounts[1], name);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, content);
      }
      return "";
    };
    const first = await prepareSourceRelease(reg, base, 0, clock, undefined, container);
    expect(await verifyBackup(first.checkpoint)).toEqual({ ok: true, problems: [] });
    expect(archives[0]).toEqual(await source.archive(base));
    expect(readFileSync(join(first.directory, "backend/src/index.ts"), "utf8")).toBe("original\n");
    const releases = new FactoryReleases(db, reg, clock);
    const candidates = new FactorySourceCandidates(db, reg, () => releases.state().active);
    await candidates.begin("owner", "repair", base);
    const { digest } = await candidates.read("owner", "repair", file);
    const { revision } = await candidates.commit("owner", "repair", base, "Repair", [{ path: file, expected: digest, content: "repaired\n" }]);
    const local = new GitRepository(reg.candidateRepository!);
    await expect(prepareSourceRelease(reg, revision, 0, clock, "a".repeat(64), container)).rejects.toThrow("candidate-base-changed");
    await expect(prepareSourceRelease({ ...reg, candidateNonDataPaths: ["ui"] }, revision, 0, clock, base, container))
      .rejects.toThrow("candidate-compatibility-receipt-required");
    expect(archives).toHaveLength(1);
    expect(releases.request("deploy", revision, base)).toMatchObject({ phase: "preparing" });
    const second = await prepareSourceRelease(reg, revision, 0, clock, base, container);
    expect(archives[1]).toEqual(await local.archive(revision));
    expect(JSON.parse(readFileSync(join(reg.inventory, revision + ".json"), "utf8")).verification)
      .toEqual({ source: "registered-source-workspace", archiveDigest: digestBytes(archives[1]) });
    expect(readFileSync(join(second.directory, "backend/src/index.ts"), "utf8")).toBe("repaired\n");
    releases.prepared(second.checkpoint);
    expect(releases.finish("switching", "checking")).toBe(true);
    expect(releases.finish("checking", "reverting")).toBe(true);
    expect(releases.state().active).toBe(base);
    expect(releaseManifest(reg, base)).toEqual(first);
    expect(releases.finish("reverting", "checking_rollback")).toBe(true);
    expect(releases.finish("checking_rollback", "rolled_back")).toBe(true);
    clock.advance(1);
    const saved = await prepareSourceRelease(reg, base, 0, clock, revision, container);
    expect(saved.directory).toBe(first.directory);
    expect(saved.checkpoint).not.toBe(first.checkpoint);
    expect(archives).toHaveLength(2);
    await candidates.begin("owner", "schema", base);
    const data = await candidates.commit("owner", "schema", base, "Schema", [{ path: "src/schema.ts", expected: null, content: "new schema\n" }]);
    await expect(prepareSourceRelease(reg, data.revision, 0, clock, base, container)).rejects.toThrow("candidate-compatibility-receipt-required");
    const approval = join(reg.approvals!, data.revision + ".json");
    writeFileSync(approval, JSON.stringify({ revision: data.revision, allowed: true, rollbackCompatible: true }));
    await expect(prepareSourceRelease(reg, data.revision, 0, clock, base, async (executable, args, cwd) => {
      const result = await container(executable, args, cwd);
      if (args[0] === "run") rmSync(approval);
      return result;
    })).rejects.toThrow("source-release-approval-required");
    expect(existsSync(join(reg.inventory, data.revision + ".json"))).toBe(false);
    expect(existsSync(join(reg.slots, data.revision))).toBe(false);
    writeFileSync(join(saved.directory, "backend/src/index.ts"), "tampered");
    expect(() => releaseManifest(reg, base)).toThrow("release-digest-mismatch");
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 4 });
  }
});
