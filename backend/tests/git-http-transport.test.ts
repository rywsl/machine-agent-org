import { expect, test } from "bun:test";
import { gitHttpResponse } from "./git-http-response";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitRepository } from "../src/git-core/repository";
import { encodeAdvertisement, encodePktLine, parseReceivePackCommands, pktFlush } from "../src/git-core/protocol";
import { HttpGitTransport } from "../src/git-http-transport";
import type { GitAdvertisement } from "../src/git-core/protocol/advertisement";

async function repository(root: string, message: string) {
  const repo = await GitRepository.init(root);
  const blob = await repo.objects.write({ kind: "blob", body: Buffer.from(message + "\n") });
  const tree = await repo.objects.write({ kind: "tree", body: Buffer.concat([Buffer.from("100644 file.txt\0"), Buffer.from(blob, "hex")]) });
  const commit = await repo.commit({ tree, author: "Fixture <fixture@example.invalid> 946684800 +0000", message });
  await repo.refs.update("refs/heads/main", commit, null);
  return { repo, commit };
}

test("HTTP credentials are bound to the exact HTTPS origin before any request", async () => {
  let sent = 0;
  const transport = new HttpGitTransport(async () => { sent++; throw new Error("unexpected request"); });
  const auth = { kind: "http-basic", origin: "https://example.org", identityId: "id",
    credential: { kind: "basic", username: "user", secret: "fixture-token" } } as const;
  for (const target of ["https://example.org:8443/project.git", "https://other.example.org/project.git", "http://example.org/project.git"]) {
    await expect(transport.observe(target, auth, "refs/heads/main")).rejects.toThrow("GIT_REMOTE_ORIGIN_MISMATCH");
  }
  await expect(transport.fetch("http://example.org/project.git", { ...auth, origin: "http://example.org" }, "unused"))
    .rejects.toThrow("GIT_REMOTE_ORIGIN_MISMATCH");
  expect(sent).toBe(0);
});

test("HttpGitTransport pushes a TypeScript pack after expected-ref discovery and reconciles by observe", async () => {
  const root = await mkdtemp(join(tmpdir(), "mao-http-transport-"));
  try {
    const source = await repository(join(root, "source"), "next");
    const remote = await repository(join(root, "remote"), "base");
    const old = await remote.repo.refs.read("refs/heads/main");
    const calls: string[] = [];
    let pushedCapabilities: readonly string[] = [];
    const request: typeof fetch = async (input, init) => {
      const url = String(input);
      calls.push(`${init?.method ?? "GET"} ${url}`);
      if (url.includes("/info/refs?service=git-upload-pack")) {
        const refs = await remote.repo.refs.list();
        const advertisement: GitAdvertisement = {
          service: "git-upload-pack", protocol: 0,
          refs: [...refs].map(([name, oid]) => ({ name, oid })),
          capabilities: new Set(["multi_ack_detailed", "side-band-64k", "ofs-delta"]),
          symrefs: new Map([["HEAD", "refs/heads/main"]]), shallow: new Set(),
        };
        return gitHttpResponse(url, encodeAdvertisement(advertisement));
      }
      if (url.includes("/info/refs?service=git-receive-pack")) {
        const refs = await remote.repo.refs.list();
        const advertisement: GitAdvertisement = {
          service: "git-receive-pack", protocol: 0,
          refs: [...refs].map(([name, oid]) => ({ name, oid })),
          capabilities: new Set(["report-status", "report-status-v2", "ofs-delta"]),
          symrefs: new Map([["HEAD", "refs/heads/main"]]), shallow: new Set(),
        };
        return gitHttpResponse(url, encodeAdvertisement(advertisement));
      }
      if (url.endsWith("/git-receive-pack")) {
        const body = Buffer.from(await new Response(init?.body as BodyInit).arrayBuffer());
        const parsed = parseReceivePackCommands(body);
        pushedCapabilities = parsed.commands[0]?.options ?? [];
        await remote.repo.importPack(parsed.pack);
        const command = parsed.commands[0]!;
        const current = await remote.repo.refs.read(command.ref);
        if (current !== command.oldOid) return gitHttpResponse(url, Buffer.concat([encodePktLine(Buffer.from("unpack ok\n")), encodePktLine(Buffer.from(`ng ${command.ref} stale info\n`)), pktFlush()]));
        await remote.repo.refs.update(command.ref, command.newOid, current);
        return gitHttpResponse(url, Buffer.concat([encodePktLine(Buffer.from("unpack ok\n")), encodePktLine(Buffer.from(`ok ${command.ref}\n`)), pktFlush()]));
      }
      if (url.endsWith("/git-upload-pack")) {
        const current = await remote.repo.refs.read("refs/heads/main");
        if (!current) throw new Error("fixture remote ref missing");
        return gitHttpResponse(url, await remote.repo.exportPack([current]));
      }
      throw new Error(`unexpected fixture request ${url}`);
    };
    const transport = new HttpGitTransport(request);
    const auth = { kind: "http-basic" as const, origin: "https://fixture.invalid", identityId: "fixture", credential: { kind: "basic" as const, username: "fixture", secret: "token" } };
    const pushed = await transport.push("https://fixture.invalid/team/repo.git", auth, source.repo, "refs/heads/main", source.commit, old);
    expect(pushed).toEqual({ remoteOid: source.commit, ref: "refs/heads/main", status: "ok" });
    expect(await remote.repo.refs.read("refs/heads/main")).toBe(source.commit);
    expect(await transport.observe("https://fixture.invalid/team/repo.git", auth, "refs/heads/main")).toBe(source.commit);
    expect(pushedCapabilities).toEqual(["report-status-v2", "ofs-delta"]);
    expect(calls).toEqual([
      "GET https://fixture.invalid/team/repo.git/info/refs?service=git-receive-pack",
      "POST https://fixture.invalid/team/repo.git/git-receive-pack",
      "GET https://fixture.invalid/team/repo.git/info/refs?service=git-receive-pack",
    ]);
    await expect(transport.push("https://fixture.invalid/team/repo.git", auth, source.repo, "refs/heads/main", source.commit, old)).rejects.toThrow("GIT_REF_MOVED");
    expect(calls).toHaveLength(4);
    const unsupported = new HttpGitTransport(async input => {
      const url = String(input);
      if (!url.includes("/info/refs?service=git-receive-pack")) throw new Error("unexpected POST without report-status");
      const refs = await remote.repo.refs.list();
      return gitHttpResponse(url, encodeAdvertisement({
        service: "git-receive-pack", protocol: 0,
        refs: [...refs].map(([name, oid]) => ({ name, oid })),
        capabilities: new Set(["ofs-delta"]), symrefs: new Map([["HEAD", "refs/heads/main"]]), shallow: new Set(),
      }));
    });
    await expect(unsupported.push("https://fixture.invalid/team/repo.git", auth, source.repo, "refs/heads/main", source.commit, source.commit))
      .rejects.toThrow("GIT_PROTOCOL_UNSUPPORTED");
    const fetched = await transport.fetch("https://fixture.invalid/team/repo.git", auth, join(root, "fetch-cache"));
    expect(fetched.revision).toBe(source.commit);
    expect(fetched.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(calls.slice(4)).toEqual([
      "GET https://fixture.invalid/team/repo.git/info/refs?service=git-upload-pack",
      "POST https://fixture.invalid/team/repo.git/git-upload-pack",
    ]);
    const unpack = encodePktLine(Buffer.from("unpack ok\n"));
    const ok = encodePktLine(Buffer.from("ok refs/heads/main\n"));
    const ng = encodePktLine(Buffer.from("ng refs/heads/main stale info\n"));
    for (const [bytes, error] of [
      [Buffer.concat([unpack, ok]), "GIT_REMOTE_PUSH_UNCERTAIN"],
      [Buffer.concat([ok, pktFlush()]), "GIT_REMOTE_PUSH_UNCERTAIN"],
      [Buffer.concat([unpack, pktFlush()]), "GIT_REMOTE_PUSH_UNCERTAIN"],
      [Buffer.concat([unpack, ng, ok, pktFlush()]), "GIT_REMOTE_PUSH_UNCERTAIN"],
      [Buffer.concat([unpack, ng, pktFlush()]), "GIT_REMOTE_PUSH_REJECTED"],
    ] as const) {
      const client = new HttpGitTransport((url, init) => init.method === "POST"
        ? Promise.resolve(gitHttpResponse(url, bytes)) : request(url, init));
      await expect(client.push("https://fixture.invalid/team/repo.git", auth, source.repo, "refs/heads/main", source.commit, source.commit))
        .rejects.toThrow(error);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
