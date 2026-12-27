import { expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { listFiles } from "../mrl/factory/paths";
import { ExecutionLedger } from "../src/execution-ledger";
import { capacity, configuredCapacity, localCapacity } from "../src/execution-model";
import { canonicalBytes, FakeClock } from "../src/legacy/foundation";
import { AsyncProviderStateDatabase } from "../src/state-database";
import { BunSqliteStateProvider } from "../src/storage-bun-sql";
import { checkBunReleaseArtifacts } from "../src/factory-release-builder";
import { runtimeTools } from "../src/release-runtime";
import { stageControlPlane } from "../../tools/stage-control-plane";

const root = resolve(import.meta.dir, "../..");
const features = ["capability.git-core", "capability.git-http", "capability.git-ssh"];

test("advertises installed Git features only on local capacity and preserves remote reports", async () => {
  const temp = mkdtempSync(join(tmpdir(), "mao-git-capacity-"));
  const db = AsyncProviderStateDatabase.from(new BunSqliteStateProvider({ dsn: "sqlite://:memory:" }));
  try {
    const legacy = { ...localCapacity(), capabilities: ["executable.git", "executable.git-lfs", "cas.verify"] };
    const path = join(temp, "capacity.json");
    writeFileSync(path, JSON.stringify({ ...legacy, capabilities: [...legacy.capabilities, "capability.git-http", "host.git.1"] }));
    const expected = [...features, "cas.verify"];
    expect((await configuredCapacity(path))?.capabilities).toEqual(expected);
    expect(localCapacity(legacy).capabilities).toEqual(expected);
    expect(capacity(legacy).capabilities).toEqual(["cas.verify"]);
    expect(capacity({ ...legacy, capabilities: ["capability.git-core"] }).capabilities).toEqual(["capability.git-core"]);
    const ledger = new ExecutionLedger({ db, clock: new FakeClock(), localCapacity: legacy });
    await ledger.start();
    expect((await ledger.hosts())[0]!.capability.capabilities).toEqual(expected);
    await ledger.heartbeat(ledger.localOwner, legacy);
    const keys = generateKeyPairSync("ed25519");
    const { invitation } = await ledger.invite();
    const enrollment = { invitation, name: "older node", publicKey: keys.publicKey.export({ type: "spki", format: "pem" }) };
    await ledger.enroll({ ...enrollment, capability: legacy, signature: sign(null, canonicalBytes(enrollment), keys.privateKey).toString("base64") });
    const hosts = await ledger.hosts();
    expect(hosts.find(host => host.local)?.capability.capabilities).toEqual(expected);
    expect(hosts.find(host => !host.local)?.capability.capabilities).toEqual(["cas.verify"]);
  } finally {
    await db.close();
    rmSync(temp, { recursive: true, force: true, maxRetries: 4 });
  }
});

test("release staging excludes test code and rejects Git and SSH helper executables", () => {
  for (const name of ["Git.EXE", "git-credential-manager-core", "git-remote-https", "git-lfs.exe", "git-upload-pack",
    "git-receive-pack", "ssh-keyscan.exe", "ssh-agent", "ssh-add", "ssh-keygen.cmd", "ssh", "gpg", "plink.exe"]) {
    expect(() => checkBunReleaseArtifacts([{ path: "node_modules/example/bin/" + name }])).toThrow("source-release-native-helper");
  }
  for (const path of ["tools/acceptance-git-fixture.ts", "tools/external-acceptance.ts", "tools/unknown.ts",
    "backend/tests/example.ts", "backend/runtime/example.test.ts", "backend/mrl/example.spec.ts"]) {
    expect(() => checkBunReleaseArtifacts([{ path }])).toThrow("source-release-development-file");
  }
  const image = readFileSync(join(root, "deploy/mao-control-plane.Containerfile"), "utf8");
  expect(image).toContain("tools/stage-control-plane.ts /production /runtime");
  expect(image).toContain("COPY --from=build /runtime /app");
  expect(image).not.toContain("COPY --from=build /app /app");
});

test("runs the staged control plane doctor and execution node with no native tools", { timeout: 90_000 }, () => {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), "mao-git-runtime-")));
  try {
    const source = join(temp, "source");
    const production = join(temp, "production");
    const slot = join(temp, "runtime");
    const state = join(temp, "state");
    for (const path of ["backend/src", "backend/runtime", "backend/mrl", "tools", "deploy", "spec", "shared", "prompts", "skills", "package.json", "bun.lock"]) {
      mkdirSync(dirname(join(source, path)), { recursive: true });
      cpSync(join(root, path), join(source, path), { recursive: true });
    }
    // No dependency installation, image builder or pre-existing Web build is needed by this smoke.
    mkdirSync(join(production, "node_modules"), { recursive: true });
    mkdirSync(join(source, "frontend/dist"), { recursive: true });
    writeFileSync(join(source, "frontend/dist/index.html"), "<!doctype html>");
    writeFileSync(join(source, "tools/acceptance-git-fixture.ts"), 'throw new Error("fixture only")');
    writeFileSync(join(source, "backend/mrl/acceptance.test.ts"), 'throw new Error("test only")');
    const inventory = stageControlPlane(source, production, slot);
    const files = listFiles(slot).map(path => relative(slot, path).replaceAll("\\", "/")).sort();
    expect(files).toEqual(inventory.map(item => item.path).sort());
    expect(files.filter(path => path.startsWith("tools/"))).toEqual([...runtimeTools].sort());
    expect(files.filter(path => /(?:^|\/)(?:git(?:-[\w-]+)?|ssh(?:-[\w-]+)?)(?:\.(?:exe|cmd|bat))?$|\.test\.ts$/i.test(path))).toEqual([]);
    expect(existsSync(join(slot, "tools/acceptance-git-fixture.ts"))).toBe(false);
    expect(existsSync(join(slot, "backend/mrl/acceptance.test.ts"))).toBe(false);
    mkdirSync(state);
    const run = (...args: string[]) => {
      const child = Bun.spawnSync([process.execPath, "--no-env-file", "--no-install", ...args], {
        cwd: slot, windowsHide: true, stdout: "pipe", stderr: "pipe", timeout: 30_000,
        env: {
          PATH: "", Path: "", SystemRoot: process.env.SystemRoot, TEMP: temp, TMP: temp, TMPDIR: temp, HOME: temp,
          MAO_STORAGE_MODE: "local", MAO_CONTAINER_RUNTIME: "local", MAO_NODE_ROOT: join(temp, "node"),
          FACTORY_ROOT: state, FACTORY_DB_PATH: join(state, "factory.db"), BUSINESS_DB_PATH: join(state, "factory.db"),
        },
      });
      if (child.exitCode !== 0) throw new Error(new TextDecoder().decode(child.stderr));
      return new TextDecoder().decode(child.stdout);
    };
    run("tools/prompt-index.ts", "--check");
    expect(JSON.parse(run("tools/execution-node.ts", "check", "https://manager.invalid"))).toMatchObject({ protocol: "mao.execution/1" });
    expect(JSON.parse(run("backend/src/cli.ts", "runtime", "doctor"))).toMatchObject({
      provider: "local", health: { available: true }, git: {
        engine: "typescript", core: true, capabilities: features, remoteChecked: false,
        transports: { http: { available: true }, ssh: { available: true, requires: ["host-key-pin", "signer"] } },
      },
    });
  } finally { rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }); }
});
