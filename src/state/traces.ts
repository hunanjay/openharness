import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { SessionStore, type SessionEvent } from './session.js'

export function listTraces(dir: string): SessionEvent[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter(name => name.endsWith('.jsonl')).flatMap(name => new SessionStore(join(dir, name)).events())
}
