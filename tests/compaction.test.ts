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

it('continues with the original messages after a failed summary only when the configured budget allows it', async () => {
  const { run } = await import('../src/core/loop.js')
  const { EventBus } = await import('../src/core/events.js')
  const { ToolRegistry } = await import('../src/tools/base.js')
  const { RulePolicy } = await import('../src/safety/permissions.js')
  const { SessionStore } = await import('../src/state/session.js')
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = mkdtempSync(join(tmpdir(), 'fallback-'))
  try {
    const store = new SessionStore(join(dir, 's.jsonl'))
    store.save('s', [long('Goal'), long('old')])
    const provider = Object.assign(new ReplayProvider([{ stopReason: 'max_tokens', content: [{ type: 'text', text: 'partial' }] }, { stopReason: 'end_turn', content: [{ type: 'text', text: 'done' }] }]), { countInputTokens: () => 100 })
    const events = new EventBus()
    const result = await run({ task: 'continue', provider, tools: new ToolRegistry(), policy: new RulePolicy(), events, session: { id: 's', store }, compaction: { maxMessages: 1, keepRecent: 1, maxInputTokens: 10000 } })
    expect(result.reason).toBe('completed')
    expect(provider.calls[1]?.messages).toHaveLength(3)
    expect(events.history).toContainEqual(expect.objectContaining({ type: 'context/compact_error', continued: true }))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

it('includes the system prompt and tool schemas in the configured request budget', async () => {
  const { estimateInputTokens } = await import('../src/context/compaction.js')
  const messages = [long('old goal'), long('recent'), long('latest')]
  const tools = [{ name: 'tool', description: 'x'.repeat(400), inputSchema: {} }]
  const budget = estimateInputTokens('', messages) + 30
  const provider = new ReplayProvider([summary])
  expect(estimateInputTokens('system', messages, tools)).toBeGreaterThan(budget)
  await maybeCompact(messages, provider, 'system', { maxMessages: 100, maxInputTokens: budget, keepRecent: 1 }, undefined, tools)
  expect(provider.calls).toHaveLength(1)
})

it('reports budget pressure when the retained tail cannot fit', async () => {
  const messages = [long('earlier'), long('recent')]
  await expect(maybeCompact(messages, new ReplayProvider([]), '', { maxInputTokens: 1, keepRecent: 2 })).rejects.toThrow('exceeds the configured input budget')
})

it('uses provider-specific token counts for budget pressure and rejects invalid counts', async () => {
  const calls: string[] = []
  const provider = Object.assign(new ReplayProvider([summary]), {
    countInputTokens: (system: string, messages: readonly Message[], tools: readonly { name: string }[]) => {
      calls.push(`${system}:${tools[0]?.name}`)
      return messages.length * 1000
    },
  })
  const messages = [long('old goal'), long('history'), long('recent')]
  await maybeCompact(messages, provider, 'system', { maxMessages: 100, maxInputTokens: 2500, keepRecent: 1 }, undefined, [{ name: 'x', description: '', inputSchema: {} }])
  expect(provider.calls).toHaveLength(1)
  expect(calls).toContain('system:x')
  const invalid = Object.assign(new ReplayProvider([]), { countInputTokens: () => NaN })
  await expect(maybeCompact(messages, invalid, '', { maxInputTokens: 1 })).rejects.toThrow('invalid input token count')
})

it('does not treat an estimate as proof that a failed compaction can safely continue', async () => {
  const { run } = await import('../src/core/loop.js')
  const { EventBus } = await import('../src/core/events.js')
  const { ToolRegistry } = await import('../src/tools/base.js')
  const { RulePolicy } = await import('../src/safety/permissions.js')
  const { SessionStore } = await import('../src/state/session.js')
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = mkdtempSync(join(tmpdir(), 'fallback-'))
  try {
    const store = new SessionStore(join(dir, 's.jsonl'))
    store.save('s', [long('Goal'), long('old')])
    const provider = new ReplayProvider([{ stopReason: 'max_tokens', content: [{ type: 'text', text: 'partial' }] }])
    const events = new EventBus()
    await expect(run({ task: 'continue', provider, tools: new ToolRegistry(), policy: new RulePolicy(), events, session: { id: 's', store }, compaction: { maxMessages: 1, keepRecent: 1, maxInputTokens: 10000 } })).rejects.toThrow('Context compaction failed')
    expect(events.history).toContainEqual(expect.objectContaining({ type: 'context/compact_error', continued: false }))
    expect(store.load()?.messages).toHaveLength(3)
    expect(provider.calls).toHaveLength(1)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})


it('uses DSH-style context pressure and output reservation for official DeepSeek models', async () => {
  const { compactionInputBudget } = await import('../src/context/compaction.js')
  const { DeepSeekProvider } = await import('../src/providers/deepseek.js')
  const { OpenAICompatibleProvider } = await import('../src/providers/openai.js')
  const native = new DeepSeekProvider({ apiKey: 'test', model: 'deepseek-flash' })
  const compat = new OpenAICompatibleProvider({ vendor: 'deepseek', apiKey: 'test', model: 'deepseek-v4-pro' })
  expect(compactionInputBudget(native)).toBe(Math.floor(1_048_576 * 0.8))
  expect(compactionInputBudget(compat)).toBe(1_048_576 - 256_000 - 65_536)
  expect(compactionInputBudget(native, { maxInputTokens: 3000 })).toBe(3000)
  const messages = Array.from({ length: 30 }, (_, index) => userText(`message ${index}`))
  expect(await maybeCompact(messages, native, '')).toEqual(messages)
  expect(compactionInputBudget(new DeepSeekProvider({ apiKey: 'test', model: 'custom', baseUrl: 'https://custom.example' }))).toBeUndefined()
})

it('keeps the recent token tail when pressure triggers automatic compaction', async () => {
  const provider = Object.assign(new ReplayProvider([summary]), { contextWindow: 100_000, maxOutputTokens: 1_000 })
  const messages = [userText('old goal '.repeat(16_000)), userText('history '.repeat(6_000)), long('recent request')]
  const compacted = await maybeCompact(messages, provider, '')
  expect(compacted).toHaveLength(3)
  expect(compacted.slice(1)).toEqual(messages.slice(1))
  expect(provider.calls).toHaveLength(1)
})

it('calibrates input token estimation from the previous turn response usage', async () => {
  const { run } = await import('../src/core/loop.js')
  const { ToolRegistry } = await import('../src/tools/base.js')
  const { RulePolicy } = await import('../src/safety/permissions.js')
  const { EventBus } = await import('../src/core/events.js')

  const provider = new ReplayProvider([
    {
      stopReason: 'tool_use',
      // Small byte size, but provider reports high real token usage (4500 input + 600 output = 5100 > 5000 budget)
      usage: { inputTokens: 4500, outputTokens: 600 },
      content: [{ type: 'tool_use', id: 'c1', name: 'ping', input: {} }],
    },
    summary,
    {
      stopReason: 'end_turn',
      content: [{ type: 'text', text: 'finished after usage-triggered compaction' }],
    },
  ])
  const tools = new ToolRegistry().register({
    name: 'ping',
    description: '',
    inputSchema: {},
    run: () => ({ content: 'pong' }),
  })
  const events = new EventBus()

  const res = await run({
    task: 'Initial goal with enough text so that a concise summary checkpoint reduces total size. '.repeat(3),
    provider,
    tools,
    policy: new RulePolicy({ defaultVerdict: 'allow' }),
    events,
    compaction: { maxMessages: 100, keepRecent: 2, maxInputTokens: 5000 },
  })

  expect(res.reason).toBe('completed')
  expect(events.history.some(e => e.type === 'context/compact')).toBe(true)
})
