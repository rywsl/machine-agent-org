import { sshErrorCodes, SshTransportError } from "./errors";

export type SshAgentIdentity = { blob: Uint8Array; comment: string; fingerprint: string };

export interface SshAgentChannel {
  request(payload: Uint8Array, signal?: AbortSignal): Promise<Uint8Array>;
  close?(): Promise<void>;
}

function wire(value: Uint8Array | string) {
  const bytes = typeof value === "string" ? Buffer.from(value) : Buffer.from(value);
  const result = Buffer.alloc(4 + bytes.length);
  result.writeUInt32BE(bytes.length, 0);
  bytes.copy(result, 4);
  return result;
}

function readWire(input: Buffer, offset: number): { value: Buffer; next: number } {
  if (offset + 4 > input.length) throw new SshTransportError(sshErrorCodes.agentFailure, "truncated SSH agent response");
  const length = input.readUInt32BE(offset);
  const start = offset + 4;
  const end = start + length;
  if (end > input.length) throw new SshTransportError(sshErrorCodes.agentFailure, "invalid SSH agent response");
  return { value: input.subarray(start, end), next: end };
}

export class SshAgentClient {
  constructor(private readonly channel: SshAgentChannel) {}

  async identities(signal?: AbortSignal): Promise<SshAgentIdentity[]> {
    const response = Buffer.from(await this.channel.request(Buffer.from([11]), signal));
    if (response[0] === 5) throw new SshTransportError(sshErrorCodes.agentFailure, "SSH agent refused identities request");
    if (response[0] !== 12 || response.length < 5) throw new SshTransportError(sshErrorCodes.agentFailure, "invalid SSH agent identities response");
    const count = response.readUInt32BE(1);
    const result: SshAgentIdentity[] = [];
    let offset = 5;
    for (let index = 0; index < count; index++) {
      const blob = readWire(response, offset); offset = blob.next;
      const comment = readWire(response, offset); offset = comment.next;
      const fingerprint = await import("node:crypto").then(({ createHash }) => "SHA256:" + createHash("sha256").update(blob.value).digest("base64").replace(/=+$/, ""));
      result.push({ blob: new Uint8Array(blob.value), comment: comment.value.toString("utf8"), fingerprint });
    }
    if (offset !== response.length) throw new SshTransportError(sshErrorCodes.agentFailure, "trailing SSH agent identity data");
    return result;
  }

  async sign(identity: SshAgentIdentity, data: Uint8Array, flags = 0, signal?: AbortSignal): Promise<Uint8Array> {
    const request = Buffer.concat([Buffer.from([13]), wire(identity.blob), wire(data), Buffer.from([flags >> 24, flags >> 16, flags >> 8, flags])]);
    const response = Buffer.from(await this.channel.request(request, signal));
    if (response[0] === 5) throw new SshTransportError(sshErrorCodes.agentFailure, "SSH agent refused signing request");
    if (response[0] !== 14) throw new SshTransportError(sshErrorCodes.agentFailure, "invalid SSH agent signature response");
    const signature = readWire(response, 1);
    if (signature.next !== response.length) throw new SshTransportError(sshErrorCodes.agentFailure, "trailing SSH agent signature data");
    return new Uint8Array(signature.value);
  }

  async close() { await this.channel.close?.(); }
}
