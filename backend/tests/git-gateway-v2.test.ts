import { expect, test } from "bun:test";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import { HttpGitTransport } from "../src/git-http-transport";
import { unpackGit } from "../src/machine-git-pack";
import { SHA1_FORMAT, SHA256_FORMAT } from "../src/git-core/types";
import {
  buildReceivePackRequest, buildV2FetchRequest, buildV2LsRefsRequest, encodePktLines, parseAdvertisement,
  parseReportStatus, parseV2FetchResponse, parseV2LsRefsResponse,
} from "../src/git-core/protocol";
import { gitGatewayFixture } from "./git-gateway-v2-fixture";

type Fixture = Awaited<ReturnType<typeof gitGatewayFixture>>;
const zero = "0".repeat(40);
const main = "refs/heads/main";

async function post(f: Fixture, body: Uint8Array, service = "git-upload-pack") {
  return fetch(f.url + "/" + service, {
    method: "POST", body: new Uint8Array(body), headers: { ...f.headers, "content-type": "application/x-" + service + "-request" },
  });
}
async function body(response: Response) {
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  return new Uint8Array(await response.arrayBuffer());
}

test("Git gateway serves v2 discovery, scoped fetch and revocation over real loopback HTTP", async () => {
  for (const format of [SHA1_FORMAT, SHA256_FORMAT]) {
    const f = await gitGatewayFixture(format);
    try {
      const first = await f.append("first");
      await f.source.refs.update("refs/heads/topic", first.id, null);
      const next = await f.append("second");
      const tag = await f.source.objects.write({ kind: "tag", body: Buffer.from("object " + next.id + "\ntype commit\ntag release\n\nReady\n") });
      await f.source.refs.update("refs/tags/release", tag, null);
      await f.publish();
      const client = new HttpGitTransport();
      const result = await client.fetch(f.url, f.auth, join(f.root, "cache"), undefined, "refs/heads/topic");
      expect(result.protocol).toBe(2);
      expect(result.revision).toBe(first.id);
      expect(result.repository?.format().name).toBe(format.name);
      expect(await result.repository?.refs.list()).toEqual(new Map([["refs/heads/topic", first.id]]));
      expect(await result.repository?.objects.has(next.id)).toBe(false);
      expect((await readFile(join(result.checkout, "data.txt"))).toString()).toBe("first\n");
      expect(f.calls).toEqual([
        "GET git-upload-pack version=2",
        "POST git-upload-pack version=2 ls-refs",
        "POST git-upload-pack version=2 fetch",
      ]);
      const request = buildV2LsRefsRequest({ objectFormat: format.name, peel: true, symrefs: true, refPrefixes: ["HEAD", "refs/tags/"] });
      const refs = parseV2LsRefsResponse(await body(await post(f, request)), format.name);
      expect(refs).toEqual([{ name: "HEAD", oid: next.id, symrefTarget: main }, { name: "refs/tags/release", oid: tag, peeled: next.id }]);
      const ack = buildV2FetchRequest({ wants: [next.id], haves: [first.id], objectFormat: format.name, done: false });
      const parsed = parseV2FetchResponse(await body(await post(f, ack)));
      expect(parsed.sections.get("acknowledgments")?.[0]?.toString()).toBe("ACK " + first.id + "\n");
      expect(parsed.pack.byteLength).toBe(0);
      const incremental = buildV2FetchRequest({ wants: [next.id], haves: [first.id], objectFormat: format.name });
      const objects = unpackGit(parseV2FetchResponse(await body(await post(f, incremental))).pack, true, undefined, format);
      expect(objects.has(next.id)).toBe(true);
      expect(objects.has(first.id)).toBe(false);
      expect(objects.has(first.data)).toBe(false);
      await f.revoke();
      expect((await post(f, request)).status).toBe(401);
      await expect(client.fetch(f.url, f.auth, join(f.root, "revoked"))).rejects.toThrow("GIT_REMOTE_HTTP_401");
    } finally { await f.close(); }
  }
});

test("Git gateway rejects malformed commands and unadvertised object access without mutation", async () => {
  const f = await gitGatewayFixture();
  try {
    const { id } = await f.append("first");
    await f.publish();
    const before = await f.state();
    const fetchLine = Buffer.from("command=fetch\n");
    const want = Buffer.from("want " + id + "\n");
    for (const request of [
      buildV2LsRefsRequest({ objectFormat: "sha256" }),
      buildV2FetchRequest({ wants: ["e".repeat(40)] }),
      encodePktLines([fetchLine, "delimiter", want]),
      encodePktLines([fetchLine, "delimiter", want, "flush", "flush"]),
      encodePktLines([fetchLine, "delimiter", want, Buffer.from("filter unsupported\n"), "flush"]),
      encodePktLines([fetchLine, Buffer.from("ofs-delta\n"), "delimiter", want, "flush"]),
      encodePktLines([Buffer.from("command=receive-pack\n"), "delimiter", "flush"]),
    ]) expect((await post(f, request)).status).toBe(400);
    expect((await f.state()).generation).toBe(before.generation);
    expect((await f.state()).refs).toEqual(before.refs);
  } finally { await f.close(); }
});

test("Git gateway supports initial push, atomic failure, partial success and deletion without a pack", async () => {
  const f = await gitGatewayFixture();
  try {
    const unborn = parseV2LsRefsResponse(await body(await post(f, buildV2LsRefsRequest({ symrefs: true, unborn: true }))));
    expect(unborn).toEqual([{ name: "HEAD", oid: "", unborn: true, symrefTarget: main }]);
    const discovery = await fetch(f.url + "/info/refs?service=git-receive-pack", { headers: f.headers });
    const advertisement = parseAdvertisement(await body(discovery), "git-receive-pack");
    expect(advertisement.protocol).toBe(0);
    expect(advertisement.refs).toEqual([{ name: "capabilities^{}", oid: zero }]);
    for (const capability of ["report-status", "atomic", "delete-refs"]) expect(advertisement.capabilities.has(capability)).toBe(true);
    const first = await f.append("first");
    const client = new HttpGitTransport();
    await client.push(f.url, f.auth, f.source, main, first.id, null);
    const before = await f.state();
    expect(before.refs).toEqual({ [main]: first.id });
    const send = async (refs: string[], atomic: boolean, remove = false) => {
      const commands = refs.map(ref => ({ ref, oldOid: remove ? first.id : zero, newOid: remove ? zero : first.id }));
      const request = buildReceivePackRequest(commands, Buffer.alloc(0), atomic ? ["report-status-v2", "atomic"] : ["report-status-v2"]);
      return parseReportStatus(await body(await post(f, request, "git-receive-pack")));
    };
    const parent = "refs/heads/release", child = parent + "/candidate";
    const failed = await send([parent, child], true);
    expect(failed.refs.get(parent)).toStartWith("ng ");
    expect(failed.refs.get(child)).toStartWith("ng ");
    expect((await f.state()).generation).toBe(before.generation);
    expect((await f.state()).refs).toEqual(before.refs);
    const partial = await send([parent, main], false);
    expect(partial.refs.get(parent)).toBe("ok");
    expect(partial.refs.get(main)).toBe("ng stale info");
    expect((await f.state()).refs[parent]).toBe(first.id);
    const rejected = await send([parent, main], true, true);
    expect(rejected.refs.get(parent)).toBe("ng atomic push failed");
    expect(rejected.refs.get(main)).toBe("ng protected ref");
    expect((await f.state()).refs[parent]).toBe(first.id);
    expect((await send([parent], false, true)).refs.get(parent)).toBe("ok");
    expect((await f.state()).refs).toEqual(before.refs);
  } finally { await f.close(); }
});

test("Deleting the final branch preserves the gateway object format for the next push", async () => {
  const f = await gitGatewayFixture(SHA256_FORMAT);
  try {
    const ref = "refs/heads/topic";
    const { id } = await f.append("only");
    const client = new HttpGitTransport();
    await client.push(f.url, f.auth, f.source, ref, id, null);
    const deletion = buildReceivePackRequest([{ ref, oldOid: id, newOid: "0".repeat(64) }],
      Buffer.alloc(0), ["report-status", "object-format=sha256"], "sha256");
    const result = parseReportStatus(await body(await post(f, deletion, "git-receive-pack")));
    expect(result.refs.get(ref)).toBe("ok");
    expect(await f.state()).toMatchObject({ refs: {}, bundleRef: null, objectFormat: "sha256" });
    await client.push(f.url, f.auth, f.source, ref, id, null);
    expect(await client.observe(f.url, f.auth, ref)).toBe(id);
  } finally { await f.close(); }
});
