# Interactive interface design contract

This artifact is the implementation-facing design record for the MAO
`interactive_interface` domain. It constrains safety, state expression and
service boundaries while leaving the application free to choose the domain
visualization that best fits the production task.

## 1. Roles and top tasks

| Role | Top tasks | Allowed result |
|---|---|---|
| Viewer | inspect serving state, freshness, production-unit health and charts | read-only snapshot and event stream |
| Operator | inspect and submit an approved control operation for an allowed binding | queued, accepted, returned, failed or unknown receipt |
| Foreman | review degraded dependencies, reconcile an unknown effect and approve an eligible control | scoped control and reconciliation evidence |
| Administrator | publish the interface, manage bindings, configure runtime and review audit data | lifecycle and binding changes through MAO governance |

The browser never chooses a Machine endpoint or credential. The server-side
Bridge resolves the binding and current Machine generation for every request.

## 2. Lifecycle and dependency state matrix

| Interface / binding state | Meaning | UI treatment | Control policy |
|---|---|---|---|
| `draft`, `configuring`, `testing`, `approved`, `published` | lifecycle state owned by MAO | show lifecycle and last update | no control until a serving state permits it |
| `starting` | desired running state has no ready serving instance yet | progress label and freshness | queue or reject according to MAO response |
| `ready` | all required dependencies are usable | normal controls with scope | allow only authorized `control` bindings |
| `degraded` | optional dependency or runtime health is impaired | warning summary and affected binding | allow only operations whose contract permits degraded mode |
| `blocked` | required dependency, scope or generation is invalid | explicit blocking reason | fail closed |
| `stale` / `rebind_required` | Machine instance or API revision changed | show old and current identity | fail closed and require a fresh snapshot |
| `stopping`, `stopped`, `retired` | serving is ending or no longer valid | disable controls | fail closed |
| `pending` / `queued` | durable request accepted by MAO, with no Machine effect yet | show request identity and pending status | do not describe as success |
| `returned` / `applied` | explicit Machine or control-plane receipt | show receipt and result | terminal for this request |
| `failed` | explicit failure receipt | show reason and retry policy | no automatic external replay |
| `unknown` | external effect cannot be confirmed | show reconciliation required | retain original requestId and never generate a replacement replay |
| `cancelled` | durable request was cancelled before completion | show cancellation receipt | terminal unless a new governed request is created |

## 3. Binding and Machine Bridge contract

A controlled request carries `interfaceId`, `bindingId`, `productionUnitId`,
`machineId`, `instanceRef`, `apiRevision` and `requestId`. The Next.js
server-only Bridge calls only the MAO control-plane endpoint. The Bun control
plane resolves the primary Machine and, when it is ready, calls the Machine's
private `/api/interactive-interface/operations` endpoint with a private
instance proof.

Accepted Machine responses are explicit `accepted` or `returned`. A timeout,
connection loss, stale instance, non-success response or malformed response is
preserved as `unknown` or `failed` according to the control-plane error
contract. A queued action is a durable MAO request and is not a Machine effect.

The orchestration edge has `metadata.virtual = true`, is read-only, and never
enters the production material DAG. A graph editor must not create, delete or
reconnect this edge as a production relation.

## 4. API, authorization and idempotency

- Every Route Handler performs its own scope and authorization check.
- Browser-supplied actor headers are untrusted. The deployment maps the request
  to an authenticated server actor or an upstream-authenticated session before
  calling MAO.
- `requestId` is stable across retries and is the lookup key for durable action
  requests and receipts.
- A returned or applied receipt is terminal. A failed receipt is retained. An
  unknown receipt enters reconciliation and cannot be replayed with a new ID.
- SSE is scoped by interface and cursor. It disables proxy buffering and closes
  when the caller loses scope or the generation is retired.
- No browser bundle contains Machine URLs, Machine proofs, MAO database access,
  Vault references or control-plane credentials.

The current repository keeps production/interface facts and action ledgers in
the MAO Bun control-plane store. A separate PostgreSQL database is reserved for
future interface-owned drafts, preferences or application-specific state. If
such state is introduced, it must use a separate schema and never become the
source of production truth.

## 5. Visual tokens and component states

The current visual language uses the following tokens in `app/globals.css`.

| Token group | Values / rule |
|---|---|
| Surface | `--page`, `--surface`, `--surface-muted` |
| Ink | `--ink`, `--muted` |
| Status | `--good`, `--warning`, `--danger` plus text labels and dots |
| Accent | `--accent`, `--accent-soft` |
| Shape | 8px controls, 10px action cards, 16px content cards |
| Spacing | 8px base rhythm, 16px card grid gap, responsive page padding |
| Type | system UI stack with 12px eyebrow, 15px body and responsive h1 |

Every status uses text and a shape or icon in addition to color. Loading,
empty, degraded, blocked, pending, failed and unknown states are represented
as explicit card or status content. Focus remains visible for keyboard users.

### Presentation profiles and context capabilities

The interface selects a presentation profile from the user task. The supported
profiles are assistant, voice, backoffice, dashboard and custom. These names
describe interaction priorities rather than page templates. A profile can use
conversation, voice confirmation, tables, canvases, timelines or cards in any
combination.

The platform contract is expressed as composable context capabilities. Every
profile must provide an accessible place for lifecycle and serving state,
freshness, binding/dependency health, control scope and operation outcome.
Aggregate views must expose every included production unit or a direct
drill-down path. A profile does not have to show a sidebar, summary metrics,
production-unit list or operation panel. Those are optional compositions.

## 6. Wireframes

The following wireframes are profile-neutral planning shapes. They show context
capabilities and interaction boundaries without prescribing a shell.

Desktop at wide viewport

```text
+-----------------------------------------------------+
| 任务表面 / 对话 / 画布                       [就绪] |
| 生命周期 · 最近更新 · 当前代次 · 数据新鲜度         |
|                                                     |
| 主内容由所选 profile 决定                            |
|   assistant  对话上下文 + 可展开依赖证据             |
|   voice      可确认的范围、状态和回执                 |
|   backoffice 表格、筛选和审计                         |
|   dashboard  图表、指标和关联视图                     |
|   custom     经过评审的组合                           |
|                                                     |
| 绑定健康 / 生产单元明细 / 控制范围 / 回执可从上下文打开 |
+-----------------------------------------------------+
```

Narrow viewport

```text
+------------------------------------+
| 任务表面                     [就绪] |
| 生命周期 · 新鲜度 · 最近更新       |
|                                    |
| profile 主内容                    |
| 对话 / 语音确认 / 表格 / 画布       |
|                                    |
| [依赖健康] [范围说明] [回执]        |
|                                    |
| 每个聚合单元可展开查看 Machine、代次 |
+------------------------------------+
```

## 7. Deviations and rollback

Rendered reference examples are tracked with this contract. They are deliberately
low-fidelity planning artifacts. The current pair demonstrates an optional
dashboard profile. It is an example for review, not a required shell or layout.

- [Desktop reference](examples/interactive-interface-desktop.svg)
- [Narrow-screen reference](examples/interactive-interface-narrow.svg)

- The application uses the repository's existing control-plane state provider
  for production facts and action receipts. This is an intentional boundary
  decision, documented above, and avoids a second source of truth.
- The Next application is a single full-stack deployment. On Windows, the
  active `next.config.mjs` disables standalone output because Next.js 15's
  standalone copy step is not portable there. Linux and macOS retain
  standalone output. Rollback is to the prior image or commit and does not
  require a schema migration in the Next application.
- Any new control action must first add its success, failed, unknown,
  stale-generation and cancellation contract tests. If the Bridge contract or
  receipt semantics change, deploy the control-plane and Next image together,
  then verify the old image is still available for rollback.
