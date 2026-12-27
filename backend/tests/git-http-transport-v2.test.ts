import { expect, test } from "bun:test";
import { gitHttpResponse } from "./git-http-response";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitRepository } from "../src/git-core/repository";
import { buildV2FetchRequest, decodePktLines, encodeAdvertisement, encodePktLine, encodeSideBand, parseUploadPackRequest, pktDelimiter, pktFlush, pktResponseEnd } from "../src/git-core/protocol";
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
        return gitHttpResponse(url, encodeAdvertisement(advertisement));
      }
      if (url.endsWith("/git-upload-pack")) {
        expect(headers.get("git-protocol")).toBe("version=2");
        const body = Buffer.from(await new Response(init?.body as BodyInit).arrayBuffer());
        const packets = decodePktLines(body);
        const command = packets.find(packet => packet.kind === "data")?.payload.toString();
        if (command === "command=ls-refs\n") {
          expect(packets.some(packet => packet.kind === "data" && packet.payload.toString() === "symrefs\n")).toBe(true);
          return gitHttpResponse(url, Buffer.concat([
            encodePktLine(Buffer.from(`${remote.commit} refs/heads/main\n`)),
            encodePktLine(Buffer.from(`${remote.commit} HEAD symref-target:refs/heads/main\n`)),
            pktFlush(),
          ]));
        }
        expect(command).toBe("command=fetch\n");
        expect(packets.some(packet => packet.kind === "data" && packet.payload.toString() === `want ${remote.commit}\n`)).toBe(true);
        expect(packets.some(packet => packet.kind === "data" && packet.payload.toString() === "done\n")).toBe(true);
        return gitHttpResponse(url, Buffer.concat([encodePktLine(Buffer.from("packfile\n")), encodeSideBand(1, pack), pktFlush()]));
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

function streamingClient(protocol: 0 | 1 | 2, oid: string, response: () => ReadableStream<Uint8Array>, maxBytes?: number) {
  return new HttpGitTransport(async (url, init) => {
    if (init.method === "GET") return gitHttpResponse(url, encodeAdvertisement({
      protocol, refs: [{ name: "refs/heads/main", oid }], objectFormat: "sha1",
      capabilities: new Set(protocol === 2 ? ["ls-refs", "fetch"] : ["side-band-64k"]),
      symrefs: new Map(), shallow: new Set(),
    }));
    if (protocol === 2 && Buffer.from(init.body as Uint8Array).includes("command=ls-refs")) {
      return gitHttpResponse(url, Buffer.concat([encodePktLine(Buffer.from(oid + " refs/heads/main\n")), pktFlush()]));
    }
    return new Response(response(), { headers: { "content-type": "application/x-git-upload-pack-result" } });
  }, maxBytes);
}

function splitHttp(bytes: Buffer, width: number) {
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset === bytes.length) return controller.close();
      const end = Math.min(bytes.length, offset + width);
      controller.enqueue(bytes.subarray(offset, end));
      offset = end;
    },
  });
}

test("HTTP streams a split raw PACK and framed v1/v2 data across object and control boundaries", async () => {
  const root = await mkdtemp(join(tmpdir(), "mao-http-stream-"));
  try {
    const remote = await repository(join(root, "source"));
    const small = await remote.repo.exportPack([remote.commit]);
    const nak = encodePktLine(Buffer.from("NAK\n"));
    const url = "https://fixture.invalid/stream.git";
    const legacy = streamingClient(0, remote.commit, () => splitHttp(Buffer.concat([nak, small]), 1));
    expect((await legacy.fetch(url, undefined, join(root, "legacy"))).revision).toBe(remote.commit);

    const data = randomBytes(180_000);
    const blob = await remote.repo.objects.write({ kind: "blob", body: data });
    const tree = await remote.repo.objects.write({ kind: "tree", body: Buffer.concat([Buffer.from("100644 file\0"), Buffer.from(blob, "hex")]) });
    const tip = await remote.repo.commit({ tree, parents: [remote.commit], author: "Fixture <fixture@example.invalid> 123 +0000", message: "stream" });
    const pack = await remote.repo.exportPack([tip]);
    for (const protocol of [1, 2] as const) {
      const frames = protocol === 1 ? [nak] : [encodePktLine(Buffer.from("acknowledgments\n")), nak,
        pktDelimiter(), encodePktLine(Buffer.from("packfile\n"))];
      for (let offset = 0; offset < pack.length; offset += 65_515) {
        frames.push(encodeSideBand(2, Buffer.from("progress\n")), encodeSideBand(1, pack.subarray(offset, offset + 65_515)));
      }
      frames.push(pktFlush());
      if (protocol === 2) frames.push(pktResponseEnd());
      const client = streamingClient(protocol, tip, () => splitHttp(Buffer.concat(frames), 997));
      const result = await client.fetch(url, undefined, join(root, "v" + protocol));
      expect(result.protocol).toBe(protocol);
      expect(await result.repository?.resolve("HEAD")).toBe(tip);
      expect(await readFile(join(result.checkout, "file"))).toEqual(data);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("HTTP streams cancel early, release the reader and discard corrupt, oversized or interrupted fetches", async () => {
  const root = await mkdtemp(join(tmpdir(), "mao-http-bad-stream-"));
  const url = "https://fixture.invalid/stream.git";
  try {
    const remote = await repository(join(root, "source"));
    const pack = await remote.repo.exportPack([remote.commit]);
    const header = encodePktLine(Buffer.from("packfile\n"));
    const valid = Buffer.concat([header, encodeSideBand(1, pack), pktFlush()]);
    const corrupt = Buffer.from(valid);
    corrupt[corrupt.length - 5] ^= 1;
    for (const [name, wire, max] of [
      ["truncated", valid.subarray(0, -1), undefined],
      ["corrupt", corrupt, undefined],
      ["budget", valid, valid.length - 1],
      ["trailing", Buffer.concat([valid, pktFlush()]), undefined],
      ["fatal", Buffer.concat([header, encodeSideBand(3, Buffer.from("remote secret")), pktFlush()]), undefined],
    ] as const) {
      const cache = join(root, name);
      const client = streamingClient(2, remote.commit, () => splitHttp(wire, 7), max);
      await expect(client.fetch(url, undefined, cache)).rejects.toMatchObject({
        code: name === "fatal" ? "GIT_REMOTE_FETCH_REJECTED" : "GIT_PACK_INVALID",
      });
      expect(await readdir(cache)).toEqual([]);
    }

    for (const cancel of [false, true]) {
      const cache = join(root, cancel ? "abort" : "early");
      const controller = new AbortController();
      let cancelled = false;
      // Never send EOF. Invalid magic must reject immediately, and cancellation
      // must interrupt a reader waiting for the next zlib fragment.
      const body = new ReadableStream<Uint8Array>({
        start(stream) {
          const fragment = cancel ? pack.subarray(0, 20) : Buffer.alloc(12);
          stream.enqueue(Buffer.concat([header, encodeSideBand(1, fragment)]));
        },
        pull() { if (cancel) setTimeout(() => controller.abort(new Error("aborted fetch")), 10); },
        cancel() { cancelled = true; },
      });
      const client = streamingClient(2, remote.commit, () => body);
      const request = client.fetch(url, undefined, cache, controller.signal);
      if (cancel) await expect(request).rejects.toThrow("aborted fetch");
      else await expect(request).rejects.toMatchObject({ code: "GIT_PACK_INVALID" });
      expect(cancelled).toBe(true);
      expect(body.locked).toBe(false);
      expect(await readdir(cache)).toEqual([]);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("protocol v2 fetch request still validates its object format", () => {
  expect(() => buildV2FetchRequest({ wants: ["a"], objectFormat: "sha1" })).toThrow("git-protocol-smart-http-want");
});

test("HTTP discovery never retries authentication, missing repositories, malformed data or throttling as v1", async () => {
  for (const status of [400, 401, 403, 404, 405, 429, 500, 503, 200]) {
    let count = 0;
    const client = new HttpGitTransport(async () => {
      count++;
      return new Response("not an advertisement", { status, headers: { "content-type": "text/html" } });
    });
    await expect(client.fetch("https://fixture.invalid/team/repo.git", undefined, "unused"))
      .rejects.toThrow(status === 200 ? "GIT_PROTOCOL_CONTENT_TYPE" : "GIT_REMOTE_HTTP_" + status);
    expect(count).toBe(1);
  }
});

test("HTTP fetch falls back for missing v2 commands, selects only the authorized ref and validates all requested commits", async () => {
  const root = await mkdtemp(join(tmpdir(), "mao-http-refs-"));
  try {
    const remote = await repository(join(root, "remote"));
    const missing = "a".repeat(40);
    const versions: string[] = [], wants: string[][] = [];
    const client = new HttpGitTransport(async (input, init) => {
      const url = String(input);
      if (init?.method === "GET") {
        const version = new Headers(init.headers).get("git-protocol")!;
        versions.push(version);
        expect(url).toContain("service=git-upload-pack");
        return gitHttpResponse(url, encodeAdvertisement({
          protocol: version === "version=2" ? 2 : 1,
          refs: [{ name: "refs/heads/main", oid: missing }, { name: "refs/heads/approved", oid: remote.commit }],
          capabilities: new Set(["ls-refs"]), symrefs: new Map(), shallow: new Set(),
        }));
      }
      wants.push([...parseUploadPackRequest(Buffer.from(await new Response(init?.body).arrayBuffer())).wants]);
      return gitHttpResponse(url, await remote.repo.exportPack([remote.commit]));
    });
    const url = "https://fixture.invalid/team/repo.git";
    const result = await client.fetch(url, undefined, join(root, "approved"), undefined, "refs/heads/approved");
    expect(result.protocol).toBe(1);
    expect(result.revision).toBe(remote.commit);
    expect(wants).toEqual([[remote.commit]]);
    expect(await result.repository?.refs.read("refs/heads/main")).toBeNull();
    expect(await client.observe(url, undefined, "refs/heads/approved", undefined, "git-upload-pack")).toBe(remote.commit);
    await expect(client.fetch(url, undefined, join(root, "missing"), undefined, "refs/heads/missing")).rejects.toThrow("GIT_REMOTE_REF_NOT_FOUND");
    expect(wants).toHaveLength(1);
    await expect(client.fetch(url, undefined, join(root, "full"))).rejects.toThrow();
    expect(await new GitRepository(join(root, "full", "repo")).refs.list()).toEqual(new Map());
    expect(versions).toEqual(["version=2", "version=1", "version=1", "version=2", "version=1", "version=2", "version=1"]);
  } finally { await rm(root, { recursive: true, force: true }); }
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
        return gitHttpResponse(url, encodeAdvertisement({
          protocol: 0, refs: [{ name: "refs/heads/main", oid: remote.commit }],
          capabilities: new Set(["side-band-64k", "ofs-delta"]), symrefs: new Map([["HEAD", "refs/heads/main"]]), shallow: new Set(),
        }));
      }
      if (url.endsWith("/git-upload-pack")) return gitHttpResponse(url, await remote.repo.exportPack([remote.commit]));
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
