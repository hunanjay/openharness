import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export type ProviderCredentialKey = 'deepseek' | 'openai' | 'anthropic' | 'volcengine' | 'qwen'

export interface CredentialStatus {
  readonly provider: ProviderCredentialKey
  readonly configured: boolean
  readonly source: 'saved' | 'env' | 'none'
  readonly masked?: string
}

const ENV_KEY_MAP: Record<ProviderCredentialKey, readonly string[]> = {
  deepseek: ['DEEPSEEK_API_KEY', 'DEEPSEEK_HARNESS_API_KEY'],
  openai: ['OPENAI_API_KEY'],
  anthropic: ['ANTHROPIC_API_KEY'],
  volcengine: ['ARK_API_KEY'],
  qwen: ['DASHSCOPE_API_KEY'],
}

function resolveEnvKey(provider: ProviderCredentialKey): string {
  for (const name of ENV_KEY_MAP[provider]) {
    const val = process.env[name]?.trim()
    if (val) return val
  }
  return ''
}

export function maskApiKey(key: string): string {
  const trimmed = key.trim()
  if (trimmed.length <= 8) return '****'
  return `${trimmed.slice(0, 4)}...${trimmed.slice(-4)}`
}

/**
 * Local credential store persisting API keys to `.openharness/credentials.json` (mode 0600).
 * Never exposes raw keys in status responses.
 */
export class CredentialStore {
  constructor(private readonly filePath: string) {}

  private readAll(): Partial<Record<ProviderCredentialKey, string>> {
    if (!existsSync(this.filePath)) return {}
    try {
      const raw = readFileSync(this.filePath, 'utf8')
      return JSON.parse(raw) as Partial<Record<ProviderCredentialKey, string>>
    } catch {
      return {}
    }
  }

  private writeAll(data: Partial<Record<ProviderCredentialKey, string>>): void {
    mkdirSync(dirname(this.filePath), { recursive: true })
    writeFileSync(this.filePath, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 })
    try {
      chmodSync(this.filePath, 0o600)
    } catch {
      // Ignore chmod failures on platforms that do not support POSIX file modes.
    }
  }

  set(provider: ProviderCredentialKey, apiKey: string): void {
    const trimmed = apiKey.trim()
    if (!trimmed) throw new Error('API key cannot be empty')
    const data = this.readAll()
    data[provider] = trimmed
    this.writeAll(data)
  }

  delete(provider: ProviderCredentialKey): void {
    const data = this.readAll()
    delete data[provider]
    this.writeAll(data)
  }

  resolve(provider: ProviderCredentialKey, inlineKey?: string): string {
    const inline = inlineKey?.trim()
    if (inline) return inline

    const saved = this.readAll()[provider]?.trim()
    if (saved) return saved

    return resolveEnvKey(provider)
  }

  listStatus(): CredentialStatus[] {
    const saved = this.readAll()
    const providers: ProviderCredentialKey[] = ['deepseek', 'openai', 'anthropic', 'volcengine', 'qwen']

    return providers.map(provider => {
      const savedKey = saved[provider]?.trim()
      if (savedKey) {
        return { provider, configured: true, source: 'saved', masked: maskApiKey(savedKey) }
      }
      const envKey = resolveEnvKey(provider)
      if (envKey) {
        return { provider, configured: true, source: 'env', masked: maskApiKey(envKey) }
      }
      return { provider, configured: false, source: 'none' }
    })
  }
}
