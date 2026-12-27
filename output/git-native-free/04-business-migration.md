# 业务链路迁移审计与无原生 Git 改造清单

## 1. 目标和边界

目标是让 MAO 的生产运行时完全不依赖系统 `git`、`git.exe`、Git Credential Manager、`ssh` 命令或 Git 子进程。TypeScript Git 实现需要承担以下能力：

- 本地仓库对象、引用、提交、树、blob、tag 和 pack
- bundle 导入导出和归档
- refs 原子更新、快进检查和祖先查询
- Smart HTTP upload-pack 和 receive-pack
- HTTPS PAT、GitHub App、GitLab OAuth
- 远端 fetch、push、ls-remote
- Registry、备份、候选工作区、发布和 Git 网关的仓库操作
- 现有安全策略、CAS、Ledger、权限和并发边界

测试脚本可以继续使用原生 Git 生成 fixture，部署检查也可以检测系统环境。生产 `backend/src` 和 `backend/runtime` 不得调用或探测原生 Git。

## 2. 生产调用链审计

### 2.1 项目来源

#### `backend/src/source-fetcher.ts`

当前行为：

- `git()` 调用 `Bun.which("git")`，再调用 `resolveGitExecutable()`
- `clone()` 通过 `runner([git, "clone", ...])` 拉取仓库
- 再通过 `git -C checkout rev-parse HEAD` 得到 commit
- Git 不可用时只允许标准 GitHub URL 走 ZIP archive
- PAT 身份通过 `GIT_CONFIG_*` 传给原生 Git

替代方案：

- 新增 `GitRemoteClient.fetch(url, credentials, options)`
- 远端客户端完成 `ls-refs`、fetch packet 解析、pack 接收和仓库写入
- `GitRepository` 将 pack 解包到本地对象库，建立远端跟踪 refs
- revision 由本地 refs 和 commit 对象直接读取
- 身份凭据改为 `Authorization` 请求头，不生成 `GIT_CONFIG_*`
- GitHub ZIP 只能保留为明确的无历史 archive source 模式，不得作为“没有 Git 的主要 Git 实现”

必须保留：

- `identityResolver(url, preferredId)`
- 只针对当前远端尝试身份
- 成功后调用 `identitySuccess`
- clone 失败时清理临时对象和 refs，不污染缓存

#### `backend/src/project-source-mounts.ts`

当前行为：

- 没有 `SourceFetcher` 时直接执行 `git clone`
- 通过 `git rev-parse` 填充 source facts

替代方案：

- 删除 `resolveGitExecutable` 和 `runCommand([git, ...])`
- 强制使用 `SourceFetcher` 或注入 `GitSourceProvider`
- 将 `cloneRepositories` 解释为“是否允许网络 fetch”，不再解释为是否启动 Git
- 使用 `SourceFetchResult.revision`, `digest`, `checkout`, `tool`
- 对本地已缓存仓库只读取 `.mao-source.json` 和 GitRepository refs，不启动外部命令

### 2.2 Git 网关和历史投影

#### `backend/src/git-projection.ts`

当前行为：

- `GitProjection.with()` 先检查 `Bun.which("git")`
- `run()` 启动 Git 子进程
- `service()` 调用 `git-upload-pack` 或 `git-receive-pack`
- `snapshot()` 调用 `for-each-ref`, `merge-base`, `bundle create`
- `validateHistory()` 调用 `fsck`, `rev-list`, `cat-file`
- `ancestry()` 调用 `log`
- `importTree()` 调用 `diff-tree`, `cat-file`
- `copyHistory()` 调用 `pack-objects`, `index-pack`
- `exportRevision()` 调用 `read-tree`, `hash-object`, `update-index`, `write-tree`, `commit-tree`

替代方案：

- `GitProjection` 保留安全策略、CAS 和 Ledger 逻辑
- 内部使用 `GitRepository` 实例，不再暴露命令字符串
- `service()` 交给 `GitSmartServer`，直接从对象库读取和生成 pkt-line
- `snapshot()` 读取 refs，检查保护规则，调用 `createBundle`
- `validateHistory()` 调用对象图遍历，并对 tree path、blob 内容执行现有敏感信息检查
- `ancestry()` 使用 commit graph 遍历，保留拓扑顺序和 parent 顺序
- `importTree()` 使用 commit/tree diff API
- `copyHistory()` 复制可达对象集合，必要时重新生成 pack
- `exportRevision()` 使用 tree builder 和 commit builder，不依赖 index 文件

#### `backend/src/git-gateway.ts`

当前行为：

- `GET /api/v1/git/repositories` 返回 `gitAvailable: Boolean(Bun.which("git"))`
- smart HTTP 请求通过 `GitProjection.with`

替代方案：

- 删除 `gitAvailable` 或改成 `nativeGit: false` 的固定兼容字段
- 可增加 `gitEngine: "typescript"`，用于诊断和升级核对
- `/git/<repo>.git` 保持兼容协议，服务端仅使用 TypeScript pack 和协议实现
- `GIT_TOOL_REQUIRED` 改为不再产生。协议/对象错误使用现有 `GIT_OPERATION_FAILED`、`GIT_OBJECT_INVALID` 等错误码

### 2.3 配对主机 Git transfer

#### `backend/src/host-git-pack.ts`

当前行为：

- `hostTransfer()` 的默认 `network` 是 `git.run`
- fetch/push 依赖 `GitProjection.run()` 执行 `ls-remote`, `fetch`, `rev-parse`, `pack-objects`, `index-pack`, `update-ref`, `merge-base`, `push`

替代方案：

- `GitNetwork` 改成 `GitRemoteClient` 方法集合，而不是命令回调
- `observe` 调用 `remote.listRefs`
- `fetch` 调用 `remote.fetchRefs`
- `pack` 直接从对象库生成
- push 先执行本地 `updateRef` 和 ancestry 检查，再调用 `remote.pushRefs`
- 现有 chunked CAS transfer 只负责传输 pack bytes，不负责解析命令

配对主机的 `manager`, `ssh-agent`, `deploy-key` 不能再委托给 Git Credential Manager 或 `ssh`。每种登录方式必须有显式 TypeScript transport，或在暂不支持时明确返回 `GIT_TRANSPORT_UNSUPPORTED`。

### 2.4 linked Git bundle

#### `backend/src/archive-linked-git.ts`

当前行为：

- 有 Git 时使用 `GitArchive` 子进程
- 无 Git 时仅对 bundle 使用 `readGitBundle` 的本地路径
- 通过 `cat-file --batch`, `bundle list-heads`, `bundle unbundle`, `update-ref`, `bundle create` 完成重写

替代方案：

- 统一使用 `LocalMachineGit`/`GitRepository`
- 读取 bundle 后得到 refs 和 object map
- 用对象图递归重写 commit、tree、blob
- 生成新的 bundle，不落地调用 Git
- 允许 arbitrary refs 的仓库模式，不能复用只允许 `refs/heads` 和 `refs/mao` 的 Machine 专用校验器
- 继续保留 metadata path、author/committer、JSON blob 凭据替换检查

### 2.5 备份和恢复

#### `backend/src/backup.ts`

当前 Git 命令：

- `rev-parse --is-bare-repository`
- `rev-parse --absolute-git-dir` / `--show-toplevel`
- `rev-parse --show-object-format`
- `symbolic-ref HEAD`
- `rev-parse HEAD`
- `bundle create --all HEAD`
- `bundle list-heads`
- `init --bare`
- `bundle verify`
- `fetch` bundle 到恢复仓库
- `symbolic-ref`, `reset --hard`, `checkout --detach`
- `for-each-ref`, `rev-parse HEAD`

替代方案：

- `GitRepository.open(path)` 检查仓库格式和 root identity
- `repository.objectFormat` 返回 `sha1` 或 `sha256`
- `repository.headSymbolicRef()`、`resolve("HEAD")`
- `repository.createBundle({ refs: "all", includeHead: true })`
- `parseBundle` 和 `validateReachableObjects` 替代 `bundle verify`
- 恢复时将 bundle 对象写入目标仓库，原子写 refs 和 symbolic HEAD
- 工作树恢复使用 `checkoutTree(commit, target)`，不通过 reset/checkout
- 备份开始和结束仍需读取 HEAD、symbolic ref、refs，变化时返回 `BACKUP_BUSY`

注意：现有 `machine-git-pack.ts` 主要面向 SHA-1 Machine Git。Registry 备份已经允许 SHA-256，需要先确定 SHA-256 object id、pack header、bundle 校验和的实现边界。如果第一阶段只支持 SHA-1，必须在生产入口显式拒绝 SHA-256，并提供可验证的迁移错误。

### 2.6 Registry Epoch 和 Snapshot

#### `backend/src/legacy/registry-epochs.ts`

当前命令：

- `rev-parse --is-inside-work-tree`
- `rev-parse --verify <commit>^{commit}`
- `archive --format=tar <commit>`
- `rev-parse <commit>^{tree}`
- `update-ref --stdin`
- `rev-list --parents -n 1`
- `diff --name-only --no-renames -z`
- `verify-commit`

替代方案：

- `GitRepository.openWorkingTree(registry)`
- `resolveCommit(reference)` 支持完整 OID、ref 和 `^{commit}` 语义
- `archiveTree(commit)` 由 TypeScript tar writer 或直接 tree extraction 完成
- `commitTree(commit)` 返回 tree OID
- `updateRefsAtomic(commands)` 提供 compare-and-swap
- `commitParents(commit)` 返回 parent 顺序
- `diffPaths(before, after, {renames:false})`
- 签名验证必须由独立 `GitSignatureVerifier` 完成。若当前系统没有签名实现，不得把 `verify-commit` 当成成功，必须返回 `REGISTRY_SIGNATURE_UNSUPPORTED`

#### `backend/src/legacy/async-registry-snapshots.ts`

当前命令是 `git archive` 将 commit 转换为临时 tar。替代方案是直接读取 commit tree，逐文件写入 stage，并保持路径安全验证。CAS digest 和数据库冻结事务保持不变。

### 2.7 Changesets 和 Candidate Workspace

#### `backend/src/legacy/changesets.ts`

当前命令包括 `rev-parse`, `archive`, `update-ref`, `rev-list`, `diff`, `verify-commit`。替代方案是复用 Registry `GitRepository`，把引用更新包进统一 compare-and-swap helper，并保留现有 timeout、错误码、事件和 epoch pointer 语义。

#### `backend/src/factory-source-candidates.ts`

当前命令包括 `init --bare`, `cat-file -e`, 本地 `fetch`, `rev-parse`, `update-ref`, `ls-tree`, `show`, `hash-object`, `read-tree`, `update-index`, `write-tree`, `commit-tree`。

替代 API：

- `GitRepository.openOrInitBare`
- `hasObject(baseCommit)`, `copyReachableFrom(sourceRepo, [baseCommit])`
- `readRef`, `compareAndSwapRef`
- `readTreeFile(ref, path)`、`readBlob`
- `writeBlob`
- `TreeEditor.apply(edits, baseTree)`
- `createCommit({tree, parents, message, author, committer})`

原子顺序为对象写入、ref CAS、SQL receipt。对象写入失败或 ref 竞争不能产生成功回执。`read-tree --empty` 的共享 index 改成每个 `TreeEditor` 实例的内存状态。

### 2.8 Release Builder

#### `backend/src/factory-release-builder.ts`

当前命令包括 `rev-parse` 检查 sourceRef 和 revision、`for-each-ref`、`rev-list`、`diff-tree`、`archive --format=tar`。

替代方案：

- `resolveCommit(repository, revision/sourceRef)`
- `refsPointingAt(revision, "refs/candidates")`
- `commitParents`, `diffPaths`
- `exportTreeTar` 或直接 source tree materialization
- `SourceReleaseRegistration.git` 改成 repository path/config，禁止保存可执行文件路径
- `registeredCandidate`、`authorizeSource`、`authorizeCandidate` 统一使用仓库读模型

### 2.9 Registry status API

`backend/src/async-server.ts` 当前用 `Bun.which("git")` 和 `git -C registry rev-parse HEAD` 做健康检查。替代方案是 `GitRepository.openWorkingTree(registry).resolve("HEAD")`，状态显示 `engine: "typescript"`，损坏时返回可诊断原因。

## 3. 统一 TypeScript Git API

建议新增 `GitRepository`、`GitRemoteClient`、`GitSmartServer` 三层。仓库 API 至少包括 refs、对象读写、resolve、commit/tree、祖先、history、diff、tree file、commit builder、bundle、checkout/archive。必须区分 Machine 专用 refs 校验、通用 refs 校验、object format、bare/working tree、内存临时仓库和持久仓库。

## 4. 事务、并发和安全要求

- 对象写入幂等，ref 更新 compare-and-swap
- bundle 导入先校验 pack checksum、对象类型和闭包，再发布 refs
- checkout 拒绝 symlink、特殊文件、`.git`、路径穿越和保留路径
- SQL Ledger 和 Git ref 不假设跨存储原子，使用预写对象、SQL 锁/CAS、发布 refs、写 receipt 的顺序
- PAT 不写入 repo config、bundle、日志或异常
- redirect、host 变化和不匹配的远端 URL 必须拒绝
- SSH transport 若未实现必须显式失败，不能回退系统 ssh

## 5. 分阶段实施

1. 接口冻结和生产入口禁用 Git 探测
2. 通用本地对象、refs、diff、bundle、archive
3. Smart HTTP client/server 和 HTTPS 身份
4. 迁移 source fetch、gateway、host transfer
5. 迁移 Registry、backup、candidate、release
6. 实现 SSH agent、deploy key、host key transport
7. 删除 `backend/runtime/git.ts`、命令 wrapper 和可执行文件配置

## 6. 受影响测试和验收

现有重点测试包括 `source-fetcher.test.ts`、`git-gateway.test.ts`、`host-git.test.ts`、`backup.test.ts`、`registry-epochs.test.ts`、`changesets.test.ts`、`factory-maintenance.test.ts`、`git-projection.test.ts`、`machine-development.test.ts`、`web-runtime-settings.test.ts`。

建议新增 `git-repository.test.ts`、`git-pack-roundtrip.test.ts`、`git-smart-http.test.ts`、`git-remote-auth.test.ts`、`git-native-free-policy.test.ts`、`git-sha256.test.ts` 和 `git-concurrency.test.ts`。

关键验收是清空 PATH 且没有 Git/ssh 时后端仍能启动，GitHub/GitLab PAT clone/fetch/push 通过，内部 Smart HTTP 能被普通 Git 客户端访问，Registry/backup/restore/candidate/release 全链路通过，且生产源码不再探测或启动原生 Git。

## 7. 规格和文档更新

需要更新 `docs/en/runtime.md`、`docs/zh-CN/runtime.md`、`docs/zh-CN/git-history.md`、`spec/system/machine-development.md`、`spec/system/execution-plane.md`、`spec/system/backup.md`、`spec/system/testing.md` 和 `spec/system/README.md`。文档应删除“私有源或 Registry 可能需要 Git”的旧描述，改为 TypeScript Git 引擎、transport 能力和明确的不支持错误。

## 8. 风险和决策点

- SHA-256 Registry object format 必须完整实现或显式阻止并提供迁移工具
- `verify-commit` 需要独立签名验证，普通 commit 解析不能替代
- Smart HTTP 必须用真实 Git 客户端进行兼容测试
- SSH agent、deploy key、host key 是独立子项目，不能通过临时调用 ssh 兼容
- candidate workspace 需要内存 TreeEditor，不能复用共享 index 文件
- pack/delta/bundle 入口都要有内存、磁盘和时间上限
- 旧 Git 仓库迁移必须校验对象闭包、refs 和 object format，不能只复制工作树
