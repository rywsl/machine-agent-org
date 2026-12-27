import { expect, test } from "bun:test";
import {
  buildReceivePackRequest, buildUploadPackRequest, buildV2FetchRequest, buildV2LsRefsRequest, decodePktLine, decodePktLines, decodeSideBand,
  encodeAdvertisement, encodePktLine, encodePktLines, encodeSideBand, infoRefsUrl, parseAdvertisement,
  parseReceivePackCommands, parseReportStatus, parseUploadPackRequest, parseUploadPackResponse, parseV2LsRefsResponse,
  pktDelimiter, pktFlush, pktResponseEnd, PktLineDecoder,
} from "../src/git-core/protocol";

const oid = "a".repeat(40);
const next = "b".repeat(40);

test("pkt-line encodes and decodes data and control packets", () => {
  const bytes = encodePktLines([Buffer.from("hello\n"), "flush", "delimiter", "response-end", "empty"]);
  const packets = decodePktLines(bytes);
  expect(packets.map(packet => packet.kind)).toEqual(["data", "flush", "delimiter", "response-end", "empty"]);
  expect(packets[0]?.payload.toString()).toBe("hello\n");
  expect(decodePktLine(encodePktLine(Buffer.from("x"))).next).toBe(5);
  expect(pktFlush().toString()).toBe("0000");
  expect(pktDelimiter().toString()).toBe("0001");
  expect(pktResponseEnd().toString()).toBe("0002");
});

test("streaming pkt-line decoder retains partial frames", () => {
  const encoded = encodePktLine(Buffer.from("partial"));
  const decoder = new PktLineDecoder();
  expect(decoder.push(encoded.subarray(0, 3))).toEqual([]);
  expect(decoder.push(encoded.subarray(3))).toEqual([{ kind: "data", payload: Buffer.from("partial") }]);
  decoder.finish();
});

test("pkt-line rejects malformed and oversized frames", () => {
  expect(() => decodePktLines(Buffer.from("0003x"))).toThrow("git-protocol-pkt-line-length");
  expect(() => decodePktLines(Buffer.from("0006x"))).toThrow("git-protocol-pkt-line-truncated-payload");
  expect(() => encodePktLine(Buffer.alloc(65_517))).toThrow("git-protocol-pkt-line-too-large");
  const decoder = new PktLineDecoder();
  decoder.push(Buffer.from("0006x"));
  expect(() => decoder.finish()).toThrow("git-protocol-pkt-line-truncated");
});

test("side-band separates pack, progress and fatal frames", () => {
  const input = Buffer.concat([encodeSideBand(2, Buffer.from("counting\n")), encodeSideBand(1, Buffer.from("PACK")), encodeSideBand(3, Buffer.from("fatal\n"))]);
  const result = decodeSideBand(input);
  expect(result.pack.toString()).toBe("PACK");
  expect(result.progress.map(value => value.toString())).toEqual(["counting\n"]);
  expect(result.fatal?.toString()).toBe("fatal\n");
});

test("advertisement round-trips refs, capabilities and symrefs", () => {
  const encoded = encodeAdvertisement({
    service: "git-upload-pack", protocol: 0, refs: [{ oid, name: "HEAD" }, { oid: next, name: "refs/heads/main" }],
    capabilities: new Set(["multi_ack", "symref=HEAD:refs/heads/main"]),
    symrefs: new Map([["HEAD", "refs/heads/main"]]), shallow: new Set(),
  });
  const parsed = parseAdvertisement(encoded, "git-upload-pack");
  expect(parsed.service).toBe("git-upload-pack");
  expect(parsed.refs).toEqual([{ oid, name: "HEAD" }, { oid: next, name: "refs/heads/main" }]);
  expect(parsed.capabilities.has("multi_ack")).toBe(true);
  expect(parsed.symrefs.get("HEAD")).toBe("refs/heads/main");
});

test("upload-pack request builds and parses wants, haves and deepen", () => {
  const request = buildUploadPackRequest({ wants: [oid], haves: [next], capabilities: ["ofs-delta"], depth: 5, done: true });
  expect(parseUploadPackRequest(request)).toEqual({
    wants: [oid], haves: [next], capabilities: ["ofs-delta"], depth: 5, deepenNot: [], done: true,
  });
});

test("receive-pack request parses command section and leaves pack bytes intact", () => {
  const pack = Buffer.from("PACK-fixture");
  const request = buildReceivePackRequest([{ oldOid: oid, newOid: next, ref: "refs/heads/main" }], pack, ["report-status"]);
  const parsed = parseReceivePackCommands(request);
  expect(parsed.commands).toEqual([{ oldOid: oid, newOid: next, ref: "refs/heads/main", options: ["report-status"] }]);
  expect(parsed.pack).toEqual(pack);
});

test("receive-pack command options preserve NUL-separated capabilities and push options", () => {
  const pack = Buffer.from("PACK-fixture");
  const request = buildReceivePackRequest([
    { oldOid: oid, newOid: next, ref: "refs/heads/main", options: ["report-status", "atomic", "push-option=ci", "skip-ci"] },
  ], pack);
  expect(parseReceivePackCommands(request).commands[0]?.options).toEqual(["report-status", "atomic", "push-option=ci", "skip-ci"]);
});

test("report status and upload-pack response parse protocol results", () => {
  const report = encodePktLines([Buffer.from("unpack ok\n"), Buffer.from("ok refs/heads/main\n"), Buffer.from("ng refs/heads/dev rejected\n"), "flush"]);
  const parsed = parseReportStatus(report);
  expect(parsed.unpack).toBe("ok");
  expect(parsed.refs.get("refs/heads/main")).toBe("ok");
  expect(parsed.refs.get("refs/heads/dev")).toBe("ng rejected");
  const response = Buffer.concat([encodeSideBand(1, Buffer.from("PACK")), encodeSideBand(2, Buffer.from("done\n"))]);
  expect(parseUploadPackResponse(response).pack.toString()).toBe("PACK");
});

test("side-band report status unwraps before status parsing", () => {
  const report = encodePktLines([Buffer.from("unpack ok\n"), Buffer.from("ok refs/heads/main\n"), "flush"]);
  const response = Buffer.concat([encodeSideBand(1, report), pktFlush()]);
  const parsed = parseReportStatus(decodeSideBand(response).pack);
  expect(parsed.unpack).toBe("ok");
  expect(parsed.refs.get("refs/heads/main")).toBe("ok");
});

test("smart HTTP info refs URL preserves origin and replaces query", () => {
  expect(infoRefsUrl("https://github.com/owner/repo.git?old=1", "git-upload-pack")).toBe("https://github.com/owner/repo.git/info/refs?service=git-upload-pack");
  expect(infoRefsUrl("https://github.com/owner/repo.git/info/refs", "git-receive-pack")).toBe("https://github.com/owner/repo.git/info/refs?service=git-receive-pack");
  expect(() => infoRefsUrl("ssh://github.com/owner/repo", "git-upload-pack")).toThrow("git-protocol-smart-http-remote");
});

test("receive-pack request carries expected old ref and report-status capabilities", () => {
  const body = buildReceivePackRequest([{ oldOid: oid, newOid: next, ref: "refs/heads/main" }], Buffer.from("PACKfixture"), ["report-status", "report-status-v2"]);
  const parsed = parseReceivePackCommands(body);
  expect(parsed.commands).toEqual([{ oldOid: oid, newOid: next, ref: "refs/heads/main", options: ["report-status", "report-status-v2"] }]);
  expect(parsed.pack.toString()).toBe("PACKfixture");
});

test("protocol v2 builds ls-refs and fetch requests and parses ls-refs response", () => {
  const request = buildV2LsRefsRequest({ peel: true, symrefs: true, unborn: true, refPrefixes: ["refs/heads/"] });
  expect(decodePktLines(request).map(packet => packet.kind)).toEqual(["data", "delimiter", "data", "data", "data", "data", "flush"]);
  expect(Buffer.concat([Buffer.from(request)]).toString()).toContain("command=ls-refs\n");
  const fetch = buildV2FetchRequest({ wants: [oid], haves: [next], objectFormat: "sha1", done: true });
  expect(fetch.toString()).toContain("command=fetch\n");
  expect(fetch.toString()).toContain(`want ${oid}\n`);
  const response = encodePktLines([
    Buffer.from(`${oid} refs/heads/main symref-target:refs/heads/main peeled:${next}\n`),
    "flush",
  ]);
  expect(parseV2LsRefsResponse(response)).toEqual([{ oid, name: "refs/heads/main", symrefTarget: "refs/heads/main", peeled: next }]);
});
