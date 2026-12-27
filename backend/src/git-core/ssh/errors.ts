export const sshErrorCodes = {
  protocol: "GIT_SSH_PROTOCOL_INVALID",
  unsupported: "GIT_SSH_TRANSPORT_UNSUPPORTED",
  hostKeyChanged: "GIT_SSH_HOST_KEY_CHANGED",
  hostKeyUnknown: "GIT_SSH_HOST_KEY_UNKNOWN",
  agentUnavailable: "GIT_SSH_AGENT_UNAVAILABLE",
  agentFailure: "GIT_SSH_AGENT_FAILURE",
  commandInvalid: "GIT_SSH_COMMAND_INVALID",
} as const;

export class SshTransportError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "SshTransportError";
  }
}
