import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { SessionStore } from '../src/state/session.js'
import { listTraces } from '../src/state/traces.js'

it('reads traces and conversation from the same session log', () => {
  const dir = mkdtempSync(join(tmpdir(), 'openharness-traces-'))
  try {
    const store = new SessionStore(join(dir, 's1.jsonl'))
    const meta = { sessionId: 's1', runId: 'r1', provider: 'replay', model: '' }
    store.appendEvent({ ...meta, type: 'run/start', timestamp: 1, task: 'hello' })
    store.appendEvent({ ...meta, type: 'llm/response', timestamp: 2, turn: 1, stopReason: 'end_turn', input: { system: '', messages: [] }, output: { stopReason: 'end_turn', content: [{ type: 'text', text: 'hi' }] } })
    expect(store.load()?.messages).toHaveLength(2)
    expect(listTraces(dir).map(e => e.type)).toEqual(['run/start', 'llm/response'])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

it('recovers an interrupted tool call and records rewinds without erasing traces', () => {
  const dir = mkdtempSync(join(tmpdir(), 'openharness-traces-'))
  try {
    const store = new SessionStore(join(dir, 's1.jsonl'))
    const meta = { sessionId: 's1', runId: 'r1', provider: 'replay', model: '' }
    store.appendEvent({ ...meta, type: 'run/start', timestamp: 1, task: 'hello' })
    store.appendEvent({ ...meta, type: 'llm/response', timestamp: 2, turn: 1, stopReason: 'tool_use', input: { system: '', messages: [] }, output: { stopReason: 'tool_use', content: [{ type: 'tool_use', id: 'c1', name: 'tool', input: {} }] } })
    const recovered = store.load()!
    expect(recovered.messages[2]?.content[0]).toMatchObject({ type: 'tool_result', toolUseId: 'c1', isError: true })
    store.save('s1', [])
    expect(store.load()?.messages).toEqual([])
    expect(listTraces(dir)).toHaveLength(2)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

it.skipIf(process.platform === 'win32')('creates trace and spill files with owner-only permissions', async () => {
  const { statSync } = await import('node:fs')
  const { EventBus } = await import('../src/core/events.js')
  const { ToolRegistry } = await import('../src/tools/base.js')
  const dir = mkdtempSync(join(tmpdir(), 'permissions-'))
  try {
    const store = new SessionStore(join(dir, 'session.jsonl'))
    store.save('s1', [])
    const events = new EventBus(join(dir, 'trace.jsonl'))
    events.emit({ type: 'run/start', task: 'test', timestamp: 1 })
    const registry = new ToolRegistry({ maxOutputChars: 1 }).register({ name: 'x', description: '', inputSchema: {}, run: () => ({ content: 'long output' }) })
    const result = await registry.run('x', {}, { signal: new AbortController().signal }, dir)
    const spill = result.content.match(/saved to: ([^\]]+)/)?.[1]
    expect(spill).toBeDefined()
    for (const file of [join(dir, 'session.jsonl'), join(dir, 'trace.jsonl'), spill!]) expect(statSync(file).mode & 0o777).toBe(0o600)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
