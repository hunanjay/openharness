import { lstatSync, realpathSync } from 'node:fs'
import { resolve, relative, isAbsolute, dirname } from 'node:path'

/** Check lexical paths and existing symlinks against the real workspace root. */
export class PathSandbox {
  readonly root: string

  constructor(cwd: string) {
    this.root = realpathSync(resolve(cwd))
  }

  resolveSafe(targetPath: string): string {
    const resolved = resolve(this.root, targetPath)
    const inside = (path: string) => {
      const rel = relative(this.root, path)
      return rel !== '..' && !rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) && !isAbsolute(rel)
    }
    if (!inside(resolved)) throw new Error(`Sandbox violation: "${targetPath}" escapes working directory`)
    let existing = resolved
    for (;;) {
      try {
        lstatSync(existing)
        break
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        const parent = dirname(existing)
        if (parent === existing) throw error
        existing = parent
      }
    }
    if (!inside(realpathSync(existing))) throw new Error(`Sandbox violation: "${targetPath}" escapes working directory`)
    return resolved
  }
}
