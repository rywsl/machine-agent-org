# Native Git Free 闭环实现矩阵

## 1. 文档用途

本文把 `output/git-native-free/00-master-plan.md` 转换为可执行的实现、验收和发布矩阵。后续实现必须按本矩阵逐项关闭。矩阵中的“已验证”只表示当前仓库有可复现的源码和测试证据。提交中存在但尚未通过定向测试的改动标记为“待验证”，设计接口或稳定错误码标记为“部分实现”。

闭环目标是生产运行时不再依赖本机 `git`、`git.exe`、`git-lfs`、`ssh`、SSH agent 转发或 Git Credential Manager。远端 Git 服务可以继续运行 `git-upload-pack` 和 `git-receive-pack`，这属于协议对端，不属于 MAO 发布包依赖。

## 2. 状态和证据规则

| 状态 | 含义 | 允许的结论 |
|---|---|---|
| `已验证` | 实现已提交，定向测试或静态门禁通过，测试路径可重现 | 可以纳入发布候选 |
| `待验证` | 工作树或代理提交已有实现，缺少当前分支上的定向测试结果 | 不得宣布能力闭环 |
| `部分实现` | 只有接口、基础 parser、错误边界或单一格式能力 | 只能作为迁移中能力 |
| `明确不支持` | 返回稳定错误码，且没有隐式 fallback | 可以作为有意的阶段性边界 |
| `未实现` | 仍存在生产路径缺口或原生依赖 | 必须阻断完全替代发布 |

每项能力至少需要四类证据。

1. **源码边界**：业务模块只依赖 TypeScript repository/transport/auth API。
2. **静态证据**：`bun run tools/native-git-policy.ts` 通过，且没有动态 Git/SSH/GCM 入口。
3. **定向测试**：测试覆盖成功、失败、并发和敏感信息边界。
4. **空环境证据**：清空 `PATH`、`Path` 和 Git 相关环境变量后仍能运行支持的流程。

## 3. 硬性完成门槛

独立脚本 `bun --no-install --no-env-file run tools/verify-native-git-free.ts --receipt smoke.json` 清空 PATH、Path、GIT_*、SSH_* 和 GCM_*。它拒绝外部探测、系统 shell、原生子进程及未受监控的包装程序。嵌套 Bun 继承拦截器。校验包括退出码、监控器启动记录、逐文件用例、未执行或跳过的测试及被捕获的违规操作。

| 环境 | 执行边界 | 证据 |
| --- | --- | --- |
| Windows x64 | Bun 1.5.0，实际命名管道 | [Windows 回执](receipts/windows-smoke.json) |
| Linux x64 | Ubuntu 22.04 WSL2，普通用户，Bun 1.5.0 | [Linux 回执](receipts/linux-smoke.json) |
| rootless 容器 | Podman rootless，UID 1000，禁用外网，镜像中无 git 和 ssh，项目固定的 Bun 1.5.0 | [容器回执](receipts/rootless-smoke.json) |
| macOS arm64、Windows x64、Linux x64 | GitHub Actions 的 Local runtime 工作流，三台运行器各通过 145 项，缺少文件与拦截次数均为零 | [平台回执](receipts/platform-ci.json)，[工作流 52175857498](https://github.com/rywsl/machine-agent-org/actions/runs/52175857498) |
| 独立参考实现 | 公网只读 HTTP、原生 Git 客户端和 HTTP 服务、真实签名工具、Windows 命名管道对接一次性 agent | [互操作回执](receipts/oracle.json) |
| 独立 OpenSSH 服务 | 非 root 用户、回环监听、临时认证和限定 Git 指令。部署密钥拉取，agent 推送，原生 Git 读取后检查父链 | [OpenSSH 回执](receipts/openssh.json) |

## 4. 模块实现矩阵

下列代码路径相对 `backend/src/`，测试名相对 `backend/tests/`，省略 `.test.ts`。测试文件完整映射见[测试规格](../../spec/system/testing.md)。

### 4.1 对象、引用和工作树

| 行为 | 实现 | 验收 |
| --- | --- | --- |
| SHA-1 与 SHA-256 的 loose、pack、索引与对象闭包 | `git-core/object-store.ts`、`machine-git-pack.ts` | `git-core`、`git-sha256-pack`、`git-sha256-external`。含非规范树、索引损坏、delta、增量 bundle 和外部双向读取 |
| 符号引用、detached HEAD、packed-refs、CAS 和冲突回滚 | `git-core/repository.ts` | `git-core`、`registry-native-free`、`backup-native-free` |
| 原始消息、扩展头、多父提交、tag、缩写和 merge-base | `git-core/object-store.ts`、`git-core/repository.ts` | `git-core`、`git-sha256-signature` |
| 归档和检出安全 | `checkoutFiles`、`archive`、`source-fetcher.ts` | `git-core`、`source-fetcher`。拒绝越界链接、保留名、冲突路径和超出预算的内容 |
| Machine 历史、镜像、CAS 与归档重写 | `machine-git-local.ts`、`machine-git-store.ts`、`archive-linked-git.ts` | `git-core`、`machine-development`、`archive-linked-git`。包括大文件流式写入、冷节点、草稿冲突、引用代次和两种格式 |

### 4.2 Smart HTTP 与身份

| 行为 | 实现 | 验收 |
| --- | --- | --- |
| v0/v1 兼容、v2 服务头、协商、ls-refs、浅克隆、过滤和增量 fetch | `git-core/protocol/`、`git-smart-server.ts`、`git-http-transport.ts` | `git-protocol`、`git-protocol-v2`、`git-http-transport-v2`、`git-gateway-v2-external`、`git-hosted-external` |
| 网关空仓首次推送、删除最后分支、批量原子失败和部分成功 | `git-projection.ts`、`git-gateway.ts`、`git-smart-server.ts` | `git-gateway-v2`、`git-gateway`、`git-gateway-format` |
| 上传及推送均协商对象格式，远端结果不确定时禁止重复发送 | `git-http-transport.ts`、`git-delivery.ts`、`git-recovery.ts` | `git-http-transport`、`git-sha256-http`、`git-http-backend-external`、`git-gateway-format` |
| GitHub、GitLab、自托管 PAT、身份撤销和主机端口隔离 | `git-identities.ts`、`source-fetcher.ts`、`project-source-mounts.ts` | `git-identities`、`git-native-free-smoke`、`source-fetcher`、`git-lfs`。成功记录按 URL 与精确来源分层，人工选择隔离缓存 |
| GitHub App、GitLab PKCE、登录轮换和旧 manager 迁移 | `git-authorization.ts`、`git-connections.ts`、`frontend/src/components/GitConnections.tsx` | `git-gateway`、`git-manager-migration`、`web-runtime-settings`。旧连接不再轮询，配对凭据留在原节点 |

### 4.3 SSH、部署密钥和主机凭据

| 行为 | 实现 | 验收 |
| --- | --- | --- |
| Ed25519、RSA SHA-2 和 P-256，Vault 口令、签名前主机公钥核对与一次性授权 | `git-credentials.ts`、`git-ssh-policy.ts` | `git-ssh-policy`、`git-ssh-tcp`，包括应用重启、轮换、过期、撤销和拒签 |
| Unix socket、Windows 本地命名管道和指定公钥指纹 | `git-core/ssh/agent.ts` | `git-ssh`、`git-ssh-pipe-external`。隔离 Windows 管道连接一次性 WSL OpenSSH agent，未启用 Windows 系统服务 |
| TCP 协商、主机签名、加密与 MAC、双向通道、退出状态 | `git-core/ssh/client.ts`、`packet.ts`、`transport.ts` | `git-ssh-tcp`、`git-ssh-git-transport`、`git-openssh-external` |
| 应用与节点真实入口，TLS 目标、主机 pin、私钥、租约与效果复核 | `git-connections.ts`、`host-git-network.ts`、`host-git-secret.ts`、`execution-node.ts` | `git-connections-ssh`、`git-ssh-policy`、`host-git`、`host-git-network`。主机授权只允许约定的仓库、分支和动作 |

### 4.4 Registry、备份和源代码发布

| 行为 | 实现 | 验收 |
| --- | --- | --- |
| Registry 可信签名、epoch 引用事务、变更集与回滚 | `legacy/registry-epochs.ts`、`legacy/changesets.ts`、`git-core/signature.ts` | `registry-native-free`、`registry-epochs`、`git-sha256-signature`、`git-signature-external`。仅有签名头无法通过采纳 |
| 同步与异步快照、并发冻结、CAS 恢复 | `legacy/registry-files.ts`、`legacy/async-registry-snapshots.ts` | `registry-native-free`。两种对象格式、同一提交的并发请求、受保护快照和损坏映射 |
| 备份前后重读引用、隔离校验、工作树复核、忙碌或失败时保持目标 | `backup.ts` | `backup-native-free`、`backup`。包含 Machine 空仓、已提交历史、Registry detached HEAD、符号链接和损坏对象 |
| 候选版本、模式保留、发布确认、实际归档、封存和回滚 | `factory-source-candidates.ts`、`factory-release-builder.ts`、`factory-maintenance.ts` | `factory-release-native-free`、`factory-maintenance`。构建用例替代 Podman 调用，真实执行打包和发布状态机 |

### 4.5 分发门禁

| 行为 | 实现 | 验收 |
| --- | --- | --- |
| 本机内置能力、远端只用已上报能力、运行时诊断 | `git-runtime.ts`、`execution-model.ts`、`cli.ts` | `git-runtime-native-free`、`execution-plane` |
| 发行工具白名单、容器与实际暂存目录 | `release-runtime.ts`、`tools/stage-control-plane.ts`、`deploy/mao-control-plane.Containerfile` | `git-runtime-native-free`、`deployment`。独立冻结安装暂存检查没有发现 Git 或 SSH 辅助程序 |
| 静态扫描、空 PATH、启动与健康探测 | `tools/native-git-policy.ts`、`tools/harness.ts`、`tools/verify-native-git-free.ts` | `tools/native-git-policy.test.ts`、`tools/verify-native-git-free.test.ts`、`git-native-free-smoke`。启动含同步和异步入口的 healthz 与 readyz |

## 5. 远端 push/reconcile 的最小闭环

实现必须遵循以下顺序，任何一步失败都不能记录身份成功或本地成功 ref。

1. canonicalize remote URL，拒绝 URL 用户名、密码、query 和跨 origin redirect。
2. 读取并锁定当前 connection generation、preferred identity 和 lease。
3. `observe` receive-pack advertisement，解析目标 ref 和远端 OID。
4. 将远端 OID 与 expected lease 比较，变化时返回 `GIT_REF_MOVED`。
5. 本地检查 commit 存在、对象闭包、protected ref 和 ancestry。
6. 生成 pack 到 quarantine，确认 pack checksum 和对象格式。
7. POST receive-pack，要求 report-status 或 report-status-v2。
8. 解析 unpack、每个 ref status、atomic/partial acceptance 和 side-band fatal。
9. 再次 observe 目标 ref。若连接在响应后中断，状态必须进入 uncertain effect，不能直接成功。
10. 只有远端二次 observe 匹配新 OID 才写本地 ref、identity cache 和 ledger receipt。

以下场景由 `git-http-transport`、`git-gateway`、`git-gateway-format`、`git-connections-ssh` 和 `host-git` 覆盖。

- 认证失败不会写 identity success。
- stale expected ref 不发送 pack。
- report-status `ng` 不更新本地 ref。
- HTTP 200 但缺失 report-status 进入 uncertain effect。
- response close 后二次 observe 成功可以 reconcile。
- response close 后二次 observe 不匹配保留人工处理状态。

## 6. SSH 生产闭环的最小验收

SSH fixture server 必须至少实现以下状态转移。

1. `SSH-2.0` 版本交换。
2. 双方 KEXINIT，选择允许的 KEX、host key、cipher、MAC。
3. DH/curve25519 exchange，校验 exchange hash 和 host signature。
4. NEWKEYS 后所有 packet 使用 negotiated cipher/MAC 和递增 sequence number。
5. `ssh-userauth` service request。
6. publickey test request 和签名 request，验证 signer 输入字节与 server 计算一致。
7. `ssh-connection` session channel，拒绝 shell/subsystem，只接受白名单 `git-upload-pack`/`git-receive-pack` 命令。
8. stdout/stderr/exit-status、window adjust、close/EOF 和超时。
9. host key changed、agent unavailable、signature rejected、malformed packet 都映射稳定错误码。

任何只返回注入式 `SshSessionFactory` 或只验证 command string 的实现均不满足生产闭环。

## 7. SHA-256 支持矩阵

| 数据层 | SHA-1 与 SHA-256 的共同验证 | 禁止行为 |
| --- | --- | --- |
| 对象与引用 | loose、树、提交、父链、tag、packed-refs、HEAD、CAS | 以 20 字节解析 32 字节对象、混用对象格式 |
| pack 与索引 | PACK v2/v3、校验和、REF/OFS delta、索引对照 | 错误 base、索引损坏、超过深度和大小预算 |
| bundle | SHA-1 v2/v3、SHA-256 v3、前置提交行、增量导入和导出 | 缺少前置提交、格式声明不符或引用闭包不完整 |
| HTTPS 与 SSH | 内部网关、原生 git-http-backend、OpenSSH、双向传输及推送后复核 | 将未知状态当成成功、未经核对重复推送 |
| 业务数据 | Machine、Registry、候选、网关映射、备份与恢复 | 错误缩短 OID、变更现有仓库的对象格式。Machine 仍使用受控引用空间 |

已有 SQLite 库使用增量列升级。MySQL 和 PostgreSQL 的字段扩容只验证生成 SQL，未在外部数据库上执行变更。

## 8. 变更提交和验证顺序

每个阶段都必须使用英文 Conventional Commit，并先运行受影响定向测试。若全量验证失败，按 `AGENTS.md` 只重跑受影响测试，定向通过后不因确认目的重复全量测试。

| 交付 | 代表提交 | 验收入口 |
| --- | --- | --- |
| Registry 与签名 | `0490e061`、`261a51ae`、`08efbf93` | `registry-native-free`、`git-sha256-signature`、`git-signature-external` |
| 双格式对象、引用和流式传输 | `1ba61a36`、`677772eb`、`b604dbd4`、`0cea82be` | `git-core`、`git-sha256-pack`、`git-sha256-external`、`git-http-transport-v2` |
| 网关、远端格式和推送复核 | `da7ee317`、`88b8a651`、`89571819`、`721880ea`、`a2dc20e7` | `git-gateway-v2`、`git-gateway-format`、`git-hosted-external`、`git-http-backend-external` |
| 身份、迁移和同源检查 | `95667f5d`、`dbcf56f7`、`41ffafa6`、`c6644147` | `git-identities`、`source-fetcher`、`git-manager-migration`、`web-runtime-settings` |
| SSH 与配对主机 | `7360ec79`、`845bbfd4`、`9dfc4de4`、`29e77fd3`、`63fac0b7` | `git-ssh-policy`、`host-git-network`、`git-openssh-external`、`git-ssh-pipe-external` |
| Machine、备份与发布 | `9419df9d`、`1081b943`、`e742db45`、`79695dbe` | `git-core`、`backup-native-free`、`factory-release-native-free` |
| 分发与门禁 | `4dad068f`、`5eaef9b4`、`39caaec3`、`68e7747a`、`4aac667e`、`648cefca` | `git-runtime-native-free`、`git-native-free-smoke` 及 tools 下两个策略测试 |

提交前固定顺序。

```powershell
bun test <受影响的测试文件>
bun run tools/native-git-policy.ts
bun run tools/harness.ts docs
bun run --cwd frontend tsc --noEmit -p ../backend/tsconfig.json --pretty false
```

仅当没有此前失败的全量验证结果，且本次改动已经稳定时，才运行完整 `bun run verify:bun`。若全量已失败，按 `AGENTS.md` 重跑受影响检查即可，不重复全量确认。

## 9. 发布前最终清单

- [x] 生产目录和发布工具通过原生依赖策略，测试夹具隔离。
- [x] 空 PATH 启动、healthz、readyz、PAT 获取和身份匹配。
- [x] 内部网关与真实 Git 客户端双向传输，包含 atomic、删除、租约和非快进保护。
- [x] HTTP 和 SSH 推送先检查预期引用，再核对实际远端效果，未知结果进入 reconcile。
- [x] SSH 真实服务与命名管道验收，覆盖密钥验证、拒绝、断开和超时。
- [x] 双对象格式、索引、增量 bundle、签名、Machine 与 Registry 备份。
- [x] 异步冻结、候选写入、发布归档、封存和回滚，来源与恢复各自执行链接安全策略。
- [x] 内置能力、doctor、发行工具白名单和安装说明。
- [x] Windows、Linux、rootless Podman 独立回执已归档。
- [x] macOS arm64 独立 Git 验收、系统内存检查、干净工厂启动和隔离切换演练全部通过。
- [x] 实现、文档和验收结果已分阶段提交，主方案第 16 节记录可验证范围。

## 10. 当前边界和证据缺口

- 最近一轮平台验收的实现提交为 `648cefca`。三个托管任务全部成功。先前 macOS 运行中 141 项断言通过，但进程守卫记录了 29 次启动，整个检查被判失败。随后将配对传输的内存样本固定为 256 MiB，继续检查每次分配。生产节点仍使用实际内存，真实 macOS 系统采样在独立 CI 步骤中通过。拦截器未放行任何外部工具。
- 本机 Windows、WSL Linux 和离线 rootless 各自保存的回执来自加入流式测试后的 26 个文件，均为 145 项通过。托管平台回执另含内存测试拆分后的实现版本与运行时间。独立互操作的两份摘要共 12 项，均未跳过。

- `receipts/` 仅保存结果与公开元数据。每次执行的时间、平台、用例和缺失项见相应回执。与主计划一致，未重复执行此前失败的全量 `verify:bun`。
- 公网访问仅验证 GitHub 和 GitLab 的公开 HTTPS 拉取与对象闭包。独立自托管服务验证 SHA-1、SHA-256 和 SSH 的实际读写。没有访问用户私有远端、上传测试分支或替用户改变远端配置。
- SSHSIG 验证 Ed25519、RSA SHA-2、ECDSA P-256。OpenPGP v4 二进制文档签名支持 RSA、P-256、EdDSA Legacy 和 Ed25519。未经支持的签名版本、格式或算法保持拒绝。Windows 管道另一端使用隔离的真实 OpenSSH agent。
- 发布包和空 PATH 业务验证是独立检查。rootless Podman 运行实际业务验收，候选构建用例模拟 Podman 调用，未向生产发布槽切换或部署外部服务。
