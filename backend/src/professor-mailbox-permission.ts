import { join } from "node:path";
import { singleUseCommandPermission } from "./a2a-mailbox";
import type { HarnessSessionRequest } from "./harness";
import { operatorMailboxTarget } from "./platform-contract";

export function professorMailboxHelper(root: string, container: boolean): string {
  return container ? operatorMailboxTarget + "/responses/professor-mailbox.mjs" : join(root, "responses", "professor-mailbox.mjs");
}

/** ACP may ask for consent before running a command. Only authorize the
 * literal guest helper once. The host independently checks every operation. */
export function professorMailboxPermission(request: HarnessSessionRequest) {
  return singleUseCommandPermission(input => {
    if (!request.professorMailbox || !request.operatorMailbox || !input || typeof input !== "object" || Array.isArray(input)) return false;
    const { cwd, command } = input as Record<string, unknown>;
    if (Object.keys(input).some(key => !["command", "description", "cwd"].includes(key))
      || cwd !== undefined && cwd !== (request.containerImage ? "/tmp" : request.cwd)) return false;
    const helper = professorMailboxHelper(request.operatorMailbox, !!request.containerImage);
    let op: string, json: string | undefined;
    if (Array.isArray(command) && [3, 4].includes(command.length) && command.every(value => typeof value === "string")
      && (command[0] === "bun" || !request.containerImage && command[0] === process.execPath) && command[1] === helper) {
      [, , op, json] = command;
    } else {
      const line = Array.isArray(command) && command.length === 3 && ["/bin/bash", "/bin/sh"].includes(command[0])
        && ["-lc", "-c"].includes(command[1]) ? command[2] : command;
      if (typeof line !== "string" || /[\r\n\0]/.test(line) || /["'$\x60\r\n;&|<>^()]/.test(helper)) return false;
      // Single-quoted JSON is literal in POSIX shells and PowerShell. Do not
      // authorize cmd.exe, substitutions, pipelines, redirection or suffixes.
      if (!request.containerImage && process.platform === "win32" && /[%!&|<>^]/.test(line)) return false;
      const match = /^bun +("[^"]+"|[^ ]+) +([a-z_]+(?:\.[a-z_]+)+)(?: +'([^']*)')?$/.exec(line);
      if (!match || match[1] !== '"' + helper + '"' && match[1] !== helper) return false;
      [, , op, json] = match;
    }
    if (!/^[a-z_]+(?:\.[a-z_]+)+$/.test(op) || !(request.professorMailboxOperations?.includes(op) ?? /^delegation\.[a-z_]+$/.test(op))) return false;
    try {
      const args = JSON.parse(json ?? "{}");
      return !!args && typeof args === "object" && !Array.isArray(args);
    } catch { return false; }
  });
}
