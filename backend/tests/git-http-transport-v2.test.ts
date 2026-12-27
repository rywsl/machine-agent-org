import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitRepository } from "../src/git-core/repository";
import { buildV2FetchRequest, decodePktLines, encodeAdvertisement, encodePktLine, encodeSideBand, pktFlush } from "../src/git-core/protocol";
import { HttpGitTransport } from "../src/git-http-transport";
import type { GitAdvertisement } from "../src/git-core/protocol/advertisement";

async function repository(root: string) {
  const repo = await GitRepository.init(root);
  const blob = await repo.objects.write({ kind: "blob", body: Buffer.from("v2\n") });
  const tree = await repo.objects.write({ kind: "tree", body: Buffer.concat([Buffer.from("100644 file.txt\0"), Buffer.from(blob, "hex")]) });
  const commit = await repo.commit({ tree, author: "Fixture <fixture@example.invalid> 946684800 +0000", message: "v2" });
  await repo.refs.update("refs/heads/main", commit, null);
  return { repo, commit };
}

test("HttpGitTransport uses protocol v2 discovery, ls-refs and fetch", async () => {
  const root = await mkdtemp(join(tmpdir(), "mao-http-v2-transport-"));
  try {
    const remote = await repository(join(root, "remote"));
    const pack = await remote.repo.exportPack([remote.commit]);
    const calls: string[] = [];
    const request: typeof fetch = async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      calls.push(`${init?.method ?? "GET"} ${url} ${headers.get("git-protocol") ?? ""}`);
      if (url.includes("/info/refs?service=git-upload-pack")) {
        expect(headers.get("git-protocol")).toBe("version=2");
        const advertisement: GitAdvertisement = {
          protocol: 2, objectFormat: "sha1", refs: [],
          capabilities: new Set(["ls-refs=unborn", "fetch=shallow ofs-delta"]),
          symrefs: new Map(), shallow: new Set(),
        };
        return new Response(encodeAdvertisement(advertisement));
      }
      if (url.endsWith("/git-upload-pack")) {
        expect(headers.get("git-protocol")).toBe("version=2");
        const body = Buffer.from(await new Response(init?.body as BodyInit).arrayBuffer());
        const packets = decodePktLines(body);
        const command = packets.find(packet => packet.kind === "data")?.payload.toString();
        if (command === "command=ls-refs\n") {
          expect(packets.some(packet => packet.kind === "data" && packet.payload.toString() === "symrefs\n")).toBe(true);
          return new Response(Buffer.concat([
            encodePktLine(Buffer.from(`${remote.commit} refs/heads/main\n`)),
            encodePktLine(Buffer.from(`${remote.commit} HEAD symref-target:refs/heads/main\n`)),
            pktFlush(),
          ]));
        }
        expect(command).toBe("command=fetch\n");
        expect(packets.some(packet => packet.kind === "data" && packet.payload.toString() === `want ${remote.commit}\n`)).toBe(true);
        expect(packets.some(packet => packet.kind === "data" && packet.payload.toString() === "done\n")).toBe(true);
        return new Response(Buffer.concat([encodePktLine(Buffer.from("packfile\n")), encodeSideBand(1, pack), pktFlush()]));
      }
      throw new Error(`unexpected request ${url}`);
    };
    const result = await new HttpGitTransport(request).fetch("https://fixture.invalid/team/repo.git", undefined, join(root, "cache"));
    expect(result.protocol).toBe(2);
    expect(result.revision).toBe(remote.commit);
    expect(await result.repository?.refs.read("refs/heads/main")).toBe(remote.commit);
    expect(calls).toEqual([
      "GET https://fixture.invalid/team/repo.git/info/refs?service=git-upload-pack version=2",
      "POST https://fixture.invalid/team/repo.git/git-upload-pack version=2",
      "POST https://fixture.invalid/team/repo.git/git-upload-pack version=2",
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("protocol v2 fetch request still validates its object format", () => {
  expect(() => buildV2FetchRequest({ wants: ["a"], objectFormat: "sha1" })).toThrow("git-protocol-smart-http-want");
});

test("HttpGitTransport downgrades only the current fetch when v2 discovery is rejected", async () => {
  const root = await mkdtemp(join(tmpdir(), "mao-http-v2-fallback-"));
  try {
    const remote = await repository(join(root, "remote"));
    const calls: string[] = [];
    const request: typeof fetch = async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      calls.push(`${init?.method ?? "GET"} ${url} ${headers.get("git-protocol") ?? ""}`);
      if (url.includes("/info/refs?service=git-upload-pack")) {
        if (headers.get("git-protocol") === "version=2") return new Response(null, { status: 415 });
        return new Response(encodeAdvertisement({
          protocol: 0, refs: [{ name: "refs/heads/main", oid: remote.commit }],
          capabilities: new Set(["side-band-64k", "ofs-delta"]), symrefs: new Map([["HEAD", "refs/heads/main"]]), shallow: new Set(),
        }));
      }
      if (url.endsWith("/git-upload-pack")) return new Response(await remote.repo.exportPack([remote.commit]));
      throw new Error(`unexpected request ${url}`);
    };
    const result = await new HttpGitTransport(request).fetch("https://fixture.invalid/team/repo.git", undefined, join(root, "cache"));
    expect(result.protocol).toBe(0);
    expect(result.revision).toBe(remote.commit);
    expect(calls).toEqual([
      "GET https://fixture.invalid/team/repo.git/info/refs?service=git-upload-pack version=2",
      "GET https://fixture.invalid/team/repo.git/info/refs?service=git-upload-pack version=1",
      "POST https://fixture.invalid/team/repo.git/git-upload-pack ",
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
