// @external-acceptance-file
import { expect, test } from "bun:test";
import { createPublicKey, randomBytes, randomUUID, verify } from "node:crypto";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { loadSshAgentSigner } from "../src/git-credentials";
import { localSshAgentChannel, SshAgentClient } from "../src/git-core/ssh/agent";
import { readSshString, sshString, sshU32 } from "../src/git-core/ssh/wire";
import { sshFingerprint } from "../src/git-ssh-policy";

// The WSL helper owns the disposable key and OpenSSH agent. Its stdio carries
// base64 public data and length-prefixed agent protocol frames only. It has no
// inherited SSH_AUTH_SOCK, forwarded connection, network listener or login shell.
const helper = String.raw`
import base64, os, pathlib, signal, socket, struct, subprocess, sys, tempfile, time

def frame(value):
    return struct.pack(">I", len(value)) + value

def exchange(payload):
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as upstream:
        upstream.settimeout(3)
        upstream.connect(path)
        upstream.sendall(frame(payload))
        with upstream.makefile("rb") as source:
            size, = struct.unpack(">I", source.read(4))
            if not 0 < size <= 8192:
                raise ValueError("invalid upstream frame")
            response = source.read(size)
            if len(response) != size:
                raise EOFError("truncated upstream frame")
            return frame(response)

def stop(signum, context):
    raise TimeoutError("OpenSSH acceptance expired")

if os.getuid() == 0:
    raise RuntimeError("Use an unprivileged WSL account")
signal.signal(signal.SIGALRM, stop)
signal.alarm(30)
os.umask(0o077)
with tempfile.TemporaryDirectory(prefix="mao-pipe-") as root:
    path = os.path.join(root, "agent.sock")
    env = {"PATH": "/usr/bin:/bin", "HOME": root, "SSH_AUTH_SOCK": path}
    opts = dict(cwd=root, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL)
    subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", "mao-pipe-test", "-f", "test"], check=True, timeout=5, **opts)
    blob = base64.b64decode(pathlib.Path(root, "test.pub").read_text().split()[1], validate=True)
    agent = subprocess.Popen(["ssh-agent", "-D", "-a", path], **opts)
    try:
        for _ in range(250):
            if os.path.exists(path):
                break
            if agent.poll() is not None:
                raise RuntimeError("agent exited during startup")
            time.sleep(0.01)
        subprocess.run(["ssh-add", "-q", "-t", "30", "test"], check=True, timeout=5, **opts)
        os.unlink(os.path.join(root, "test"))
        print("READY " + base64.b64encode(blob).decode())
        permitted = bytes([13]) + frame(blob) + frame(bytes.fromhex(sys.argv[1])) + bytes(4)
        for line in sys.stdin.buffer:
            request = base64.b64decode(line.strip(), validate=True)
            if request not in (frame(bytes([11])), frame(permitted)):
                raise ValueError("forbidden test agent operation")
            print(base64.b64encode(exchange(request[4:])).decode())
    finally:
        signal.alarm(0)
        if agent.poll() is None:
            agent.terminate()
        try:
            agent.wait(timeout=2)
        except subprocess.TimeoutExpired:
            agent.kill()
            agent.wait(timeout=2)
if os.path.exists(root) or agent.poll() is None:
    raise RuntimeError("agent or test directory still present")
print("CLEAN")
`;

test.skipIf(process.env.MAO_TEST_SSH_PIPE_AGENT !== "1")(
  "Windows named pipe forwards only the disposable identity to an isolated OpenSSH agent",
  { timeout: 90_000 }, async () => {
    if (process.platform !== "win32") throw new Error("Run on Windows with an unprivileged Ubuntu-22.04 WSL account");
    const challenge = randomBytes(32);
    const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
    const child = Bun.spawn([join(systemRoot, "System32", "wsl.exe"), "--distribution", "Ubuntu-22.04", "--cd", "/tmp",
      "--exec", "/usr/bin/env", "-i", "/usr/bin/python3", "-I", "-u", "-c", helper, challenge.toString("hex")], {
      stdin: "pipe", stdout: "pipe", stderr: "pipe", windowsHide: true, timeout: 45_000, env: { SystemRoot: systemRoot },
    });
    const stderr = new Response(child.stderr).text();
    const output = child.stdout.getReader();
    let pending = "";
    const line = async () => {
      while (!pending.includes("\n")) {
        const part = await output.read();
        if (part.done) throw new Error("OpenSSH bridge exited unexpectedly " + await stderr);
        pending += Buffer.from(part.value).toString("ascii");
        if (pending.length > 16384) throw new Error("Invalid OpenSSH bridge response");
      }
      const end = pending.indexOf("\n");
      const value = pending.slice(0, end).trim();
      pending = pending.slice(end + 1);
      return value;
    };
    const pipe = "\\\\.\\pipe\\mao-openssh-" + randomUUID();
    const sockets = new Set<Socket>();
    const list = sshString(Buffer.from([11]));
    let permitted: Buffer;
    let fault = "";
    let forwarded = 0;
    let failure: unknown;
    const server = createServer(socket => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
      socket.once("error", error => { failure = error; });
      let buffer = Buffer.alloc(0);
      socket.on("data", chunk => {
        buffer = Buffer.concat([buffer, chunk]);
        if (buffer.length < 4) return;
        const length = buffer.readUInt32BE(0);
        if (length > 8192 || length + 4 < buffer.length) { socket.destroy(); return; }
        if (buffer.length < length + 4) return;
        socket.pause();
        if (!buffer.equals(list) && !buffer.equals(permitted)) {
          socket.end(sshString(Buffer.from([5])));
          return;
        }
        void (async () => {
          child.stdin.write(buffer.toString("base64") + "\n");
          await child.stdin.flush();
          const response = Buffer.from(await line(), "base64");
          forwarded++;
          if (fault === "disconnect") socket.end();
          else if (fault !== "timeout") socket.end(response);
        })().catch(error => { failure = error; socket.destroy(); });
      });
    });
    const client = new SshAgentClient(localSshAgentChannel(pipe, { timeoutMs: 3000 }));
    try {
      const ready = await line();
      expect(ready.startsWith("READY ")).toBe(true);
      const blob = Buffer.from(ready.slice(6), "base64");
      const type = readSshString(blob, 0);
      const key = readSshString(blob, type.next);
      expect(type.value.toString()).toBe("ssh-ed25519");
      expect(key.value.length).toBe(32);
      expect(key.next).toBe(blob.length);
      permitted = sshString(Buffer.concat([Buffer.from([13]), sshString(blob), sshString(challenge), sshU32(0)]));
      await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(pipe, resolve); });
      const identities = await client.identities();
      expect(identities).toHaveLength(1);
      expect(identities[0].fingerprint).toBe(sshFingerprint(blob));
      expect(identities[0].comment).toBe("mao-pipe-test");
      const signer = await loadSshAgentSigner(client, sshFingerprint(blob));
      const other = Buffer.concat([sshString("ssh-ed25519"), sshString(randomBytes(32))]);
      await expect(client.sign({ blob: other, fingerprint: sshFingerprint(other), comment: "other" }, challenge))
        .rejects.toMatchObject({ code: "GIT_SSH_AGENT_FAILURE" });
      await expect(signer.sign(randomBytes(32), "ssh-ed25519")).rejects.toMatchObject({ code: "GIT_SSH_AGENT_FAILURE" });
      expect(forwarded).toBe(2);
      const answer = Buffer.from(await signer.sign(challenge, "ssh-ed25519"));
      const algorithm = readSshString(answer, 0);
      const signature = readSshString(answer, algorithm.next);
      expect(algorithm.value.equals(type.value)).toBe(true);
      expect(signature.next).toBe(answer.length);
      const publicKey = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: key.value.toString("base64url") }, format: "jwk" });
      expect(verify(null, challenge, publicKey, signature.value)).toBe(true);
      expect(verify(null, randomBytes(32), publicKey, signature.value)).toBe(false);
      fault = "disconnect";
      await expect(client.identities()).rejects.toMatchObject({ code: "GIT_SSH_AGENT_FAILURE" });
      fault = "timeout";
      const stalled = new SshAgentClient(localSshAgentChannel(pipe, { timeoutMs: 300 }));
      try {
        await expect(stalled.identities()).rejects.toMatchObject({ code: "GIT_SSH_AGENT_UNAVAILABLE", message: "SSH agent request timed out" });
      } finally { await stalled.close(); }
      expect(forwarded).toBe(5);
      await signer.close();
      await expect(client.identities()).rejects.toMatchObject({ code: "GIT_SSH_AGENT_UNAVAILABLE" });
      if (failure) throw failure;
    } finally {
      await client.close();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await child.stdin.end();
      const status = await child.exited;
      if (status !== 0) throw new Error("OpenSSH bridge cleanup failed " + await stderr);
      expect(await line()).toBe("CLEAN");
      expect(sockets.size).toBe(0);
    }
  });
