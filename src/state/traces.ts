import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { HarnessEvent } from '../core/events.js'
import { sanitizeSessionId } from './session.js'

export type StoredTrace = HarnessEvent & { sessionId: string; runId: string; provider: string; model: string }

export function appendTrace(dir: string, trace: StoredTrace): void {
  mkdirSync(dir, { recursive: true })
  appendFileSync(join(dir, `${sanitizeSessionId(trace.sessionId)}.jsonl`), `${JSON.stringify(trace)}\n`, 'utf8')
}

export function listTraces(dir: string): StoredTrace[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter(name => name.endsWith('.jsonl')).flatMap(name =>
    readFileSync(join(dir, name), 'utf8').split('\n').flatMap(line => {
      if (!line) return []
      try { return [JSON.parse(line) as StoredTrace] } catch { return [] }
    }),
  )
}

export function deleteTraces(dir: string, sessionId: string): void {
  rmSync(join(dir, `${sanitizeSessionId(sessionId)}.jsonl`), { force: true })
}
