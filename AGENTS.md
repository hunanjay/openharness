# AGENTS.md

Guidance for coding agents working in **OpenHarness**.

## Project Overview

OpenHarness is a minimal, thin-core, event-sourced TypeScript Agent Harness targeting **Node.js 22+** (ESM, built-in `node:sqlite`, single runtime dependency `ajv`). It provides a turn/step agent loop, KV-cache-friendly prompt assembly, tool-balanced context compaction, bounded parallel tool execution, crash-safe SQLite/JSONL session persistence, external MCP & Subagent gateway bridges, and a local React Web Control Plane.

## Commands

Run from repo root:

```sh
npm run typecheck      # tsc --noEmit (strict TS check for src/)
npm test               # vitest run (11 test suites in tests/)
npm run build          # tsc -p tsconfig.json -> dist/
npm run build:web      # npm --prefix web run build -> web/dist/
npm run web            # tsx src/web/server.ts (default http://127.0.0.1:3090)
```

Before finishing code changes:
- Always run `npm run typecheck` and `npm test`.
- If modifying `web/`, also run `npm run build:web`.

## Repository Layout

```text
src/
├── index.ts                # Public library barrel exports
├── core/
│   ├── loop.ts             # Turn loop, RunMode (full_access / ask_for_approve), parallel tool batcher
│   ├── messages.ts         # Message / ContentBlock types & text-only assertions
│   └── events.ts           # EventBus + JSONL trace logging
├── providers/
│   ├── base.ts             # LLMProvider contract, runProvider, exponential backoff retry
│   ├── anthropic.ts        # Anthropic Messages API
│   ├── deepseek.ts         # DeepSeek Native Messages API (thinking & effort)
│   ├── openai.ts           # OpenAI-compatible (OpenAI / DeepSeek / Volcengine Ark / Qwen)
│   ├── messages-sse.ts     # Shared Messages-style SSE streaming helper
│   └── replay.ts           # Keyless deterministic ReplayProvider for offline tests
├── tools/
│   ├── base.ts             # ToolRegistry (Ajv schema validation, cooperative timeout, truncation/spill)
│   ├── fs.ts               # Built-in tools: read, write, edit, bash, glob, grep + Workspace abstraction
│   ├── mcp.ts              # McpGatewayClient bridging oh-mcp (default http://127.0.0.1:4090)
│   └── agents.ts           # AgentGatewayClient bridging oh-agents (default http://127.0.0.1:4091)
├── context/
│   ├── builder.ts          # Ordered system prompt sections, memoryFiles, trailing runtime_context
│   └── compaction.ts       # Tool-balanced prefix summarization + usage-calibrated token budgets
├── safety/
│   ├── permissions.ts      # Policy interface & RulePolicy (allow/ask/deny + argument-level matchers)
│   └── sandbox.ts          # PathSandbox (lexical + realpath symlink confinement)
├── state/
│   ├── session.ts          # SessionPersistence interface + JSONL SessionStore
│   ├── sqlite-session.ts   # Transactional node:sqlite store with incremental event folding
│   ├── workspaces.ts       # SQLite workspace registry
│   └── credentials.ts      # Local API key store (0600) + env fallback + masking
├── extensions/hooks.ts     # Tool/run lifecycle hooks
├── ui/cli.ts               # Minimal CLI helpers
├── utils/sse.ts            # Low-level SSE stream parser
└── web/server.ts           # Local HTTP + SSE server, HITL approval, MCP & Subagents Gateway proxy
web/                        # React 19 + Vite + Tailwind v4 Web Console
tests/                      # Vitest test suites
```

## Engineering Conventions & Invariants

- **ESM & Imports**: `package.json` uses `"type": "module"` and `tsconfig.json` uses `moduleResolution: "NodeNext"`. Always include `.js` extensions on relative imports in `src/` and `tests/`.
- **Strict TypeScript**: `strict`, `noImplicitAny`, `noUncheckedIndexedAccess`, and `exactOptionalPropertyTypes` are enabled. Conditionally spread optional properties instead of assigning `undefined`.
- **Minimal Dependencies**: Keep core runtime dependencies minimal (currently only `ajv` + Node.js built-ins). Do not add heavy abstractions or unnecessary packages to the core harness.
- **Honest Failure & Recovery Semantics**:
  - Preserve distinct run outcomes: `completed`, `max_turns`, `max_tokens`, `stopped`, and `failed`. Never execute truncated/incomplete tool calls.
  - Maintain `tool_use` / `tool_result` pairing in model-call order across crash recovery and context compaction; never split a tool call from its result.
  - Tool timeouts and cancellations are cooperative—do not assume side effects stopped if a tool ignores `AbortSignal`.
  - Messages are currently text-only (`text`, `thinking`, `tool_use`, text `tool_result`); reject unsupported multimodal payloads explicitly rather than dropping them silently.
- **Tool Concurrency**: Read-only tools (`read`, `glob`, `grep`, and tools marked parallel-safe) may run concurrently in a bounded rolling pool (`maxParallelToolCalls`), while side-effect tools act as serial barriers.
- **KV-Cache-Friendly Prompts**: Keep static `basePrompt`, ordered `sections`, and `memoryFiles` at the prefix; append dynamic `runtime_context` only at the end.
- **Persistence & Server Safety**:
  - SQLite session events and snapshot updates must stay transactional; incremental events between snapshots are folded on read to avoid write amplification.
  - Preserve local `Host` / `Origin` / `Sec-Fetch-Site` guards and single-process per-session concurrency locks in `src/web/server.ts`.
  - Default environment variables: `PORT` (`3090`), `MCP_GATEWAY_URL` (`http://127.0.0.1:4090`), `AGENT_GATEWAY_URL` (`http://127.0.0.1:4091`).
- **Testing**: Write deterministic, keyless tests using `ReplayProvider` and temporary directories. Keep `ARCHITECTURE.md` and `TODO.md` aligned when changing core contracts or runtime boundaries.
