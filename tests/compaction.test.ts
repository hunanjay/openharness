import { describe, expect, it } from 'vitest'
import { maybeCompact } from '../src/context/compaction.js'
import { ReplayProvider } from '../src/providers/replay.js'
import { userText, type Message } from '../src/core/messages.js'

const summary = { stopReason: 'end_turn' as const, content: [{ type: 'text' as const, text: 'Goal: fix the configuration. Pending: run tests.' }] }
const long = (text: string) => userText(`${text} ${'details '.repeat(30)}`)

describe('context compaction', () => {
  it('summarizes older messages without splitting a tool call from its result', async () => {
    const messages: Message[] = [long('Original goal'), { role: 'assistant', content: [{ type: 'tool_use', id: '1', name: 'read_file', input: { path: 'config' } }] }, { role: 'user', content: [{ type: 'tool_result', toolUseId: '1', content: 'config data' }] }, long('Next request'), long('Recent')]
    const provider = new ReplayProvider([summary])
    const compacted = await maybeCompact(messages, provider, 'system', { maxMessages: 2, keepRecent: 3 })
    expect(provider.calls[0]?.messages[0]).toEqual(messages[0])
    expect(provider.calls[0]?.tools).toEqual([])
    expect(compacted.slice(1)).toEqual(messages.slice(1))
    expect(compacted[0]?.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('Goal: fix') })
  })

  it('rejects incomplete and non-shrinking summaries without altering messages', async () => {
    const messages = [long('Goal'), long('old'), long('recent')]
    for (const response of [
      { stopReason: 'max_tokens' as const, content: [{ type: 'text' as const, text: 'partial' }] },
      { stopReason: 'end_turn' as const, content: [{ type: 'text' as const, text: 'x'.repeat(1000) }] },
    ]) {
      await expect(maybeCompact(messages, new ReplayProvider([response]), '', { maxMessages: 1, keepRecent: 1 })).rejects.toThrow('Context compaction failed')
      expect(messages).toHaveLength(3)
    }
  })

  it('does not compact if the retained boundary has an unanswered tool call', async () => {
    const messages: Message[] = [{ role: 'assistant', content: [{ type: 'tool_use', id: '1', name: 'tool', input: {} }] }, long('one'), long('two')]
    const provider = new ReplayProvider([summary])
    expect(await maybeCompact(messages, provider, '', { maxMessages: 1, keepRecent: 1 })).toEqual(messages)
    expect(provider.calls).toHaveLength(0)
  })
})

it('persists the checkpoint before the next model call and reuses it on resume', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { SessionStore } = await import('../src/state/session.js')
  const { run } = await import('../src/core/loop.js')
  const { ToolRegistry } = await import('../src/tools/base.js')
  const { RulePolicy } = await import('../src/safety/permissions.js')
  const dir = mkdtempSync(join(tmpdir(), 'compaction-'))
  try {
    const store = new SessionStore(join(dir, 'session.jsonl'))
    store.save('s1', [long('Goal'), long('Earlier'), long('Latest')])
    const provider = new ReplayProvider([summary, { stopReason: 'end_turn', content: [{ type: 'text', text: 'Done' }] }])
    await run({ task: 'Continue', provider, tools: new ToolRegistry(), policy: new RulePolicy(), session: { id: 's1', store }, compaction: { maxMessages: 2, keepRecent: 1 } })
    expect(provider.calls[1]?.messages[0]?.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('Goal: fix') })
    expect(store.load()?.messages).toEqual([...provider.calls[1]!.messages, { role: 'assistant', content: [{ type: 'text', text: 'Done' }] }])
    expect(store.events().some(event => event.type === 'context/compact')).toBe(true)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
