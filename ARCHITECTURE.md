# OpenHarness Architecture

The web server uses SQLite for sessions and trace events. Each event and its corresponding message snapshot update are committed in one transaction. The local JSONL session store remains available as an alternative. Editing or retrying saves a new snapshot while retaining previous trace events.

On recovery, an assistant tool call without a recorded result receives an error result indicating that execution may have happened. Existing results are retained in model-call order. Failed and stopped runs record an end event when the process can do so; an abrupt process exit can leave a run without one.

This is a local, single-process implementation. It does not yet serialize concurrent runs for the same session, resume a run automatically at the point of interruption, preserve partial model streams, or provide transactional guarantees for external tool side effects. Context compaction uses the configured provider to summarize a tool-balanced prefix and persists the resulting checkpoint. Token pressure is estimated only when a caller configures a threshold.

Tool arguments are validated against their registered JSON Schemas. Tool cancellation and timeout are cooperative: a tool that ignores its abort signal can keep running, and the harness waits for it rather than assuming side effects stopped. The path sandbox checks existing symlinks, but is not an OS security boundary: concurrent filesystem changes between validation and access can still escape it. Use process or OS isolation for untrusted tools or workspaces.

Run events record completion, failure or cancellation and elapsed time. Model calls emit start and response/error events with elapsed time. Tool approval decisions are recorded before execution; tool start and result/error events measure execution and hooks separately from policy and approval waiting. A rejected tool has no execution span. These events describe serial calls; they are not yet a contract for parallel execution or multimodal data.
