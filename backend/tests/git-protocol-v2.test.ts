import { expect, test } from "bun:test";
import {
  buildV2FetchRequest,
  buildV2LsRefsRequest,
  decodePktLines,
  encodeAdvertisement,
  encodePktLine,
  parseAdvertisement,
  parseV2FetchResponse,
  parseV2LsRefsResponse,
  pktDelimiter,
  pktFlush,
} from "../src/git-core/protocol";

const sha1 = "a".repeat(40);
const sha1b = "b".repeat(40);
const sha256 = "c".repeat(64);

test("protocol v2 advertisement contains capabilities without refs", () => {
  const bytes = encodeAdvertisement({
    protocol: 2,
    refs: [{ oid: sha1, name: "refs/heads/main" }],
    capabilities: new Set(["ls-refs", "fetch=shallow wait-for-done", "agent=fixture/1"]),
    symrefs: new Map([["HEAD", "refs/heads/main"]]),
    shallow: new Set(),
  });
  const packets = decodePktLines(bytes);
  expect(packets.map(packet => packet.kind)).toEqual(["data", "data", "data", "data", "data", "flush"]);
  const parsed = parseAdvertisement(bytes, "git-upload-pack");
  expect(parsed.protocol).toBe(2);
  expect(parsed.refs).toEqual([]);
  expect(parsed.capabilities.has("ls-refs")).toBe(true);
  expect(parsed.capabilities.has("fetch=shallow wait-for-done")).toBe(true);
  expect(parsed.objectFormat).toBe("sha1");
});

test("protocol v2 request framing carries capabilities and command arguments", () => {
  const lsRefs = buildV2LsRefsRequest({ peel: true, symrefs: true, unborn: true, refPrefixes: ["refs/heads/", "HEAD"] });
  expect(decodePktLines(lsRefs).map(packet => packet.kind)).toEqual(["data", "delimiter", "data", "data", "data", "data", "data", "flush"]);
  expect(decodePktLines(lsRefs).map(packet => packet.kind === "data" ? packet.payload.toString() : packet.kind))
    .toEqual(["command=ls-refs\n", "delimiter", "peel\n", "symrefs\n", "unborn\n", "ref-prefix refs/heads/\n", "ref-prefix HEAD\n", "flush"]);

  const fetch = buildV2FetchRequest({
    wants: [sha256], haves: [sha256], depth: 3, deepenSince: 100, deepenNot: ["refs/heads/old"],
    done: true, objectFormat: "sha256", capabilities: ["ofs-delta", "agent=fixture/1"],
  });
  expect(decodePktLines(fetch).map(packet => packet.kind === "data" ? packet.payload.toString() : packet.kind))
    .toEqual([
      "command=fetch\n", "ofs-delta\n", "agent=fixture/1\n", "delimiter",
      `want ${sha256}\n`, `have ${sha256}\n`, "deepen 3\n", "deepen-since 100\n",
      "deepen-not refs/heads/old\n", "done\n", "flush",
    ]);
});

test("protocol v2 ls-refs parses peeled, symref and unborn records", () => {
  const response = Buffer.concat([
    encodePktLine(Buffer.from(`${sha1} refs/heads/main symref-target:refs/heads/main\n`)),
    encodePktLine(Buffer.from(`${sha1b} refs/tags/v1 peeled:${sha1}\n`)),
    encodePktLine(Buffer.from("unborn HEAD symref-target:refs/heads/main\n")),
    pktFlush(),
  ]);
  expect(parseV2LsRefsResponse(response)).toEqual([
    { oid: sha1, name: "refs/heads/main", symrefTarget: "refs/heads/main" },
    { oid: sha1b, name: "refs/tags/v1", peeled: sha1 },
    { oid: "", name: "HEAD", unborn: true, symrefTarget: "refs/heads/main" },
  ]);
  expect(() => parseV2LsRefsResponse(encodePktLine(Buffer.from(`${sha1} refs/heads/main unsupported:x\n`))))
    .toThrow("git-protocol-smart-http-v2-ls-refs-attribute");
  expect(() => parseV2LsRefsResponse(encodePktLine(Buffer.from("unborn refs/heads/main\n"))))
    .toThrow("git-protocol-smart-http-v2-unborn");
  expect(() => parseV2LsRefsResponse(encodePktLine(Buffer.from(`${"z".repeat(40)} refs/heads/main\n`))))
    .toThrow("git-protocol-smart-http-v2-ls-refs");
});

test("protocol v2 fetch response extracts packfile side-band section", () => {
  const response = Buffer.concat([
    encodePktLine(Buffer.from("acknowledgments\n")),
    encodePktLine(Buffer.from("NAK\n")),
    pktDelimiter(),
    encodePktLine(Buffer.from("packfile\n")),
    encodePktLine(Buffer.from([1, 0x50, 0x41, 0x43, 0x4b])),
    encodePktLine(Buffer.from([2, 0x70, 0x72, 0x6f, 0x67, 0x72, 0x65, 0x73, 0x73, 0x0a])),
    pktFlush(),
  ]);
  const parsed = parseV2FetchResponse(response);
  expect(parsed.pack.toString()).toBe("PACK");
  expect(parsed.progress.map(value => value.toString())).toEqual(["progress\n"]);
  expect(parsed.sections.get("acknowledgments")?.map(value => value.toString())).toEqual(["NAK\n"]);
});

test("protocol v2 rejects invalid object ids and malformed prefixes", () => {
  expect(() => buildV2FetchRequest({ wants: ["a"], objectFormat: "sha1" })).toThrow("git-protocol-smart-http-want");
  expect(() => buildV2LsRefsRequest({ refPrefixes: ["bad\nprefix"] })).toThrow("git-protocol-smart-http-v2-ref-prefix");
});
