import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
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
}

/**
 * SQLite-backed SessionPersistence plugin using Node's built-in `node:sqlite`.
 */
export class SqliteSessionPersistence implements SessionPersistence {
  private readonly db: DatabaseSync

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true })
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
        updated_at INTEGER NOT NULL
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
  }

  save(sessionId: string, messages: readonly Message[], title?: string): void {
    const safeId = sanitizeSessionId(sessionId)
    const now = Date.now()
    const existing = this.load(safeId)
    const resolvedTitle = title ?? existing?.title ?? deriveSessionTitle(messages)

    this.db
      .prepare(
        `INSERT INTO sessions (session_id, title, messages_json, message_count, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           title = excluded.title,
           messages_json = excluded.messages_json,
           message_count = excluded.message_count,
           updated_at = excluded.updated_at`,
      )
      .run(safeId, resolvedTitle, JSON.stringify(messages), messages.length, now, now)
  }

  load(sessionId: string): SessionSnapshot | undefined {
    const safeId = sanitizeSessionId(sessionId)
    const row = this.db
      .prepare('SELECT session_id, title, messages_json, updated_at FROM sessions WHERE session_id = ?')
      .get(safeId) as SessionRow | undefined
    if (!row) return undefined
    return {
      sessionId: row.session_id,
      title: row.title,
      messages: JSON.parse(row.messages_json) as Message[],
      updatedAt: row.updated_at,
    }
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
    this.db.prepare('DELETE FROM session_events WHERE session_id = ?').run(safeId)
    const info = this.db.prepare('DELETE FROM sessions WHERE session_id = ?').run(safeId)
    return Number(info.changes) > 0
  }

  appendEvent(event: SessionEvent): void {
    const safeId = sanitizeSessionId(event.sessionId)
    this.db
      .prepare('INSERT INTO session_events (session_id, event_json, timestamp) VALUES (?, ?, ?)')
      .run(safeId, JSON.stringify(event), event.timestamp)

    const current = this.load(safeId)
    const messages: Message[] = current ? [...current.messages] : []

    if (event.type === 'run/start') {
      messages.push(userText(event.task))
      this.save(safeId, messages, current?.title)
    } else if (event.type === 'llm/response') {
      messages.push(assistantMessage(event.output.content))
      this.save(safeId, messages, current?.title)
    } else if (event.type === 'tool/result') {
      const block: ToolResultBlock = toolResultBlock(event.callId, event.output, event.isError)
      const last = messages[messages.length - 1]
      if (last && last.role === 'user' && last.content.every(b => b.type === 'tool_result')) {
        messages[messages.length - 1] = { role: 'user', content: [...last.content, block] }
      } else {
        messages.push({ role: 'user', content: [block] })
      }
      this.save(safeId, messages, current?.title)
    } else if (event.type === 'context/compact') {
      this.save(safeId, [...event.messages], current?.title)
    }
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
      save: (id, messages, title) => this.save(id, messages, title),
      load: () => this.load(safeId),
      appendEvent: event => this.appendEvent(event),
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
          this.save(snap.sessionId, snap.messages, snap.title)
          for (const ev of store.events()) {
            this.appendEvent(ev)
          }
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
