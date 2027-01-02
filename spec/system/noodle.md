# Noodle 自我进化、知识与异常诊断

## 1. 目的与范围

Noodle 是 MAO 内部用于持续改进的受治理工作循环。它可以收集运行事实、评估技能、提出实验和实现候选、组织对抗评审并生成诊断报告。它不能直接替换生产配置、激活未经批准的技能、绕过 Human Lock、伪造测量或把自然语言结论当作机器事实。

Noodle 使用 Professor、Foreman、Operator、Machine、统一评审、Human Lock、MAO Action、归档和发布流水线已有的权限与回执边界。Noodle 负责提出和整理候选，实际执行仍由受控 Harness、Script 或 Machine 完成。

## 2. 依赖

- 实现：`backend/src/learning-engine.ts#reflect`
- 实现：`backend/src/learning-http.ts#handleLearningHttp`
- 实现：`backend/src/skill-evaluation.ts#blindEvaluatorContext`
- 实现：`backend/src/adversarial-review.ts#reviewAdversarial`
- 实现：`backend/src/foreman-tool-diagnostics.ts#foremanDiagnosticQueries`
- 实现：`backend/src/legacy/scheduler.ts#Scheduler`
- 实现：`backend/src/pstack-importer.ts#pstackImportSummary`

- Professor skill registry、immutable skill version、provenance 和 review lifecycle
- pstack importer 的 source digest、manifest、依赖和排除项记录
- Professor runtime run snapshot、delegation DAG 和 mailbox
- scheduler 的容量、租约、generation、去重和恢复保护
- unified review、QA evidence、Human Lock 和 publication pipeline
- Professor development archive 的项目重写、secret redaction 和 credential rebind

当前仓库已经有学习记录、技能评测、对抗评审、诊断和调度的部分运行时原语及 fixture 验收，但这些模块仍需通过统一的 study、knowledge、proposal、review、Human Lock 和 publication lineage 组合成完整闭环。已有 importer、skill、scheduler 或 diagnostics 模块及其单项测试不能单独证明 Noodle 闭环完成。

## 3. 接口

规划中的 Noodle command family 包含：

- `noodle.observe` 读取脱敏运行事实、失败回执、性能记录和相关评审
- `noodle.study` 建立有目标、范围和停止条件的研究课题
- `noodle.skill.evaluate` 运行技能的合同、正确性、安全性、资源和回归评估
- `noodle.knowledge.query` 按项目、来源、revision、digest 和 freshness 查询知识
- `noodle.schedule` 创建带优先级、预算、租约和幂等键的受控任务
- `noodle.adversarial.review` 请求独立反例、威胁场景和负向测试
- `noodle.diagnose` 从症状、事实和回执生成可复核诊断
- `noodle.propose` 提交 skill、代码、策略或实现候选
- `noodle.reconcile` 查询未知效果和恢复状态

这些命令应复用同步和异步 HTTP 的同一 command contract。写入必须携带 Principal、project scope、expected revision、requestId、generation、lease、digest 和 durable receipt。请求体不能指定可信 actor、测量结果、审批状态或生产权限。

## 4. 数据格式

Noodle 的最小持久化对象包括以下概念：

- **Evolution study**。目标、假设、范围、停止条件、预算、参与 Professor、源 revision 和状态。
- **Skill evaluation**。skill version、输入合同、输出合同、正确性结果、安全结果、资源指标、失败矩阵、评测器版本、证据摘要和评审状态。
- **Knowledge fact**。事实内容、subject、原始来源、source digest、revision、freshness、scope、confidence、contradictions 和引用回执。知识条目必须能回溯到原始 evidence，不能只保存模型摘要。
- **Schedule snapshot**。任务选择、候选集合、容量、优先级、公平性、租约、generation、去重键、策略 revision 和选择理由。
- **Adversarial review**。被审对象 revision、攻击面、反例、负向测试、假设、发现、严重性、reviewer fork 和决策 receipt。
- **Diagnostic case**。症状、时间线、已观测事实、未知项、假设、复现步骤、候选原因、排除证据、修复建议、验证结果和回滚建议。
- **Evolution proposal**。候选 skill、代码、策略或实现的 source/artifact digest、compatibility profile、实验引用、QA/review/Human Lock 状态和发布绑定。

所有对象必须具有稳定 ID、immutable revision、digest、lineage 和审计。归档保存历史，恢复后不自动重新执行已完成实验或带未知副作用的任务。

## 5. 行为与生命周期

### 5.1 自我进化

Noodle 从运行事件、失败、性能回归、用户反馈和 Professor 研究结果产生候选课题。候选进入 `draft → trial → review → accepted/rejected → published/retired`。试验只能在 development 或获授权 test 环境中运行。Noodle 可以修改自己的 skills 和运行策略候选，但不能修改平台安全规则、生产配置或审批权限。

Skill 评测至少包含：

- 输入和输出合同
- 代表性、边界和随机样本
- 正确性和差分结果
- 权限、secret redaction 和副作用检查
- 超时、取消、资源预算和未知效果
- 回归、稳定性和重复执行
- 评测器与测试数据摘要
- 独立 reviewer fork 和 receipt

没有独立证据的 skill 不能从 trial 进入 active。已有引用、运行快照、专家 fork 或项目订阅存在时，不能直接 trash 版本。

### 5.2 知识与调度

知识写入必须保存来源和 freshness。新事实与已有事实冲突时保留两者，建立 contradiction record 并进入诊断或人工评审。旧事实不能因为新摘要被覆盖。查询结果按 scope、revision、digest 和权限过滤，不能将其他项目的知识带入当前 run。

调度器使用确定性优先级、容量、WIP、预算、公平性、租约和 generation 选择任务。每次选择保存 schedule snapshot。调度不能因为模型建议而绕过容量或租约，也不能为同一 requestId 重复领取。资源不足、凭据缺失、未知效果和人工等待进入明确状态并可恢复。

### 5.3 对抗评审与异常诊断

对抗评审要从被审者结论之外寻找反例。至少覆盖伪造证据、范围越权、旧 revision、错误输入、异常路径、资源耗尽、依赖不可用、并发竞争、降级和恢复。对抗 reviewer 不能使用被审对象的私有未冻结状态，也不能直接替代 QA 或人类批准。

诊断流程为：

`症状 → 事实收集 → 未知项 → 假设 → 可重放复现 → 反例/排除 → 修复候选 → 独立验证 → 关闭或升级`

任何未知项都必须保持 unknown 或 needs_clarification。诊断报告不能把没有观察到的异常写成“无异常”。可能产生外部副作用的修复必须先对账，再决定是否重试。

### 5.4 与 Operator、Machine 和发布的边界

Noodle 生成的重复流程必须转化为受控 Script 或 Skill，并经过唯一 Operator promotion gate。Operator 运行时只执行已绑定且未漂移的版本。Machine 调用沿用现有 lease、generation、receipt 和 reconcile 规则。优化或学习候选进入正式发布前，必须经过统一评审、QA、适用 Human Lock、Foreman approval 和 publication pipeline。

## 6. 错误

- `unknown`、`needs_clarification`、`blocked` 和 `needs_reconcile` 不能自动转为成功。
- 旧知识、旧 reviewer fork、旧 schedule snapshot 和旧批准不能覆盖新 revision。
- 评测器异常、provider unavailable、超时和缺少凭据不能计为业务失败，但必须保留诊断记录。
- 对抗评审发现的高风险问题必须阻止激活或发布。
- 归档恢复后环境、凭据、Machine 和依赖必须重新验证。
- Noodle 不能调用任意 shell、加载任意动态库或向生产写入。

## 7. 验收测试

当前阶段同时有 Noodle 相关原语的自包含验收和既有 pstack、skill、scheduler、objective、diagnostic、review 用例作为依赖证据。它们覆盖局部合同与 fixture 场景，不能被描述为真实外部模型、生产工厂或完整 Noodle 闭环。

- 验收：`backend/tests/learning-http.test.ts#learning archive remaps project and never resumes queued reflection`
- 验收：`backend/tests/skill-evaluation.test.ts#Skill evaluation review uses unified review and Human Lock, then activates the skill`
- 验收：`backend/tests/skill-evaluation-http.test.ts#skill evaluation sync and async HTTP creation have identical idempotent semantics`
- 验收：`backend/tests/adversarial-review.test.ts#adversarial verdict mapping preserves the strongest disagreement state`
- 验收：`backend/tests/diagnostic.test.ts#diagnostic envelope classifies unknown effects and refuses blind retry`
- 验收：`backend/tests/professor-worktree.test.ts#parallel Professor runs receive isolated private worktrees and owner fencing`
- 验收：`backend/tests/skill-scheduling.test.ts#deterministic skill scheduling sorts priority and never calls an LLM`
- 验收：`backend/tests/self-evolution-acceptance.test.ts#Reflect → Ruminate → Meditate → knowledge produces a durable improvement candidate and an auditable skill evaluation`

待实现后注册独立测试族，覆盖：

- evolution study 和 candidate lifecycle
- skill evaluation correctness、security、resource、regression
- knowledge provenance、freshness、contradiction 和 project isolation
- scheduling snapshot、fairness、lease、generation、deduplication 和 restart recovery
- adversarial review negative cases、reviewer fork 和 blocking decisions
- diagnostic replay、unknown preservation、reconcile 和 repair verification
- sync/async parity、archive/restore、Human Lock 和 publication integration

## 8. 错误示范与正确示范

错误做法是把一次 pstack 导入、一个 skill 单测或一个模型总结当作 Noodle 自我进化完成。正确做法是保存候选、事实、评测、反例、诊断、审批和发布的完整 lineage，并在新 revision 上重新验证。

## 9. 风险与注意事项

自我进化会放大错误知识和错误评测器的影响。优先限制范围、资源和权限，要求独立 reviewer、可回滚 artifact、明确停止条件和 durable receipt。实时模型或硬件平台不可用时可以使用可重放 fixture，但必须单独标记 fixture 证据。\n