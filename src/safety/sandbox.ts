import { resolve, relative, isAbsolute } from 'node:path'

/**
 * Confines file paths to the configured working directory (cwd).
 */
export class PathSandbox {
  readonly root: string

  constructor(cwd: string) {
    this.root = resolve(cwd)
  }

  resolveSafe(targetPath: string): string {
    const resolved = resolve(this.root, targetPath)
    const rel = relative(this.root, resolved)
    if (rel.startsWith('..') || isAbsolute(rel)) {
      throw new Error(`Sandbox violation: "${targetPath}" escapes working directory "${this.root}"`)
    }
    return resolved
  }
}
