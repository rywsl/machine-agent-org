import { GitRepository } from "./git-core/repository";
import { TcpSshSessionFactory } from "./git-core/ssh/client";
import { SshGitTransport } from "./git-core/ssh/transport";
import { HttpGitTransport } from "./git-http-transport";

/** Describe the installed implementation only. Never probe a remote or a credential here. */
export function gitRuntimeStatus() {
  const core = typeof GitRepository.prototype.resolve === "function" && typeof GitRepository.prototype.importPack === "function";
  const http = core && typeof globalThis.fetch === "function"
    && typeof HttpGitTransport.prototype.fetch === "function" && typeof HttpGitTransport.prototype.push === "function";
  const ssh = core && typeof TcpSshSessionFactory.prototype.connect === "function"
    && typeof SshGitTransport.prototype.fetch === "function" && typeof SshGitTransport.prototype.push === "function";
  const capabilities: string[] = [];
  if (core) capabilities.push("capability.git-core");
  if (http) capabilities.push("capability.git-http");
  if (ssh) capabilities.push("capability.git-ssh");
  return {
    engine: "typescript", capabilities, core, remoteChecked: false,
    transports: {
      http: { available: http },
      ssh: { available: ssh, requires: ["host-key-pin", "signer"] },
    },
  };
}
