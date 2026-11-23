import { describe, expect, it } from 'vitest'
import {
  AnthropicProvider,
  DeepSeekProvider,
  OPENAI_COMPATIBLE_BASE_URLS,
  OpenAICompatibleProvider,
  type ToolSchema,
} from '../src/index.js'

const sampleTools: ToolSchema[] = [
  {
    name: 'read_file',
    description: 'Read file',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  },
]

describe('LLM Providers', () => {
  it('maps OpenAI-compatible vendors and preserves reasoning_content for deepseek-reasoner', async () => {
    let capturedUrl = ''
    let capturedBody: Record<string, unknown> = {}

    const mockFetch: typeof fetch = async (input, init) => {
      capturedUrl = String(input)
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      return new globalThis.Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: 'tool_calls',
              message: {
                reasoning_content: 'Need to inspect README.md first.',
                content: null,
                tool_calls: [
                  {
                    id: 'call_1',
                    type: 'function',
                    function: { name: 'read_file', arguments: '{"path":"README.md"}' },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    }

    const provider = new OpenAICompatibleProvider({
      vendor: 'deepseek',
      apiKey: 'test-key',
      model: 'deepseek-reasoner',
      thinking: false,
      fetchImpl: mockFetch,
    })

    const res = await provider.complete(
      'You are helpful.',
      [
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'Previous thought' },
            { type: 'tool_use', id: 'call_0', name: 'read_file', input: { path: 'a.txt' } },
          ],
        },
        { role: 'user', content: [{ type: 'tool_result', toolUseId: 'call_0', content: 'ok' }] },
      ],
      sampleTools,
    )

    expect(capturedUrl).toBe(`${OPENAI_COMPATIBLE_BASE_URLS.deepseek}/chat/completions`)
    expect(capturedBody['model']).toBe('deepseek-reasoner')
    expect(capturedBody['thinking']).toEqual({ type: 'disabled' })
    const sentMessages = capturedBody['messages'] as Array<Record<string, unknown>>
    expect(sentMessages[1]?.['reasoning_content']).toBe('Previous thought')
    expect(res.stopReason).toBe('tool_use')
    expect(res.content).toEqual([
      { type: 'thinking', thinking: 'Need to inspect README.md first.' },
      { type: 'tool_use', id: 'call_1', name: 'read_file', input: { path: 'README.md' } },
    ])
    expect(res.usage).toEqual({ inputTokens: 10, outputTokens: 5 })
  })

  it('maps Anthropic Messages API requests and tool_result blocks', async () => {
    let capturedUrl = ''
    let capturedBody: Record<string, unknown> = {}

    const mockFetch: typeof fetch = async (input, init) => {
      capturedUrl = String(input)
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      return new globalThis.Response(
        JSON.stringify({
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'All done.' }],
          usage: { input_tokens: 20, output_tokens: 8 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    }

    const provider = new AnthropicProvider({
      apiKey: 'ant-key',
      model: 'claude-3-7-sonnet-latest',
      fetchImpl: mockFetch,
    })

    const res = await provider.complete(
      'System prompt',
      [
        { role: 'user', content: [{ type: 'tool_result', toolUseId: 'call_1', content: 'ok' }] },
      ],
      sampleTools,
    )

    expect(capturedUrl).toBe('https://api.anthropic.com/v1/messages')
    expect(capturedBody['system']).toBe('System prompt')
    expect(res.stopReason).toBe('end_turn')
    expect(res.content).toEqual([{ type: 'text', text: 'All done.' }])
  })

  it('maps DeepSeek native Messages API with thinking and effort config', async () => {
    let capturedUrl = ''
    let capturedBody: Record<string, unknown> = {}

    const mockFetch: typeof fetch = async (input, init) => {
      capturedUrl = String(input)
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      return new globalThis.Response(
        JSON.stringify({
          stop_reason: 'end_turn',
          content: [
            { type: 'thinking', thinking: 'Step by step', signature: 'sig-1' },
            { type: 'text', text: 'Final answer' },
          ],
          usage: { input_tokens: 12, output_tokens: 15 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    }

    const provider = new DeepSeekProvider({
      apiKey: 'ds-key',
      model: 'deepseek-reasoner',
      thinking: true,
      effort: 'high',
      fetchImpl: mockFetch,
    })

    const res = await provider.complete(
      'System prompt',
      [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }],
      sampleTools,
    )

    expect(capturedUrl).toBe('https://api.deepseek.com/anthropic/v1/messages')
    expect(capturedBody['thinking']).toEqual({ type: 'enabled' })
    expect(capturedBody['output_config']).toEqual({ effort: 'high' })
    expect(res.content).toEqual([
      { type: 'thinking', thinking: 'Step by step', signature: 'sig-1' },
      { type: 'text', text: 'Final answer' },
    ])
  })

  it('streams OpenAI-compatible SSE deltas and tool_calls', async () => {
    const sseBody = [
      'data: {"choices":[{"delta":{"reasoning_content":"Think "}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"Hello "}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"world"}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"read_file","arguments":"{\\"path\\":"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"a.txt\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n',
      'data: [DONE]\n\n',
    ].join('')

    const mockFetch: typeof fetch = async () =>
      new globalThis.Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(sseBody))
            controller.close()
          },
        }),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      )

    const provider = new OpenAICompatibleProvider({
      vendor: 'deepseek',
      apiKey: 'k',
      model: 'deepseek-flash',
      fetchImpl: mockFetch,
    })

    const deltas: string[] = []
    let doneRes: unknown
    for await (const ev of provider.stream('sys', [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], sampleTools)) {
      if (ev.type === 'done') doneRes = ev.response
      else deltas.push(`${ev.type}:${ev.text}`)
    }

    expect(deltas).toEqual(['thinking_delta:Think ', 'text_delta:Hello ', 'text_delta:world'])
    expect(doneRes).toEqual({
      stopReason: 'tool_use',
      content: [
        { type: 'thinking', thinking: 'Think ' },
        { type: 'text', text: 'Hello world' },
        { type: 'tool_use', id: 'c1', name: 'read_file', input: { path: 'a.txt' } },
      ],
    })
  })

  it('streams DeepSeek native Messages SSE events', async () => {
    const sseBody = [
      'event: message_start\ndata: {"type":"message_start","usage":{"input_tokens":5}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Plan"}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Hi!"}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":3}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join('')

    const mockFetch: typeof fetch = async () =>
      new globalThis.Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(sseBody))
            controller.close()
          },
        }),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      )

    const provider = new DeepSeekProvider({
      apiKey: 'k',
      model: 'deepseek-flash',
      fetchImpl: mockFetch,
    })

    const deltas: string[] = []
    let doneRes: unknown
    for await (const ev of provider.stream('sys', [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], sampleTools)) {
      if (ev.type === 'done') doneRes = ev.response
      else deltas.push(`${ev.type}:${ev.text}`)
    }

    expect(deltas).toEqual(['thinking_delta:Plan', 'text_delta:Hi!'])
    expect(doneRes).toEqual({
      stopReason: 'end_turn',
      content: [
        { type: 'thinking', thinking: 'Plan' },
        { type: 'text', text: 'Hi!' },
      ],
      usage: { inputTokens: 5, outputTokens: 3 },
    })
  })
})

it('rejects truncated and error streams before yielding a final response', async () => {
  const stream = (body: string): typeof fetch => async () => new globalThis.Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
  for (const body of [
    'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n',
    'data: {"error":{"message":"overloaded"}}\n\n',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c","function":{"name":"write_file","arguments":"{"}}]},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n',
  ]) {
    const provider = new OpenAICompatibleProvider({ vendor: 'openai', apiKey: 'x', model: 'x', fetchImpl: stream(body) })
    await expect(async () => { for await (const _ of provider.stream('', [], [])) {} }).rejects.toThrow()
  }
  for (const body of [
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"partial"}}\n\n',
    'event: error\ndata: {"type":"error","error":{"message":"overloaded"}}\n\n',
  ]) {
    const provider = new DeepSeekProvider({ apiKey: 'x', model: 'x', fetchImpl: stream(body) })
    await expect(async () => { for await (const _ of provider.stream('', [], [])) {} }).rejects.toThrow()
  }
})

it('explicitly rejects unsupported multimodal message blocks', async () => {
  const provider = new OpenAICompatibleProvider({ vendor: 'openai', apiKey: 'x', model: 'x', fetchImpl: async () => { throw new Error('request must not be sent') } })
  const message = { role: 'user', content: [{ type: 'image', url: 'https://example.test/image.png' }] }
  await expect(provider.complete('', [message as never], [])).rejects.toThrow('Unsupported content block')
  await expect(async () => { for await (const _ of provider.stream('', [message as never], [])) {} }).rejects.toThrow('Unsupported content block')
})

it('accepts SSE line endings split across network chunks', async () => {
  const chunks = ['data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\r', '\n\r', '\ndata: [DONE]\r', '\n\r', '\n']
  const provider = new OpenAICompatibleProvider({ vendor: 'openai', apiKey: 'x', model: 'x', fetchImpl: async () => new globalThis.Response(new ReadableStream({ start(controller) { for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk)); controller.close() } })) })
  const events = []
  for await (const event of provider.stream('', [], [])) events.push(event)
  expect(events.at(-1)).toMatchObject({ type: 'done', response: { content: [{ type: 'text', text: 'ok' }] } })
})


it('uses the Volcengine token-count endpoint with the configured model and request context', async () => {
  let url = ''
  let body: Record<string, unknown> = {}
  let headers: Record<string, string> = {}
  const provider = new OpenAICompatibleProvider({ vendor: 'volcengine', apiKey: 'test', model: 'doubao-test', fetchImpl: async (input, init) => {
    url = String(input); body = JSON.parse(String(init?.body)); headers = init?.headers as Record<string, string>
    return new globalThis.Response(JSON.stringify({ input_tokens: 123 }), { status: 200 })
  } })
  const messages = [{ role: 'user' as const, content: [{ type: 'tool_result' as const, toolUseId: 'call', content: 'result', isError: true }] }]
  expect(await provider.countInputTokens!('instructions', messages, sampleTools)).toEqual({ tokens: 123, exact: false })
  expect(url).toBe('https://ark.cn-beijing.volces.com/api/compatible/v1/messages/count_tokens')
  expect(headers['x-api-key']).toBe('test')
  expect(body).toEqual({ model: 'doubao-test', system: 'instructions', messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call', content: 'result', is_error: true }] }], tools: [{ name: 'read_file', description: 'Read file', input_schema: sampleTools[0]!.inputSchema }] })
})

it('does not send a custom endpoint credential to the default Volcengine counter', async () => {
  const provider = new OpenAICompatibleProvider({ vendor: 'volcengine', baseUrl: 'https://custom.example/v1', apiKey: 'test', model: 'custom' })
  expect(provider.countInputTokens).toBeUndefined()
})

it('reports Volcengine token counting errors without pretending the count is exact', async () => {
  for (const response of [new globalThis.Response('unavailable', { status: 429 }), new globalThis.Response('{"input_tokens":-1}', { status: 200 })]) {
    const provider = new OpenAICompatibleProvider({ vendor: 'volcengine', apiKey: 'test', model: 'doubao-test', fetchImpl: async () => response })
    await expect(provider.countInputTokens!('', [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }], [])).rejects.toThrow('token counting')
  }
})
