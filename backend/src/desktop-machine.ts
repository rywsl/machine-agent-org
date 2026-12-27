import type { MachineWebPlatform } from "./machine-web-platform";
import { machineIdentifier } from "./machine-development-types";

export const defaultDesktopMachineId = "desktop.local";

export function resolveDesktopMachineId(env: NodeJS.ProcessEnv = process.env): string {
  return env.MAO_DESKTOP_MACHINE_ID?.trim() || defaultDesktopMachineId;
}

export function ensureDesktopMachineLifecycle(machineWeb: MachineWebPlatform, machineId: string) {
  if (!machineIdentifier(machineId)) throw new Error("本机桌面 Machine 标识无效");
  return machineWeb.development.ensureDesktopRuntime(machineId);
}
