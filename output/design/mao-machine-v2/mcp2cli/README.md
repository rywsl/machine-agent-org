# MAO mcp2cli · BunJS 三协议原型

这是独立的评审原型。目标是让同一个操作目录既能输出低频 CLI 命令，也能按项生成高频的原生 MCP 工具。三种上游协议都可以分到任一入口。已使用 Bun 1.5.0 验证，无需安装依赖、全局命令或提供真实凭据。

## 立即试用

在本目录打开 PowerShell 并运行以下命令。解压后的原型也能独立工作。

```powershell
bun --no-env-file mcp2cli.ts --demo doctor
bun --no-env-file mcp2cli.ts --demo sources
bun --no-env-file mcp2cli.ts --demo list
bun --no-env-file mcp2cli.ts --demo list orders --search inspect
bun --no-env-file mcp2cli.ts --demo describe orders.inspect
bun --no-env-file mcp2cli.ts --demo inside.history --id doc7
bun --no-env-file mcp2cli.ts --demo orders.inspect --id A42 --limit 2
bun --no-env-file mcp2cli.ts --demo reports.count
bun --no-env-file mcp2cli.ts policy desktop
bun --no-env-file mcp2cli.ts policy teaching
bun test --no-env-file ./review.test.ts
```

`--demo` 建立本机临时回环服务，Inside MCP 由另一个 Bun 进程通过 stdio 提供。来源连接生命周期跟随命令或 MCP 会话，写操作台账默认保存在当前目录 `.mao/mcp2cli.sqlite`。可用 `MAO_MCP2CLI_STATE` 指定持久状态目录。数据全是示例。不要把它用作具有真实授权的后台服务。

| 来源 | 原生 MCP 工具 | CLI 操作 |
| --- | --- | --- |
| Inside MCP | `inside.inspect` | `inside.history` |
| OpenAPI | `orders.status` | `orders.inspect`、`orders.draft` |
| GraphQL | `reports.report` | `reports.count`、`reports.draft` |

`doctor` 检查来源和发现路径，列出两种入口，仅用于原型诊断。`sources` 只显示来源摘要。`list`、`describe` 与直接调用均限定 CLI。`inside.inspect` 只在原生 MCP 中可用，从 CLI 调用会得到 `ACTION_NOT_AVAILABLE`。未授权的 `inside.admin` 在两处都不会出现。

## 输入、预演与写操作

参数可以用命名选项或 JSON 对象传入。字符串按原文解释，其他类型按 JSON 解析。输入与命令选项同名时使用 `--stdin`。带 `--dry-run` 时仍会读取清单、打开所选协议并做必要的发现，不调用目标业务操作。

```powershell
'{"id":"A42","body":{"title":"季度报告"}}' | bun --no-env-file mcp2cli.ts --demo call orders.draft --stdin --dry-run
$rev = (bun --no-env-file mcp2cli.ts --demo describe orders.draft | ConvertFrom-Json).result.revision
'{"id":"A42","body":{"title":"季度报告"}}' | bun --no-env-file mcp2cli.ts --demo orders.draft --stdin --apply --request-id example-1 --revision $rev
```

第二条业务命令只对演示回环服务提交临时草稿。默认需要 `--apply`、请求号和匹配的目录版本。调用者自行指定的标志仅适合可信开发环境。正式版必须替换成 MAO 校验的工位授权、审批和持久操作号。禁止将这些标志当作审批证明。

## 原生 MCP 模式

`bun --no-env-file mcp2cli.ts --demo serve` 会等待标准输入，按行读写 JSON-RPC。直接作为 MCP 子进程启动即可。以下示例从 PowerShell 发出一次完整请求。

```powershell
@(
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"review","version":"1"}}}'
  '{"jsonrpc":"2.0","method":"notifications/initialized"}'
  '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'
  '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"reports.report","arguments":{"id":"R44"}}}'
) | bun --no-env-file mcp2cli.ts --demo serve
```

工具直接以 `reports.report` 等具体名称注册。`tools/list` 属于发现阶段，名称已知时无需在每次执行前重复。原生写操作必须有宿主回调签发的有效操作号。独立 `serve` 没有审批宿主，因此默认拒绝原生写入。模拟授权路径见测试。原生 MCP 返回内容保留文本、结构化数据和图像块。

## 外部服务清单

非演示模式用环境变量 `MAO_MCP2CLI_MANIFEST` 指向可信管理员自行核对的 JSON 绝对路径。`version` 为 1。下列保留域名只用于展示格式。请勿直接加载来源不明的清单，stdio 的绝对路径会被作为本地程序启动。

```json
{
  "version": 1,
  "sources": [
    {
      "id": "editor",
      "machine": "project.editor",
      "protocol": "mcp",
      "url": "https://editor.example.invalid/mcp",
      "version": "2025-11-25",
      "allow": {
        "inspect": {"surface": "native", "effect": "read"},
        "history": {"surface": "cli", "effect": "read"}
      }
    },
    {
      "id": "orders",
      "machine": "inside.orders",
      "protocol": "openapi",
      "url": "https://orders.example.invalid/api",
      "spec": "./orders.yaml",
      "bearerEnv": "ORDERS_TOKEN",
      "allow": {"inspect": {"surface": "cli", "effect": "read"}}
    },
    {
      "id": "reports",
      "machine": "outside.reports",
      "protocol": "graphql",
      "url": "https://reports.example.invalid/graphql",
      "allow": {"report": {"surface": "native", "effect": "read", "fields": ["id", "title"]}}
    }
  ]
}
```

- MCP 可将 `url` 替换为 `argv` 数组，首个元素必须是获准可执行文件的绝对路径，参数也建议使用绝对路径。无 shell 拼接。子进程仅带必要的系统环境。HTTP 可用 HTTPS 或本机回环 HTTP，不跟随重定向。`bearerEnv` 只给 HTTP 指定凭据槽位，凭据本身不写进清单。只连接可信服务并使用测试数据。原型不提供完整的敏感输出过滤或进程沙箱。
- OpenAPI 以清单中的 URL 为服务根，忽略规范内的服务器替换。`spec` 接受相对清单位置的 JSON、YAML 文件或内联对象。仅发现明确授权的 `operationId`。GraphQL 使用内省得到根字段，返回对象需声明固定的选择字段。禁用内省的服务需要后续加入已发布的离线模式。
- 按 `source.operation` 区分同名工具。只有显式授权的操作才公开，新增的服务工具不会自动获得授权。`mcu / mao / crossdesk` 命名空间保留给系统。`policy` 查看 MAO 的建议映射，参数可为 `desktop / teaching / continuous / direct / transfer / browser / batch`。它只计算路由，不打开桌面、不授予权限。
- 命令默认输出一条 JSON，`--json` 也可显式指定。成功形如 `{"ok":true,"result":{"status":"returned","data":{}}}`，失败形如 `{"ok":false,"error":{"code":"STALE_REVISION"}}`。退出码 0 表示命令成功，1 表示拒绝或错误，3 表示待核对的写操作。工具返回成功仍需业务验收。

## 能力边界

| 协议或层次 | 原型已覆盖 | 正式接入还需要 |
| --- | --- | --- |
| MCP | stdio、HTTP JSON 与有限 SSE 响应，2025-11-25 初始化和 2026-07-28 无状态发现子集，工具分页和调用 | 双向请求、资源、提示词、订阅、授权续期、完整版本协商、并发取消和真实厂商互操作 |
| OpenAPI | 3.0/3.1，GET、POST、PUT、PATCH、DELETE，标量路径与查询参数、JSON 请求体、局部组件引用 | 复杂序列化、文件、鉴权方案映射、完整 JSON Schema、响应校验 |
| GraphQL | 内省、固定根字段、标量及部分列表变量、一层字段选择、查询与变更、部分失败检测 | 复杂输入、嵌套选择、离线模式、订阅、深度与成本限制 |
| 执行 | 两种展示入口、按来源选择、输入子集检查、修订核对、Bun SQLite 持久台账、租约、未知效果和重启后对账 | MAO backend ledger 的权限回调、凭据设施、跨节点仲裁、正式 Harness 与 MCU 适配 |

CLI 每次启动都重新发现所选来源。写操作使用 Bun SQLite 台账保存 requestId、来源代次、输入摘要、租约和回执。数据库启动时会为旧版原型执行可重启的列迁移。过期租约在同一事务内标记为 `expired`，把操作转为 `unknown` 并提升 epoch，再签发新租约。`unknown` 的错误码、证据摘要、对账号、核对者和对账摘要都会落盘。命令重启后会恢复 `returned`、`unknown` 和 `failed` 状态，未知效果必须先通过对账完成，已确定失败的请求不能再次 dispatch。相同 reconciliationId 与相同结果的重放返回原回执，结果变化会被拒绝。演示 HTTP 服务使用随机端口，演示修订有稳定的占位标识。正式清单的端点参与修订计算。回执丢失时不要盲目补发。生产宿主仍需要接入 backend 的权限回调、凭据设施和跨节点仲裁。

参考 [mcp2cli](https://github.com/knowsuchagency/mcp2cli) 的按需发现与命令设计。本原型用 BunJS 和 TypeScript 独立实现。整体架构见[评审页](../machine-lifecycle.html)或[Markdown](../machine-lifecycle.md)。
