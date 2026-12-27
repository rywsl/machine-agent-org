import { createHash } from "node:crypto";
import { sshErrorCodes, SshTransportError } from "./errors";
import type { SshHostKeyPolicy } from "../../git-credentials";

export type SshHostKey = { host: string; port: number; algorithm: string; blob: Uint8Array };

function key(host: string, port: number) { return host.toLowerCase() + ":" + port; }
function digest(blob: Uint8Array) { return createHash("sha256").update(blob).digest("base64url"); }

export class PinnedSshHostKeyPolicy implements SshHostKeyPolicy {
  private readonly pins = new Map<string, { algorithm: string; digest: string }>();
  pin(host: string, port: number, algorithm: string, blob: Uint8Array) {
    this.pins.set(key(host, port), { algorithm, digest: digest(blob) });
  }
  async allowed(host: string, port: number, algorithm: string, blob: Uint8Array) {
    const expected = this.pins.get(key(host, port));
    if (!expected) throw new SshTransportError(sshErrorCodes.hostKeyUnknown, "SSH host key is not pinned");
    if (expected.algorithm !== algorithm || expected.digest !== digest(blob)) {
      throw new SshTransportError(sshErrorCodes.hostKeyChanged, "SSH host key changed");
    }
    return true;
  }
}

export async function requireHostKey(policy: SshHostKeyPolicy, hostKey: SshHostKey): Promise<void> {
  if (!(await policy.allowed(hostKey.host, hostKey.port, hostKey.algorithm, hostKey.blob))) {
    throw new SshTransportError(sshErrorCodes.hostKeyChanged, "SSH host key rejected");
  }
}
