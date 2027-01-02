# Machine 能力契约与人类阻塞

## 1. 目的与范围

Machine 是由 Operator 控制的受控对象。桌面应用、网页产品、开源项目、CLI 和 API 服务都通过同一套能力语义接入。Operator 的生产路径运行已晋升的脚本，Agent 负责脚本的创建、修复、升级和兼容维护。Foreman 负责一次性操作、审批以及需要用户介入的事项。

## 2. 依赖

- 实现：`backend/src/performance-selection.ts#validateVariant`
- 实现：`backend/src/performance-selection.ts#checkCompatibility`
- 实现：`backend/src/performance-selection.ts#selectImplementation`

- 实现：`backend/src/machine-development-types.ts#MachineRuntimeManifest`
- 实现：`backend/src/machine-development-types.ts#MachineToolManifest`
- 实现：`backend/src/operator-machines.ts#operatorMachines`
- 实现：`backend/src/async-db.ts#createHumanActionCard`
- 实现：`backend/src/db.ts#createHumanActionCard`
- 实现：`backend/src/foreman-mailbox.ts#foremanQuestionFromSignal`
- 实现：`backend/src/web-run-recovery.ts#recoveryJoins`

## 3. 接口

Machine 通过能力目录向 MAO 暴露稳定的语义接口。每项能力至少声明名称、入口、输入和输出 schema、读写副作用以及产物类型。能力目录先经过业务、Operator、Machine、任务和预算范围投影，再交给 Foreman、脚本或维护 Agent。内部端点、密钥和未授权写操作不会因为项目被接入而自动公开。

Machine 可以返回成功结果，也可以返回一个结构化的人类阻塞。阻塞至少包含 `type`、`capability`、`checkpoint`、`requestId`、`expiresAt` 和可解释的 `handoff` 信息。`payment_required`、登录、验证码、授权和同意都属于此类阻塞。

## 4. 数据格式

人类阻塞沿用现有 `operator_foreman_signals`、`foreman_outbox`、`unit_runs.waiting_resources` 和 `human_action_cards`。兼容的动作卡在 `payload` 中保存 `blockerType`、能力标识、请求编号、金额或配额说明、交接页面或二维码引用、检查点和过期时间。动作卡的 `idempotencyKey` 绑定同一运行、尝试、脚本版本和请求编号。

用户答复写入动作回执后，平台必须重新核对 Machine 的账户、配额、能力版本和 epoch。答复本身不能证明外部付款或授权已经生效。

## 5. 行为

一个稳定的逻辑能力可绑定多个已验证实现。每个版本都必须满足相同输入、输出和效果合同。按[性能选择策略](performance.md)核对批准状态、制品、Machine、环境、ABI、依赖、硬件、资源和租约。远程实现使用目标主机的能力报告。选择前按负载和输入规模估算端到端成本，回执记录排除原因、策略和最终版本。更换硬件或恢复备份后重新验证兼容性。

1. 健康的重复任务只运行已晋升脚本，不为每次重复调用启动 Agent Harness。
2. 脚本遇到人类阻塞时保存 checkpoint，使用原始 `requestId` 进入 `waiting_resources`，并向 Foreman 发送可去重信号。
3. Foreman 将阻塞原因、用户动作和交接入口传递给用户。Agent 不替用户付款、登录、扫码或提交高风险同意。
4. 用户完成动作后，平台通过动作回执和 Machine reconcile 共同确认效果，再恢复原脚本。未知效果必须先 reconcile，不能直接重放。
5. 脚本失败、能力版本漂移、交付不完整或需要兼容修复时，才创建隐藏维护 Agent。维护 Agent 只能生成脚本新版本、修复决策或升级结论，不能绕过脚本直接提交业务结果。
6. 同一 blocker 的信号、动作卡和恢复请求必须幂等。旧尝试、旧脚本版本、旧能力 epoch 或已过期动作卡不能唤醒新运行。

## 6. 错误

缺少能力、费用或用户动作时进入 `waiting_resources`，并保留原始运行上下文。Machine 返回未知外部效果时进入 `reconcile_required`。过期、拒绝、金额变化、账户变化或能力代次变化时保持阻塞并升级给 Foreman。

## 7. 验收测试

- 验收：`backend/tests/performance-selection.test.ts#adaptive Machine runs actual TypeScript and WASM implementations against the same byte contract`
- 验收：`backend/tests/performance-selection.test.ts#GPU, SIMD, native ABI, dependencies, SSH availability, resources, leases and approval are fail-closed`

- 验收：`backend/tests/async-db.test.ts#Machine blockers reuse a Foreman human-action card with a payment handoff and stable idempotency`
- 验收：`backend/tests/machine-development.test.ts#Machine manifest exposes tools and explicit ownership with Foreman default`
- 验收：`backend/tests/operator-program.test.ts#program controls enforce ownership, idempotent starts, scoped bytes and bounded retries`

## 8. 错误示范与正确示范

错误做法是把付款、登录或验证码当作普通 Machine 写操作，让 Agent 自行完成或在超时后重放。正确做法是返回结构化阻塞，暂停原脚本，交给 Foreman 和用户处理，再用回执和 reconcile 恢复。

## 9. 风险与注意事项

完整能力目录不等于无条件权限。每次投影仍需检查最小权限、预算、费用、凭证、人工门槛、版本和 epoch。浏览器交接引用必须短时、绑定业务范围并防止会话泄漏或 CSRF。
