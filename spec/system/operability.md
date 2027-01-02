# 主机维护、发布与运行验证

## 1. 目的与范围

运营方通过独立维护服务管理登记的主机资源。部署步骤见[运行手册](../../deploy/README.md)，Registry 变更发布另见[治理](governance.md)。

## 2. 依赖

- 实现：`backend/src/release-runtime.ts#runtimePath`
- 实现：`tools/native-git-policy.ts#nativeGitPolicyProblems`
- 实现：`tools/verify-native-git-free.ts#nativeFreeEnvironment`
- 实现：`backend/src/performance-release.ts#assertPerformanceCandidate`
- 实现：`backend/src/performance-release.ts#assertPerformanceRelease`

- 实现：`tools/verify-local.ts#startup`

- 实现：`backend/src/factory-maintenance.ts#maintenanceRegistration`
- 实现：`backend/src/factory-maintenance.ts#FactoryMaintenance`
- 实现：`backend/src/factory-maintenance.ts#verifyReleaseProbes`
- 实现：`backend/src/factory-releases.ts#releaseManifest`
- 实现：`backend/src/factory-releases.ts#releaseHealth`
- 实现：`backend/src/factory-source-candidates.ts#FactorySourceCandidates`
- 实现：`backend/src/factory-source-candidates.ts#candidatePath`
- 实现：`backend/src/factory-source-candidates.ts#writeTree`
- 实现：`backend/src/factory-release-builder.ts#SourceReleaseRegistration`
- 实现：`backend/src/factory-release-builder.ts#validateSourceRelease`
- 实现：`backend/src/factory-release-builder.ts#registeredCandidate`
- 实现：`backend/src/factory-release-builder.ts#authorizeCandidate`
- 实现：`backend/src/factory-release-builder.ts#compile`
- 实现：`backend/src/factory-release-builder.ts#checkBunReleaseArtifacts`
- 实现：`backend/src/factory-release-builder.ts#stageArtifacts`
- 实现：`backend/src/factory-release-builder.ts#prepareSourceRelease`

## 3. 接口

设置 `MAO_MAINTENANCE_DIR` 后，通过 `bun run factory maintenance --help` 查看命令。`enroll` 登记，`serve` 启动维护进程，`launch` 启动已登记的发布。`resources`、`jobs` 和 `releases` 提供查询。`repair RESOURCE REQUEST_ID` 请求修复。

维护邮箱异步处理 `maintenance.source.begin`、`maintenance.source.read` 和 `maintenance.source.commit`。工作区绑定 `owner`、`workspace` 和基线 `expected`。提交传入 `message` 和 1 至 16 份 `files` 编辑，每份包含相对路径 `path`、原文件的 `sha256:` 摘要 `expected` 和 UTF-8 文本 `content`。新建文件的摘要为 `null`，删除文件的内容为 `null`。

## 4. 数据格式

维护注册指定受管服务与本地探针。`release`、`rollback` 依次接收目标修订、预期当前修订和请求 ID。受保护的发布清单记录修订、验证状态、文件、检查点和回滚兼容性。

源码发布在 `resources.json` 的 `release` 下登记 Podman 绝对路径、按摘要固定的镜像，以及互不重叠的仓库、发布槽、清单、工厂、检查点和宪法授权目录。至少登记一个授权来源，可用受保护的 `sourceRef`（`refs/heads/` 或 `refs/remotes/` 下的完整名称）或独立的 `approvals` 目录。删除旧配置里的 `release.git`，即使值为空也会拒绝。源码仓库支持工作树下的 `.git` 目录或裸仓库。提交号为与仓库格式一致的 40 或 64 位小写十六进制字符串。

新发布清单 `inventory/<revision>.json` 中的 `verification.source` 记录授权来源，`verification.archiveDigest` 记录送入构建容器的源码 TAR 的 SHA-256 摘要。`files` 独立记录封装后每个文件的路径与摘要。复用已有发布时验证原清单和文件，并为本次切换重新制作恢复点。

## 5. 行为

基础 MAO 的发行、安装、启动和控制面保留 native-free 边界。生产输入静态检查、运行时工具清单和清空 PATH 的 Git/SSH 验收继续执行。部署后受管业务可以按[性能工程规范](performance.md)使用独立的 Rust、C/C++、平台专用、WASM 或 GPU 实现，扩展移除后仍须能独立管理和恢复基础系统。外部编译器或驱动不得成为基础启动依赖。

性能候选进入发布时绑定 proposal ID 与 digest、能力、实现及 revision、Machine 和制品摘要。发布前重新计算基线对照并核实质量、环境、源码、独立 QA 和适用的人工批准。激活时复核发布证据。过期、失败或未知效果都不能进入可选集合。按策略选择已批准版本不构成一次新的发布。

1. 维护服务限制可修复的目标与探针。检查自己的操作日志及上次重启结果，避免把一次请求重复执行。
2. 启动候选前核验清单、目录和文件。切换后核对 `/healthz` 的构建修订及宪法版本、`/readyz` 和代表性只读业务探针。失败回滚后再次核验恢复结果。
3. 容器诊断使用 `bun run factory runtime doctor`。Harness 版本、ACP 会话、官方 CLI、厂长轮次和真实业务见证分开记录，相关命令见[开发与验证](../../docs/zh-CN/development.md)。
4. 构建新源码发布时，隔离容器与主机暂存阶段都保留完整的 `shared/`、`prompts/` 和 `skills/`。容器从输出目录以禁用自动安装的方式加载 CLI 帮助，核对候选自身的提示词索引与三份公开技能。主机检查暂存清单中没有名为 `node`、`nodejs` 及其 Windows 可执行文件的条目，核对共享语言清单、API 消息目录、提示词入口、技能文件、受管 Harness 安装器和兼容脚本齐全。原有版本仍按原登记清单验证，保留可用的回滚目标。
5. 主机维护服务的候选工作区禁止访问 `prompts/`、`evals/`、`tools/` 以及后端的 `prompt-*.ts` 提示词模块。即使候选目录覆盖 `backend/src`，厂长也不能经维护邮箱改写自己的指令来源。提示词随仓库正常修订发布。
6. `bun run verify:local --install` 将后端源码、`shared/`、`prompts/` 和整个 `skills/` 复制到隔离目录，在包源不可用的情况下检查同步和异步入口启动，确认只有一个就绪内置节点，本机配对接口返回 404。复用同一份发行文件执行 `tools/execution-node.ts check`，确认执行协议为 `mao.execution/1`，且未生成 `node_modules`。另加 `--chrome` 时，实际启动浏览器并核对驱动版本。测试矩阵还在隔离的 PATH 中验证三个主动连接的执行进程、主机授权、封存交接和失联核对，以及发布后修改实时脚本和 Machine 仍按发布内容运行。远程对话使用合成登录，不调用模型。

7. 三系统 CI 在本机工作流后独立执行 `tools/management-inventory.test.ts`，验证只读盘点、排空检查和隔离副本的激活条件。副本验证和当前生产工厂的切换分别记录。

### 候选源码与发布

1. 候选仓库按来源的 SHA-1 或 SHA-256 格式初始化。维护服务导入基线的可达对象，以 `refs/workspaces/<id>` 固定基线。仅在 `candidatePaths` 内编辑不超过 128 KiB 的普通文本文件，拒绝敏感内容、保留路径、大小写重名和目录冲突。内置 Git 只重建受影响的树，保留文件可执行位、未改动的子树和子模块引用，不写源仓库的索引。
2. 候选提交包含唯一父提交和本次请求摘要。维护服务仅在引用不存在时写入 `refs/candidates/<id>`，在 SQLite 事务中复查工作区归属和活动基线后保存回执。事务失败时按预期提交号撤销本次新增的引用。若进程在写引用与保存回执之间中止，相同请求会生成同一提交并补记回执，遇到其他提交则停止。
3. 发布前从仓库读取受保护引用，包括打包引用。候选工作区直接发布要求唯一父提交等于当前活动版本，且全部差异均在 `candidateNonDataPaths` 内，并排除数据层、测试和规格路径。独立审批文件必须明确批准相同修订并确认可回滚，拒绝决定优先。
4. 内置 Git 从提交生成源码 TAR，拒绝符号链接和子模块引用。构建器先检查 Podman 以 rootless 模式运行，再禁用网络和镜像拉取，将根目录和源码归档设为只读，执行隔离验证与 Web 构建。暂存区最多允许 20,000 个文件、合计 1 GiB，拒绝链接、非普通文件以及 Node、Git、Git LFS、SSH 和凭据辅助程序的可执行文件。
5. 创建并验证本地检查点，在独立临时目录执行实际恢复。发布前复核授权及宪法版本下限，再发布封装目录，写入受保护的清单并重新读取校验。切换或回滚由维护日志和探针确认。

## 6. 错误

未登记资源、非本地探针、修订与清单不符、检查点缺失或验收未完成时拒绝操作。候选身份或业务探针不符不能视为切换成功。

旧 `git` 字段或把 Git、SSH 辅助程序填入 `podman` 时返回 `source-release-registration-invalid`。候选仓库与源仓库格式不一致时返回 `candidate-object-format-mismatch`。基线变更时返回 `candidate-base-changed`。候选越过直接发布范围时返回 `candidate-compatibility-receipt-required`，授权在构建期间消失时停止发布。

## 7. 验收测试

- 验收：`backend/tests/performance-release.test.ts#measured optimization must pass review, current QA and publication before activation, fenced extension load, rollback and revocation`

- 验收：`backend/tests/git-runtime-native-free.test.ts#runs the staged control plane doctor and execution node with no native tools`
- 验收：`backend/tests/factory-release-pipeline.test.ts#publication unknown requires reconciliation and cannot be retried blindly`

工作流还运行工具用例 `tools/management-inventory.test.ts` 中的 `maintenance rehearses legacy Machine conversion in a frozen copy and rejects altered continuity proofs`。

- 验收：`backend/tests/execution-plane.test.ts#node memory checks distinguish reclaimable macOS pages from exhausted or invalid samples`
- 验收：`backend/tests/execution-plane.test.ts#node memory checks enforce both the live estimate and the configured limit before starting`
- 验收：`backend/tests/execution-capacity-backoff.test.ts#portable Machine declines back off independently per host until each exact retry deadline`
- 验收：`backend/tests/execution-capacity-backoff.test.ts#capacity backoff follows the connection generation and keeps a sealed takeover intact`

- 验收：`backend/tests/local-business-matrix.test.ts#both stores run the published script and Machine after both live sources change`
- 验收：`backend/tests/execution-plane.test.ts#execution plane runs the same Bun machine locally and on three outbound WebSocket workers`
- 验收：`backend/tests/execution-plane.test.ts#an explicitly approved Machine hands sealed work to a second worker when the first drains`
- 验收：`backend/tests/execution-plane.test.ts#a pure Machine changes hosts before start and retries a lost run only after explicit evidence`
- 验收：`backend/tests/execution-plane.test.ts#a delegated Foreman turn follows its original host and claim through the outbound worker protocol`
- 验收：`backend/tests/remote-harness.test.ts#remote Operator dispatches scoped Machine tools through management and fences revoked steps on both stores`
- 验收：`backend/tests/bun-runtime.test.ts#Bun runtime starts with prebuilt or missing Web assets without installing the browser driver`
- 验收：`backend/tests/bun-runtime.test.ts#Bun runtime manifests and resolved Harness packages exclude Node binaries`
- 验收：`backend/tests/bun-runtime.test.ts#Bun runtime release checks reject bundled executables and missing Harness launchers`
- 验收：`backend/tests/bun-runtime.test.ts#sealed source releases load their own locale catalog, prompts and skill mirrors`

- 验收：`backend/tests/factory-maintenance.test.ts#supervisor detects failure, reconciles a previous restart and verifies recovery with its own journal`
- 验收：`backend/tests/factory-maintenance.test.ts#maintenance registration limits targets to enrolled local services and rejects remote probes`
- 验收：`backend/tests/factory-maintenance.test.ts#candidate identity and business probes gate publication and confirm rollback over HTTP`
- 验收：`backend/tests/factory-release-native-free.test.ts#candidate sha1 preserves modes and gitlinks, guards edits and reconciles its receipt`
- 验收：`backend/tests/factory-release-native-free.test.ts#candidate sha256 preserves modes and gitlinks, guards edits and reconciles its receipt`
- 验收：`backend/tests/factory-release-native-free.test.ts#source release builds a packed ref and candidate, checks the sealed slot and rehearses rollback`
- 验收：`backend/tests/harness-verification.test.ts#checks a fresh ACP session and requires the official prompt to end normally`

### Release manifest signing

`backend/src/release-signing.ts` defines the `mao.release-signing/1` release envelope. It canonicalizes a file manifest, computes a `sha256:` manifest digest, signs it with Ed25519, and verifies the key identifier, digest, algorithm, file paths, sizes and signature before acceptance. `factory release keygen`, `factory release sign` and `factory release verify` provide the offline operator boundary. CI and internal tests may generate an ephemeral self-signed key pair. A self-signed key is an internal trust anchor and does not represent a public release certificate, S3/COS receipt, or macOS notarization.

- 验收：`backend/tests/release-signing.test.ts#release signing generates an Ed25519 self-signed envelope and verifies its canonical digest`
- 验收：`backend/tests/release-signing.test.ts#release signing is invariant to file input order and rejects tampering or a wrong key`
- 验收：`backend/tests/release-signing.test.ts#release signing persists a self-signed CI fixture without external tools`
- 验收：`backend/tests/release-signing.test.ts#release signing rejects traversal, duplicate files and unsupported key types`
- 验收：`backend/tests/release-signing-cli.test.ts#factory release CLI keygen sign and verify use a temporary self-signed CI key`

## 8. 错误示范与正确示范

错误示范是看到进程启动就宣告新版本可用。正确做法是核对实际修订、宪法版本、就绪和业务探针，保存本次操作回执。

## 9. 风险与注意事项

生产维护需要独立授权与目标配置。真实 Harness 见证可能消耗外部额度，缺少依赖时应记录未验证。超时后先查询回执，再决定是否重试。

发布测试用受控进程替身模拟 Podman 的 `info` 和 `run`，其余步骤执行实际的源码归档、目录封装、检查点恢复和清单校验。部署前仍需在目标宿主验证 rootless Podman、固定镜像、离线缓存和实际业务探针。

