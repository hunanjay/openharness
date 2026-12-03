import type { Tool, ToolContext, ToolResult } from './base.js'

export type AgentExposureMode = 'eager' | 'lazy'
export type AgentLifecycleState = 'registered' | 'active' | 'disabled'

export interface AgentGatewaySubagentStatus {
  readonly name: string
  readonly namespacedName: string
  readonly description: string
  readonly systemPrompt: string
  readonly mode: AgentExposureMode
  readonly policy: 'allow' | 'ask' | 'deny'
  readonly parallel: boolean
  readonly provider?: string
  readonly model?: string
  readonly maxTurns: number
  readonly allowedTools: readonly string[]
  readonly state: AgentLifecycleState
  readonly enabled: boolean
  readonly runCount: number
  readonly errorCount: number
  readonly avgDurationMs: number
  readonly lastDurationMs?: number
  readonly totalTokens: number
  readonly lastError?: string
}

export interface AgentGatewayRegistration {
  readonly name: string
  readonly description: string
  readonly systemPrompt: string
  readonly mode?: AgentExposureMode
  readonly policy?: 'allow' | 'ask' | 'deny'
  readonly parallel?: boolean
  readonly provider?: string
  readonly model?: string
  readonly maxTurns?: number
  readonly allowedTools?: readonly string[]
  readonly enabled?: boolean
}

export interface AgentGatewayToolDescriptor {
  readonly name: string
  readonly agent?: string
  readonly mode?: AgentExposureMode
  readonly enabled?: boolean
  readonly policy?: 'allow' | 'ask' | 'deny'
  readonly parallel?: boolean
  readonly description: string
  readonly inputSchema: Record<string, unknown>
}

export interface RouteProviderContext {
  readonly provider?: string
  readonly model?: string
  readonly apiKey?: string
  readonly baseUrl?: string
  readonly thinking?: boolean
}

export interface AgentGatewayClientOptions {
  /** Base URL of the oh-agents gateway (e.g. "http://127.0.0.1:4091"). */
  readonly baseUrl: string
  readonly headers?: Readonly<Record<string, string>>
  readonly fetchImpl?: typeof fetch
  readonly defaultCwd?: string
  readonly routeProvider?: RouteProviderContext
  /** Timeout in ms for subagent execution tools (`agent__*` and `agent_delegate`). Defaults to 300_000 (5 min). */
  readonly timeoutMs?: number
}

/**
 * Thin client bridging a standalone `oh-agents` Subagent Gateway into OpenHarness's Route Agent `ToolRegistry` and Web UI.
 */
export class AgentGatewayClient {
  readonly baseUrl: string
  private readonly fetchImpl: typeof fetch

  constructor(private readonly options: AgentGatewayClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '')
    this.fetchImpl = options.fetchImpl ?? fetch
  }

  private async requestJson<T>(
    action: string,
    path: string,
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE' = 'GET',
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<T> {
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers: {
        Accept: 'application/json',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...this.options.headers,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      ...(signal ? { signal } : {}),
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      throw new Error(`Agent gateway ${action} failed (${res.status}): ${text || res.statusText}`)
    }
    return (await res.json()) as T
  }

  async listAgents(signal?: AbortSignal): Promise<AgentGatewaySubagentStatus[]> {
    const data = await this.requestJson<{ agents?: AgentGatewaySubagentStatus[] }>('listAgents', '/api/agents', 'GET', undefined, signal)
    return data.agents ?? []
  }

  async registerAgent(entry: AgentGatewayRegistration, signal?: AbortSignal): Promise<AgentGatewaySubagentStatus[]> {
    const data = await this.requestJson<{ agents?: AgentGatewaySubagentStatus[] }>('registerAgent', '/api/agents', 'POST', entry, signal)
    return data.agents ?? []
  }

  async enableAgent(name: string, signal?: AbortSignal): Promise<AgentGatewaySubagentStatus[]> {
    const data = await this.requestJson<{ agents?: AgentGatewaySubagentStatus[] }>(
      'enableAgent',
      `/api/agents/${encodeURIComponent(name)}/enable`,
      'POST',
      {},
      signal,
    )
    return data.agents ?? []
  }

  async disableAgent(name: string, signal?: AbortSignal): Promise<AgentGatewaySubagentStatus[]> {
    const data = await this.requestJson<{ agents?: AgentGatewaySubagentStatus[] }>(
      'disableAgent',
      `/api/agents/${encodeURIComponent(name)}/disable`,
      'POST',
      {},
      signal,
    )
    return data.agents ?? []
  }

  async updateAgent(
    name: string,
    patch: Partial<AgentGatewayRegistration>,
    signal?: AbortSignal,
  ): Promise<AgentGatewaySubagentStatus[]> {
    const data = await this.requestJson<{ agents?: AgentGatewaySubagentStatus[] }>(
      'updateAgent',
      `/api/agents/${encodeURIComponent(name)}`,
      'PATCH',
      patch,
      signal,
    )
    return data.agents ?? []
  }

  async removeAgent(name: string, signal?: AbortSignal): Promise<AgentGatewaySubagentStatus[]> {
    const data = await this.requestJson<{ agents?: AgentGatewaySubagentStatus[] }>(
      'removeAgent',
      `/api/agents/${encodeURIComponent(name)}`,
      'DELETE',
      undefined,
      signal,
    )
    return data.agents ?? []
  }

  async listToolDescriptors(options: { all?: boolean; signal?: AbortSignal } = {}): Promise<AgentGatewayToolDescriptor[]> {
    const query = options.all ? '?all=true' : ''
    const data = await this.requestJson<{ tools?: AgentGatewayToolDescriptor[] }>('listTools', `/api/tools${query}`, 'GET', undefined, options.signal)
    return data.tools ?? []
  }

  async listTools(signal?: AbortSignal): Promise<Tool[]> {
    const descriptors = await this.listToolDescriptors({ ...(signal ? { signal } : {}) })
    return descriptors.map(desc => this.createTool(desc))
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    options: { cwd?: string; signal?: AbortSignal; routeProvider?: RouteProviderContext } = {},
  ): Promise<ToolResult> {
    const cwd = options.cwd ?? this.options.defaultCwd
    const routeProvider = options.routeProvider ?? this.options.routeProvider
    const res = await this.fetchImpl(`${this.baseUrl}/api/tools/call`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        ...this.options.headers,
      },
      body: JSON.stringify({
        name,
        arguments: args,
        ...(cwd ? { cwd } : {}),
        ...(routeProvider ? { routeProvider } : {}),
      }),
      ...(options.signal ? { signal: options.signal } : {}),
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      return { content: `Agent gateway callTool "${name}" failed (${res.status}): ${text || res.statusText}`, isError: true }
    }
    const data = (await res.json()) as { content?: unknown; isError?: boolean }
    if (typeof data.content !== 'string') {
      return { content: `Agent gateway returned non-text content for "${name}"`, isError: true }
    }
    return {
      content: data.content,
      ...(data.isError ? { isError: true } : {}),
    }
  }

  createTool(descriptor: AgentGatewayToolDescriptor): Tool {
    const isParallel = Boolean(descriptor.parallel) || descriptor.name === 'agent_list' || descriptor.name === 'agent_describe'
    const isSubagentExecution = descriptor.name.startsWith('agent__') || descriptor.name === 'agent_delegate'
    const timeoutMs = isSubagentExecution ? (this.options.timeoutMs ?? 300_000) : undefined
    return {
      name: descriptor.name,
      description: descriptor.description,
      inputSchema: descriptor.inputSchema,
      ...(isParallel ? { parallel: true } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      run: (args: Record<string, unknown>, ctx: ToolContext) =>
        this.callTool(descriptor.name, args, {
          ...(ctx.cwd ? { cwd: ctx.cwd } : {}),
          signal: ctx.signal,
        }),
    }
  }
}
