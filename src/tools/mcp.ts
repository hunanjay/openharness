import type { Tool, ToolContext, ToolResult } from './base.js'

export interface McpGatewayToolDescriptor {
  readonly name: string
  readonly server?: string
  readonly originalName?: string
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
 * Thin client bridging an `oh-mcp` gateway into OpenHarness's `ToolRegistry`.
 */
export class McpGatewayClient {
  private readonly baseUrl: string
  private readonly fetchImpl: typeof fetch

  constructor(private readonly options: McpGatewayClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '')
    this.fetchImpl = options.fetchImpl ?? fetch
  }

  async listTools(signal?: AbortSignal): Promise<Tool[]> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/tools`, {
      method: 'GET',
      headers: { Accept: 'application/json', ...this.options.headers },
      ...(signal ? { signal } : {}),
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      throw new Error(`MCP gateway listTools failed (${res.status}): ${text || res.statusText}`)
    }
    const data = (await res.json()) as { tools?: McpGatewayToolDescriptor[] }
    return (data.tools ?? []).map(desc => this.createTool(desc))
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
    return {
      name: descriptor.name,
      description: descriptor.description,
      inputSchema: descriptor.inputSchema,
      run: (args: Record<string, unknown>, ctx: ToolContext) => this.callTool(descriptor.name, args, ctx.signal),
    }
  }
}
