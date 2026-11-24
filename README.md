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

## Core tools (pi-style)

OpenHarness provides the four core pi-agent tools (`read`, `write`, `edit`, `bash`). Bind file tools (`read`, `write`, `edit`) to a workspace when registering them, or use `createPiTools(cwd)` to register all four:

```ts
const workspace = createLocalWorkspace('/path/to/workspace')
const tools = new ToolRegistry()
  .register(createReadTool(workspace))
  .register(createWriteTool(workspace))
  .register(createEditTool(workspace))
  .register(createBashTool({ cwd: '/path/to/workspace' }))
```

- `read`: Read UTF-8 file contents, with optional 1-indexed `offset` and `limit` line slicing.
- `write`: Create or overwrite UTF-8 files (automatically creating parent directories within the sandbox).
- `edit`: Replace an exact, unique occurrence of `oldText` with `newText` (fails if `oldText` is missing or ambiguous, and preserves CRLF/LF line endings).
- `bash`: Execute shell commands in the workspace directory with cooperative abort/process-group termination and stdout/stderr capture.

For compatibility, `createReadFileTool`, `createWriteFileTool`, `createEditFileTool`, `readFileTool`, and `writeFileTool` remain available. New code should bind a workspace explicitly.

## Runtime boundaries

Messages currently support text, thinking, tool calls and text tool results; image, audio, files and structured tool results are not supported and are rejected instead of being silently dropped. Session store adapters must persist each `appendEvent` call before returning. The web server allows one active run per session in a single process and checks local request origins; this is not multi-user authentication or a cross-process lock. Compaction uses `LLMProvider.countInputTokens` when provided; otherwise its input-token threshold is approximate. A provider counter can be synchronous or asynchronous, must include the serialized system prompt, messages and tool schemas, and must label estimates as inexact. Callers must set the input budget after reserving output space. A failed compaction only falls back to the original input when an exact provider count confirms it fits. For the official `deepseek-flash` and `deepseek-v4-pro` routes, the default pressure threshold reserves output space and headroom from the model context window; explicit compaction options override it. Volcengine uses its Messages token-count API when the default endpoint is configured; its result is an estimate for the Chat Completions request. DeepSeek and Qwen currently use a local byte-based estimate, not their exact tokenizers. Requests to a remote token-count API include the system prompt, messages and tools.

## Local trace privacy and retention

Session snapshots and trace events may contain full prompts, model responses, tool arguments, tool output, and secrets present in those values. They are stored locally without automatic redaction or expiration so that sessions can be resumed and traces inspected. Delete a session in the UI or API to remove its current SQLite records; deletion is not guaranteed to securely erase SQLite WAL files, backups, exported JSONL files, or data already sent to a model provider. The JSONL store retains its events until its session file is deleted, and independently configured EventBus traces and spilled tool output must be removed separately.

New SQLite database, JSONL trace/session and spill files are created with owner-only permissions on POSIX systems; existing files keep their existing permissions, and platform or filesystem behavior can differ. Keep the storage directory and backups private. Do not put credentials in prompts or tool arguments unless you intend them to be stored and sent to the provider.

## Session storage

`SessionPersistence` covers session snapshots, event writes and trace listing. The built-in SQLite and JSONL implementations share the same contract. The web server defaults to SQLite; an embedding application can pass an implementation to `createHarnessServer(storage)`. A session handle only accepts writes for its bound session ID. Storage methods are currently synchronous, so a network-backed implementation needs a future asynchronous contract rather than blocking the event loop.
