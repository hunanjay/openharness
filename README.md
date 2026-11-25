<div align="center">

# OpenHarness

### A minimal, thin-core, event-sourced TypeScript Agent Harness.

Turn loop, KV-cache-friendly context engineering, bounded parallel tool execution, crash-safe SQLite recovery, and a tricolor Web Control Plane.

[English](README.md) · [中文文档](README.zh.md)

[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-1C1917?style=flat-square)](tsconfig.json)
[![Node.js](https://img.shields.io/badge/Node.js-22%2B-B4652E?style=flat-square)](package.json)
[![Runtime Deps](https://img.shields.io/badge/Runtime_Deps-1_(ajv)-1C1917?style=flat-square)](package.json)
[![Companion](https://img.shields.io/badge/MCP_Gateway-oh--mcp-B4652E?style=flat-square)](https://github.com/hunanjay/oh-mcp)

</div>

---

## Why OpenHarness?

Most agent frameworks drown in abstractions before you ship a single reliable tool call. **OpenHarness** keeps the core loop under 250 lines while solving the hard engineering edges that break real-world agents:

- **Thin Core, Honest Failure Semantics** — Distinguishes `completed`, `max_turns`, `max_tokens`, `stopped`, and `failed`. Truncated tool calls are never executed; timed-out tools wait cooperatively and warn about possible side effects.
- **Crash-Safe Event Sourcing** — Every `run/start`, `llm/response`, `tool/result`, `context/compact`, and `run/end` is committed to SQLite (or JSONL) in a single transaction. On recovery, interrupted `tool_use` calls receive synthetic error results in model-call order so sessions always resume cleanly.
- **KV-Cache-Friendly Context Engineering** — Static `basePrompt`, ordered `sections`, and `memoryFiles` stay at the prefix; dynamic `runtime_context` (`current_datetime`, `timezone`) is appended at the very end without leaking internal `session_id` metadata.
- **Tool-Balanced Compaction** — Summarizes older history prefixes without ever splitting a `tool_use` from its `tool_result`, triggered by message count or provider token budgets.
- **Pi-Style Core Primitives + Bounded Concurrency** — Built-in `read` (with `offset`/`limit`), `write`, `edit` (unique match + CRLF preservation), and `bash` (process-group cleanup). Read-only tools run concurrently in a bounded rolling pool (`maxParallelToolCalls`), while side-effect tools act as serial barriers.
- **Dual Run Modes & Workspace Binding** — Switch between `ask_for_approve` (HITL approval + `RulePolicy`) and `full_access` per run, and bind local project directories as persistent SQLite-tracked workspaces.
- **Seamless MCP Gateway Integration** — Connects to [**oh-mcp**](https://github.com/hunanjay/oh-mcp) via a ~75-line `McpGatewayClient`, bringing external `stdio` and `Streamable HTTP` MCP tools directly into `ToolRegistry`, `Policy`, HITL, and Traces.

---

## Architecture

```text
  User / Web UI (http://127.0.0.1:3090)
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

## Directory Structure

```text
src/
├── core/
│   ├── loop.ts             # Thin agent loop, run modes (full_access / ask_for_approve), parallel tool batcher
│   ├── messages.ts         # Message / ContentBlock / Response types & strict text-only assertions
│   └── events.ts           # EventBus + JSONL trace logging
├── providers/
│   ├── base.ts             # LLMProvider contract + runProvider streaming wrapper
│   ├── anthropic.ts        # Anthropic Messages API (/v1/messages)
│   ├── deepseek.ts         # DeepSeek Native Messages API (thinking blocks & effort control)
│   ├── openai.ts           # OpenAI-compatible (OpenAI / DeepSeek / Volcengine Ark / Qwen)
│   └── replay.ts           # Keyless deterministic ReplayProvider for offline tests
├── tools/
│   ├── base.ts             # ToolRegistry (Ajv schema validation, cooperative timeout, truncation & spill)
│   ├── fs.ts               # Pi-style tools: read, write, edit, bash + Workspace abstraction
│   └── mcp.ts              # Thin McpGatewayClient bridging oh-mcp into ToolRegistry
├── context/
│   ├── builder.ts          # Ordered system prompt assembly + trailing runtime_context JSON
│   └── compaction.ts       # Tool-balanced prefix compaction + provider token budgets
├── safety/
│   ├── permissions.ts      # Policy interface + RulePolicy (allow / ask / deny)
│   └── sandbox.ts          # PathSandbox (lexical + realpath symlink confinement)
├── state/
│   ├── session.ts          # SessionPersistence contract + JSONL SessionStore
│   ├── sqlite-session.ts   # Transactional SQLite session & trace persistence (node:sqlite)
│   ├── workspaces.ts       # SQLite workspace registry (local directory binding & live status)
│   └── credentials.ts      # Local API key store (0600 permissions + env fallback + masking)
└── web/
    └── server.ts           # Local HTTP + SSE server, HITL approval, MCP Control Plane proxy
web/                        # React + Vite + Tailwind Web Console (Tricolor Guinea Pig theme)
```

---

## Quick Start

> **Requires:** Node.js 22+ (uses built-in `node:sqlite`)

```sh
# 1. Install dependencies
npm install
npm --prefix web install

# 2. Typecheck & run all 11 test suites
npm run typecheck
npm test

# 3. Build backend & web UI
npm run build
npm run build:web

# 4. Start OpenHarness Web Console (http://127.0.0.1:3090)
npm run web
```

To use external MCP servers alongside OpenHarness, start [**oh-mcp**](https://github.com/hunanjay/oh-mcp) in parallel on port `4090`:

```sh
cd ../oh-mcp && npm start
```

---

## Embedded Usage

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

// Optional: mount external tools from oh-mcp gateway
const gateway = new McpGatewayClient({ baseUrl: 'http://127.0.0.1:4090' })
for (const tool of await gateway.listTools()) {
  tools.register(tool)
}

const result = await run({
  task: 'Inspect README.md and summarize the architecture.',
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

## Runtime Boundaries

- **Text-Only Messages**: Currently supports `text`, `thinking`, `tool_use`, and text `tool_result` blocks; multimodal payloads are explicitly rejected rather than silently dropped.
- **Cooperative Cancellation**: `PathSandbox` and `AbortSignal` timeouts are cooperative application-layer guards, not OS-level container isolation.
- **Local Single-Process Server**: The built-in Web server enforces local `Host` / `Origin` / `Sec-Fetch-Site` checks and prevents overlapping runs on the same session within one process.

---

## License

MIT
