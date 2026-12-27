# 纯 TypeScript Git 远端传输层设计

## 1. 目标

MAO 运行时必须完全不依赖原生 git、git.exe、git-upload-pack、git-receive-pack、ssh、Git Credential Manager 或外部 Git helper。所有远端访问、内部 Git 网关、pack 传输、历史校验和认证都通过 TypeScript API 完成。

GitHub ZIP 只能保留为显式的无历史归档来源能力，不能再作为“机器没有 Git 时的隐式 Git 回退”。

## 2. 现有实现事实

生产代码中仍有这些外部 Git 入口：

- source-fetcher.ts：Bun.which("git")、git clone、git rev-parse。
- project-source-mounts.ts：未注入 SourceFetcher 时直接 clone。
- git-projection.ts：init、fetch、push、bundle、fsck、rev-list、cat-file、merge-base、diff-tree、hash-object、commit-tree。
- git-connections.ts：GIT_CONFIG_*、GIT_SSH_COMMAND、Git Credential Manager。
- host-git-pack.ts 和 git-host-transfer.ts：ls-remote、fetch、pack-objects、index-pack、push。
- backup.ts：rev-parse、bundle create/list-heads/verify、fetch、reset、checkout。
- archive-linked-git.ts：GitArchive 外部进程分支。
- legacy/registry-epochs.ts：archive、rev-parse、rev-list、diff、verify-commit、update-ref。
- legacy/async-registry-snapshots.ts：git archive。
- legacy/changesets.ts：commit-tree、update-ref。
- factory-source-candidates.ts：init、fetch、cat-file、ls-tree、show、hash-object、read-tree、update-index、write-tree、commit-tree。
- factory-release-builder.ts：rev-parse、archive。

可复用基础：

- machine-git-pack.ts 已有 SHA-1、loose object、pack v2/v3、delta 和 bundle。
- machine-git-local.ts 已有 commit、tree、blob、refs、ancestor、diff 和 bundle 基础。
- machine-git-store.ts 已有 CAS-backed object staging。
- git-identities.ts 已有 GitHub/GitLab PAT 和远端成功匹配缓存。
- git-gateway.ts 已有 HTTP Git endpoint、权限、ledger、CAS projection。

## 3. 分层接口

业务层不能再拼接 argv。新增五层。

### 3.1 Object layer

GitObjectStore 提供 read、has、write、writePack、readPack。必须校验 PACK header、版本、对象数量、pack checksum、zlib 输出大小、ofs-delta/ref-delta base、对象 SHA-1 和安全上限。pack 导入失败时不能写入可引用对象。

### 3.2 Repository layer

GitRepository 提供 refs、readRef、updateRef、resolveRevision、ancestry、isAncestor、tree、files、diff、archive、importPack、exportPack、importBundle、exportBundle、commit。

实现分为：

1. LooseRepository，普通磁盘 bare repository。
2. CasRepository，直接映射到 ResourceTree/CAS。
3. EphemeralRepository，每个请求独立，不能跨请求共享 mutable index。

所有 ref 更新必须是 compare-and-swap。所有 ref 名称通过统一 check-ref-format 等价校验。

### 3.3 Protocol layer

新增 protocol/pkt-line.ts、side-band.ts、advertisement.ts、protocol-v2.ts、upload-pack.ts、receive-pack.ts、http-client.ts、http-server.ts、ssh-client.ts、ssh-agent.ts。

### 3.4 Auth layer

GitAuthResolver 返回结构化材料，不返回环境变量：

- anonymous
- http-basic
- http-bearer
- ssh-private-key
- ssh-agent
- deploy-key

凭据只对精确 origin 发送。重定向跨 origin 时必须丢弃凭据。token 不得进入日志、URL、commit、tree、bundle 或错误详情。

### 3.5 Business adapter layer

SourceFetcher、GitConnections、host transfer、GitProjection、Registry、backup、candidate 和 release builder 只依赖 Repository、Transport 和 Auth 接口。

## 4. Smart HTTP

### 4.1 pkt-line

实现 4 字节十六进制长度前缀：

- 0000 flush
- 0001 delimiter
- 0002 response-end
- 0004 空 data packet
- payload 最大 65516 bytes
- parser 必须是 8-bit clean、流式、可取消，并拒绝截断和超长包

### 4.2 Discovery

对远端 URL 发送 GET /info/refs?service=git-upload-pack 或 git-receive-pack。请求 protocol v2 时加入 Git-Protocol: version=2。检查 status、content-type、redirect 和响应上限。凭据只能用于原始 origin 或明确允许的同 origin redirect。

### 4.3 v0/v1

第一阶段实现 v0/v1，因为 GitHub/GitLab 兼容面最广：

- ref advertisement 和 NUL capability
- multi_ack、thin-pack、ofs-delta、side-band-64k、shallow、deepen
- fetch 的 want/have/done
- push 的 old-id/new-id/ref command
- error packet
- capability allow-list

### 4.4 v2

第二阶段支持 discovery version 2、ls-refs、fetch、receive-pack、delimiter、response-end、thin-pack、ofs-delta、side-band。默认先请求 v2，服务端不支持时只在本次请求降级到 v0/v1，并记录实际协议版本和 capability。

### 4.5 side-band

band 1 为 pack，band 2 为 progress，band 3 为 fatal。band 3 立即终止并删除临时对象。progress 不得污染 API 响应。

### 4.6 Fetch

discovery -> 校验 refs -> 选择 wants/haves -> POST upload-pack -> 解码 side-band -> 导入 pack -> 校验目标 commit -> 原子更新 tracking ref -> 记录协议 receipt。

只有 pack 完整校验后才能更新 ref。失败时不改变 refs、CAS 和 identity match。depth 通过 shallow/deepen 请求实现。

### 4.7 Push

discovery -> 校验 expected remote oid -> 本地 ancestry 检查 -> 生成排除 common objects 的 pack -> POST receive-pack -> 解析 report-status/report-status-v2 -> 校验 unpack ok 和 ref ok -> 再次观察远端 ref -> 提交本地 ledger/ref。

delete-refs 默认关闭。atomic 只在服务端广告后启用。响应不确定时进入现有 uncertain effect，不能伪造成功。

## 5. PAT 和身份缓存

现有 GitIdentities.credentials() 必须改成 GitAuthMaterial：

- GitHub：account 作为 Basic 用户名，PAT 作为密码。
- GitLab：account 为空时用户名使用 oauth2，否则使用登记账号。
- GitLab 自托管 host 允许端口。
- host/origin 必须精确匹配。

尝试顺序：

1. 手动 identityId。
2. remote URL 成功缓存的 identity。
3. 同 host 的其他 enabled identities。
4. 仅对允许公开读取的操作尝试 anonymous。

只有目标 ref、目标 commit 和 pack 完整校验后才记录 identity success。401、403、404 要分类，不能无限换 token。

## 6. SSH 和主机凭据

### 6.1 SSH transport

新增 TypeScript SSH client，支持 protocol identification、curve25519-sha256、diffie-hellman-group14-sha256、ssh-ed25519、rsa-sha2-256/512、chacha20-poly1305、aes256-gcm、publickey auth、session channel 和 exec。

远端命令只能是结构化的 upload-pack/receive-pack 请求。repository path 必须拒绝 shell 元字符、绝对路径和 traversal。

### 6.2 Deploy key

deploy key 只存 Vault 引用。私钥在 signer 内存中解密，不写临时文件。host key 必须 pin。每次操作重新校验 binding version、repo、host 和 expiry。

### 6.3 SSH agent

实现 SSH agent protocol client：

- Unix socket SSH_AUTH_SOCK。
- Windows named pipe adapter。
- request identities 和 sign request。
- 不保存 agent 私钥。
- agent 不可用返回 GIT_SSH_AGENT_UNAVAILABLE。

### 6.4 Credential Manager

Git Credential Manager 不能继续作为隐藏依赖。manager login 必须迁移成显式 host credential provider。未迁移的 provider 返回 GIT_CREDENTIAL_PROVIDER_UNSUPPORTED，不尝试 PATH 中的 git credential 或 git-credential-manager。

## 7. 模块替换

| 当前模块 | 目标 |
| --- | --- |
| GitProjection.run | GitRepository 结构化方法 |
| GitConnections.environment | GitAuthResolver |
| SourceFetcher.clone | GitRemoteClient.fetch |
| host-git-pack 的 ls-remote/fetch/push | GitRemoteClient |
| backup 的 Git helper | GitRepository.bundle/archive/refs |
| Registry EpochStore | GitRepository.resolve/diff/archive/updateRef |
| FactorySourceCandidates | CandidateRepository，直接写 object/index |
| factory-release-builder | GitRepository.archive |
| archive-linked-git | BundleRewriter |
| MachineGit native branch | LocalMachineGit/CasRepository |

禁止新增“argv 翻译层”。所有调用方必须迁移到结构化 API。

## 8. 阶段和定向验收

### A 协议基础

pkt-line、side-band、pack streaming、ref validation。测试 malformed length、flush、delimiter、fatal band、checksum、delta limit。

### B Repository core

Loose/CAS/Ephemeral repository、refs CAS、commit/tree/diff/archive、bundle。测试并发 refs、ancestor、tree mode、archive traversal、bundle roundtrip、空 PATH。

### C HTTPS

v0/v1、PAT、GitHub、GitLab、自托管 GitLab、v2 fetch、report-status push。测试认证顺序、redirect 隔离、partial pack 不改 ref。

### D Internal gateway

替换 GitProjection、upload-pack、receive-pack、host transfer。测试普通 Git 客户端兼容、fast-forward、protected refs、secret scan、grant expiry。

### E Registry/backup/release

替换 Registry、async snapshot、backup、changeset、candidate、release、linked bundle。测试归档字节、恢复往返、候选幂等、并发 ref。

### F SSH

SSH client、deploy key、agent、host provider。测试 host key mismatch、scope、agent signing、Windows pipe、unsupported provider。

### G 删除原生依赖

删除 runtime/git.ts、resolveGitExecutable、Bun.which("git")、所有 Git subprocess wrapper、release registration 中的 git executable path 和 deployment 中的 git requirement。

生产代码 gate：

    rg -n 'Bun\\.which\\(.git|resolveGitExecutable|GIT_SSH_COMMAND|git-credential|Bun\\.spawn.*git|spawn.*ssh' backend/src backend/runtime tools

结果必须为空。协议互操作 fixture 可以在 backend/tests 或 tools/fixtures 中保留，但不能被生产 import。

## 9. 失败语义

- 网络失败：不改 refs，不记录 identity success。
- pack 校验失败：清理临时对象，返回 GIT_PACK_INVALID。
- 认证失败：分类 401/403/404，限制尝试次数。
- remote changed：GIT_REF_MOVED。
- push 响应不确定：uncertain effect。
- grant 过期：终止传输，丢弃 partial pack。
- 协议能力不足：GIT_PROTOCOL_UNSUPPORTED，不能启动原生 Git。

## 10. 规范依据

实现应以 Git 官方 protocol-common、protocol-v2、protocol-http 和 pack-protocol 规范为准。关键帧必须固化为离线 fixture，不能依赖线上 GitHub/GitLab 才能验证 parser。
