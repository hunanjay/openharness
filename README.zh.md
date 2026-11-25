<div align="center">

# OpenHarness

### 极薄核心、基于事件溯源的 TypeScript Agent Harness。

Turn 循环、KV-Cache 友好的上下文工程、有界并发工具调度、崩溃自愈的 SQLite 状态恢复，以及三花主题 Web 控制平面。

[English](README.md) · [中文文档](README.zh.md)

[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-1C1917?style=flat-square)](tsconfig.json)
[![Node.js](https://img.shields.io/badge/Node.js-22%2B-B4652E?style=flat-square)](package.json)
[![Runtime Deps](https://img.shields.io/badge/Runtime_Deps-1_(ajv)-1C1917?style=flat-square)](package.json)
[![Companion](https://img.shields.io/badge/MCP_Gateway-oh--mcp-B4652E?style=flat-square)](https://github.com/hunanjay/oh-mcp)

</div>

---

## 为什么做 OpenHarness？

大多数 Agent 框架在跑通第一次可靠的工具调用之前就已经被层层抽象淹没了。**OpenHarness** 将核心主循环控制在 250 行以内，把精力集中在真实 Agent 运行时最容易出错的底层边界上：

- **极薄核心，诚实的异常语义**：明确区分 `completed`、`max_turns`、`max_tokens`、`stopped` 和 `failed`。达到 `max_tokens` 截断的工具调用绝不执行；工具超时采用协作式等待并明确标记副作用可能已发生。
- **事件溯源与崩溃自愈**：每次 `run/start`、`llm/response`、`tool/result`、`context/compact` 和 `run/end` 均通过单事务写入 SQLite（或 JSONL）。进程异常中断后恢复时，自动按模型调用顺序为未闭合的 `tool_use` 补齐错误占位结果，确保对话序列永远合法。
- **KV-Cache 友好的上下文工程**：静态 `basePrompt`、有序 `sections` 和 `memoryFiles` 固定在前缀；动态 `runtime_context`（`current_datetime`、`timezone`）注入到提示词最末尾，且默认不泄漏内部 `session_id`。
- **工具链完整的上下文压缩**：按消息数或模型输入预算触发摘要压缩，切分历史时严格保证不会把 `tool_use` 和对应的 `tool_result` 拆开。
- **Pi 风格核心原语 + 有界并发调度**：内置 `read`（支持 `offset`/`limit` 分页）、`write`、`edit`（唯一匹配 + CRLF 保留）和 `bash`（进程组清理）。只读工具进入有界并发池（`maxParallelToolCalls`）并行执行，写/副作用工具作为串行屏障，结果严格按模型调用顺序提交。
- **双运行模式 & 本地工作区管理**：支持 `ask_for_approve`（按策略 + HITL 人工审批）与 `full_access`（全工具免审批直通），支持绑定本机真实项目目录作为持久化 Workspace。
- **解耦的 MCP 生态接入**：通过约 75 行的超薄 `McpGatewayClient` 对接独立网关 [**oh-mcp**](https://github.com/hunanjay/oh-mcp)，让外部 MCP 工具无缝复用 `ToolRegistry`、`Policy`、HITL 与 Trace。

---

## 系统架构

```text
  User / Web 控制台 (http://127.0.0.1:3090)
         │
         ▼
  ┌─────────────────────────────────────────────────────────────────────┐
  │                      Core Loop (src/core/loop.ts)                   │
  │  buildSystemPrompt ─► maybeCompact ─► runProvider (SSE / Complete)  │
  │          ▲                                       │                  │
  │          │         ┌─────────────────────────────▼───────────────┐  │
  │          └─────────┤  executeToolBatch (Rolling Pool + Barrier)  │  │
  │                    └────────┬──────────────────────────┬─────────┘  │
  └─────────────────────────────┼──────────────────────────┼────────────┘
                                │                          │
                 ┌──────────────▼─────────┐      ┌─────────▼──────────────┐
                 │  Built-in Pi Tools     │      │  McpGatewayClient      │
                 │  read · write · edit   │      │  (src/tools/mcp.ts)    │
                 │  bash (PathSandbox)    │      └─────────┬──────────────┘
                 └────────────────────────┘                │ HTTP REST
                                                           ▼
                                                ┌─────────────────────────┐
                                                │  oh-mcp Gateway (:4090) │
                                                │  stdio / Streamable HTTP│
                                                └─────────────────────────┘
```

---

## 快速开始

> **环境要求**：Node.js 22+（使用内置 `node:sqlite`）

```sh
# 1. 安装依赖
npm install
npm --prefix web install

# 2. 类型检查 & 运行全部测试
npm run typecheck
npm test

# 3. 构建后端与前端资源
npm run build
npm run build:web

# 4. 启动 OpenHarness Web 控制台 (http://127.0.0.1:3090)
npm run web
```

如需同时管理外部 MCP Server，在另一个终端启动 [**oh-mcp**](https://github.com/hunanjay/oh-mcp)（默认端口 `4090`）：

```sh
cd ../oh-mcp && npm start
```

---

## 代码嵌入示例

```ts
import {
  DeepSeekProvider,
  McpGatewayClient,
  RulePolicy,
  ToolRegistry,
  createPiTools,
  run,
} from 'openharness'

const tools = new ToolRegistry()
for (const tool of createPiTools('/path/to/workspace')) {
  tools.register(tool)
}

// 可选：从 oh-mcp 网关挂载外部 MCP 工具
const gateway = new McpGatewayClient({ baseUrl: 'http://127.0.0.1:4090' })
for (const tool of await gateway.listTools()) {
  tools.register(tool)
}

const result = await run({
  task: '阅读 README.md 并总结核心架构。',
  cwd: '/path/to/workspace',
  provider: new DeepSeekProvider({
    apiKey: process.env.DEEPSEEK_API_KEY!,
    model: 'deepseek-flash',
    thinking: true,
  }),
  tools,
  policy: new RulePolicy({ allow: ['read'], defaultVerdict: 'ask' }),
  mode: 'ask_for_approve',
})
```

---

## 运行边界

- **仅支持文本消息**：当前支持 `text`、`thinking`、`tool_use` 与文本型 `tool_result`，遇到多模态或非文本结果会显式报错而不是静默丢弃。
- **协作式沙箱与取消**：`PathSandbox` 与 `AbortSignal` 超时属于应用层防护，不替代操作系统级容器隔离。
- **本地单进程服务**：内置 Web 服务校验本地 `Host` / `Origin` / `Sec-Fetch-Site`，并在单进程内阻止同一 Session 的并发运行。

---

## License

MIT
