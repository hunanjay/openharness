# OpenHarness Architecture

## Core Principle: Model-Visible ⟺ Logged

No hidden in-memory conversation array is maintained as the source of truth. Every input, assistant output, tool call, tool result, and compaction summary is appended to the `SessionLog`, and each model request projects its history from the log via `deriveMessages()`.

## Turn & Step Lifecycle

```text
turn/start
  claim next-turn / next-step input from Inbox
  step/start
    deriveMessages(sessionLog)
    stream LLM response
    assistant/message
    if tool_calls > 0:
      ToolExecutionPipeline (preExecute -> execute -> postExecute)
      tool/result* (committed in model order; missing results recovered on abort/error)
  step/end
  repeat step if tools ran or next-step queue is non-empty
turn/end (completed | max-tokens | aborted | error)
```

## Tool Concurrency & Safety

Tools default to `exclusive` (fail-closed). Only tools explicitly returning `isConcurrencySafe(args) === true` run in the parallel pool; exclusive tools act as barriers, and all results/side-context commit in original model-call order.
