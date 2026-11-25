export type PolicyVerdict = 'allow' | 'ask' | 'deny'

export interface Policy {
  check(tool: string, args: Record<string, unknown>): PolicyVerdict | Promise<PolicyVerdict>
}

export type ArgPolicyMatcher = (args: Record<string, unknown>) => PolicyVerdict | undefined

export interface RulePolicyConfig {
  readonly allow?: readonly string[]
  readonly deny?: readonly string[]
  readonly defaultVerdict?: PolicyVerdict
  /** Allowed command prefixes for `bash` tool (when matched and free of shell chaining/redirection, upgrades 'ask' to 'allow'). */
  readonly allowBashPrefixes?: readonly string[]
  /** Denied command prefixes for `bash` tool (always returns 'deny' when matched). */
  readonly denyBashPrefixes?: readonly string[]
  /** Per-tool argument matchers evaluated before tool-level allow/fallback. */
  readonly rules?: Readonly<Record<string, ArgPolicyMatcher>>
}

function hasUnsafeShellOperators(cmd: string): boolean {
  return /[;&|`$<>\\\n\r]/.test(cmd)
}

function matchesPrefix(cmd: string, prefix: string): boolean {
  const p = prefix.trim()
  if (!p) return false
  return cmd === p || cmd.startsWith(`${p} `)
}

/**
 * Rule-based policy: tool deny list -> argument rules / bash prefix rules -> tool allow list -> defaultVerdict ('ask').
 */
export class RulePolicy implements Policy {
  private readonly allowSet: ReadonlySet<string>
  private readonly denySet: ReadonlySet<string>
  private readonly fallback: PolicyVerdict
  private readonly allowBashPrefixes: readonly string[]
  private readonly denyBashPrefixes: readonly string[]
  private readonly rules: Readonly<Record<string, ArgPolicyMatcher>>

  constructor(config: RulePolicyConfig = {}) {
    this.allowSet = new Set(config.allow ?? [])
    this.denySet = new Set(config.deny ?? [])
    this.fallback = config.defaultVerdict ?? 'ask'
    this.allowBashPrefixes = config.allowBashPrefixes ?? []
    this.denyBashPrefixes = config.denyBashPrefixes ?? []
    this.rules = config.rules ?? {}
  }

  check(tool: string, args: Record<string, unknown> = {}): PolicyVerdict {
    if (this.denySet.has(tool)) return 'deny'

    if (tool === 'bash' && typeof args['command'] === 'string') {
      const cmd = args['command'].trim()
      if (this.denyBashPrefixes.some(p => matchesPrefix(cmd, p))) {
        return 'deny'
      }
      if (
        !hasUnsafeShellOperators(cmd) &&
        this.allowBashPrefixes.some(p => matchesPrefix(cmd, p))
      ) {
        return 'allow'
      }
    }

    const customRule = this.rules[tool]
    if (customRule) {
      const verdict = customRule(args)
      if (verdict !== undefined) return verdict
    }

    if (this.allowSet.has(tool)) return 'allow'
    return this.fallback
  }
}
