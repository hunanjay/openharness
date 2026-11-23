# OpenHarness Architecture

Each session has one append-only JSONL log under `.openharness/sessions/`. The log is the source for both the conversation and trace views. It records run events with model inputs and outputs, tool decisions and results, and compacted message state. Editing or retrying appends a checkpoint rather than deleting earlier trace events.

`SessionStore.load()` projects messages from the log. If a run stops after a tool call but before all results are recorded, the projection supplies an error result for each missing call so a resumed model request has a complete tool-call sequence. This does not mean the tool did not run: its side effects may have happened before interruption.

The core loop writes session events before notifying other listeners. The web server streams those events to the browser and reads the trace list from the same logs. Session deletion removes its log. Credentials remain separate.

This is a local, single-process implementation. It does not yet serialize concurrent runs for the same session, recover partial log writes automatically, or provide transactional guarantees for external tool side effects. Context compaction uses the configured provider to summarize a tool-balanced prefix and persists the resulting checkpoint. Token pressure is estimated only when a caller configures a threshold.
