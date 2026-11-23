import { describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  EventBus,
  ReplayProvider,
  RulePolicy,
  SessionStore,
  ToolRegistry,
  readFileTool,
  run,
  writeFileTool,
} from '../src/index.js'

describe('OpenHarness thin loop', () => {
  it('executes allowed tools, blocks denied tools, and logs trace events', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'openharness-test-'))
    try {
      const tools = new ToolRegistry().register(readFileTool).register(writeFileTool)
      const policy = new RulePolicy({ allow: ['write_file'], deny: ['read_file'] })
      const events = new EventBus(join(dir, 'trace.jsonl'))
      const store = new SessionStore(join(dir, 'session.json'))

      const provider = new ReplayProvider([
        {
          stopReason: 'tool_use',
          content: [
            { type: 'tool_use', id: 'c1', name: 'write_file', input: { path: 'hello.txt', content: 'hi harness' } },
            { type: 'tool_use', id: 'c2', name: 'read_file', input: { path: 'hello.txt' } },
          ],
        },
        {
          stopReason: 'end_turn',
          content: [{ type: 'text', text: 'Done!' }],
        },
      ])

      const result = await run({
        task: 'Write hello.txt and try reading it',
        provider,
        tools,
        policy,
        cwd: dir,
        events,
        session: { id: 's1', store },
      })

      expect(result.reason).toBe('completed')
      expect(result.turns).toBe(2)
      expect(readFileSync(join(dir, 'hello.txt'), 'utf8')).toBe('hi harness')

      const secondCallMessages = provider.calls[1]?.messages ?? []
      const toolResultsMsg = secondCallMessages[2]
      expect(toolResultsMsg?.role).toBe('user')
      expect(toolResultsMsg?.content).toEqual([
        { type: 'tool_result', toolUseId: 'c1', content: 'Wrote 10 bytes to hello.txt' },
        { type: 'tool_result', toolUseId: 'c2', content: 'denied by policy: read_file', isError: true },
      ])

      const responseEvent = events.history.find(e => e.type === 'llm/response')
      expect(responseEvent?.type === 'llm/response' && responseEvent.input.messages).toHaveLength(1)
      expect(responseEvent?.type === 'llm/response' && responseEvent.output.content).toEqual(provider.calls[0] && [
        { type: 'tool_use', id: 'c1', name: 'write_file', input: { path: 'hello.txt', content: 'hi harness' } },
        { type: 'tool_use', id: 'c2', name: 'read_file', input: { path: 'hello.txt' } },
      ])
      const toolEvent = events.history.find(e => e.type === 'tool/result')
      expect(toolEvent?.type === 'tool/result' && [toolEvent.callId, toolEvent.input, toolEvent.output]).toEqual(['c1', { path: 'hello.txt', content: 'hi harness' }, 'Wrote 10 bytes to hello.txt'])
      expect(events.history.map(e => e.type)).toEqual([
        'run/start',
        'turn/start',
        'llm/response',
        'tool/decision',
        'tool/result',
        'tool/decision',
        'tool/result',
        'turn/start',
        'llm/response',
        'run/end',
      ])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('requires UI confirmation for ask verdicts and supports rejection', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'openharness-ask-'))
    try {
      const tools = new ToolRegistry().register(writeFileTool)
      const policy = new RulePolicy({ defaultVerdict: 'ask' })
      const provider = new ReplayProvider([
        {
          stopReason: 'tool_use',
          content: [{ type: 'tool_use', id: 'c1', name: 'write_file', input: { path: 'blocked.txt', content: 'no' } }],
        },
        {
          stopReason: 'end_turn',
          content: [{ type: 'text', text: 'Understood, skipped.' }],
        },
      ])

      const result = await run({
        task: 'Write blocked.txt',
        provider,
        tools,
        policy,
        cwd: dir,
        ui: { confirm: () => false },
      })

      expect(result.reason).toBe('completed')
      const secondCallMsg = provider.calls[1]?.messages[2]
      expect(secondCallMsg?.content).toEqual([
        { type: 'tool_result', toolUseId: 'c1', content: 'rejected by user: write_file', isError: true },
      ])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
