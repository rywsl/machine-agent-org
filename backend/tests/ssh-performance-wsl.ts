// Disposable test oracle run by WSL, never imported into MAO.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
const key = process.argv[2]!;
if (process.platform !== "linux" || !process.getuid?.() || !/^[A-Za-z0-9+/]{68}$/.test(key)) throw new Error("Invalid WSL oracle parameters");
const user = Buffer.from(Bun.spawnSync(["/usr/bin/id", "-un"], { stdout: "pipe", windowsHide: true }).stdout).toString().trim();
const root = mkdtempSync(join(homedir(), ".mao-perf-"));
let daemon: ReturnType<typeof Bun.spawn> | undefined;
try {
  if (!/^\/[a-zA-Z0-9._/-]+$/.test(root)) throw new Error("Use a simple home path for WSL acceptance");
  const host = "127.0.0.1";
  const reservation = Bun.serve({ hostname: host, port: 0, fetch: () => new Response() });
  const port = reservation.port;
  reservation.stop(true);
  const env = { PATH: "/usr/bin:/bin:/usr/local/bin", HOME: root };
  const generated = Bun.spawnSync(["/usr/bin/ssh-keygen", "-q", "-t", "ed25519", "-f", "host", "-N", ""],
    { cwd: root, env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 10_000, windowsHide: true });
  if (generated.exitCode !== 0) throw new Error("Host key setup failed");
  const blob = Buffer.from(readFileSync(join(root, "host.pub"), "utf8").split(" ")[1]!, "base64");
  const fingerprint = "SHA256:" + createHash("sha256").update(blob).digest("base64").replace(/=+$/, "");
  const releases = join(root, "releases");
  mkdirSync(releases, { mode: 0o700 });
  const pid = join(root, "listen.pid");
  writeFileSync(join(root, "allowed"), "restrict ssh-ed25519 " + key + "\n", { mode: 0o600 });
  writeFileSync(join(root, "config"), [
    "ListenAddress " + host, "Port " + port, "PidFile " + pid, "HostKey " + join(root, "host"),
    "AuthorizedKeysFile " + join(root, "allowed"), "AllowUsers " + user, "AuthenticationMethods publickey",
    "DisableForwarding yes", "PermitTTY no", "PasswordAuthentication no", "PermitRootLogin no", "",
  ].join("\n"));
  daemon = Bun.spawn(["/usr/sbin/sshd", "-D", "-e", "-f", join(root, "config")],
    { cwd: root, env, stdin: "ignore", stdout: "ignore", stderr: "ignore", windowsHide: true });
  for (let i = 0; i < 300 && !existsSync(pid); i++) await Bun.sleep(10);
  if (!existsSync(pid)) throw new Error("Disposable sshd unavailable");
  console.log(JSON.stringify({ host, port, user, releases, fingerprint }));
  const input = (process as unknown as { stdin: AsyncIterable<Uint8Array> & { destroy(): void } }).stdin;
  const timeout = setTimeout(() => input.destroy(), 70_000);
  try { for await (const _ of input) break; } finally { clearTimeout(timeout); }
} finally {
  if (daemon) { daemon.kill(); await daemon.exited; }
  rmSync(root, { recursive: true, force: true });
}
