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

## System prompts

Pass `system` to `run()` to configure the base prompt and ordered sections:

```ts
system: {
  basePrompt: 'You are a coding assistant.',
  includeRuntimeContext: true,
  variables: { language: 'Chinese' },
  sections: [
    { name: 'language', order: 10, text: 'Respond in {{language}}.' },
    { name: 'provider', order: 20, text: context => `Provider: ${context.provider}` },
  ],
  memoryFiles: ['AGENTS.md'],
}
```

Sections are sorted by order and then name and evaluated before each model request. `cwd`, `provider`, `model`, and explicitly supplied variables are available for interpolation; unknown variables and duplicate section names cause an error. Set `interpolate: false` for literal section text. Memory files are explicitly selected, read as literal text, and must come from trusted configuration; they are not automatically discovered or sandboxed. The actual assembled prompt is included in each recorded LLM response event.

## File tools

Bind file tools to a workspace when registering them. The local workspace applies the path sandbox; custom workspaces can implement `readFile` and `writeFile` for another environment.

```ts
const workspace = createLocalWorkspace('/path/to/workspace')
const tools = new ToolRegistry()
  .register(createReadFileTool(workspace))
  .register(createWriteFileTool(workspace))
```

For compatibility, `readFileTool` and `writeFileTool` still use the run's `cwd` (or the process directory). New code should bind a workspace explicitly. General-purpose tools only need the cancellation signal in their context.
