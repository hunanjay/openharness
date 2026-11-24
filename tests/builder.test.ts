import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildSystemPrompt } from '../src/context/builder.js'
import { run } from '../src/core/loop.js'
import { ReplayProvider } from '../src/providers/replay.js'
import { RulePolicy } from '../src/safety/permissions.js'
import { ToolRegistry } from '../src/tools/base.js'

describe('system prompt assembly', () => {
  it('sorts sections, interpolates variables and preserves literal file content', () => {
    const dir = mkdtempSync(join(tmpdir(), 'prompt-'))
    try {
      writeFileSync(join(dir, 'AGENTS.md'), 'Keep {{literal}} unchanged')
      const prompt = buildSystemPrompt({ basePrompt: 'Base', cwd: dir, provider: 'test', includeRuntimeContext: true, memoryFiles: ['AGENTS.md', 'missing.md'], variables: { language: 'Chinese' }, sections: [
        { name: 'z', order: 1, text: '{{language}} / {{provider}}' },
        { name: 'a', order: 1, text: '{{literal}}', interpolate: false },
        { name: 'dynamic', order: 0, text: context => `Directory: ${context.cwd}` },
      ] })
      expect(prompt).toBe(`Base\n\nWorking directory: ${dir}\n\nDirectory: ${dir}\n\n{{literal}}\n\nChinese / test\n\n## Memory (AGENTS.md)\nKeep {{literal}} unchanged`)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('rejects duplicate names and unresolved variables', () => {
    expect(() => buildSystemPrompt({ sections: [{ name: 'x', order: 0, text: 'a' }, { name: 'x', order: 1, text: 'b' }] })).toThrow('Duplicate')
    expect(() => buildSystemPrompt({ sections: [{ name: 'x', order: 0, text: '{{missing}}' }] })).toThrow('Unknown system prompt variable')
  })

  it('resolves dynamic sections for each model call and records the actual prompt', async () => {
    const provider = new ReplayProvider([
      { stopReason: 'end_turn', content: [{ type: 'text', text: 'first' }] },
      { stopReason: 'end_turn', content: [{ type: 'text', text: 'second' }] },
    ])
    let version = 1
    const { EventBus } = await import('../src/core/events.js')
    const events = new EventBus()
    await run({ task: 'test', provider, tools: new ToolRegistry(), policy: new RulePolicy(), events,
      system: { sections: [{ name: 'dynamic', order: 1, text: () => `Version ${version}` }] },
      hooks: { onStop: () => version++ === 1 },
    })
    expect(provider.calls.map(call => call.system)).toEqual([expect.stringContaining('Version 1'), expect.stringContaining('Version 2')])
    expect(events.history.filter(event => event.type === 'llm/response').map(event => event.type === 'llm/response' && event.input.system)).toEqual(provider.calls.map(call => call.system))
  })

  it('appends runtime_context JSON at the very end without leaking session_id by default', () => {
    const prompt = buildSystemPrompt({
      basePrompt: 'Static prefix',
      sections: [{ name: 'rules', order: 1, text: 'Follow rules.' }],
      sessionId: 'session_123',
      runtimeContext: {
        currentDatetime: '2026-11-24T11:54:00+08:00',
        timezone: 'Asia/Shanghai',
      },
    })
    const expectedTail = JSON.stringify(
      {
        runtime_context: {
          current_datetime: '2026-11-24T11:54:00+08:00',
          timezone: 'Asia/Shanghai',
        },
      },
      null,
      2,
    )
    expect(prompt.startsWith('Static prefix\n\nFollow rules.')).toBe(true)
    expect(prompt.endsWith(expectedTail)).toBe(true)
    expect(prompt).not.toContain('session_123')
  })
})
