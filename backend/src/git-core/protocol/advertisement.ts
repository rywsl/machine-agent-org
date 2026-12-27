import { decodePktLines, encodePktLine, pktFlush } from "./pkt-line";

export type GitAdvertisementRef = { oid: string; name: string; peeled?: string };
export type GitObjectFormatName = "sha1" | "sha256";
export type GitAdvertisement = {
  service?: "git-upload-pack" | "git-receive-pack";
  protocol: 0 | 1 | 2;
  refs: GitAdvertisementRef[];
  capabilities: Set<string>;
  symrefs: Map<string, string>;
  shallow: Set<string>;
  objectFormat?: GitObjectFormatName;
};

const oid = (format: GitObjectFormatName) => new RegExp(`^[0-9a-f]{${format === "sha256" ? 64 : 40}}$`, "i");
const error = (message: string): never => { throw new Error(`git-protocol-advertisement-${message}`); };

export function parseAdvertisement(input: Uint8Array, expectedService?: GitAdvertisement["service"], requestedFormat?: GitObjectFormatName): GitAdvertisement {
  const packets = decodePktLines(input, { maxPackets: 100_000 });
  const refs: GitAdvertisementRef[] = [];
  const capabilities = new Set<string>();
  const symrefs = new Map<string, string>();
  const shallow = new Set<string>();
  let service: GitAdvertisement["service"];
  let protocol: 0 | 1 | 2 = 0;
  let objectFormat: GitObjectFormatName | undefined = requestedFormat;
  let explicitObjectFormat = Boolean(requestedFormat);
  const addCapability = (capability: string) => {
    if (!capability) return;
    const separator = capability.indexOf("=");
    const key = separator < 0 ? capability : capability.slice(0, separator);
    capabilities.add(capability);
    if (key === "object-format" && separator > 0) {
      const value = capability.slice(separator + 1);
      if (value !== "sha1" && value !== "sha256" || objectFormat && objectFormat !== value) return error("object-format");
      objectFormat = value;
      explicitObjectFormat = true;
    }
  };
  for (const [index, packet] of packets.entries()) {
    if (protocol === 2 && packet.kind !== "data" && !(packet.kind === "flush" && index === packets.length - 1)) error("v2-framing");
    if (packet.kind !== "data") continue;
    const text = packet.payload.toString("utf8").replace(/\n$/, "");
    if (protocol === 2) {
      if (!/^[A-Za-z0-9_-]+(?:=[ -~]+)?$/.test(text)) error("capability");
      addCapability(text);
      continue;
    }
    if (text.startsWith("# service=")) {
      if (index !== 0 || packets[1]?.kind !== "flush") error("service-framing");
      const candidate = text.slice("# service=".length);
      if (candidate !== "git-upload-pack" && candidate !== "git-receive-pack") return error("service");
      service = candidate;
      if (expectedService && service !== expectedService) error("service-mismatch");
      continue;
    }
    if (text === "version 2") {
      // Hosted HTTP frontends may retain the service header and its flush.
      // In either form version 2 must be the first packet of the advertisement.
      if (index !== (service ? 2 : 0) || packets.at(-1)?.kind !== "flush"
        || service === "git-receive-pack" || expectedService === "git-receive-pack") error("v2-framing");
      protocol = 2;
      continue;
    }
    if (text.startsWith("version ")) { if (text !== "version 1") error("version"); protocol = 1; continue; }
    if (text.startsWith("shallow ")) {
      const value = text.slice(8);
      const format = objectFormat ?? (value.length === 64 ? "sha256" : "sha1");
      if (!oid(format).test(value)) error("shallow");
      if (!objectFormat) objectFormat = format;
      shallow.add(value.toLowerCase());
      continue;
    }
    const nul = text.indexOf("\0");
    const first = nul < 0 ? text : text.slice(0, nul);
    const [id, name, ...extra] = first.split(" ");
    const format = objectFormat ?? (id?.length === 64 ? "sha256" : "sha1");
    if (!oid(format).test(id) || !name || extra.length) error("ref");
    if (!objectFormat) objectFormat = format;
    const capText = nul < 0 ? "" : text.slice(nul + 1);
    for (const capability of capText.split(" ").filter(Boolean)) {
      const separator = capability.indexOf("=");
      const key = separator < 0 ? capability : capability.slice(0, separator);
      addCapability(capability);
      if (key === "symref" && separator > 0) {
        const [from, to] = capability.slice(separator + 1).split(":");
        if (!from || !to) error("symref");
        symrefs.set(from, to);
      }
    }
    refs.push({ oid: id.toLowerCase(), name });
  }
  if (!refs.length && protocol !== 2) error("empty");
  return { ...(service ? { service } : {}), protocol, refs, capabilities, symrefs, shallow,
    ...(objectFormat && (explicitObjectFormat || objectFormat === "sha256") ? { objectFormat } : {}) };
}

export function encodeAdvertisement(advertisement: GitAdvertisement): Buffer {
  const output: Buffer[] = [];
  if (advertisement.service && advertisement.protocol !== 2) {
    output.push(encodePktLine(Buffer.from(`# service=${advertisement.service}\n`)), pktFlush());
  }
  if (advertisement.protocol === 2) {
    output.push(encodePktLine(Buffer.from("version 2\n")));
    const format = advertisement.objectFormat ?? (advertisement.refs.some(ref => ref.oid.length === 64) ? "sha256" : "sha1");
    const capabilities = [...advertisement.capabilities].filter(value => !value.startsWith("symref=") && !value.startsWith("object-format="));
    capabilities.unshift(`object-format=${format}`);
    for (const capability of [...new Set(capabilities)]) {
      if (!/^[A-Za-z0-9_-]+(?:=[ -~]+)?$/.test(capability)) error("capability");
      output.push(encodePktLine(Buffer.from(capability + "\n")));
    }
    output.push(pktFlush());
    return Buffer.concat(output);
  }
  if (advertisement.protocol === 1) output.push(encodePktLine(Buffer.from("version 1\n")));
  const format = advertisement.objectFormat ?? (advertisement.refs.some(ref => ref.oid.length === 64) ? "sha256" : "sha1");
  for (const [index, ref] of advertisement.refs.entries()) {
    if (!oid(format).test(ref.oid) || !ref.name) error("ref");
    const capabilities = [...advertisement.capabilities].filter(value => !value.startsWith("object-format="));
    if (index === 0) capabilities.unshift(`object-format=${format}`);
    if (index === 0) for (const [from, to] of advertisement.symrefs) capabilities.push(`symref=${from}:${to}`);
    const caps = index === 0 && capabilities.length ? `\0${[...new Set(capabilities)].join(" ")}` : "";
    output.push(encodePktLine(Buffer.from(`${ref.oid} ${ref.name}${caps}\n`)));
  }
  output.push(pktFlush());
  return Buffer.concat(output);
}
