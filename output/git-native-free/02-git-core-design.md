# 纯 TypeScript Git 核心替代设计

## 1. 目标与边界

目标是让 MAO 生产运行时完全不依赖系统 git、git.exe、Git Credential Manager、ssh 命令或 PATH 中的外部 Git 工具。Git 数据格式、Smart HTTP 协议、对象读写、历史校验、归档和远端访问都由 TypeScript 模块完成。

范围包括项目来源的 clone/fetch/read、内部 Git 网关 upload-pack 和 receive-pack、PAT 身份认证、Machine Git、Registry、候选版本、changeset、备份、release builder、bundle、pack、archive、refs、祖先关系、diff、历史导入导出。

不允许的生产调用包括 Bun.which("git")、resolveGitExecutable()、Bun.spawn(["git", ...])、Bun.spawn([resolveGitExecutable(), ...])、通过 GIT_CONFIG_* 注入凭据给外部 Git、git-lfs、git-credential-manager 和 ssh/ssh-keygen。测试 fixture 可以使用系统 Git 生成样本，但生产代码和发布产物不能依赖它。

## 2. 当前纯 TypeScript 能力

### machine-git-pack.ts

- SHA-1 和 Git loose object 头部计算
- zlib 压缩
- pack v2/v3 解析
- OFS delta 和 REF delta 展开
- bundle 生成与解析
- bundle ref 过滤和基础格式校验

### machine-git-local.ts

- loose object 写入和读取
- pack 文件读取
- refs 文件读取
- 原子 ref 更新
- commit/tree/blob 解析
- 文件树展开
- ancestor 判断
- 历史遍历
- 简单变更路径和 unified diff
- reachable object 收集
- bundle 导出
- Machine 本地提交创建

### machine-git-store.ts

- Git 对象到 Resource Tree/CAS 的映射
- 延迟加载对象
- 大文件 blob staging
- SQL/CAS seal
- disposable local mirror projection
- Machine history 完整性验证

### git-projection.ts

- Git history import/export 与 Resource Tree 映射
- secret/path 扫描
- ref 保护和 fast-forward 检查
- Git gateway bundle snapshot
- Git receive/fetch 业务校验

## 3. 仍依赖原生 Git 的生产入口

- source-fetcher.ts：git clone 和 rev-parse
- project-source-mounts.ts：fallback clone 和 revision lookup
- git-projection.ts：init、bundle、fetch、push、ls-remote、fsck、rev-list、cat-file、merge-base、diff-tree、pack-objects、index-pack、read-tree、update-index、write-tree、commit-tree、upload-pack、receive-pack
- backup.ts：rev-parse、bundle create/list-heads/verify、init/fetch/reset/checkout
- archive-linked-git.ts：bundle list-heads/unbundle/update-ref/bundle create
- legacy/registry-epochs.ts：rev-parse、archive、rev-list、diff、verify-commit、update-ref
- legacy/async-registry-snapshots.ts：git archive
- legacy/changesets.ts：rev-parse、read-tree、update-index、write-tree、commit-tree、update-ref
- factory-source-candidates.ts：init/fetch/cat-file/ls-tree/show/hash-object/read-tree/update-index/write-tree/commit-tree/update-ref
- factory-release-builder.ts：commit verification、archive、candidate diff/rev-list
- machine-git.ts：默认路径仍可 spawn 原生 Git，LocalMachineGit 只在 hasGit=false 时启用

## 4. 新的核心分层

新增 backend/src/git-core/。业务模块不得拼接 Git CLI 参数，不能调用 runtime/podman.ts 执行 Git。

### 4.1 对象模型

GitObjectKind 为 blob、tree、commit、tag。ObjectId 是 40 位小写 SHA-1。GitObject 包含 kind 和 Uint8Array body。TreeEntry 包含 mode、name、oid、kind。Commit 包含 tree、parents、author、committer、扩展 headers 和原始 message bytes。

对象 ID 始终由 kind、空格、字节长度、NUL 和 body 计算。读取时重新计算并拒绝不匹配。第一版只接受 SHA-1，SHA-256 必须是独立 capability。

### 4.2 ObjectStore

接口需要 has、read、write、writeMany、reachable。

实现分为 LooseObjectStore、PackObjectStore、CasObjectStore 和 OverlayObjectStore。LooseObjectStore 使用 objects/xx/yyyy，临时文件加 rename，权限 0600。PackObjectStore 支持 pack 读取和受限内存索引。CasObjectStore 映射 Git object ID 到 CAS digest。OverlayObjectStore 让 staged objects 覆盖持久对象，用于 GitProjection 和 MachineRevisionStore。

### 4.3 RefStore

接口需要 list、read、update、delete、transact。

支持 refs/heads、refs/tags、refs/remotes/origin、refs/factory、refs/candidates。ref 名称统一验证，禁止 traversal、双斜杠、点路径和 .lock 后缀。HEAD 单独作为 symbolic ref 管理。读后更新必须带 expected old value。第一版可以只写 loose refs，packed-refs 只读兼容。

### 4.4 Repository

接口需要 init、resolve、commit、tree、files、log、isAncestor、diffTree、archive、bundle、importPack、exportPack、fsck。

业务模块只能依赖这个接口。Registry、backup、candidate、release、Machine Git 和 GitProjection 都通过 Repository 访问对象和 refs。

## 5. 必须补齐的核心能力

### commit 解析

当前解析器只验证 tree、parent 和 author。必须增加 committer、扩展 header、多行 header continuation、encoding、签名 header、完整时区格式、非 UTF-8 message bytes、header/message 大小限制。签名验证作为独立 policy，不能默认为已验证。

### tree 解析

当前只支持 40000、100644、100755。必须支持 120000 symlink、160000 gitlink，验证 canonical byte order、mode 与 object kind、一致的 NUL/name 边界。gitlink 只保存 commit OID，不递归 child repo。

### pack 和 bundle

当前支持 pack v2/v3、OFS delta、REF delta，但需要流式解析、对象数量/单对象/总展开/最大 delta depth 限制、重复 OID 检查、tag 策略、thin pack base resolver、quarantine store、bundle v2/v3 prerequisite 行。第一版可生成 non-delta pack，后续再加 delta window。

### refs 和历史

当前 history 是 FIFO queue，不能保证 Git topo/date order。新增 topo-order log、first-parent、merge-base、结构化 diffTreeRaw、统一的 ancestor 节点预算。文本 unified diff 只用于展示，业务逻辑使用结构化 mode、oid、status、path。

### archive

新增 GitArchiveWriter，按 commit tree 生成 ustar/pax tar，可选 zip。保留 100644、100755、120000 策略，gitlink 默认拒绝或写安全占位。限制路径、Windows 保留名、文件数、单文件和总归档大小，并流式输出。

## 6. GitProjection 改造

删除 GitProjection.run(args) 和 resolveGitExecutable 依赖。GitProjection 持有 GitRepository，保留 snapshot、validateHistory、ancestry、importTree、copyHistory、exportRevision。

service 使用 SmartHttpServer：

1. 解析 pkt-line advertisement
2. 解析 wants、haves、deepen、filter
3. 创建 UploadPackSession
4. 输出 ACK/NAK、pack、side-band
5. receive-pack 解析 command list 和 pack
6. pack 导入 quarantine
7. 校验对象图和 ref policy
8. 原子应用 refs
9. 返回结构化报告

MAO 业务校验继续保留 restrictedPath、secretContent、ref protection、CAS bundle publication、generation 和 SQL ledger。

## 7. SourceFetcher 改造

新增 HttpGitTransport，接口包含 discover、fetchPack、pushPack。GitIdentities 返回 authorization header，不再生成 GIT_CONFIG_COUNT。

流程是 canonicalize HTTPS URL、尝试身份、discover refs、选择 default branch/ref、fetch upload-pack pack、导入 quarantine、resolve ref、checkout tree、写 .mao-source.json、成功后缓存 URL/host 到身份。

GitHub ZIP 只能是公开仓库的明确无历史 fallback，不能作为完整 clone。GitLab、私有仓库和自托管 GitLab 不得静默切换 archive。

## 8. SSH 策略

第一阶段交付 HTTPS-only native-free。ssh:// 和 scp-style URL 在 native-free 模式返回 GIT_TRANSPORT_UNSUPPORTED，不能把 SSH URL 静默改成 HTTPS。

后续单独实现纯 TypeScript SshTransport，包括 KEX、host key、public-key auth、agent protocol、known_hosts、deploy key Vault 管理，以及 git-upload-pack/git-receive-pack channel。没有 SSH 库时不能声称 SSH 已支持。

## 9. 业务迁移

Registry EpochStore 和 AsyncRegistrySnapshots 使用 Repository.resolve、tree、archive、diffTree、refs.transact。verify-commit 拆为可选签名 policy。

Backup 使用 refs、reachable、bundle、importPack 和 fsck。restore 先 quarantine 验证对象图，再原子替换目标仓库。

Candidate workspace 使用 read tree、apply edits、commit、refs.transact 替代 read-tree/update-index/write-tree/commit-tree。

Release builder 使用 Repository.archive 生成 source.tar，注册配置中的 git 字段改成 repository path/config，不再是 executable path。registeredCandidate 和 authorizeCandidate 使用 resolve、diffTree、log。

archive-linked-git 直接 readGitBundle、重写对象、gitBundle，不再创建临时 Git 进程。

## 10. 安全和资源预算

核心层统一限制 pack 输入 128 MiB、总展开 512 MiB、单对象 512 MiB、delta depth 50、tree depth 64、tree entries 100000、commit message/header 8 MiB、历史节点预算、归档文件数和总大小。所有临时文件 0600，pack 先 quarantine，验证成功后才发布 refs。失败不能留下可达新 ref。错误码不能泄露 token、密码、原始命令和敏感 URL。

## 11. 测试矩阵

核心对象：loose round-trip、hash mismatch、tree ordering/modes、merge commit、非 UTF-8 message、pack v2/v3、OFS/REF delta、corrupt/truncated pack、bundle prerequisite。

refs/历史：CAS compare-and-swap、并发冲突、symbolic HEAD、merge-base、topo-order、diff modes/gitlinks、quarantine failure。

传输：GitHub PAT、GitLab PAT、GitLab self-hosted、身份缓存、匿名公开回退、redirect rejection、shallow fetch、selected ref。

网关：普通 Git 客户端 clone/push、protected ref、non-fast-forward、secret path/content、malformed pkt-line、oversized pack。

业务：Registry、backup/restore、candidate workspace、linked bundle rewrite、release archive、PATH 为空。

最终检查：生产 backend/src 和 backend/runtime 不应命中 Bun.which("git")、resolveGitExecutable、spawn(["git"]) 或 spawn([resolveGitExecutable()])。测试 fixture 和工具脚本单独列白名单。

## 12. 实施顺序

阶段 A 抽取核心库并补齐对象、tree、commit、pack、bundle、archive，保留旧调用。

阶段 B 迁移 GitProjection 和 gateway，先通过 git-gateway、git-lfs、host-git 定向测试。

阶段 C 实现 Smart HTTP client，迁移 SourceFetcher 和 project-source-mounts，迁移 PAT 为 HTTP Authorization。

阶段 D 迁移 backup、Registry epoch/snapshot、changesets、linked bundle。

阶段 E 迁移 candidate repository 和 release builder，删除 executable path 语义。

阶段 F 明确 HTTPS-only native-free 分发，后续实现纯 TypeScript SSH，删除 runtime/git.ts、Git binary doctor/probes 和部署依赖。

每阶段独立提交和推送。全量测试失败后按 AGENTS.md 只重跑相关测试，定向通过后不重复跑全量。
