import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitRepository } from "../src/git-core/repository";
import { GitCoreError } from "../src/git-core/types";

async function repository() {
  const root = mkdtempSync(join(tmpdir(), "mao-git-core-"));
  return { root, repo: await GitRepository.init(join(root, "repo")) };
}

test("pure TypeScript repository writes objects, commits, resolves HEAD and reads files", async () => {
  const { root, repo } = await repository();
  try {
    const blob = await repo.objects.write({ kind: "blob", body: Buffer.from("hello\n") });
    const tree = await repo.objects.write({ kind: "tree", body: Buffer.concat([Buffer.from("100644 README.md\0"), Buffer.from(blob, "hex")]) });
    const commit = await repo.commit({ tree, author: "MAO <mao@factory.invalid> 0 +0000", message: "initial\n" });
    await repo.refs.update("refs/heads/main", commit, null);
    const head = await repo.resolve("HEAD", "commit");
    expect(head).toBe(commit);
    expect((await repo.files(head)).get("README.md")?.data?.toString()).toBe("hello\n");
    expect((await repo.fsck()).objects).toBe(3);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("refs use compare and swap and reject invalid names", async () => {
  const { root, repo } = await repository();
  try {
    const blob = await repo.objects.write({ kind: "blob", body: Buffer.from("x") });
    await repo.refs.update("refs/heads/main", blob, null);
    await expect(repo.refs.update("refs/heads/main", blob, null)).rejects.toMatchObject({ code: "GIT_REF_MOVED" });
    await expect(repo.refs.update("refs/heads/../escape", blob, null)).rejects.toBeInstanceOf(GitCoreError);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("ref transactions apply mixed changes as one update", async () => {
  const { root, repo } = await repository();
  try {
    const first = "1".repeat(40);
    const second = "2".repeat(40);
    await repo.refs.update("refs/heads/remove", first, null);
    await repo.refs.transact([
      { ref: "refs/heads/remove", expected: first, next: null },
      { ref: "refs/heads/create", expected: null, next: second },
    ]);
    expect(await repo.refs.read("refs/heads/remove")).toBeNull();
    expect(await repo.refs.read("refs/heads/create")).toBe(second);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("ref transaction failure restores refs already installed", async () => {
  const { root, repo } = await repository();
  try {
    const first = "3".repeat(40);
    const blocked = join(repo.root, "refs/heads/blocked");
    mkdirSync(blocked, { recursive: true });
    await expect(repo.refs.transact([
      { ref: "refs/heads/first", expected: null, next: first },
      { ref: "refs/heads/blocked", expected: null, next: "4".repeat(40) },
    ])).rejects.toBeDefined();
    expect(await repo.refs.read("refs/heads/first")).toBeNull();
    expect(existsSync(blocked)).toBe(true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("refs read packed-refs and let loose refs override packed values", async () => {
  const { root, repo } = await repository();
  try {
    const packedHead = "a".repeat(40);
    const packedTag = "b".repeat(40);
    const peeledTag = "c".repeat(40);
    writeFileSync(join(repo.root, "packed-refs"), [
      "# pack-refs with: peeled fully-peeled",
      `${packedHead} refs/heads/packed`,
      `${packedTag} refs/tags/release`,
      `^${peeledTag}`,
      "",
    ].join("\n"));
    expect(await repo.refs.read("refs/heads/packed")).toBe(packedHead);
    expect(await repo.refs.read("refs/tags/release")).toBe(packedTag);
    expect([...await repo.refs.list("refs/heads")]).toEqual([["refs/heads/packed", packedHead]]);
    const looseHead = "d".repeat(40);
    await repo.refs.update("refs/heads/packed", looseHead, packedHead);
    expect(await repo.refs.read("refs/heads/packed")).toBe(looseHead);
    expect((await repo.refs.list()).get("refs/heads/packed")).toBe(looseHead);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("deleting a packed-only ref rewrites packed-refs and removes its peeled line", async () => {
  const { root, repo } = await repository();
  try {
    const packed = "e".repeat(40);
    const peeled = "f".repeat(40);
    writeFileSync(join(repo.root, "packed-refs"), [
      "# pack-refs with: peeled fully-peeled",
      `${packed} refs/tags/release`,
      `^${peeled}`,
      `${"1".repeat(40)} refs/heads/keep`,
      "",
    ].join("\n"));
    expect(await repo.refs.read("refs/tags/release")).toBe(packed);
    await repo.refs.delete("refs/tags/release", packed);
    expect(await repo.refs.read("refs/tags/release")).toBeNull();
    expect(await repo.refs.read("refs/heads/keep")).toBe("1".repeat(40));
    const packedText = await Bun.file(join(repo.root, "packed-refs")).text();
    expect(packedText).not.toContain("refs/tags/release");
    expect(packedText).not.toContain("^" + peeled);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("repository computes ancestry, diff and deterministic archive", async () => {
  const { root, repo } = await repository();
  try {
    const firstBlob = await repo.objects.write({ kind: "blob", body: Buffer.from("one\n") });
    const firstTree = await repo.objects.write({ kind: "tree", body: Buffer.concat([Buffer.from("100644 file.txt\0"), Buffer.from(firstBlob, "hex")]) });
    const first = await repo.commit({ tree: firstTree, author: "MAO <mao@factory.invalid> 0 +0000", message: "one" });
    const secondBlob = await repo.objects.write({ kind: "blob", body: Buffer.from("two\n") });
    const secondTree = await repo.objects.write({ kind: "tree", body: Buffer.concat([Buffer.from("100644 file.txt\0"), Buffer.from(secondBlob, "hex")]) });
    const second = await repo.commit({ tree: secondTree, parents: [first], author: "MAO <mao@factory.invalid> 0 +0000", message: "two" });
    expect(await repo.isAncestor(first, second)).toBe(true);
    expect((await repo.diffTree(first, second))[0]?.status).toBe("modified");
    const archive = await repo.archive(second, { prefix: "source/" });
    expect(archive.subarray(0, 512).toString("utf8")).toContain("source/file.txt");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
