import { mkdtempSync, rmSync, appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { appendTrace, deleteTraces, listTraces } from '../src/state/traces.js'

it('persists and removes session traces while tolerating an incomplete line', () => {
  const dir = mkdtempSync(join(tmpdir(), 'openharness-traces-'))
  try {
    const trace = { type: 'run/start' as const, timestamp: 1, task: 'hello', sessionId: 's1', runId: 'r1', provider: 'replay', model: '' }
    appendTrace(dir, trace)
    appendFileSync(join(dir, 's1.jsonl'), '{broken\n')
    expect(listTraces(dir)).toEqual([trace])
    deleteTraces(dir, 's1')
    expect(listTraces(dir)).toEqual([])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
