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

以下门槛全部通过后才能把主方案第 16 节改为“完全替代”。

| 门槛 | 检查 | 当前状态 | 关闭条件 |
|---|---|---|---|
| 生产静态门禁 | `bun run tools/native-git-policy.ts` | 已验证 | `backend/src`、`backend/runtime`、`deploy` 无 Git/SSH/GCM probe、spawn、executable path、镜像安装 |
| 类型和构建 | `bun build backend/src/index.ts --target bun --outfile output/backend-check.js` | 已验证 | backend build 通过，前端/后端完整类型检查仍按发布环境复核 |
| 协议测试 | `bun test backend/tests/git-protocol.test.ts backend/tests/git-http-transport.test.ts` | 已验证 | pkt-line、advertisement、receive-pack、report-status、HTTP push fixture 全部通过 |
| 空 PATH smoke | native-free launcher 和对应 backend tests | 部分实现 | startup、source fetch、gateway、Registry、backup、candidate、release 均在无 Git/SSH 环境通过 |
| HTTPS push | `HttpGitTransport.push` + reconcile fixture | 已验证 | receive-pack、report-status-v2、expected ref、二次 observe 和 uncertain effect 全部通过 |
| SSH production transport | `SshGitTransport` + TCP/duplex fixture + `GitConnections` resolver | 已验证定向能力 | KEX、NEWKEYS 后加密/MAC、host key pin、publickey auth、stdin/stdout/stderr 流控、upload-pack/receive-pack、report-status、direct signer/host-key 接线通过；真实外部 SSH 服务器和平台 agent 实机仍需补证据 |
| SHA-256 pack/bundle | core format tests | 已验证 | 32 字节 OID、pack trailer、REF_DELTA、bundle v3、跨格式拒绝和 Smart HTTP 协商通过 |
| Registry 签名 | `GitSignatureVerifier` | 已验证定向格式 | OpenPGP RSA、SSHSIG、unsigned/invalid/unsupported policy 和 Registry adopt 语义通过 |
| backup SHA-256/symlink | `backup.ts` + backup tests | 已验证定向能力 | SHA-256 Registry backup/restore 和安全 symlink materialization 通过 |
| 生产包清理 | Containerfile、release schema、capacity | 已验证/需复核 | 发布镜像不包含 Git/SSH helper，release registration 不再有 executable path |

## 4. 模块实现矩阵

### 4.1 Git object、refs、repository

| 模块 | 生产入口 | 必须实现 | 当前状态 | 证据/命令 | 剩余风险 |
|---|---|---|---|---|---|
| Object format | `backend/src/git-core/types.ts`, `repository.ts`, `machine-git-pack.ts` | SHA-1/SHA-256 OID、header、tree entry、pack trailer、bundle header 使用同一格式 | 已验证 | `bun test backend/tests/git-sha256-signature.test.ts backend/tests/git-core.test.ts` | 需确认所有 pack/delta/bundle 路径都传入 format，不能只扩大正则 |
| Loose object store | `backend/src/git-core/object-store.ts` | hash 校验、对象类型、大小预算、quarantine/publish/discard | 已验证 | `bun test backend/tests/git-core.test.ts` | 生产调用者需避免绕过 quarantine 直接发布 refs |
| Pack reader/writer | `backend/src/machine-git-pack.ts`, `git-core/repository.ts` | v2/v3、OFS_DELTA、REF_DELTA、外部 base、checksum、预算 | 已验证 | `bun test backend/tests/git-sha256-pack.test.ts backend/tests/git-sha256-external.test.ts`（外部验收文件需显式运行） | 已有本机原生 Git SHA-256 pack 双向 fixture；真实 GitHub/GitLab 服务和平台发布环境仍需补证据 |
| Refs/HEAD | `backend/src/git-core/repository.ts` | CAS、批量事务、packed-refs 只读兼容、symbolic/detached HEAD | 已验证 | `bun test backend/tests/git-core.test.ts` | `transact` 逐项写入，必须验证失败时不会留下部分更新 |
| Commit/tree parser | `backend/src/git-core/object-store.ts`, `repository.ts` | continuation header、multi-parent、raw message、tree mode 100644/100755/120000/160000 | 已验证 | `bun test backend/tests/git-core.test.ts` | 非 UTF-8 message、tag object 和特殊 tree mode 需覆盖 |
| Archive | `backend/src/git-core/repository.ts`, `backend/src/source-fetcher.ts` | 稳定 tar、路径拒绝、symlink/gitlink 策略、大小限制、checkout materializer | 已验证定向能力 | `bun test backend/tests/git-core.test.ts backend/tests/source-fetcher.test.ts -t "symlink|source checkout"` | backup restore 保留符号链接，SourceFetcher checkout 使用 materialize-file，平台差异仍需验收 |

### 4.2 Smart HTTP 和 HTTPS remote

| 模块 | 生产入口 | 必须实现 | 当前状态 | 证据/命令 | 剩余风险 |
|---|---|---|---|---|---|
| pkt-line/side-band | `backend/src/git-core/protocol/*.ts` | flush/delimiter/response-end、长度限制、side-band 1/2/3 | 已验证 | `bun test backend/tests/git-protocol.test.ts` | 需要覆盖截断流和独立 push-options 段 |
| Git gateway server | `backend/src/git-gateway.ts`, `git-projection.ts` | info/refs、upload-pack、receive-pack、atomic、lease、protected refs、partial acceptance | 已验证 | `bun test backend/tests/git-gateway.test.ts` | receive-pack ref deletion 和完整 push-options 仍需回归 |
| HTTPS fetch | `backend/src/git-http-transport.ts`, `source-fetcher.ts` | discovery、PAT、pack quarantine、checkout、identity cache | 已验证 | `bun test backend/tests/source-fetcher.test.ts` | advertised OID 当前需按 repository format 校验，不能固定 40 位 |
| HTTPS push | `backend/src/git-http-transport.ts`, `git-connections.ts` | remote observe、expected ref、pack、receive-pack、report-status-v2、二次 observe | 已验证 | `bun test backend/tests/git-http-transport.test.ts backend/tests/git-protocol.test.ts backend/tests/git-gateway.test.ts` | 真实外部 GitHub/GitLab push 仍需补证据 |
| Auth and redirect | `backend/src/git-credentials.ts`, `git-identities.ts` | Basic/Bearer、精确 origin、redirect 丢弃 auth、自动试用和成功缓存 | 已验证 | `bun test backend/tests/source-fetcher.test.ts backend/tests/git-gateway.test.ts` | GitHub App/GitLab OAuth 仍需验证刷新后的结构化材料 |

### 4.3 SSH、deploy key 和 agent

| 模块 | 生产入口 | 必须实现 | 当前状态 | 证据/命令 | 剩余风险 |
|---|---|---|---|---|---|
| SSH signer | `backend/src/git-credentials.ts`, `git-core/ssh/*` | Ed25519、RSA SHA-2、ECDSA P-256，私钥不落盘 | 已验证基础能力 | `bun test backend/tests/git-ssh.test.ts backend/tests/git-sha256-signature.test.ts` | 加密私钥 passphrase、算法拒绝和 fingerprint policy 需补齐 |
| SSH agent framing | `backend/src/git-core/ssh/agent.ts` | identities、sign request、Unix socket/Windows named pipe seam | Unix socket 已验证，Windows pipe 待实机 | `bun test backend/tests/git-ssh.test.ts` | Windows named-pipe 连接、断开和超时仍需实机 fixture |
| SSH packet/wire | `backend/src/git-core/ssh/packet.ts`, `wire.ts` | binary packet、padding、MAC、cipher、序列号 | 已验证 | `bun test backend/tests/git-ssh-tcp.test.ts` | 明文 encode/decode 不能在 NEWKEYS 后继续使用 |
| SSH KEX/session | `backend/src/git-core/ssh/client.ts`, `transport.ts` | 版本交换、KEXINIT、curve25519/group14、NEWKEYS、userauth、channel exec/duplex | 已验证定向能力 | `bun test backend/tests/git-ssh-tcp.test.ts backend/tests/git-ssh-git-transport.test.ts` | 外部服务器兼容性、protocol v2 和平台实机 agent 仍需补证据 |
| Host key policy | `backend/src/git-core/ssh/host-key.ts` | pin、rotation、changed-host error | 已验证 | `bun test backend/tests/git-ssh-tcp.test.ts` | host key changed 必须阻止认证且不缓存成功身份 |

### 4.4 Registry、changesets、backup、candidate、release

| 模块 | 生产入口 | 必须实现 | 当前状态 | 证据/命令 | 剩余风险 |
|---|---|---|---|---|---|
| Registry epochs | `backend/src/legacy/registry-epochs.ts` | resolve/readTree/archive/diff/refs transact、签名 policy、rollback | 已验证 | `bun test backend/tests/registry-epochs.test.ts backend/tests/factory-maintenance.test.ts` | 必须清除所有 verify-commit 或等价 native helper，签名结果要落 receipt |
| Async snapshots | `backend/src/legacy/async-registry-snapshots.ts` | TypeScript archive、稳定 digest、并发冻结 | 待审计 | `bun test backend/tests/registry-epochs.test.ts` | 任何残留 `git archive` 都阻断静态门禁 |
| Changesets | `backend/src/legacy/changesets.ts` | repository resolve、ancestor、diffTree、commit、ref CAS、deadline | 已验证 | `bun test backend/tests/changesets.test.ts` | repository 根目录必须是 `.git`，不是 registry 工作树 |
| Backup/restore | `backend/src/backup.ts` | object format、HEAD/refs、bundle quarantine、CAS、路径恢复、busy detection | 已验证定向能力 | `bun test backend/tests/backup.test.ts -t "SHA-256 Registry|Registry symlinks"` | 全平台 release smoke 仍需补证据 |
| Candidate workspace | `backend/src/factory-source-candidates.ts` | TreeEditor、blob write、commit、ref CAS、receipt | 已验证 | `bun test backend/tests/factory-maintenance.test.ts` | shared Git index 依赖不能被重新引入 |
| Release builder | `backend/src/factory-release-builder.ts` | resolve/refs/ancestry/diffTree/archive、无 executable path | 已验证 | `bun test backend/tests/factory-maintenance.test.ts` | release archive digest 要与 backup/archive byte-stability 一致 |

### 4.5 Host transfer、runtime、packaging

| 模块 | 生产入口 | 必须实现 | 当前状态 | 证据/命令 | 剩余风险 |
|---|---|---|---|---|---|
| Host transfer | `backend/src/host-git.ts`, `host-git-pack.ts`, `git-connections.ts` | HTTPS TypeScript transport、direct SSH signer/agent、paired-host structured ref/pack、lease/effect/receipt | 已验证定向路径 | `bun test backend/tests/host-git.test.ts backend/tests/git-gateway.test.ts backend/tests/git-connections-ssh.test.ts` | 不能把 `GIT_TRANSPORT_UNSUPPORTED` 误报为成功，外部 SSH 互操作需验证 |
| Capacity | `backend/src/execution-model.ts` | `capability.git-core/http/ssh`，不暴露 executable.git | 已验证 | `bun test backend/tests/execution-plane.test.ts backend/tests/remote-harness.test.ts` | transport capability 要反映实际可用状态 |
| Runtime startup | `backend/src/async-server.ts`, `backend/src/index.ts` | health/ready 不探测 Git，Registry HEAD 使用 repository API | 已验证 | native-free launcher | 需在 Windows/Linux 空 PATH 运行一次 |
| Container | `deploy/mao-foreman.Containerfile`, `deploy/README.md` | 无 Git/LFS/openssh-client 安装和检查 | 已验证 | `bun test tools/native-git-policy.test.ts` 或对应镜像 test | 发行版阶段脚本和 release image 仍需扫描 |
| Static policy | `tools/native-git-policy.ts`, `tools/harness.ts` | 直接/间接 Git/SSH/GCM 规则、生产目录扫描 | 已验证 | `bun run tools/native-git-policy.ts; bun test tools/native-git-policy.test.ts` | regex 不能覆盖所有动态命令构造，建议补 AST/fixture |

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

必须增加测试。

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

## 7. SHA-256 完整支持矩阵

| 数据层 | SHA-1 | SHA-256 | 必须拒绝 |
|---|---|---|---|
| loose object | 已验证 | 基础实现 | hash mismatch、错误 body kind |
| refs/HEAD | 已验证 | 基础实现 | 40/64 混用、非法 ref |
| tree entry | 已验证 | 已验证 | 固定 20 字节解析必须拒绝 |
| commit/tag | 已验证 | 已验证 | 跨格式 parent/tree 必须拒绝 |
| pack checksum | 已验证 | 已验证 | 20/32 字节 trailer 必须按 format 区分 |
| REF_DELTA | 已验证 | 已验证 | 外部 base OID 长度错误必须拒绝 |
| bundle v2/v3 | 已验证 | 已验证 | bundle header 与 repository format 不一致必须拒绝 |
| Smart HTTP | 已验证 | 已验证离线协议、GitProjection fixture 和原生 Git SHA-256 双向 fixture | 真实 GitHub/GitLab 或自托管服务的 SHA-256 互操作仍需补证据 |
| backup/restore | 已验证 | 已验证 Registry SHA-256/symlink 定向能力 | 全平台 restore/release smoke 仍需补证据 |

## 8. 变更提交和验证顺序

每个阶段都必须使用英文 Conventional Commit，并先运行受影响定向测试。若全量验证失败，按 `AGENTS.md` 只重跑受影响测试，定向通过后不因确认目的重复全量测试。

| 提交边界 | 典型提交标题 | 必须包含 | 定向验证 |
|---|---|---|---|
| A | `fix(git): remove remaining native legacy paths` | changesets、async snapshots、registry、policy | legacy/registry/changesets tests + policy |
| B | `feat(git): close https push and reconcile` | HttpGitTransport push、report-status、effect reconcile | git-http-transport、git-connections、host-git |
| C | `feat(git): complete encrypted ssh transport` | KEX、cipher/MAC、userauth、session duplex、upload-pack/receive-pack、GitConnections identity resolver | git-ssh.test.ts、git-ssh-tcp.test.ts、git-ssh-git-transport.test.ts、git-connections-ssh.test.ts |
| D | `feat(git): complete sha256 pack and bundle support` | object format、pack、bundle、Smart HTTP format checks | git-object-format、git-pack-format、git-bundle-format |
| E | `fix(git): complete backup symlink and signature policy` | backup SHA-256、symlink、Registry verifier receipt | backup-native-free、registry-native-free、signature |
| F | `chore(git): enforce native-free release gate` | policy required、empty PATH matrix、docs/spec/release updates | native policy、docs check、affected smoke |

提交前固定顺序。

```powershell
bun test <受影响的测试文件>
bun run tools/native-git-policy.ts
bun run tools/harness.ts docs
bun run --cwd frontend tsc --noEmit -p ../backend/tsconfig.json --pretty false
```

仅当没有此前失败的全量验证结果，且本次改动已经稳定时，才运行完整 `bun run verify:bun`。若全量已失败，按 `AGENTS.md` 重跑受影响检查即可，不重复全量确认。

## 9. 发布前最终清单

- [ ] `rg` 扫描生产源码没有 `git`、`ssh`、`git-credential-manager` 的执行入口。
- [ ] policy 规则覆盖动态命令构造、环境变量、release schema 和 Containerfile。
- [ ] 空 PATH 启动、healthz、readyz 通过。
- [ ] GitHub、GitLab、自托管 GitLab 的 PAT fetch 通过，身份只在完整成功后缓存。
- [ ] 内部 gateway clone/fetch/push、atomic、lease、protected ref、delete 和 partial acceptance 通过。
- [ ] HTTPS push 的远端二次 observe、uncertain effect 和 reconcile 通过。
- [ ] SSH fixture 证明 KEX、加密/MAC、host key、publickey auth、session exec/duplex、upload-pack/receive-pack 和 agent socket/pipe。
- [ ] SHA-1 和 SHA-256 的 loose、tree、commit、pack、bundle、backup 全部通过格式一致性测试。
- [ ] OpenPGP RSA 和 SSHSIG 签名验证通过，unsigned/invalid/unsupported 语义稳定。
- [ ] Registry、changesets、backup、candidate、release 在无 Git 环境通过。
- [x] symlink 恢复和 source checkout 按明确安全策略验证。Registry backup restore 保留受控 symlink，SourceFetcher checkout 只 materialize 受控相对链接，不能接受逃逸目标。
- [ ] Containerfile、release schema、capacity、doctor、文档没有 Git 运行时要求。
- [ ] 阶段提交已推送，主方案第 16 节与实际状态一致。

## 10. 当前边界和证据缺口

当前已完成 TypeScript Git、HTTPS、SSH TCP 底层、SHA-256、签名、backup 和 host-transfer 的定向验证。仍需保留以下边界。

1. `SshGitTransport` 已提供 SSH upload-pack/receive-pack `discover/fetch/observe/push`，`GitConnections` 已接入显式 signer、agent identity 和 host-key policy。当前证据是离线 duplex fixture，真实外部服务器兼容性仍需补充。
2. Windows named-pipe agent 共享实现和离线 framing fixture 已存在，仍需在 Windows 实机补充连接、断开和超时证据。
3. 本轮没有重复此前已失败的全量 `bun run verify:bun`。按 `AGENTS.md` 只执行受影响定向测试、native policy、docs check 和 backend build。
4. `backend/tests/git-sha256-external.test.ts` 已在显式外部验收中证明原生 Git 生成的 SHA-256 仓库可以由 TypeScript repository 读取，TypeScript 生成的 pack 也可以由原生 Git 建立索引并读取。该 fixture 不代表 GitHub/GitLab 或自托管服务的远端验收。真实外部 GitHub/GitLab SHA-256 与 SSH 互操作、protocol v2 仍需平台验收，不能由离线或本机 fixture 代替。Source checkout symlink 策略已有离线合同测试，仍需按发布平台确认普通文件 materialization 的预期。

在第 2、4 项关闭前，发布说明只能称为“原生 Git 依赖已移除，外部 SSH/SHA-256 和平台互操作仍有边界”，不能称为所有 Git transport 形态均已完成。
