export type PolicyVerdict = 'allow' | 'ask' | 'deny'

export interface Policy {
  check(tool: string, args: Record<string, unknown>): PolicyVerdict | Promise<PolicyVerdict>
}

export interface RulePolicyConfig {
  readonly allow?: readonly string[]
  readonly deny?: readonly string[]
  readonly defaultVerdict?: PolicyVerdict
}

/**
 * Simple rule-based policy: deny list -> allow list -> defaultVerdict (defaults to 'ask').
 */
export class RulePolicy implements Policy {
  private readonly allowSet: ReadonlySet<string>
  private readonly denySet: ReadonlySet<string>
  private readonly fallback: PolicyVerdict

  constructor(config: RulePolicyConfig = {}) {
    this.allowSet = new Set(config.allow ?? [])
    this.denySet = new Set(config.deny ?? [])
    this.fallback = config.defaultVerdict ?? 'ask'
  }

  check(tool: string): PolicyVerdict {
    if (this.denySet.has(tool)) return 'deny'
    if (this.allowSet.has(tool)) return 'allow'
    return this.fallback
  }
}
