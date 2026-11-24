import { randomUUID } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export interface WorkspaceRecord {
  readonly id: string
  readonly title: string
  readonly path: string
  readonly status: 'ok' | 'missing-dir'
  readonly isDefault: boolean
  readonly createdAt: number
  readonly updatedAt: number
}

interface WorkspaceRow {
  id: string
  title: string
  path: string
  created_at: number
  updated_at: number
}

function checkDirStatus(dirPath: string): 'ok' | 'missing-dir' {
  try {
    return existsSync(dirPath) && statSync(dirPath).isDirectory() ? 'ok' : 'missing-dir'
  } catch {
    return 'missing-dir'
  }
}

/**
 * SQLite-backed workspace registry for OpenHarness Web, modeled after dsh-workspace:
 * binds stable IDs to canonical realpath directories and checks live directory status.
 */
export class WorkspaceStore {
  private readonly db: DatabaseSync
  readonly defaultWorkspaceDir: string

  constructor(dbPath: string, defaultWorkspaceDir: string) {
    this.defaultWorkspaceDir = resolve(defaultWorkspaceDir)
    mkdirSync(this.defaultWorkspaceDir, { recursive: true })
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true })
      closeSync(openSync(dbPath, 'a', 0o600))
    }
    this.db = new DatabaseSync(dbPath)
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS workspaces (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        path TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `)
    this.ensureDefault()
  }

  private ensureDefault(): void {
    const canonical = realpathSync(this.defaultWorkspaceDir)
    const now = Date.now()
    this.db
      .prepare(
        `INSERT OR IGNORE INTO workspaces (id, title, path, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run('default', 'Default Sandbox', canonical, now, now)
  }

  list(): WorkspaceRecord[] {
    const rows = this.db
      .prepare('SELECT id, title, path, created_at, updated_at FROM workspaces ORDER BY (id = \'default\') DESC, updated_at DESC')
      .all() as unknown as WorkspaceRow[]
    return rows.map(r => ({
      id: r.id,
      title: r.title,
      path: r.path,
      status: checkDirStatus(r.path),
      isDefault: r.id === 'default',
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }))
  }

  get(id: string): WorkspaceRecord | undefined {
    const row = this.db
      .prepare('SELECT id, title, path, created_at, updated_at FROM workspaces WHERE id = ?')
      .get(id) as WorkspaceRow | undefined
    if (!row) return undefined
    return {
      id: row.id,
      title: row.title,
      path: row.path,
      status: checkDirStatus(row.path),
      isDefault: row.id === 'default',
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  add(targetPath: string, title?: string): WorkspaceRecord {
    const resolved = resolve(targetPath.trim())
    if (!existsSync(resolved) || !statSync(resolved).isDirectory()) {
      throw new Error(`Workspace path does not exist or is not a directory: ${targetPath}`)
    }
    const canonical = realpathSync(resolved)
    const existing = this.db
      .prepare('SELECT id, title, path, created_at, updated_at FROM workspaces WHERE path = ?')
      .get(canonical) as WorkspaceRow | undefined
    const now = Date.now()
    if (existing) {
      const nextTitle = title?.trim() || existing.title
      this.db.prepare('UPDATE workspaces SET title = ?, updated_at = ? WHERE id = ?').run(nextTitle, now, existing.id)
      return this.get(existing.id)!
    }
    const id = `ws-${randomUUID().slice(0, 8)}`
    const resolvedTitle = title?.trim() || basename(canonical) || canonical
    this.db
      .prepare('INSERT INTO workspaces (id, title, path, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run(id, resolvedTitle, canonical, now, now)
    return this.get(id)!
  }

  delete(id: string): boolean {
    if (id === 'default') return false
    const info = this.db.prepare('DELETE FROM workspaces WHERE id = ?').run(id)
    return Number(info.changes) > 0
  }

  close(): void {
    this.db.close()
  }
}
