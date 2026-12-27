# Interactive interface 交互界面

## 1. 目的与范围

Interactive interface 是独立于生产单元、Operator 和 Machine 的用户前台对象。它由一个 Next.js App Router full-stack 应用提供页面、服务端 BFF、会话和交互界面域状态，并通过服务端 Bridge 汇总一个或多个生产单元。当前仓库的生产事实、交互界面身份、运行代次和 action ledger 仍由 MAO Bun 控制面持有。若后续增加界面自有草稿或偏好状态，使用独立 PostgreSQL schema。交互界面可以提供可视化和经过批准的控制操作，但不能取代 MAO Bun 控制面。

交互界面按用户任务选择 presentation profile，可选 assistant、voice、backoffice、dashboard 或 custom。profile 是交互优先级，不是固定页面模板。实现不得把 sidebar、summary cards、生产单元列表或操作面板当作平台必需布局。平台只规定可插拔的 context capabilities，必须能表达生命周期与 serving state、数据新鲜度、绑定依赖健康、控制范围和操作结果。dashboard 仅是一个可选示例。

本组件限定交互界面的身份、发布、生产单元绑定、运行代次、控制调用和编排投影。Next.js 应用使用 Bun 作为运行时，浏览器不能直接访问 Machine 或 MAO 控制面。

## 2. 依赖

- 实现：`backend/src/interactive-interface.ts#InteractiveInterface`
- 实现：`backend/src/interactive-interface.ts#interactiveInterfaceSchema`
- 实现：`backend/src/interactive-interface.ts#getInteractiveInterfaceProjectionSync`
- 实现：`backend/src/interactive-interface.ts#getInteractiveInterfaceProjectionAsync`
- 实现：`backend/src/interactive-interface-bridge.ts#InteractiveInterfaceBridge`
- 实现：`backend/src/interactive-interface-bridge.ts#normalizeSnapshot`
- 实现：`backend/src/interactive-interface-http.ts#executeInteractiveInterfaceOperation`
- 实现：`backend/src/interactive-interface-http.ts#enqueueInteractiveInterfaceAction`
- 实现：`backend/src/interactive-interface-http.ts#recoverInteractiveInterfaceActions`
- 实现：`backend/src/interactive-interface-http.ts#recordInteractiveInterfaceActionReceipt`
- 实现：`backend/src/interactive-interface-http.ts#getInteractiveInterfaceActionRecord`
- 实现：`backend/src/machine-web-platform.ts#invokeInteractiveInterface`
- 实现：`backend/src/interactive-interface-supervisor.ts#InteractiveInterfaceSupervisor`
- 实现：`backend/src/interactive-interface-supervisor.ts#startLocalBunInteractiveInterface`
- 实现：`backend/src/interactive-interface-supervisor.ts#startContainerInteractiveInterface`
- 实现：`backend/src/server.ts#graphProjection`
- 实现：`backend/src/async-server.ts#createAsyncApp`
- 实现：`frontend/src/types.ts#GraphNode`
- 实现：`frontend/src/App.tsx#makeFlowEdges`

交互界面 Next.js 应用位于 `apps/interactive-interface`，其服务端 Bridge、Route Handler 和 App Router 页面必须遵守[交互界面开发技能](../../skills/mao-interactive-interface-next/SKILL.md)。
角色、状态矩阵、Bridge 合同、视觉 token、桌面/窄屏线框和回滚决策记录在[交互界面设计契约](../../skills/mao-interactive-interface-next/DESIGN.md)。

## 3. 接口

控制面持久化接口身份、发布、绑定和运行状态。同步和异步业务仓储均提供交互界面列表、详情、发布、绑定和期望运行状态写入。运行记录在 `ready` 时才包含由 supervisor 健康检查证明的 loopback `endpoint`、内部 `port`、`generation`、`instanceRef` 和 `releaseId`。用户访问地址使用发布清单显式提供的 `publicEndpoint`，它与内部健康地址分开保存，不能由 loopback 地址推导。非本机 HTTP 地址必须使用 HTTPS，地址不能带凭据、查询参数或片段。阻断、停止或探活失败时清除 endpoint、port 和 publicEndpoint，不能写入假 ready 证明。未配置 publicEndpoint 时，系统不生成或展示假链接。

Next.js 应用只通过服务端 Bridge 读取交互界面快照和提交操作。快照至少包含交互界面标识、生命周期、观测状态、代次、更新时间、绑定列表和交互界面状态。控制操作必须携带 `interfaceId`、`bindingId`、`productionUnitId`、`machineId`、`instanceRef`、`apiRevision` 和 `requestId`。写操作还要通过 MAO 现有授权、审批、幂等和回执边界。

Bridge 的 Machine 适配器由 Bun 控制面服务端调用已运行实例的固定端点
`POST /api/interactive-interface/operations`。请求体保留上述绑定身份、操作名、参数和调用人。Machine 必须返回 `state: "accepted" | "returned"` 及可选 `result`。控制面只向浏览器返回 Machine 的明确回执。Machine 不可用或实例代次失配时，控制面可以创建持久 action request 并返回明确标记为 pending 的 `queued` 结果，但这不是 Machine effect，必须继续显示待处理状态。连接超时或非 2xx 响应分别保留为 unknown 或 failed，不能伪造成功。Machine 实例凭据和环回端口只存在于控制面服务端。

Machine 返回 `accepted` 时，控制面会以相同 `requestId` 写入 `action_requests.status=accepted` 和 `action_receipts.outcome=accepted`。这表示 Machine 已接收请求，但不表示最终业务效果已经确认。Machine 完成后必须向控制面 `POST /api/v1/interactive-interfaces/:interfaceId/receipts`（异步服务对应 `/api/async/...`）提交原始 `interfaceId`、`bindingId`、`productionUnitId`、`machineId`、`instanceRef`、`apiRevision`、`requestId`、最终 `outcome` 和结果。控制面会核对 action payload、当前 Machine instance/API revision 和业务系统绑定，再把 action 收敛为 `returned`、`applied`、`no_change`、`failed` 或 `unknown`。回调重复提交同一最终 outcome 时返回已持久化回执，提交冲突结果会拒绝。Machine 回调使用受保护的 `MAO_MACHINE_CALLBACK_TOKEN`，普通管理回调要求 foreman/admin 身份。已经进入 unknown 或 failed 的请求不得换用新的 requestId 重放。

编排图通过现有 Web Graph 接口返回交互界面节点和只读虚拟关系边。Next.js 应用的 BFF 不把 MAO 完整管理 API 转发给浏览器。

## 4. 数据格式

交互界面身份包含 `id`、`name`、`description`、`status`、`desiredStatus`、可选的活动发布标识、元数据和创建更新时间。发布包含源码 CAS 引用、Bun 或容器运行方式、入口清单、可选镜像摘要、发布人和发布时间。

绑定包含 `bindingId`、`interfaceId`、`businessSystemId`、`productionUnitId`、`role`、`access`、元数据和创建时间。`role` 为 `required` 或 `optional`，`access` 为 `read` 或 `control`。运行记录包含 interface generation、instanceRef、releaseId、观测状态、运行错误、下次检查时间和更新时间。`ready` 运行记录可以包含 `publicEndpoint`。它必须来自发布清单的显式部署地址，不能当作内部 supervisor endpoint 的别名。

图节点类型增加 `interactive_interface`。绑定边使用 `kind=interactive_interface`，并在 metadata 中携带 `virtual=true`、`interfaceId`、`bindingId`、`productionUnitId`、`role` 和 `access`。这类边是投影关系，不属于生产物料 DAG，也不能通过编排编辑器修改。

## 5. 行为

1. 创建交互界面时保持其独立身份。不能把交互界面伪装成生产单元、Operator 或 Machine。
2. 绑定时必须核对生产单元属于声明的业务系统，并拒绝重复绑定同一生产单元。
3. 运行时通过稳定的生产单元标识解析当前 primary Machine。Machine、instanceRef 或 API revision 发生变化时，旧调用必须失败关闭。
4. 交互界面读取可以聚合多个生产单元。必需绑定阻断时，交互界面进入 blocked 或 degraded，具体取决于绑定角色和当前策略。
5. 交互界面域状态与生产事实分开建模。当前仓库将两者都由 MAO Bun 控制面按不同表和合同持有，应用自己的草稿或偏好状态若引入则存入独立 PostgreSQL schema。应用状态不能覆盖控制面的生产运行、Machine 状态和回执。
6. 写操作使用 requestId 幂等。调用结果为 unknown 时保留原始请求和证据，必须先对账，不能自动重放外部效果。
7. Next.js Server Component 负责首屏读取，Route Handler 负责 HTTP、SSE、上传和回调，Server Action 只用于短小 mutation。每个服务端入口独立复查身份和权限。
8. 编排面板显示交互界面节点和虚拟曲线。虚拟曲线使用虚线、较低透明度和可读的状态文本，不改变生产图拓扑。交互界面内部的呈现由用户的具体业务任务决定。平台不提供默认 profile、页面骨架、导航、图表、控制按钮或业务文案。profile 名称仅在项目自行选择时作为标识，不能作为模板偏好。
9. 交互界面发布为一个 Next.js full-stack 应用版本。UI、BFF、服务端 Bridge 和界面状态访问部署在一个 Bun 进程或一个固定摘要容器中。
10. `InteractiveInterfaceSupervisor` 按 `desiredStatus` 监督活动 release。Bun release 使用受管本机进程，container release 使用固定镜像摘要和受控端口。入口、源码摘要、镜像摘要或健康检查无效时记录 `blocked` 与稳定错误，旧代次先停止后才能启动新代次。
11. 基线 Next.js 模板只提供空挂载点、Bridge、BFF、SSE、类型、状态工具和可选 primitives。没有发布内容时不渲染固定文字、默认导航、摘要卡、生产单元列表、操作面板或控制面板。需求不清晰时，开发代理必须先提出具体澄清问题，再按确认的业务独立定制发布内容。
12. 直接用户访问必须由部署清单的 `publicEndpoint` 与实际网关或端口映射共同提供。控制面不把内部 loopback `endpoint` 直接返回给浏览器，也不根据 `port` 自动拼接公开地址。编排图只在 `ready` 且存在 `publicEndpoint` 时显示可打开的用户访问入口。

## 6. 错误

无效身份、发布、绑定和运行输入分别返回稳定的 `INTERACTIVE_INTERFACE_*_INVALID` 错误。找不到交互界面、发布或绑定时返回对应的 `NOT_FOUND` 错误。跨业务系统或不存在的生产单元返回 `INTERACTIVE_INTERFACE_PRODUCTION_UNIT_NOT_FOUND`。

旧代次写入返回 `INTERACTIVE_INTERFACE_STALE_GENERATION`、`INTERACTIVE_INTERFACE_INSTANCE_STALE` 或 `INTERACTIVE_INTERFACE_API_STALE`。阻断绑定返回 `INTERACTIVE_INTERFACE_BINDING_BLOCKED`，交互界面本身不可用返回 `INTERACTIVE_INTERFACE_UNAVAILABLE`。控制面传输无法确认结果时必须保留 unknown 状态，不能返回成功。

## 7. 验收测试

- 验收：`backend/tests/interactive-interface.test.ts#interactive interface persists releases, bindings and fenced runtime`
- 验收：`backend/tests/interactive-interface.test.ts#interactive interface rejects binding to another system`
- 验收：`backend/tests/interactive-interface-bridge.test.ts#interactive interface bridge fences stale binding and instance generations`
- 验收：`backend/tests/interactive-interface-bridge.test.ts#interactive interface bridge authorizes and returns a machine result`
- 验收：`backend/tests/interactive-interface-bridge.test.ts#interactive interface bridge records idempotent writes through the mcp2cli ledger`
- 验收：`backend/tests/interactive-interface-bridge.test.ts#interactive interface bridge turns transport failures into unknown effects`
- 验收：`backend/tests/interactive-interface-routes.test.ts#interactive interface snapshot and operation routes expose scoped state`
- 验收：`backend/tests/interactive-interface-async-routes.test.ts#async interactive interface routes expose scoped snapshot, accepted control and SSE events`
- 验收：`backend/tests/interactive-interface-action-recovery.test.ts#interactive interface recovery claims one worker and preserves the request id`
- 验收：`backend/tests/interactive-interface-action-recovery.test.ts#interactive interface unavailable recovery reopens and later accepts the original request`
- 验收：`backend/tests/interactive-interface-action-recovery.test.ts#interactive interface unknown effects are terminal and never replayed`
- 验收：`backend/tests/interactive-interface-action-recovery.test.ts#Machine final receipt callback closes an accepted action and is idempotent`
- 验收：`backend/tests/interactive-interface-action-recovery.test.ts#async Machine final receipt callback applies the same identity fence`
- 验收：`backend/tests/interactive-interface-supervisor.test.ts#interactive interface supervisor blocks a running interface without an active release`
- 验收：`backend/tests/interactive-interface-supervisor.test.ts#interactive interface supervisor persists ready endpoint and fences generations`
- 验收：`backend/tests/interactive-interface-supervisor.test.ts#interactive interface supervisor records a stable blocked failure without a ready proof`
- 验收：`backend/tests/interactive-interface-supervisor.test.ts#interactive interface supervisor persists an explicit public endpoint separately from its loopback health endpoint`
- 验收：`backend/tests/interactive-interface-supervisor.test.ts#interactive interface supervisor rejects an insecure non-loopback public endpoint`
- 验收：`apps/interactive-interface/tests/contracts.test.ts#interactive interface contracts preserve binding identity and lifecycle state`
- 验收：`apps/interactive-interface/tests/components.test.ts#interactive interface surface localizes lifecycle and dependency states`
- 验收：`apps/interactive-interface/tests/components.test.ts#interactive interface surface exposes receipt and uncertainty feedback`
- 验收：`apps/interactive-interface/tests/routes.test.ts#Next.js BFF route contracts preserve no-store snapshot and reject malformed operations`
- 验收：`apps/interactive-interface/tests/routes.test.ts#Next.js operation route returns bridge receipt and no-store response`

实现变更还必须通过交互界面的 Next.js type check、production build、Route Handler 合同测试、Playwright 桌面与窄屏流程、键盘可访问性和 SSE 重连验证。它们属于应用工作区交付检查，不能用控制面单元测试替代。

## 8. 错误示范与正确示范

- 错误示范。浏览器直接请求 Machine URL，或者把 Machine token 放入 `NEXT_PUBLIC_*` 环境变量。
- 正确示范。浏览器请求 Next.js Route Handler，服务端 Bridge 复查绑定、Machine、instanceRef、API revision 和用户权限，再提交带 requestId 的控制调用。
- 错误示范。把交互界面虚拟边加入生产 DAG，并让图编辑器修改这条边。
- 正确示范。将虚拟边作为只读 projection 返回，真实绑定通过交互界面专属管理接口修改。
- 错误示范。请求超时后再次生成新的 requestId 直接执行写操作。
- 正确示范。保留原 requestId，先读取原始回执和外部证据，再由原始边界完成对账。

## 9. 风险与注意事项

Next.js 缓存不能跨用户、交互界面、业务系统或 Machine generation 共享生产状态。长任务不能占用页面请求，页面只提交请求并通过 SSE 或状态查询观察持久化进度。反向代理必须关闭 SSE 缓冲并限制请求大小和慢连接。

Apple Human Interface Guidelines 用于层级、导航、直接操作和反馈原则。Material 3 用于设计 token、自适应布局、组件状态和动效原则。WCAG 2.2 与 WAI-ARIA Authoring Practices 用于键盘、焦点、语义名称、动态区域和错误反馈验收。应用可以形成自己的视觉语言，但不能削弱这些可访问性和状态表达要求。

