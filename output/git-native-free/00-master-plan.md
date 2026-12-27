# MAO 原生 Git 完全替代方案

## 0. 文档目的

本文是后续实现的主设计和验收合同。目标是让 MAO 的生产运行时完全不依赖本机 `git`、`git.exe`、`git-lfs`、`ssh`、Git Credential Manager 或任何 Git 外部 helper。

远端 Git 服务器仍然可以在远端运行 `git-upload-pack` 和 `git-receive-pack`。这不属于 MAO 分发包的本机依赖。

实现必须保持以下产品能力

- GitHub、GitLab 和 GitLab 自托管域名的 HTTPS PAT 访问
- GitHub App 和 GitLab OAuth 访问
- 已登记身份的自动尝试、成功缓存、手动选择和撤销
- 内部 `/git/*.git` Smart HTTP 网关
- Git clone、fetch、push、bundle、历史导入导出和引用保护
- Machine Git、Registry、备份、候选工作区和 source release
- 现有 CAS、Ledger、权限、并发和敏感内容检查
- 现有 SSH agent、deploy key 和主机凭据合同

本方案已进入分阶段实现。生产代码已经完成 TypeScript Git 核心、Smart HTTP、HTTPS PAT、来源获取、Machine/backup、Registry/candidate/release、静态门禁和容器清理。剩余未闭环项仍按本文风险章节单独跟踪，不能把 SSH 基础契约、SHA-256 loose object 或签名格式识别误称为完整协议支持。

## 实现状态记录

- 已完成并推送 Phase 0 的接口、错误边界、native-free policy 和空 PATH harness。
- 已完成并推送 Phase 1 的 SHA-1 repository core、refs CAS、bundle、pack 导入、archive、Machine Git 和 linked archive 迁移。
- 已完成并推送 Phase 2 的 Smart HTTP v0/v1 基础、HTTPS PAT、GitHub/GitLab 来源获取、内部 Git gateway clone/fetch/push 互操作和身份缓存。
- 已完成并推送 Phase 3 的 Registry snapshot、backup/restore、candidate workspace、release archive、SHA-256 loose object 和 SSHSIG 基础验证。
- Phase 4 已提供 deploy-key signer、host-key policy、SSH agent framing、TCP SSH KEX/加密 session、Unix socket fixture 和稳定错误码。直接 SSH Git 的 duplex upload-pack/receive-pack 适配、GitConnections 接线以及 Windows named-pipe 实机证据仍需独立关闭后才能宣布完成。
- Phase 5 的生产源码静态门禁、Containerfile 清理、内置 Git capability 和空 PATH smoke 已接入。测试 fixture 可以显式使用系统 Git，生产运行时禁止探测或启动它。

## 1. 实施前基线

本节保留实施开始前的审计结果，用于说明迁移覆盖范围。运行时当前状态以“实现状态记录”、native-free policy 和各阶段提交为准。

`LocalMachineGit` 和 `machine-git-pack.ts` 已经实现了部分纯 TypeScript 能力，包括 loose object、commit、tree、blob、refs、ancestor、pack v2/v3、OFS/REF delta、bundle 和 Machine 级别的树操作。

生产仍然存在原生 Git 依赖，主要入口如下。

| 模块 | 当前依赖 | 影响 |
| --- | --- | --- |
| `backend/src/source-fetcher.ts` | `git clone`、`git rev-parse`、`Bun.which("git")` | 私有 GitHub、GitLab、自托管 GitLab 需要原生 Git |
| `backend/src/project-source-mounts.ts` | 未注入 SourceFetcher 时直接 clone | 绕过身份、缓存和来源策略 |
| `backend/src/git-projection.ts` | init、fetch、push、upload-pack、receive-pack、bundle、fsck、diff、pack、commit-tree | Git 网关和历史投影的核心依赖 |
| `backend/src/git-gateway.ts` | 暴露 `gitAvailable` | API 状态依赖 PATH |
| `backend/src/machine-git.ts` | 默认探测并使用原生 Git | Machine Git 仍有隐式分支 |
| `backend/src/backup.ts` | rev-parse、bundle、fetch、reset、checkout | 备份恢复依赖 Git |
| `backend/src/archive-linked-git.ts` | 有 Git 时走子进程分支 | 同一能力在不同机器上行为不同 |
| `backend/src/legacy/registry-epochs.ts` | rev-parse、archive、update-ref、rev-list、diff、verify-commit | Registry 启动和 epoch 管理依赖 Git |
| `backend/src/legacy/async-registry-snapshots.ts` | `git archive` | 异步 Registry 冻结依赖 Git |
| `backend/src/legacy/changesets.ts` | refs、commit-tree、diff、验证 | changeset 治理依赖 Git |
| `backend/src/factory-source-candidates.ts` | init、fetch、index、tree、commit-tree、update-ref | 候选工作区依赖 Git index |
| `backend/src/factory-release-builder.ts` | `reg.git` 可执行文件路径、rev-parse、archive | release registration 绑定 Git 路径 |
| `backend/runtime/git.ts` | Git 路径解析和 Git for Windows 特殊处理 | 分发包必须删除 |
| `backend/src/git-connections.ts` | `GIT_CONFIG_*`、`GIT_SSH_COMMAND`、Credential Manager | 凭据实现依赖外部 helper |
| `backend/src/host-git-deploy.ts` | 通过 `ssh -i` 使用 deploy key | deploy key 依赖外部 SSH |
| `backend/src/async-server.ts` | Git 探测和 `git -C registry rev-parse HEAD` | 状态接口依赖 Git |
| `deploy/mao-foreman.Containerfile` | 安装 Git、Git LFS、openssh-client | 发布镜像隐式依赖 Git |
| `backend/src/execution-model.ts` | 广告 `executable.git` | 能力发现依赖 Git |

测试 fixture 可以在隔离的互操作套件中使用系统 Git。生产代码、默认验收和发布产物不能依赖它。

## 2. 硬性完成定义

只有全部条件满足后，才可以宣布完成原生 Git 替代。

### 2.1 生产源码门禁

以下目录不得包含原生 Git 运行时依赖

- `backend/src`
- `backend/runtime`
- `deploy`

门禁必须拒绝以下模式

- `Bun.which("git")`
- `resolveGitExecutable`
- `Bun.spawn(["git", ...])`
- `Bun.spawn(["ssh", ...])`
- `gitExecutable` 作为运行时配置
- `reg.git` 作为可执行文件路径
- `GIT_CONFIG_COUNT`
- `GIT_CONFIG_VALUE_*`
- `GIT_SSH_COMMAND`
- `credential.helper=manager`
- Containerfile 中安装 Git、Git LFS 或 openssh-client

### 2.2 运行时门禁

在没有 Git、SSH、Git Credential Manager 的环境中，以下流程必须通过

- 服务启动、healthz 和 readyz
- GitHub/GitLab PAT 来源获取
- Git 网关 clone、fetch、push
- Registry epoch、快照、指针同步和回滚
- backup、verify、restore
- candidate workspace 读写和提交
- source release 归档、封存和回滚
- host transfer 的 HTTPS 路径
- SSH deploy key 和 SSH agent 路径

### 2.3 数据兼容门禁

- SHA-1 仓库保持读写兼容
- 现有 bundle 可以导入、校验和重新导出
- refs、HEAD、提交父链和树字节保持一致
- Git 客户端可以访问内部 `/git/*.git`
- 不引入必须执行数据迁移的仓库格式变化
- SHA-256 Git 仓库必须有明确支持矩阵和独立测试，不能被 SHA-1 解析器误读

## 3. 目标架构

新增 `backend/src/git-core/`，业务层不再拼接 Git 命令参数。

### 3.1 Object layer

`GitObjectStore` 负责对象生命周期。

```ts
interface GitObjectStore {
  has(id: ObjectId): Promise<boolean>;
  read(id: ObjectId, expected?: GitObjectKind): Promise<GitObject>;
  write(object: GitObject): Promise<ObjectId>;
  writeMany(objects: Iterable<GitObject>): Promise<void>;
  reachable(roots: readonly ObjectId[]): Promise<GitObjectMap>;
  quarantine(): Promise<GitObjectStore>;
  publish(): Promise<void>;
  discard(): Promise<void>;
}
```

实现类型

- `LooseObjectStore` 读写 `objects/xx/yyyy`
- `PackObjectStore` 读写 pack 和索引
- `CasObjectStore` 把 Git object 映射到 MAO CAS
- `OverlayObjectStore` 用于请求内 staged objects
- `QuarantineObjectStore` 在 ref 发布前隔离新对象

统一校验内容

- object header、body length 和 object ID
- pack magic、版本、对象数量和 pack checksum
- OFS_DELTA 和 REF_DELTA base
- zlib 展开大小、delta depth、对象数量和总预算
- 重复 object ID 和错误 object kind
- quarantine 未验证前不能被任何可达 ref 使用

### 3.2 Ref layer

`GitRefStore` 负责 refs 和 HEAD。

```ts
interface GitRefStore {
  list(namespace?: string): Promise<ReadonlyMap<RefName, ObjectId>>;
  read(ref: RefName): Promise<ObjectId | null>;
  update(ref: RefName, next: ObjectId, expected: ObjectId | null): Promise<void>;
  delete(ref: RefName, expected: ObjectId | null): Promise<void>;
  transact(changes: readonly RefChange[]): Promise<void>;
  head(): Promise<HeadState>;
  setHead(next: HeadState): Promise<void>;
}
```

要求

- 所有更新都使用 compare-and-swap
- 支持 `refs/heads`、`refs/tags`、`refs/remotes/origin`、`refs/factory`、`refs/candidates`、`refs/workspaces`
- ref 名称拒绝 traversal、双斜杠、`.`、`..`、`.lock` 和平台保留名
- `packed-refs` 只读兼容，写入优先使用 loose refs
- 多 ref 更新先验证全部 old value，再一次性写入
- HEAD 作为独立 symbolic ref 管理

Machine 专用 refs 校验和通用仓库 refs 校验必须分开，不能把 Machine 的窄规则复用于 Registry 或普通 Git 客户端。

### 3.3 Repository layer

```ts
interface GitRepository {
  format(): Promise<GitObjectFormat>;
  resolve(spec: RevisionSpec, expected?: GitObjectKind): Promise<ObjectId>;
  readCommit(id: ObjectId): Promise<CommitObject>;
  readTree(id: ObjectId): Promise<ReadonlyMap<string, TreeEntry>>;
  files(commit: ObjectId, paths?: readonly string[]): Promise<ReadonlyMap<string, FileEntry>>;
  ancestry(commit: ObjectId, options?: HistoryOptions): Promise<CommitNode[]>;
  isAncestor(ancestor: ObjectId, descendant: ObjectId): Promise<boolean>;
  mergeBase(left: ObjectId, right: ObjectId): Promise<ObjectId | null>;
  diffTree(before: ObjectId | null, after: ObjectId, options?: DiffOptions): Promise<TreeChange[]>;
  commit(input: CommitInput): Promise<ObjectId>;
  archive(commit: ObjectId, options: ArchiveOptions): Promise<Uint8Array>;
  createBundle(options: BundleOptions): Promise<Uint8Array>;
  importBundle(bundle: Uint8Array, options: ImportOptions): Promise<BundleReceipt>;
  exportPack(roots: readonly ObjectId[], options?: PackOptions): Promise<Uint8Array>;
  importPack(pack: Uint8Array, options?: PackOptions): Promise<PackReceipt>;
  fsck(options?: FsckOptions): Promise<FsckReceipt>;
}
```

业务模块只能依赖该接口，不能调用 `Bun.spawn`、`runCommand` 或传入 argv。

### 3.4 Transport layer

```ts
interface GitTransport {
  discover(remote: GitRemote, auth: GitAuthMaterial, signal?: AbortSignal): Promise<Advertisement>;
  fetch(remote: GitRemote, request: FetchRequest, auth: GitAuthMaterial, signal?: AbortSignal): Promise<FetchReceipt>;
  push(remote: GitRemote, request: PushRequest, auth: GitAuthMaterial, signal?: AbortSignal): Promise<PushReceipt>;
}
```

具体实现

- `HttpGitTransport`
- `SshGitTransport`
- `InternalGitTransport` 用于已配对主机的显式 TypeScript relay

### 3.5 Credential layer

```ts
interface GitAuthResolver {
  resolve(remote: GitRemote, preferredId?: string): Promise<GitAuthMaterial[]>;
}

type GitAuthMaterial =
  | { kind: "anonymous" }
  | { kind: "http-basic"; identityId: string; username: string; token: string }
  | { kind: "http-bearer"; identityId: string; token: string }
  | { kind: "ssh-key"; identityId: string; signer: GitSshSigner; hostKeyPolicy: SshHostKeyPolicy }
  | { kind: "ssh-agent"; identityId: string; agent: SshAgentClient; hostKeyPolicy: SshHostKeyPolicy };
```

凭据对象只存在于 transport 调用作用域。不能写入 URL、Git object、bundle、日志、错误详情或前端公开投影。

## 4. Git 核心实现细节

### 4.1 Object format

实现 `sha1` 和 `sha256` 两种 object format。

`GitObjectFormat` 必须包含

- object ID 字节长度
- object ID 编码长度
- loose object hash 算法
- pack checksum 长度
- tree entry OID 长度
- bundle hash 校验规则

第一阶段可以先把 SHA-1 作为默认格式，但在 backup、Registry 和 release 迁移前必须完成 SHA-256 识别和明确错误语义。禁止把 64 字符 OID 交给 20 字节解析器。

### 4.2 Commit

Commit parser 必须保留

- tree
- 按顺序排列的 parent
- author 和 committer
- 完整 header，包括 continuation 行
- encoding
- gpgsig、sshsig 和其他扩展 header
- 原始 message bytes

增加 `GitSignatureVerifier`。Registry 当前的 `verify-commit` 语义不能被“存在 gpgsig header”替代。

```ts
interface GitSignatureVerifier {
  verify(commit: CommitObject, policy: SignaturePolicy): Promise<SignatureResult>;
}
```

第一阶段支持无签名拒绝和已知签名格式识别。最终发布必须支持现有 Registry 使用的签名类型，验证使用 TypeScript parser 和 `node:crypto`，不能调用 GPG 或 ssh-keygen。

### 4.3 Tree

支持并严格验证以下 mode

- `100644`
- `100755`
- `120000` symlink
- `160000` gitlink
- `040000` tree

gitlink 只保存 commit OID，不递归进入子仓库。symlink 和特殊文件在 archive、checkout 和 source mount 中使用独立安全策略。

### 4.4 Pack、bundle 和 archive

Pack parser 采用流式设计并统一预算

- 单 pack 上限 128 MiB
- 总展开上限 512 MiB
- 单对象上限 512 MiB
- delta depth 上限 50
- tree depth 上限 64
- tree entry 上限 100000
- commit header/message 上限 8 MiB

第一版 pack writer 可以生成无 delta pack，保持互操作。后续可以加入 delta window 优化，但不能依赖优化才能工作。

Bundle writer 必须支持 v2 和 v3 prerequisite 行。Bundle import 必须先验证 pack、对象闭包、refs 和 object format，再发布 refs。

Archive writer 直接从 tree 生成 ustar 或 pax tar

- 只允许普通文件、可执行文件和经过策略批准的 symlink
- 拒绝 `.git`、路径穿越、Windows 保留名和特殊文件
- 限制文件数量、单文件大小和总大小
- 输出字节稳定，供 release receipt 和 backup digest 使用

## 5. Smart Git 协议

### 5.1 pkt-line

实现流式 parser 和 writer

- 4 字节十六进制长度
- `0000` flush
- `0001` delimiter
- `0002` response-end
- payload 最大 65516 字节
- 拒绝截断、非法长度和超长 packet

### 5.2 v0/v1

第一阶段实现 v0/v1，覆盖 GitHub、GitLab 和内部 Git 客户端常用路径

- info/refs advertisement
- NUL capability parsing
- want、have、done
- multi_ack、thin-pack、ofs-delta、side-band-64k
- shallow 和 deepen
- receive-pack command list
- report-status 和 report-status-v2
- capability allow-list

### 5.3 v2

第二阶段支持

- version 2 discovery
- ls-refs
- fetch
- receive-pack
- delimiter 和 response-end
- shallow、filter、side-band

客户端优先请求 v2，服务端不支持时只针对当前请求降级到 v0/v1，并记录实际协商版本。

### 5.4 Fetch

固定流程

1. canonicalize URL
2. discover refs
3. 校验 response content-type、redirect、大小和 capabilities
4. 选择 wanted refs、已有 haves 和 shallow 参数
5. POST upload-pack
6. 解码 side-band
7. pack 导入 quarantine
8. 验证目标 commit 和对象闭包
9. 原子更新 tracking ref
10. 记录协议 receipt
11. 只有完整成功后记录 identity match

### 5.5 Push

固定流程

1. discover remote refs
2. 检查 expected remote OID
3. 本地 ancestry 和 protected ref 校验
4. 生成 pack
5. POST receive-pack
6. 解析 report-status
7. 检查 unpack、ref status 和 remote ref
8. 记录 ledger 和本地 ref

响应不确定时进入现有 uncertain effect。不能把 HTTP 200 或连接关闭直接当成成功。

## 6. 凭据与 SSH

### 6.1 PAT

`GitIdentities.credentials()` 改为返回结构化认证材料。

- GitHub Basic 用户名使用登记账号
- GitLab 账号为空时使用 `oauth2`
- GitLab 自托管 host 可以带端口
- 认证只发送给精确 origin
- redirect 跨 origin 时丢弃认证头
- 身份顺序为手动选择、远端成功缓存、同 host 其他身份、允许公开读取时匿名

### 6.2 GitHub App 和 GitLab OAuth

保留现有 `GitAuthorization` 的 Vault 和刷新流程，但输出 `GitAuthMaterial`，不再生成 `GIT_CONFIG_*`。

### 6.3 Deploy key

新增 TypeScript signer

- 使用 `node:crypto.createPrivateKey` 解析 RSA、ECDSA P-256 和 Ed25519
- 加密私钥必须显式提供 Vault passphrase
- 私钥不写临时文件，不进入日志
- 对外暴露 key fingerprint 和 public key blob
- 允许算法为 `ssh-ed25519`、`rsa-sha2-256`、`rsa-sha2-512`、`ecdsa-sha2-nistp256`
- 禁止 `ssh-rsa` SHA-1

### 6.4 SSH agent

新增 `SshAgentClient`

- Unix 使用 `SSH_AUTH_SOCK`
- Windows 使用显式 named pipe 配置
- 实现 identities 和 sign request
- 只选择已授权 fingerprint
- 不把 agent 私钥复制到 MAO
- agent 不可用返回稳定错误

### 6.5 SSH transport

实现版本交换、KEXINIT、NEWKEYS、host key pin、publickey auth、session channel 和固定 exec 命令。

exec 只允许

- `git-upload-pack` + 已校验 repository path
- `git-receive-pack` + 已校验 repository path

禁止 shell 元字符、绝对路径、traversal 和未经验证的命令片段。

### 6.6 Git Credential Manager

`manager` 不能继续隐式调用 Credential Manager。

- 新连接只创建 PAT、OAuth 或 GitHub App
- 旧 manager 记录保留，标记 `migrationRequired`
- 执行时返回 `GIT_CREDENTIAL_PROVIDER_UNSUPPORTED`
- UI 提供迁移路径
- 核心包不读取 `.gitconfig`、Windows Credential Manager 或外部 helper

## 7. 业务迁移清单

### 7.1 Machine Git

`MachineGit` 删除 `hasGit` 和 native branch，始终使用 `LocalMachineGit` 或 `MachineRevisionStore`。

需要补齐

- 通用 refs
- symbolic HEAD
- 多 parent commit
- tag 和 gitlink 策略
- pack 生成
- 原子多 ref 更新
- SHA-256 object format

### 7.2 archive-linked-git

删除 `GitArchive` 子进程实现。

固定流程

1. 读取 bundle
2. parse refs 和 objects
3. 递归重写 commit、tree、blob
4. 检查 credential metadata、路径和 author/committer
5. 生成新 bundle
6. 仅在成功时写入 CAS

### 7.3 GitProjection 和 GitGateway

删除 `GitProjection.run(args)`。

`GitProjection` 只调用 `GitRepository` 方法，并保留现有

- secretContent
- restrictedPath
- ref protection
- CAS bundle publication
- generation compare-and-swap
- Ledger

`service()` 交给 `GitSmartServer`。API 中的 `gitAvailable` 改成 `gitEngine: "typescript"` 或删除，不再暴露机器 PATH。

### 7.4 SourceFetcher 和 project-source-mounts

`SourceFetcher` 成为唯一 repo_url 实现。

- 删除 `gitExecutable` 运行时语义
- 删除直接 clone fallback
- 引入 `GitRemoteClient`
- 用 remote ref 和 commit object 得到 revision
- 用 tree materializer 生成 checkout
- 保留 `.mao-source.json`、cache、identity resolver 和成功缓存
- GitHub ZIP 只能作为显式 archive source 模式

### 7.5 Host transfer

`host-git-pack.ts` 不能再把命令字符串传入 `GitProjection`。

改成结构化调用

- `remote.listRefs`
- `remote.fetchRefs`
- `repository.exportPack`
- `repository.importPack`
- `remote.pushRefs`
- `repository.isAncestor`

chunked CAS relay 仍然可以保留，但只负责传输 pack，不负责解释 Git 命令。

### 7.6 Registry 和 snapshot

`EpochStore` 和 `AsyncRegistrySnapshots` 改用

- `resolveCommit`
- `readTree`
- `archive`
- `diffTree`
- `refs.transact`
- `GitSignatureVerifier`

`verify-commit` 的行为由签名 policy 决定，不能把 commit header 当成已验证签名。

### 7.7 Backup 和 restore

备份固定流程

1. 打开 repository
2. 读取 object format、HEAD、refs
3. 收集可达对象
4. 生成 bundle
5. 重新读取 HEAD 和 refs
6. 变化时返回 `BACKUP_BUSY`
7. 写入 CAS 和 manifest

恢复固定流程

1. 读取 manifest
2. parse bundle
3. quarantine 导入 objects
4. 校验对象闭包和 refs
5. 原子替换目标 refs 和 HEAD
6. 直接 materialize worktree
7. 重新验证 commit、tree、CAS 和路径

### 7.8 Candidate workspace

用内存 `TreeEditor` 替代共享 Git index

1. 读取 base commit tree
2. 校验 expected digest
3. 写 blob objects
4. 应用新增、修改、删除和 mode
5. 创建 commit
6. ref CAS
7. 写 SQL receipt

对象写入失败或 ref 冲突不能产生成功回执。

### 7.9 Release builder

`SourceReleaseRegistration.git` 改为 repository path/config，不再是 executable path。

替换

- `rev-parse` 为 `resolve`
- `for-each-ref` 为 `refs.list`
- `rev-list` 为 `ancestry`
- `diff-tree` 为 `diffTree`
- `git archive` 为 `Repository.archive`

release source tar 的字节、路径和 digest 必须稳定。

### 7.10 Status 和 capacity

`async-server.ts` 通过 `Repository.resolve("HEAD")` 检查 Registry。

`execution-model.ts` 删除 `executable.git`，增加内置能力

- `capability.git-core`
- `capability.git-http`
- `capability.git-ssh`

## 8. 并发、事务和错误语义

### 8.1 本地仓库写入顺序

1. 写入 quarantine objects
2. 验证所有 objects、tree、commit 和 pack
3. 获得 SQL 或 repository lock
4. compare-and-swap refs
5. 发布 objects 和 refs
6. 写 Ledger receipt
7. 清理临时对象

### 8.2 远程 fetch 顺序

1. discover
2. 选择 identity
3. 接收 pack 到 quarantine
4. 验证 pack 和目标 commit
5. 更新本地 tracking ref
6. 记录 identity success

网络失败、认证失败、pack 失败和 ref 冲突都不能写入成功匹配。

### 8.3 远程 push 顺序

1. 读取并锁定当前本地 connection
2. observe remote ref
3. 检查 expected remote OID
4. 检查本地 ancestry
5. 生成 pack
6. 发送 receive-pack
7. 解析 report-status
8. 再次 observe remote ref
9. 记录 ledger
10. 更新本地 ref

HTTP 响应不确定时保留 uncertain effect，等待重试或人工处理。

### 8.4 稳定错误

建议新增或统一以下错误码

- `GIT_PACK_INVALID`
- `GIT_PROTOCOL_INVALID`
- `GIT_PROTOCOL_UNSUPPORTED`
- `GIT_TRANSPORT_UNSUPPORTED`
- `GIT_SSH_HOST_KEY_CHANGED`
- `GIT_SSH_AGENT_UNAVAILABLE`
- `GIT_SSH_AGENT_FAILURE`
- `GIT_CREDENTIAL_PROVIDER_UNSUPPORTED`
- `GIT_SIGNATURE_UNSUPPORTED`
- `GIT_OBJECT_FORMAT_UNSUPPORTED`
- `GIT_REF_MOVED`

错误不能包含 token、私钥、原始 Authorization、完整 remote URL 中的敏感部分或命令行。

## 9. 资源和安全预算

统一资源预算

- pkt-line 单帧不超过 65516 字节
- pack 输入不超过 128 MiB
- pack 展开不超过 512 MiB
- 单 object 不超过 512 MiB
- delta depth 不超过 50
- tree depth 不超过 64
- tree entries 不超过 100000
- commit header/message 不超过 8 MiB
- archive 文件数、单文件大小和总大小有独立上限
- 所有临时文件使用 0600，成功后原子 rename

安全策略必须复用现有规则

- `.git`、`.ssh`、`.env`、`.npmrc`、credentials、cookies、private key 路径拒绝
- secret content 扫描在对象进入可达 refs 前执行
- symlink、gitlink 和特殊文件按策略处理
- redirect 跨 origin 时移除认证
- host binding、connection version、effect 和 lease 每次传输重检

## 10. 测试和验证矩阵

### 10.1 新增核心测试

- `backend/tests/git-core.test.ts`
- `backend/tests/git-pack-roundtrip.test.ts`
- `backend/tests/git-ref-transaction.test.ts`
- `backend/tests/git-archive.test.ts`
- `backend/tests/git-signature.test.ts`
- `backend/tests/git-sha256.test.ts`

覆盖 loose object、commit、多 parent、tree mode、symlink、gitlink、refs CAS、HEAD、merge-base、diff、archive、bundle、pack、delta、损坏输入和资源预算。

### 10.2 新增协议测试

- `backend/tests/git-pkt-line.test.ts`
- `backend/tests/git-smart-http.test.ts`
- `backend/tests/git-remote-auth.test.ts`
- `backend/tests/git-push-status.test.ts`
- `backend/tests/git-ssh-transport.test.ts`
- `backend/tests/git-ssh-agent.test.ts`

使用离线 TypeScript fixture server 和 fixture agent，不依赖线上 GitHub、GitLab 或系统 SSH。

### 10.3 业务定向测试

保留并迁移现有

- `backend/tests/source-fetcher.test.ts`
- `backend/tests/git-gateway.test.ts`
- `backend/tests/host-git.test.ts`
- `backend/tests/backup.test.ts`
- `backend/tests/registry-epochs.test.ts`
- `backend/tests/changesets.test.ts`
- `backend/tests/factory-maintenance.test.ts`
- `backend/tests/archive-linked-git.test.ts`
- `backend/tests/machine-development.test.ts`
- `backend/tests/git-lfs.test.ts`

增加无原生 Git smoke suite，覆盖启动、来源、网关、Registry、backup、candidate 和 release。

### 10.4 空环境测试

在 Windows、macOS、Linux 和 rootless container 中运行

- `PATH` 为空
- Windows 同时清空 `Path`
- 删除 `GIT_EXEC_PATH`
- 删除 `GIT_SSH`
- 删除 `GIT_SSH_COMMAND`
- 删除 `GIT_CONFIG_GLOBAL`
- 删除 `GIT_CONFIG_SYSTEM`

测试进程安装 spawn recorder，任何 `git`、`ssh` 或 `git-credential` 子进程立即失败。

### 10.5 静态 policy

新增 `tools/native-git-policy.ts` 和对应测试，扫描生产输入并报告文件、行号、规则和 owner。

测试 fixture 中允许使用 Git，但必须带显式 external acceptance 标记，不能被生产 import。

## 11. 发布和容器清理

必须修改

- `deploy/mao-foreman.Containerfile`
- `deploy/README.md`
- `backend/src/execution-model.ts`
- `backend/runtime/git.ts`
- release registration schema 和 examples
- runtime doctor
- capacity 文档
- `spec/system/testing.md`
- `spec/system/backup.md`
- `spec/system/machine-development.md`
- `spec/system/README.md`

删除

- Git、Git LFS 和 openssh-client 安装
- `git lfs install`
- `git --version` 检查
- `reg.git` 可执行文件字段
- `executable.git` capacity
- Git 依赖说明和 Git 缺失回退语义

增加

- built-in TypeScript Git engine capability
- transport capability 状态
- migrationRequired 的旧 manager 连接状态
- native-free release smoke test

## 12. 分阶段实施

每个阶段一个 Conventional Commit，一个定向测试集合，一个可回滚边界。实现完成前不改变现有 release 默认路径。

### Phase 0 方案和门禁

交付

- `GitRepository`、`GitTransport`、`GitAuthResolver` 接口
- error code 和 resource budget
- native Git static policy
- empty PATH harness
- 本文和规格索引

出口条件

- 静态 guard 能识别直接和间接 Git spawn
- 新测试 fixture 已注册
- 没有生产行为变化

### Phase 1 核心仓库

交付

- generic refs、HEAD、object format
- commit/tree/tag parser
- SHA-1 pack/bundle/archive
- quarantine、CAS、ref CAS
- `MachineGit` 完全切到 TypeScript
- archive-linked-git 完全切到 TypeScript

出口条件

- Machine、bundle、archive、tree 和 refs 定向测试通过
- 无 Git 环境下 Machine 和 linked archive 全部通过

### Phase 2 Smart HTTP 和 HTTPS 身份

交付

- pkt-line、side-band、v0/v1
- v2 discovery 和 fetch
- upload-pack、receive-pack
- GitHub/GitLab/self-hosted PAT
- SourceFetcher、GitProjection、GitGateway、host transfer 迁移

出口条件

- 普通 Git 客户端可以 clone/fetch/push 内部网关
- GitHub/GitLab fixture server 的 PAT fetch/push 通过
- identity cache 只在完整成功后写入

### Phase 3 Registry、backup、candidate、release

交付

- Registry epoch/snapshot
- changesets
- backup/restore
- candidate workspaces
- release builder
- TypeScript tar writer
- SHA-256 object format
- Git signature verifier
- 删除 `reg.git` executable path

出口条件

- 现有业务测试全部迁移到 TypeScript repository
- backup restore 字节和 refs 一致
- unsigned constitution commit 仍被拒绝
- source release 和 rollback 不依赖 Git

### Phase 4 SSH 和主机凭据

交付

- deploy key parser/signature
- host key pinning
- SSH transport
- SSH agent Unix socket
- Windows named pipe agent
- manager migration and explicit provider

出口条件

- deploy-key、ssh-agent 和 HTTPS host transfer 在无 ssh/git 环境通过
- host key 变化、agent 断开和 key rotation 有稳定错误
- manager 不再隐式调用 Credential Manager

### Phase 5 删除和发布硬门禁

交付

- 删除 `backend/runtime/git.ts`
- 删除所有 native Git probes/spawns
- 删除 Git、Git LFS、openssh-client 镜像依赖
- 更新 capability、doctor、release registration 和文档
- 启用 native-git-policy 为必过检查

出口条件

- 生产源码静态检查为空
- 多平台空 PATH smoke suite 通过
- 发布包中不包含 Git helper 依赖
- 只有此阶段完成后才能宣布完全替代

## 13. 提交和回滚策略

建议每个阶段使用独立英文 Conventional Commit

- `feat(git): define native-free repository and transport contracts`
- `feat(git): implement typescript repository core`
- `feat(git): add smart http transport and pat authentication`
- `refactor(git): migrate gateway and source workflows`
- `refactor(git): migrate registry backup and release workflows`
- `feat(git): add native-free ssh credentials and transport`
- `chore(git): remove native git packaging dependencies`

每阶段推送前执行受影响的定向测试。若全量测试失败，按照 `AGENTS.md` 单独重跑受影响测试，定向通过后不重复跑全量。

回滚使用已发布的前一阶段 commit 和 release slot。Git object、bundle 和 refs 格式保持兼容，回滚不要求数据转换。

## 14. 不能隐藏的风险

### SSH 是独立协议实现

HTTPS Git 和内部 Smart HTTP 可以复用现有 pack parser 快速落地。SSH 需要 KEX、host key、userauth、agent 和 channel 的完整实现。没有这个阶段，不能声称旧的 deploy-key 和 ssh-agent 合同已经被替代。

当前 SSH 阶段已经提供纯 TypeScript 的 TCP session duplex、upload-pack/receive-pack advertisement、pack/status 解析，以及 GitConnections 的显式 signer、host-key policy 和 identity retry 接线。剩余工作是外部服务器互操作和平台实机验收，不能以离线 fixture 代替。

### SHA-256 不是把正则改成 64 位

SHA-256 仓库涉及 object header、OID 字节宽度、tree entry、pack checksum、bundle 和 refs。必须独立实现并测试。

### verify-commit 需要真正的签名验证

存在 `gpgsig` 或 `sshsig` header 不能证明签名有效。需要纯 TypeScript 的签名 parser 和 verifier，或明确迁移治理策略。不能调用 GPG、ssh-keygen 或其他外部程序。

### manager 不能透明兼容

Git Credential Manager 是外部 helper。核心包不能继续读取它。旧 manager 连接需要迁移提示和稳定错误。

## 15. 相关审计报告

- `output/git-native-free/01-native-git-audit.md`
- `output/git-native-free/02-git-core-design.md`
- `output/git-native-free/03-transport-design.md`
- `output/git-native-free/04-business-migration.md`
- `output/git-native-free/05-validation-packaging.md`
- `output/git-native-free/06-ssh-credentials.md`

## 16. 当前验收边界和下一步

### 已闭环并有定向证据的能力

- `backend/src`、`backend/runtime` 和 `deploy` 已通过 `native-git-policy`。生产运行时不探测或启动本机 Git、SSH、Git Credential Manager，容器也不安装 Git、Git LFS 或 `openssh-client`。
- 内部 `/git/*.git` Smart HTTP 已通过真实客户端回环测试，覆盖 clone、fetch、push、annotated tag、atomic、非 fast-forward、ref 删除和非 atomic partial acceptance。
- `HttpGitTransport` 已支持标准 `/info/refs` discovery、PAT、SHA-1/SHA-256 OID、receive-pack push、report-status capability 交集、远端二次 observe 和 `deliverGitPush` reconcile。确定性拒绝进入 failed，未知网络效果保留 uncertain。
- GitHub、GitLab 和 GitLab 自托管 PAT 来源获取、身份成功缓存、Machine Git、linked archive、Registry、changesets、candidate、release 和 structured host ref/pack transfer 已切到 TypeScript repository/transport API。
- Git repository 已支持 SHA-1/SHA-256 loose object、packed refs、CAS ref transaction rollback、pack v2/v3、OFS_DELTA、REF_DELTA、32 字节 checksum、bundle v3 `@object-format=sha256` 和内部 GitProjection SHA-256 advertisement/service fixture。
- SSH TCP fixture 已验证版本交换、KEX、host-key pin、NEWKEYS 后 AES-CTR/HMAC、publickey userauth、非零 server channel id、exec、stderr、exit-status、EOF/CLOSE。duplex session 已把 stdin/stdout/stderr、窗口和退出状态接入 SSH Git upload-pack/receive-pack。`SshGitTransport` 已提供 discover、fetch、observe 和 push，`GitConnections` 已通过显式 resolver 接入 deploy-key/ssh-agent signer。Unix `SSH_AUTH_SOCK` 和 Windows named-pipe 共享 length-prefixed agent channel 已提供，fixture 已覆盖两种通道。
- OpenPGP v4 RSA 和 SSHSIG Ed25519 commit signature verifier、Registry backup SHA-256、packed/loose object restore、symlink materialization 和跨平台 symlink traversal rejection 已实现并通过定向测试。

### 仍需保留的边界和证据缺口

- `SshGitTransport` 和 direct `GitConnections` SSH 路径已有离线 duplex fixture。尚缺真实外部 GitHub/GitLab SSH 服务器互操作、真实 Windows named-pipe agent 环境以及 protocol v2 的独立验收。服务端返回不支持的算法或认证失败时保持稳定拒绝，不回退到本机 ssh。
- SHA-256 repository/core、Smart HTTP 和 GitProjection 已有离线 fixture。显式外部验收 `backend/tests/git-sha256-external.test.ts` 进一步证明原生 Git 生成的 SHA-256 仓库可由 TypeScript repository 读取，TypeScript pack 可由原生 Git 建立索引并读取。该 fixture 仍不是 GitHub/GitLab 或自托管服务的远端互操作证据。部分历史业务表和 `gitOid` 兼容入口仍按 SHA-1 约束，不能把所有业务 SQL 记录宣称为 64 位 OID 已迁移。
- OpenPGP 非 RSA、非 v4 signature type 和 Windows named-pipe 实机环境仍返回稳定 unsupported 或缺少实机证据。SSH TCP fixture 是离线协议证据，不替代外部服务器兼容性验收。
- SourceFetcher checkout 使用明确的 `materialize-file` 策略。只接受相对、且解析后仍位于 checkout 内的 symlink target，然后把链接替换为包含 target 文本的普通文件。Registry backup restore 继续按独立策略保留经过验证的符号链接。
- 未重复执行此前已失败的全量 `bun run verify:bun`。本轮采用受影响定向测试、`bun run tools/native-git-policy.ts`、`bun run tools/harness.ts docs` 和 backend build 作为当前证据，符合 `AGENTS.md` 的失败后定向复验规则。历史 `output/` 副本中的独立失败不计入生产主目录结论。

### 当前建议的后续顺序

1. 在 Linux、macOS、Windows named pipe 和 rootless container 运行空 PATH smoke，补真实 GitHub/GitLab 或自托管 Git SHA-256/SSH 互操作。
2. 为 OpenPGP 非 RSA 和 protocol v2 ls-refs/fetch 增加独立合同测试。SourceFetcher checkout symlink 策略已有定向合同测试，仍可补平台差异验证。
3. 对真实外部互操作和发布 smoke 留存可重放 receipt。只有这些证据齐全后，才把本方案标题和发布说明改成“完全替代”。

### 当前复现命令

```powershell
bun test backend/tests/git-core.test.ts backend/tests/git-protocol.test.ts backend/tests/git-http-transport.test.ts backend/tests/git-sha256-http.test.ts backend/tests/git-sha256-pack.test.ts backend/tests/git-sha256-signature.test.ts backend/tests/git-ssh.test.ts backend/tests/git-ssh-tcp.test.ts backend/tests/git-ssh-git-transport.test.ts backend/tests/git-connections-ssh.test.ts
bun test backend/tests/host-git.test.ts backend/tests/git-gateway.test.ts backend/tests/source-fetcher.test.ts
bun test backend/tests/backup.test.ts -t "SHA-256 Registry|Registry symlinks"
bun test backend/tests/git-sha256-external.test.ts
bun run tools/native-git-policy.ts
bun run tools/harness.ts docs
bun build backend/src/index.ts --target bun --outfile output/backend-check.js
```
