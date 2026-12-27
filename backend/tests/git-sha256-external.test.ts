// @external-acceptance-file
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitRepository } from "../src/git-core/repository";
import { SHA1_FORMAT, SHA256_FORMAT } from "../src/git-core/types";
import { resolveExternalGitExecutable } from "./native-test-git";

async function git(root: string, ...args: string[]): Promise<Buffer> {
  const child = Bun.spawn([resolveExternalGitExecutable(), ...args], {
    cwd: root,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" },
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).arrayBuffer(),
    new Response(child.stderr).arrayBuffer(),
    child.exited,
  ]);
  if (exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${Buffer.from(stderr).toString()}`);
  return Buffer.from(stdout);
}

async function gitWithInput(root: string, input: Buffer, ...args: string[]): Promise<Buffer> {
  const child = Bun.spawn([resolveExternalGitExecutable(), ...args], {
    cwd: root,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" },
  });
  if (!child.stdin) throw new Error("Git input pipe unavailable");
  child.stdin.write(input);
  child.stdin.end();
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).arrayBuffer(),
    new Response(child.stderr).arrayBuffer(),
    child.exited,
  ]);
  if (exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${Buffer.from(stderr).toString()}`);
  return Buffer.from(stdout);
}

test("native SHA-256 Git repositories round-trip through the TypeScript repository", { timeout: 120_000 }, async () => {
  if (!Bun.which("git")) return;
  const root = await mkdtemp(join(tmpdir(), "mao-git-sha256-external-"));
  const source = join(root, "source");
  const target = join(root, "target.git");
  try {
    await git(root, "init", "--quiet", "--object-format=sha256", "--initial-branch=main", source);
    await git(source, "config", "user.name", "External SHA256 Fixture");
    await git(source, "config", "user.email", "sha256@example.invalid");
    await writeFile(join(source, "README.md"), "native SHA-256 source\n");
    await mkdir(join(source, "nested"));
    await writeFile(join(source, "nested", "data.bin"), Buffer.from([0, 1, 2, 255]));
    await git(source, "add", "--all");
    await git(source, "commit", "--quiet", "--no-gpg-sign", "-m", "native sha256 commit");
    const nativeFormat = (await git(source, "rev-parse", "--show-object-format")).toString().trim();
    const commit = (await git(source, "rev-parse", "HEAD")).toString().trim();
    expect(nativeFormat).toBe("sha256");
    expect(commit).toMatch(/^[0-9a-f]{64}$/);

    await git(source, "gc", "--quiet", "--aggressive");
    const repository = new GitRepository(join(source, ".git"), SHA256_FORMAT);
    const parsed = await repository.readCommit(commit);
    expect(parsed.id).toBe(commit);
    expect((await repository.files(commit)).get("README.md")?.data?.toString()).toBe("native SHA-256 source\n");
    expect((await repository.files(commit)).get("nested/data.bin")?.data).toEqual(Buffer.from([0, 1, 2, 255]));

    const pack = await repository.exportPack([commit]);
    expect(pack.subarray(0, 4).toString("ascii")).toBe("PACK");
    expect(pack.subarray(-32).equals(createHash("sha256").update(pack.subarray(0, -32)).digest())).toBe(true);

    await git(root, "init", "--quiet", "--bare", "--object-format=sha256", target);
    const packId = pack.subarray(-32).toString("hex");
    const targetPack = join(target, "objects", "pack", `pack-${packId}.pack`);
    await gitWithInput(target, pack, "index-pack", "--stdin", targetPack);
    const generated = await GitRepository.init(join(root, "indexed.git"), SHA256_FORMAT);
    await generated.importPack(pack, { storage: "packed" });
    const generatedIndex = join(generated.root, "objects", "pack", "pack-" + packId + ".idx");
    expect(await readFile(generatedIndex)).toEqual(await readFile(targetPack.slice(0, -5) + ".idx"));
    await git(generated.root, "verify-pack", generatedIndex);
    expect((await git(generated.root, "cat-file", "-t", commit)).toString().trim()).toBe("commit");
    await git(target, "update-ref", "refs/heads/main", commit);
    expect((await git(target, "cat-file", "-t", commit)).toString().trim()).toBe("commit");
    expect((await git(target, "show", `${commit}:README.md`)).toString()).toBe("native SHA-256 source\n");

    const reopened = new GitRepository(target, SHA256_FORMAT);
    expect(await reopened.objects.has(commit)).toBe(true);
    expect((await reopened.readCommit(commit)).tree).toBe(parsed.tree);
    expect(await readFile(targetPack)).toEqual(pack);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("native Git and TypeScript exchange incremental SHA-1 v2/v3 and SHA-256 v3 bundles", { timeout: 120_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "mao-git-incremental-external-"));
  try {
    for (const [format, version] of [[SHA1_FORMAT, 2], [SHA1_FORMAT, 3], [SHA256_FORMAT, 3]] as const) {
      const prefix = format.name + "-v" + version;
      const src = await GitRepository.init(join(root, prefix + "-src"), format);
      const native = await GitRepository.init(join(root, prefix + "-native"), format);
      const target = await GitRepository.init(join(root, prefix + "-target"), format);
      const ref = "refs/heads/main";
      const author = "Native Verification <native@example.invalid> 1234567890 +0000";
      const tree = await src.objects.write({ kind: "tree", body: Buffer.alloc(0) });
      const base = await src.commit({ tree, author, message: "base\n" });
      const next = await src.commit({ tree, author, message: "tip\n", parents: [base] });
      await src.refs.update(ref, next, null);
      const basePack = await src.exportPack([base]);
      await native.importPack(basePack);
      await native.refs.update(ref, base, null);
      const toNative = join(root, prefix + "-to-native.bundle");
      await writeFile(toNative, await src.createBundle({ version, prerequisites: [base] }));
      await git(native.root, "bundle", "verify", toNative);
      await git(native.root, "bundle", "unbundle", toNative);
      expect((await git(native.root, "cat-file", "-t", next)).toString().trim()).toBe("commit");

      const fromNative = join(root, prefix + "-from-native.bundle");
      await git(src.root, "bundle", "create", "--version=" + version, fromNative, base + "..main");
      await target.importPack(basePack);
      const receipt = await target.importBundle(await readFile(fromNative), { publishRefs: true });
      expect([...receipt.prerequisites]).toEqual([base]);
      expect(await target.resolve("HEAD", "commit")).toBe(next);
    }
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});
