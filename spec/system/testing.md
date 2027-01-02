# 规格校验、测试映射与验证边界

## 1. 目的与范围

本篇定义哪些测试随仓库运行、哪些验证需要真实外部依赖。每个组件第 7 章列出代表性行为，本章维护活动验收文件全集。
默认单元测试和 Bun 验收不得依赖已安装的浏览器、CrossDesk、Lean、Git、Docker/Podman、WSL、数据库服务或在线模型。带有 `@external-acceptance-file` 标记的测试文件不会进入默认验收分片，只由独立的 `bun run acceptance:external` 运行。未配置的外部条件按条件跳过。

运行 `bun --no-install --no-env-file run tools/verify-native-git-free.ts` 可单独验证内置 Git。追加 `--receipt <file>` 保存平台、用例和拦截记录。启动器清空 PATH、Path、Git 和 SSH 相关配置，禁止子进程调用原生 Git、SSH 或凭据工具。CI 在 Windows、macOS 和 Linux 上先执行此检查。独立原生互操作测试只把外部工具用作参考实现。

配对传输验收向真实执行节点提供固定 256 MiB 内存样本，逐任务核对申请量和调度检查。生产节点继续使用实际可用内存。macOS 的真实内存采样可能调用 `/usr/bin/vm_stat`，因此 CI 单独执行 `execution-plane.test.ts` 的内存用例。空 PATH 验收内对这个命令仍严格拦截。

## 2. 依赖

- 实现：`tools/harness.ts#acceptance`
- 实现：`tools/verify-native-git-free.ts#runNativeFreeSmoke`
- 实现：`tools/native-git-policy.ts#nativeGitPolicyProblems`
- 实现：`backend/src/chrome-install.ts#resolveChrome`
- 实现：`backend/src/browser-runtime.ts#browserRuntimeSettings`
- 实现：`backend/src/browser-runtime.ts#localCdpUrl`
- 实现：`backend/src/browser-runtime.ts#cloakBrowserModulePath`
- 实现：`tools/acceptance-git-fixture.ts#prepareAcceptanceGitFixture`
- 实现：`tools/spec-consistency.ts#inspectSpecifications`
- 实现：`tools/spec-consistency.ts#acceptanceProblems`
- 实现：`tools/module-policy.ts#modulePolicyProblems`
- 实现：`tools/documentation-policy.ts#inspectComponents`
- 实现：`tools/documentation-policy.ts#documentationProblems`
- 实现：`tools/documentation-policy.ts#inspectPages`
- 实现：`tools/prompt-audit.ts#auditPrompts`
- 实现：`tools/prompt-index.ts#syncPromptFiles`
- 实现：`tools/mrl-conformance.ts#runMrlConformance`
- 实现：`tools/test-windows.ts#testProcessWindowPolicy`
- 实现：`tools/external-acceptance-paths.ts#unmarkedExternalCommandTests`
- 实现：`tools/native-git-policy.ts#nativeGitPolicyProblems`
- 实现：`tools/verify-native-git-free.ts#nativeFreeEnvironment`
- 实现：`tools/verify-native-git-free.ts#spawnNativeFree`
- 实现：`tools/acceptance-paths.ts#exactBunTestPath`
- 实现：`tools/test-manifest.ts#classifyTestSource`
- 实现：`tools/test-manifest.ts#testResourceCapacity`
- 入口：`tools/external-acceptance.ts`

## 3. 接口

在根目录使用 `bun run docs:check` 做快速静态检查。`bun run acceptance:bun` 执行完整的活动规范、代码策略与 Bun 验收。`bun run acceptance:fast` 执行 manifest 中的纯测试和已审计的隔离子进程测试，但会排除 Harness 矩阵和已知长时动态/legacy 场景，适合开发反馈，不能替代完整验收。`bun run backend:test` 只运行后端自包含测试，自动排除 `@external-acceptance-file` 文件。`bun run tools/harness.ts parity --json` 额外输出覆盖情况并检查后端类型。推送前运行 `bun run verify:bun`。

## 4. 数据格式

活动文件来自 `backend/tests`、`backend/runtime`、`backend/mrl` 和 `tests/fakes` 下的 `*.test.ts`。表中每个路径对应一个文件。组件验收绑定使用文件路径和静态用例名称。JUnit 按 `file`、`name` 标识结果，Windows 分隔符统一转成斜线。

每个默认验收文件会生成一个测试 manifest。manifest 保存规范化路径、资源 tags、资源 locks、执行 lane、静态 weight 和容量。当前资源 tags 包括 `pure`、`sqlite`、`archive`、`process`、`process-isolated`、`network`、`realtime`、`global-mock`、`large-io` 和 `external`。资源 lock 用于表达跨文件的共享约束，当前包括 `archive-io`、`child-process`、`process-isolated`、`file-sqlite`、`loopback`、`wall-clock`、`global-mock` 和 `large-io`。分类规则来自测试源码，边界不明确的文件可通过 manifest override 明确声明 tags、locks、lane、capacity 或 weight。

资源容量是调度约束。`archive-io`、`child-process`、`wall-clock`、`global-mock` 和 `large-io` 默认容量为 1，`process-isolated` 容量为 3，`file-sqlite` 和 `loopback` 默认容量为 2。一个分片占用其全部文件 locks 的并集，只有各 lock 的当前占用量都低于容量时才能启动。快速验收使用同一调度器，选择纯测试和已审计的隔离子进程测试，并排除已登记的长时场景，只验证所选文件的绑定覆盖。未知 lock、重复且不一致的 manifest 事实、未登记的验收文件或无法证明覆盖关系时按失败处理。

## 5. 行为

类型检查、Vite 开发服务和发布构建在执行包内命令时指定 `--bun`，即使系统已安装 Node，带 Node 启动声明的工具也使用 Bun 执行。

文档、模块策略、提示词与界面文案检查使用前端工作区的 TypeScript 7 原生编译器。前端引用后端共享模块时同时加载 `backend/bun-shim.d.ts`，保持 Bun 的 `.mrl` 文本模块和运行时全局类型一致。检查通过异步接口读取语法树和符号，等待全部诊断完成后释放编译器。安装依赖时须保留当前平台的 TypeScript 二进制包。

1. 检查组件、手册、MRL 诊断与标准库、Factory Profile 输入关系、测试清单。根目录只保留英文首页 `README.md`，各翻译版位于 `docs/README_<语言代码>.md`。所有首页都检查本地链接和 Bun 版本。按目录收集验收文件，使用仓库根相对的显式文件路径交给 Bun，避免按名称筛选命中 `output` 内的旧副本。不从文档中拼接待执行命令。
2. 默认分片只运行自包含验收，合并 JUnit，检查绑定用例真实通过，不定位、下载或启动浏览器，也不连接 CrossDesk、Lean、Git、容器、WSL、数据库服务或在线模型。直接启动 Git 等外部命令的测试必须带 `@external-acceptance-file` 标记，由静态门禁拒绝未标记的测试。带有该标记的文件由 `bun run acceptance:external` 单独运行，命令只复用已提供的外部环境，不负责下载或安装。Windows 测试子进程默认隐藏独立控制台窗口，CrossDesk 原生窗口夹具仍保持可见。`test-windows` 的静态门禁会拒绝测试源码中未明确设置 `windowsHide: true` 的 Node `child_process` 调用，也会拒绝 `MAO_CROSSDESK_TEST_WINDOW` 或 `MAO_CROSSDESK_TEST_HOST` 仿真进程的可见 Bun 子进程调用，包括先保存到局部变量再启动的间接调用。测试派生的 Bun 子进程会自动预加载同一门禁，因此嵌套 worker 不能绕过隐藏规则，防止新增测试绕过策略并避免 Windows 终端窗口反复弹出。默认验收先按 manifest 的主 lane 形成资源分片。不同资源池可以完全并行，同一资源 lock 按容量限制并发，一个分片内部串行运行测试文件。调度器在分片启动前取得所有 locks，在成功、失败或异常退出后释放，避免共享 host adapter、进程级 mock 和临时资源互相干扰。`global-mock` 只保证独立分片之间的互斥，不能把跨 Bun 进程的 JavaScript global mock 当作硬互斥机制。验收分片中每个用例默认限时 90 秒，以容纳 Windows、归档与恢复的磁盘开销。该默认值由 tools/test-timeout.ts 统一提供，可通过 MAO_TEST_TIMEOUT_MS 显式覆盖，单个用例显式声明的时限继续优先。`tests/fakes` 提供转录、校验器与上游替身。Machine 产物验收覆盖直接写入被拒、授权、来源证明、重试及私有修订。
3. 完整校验还执行 `bun test ./tools/`、MRL 一致性数据与内核规则触发检查、后端类型检查、Web 回归、前端类型和发布构建。工具目录含文档与代码策略回归、SQLite 兼容性和缺失 PostgreSQL 配置时的拒绝测试。`native-git-policy` 在每次活动规范和验收检查中扫描 `backend/src`、`backend/runtime` 与 `deploy`，拒绝原生 Git、SSH、Credential Manager、可执行路径和镜像包依赖。`verify-native-git-free` 提供空 PATH、清除 `GIT_*` 配置并拦截 Git/SSH 可执行文件的 smoke-test 启动器。Web 回归复用统一的 90 秒默认单测超时和 `MAO_TEST_TIMEOUT_MS` 覆盖。新增标准函数、诊断或规则必须同步更新语言资料与覆盖证据。
4. 异步业务迁移检查引用重映射、文件授权、失败回滚、凭据重新配置与历史运行隔离。真实 SQL 环境另见[兼容性验收](sql-compatibility.md)。
5. `bun run test:harness-matrix` 执行离线 ACP 矩阵。标准验收按 `ACP/运行时/角色/组/场景` 核对 JUnit，每个组合须恰好成功一次。清单和运行时注册表不匹配、缺项、重复或跳过均阻止通过。
6. 两工位交付用例按下游任务声明的容器路径匹配暂存文件，核对实际字节。在支持本地挂载的环境还检查启动命令将同一文件只读挂到该路径。
7. 验收入口把测试项目的占位 Git 地址定向到临时仓库。直接交付拦截用例的 `https://example.test/producer` 没有 `.git` 后缀，也需要单独映射，确保能走到产物校验。
8. [角色提示词](prompts.md)的离线测试比较九语模板、条件分支、角色文件、工具帮助和错误回执。工具测试还检查 YAML 依赖、代码声明、资源索引与技能镜像。真实模型评测单独按需发起，不列入活动验收、离线 ACP 矩阵或推送前校验，离线通过也不代表真实模型已对齐。
9. [dsh 感知联验](../../docs/zh-CN/perception-acceptance.md#使用本机-dsh-验收)显式运行 `bun --no-env-file tools/validate-dsh-mcu-perception.ts output/validation/<new-run-directory>`。需要本机 dsh、`DEEPSEEK_API_KEY`、MCU 原生库、默认模型和固定摘要的 XCalc 录制帧。结果包括 `report.json`、`trace.json`、`requests.jsonl`、`timeline.jsonl`、截图与清单。此项使用在线模型，独立于默认离线验收。

## 6. 错误

失败、跳过、空报告、漏跑已登记文件或绑定用例、未知验收文件、manifest 中的未知资源 lock、重复占用超出容量、无法释放的分片锁以及 `.only` 均会阻止通过。标记为 `@external-acceptance-file` 的文件只由独立外部验收命令执行，默认验收不会把它们视为已运行。部分外部验证按条件注册。未启用时，不能据此声称已验证对应环境。

## 7. 验收测试

- 验收：`backend/tests/test-windows.test.ts#Windows test processes hide console windows including CrossDesk fixtures`
- 验收：`backend/tests/test-windows.test.ts#test sources cannot spawn Node child processes without an explicit hidden-console option`
- 验收：`backend/tests/test-windows.test.ts#standalone test helpers hide nested Bun launches outside the test preload`
- 验收：`backend/tests/test-windows.test.ts#Bun acceptance uses exact repository-relative files and cannot select output copies`

测试预加载只作用于测试进程。独立 Agent 夹具、嵌套启动器、Git 验收准备和本机监督器须在各自的 Bun 启动点隐藏 Windows 控制台。验收同时扫描测试辅助文件，防止独立进程绕开预加载。

- 验收：`backend/tests/business-recycle.test.ts#every README language requires its exact recycle confirmation with the original unit name`

- 验收：`backend/tests/prompt-catalog.test.ts#keeps history boundaries and interpolated messages opaque in the localized catalog`

- 验收：`backend/tests/harness-matrix.test.ts#covers every official Harness and role with unique offline ACP scenarios`
- 验收：`backend/tests/harness-matrix.test.ts#rejects incomplete or inconsistent static ACP dialogues`
- 验收：`backend/tests/business-runtime.test.ts#rejects direct staged Operator products before downstream dispatch`

- 验收：`backend/mrl/checker.test.ts#applies the evaluation budget separately to each template interpolation`
- 验收：`backend/mrl/rules.test.ts#counts derived bindings against the rule budget independently of input row count`
- 验收：`tests/fakes/fakes.test.ts#emits the official stream-json-shaped fake agent result`
- 验收：`tests/fakes/fakes.test.ts#serves the scripted Anthropic fixture without a model API`
- 验收：`backend/mrl/mrl.test.ts#reports stable MRL runtime codes`
- 验收：`backend/mrl/proof.test.ts#MRL closed-loop proof establishes an owner and a finite next step`
- 验收：`backend/tests/mrl-responsibility-runtime.test.ts#production responsibility adapter fails closed when lifecycle owner is missing`
- 验收：`backend/tests/mrl-responsibility-runtime.test.ts#production responsibility adapter reports a stable proof failure for incomplete recovery`
- 验收：`backend/tests/mrl-responsibility-runtime.test.ts#stale lease and generation credentials remain fenced by the production proof`
- 验收：`backend/tests/mrl-responsibility-runtime.test.ts#unknown script effects are assigned to the business Foreman`
- 验收：`backend/tests/mrl-responsibility-runtime.test.ts#production adapter proves the complete lifecycle domain and closes each generation`
- 验收：`backend/tests/machine-runtime-fencing.test.ts#public Machine runtime management accepts only an evidence reference, not a forged lease summary`
- 验收：`backend/tests/inside-capabilities.test.ts#Inside capability sessions bind the shared Machine runtime lifecycle when configured`
- 验收：`backend/tests/inside-capabilities.test.ts#resource-only and prompt-only MCP sources keep their independent surfaces`
- 验收：`backend/tests/inside-capabilities.test.ts#Foreman MRL can independently route resource and prompt surfaces`
- 验收：`backend/tests/inside-capabilities.test.ts#OpenAPI and GraphQL adapters forward revision and source generation metadata`
- 验收：`backend/tests/inside-capabilities.test.ts#Catalog reopen closes stale providers and rediscoveries without replaying writes`
- 验收：`backend/tests/inside-capabilities.test.ts#Catalog performs one shared read handshake after transport loss and never replays a write`
- 验收：`backend/tests/crossdesk-local.test.ts#CrossDesk runtime bridge retires the capability registry across desktop generations`
- 验收：`backend/tests/capability-registry.test.ts#capability registry accepts a reviewed cluster projection without relay credentials`
- 验收：`backend/tests/cluster-network-process.test.ts#real Bun MAO processes share CrossDesk desktops and fenced MCP capabilities over HTTP`
- 验收：`backend/tests/cluster-network-server.test.ts#startServer persists CrossDesk projection and lease across restart`
- 验收：`backend/tests/cluster-network-server.test.ts#startAsyncServer exposes the same durable CrossDesk node entry`
- 验收：`backend/tests/cluster-network-server.test.ts#projection source keeps healthy peer and clears after total outage`
- 验收：`backend/tests/cluster-network-server.test.ts#real server membership routes register heartbeat list and revoke a second MAO node`
- 验收：`backend/tests/cluster-node-http.test.ts#cluster node HTTP routes protect membership and heartbeat credentials`
- 验收：`backend/tests/cluster-node-registry.test.ts#cluster node registry protects invite registration, heartbeat and reconnect`
- 验收：`backend/tests/cluster-node-registry.test.ts#cluster node registry marks heartbeat timeout suspect and rejects stale or split-brain projection claims`
- 验收：`backend/tests/cluster-node.test.ts#cluster node config resolves identity, state root and peers`
- 验收：`backend/tests/cluster-node.test.ts#cluster node identity persists lifecycle and defaults project projections`
- 验收：`backend/tests/async-portability.test.ts#async business portability remaps business references across a provider boundary`

### 7.1 活动 Bun 验收

| 文件 | 验证 |
|---|---|
| `backend/tests/test-windows.test.ts` | Windows 子进程隐藏控制台的策略、Node 调用静态门禁、精确验收路径，同时保留 CrossDesk 原生窗口夹具的可见性 |
| `backend/tests/cluster-network-process.test.ts` | 两个真实 Bun MAO 子进程的回环 HTTP 集群验收，覆盖 CrossDesk 桌面共享、显式接管/交还、MCP 写租约、调用回执和旧代次 fencing |
| `backend/tests/cluster-network-server.test.ts` | 通过 `startServer` 与 `startAsyncServer` 启动真实 MAO 入口，覆盖设备身份、节点成员邀请/注册/heartbeat/撤销、投影与租约重启恢复、健康 peer 保留和全 peer 失联清理 |
| `backend/tests/cluster-node-http.test.ts` | 受保护的节点成员注册、凭据心跳和管理端点权限 |
| `backend/tests/cluster-node-registry.test.ts` | 节点 invite、注册、heartbeat、失联恢复、撤销、凭据轮换和 split-brain 投影围栏 |
| `backend/tests/cluster-node.test.ts` | 节点配置校验、身份持久化和默认启动参数 |
| `backend/tests/a2a-client.test.ts` | 外部 Agent 客户端的收发、句柄归属、协议与网络限制 |
| `backend/tests/a2a-delegation.test.ts` | 两种控制面的外部委托核验与运行入库 |
| `backend/tests/a2a-directory.test.ts` | 两台离线工厂的双向连接、凭据指纹和角色授权 |
| `backend/tests/a2a-http.test.ts` | 两种控制面的厂长发现、申请、授权、任务查询和撤销 |
| `backend/tests/a2a-mailboxes.test.ts` | 两类受信邮箱、委托范围、逐轮核验和凭据保护 |
| `backend/tests/a2a-turns.test.ts` | 外部轮次的会话隔离、事务去重与回复范围 |
| `backend/tests/sqlite-event-log.test.ts` | 同步、异步 SQLite 的事件索引升级、稀疏历史、分类、作用域、当前归属与游标翻页 |
| `backend/tests/api.test.ts` | 业务系统和项目接收、密钥保险箱与资源恢复、source-tool 资源就绪后的 UnitRun 恢复、资产限量与归档排序、对话入队及取消、SSE 分页回放与跨进程写入、业务运行外部 ID 与幂等键冲突拒绝 |
| `backend/tests/prompt-catalog.test.ts` | 界面和提示词语言独立设置、九语模板完整性、兼容输出、角色与项目条件、历史边界、用户文本不重复展开、按需技能入口及 `prompts/professor/*.yaml` 静态 Professor identity/runtime prompt 记录 |
| `backend/tests/storage-providers.test.ts` | 默认本地 provider 选择、远程生产状态的同步 `createApp` 拒绝、OpenBao KV/Transit HTTP 边界、S3 凭据错误、幂等读写与回滚删除、同步生产状态 provider 注入兼容，以及本地应用 provider 状态投影 |
| `backend/tests/storage-cutover.test.ts` | 冻结工厂迁移、跨存储内容核验、旧授权失效、会话与回执延续、三连接接管与代次隔离 |
| `backend/tests/legacy-authority.test.ts` | 异步和本地仓储在冻结与切换后的会话隔离、只读查询和嵌套事务 |
| `backend/tests/management-retention.test.ts` | 离线 CAS 可达性审计、版本树和检查点验证、历史保留、未分类与暂存字节统计、损坏和缺失对象 |
| `backend/tests/storage-bun-sql.test.ts` | Bun 原生 SQLite/PostgreSQL/MySQL 连接池、Promise-only 异步数据库边界、异步事务、占位符转换、MySQL 保留标识符转义、迁移、provider fail-closed，以及异步工厂不构造同步 CLI SQL provider 的静态门禁 |
| `backend/tests/async-db.test.ts` | Promise-only AsyncBusinessStore 的业务系统、项目、业务单元、物料、Run、密钥申请、对话、Foreman 队列和事件事务。覆盖厂长开单的可信来源、终态事件绑定和两个连接恢复同一封结果。Machine 人类阻塞使用统一 Foreman 动作卡承载付款交接、稳定请求编号和幂等恢复 |
| `backend/tests/secret-validator.test.ts` | 两个入口按领取与失败代次重试厂长消息，项目密钥首次提交的多入口竞争、撤销、回滚、Vault 回读、验证摘要、失败重开与成功后请求可用 |
| `backend/tests/crossdesk-library.test.ts` | 同进程 Bun Worker 关闭时清理句柄、拒绝排队请求。用内存中的 ABI 替身检查同步调用期间主事件循环仍可运行、BGRX32 帧边界和缓冲区传输、采集失败不重放、旧库 JSON 兼容 |
| `backend/tests/crossdesk-local.test.ts` | 桌面组件按需获取、签名和缓存、只读预览暂停与专属采集交接、视口尺寸位图复制、工作台交接、旧代次拒绝、显示器 surface 的代次与输入租约、显示器排除后的能力边界、虚拟显示器关闭。Windows 可选 MAO_CROSSDESK_TEST_HOST 和 MAO_CROSSDESK_TEST_WINDOW 运行 fork 实际 IPC 验收。再指定 MAO_MCU_TEST_MODULE、MAO_MCU_TEST_LIBRARY 和 MAO_MCU_TEST_ORT 验证模型、控件和单次获准输入。MAO_CROSSDESK_PREFLIGHT_HOST 指向发行构建，验证离线体检。设置 MAO_CROSSDESK_CANDIDATE_MANIFEST 后用临时测试签名验证本地候选的完整安装。另有真实 Win32 HWND/PID fixture 探针，但因缺少匹配签名 window-target Host/Library release 保持 external-pending |
| `backend/tests/browser-socket-rate.test.ts` | Machine浏览桌面投影在观看、Agent 操作和人工接管之间的帧率选择，人工接管目标 60 FPS，交还后回到低采样率 |
| `backend/tests/server-startup-latency.test.ts` | Machine 网关恢复较慢时，静态页面、Web bootstrap 和浏览器 socket ticket 仍可先响应，不把 MAO 外壳阻塞在网关恢复之后 |
| `backend/tests/machine-gateway-routing.test.ts` | 同步和异步服务器对 Machine 发布路径、管理路径、readyz 与 Web/浏览器路径采用正确的网关等待边界 |
| `backend/tests/capability-registry.test.ts` | reviewed cluster projection 的 Machine capability registry 校验，拒绝把 relay、应用或生命周期令牌混入 source manifest |
| `backend/tests/cluster-capability.test.ts` | 集群能力投影的本地 AsyncStateDatabase 注册、心跳、租约 fencing、撤销事件与受保护目录 API |
| `backend/tests/cluster-capability-resolver.test.ts` | registry-backed resolver 的本地双节点 relay、工具/资源/提示词目录、写租约、Machine metadata mismatch、撤销和生命周期 guard |
| `backend/tests/cluster-capability-relay.test.ts` | 不依赖外部软件的双节点进程内和 Bun 本地 HTTP relay，覆盖 MCP/OpenAPI/GraphQL 统一 Catalog、资源、提示词、写租约、requestId 幂等和 catalog/connection epoch fencing |
| `backend/tests/cluster-capability-relay-race.test.ts` | 对账期间旧的 in-flight relay 调用完成时，CAS 防止迟到结果覆盖已持久化的对账回执 |
| `backend/tests/cluster-cli.test.ts` | cluster reconcile CLI 的 URL、JSON 载荷、Bearer 凭据转发和非成功 HTTP 状态退出码 |
| `backend/tests/management-plane-capability-path.test.ts` | 管理平面允许带投影凭据的 capability relay 与 reconcile 请求通过路由门禁 |
| `backend/tests/cluster-capability-target-directory.test.ts` | 本地 active Machine/runtime/source provider 目录注册、撤销/过期投影拒绝、完整投影身份围栏、ready fail-closed、代际替换、撤销、shutdown 和 provider 清理 |
| `backend/tests/crossdesk-lifecycle-registration.test.ts` | 同步与异步服务在缺少 `MAO_DESKTOP_MACHINE_ID` 时自动创建隐藏 desktop Machine 生命周期，随后仍在发行配置无效时失败关闭并保留降级状态 |
| `backend/tests/external-app-process.test.ts` | 独立外部应用进程的 CrossDesk 配置、应用故障、CrossDesk 修复、MCP 恢复、丢失客户端回执后的 effect evidence/reconcile，以及进程重启后 generation 变化、旧回执阻断和新实例空状态对账 |
| `backend/tests/interactive-interface.test.ts` | 交互界面身份、发布、生产单元绑定、同步运行状态持久化、跨业务系统绑定拒绝和旧运行代次 fencing |
| `backend/tests/interactive-interface-bridge.test.ts` | 交互界面 Bridge 的绑定、Machine、API revision 与 instanceRef fencing，角色授权，mcp2cli 写入幂等和未知效果回执 |
| `backend/tests/interactive-interface-routes.test.ts` | 同步交互界面快照、聚合读取和控制调用权限边界 |
| `backend/tests/interactive-interface-async-routes.test.ts` | 异步交互界面快照、聚合读取、持久控制操作接受回执、SSE 首帧与交互界面事件投影 |
| `backend/tests/interactive-interface-action-recovery.test.ts` | 交互界面 action 的并发 claim、Machine unavailable 重开、unknown 不重放，以及同步/异步 final receipt callback 身份围栏 |
| `backend/tests/interactive-interface-supervisor.test.ts` | 交互界面 Bun/容器 supervisor 的 release 选择、generation fencing、ready endpoint proof、停止和阻断状态 |
| `apps/interactive-interface/tests/contracts.test.ts` | Next.js 交互界面生命周期、绑定身份和操作合同类型 |
| `apps/interactive-interface/tests/routes.test.ts` | Next.js BFF snapshot、operations 路由的 no-store、输入校验和回执合同 |
| `apps/interactive-interface/tests/components.test.ts` | Next.js 无偏好挂载 surface 的 manifest、可选 context capability、状态工具和回执工具 |
| `backend/tests/mcp2cli-ledger.test.ts` | mcp2cli 持久台账的 requestId 与 surface 幂等、并发 claim、跨节点仲裁 token/epoch fencing、late-claim 过期租约回收、server clock skew 拒绝、事务状态转换、事件 counter、schema version、provisional recovery、对账证据身份、独立 machine/operator/foreman 授权回调、MCP/OpenAPI/GraphQL 统一 Catalog bridge、真实 Catalog 写 action 的台账接线与回放，以及 reviewed CrossDesk application 写调用的 requestId 回放和 unknown/reconcile fencing |
| `backend/tests/mcp2cli-cli.test.ts` | mcp2cli CLI 的持久台账 begin/claim/return/get/events 命令、unknown effect 与 reconcile 回执，以及参数冲突和租约校验 |
| `backend/mrl/kernel.test.ts` | MRL Kernel Stage 1 的模块/import、inductive、typed definition、归约、结构递归边界、函数签名应用类型检查、theorem equality 类型检查、`by decide` Bool 边界、dependent proof bridge 和文本 proof-term bridge 验证 |
| `backend/mrl/dependent.test.ts` | MRL Kernel Stage 3 依赖类型 vertical slice 的多级 Universe、Pi 层级、lambda、应用、beta 归约、捕获避免和非法 universe 拒绝 |
| `backend/mrl/dependent-module.test.ts` | Stage 3 依赖类型模块声明、定义与 theorem proof-term 检查、原子失败、导入顺序、缺失/循环/越界模块拒绝 |
| `backend/mrl/inductive.test.ts` | MRL Kernel Stage 5/8 的 Nat/Bool 构造器、字段类型声明验证、参数/索引族构造器结果和 typeArgs 检查、模式覆盖接入、嵌套子模式、分支绑定、直接递归归纳假设、显式 dependent motive 和受限归纳消去验证 |
| `backend/mrl/implicit.test.ts` | MRL Kernel Stage 6 的隐式参数推断、预期结果约束、类型类实例解析、缺失/歧义实例与稳定边界诊断 |
| `backend/mrl/pattern-coverage.test.ts` | MRL Kernel Stage 7 的有限构造器覆盖、嵌套模式、冗余分支、构造器元数和递归深度边界 |
| `backend/mrl/proof-terms.test.ts` | MRL Kernel Stage 4 proof-term/elaborator vertical slice 的变量、lambda、应用、`rfl`、`Eq.rec`、theorem API 与稳定失败诊断 |
| `backend/mrl/tactics.test.ts` | MRL Kernel Stage 10 受检查 tactic 前端的 `rfl`、`exact`、`assumption`、`intro`、错误隔离与 dependent module 原子接纳 |
| `backend/mrl/tactics-apply.test.ts` | MRL Kernel Stage 10 `apply` 多前提生成、依赖前提 fencing、结论 fencing 与稳定错误码 |
| `backend/mrl/tactics-constructor.test.ts` | MRL Kernel Stage 10 内置 `And` constructor 双子证明、前提 fencing 和非目标拒绝 |
| `backend/mrl/universe.test.ts` | MRL Kernel Stage 6 universe arithmetic 的显式 level、`max` 归一化、累积排序与参数上下文验证 |
| `backend/mrl/lexer.test.ts` | MRL source lexer 的 ASCII whitespace、非法字符、数字边界和字符串转义拒绝 |
| `backend/tests/crossdesk-device-registry.test.ts` | CrossDesk 一次性设备引导凭据、平台范围、持久登记、撤销和重启恢复、设备令牌一次性回执、心跳续租、活动投影绑定的租约、确定性冲突仲裁、投影删除/过期时的租约清理、自动撤销租约的 `lease_revoked` 事件、事务化控制面事件台账、过期 sweep、事件游标与令牌不泄漏 |
| `backend/tests/crossdesk-device-source.test.ts` | MAO 节点间受管理员 Bearer 保护的 relay-projections 读取、集群筛选、地址校验、恶意投影回执拒绝，多 peer 相同回执合并和冲突拒绝，以及单 peer 暂时失联时保留最近成功投影、全 peer 失联时失败关闭 |
| `backend/tests/crossdesk-device-route.test.ts` | 同步和异步 MAO HTTP 路由允许设备令牌完成注册、自身桌面投影和 lease acquire/renew/release，不把设备请求误判为缺少 MAO Bearer；同步 relay-projections 与 browser desktop relay 验证管理员 Bearer、投影脱敏和目标中继行为；事件查询验证管理员 Bearer、游标分页与凭据不泄漏，同时拒绝伪造凭据 |
| `backend/tests/crossdesk-device-lease.test.ts` | 宿主持有注册回执的内存心跳客户端、首个心跳失败阻止 LocalDesktop ready、撤销停止续租、传输重试、可选 projection/self 自注册、桌面 Machine 绑定 fencing 和桌面停用清理 |
| `backend/tests/crossdesk-dev-release.test.ts` | 本地开发发行配置只在启用时生成，优先使用 MAO 动态库并校验 `mao-computer-use-runtime/1` ABI，使用真实文件摘要和 Ed25519 签名，重复启动复用稳定清单，并允许显式受信的本地 file URL 发行包完成校验与暂存。EXE 仅覆盖显式开发适配器 |
| `backend/tests/crossdesk-application-catalog.test.ts` | 受控主机通过 CrossDesk pipe 发现受限 application MCP tools/resources/prompts，校验应用身份、代次、目录边界并通过同一传输调用 |
| `backend/tests/desktop-sharing.test.ts` | 多桌面目录登记与按目标路由、远端桌面只读观看、显式接管、输入和交还、工作台三平台 desktop tab 投影、投影 reconcile、重复标识与同一 Machine surface 冲突拒绝（含本机/静态桌面冲突）、relay 凭据轮换时连接代次推进并撤销旧写租约、旧帧回放退休和坏节点隔离、按 Machine 解析本机或集群应用 MCP catalog/provider、拒绝歧义 Machine 路由、按 requestId 区分远端写者、节点心跳失效时撤销桌面投影并验证恢复后的旧租约围栏、远端失败部分成功且本机启用失败可见，并验证远端 application observe/dispatch 修复代次及 resources/prompts 读取 |
| `backend/tests/machine-lifecycle-contract.test.ts` | 配置任务的 default/custom 生命周期、运行能力生命周期、责任交接、配置摘要一致性、代次和截止期限、可执行 recovery 事件，以及逾期监管判定 |
| `backend/tests/machine-runtime-fencing.test.ts` | 公开运行生命周期管理只接受外部 evidenceRef，拒绝伪造租约或 token 摘要 |
| `backend/tests/machine-local-lifecycle.test.ts` | 本地 Machine 的统一 create/start/stop/restart/remove 生命周期、配置持久化、状态围栏、可执行 recovery 事件和异常恢复 |
| `backend/tests/managed-browser.test.ts` | 工作台用户空白页首次导航与关闭、拓扑变更中的桌面快照、等待当前代次帧确认、跳过重复采集回调、首帧暂时不可用时局部重试、桌面接管后新建网页。模拟桌面源检查源分辨率协商、横竖屏 4K 尺寸、分块顺序和长度校验、未变区域差分省略与末块还原、旧版差分帧兼容、背压及完整帧确认。托管 Chrome 默认关闭，复用已安装版本，持久化账号并校验目标地址。离线核对绑定输入在异步查找后复查文档和控制权。验证 CloakBrowser 外置驱动配置、127.0.0.1 CDP URL 校验和单账号限制。无头验收自动启动临时独立 CDP Chrome，验证连接、导航、断开后 Chrome 继续运行。真实 Chrome 还覆盖正式 Chrome 定位与版本固定、普通浏览无头桌面指纹（`navigator.webdriver`、User-Agent、屏幕/窗口关系）、headed 授权探针指纹、国内/国外下载镜像选择、登录、弹出标签页、高分屏截图、连续投影及断开后的页面操作、账号隔离与重启恢复；`MAO_TEST_ZHIHU=1` 时实时验收所选驱动打开知乎问题页的正常内容 |
| `backend/tests/browser-login-observer.test.ts` | 显式隔离上下文中的登录绑定不启用 Runtime，过滤其他会话及旧文档事件。覆盖导航中的上下文销毁、重试、安装失败清理、共享调用方取消、挂起安装和 CDP 断开。无头验收自动验证真实 Chrome 在 Runtime 事件关闭时仍接收 DOM 通知，重定向、重载及延迟账号标志有效，页面主世界无新增监听变量，停止后不再通知或重新安装 |
| `backend/tests/host-browser.test.ts` | 主机所有者与工位双向授权、专用登录与登记轮换、提交结果核对和阻止重放。配置 `MAO_TEST_CHROME` 后以本机合成页面验证精确地址、账号标志和原生表单。 |
| `backend/tests/host-git.test.ts` | 已配对主机的单分支拉取、单仓库部署密钥、授权撤销、分块推送与断线后的远端引用核对。 |
| `backend/tests/git-identities.test.ts` | GitHub/GitLab PAT 身份的保险箱引用、GitLab 自托管域名、空账号、远端匹配缓存、手动身份优先级、撤销和公开投影脱敏。 |
| `backend/tests/git-core.test.ts` | 纯 TypeScript Git 仓库对象、提交、HEAD、refs CAS、祖先判断、树差异、归档和 fsck。 |
| `backend/tests/git-protocol.test.ts` | Git pkt-line、side-band、advertisement、upload-pack、receive-pack 和 report-status 协议编码、解码及错误边界。 |
| `backend/tests/git-protocol-v2.test.ts` | Git protocol v2 advertisement、ls-refs/fetch 请求 framing、响应 section、OID 和 ref-prefix 错误边界。 |
| `backend/tests/git-http-transport-v2.test.ts` | Smart HTTP protocol v2 discovery、ls-refs、fetch packfile response 和请求协商回退 fixture。 |
| `backend/tests/git-ssh.test.ts` | SSH Agent 签名、主机密钥固定、SSH 包编码和 Git SSH transport 的安全边界与错误处理。 |
| `backend/tests/git-native-free-smoke.test.ts` | 空 PATH 下同步和异步服务健康检查、GitHub 与 GitLab PAT 获取及缓存。 |
| `backend/tests/git-runtime-native-free.test.ts` | 本机和远端能力隔离、发行包工具白名单、空 PATH 下启动封装后的 doctor 与执行节点。 |
| `backend/tests/git-gateway-v2.test.ts` | 网关 v2 协商、按引用获取、授权撤销、空仓、原子更新和删除。 |
| `backend/tests/git-gateway-format.test.ts` | SHA-256 首次导入、历史恢复、跨格式拒绝与旧 SQL 字段兼容升级。 |
| `backend/tests/git-manager-migration.test.ts` | 旧 manager 连接只读提示、手动迁移、凭据撤销和轮询隔离。 |
| `backend/tests/git-gateway-v2-external.test.ts` | 外部验收。原生客户端以两种对象格式执行 v2 克隆、增量、浅克隆、部分克隆与推送。 |
| `backend/tests/git-http-backend-external.test.ts` | 外部验收。TypeScript 客户端与独立 Git HTTP 服务双向传输并复核 SHA-1 和 SHA-256 引用。 |
| `backend/tests/git-hosted-external.test.ts` | 设置 MAO_TEST_GIT_HOSTED=1，仅读取 GitHub、GitLab 示例仓库并校验 v2 对象闭包，禁止凭据和重定向。 |
| `backend/tests/git-ssh-pipe-external.test.ts` | Windows 显式设置 MAO_TEST_SSH_PIPE_AGENT=1，通过隔离的命名管道与 WSL 一次性 OpenSSH agent 验证签名、超时、断开和关闭。 |
| `backend/tests/git-openssh-external.test.ts` | 显式外部验收。非 root Unix 账号通过 MAO_TEST_SSHD 指定 sshd，真实 OpenSSH 与 Git 验证部署密钥、agent 和双格式传输。 |
| `backend/tests/git-signature-external.test.ts` | 外部验收。原生 Git、OpenSSH、GnuPG 生成签名提交，验证可信公钥与篡改拒绝。 |
| `backend/tests/git-ssh-policy.test.ts` | 默认应用的主机密钥固定、部署密钥口令、授权、轮换、撤销和成功身份缓存。 |
| `backend/tests/host-git-network.test.ts` | 配对主机本地凭据、目标绑定、主机公钥变化和 SSH SHA-256 传输。 |
| `backend/tests/registry-native-free.test.ts` | 双格式 Registry 快照、变更集、指针事务、回滚和可信验签。 |
| `backend/tests/backup-native-free.test.ts` | 备份及恢复校验，包括对象格式、HEAD、符号引用、路径、并发与失败隔离。 |
| `backend/tests/factory-release-native-free.test.ts` | 候选工作区编辑、真实归档、封存检查和回滚。 |
| `backend/tests/git-sha256-signature.test.ts` | SHA-256 Git 对象签名、规范化内容和 native-free 签名验证边界。 |
| `backend/tests/git-http-transport.test.ts` | Smart HTTP fetch、push、认证头、report-status 和失败时的 ref 不变。 |
| `backend/tests/git-sha256-pack.test.ts` | SHA-256 pack、bundle、REF_DELTA/OFS_DELTA、checksum 和 pack-store roundtrip。 |
| `backend/tests/git-sha256-http.test.ts` | SHA-256 Smart HTTP advertisement、fetch/push OID 协商和 64 字节 ref 命令。 |
| `backend/tests/git-sha256-external.test.ts` | 独立外部验收：原生 Git 生成 SHA-256 仓库由 TypeScript repository 读取，TypeScript pack 由原生 Git 建立索引并读取，验证双向对象互操作。 |
| `backend/tests/git-ssh-tcp.test.ts` | native-free SSH TCP KEX、加密/MAC、publickey auth、session exec 和 host-key policy fixture。 |
| `backend/tests/ssh-core.test.ts` | 共享 SSH Core 的 native-free session、host-key pin、Vault credential reference、typed exec、受控 upload/download 和 lease fencing。 |
| `backend/tests/ssh-machine.test.ts` | SSH server/Machine 注册合同、skill operation 的任意 shell 拒绝、ProjectTransferService 暂存校验与原子 rename、unknown transfer 和 reconcile 边界。 |
| `backend/tests/ssh-machine-archive.test.ts` | SSH server、Machine 和 transfer 归档的 Vault/lease 脱敏、项目 ID 重写、恢复后的 unknown 状态和 rebind placeholder。 |
| `backend/tests/ssh-cli.test.ts` | 结构化 SSH CLI 的 project upload、server health/inspect 命令合同，确认 CLI 只转发 typed HTTP 参数并拒绝任意 shell。 |
| `backend/tests/ssh-machine-http.test.ts` | SSH server/Machine HTTP 注册、Vault-only credential、skill binding、machine call receipt、项目 scope 和同步/异步 typed call parity。 |
| `backend/tests/human-lock.test.ts` | Human Lock 的 Principal 决策边界、继承规则、revision fencing 和 durable decision receipt。 |
| `backend/tests/human-lock-http.test.ts` | Human Lock 的同步/异步 HTTP 创建、项目范围、人工最终决策、继承解析、解锁和 receipt parity。 |
| `backend/tests/git-ssh-git-transport.test.ts` | SSH upload-pack/receive-pack duplex advertisement、pack fetch、receive-pack report-status、远端引用观察和 push 结果校验。 |
| `backend/tests/git-connections-ssh.test.ts` | 未绑定主机的 deploy-key direct SSH connection 通过 GitConnections 进入 TypeScript transport，覆盖 fetch 拒绝边界、push、远端 observe 和 reconcile 语义。 |
| `backend/tests/capability-resolution.test.ts` | 同步和异步 SANDBOX_GRANT_UNSUPPORTED capability resolution 的结构化动作、运行恢复和无镜像权限边界 |
| `backend/tests/constitution-action.test.ts` | 同步和异步 Constitution 修改申请卡片、结构化选项和治理边界，不直接写入 Registry |
| `backend/tests/constitution-governance.test.ts` | 核对默认正文、修改方案与完整草案的厂长对话、发起人、原子签批、生效基线及历史记录迁移 |
| `backend/tests/factory-maintenance.test.ts` | 独立宿主日志、受管服务恢复、候选工作区路径限制与发布探针 |
| `backend/tests/management-capabilities.test.ts` | 厂长邮箱、CLI 和 Web 的管理契约，九语帮助、示例、资源目录标识映射及轮次内参数、资源和重建诊断的语言一致性 |
| `backend/tests/operator-configuration-preflight.test.ts` | 同步与异步服务在无运行时检测共享配置影响，派发受影响工位，核对修复结果 |
| `backend/tests/operator-credential-delegation.test.ts` | 具名工位分配、端点及模型授权与撤销 |
| `backend/tests/operator-faults.test.ts` | 故障去重、丢失通知补建、显式重试和产物验证 |
| `backend/tests/fault-wait-api.test.ts` | 定时复查的取消回执、访问权限、CSRF、过期请求和幂等性，以及历史复查日志的项目隔离、游标分页与 SSE |
| `backend/tests/operator-experience-review.test.ts` | 厂长巡检开关与恢复、逐次取消、空闲跳过、业务变更唤醒与打印产物回执 |
| `backend/tests/operator-machine-client.test.ts` | 已安装 SDK 的单次交付、回执和退避、分片校验、浏览器会话和批处理调用。通过真实文件邮箱核对原会话与暂停 Machine 的完整观察、历史复读、快照兼容及完成后拒绝，另核对桌面标注依据、纠正、撤销和九种语言的权限说明 |
| `backend/tests/desktop-mailbox.test.ts` | Operator 真实文件邮箱和模拟桌面源，覆盖授权范围、精确附件、脚本交接、任务失效与邮箱销毁 |
| `backend/tests/continuous-perception.test.ts` | 核对单飞调度、撤销唤醒、过期拒绝、增量基准和引用轮换 |
| `backend/tests/execution-authority.test.ts` | 核对审批前计划冻结、尝试与用途绑定、同一输入域的别名互斥、接管、撤权和对账授权 |
| `backend/tests/perception-lease.test.ts` | 校验尝试和代次绑定、租约过期与撤销、权限隔离、恢复重授权、预算原子扣减和续期保留用量、可信决策切换、迟到扣费与同编号重入 |
| `backend/tests/desktop-execution.test.ts` | 在审批前检查宿主能力交集、逐步证据、输入与等待上限、签发记录淘汰和异步结束回执 |
| `backend/tests/perception-runtime.test.ts` | 使用模拟来源和 SQLite，校验授权、在途撤销、桌面纠正、画布重置与迟到交付、图片和计划失效、标注迁移与撤销、回执绑定与旧依据失效、已交付的决策依据、动作审批、异步中断与恢复、重开租约的用量和游标、计时、经验重绑、受信检查点、短时监听、跨来源工位预算、监听详情与事件分页、迟到扣费、并发等待、提前确认、完成写入时的阻断竞争与重启恢复，以及持续帧摘要注入、同回合读取配对 PNG、缓存授权撤销和同一回合预算 |
| `backend/tests/perception-runtime-signals.test.ts` | 核对 MCU 信号注册、基线、确认边沿回传、脚本与 Agent 并行投递、合并窗口、暂停恢复、事件投影和 MAO 因果深度保护 |
| `backend/tests/perception-signals.test.ts` | 核对信号订阅持久化、基线门控、时间窗口合并、独立 delivery、重试、因果断路器、来源失效和旧唯一约束迁移 |
| `backend/tests/operator-perception.test.ts` | 经 Operator 文件邮箱和同步、异步 SQLite 核对感知操作目录、持续帧读取参数传递、桌面区域纠正的同租约授权和修订检查、计划依据、防篡改与防重放、交接后租约失效和撤权、本地 Harness 生命周期、原会话唤醒、防止重复恢复与日志脱敏 |
| `backend/tests/perception-scheduler.test.ts` | 校验调度与专家预算、每租约串行、资源限额、公平性和取消，以及兼容来源的采集合并、撤权和历史隔离 |
| `backend/tests/perception-sharing-stress.test.ts` | 32 个模拟 Agent 对照私有与共享采集，核对逆序并发、撤权取消、失败重试、过载拒绝及资源回收 |
| `backend/tests/perception-wake.test.ts` | 使用同步与异步事件库验证等待登记、落库触发、回合中暂存、重建调度器后恢复、取消和撤权 |
| `backend/tests/perception-wake-acceptance.test.ts` | 用短时受控文件和隔离 Harness 验证等待登记、落库、单次恢复与确认。十分钟记录由独立脚本生成 |
| `backend/tests/perception-harness.test.ts` | 核对 Harness 能力、回合间事件预览、低优先级可靠事件消费确认、未读预览不得确认、外部来源缺口、决策依据失效和 DeepSeek 离线用量估算 |
| `backend/tests/perception-context.test.ts` | 核对初始结构、可信增量、同帧修订、已交付引用与标注来源、缺口重建、事件详情排序去重与完整省略数、稳定上下文、阶段性压缩、图片分级、去重扣费、拼图编号及像素权限复验 |
| `backend/tests/perception-events.test.ts` | 使用同步和异步 SQLite 核对订阅隔离、关键事件、连续确认、队列缺口，并验证监听停滞、失联、超时、证据引用上限、目标关闭与产物复核 |
| `backend/tests/perception-experience.test.ts` | 验证受信检查点、独立复核、跨运行核验、目标重绑和建议计划的独立审批 |
| `backend/tests/perception-trace.test.ts` | 核对执行经验复核、跨会话重绑定与失效，验证分段计时、缺失费用、并发时钟和配对实验的失败记录 |
| `backend/tests/perception-trace-adapter.test.ts` | 核对 Harness、工具请求和执行控制回执的关联，验证尝试隔离、异步受理与终态、取消及缺失时间点 |
| `backend/tests/desktop-continuous.test.ts` | 核对桌面预热、精确同帧、缺帧、授权、冷启动、过期、收回和经验范围 |
| `backend/tests/browser-continuous-perception.test.ts` | 核对浏览器持续融合、动作隔离、只读快照、撤权、冷启动、增量读取和无头页面观察 |
| `backend/tests/desktop-perception.test.ts` | 模拟 RGB 源和原生会话，核对帧序、来源、回收、尺寸变化、降质拒绝、撤权、并发、像素及诊断隔离，验证连续新观察的像素比较独立于控件数量和历史复读 |
| `backend/tests/desktop-perception-experience.test.ts` | 模拟桌面会话，核对最新精确帧的已展示引用、经验写入权限、核准修订回填与宿主证据隔离。覆盖误检预筛、跳过项的修订复核、伪造命中、缓存副本隔离、误检隐藏、冲突与容器保护、教学限制、撤销竞争、空列表通知、256 与 257 条记录的边界、原始像素和历史复读 |
| `backend/tests/desktop-experience-operator.test.ts` | 经 Operator 调用同步和异步 SQLite，核对桌面候选与审核、误检隐藏与更正恢复、修订和撤销、跨尝试复用与旧帧拒绝，以及授权归属和来源隔离 |
| `backend/tests/desktop-experience.test.ts` | 同步和异步 SQLite 关闭重开后的桌面经验、图标与上下文证据校验、误检记录的三项证据和审批要求、网页拒绝误检写入、宿主授权和复核、网页及应用分区隔离、并发修订、撤销和永久清理，以及 MCU 纠正候选、审批竞争和失效 |
| `backend/tests/ui-experience.test.ts` | 外部验收文件。覆盖 UI 经验的宿主审核、权限隔离、并发改标、撤销与同步及异步业务清理。默认仅使用本地模拟页面，不进入默认单元或 Bun 验收。设置 `MAO_TEST_UI_CHROME` 后使用隔离 Chrome 实测同页截图、控件框与重开后的读取。再将 `MAO_TEST_UI_NATIVE_HOST` 设为独立仓库 `integration/mao-experience-native.ts` 的绝对路径，并将 `MAO_TEST_UI_LIBRARY` 指向受信任的 MCU 库，在独立测试进程用临时副本验证 Rust 图标移位匹配、上下文隔离、空白拒绝与冲突处理 |
| `backend/tests/machine-proof.test.ts` | 对照默认脚本边界的生产求值、调度表和 Lean 证明。设置 `LEAN_EXE` 后另验内核证明及未知效果重试反例 |
| `backend/tests/release-signing-cli.test.ts` | factory release keygen、sign、verify 命令使用临时自签名密钥的 CI 级离线验收和错误密钥拒绝 |
| `backend/tests/release-signing.test.ts` | 离线 Ed25519 release manifest canonical digest、签名验证、自签名 CI fixture、篡改/路径/重复文件/错误密钥拒绝 |
| `backend/tests/interaction-log-query.test.ts` | 交互主记录将完整请求和完整回复合并为一条可读日志，并验证原始流事件只有在 `include_raw=1` 时返回 |
| `backend/tests/lean-runtime.test.ts` | Lean/Elan 工具链默认不下载，显式启用时使用固定版本、平台资产和 SHA-256 清单，未验证的本地副本保持 blocked |
| `backend/tests/operator-program.test.ts` | 托管脚本接管、自动化声明、断点、限流、失联恢复、连续故障升级与领取权 |
| `backend/tests/inside-capabilities.test.ts` | Inside 三协议发现、原生 MCP 单次调用、MCP/OpenAPI/GraphQL revision 与 source generation 传递、分配、动态撤权、审批和未决效果 |
| `backend/tests/crossdesk-application-recovery.test.ts` | CrossDesk application MCP 在 provider 不可用、调用失败或代次变化后回到 reviewed custom 配置修复，重新连接当前代次并恢复调用，且不复用旧 provider |
| `backend/tests/operator-program-delivery.test.ts` | 不依赖 MCU 的实际 CLI 派发、 双控制面下技能独立试用、漏交后修复、拒绝重复执行、Machine 交付、暂停恢复及幂等 |
| `backend/tests/operator-skills.test.ts` | 工位自存技能、独立运行验证、并发试用与授权分享 |
| `backend/tests/delegation-query.test.ts` | 同时间戳的 1,005 个委托、分页、跨项目拒绝、DAG 去重、修订失效、历史消息 |
| `backend/tests/delegation-http.test.ts` | 双入口的创建、领取、原文、证据、直接追问、撤权、围栏和取消 |
| `backend/tests/delegation-failures.test.ts` | 同步与异步事务中断、并发幂等、撤权、多来源回传、磁盘重启和长正文完整性 |
| `backend/tests/delegation-archive.test.ts` | 同步与异步项目迁移、原文字节、凭据重绑和恢复后零派发 |
| `backend/tests/professor-delegation-mailbox.test.ts` | CLI 子进程和 ACP 权限握手，研究回传传递、直接咨询、单槽执行和千条历史下的固定上下文 |
| `backend/tests/foreman-delegations.test.ts` | Foreman 认领、计划权限、原始请求、双向会话及回传 |
| `backend/tests/human-lock-actions.test.ts` | 人类请求的领取、租约、撤销、独立建议、返工与专家修改 |
| `backend/tests/factory-release-injection.test.ts` | 真实应用、临时 Vault 和回环发布服务，人工审批、未知效果、对账和批准版本回滚。另有 WSL Ubuntu-22.04 回环 adapter 与 Vault reference 回放，覆盖 publish、reconcile、emergency stop 和 rollback，但不替代托管 Vault 或生产 endpoint 验收 |
| `backend/tests/performance-benchmark.test.ts` | 真实基准、等价性、回退和无收益判断 |
| `backend/tests/performance-selection.test.ts` | 多实现确定性选择、兼容性、滞后、降级和 unknown effect 对账 |
| `backend/tests/performance-store.test.ts` | 性能记录同步/异步持久化、digest、revision、generation 和项目隔离 |
| `backend/tests/performance-host.test.ts` | 受管本机实现、宿主绑定和批准实现执行 |
| `backend/tests/performance-http.test.ts` | 同步/异步性能 HTTP、权限、预算、基线、比较、巡检和幂等回执 |
| `backend/tests/performance-review.test.ts` | 性能预算、PR 回归、统一评审、返工和 Human Lock |
| `backend/tests/performance-release.test.ts` | 性能候选经过 QA/评审/发布后激活、扩展加载、回滚和撤销 |
| `backend/tests/performance-mao.test.ts` | MAO 归档查询热点的真实前后测量和无收益保留基线 |
| `backend/tests/performance-patrol.test.ts` | 预算巡检节流、回归委派和 PR 风险触发 |
| `backend/tests/performance-engineering.test.ts` | 受绑定仓库、Action、Git 和 SSH 工程操作 |
| `backend/tests/performance-harness.test.ts` | Perf Harness 工具发现和实际 subprocess 调用 |
| `backend/tests/ssh-performance-external.test.ts` | Windows/WSL OpenSSH 的真实远程性能项目传输、运行、测量和对账 |
| `backend/tests/performance-native-external.test.ts` | Python/Bun 调用 Rust 原生实现的真实跨语言验收 |
| `frontend/tests/development-performance.test.tsx` | 开发页性能区域桌面/移动端展示和操作 |
| `backend/tests/ssh-machine-openssh-external.test.ts` | 外部独立验收，在隔离的本机 OpenSSH 上验证上传、远端完整性、对账、撤销和指纹拒绝 |
| `backend/tests/professor-domain.test.ts` | Professor 身份、生命周期、提示词层级与最新 revision 选择、prompt lineage、生产写入拒绝和不可变运行快照 |
| `backend/tests/professor-kind-validation.test.ts` | Professor 创建的显式 kind、legacy role 规范化、非法 kind 和 project scope 校验 |
| `backend/tests/professor-defaults.test.ts` | 同步/异步平台默认 Professor catalog seed、十个稳定实例（含 Creative Vision）、默认 skills/tools/prompt/grant、prompt version/digest/audit receipt、幂等性和用户修改保留 |
| `backend/tests/professor-auth.test.ts` | Professor principal、grant scope、能力解析和非 Professor 拒绝 |
| `backend/tests/professor-auth-routes.test.ts` | 同步与异步 HTTP 路由的 Professor 读取范围和生产单元写入拒绝 |
| `backend/tests/professor-development-http.test.ts` | Professor 研发 HTTP API 的同步异步权限、项目范围、生产只读边界、仅提供 work-item 类型时的复杂任务分类、host-owned execution policy，以及归档 rebind task 的 Vault reference、revision fencing 和 scope |
| `backend/tests/professor-config-http.test.ts` | Professor 创建的 kind 规范化、暂停操作、tool binding revision/audit、prompt version/revision、host-owned digest 和生产 tool 写入拒绝 |
| `backend/tests/professor-skills.test.ts` | skill 版本 digest、个人 hide/restore、共享 skill 删除边界与指定 pstack 导入 |
| `backend/tests/development-domain-routing.test.ts` | business/product/creative domainType 的订阅路由、Creative Vision 绑定、technical no-auto-claim、mixed business-only 和 unknown clarification |
| `backend/tests/idea-http.test.ts` | Idea 的同步/异步 HTTP 创建、幂等、append-only revision、derive、项目隔离、归档项目重写和来源 secret 脱敏 |
| `backend/tests/idea-materialize.test.ts` | Idea 到 Epic/Feature/User Story 的受控 materialize、source lineage、draft/suspend 状态、Human/Professor/technical 权限和幂等重放 |
| `backend/tests/creative-vision-idea.acceptance.test.ts` | Creative domain routing、Human Lock Principal 边界和 Creative Vision work-item fixture 的人工状态转换 |
| `backend/tests/creative-advisory.test.ts` | Idea-bound advisory 的 sync/async HTTP、requestId 幂等、Idea revision/digest 绑定、consultation delegation/reply、`idea` unified review、DevelopmentPage projection 和 archive/restore 脱敏 |
| `backend/tests/adversarial-review.test.ts` | 对抗评审的独立 fork、冲突结论、Human Lock advisory、返工和归档项目重映射 |
| `backend/tests/diagnostic.test.ts` | unknown effect 分类、禁止盲目重试、诊断 HTTP scope、幂等和归档恢复 |
| `backend/tests/learning-http.test.ts` | learning record 的同步/异步 scope、幂等、revision、cursor 以及归档后不恢复 queued reflection |
| `backend/tests/professor-worktree.test.ts` | 并行 Professor run 的私有 worktree 隔离和 owner fencing |
| `backend/tests/self-evolution-acceptance.test.ts` | Reflect/Ruminate/Meditate/knowledge、adversarial review、Human Lock、skill scheduling 的组合验收。它证明当前 fixture 闭环，不代表外部模型或生产闭环 |
| `backend/tests/skill-evaluation-http.test.ts` | skill evaluation 同步/异步 HTTP 的创建、幂等、variant 比较、revision drift 和 Human Lock |
| `backend/tests/skill-evaluation.test.ts` | blind variant、隔离运行、比较、生命周期、统一评审和 Human Lock 激活边界 |
| `backend/tests/skill-scheduling.test.ts` | skill scheduling 的稳定 digest、确定性优先级、容量边界和无 LLM 调用 |
| `backend/tests/foreman-skill.test.ts` | Foreman skill provenance、角色挂载和诊断提示词依赖。它是 Noodle skill evaluation 的依赖证据，不是独立闭环 |
| `backend/tests/perception-scheduler.test.ts`、`backend/tests/legacy-scheduler.test.ts`、`backend/tests/legacy-async-scheduler.test.ts` | 现有调度容量、公平性、claim、触发器、恢复和双入口调度边界。Noodle schedule snapshot、知识和自我进化调度尚待独立测试 |
| `backend/tests/objective-evaluation.test.ts`、`backend/tests/objective-dispatch.test.ts`、`backend/tests/professor-blockers.test.ts` | 现有目标评估、受控派发、阻塞和证据边界。Noodle diagnostic、adversarial review 和 knowledge provenance 尚待独立测试 |
| `backend/tests/professor-catalog.test.ts` | 平台内置 Professor skill catalog、builtin provenance、角色 skill bindings、skill pack digest、tool binding revision 和 production read-only tool 边界 |
| `backend/tests/professor-blockers.test.ts` | Professor 资源阻塞、Foreman 用户动作回执与恢复边界 |
| `backend/tests/qa-professor.test.ts` | QA Professor 的任务发布、不可变 fork、澄清问答、PR 快照和验收状态/回执不变量 |
| `backend/tests/qa-professor-http.test.ts` | QA Professor 同步/异步 HTTP 的发布 fork、审核 fork、问题回答、阻塞和验收回执闭环 |
| `backend/tests/development-http-state-machine.test.ts` | 同步/异步 work-item claim 的订阅归属、revision fencing、跨项目拒绝、production environment/Action 只读和 unknown reconcile 输入校验 |
| `backend/tests/development-work-items.test.ts` | Epic 到 Sub-task 层级、suspend/todo 审批、订阅匹配、claim 幂等与 lease |
| `backend/tests/development-environments-actions.test.ts` | development/test/production 环境、MAO Action typed argv、unknown reconcile 和 production 权限 |
| `backend/tests/development-subscriptions.test.ts` | Professor 订阅筛选、标签匹配、todo 接收、suspend 审核和组/个体订阅开关 |
| `backend/tests/development-subscription-http-integration.test.ts` | HTTP work-item todo 写入触发 durable subscription claim，并在重复写入后保持幂等 |
| `backend/tests/mao-action-runtime.test.ts` | MAO Action 定义与运行持久化、typed argv 执行、输入/输出摘要、step output schema drift、stdout/stderr/artifact digest 与 secret 脱敏、unknown effect 对账、cancel/drain、rollback child run、queued/running recovery 以及同步/异步存储一致性 |
| `backend/tests/project-repositories.test.ts` | 多仓库、OAuth2 PKCE、token 兼容、private 默认、Foreman grant 和写权限 |
| `backend/tests/git-provider-inventory.test.ts` | 项目内 provider 仓库列表、凭据缺失拒绝、OAuth 项目 returnTo 上下文和 durable receipt |
| `backend/tests/git-provider-adapter.test.ts` | GitHub/GitLab provider 适配器的 scope 校验、private remote、幂等键和 provider receipt |
| `backend/tests/expert-meetings.test.ts` | Professor 状态 fork、专家会议生命周期、消息绑定和 suspend/todo 授权 |
| `backend/tests/expert-meetings-http.test.ts` | 专家会议 HTTP 的 host fork、消息序列、批准回执、工作项 revision fencing 与同步/异步入口 |
| `backend/tests/professor-development-store.test.ts` | Professor 研发域持久化、同步异步存储、归档凭据脱敏、digest 校验、project ID 重写、schema v1/v2 兼容、运营证明表覆盖和 durable rebind task |
| `backend/tests/professor-development-archive-professor.test.ts` | Research、Factory 和 production release Professor 数据的归档脱敏、project ID 重写和恢复验证 |
| `backend/tests/professor-review-archive.test.ts` | 统一评论、评论 revision、review cycle、review record、rework task、human review blocker 和 review receipt 的归档脱敏、project ID 重写与恢复验证 |
| `backend/tests/professor-runtime.test.ts` | Professor 常驻 turn、effort、subagent、prompt layer IDs/revisions/versions、工具 lineage、暂停恢复和 durable run 合同 |
| `backend/tests/professor-execution-policy.test.ts` | 复杂工作与普通委派的 Professor effort/subagents 默认策略、任务分类、Harness 最高 effort 选择和 Professor binding 限制 |
| `backend/tests/professor-claim-worker.test.ts` | subscription claim 到 Professor runtime 的绑定、claim-to-run receipt、完成/blocked/unknown 终态和恢复边界 |
| `backend/tests/professor-harness.test.ts` | Host 注入的 Professor Harness executor 会话命名空间、结构化完成/阻塞/未知回执、实际 effective effort、快照 fallback effort、subagents 状态、运行 usage 审计与控制面无模型调用 |
| `backend/tests/operator-promotion-gate.test.ts` | MCU 感知结构修订与脚本绑定、输出后置条件、作者上下文覆盖证明和 script-primary 晋升门槛 |
| `backend/tests/operator-promotion-integration.test.ts` | durable perception structure/binding registry、伪造结构忽略、缺失绑定拒绝、结构漂移拒绝和 promotion proof receipt links |
| `backend/tests/operator-perception-registry.test.ts` | host-owned canonical capture/binding HTTP、host facts、scope fencing、machine revision/generation drift、operation idempotency、binding projection 和 receipt redaction |
| `backend/tests/formalization-fixtures.test.ts` | Operator promotion proof 的异常全集穷举、动作/责任互斥、unknown sink、output contract、structure/generation fencing 与 digest 篡改反例 |
| `backend/tests/bun-runtime.test.ts` | 验证启动与前端构建不安装浏览器驱动、驱动按需安装与重试、外置固定版 CloakBrowser 可由 Bun 加载，核对 Web 构建内的许可证和第三方声明。核对根包、前端和全部受管 Harness 的清单、锁定依赖及候选发布文件，防止重新附带 Node 运行程序 |
| `backend/tests/management-writer.test.ts` | HA 配置缺失、权威记录丢失、写端未知时冻结与外部动作核对 |
| `backend/tests/management-core.test.ts` | 管理命令、会话竞争、写端身份核对、权威切换、外部结果和审计 |
| `backend/tests/execution-plane.test.ts` | 主机登记、资源匹配、任务执行、接管与传输，受托服务逐项登记、共享范围、节点缓存与撤销检查、执行主机断连/撤销对绑定 Machine 的生命周期回调、历史任务核对及安全点让出 |
| `backend/tests/execution-capacity-backoff.test.ts` | 多主机容量拒绝独立退避、到期重试、启动清理、连接换代与检查点归还 |
| `backend/tests/execution-bandwidth.test.ts` | 节点共享上传与下载带宽、确定性计时、取消、重试、配对节点分段传输及断点恢复 |
| `backend/tests/deepseek-ptc.test.ts` | DeepSeek PTC 的 Bun 类型擦除、末表达式、异步函数体、禁用宏、受管子进程启动及私有管道多轮收发 |
| `backend/tests/operator-tools.test.ts` | Bun 工具发现、直接打印禁令、尝试所有权和托管程序交接前后的邮箱反馈语言 |
| `backend/tests/legacy-async.test.ts` | Promise-only AsyncJobRepository 的 Job 创建、状态迁移、领域错误恢复和并发事件序号 |
| `backend/tests/legacy-async-runs.test.ts` | Promise-only AsyncRunRepository 的计划摘要、Run/Node 读取、状态迁移、事件和并发序号 |
| `backend/tests/legacy-async-warehouse.test.ts` | Promise-only AsyncWarehouse 的 CAS Bean 登记、封存幂等与 facts 冲突、血缘遍历、文件物化和 SQLite provider 校验 |
| `backend/tests/legacy-async-receipts.test.ts` | Promise-only AsyncReceiptRepository 的 claim 幂等、publish、settle、void、list 和失败回执状态边界 |
| `backend/tests/legacy-async-approvals.test.ts` | Promise-only AsyncApprovalRepository 的 request 幂等、payload 脱敏、决定和超时状态边界 |
| `backend/tests/legacy-async-scheduler.test.ts` | Promise-only AsyncSchedulerRepository 的队列、claim/release、死信、Bean pending、触发游标、Bean fire 去重和 cron fire 边界 |
| `backend/tests/legacy-async-line-runner.test.ts` | Promise-only AsyncLineRunner 的节点依赖、Job 提交、Job 结算和 Run 输出闭环 |
| `backend/tests/async-kernel.test.ts` | Promise-only Registry 快照、实际脚本工位、Gate、封存、重开后的恢复、业务物料文件授权及金丝雀开单重检和幂等重放 |
| `backend/tests/legacy-async-cache.test.ts` | Promise-only AsyncJobCache 的绑定、封存 Job 命中和 Bean 失效边界 |
| `backend/tests/async-portability.test.ts` | Promise-only 业务包导出与导入的 ID 重映射、graph/lineage/file grant 重写、历史 Run 不入队、SecretProvider 脱敏、事务失败回滚和 BlobProvider 新对象清理 |
| `backend/tests/db-portability.test.ts` | 同步 Repository 在 SQLite 方言边界上的参数绑定、事务和动态标识符安全回归 |
| `backend/tests/async-server.test.ts` | 异步就绪与运行时缓存、业务系统、项目、Talk、Foreman、平台备份、异步入站和幂等运行 HTTP 路由闭环 |
| `backend/tests/async-security.test.ts` | Promise-only async 控制面 Bearer 身份认证、CSRF 写请求约束、公开 Ingress、业务系统范围隔离及 Run 证据的项目范围和凭据边界 |
| `backend/tests/objective-authority.test.ts` | 工位契约和目标授权、密钥拒绝、恢复泵生成只读发现资产、事件水位、跨连接预算竞争和 UTC 日界 |
| `backend/tests/objective-rules.test.ts` | 目标规则的有限事实求值、成功率阈值、预算请求创建和事件去重 |
| `backend/tests/objective-source-closure.test.ts` | 远程目标历史的 CAS、冻结 Registry 和 Vault 引用校验，隔离源读取配置与目标配置 |
| `backend/tests/objective-source-release.test.ts` | 远程目标源端释放、暂停及未收尾检查、移交标识重放、并发放行和独立目标恢复代次 |
| `backend/tests/job-evidence-assets.test.ts` | 工位证据资产登记和读取、Job Gate 封存与物料引用、重复登记、密钥与缺引用拒绝 |
| `backend/tests/objective-plan.test.ts` | 目标计划结构、资产与执行来源、Registry 授权交集、已封存物料、认领围栏、重复提交及阻塞周期结案 |
| `backend/tests/m17-witness.test.ts` | M17 配置预检、终态输入与固定镜像、含共享语言资源、YAML 和技能目录的隔离源码、真实 Bun 子进程证据、事件水位与协议快照 |
| `backend/tests/m17-live-resources.test.ts` | 固定提交的见证资源清单、单格与四格的产线依赖、资格凭据引用、缺资源及拒绝结果中的私密值 |
| `backend/tests/objective-dispatch.test.ts` | 固定 Worker 运行时、跨连接认领、单次 Run 绑定、Job 来源、预算保留和结算、终态及撤销拒绝 |
| `backend/tests/objective-worker-mcp.test.ts` | 经离线 Worker 注册 MCP，按 ACP 会话及工具消耗单次授权，拒绝越权参数与其他 Run，重放开单并读取已持久化终态 |
| `backend/tests/objective-evaluation.test.ts` | 受控 Job 证据、实际脚本和 Gate、来源链与事实校验、收尾租约接管和原子结算 |
| `backend/tests/objective-worker.test.ts` | 双语目标规划和证据选择的环境与授权分支、两个异步入口的离线发现、Worker 开单、Registry 实际脚本工位、唯一 Run 及 Foreman 契约结案，双控制面按主机分别授权规划、Registry Worker 和收尾 |
| `backend/tests/async-coordinators.test.ts` | 默认 Promise-only Foreman/Operator 执行器、官方 Harness 会话回执、新建会话时保留在途任务并隔离历史续聊、缺失 Harness 时的等待和恢复，HA 原生账号授权和跨主机会话隔离 |
| `backend/tests/async-foreman-control.test.ts` | 反馈与厂长轮次关联、幂等创建改进运行、修订生效、精确终止和重派 |
| `backend/tests/ingress.test.ts` | 认证入站 Webhook、JSON Material、幂等重复请求、BusinessRun 触发、二进制 CAS、文件下载和 AsyncIngressService Repository 边界、事务内并发限流、重启与同键异文冲突 |
| `backend/tests/delivery-webhooks.test.ts` | 项目范围、回执防递归、Webhook HMAC 签名、状态持久化、失败重试和取消，以及 AsyncDeliveryWebhookManager 通过 AsyncBusinessStore Repository 访问 SQL 的边界、按可见范围倒序查询最近投递 |
| `backend/tests/backup.test.ts` | SQLite、CAS 与 Registry Git bundle 备份，检查原 ID、仓库与上传文件字节、Git 引用、凭据边界和损坏情况，历史队列及在途工作逐项核对 |
| `backend/tests/platform-backup.test.ts` | `mao-platform-backup/1` 多业务系统导出、CAS 闭集、目标 provider 导入、业务标识重映射以及多系统事务失败回滚 |
| `backend/tests/business-records.test.ts` | 物料查询、业务 产线 迁移与长链环路校验、跨平台 URI 凭据脱敏，以及同一 Conversion 从 planned/running 幂等升级为 completed 的状态合并 |
| `backend/tests/business-runtime.test.ts` | 业务 产线 节点集合限定执行范围、Operator 来源只读交接、缺少来源工具时的 waiting_resources 和资源请求、暂存物料的成功登记和下游挂载、文件下载授权、超时清理、启动前的运行时就绪和容器 Operator 的 ACP 能力边界 |
| `backend/tests/business-resource-descriptors.test.ts` | 外部资源的 provider、认证方式、能力和绑定目标投影，项目范围目录过滤，以及 secret value 不进入资源描述 |
| `backend/tests/artifact-file-grants.test.ts` | 同步和异步 Artifact 文件授权拒绝缺失目标、非法 SHA-256 身份、负位置与重复位置 |
| `backend/tests/machine-exec.test.ts` | Machine 原生终端的 argv、cwd、stdin、原始输出和退出回执 |
| `backend/tests/machine-output-evidence.test.ts` | Machine 通用输出保留来源 URL、采集时间、授权状态、置信度和原始命令等证据字段 |
| `backend/tests/factory-run.test.ts` | 工厂级调试和启动模式、跨生产单元成功派发、冻结连线、重启恢复、重复完成和下游准入失败、按目标冻结汇合策略、缺参等待及补参防重 |
| `backend/tests/business-recycle.test.ts` | 生产单元删除范围、二次确认、取消运行、授权隔离、恢复与 24 小时到期边界 |
| `backend/tests/async-business-recycle.test.ts` | 异步生产单元回收站、执行器停止、恢复授权及服务重启后的清理 |
| `backend/tests/business-purge.test.ts` | 同步与异步永久清除、外键顺序、共享记录与其他生产单元保护 |
| `backend/tests/recycle-executions.test.ts` | 删除正在运行的生产单元时中止脚本和 Registry 沙箱，恢复后保持旧运行已取消 |
| `backend/tests/business-graph-shadow.test.ts` | 同步和异步发布回放已封存物料，校验输入变化、未覆盖工位、预期改线与拒绝时的生效版本 |
| `backend/tests/production-releases.test.ts` | 两个控制面的发布与回滚、事务中断、请求重放、资源变更、运行版本冻结、检查点接管及失败尝试血缘、显式发布固定脚本、Machine 与技能、领取时复核授权、多跳血缘分页、防环、截断、主机隔离与物料别名 |
| `backend/tests/production-setup.test.ts` | 两套控制面的架构预检、工位预留、项目隔离、版本冲突与引用校验、发布版本与实际执行一致、旧画布冲突 |
| `backend/tests/production-delivery.test.ts` | 两种控制面按端口收货、数值条件、独立质检发布与文件复核、篡改和旧回执拒绝、手动物料筛选、ACP 空交付拦截、主 Machine 查询、替换后受控重建、邮箱重建反馈语言及新旧运行验收关联、领取权、血缘校验、重试、故障核销、历史契约升级和只读待核对清单 |
| `backend/tests/production-architecture.test.ts` | 以物料/产物价值边界划分生产单元、隐含多阶段与多价值产物警告、空输入契约、AI bootstrap 的 script/program 替换目标、同步架构投影及产物 supersedes 血缘、显式端口隔离、类型与结构兼容校验 |
| `backend/tests/business-graph-harness-shadow.test.ts` | 同步和异步发布的离线 Harness 样本、固定启动配置、输出摘要、重复执行、绑定变化后的证据失效及异步外部合成样本的授权和凭据隔离 |
| `backend/tests/material-files.test.ts` | 验证暂存普通文件、按摘要复用输入挂载、跨读取边界的密钥检测及临时文件清理 |
| `backend/tests/cli.test.ts` | 分组帮助、禁用的业务写入、Bun 工厂命令、生产远程 provider 的同步 CLI 拒绝和 async server 边界、平台备份 CLI 的创建、校验和恢复、登记仓库与读取生产单元 产线、只读 Registry 检查与用法、缓存查询和失效、跨 epoch 重建、从冻结快照恢复审批和调度运行 |
| `backend/tests/status.test.ts` | 工厂状态、按告警确定退出码、费用口径、Prometheus 文本及按活跃工位查询持久 Run 指标 |
| `backend/tests/business-package-bundle.test.ts` | 业务包整包原子验收、回退、重启恢复和 Web archive bridge 生命周期 |
| `backend/tests/business-package-web.test.ts` | Web TAR/ZIP 归档、凭据冲突、CAS 文件传输和 Harness 合同验证 |
| `backend/tests/business-package-cli.test.ts` | 业务包 CLI 跨目录移交、冻结 authority、projectless developer 和异步 Registry roundtrip |
| `backend/tests/business-package-validation.test.ts` | 字节闭包校验、生产导入失败后的 blob 回滚、未来保护 envelope、平台隔离和已知密钥拒绝 |
| `backend/tests/business-bundle.test.ts` | 多生产单元选择性 ZIP bundle、共享 CAS 去重、成员文档闭包校验和跨主机 ID 重映射 |
| `backend/tests/archive-transfer.test.ts` | Web 分块上传回执、暂存凭据的验证和重试、安装前输入阻断、ZIP/TAR 安装结果恢复与幂等、过期清理保护已提交的凭据 |
| `backend/tests/archive-linked-git.test.ts` | Machine Git 历史中的已知凭据替换、未改内容保持原对象、提交和合并关系重写、分支与草稿引用及 Git 完整性校验 |
| `backend/tests/archive-json-strings.test.ts` | 分块处理 JSON 和 JSONL 字符串，保留未修改字节并处理跨块转义和无效输入 |
| `backend/tests/archive-linked-credentials.test.ts` | 编排数据与文件中保险箱关联值的去重、跨块替换、回填转义、正文键名、冲突和标签保护 |
| `backend/tests/external-archive.test.ts` | 使用冻结 Registry 声明的外部资源、脱敏与 CAS 摘要绑定、恢复与目标资源重绑 |
| `backend/tests/machine-postgres.test.ts` | 拒绝越界 PostgreSQL 连接，覆盖封存与撤销。设置 `MAO_TEST_MACHINE_POSTGRES_DSN` 后另验真实 PostgreSQL 事务、Git 与数据库跨工厂归档、迁移后写入及再次迁移。 |
| `backend/tests/postgres-native-credentials.test.ts` | 原生 PostgreSQL TAR 的 COPY 字段替换、其他字节保留与不受支持区段拒绝。设置 `MAO_TEST_POSTGRES_NATIVE_DSN` 后另验真实 PostgreSQL 的源库保护、HMAC 与摘要固定校验、缺少凭据时阻断和目标数据恢复。 |
| `backend/tests/archive-review.test.ts` | 业务指定 Operator 的审查配置、与输入摘要绑定的脱敏、CAS 附件闭包、不可审查内容排除和篡改校验 |
| `backend/tests/machine-development-trial.test.ts` | 双控制面 Git 私有修订、试运行状态与回执隔离、开发授权撤销及发布基线变动 |
| `backend/tests/machine-development.test.ts` | Machine Git 分支、签出、并发提交保留、发布与回滚审批、PostgreSQL 版本兼容声明、配置未发布时禁止启动 runtime、跨工厂业务包恢复及授权重置 |
| `backend/tests/machine-backup-owner.test.ts` | Foreman 备用责任人持久化、历史 Machine 补齐、缺失时生命周期阻断、Operator 权限拒绝及 MRL 角色校验 |
| `backend/tests/git-lfs.test.ts` | Git LFS 指针、仓库与下载来源隔离、跨域只读授权、传输完整性和撤销 |
| `backend/tests/git-gateway.test.ts` | Git 独立令牌、保险箱连接、真实客户端互操作、引用保护和资源修订映射 |
| `backend/tests/authored-machine.test.ts` | Bun Machine 固定源码快照、共享状态并发写入、防止过期工位提交、调用回执幂等和 Bundle 导入后两个无项目 Operator 通过邮箱客户端共享状态。设置 `MAO_TEST_AUTHORED_MACHINE_PODMAN=1` 让导入回归使用真实 Podman 容器执行 TS 入口 |
| `backend/tests/browser-machine.test.ts` | 网页 Machine 同页交接、验证码暂停与原页恢复、pre/post dispatch pending 与回执、原 UnitRun/input、Agent 验证码动作边界、Session 验证码、回退与幂等。设置 `MAO_TEST_CHROME_EXECUTABLE` 时用真实 Chrome 走验证提示/点选解题/原调用恰好一次、入口第一步暂停、轮播不暂停和选择器变化回归 |
| `backend/tests/browser-capabilities.test.ts` | 浏览器能力版本、CDP 方法作用域、页面级与浏览器级命令授权边界 |
| `backend/tests/browser-perception.test.ts` | 使用模拟感知宿主核对帧与视图配对、裁图和详情质量限制、并发与空闲回收、授权复查、关闭时拒绝在途发布及可选原生处理失败时保留原页面 |
| `backend/tests/browser-file.test.ts` | 工作台文件分块暂存、内联文件句柄、大小边界和服务关闭后的临时文件清理 |
| `backend/tests/machine-web-gateway.test.ts` | 真实 Bun HTTP 监听验证管理子路径、共享与独立端口、浏览器来源隔离、两类鉴权、TLS 前置 Host、端口重绑、流与 WebSocket。 |
| `backend/tests/machine-web-runtime.test.ts` | 同步和异步管理入口、申请所属业务隔离。设置 `MAO_TEST_WEB_RUNTIME=1` 后以真实 OCI Containerfile 验证健康切换、失败保留旧服务、进程重启与 Git 版本回滚。 |
| `backend/tests/machine-watchdog-fallback.test.ts` | 监管器配置/运行生命周期的 failure、timeout 安全兜底、证据记录以及 epoch/generation 过期调用的幂等围栏。 |
| `backend/tests/browser-captcha.test.ts` | 验证码模式与轮播排除、推荐策略、扫描脱敏、截图坐标空间与局部 CAPTCHA 附件绑定 |
| `backend/tests/browser-authorization.test.ts` | 浏览器验证页与可见登录标识、登录弹窗和后台恢复、OAuth PKCE 状态和授权码幂等、设备码退避及 Vault 凭据边界；桌面启用失败返回受限错误码和当前状态；显示器默认排除、虚拟显示器创建/授权/关闭及物理显示器关闭拒绝；无头验收自动用真实 Chrome 验证整页登录跳转后延迟账号标记仍自动确认授权 |
| `backend/tests/portable-sanitizer.test.ts` | CLI 分享包及其他继续调用通用脱敏规则的路径，覆盖提示词、嵌套配置、本地路径、URL 凭据和跨读取边界密钥 |
| `backend/tests/changesets.test.ts` | ChangeSet 受理、Git 候选、MRL 风险、合同验证和影子运行 |
| `backend/tests/foreman-sources.test.ts` | 厂长接入项目时加载已授权来源，遮蔽凭据并在取消后释放挂载 |
| `backend/tests/foreman-project-upload.test.ts` | 两套控制面核验本地项目上传卡权限、文件路径和摘要，排除私密文件，检查原会话只恢复一次 |
| `backend/tests/foreman-talk-attachments.test.ts` | 同步和异步厂长对话的实际文件提交、追加、范围校验、伪造引用拒绝、挂载字节及临时目录清理 |
| `backend/tests/harness-credential-target.test.ts` | 共享密钥轮换、具名配置定向复用、厂长凭据委托与撤销、同步和异步服务的越权及失效来源检查 |
| `backend/tests/foreman.test.ts` | 厂长队列、跨重开状态库的队列序号、运行中取消、新建会话及历史续聊的上下文隔离、官方 Harness 回复与完成事务、容器邮箱的业务持久化、生产单元登记、单个项目密钥请求、项目来源交接和暂存文件清理 |
| `backend/tests/remote-harness.test.ts` | 双入口远程工位的实际派发、工具逐次验权与回执复用、主机绑定纯文本对话、节点登录范围、固定命令和环境、领取后失权、取消、结果待核对及禁止本机回退 |
| `backend/tests/foreman-action-context.test.ts` | 同步和异步存储按项目、运行、工位引用解析等待请求、信号和回执，包括旧版等待记录 |
| `backend/tests/foreman-plan-turn.test.ts` | 厂长计划正文、澄清回复、原生审核和只读业务邮箱 |
| `backend/tests/foreman-talk-source.test.ts` | 同步及异步对话历史和 SSE 按项目范围投影触发消息，恢复在最近窗口之外有回复或正在运行的轮次来源 |
| `backend/tests/foreman-cancelled.test.ts` | 同步及异步服务按权限分页读取全状态历史，合并计划、执行轮、追加和回复。兼容最近 24 小时取消列表，验证队尾重试、重复请求、问题与权限办理、旧卡失效和原业务状态 |
| `backend/tests/foreman-plan-acp.test.ts` | 从人工对话、ACP 审阅到执行回执和业务写入的完整链路 |
| `backend/tests/foreman-research.test.ts` | 外部研究请求的公开 HTTPS、SSRF、重定向、超时、请求方法、搜索结果和临时工作区边界 |
| `backend/tests/foreman-delegation-policy.test.ts` | Foreman capability superset、轻量/重型/紧急任务路由、显式 direct override、稳定 delegation receipt 与审计持久化 |
| `backend/tests/foreman-injection-and-factory.test.ts` | Foreman CLI 能力目录与分层 skill 注入、Research source/report/receipt、Factory development sandbox、实验、candidate、发布、生产只读、紧急停止与回滚 |
| `backend/tests/research-professor.test.ts` | Research Professor 任务状态、原始来源、证据摘要、可行性、研究回执、外部搜索与 fetch gateway、unverified/verified source、fetch receipt，以及 Research Professor 浏览器 open/observe/step/close、任务会话围栏 |
| `backend/tests/factory-systems-professor.test.ts` | Factory Systems Professor development sandbox、生产单元/产线、实验状态、candidate 不可变性、生产只读与紧急围栏 |
| `backend/tests/factory-systems-professor-store.test.ts` | Factory Systems Professor sandbox、unit/line、experiment、candidate、receipt 和 emergency 状态的同步/异步持久化合同 |
| `backend/tests/factory-release-pipeline.test.ts` | QA 证据绑定、Foreman 审批、自动发布、unknown/reconcile、预定义 emergency action 与 rollback fencing |
| `backend/tests/unified-review.test.ts` | 统一评论、回复、append-only 编辑 revision、subject revision 绑定、评审唯一性、recommendation comment、publisher-bound rework、有效失败计数、非业务故障排除、三次失败 human review blocker、人工/专家组新 revision 和历史保留 |
| `backend/tests/unified-review-http.test.ts` | 同步 `/api/v1` 与异步 `/api/async` 评论、评审、返工、人工接管和专家组修改路由的 Principal/project/revision/fork/criteria/lease/requestId/receipt parity |
| `backend/tests/unified-review-rework.test.ts` | 评审失败分类、有效 attempt、三次失败人工接管、provider/timeout/unknown/stale 排除和 rework resubmit 状态机 |
| `backend/tests/expert-review-integration.test.ts` | 专家会议历史评论投影、参与者 fork、patch/artifact、新 subject revision、decision receipt 和重新进入 review cycle |
| `backend/tests/research-browser.test.ts` | Foreman/Operator 共享浏览器工作台的账号 profile、动态导航和公开地址解析边界 |
| `backend/tests/foreman-plans-api.test.ts` | 同步和异步服务的全局计划模式、持久化版本、轮次归属和幂等执行 |
| `backend/tests/conversion-requests.test.ts` | 转换需求跨重启合并，按冻结契约结案和回滚恢复，厂长 CLI 状态筛选 |
| `backend/tests/server-recovery.test.ts` | 重开 SQLite 后恢复可派发的队列及密钥全部就绪的已授权工位，保留外部结果未知的执行状态，检查运行时就绪等待期间停止服务 |
| `backend/tests/control-loop.test.ts` | 运行中取消停止官方 Harness、失败或取消后的单次重试，以及 JSON/SSE CORS 来源边界 |
| `backend/tests/kernel-material-bridge.test.ts` | 业务 Material 文件转封存 legacy Bean、元数据回写、双向 Conversion 和重试幂等 |
| `backend/tests/legacy-sse.test.ts` | legacy MAO 事件到业务 SSE 的实时桥接、持久去重和日志投影去重，同步与异步 HTTP 空闲连接的首帧、心跳、游标与关闭 |
| `backend/tests/business-secret-governance.test.ts` | 业务 Material 与 Conversion 写入前的密钥字段和文本脱敏 |
| `backend/tests/security-boundary.test.ts` | Bearer scope 的业务系统、项目、密钥和角色边界，以及写请求的 CSRF 约束 |
| `backend/tests/api-messages.test.ts` | 两种 HTTP 入口的消息标识、原始诊断、按错误码及文案区分的九语错误消息，覆盖脚本竞争、图版本和发布资源核验失败 |
| `backend/tests/web-runtime-settings.test.ts` | 九语界面与提示词独立选择、浏览器工作台投影比例、画布像素、坐标换算和拖动边界。设置页运行环境的连续布局、三种模式的说明与字段、Harness 运行位置和宿主机边界。设置 `MAO_TEST_CHROME` 后验证设置草稿、首屏重试、桌面与窄屏导航、看板和跨页滚动边界、焦点、资源空态、宪法修改方案、从生产单元标题引用到厂长草稿、跨单元保留厂长对话和实时状态、历史对话续聊和新建会话。 |
| `backend/tests/web-contract.test.ts` | Web 图查询边界、增量日志游标、Foreman 事件游标和业务记录元数据脱敏 |
| `backend/tests/operator-recovery.test.ts` | Operator 领取归属、会话更新和结果提交的归属校验、Linux 确认原进程退出后的恢复及其他环境保留未知状态 |
| `backend/tests/operator-handoff.test.ts` | 两种控制面的 Operator 信号默认值、阻塞升级、非法请求、问题处理，以及业务暂停期间的答复、授权、资源和取消重试 |
| `backend/tests/operator-signals.test.ts` | Operator → Foreman 信号去重、Harness 事件解码和统一消息链路 |
| `backend/tests/harness-matrix.test.ts` | 八种 Harness 的离线 ACP 矩阵，160 个双角色通用检查、80 个厂长和 80 个 Operator 业务检查。对不支持的能力验证明确拒绝及无副作用。 |
| `backend/tests/acp-upstream-model.test.ts` | 八个官方 Harness 的上游模型传入、新建与恢复、现代和旧版 ACP 协商、配置回调中的模型标识及拒绝时阻止提示发送 |
| `backend/tests/harness-provider-model.test.ts` | ZCode、Antigravity 的本机与容器模型配置和隔离挂载 |
| `backend/tests/harness-local-routes.test.ts` | 本机探测、管理员下载、复检和路径保密 |
| `backend/tests/harness-local-status.test.ts` | 本机完整受管包和仅补齐适配器的检测与缓存复用 |
| `backend/tests/harness-image-upgrade.test.ts` | 动态发行包解析、校验与隔离构建 |
| `backend/tests/harness-upgrade.test.ts` | 同步和异步容器升级、并发合并、失败回滚、冻结任务及重启后默认摘要 |
| `backend/tests/harness.test.ts` | 八个官方 Harness 的目录、双语角色文件、MAO Markdown 提示区块（不重复官方系统提示词、原生工具或会话能力）、Claude/Codex 思考与预算参数、Professor subagents capability gating、可信 Foreman 官方无人值守参数、Pi 与 Qwen Code CLI 参数、Windows 原生 Claude Code 路径、ACP 会话和执行参数协商、事件流、有界脱敏 stderr，以及可信 Foreman 的 root 工作区和隔离 bridge 网络边界 |
| `backend/tests/thinking-capabilities.test.ts` | Harness、模型和思考效果选项的能力映射与端点过滤 |
| `backend/tests/trusted-foreman-image.test.ts` | 受管 Foreman 镜像按 Harness runtime 选择、拒绝 `mao-test/operator` 测试夹具，并清理历史错误镜像 |
| `backend/tests/harness-verification.test.ts` | Harness 配置通过官方 CLI 和 ACP 验证，检查结果投影、运行时就绪、超时和配置更新 |
| `backend/tests/deployment.test.ts` | 生产 systemd user service 不固定 Podman，Podman/Kiri readiness 由 Bun 控制面选择，生产镜像使用 Bun frozen lockfile 构建并排除运行态构建上下文 |
| `backend/tests/source-fetcher.test.ts` | 持久化源码缓存、显式 GitHub 归档、归档路径校验、手动指定身份、自动重试边界和检出符号链接安全策略。 |
| `backend/tests/legacy-approvals.test.ts` | 工位审批的费用规则、尝试隔离、到期、缺失规则和不同 Runtime 的复核票数 |
| `backend/tests/legacy-contract.test.ts` | validator 正反样例、GoldenSet、Baseline、转换等价、差分及 Sink 方案试运行恢复 |
| `backend/tests/legacy-cache.test.ts` | 缓存键、候选可用性、失效范围与审计 |
| `backend/tests/legacy-core.test.ts` | 规范 JSON、SQLite 仓库、并发 CAS 提交、快照和值投影 |
| `backend/tests/legacy-snapshot.test.ts` | 目录树 epoch、类型索引、编译表达式查找、冻结快照重启读取、旧记录补齐和跨 epoch 执行保护 |
| `backend/tests/registry-epochs.test.ts` | Git 提交冻结、解析表保留、active 指针与引用、回滚、保留判定及签名边界 |
| `backend/tests/legacy-gate.test.ts` | 来料检查、空产物工位、列表产物、元数据、validator 结果及封存边界 |
| `backend/tests/admit-runtime.test.ts` | 通过 CLI、Runner 与产线验证实测 facts、参数、列表输入和 Source 汇合 |
| `backend/tests/admit-static.test.ts` | Registry CLI 准入表达式、诊断位置、严格模式和历史 conformance 用例 |
| `backend/tests/legacy-harvest.test.ts` | 工位产物采集、路径边界、匹配顺序和异常结果 |
| `backend/tests/legacy-connectors.test.ts` | Source 摄入与检验、Sink 幂等发布与核验、超时及拒绝的回执状态、回执血缘和沙箱命令 |
| `backend/tests/service-gateway.test.ts` | OpenAPI 3.x 工具映射、allowlist、Claude MCP manifest、沙箱文件取回和服务重定向边界 |
| `backend/tests/legacy-instances.test.ts` | pooled/resident 实例配置、租借复用、重置隔离、持久生命周期事件和本地驻留进程 |
| `backend/tests/legacy-egress.test.ts` | Registry 出网策略编译、授权等级、域名与方法匹配、CONNECT 和非法配置 |
| `backend/tests/legacy-egress-forwarder.test.ts` | 本地代理认证、域名和方法拒绝、地址固定、本地 HTTP 和 CONNECT 转发、Unix 套接字权限与清理 |
| `backend/tests/legacy-mailbox.test.ts` | 异步文件邮箱、并发请求、审批响应与异常路径 |
| `backend/tests/legacy-operator.test.ts` | 工位任务渲染、调用参数和官方 CLI 转录 |
| `backend/tests/legacy-runplan.test.ts` | 产线展开、绑定、执行顺序与计划持久化 |
| `backend/tests/dynamic-switch.test.ts` | switch 计划、条件顺序、默认分支、重启恢复和失败原子性 |
| `backend/tests/dynamic-until.test.ts` | until 有界执行、结果聚合、重启恢复和预算预留 |
| `backend/tests/dynamic-subline.test.ts` | Subline 冻结计划、父子运行关联、产物和费用结算 |
| `backend/tests/dynamic-map.test.ts` | Map 列表展开、保序聚合、溢出与单轮提交数量限制 |
| `backend/tests/dynamic-map-literal.test.ts` | 字面 Map 编译、实例转换、预算预留、持久化执行、分支跳过与存量计划恢复 |
| `backend/tests/dynamic-plan.test.ts` | Plan schema、展开限额和当前 Run 预算，Planner 退回重试、封存、附加子节点和重启恢复 |
| `backend/tests/legacy-runner.test.ts` | 工位执行、单元素列表物化和封存，Promise-only Runner 的认领围栏、血缘、方案审批和 Sink 回执去重 |
| `backend/tests/legacy-two-phase.test.ts` | 方案审批、运行中拒绝与恢复、按工位配置到期及 Sink 回执时序 |
| `backend/tests/legacy-runs.test.ts` | 运行恢复、事务回滚、预算和节点重试 |
| `backend/tests/legacy-sandbox.test.ts` | 本地夹具执行、超时和文件邮箱 |
| `backend/tests/legacy-scheduler.test.ts` | 任务准入、资源与隔舱配额、熔断探针、自动隔离、死信和审批到期 |
| `backend/tests/legacy-triggers.test.ts` | 事件去重、游标恢复、并发准入和定时触发 |
| `backend/tests/local-business-matrix.test.ts` | 本机双控制面通过脚本 Operator 调用真实 Bun Machine，核验产物、回执和失败状态。显式发布后修改脚本和 Machine 仍交付原版本。 |
| `backend/tests/local-runtime.test.ts` | 新工厂默认本机、两套控制面切换和重启、就绪探测、子进程环境与目录隔离。 |
| `backend/tests/runtime.test.ts` | 运行时状态缓存、就绪去重与失败诊断 |
| `backend/tests/harness-interfaces.test.ts` | OpenAI、Anthropic、Gemini 模型目录解析，New API 兼容响应和模型到官方 Harness 的确定性匹配 |
| `backend/runtime/kiri.test.ts` | Linux 套接字、标准和 headless 私有 socket 的服务就绪与受限容器参数 |
| `backend/runtime/podman.test.ts` | 沙箱参数、受管出网配置、rootless 探测、Linux 服务恢复诊断和命令日志 |
| `backend/runtime/dockerhub-mirror.test.ts` | Docker Hub 镜像引用解析、GeoIP 多端点回退、区域判断、manifest 吞吐排序和失败回退 |
| `backend/mrl/checker.test.ts` | MRL 表达式静态类型、模板和分段求值预算 |
| `backend/mrl/cli.test.ts` | MRL 命令行输出和用法 |
| `backend/mrl/factory.test.ts` | Registry YAML、布局和 schema |
| `backend/mrl/mrl.test.ts` | MRL 求值、宏和关系查询 |
| `backend/mrl/rules.test.ts` | MRL 规则解析、连接、守卫、否定和派生步骤预算 |
| `backend/mrl/proof.test.ts` | MRL 责任人、备用责任人、脚本/Agent 交接目标、lease/generation/token 失效写围栏、下一步决策、有限期限和生命周期转移图终态闭环、死端与非终止循环证明 |
| `backend/mrl/machine-v2-design.test.ts` | 对 `output/design/mao-machine-v2` 的 default/custom 生命周期、脚本作者责任和有限下一步执行组合证明 |
| `backend/tests/mrl-responsibility-runtime.test.ts` | 生产责任适配器的 fail-closed、稳定诊断、unknown effect Foreman 归责以及 lease/generation/token 围栏 |
| `tests/fakes/fakes.test.ts` | Bun validator、官方转录形状和模型上游夹具 |
| `backend/tests/principal.test.ts` | Principal 的 human/agent 默认映射、责任主体归属、管理记录优先使用显式 principal_id，以及未知角色和主体类型的 fail-closed 规范 |

### 7.2 独立验证

工具策略回归和 Web 校验由完整校验分开运行，交互界面测试已包含在同一轮 Bun 验收中，避免在 `verify:bun` 内重复执行；完整校验仍单独运行前端和交互界面 TypeScript 检查及生产构建。`verify:bun` 会在活动验收完成后并行运行互不依赖的 Git、工具、MRL、类型检查和 Web 回归阶段，再并行运行两个独立的生产构建，失败结果会在批次结束后统一报告。真实 SQL 兼容性、官方 Harness 会话、浏览器、CrossDesk、容器、Lean 和数据库见证按所选环境单列结果。默认 `bun run verify:bun` 只运行自包含的单元和 Bun 验收。`bun run acceptance:external` 只运行带有 `@external-acceptance-file` 标记的主机集成测试文件，不负责下载或安装依赖。

Creative Vision Professor 已有默认 seed、静态 prompt、domainType routing、Idea store/HTTP、Idea-bound advisory、`idea` unified review、Idea projection、strict epistemic item validation 和 archive 基础。当前活动测试仍需补充 QA/Foreman/Human Lock advisory-only 专项回放和在线前端交互。真实模型验收必须单独运行，记录 provider、model ID/version、prompt digest、sampling 参数、seed（如可用）、输入/输出 digest、事实性复核、重复性、多语言和失败分类。fixture、离线模型替身或提示词单测不能作为真实创意质量或模型稳定性证据。

`backend/tests/web-runtime-settings.test.ts` 检查厂长时间线、事项回执、运行、业务包与交付状态的本地化，以及 Git 身份表单的创建、刷新和撤销。设置 `MAO_TEST_CHROME` 后还检查九语往返切换、提示词独立性、浏览器授权弹窗标题、用户名称、实时调用与历史记录的状态，以及暂停和恢复时的说明。`frontend/tests/foreman-draft.test.ts` 核对引用类型与用户原文的显示。`frontend/tests/i18n.test.ts` 验证九语目录、插值和复数、原始内容与诊断标识，并检查 JSX 正文、标题、占位和无障碍属性中直接写入的中文常量，`backend/tests/business-recycle.test.ts` 将 README 语言列表与删除确认契约对照。

当前仓库没有可执行的 Playwright 测试配置、spec 或依赖。`.playwright-cli` 和 `.playwright-mcp` 是录制产物目录，不是测试入口。真实浏览器外部验收由 `backend/tests/web-runtime-settings.test.ts` 等标记文件中的 `rebrowser-puppeteer-core` 用例完成，并由 `bun run acceptance:external` 统一执行。不能把这组 Puppeteer 验收报告为 Playwright 验收。

`frontend/tests/action-messages.test.tsx` 验证事项卡片仅本地化类型、参数与模板全部匹配的平台通知和上传回执，保留用户原文。`frontend/tests/project-upload.test.tsx` 检查只有待处理的厂长上传卡提供本地项目选择，以及浏览器端的私密文件过滤、相对路径和答复内容。

`frontend/tests/browser-authorization.test.ts` 检查普通登录卡缺少活动页面时的操作提示、验证状态、九语授权页签及工作台错误提示。

`frontend/tests/browser-workbench.test.tsx` 检查桌面原始像素绘制和解码回退、用户空白页的地址栏首次导航与关闭、网页和桌面共用投影区、临时快照保留标签与选中项、宿主离线清理。用例 `desktop canvas forwards local events only inside and releases held input on exit` 模拟画面内外的指针、滚轮、按键和文本输入，验证坐标归一化、按键前更新指针位置、移出与失焦释放及解绑。快拖用例核对同一帧内的移动与松开顺序、按钮状态，以及越界时只发送最后一个屏内坐标并且只释放一次。桌面输入测试还验证点击恢复后清除目标提示，以及切换页面和连接后忽略旧回执。该文件还检查桌面启用错误码映射为可执行的 Machine 生命周期、发行配置或设备登记处理说明，并保留安全服务端错误提示。

`frontend/tests/browser-workbench.test.tsx` 还核对桌面地址栏旁的缩放选项、普通网页视口参数、桌面源像素与窗口尺寸的独立性、画面尺寸变化和滚动后的输入坐标。Windows 弹出菜单展开、单次执行和同屏焦点转发需按[浏览器机器验收](browser-machines.md#7-验收测试)另行实测。
`frontend/tests/browser-visibility.test.ts` 检查内置浏览器启用后工作台默认可见，且设置页不再提供独立的「显示 Machine浏览」开关。

`frontend/tests/api-network.test.ts` 检查 API 和事件流的网络异常本地化为本地服务提示、取消请求保持原语义，并报告离线状态。`frontend/tests/connection-status.test.ts` 检查看板使用实时连接状态，以及首屏和事件流失败时的离线映射。

该测试还检查 Machine浏览页面的页面级 `@` 位于页面图标左侧、浏览器和桌面页签共用 `machine` 页面引用、Operator 终端页面结构和 Agent 创建页面的用户关闭按钮禁用语义。`backend/tests/browser-socket-rate.test.ts` 检查桌面观看与人工接管分别使用低采样率和 60 FPS。`backend/tests/async-server.test.ts#async web active Operator pages expose only running Operators` 检查只投影当前运行中的 Operator。

`backend/tests/foreman-plan-turn.test.ts` 检查网页日志投影会移除 Operator 原始 metadata、凭据和思考内容。Operator 页面读取 `/api/v1/.../work-log` 的安全投影，不在 Machine浏览页下方附加全局轨迹面板。

`frontend/tests/logs-mobile.test.ts` 检查移动端选中日志时切换到独立详情页、隐藏长列表、提供返回日志入口，并释放桌面内部滚动限制。

`frontend/tests/orchestration-detail.test.tsx` 检查工厂编排中的生产单元和节点详情提升到屏幕级层，避免被画布高度裁剪，并保留窄屏上下内边距。

`frontend/tests/sidebar-hover.test.ts` 检查隐藏侧栏仅在鼠标悬停短暂停留后临时展开，快速按下或拖动会取消尚未触发的展开，进入侧栏后保持展开，移出后折叠并恢复 MAO 按钮，悬浮展开时可固定侧栏，触摸指针不会触发悬停，并且按钮不会遮挡展开的侧栏。

`frontend/tests/asset-preview.test.tsx` 覆盖按需读取单项产物正文、预览身份匹配、嵌套记录与来源展示、链接安全、表格和截断提示。

`frontend/tests/harness-credential.test.tsx` 检查凭据卡的目标、同 Harness 密钥复用、指定工位授权和选项请求。设置 `MAO_TEST_CHROME` 后，`backend/tests/web-runtime-settings.test.ts` 还验证真实弹窗提交及密钥隔离。

`frontend/tests/development-page.test.tsx` 覆盖 DevelopmentPage 的统一评论时间线、回复和编辑 revision、review history、attempt、changes_requested、needs_clarification、blocked、stale、needs_reconcile、human_review_required 状态、rework task、Foreman takeover、专家组新 revision 记录，以及 SSH Machine、project transfer 和 machine call 投影。

`frontend/tests/foreman-draft.test.ts` 覆盖同一工厂内跨单元共享草稿、独立页面内存隔离、收起重开、在途编辑、新建会话后的草稿清理，以及厂长面板默认约 465px 宽度和现有 25vw 至 50vw 调整边界。`frontend/tests/foreman-talk-history.test.ts` 覆盖同一故障的修复、重跑与验收消息归并、跨单元追加的业务归属、历史对话续聊、计划执行合并、跨页暂停恢复、增量回复和新旧会话隔离。`frontend/tests/archive-import.test.ts` 覆盖验收参数快照与整包重开。`frontend/tests/harness-settings.test.ts` 覆盖角色和 Harness 切换、网络控件及验证状态。



`backend/tests/principal.test.ts` 验证 Principal 的 human/agent 默认映射、责任主体归属、管理记录优先使用显式 `principal_id`，以及未知角色和主体类型的 fail-closed 规范。

## 8. 错误示范与正确示范

省略路径开头的 `./` 时，Bun 可能按名称匹配发布目录的测试副本。先执行 `bun test ./backend/tests/cli.test.ts` 等定向测试，再执行完整校验，并单独报告有环境要求的项目。

## 9. 风险与注意事项

旧的阶段表和测试数量仅用于历史追踪。真实数据库、容器、浏览器与官方 Harness 的验证需要对应环境、镜像或凭据，按[开发指南](../../docs/zh-CN/development.md)单独执行。

| `backend/tests/machine-local-lifecycle.test.ts` | 本机 Machine 的 Docker-like 生命周期、start/started/stop/stopped/restart/remove、generation fencing、脚本作者责任、Foreman 交接和故障证据，纯 Bun 单元验收，不依赖外部软件 |


