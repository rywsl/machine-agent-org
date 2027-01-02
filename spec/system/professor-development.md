# Professor、项目研发编排与脚本晋升

## 1. 目的与范围

本组件定义 Professor 常驻研发 Agent、项目看板、技能积累、Git 仓库绑定、开发环境与 MAO Action、专家会议，以及 Operator 从 MCU 感知到 managed script 的唯一晋升链路。CrossDesk、浏览器、SaaS、开源项目、CLI、API 和代码仓库都使用相同的 Machine 控制和人工阻塞语义。

Professor 负责持续研究、开发、验证、文档和技能维护。Operator 负责重复业务的 script-primary 执行，Agent 仅在后台生成、修复、升级和兼容维护脚本。Foreman 负责一次性判断、生产治理、资源阻塞和外部授权。

## 2. 依赖

- 实现：`backend/src/professor-defaults.ts#provisionPerfProfessor`
- 实现：`backend/src/performance-contract.ts#perfOperations`
- 实现：`backend/src/performance-http.ts#handlePerformanceHttp`
- 实现：`backend/src/performance-review.ts#reviewPerformance`
- 实现：`backend/src/performance-release.ts#assertPerformanceCandidate`

- 实现：`backend/src/delegation-service.ts#delegationCommand`
- 实现：`backend/src/delegation-service.ts#recordRunProgress`
- 实现：`backend/src/delegation-query.ts#readDelegation`
- 实现：`backend/src/delegation-http.ts#handleDelegationHttp`
- 实现：`backend/src/professor-delegation-mailbox.ts#openProfessorDelegationMailbox`
- 实现：`backend/src/foreman-delegations.ts#foremanDelegationTurn`
- 实现：`backend/src/human-lock-context.ts#resolveStoredHumanLock`
- 实现：`backend/src/human-lock-actions.ts#handleHumanLockActions`
- 实现：`backend/src/research-delegation.ts#completeResearchReport`
- 实现：`backend/src/factory-release-pipeline-adapter.ts#createHttpReleaseAdapter`
- 实现：`backend/src/ssh-machine-service.ts#createSshMachineService`

- 实现：`backend/src/professor-domain.ts#validateProfessorAgent`
- 实现：`backend/src/professor-domain.ts#resolveProfessorPrompt`
- 实现：`backend/src/professor-domain.ts#createProfessorRunSnapshot`
- 实现：`backend/src/professor-auth.ts#resolveProfessorAuthorization`
- 实现：`backend/src/professor-auth.ts#professorCapabilityAllowed`
- 实现：`backend/src/professor-skills.ts#validateProfessorSkill`
- 实现：`backend/src/professor-skills.ts#transitionProfessorSkillStatus`
- 实现：`backend/src/professor-skills.ts#hideProfessorSkill`
- 实现：`backend/src/pstack-importer.ts#importPstack`
- 实现：`backend/src/development-work-items.ts#validateDevelopmentWorkItemGraph`
- 实现：`backend/src/development-work-items.ts#matchesProfessorSubscription`
- 实现：`backend/src/development-domain-routing.ts#domainRoutingDecision`
- 实现：`backend/src/idea-store.ts#validateIdeaRecord`
- 实现：`backend/src/idea-store.ts#saveIdea`
- 实现：`backend/src/idea-http.ts#handleIdeaHttp`
- 实现：`backend/src/project-repositories.ts#validateProjectRepository`
- 实现：`backend/src/project-repositories.ts#createGitOAuthPkceStart`
- 实现：`backend/src/development-environments.ts#createProjectEnvironments`
- 实现：`backend/src/mao-actions.ts#validateActionDefinition`
- 实现：`backend/src/mao-actions.ts#assertActionPermission`
- 实现：`backend/src/expert-meetings.ts#createProfessorStateFork`
- 实现：`backend/src/expert-meetings.ts#authorizeSuspendToTodo`
- 实现：`backend/src/operator-promotion-gate.ts#evaluateScriptPromotion`
- 实现：`backend/src/operator-promotion-gate.ts#assertPerceptionCompatible`
- 实现：`backend/src/professor-development-archive.ts#captureProfessorDevelopmentArchive`
- 实现：`backend/src/professor-development-archive.ts#restoreProfessorDevelopmentArchive`
- 实现：`backend/src/professor-defaults.ts#seedDefaultProfessorsSync`
- 实现：`backend/src/research-professor.ts#createResearchReport`
- 实现：`backend/src/research-professor-http.ts#handleResearchProfessorHttp`
- 实现：`backend/src/foreman-research.ts#createForemanResearchGateway`
- 实现：`backend/src/professor-catalog.ts#defaultProfessorToolBindings`
- 实现：`backend/src/factory-systems-professor.ts#createFactorySandbox`
- 实现：`backend/src/factory-systems-professor.ts#createFactoryProductionLine`
- 实现：`backend/src/factory-systems-professor.ts#createFactoryProductionCandidate`
- 实现：`backend/src/factory-systems-professor-http.ts#handleFactorySystemsProfessorHttp`
- 实现：`backend/src/factory-release-pipeline.ts#FactoryReleasePipeline`
- 实现：`backend/src/factory-release-pipeline-http.ts#handleFactoryReleasePipelineHttp`
- 实现：`backend/src/foreman-delegation-policy.ts#decideForemanExecution`

同步和异步数据库、HTTP 路由、Professor 常驻运行时、订阅分发、Git 凭据保管、Action 执行器和前端页面必须复用这些领域合同。尚未接入的部分不能被视为生产闭环。

## 3. 接口

性能优化教授使用 [性能工程与多实现选择](performance.md) 的命令合同。`/api/v1/performance/` 和 `/api/async/performance/` 按同一目录核对参数。Benchmark、基线、对照、性能预算、巡检、评审和候选操作受项目限制。评审对象的版本和回执可回溯到原始运行及验证证据。

### 共享委托信箱

同步与异步入口均挂载 `/delegations/{operation}`。每次访问都按认证主体重新校验项目范围，教授还需有效实例、项目 grant 和对应工具绑定。运行中的调用另验 run、generation 与租约。服务端生成身份与调用边，查询历史不会取得原作者的授权。

| 操作 | 输入和返回 |
| --- | --- |
| POST create | projectId、requestId、recipientPrincipalId、body，可带 workItemId 和 dependencies。每条依赖由 delegationId、relation、可选 replyId 与 artifactId 组成。返回 delegation 和 receiptId |
| POST followup | projectId、requestId、delegationId、replyId、question。发给原答复人，另建委托和回传。HTTP 默认排队，dispatch=true 交给 worker。Harness 直接调度 |
| POST dispatch、cancel | projectId、requestId、delegationId、generation。只操作当前代，旧代拒绝 |
| GET inbox、outbox、search | 按项目、参与者、任务、状态、时间及关键词分页。响应只含元数据 |
| GET get、reply | 指定 delegationId，reply 可指定 replyId。正文按 cursor 续读，固定原文 digest 和版本 |
| GET lineage、history、stale | 以稳定 ID 查上下游、追问、历史版本和依赖失效。方向为 upstream 或 downstream，depth 为 1 到 8 |
| GET context、evidence、receipt | 读取任务当时的上下文、来源与回执。指定 replyId 时仅返回该版本及适用的请求快照 |

列表按创建时间和稳定 ID 续读，每页默认 25 项、最多 100 项。正文默认 8192 个 UTF-16 单元，避免切开代理对。归档保留请求与回传的独立正文、结构化输出、证据、快照和回执，项目改名不替换正文中的同名文本。历史消息无可靠关联时标为 `legacy_unlinked`，无项目记录不进入项目共享搜索。

调用关系只来自当前运行和已知工作流。新节点可引用多个现存节点，父级与研究、设计、实现、验证、实验、返工等结果依赖分别保存。旧回传保持不可变。修订令受影响的下游标记 `dependencyStale`，QA 和发布前必须重新验证，普通查询不会重新运行模型。回复中的业务正文在结构化解析之外单独保存，敏感信息先脱敏。正常启动只携带当前任务、委托身份、紧凑目录与运行约束，历史内容和摘要均需主动查询。

Professor 身份包含稳定 ID、kind、scope、状态和治理 grant。默认 grant 提供平台数据、项目代码、文档、skills、开发环境和直接 Professor 通信能力。生产配置和生产数据始终只读，生产写入只能经 Foreman 治理并由 Operator 执行。Professor principal 不得被粗暴映射为 admin。

项目可以绑定多个仓库。仓库有 provider、remote、purpose、private、验证状态和写权限，主仓库最多一个。GitHub 和 GitLab 默认 OAuth2 PKCE，保留 token 登录兼容。OAuth state、cookie、expiry、provider 和 remote 必须验证，secret 只保存 Vault 引用。新外部仓库或创建仓库需要 Foreman grant，默认 private。创建和对账必须以 provider 返回的隐私状态为权威，缺少该状态或与请求不一致时失败关闭。

`create-remote` 使用调用方提供的稳定 `requestId` 作为幂等键并写入 `mao_action_receipts`。Provider transport 丢失响应时，回执进入 `unknown`，响应带 `needsReconcile=true`。`POST /api/v1/development/repositories/:repositoryId/create-remote/reconcile`（异步入口路径等价）只按 owner/name 执行 provider GET，成功后回写同一回执。对账不得再次 POST 创建仓库，不能把 `unknown` 直接重放成新的创建请求。真实 GitHub/GitLab OAuth、第三方幂等保证和在线 provider 对账仍属于外部验收。

项目看板采用 `epic → feature → user_story → task → sub_task` 层级。工作项默认 `suspend`。Professor 生成的下一阶段文档或任务也默认 `suspend`，只有批准的专家会议或用户/Foreman 手动 override 才能转为 `todo`。subscription 按项目、类型、状态、标签、仓库和事件匹配，claim 使用稳定幂等键和有界 lease。

Creative Vision Professor 使用稳定 ID `professor.creative_vision` 和 kind `creative_vision`。它负责把用户目标、研究证据和领域约束转化为可追踪的 Idea、创意方向和创作方案，覆盖产品概念、品牌、视觉、叙事、视频、交互和其他由项目声明的创作领域。它可以提出多条互相竞争的方案、比较取舍、请求 Research 或其他 Professor 提供资料，也可以通过 `creative_advisory` 给出针对 Idea 或其他 subject 的独立建议。它不能代替 Foreman 进行生产治理，不能代替 QA 或人类 Principal 批准，不能把建议直接变成 accepted、published、production 配置或脚本晋升。

Idea 是一等持久化对象。每个 Idea 至少保存 `ideaId`、`projectId`、`domainType`、`title`、`premise`、`constraints`、`sourceRefs`、`authorPrincipalId`、`authorKind`、`revision`、`digest`、`status`、`createdAt`、`updatedAt` 和 lineage。Idea 的正文和派生 artifact 追加保存，修改必须生成新 revision。`domainType` 由 host 根据项目范围和工作项事实解析，不能信任调用方提交的 Professor 或路由字段。未知、冲突或未注册的 domainType 进入 `needs_clarification`，不得猜测为默认领域。

Creative advisory 是 advisory-only 的评审记录。每条记录至少保存 `advisoryId`、`ideaId` 或 subject 引用、`projectId`、`domainType`、`advisorPrincipalId`、`advisorProfessorId`、`epistemicLabel`、`recommendation`、`risk`、`evidenceRefs`、`assumptions`、`unknowns`、`criteriaDigest`、`subjectRevision`、`revision`、`digest` 和 durable receipt。`epistemicLabel` 必须是 `observed_fact`、`source_claim`、`inference`、`proposal`、`speculation`、`risk`、`question` 或 `unknown` 之一。没有来源的创意内容必须标为 `proposal` 或 `speculation`，不能写成事实。advisory 可以影响后续研究、设计或返工，但不会改变最终审批权，也不能覆盖 Human Lock、QA、Foreman 或 Principal 的决策。

Creative routing 按 `domainType → project subscription → Professor binding` 的顺序确定目标。订阅可以匹配精确 domainType、domainType 集合、标签、仓库或项目，并保存匹配规则、版本和 digest 到 run snapshot。一个 Idea 可以同时得到多个 advisory，但每个 advisory 必须绑定独立 Professor fork 和 criteria digest。无法路由时由 Foreman 处理澄清或指定专家，系统不能静默转交给任意 Professor。

Professor skill 具有 scope、版本、digest、来源、状态和 binding。版本不可变。Professor 可以隐藏自己的 binding，也可以把自己拥有的 skill 移入回收站并恢复。共享 skill 不能被个人删除。pstack 只允许从 `D:\Desktop\pstack-reference\pstack` 读取，排除 `.git`、`node_modules`、scripts 和 assets，并记录 provenance、digest 与外部依赖。

每个 skill version 的 provenance 至少包含 `sourceKind`、`sourceRef`、`sourceDigest`、`originalPath`、`fileDigest`、`manifestVersion`、`excludedPaths`、`externalDependencies`、`importer` 和 `importedAt`。review 或批准后补充 `reviewedBy`、`reviewedAt` 与 `reviewReceiptId`。pstack 导入只能创建 `draft`，重复的 source digest 与原始路径必须幂等复用已有版本。存在 active binding、run snapshot 或专家会议 fork 引用时，trash 必须拒绝并返回可审计的引用冲突。

每个项目可以声明 development、可选 test、production 三种环境，并为每种环境指定 MAO tag。MAO Action 使用 typed argv step，禁止任意 shell 字符串。development/test 可由 Professor 运行，production candidate 需要 Foreman 治理并绑定 Operator。未知效果必须先 reconcile，不能盲目重试。

专家会议冻结提出者和参与者的 prompt、skills、权限、effort、代码 revision、产物引用和 digest。Professor 可以直接互联和临时组成专家组，消息必须绑定参与者 fork。批准的会议只授权其绑定工作项从 `suspend` 转 `todo`。

## 4. 数据格式

性能课题、测量、性能预算、版本化实现、选择策略、兼容性和回执使用 `performance_records`。以能力标识关联逻辑调用合同，以实现标识和 revision 定位制品。保留无收益、失败和待对账记录。归档恢复不继承旧主机的有效执行授权。

Professor、skill、work item、repository、environment、Action、meeting、fork 和 promotion proof 都必须使用稳定 ID、revision、digest、createdAt/updatedAt 与审计事件。跨服务传输只允许结构化 JSON，Git secret 只以 Vault 引用出现，脚本和感知绑定必须保存不可变 digest。

Skill registry 除 `professor_skills` 外必须保留 `professor_skill_versions`、`professor_skill_trash`、`professor_skill_reviews` 和 `professor_skill_dependencies`。版本内容只能追加，状态变化写入 review 或 trash receipt。binding 的 hide/restore 只改变个人 binding，不改变共享 skill 本体。所有引用使用稳定 ID，不能通过时间窗口、相邻序号或内容哈希推断关联。

## 5. 行为与生命周期

性能优化教授（Performance Optimization Professor）的稳定 ID 为 `professor.perf`，kind 为 `perf`，默认平台实例与 `professor-group.perf` 启用。`perf`、`performance` 和 `性能优化` 是三个独立的可选订阅，初始关闭，开启后匹配带对应标签的 `todo` 工作项。项目专属实例使用独立 prompt revision、skill 绑定和授权。默认身份来自 `prompts/professor/perf.yaml`，技术方法由按需加载的技能提供。

Perf 可自行研究和实施算法、原生或跨语言优化，可直接与其他教授沟通。Factory Systems Professor 负责单元和产线设计，Perf 负责比较执行方案及其工程成本。Foreman 可自行使用普通性能工具或委派。Perf 不获得生产修改、发布、急停或回滚权限。强制预算违规进入统一评审和返工，普通建议保留为 advisory，独立 QA 和适用的 Human Lock 继续约束发布。

Noodle 是受治理的自我进化工作循环。它可以收集运行事实、评估技能、建立研究课题、查询带 provenance 的知识、提出调度任务、组织独立对抗评审并生成异常诊断。当前仓库已有 pstack importer、skill registry、scheduler、objective、diagnostics 和统一评审等依赖能力，但它们不能单独证明 Noodle 已闭环。Noodle 候选必须经过 `draft → trial → review → accepted/rejected → published/retired`，不能绕过 Skill review、QA、Human Lock、Foreman approval 或唯一 Operator promotion gate。知识条目必须保留来源、digest、revision、freshness、scope 和 contradiction。诊断必须保留未知项，不能把未观察到的异常写成“无异常”。

Professor 生命周期为 provisioned、active、paused、disabled、retired。每次常驻 turn 都保存 prompt layer 解析结果、skill 版本、权限、代码 revision、effort、subagent 配置和输入输出的 immutable run snapshot。重启后从 durable receipt 恢复，不重复领取已过期或已完成的工作项。Professor 可自主调整 effort 和启用 subagent，但所有运行仍受项目范围、审计和取消边界约束。

Professor 的 host-owned execution policy 将复杂实现、看板任务以及 Epic、Feature、User Story、Task、Sub-task 转化默认归类为 `complex_work`，选择所用 Harness 支持的最高 effort，并在 Professor binding 允许时启用 subagents。HTTP 只提交 work-item 类型而没有 ID 时也按该规则解析。普通自然语言中明确要求简单、直接回答、查询、咨询或一步完成的任务归类为 `simple_work`，除非已有结构化 work-item 事实。Foreman 或其他 Professor 的普通委派、咨询和建议默认归类为 `ordinary_delegation`，不启用 subagents，并从当前 Harness 的 `noSubagentOptions` capability metadata 中选择最高兼容 effort。没有该 metadata 时才使用已声明 effort 集合作为兼容回退。简单问题可以直接完成。Harness profile 中保存的 `thinkingEffort` 只作为简单任务的配置回退，不能降低复杂工作或普通委派的 host-selected effort。ProfessorRuntime 的直接调用也根据可信 source、task 和 work-item facts 重新分类，兼容字段 `executionIntent` 不得覆盖该分类。Professor 发现问题已经超出简单处理范围时，可以请求新的不可变 run snapshot 和 decision receipt 来升级策略，不能直接改写当前 snapshot。调用方提交的 effort、subagents 和策略字段都不是权威来源。若 Harness 运行时根据模型能力解析出与快照 fallback 不同的实际 effort，运行 usage 和 completed event 必须记录 `effectiveEffort`、快照 effort、策略版本和 subagents 状态，供审计与回放核对。

提示词配置是 host-owned 的不可变版本链。每个默认 Professor 从 `1.0.0` 开始，具有稳定 prompt revision ID、`version`、host 计算的 `digest` 和 `auditReceiptId`。用户或 Foreman 修改提示词时必须通过 revision CAS 生成新 revision，调用方提交的 digest 不可信。解析顺序固定为 `global → group → professor → project → repository → work-item`，同一 scope 只保留最新启用 revision，形成实际生效的 prompt body 和 digest。运行 snapshot 必须保存实际层级的 prompt IDs、revisions 和 versions，并与最终 prompt digest 一起参与 snapshot digest。默认 seed 幂等且不得覆盖已有自定义 prompt，同时为每个默认 prompt 写入可追溯的 seed audit event。

当前十个默认 Professor 的正文唯一静态源是 `prompts/professor/*.yaml`。所有记录通过 `bun run prompt:index` 进入 `backend/src/prompt-resources.ts`，并由 `prompt:audit` 与现有提示词测试体系校验九种 locale、稳定 ID、代码依赖和身份约束。数据库中的 `professor_prompt_revisions` 只保存静态正文的版本化投影、覆盖 revision、digest 和审计记录，运行时仍从该投影解析层级，不再维护第二份内置正文。

平台默认实例当前包括 `professor.chief_architect`、`professor.research`、`professor.factory_systems`、`professor.qa_verification`、`professor.frontend_developer`、`professor.backend_developer`、`professor.devops_release`、`professor.product_documentation`、`professor.creative_vision` 和 `professor.perf`。每个实例必须带默认 identity prompt。identity prompt 说明职责、权限边界和不得伪造的证据。Professor 如何组织工作、沟通或委派由其自身运行时决策和平台治理约束决定，不再通过默认 prompt 注入固定的委派话术。默认 prompt 可以被用户或 Foreman 以 global、group、project、repository 和 work-item 层覆盖，但覆盖不能扩大平台安全约束。

Foreman 只接收共享总 skills 与 prompt catalog 的 metadata，包括稳定 ID、名称、摘要、适用范围、版本、digest、来源、是否可委派和推荐 Professor。详细 prompt、skill 正文和工具 schema 必须按当前任务懒加载，加载时记录 version、digest 和 run snapshot lineage。Professor capability catalog 的列表响应不得泄露正文，只有显式详情读取并通过项目、Professor 和 binding scope 检查后才返回完整内容。运行时解析出的 prompt 层和 lazy skill 版本必须能从 snapshot、audit 和 archive 反向导航。

订阅收到 `todo` 事件后创建 claim。Professor 产出研究文档、设计、任务或代码时默认写入 `suspend`，并记录 lineage、evidence 和审计事件。专家组批准或用户手动 override 后，事件才可重新分发给下一个订阅者。Professor 可推送已绑定且已授权的仓库，不能未经 Foreman grant 访问新的外部仓库。

Operator 的重复任务必须经过唯一晋升链路：视觉观察、MCU 结构化感知、标注和校正、脚本绑定、试运行、业务验收、异常覆盖证明、不可变 bundle、输出后置条件、晋升审核和 production receipt。脚本必须绑定感知结构 revision，结构漂移进入 `schema_drift`。未知效果先交给 reconcile，资源不足统一产生 `resource_required`，由 Foreman 向用户传递付款、登录、验证码或授权信息，收到 human action receipt 并对账后恢复脚本。

QA/Verification Professor 的稳定平台实例为 `professor.qa_verification`。它负责最终编码 PR 验收，默认绑定 QA 内置 skills/tools、QA 组和工作项、PR review、验收事件订阅。任务发布和审核阶段分别冻结 publisher/reviewer fork，验收结论同时绑定两份 fork、QA run snapshot、PR head commit、diff digest、work-item revision、验收标准 digest、测试回执、review receipt 和 verification receipt。缺少任一证据、存在未回答的 blocking question、目标 fork 或 PR/work-item revision 漂移时，结论只能保持 `needs_clarification`、`blocked`、`stale` 或 `needs_reconcile`。编码 Professor 不能自我验收。面向用户的 `human_user` 问题必须生成 `human_action_blocker`，由 Foreman 传递并回收带 fork digest 的回答。

脚本晋升的异常覆盖必须由编写脚本的 Agent author context 证明，并覆盖 machine、application、schema、resource 和 unknown effect 类别。每个类别的处理动作必须符合安全规则，未覆盖或错误归类直接拒绝晋升。legacy inline source 仅保留兼容读取，不能绕过 managed promotion。

## 6. 错误

Professor 允许读取大部分 MAO、项目和生产状态，修改项目代码、文档、skills、development/test 环境和任务。Professor 不能修改生产配置或生产数据，不能绕过发布流程，不能泄露 Git secret，不能将未验证产物标记为完成。Creative Vision Professor 产生的 Idea 和 creative advisory 默认是非事实性的设计输入，必须保留 epistemic label、source refs、assumptions 和 unknowns。任何下游服务都不得把 advisory 文本当作事实、测试证据、用户批准或发布授权。

Foreman 介入新外部 Git、生产发布、生产变更、人工阻塞、权限争议和用户选择。Operator 只执行已批准的生产脚本。resource_required、unknown_effect、schema_drift、provider 不可用、Action failed 和 receipt 缺失都必须保留当前状态并生成可对账的责任路径。未知副作用在证据不足时不能重试。

### 平台行为与前端集成

前端开发页面应展示看板层级、项目仓库、环境与 MAO Action、Professor 与组、skill registry、专家会议和审计记录。支持用户配置默认提示词、组提示词、个体提示词、订阅和屏蔽自己的 skill。生产配置和数据在界面中只读，离线和空状态必须明确显示。

前端还应展示 Idea 列表、domainType 路由、Idea revision、source refs、Creative advisory 时间线、epistemic label、风险和 unknown。advisory 必须与最终 human/Foreman/QA decision 分栏显示，不能使用 `accepted` 或 `approved` 之类的最终决策标签伪装建议状态。未注册 domainType、来源冲突、未知效果和模型不可用必须显示为 `needs_clarification`、`blocked`、`unknown` 或 `needs_reconcile`。

项目可以绑定多个 GitHub/GitLab 仓库并通过 OAuth2 或 token 完成验证。仓库创建权限、环境 promotion、Action receipt、专家会议决策和脚本晋升证明都应可导航到对应项目、revision、run 和审计事件。GitHub 创建远端前必须解析当前账号，个人仓库使用 `/user/repos`，组织仓库使用 `/orgs/:owner/repos`。GitLab 个人项目省略 namespace，群组项目必须先解析精确 `full_path` 并提交 `namespace_id`。同步 `/api/v1` 与异步 `/api/async` 必须提供等价权限和错误语义。
Research Professor 的研究 HTTP 入口必须覆盖完整的 host-owned 研究能力。除 `POST /research/tasks/:taskId/search` 外，还提供 `POST /research/tasks/:taskId/fetch`，由 `ForemanResearchGateway` 执行 `research.fetch`，将最终 URL、状态、内容类型、摘要和 source digest 保存为 task-owned `unverified` source，并保存 durable fetch receipt。报告证据校验完成后才可将 source 标记为 verified。fetch 的 URL、方法、headers、body 和 maxBytes 受 gateway 的公开 HTTPS、SSRF、重定向、超时和请求方法策略约束，缺少 gateway、URL 或不完整的 evidence（finalUrl、2xx status、digest）时必须返回明确错误，不得写入 source 或 receipt。Professor principal 只能列出、读取和操作分配给自身 `researchProfessorId` 的 task，Foreman/Admin 可治理全部 task。浏览器链路提供 `POST /research/tasks/:taskId/browser/open|observe|step|close` 和 `GET /research/tasks/:taskId/browser`，fetch 回执提供 `GET /research/tasks/:taskId/fetch-receipts`，每个操作保存 gateway result、request digest、result digest 和 task/session 归属。Research Professor 不直接持有浏览器进程，浏览器 session 只能由同一 task 创建和使用。同步与异步入口必须保持上述路由、权限、错误码、来源和回执语义一致。

### 统一评论、评审、返工和人工接管

Epic、Feature、User Story、Task、Sub-task、PR、Research report、Factory candidate、Skill、设计文档、QA acceptance 和 production release candidate 都通过同一套 `comments`、`review_cycles`、`review_records`、`rework_tasks`、`human_review_blockers` 和 `review_receipts` 合同。已有 QA question、expert meeting message、work-item event、research receipt、factory receipt、release approval 和 audit event 继续保留原始记录，同时通过稳定 ID 建立统一投影，不能把兼容投影误称为原始评论。

评论是追加式版本链。每条评论保存 `commentId`、subjectType、subjectId、projectId、authorPrincipalId、authorKind、reviewCycleId、subjectRevision、parentCommentId、body、bodyDigest、revision、status、createdAt 和 updatedAt。回复使用 `parentCommentId`，编辑生成新的 comment revision，保留上一版本和 `previousCommentId`，不能覆盖历史正文。评论创建、回复、编辑、状态变更和引用都写入 audit event、durable receipt 和可导航的 work-item/review event link。

评审周期绑定 subject revision、publisher Principal、publisher fork、原始 run snapshot、reviewer fork 和 criteria digest。评审记录绑定 reviewer Principal、reviewer fork digest、work-item revision、previous review、attempt、decision、recommendation comment IDs 和 review receipt。一个 review cycle 中相同 subject revision、reviewer fork digest 和 criteria digest 只能有一份评审结果，重复 requestId 或重复唯一键必须返回已有 record 和 receipt。对象产生新 revision 之前不得开启新的 review cycle，旧 review 不能覆盖新 revision。

评审决策集合固定为 `submitted`、`in_review`、`accepted`、`changes_requested`、`rejected`、`needs_clarification`、`blocked`、`human_review_required`、`stale`、`needs_reconcile`、`qa_review_requested`、`qa_review_completed`、`human_locked`、`human_approval_pending`、`human_approved`、`human_rejected`、`expert_review_requested`、`expert_review_completed`、`expert_modify_requested`、`expert_modify_completed`、`rework_requested`、`rework_assigned` 和 `revised`。`changes_requested` 或 `rejected` 必须至少引用一条结构化 recommendation comment，系统创建 rework task，指向原始 publisher Principal、publisher fork、run snapshot、review record、建议评论和被打回的 subject revision。原始 Agent 只能通过生成新的 subject revision 完成返工，新 revision 自动进入新的 review cycle，并且下一轮必须可读取完整历史评论与评审记录。

只有有效的 `changes_requested` 或 `rejected` 计入失败次数。provider unavailable、timeout、unknown effect、stale revision、system failure、缺少外部凭据和等待人工动作不得增加 attempt。同一 review cycle 达到三次有效失败后，停止自动修改、自动重试和同一 Agent 的自动 claim，创建 `human_review_required` blocker，将历史 review、comment、revision、fork、receipt 和失败原因交给 Foreman，并生成面向用户的可操作人工评审事项。人工评论、批准、修改、override 和评审都必须保存 `Principal` 的 principalId、principalKind、audit event 和 receipt。用户或 Foreman 可以添加建议、直接修改对象、指定新 Agent、组织专家会议或重新开启新的 review cycle，人工修改必须产生新 revision。

专家组修改不覆盖原对象。专家组必须冻结参与者 fork，读取全部历史评论和评审，生成 patch 或 artifact，创建新的 subject revision，写入专家组修改评论，并绑定 expert meeting decision receipt。修改记录至少包含 meetingId、participant fork digests、decision receipt、changedBy Principal、changedBy Professor、source revision、target revision、patch digest 和 artifact digest，完成后重新进入 `submitted` review cycle。

同步 `/api/v1` 与异步 `/api/async` 必须提供等价的评论创建、回复、编辑 revision、subject 评论分页、review cycle 创建、评审提交、修改建议、history、rework task、resubmit、attempt、human blocker、Foreman takeover、专家组修改和 review receipt 查询接口。Human Lock 的 `rework_requested`、`qa_review_requested`、`expert_review_requested` 和 `expert_modify_requested` 还必须创建唯一、可归档、可领取的 `human_lock_action_requests` durable command，绑定锁、subject revision、review cycle、请求 Principal、目标 Professor 或专家组和 decision receipt。重复动作返回已有 action request，不能重复派发。所有写入都需要 Principal scope、project scope、expected revision、reviewer fork、criteria digest、generation 或 lease、requestId 幂等键、durable receipt 和 audit event。前端对象详情页和 DevelopmentPage 必须展示评论时间线、回复关系、作者 Principal、review cycle、attempt、每轮决策、建议、rework task、当前 Agent、subject revision、fork/criteria digest、review receipt、标准状态标签和三次失败后的人工接管面板。Human Lock 还必须显示锁来源、锁定 Principal、原因、advisory review 与最终 human decision 的区别，且最终批准、拒绝和解除按钮只由 host 投影为 human 的 Principal 显示。

## 7. 验收测试

Creative Vision 的默认 Professor seed、静态 prompt、work-item/subscription domainType routing、Idea store/HTTP、Idea domainType host classification、human-gated materialization、Idea-bound advisory、`idea` unified review subject、sync/async projection 和 archive/restore 已接入。Advisory 结果固定为 advisory-only，并保留 idea revision/digest、原始正文、consultation delegation/reply 和 receipt。Host 现在拒绝空字符串、非对象/非文本 epistemic 项、超长项、含 secret 的嵌套值以及没有 digest/url/ref/sourceId 的不可导航 source 对象。仍需 QA/Human Lock 专项回放以及真实模型质量、事实性、多语言和 provider 稳定性验收。不能把离线模型替身报告为真实 Creative Vision 能力。

- 验收：`backend/tests/performance-review.test.ts#budget boundaries are inclusive and missing or invalid metrics cannot create a pass`
- 验收：`backend/tests/performance-harness.test.ts#ACP grants a literal bound Perf operation once without exposing other commands`
- 运行 `backend/tests/performance-http.test.ts` 校验两种入口的同一权限与错误合同，运行 `frontend/tests/development-performance.test.tsx` 分别检查项目隔离、趋势分组和 Chrome 交互。

- 验收：`backend/tests/performance-benchmark.test.ts#case 5 detects a real quadratic PR regression despite exact functional equivalence`
- 验收：`backend/tests/performance-benchmark.test.ts#case 6 retains the incumbent when a faster kernel introduces expensive end-to-end serialization`

- 验收：`backend/tests/delegation-failures.test.ts#disk restart preserves three explicit upstream replies and paginated Markdown bytes`
- 验收：`backend/tests/delegation-failures.test.ts#async delegation writes roll back every child row and converge on one concurrent request`

- 验收：`backend/tests/professor-delegation-mailbox.test.ts#Professor CLI Harness reads Research lineage, unabridged reply, context and evidence, then asks a direct followup`
- 验收：`backend/tests/professor-delegation-mailbox.test.ts#A thousand unrelated DAG entries do not grow Professor CLI prompts or launch history readers`
- 验收：`backend/tests/delegation-query.test.ts#delegation keyset pages traverse 1,005 equal timestamps exactly once and keep bodies out of indexes`
- 验收：`backend/tests/delegation-archive.test.ts#sync delegation archive preserves exact replies, lineage and scoped rebinds without replay`
- 验收：`backend/tests/delegation-archive.test.ts#async delegation archive preserves exact replies, lineage and scoped rebinds without replay`
- 验收：`backend/tests/foreman-delegations.test.ts#Foreman delegation discovery follows claim, plan and consultation fences and never traces a raw result`
- 验收：`backend/tests/qa-professor-http.test.ts#an explicit upstream reply supersession invalidates QA before publication without affecting an unrelated run`
- 验收：`backend/tests/git-provider-adapter.test.ts#Git provider POST with a truncated response or upstream error has unknown effect`

- 验收：`backend/tests/professor-domain.test.ts#creates immutable run snapshots and detects drift`
- 验收：`backend/tests/professor-domain.test.ts#keeps Professor production writes structurally forbidden`
- 验收：`backend/tests/professor-auth.test.ts#narrows Professor grants to the principal scope`
- 验收：`backend/tests/professor-auth-routes.test.ts#sync routes enforce Professor production write denial while preserving scoped reads and Foreman/Admin writes`
- 验收：`backend/tests/professor-auth-routes.test.ts#async routes enforce Professor production write denial while preserving project reads and Foreman/Admin writes`
- 验收：`backend/tests/professor-skills.test.ts#Professor skill versions are immutable and digest-bound`
- 验收：`backend/tests/professor-skills.test.ts#Professor can hide and restore only its own binding`
- 验收：`backend/tests/professor-skills.test.ts#pstack importer records provenance, excludes node_modules and marks external dependencies`
- 验收：`backend/tests/development-work-items.test.ts#work item hierarchy accepts Epic to Sub-task and rejects wrong parents, missing parents, and cycles`
- 验收：`backend/tests/development-work-items.test.ts#new Professor work is suspend and suspend to todo requires review or manual override`
- 验收：`backend/tests/development-work-items.test.ts#subscriptions match project, type, status, all labels, repositories, and event`
- 验收：`backend/tests/development-domain-routing.test.ts#domain routing allows business, product and creative only through matching creative vision subscription`
- 验收：`backend/tests/development-domain-routing.test.ts#technical work never auto claims and mixed work is business-only`
- 验收：`backend/tests/idea-http.test.ts#idea archive remaps project and redacts source secrets while retaining revisions`
- 验收：`backend/tests/creative-vision-idea.acceptance.test.ts#creative domain routing distinguishes technical, mixed and unknown work`
- 验收：`backend/tests/creative-vision-idea.acceptance.test.ts#Human Lock is a human Principal boundary for a Creative Vision story`
- 验收：`backend/tests/prompt-catalog.test.ts#Creative Vision prompt keeps identity and write boundaries`
- 验收：`backend/tests/professor-defaults.test.ts#loads all default Professor prompt bodies from the static prompt catalog`
- 验收：`backend/tests/development-environments-actions.test.ts#project environments use default tags and allow an optional test environment`
- 验收：`backend/tests/development-environments-actions.test.ts#MAO Action definitions require typed argv and reject shell execution`
- 验收：`backend/tests/development-environments-actions.test.ts#production Action permissions require Foreman approval and bound Operator`
- 验收：`backend/tests/project-repositories.test.ts#GitHub OAuth PKCE state, cookie and expiry are validated`
- 验收：`backend/tests/project-repositories.test.ts#repository creation is private by default and rejects malformed visibility`
- 验收：`backend/tests/project-repositories.test.ts#external Git access requires a matching Foreman grant and action`
- 验收：`backend/tests/git-provider-adapter.test.ts#Git provider adapter reconciles a lost create response with a read and never posts again`
- 验收：`backend/tests/git-provider-adapter.test.ts#Git provider adapter classifies transport loss as uncertain for durable reconcile`
- 验收：`backend/tests/expert-meetings.test.ts#freeze the proposer state and expose a stable digest`
- 验收：`backend/tests/expert-meetings.test.ts#keeps participant forks immutable and records each message against its fork`
- 验收：`backend/tests/expert-meetings.test.ts#only an approved meeting can authorize the work-item transition`
- 验收：`backend/tests/operator-promotion-gate.test.ts#perception revisions and script bindings reject structure drift`
- 验收：`backend/tests/operator-promotion-gate.test.ts#script promotion requires author-bound coverage, immutable bundle, MCU binding, output proof and trial receipt`
- 验收：`backend/tests/professor-defaults.test.ts#QA/Verification Professor is grouped and receives QA work subscriptions`
- 验收：`backend/tests/qa-professor.test.ts#blocking questions require the target fork and prevent acceptance until answered`
- 验收：`backend/tests/qa-professor-http.test.ts#persists publisher/reviewer forks, blocks wrong answers, and returns an acceptance receipt`
- 验收：`backend/tests/research-professor.test.ts#requires evidence and freezes source/report/receipt digests`
- 验收：`backend/tests/research-professor.test.ts#browser actions are exposed to Research Professor with task-owned session fencing`
- 验收：`backend/tests/research-professor.test.ts#fetch action delegates to the host research gateway and persists source evidence and a fetch receipt`
- 验收：`backend/tests/research-professor.test.ts#Research Professor can only list and operate tasks assigned to its identity`
- 验收：`backend/tests/research-professor.test.ts#fetch rejects incomplete gateway evidence without persisting source or receipt`
- 验收：`backend/tests/factory-systems-professor.test.ts#creates an isolated development sandbox and fences production writes`
- 验收：`backend/tests/factory-systems-professor-store.test.ts#sync Professor repository persists Factory Systems sandbox, topology, experiments, candidates and receipts`
- 验收：`backend/tests/factory-release-pipeline.test.ts#candidate requires QA evidence and Foreman approval before publication`
- 验收：`backend/tests/factory-release-pipeline.test.ts#publication unknown requires reconciliation and cannot be retried blindly`
- 验收：`backend/tests/foreman-delegation-policy.test.ts#heavy Foreman work defaults to ordered delegation while light and explicit direct work remain direct`
- 验收：`backend/tests/foreman-injection-and-factory.test.ts#Foreman CLI catalogue stays compact while exposing research and factory operations`
- 验收：`backend/tests/professor-development-archive-professor.test.ts#Professor archive captures and restores Research, Factory and release rows with project remapping`
- 验收：`backend/tests/unified-review.test.ts#comments are append-only revisions with reply parent and durable storage`
- 验收：`backend/tests/unified-review.test.ts#review cycles bind revision and duplicate identity key is stable`
- 验收：`backend/tests/unified-review.test.ts#three valid failures create rework and human review blocker while operational errors do not count`
- 验收：`backend/tests/unified-review.test.ts#rejected review requires recommendation and stale revisions cannot be reused`
- 验收：`backend/tests/unified-review-rework.test.ts#operational review failures do not consume the failure budget`
- 验收：`backend/tests/expert-review-integration.test.ts#creates a new subject revision, structured comment, and next review cycle from approved meeting`
- 验收：`backend/tests/unified-review-http.test.ts#creates replies and edits as immutable comment revisions`
- 验收：`backend/tests/unified-review-http.test.ts#creates review cycle, deduplicates review, creates rework and human blocker after three valid failures`
- 验收：`backend/tests/professor-review-archive.test.ts#Professor review archive preserves comments, history, rework, blockers and receipts across project remap`

### 7.1 SSH Core、CLI 与 SSH Machine

外部服务器通过两个入口进入同一条受控链路。用户、Foreman 或开发流程可以使用结构化 SSH CLI。重复维护由 Operator script 调用 SSH Machine。两者都复用 SSH Core、ProjectTransferService、权限、lease、generation、receipt 和 reconcile。

SSH Core 复用现有 native-free TypeScript SSH session。它提供 connect、pinned host-key verification、Vault credential reference、typed exec、upload、download、cancel 和 close。typed exec 只接受受控 executable、argv 和 effect，不接受任意 shell 字符串。连接请求绑定 requestId、leaseToken、generation、超时和输出上限。连接中断、超时或关闭后的写操作进入 unknown effect，必须通过远程状态查询或 receipt reconcile 继续确认。

SSH Machine 的 transport kind 固定为 ssh。每台服务器默认对应独立 Machine，保存 project、server、host、port、user、Vault reference、host-key pin、transport revision、skill-pack revision、capability profile、status 和 revision。私钥、密码、SSH Agent 路径和登录材料永远只保存 Vault reference。Machine 独立维护 lease、generation、host key、credential、receipt、failure 和 reconcile 状态。Operator 只看到 machineId、skill operation 和结构化结果，不接触 SSH 地址或登录材料。

SSH skill operation 必须声明不可变 skill version、输入/输出 schema、effect、支持平台、超时、所需 capability、失败映射、写入权限和幂等查询能力。调用执行前检查 Machine 项目归属、server identity、host key、skill version、script revision、Operator claim、lease、generation、schema 和 action grant。禁止任意 shell、任意路径、环境变量注入、端口转发和 Agent forwarding。安全检查默认只读，修复操作需要额外 action grant。

ProjectTransferService 是 CLI 和 SSH Machine 共用的上传服务。project.upload 先创建 immutable archive/CAS bundle，计算 source、archive 和 manifest digest，再上传到远程暂存目录。服务校验大小、digest 和 manifest，最后通过原子 rename 发布到最终目录。上传 receipt 记录 transfer、project、machine、server、source revision、remote path、requestId、host key、connection generation、lease、status 和 reconcile receipt。中断不会被 HTTP 成功或 channel close 解释为完成。unknown 状态只能通过远程 digest 查询、receipt reconcile 或人工接管恢复。

同步 `/api/v1` 和异步 `/api/async` 的 SSH 路由语义一致。接口覆盖 server registration/list/status/inspect/health、SSH Machine CRUD、skill binding、machine call、project upload、transfer status、receipt 和 reconcile。所有写入都需要 Principal scope、project scope、requestId、revision、lease 或 generation、durable receipt 和 audit event。归档只保留 Vault reference 和可重绑元数据，禁止保存 secret、token、cookie 或私钥。真实 SSH 服务器验收独立于离线 fixture，未运行时不得宣称真实服务器闭环。

### SSH 验收测试

- 验收：`backend/tests/ssh-core.test.ts#connects through the native-free session factory and enforces host pin`
- 验收：`backend/tests/ssh-core.test.ts#rejects arbitrary shell syntax and non-vault credentials`
- 验收：`backend/tests/ssh-core.test.ts#uploads through a temporary path and applies lease fencing`
- 验收：`backend/tests/ssh-machine.test.ts#SSH server and machine retain pinned host and Vault references`
- 验收：`backend/tests/ssh-machine.test.ts#SSH skill calls reject arbitrary shell and missing fencing`
- 验收：`backend/tests/ssh-machine.test.ts#ProjectTransferService stages, verifies, and atomically renames a bundle`
- 验收：`backend/tests/ssh-machine.test.ts#interrupted transfer remains unknown until reconcile`
真实 WSL OpenSSH/SSHD 和 Windows named-pipe agent 已通过独立验收。跨主机 ProjectTransfer、真实凭据撤销和在线生产服务器回放仍需显式外部环境与 Vault credential fixture，未配置时只能报告 fixture 证据。

## 8. 错误示范与正确示范

错误做法是把 Professor 领域模块测试通过当成完整闭环，或让 Professor 直接写生产配置。正确做法是以持久化回执、权限拒绝、Action receipt、Operator 绑定和生产对账证明闭环。

## 9. 风险与注意事项



持久化接入必须为同步和异步数据库提供 additive migration、索引、revision fencing、幂等键、事件审计和重启恢复。Professor/development 归档已经接入同步、异步业务系统导出和导入，并覆盖 Professor、skill、work item、repository、environment、MAO Action、meeting 和 fork 表。归档使用固定 schema 与 canonical digest，递归清理 secret、token、password、private key、authorization、cookie、credential 和 Vault/secret 引用，只保留 `requiredCredentialRebinds`。恢复只插入元数据、重写 project ID、验证 digest，不重放 run，且返回凭据重新绑定清单。平台备份通过业务系统导出自动携带这部分归档。备份不得包含 Git secret，只保留仓库 binding、环境、Action、skill metadata、work item lineage、专家 fork digest、promotion proof 和 receipt。恢复后必须重新绑定 Git credentials 与外部 provider。

归档恢复生成的 `professor_archive_rebind_tasks` 通过项目开发 API 投影到 DevelopmentPage。用户只能提交已经保存的 `vault://` reference，不能提交原始 secret。任务状态使用 revision fencing，完成、失败、取消和重试都保留 durable row 与审计事件。该入口只完成外部凭据重新绑定元数据，真实 provider、Vault 和跨服务恢复仍需外部验收。

领域测试通过只代表合同有效，不能证明 HTTP、数据库、worker、真实 Git provider、CrossDesk、浏览器或生产发布已经闭环。完成声明必须同时有同步/异步端到端测试、前端 served dist 验证、`bun run docs:check` 和 `bun run verify:bun` 结果。

实现顺序固定为：同步/异步持久化和事件；Professor principal 与双 HTTP 入口；常驻 runtime 和 durable receipts；skill registry 与 pstack；工作项订阅和 claims；Git OAuth/token 与多仓库；环境和 MAO Action worker；专家会议；MCU/script 晋升接入 Operator；前端开发页面；导出恢复和完整验收。

上述顺序是历史实施顺序。当前代码已经接入对应的数据库、运行时、worker、双 HTTP 入口、前端投影和归档恢复路径。`closed-code` 仅描述已运行的本地验收。授权测试窗口、WSL OpenSSH、Windows named pipe、Git 协议和注入发布端点的证据分别见实现计划。托管服务与真实生产状态需单独验证。Professor 的高权限必须保持默认可用，同时继续禁止生产写入。Operator 的正常重复业务必须维持 script-primary，Agent 只能在幕后维护和接管异常。







完整缺口、数据合同、唯一晋升门和分阶段实施计划见[Professor 实现计划](professor-development-implementation-plan.md)。
