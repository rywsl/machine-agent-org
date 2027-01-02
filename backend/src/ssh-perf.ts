import { createHash } from "node:crypto";

const frameBytes = 512 * 512;
const header = Buffer.from("MAO/frame-delta/v1\n");
const digest = (input: Uint8Array | string) => "sha256:" + createHash("sha256").update(input).digest("hex");

/** A bounded declarative benchmark project. The bundle cannot supply code,
 * commands, imports or a filesystem path. Both hosts evaluate identical bytes. */
export function frameDeltaBundle(first: Uint8Array, second: Uint8Array): Uint8Array {
  if (first.length !== frameBytes || second.length !== frameBytes) throw new Error("SSH_PERF_PROJECT_INVALID");
  return Buffer.concat([header, first, second]);
}

export function frameDeltaReference(bundle: Uint8Array) {
  if (bundle.length !== header.length + 2 * frameBytes || !header.equals(bundle.subarray(0, header.length))) throw new Error("SSH_PERF_PROJECT_INVALID");
  let sad = 0;
  for (let p = header.length; p < header.length + frameBytes; p++) sad += Math.abs(bundle[p]! - bundle[p + frameBytes]!);
  return { pixels: frameBytes, sad, changed: sad > 30 * frameBytes };
}

// This fixed program executes only on an authorized development/test SSH
// Machine. The only arguments are the bound bundle path and SHA-256 digest.
export const remoteFrameDelta = String.raw`import hashlib,json,os,resource,sys,time
resource.setrlimit(resource.RLIMIT_CPU,(4,4))
resource.setrlimit(resource.RLIMIT_AS,(100663296,100663296))
head=b"MAO/frame-delta/v1\n"
n=512*512
with open(sys.argv[1],"rb") as stream:
    data=stream.read(len(head)+2*n+1)
if len(data)!=len(head)+2*n or not data.startswith(head) or hashlib.sha256(data).hexdigest()!=sys.argv[2]:
    sys.exit(2)
a,b=data[len(head):len(head)+n],data[len(head)+n:]
def compute():
    return sum(abs(x-y) for x,y in zip(a,b))
expected=compute()
samples=[]
for _ in range(7):
    start=time.perf_counter_ns()
    sad=compute()
    samples.append(time.perf_counter_ns()-start)
    if sad!=expected:
        sys.exit(3)
print(json.dumps(dict(pixels=n,sad=sad,changed=sad>30*n,samplesNs=samples,python=sys.version.split()[0],arch=os.uname().machine,system=os.uname().sysname,peakKiB=resource.getrusage(resource.RUSAGE_SELF).ru_maxrss)))`;

export function verifyFrameDelta(output: string, bundle: Uint8Array) {
  let result: Record<string, unknown>;
  try { result = JSON.parse(output); } catch { throw new Error("SSH_PERF_RESULT_INVALID"); }
  const expected = frameDeltaReference(bundle);
  if (!result || result.pixels !== expected.pixels || result.sad !== expected.sad || result.changed !== expected.changed) {
    throw new Error("SSH_PERF_DIFFERENTIAL_FAILED");
  }
  const { samplesNs, python, arch, system, peakKiB } = result;
  if (!Array.isArray(samplesNs) || samplesNs.length !== 7 || !samplesNs.every(n => Number.isSafeInteger(n) && n > 0 && n <= 30e9)
    || typeof python !== "string" || !/^3\.\d+\.\d+$/.test(python) || typeof arch !== "string" || !/^[a-zA-Z0-9_-]{1,32}$/.test(arch)
    || system !== "Linux" || !Number.isSafeInteger(peakKiB) || Number(peakKiB) <= 0) throw new Error("SSH_PERF_RESULT_INVALID");
  return {
    workload: "frame-delta/v1", datasetDigest: digest(bundle.subarray(header.length)), runnerDigest: digest(remoteFrameDelta),
    correctness: "equivalent", result: expected, warmup: 1, iterations: samplesNs.length, samplesNs, python, arch, system, peakKiB,
  };
}
