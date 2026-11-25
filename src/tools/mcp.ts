import type { Tool, ToolContext, ToolResult } from './base.js'

export type McpServerLifecycleState = 'registered' | 'active' | 'failed'
export type McpExposureMode = 'eager' | 'lazy'

export interface McpGatewayServerStatus {
  readonly name: string
  readonly transport: 'stdio' | 'http'
  readonly state: McpServerLifecycleState
  readonly connected: boolean
  readonly toolCount: number
  readonly mode: McpExposureMode
  readonly allowTools?: readonly string[]
  readonly denyTools?: readonly string[]
  readonly config?: Readonly<Record<string, unknown>>
  readonly lastError?: string
}

export interface McpGatewayServerRegistration {
  readonly name: string
  readonly transport?: 'stdio' | 'http'
  readonly mode?: McpExposureMode
  readonly command?: string
  readonly args?: readonly string[]
  readonly cwd?: string
  readonly env?: Readonly<Record<string, string>>
  readonly url?: string
  readonly headers?: Readonly<Record<string, string>>
  readonly allowTools?: readonly string[]
  readonly denyTools?: readonly string[]
  readonly connect?: boolean
}

export interface McpGatewayToolDescriptor {
  readonly name: string
  readonly server?: string
  readonly originalName?: string
  readonly mode?: McpExposureMode
  readonly policy?: 'allow' | 'ask' | 'deny'
  readonly description: string
  readonly inputSchema: Record<string, unknown>
}

export interface McpGatewayClientOptions {
  /** Base URL of the oh-mcp gateway (e.g. "http://127.0.0.1:4090"). */
  readonly baseUrl: string
  readonly headers?: Readonly<Record<string, string>>
  readonly fetchImpl?: typeof fetch
}

/**
 * Thin client bridging an `oh-mcp` gateway into OpenHarness's `ToolRegistry` and Web UI.
 */
export class McpGatewayClient {
  readonly baseUrl: string
  private readonly fetchImpl: typeof fetch

  constructor(private readonly options: McpGatewayClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '')
    this.fetchImpl = options.fetchImpl ?? fetch
  }

  async listServers(signal?: AbortSignal): Promise<McpGatewayServerStatus[]> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/servers`, {
      method: 'GET',
      headers: { Accept: 'application/json', ...this.options.headers },
      ...(signal ? { signal } : {}),
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      throw new Error(`MCP gateway listServers failed (${res.status}): ${text || res.statusText}`)
    }
    const data = (await res.json()) as { servers?: McpGatewayServerStatus[] }
    return data.servers ?? []
  }

  async registerServer(entry: McpGatewayServerRegistration, signal?: AbortSignal): Promise<McpGatewayServerStatus[]> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/servers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...this.options.headers },
      body: JSON.stringify(entry),
      ...(signal ? { signal } : {}),
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      throw new Error(`MCP gateway registerServer failed (${res.status}): ${text || res.statusText}`)
    }
    const data = (await res.json()) as { servers?: McpGatewayServerStatus[] }
    return data.servers ?? []
  }

  async connectServer(name: string, signal?: AbortSignal): Promise<McpGatewayServerStatus[]> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/servers/${encodeURIComponent(name)}/connect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...this.options.headers },
      body: '{}',
      ...(signal ? { signal } : {}),
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      throw new Error(`MCP gateway connectServer failed (${res.status}): ${text || res.statusText}`)
    }
    const data = (await res.json()) as { servers?: McpGatewayServerStatus[] }
    return data.servers ?? []
  }

  async disconnectServer(name: string, signal?: AbortSignal): Promise<McpGatewayServerStatus[]> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/servers/${encodeURIComponent(name)}/disconnect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...this.options.headers },
      body: '{}',
      ...(signal ? { signal } : {}),
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      throw new Error(`MCP gateway disconnectServer failed (${res.status}): ${text || res.statusText}`)
    }
    const data = (await res.json()) as { servers?: McpGatewayServerStatus[] }
    return data.servers ?? []
  }

  async updateServer(
    name: string,
    patch: { mode?: McpExposureMode; allowTools?: readonly string[]; denyTools?: readonly string[] },
    signal?: AbortSignal,
  ): Promise<McpGatewayServerStatus[]> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/servers/${encodeURIComponent(name)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...this.options.headers },
      body: JSON.stringify(patch),
      ...(signal ? { signal } : {}),
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      throw new Error(`MCP gateway updateServer failed (${res.status}): ${text || res.statusText}`)
    }
    const data = (await res.json()) as { servers?: McpGatewayServerStatus[] }
    return data.servers ?? []
  }

  async removeServer(name: string, signal?: AbortSignal): Promise<McpGatewayServerStatus[]> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/servers/${encodeURIComponent(name)}`, {
      method: 'DELETE',
      headers: { Accept: 'application/json', ...this.options.headers },
      ...(signal ? { signal } : {}),
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      throw new Error(`MCP gateway removeServer failed (${res.status}): ${text || res.statusText}`)
    }
    const data = (await res.json()) as { servers?: McpGatewayServerStatus[] }
    return data.servers ?? []
  }

  async listToolDescriptors(options: { all?: boolean; signal?: AbortSignal } = {}): Promise<McpGatewayToolDescriptor[]> {
    const query = options.all ? '?all=true' : ''
    const res = await this.fetchImpl(`${this.baseUrl}/api/tools${query}`, {
      method: 'GET',
      headers: { Accept: 'application/json', ...this.options.headers },
      ...(options.signal ? { signal: options.signal } : {}),
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      throw new Error(`MCP gateway listTools failed (${res.status}): ${text || res.statusText}`)
    }
    const data = (await res.json()) as { tools?: McpGatewayToolDescriptor[] }
    return data.tools ?? []
  }

  async listTools(signal?: AbortSignal): Promise<Tool[]> {
    const descriptors = await this.listToolDescriptors({ ...(signal ? { signal } : {}) })
    return descriptors.map(desc => this.createTool(desc))
  }

  async callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/tools/call`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        ...this.options.headers,
      },
      body: JSON.stringify({ name, arguments: args }),
      ...(signal ? { signal } : {}),
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      return { content: `MCP gateway callTool "${name}" failed (${res.status}): ${text || res.statusText}`, isError: true }
    }
    const data = (await res.json()) as { content?: unknown; isError?: boolean }
    if (typeof data.content !== 'string') {
      return { content: `MCP gateway returned non-text content for "${name}"`, isError: true }
    }
    return {
      content: data.content,
      ...(data.isError ? { isError: true } : {}),
    }
  }

  createTool(descriptor: McpGatewayToolDescriptor): Tool {
    const isReadOnlyMeta = descriptor.name === 'mcp_list_tools' || descriptor.name === 'mcp_describe_tool'
    return {
      name: descriptor.name,
      description: descriptor.description,
      inputSchema: descriptor.inputSchema,
      ...(isReadOnlyMeta ? { parallel: true } : {}),
      run: (args: Record<string, unknown>, ctx: ToolContext) => this.callTool(descriptor.name, args, ctx.signal),
    }
  }
}
