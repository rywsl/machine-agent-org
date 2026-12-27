import { decodePktLines, encodePktLine, pktFlush } from "./pkt-line";

export type GitAdvertisementRef = { oid: string; name: string; peeled?: string };
export type GitAdvertisement = {
  service?: "git-upload-pack" | "git-receive-pack";
  protocol: 0 | 1 | 2;
  refs: GitAdvertisementRef[];
  capabilities: Set<string>;
  symrefs: Map<string, string>;
  shallow: Set<string>;
};

const oid = /^[0-9a-f]{40}$/i;
const error = (message: string): never => { throw new Error(`git-protocol-advertisement-${message}`); };

export function parseAdvertisement(input: Uint8Array, expectedService?: GitAdvertisement["service"]): GitAdvertisement {
  const packets = decodePktLines(input, { maxPackets: 100_000 });
  const refs: GitAdvertisementRef[] = [];
  const capabilities = new Set<string>();
  const symrefs = new Map<string, string>();
  const shallow = new Set<string>();
  let service: GitAdvertisement["service"];
  let protocol: 0 | 1 | 2 = 0;
  for (const packet of packets) {
    if (packet.kind !== "data") continue;
    const text = packet.payload.toString("utf8").replace(/\n$/, "");
    if (text.startsWith("# service=")) {
      const candidate = text.slice("# service=".length);
      if (candidate !== "git-upload-pack" && candidate !== "git-receive-pack") error("service");
      service = candidate;
      if (expectedService && service !== expectedService) error("service-mismatch");
      continue;
    }
    if (text === "version 2") { protocol = 2; continue; }
    if (text.startsWith("version ")) { if (text !== "version 1") error("version"); protocol = 1; continue; }
    if (text.startsWith("shallow ")) {
      const value = text.slice(8);
      if (!oid.test(value)) error("shallow");
      shallow.add(value.toLowerCase());
      continue;
    }
    const nul = text.indexOf("\0");
    const first = nul < 0 ? text : text.slice(0, nul);
    const [id, name, ...extra] = first.split(" ");
    if (!oid.test(id) || !name || extra.length) error("ref");
    const capText = nul < 0 ? "" : text.slice(nul + 1);
    for (const capability of capText.split(" ").filter(Boolean)) {
      const separator = capability.indexOf("=");
      const key = separator < 0 ? capability : capability.slice(0, separator);
      capabilities.add(capability);
      if (key === "symref" && separator > 0) {
        const [from, to] = capability.slice(separator + 1).split(":");
        if (!from || !to) error("symref");
        symrefs.set(from, to);
      }
    }
    refs.push({ oid: id.toLowerCase(), name });
  }
  if (!refs.length && protocol !== 2) error("empty");
  return { ...(service ? { service } : {}), protocol, refs, capabilities, symrefs, shallow };
}

export function encodeAdvertisement(advertisement: GitAdvertisement): Buffer {
  const output: Buffer[] = [];
  if (advertisement.service) {
    output.push(encodePktLine(Buffer.from(`# service=${advertisement.service}\n`)), pktFlush());
  }
  if (advertisement.protocol === 2) output.push(encodePktLine(Buffer.from("version 2\n")));
  for (const [index, ref] of advertisement.refs.entries()) {
    if (!oid.test(ref.oid) || !ref.name) error("ref");
    const capabilities = [...advertisement.capabilities];
    if (index === 0) for (const [from, to] of advertisement.symrefs) capabilities.push(`symref=${from}:${to}`);
    const caps = index === 0 && capabilities.length ? `\0${[...new Set(capabilities)].join(" ")}` : "";
    output.push(encodePktLine(Buffer.from(`${ref.oid} ${ref.name}${caps}\n`)));
  }
  output.push(pktFlush());
  return Buffer.concat(output);
}
