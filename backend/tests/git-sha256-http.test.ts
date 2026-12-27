import { expect, test } from "bun:test";
import { gitHttpResponse } from "./git-http-response";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitRepository } from "../src/git-core/repository";
import { SHA256_FORMAT } from "../src/git-core/types";
import { HttpGitTransport } from "../src/git-http-transport";
import { encodeAdvertisement, parseAdvertisement } from "../src/git-core/protocol/advertisement";
import { buildReceivePackRequest, buildUploadPackRequest, parseReceivePackCommands, parseUploadPackRequest } from "../src/git-core/protocol/smart-http";
import { encodePktLine, pktFlush } from "../src/git-core/protocol/pkt-line";
import type { GitAdvertisement } from "../src/git-core/protocol/advertisement";
import { GitProjection } from "../src/git-projection";
import { LocalBlobProvider } from "../src/providers";
import { digestBytes } from "../src/legacy/foundation";
import { decodePktLines } from "../src/git-core/protocol/pkt-line";
import { decodeSideBandPackets } from "../src/git-core/protocol/side-band";

async function repository(root: string, message: string) {
  const repo = await GitRepository.init(root, SHA256_FORMAT);
  const blob = await repo.objects.write({ kind: "blob", body: Buffer.from(message + "\n") });
  const tree = await repo.objects.write({ kind: "tree", body: Buffer.concat([Buffer.from("100644 file.txt\0"), Buffer.from(blob, "hex")]) });
  const commit = await repo.commit({ tree, author: "Fixture <fixture@example.invalid> 946684800 +0000", message });
  await repo.refs.update("refs/heads/main", commit, null);
  return { repo, commit };
}

test("Smart HTTP protocol negotiates SHA-256 object ids", () => {
  const oid = "a".repeat(64);
  const advertisement: GitAdvertisement = {
    service: "git-upload-pack", protocol: 0, objectFormat: "sha256",
    refs: [{ name: "refs/heads/main", oid }], capabilities: new Set(["ofs-delta"]),
    symrefs: new Map([ ["HEAD", "refs/heads/main"] ]), shallow: new Set(),
  };
  const parsed = parseAdvertisement(encodeAdvertisement(advertisement), "git-upload-pack", "sha256");
  expect(parsed.objectFormat).toBe("sha256");
  expect(parsed.refs[0]?.oid).toBe(oid);
  const request = buildUploadPackRequest({ wants: [oid], haves: ["b".repeat(64)], objectFormat: "sha256" });
  expect(parseUploadPackRequest(request, "sha256").wants).toEqual([oid]);
  expect(parseUploadPackRequest(request, "sha256").haves).toEqual(["b".repeat(64)]);
  const receive = buildReceivePackRequest([{ oldOid: "0".repeat(64), newOid: oid, ref: "refs/heads/main" }], Buffer.from("PACKsha256"), [], "sha256");
  const parsedReceive = parseReceivePackCommands(receive, "sha256");
  expect(parsedReceive.commands[0]?.newOid).toBe(oid);
  expect(parsedReceive.pack.toString()).toBe("PACKsha256");
});

test("HttpGitTransport fetches a SHA-256 remote into a SHA-256 repository", async () => {
  const root = await mkdtemp(join(tmpdir(), "mao-http-sha256-fetch-"));
  try {
    const remote = await repository(join(root, "remote"), "sha256 remote");
    const oid = await remote.repo.refs.read("refs/heads/main");
    if (!oid) throw new Error("fixture ref missing");
    const advertisement: GitAdvertisement = {
      service: "git-upload-pack", protocol: 0, objectFormat: "sha256",
      refs: [{ name: "refs/heads/main", oid }], capabilities: new Set(["multi_ack_detailed", "side-band-64k", "ofs-delta"]),
      symrefs: new Map([ ["HEAD", "refs/heads/main"] ]), shallow: new Set(),
    };
    const pack = await remote.repo.exportPack([remote.commit]);
    const request: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("?service=git-upload-pack")) return gitHttpResponse(url, encodeAdvertisement(advertisement));
      if (url.endsWith("/git-upload-pack")) return gitHttpResponse(url, pack);
      throw new Error(`unexpected fixture request ${init?.method ?? "GET"} ${url}`);
    };
    const transport = new HttpGitTransport(request);
    const result = await transport.fetch("https://fixture.invalid/team/repo.git", undefined, join(root, "cache"));
    expect(result.revision).toBe(remote.commit);
    expect(result.repository?.format().name).toBe("sha256");
    expect(await result.repository?.objects.has(remote.commit)).toBe(true);
    expect(await result.repository?.refs.read("refs/heads/main")).toBe(remote.commit);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("HttpGitTransport pushes a SHA-256 pack with 64-byte ref commands", async () => {
  const root = await mkdtemp(join(tmpdir(), "mao-http-sha256-push-"));
  try {
    const source = await repository(join(root, "source"), "sha256 next");
    const remote = await repository(join(root, "remote"), "sha256 base");
    const old = await remote.repo.refs.read("refs/heads/main");
    if (!old) throw new Error("fixture ref missing");
    const calls: string[] = [];
    const request: typeof fetch = async (input, init) => {
      const url = String(input);
      calls.push(`${init?.method ?? "GET"} ${url}`);
      if (url.includes("?service=git-receive-pack")) {
        const refs = await remote.repo.refs.list();
        return gitHttpResponse(url, encodeAdvertisement({ service: "git-receive-pack", protocol: 0, objectFormat: "sha256",
          refs: [...refs].map(([name, oid]) => ({ name, oid })), capabilities: new Set(["report-status", "report-status-v2", "ofs-delta"]),
          symrefs: new Map([ ["HEAD", "refs/heads/main"] ]), shallow: new Set() }));
      }
      if (url.endsWith("/git-receive-pack")) {
        const body = Buffer.from(await new Response(init?.body as BodyInit).arrayBuffer());
        const parsed = parseReceivePackCommands(body, "sha256");
        expect(parsed.commands[0]?.options).toContain("object-format=sha256");
        await remote.repo.importPack(parsed.pack);
        const command = parsed.commands[0]!;
        await remote.repo.refs.update(command.ref, command.newOid, command.oldOid);
        return gitHttpResponse(url, Buffer.concat([encodePktLine(Buffer.from("unpack ok\n")), encodePktLine(Buffer.from(`ok ${command.ref}\n`)), pktFlush()]));
      }
      throw new Error(`unexpected fixture request ${url}`);
    };
    const transport = new HttpGitTransport(request);
    const pushed = await transport.push("https://fixture.invalid/team/repo.git", undefined, source.repo, "refs/heads/main", source.commit, old);
    expect(pushed).toEqual({ remoteOid: source.commit, ref: "refs/heads/main", status: "ok" });
    expect(await remote.repo.refs.read("refs/heads/main")).toBe(source.commit);
    expect(calls).toHaveLength(2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("internal GitProjection advertises and serves SHA-256 refs", async () => {
  const root = await mkdtemp(join(tmpdir(), "mao-git-projection-sha256-"));
  try {
    const source = await repository(join(root, "source"), "gateway sha256");
    const bundle = await source.repo.createBundle({ includeHead: true });
    const blob = new LocalBlobProvider(join(root, "cas"));
    const digest = digestBytes(bundle);
    await blob.put(bundle, digest);
    await GitProjection.with(blob, { bundleRef: `cas://${digest}`, refs: { "refs/heads/main": source.commit } }, async projection => {
      const advertisement = parseAdvertisement(await projection.service("git-upload-pack", true), "git-upload-pack", "sha256");
      expect(advertisement.objectFormat).toBe("sha256");
      expect(advertisement.refs.find(ref => ref.name === "refs/heads/main")?.oid).toBe(source.commit);
      const request = buildUploadPackRequest({ wants: [source.commit], objectFormat: "sha256", capabilities: ["side-band-64k"] });
      const response = await projection.service("git-upload-pack", false, request);
      const decoded = decodeSideBandPackets(decodePktLines(response).filter(packet => packet.kind !== "data" || [1, 2, 3].includes(packet.payload[0] as number)));
      expect(decoded.pack.subarray(0, 4).toString()).toBe("PACK");
      expect(decoded.pack.subarray(-32).equals(await source.repo.exportPack([source.commit]).then(pack => pack.subarray(-32)))).toBe(true);
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
