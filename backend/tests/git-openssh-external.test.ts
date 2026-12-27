// @external-acceptance-file
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { loadDeployKeySigner, loadSshAgentSigner, parseGitRemote } from "../src/git-credentials";
import { PinnedSshHostKeyPolicy } from "../src/git-core/ssh/host-key";
import { SshAgentClient, SocketSshAgentChannel } from "../src/git-core/ssh/agent";
import { SshGitTransport } from "../src/git-core/ssh/transport";
import { resolveExternalGitExecutable } from "./native-test-git";

// Explicit external oracle. Use an unprivileged account, disposable keys, loopback
// only, no forwarding, and a forced command restricted to two disposable repos.
test.skipIf(!process.env.MAO_TEST_SSHD)("OpenSSH and native Git exchange SHA-1 and SHA-256 packs with deploy and agent keys", { timeout: 60_000 }, async () => {
  const sshd = process.env.MAO_TEST_SSHD;
  if (!sshd || !sshd.startsWith("/") || process.platform === "win32" || !process.getuid?.()) {
    throw new Error("Run as a non-root Unix user with MAO_TEST_SSHD pointing to an absolute sshd executable");
  }
  // StrictModes requires all parents of the authorized keys file to be private.
  const root = mkdtempSync(join(homedir(), ".mao-openssh-"));
  const host = "127.0.0.1";
  const socket = join(root, "agent.sock");
  const env = { PATH: "/usr/bin:/bin:/usr/local/bin", HOME: root, SSH_AUTH_SOCK: socket, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  const run = (...argv: string[]) => {
    const result = Bun.spawnSync(argv, { cwd: root, env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 10_000 });
    if (result.exitCode !== 0) throw new Error(Buffer.from(result.stderr).toString());
    return Buffer.from(result.stdout).toString().trim();
  };
  const start = (...argv: string[]) => Bun.spawn(argv, { cwd: root, env, stdin: "ignore", stdout: "ignore", stderr: "pipe" });
  const children: ReturnType<typeof start>[] = [];
  const ready = async (file: string, child: ReturnType<typeof start>) => {
    for (let n = 0; n < 200; n++) {
      if (existsSync(file)) return;
      await Bun.sleep(10);
    }
    child.kill();
    throw new Error("OpenSSH startup failed " + await new Response(child.stderr).text());
  };
  try {
    if (!/^\/[a-zA-Z0-9._/-]+$/.test(root)) throw new Error("Use a simple absolute TMPDIR for OpenSSH acceptance");
    const user = run("id", "-un");
    const git = resolveExternalGitExecutable();
    const reservation = Bun.serve({ hostname: host, port: 0, fetch: () => new Response() });
    const port = reservation.port;
    reservation.stop(true);
    mkdirSync(join(root, "git-keys"), { mode: 0o700 });
    run("ssh-keygen", "-q", "-t", "ed25519", "-f", "host", "-N", "");
    run("ssh-keygen", "-q", "-t", "ecdsa", "-b", "256", "-m", "PEM", "-f", "git-keys/test.key", "-N", "");
    run("ssh-keygen", "-q", "-t", "ed25519", "-f", "agent", "-N", "");
    const key = (name: string) => readFileSync(join(root, name + ".pub"), "utf8").trim();
    const blob = (name: string) => Buffer.from(key(name).split(" ")[1]!, "base64");
    writeFileSync(join(root, "allowed"), key("git-keys/test.key") + "\n" + key("agent") + "\n", { mode: 0o600 });
    const commands = ["sha1", "sha256"].flatMap(format => ["upload-pack", "receive-pack"].map(service =>
      `  "git-${service} '${format}.git'") exec git ${service} '${root}/${format}.git' ;;`));
    writeFileSync(join(root, "git-only"), ['case "$SSH_ORIGINAL_COMMAND" in', ...commands, "  *) exit 1 ;;", "esac", ""].join("\n"), { mode: 0o600 });
    const pid = join(root, "test.pid");
    writeFileSync(join(root, "sshd_config"), [
      "ListenAddress " + host, "Port " + port, "PidFile " + pid, "HostKey " + join(root, "host"),
      "AuthorizedKeysFile " + join(root, "allowed"), "AllowUsers " + user, "AuthenticationMethods publickey",
      "DisableForwarding yes", "PermitTTY no", "PasswordAuthentication no", "PermitRootLogin no",
      "ForceCommand /bin/sh " + join(root, "git-only"), "",
    ].join("\n"));
    const server = start(resolve(sshd), "-D", "-e", "-f", join(root, "sshd_config"));
    children.push(server);
    await ready(pid, server);
    const agent = start("ssh-agent", "-D", "-a", socket);
    children.push(agent);
    await ready(socket, agent);
    run("ssh-add", "agent");
    const client = new SshAgentClient(new SocketSshAgentChannel({ path: socket }));
    const fingerprint = "SHA256:" + createHash("sha256").update(blob("agent")).digest("base64").replace(/=+$/, "");
    const signer = await loadSshAgentSigner(client, fingerprint);
    const deploy = loadDeployKeySigner(root, "test");
    const pins = new PinnedSshHostKeyPolicy();
    pins.pin(host, port, "ssh-ed25519", blob("host"));
    const transport = new SshGitTransport({ tcp: true });
    for (const format of ["sha1", "sha256"]) {
      const name = format + ".git";
      run(git, "init", "-q", "-b", "main", "--object-format=" + format, name);
      writeFileSync(join(root, name, "README"), "OpenSSH " + format);
      const repo = (...args: string[]) => run(git, "-C", name, ...args);
      repo("add", "README");
      repo("-c", "user.email=test@example.invalid", "-c", "user.name=fixture", "commit", "-qm", "seed");
      const head = repo("rev-parse", "HEAD");
      const remote = parseGitRemote(`ssh://${user}@${host}:${port}/${name}`)!;
      const fetch = await transport.fetch(remote, deploy, pins, join(root, "fetched-" + format), undefined, "refs/heads/main");
      expect(fetch.revision).toBe(head);
      expect(readFileSync(join(fetch.checkout, "README"), "utf8")).toBe("OpenSSH " + format);
      const repository = fetch.repository!;
      const commit = await repository.commit({ tree: (await repository.readCommit(head)).tree,
        parents: [head], author: "MAO <test@example.invalid> 1 +0000", message: "agent push\n" });
      const ref = "refs/heads/acceptance";
      expect(await transport.observe(remote, signer, pins, ref)).toBeNull();
      await transport.push(remote, signer, pins, repository, ref, commit, null);
      expect(repo("rev-parse", ref)).toBe(commit);
      expect(repo("rev-parse", ref + "^")).toBe(head);
      expect(await transport.observe(remote, deploy, pins, ref)).toBe(commit);
    }
    await signer.close();
    await deploy.close();
  } finally {
    for (const child of children) { child.kill(); await child.exited; }
    rmSync(root, { recursive: true, force: true });
  }
});
