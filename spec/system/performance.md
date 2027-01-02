# 性能工程与多实现选择

## 1. 目的与范围

性能优化教授（`professor.perf`）负责找出热点、实现候选方案、验证收益和长期维护。它既能优化 MAO 本身，也能优化独立项目、Machine、Operator、生产单元和产线。算法调整、缓存、并发、跨语言重写、硬件加速与远程执行均为候选路线。比较依据是同等业务质量下的端到端时间、资源、可维护性和部署成本。

[Professor 与项目研发编排](professor-development.md) 管理身份、委派、工作项和审批。[Machine 能力契约](machine-capabilities.md) 约束调用和副作用。日常选择由确定性策略执行，Operator 沿用已晋升脚本，重复调用无需启动模型。

## 2. 依赖

- 实现：`backend/src/performance-host.ts#registerPerformanceHost`
- 实现：`backend/src/performance-engineering.ts#engineeringCommand`
- 实现：`backend/src/performance-routing.ts#performanceRoute`
- 实现：`backend/src/performance-patrol.ts#PerformancePatrol`
- 实现：`backend/src/performance-release.ts#requestPerformanceExtension`
- 实现：`backend/src/performance-release.ts#assertActivePerformanceRelease`
- 实现：`frontend/src/components/PerformancePanel.tsx#PerformancePanel`

- 实现：`backend/src/performance-http.ts#handlePerformanceHttp`
- 实现：`backend/src/performance-review.ts#evaluatePerformanceBudget`
- 实现：`backend/src/performance-review.ts#reviewPerformance`
- 实现：`backend/src/performance-release.ts#assertPerformanceCandidate`
- 实现：`backend/src/performance-release.ts#assertPerformanceRelease`
- 实现：`backend/src/performance-selection.ts#executeImplementation`
- 实现：`backend/src/performance-selection.ts#reconcileImplementation`

- 实现：`backend/src/professor-defaults.ts#provisionPerfProfessor`
- 实现：`backend/src/performance-contract.ts#perfOperations`
- 实现：`backend/src/performance-store.ts#savePerformanceRecord`
- 实现：`backend/src/performance-benchmark.ts#measureBenchmark`
- 实现：`backend/src/performance-benchmark.ts#verifyImplementations`
- 实现：`backend/src/performance-benchmark.ts#compareBenchmarks`
- 实现：`backend/src/performance-selection.ts#checkCompatibility`
- 实现：`backend/src/performance-selection.ts#selectImplementation`
- 实现：`backend/src/ssh-perf.ts#verifyFrameDelta`
- 实现：`backend/src/release-runtime.ts#runtimePath`
- 实现：`tools/native-git-policy.ts#nativeGitPolicyProblems`
- 实现：`tools/verify-native-git-free.ts#nativeFreeEnvironment`

## 3. 接口

同步 `/api/v1/performance/{operation}` 和异步 `/api/async/performance/{operation}` 使用相同命令。目录中的 `perf.study` 对应后缀 `study`。所有请求限定 `projectId`。写入另带 `requestId`，按操作校验 revision 和 generation。未经授权的调用方不能提供测量值、代码路径、主机身份、审批结论或访问凭据。

| 操作 | 主要输入和用途 |
|---|---|
| GET `overview`、`profile`、`compatibility` | 按项目查询目录和历史，按 `runId` 读取分析证据，按 `capabilityId` 检查实现兼容性 |
| POST `study`、`benchmark` | 以标题建立课题并关联工作项或仓库。按 `implementationId` 对 host 已登记的实现采样 |
| POST `baseline`、`verify`、`compare` | 绑定基线运行与预期 revision，验证参考实现和候选，按基线和候选运行比较 |
| POST `budget`、`patrol`、`review`、`propose` | 更新能力预算、巡检测量值、向指定对象版本写评审、关联比较与验证证据提出候选 |
| POST `policy`、`select`、`execute` | 更新选择策略，按输入规模预选或发起实际能力调用。预选回执不能证明执行成功 |
| POST `cancel`、`reconcile` | 按 `operationId` 和 generation 取消或核实已有操作 |
| POST `activate`、`revoke`、`rollback` | 受治理的版本转换。激活绑定候选和发布记录，撤销或回滚需原因。三者均校验版本和代次 |

## 4. 数据格式

`performance_records` 使用稳定 `id`，按 `projectId`、`kind`、`subjectId` 和 `requestId` 检索。同一请求可产生多条记录。每条记录有状态、revision、generation、创建与更新时间及按实际存储内容计算的 digest。拒绝非有限数值。试验中断、无收益和失败仍保留原始环境与实现版本，允许新环境重新评估。

- **课题与运行**。以工作项、项目、仓库、commit、源和制品摘要追踪候选。测量记录保存环境 revision、主机与 Machine、OS、架构、CPU、运行时、可用编译及依赖信息、输入与负载摘要、并发、预热、迭代、样本数、超时、资源预算和责任主体。指标按实际采集能力记录，缺失的 GPU 或 Token 指标不能按零处理。
- **测量与等价性**。原始样本按阶段记录墙钟时间、调用次数、进程 CPU 和内存。耗时和分位数单位为毫秒，吞吐量为每秒完成次数，内存为字节。默认执行成本以 CPU 秒表示，不代表账单金额。差分结果绑定输入、参考与候选摘要、各项检查计数、误差和输出摘要。
- **能力与实现**。`capabilityId` 固定输入、输出和副作用合同。`implementationId` 与不可变 revision 绑定源 revision、源与制品摘要、Machine、环境、可选 host、OS、架构、指令集、GPU、ABI、依赖、资源需求、测量与正确性证据、审批状态、降级和回滚目标。通用、环境专用、业务专用分别用 `general`、`environment`、`business` 表达。
- **选择回执**。保存项目、能力、请求、输入规模、环境、主机投影摘要、策略版本和摘要、候选集合摘要、各候选的排除原因或评分、最终选择、稳定窗口起点及摘要。已选项另绑定 Machine、代次、实现 revision 和制品摘要。lease token 仅交给授权执行器。

## 5. 行为

### 5.1 发行和扩展边界

基础 MAO 的安装、启动、管理、恢复和发行必须保持可移植性。现有 native-free 静态检查约束生产源码、部署文件和启动输入中的 Git、SSH、凭据工具与命令调用。发行清单限定工具入口，空 PATH 验收验证封装后的基础路径。该检查有明确范围，不能据此断言任意第三方二进制均安全。所有回馈基础 MAO 的通用优化继续接受原检查。

部署后可为受管项目开发 Rust、C/C++、Swift、Objective-C、Python 扩展、WASM、GPU 或远程服务。编译器、运行时和驱动只属于匹配的实验或执行环境。扩展由受控 Machine 或独立执行器装载，按制品摘要、版本、ABI、主机范围、权限、资源预算和健康状态验证。禁止把调用方提交的动态库路径或任意命令装入控制面。撤销后停止新选择，保留进行中调用的版本及证据，结清未知效果后方可替换或卸载。移除扩展后仍须能启动和恢复基础 MAO。

### 5.2 可复现的对照

1. 冻结负载、输入、质量、误差、并发、资源预算和运行环境。预热与冷启动分开记录。对照实现变更时保留原基线，输入规模、计算量和精度必须一致。
2. 先验证参考输出与候选输出。对适用的业务合同使用黄金样本、边界、种子随机输入、性质、错误路径、取消与并发检查。浮点或媒体质量必须预设可度量的容差。对有副作用的业务另核对幂等与效果回执，纯计算差分不能替代该证明。
3. 同时报告热点和端到端数据。跨语言计入调用、复制、序列化和启动，远程执行另计网络、传输与排队。检查样本波动、尾延迟、CPU、内存与部署成本。局部加速不得直接推算整体收益。
4. 结论区分 `confirmed_improvement`、`no_significant_change`、`regression`、`inconclusive`、`incompatible`、`blocked`、`failed` 和 `unknown_effect`。缺独立等价性证据、测量区间跨越门槛或只有 microbenchmark 时保留原实现。

### 5.3 审核与启用

默认建议进入统一评审。明确违反已启用的强制预算时，修改意见必须可定位到对象版本、指标、阈值和证据，返工后对新 revision 重测。巡检优先使用指标规则，稳定期避免重复唤醒模型。重大技术栈迁移须记录架构、兼容性、数据迁移、回滚计划及人类 Principal 的审批。

Perf 只能在 development 或获授权 test 环境实验。生产提供脱敏只读投影，不允许直接配置写入、数据修改、故障注入或压力测试。启用候选必须通过独立 QA、适用的 Human Lock 和 Foreman 发布治理。仅已获批准的兼容版本可以按策略自动切换。一次性能建议不授予发布、紧急停止或回滚权限。

### 5.4 运行选择与降级

先按项目、逻辑合同、批准状态、策略允许列表和实时绑定过滤。使用目标主机的硬件与负载，排除缺依赖、ABI 不符、内存或显存不足、并发超限、离线、撤销、制品缺失和 lease 过期的实现。根据输入规模估算计算时间，计入冷启动、传输、网络延迟、负载、历史可靠性和成本。显式固定和偏好仅作用于合格候选。稳定窗口及最小收益门槛抑制来回切换，原实现不再合格时立即重新判断。

调用开始后固定已选版本。若允许降级，每次替换产生独立选择和执行记录。只允许在可确认无副作用或已有安全重试证明时改用其他已批准实现。对可能已生效的写入，先按原始请求和代次核验远端状态。SSH 路径沿用 `Operator → Machine → SSH Core` 和项目传输服务，禁止通用 shell。

## 6. 错误

没有合格实现、策略不允许降级或运行资源不足时返回受阻原因。过期代次、重复请求内容冲突、跨项目访问、伪造指标与伪造 QA 结果均需拒绝。失联后的未知效果保留待对账记录。恢复归档时保留历史证据及稳定标识，重验环境兼容性与授权，凭据重新绑定前不执行。不得重放已完成或效果未知的实验。

## 7. 验收测试

- 验收：`backend/tests/performance-host.test.ts#performance host provider lookup is per database and project with fenced disposal`
- 验收：`backend/tests/performance-harness.test.ts#Perf command discovery intersects the frozen run bindings with kind and current tool status`
- 验收：`backend/tests/performance-selection.test.ts#adaptive Machine runs actual TypeScript and WASM implementations against the same byte contract`
- 验收：`backend/tests/performance-review.test.ts#local Git PR with equivalent quadratic code breaches budget, returns to its author and passes a measured replacement revision`
- 验收：`backend/tests/performance-release.test.ts#measured optimization must pass review, current QA and publication before activation, fenced extension load, rollback and revocation`
- 验收：`backend/tests/performance-mao.test.ts#recorded MAO benchmark binds raw samples and retains the baseline when local speed does not carry through`

- 验收：`backend/tests/performance-benchmark.test.ts#case 5 detects a real quadratic PR regression despite exact functional equivalence`
- 验收：`backend/tests/performance-benchmark.test.ts#case 6 retains the incumbent when a faster kernel introduces expensive end-to-end serialization`
- 验收：`backend/tests/performance-benchmark.test.ts#differential, golden, generated, property, range, error and repeatability checks use host oracles`
- 验收：`backend/tests/performance-benchmark.test.ts#bounded host execution rejects effects and production, observes cancellation, caps memory and omits error secrets`

- 验收：`backend/tests/prompt-catalog.test.ts#ships every default Professor identity as a static prompt record`
- 验收：`backend/tests/professor-defaults.test.ts#seed refresh never overwrites edited prompt, skill, tool, or grant records`
- 验收：`backend/tests/git-runtime-native-free.test.ts#release staging excludes test code and rejects Git and SSH helper executables`
- 验收：`backend/tests/git-runtime-native-free.test.ts#runs the staged control plane doctor and execution node with no native tools`

## 8. 错误示范与正确示范

若热点占总时间 3%，即使热点加速十倍，其余耗时不变时也只节省总时间的 2.7%。还需扣除跨语言和部署开销。改动未达到端到端门槛时，保留原实现和不采用的原因，供后续研究复用。

## 9. 风险与注意事项

进程级 CPU 和内存采样包含并行工作及测量工具自身开销，不能解释为单个函数的资源用量。报告中分别列出真实主机实测、本机协议模拟、兼容性夹具和未运行环境。没有目标 GPU 硬件时只能说明筛选规则生效。具体复跑矩阵见 [Professor 实现计划](professor-development-implementation-plan.md)。
