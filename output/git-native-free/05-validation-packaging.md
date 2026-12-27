# Native-Git-Free Validation and Packaging Plan

## Scope

The release target is a MAO runtime whose production control plane, managed Foreman image, Registry maintenance path, backup path, source fetch path, Git gateway and host-transfer path do not require git, git.exe, git-lfs, ssh, SSH agent forwarding or Git Credential Manager.

The repository format remains interoperable. SHA-1 loose objects, pack files, bundles, refs, commits, trees, blobs and Smart HTTP behavior remain readable and writable. No data migration is required.

A release is complete only when all of the following hold.

- Production code under backend/src and backend/runtime never probes or starts a Git executable.
- Shipped Containerfiles do not install Git, Git LFS or an SSH client as an MAO runtime requirement.
- Release registration contains no Git executable path.
- Capacity discovery does not advertise executable.git.
- GitHub, GitLab, self-hosted GitLab, internal Git gateway, Registry, backup, source release and host-transfer flows pass with Git unavailable.
- A process with an empty command PATH completes supported local workflows.
- A static guard blocks any new native-Git dependency.

## Current evidence

Production native-Git entry points found in the repository are:

- backend/src/source-fetcher.ts. Probes Bun.which("git"), runs clone and rev-parse.
- backend/src/project-source-mounts.ts. Direct clone and revision lookup fallback.
- backend/src/git-projection.ts. Starts init, fetch, push, upload-pack, receive-pack, bundle, fsck, rev-list, cat-file, diff-tree, pack-objects, index-pack and commit-tree.
- backend/src/backup.ts. Registry inspection, bundle creation, restore and object-format checks.
- backend/src/archive-linked-git.ts. Uses native Git when present and a local reader only when absent, which creates an implicit optional dependency.
- backend/src/legacy/registry-epochs.ts. rev-parse, archive, update-ref, rev-list, diff and verify-commit.
- backend/src/legacy/async-registry-snapshots.ts. git archive.
- backend/src/legacy/changesets.ts. Candidate and changeset operations.
- backend/src/factory-source-candidates.ts. refs, read-tree, update-index, write-tree and commit-tree.
- backend/src/factory-release-builder.ts. Requires an absolute reg.git path and runs rev-parse and archive.
- backend/src/machine-git.ts. Uses LocalMachineGit only when hasGit is false, while the default probes the host.
- backend/src/async-server.ts. Git probe and constitution revision lookup.
- backend/src/git-gateway.ts. Exposes gitAvailable from the host.
- backend/runtime/git.ts. Resolves git or git.exe from PATH.

Packaging still names Git as a dependency.

- deploy/mao-foreman.Containerfile installs git, git-lfs and openssh-client, runs git lfs install and git --version.
- deploy/README.md requires Git in the release validation image and an absolute git executable in release registration.
- backend/src/execution-model.ts advertises executable.git.
- tools/acceptance-git-fixture.ts and several external tests create fixture repositories with native Git.

Existing reusable TypeScript capability is significant.

- backend/src/machine-git-local.ts handles ordinary loose objects, commits, trees, blobs, refs, bundles and tree traversal.
- backend/src/machine-git-pack.ts handles SHA-1, pack v2/v3 decoding, delta application, bundle parsing and bundle generation.
- backend/src/machine-git-store.ts persists immutable Git bodies and trees in CAS.
- backend/src/git-projection.ts already contains ref, path and secret safety policy.
- backend/src/git-identities.ts already provides PAT identity selection and remote match caching.

## Validation architecture

### Stage A: static policy gate

Add tools/native-git-policy.ts and register it in tools/harness.ts.

Scan shipped production inputs, excluding generated frontend/dist. Report file, line, rule and remediation owner.

Reject:

- resolveGitExecutable and imports from backend/runtime/git.ts
- Bun.which for git or git.exe
- process launches whose executable is git, git.exe, git-lfs, ssh or ssh.exe
- process launches using variables that are declared as Git executable paths
- reg.git, gitExecutable and GIT_SSH_COMMAND as runtime transport substitutes
- command strings containing git clone, git archive, git upload-pack, git receive-pack, git fetch or git push
- Containerfile installation of git, git-lfs or openssh-client
- release schema fields used as executable paths
- executable.git capability advertisements

Use AST checks where possible and regex as a secondary guard. Add fixtures for direct calls, indirect variables, comments, documentation-only examples and external test exceptions. Transitional exceptions must be explicit and removed before the final gate.

### Stage B: no-executable environment

Add tools/verify-native-git-free.ts.

Start a child with an absolute Bun path and an empty temporary PATH. Remove Path on Windows and remove GIT_EXEC_PATH, GIT_SSH, GIT_SSH_COMMAND, GIT_CONFIG_GLOBAL and GIT_CONFIG_SYSTEM.

Run:

1. control-plane startup, health and readiness
2. SourceFetcher against a local TypeScript Smart HTTP fixture
3. Git gateway clone, fetch and push
4. Registry snapshot, epoch and pointer update
5. backup and restore
6. candidate workspace read, edit and commit
7. source release materialization and rollback rehearsal

The test process may install a spawn recorder that rejects Git, SSH and Git LFS executables. The recorder is test-only and is not shipped.

### Stage C: core tests

Add focused tests for a GitRepository API.

Required cases:

- loose object write, read and SHA-1 validation
- commit parsing with multiple parents and message preservation
- tree modes 100644, 100755, 120000 and 160000 where supported
- refs, compare-and-swap updates, delete, packed refs and symbolic HEAD
- ancestor, merge-base and topological history
- diff-tree additions, modifications, deletions and mode changes
- deterministic archive generation with path checks
- bundle create, verify and unbundle
- pack v2/v3 and OFS_DELTA or REF_DELTA chains with expansion limits
- malformed objects, malformed packs, invalid refs, dangling refs and oversized inputs
- restricted paths and secret-content policy

### Stage D: Smart HTTP vectors

Implement a TypeScript fixture server for info/refs, git-upload-pack and git-receive-pack.

Test empty repositories, one commit, branches, merge commits, shallow fetch, wants and haves, fast-forward push, lease rejection and protected refs. Authentication tests must verify PAT headers and prove tokens never enter shell environments or front-end persistence.

### Stage E: business integration

Run targeted suites after each migration slice.

Source preparation must cover GitHub, GitLab and self-hosted GitLab, automatic identity trials, cached match, manual identity, private repositories and explicit archive mode.

Gateway must cover clone, fetch, push, merge, bundle, protected mappings, grants, revocation and CAS restore.

Registry must cover epoch verification, materialization, pointer synchronization, rollback and signed-commit policy.

Candidate and release must cover workspace begin/read/commit, compatibility receipt, archive creation, sealed artifact and rollback.

Backup must cover bundle backup, restore, refs, HEAD, mappings, CAS, corruption, missing object and unreachable object rejection.

Host transfer must use the same TypeScript transport and repository core. If SSH functionality is incomplete, return a stable unsupported-transport error instead of invoking system SSH or Git.

### Stage F: packaging checks

Control-plane image must not install or require Git, Git LFS or an SSH client.

Managed Foreman image must remove Git and Git LFS package installation, git lfs install and git --version. General shell tools may remain for user workloads, but MAO Git operations must never use them.

Release validation image and deploy README must remove Git from the required toolchain. Replace release.git with a repository path and a TypeScript repository service.

Add tests that fail on apt or apk package installation of Git, git lfs install, command -v git, absolute Git registration and documented Git runtime requirements.

### Stage G: cross-platform matrix

Run on Windows, macOS, Linux, Linux rootless container, Windows without Git, macOS without Git and Linux without Git.

Verify path normalization, case sensitivity, atomic ref locking, file modes, temporary cleanup, archive extraction and empty PATH behavior.

## Migration and release phases

### Phase 0: inventory and policy

Deliver the static guard, fixture tests and this plan. No runtime behavior change.

### Phase 1: repository core

Deliver GitRepository, generic refs, archive, bundle and pack APIs. Keep callers unchanged.

### Phase 2: gateway and source fetch

Migrate GitProjection, GitGateway, SourceFetcher and project-source-mounts. PAT HTTP is the first transport. Remove native fallback from these paths.

### Phase 3: maintenance and release

Migrate Registry, backup, archive-linked Git, candidate workspaces, changesets and source release builder. Remove reg.git from registration.

### Phase 4: host credentials

Migrate PAT HTTP first. Add SSH transport only after host-key, deploy-key and agent protocol tests pass. Unsupported transports return explicit errors.

### Phase 5: packaging hard gate

Remove Git from Containerfiles, release images, documentation, capacity and fixtures. Enable the static guard as required validation and run the no-executable matrix.

Each phase is one Conventional Commit and one pushed commit. If a phase fails, revert its commit and restore the prior sealed release slot. Preserve Git object and bundle formats so rollback never needs a data conversion.

## Acceptance matrix

| Area | Required result |
|---|---|
| Static policy | No production probes, process starts, executable paths or package installs |
| Startup | Empty PATH passes health and readiness |
| Source fetch | GitHub, GitLab and self-hosted GitLab PAT access |
| Identity | Automatic attempts, cache, manual override and revoke |
| Smart HTTP | Upload-pack and receive-pack clone, fetch and push |
| Refs | Fast-forward, lease, protected ref and deletion rules |
| History | Ancestry, merge-base, diff-tree, archive, bundle and pack |
| Registry | Epoch, materialization, pointer sync and rollback |
| Backup | Create, verify, restore and corruption rejection |
| Candidate/release | Workspace, commit, receipt, source release and rollback |
| Host transfer | PAT HTTP and explicit unsupported SSH errors |
| Packaging | No Git dependency in control-plane, Foreman or release images |
| Distribution | No Git or SSH required after installation |

## Recommended tests

- backend/tests/git-core.test.ts
- backend/tests/git-pack-roundtrip.test.ts
- backend/tests/git-smart-http.test.ts
- backend/tests/git-native-free-source-fetch.test.ts
- backend/tests/git-native-free-registry.test.ts
- backend/tests/git-native-free-backup.test.ts
- backend/tests/git-native-free-release.test.ts
- backend/tests/native-git-policy.test.ts
- tools/native-git-policy.test.ts
- tools/verify-native-git-free.test.ts

## Required documentation updates

- deploy/README.md
- deploy/mao-foreman.Containerfile
- spec/system/testing.md
- spec/system/backup.md
- spec/system/web-app.md
- spec/system/machine-development.md
- release registration schema and examples
- runtime doctor and capacity documentation

The critical decision is that the TypeScript repository core and TypeScript transports are the only production implementation. Native Git is allowed only in an explicitly external interoperability suite during migration and must be removed before the native-Git-free release.
