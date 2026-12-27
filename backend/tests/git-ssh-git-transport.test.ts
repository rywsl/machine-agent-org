import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GitRemote, GitSshSigner, SshHostKeyPolicy } from "../src/git-credentials";
import { GitRepository } from "../src/git-core/repository";
import { encodeAdvertisement } from "../src/git-core/protocol/advertisement";
import { encodePktLine, pktFlush } from "../src/git-core/protocol/pkt-line";
import { encodeSideBand } from "../src/git-core/protocol/side-band";
import { SshGitTransport, type SshSessionFactory } from "../src/git-core/ssh/transport";
import type { SshExecDuplexOptions } from "../src/git-core/ssh/client";

const remote: GitRemote = { protocol: "ssh", host: "git.example", port: 22, user: "git", repositoryPath: "/team/project.git", canonical: "ssh://git@git.example/team/project.git" };
const signer = { keyId: "fixture", publicKeyBlob: new Uint8Array(), algorithmNames: ["ssh-ed25519"], sign: async () => new Uint8Array(), close: async () => undefined } as unknown as GitSshSigner;
const hostKeyPolicy = { allowed: async () => true } as SshHostKeyPolicy;

async function sourceRepository(root: string) {
  const repository = await GitRepository.init(join(root, "source"));
  const blob = await repository.objects.write({ kind: "blob", body: Buffer.from("ssh transport\n") });
  const tree = await repository.objects.write({ kind: "tree", body: Buffer.concat([Buffer.from("100644 README.md\0"), Buffer.from(blob, "hex")]) });
  const commit = await repository.commit({ tree, author: "MAO <mao@example.invalid> 0 +0000", message: "fixture\n" });
  await repository.refs.update("refs/heads/main", commit, null);
  return { repository, commit };
}

class FixtureSession implements SshSessionFactory {
  constructor(private readonly source: GitRepository, private readonly commit: string) {}
  async connect() {
    const source = this.source;
    const commit = this.commit;
    const session = {
      async exec() { return new Uint8Array(); },
      async execDuplex(command: string, options: SshExecDuplexOptions = {}) {
        const receive = command.startsWith("git-receive-pack");
        const advertisement = encodeAdvertisement({ service: receive ? "git-receive-pack" : "git-upload-pack", protocol: 1,
          refs: [{ name: "refs/heads/main", oid: commit }], capabilities: new Set(["report-status", "side-band-64k", "ofs-delta"]), symrefs: new Map([["HEAD", "refs/heads/main"]]), shallow: new Set() });
        await options.onStdout?.(advertisement);
        const input: Buffer[] = [];
        if (options.stdin) {
          const chunks = options.stdin instanceof Uint8Array ? [options.stdin] : options.stdin;
          for await (const chunk of chunks) input.push(Buffer.from(chunk));
        }
        if (receive) {
          const report = Buffer.concat([encodePktLine(Buffer.from("unpack ok\n")), encodePktLine(Buffer.from("ok refs/heads/main\n")), pktFlush()]);
          return { stdout: Buffer.concat([advertisement, report]), stderr: Buffer.alloc(0), exitStatus: 0 };
        }
        const pack = await source.exportPack([commit]);
        return { stdout: Buffer.concat([advertisement, encodeSideBand(1, pack), pktFlush()]), stderr: Buffer.alloc(0), exitStatus: 0 };
      },
      async close() {},
    };
    return session;
  }
}

test("SSH Git transport performs upload-pack fetch over one duplex session", async () => {
  const root = mkdtempSync(join(tmpdir(), "mao-ssh-git-"));
  try {
    const source = await sourceRepository(root);
    const transport = new SshGitTransport({ factory: new FixtureSession(source.repository, source.commit) });
    const fetched = await transport.fetch(remote, signer, hostKeyPolicy, join(root, "cache"));
    expect(fetched.revision).toBe(source.commit);
    expect(fetched.repository).toBeDefined();
    expect((await fetched.repository!.files(source.commit)).get("README.md")?.data?.toString()).toBe("ssh transport\n");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("SSH Git transport observes receive-pack refs and validates push status", async () => {
  const root = mkdtempSync(join(tmpdir(), "mao-ssh-git-"));
  try {
    const source = await sourceRepository(root);
    const transport = new SshGitTransport({ factory: new FixtureSession(source.repository, source.commit) });
    expect(await transport.observe(remote, signer, hostKeyPolicy, "refs/heads/main")).toBe(source.commit);
    const pushed = await transport.push(remote, signer, hostKeyPolicy, source.repository, "refs/heads/main", source.commit, source.commit);
    expect(pushed).toEqual({ remoteOid: source.commit, ref: "refs/heads/main", status: "ok" });
  } finally { rmSync(root, { recursive: true, force: true }); }
});
