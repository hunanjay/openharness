import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { HarnessEvent } from '../core/events.js'
import { userText, assistantMessage, toolResultBlock, type Message, type ToolResultBlock } from '../core/messages.js'

export interface SessionSnapshot {
  readonly sessionId: string
  readonly title?: string
  readonly messages: readonly Message[]
  readonly updatedAt: number
}
export interface SessionSummary {
  readonly sessionId: string
  readonly title: string
  readonly messageCount: number
  readonly updatedAt: number
}

export interface SessionStoreHandle {
  save(sessionId: string, messages: readonly Message[], title?: string): void
  load(): SessionSnapshot | undefined
  appendEvent(event: SessionEvent): void
}

/**
 * Pluggable persistence backend for chat sessions (JSON, SQLite, etc.).
 */
export interface SessionPersistence {
  save(sessionId: string, messages: readonly Message[], title?: string): void
  load(sessionId: string): SessionSnapshot | undefined
  list(): SessionSummary[]
  listTraces(): SessionEvent[]
  delete(sessionId: string): boolean
  forSession(sessionId: string): SessionStoreHandle
}
export type SessionEvent = HarnessEvent & { sessionId: string; runId: string; provider: string; model: string }
type Entry = { kind: 'event'; event: SessionEvent } | { kind: 'checkpoint'; sessionId: string; messages: readonly Message[]; title?: string; timestamp: number }

export function sanitizeSessionId(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, '')
  if (!cleaned) throw new Error('Invalid sessionId')
  return cleaned
}

export function deriveSessionTitle(messages: readonly Message[]): string {
  for (const msg of messages) for (const block of msg.content) {
    if (msg.role === 'user' && block.type === 'text' && block.text.trim()) {
      const line = block.text.trim().split('\n')[0] ?? ''
      return line.length > 42 ? `${line.slice(0, 42)}...` : line
    }
  }
  return 'New Session'
}

export class SessionStore implements SessionStoreHandle {
  constructor(private readonly filePath: string) {}

  private append(entry: Entry): void {
    mkdirSync(dirname(this.filePath), { recursive: true })
    // Refuse further writes when a partial record needs recovery.
    if (existsSync(this.filePath)) {
      const raw = readFileSync(this.filePath, 'utf8')
      if (raw && !raw.endsWith('\n')) throw new Error('Incomplete session log; manual recovery required')
    }
    appendFileSync(this.filePath, `${JSON.stringify(entry)}\n`, { encoding: 'utf8', mode: 0o600 })
  }

  save(sessionId: string, messages: readonly Message[], title?: string): void {
    this.append({ kind: 'checkpoint', sessionId, messages, ...(title ? { title } : {}), timestamp: Date.now() })
  }

  appendEvent(event: SessionEvent): void { this.append({ kind: 'event', event }) }

  private entries(): Entry[] {
    if (!existsSync(this.filePath)) return []
    const raw = readFileSync(this.filePath, 'utf8')
    if (raw && !raw.endsWith('\n')) throw new Error('Incomplete session log; manual recovery required')
    return raw.split('\n').filter(Boolean).map(line => JSON.parse(line) as Entry)
  }

  events(): SessionEvent[] { return this.entries().flatMap(entry => entry.kind === 'event' ? [entry.event] : []) }

  load(): SessionSnapshot | undefined {
    const entries = this.entries()
    if (!entries.length) return undefined
    let messages: Message[] = []
    let pending: Array<{ id: string; result?: ToolResultBlock }> = []
    let sessionId = ''
    let title: string | undefined
    let updatedAt = 0
    const flush = () => {
      if (!pending.length) return
      messages.push({ role: 'user', content: pending.map(call => call.result ?? toolResultBlock(call.id, 'Tool result unavailable: run interrupted', true)) })
      pending = []
    }
    for (const entry of entries) {
      if (entry.kind === 'checkpoint') {
        flush(); messages = [...entry.messages]; sessionId = entry.sessionId; title = entry.title ?? title; updatedAt = entry.timestamp
        continue
      }
      const event = entry.event
      sessionId = event.sessionId; updatedAt = event.timestamp
      if (event.type === 'run/start') { flush(); messages.push(userText(event.task)) }
      else if (event.type === 'llm/response') {
        flush(); messages.push(assistantMessage(event.output.content))
        pending = event.output.content.filter(block => block.type === 'tool_use').map(block => ({ id: block.id }))
      } else if (event.type === 'tool/result') {
        const call = pending.find(item => item.id === event.callId)
        if (call) call.result = toolResultBlock(event.callId, event.output, event.isError)
      } else if (event.type === 'context/compact') { flush(); messages = [...event.messages] }
      else if (event.type === 'run/end') flush()
    }
    flush()
    return { sessionId, title: title ?? deriveSessionTitle(messages), messages, updatedAt }
  }
}

export function listSessions(sessionsDir: string): SessionSummary[] {
  if (!existsSync(sessionsDir)) return []
  const summaries: SessionSummary[] = []
  for (const entry of readdirSync(sessionsDir).filter(name => name.endsWith('.jsonl') || name.endsWith('.json'))) {
    try {
      const snap = new SessionStore(join(sessionsDir, entry)).load()
      if (snap) summaries.push({ sessionId: snap.sessionId, title: snap.title ?? deriveSessionTitle(snap.messages), messageCount: snap.messages.length, updatedAt: snap.updatedAt })
    } catch { /* An invalid log must not hide other sessions. */ }
  }
  return summaries.sort((a, b) => b.updatedAt - a.updatedAt)
}

export function deleteSession(sessionsDir: string, sessionId: string): boolean {
  const filePath = join(sessionsDir, `${sanitizeSessionId(sessionId)}.jsonl`)
  if (!existsSync(filePath)) return false
  unlinkSync(filePath)
  return true
}

export function rewindMessagesToUserTurn(messages: readonly Message[], userTurnIndex: number): Message[] {
  if (userTurnIndex < 0) return [...messages]
  let seen = 0
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!
    if (msg.role === 'user' && msg.content.some(b => b.type === 'text')) {
      if (seen === userTurnIndex) return messages.slice(0, i)
      seen++
    }
  }
  return [...messages]
}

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
