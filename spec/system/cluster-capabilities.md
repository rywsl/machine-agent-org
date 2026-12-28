# 集群能力投影

## 1. 目的与范围

本组件登记由另一个 MAO 节点提供的 MCP、OpenAPI 或 GraphQL 能力。投影只携带 Machine、运行时、来源修订、来源代次和生命周期引用。中继地址和凭据保留在 registry 内部，公开目录不得泄露。

## 2. 依赖

- 实现：`backend/src/capabilities/cluster.ts#ClusterCapabilityRegistry`
- 实现：`backend/src/capabilities/cluster.ts#handleClusterCapabilityApi`
- 实现：`backend/src/capabilities/cluster.ts#clusterCapabilityProvider`
- 实现：`backend/src/capabilities/cluster.ts#httpClusterCapabilityRelayClient`
- 实现：`backend/src/capabilities/cluster-resolver.ts#registryBackedClusterCapabilityResolver`
- 实现：`backend/src/capabilities/cluster-resolver.ts#guardedClusterCapabilityTargetResolver`
- 实现：`backend/src/capabilities/cluster-resolver.ts#inProcessClusterCapabilityRelayClient`
- 实现：`backend/src/capabilities/cluster-target-directory.ts#ClusterCapabilityTargetDirectory`
- 实现：`backend/src/capabilities/cluster-target-directory.ts#ClusterCapabilityTargetDirectory`
- 实现：`backend/src/capabilities/cluster-target-directory.ts#matchesClusterCapabilityTargetIdentity`
- 接线类型：`backend/src/capabilities/common.ts#ClusterCapabilityProjectionRef`

## 3. 接口

生产节点可以通过 `factory cluster node config` 生成并校验启动配置。命令接受 `--node-id`、`--cluster-id`、`--state-root`、`--listen HOST:PORT` 和重复的 `--peer NODE_ID=URL`，输出规范化 JSON。节点运行入口从 `MAO_NODE_ID`、`MAO_CLUSTER_ID`、`MAO_NODE_STATE_ROOT`、`MAO_NODE_HOST`、`MAO_NODE_PORT` 与 `MAO_NODE_PEERS` 读取同一配置。`GET /api/v1/cluster/node` 返回脱敏的节点身份和监听信息，供成员管理和健康检查使用。未知写入可以使用 `factory cluster reconcile ENDPOINT --payload FILE --auth-token TOKEN` 提交对账请求。CLI 只接受完整的 `/capabilities/reconcile` URL，载荷文件必须是 JSON 对象，凭据通过 Bearer 请求头传递。

`register` 建立或更新投影并返回一次性认证凭据，`heartbeat` 校验凭据并推进来源代次，`revoke` 撤销投影。`list` 返回脱敏目录，`listRelayRegistrations` 仅供受保护的 MAO 节点中继读取。租约接口提供单一 holder、epoch、期限和 token fencing。事件接口支持集群或投影筛选及游标读取。`clusterCapabilityProvider` 将 MCP、OpenAPI 和 GraphQL 投影接入统一 `Catalog`，使用受保护 resolver 获取完整投影元数据，不把 relay 凭据写入 `Source`。

同步和异步 `createApp` / `createAsyncApp` 都接受 `clusterCapabilityTargetDirectory`。目录中的注册绑定 active Machine、runtime、source、修订、代次、生命周期和目录摘要，撤销或过期投影不得注册。`ready` 回调在每次 relay 操作前执行。显式 `clusterCapabilityTargetResolver` 优先级更高，便于已有宿主逐步迁移。替换和撤销会先切断旧绑定，再关闭旧 Provider。

## 4. 数据格式

投影以 `projectionId` 标识，绑定 `clusterId`、`nodeId`、`machineId`、`runtimeId`、`sourceId`、协议、`sourceRevision`、`sourceGeneration`、`catalogDigest`、`lifecycleRef`、暴露表面、连接代次和心跳期限。`Source.clusterProjection` 只保存这些受控引用，不保存 URL、Bearer token 或授权回调。

## 5. 行为

1. 连接地址必须为 HTTPS 或本机回环 HTTP，投影凭据只出现在内部 relay listing。
2. 来源修订、来源代次、生命周期引用、中继地址或表面变化会推进 `connectionEpoch` 并清理旧租约。
3. 一个投影同一时间只有一个活动写租约。旧 epoch、错误 holder 或错误 token 均被拒绝。
4. 节点撤销和心跳过期由同一个集群成员边界联动处理。节点撤销会终止该节点拥有的 CrossDesk 桌面投影、能力投影和写租约，旧凭据不能继续中继。节点心跳过期会把桌面投影标记为 revoked、能力投影标记为 expired，并清理租约。节点恢复后必须重新登记投影，重新登记会推进 connection epoch，旧 relay、旧桌面写租约和旧来源引用继续失败关闭。上述变化均写入各自事件台账，事件可按集群或投影游标读取。
5. Relay 在每次目录、调用、资源或提示词请求前复核 projection、source revision、source generation、catalog digest、lifecycleRef 和 connection epoch。写调用必须持有当前能力租约。
   写调用获得的租约由 HTTP 和进程内 relay client 在长调用期间自动续期。续期失败会停止自动提交并把外部效果标为待核对，禁止盲目重放。
6. 写调用按 `projectionId + requestId` 保存目标节点回执。已完成请求只返回原结果，未确定请求返回 reconciliation-required，禁止自动重放。
7. `unknown` 写入必须通过 `/api/v1/capabilities/reconcile` 或 `/api/async/capabilities/reconcile` 完成。对账请求必须绑定原始 request、action、input digest、source generation、connection epoch、catalog digest 和 lifecycle 引用，并持久化原始租约围栏、reconciliation ID、evidence digest、reconciler ID 及最终回执。相同对账请求只回放同一回执，不同结论拒绝写入。`factory cluster reconcile` 提供 CLI 入口。对账要求投影仍为 active。进程在写入 `pending` 台账后崩溃时，后续对账会在原始租约仍有效期间返回 `CLUSTER_CAPABILITY_RECONCILIATION_PENDING`，待该租约过期或被新 epoch 围栏后将 `pending` 原子提升为 `unknown` 再校验回执，避免并发中的旧调用覆盖对账结果。投影已过期或撤销时旧 unknown 会继续保持不确定，是否由 sweep 生成失败终态或等待节点重连需要部署策略决定。
8. 本阶段提供 AsyncStateDatabase 本地实现、双节点进程内 fixture 和多个真实 Bun 子进程的本机回环 HTTP harness。进程级 harness 使用独立 SQLite 根目录、独立 HTTP 端口，并验证 CrossDesk 桌面投影、默认观看、显式接管/交还、MCP 写租约、调用回执、生产 `startServer`/`startAsyncServer` 能力 relay、节点重启恢复、节点故障清理和旧来源代次 fencing。它是自包含的真实多 MAO 进程网络验收，仍不等同于跨物理主机公网部署。
9. 目标节点使用 `ClusterCapabilityTargetDirectory` 维护 Machine、runtime 和 source 的进程内 provider 绑定。`register`、`replace` 和 `revoke` 均按完整投影身份围栏。替换会先安装新绑定，再关闭旧 provider，因此旧代次立即失败关闭。每次 `resolve` 都执行 ready callback，回调返回 false 或抛错时均失败关闭。
10. Workbench 将本机和集群 CrossDesk surface 合并为同一组 desktop tabs。内置浏览器启用后工作台默认显示，不再提供单独的显示开关。工作台默认只读，只有收到当前 generation 的显式 takeover challenge 才能写入，handback 后旧 token 立即失效。Windows、macOS 和 Linux 使用各自平台标题，桌面控制启用后可通过 `/workspace` 读取桌面 tab。

## 6. 错误

常见错误包括 `CLUSTER_CAPABILITY_INVALID`、`CLUSTER_CAPABILITY_FORBIDDEN`、`CLUSTER_CAPABILITY_NOT_FOUND`、`CLUSTER_CAPABILITY_LEASE_HELD`、`CLUSTER_CAPABILITY_LEASE_INVALID`、`CLUSTER_CAPABILITY_LEASE_STALE`、`CLUSTER_CAPABILITY_EVENT_INVALID`、`CLUSTER_CAPABILITY_RECONCILIATION_REQUIRED`、`CLUSTER_CAPABILITY_RECONCILIATION_INVALID`、`CLUSTER_CAPABILITY_RECONCILIATION_EVIDENCE_INVALID`、`CLUSTER_CAPABILITY_RECONCILIATION_CONFLICT`、`CLUSTER_CAPABILITY_OPERATION_FAILED`、`CLUSTER_CAPABILITY_TARGET_UNAVAILABLE`、`CLUSTER_CAPABILITY_TARGET_STALE`、`CLUSTER_CAPABILITY_TARGET_ALREADY_REGISTERED`、`CLUSTER_CAPABILITY_TARGET_INVALID`、`CLUSTER_CAPABILITY_LIFECYCLE_UNAVAILABLE`、`CLUSTER_CAPABILITY_TARGET_CLOSE_FAILED` 和 `CLUSTER_CAPABILITY_TARGET_DIRECTORY_CLOSED`。`CLUSTER_CAPABILITY_TARGET_INVALID` 也用于拒绝 revoked 或 expired 投影注册。

## 7. 验收测试

- 验收：`backend/tests/cli.test.ts#cluster node config validates and normalizes production node startup settings`
- 验收：`backend/tests/cluster-cli.test.ts#cluster reconcile CLI posts the payload to the reconcile endpoint`

- 验收：`backend/tests/capability-registry.test.ts#capability registry accepts a reviewed cluster projection without relay credentials`
- 验收：`backend/tests/capability-registry.test.ts#cluster capability registry persists redacted projections, heartbeats and revocation`
- 验收：`backend/tests/capability-registry.test.ts#cluster capability registry fences one write lease and records event cursor`
- 验收：`backend/tests/capability-registry.test.ts#cluster capability fixture API keeps relay credentials behind the protected listing`
- 验收：`backend/tests/cluster-capability-relay.test.ts#cluster projection relays mcp through the unified Catalog`
- 验收：`backend/tests/cluster-capability-relay.test.ts#cluster projection relays openapi through the unified Catalog`
- 验收：`backend/tests/cluster-capability-relay.test.ts#cluster projection relays graphql through the unified Catalog`
- 验收：`backend/tests/cluster-capability-relay.test.ts#cluster relay fences catalog digest, connection epoch and write lease`
- 验收：`backend/tests/cluster-capability-relay.test.ts#HTTP cluster relay covers catalog, lease lifecycle and stale or revoked fencing`
- 验收：`backend/tests/cluster-capability-relay.test.ts#node heartbeat loss expires capability projections and reconnect advances epoch`
- 验收：`backend/tests/cluster-capability-relay.test.ts#cluster reconciliation promotes a crash-window pending write after lease fencing`
- 验收：`backend/tests/cluster-capability-relay-race.test.ts#late in-flight relay completion cannot overwrite a reconciled pending receipt`
- 验收：`backend/tests/cluster-capability-relay.test.ts#cluster unknown writes reconcile with bound evidence and replay a durable receipt`
- 验收：`backend/tests/cluster-capability-resolver.test.ts#registry-backed resolver traverses a local two-node relay for tools, resources and prompts`
- 验收：`backend/tests/cluster-capability-resolver.test.ts#registry-backed resolver fails closed on stale and revoked projections`
- 验收：`backend/tests/cluster-capability-target-directory.test.ts#target directory fails closed for an unregistered projection`
- 验收：`backend/tests/cluster-capability-target-directory.test.ts#target directory rejects revoked and expired registrations`
- 验收：`backend/tests/cluster-capability-target-directory.test.ts#target directory requires an exact machine/runtime/source identity`
- 验收：`backend/tests/cluster-capability-target-directory.test.ts#target directory snapshots projection metadata until an explicit replace`
- 验收：`backend/tests/cluster-capability-target-directory.test.ts#target directory fails closed when the runtime is not ready`
- 验收：`backend/tests/cluster-capability-target-directory.test.ts#replace fences the old projection before closing its provider`
- 验收：`backend/tests/cluster-capability-target-directory.test.ts#an in-flight readiness probe cannot return a revoked or replaced provider`
- 验收：`backend/tests/cluster-capability-target-directory.test.ts#revoke removes the target and closes its provider`
- 验收：`backend/tests/cluster-capability-target-directory.test.ts#close shuts down every provider and permanently fences the directory`
- 验收：`backend/tests/cluster-network-process.test.ts#real Bun MAO processes share CrossDesk desktops and fenced MCP capabilities over HTTP`
- 验收：`backend/tests/cluster-network-server.test.ts#startServer persists CrossDesk projection and lease across restart`
- 验收：`backend/tests/cluster-network-server.test.ts#startAsyncServer exposes the same durable CrossDesk node entry`
- 验收：`backend/tests/cluster-network-server.test.ts#projection source keeps healthy peer and clears after total outage`
- 验收：`backend/tests/cluster-network-server.test.ts#real server membership routes register heartbeat list and revoke a second MAO node`
- 验收：`backend/tests/cluster-network-server.test.ts#production MAO processes expose fenced capability relay over HTTP`
- 验收：`backend/tests/cluster-node-http.test.ts#cluster node HTTP routes protect membership and heartbeat credentials`
- 验收：`backend/tests/cluster-node-registry.test.ts#cluster node registry protects invite registration, heartbeat and reconnect`
- 验收：`backend/tests/cluster-node-registry.test.ts#cluster node registry marks heartbeat timeout suspect and rejects stale or split-brain projection claims`
- 验收：`backend/tests/cluster-node.test.ts#cluster node config resolves identity, state root and peers`
- 验收：`backend/tests/cluster-node.test.ts#cluster node identity persists lifecycle and defaults project projections`

## 8. 错误示范与正确示范

错误做法是把 relay URL、Bearer token 或任意应用端点写入 `Source`，或在来源代次变化后继续使用旧租约。正确做法是只保存投影引用，在目标 registry 中重新校验代次和生命周期后再取得租约。

## 9. 风险与注意事项

目标 resolver 可由宿主通过 `ClusterCapabilityTargetDirectory.asResolver()` 绑定 Machine runtime `ready`、应用生命周期和协议 Provider 的实际可用性。目录在每次 resolve 时复核 projection 的 Machine、runtime、source、revision、generation、lifecycle、catalog digest 和 connection epoch，旧代次不会继续访问 provider。`registryBackedClusterCapabilityResolver` 每次打开 Catalog 都重新读取本机受保护 registry，撤销、过期、代次变化或元数据冲突都会失败关闭。registry 会在 relay 调用前复核 lifecycleRef、runtime 身份、sourceRevision、sourceGeneration、catalogDigest 和 connectionEpoch，不会替目标 resolver 猜测 Machine 状态。
