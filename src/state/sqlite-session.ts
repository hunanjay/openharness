import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { assistantMessage, toolResultBlock, userText, type Message, type ToolResultBlock } from '../core/messages.js'
import {
  deriveSessionTitle,
  sanitizeSessionId,
  SessionStore,
  type SessionEvent,
  type SessionPersistence,
  type SessionSnapshot,
  type SessionStoreHandle,
  type SessionSummary,
} from './session.js'

interface SessionRow {
  session_id: string
  title: string
  messages_json: string
  message_count: number
  updated_at: number
  snapshot_event_id?: number
}

/**
 * SQLite-backed SessionPersistence plugin using Node's built-in `node:sqlite`.
 */
export class SqliteSessionPersistence implements SessionPersistence {
  private readonly db: DatabaseSync

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true })
      closeSync(openSync(dbPath, 'a', 0o600))
    }
    this.db = new DatabaseSync(dbPath)
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS sessions (
        session_id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        messages_json TEXT NOT NULL,
        message_count INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        snapshot_event_id INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_sessions_updated_at ON sessions(updated_at DESC);
      CREATE TABLE IF NOT EXISTS session_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        event_json TEXT NOT NULL,
        timestamp INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_session_events_sid ON session_events(session_id, timestamp);
    `)
    const cols = this.db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>
    if (!cols.some(c => c.name === 'snapshot_event_id')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN snapshot_event_id INTEGER NOT NULL DEFAULT 0')
      this.db.exec(`
        UPDATE sessions
        SET snapshot_event_id = COALESCE(
          (SELECT MAX(id) FROM session_events WHERE session_events.session_id = sessions.session_id),
          0
        )
      `)
    }
  }

  private maxEventId(safeId: string): number {
    const row = this.db
      .prepare('SELECT COALESCE(MAX(id), 0) AS max_id FROM session_events WHERE session_id = ?')
      .get(safeId) as { max_id: number } | undefined
    return Number(row?.max_id ?? 0)
  }

  private writeSnapshot(
    safeId: string,
    messages: readonly Message[],
    title: string,
    now: number,
    snapshotEventId: number,
  ): void {
    this.db
      .prepare(
        `INSERT INTO sessions (session_id, title, messages_json, message_count, created_at, updated_at, snapshot_event_id)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           title = excluded.title,
           messages_json = excluded.messages_json,
           message_count = excluded.message_count,
           updated_at = excluded.updated_at,
           snapshot_event_id = excluded.snapshot_event_id`,
      )
      .run(safeId, title, JSON.stringify(messages), messages.length, now, now, snapshotEventId)
  }

  save(sessionId: string, messages: readonly Message[], title?: string): void {
    const safeId = sanitizeSessionId(sessionId)
    const now = Date.now()
    const existing = this.loadRaw(safeId)
    const resolvedTitle = title ?? existing?.title ?? deriveSessionTitle(messages)
    this.writeSnapshot(safeId, messages, resolvedTitle, now, this.maxEventId(safeId))
  }

  private loadRaw(sessionId: string): SessionSnapshot | undefined {
    const safeId = sanitizeSessionId(sessionId)
    const row = this.db
      .prepare('SELECT session_id, title, messages_json, updated_at, snapshot_event_id FROM sessions WHERE session_id = ?')
      .get(safeId) as SessionRow | undefined
    if (!row) return undefined
    let messages = JSON.parse(row.messages_json) as Message[]
    let updatedAt = row.updated_at
    const tailRows = this.db
      .prepare('SELECT event_json, timestamp FROM session_events WHERE session_id = ? AND id > ? ORDER BY id ASC')
      .all(safeId, row.snapshot_event_id ?? 0) as Array<{ event_json: string; timestamp: number }>
    for (const r of tailRows) {
      const ev = JSON.parse(r.event_json) as SessionEvent
      messages = applySessionEvent(messages, ev)
      if (r.timestamp > updatedAt) updatedAt = r.timestamp
    }
    return {
      sessionId: row.session_id,
      title: row.title,
      messages,
      updatedAt,
    }
  }

  load(sessionId: string): SessionSnapshot | undefined {
    const snapshot = this.loadRaw(sessionId)
    if (!snapshot) return undefined
    return { ...snapshot, messages: closePendingTools(snapshot.messages) }
  }

  list(): SessionSummary[] {
    const rows = this.db
      .prepare('SELECT session_id, title, message_count, updated_at FROM sessions ORDER BY updated_at DESC')
      .all() as Array<Omit<SessionRow, 'messages_json'>>
    return rows.map(row => ({
      sessionId: row.session_id,
      title: row.title,
      messageCount: row.message_count,
      updatedAt: row.updated_at,
    }))
  }

  delete(sessionId: string): boolean {
    const safeId = sanitizeSessionId(sessionId)
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.prepare('DELETE FROM session_events WHERE session_id = ?').run(safeId)
      const info = this.db.prepare('DELETE FROM sessions WHERE session_id = ?').run(safeId)
      this.db.exec('COMMIT')
      return Number(info.changes) > 0
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  appendEvent(event: SessionEvent): void {
    const safeId = sanitizeSessionId(event.sessionId)
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const insertInfo = this.db
        .prepare('INSERT INTO session_events (session_id, event_json, timestamp) VALUES (?, ?, ?)')
        .run(safeId, JSON.stringify(event), event.timestamp)
      const eventId = Number(insertInfo.lastInsertRowid)
      const now = Date.now()

      if (event.type === 'context/compact') {
        const existingTitle = (
          this.db.prepare('SELECT title FROM sessions WHERE session_id = ?').get(safeId) as { title: string } | undefined
        )?.title
        const resolvedTitle = existingTitle ?? deriveSessionTitle(event.messages)
        this.writeSnapshot(safeId, event.messages, resolvedTitle, now, eventId)
      } else if (event.type === 'run/end') {
        const current = this.loadRaw(safeId)
        if (current) {
          this.writeSnapshot(safeId, current.messages, current.title ?? deriveSessionTitle(current.messages), now, eventId)
        }
      } else if (event.type === 'run/start') {
        const meta = this.db
          .prepare('SELECT title, message_count FROM sessions WHERE session_id = ?')
          .get(safeId) as { title: string; message_count: number } | undefined
        if (!meta) {
          const title = deriveSessionTitle([userText(event.task)])
          this.writeSnapshot(safeId, [], title, now, 0)
          this.db.prepare('UPDATE sessions SET message_count = 1, updated_at = ? WHERE session_id = ?').run(now, safeId)
        } else {
          // Ensure any prior interrupted tool call is accounted for in message_count before adding the new user turn.
          const current = this.loadRaw(safeId)!
          this.writeSnapshot(safeId, current.messages, meta.title, now, eventId)
        }
      } else if (event.type === 'llm/response') {
        this.db
          .prepare('UPDATE sessions SET message_count = message_count + 1, updated_at = ? WHERE session_id = ?')
          .run(now, safeId)
      } else if (event.type === 'tool/result') {
        const prev = this.db
          .prepare('SELECT event_json FROM session_events WHERE session_id = ? AND id < ? ORDER BY id DESC LIMIT 1')
          .get(safeId, eventId) as { event_json: string } | undefined
        const prevType = prev ? (JSON.parse(prev.event_json) as SessionEvent).type : ''
        const inc = prevType === 'tool/result' || prevType === 'tool/decision' || prevType === 'tool/start' || prevType === 'tool/error'
          ? (this.hasToolResultInCurrentBatch(safeId, eventId) ? 0 : 1)
          : 1
        this.db
          .prepare('UPDATE sessions SET message_count = message_count + ?, updated_at = ? WHERE session_id = ?')
          .run(inc, now, safeId)
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  private hasToolResultInCurrentBatch(safeId: string, beforeEventId: number): boolean {
    const rows = this.db
      .prepare('SELECT event_json FROM session_events WHERE session_id = ? AND id < ? ORDER BY id DESC')
      .all(safeId, beforeEventId) as Array<{ event_json: string }>
    for (const r of rows) {
      const t = (JSON.parse(r.event_json) as SessionEvent).type
      if (t === 'tool/result') return true
      if (t === 'llm/response' || t === 'run/start' || t === 'context/compact') return false
    }
    return false
  }

  listTraces(): SessionEvent[] {
    const rows = this.db
      .prepare('SELECT event_json FROM session_events ORDER BY timestamp ASC, id ASC')
      .all() as Array<{ event_json: string }>
    return rows.map(r => JSON.parse(r.event_json) as SessionEvent)
  }

  forSession(sessionId: string): SessionStoreHandle {
    const safeId = sanitizeSessionId(sessionId)
    return {
      save: (id, messages, title) => {
        if (sanitizeSessionId(id) !== safeId) throw new Error('Session handle ID mismatch')
        this.save(safeId, messages, title)
      },
      load: () => this.load(safeId),
      appendEvent: event => {
        if (sanitizeSessionId(event.sessionId) !== safeId) throw new Error('Session handle ID mismatch')
        this.appendEvent(event)
      },
    }
  }

  /**
   * Imports any legacy `.json` or `.jsonl` session files that are not yet in SQLite.
   */
  importFromJsonDir(sessionsDir: string): number {
    if (!existsSync(sessionsDir)) return 0
    let imported = 0
    for (const entry of readdirSync(sessionsDir)) {
      if (!entry.endsWith('.json') && !entry.endsWith('.jsonl')) continue
      try {
        if (entry.endsWith('.jsonl')) {
          const store = new SessionStore(join(sessionsDir, entry))
          const snap = store.load()
          if (!snap?.sessionId || this.load(snap.sessionId)) continue
          for (const ev of store.events()) {
            this.db.prepare('INSERT INTO session_events (session_id, event_json, timestamp) VALUES (?, ?, ?)').run(ev.sessionId, JSON.stringify(ev), ev.timestamp)
          }
          this.save(snap.sessionId, snap.messages, snap.title)
          imported++
        } else {
          const raw = readFileSync(join(sessionsDir, entry), 'utf8')
          const snap = JSON.parse(raw) as SessionSnapshot
          if (!snap.sessionId || this.load(snap.sessionId)) continue
          this.save(snap.sessionId, snap.messages, snap.title)
          imported++
        }
      } catch {
        // Skip malformed legacy files.
      }
    }
    return imported
  }

  close(): void {
    this.db.close()
  }
}

function applySessionEvent(messages: readonly Message[], event: SessionEvent): Message[] {
  if (event.type === 'run/start') {
    return [...closePendingTools(messages), userText(event.task)]
  }
  if (event.type === 'llm/response') {
    return [...messages, assistantMessage(event.output.content)]
  }
  if (event.type === 'tool/result') {
    const next = [...messages]
    const block: ToolResultBlock = toolResultBlock(event.callId, event.output, event.isError)
    const last = next[next.length - 1]
    if (last && last.role === 'user' && last.content.every(b => b.type === 'tool_result')) {
      next[next.length - 1] = { role: 'user', content: [...last.content, block] }
    } else {
      next.push({ role: 'user', content: [block] })
    }
    return next
  }
  if (event.type === 'context/compact') {
    return [...event.messages]
  }
  return [...messages]
}

/** Close unmatched calls in a recovered snapshot without assuming whether their side effects ran. */
function closePendingTools(messages: readonly Message[]): Message[] {
  const result = [...messages]
  const last = result[result.length - 1]
  const assistant = last?.role === 'assistant' ? last : last?.role === 'user' && last.content.every(block => block.type === 'tool_result') ? result[result.length - 2] : undefined
  if (assistant?.role !== 'assistant') return result
  const calls = assistant.content.filter(block => block.type === 'tool_use')
  if (!calls.length) return result
  const existing = last?.role === 'user' ? last.content.filter((block): block is ToolResultBlock => block.type === 'tool_result') : []
  const byId = new Map(existing.map(block => [block.toolUseId, block]))
  const complete = calls.map(call => byId.get(call.id) ?? toolResultBlock(call.id, 'Tool result unavailable: run interrupted; execution may have occurred', true))
  if (last?.role === 'user') result[result.length - 1] = { role: 'user', content: complete }
  else result.push({ role: 'user', content: complete })
  return result
}
