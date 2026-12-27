import type { GitRemote, GitSshSigner, SshHostKeyPolicy } from "../../git-credentials";
import { sshErrorCodes, SshTransportError } from "./errors";
import { requireHostKey, type SshHostKey } from "./host-key";
import { TcpSshSessionFactory } from "./client";

export type SshExecCommand = "git-upload-pack" | "git-receive-pack";

export function sshGitExecCommand(command: SshExecCommand, repositoryPath: string): string {
  if (!/^\/[A-Za-z0-9._~!$&'()*+,;=:@%\/-]+$/.test(repositoryPath) || repositoryPath.includes("//") || repositoryPath.includes("..")) {
    throw new SshTransportError(sshErrorCodes.commandInvalid, "invalid SSH Git repository path");
  }
  return command + " '" + repositoryPath.replace(/'/g, "'\\''") + "'";
}

export type SshSession = {
  exec(command: string, signal?: AbortSignal): Promise<Uint8Array>;
  close(): Promise<void>;
};

export interface SshSessionFactory {
  connect(remote: GitRemote, signer: GitSshSigner, hostKeyPolicy: SshHostKeyPolicy, signal?: AbortSignal): Promise<SshSession>;
}

export type SshGitTransportOptions = { factory?: SshSessionFactory; tcp?: boolean };

/** Contract-only transport boundary. KEX and encrypted channel implementation are supplied by a later transport stage. */
export class SshGitTransport {
  constructor(private readonly options: SshGitTransportOptions = {}) {}

  async verifyHostKey(policy: SshHostKeyPolicy, hostKey: SshHostKey): Promise<void> {
    await requireHostKey(policy, hostKey);
  }

  async exec(remote: GitRemote, signer: GitSshSigner, hostKeyPolicy: SshHostKeyPolicy, command: SshExecCommand, signal?: AbortSignal) {
    const factory = this.options.factory ?? (this.options.tcp ? new TcpSshSessionFactory() : undefined);
    if (!factory) throw new SshTransportError(sshErrorCodes.unsupported, "SSH transport is not available in this build");
    const session = await factory.connect(remote, signer, hostKeyPolicy, signal);
    try { return await session.exec(sshGitExecCommand(command, remote.repositoryPath), signal); }
    finally { await session.close(); }
  }
}
