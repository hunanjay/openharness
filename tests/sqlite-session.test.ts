import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ReplayProvider,
  RulePolicy,
  SessionStore,
  SqliteSessionPersistence,
  ToolRegistry,
  run,
} from '../src/index.js'

describe('SqliteSessionPersistence', () => {
  it('persists, resumes across runs, lists, deletes, and imports legacy JSON sessions', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'openharness-sqlite-'))
    const db = new SqliteSessionPersistence(join(dir, 'sessions.db'))
    try {
      const legacyDir = join(dir, 'legacy')
      new SessionStore(join(legacyDir, 'legacy-1.json')).save('legacy-1', [
        { role: 'user', content: [{ type: 'text', text: 'Legacy task' }] },
      ])
      expect(db.importFromJsonDir(legacyDir)).toBe(1)
      expect(db.importFromJsonDir(legacyDir)).toBe(0)

      const tools = new ToolRegistry()
      const policy = new RulePolicy({ defaultVerdict: 'allow' })

      await run({
        task: 'Hello SQLite',
        provider: new ReplayProvider([{ stopReason: 'end_turn', content: [{ type: 'text', text: 'Hi!' }] }]),
        tools,
        policy,
        session: { id: 's-sql-1', store: db.forSession('s-sql-1') },
      })

      const secondProvider = new ReplayProvider([{ stopReason: 'end_turn', content: [{ type: 'text', text: 'Second!' }] }])
      const res = await run({
        task: 'Follow up',
        provider: secondProvider,
        tools,
        policy,
        session: { id: 's-sql-1', store: db.forSession('s-sql-1') },
      })

      expect(res.messages).toHaveLength(4)
      expect(secondProvider.calls[0]?.messages).toHaveLength(3)

      const list = db.list()
      expect(list.map(s => s.sessionId)).toEqual(['s-sql-1', 'legacy-1'])
      expect(list[0]?.title).toBe('Hello SQLite')
      expect(list[0]?.messageCount).toBe(4)

      expect(db.delete('s-sql-1')).toBe(true)
      expect(db.load('s-sql-1')).toBeUndefined()
    } finally {
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
