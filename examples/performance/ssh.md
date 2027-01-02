# Frame difference via an SSH Machine

On 2027-01-02 the Windows control plane transferred a bounded benchmark project to a disposable Ubuntu 22.04 OpenSSH server in WSL. The same 512 × 512 grayscale frame pair produced a sum of absolute pixel differences of **22,363,481** on both hosts. Both classified the frame as changed at a threshold of 30 per pixel.

Keep the existing local implementation for this workload. The local median was **0.3232 ms**, compared with **17.686721 ms** of computation per sample on the remote Python interpreter. One end-to-end invocation of the remote benchmark took **259.6478 ms**, excluding project transfer. The invocation includes one warmup and seven samples. It cannot be compared directly to a single local iteration. These measurements describe this host pair, implementation and input size only. They do not establish an SSH overhead for other hardware or an optimization suitable for production.

## Replay

From a Windows PowerShell at the repository root, use a non-root Ubuntu WSL account with Bun at `/usr/local/bin/bun`, OpenSSH server, `ssh-keygen`, Python 3 and WSL localhost forwarding enabled.

```powershell
$env:MAO_TEST_WSL = "Ubuntu-22.04"
bun --no-env-file test --preload ./tools/test-windows.ts --timeout=90000 ./backend/tests/ssh-performance-external.test.ts
```

The test emits one `MAO_SSH_PERF` JSON record. A new run produces new keys, identifiers, digests of timing data and measured durations. It makes no assertion about which implementation must be faster.

## Measured run

The test used Windows x64 Bun 1.5.0, Ubuntu x86_64 Python 3.10.12 and a shared Intel Core i7-12700H. The project contains a fixed workload identifier followed by two 262,144-byte frames. Data generation starts with seed 42 and uses the high byte of each successive 32-bit linear congruential value, matching the motion example. Each host warmed up once and measured seven single-threaded calls. Timing includes the local reference's input checks. The remote kernel times exclude process startup, SSH, loading the bundle and checking its digest.

| Measurement | Observed value |
| --- | --- |
| Windows reference samples, ms | 0.7182, 0.4933, 0.3257, 0.3165, 0.3117, 0.3232, 0.3228 |
| Linux remote samples, ns | 16607414, 18978599, 17362442, 17686721, 18407859, 17312365, 18211007 |
| Remote process peak RSS | 13,876 KiB |
| Upload, lost acknowledgment, refusal to run and read-only reconciliation | 492.5319 ms |
| Remote manifest check through returned result verification | 252.1265 ms |
| Engineering command through durable Machine receipt | 259.6478 ms |

The measurements came from the working tree based on `3b821bad`. The following identifiers link the evidence from this run. The fixture database and temporary server are discarded at teardown.

| Evidence | Value |
| --- | --- |
| Machine receipt | `ssh-receipt:640bf58f-dfd2-441c-851a-7cfc3dce1965` |
| Project transfer | `ssh-transfer:72cf7975-1ed6-428a-ab55-8b261dc19704` |
| Professor run snapshot | `sha256:f35a36f09ede1ae0aaf0d27f5045baa0ec83cd940143a2a2da265a65d4321106` |
| Source archive revision 1 | `sha256:cb13bd0bc41149798f82c19b09d0045790a43a56525114b8cd139d13a6f762f5` |
| Dataset | `sha256:bd00ae30410bc3371d3ea8f2d55cd424d3e118b86d2ccbeee6322be2891ceefa` |
| Fixed remote runner | `sha256:89dc1de0e91d371070b1a9be175f41327740ff4d3ca3ef67e4cf22f63cb8a84e` |
| Returned measurement | `sha256:74e49916b4237b62bf5276b96d056f85c5a325518e76c8fee2cc8a99b88c97e6` |

## Execution and recovery

The test starts a durable `professor.perf` run and calls the engineering dispatcher. The host resolves the approved Operator script for `project.upload` and `ssh.machine.call`. The latter only accepts a verified transfer and a bound `perf.benchmark` skill. The stored project environment must be ready, enabled and match the development or test revision. The Machine reads the detached manifest and runs a fixed Python program in isolated mode with CPU and address-space limits. Uploaded bytes cannot supply code, imports, arguments or a destination path. The host compares the returned business result against its own computation before recording an `ssh_benchmark` measurement linked to the Machine receipt and Professor snapshot.

The server performed a real atomic rename. A test hook dropped its acknowledgment. The unresolved transfer blocked benchmark execution. A digest and size query then verified the transfer without another write. Reusing the successful benchmark request returned the original receipt with no second remote execution. Disabling the development binding blocked access. Stopping the test SSH daemon produced a durable failed receipt on a new request.

The Professor runtime, local encrypted Vault, SSH channel, filesystem, Python process and timing measurements are real. The Professor executor, project source resolver, Operator authorization callbacks and lost acknowledgment are test-controlled. This exercise did not call an LLM, promote a script, modify a production host or test a WAN or GPU.
