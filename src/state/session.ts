import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Message } from '../core/messages.js'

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

export function sanitizeSessionId(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, '')
  if (!cleaned) throw new Error('Invalid sessionId')
  return cleaned
}

function deriveTitle(messages: readonly Message[]): string {
  for (const msg of messages) {
    if (msg.role !== 'user') continue
    for (const block of msg.content) {
      if (block.type === 'text' && block.text.trim()) {
        const line = block.text.trim().split('\n')[0] ?? ''
        return line.length > 42 ? `${line.slice(0, 42)}...` : line
      }
    }
  }
  return 'New Session'
}

/**
 * Simple JSON session persistence for resuming interrupted or multi-turn runs.
 */
export class SessionStore {
  constructor(private readonly filePath: string) {}

  save(sessionId: string, messages: readonly Message[], title?: string): void {
    mkdirSync(dirname(this.filePath), { recursive: true })
    const existing = this.load()
    const resolvedTitle = title ?? existing?.title ?? deriveTitle(messages)
    const snapshot: SessionSnapshot = {
      sessionId,
      title: resolvedTitle,
      messages,
      updatedAt: Date.now(),
    }
    writeFileSync(this.filePath, JSON.stringify(snapshot, null, 2), 'utf8')
  }

  load(): SessionSnapshot | undefined {
    if (!existsSync(this.filePath)) return undefined
    const raw = readFileSync(this.filePath, 'utf8')
    return JSON.parse(raw) as SessionSnapshot
  }
}

export function listSessions(sessionsDir: string): SessionSummary[] {
  if (!existsSync(sessionsDir)) return []
  const entries = readdirSync(sessionsDir)
  const summaries: SessionSummary[] = []

  for (const entry of entries) {
    if (!entry.endsWith('.json')) continue
    try {
      const raw = readFileSync(join(sessionsDir, entry), 'utf8')
      const snap = JSON.parse(raw) as SessionSnapshot
      summaries.push({
        sessionId: snap.sessionId,
        title: snap.title ?? deriveTitle(snap.messages),
        messageCount: snap.messages.length,
        updatedAt: snap.updatedAt,
      })
    } catch {
      // Skip malformed session files.
    }
  }

  return summaries.sort((a, b) => b.updatedAt - a.updatedAt)
}

export function deleteSession(sessionsDir: string, sessionId: string): boolean {
  const safeId = sanitizeSessionId(sessionId)
  const filePath = join(sessionsDir, `${safeId}.json`)
  if (!existsSync(filePath)) return false
  unlinkSync(filePath)
  return true
}

/**
 * Truncates `messages` right before the 0-based `userTurnIndex`-th user text message.
 * Used by Edit and Retry to branch cleanly from an earlier turn.
 */
export function rewindMessagesToUserTurn(messages: readonly Message[], userTurnIndex: number): Message[] {
  if (userTurnIndex < 0) return [...messages]
  let seen = 0
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!
    const hasUserText = msg.role === 'user' && msg.content.some(b => b.type === 'text')
    if (hasUserText) {
      if (seen === userTurnIndex) {
        return messages.slice(0, i)
      }
      seen++
    }
  }
  return [...messages]
}
