# Professor、项目研发编排与 Operator 脚本化链路设计

## 文档状态

这是一份设计记录。它汇总本次讨论中已经确认的目标、边界和决策，也记录当前实现基线与尚未实现的部分。

文中的状态含义如下。

| 状态 | 含义 |
| --- | --- |
| 已实现 | 当前代码或已推送的提交已经提供了相应能力 |
| 已决定 | 讨论已经确定，后续实现必须遵守 |
| 参考能力 | 外部项目提供了可借鉴的方法，但不代表 MAO 已有该能力 |
| 待实现 | 设计已经确定，当前仓库还没有完整实现 |
| 已知边界 | 已经知道证明、权限或运行时还不能覆盖的范围 |

本设计不把方案写成现成功能。涉及 Professor、项目看板、Git OAuth、MAO Action、项目环境和持久订阅的内容，除非明确标为已实现，都属于待实现设计。

## 1. 设计目标

MAO 需要形成一套统一的 Agent、Machine 和项目研发哲学。Machine 可以是 CrossDesk 桌面应用，也可以是网页 SaaS、开源项目、CLI、API、代码仓库或其他可执行服务。

系统要同时解决两类工作。

1. Foreman 处理一次性的、需要判断的操作。
2. Operator 处理重复性的、应当逐渐流程化的业务。

重复业务不能每次都重新调用 LLM。Operator 应当逐步退化成脚本的维护者，脚本直接接收正常业务输入并产生正常业务输出，Agent 只在后台生成、修复、升级和兼容维护脚本。

项目研发还需要一类常驻的 Professor。Professor 负责研究、架构、开发、验证、文档、技能积累和平台自身造血，并通过项目看板、代码仓库、环境和 MAO Action 形成完整的研发闭环。

## 2. 统一 Machine 控制哲学

### 2.1 Foreman 的一次性控制

Foreman 可以通过 CrossDesk MCP 或其他 Machine MCP 直接控制应用。

这种路径适用于一次性操作，例如用户临时要求打开页面、检查状态、完成一次设置或处理没有重复价值的特殊任务。Foreman 可以保留 Agent 的实时判断。

一次性路径不要求先生成生产脚本，但仍要遵守 Machine 的授权、运行回执和人工阻塞边界。

### 2.2 Operator 的唯一生产晋升链路

Operator 的重复任务必须沿着唯一晋升链路进入生产。

```text
首次运行由 Agent 观察和设计
→ Agent 生成脚本和感知映射
→ 试运行和业务验收
→ 异常覆盖与验证证明
→ managed script 晋升
→ 后续由 script 直接控制 Machine
→ Agent 在幕后维护脚本
```

Operator 不得为同一个已经晋升的重复任务重新开一个普通 LLM 处理路径。脚本已经存在时，正常输入和正常输出都由脚本处理。

Agent 仍然存在于 Operator 后台。它负责以下工作。

- 生成初始脚本
- 修复脚本
- 升级脚本
- 维护脚本与 Machine 版本的兼容性
- 维护感知结构和脚本绑定
- 处理脚本异常
- 维护脚本依赖的 skills
- 在脚本无法安全继续时，把责任交回 Foreman

这保持了 `operator_mode=script` 的 script-primary 形态，同时保留幕后 Agent 维护能力。

### 2.3 脚本化不是自然发生的默认事实

视觉控制转为结构化感知和脚本控制是一条需要显式建设的路径。它不会因为重复执行而自动可靠地发生。

需要分别建立以下对象和证据。

- 稳定的 MCU 感知结构
- 结构元素的名称、用途、边界和关系
- 感知结构的版本和代次
- 标注、校正和误检处理记录
- 脚本依赖的结构字段
- 脚本支持的 Machine 能力
- 试运行结果和业务验收结果
- 晋升审批和不可变脚本版本
- 每次执行的输入、输出和回执
- 结构漂移、未知效果和资源阻塞的责任路径

只有在这些证据齐全后，控制面才可以从视觉主导逐步转为 MCU 结构主导。

### 2.4 MCU 感知的转化路径

```text
视觉观察
→ MCU 结构化感知
→ 感知结构和状态标签
→ 脚本依据结构控制 Machine
→ Agent 维护脚本和感知映射
```

脚本必须声明它依赖的感知结构修订。感知结构改变时，脚本不能继续使用旧假设，除非兼容性验证和回执证明它仍然安全。

## 3. 人工阻塞和资源不足

所有 Machine 使用统一的人类阻塞哲学。它不只适用于 CrossDesk。

```text
Machine 产生 resource_required
→ Foreman 接收阻塞
→ Foreman 向用户传递具体原因
→ 用户切换到浏览器或 CrossDesk
→ 用户扫码、登录、付款、完成验证码或授权
→ 记录 human action receipt
→ reconcile
→ script resume
```

例如，付费视频网页余额不足时，网页或 Machine 产生 `resource_required`。Foreman 将付款和恢复地址传递给用户。用户切换浏览器扫码充值。MAO 记录人工操作回执，确认资源状态发生变化后恢复脚本。

同一机制也适用于登录、账户绑定、验证码、授权、订阅、配额不足和外部人工确认。

人工操作不能被伪造为脚本已经完成。脚本必须等待回执和对账结果。

## 4. Agent 角色模型

### 4.1 Foreman

Foreman 负责面向用户的业务治理和高风险控制。

- 接收用户输入
- 解释业务阻塞
- 执行一次性 Machine 操作
- 处理人工阻塞
- 授予或撤销特殊权限
- 许可访问新的外部 Git 仓库
- 审批生产发布和高风险变更
- 处理生产配置和生产数据变更
- 管理 Professor 生命周期和范围
- 处理权限争议和需要用户选择的事项

### 4.2 Professor

Professor 是除 Foreman 和 Operator 之外的第三类 Agent。它是常驻的领域 Agent，目标是让 MAO 和项目具备持续研究、开发、验证和自我造血能力。

Professor 可以承担以下角色。

- developer
- researcher
- architect
- frontend specialist
- backend specialist
- data and storage specialist
- security specialist
- verification specialist
- release specialist
- documentation specialist
- technical debt specialist
- 其他由用户或 Foreman 配置的领域角色

Professor 的主要职责如下。

- 持续研究和技术选型
- 维护架构和设计文档
- 维护代码、提交代码和推送代码
- 拆分和推进 Epic、Feature、User Story、Task、Sub-task
- 生成研究文档、验收文档和任务文档
- 维护开发环境和测试环境
- 读取生产状态并诊断问题
- 把生产反馈沉淀为研究、任务、代码、验证和 skill
- 维护自己的长期 skills
- 参与或召集专家会议
- 直接和其他 Professor 通信
- 自主调整 effort
- 自主启用更深的思考和 subagent

Professor 可以使用纯 harness 和 MAO 内置工具保持自主性。Professor 既可以是 developer，也可以是 researcher。两者不需要拆成不同的 Agent 基类。

### 4.3 Operator

Operator 负责生产单元的稳定执行。它的重复业务形态必须是 script-primary。

Operator 的正常业务输入和输出由脚本完成。Agent 不再位于正常业务的输入输出路径上，只位于脚本维护、异常处理和晋升路径上。

## 5. Professor 权限和边界

### 5.1 默认权限

Professor 默认拥有较高的常驻权限，不需要在每次初始化时先向 Foreman 请求一遍基础权限。这样可以避免常驻研发工作被重复授权流程消耗。

这套默认权限是由 Foreman 治理的常驻权限模板。它可以包含 Foreman 能力中的一部分，但不等于把 Foreman 的全部用户治理和生产控制权转移给 Professor。

默认允许 Professor 执行以下操作。

- 读取大部分 MAO 平台数据
- 读取生产单元和生产运行数据
- 读取项目、日志、产物、历史记录和配置状态
- 读取 MAO 能访问的代码仓库
- 修改项目代码
- 提交代码
- 推送已经绑定并授权的代码仓库
- 创建和维护项目文档、研究材料、任务和 skills
- 读取多个项目的代码和技术资料
- 直接与其他 Professor 通信
- 临时召集 Professor 专家会议
- 自主调整 effort
- 自主启用更深推理
- 自主使用 subagent

### 5.2 明确限制

Professor 不允许直接执行以下操作。

- 修改生产配置
- 修改生产数据
- 绕过 MAO 发布链修改生产
- 访问未获得授权的新外部 Git 仓库
- 直接把未经验证的内容发布到生产

Professor 可以读取生产配置和生产数据，用于研究、诊断和生成变更方案。生产修改必须经过以下路径。

```text
Professor 生成代码或发布候选
→ MAO Action 验证
→ Foreman 治理或审批
→ Operator 执行生产变更
```

### 5.3 effort 和 subagent

Professor 可以修改自己的 effort。用户明确决定不为 Professor 设定额外的 effort 上限，也允许 Professor 自主开启更深思考和 subagent 能力。

pstack 的默认模型预算和 `xhigh` 上限只作为配置结构参考，不作为 MAO Professor 的权限限制。

### 5.4 Professor 的直接通信

Professor 可以直接和其他 Professor 联络，不需要每次经过 Foreman 中介。

直接通信必须仍然记录以下信息。

- Professor 身份
- 发送者和接收者
- 任务上下文
- 权限快照
- 对话记录
- 决策记录
- 任务转移记录
- 结果和产物
- 产物来源关系

Foreman 只在高风险外部访问、生产发布、人工阻塞、权限争议、用户选择、新外部 Git 仓库和生产变更时介入。

## 6. Professor 的组织模型

Professor 不按每个项目默认复制一整套。默认采用平台级和组织级共享的 Professor 体系。

```text
平台级 Professor
├── 架构组
├── 研究组
├── 前端组
├── 后端组
├── 数据与存储组
├── 测试与质量组
├── 形式化验证组
├── 安全组
├── DevOps 与发布组
├── 文档组
└── 技术债务组
```

系统同时支持以下范围。

- 平台级 Professor
- 组织级 Professor
- Professor 组
- 项目订阅
- 项目专属 Professor
- 任务临时 fork Professor
- 临时专家会议

用户已经决定，默认不为每个项目创建独立的一整套 Professor，但允许创建只属于一个项目的 Professor。

Professor 组和 Professor 个体都可以单独启用或关闭。用户可以自定义组和个体配置，系统提供上述角色作为默认值。

## 7. Prompt 配置层级

Professor 的提示词采用分层合并结构。

```text
所有 Professor 通用准则
→ Professor 组准则
→ 单个 Professor 准则
→ 项目准则
→ 仓库准则
→ 工作项准则
→ 当前任务上下文
```

可配置内容包括以下方面。

- 前端设计和实现准则
- 后端实现准则
- 研究组准则
- 架构组准则
- 安全组准则
- 测试组准则
- 所有 Professor 的通用准则
- 项目特定技术约束
- 仓库特定编码约束
- 当前工作项的验收约束

用户和 Foreman 都可以配置这些提示词。配置必须保留来源、版本、作用域和生效时间，方便专家会议还原当时状态。

## 8. Professor Skills

### 8.1 Skill 来源

Professor 需要拥有自己的长期 skills 库。Skill 可以来自以下来源。

- 网上现成的 skill
- pstack 中导入的 skill
- 其他 Professor 共享的 skill
- Professor 自己总结的 skill
- 专家会议产生的 skill
- 项目开发过程中提炼的 skill
- 研究和验证过程中沉淀的 skill

网上导入的 skill 必须记录原始引用、版本、摘要、内容 digest 和导入时间。外部内容不能因为导入就获得 MAO 权限。

### 8.2 Skill 生命周期

```text
发现
→ 导入或总结
→ 试用
→ 评价
→ 激活
→ 迭代
→ 屏蔽或退役
→ 回收站
→ 恢复
```

Skill 记录至少包含以下字段。

- skill 身份
- 名称和版本
- 来源类型
- 原始引用
- 内容 digest
- 适用领域
- 适用项目
- 依赖的其他 skills
- 使用记录
- 成功和失败证据
- 创建者 Professor
- 当前绑定者
- 当前状态
- 平台级、组级、项目级或个人级作用域
- 创建和更新时间

### 8.3 屏蔽、删除和恢复

Professor 可以屏蔽自己的 skill。屏蔽只影响当前 Professor，不改变共享 skill 的源，也不影响其他 Professor。

Professor 可以把自己创建的 skill 放入回收站，并可以从回收站恢复。删除默认是软删除，历史、版本和依赖关系必须保留。

Professor 不能通过个人操作删除平台级或组级共享 skill。共享 skill 的源删除需要更高的治理权限。

已经开始运行的任务必须绑定固定的 skill 版本。后续屏蔽、删除或恢复不能改变已经开始的任务。

## 9. Professor 专家会议

Professor 可以临时组成专家会议，不需要 Foreman 作为中介。

会议可以包含以下角色。

- 提出问题的 Professor
- 架构 Professor
- 研究 Professor
- Developer Professor
- 前端或后端 Professor
- 测试 Professor
- 安全 Professor
- 形式化验证 Professor
- 发布 Professor

### 9.1 提出者状态 fork

审核某个 Professor 提出的内容时，专家组必须带入提出者在提出当时的状态 fork。会议不能只复制提出者当时的文本。

状态 fork 必须冻结以下内容。

- Professor 身份
- 当前任务
- 当前 prompt 配置
- 当前 skills 版本
- 当前屏蔽列表
- 当前记忆摘要
- 当前研究上下文
- 当前代码仓库快照
- 当前工作项上下文
- 当前 effort
- 当前权限快照
- 当前待处理决策
- 当前已生成的中间产物

这个 fork 是不可变的会议输入。Professor 后续的 skill、prompt、权限、effort 或记忆变化不得改变已经开始的会议。

### 9.2 会议记录

会议必须记录以下信息。

- 会议 ID
- 议题
- 提出者
- 提出者状态 fork
- 每个参与者的状态 fork
- 参与者权限
- 会议预算
- 讨论记录
- 证据
- 反对意见
- 决议
- 产物
- 产物来源关系
- 是否通过
- 谁可以把 `suspend` 改成 `todo`

## 10. 项目开发看板

前端编排下面新增一个开发页面。页面参考 Jira，但项目、Professor、MAO Action 和环境状态使用 MAO 自己的数据模型。

页面需要展示以下内容。

- 项目基本信息
- 项目阶段
- 绑定的多个代码仓库
- 仓库用途
- 仓库 provider
- 默认分支
- 当前分支
- 环境标签映射
- Git 授权状态
- Git 验证状态
- Professor 组和个体订阅
- Professor 当前工作
- 设计文档
- 研究文档
- 代码变更
- Action 执行记录
- 测试结果
- 形式化验证结果
- Commit
- Push
- Review
- Merge
- 发布状态
- 回滚目标
- 工作项之间的派生关系

### 10.1 工作项层级

用户可以使用以下固定层级。

```text
Epic
└── Feature
    └── User Story
        └── Task
            └── Sub-task
```

每个工作项需要保留父子关系、来源关系、标签、状态、负责人、订阅命中记录、产物关系、代码关系和验收记录。

### 10.2 订阅和状态流转

Professor 可以按以下条件订阅工作项。

- 项目
- 标签
- 工作项类型
- 状态
- 领域
- 仓库
- 优先级
- 上游 Professor 组
- 事件类型

订阅可以挂在 Professor 组，也可以挂在单个 Professor。

默认流程如下。

```text
用户或 Foreman 创建 Epic
→ 用户标记为 todo
→ 对应 Professor 接收
→ Professor 生成架构、研究或拆分文档
→ 生成产物默认标记为 suspend
→ 专家组审核
→ 专家组通过后改为 todo
→ 下一阶段 Professor 接收
→ Developer Professor 领取 Task
→ 修改代码
→ 提交和推送
→ 验证 Professor 审核
→ Foreman 或用户决定发布
```

关键规则如下。

- Professor 生成的下一阶段产物默认是 `suspend`
- Professor 不能因为自己生成产物就自动把它变成 `todo`
- `suspend → todo` 需要专家组审核
- 专家组审核必须带上提出者的当时状态 fork
- 用户可以手动把状态改成 `todo`
- 用户手动状态修改可以绕过正常 Professor 订阅流程
- 用户手动修改仍然必须保留审计记录
- 专家组和用户都可以决定下一阶段是否开启

## 11. Git 仓库和授权

一个项目可以绑定多个代码仓库。每个仓库都要在项目开发页面显示配置和授权状态。

每个仓库至少记录以下内容。

- provider
- URL
- owner 或 namespace
- 默认分支
- 当前分支
- 仓库用途
- 环境映射
- Git 授权状态
- 最近验证时间
- 最近验证结果
- 是否项目主仓库
- 是否允许 Professor 写入
- 是否允许创建仓库
- 是否 private
- 关联 Professor

认证规则如下。

- GitHub 默认使用 OAuth2
- 现有 token 登录方式继续保留
- OAuth2 和 token 都必须经过连接验证
- 新创建的仓库默认是 private
- 创建仓库需要对应 provider 授权
- Professor 可以使用已经绑定并授权的仓库
- Professor 通过 Git 访问新的外部库时必须经过 Foreman 许可
- 跨组织、跨项目或新的外部仓库访问也需要明确授权

之前设置页面中的 Git 配置也应迁移到同一套身份模型。默认使用 OAuth2，token 作为可选登录方式，保存后必须执行验证。

## 12. 项目环境和 MAO Action

### 12.1 环境

从零开始的项目可以声明以下环境。

```text
development
test
production
```

测试环境可以不存在。是否需要测试环境取决于项目的设计结构和 Action。

每个环境至少记录以下内容。

- 绑定仓库
- 绑定 revision
- 环境标签
- 依赖版本
- 构建方式
- 测试方式
- 数据和配置引用
- MAO Action
- 当前状态
- 最近执行回执
- 当前制品
- 回滚目标

### 12.2 Git tag 映射

默认标签为以下三项。

```text
development → mao/dev
test        → mao/test
production  → mao/prod
```

用户可以自定义标签。例如，项目可以配置为以下映射。

```text
development → develop
test        → staging
production  → release
```

项目绑定的是逻辑环境，不能把 `mao/dev`、`mao/test` 和 `mao/prod` 写死为唯一字符串。

### 12.3 MAO 内置 Action

项目环境维护不依赖 GitHub Actions 或其他外部 CI Action。MAO 内置轻量级 Action 系统，并在 MAO 内维护执行记录和回执。

MAO Action 可以负责以下工作。

- 安装依赖
- 构建项目
- 运行单元测试
- 运行集成测试
- 运行 UI 验证
- 生成文档
- 运行静态检查
- 运行形式化验证
- 生成制品
- 更新开发环境
- 更新测试环境
- 生成生产发布候选
- 验证回滚
- 记录环境收货回执

每次 Action 必须绑定以下信息。

- 项目
- 环境
- 仓库
- 仓库 revision
- Action revision
- 输入材料
- 输出制品
- 执行 Machine
- 执行权限
- 运行日志
- 结果回执
- 失败原因
- 回滚信息

默认晋升链如下。

```text
代码提交
→ development Action
→ 开发环境验证
→ test tag
→ 测试 Action
→ 测试环境验证
→ production tag
→ Foreman 治理或审批
→ Operator 部署
```

Professor 可以创建和维护 Action 定义，并运行开发和测试 Action。Professor 不能直接执行生产配置或生产数据写入。

## 13. Operator 脚本晋升和异常覆盖

### 13.1 晋升前提

managed script 晋升必须证明所有已定义的异常类别都有对应责任路径。目标是避免系统遇到异常时被错误地当成正常结果，或者被错误地分配给无法处理它的路径。

设计目标比当前有限 coverage proof 更严格。生产晋升必须能够指出每个异常由哪个负责维护该脚本的 Agent 兜底，并证明该 Agent 的处理路径不会把未确认的结果当成成功。没有责任 Agent、没有安全动作或没有可验证证据时，脚本不能晋升。

脚本晋升必须绑定当前 `scriptBoundary.revision`，并提交异常覆盖证明。

必须覆盖以下八类异常。

- `transient`
- `timeout`
- `unknown_effect`
- `delivery_incomplete`
- `machine_failure`
- `application_failure`
- `schema_drift`
- `resource_required`

安全动作按异常类别限制如下。

| 异常类别 | 允许动作 |
| --- | --- |
| `unknown_effect` | `reconcile` 或 `foreman` |
| `resource_required` | `foreman` |
| `machine_failure` | `repair` 或 `foreman` |
| `application_failure` | `repair` 或 `foreman` |
| `schema_drift` | `repair` 或 `foreman` |
| `transient` | `repair`、`reconcile` 或 `foreman` |
| `timeout` | `repair`、`reconcile` 或 `foreman` |
| `delivery_incomplete` | `repair`、`reconcile` 或 `foreman` |

`unknown_effect` 不能直接进入 repair。它必须先 reconcile 或交给 Foreman。`resource_required` 必须交给 Foreman，因为它可能需要用户付款、登录、验证码或授权。

### 13.2 证明内容

当前证明是有限覆盖证明。

- 覆盖完整的八类枚举
- 校验每类异常的动作是否合法
- 校验 proof 绑定的 `scriptBoundary.revision`
- 使用公开可重算的 SHA-256 digest
- 拒绝缺失类别、未知类别、未知动作和伪造 digest

证明不代表以下更强的结论。

- 不证明脚本每一行的语义正确
- 不证明异常分类器不会把错误结果判断为成功
- 不证明输出满足所有业务后置条件
- 不证明 `exceptionCoverage.agent` 字符串对应真实 Agent 身份

当前 `exceptionCoverage.agent` 仍是自由标签。真正满足“由编写该脚本的 Agent 负责兜底”的后续方案，需要引入由 host 注入的 `authorContext` 或签发 token，并在发布时校验它与脚本作者上下文一致。

后续还应把 handler map digest、测试证据 digest、脚本输出后置条件和异常分类器证明纳入晋升门槛。

### 13.3 旧脚本兼容

旧的 inline source 脚本保留历史兼容语义。新的 managed script 使用不可变的 `versionId` 和 `entry`，并由同步和异步 Operator 路径加载同一份 immutable script bundle。

旧脚本只有在进入 managed promotion 并创建对应 `OperatorProgram` 快照后，才能获得完整的隐藏 Agent repair 链路。

## 14. pstack 参考范围

本次只审阅以下本地目录。

```text
D:\Desktop\pstack-reference\pstack
```

该目录的 `plugin.json` 版本是 `0.15.51`。目录中有 22 个 playbook 和 24 个 principle skill。

### 14.1 Professor 任务路由

参考文件如下。

- `pstack/skills/poteto-mode/SKILL.md`
- `pstack/skills/poteto-mode/playbooks/feature.md`
- `pstack/skills/poteto-mode/playbooks/bug-fix.md`
- `pstack/skills/poteto-mode/playbooks/investigation.md`
- `pstack/skills/poteto-mode/playbooks/refactoring.md`
- `pstack/skills/poteto-mode/playbooks/prototype.md`
- `pstack/skills/poteto-mode/playbooks/multi-phase-plan.md`
- `pstack/skills/poteto-mode/playbooks/autonomous-run.md`
- `pstack/skills/poteto-mode/playbooks/session-pickup.md`
- `pstack/skills/poteto-mode/playbooks/pause-safely.md`
- `pstack/skills/poteto-mode/playbooks/shipping.md`
- `pstack/skills/poteto-mode/playbooks/babysit.md`
- `pstack/skills/poteto-mode/playbooks/opening-a-pr.md`

参考内容是“一个任务先路由到明确 playbook，再按步骤产生证据和交付”，以及长任务的恢复、暂停、检查点和交付边界。

MAO 会把 playbook 变成 Professor 的可持久化工作流定义。工作流状态、输入、输出、权限和回执保存在 MAO，而不是只存在一次聊天上下文中。

### 14.2 设计和并行评审

参考文件如下。

- `pstack/skills/architect/SKILL.md`
- `pstack/skills/arena/SKILL.md`
- `pstack/skills/swarm/SKILL.md`
- `pstack/skills/interrogate/SKILL.md`
- `pstack/skills/figure-it-out/SKILL.md`

采用的设计要点如下。

- 跨函数或跨模块工作先确定类型、签名、数据形状和模块边界
- 重要设计可以有多个候选方案
- 并行工作使用隔离 worktree 或隔离目录
- 专家评审按明确 rubric 比较候选方案
- 对抗式评审只保留被真实运行证明的发现
- 复杂长任务拆成可验证阶段

这些方法会和 MAO 的 Professor 状态 fork、专家会议记录、工作项状态和产物来源关系结合。

### 14.3 验证和形式化方法

参考文件如下。

- `pstack/skills/create-verification-skill/SKILL.md`
- `pstack/skills/create-formal-verification-skill/SKILL.md`
- `pstack/skills/maintain-verification-skill/SKILL.md`
- `pstack/skills/maintain-formal-verification-skill/SKILL.md`
- `pstack/skills/statechart/SKILL.md`
- `pstack/skills/tdd/SKILL.md`
- `pstack/skills/benchmark-checklist/SKILL.md`

采用的设计要点如下。

- 验证要驱动真实用户路径并保存证据
- 验证 skill 要记录覆盖范围、启动方式、清理方式和真实结果
- 形式化验证要写明性质、边界、假设和未覆盖范围
- 代码变化后要检查验证模型是否漂移
- TLA+ 或 Lean 的结果要区分证明、反例、开放缺口和工具边界
- 任何性能数字都要说明基线、采样方法和限制因素

这些方法会用于项目 Action、Operator script promotion、环境晋升和专家组审核。

### 14.4 Skill 自我积累

参考文件如下。

- `pstack/skills/automate-me/SKILL.md`
- `pstack/skills/reflect/SKILL.md`
- `pstack/skills/correct/SKILL.md`
- `pstack/skills/eval/SKILL.md`
- `pstack/skills/no-prose/SKILL.md`
- `pstack/skills/technical-writing/SKILL.md`
- `pstack/skills/show-me-your-work/SKILL.md`
- `pstack/skills/setup-pstack/SKILL.md`

采用的设计要点如下。

- 从工作记录中总结可复用的 skill
- 反复出现的错误要提升到架构、类型、检查或测试
- skill 修改需要验证是否真的改善行为
- 机器可检查的规则不能只停留在提示词中
- 长任务要保存可审计的决策记录
- 角色级模型和 effort 配置要有明确来源和覆盖关系

MAO 会把这些方法扩展为持久的 skill 注册表、版本、digest、作用域、屏蔽、回收站和恢复机制。

### 14.5 Agent 包装和只读审查

参考文件如下。

- `pstack/agents/poteto-agent.md`
- `pstack/agents/comment-sicko.md`
- `principle-guard-the-context-window`
- `principle-separate-before-serializing-shared-state`

采用的设计要点如下。

- 子 Agent 应该继承明确的工作方法和任务上下文
- 并行工作要隔离状态，避免共享工作区互相覆盖
- 只读审查角色不能直接修改业务代码
- 主 Professor 保留任务所有权、证据汇总和最终交付责任

### 14.6 Benny 自动化

参考目录如下。

- `pstack/automations/benny/README.md`
- `pstack/automations/benny/FOR_AGENTS.md`
- `pstack/automations/benny/skills/triage-issue-reports`
- `pstack/automations/benny/skills/reproduce-and-fix-issues`

采用的设计要点如下。

- 先预检来源、身份和上下文
- 先去重再创建外部记录
- 先通过真实界面复现再修复
- 子 Agent 默认不能进行外部写入
- 保存 before/after 证据
- 外部写入失败时执行补偿动作
- 清理运行现场但保留证据

Slack、Issue Tracker、Grok webhook 和 Tailscale 适配器属于 pstack 的具体环境，不会直接成为 MAO 的项目看板或 Machine 协议。

### 14.7 不直接采用的 pstack 结论

pstack 本身没有提供以下内容。

- 持久 Professor 身份和权限
- 项目看板和工作项数据库
- 项目订阅和标签路由
- GitHub OAuth2、GitLab token 和多仓库模型
- development、test、production 环境
- MAO Action
- 生产只读边界
- Operator script-primary 运行时
- MCU、CrossDesk 和 Machine 协议
- 付款、扫码、登录和验证码的人类阻塞闭环

pstack 还把 Cursor 的内置计划能力视为外部能力，因此没有把规划作为默认 skill。MAO 不采用这个限制。MAO 看板和工作项系统必须成为项目计划和状态的持久事实源，同时可以参考 pstack 的 `multi-phase-plan` 和 `show-me-your-work`。

### 14.8 pstack 的完整 playbook 清单

本地快照中的 22 个 playbook 都属于参考范围。它们在 MAO 中的定位如下。

| playbook | Professor 中的参考用途 |
| --- | --- |
| `authoring-a-skill` | 创建和维护 Professor skill |
| `autonomous-run` | 长任务的退出条件、检查点和自主推进 |
| `autopilot-full` | 多个独立变更从实现到合并的自动推进边界 |
| `autopilot-stack` | 生成可审核的 stacked change，不直接替代 Foreman 审批 |
| `babysit` | 观察变更、CI、review 和合并等待状态 |
| `bug-fix` | 先复现，再定位根因，再修复和验证 |
| `eval` | 盲测 skill、prompt 或工作流变化 |
| `feature` | 从数据形状开始实现新功能 |
| `hillclimb` | 对一个可测指标进行连续、可回退的改进 |
| `investigation` | 只读调查和带证据的推荐 |
| `multi-phase-plan` | 多阶段工作和多个可验证变更的依赖图 |
| `opening-a-pr` | 整理小而可审核的提交和变更说明 |
| `pause-safely` | 安全暂停并保留恢复所需状态 |
| `perf-issue` | 基于基线测量性能问题并验证改进 |
| `prototype` | 用可运行原型解决设计分歧 |
| `refactoring` | 维持行为的结构调整 |
| `runtime-forensics` | 依据运行时观测诊断泄漏、空转和实时故障 |
| `session-pickup` | 从之前的决策记录和状态中接管未完成任务 |
| `shipping` | 只交付经过独立验证的变更 |
| `trace-forensics` | 分析 profile、trace、heap snapshot 等诊断产物 |
| `visual-parity` | 通过真实截图或视频验证视觉一致性 |
| `worktree-cleanup` | 根据证据清理已合并或废弃的隔离工作区 |

`autopilot-full`、`autopilot-stack`、`babysit`、`opening-a-pr` 和 `shipping` 在 MAO 中需要接受 Foreman 治理和生产边界，不能直接把 pstack 的 Cursor 合并行为当成 MAO 发布权限。

### 14.9 pstack 的完整原则清单

本地快照中的 24 个原则会作为 Professor 工作方法的候选基础。它们不应只停留在长提示词中。能由数据模型、类型、lint、Action 或测试表达的原则，要优先编码到这些结构中。

- `laziness-protocol`
- `foundational-thinking`
- `redesign-from-first-principles`
- `attack-the-premise`
- `subtract-before-you-add`
- `minimize-reader-load`
- `outcome-oriented-execution`
- `experience-first`
- `exhaust-the-design-space`
- `build-the-lever`
- `model-the-domain`
- `boundary-discipline`
- `type-system-discipline`
- `make-operations-idempotent`
- `migrate-callers-then-delete-legacy-apis`
- `separate-before-serializing-shared-state`
- `prove-it-works`
- `fix-root-causes`
- `sequence-verifiable-units`
- `test-behavior-not-implementation`
- `explain-the-number`
- `guard-the-context-window`
- `never-block-on-the-human`
- `encode-lessons-in-structure`

其中与本设计最直接相关的原则是数据建模、边界纪律、类型纪律、幂等操作、真实验证、可验证单元、隔离共享状态和把反复出现的经验编码进结构。

### 14.10 pstack 的运行时细节和 MAO 边界

`poteto-agent` 是 pstack 中用于委派工作的 Agent 包装器。它读取完整的 `poteto-mode` 和原则索引，但它本身不是 `poteto-mode` 的主运行入口。MAO 会参考这种委派包装器结构，但会由 MAO 自己提供 Professor 身份、权限、状态快照和审计记录。

`comment-sicko` 是只读评论审查 Agent。它可以作为 MAO 的代码和文档审查角色参考，但不会把 pstack 的特定语气写入产品。

`show-me-your-work` 使用追加式 TSV 决策日志，每一行记录时间、阶段、决定、原因、证据和结果。MAO 可以把这个结构扩展成持久决策记录，并将每条记录绑定到工作项、Professor、会议、Action 或运行回执。

`statechart` 支持 TLA+ 和 Lean 4 的状态或证明图，并区分已证明、反例、开放目标、未证明缺口和自定义公理。MAO 可以借鉴这些信任边界，但不能因为生成了图就声称已经证明了生产代码。

`automate-me` 通过历史记录总结个人工作方式，`reflect` 从一次工作中提出长期经验，`correct` 把重复错误提升到架构、类型、检查或测试，`eval` 用盲测判断 skill 改动是否真的改善行为。它们共同构成 Professor 自我造血的参考闭环。

### 14.11 pstack 的未打包依赖

pstack 的 README 明确指出，`deslop`、`control-cli`、`control-ui` 和 Cursor 内置的 `create-skill`、`autopilot` 等能力并不全部打包在 pstack 中。Benny 还依赖 Cursor 自动化环境。

MAO 不能假定这些 Cursor 专用能力在生产环境一定存在。需要在 MAO 内提供可替换的 harness、verification skill、Action 和外部 Machine adapter。

## 15. 当前 Operator 实现基线

以下提交属于本次讨论形成的 Operator script-primary 基线。它们说明已有实现范围，不代表 Professor、看板、Git OAuth 或 MAO Action 已经完成。

| 提交 | 已有能力 |
| --- | --- |
| `325bfcbc` | 允许 script Operator 使用隐藏 Agent repair |
| `5e5b4904` | 增加 `Source.scriptOnly` 能力门控 |
| `0b77755c` | 增加 Machine capability 和人类阻塞规格 |
| `9de7661e` | 支持 managed script 的 `versionId` 和 `entry` 元数据 |
| `d0d42942` | 校验 managed script binding |
| `e28f9d76` | 同步脚本失败进入 managed repair lane |
| `1b80d70a` | 异步脚本失败进入 durable maintenance wait |
| `5ff05a68` | 异步支持 promoted immutable script bundle |
| `5f150e10` | 同步支持 promoted immutable script bundle |
| `c207e039` | 修复 supervisor 文档验收名称 |
| `24abdbed` | 保留旧 inline source 的历史失败语义 |
| `f64c330e` | 增加 formal script exception coverage |
| `eed810c2` | 补充异常覆盖规格绑定 |
| `fc0d7d30` | 为 managed program 测试夹具补 proof |
| `928278fa` | 收紧异常类别安全 fallback |
| `6b5c94d5` | 修正 legacy inline script 失败语义测试 |
| `71300560` | 修正文档验收标题 |
| `8750a66a` | 扩大 durable launch 测试窗口 |

最新已推送 HEAD 是 `8750a66a7089f940ec04971b70dee90668615ffd`。

此前定向验证结果如下。

- `operator-skills.test.ts` 通过
- `operator-program.test.ts` 通过
- `async-coordinators.test.ts` 通过
- 三者合并运行结果为 66 pass、0 fail
- `docs:check` 通过
- 文档一致性为 66 个组件、324 个验收文件、1328 个实现绑定、1416 个用例绑定

完整仓库验证曾出现与 Professor 设计无关的时序问题。单独重跑受影响测试可以通过。该结果不能被当作 Professor 设计已经完成的证据。

## 16. 后续实现分层

实现应按以下顺序拆分，每一层都要有自己的数据模型、权限检查、定向测试和提交。

### 第一阶段 角色和权限模型

- 增加 Professor 身份、组、作用域和生命周期
- 建立默认高权限模板
- 建立生产配置和生产数据只读边界
- 建立外部 Git 许可边界
- 建立 Professor 之间的直接通信记录

### 第二阶段 项目和工作项模型

- 项目、仓库、环境和 Action 记录
- Epic、Feature、User Story、Task、Sub-task 层级
- 标签、订阅、状态、来源和产物关系
- `suspend`、`todo` 和用户手动覆盖审计

### 第三阶段 Professor Runtime

- playbook 路由
- prompt 分层合并
- effort 和 subagent 配置
- Professor 状态快照
- 长任务、暂停、恢复和决策记录

### 第四阶段 Skill Registry

- skill 导入、版本、digest 和作用域
- Professor 个人屏蔽
- 回收站和恢复
- 试用、评价、激活和退役
- skill 依赖和使用证据

### 第五阶段 专家会议

- 会议创建和参与者选择
- 提出者状态 fork
- 参与者快照
- 会议权限、预算、证据、反对意见和决议
- 会议产物与工作项的来源关系

### 第六阶段 Git、环境和 MAO Action

- 多仓库绑定
- GitHub OAuth2
- token 兼容和连接验证
- GitLab self-hosted 配置复用同一身份模型
- development、test、production 环境
- 自定义环境 tag 映射
- Action 定义、执行、回执和回滚

### 第七阶段 Operator 晋升整合

- script-primary 唯一晋升入口
- MCU 感知结构版本绑定
- managed script immutable bundle
- 异常覆盖 proof
- Agent 编写者的 host 注入身份
- 后置条件和异常分类验证
- repair、reconcile 和 Foreman handoff

### 第八阶段 真实验证和形式化验证

- 项目级 verification skill
- Action 级验证
- script promotion 形式化验证
- 环境晋升状态图
- 人工阻塞和恢复状态图
- 真实 Machine 的跨平台和跨主机验收

## 17. 已确认决策索引

以下索引把本次讨论中的关键决定集中列出，避免后续实现只引用其中一部分。

| 编号 | 决策 |
| --- | --- |
| D-01 | Foreman 可以通过 CrossDesk MCP 或其他 Machine MCP 进行一次性直接控制 |
| D-02 | Operator 处理重复任务，重复任务不能每次调用 LLM |
| D-03 | Operator 的生产形态是 script-primary |
| D-04 | Agent 仍然存在于脚本幕后，负责脚本生成、修复、升级和兼容维护 |
| D-05 | Operator 只允许通过唯一的 script promotion 链路进入生产 |
| D-06 | Machine 哲学适用于 CrossDesk、网页 SaaS、开源项目、CLI、API、代码仓库和桌面应用 |
| D-07 | 视觉到 MCU 结构化感知再到脚本控制不是自动发生的必然过程 |
| D-08 | 人类付款、扫码、登录、验证码和授权使用统一的 Foreman handoff 与 receipt 闭环 |
| D-09 | Professor 是除 Foreman 和 Operator 外的第三类常驻 Agent |
| D-10 | Professor 可以是 developer、researcher 或其他领域角色 |
| D-11 | Professor 默认拥有较高常驻权限，不需要初始化时重复向 Foreman 请求基础权限 |
| D-12 | Professor 可以读取大部分 MAO、生产单元和生产运行数据 |
| D-13 | Professor 不能直接修改生产配置和生产数据 |
| D-14 | 新的外部 Git 仓库访问必须经过 Foreman 许可 |
| D-15 | Professor 可以直接与其他 Professor 联络 |
| D-16 | Professor 可以自主调整 effort、开启更深思考和 subagent，用户没有额外限制要求 |
| D-17 | Professor 默认按平台或组织共享，不为每个项目复制一整套 |
| D-18 | 允许创建项目专属 Professor |
| D-19 | Professor 组和 Professor 个体都可以启用或关闭 |
| D-20 | 默认 Professor 角色和规则允许用户自定义 |
| D-21 | Prompt 按全局、组、个体、项目、仓库、工作项和任务上下文分层配置 |
| D-22 | 用户和 Foreman 都可以配置 Professor prompt |
| D-23 | Professor 拥有可长期积累的 skills |
| D-24 | Skill 可以来自网络、pstack、其他 Professor、专家会议、研究和项目开发 |
| D-25 | Professor 可以屏蔽自己的 skill |
| D-26 | Professor 可以删除自己创建的 skill，删除进入回收站并可恢复 |
| D-27 | 共享 skill 的屏蔽只影响当前 Professor |
| D-28 | 专家会议必须带入提出者当时状态的不可变 fork |
| D-29 | 看板参考 Jira，放在前端编排下面的新开发页面 |
| D-30 | 工作项层级是 Epic、Feature、User Story、Task、Sub-task |
| D-31 | Professor 生成的下一阶段产物默认是 suspend |
| D-32 | suspend 到 todo 需要专家组审核，用户可以手动覆盖并保留审计 |
| D-33 | 一个项目可以绑定多个代码仓库 |
| D-34 | GitHub 默认 OAuth2，token 登录保留并且两者都要验证 |
| D-35 | 新创建仓库默认 private，并且创建需要 provider 授权 |
| D-36 | 项目支持 development、test、production 三种环境，test 可以不存在 |
| D-37 | 环境默认映射 mao/dev、mao/test、mao/prod，但标签可以自定义 |
| D-38 | 环境维护使用 MAO 内置轻量级 Action，不依赖 GitHub Actions |
| D-39 | Professor 可以维护开发和测试 Action，但不能直接写生产配置和生产数据 |
| D-40 | Script promotion 必须覆盖所有异常类别，并且异常动作必须符合类别安全约束 |
| D-41 | 当前异常 coverage proof 是有限覆盖证明，不能替代完整语义证明 |
| D-42 | 编写 Agent 身份需要后续 host 注入的 authorContext 或签发 token |
| D-43 | 旧 inline source 脚本保留兼容语义，新 managed script 使用 immutable bundle |
| D-44 | pstack 作为 Professor 的默认技能和工作方法来源，不作为 MAO 后端替代品 |
| D-45 | pstack 的 Cursor、Slack、Grok webhook 和 Tailscale 专用部分不直接成为 MAO 核心设计 |

## 18. 设计边界和未完成事项

当前设计仍有以下待实现或待验证内容。

- Professor 的持久身份、调度器和运行时尚未完成
- 项目看板、工作项数据库和订阅引擎尚未完成
- GitHub OAuth2、token 验证和多仓库授权尚未完成
- development、test、production 环境模型尚未完成
- MAO Action 运行时尚未完成
- Professor skill registry、回收站和恢复尚未完成
- 专家会议状态 fork 尚未完成
- `authorContext` 尚未接入 script promotion proof
- 脚本输出后置条件尚未纳入晋升门槛
- 异常分类器的错误判定尚未有独立形式化证明
- MCU 感知结构到脚本绑定的完整版本化协议尚未完成
- 跨主机、跨平台和真实外部 Machine 验收仍需单独取得证据

因此，当前仓库已经具备 Operator script-primary 和有限异常覆盖的部分基线，但还没有完成 Professor 驱动的完整研发编排系统。

## 19. 实现合同

后续实现必须遵守以下合同。它们把本设计从概念描述变成可以分阶段交付的系统约束。

### 19.1 一个领域服务，两套存储适配

MAO 同时有同步 SQLite 路径和异步 SQL 路径。Professor、看板、仓库、环境、Action 和会议不能只实现其中一条路径。

实现应采用以下结构。

```text
HTTP route
→ shared domain service
→ sync repository 或 async repository
→ shared event and audit projection
```

同步和异步接口的 JSON 字段、状态机、权限判断、错误码和事件名称必须一致。差异只能存在于存储适配和执行调度方式。

当前实现的主要接入点是 `backend/src/db.ts`、`backend/src/async-db.ts`、`backend/src/server.ts` 和 `backend/src/async-server.ts`。新的功能必须在两套存储中拥有相同的迁移、索引、回滚和重启行为。

### 19.2 持久事实和运行时状态分开

以下内容属于持久事实。

- Professor 身份、组、作用域和启用状态
- Prompt 版本和生效范围
- Skill 版本、来源、digest、屏蔽和回收站状态
- 项目工作项、标签、订阅和状态变更
- 仓库绑定和 Git 授权状态
- 环境、tag 映射和 Action 定义
- 专家会议及状态 fork
- script promotion proof、作者上下文和审计记录

以下内容属于运行时状态。

- 当前 Professor turn
- 当前专家会议参与者进程
- 当前 Action worker
- 当前脚本尝试
- 当前人工阻塞卡片
- 当前 Git OAuth 浏览器流程

运行时状态必须引用持久事实的 revision 或 digest。运行时重启后只允许恢复仍然匹配的 revision。

### 19.3 所有写入都有稳定身份

所有创建、修改、状态转换、授权、Action 执行、Git 外部调用和人工回答都必须携带以下身份。

- `requestId`
- `actorId`
- `actorRole`
- `scope`
- `expectedRevision` 或 `expectedGeneration`
- `idempotencyKey`

写入使用现有的持久事件和回执模式。重复请求返回原回执，不能重新发起外部副作用。

### 19.4 Snapshot 是唯一的 Agent 运行输入

Professor turn、专家会议、Operator script promotion 和 MAO Action 都必须冻结输入快照。快照至少包含 prompt digest、skill digest、权限 digest、代码 revision、工作项 revision 和环境 revision。

快照生成后，后续配置变更只影响新运行。已经开始的运行不能读取更新后的隐式配置。

### 19.5 生产写入必须可证明地经过治理

读生产状态和写生产状态必须使用不同的 capability。Professor 的默认 capability 只包含生产读取。

任何生产写入都必须同时满足以下条件。

- 生产 revision 已冻结
- Action 验证回执存在
- Foreman 治理或审批回执存在
- Operator 领取了当前 revision
- 当前执行代次和 Machine 绑定仍然匹配
- 回滚目标已记录

缺少其中任何一项时，API 返回明确的阻塞错误，并保留当前状态。

## 20. 缺口登记

下面的缺口以当前仓库为基线。目标模块名称是实现建议，不表示这些模块已经存在。

| 编号 | 当前基线 | 缺口 | 目标交付 | 完成条件 |
| --- | --- | --- | --- | --- |
| G-01 | `server.ts` 和 `async-server.ts` 只有 `admin`、`foreman`、`operator`、`viewer` | 没有 Professor principal、作用域和常驻权限模板 | Professor 身份和 capability resolver | 两条 HTTP 路径都能校验 Professor 读写边界，生产写入被拒绝 |
| G-02 | `harness_profiles` 主要服务 Foreman 和 Operator | 没有 Professor runtime、prompt snapshot 和 turn 恢复 | Professor runtime service | Professor 可启动、暂停、恢复和审计一个 turn |
| G-03 | `a2a` 主要建模 Foreman 和 Operator | Professor 之间不能直接通信 | Professor mailbox 和 peer protocol | Professor 可直接通信，消息仍保留 scope、来源和回执 |
| G-04 | `operator_skill_*` 只绑定 Operator unit | 没有平台、组、项目和个人 skill registry | Professor skill registry | skill 可导入、绑定、屏蔽、回收和恢复 |
| G-05 | 当前 skill 只保留有限运行证据 | 没有外部来源 provenance、依赖和质量评价 | skill provenance and evaluation | 每个 skill 可追溯来源、版本、digest、使用和评价 |
| G-06 | pstack 只存在于外部本地目录 | 没有 MAO 内的可版本化 pstack importer | pinned skill pack importer | 导入固定 pstack 版本，排除未打包依赖和 node_modules |
| G-07 | `projects` 和 `project_sources` 只表示项目源码 | 没有 Epic 到 Sub-task 工作项 | development work item service | 工作项层级、标签、状态、来源和审计可查询 |
| G-08 | 没有 Professor 订阅规则 | todo 工作项不能按组或个体分发 | subscription matcher and claims | 事件命中一次，领取有租约，重复事件不重复派发 |
| G-09 | 没有专家会议实体 | 没有提出者状态 fork 和审核决议 | expert meeting service | 会议输入不可变，决议可审计，会议产物可回链 |
| G-10 | `project_sources` 可以保存多个源码来源，但没有仓库用途和环境绑定 | 多仓库配置没有专用模型 | project repository service | 主仓库、辅助仓库、用途、分支和环境映射可查询 |
| G-11 | `git-identities.ts` 已有 token 身份，`git-authorization.ts` 已有部分 OAuth 和 GitHub App 逻辑 | 没有项目级 GitHub OAuth2 默认流程和仓库创建授权 | provider connection service | OAuth2 和 token 都能验证、刷新、撤销和生成回执 |
| G-12 | 没有 development、test、production 环境实体 | tag 映射和回滚目标没有统一模型 | project environment service | 环境可声明、验证、晋升、阻塞和回滚 |
| G-13 | 现有 Action、Machine 和生产回执分散在多个模块 | 没有 MAO 内置项目 Action 定义和执行记录 | MAO Action service | Action 不依赖外部 GitHub Actions，输入和输出可复现 |
| G-14 | 前端有 compose 和 Operator 页面，没有开发页面 | 看板、仓库、环境、Professor 和 Action 无统一入口 | DevelopmentPage | `/development` 页面展示项目研发全貌并保持权限投影 |
| G-15 | `operator-perception.ts`、`perception-runtime.ts` 和桌面感知已存在 | 没有脚本对结构化感知的版本依赖 | perception binding service | script 绑定结构 revision，结构漂移进入维护路径 |
| G-16 | `exceptionCoverage.agent` 仍是自由字符串 | proof 不能证明真实编写者 | host author context | 晋升 proof 绑定真实作者上下文，伪造作者被拒绝 |
| G-17 | 当前 coverage proof 只证明异常枚举和安全动作 | 不能证明异常分类正确和输出满足后置条件 | semantic promotion gate | 输出后置条件、分类证据和 handler digest 都有验证记录 |
| G-18 | 现有 business events、action receipts 和 human cards 可复用 | 新领域对象没有统一事件、指标和审计投影 | development observability | 每个状态转换都有事件、回执、指标和可追溯来源 |
| G-19 | `spec/system/operator.md` 已描述 Operator 基线 | 没有 Professor、看板、环境和 Action 规格 | component specifications and acceptance map | 新组件登记到规格目录，验收文件登记到测试映射 |
| G-20 | 现有数据必须继续支持旧 Operator 和旧 project source | 新迁移可能破坏旧快照和导出 | additive migration and compatibility layer | 旧数据库可启动，旧脚本可运行，导出和恢复保留旧语义 |

## 21. 目标数据模型

以下字段是实现所需的最小形状。字段名可以在编码时调整，但语义不能缩减。

### 21.1 Professor 身份和权限

```ts
type ProfessorAgent = {
  id: string
  name: string
  kind: "developer" | "researcher" | "architect" | "specialist" | "custom"
  status: "active" | "paused" | "disabled" | "retired"
  scope: "platform" | "organization" | "project"
  projectId?: string
  groupIds: string[]
  defaultPromptRevision: string
  defaultSkillPackRevision: string
  effort: string
  subagentsEnabled: boolean
  permissionTemplate: string
  createdBy: string
  createdAt: string
  updatedAt: string
}

type ProfessorGrant = {
  professorId: string
  businessSystemIds: string[] | "*"
  projectIds: string[] | "*"
  capabilities: string[]
  productionRead: boolean
  productionWrite: false
  externalGit: "bound-only" | "foreman-approved"
  revision: string
  grantedBy: string
  expiresAt?: string
}
```

`productionWrite` 必须是类型和运行时都不可变的 false。生产写入使用 Foreman 和 Operator 的独立 capability，不能依靠 Professor grant 中的字符串判断。

### 21.2 Prompt 和运行快照

```ts
type PromptLayer = {
  id: string
  scope: "global" | "group" | "professor" | "project" | "repository" | "work-item"
  scopeId?: string
  body: string
  digest: string
  revision: number
  enabled: boolean
  updatedBy: string
  updatedAt: string
}

type ProfessorRunSnapshot = {
  professorId: string
  taskId?: string
  promptDigest: string
  skillDigests: string[]
  permissionDigest: string
  effort: string
  codeRevisions: Record<string, string>
  workItemRevision?: string
  environmentRevision?: string
  createdAt: string
}
```

分层合并顺序固定为全局、组、个体、项目、仓库、工作项和任务上下文。每次合并都生成 digest，运行时只读取 digest 对应的内容。

### 21.3 Professor skill

```ts
type ProfessorSkill = {
  id: string
  name: string
  scope: "platform" | "group" | "project" | "personal"
  ownerProfessorId?: string
  ownerGroupId?: string
  projectId?: string
  sourceKind: "pstack" | "web" | "professor" | "meeting" | "project" | "research"
  sourceRef?: string
  version: string
  contentDigest: string
  status: "draft" | "trial" | "active" | "blocked" | "trash" | "retired"
  createdBy: string
  createdAt: string
  updatedAt: string
}

type ProfessorSkillBinding = {
  professorId: string
  skillId: string
  enabled: boolean
  hiddenByProfessor: boolean
  pinnedVersion: string
  reason?: string
  updatedAt: string
}
```

平台和组级 skill 的源不可由个人删除。个人屏蔽使用 binding 记录，不改变 skill 源状态。

### 21.4 工作项和订阅

```ts
type DevelopmentWorkItem = {
  id: string
  projectId: string
  parentId?: string
  type: "epic" | "feature" | "user_story" | "task" | "sub_task"
  title: string
  description: string
  status: "suspend" | "todo" | "in_progress" | "review" | "done" | "failed" | "cancelled"
  labels: string[]
  priority: number
  repositoryIds: string[]
  assigneeProfessorId?: string
  assigneeGroupId?: string
  revision: number
  createdBy: string
  createdAt: string
  updatedAt: string
}

type ProfessorSubscription = {
  id: string
  professorId?: string
  groupId?: string
  projectId?: string
  type?: DevelopmentWorkItem["type"]
  statuses?: DevelopmentWorkItem["status"][]
  labels?: string[]
  repositoryIds?: string[]
  eventTypes?: string[]
  enabled: boolean
  priority: number
  revision: number
}
```

父子关系必须形成有向无环图。一个工作项只能有一个层级父项。额外的关联使用单独的 `relates_to` 或 `derived_from` 边，不能复用父项字段。

### 21.5 仓库、环境和 Action

```ts
type ProjectRepository = {
  id: string
  projectId: string
  provider: "github" | "gitlab"
  host: string
  owner: string
  name: string
  remoteUrl: string
  purpose: "main" | "frontend" | "backend" | "infrastructure" | "docs" | "other"
  defaultBranch: string
  currentRevision?: string
  private: boolean
  identityId?: string
  writeAllowed: boolean
  verifiedAt?: string
  verificationStatus: "unverified" | "verified" | "failed" | "reauthorize"
}

type ProjectEnvironment = {
  id: string
  projectId: string
  kind: "development" | "test" | "production"
  enabled: boolean
  tagName: string
  repositoryIds: string[]
  currentRevision?: string
  previousRevision?: string
  status: "declared" | "building" | "ready" | "blocked" | "promoted" | "rolled_back"
  configDigest?: string
  dataPolicy: "read-only" | "action-managed"
}

type MaoActionDefinition = {
  id: string
  projectId: string
  name: string
  revision: string
  environment: "development" | "test" | "production"
  steps: ActionStep[]
  inputSchema: JsonSchema
  outputSchema: JsonSchema
  rollbackActionId?: string
  enabled: boolean
}

type ActionRun = {
  id: string
  definitionId: string
  definitionRevision: string
  projectId: string
  environment: string
  repositoryRevisions: Record<string, string>
  status: "queued" | "running" | "succeeded" | "failed" | "unknown" | "cancelled"
  inputDigest: string
  outputDigest?: string
  receiptId?: string
  error?: string
  rollbackTarget?: string
}
```

Action steps使用 argv 数组、声明的工作目录、受管环境变量和受管 Machine capability。Action 不接受任意 shell 字符串，不使用 `shell=True`，不从项目输入直接拼接命令。

### 21.6 专家会议和状态 fork

```ts
type ExpertMeeting = {
  id: string
  projectId?: string
  workItemId?: string
  topic: string
  status: "draft" | "active" | "deliberating" | "decision_pending" | "approved" | "rejected" | "archived"
  proposerProfessorId: string
  proposerForkId: string
  budget: Record<string, number>
  decision?: Record<string, unknown>
  createdAt: string
  updatedAt: string
}

type ProfessorStateFork = {
  id: string
  professorId: string
  taskId?: string
  promptDigest: string
  skillDigests: string[]
  blockedSkillIds: string[]
  memoryDigest?: string
  effort: string
  permissionDigest: string
  repositoryRevisions: Record<string, string>
  artifactRefs: string[]
  immutableDigest: string
  createdAt: string
}
```

会议开始后，fork 只能读。会议参与者如果需要新的信息，必须生成新的会议消息或会议证据，不能悄悄改变 fork。

### 21.7 感知结构和脚本绑定

```ts
type PerceptionStructureRevision = {
  id: string
  machineId: string
  sourceGeneration: string
  schemaVersion: string
  structureDigest: string
  labels: string[]
  createdAt: string
}

type ScriptPerceptionBinding = {
  scriptVersionId: string
  entry: string
  structureRevisionId: string
  requiredLabels: string[]
  compatibilityDigest: string
  verifiedBy: string
  verifiedAt: string
}
```

脚本只能读取与当前 Machine generation 和 structure digest 匹配的结构。结构失配进入 `schema_drift` 维护路径，不能自动降级为视觉点击。

## 22. 权限矩阵

| 能力 | Foreman | Professor | Operator | 用户 | Viewer |
| --- | --- | --- | --- | --- | --- |
| 读取平台数据 | 全部 | 默认大部分，按 grant 限定 | 任务范围 | 用户范围 | 授权范围 |
| 读取生产状态 | 是 | 是 | 当前运行需要的范围 | 通过 Foreman 或页面 | 只读范围 |
| 写项目代码 | 可治理 | 已绑定仓库可写 | 仅脚本试用或执行目录 | 通过页面或 Foreman | 否 |
| 写开发环境 | 是 | 是 | 运行时需要的范围 | 通过页面 | 否 |
| 写测试环境 | 是 | 是 | 受 Action 约束 | 通过页面 | 否 |
| 写生产配置 | 治理或审批 | 否 | 仅已审批 Action | 通过明确用户流程 | 否 |
| 写生产数据 | 治理或审批 | 否 | 仅已审批 Machine | 通过明确用户流程 | 否 |
| 访问新外部 Git | 可许可 | 需 Foreman grant | 绑定范围 | 通过 OAuth 或 token | 否 |
| 创建私有仓库 | 可授权 | 需已授权 provider | 否 | 可通过页面 | 否 |
| 修改 Professor prompt | 是 | 只改自己允许的层 | 否 | 是 | 否 |
| 修改共享 skill | 是 | 组或个人范围 | 仅 Operator 私有 skill | 可治理 | 否 |
| 屏蔽自己的 skill | 是 | 是 | 私有 Operator skill | 可治理 | 否 |
| 创建专家会议 | 是 | 是 | 否 | 可请求 | 否 |
| 直接联系 Professor | 是 | 是 | 否 | 通过 Foreman | 否 |
| 修改 `suspend → todo` | 是 | 通过会议决议 | 否 | 是，记录手动覆盖 | 否 |
| 调整 effort | 是 | 是 | 按运行配置 | 可配置默认值 | 否 |

新增 `professor` principal 时必须同时保留现有 `admin`、`foreman`、`operator` 和 `viewer` 的行为。不能把 `professor` 直接映射成 `admin`。

## 23. 关键状态机

### 23.1 Professor

```text
provisioned → active → paused → active
active → disabled → active
disabled → retired
```

`provisioned` 创建时即获得默认 grant，不需要额外初始化授权。`disabled` 只停止新任务，已经开始的运行根据当前安全点完成或进入暂停。

### 23.2 Skill

```text
draft → trial → active → blocked
active → trash → restored → active
active → retired
```

个人屏蔽不改变共享 skill 的状态，只生成当前 Professor 的 disabled binding。个人删除进入 trash。共享 skill 的 trash 需要 Foreman 或治理权限。

### 23.3 工作项

```text
suspend → todo → in_progress → review → done
              ↓           ↓          ↓
            failed      failed    failed

任何非终态 → cancelled
```

`suspend → todo` 只能由专家会议通过或用户手动覆盖。Professor 不能用自己的生成权限直接完成这次转换。

### 23.4 专家会议

```text
draft → active → deliberating → decision_pending
decision_pending → approved
decision_pending → rejected
approved → archived
rejected → archived
```

只有 `approved` 会议才能把关联产物从 `suspend` 推进到 `todo`。用户手动覆盖会生成一条独立的 `manual_override` 事件。

### 23.5 环境和 Action

```text
declared → building → ready → promoted
building → blocked
ready → blocked
promoted → rolled_back → ready
running → succeeded
running → failed
running → unknown → reconciled
```

`unknown` 不能自动重试。它必须先读取 Machine 回执、Git 状态或外部 provider 状态，生成 reconcile 结果后才能决定恢复、回滚或交给 Foreman。

### 23.6 脚本晋升

```text
draft → trial → verified → promoted
trial → failed → maintenance
promoted → blocked → maintenance
maintenance → repaired → trial
```

脚本晋升需要同时满足业务收货、异常覆盖、作者上下文、输出后置条件、感知结构兼容和 immutable bundle digest。

## 24. API 计划

同步 API 使用 `/api/v1`，异步 API 使用 `/api/async`。两者使用相同的资源路径和 JSON 形状。

### 24.1 Professor

```text
GET    /professors
POST   /professors
GET    /professors/:id
PATCH  /professors/:id
POST   /professors/:id/enable
POST   /professors/:id/disable
POST   /professors/:id/effort
GET    /professor-groups
POST   /professor-groups
PATCH  /professor-groups/:id
GET    /professors/:id/prompts
PUT    /professors/:id/prompts/:layer
GET    /professors/:id/subscriptions
PUT    /professors/:id/subscriptions
POST   /professors/:id/messages
GET    /professors/:id/runs
GET    /professor-runs/:id
POST   /professor-runs/:id/pause
POST   /professor-runs/:id/resume
```

`POST /professors/:id/effort` 只修改未来 turn 或当前 turn 的可恢复边界。正在执行的 Harness 不能被无证据地强制替换。

### 24.2 Skill

```text
GET    /professor-skills
POST   /professor-skills/import
POST   /professor-skills/:id/trial
POST   /professor-skills/:id/activate
POST   /professor-skills/:id/hide
POST   /professor-skills/:id/trash
POST   /professor-skills/:id/restore
GET    /professors/:id/skills
PUT    /professors/:id/skills/:skillId
GET    /professor-skills/:id/versions
GET    /professor-skills/:id/usage
```

外部 skill 导入必须先保存来源和 digest，再进行内容验证。导入接口不直接执行 skill。

### 24.3 看板和工作项

```text
GET    /development/projects/:projectId
GET    /development/projects/:projectId/work-items
POST   /development/projects/:projectId/work-items
GET    /development/work-items/:id
PATCH  /development/work-items/:id
POST   /development/work-items/:id/claim
POST   /development/work-items/:id/status
GET    /development/work-items/:id/events
GET    /development/projects/:projectId/subscriptions
PUT    /development/projects/:projectId/subscriptions
POST   /development/work-items/:id/manual-todo
```

`POST /development/work-items/:id/status` 必须检查状态转换表和 `expectedRevision`。`manual-todo` 单独记录用户或 Foreman 的覆盖理由。

### 24.4 专家会议

```text
POST   /expert-meetings
GET    /expert-meetings/:id
POST   /expert-meetings/:id/participants
POST   /expert-meetings/:id/messages
GET    /expert-meetings/:id/forks
POST   /expert-meetings/:id/decision
POST   /expert-meetings/:id/approve
POST   /expert-meetings/:id/reject
```

创建会议时必须在同一个事务中保存提出者 fork。没有 fork digest 的会议不能进入 `active`。

### 24.5 仓库和 Git

```text
GET    /development/projects/:projectId/repositories
POST   /development/projects/:projectId/repositories
PATCH  /development/repositories/:id
POST   /development/repositories/:id/verify
POST   /development/repositories/:id/oauth/start
GET    /git/oauth/:id/callback
POST   /development/repositories/:id/token
POST   /development/repositories/:id/create-remote
POST   /development/repositories/:id/request-external-access
```

`create-remote` 默认提交 `private=true`。新的 provider API 写入必须有 Foreman grant、稳定 request ID 和 provider 回执。

### 24.6 环境和 Action

```text
GET    /development/projects/:projectId/environments
PUT    /development/projects/:projectId/environments/:kind
POST   /development/environments/:id/verify
POST   /development/environments/:id/promote
POST   /development/environments/:id/rollback
GET    /development/projects/:projectId/actions
POST   /development/projects/:projectId/actions
PATCH  /development/actions/:id
POST   /development/actions/:id/run
GET    /development/action-runs/:id
POST   /development/action-runs/:id/reconcile
```

Professor 只能调用 development 和 test 的 Action。production Action 的创建可以由 Professor 提案，但执行必须经过 Foreman 治理和 Operator 绑定。

## 25. 分阶段实现计划

每一阶段都要单独提交、单独验证和保留回滚点。阶段之间的依赖如下。

```text
P0 契约和迁移
├── P1 身份和权限
│   ├── P2 Professor runtime
│   ├── P3 Skill registry
│   └── P7 专家会议
├── P4 工作项和订阅
├── P5 仓库和 Git OAuth
└── P6 环境和 MAO Action
        └── P8 MCU 与脚本晋升整合

P1 + P2 + P3 + P4 + P5 + P6
→ P9 开发页面
→ P10 端到端验收和逐步启用
```

### P0 契约、迁移和共享基础

目标是先建立两套存储的共同基础，不改变现有 Foreman 和 Operator 行为。

实现任务如下。

1. 增加共享类型和错误码。
2. 为 sync 和 async 数据库增加同名的 additive migration。
3. 增加 revision、digest、actor、scope 和 requestId 的公共校验器。
4. 增加开发领域事件的写入和分页读取。
5. 增加所有新表的业务系统、项目、状态和时间索引。
6. 增加迁移回滚检查和旧数据库启动测试。

建议的新增存储表如下。

- `professor_agents`
- `professor_groups`
- `professor_group_members`
- `professor_grants`
- `professor_prompt_revisions`
- `professor_subscriptions`
- `professor_runs`
- `professor_messages`
- `professor_skills`
- `professor_skill_versions`
- `professor_skill_bindings`
- `professor_skill_events`
- `development_work_items`
- `development_work_item_events`
- `project_repositories`
- `project_environments`
- `mao_action_definitions`
- `mao_action_runs`
- `expert_meetings`
- `expert_meeting_forks`

验收重点如下。

- 旧数据库可以重复初始化
- sync 和 async 表结构、索引和唯一约束等价
- 迁移失败不会切换当前 provider
- 新事件不会泄露 secret、宿主路径或 token

### P1 身份、权限和 A2A

目标是让 Professor 成为受控的第三类 Agent，同时保持默认高权限和生产只读。

实现任务如下。

1. 将 `AuthRole` 扩展为 `professor`，保留旧 token 解释方式。
2. 增加 `ProfessorGrant` 解析器和 capability registry。
3. 在 `server.ts` 和 `async-server.ts` 共用生产读写分离判断。
4. 将 Professor 的默认 grant 设为平台或组织范围的读平台、读生产、写研发。
5. 把生产配置和生产数据写入 capability 从 Professor principal 中排除。
6. 扩展 A2A actor、review 和 mailbox 协议，允许 Professor 对 Professor 直接通信。
7. 记录 grant revision、permission digest 和撤销事件。
8. 在所有异步恢复点重新读取 grant，拒绝旧权限恢复新运行。

验收重点如下。

- Professor 不需要初始化时再次申请基础权限
- Professor 可以读取其范围内的生产状态
- Professor 写生产配置和数据得到 403 或结构化 capability denial
- Professor A2A 消息不能跨项目越权
- grant 撤销会阻止新写入并唤醒等待中的运行
- admin、Foreman、Operator 和 viewer 既有测试保持通过

### P2 Professor Runtime

目标是实现常驻 Professor、分层 prompt、effort、自主 subagent 和可恢复 turn。

实现任务如下。

1. 创建 Professor runtime service，输入是 task、snapshot 和 selected harness profile。
2. 复用现有 Harness 适配器，但将 `professor` 作为独立 owner 和 session namespace。
3. 先解析 prompt layers，再固定 prompt digest。
4. 读取 skill bindings，排除当前 Professor 屏蔽的 skill。
5. 生成 `ProfessorRunSnapshot`，再启动 Harness。
6. 记录 turn、subagent、工具调用、产物和费用。
7. 允许 Professor 在安全边界内修改未来 turn 的 effort。
8. 允许 Professor 直接向其他 Professor mailbox 发消息。
9. 将暂停、恢复、超时、取消和宿主重启纳入 durable recovery。
10. 将项目工作项作为任务上下文传入，不把看板状态只放进 prompt。

验收重点如下。

- 同一 snapshot 恢复后 prompt、skill 和权限 digest 不变
- prompt 修改只影响后续 turn
- Professor 可以自主调用 subagent，subagent 继承受限 snapshot
- 一个 Professor 不能读取另一个项目的私有 fork
- Professor turn 失败不会把工作项错误标记为 done
- 重启后不重复执行已经有 terminal receipt 的动作

### P3 Skill Registry 和 pstack 导入

目标是把 pstack 和其他 skill 变成 MAO 可审计、可屏蔽、可恢复的长期能力。

实现任务如下。

1. 写 pstack manifest importer，输入是固定目录和版本 digest。
2. 只导入 `.cursor-plugin/plugin.json`、`plugin.json`、agents、skills、docs 和 automations 中的声明文件。
3. 排除 pstack 的 `node_modules`、生成产物和未声明依赖。
4. 记录 MIT license、来源路径、版本 `0.15.51` 和每个文件 digest。
5. 将 22 个 playbook、24 个原则和相关 agents 导入平台级 skill pack。
6. 对引用 `deslop`、`control-ui`、`control-cli` 或 Cursor 内置能力的 skill 标为 external dependency，不允许假装已满足。
7. 实现 Professor 私有 skill、组 skill、项目 skill 和平台 skill 的绑定优先级。
8. 实现个人 hide、trash、restore 和共享源治理。
9. 记录每次使用、成功、失败、屏蔽和恢复证据。
10. 为 skill trial 增加真实验证和盲测入口。

验收重点如下。

- Professor 可以使用 pstack 默认 skill pack
- 个人屏蔽不影响其他 Professor
- 删除个人 skill 进入 trash，恢复后版本和依赖仍然存在
- 外部引用和 license 都可查询
- skill 版本固定后不会被后台更新悄悄替换

### P4 工作项、订阅和研发流转

目标是建立 Jira 风格的持久研发流程。

实现任务如下。

1. 增加 Epic、Feature、User Story、Task 和 Sub-task 的类型检查。
2. 增加单父项和无环校验。
3. 增加标签、优先级、仓库绑定和产物来源关系。
4. 增加 group 或 individual subscription matcher。
5. 工作项进入 `todo` 时创建可领取 assignment。
6. assignment 使用 claim lease，重复事件不重复派发。
7. Professor 生成的下一阶段工作项默认是 `suspend`。
8. 专家会议批准后才允许 `suspend → todo`。
9. 用户手动 `todo` 生成 `manual_override` 事件。
10. Developer Professor 完成代码后进入 `review`，验证 Professor 通过后才能进入 `done`。
11. Commit、push、Action、review 和发布候选都作为工作项产物关联。

验收重点如下。

- 架构组可以订阅 `标签=架构、类型=Epic、状态=todo`
- 前端组和后端组可以按标签领取 Task
- 一个工作项不会被同一订阅重复领取
- Professor 不能自行把自己的 `suspend` 产物改成 `todo`
- 用户覆盖有明确操作者、时间、理由和前后 revision

### P5 多仓库和 Git 授权

目标是把现有 `project_sources` 和 Git 身份提升为项目仓库配置。

实现任务如下。

1. 从 `project_sources` 兼容读取 repo URL，新增 `project_repositories` 作为权威仓库记录。
2. 一个项目允许一个 main repository 和多个 auxiliary repository。
3. 记录用途、provider、owner、分支、当前 revision、环境映射和写权限。
4. 将现有 Git identity 与 project repository 建立显式 binding。
5. 增加 GitHub OAuth2 PKCE 流程，默认 scope 只申请项目所需权限。
6. 保留 token 登录，并在保存后执行 remote、account、权限和可写性验证。
7. 复用 GitLab self-hosted host 配置和 empty account 的 `oauth2` Basic 兼容语义。
8. 增加 provider create repository API，默认 private。
9. 新外部仓库先创建 Foreman access request，获得 grant 后才能 fetch、push 或 create。
10. 所有 OAuth、token、fetch、push 和 create 结果写入 redacted receipt。

验收重点如下。

- OAuth 回调 state、PKCE verifier、cookie 和 expiry 都被校验
- token 不出现在 SQL、事件、页面或错误日志
- 绑定仓库可以被 Professor 使用，不重复申请 Foreman 许可
- 新外部仓库没有 grant 时读取和写入都被拒绝
- 创建仓库的默认 visibility 是 private
- OAuth 和 token 连接失败都会进入 `reauthorize`，不会伪装成未验证成功

### P6 环境和 MAO Action

目标是实现不依赖外部 GitHub Actions 的项目环境和晋升链。

实现任务如下。

1. 增加 development、test、production 环境记录。
2. 默认写入 `mao/dev`、`mao/test`、`mao/prod`，但允许项目自定义 tag。
3. 绑定环境到仓库、revision、配置 digest 和 Action definition。
4. 以 argv、环境变量白名单和 Machine capability 描述 Action step。
5. Action run 冻结 action revision、repository revisions 和 input digest。
6. 记录 stdout、stderr、artifact、verification 和 receipt digest。
7. development Action 由 Professor 可直接运行。
8. test Action 由 Professor 可直接运行，项目可以禁用 test 环境。
9. production candidate 需要 Foreman governance，再由 Operator 执行。
10. 生产配置和生产数据写入只通过受管 Action capability。
11. 保存 previous revision 作为 rollback target。
12. Action unknown 必须进入 reconcile，不得盲目重试。

验收重点如下。

- 无 test 环境的项目仍然可以从 development 生成 production candidate
- 自定义 tag 映射不会改变逻辑环境身份
- 同一个 Action revision 和 input digest 可重放到同样的结果
- Action 失败不会替换当前 ready revision
- production Action 没有 Foreman receipt 时不能执行
- rollback 使用记录中的 previous revision，而不是当前分支头部

### P7 专家会议和状态 fork

目标是让 Professor 可以直接组建可审计的专家组。

实现任务如下。

1. 创建会议时事务性写入议题、提出者、提出者 fork 和参与者列表。
2. 每个参与者都保存自己的 prompt、skill、permission、effort 和代码 fork digest。
3. 会议消息只能引用 fork 和新增证据，不能改变 fork。
4. 支持架构、研究、开发、测试、安全、形式化验证和发布角色。
5. 允许会议成员直接通信，消息仍保留发送者和接收者。
6. 会议决议必须列出支持证据、反对意见、条件和后续工作项。
7. 只有通过会议才能把生成产物从 `suspend` 推进到 `todo`。
8. 会议结束后保存参与者快照和产物 lineage。

验收重点如下。

- 提出者后续修改 skill 不改变已开始会议
- 会议记录能重建每个参与者当时的 prompt、effort 和权限
- 会议不能直接写生产配置或数据
- 会议批准的工作项状态转换只有一次 terminal winner
- 会议 reject 不会丢失提出者产物和反对意见

### P8 MCU、感知结构和脚本晋升

目标是让脚本控制 Machine 的路径真正依赖结构化感知和形式化晋升门槛。

实现任务如下。

1. 从 MCU host 接收结构 revision、source generation 和 structure digest。
2. 记录脚本 entry 对结构 revision 和 required labels 的依赖。
3. 让 script-only Machine capability 只在 script turn 暴露。
4. 普通 Agent turn 继续使用原有感知和受管 MCP 路径。
5. 试运行时同时记录结构证据、脚本输入、脚本输出和业务回执。
6. 晋升时校验 immutable bundle、entry digest、structure compatibility、business output contract 和 exception coverage。
7. host 注入 `authorContext`，并把它纳入 proof digest。
8. 为每个 exception handler 记录 handler map digest 和测试证据 digest。
9. 增加输出后置条件，防止 `completed` 结果带着错误诊断进入成功状态。
10. schema drift、unknown effect 和 resource required 都进入明确维护或 Foreman handoff。
11. 旧 inline source 继续兼容，但不自动获得 managed promotion。

验收重点如下。

- 感知结构 revision 变化会阻止旧脚本继续写入
- script-only capability 不出现在普通 Agent turn
- 所有八类异常都有安全动作和负责 Agent
- `authorContext` 不匹配时晋升被拒绝
- 未确认的 Machine effect 不会自动 retry
- 业务输出后置条件失败时脚本不能报告成功
- Agent 只在后台维护脚本，不重新接管正常业务输入输出

### P9 开发页面

目标是在前端编排下增加统一开发页面，同时保持现有 compose 和 Operator 页面。

实现任务如下。

1. 在 `frontend/src/App.tsx` 的 Page union 和导航中增加 `development`。
2. 新建 DevelopmentPage 和拆分的项目、看板、Professor、仓库、环境、Action、会议组件。
3. 通过 API 读取分页的工作项、事件、仓库、环境和 Action run。
4. 页面只显示当前 principal 有权看到的投影。
5. 提供工作项拖动或状态按钮，但状态变更必须提交 expected revision。
6. 展示仓库 provider、用途、授权状态、最近验证和环境映射。
7. 展示 Professor 订阅、当前工作、skill 状态和会议链接。
8. 展示 Action log、测试、形式化验证、commit、push、review、merge、发布和回滚目标。
9. 对 payment、login、captcha、reauthorize 和 unknown effect 使用现有人类动作卡和本地化状态。
10. 保持桌面和普通浏览器共享的 tab、地址栏和 viewport 结构不变。

验收重点如下。

- 页面在没有 Professor 数据时显示明确的空状态
- 生产数据只读控件没有写入入口
- 用户手动 `todo` 覆盖能显示审计来源
- Git OAuth 和 token 错误不会显示 secret
- 页面刷新和 SSE 重连不会重复提交状态变更
- 移动端可以从工作项详情返回列表，桌面 compose 布局不回归

### P10 端到端验收和逐步启用

目标是按照能力开关逐步启用，不影响现有生产单元。

实现任务如下。

1. 默认关闭 Professor production write capability。
2. 先启用 Professor read-only、项目看板和 skill registry。
3. 再启用 development Action 和 test Action。
4. 再启用 Git OAuth 和多仓库绑定。
5. 再启用专家会议和 `suspend → todo` 审核。
6. 通过真实项目试运行脚本感知绑定和 managed promotion。
7. 只在跨平台、跨主机和真实 Machine 证据齐全后启用生产晋升。
8. 为每个阶段保留 feature flag、回滚 migration 和审计查询。

## 26. 迁移和兼容策略

### 26.1 旧项目和源码

旧 `projects` 和 `project_sources` 继续可读。读取项目仓库时先检查 `project_repositories`，没有专用记录时从现有 repo source 生成只读兼容投影。

首次编辑项目仓库时，系统把兼容投影提升为正式仓库记录，并保存迁移事件。迁移失败时保留原 project source，不删除旧记录。

### 26.2 旧 Operator skill

旧的 `operator_skill_versions`、inline source 和没有 authorContext 的版本继续可执行，但标记为 legacy。legacy 版本不能直接进入新的生产 promotion gate。

只有在生成新的 immutable bundle、补齐异常 coverage、作者上下文和业务输出证明后，才可以进入 managed promotion。

### 26.3 旧 Harness profile

不把 Professor profile 强行写进现有只服务 Foreman 和 Operator 的 profile 逻辑。第一阶段使用独立 Professor runtime binding，复用 Harness adapter 和 secret provider。等 Professor turn、费用和恢复协议稳定后，再决定是否把 profile role 扩展为共享枚举。

这样可以避免现有 `role === "foreman"` 和 `role === "operator"` 分支被隐式改变。

### 26.4 导出和恢复

项目归档必须包含以下内容。

- Professor agent 和 group 配置
- prompt revision
- skill metadata、来源和固定版本
- 工作项、事件和订阅
- 仓库绑定，但不包含 token 或 OAuth secret
- 环境和 Action definition
- 专家会议 fork digest 和产物引用
- script promotion proof 和回执引用

恢复时重新绑定 Git secret 和外部 provider。生产配置和生产数据仍然不能从归档直接写入。

## 27. 失败、恢复和审计要求

### 27.1 Professor turn

- Harness 启动失败时保留 queued turn 和失败回执
- 运行中断时保留 snapshot，不重新读取最新 prompt
- subagent 结果晚到时按 turn generation 丢弃
- Professor 被禁用时停止新 claim，当前任务进入暂停或安全结束
- 直接 Professor 消息必须保留发送、接收和投递回执

### 27.2 看板和订阅

- 状态写入冲突返回当前 revision，不覆盖后来修改
- 同一个工作项的同一订阅只允许一个 active claim
- 订阅规则修改后只影响新事件，不改变已有 claim
- Professor 生成的 `suspend` 产物不能因为重试自动变成 `todo`

### 27.3 Git

- OAuth callback 重放返回原结果，不再次交换 token
- token 验证失败进入 reauthorize，不自动切换到未知 identity
- push 返回不明时先读取远端 ref，再决定是否 reconcile
- provider create repository 返回不明时不重复创建同名仓库

### 27.4 Action

- Action worker 丢失时保留 `unknown`，等待 reconcile
- 输出 digest 不匹配时不发布环境 revision
- production Action 失败时保留当前生产 revision
- rollback 失败时保持 blocked，并把责任交给 Foreman

### 27.5 Skill 和脚本

- skill 内容 digest 不匹配时拒绝加载
- script bundle digest 不匹配时拒绝启动
- 感知结构代次变化时进入 schema drift
- unknown effect 先 reconcile，不直接 repair
- resource required 进入 Foreman human action card
- authorContext 不匹配时拒绝 repair 和 promotion

## 28. 观测、指标和安全投影

至少增加以下指标。

- `mao_professor_runs_total`
- `mao_professor_run_duration_seconds`
- `mao_professor_skill_uses_total`
- `mao_development_work_item_transitions_total`
- `mao_development_subscription_claims_total`
- `mao_expert_meeting_decisions_total`
- `mao_git_verifications_total`
- `mao_action_runs_total`
- `mao_action_unknown_total`
- `mao_script_promotions_total`
- `mao_script_maintenance_total`
- `mao_foreman_handoffs_total`
- `mao_human_blockers_total`

公开页面和普通 Professor projection 不得包含以下内容。

- Git token、OAuth refresh token、PKCE verifier 和 private key
- 生产 secret 或 Vault 明文
- 宿主绝对路径
- 其他项目的私有 prompt、fork、skill content 和研究材料
- 原始桌面图像或未授权 perception evidence

审计记录应包含 digest、引用和责任人，不要复制 secret 或大段原文。

## 29. 验收测试计划

新增验收文件建议按领域拆分，并注册到 `spec/system/testing.md`。

| 验收文件 | 主要覆盖 |
| --- | --- |
| 拟新增 professor-permissions.test.ts | Professor 默认权限、生产只读、grant 撤销和跨项目隔离 |
| 拟新增 professor-runtime.test.ts | prompt snapshot、effort、subagent、暂停、恢复和重启 |
| 拟新增 professor-a2a.test.ts | Professor 直连、消息 scope、回执和重复投递 |
| 拟新增 professor-skills.test.ts | import、绑定、hide、trash、restore、依赖和 digest |
| 拟新增 pstack-import.test.ts | pstack 版本、文件 allowlist、license 和未打包依赖 |
| 拟新增 development-work-items.test.ts | 层级、无环、状态机、revision 和手动覆盖 |
| 拟新增 development-subscriptions.test.ts | 组订阅、个体订阅、claim lease 和事件去重 |
| 拟新增 expert-meetings.test.ts | fork 冻结、参与者快照、决议和产物 lineage |
| 拟新增 project-repositories.test.ts | 多仓库、用途、分支、环境映射和兼容迁移 |
| 拟新增 project-git-oauth.test.ts | GitHub OAuth2、token、PKCE、回调重放和撤销 |
| 拟新增 project-environments.test.ts | 三环境、可选 test、tag 映射、晋升和回滚 |
| 拟新增 mao-actions.test.ts | Action schema、argv、输入 digest、receipt、unknown 和 reconcile |
| 拟新增 mcu-script-binding.test.ts | structure revision、schema drift、script-only capability 和恢复 |
| 拟新增 operator-professor-promotion.test.ts | authorContext、handler digest、后置条件和唯一晋升链 |
| 拟新增 development-page.test.ts | 页面空状态、权限投影、状态提交、移动端详情和回归 |

每个新测试同时运行 sync 和 async store。只测试一个入口的结果不能作为跨模式通过。

测试之外还需要以下真实验证。

- 一个真实项目绑定两个 Git 仓库
- GitHub OAuth2 登录和 token 登录各完成一次验证
- 一个项目启用 test，另一个项目不启用 test
- 一个 Professor 生成架构文档并由专家会议批准
- 一个 Developer Professor 完成 Task、提交和推送代码
- 一个真实 Machine 完成 MCU 结构绑定和脚本试运行
- 触发一次 payment required 并通过浏览器完成用户 handoff
- 制造一次 unknown effect，确认没有盲重放
- 让脚本发生 schema drift，确认进入维护 Agent
- 在 Professor prompt、skill 和权限变化后恢复一个旧会议，确认 fork 不变

## 30. 交付和提交顺序

实现使用英文 Conventional Commit。每个阶段完成后先提交和定向验证，再进入下一阶段。

建议顺序如下。

1. `feat(professor): add shared identity and permission contracts`
2. `feat(professor): add durable runtime and prompt snapshots`
3. `feat(professor): add skill registry and pstack importer`
4. `feat(development): add work items and subscription claims`
5. `feat(git): add project repositories and oauth verification`
6. `feat(development): add environments and mao actions`
7. `feat(professor): add expert meetings and immutable forks`
8. `feat(operator): bind perception revisions and author context`
9. `feat(frontend): add development orchestration page`
10. `test(platform): add end to end professor development acceptance`

每个提交的最低验证要求如下。

- 变更对应的定向 Bun tests
- `bun run docs:check` 在规格或文档变化后通过
- sync 和 async 入口都运行
- Git status 只包含当前阶段文件
- 不把生成的 `frontend/dist` 或测试输出混入不相关提交

最后一个阶段完成后运行 `bun run verify:bun`。如果出现与当前阶段无关的既有时序失败，先按项目规则单独重跑受影响测试，再把完整结果和隔离结果一起记录。

## 31. 完成定义

这项设计只有在以下条件全部满足后才能称为实现完成。

- Professor 是持久、可恢复、可审计的第三类 Agent
- Professor 默认高权限，但生产配置和生产数据始终只读
- Professor 可以直接通信、召集会议、自主调整 effort 和使用 subagent
- Professor skill 可以来自 pstack、网络和项目自身，并支持屏蔽、回收和恢复
- 专家会议冻结提出者和参与者的当时状态 fork
- 项目看板支持完整的 Epic 到 Sub-task 层级和订阅流转
- `suspend → todo` 只有专家批准或用户手动覆盖可以完成
- 一个项目可以绑定多个经过验证的 Git 仓库
- GitHub OAuth2 默认可用，token 兼容且两者都经过验证
- development、test、production 环境和可自定义 tag 映射可运行
- MAO Action 在平台内完成构建、测试、验证、发布候选和回滚
- Operator 重复任务只通过唯一 script promotion 链路进入生产
- Agent 只在脚本幕后维护，不重新成为正常重复业务的输入输出路径
- MCU 感知结构、脚本版本、Machine generation 和输出后置条件全部绑定
- 所有八类脚本异常都有安全责任路径和可验证的编写 Agent
- unknown effect、resource required 和 schema drift 都有明确恢复边界
- sync、async、HTTP、前端、导出恢复和真实 Machine 验收全部通过
