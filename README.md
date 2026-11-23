# OpenHarness

A minimal, thin-core TypeScript **Agent Harness**.

## Directory Structure

```text
src/
├── core/
│   ├── loop.ts          # Thin agent main loop (turn, policy, hooks, compaction)
│   ├── messages.ts      # Message / ContentBlock / Response types
│   └── events.ts        # EventBus + JSONL trace logging
├── providers/
│   ├── base.ts          # LLMProvider interface
│   └── replay.ts        # Keyless ReplayProvider for deterministic tests
├── tools/
│   ├── base.ts          # Tool interface + ToolRegistry (timeout, truncation, spill)
│   └── fs.ts            # Sandboxed read_file / write_file tools
├── context/
│   ├── builder.ts       # System prompt assembly + memory file injection
│   └── compaction.ts    # History compaction (maybeCompact)
├── safety/
│   ├── permissions.ts   # Policy interface + RulePolicy (allow / ask / deny)
│   └── sandbox.ts       # PathSandbox (cwd confinement)
├── extensions/
│   └── hooks.ts         # preTool / postTool / onStop hooks
├── state/
│   └── session.ts       # SessionStore persistence for resume
├── ui/
│   └── cli.ts           # HarnessUI confirmation / output interface
└── index.ts             # Public exports
```

## Quick Start

```sh
npm install
npm run typecheck
npm test
```
