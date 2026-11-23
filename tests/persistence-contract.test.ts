import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { JsonlSessionPersistence, ReplayProvider, RulePolicy, SqliteSessionPersistence, ToolRegistry, run, type SessionPersistence } from '../src/index.js'

for (const backend of ['jsonl', 'sqlite'] as const) {
  describe(`${backend} persistence contract`, () => {
    it('persists events, resumes a session and isolates session handles', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'persistence-contract-'))
      const store: SessionPersistence = backend === 'sqlite' ? new SqliteSessionPersistence(join(dir, 'sessions.db')) : new JsonlSessionPersistence(join(dir, 'sessions'))
      try {
        const first = new ReplayProvider([{ stopReason: 'end_turn', content: [{ type: 'text', text: 'first' }] }])
        await run({ task: 'hello', provider: first, tools: new ToolRegistry(), policy: new RulePolicy(), session: { id: 's1', store: store.forSession('s1'), runId: 'r1' } })
        expect(store.load('s1')?.messages).toHaveLength(2)
        expect(store.list()).toHaveLength(1)
        expect(store.listTraces().map(event => event.type)).toContain('llm/response')
        const next = new ReplayProvider([{ stopReason: 'end_turn', content: [{ type: 'text', text: 'second' }] }])
        await run({ task: 'continue', provider: next, tools: new ToolRegistry(), policy: new RulePolicy(), session: { id: 's1', store: store.forSession('s1'), runId: 'r2' } })
        expect(next.calls[0]?.messages).toHaveLength(3)
        const handle = store.forSession('s1')
        expect(() => handle.save('s2', [])).toThrow('ID mismatch')
        expect(() => handle.appendEvent({ type: 'run/start', timestamp: 1, task: 'x', sessionId: 's2', runId: 'r', provider: 'replay', model: '' })).toThrow('ID mismatch')
        expect(store.load('s2')).toBeUndefined()
        expect(store.delete('s1')).toBe(true)
        expect(store.listTraces()).toHaveLength(0)
      } finally {
        if (store instanceof SqliteSessionPersistence) store.close()
        rmSync(dir, { recursive: true, force: true })
      }
    })
  })
}
