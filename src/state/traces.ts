import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { deleteSession, listSessions, sanitizeSessionId, SessionStore, type SessionEvent, type SessionPersistence, type SessionStoreHandle } from './session.js'

export function listTraces(dir: string): SessionEvent[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter(name => name.endsWith('.jsonl')).flatMap(name => new SessionStore(join(dir, name)).events())
}

/** Local JSONL implementation of the session and trace persistence contract. */
export class JsonlSessionPersistence implements SessionPersistence {
  constructor(private readonly dir: string) {}

  forSession(sessionId: string): SessionStoreHandle {
    const safeId = sanitizeSessionId(sessionId)
    const store = new SessionStore(join(this.dir, `${safeId}.jsonl`))
    return {
      load: () => store.load(),
      save: (id, messages, title) => {
        if (sanitizeSessionId(id) !== safeId) throw new Error('Session handle ID mismatch')
        store.save(safeId, messages, title)
      },
      appendEvent: event => {
        if (sanitizeSessionId(event.sessionId) !== safeId) throw new Error('Session handle ID mismatch')
        store.appendEvent(event)
      },
    }
  }

  save(sessionId: string, messages: Parameters<SessionPersistence['save']>[1], title?: string): void { this.forSession(sessionId).save(sessionId, messages, title) }
  load(sessionId: string) { return this.forSession(sessionId).load() }
  list() { return listSessions(this.dir) }
  listTraces() { return listTraces(this.dir).sort((a, b) => a.timestamp - b.timestamp) }
  delete(sessionId: string) { return deleteSession(this.dir, sessionId) }
}
