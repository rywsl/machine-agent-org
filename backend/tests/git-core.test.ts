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

test("symbolic refs compare their raw target without changing the target branch", async () => {
  const { root, repo } = await repository();
  try {
    const alias = "refs/factory/current";
    const original = "1".repeat(40), next = "2".repeat(40);
    await repo.refs.update("refs/heads/main", original, null);
    await repo.refs.update("refs/heads/other", original, null);
    mkdirSync(join(repo.root, "refs/factory"));
    writeFileSync(join(repo.root, alias), "ref: refs/heads/main\n");
    expect(await repo.refs.read(alias)).toBe(original);
    expect((await repo.refs.list()).get(alias)).toBe(original);
    const expected = await repo.refs.readDirect(alias);
    expect(expected).toBe("ref: refs/heads/main");
    writeFileSync(join(repo.root, alias), "ref: refs/heads/other\n");
    await expect(repo.refs.transact([{ ref: alias, expected, next }])).rejects.toMatchObject({ code: "GIT_REF_MOVED" });
    await repo.refs.transact([{ ref: alias, expected: "ref: refs/heads/other", next }]);
    expect(await repo.refs.readDirect(alias)).toBe(next);
    expect(await repo.refs.read("refs/heads/other")).toBe(original);
    writeFileSync(join(repo.root, alias), "ref: " + alias + "\n");
    await expect(repo.refs.read(alias)).rejects.toMatchObject({ code: "GIT_REF_INVALID" });
    await repo.refs.delete(alias, "ref: " + alias);
    expect(await repo.refs.read(alias)).toBeNull();
    for (const name of ["CON", "Aux.txt", ".hidden", "a..b", "LPT1"]) {
      await expect(repo.refs.update("refs/heads/" + name, original, null)).rejects.toMatchObject({ code: "GIT_REF_INVALID" });
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("merge bases follow both parents and tag and abbreviated revisions resolve to the requested type", async () => {
  const { root, repo } = await repository();
  try {
    const tree = await repo.objects.write({ kind: "tree", body: Buffer.alloc(0) });
    const commit = (message: string, ...parents: string[]) => repo.commit({ tree, parents, message, author: "Alice <alice@example.test> 123 +0000" });
    const rootId = await commit("root");
    const branch = await commit("shared", rootId);
    const left = await commit("left", branch), right = await commit("right", branch);
    const merged = await commit("merged", left, right);
    expect(await repo.mergeBase(left, right)).toBe(branch);
    expect(await repo.mergeBase(merged, right)).toBe(right);
    expect(await repo.mergeBase(merged, await commit("orphan"))).toBeNull();
    expect((await repo.ancestry(merged, { limit: 1 })).map(item => item.id)).toEqual([merged]);
    const tag = await repo.objects.write({ kind: "tag", body: Buffer.from("object " + merged + "\ntype commit\ntag v1\n\nrelease\n") });
    await repo.refs.update("refs/tags/v1", tag, null);
    expect(await repo.resolve("v1")).toBe(tag);
    expect(await repo.resolve("v1^{commit}")).toBe(merged);
    expect(await repo.resolve("v1^{tree}")).toBe(tree);
    expect(await repo.resolve(merged.slice(0, 9), "commit")).toBe(merged);
    await repo.refs.setHead({ kind: "detached", oid: tree });
    await expect(repo.resolve("HEAD", "commit")).rejects.toMatchObject({ code: "GIT_OBJECT_INVALID" });
  } finally { rmSync(root, { recursive: true, force: true }); }
});
