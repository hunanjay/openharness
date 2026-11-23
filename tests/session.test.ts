import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ReplayProvider,
  RulePolicy,
  SessionStore,
  ToolRegistry,
  deleteSession,
  listSessions,
  rewindMessagesToUserTurn,
  run,
} from '../src/index.js'

describe('SessionStore multi-turn persistence', () => {
  it('persists, resumes across runs, lists summaries, and deletes sessions', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'openharness-session-'))
    try {
      const store = new SessionStore(join(dir, 's1.jsonl'))
      const tools = new ToolRegistry()
      const policy = new RulePolicy({ defaultVerdict: 'allow' })

      const first = await run({
        task: 'First question',
        provider: new ReplayProvider([{ stopReason: 'end_turn', content: [{ type: 'text', text: 'First answer' }] }]),
        tools,
        policy,
        session: { id: 's1', store },
      })
      expect(first.messages).toHaveLength(2)

      const secondProvider = new ReplayProvider([{ stopReason: 'end_turn', content: [{ type: 'text', text: 'Second answer' }] }])
      const second = await run({
        task: 'Follow-up question',
        provider: secondProvider,
        tools,
        policy,
        session: { id: 's1', store },
      })
      expect(second.messages).toHaveLength(4)
      expect(secondProvider.calls[0]?.messages).toHaveLength(3)

      const list = listSessions(dir)
      expect(list).toHaveLength(1)
      expect(list[0]?.sessionId).toBe('s1')
      expect(list[0]?.title).toBe('First question')
      expect(list[0]?.messageCount).toBe(4)

      expect(deleteSession(dir, 's1')).toBe(true)
      expect(listSessions(dir)).toHaveLength(0)

      const rewound = rewindMessagesToUserTurn(second.messages, 1)
      expect(rewound).toHaveLength(2)
      expect(rewound[0]?.content[0]).toEqual({ type: 'text', text: 'First question' })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
