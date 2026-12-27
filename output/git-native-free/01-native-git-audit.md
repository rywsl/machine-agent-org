# Native Git dependency audit

## Scope and conclusion

This is the pre-migration audit of `backend/src`, `backend/runtime`, `tools`, `backend/tests`, `deploy`, and `spec`. For verified results, see [the implementation matrix](08-implementation-closure-matrix.md).

The product runtime still has direct dependencies on the native `git` executable. The existing TypeScript implementation (`LocalMachineGit` and `machine-git-pack.ts`) covers part of Machine Git, but it is not the default backend for source fetching, the Git gateway, Registry, backup, release preparation, or host transfers.

Removing `runtime/git.ts` alone is insufficient. The replacement must include a repository core, Smart HTTP transport, Registry/backup adapters, and a real SSH transport before the product can claim to have no Git or SSH process dependency.

## Production dependencies

### Source fetching

`backend/src/source-fetcher.ts`

- Imports `resolveGitExecutable`.
- `private git()` chooses `options.gitExecutable` or `Bun.which("git")`.
- `fetchInternal()` chooses native clone when Git is present and GitHub ZIP only when Git is absent.
- `clone()` starts `git clone --depth 1 --no-tags` and `git -C <checkout> rev-parse HEAD`.
- Git identities are converted into `GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_0`, and `GIT_CONFIG_VALUE_0`.

This means private GitHub, GitLab, and self-hosted GitLab still require native Git. The no-Git path only supports canonical public GitHub archives and has no history.

`backend/src/project-source-mounts.ts`

- Imports `resolveGitExecutable` and creates a direct clone fallback when no `SourceFetcher` is injected.
- The fallback runs `git clone` and `git -C ... rev-parse HEAD`.
- This is a bypass around identity resolution, cache handling, and the new identity API.

Priority: P0. `SourceFetcher` must be the only repository-source implementation. The fallback must use the TypeScript transport and materializer.

### Git gateway and projection

`backend/src/git-projection.ts`

- `GitProjection.with()` rejects when `Bun.which("git")` is false.
- `run()` starts `resolveGitExecutable()`.
- Production operations include `init`, `bundle unbundle/create`, `update-ref`, `fetch`, `ls-remote`, `push`, `merge-base`, `fsck`, `rev-list`, `cat-file --batch`, `log`, `diff-tree`, `pack-objects`, `index-pack`, `hash-object`, `read-tree`, `update-index`, `write-tree`, and `commit-tree`.
- `service()` implements Git smart services by delegating upload-pack and receive-pack to the executable.

This is the central replacement point. Keep the current authorization, path checks, secret scanning, CAS writes, and ref protection. Replace command execution with typed repository and protocol APIs.

`backend/src/git-gateway.ts`

- `/api/v1/git/repositories` returns `gitAvailable: Boolean(Bun.which("git"))`.
- Smart Git requests use `GitProjection.with()`.

`gitAvailable` must describe the built-in TypeScript core or be replaced by a transport capability object. It must not expose PATH state.

### Machine Git

`backend/src/machine-git.ts`

- Imports `resolveGitExecutable`.
- The constructor defaults `hasGit` to `Boolean(Bun.which("git"))`.
- Normal operation uses native Git whenever it is installed. `LocalMachineGit` is only selected when `hasGit` is false or callers pass `false` explicitly.

`backend/src/machine-git-local.ts` and `backend/src/machine-git-pack.ts` already provide useful primitives:

- loose objects and SHA-1 validation
- commits, trees, blobs, refs, ancestor traversal
- pack v2/v3 reading and delta application
- bundle parsing and generation
- tree patching and file materialization

Missing or restricted capabilities include generic ref namespaces, symbolic HEAD, atomic multi-ref transactions, pack generation compatible with Git clients, shallow/filter negotiation, tag policy, archive output, and explicit SHA-256 object format handling.

Priority: P0. `MachineGit` must always use the TypeScript implementation. The `hasGit` switch and native branch should be removed after parity tests pass.

### Registry and legacy governance

`backend/src/legacy/registry-epochs.ts`

- `EpochStore.open()` checks for `.git` and starts Git for `rev-parse --is-inside-work-tree`.
- Its private `git()` starts `git -C`.
- `verify()` uses `rev-parse`.
- `expand()` uses `git archive` and Bun Archive.
- `buildVerified()` uses `rev-parse ...^{tree}`.
- `syncRefs()` uses `update-ref --stdin`.
- `adopt()` uses `rev-list`, `diff --name-only`, and `verify-commit`.

`backend/src/legacy/changesets.ts`

- Starts `git -C` and uses `rev-parse`, `update-ref`, `rev-list`, `diff`, and commit operations.
- Injects `GIT_AUTHOR_*` and `GIT_COMMITTER_*` environment variables.

`backend/src/legacy/async-registry-snapshots.ts`

- Starts `git archive --format=tar` for a selected commit.

Registry should open a TypeScript repository, materialize commit trees directly, and perform atomic ref updates through the repository API. Commit signatures need a separate explicit verifier. Archive generation should use a TypeScript tree-to-tar writer or direct materialization.

Priority: P0 for epoch/snapshot startup, P1 for changeset compatibility.

### Backup and restore

`backend/src/backup.ts`

- Imports `resolveGitExecutable` and wraps native Git in `git()`.
- Backup calls `rev-parse`, `symbolic-ref`, `bundle create`, and `bundle list-heads`.
- Verification calls `init`, `bundle verify`, and `bundle list-heads`.
- Restore calls `init`, `fetch`, `symbolic-ref`, `reset --hard`, `checkout`, `for-each-ref`, and `rev-parse`.

The existing bundle primitives can replace most of this. Backup manifests should record object format, HEAD, refs, and bundle digest directly. Restore should populate the TypeScript repository and materialize a worktree without `reset` or `checkout`.

Important gap: the backup code accepts SHA-256 Git object format, while the current TypeScript pack implementation is primarily SHA-1/20-byte based. The migration must either implement SHA-256 Git object format or reject it with a stable, documented error and migrate existing data.

Priority: P0 for distribution, with SHA-256 as a separate compatibility milestone.

### Linked Git archive

`backend/src/archive-linked-git.ts`

- `GitArchive` starts native Git for bundle listing, unbundle, object reads, ref updates, and bundle creation.
- The module already has a pure TypeScript branch when `Bun.which("git")` is false.

This is a low-risk first migration. Always parse the bundle into an object graph, rewrite objects in memory, and emit a bundle with `gitBundle()`. Delete the `GitArchive` subprocess implementation.

Priority: P0, low risk.

### Source candidate workspaces

`backend/src/factory-source-candidates.ts`

- `reg.git` is used as an executable path.
- The constructor runs `git init --bare`.
- The class uses `cat-file`, `fetch`, `rev-parse`, `update-ref`, `ls-tree`, `show`, `hash-object`, `read-tree`, `update-index`, `write-tree`, and `commit-tree`.

Replace this with a TypeScript bare repository. Candidate edits should use tree reads, blob writes, tree patching, commit creation, and atomic refs. Source-to-candidate transfer should copy validated objects between repositories instead of invoking `git fetch`.

Priority: P1 after repository core.

### Source release builder

`backend/src/factory-release-builder.ts`

- `SourceReleaseRegistration.git` is a required absolute executable path.
- Validation requires this path.
- Authorization and candidate checks use `rev-parse`, `for-each-ref`, `rev-list`, and `diff-tree`.
- Release preparation resolves a commit with `rev-parse` and creates `source.tar` with `git archive`.
- The generic `command()` function must remain for Podman or other real external commands, but Git arguments must be removed from it.

Change `git` from executable-path configuration to repository configuration. Use the repository API for commit checks and candidate ancestry. Use a TypeScript tree materializer and tar writer for the source archive.

Priority: P0/P1 because release packaging is part of distribution.

## Host credentials and SSH

`backend/src/git-connections.ts`

- `hostGitEnv()` configures Git Credential Manager with `credential.helper=manager`.
- It configures SSH through `GIT_SSH_COMMAND` and `SSH_AUTH_SOCK`.
- Token and OAuth credentials are also expressed as Git environment configuration.

`backend/src/host-git.ts` and `backend/src/host-git-pack.ts` keep the host service protocol but eventually call `GitProjection.run()`.

`backend/src/host-git-deploy.ts`

- Validates deploy key files.
- `deployGitEnv()` creates a `GIT_SSH_COMMAND` invoking system `ssh`.

The pure TypeScript target needs explicit transport providers:

- HTTPS public/token/OAuth transport using `fetch` and Authorization headers.
- SSH deploy-key transport with packet framing, key exchange, host-key validation, userauth, and signed requests.
- SSH-agent transport using the agent protocol, without launching `ssh`.
- A clear `GIT_TRANSPORT_UNSUPPORTED` error during intermediate rollout. Never silently fall back to native Git.

Until SSH is implemented, the product cannot honestly claim that all Git paths are native-free because deploy-key and ssh-agent modes remain part of the existing contract.

## Capability and packaging dependencies

`backend/runtime/git.ts` resolves `git` and Git for Windows paths. It must be deleted or reduced to a TypeScript repository factory.

`backend/src/execution-model.ts` advertises `executable.git` from `localCapacity()`. Replace this with built-in capability names such as `capability.git-core` and `capability.git-http`.

`backend/src/async-server.ts` probes `Bun.which("git")` and starts `git -C registry rev-parse HEAD` for status. Use repository open/head APIs.

`tools/external-acceptance-paths.ts` intentionally identifies direct Git process tests as external acceptance. This policy is useful for interoperability tests, but it must never be used to justify production Git processes.

`tools/verify-local.ts` already checks that an isolated PATH has no `git`, `ssh`, `docker`, `podman`, and related tools. Keep this check and extend it to source clone, gateway, Registry, backup, and release smoke tests.

## Test and fixture classification

Native Git is used in fixtures and interoperability tests including:

- `tools/acceptance-git-fixture.ts`
- `tools/m17-witness.ts`
- `backend/tests/async-kernel.test.ts`
- `backend/tests/backup.test.ts`
- `backend/tests/changesets.test.ts`
- `backend/tests/factory-maintenance.test.ts`
- `backend/tests/git-gateway.test.ts`
- `backend/tests/m17-witness.test.ts`
- `backend/tests/registry-epochs.test.ts`
- other tests that call `Bun.spawn(["git", ...])`

These can remain in a separate interoperability suite. Core TypeScript tests must run with an empty PATH. Add a native-free suite that fails if production source contains `Bun.which("git")`, `resolveGitExecutable`, Git process spawns, `GIT_SSH_COMMAND`, or `credential.helper=manager`.

## Migration phases

### Phase 0: contracts and limits

Define `GitRepository`, `GitObjectStore`, `GitRefStore`, and `GitTransport`. Define error codes, object-size/decompression limits, ref transaction semantics, and a SHA-1/SHA-256 support matrix.

### Phase 1: repository core

Extract and extend `LocalMachineGit` and `machine-git-pack.ts`. Add generic refs, symbolic HEAD, atomic updates, commit/tree readers, ancestry, diff, materializer, bundle import/export, and object verification. Make `MachineGit` always use this core. Convert `archive-linked-git`.

### Phase 2: Smart HTTP

Implement pkt-line, advertisement, upload-pack, receive-pack, side-band, pack transfer, shallow negotiation, report-status, fetch, and push. Feed credentials as headers from the vault. Migrate `SourceFetcher`, `GitProjection`, `GitConnections`, `HostGit`, and gateway routes.

### Phase 3: Registry, backup, and release

Migrate `EpochStore`, async snapshots, changesets, backup/restore, source candidates, and release builder. Replace `git archive` with a TypeScript materializer and tar writer. Remove executable-path fields from configuration and docs.

### Phase 4: SSH

Implement SSH transport, deploy-key signing, SSH-agent protocol, host-key policy, and Linux/macOS/Windows fixtures. Remove Git Credential Manager and `GIT_SSH_COMMAND` plumbing.

### Phase 5: removal and distribution proof

Delete `backend/runtime/git.ts`. Remove all production Git probes and spawns. Run service startup, source clone, gateway clone/push, Registry, backup, restore, and release smoke tests with `PATH=""`. Keep native Git only in clearly separated interoperability fixtures.

## Acceptance criteria

- No production file under `backend/src` or `backend/runtime` contains native Git probes or process launches.
- No production path emits `GIT_CONFIG_*`, `GIT_SSH_COMMAND`, or Git Credential Manager settings.
- `PATH=""` startup and all core Git workflows pass.
- GitHub, GitLab, and self-hosted GitLab PAT clone/fetch/push pass.
- Internal `/git/*.git` remains compatible with ordinary Git clients.
- Registry, backup, candidate workspace, and release packaging pass without native Git.
- SSH deploy-key and ssh-agent modes either work through TypeScript transport or are removed from the supported contract with explicit migration documentation.
- Release artifacts do not require `git`, `git.exe`, `ssh`, or Git Credential Manager.
