// @external-acceptance-file
import { expect, test } from "bun:test";
import { createPublicKey } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createGitSignatureVerifier, GitRepository, SHA1_FORMAT, SHA256_FORMAT } from "../src/git-core";
import { resolveExternalGitExecutable } from "./native-test-git";

const git = Bun.which("git") && resolveExternalGitExecutable();
const bundled = git && join(dirname(git), "../../usr/bin/ssh-keygen.exe");
const signer = bundled && existsSync(bundled) ? bundled : Bun.which("ssh-keygen");

if (git && signer) test("verifies native Git SSH signatures in SHA-1 and SHA-256 commits", { timeout: 120_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "mao-git-signatures-"));
  const env = {
    PATH: process.env.PATH ?? process.env.Path, SystemRoot: process.env.SystemRoot,
    TEMP: root, TMP: root, HOME: root, USERPROFILE: root,
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0",
  };
  const run = (executable: string, ...args: string[]) => {
    const child = Bun.spawnSync([executable, ...args], { cwd: root, env, stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true, timeout: 20_000 });
    if (child.exitCode !== 0) throw new Error(Buffer.from(child.stderr).toString());
    return Buffer.from(child.stdout);
  };
  try {
    for (const [format, type, algorithm] of [
      [SHA1_FORMAT, "ed25519", "ssh-ed25519"],
      [SHA256_FORMAT, "ed25519", "ssh-ed25519"],
      [SHA1_FORMAT, "ecdsa", "ecdsa-sha2-nistp256"],
      [SHA1_FORMAT, "rsa", "rsa-sha2-512"],
    ] as const) {
      const repo = join(root, format.name + "-" + type);
      const key = repo + ".key";
      run(signer, "-q", "-t", type, "-N", "", "-C", "external@example.invalid", "-f", key);
      const blob = Buffer.from((await readFile(key + ".pub", "utf8")).split(" ")[1], "base64");
      const publicKey = type === "ed25519"
        ? createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: blob.subarray(-32).toString("base64url") }, format: "jwk" })
        : createPublicKey(run(signer, "-e", "-m", "PKCS8", "-f", key + ".pub"));
      run(git, "init", "-q", "--object-format=" + format.name, "--initial-branch=main", repo);
      run(git, "-C", repo, "-c", "user.name=External", "-c", "user.email=external@example.invalid", "-c", "gpg.format=ssh",
        "-c", "gpg.ssh.program=" + signer.replaceAll("\\", "/"), "-c", "user.signingkey=" + key.replaceAll("\\", "/"),
        "commit", "--quiet", "--allow-empty", "-S", "-m", "Signed by native Git");
      const repository = new GitRepository(join(repo, ".git"), format);
      const commit = await repository.readCommit(await repository.resolve("HEAD", "commit"));
      expect(commit.body).toEqual(run(git, "-C", repo, "cat-file", "commit", "HEAD"));
      const verifier = createGitSignatureVerifier();
      const policy = { required: true, publicKeys: [publicKey] };
      expect(await verifier.verify(commit, policy)).toMatchObject({ status: "valid", format: "sshsig", algorithm });
      expect((await verifier.verify({ ...commit, body: Buffer.concat([commit.body, Buffer.from("tamper")]) }, policy)).status).toBe("invalid");
    }
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

const gpgInGit = git && join(dirname(git), "../../usr/bin/gpg.exe");
const gpg = gpgInGit && existsSync(gpgInGit) ? gpgInGit : Bun.which("gpg");
const confInGit = gpg && join(dirname(gpg), "gpgconf.exe");
const gpgconf = confInGit && existsSync(confInGit) ? confInGit : Bun.which("gpgconf");

if (gpg && gpgconf) test("verifies GnuPG Ed25519Legacy and ECDSA P-256 signatures over Git commit bytes", { timeout: 120_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "mao-pgp-"));
  const env = {
    PATH: dirname(gpg) + (process.platform === "win32" ? ";" : ":") + (process.env.PATH ?? process.env.Path ?? ""),
    SystemRoot: process.env.SystemRoot, TEMP: root, TMP: root, HOME: root, USERPROFILE: root, GNUPGHOME: root,
  };
  const run = (exe: string, args: string[], stdin?: Buffer) => {
    const child = Bun.spawnSync([exe, "--homedir", ".", ...args], { cwd: root, env, stdin: stdin ?? "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true, timeout: 20_000 });
    if (child.exitCode !== 0) throw new Error(Buffer.from(child.stderr).toString());
    return Buffer.from(child.stdout).toString("utf8");
  };
  const options = ["--batch", "--no-options", "--pinentry-mode", "loopback", "--passphrase", ""];
  try {
    const headers = "tree " + "a".repeat(40) + "\nauthor Test <test@example.invalid> 0 +0000\ncommitter Test <test@example.invalid> 0 +0000";
    const message = "\n\nSigned using GnuPG\n";
    for (const [curve, algorithm] of [["ed25519", "eddsa-legacy-sha256"], ["nistp256", "ecdsa-p256-sha256"]] as const) {
      const uid = curve + "@example.invalid";
      run(gpg, [...options, "--quick-generate-key", uid, curve, "sign", "0"]);
      const list = run(gpg, ["--batch", "--with-colons", "--with-key-data", "--list-keys", uid]);
      const point = Buffer.from(/^pkd:1:\d+:([0-9A-Fa-f]+):/m.exec(list)?.[1] ?? "", "hex");
      expect(point.length).toBe(curve === "ed25519" ? 33 : 65);
      const x = point.subarray(1, 33).toString("base64url");
      const jwk = curve === "ed25519" ? { kty: "OKP", crv: "Ed25519", x }
        : { kty: "EC", crv: "P-256", x, y: point.subarray(33).toString("base64url") };
      const publicKey = createPublicKey({ format: "jwk", key: jwk });
      const armor = run(gpg, [...options, "--armor", "--digest-algo", "SHA256", "--local-user", uid, "--detach-sign"], Buffer.from(headers + message)).trim().replace(/\r\n/g, "\n");
      const body = Buffer.from(headers + "\ngpgsig " + armor.replaceAll("\n", "\n ") + message);
      const verifier = createGitSignatureVerifier();
      const policy = { required: true, publicKeys: [publicKey] };
      expect(await verifier.verify({ body, headers: [] }, policy)).toMatchObject({ status: "valid", format: "gpgsig", algorithm });
      expect((await verifier.verify({ body: Buffer.concat([body, Buffer.from("tamper")]), headers: [] }, policy)).status).toBe("invalid");
    }
  } finally {
    try { run(gpgconf, ["--kill", "gpg-agent"]); }
    finally { await rm(root, { recursive: true, force: true, maxRetries: 5 }); }
  }
});
