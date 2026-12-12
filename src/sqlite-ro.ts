import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import { createRequire } from 'node:module'
import type { Execute } from './runner/types'

export type NodeSqliteDatabase = {
  prepare(sql: string): {
    get(...params: unknown[]): Record<string, unknown> | undefined
    all(...params: unknown[]): Array<Record<string, unknown>>
  }
  close(): void
}

export type NodeSqliteModule = {
  DatabaseSync: new (location: string, options?: { readOnly?: boolean; timeout?: number }) => NodeSqliteDatabase
}

export type NodeSqliteLoader = () => NodeSqliteModule | null

export type SqliteBackendKind = 'node-sqlite' | 'sqlite3-cli' | 'none'

let cachedNodeSqlite: NodeSqliteModule | null | undefined
let sqliteCliMissingForPath: string | null = null

export function loadNodeSqlite(loader?: NodeSqliteLoader): NodeSqliteModule | null {
  if (loader) {
    try {
      const mod = loader()
      return mod && typeof mod.DatabaseSync === 'function' ? mod : null
    } catch {
      return null
    }
  }
  if (process.env.CR_MODEL_SWITCHER_DISABLE_NODE_SQLITE === '1') return null
  if (cachedNodeSqlite !== undefined) return cachedNodeSqlite
  try {
    const req = createRequire(import.meta.url)
    const mod = req('node:sqlite') as Partial<NodeSqliteModule> | null
    cachedNodeSqlite = mod && typeof mod.DatabaseSync === 'function' ? (mod as NodeSqliteModule) : null
  } catch {
    cachedNodeSqlite = null
  }
  return cachedNodeSqlite
}

export function isNodeSqliteAvailable(loader?: NodeSqliteLoader): boolean {
  return loadNodeSqlite(loader) !== null
}

export function buildSqliteFileUri(
  dbPath: string,
  immutable: boolean,
  platform: NodeJS.Platform = process.platform
): string {
  const isWin = platform === 'win32' || /^[A-Za-z]:[\\/]/.test(dbPath)
  const normalizedPath = isWin
    ? '/' + dbPath.replace(/\\/g, '/').replace(/^\/+/, '')
    : dbPath
  const encodedPath = normalizedPath
    .replace(/%/g, '%25')
    .replace(/\?/g, '%3F')
    .replace(/#/g, '%23')
  return immutable ? `file:${encodedPath}?mode=ro&immutable=1` : `file:${encodedPath}?mode=ro`
}

function hasActiveJournalOrWalSidecar(dbPath: string): boolean {
  try {
    const wal = fs.statSync(`${dbPath}-wal`, { throwIfNoEntry: false })
    if (wal && wal.size > 0) return true
    if (fs.statSync(`${dbPath}-shm`, { throwIfNoEntry: false })) return true
    if (fs.statSync(`${dbPath}-journal`, { throwIfNoEntry: false })) return true
  } catch { /* ignore */ }
  return false
}

function isSqliteLockError(err: unknown): boolean {
  const rec = err as { errcode?: unknown; message?: unknown; stderr?: unknown } | null
  const errcode = typeof rec?.errcode === 'number' ? rec.errcode : undefined
  if (errcode === 5 || errcode === 6 || (errcode !== undefined && ((errcode & 0xff) === 5 || (errcode & 0xff) === 6))) {
    return true
  }
  const msg = String(rec?.stderr || rec?.message || err || '')
  return /database\s+is\s+locked|sqlite_busy|sqlite_locked|\bbusy\b|temporarily\s+unavailable/i.test(msg)
}

export type ScalarSqliteQueryResult = {
  raw: string | null
  usedImmutable: boolean
  backend: SqliteBackendKind
}

export type ScalarSqliteQueryOptions = {
  preferImmutable?: boolean
  platform?: NodeJS.Platform
  nodeSqliteLoader?: NodeSqliteLoader
  sqliteCliBin?: string
}

/**
 * Layered read-only scalar SQLite query:
 * 1. Prefer Node.js built-in `node:sqlite` (`DatabaseSync` with `readOnly: true`, immediate `close()` in `finally`),
 *    so Windows never depends on an external `sqlite3.exe` binary.
 * 2. Fall back seamlessly to external `sqlite3` CLI (with `windowsHide: true`) only when `node:sqlite` is unavailable.
 */
export function querySqliteScalarSync(
  dbPath: string,
  sql: string,
  deadline: number,
  options: ScalarSqliteQueryOptions = {}
): ScalarSqliteQueryResult {
  const preferImmutable = Boolean(options.preferImmutable)
  const platform = options.platform ?? process.platform
  if (Date.now() >= deadline || !fs.existsSync(dbPath)) {
    return { raw: null, usedImmutable: preferImmutable, backend: 'none' }
  }

  const nodeSqlite = loadNodeSqlite(options.nodeSqliteLoader)
  if (nodeSqlite) {
    const runWithNodeSqlite = (immutable: boolean): string => {
      const remainingMs = Math.max(1, Math.min(1000, deadline - Date.now()))
      const uri = buildSqliteFileUri(dbPath, immutable, platform)
      const db = new nodeSqlite.DatabaseSync(uri, { readOnly: true, timeout: remainingMs })
      try {
        const row = db.prepare(sql).get()
        if (!row || typeof row !== 'object') return ''
        const vals = Object.values(row)
        const first = vals[0]
        return first === null || first === undefined ? '' : String(first)
      } finally {
        try { db.close() } catch { /* ignore */ }
      }
    }

    const useImmutableDirectly = preferImmutable || !hasActiveJournalOrWalSidecar(dbPath)
    if (useImmutableDirectly) {
      try {
        return { raw: runWithNodeSqlite(true), usedImmutable: true, backend: 'node-sqlite' }
      } catch {
        return { raw: null, usedImmutable: true, backend: 'node-sqlite' }
      }
    }
    try {
      return { raw: runWithNodeSqlite(false), usedImmutable: false, backend: 'node-sqlite' }
    } catch (err) {
      if (Date.now() >= deadline || isSqliteLockError(err)) {
        return { raw: null, usedImmutable: false, backend: 'node-sqlite' }
      }
      // Closed WAL-mode databases without a -shm sidecar fail under ?mode=ro because WAL recovery
      // needs write access to create -shm. Retry once with &immutable=1 for a zero-sidecar read.
      try {
        return { raw: runWithNodeSqlite(true), usedImmutable: true, backend: 'node-sqlite' }
      } catch {
        return { raw: null, usedImmutable: false, backend: 'node-sqlite' }
      }
    }
  }

  // Fallback to external sqlite3 CLI when runtime lacks node:sqlite.
  const cliBin = options.sqliteCliBin?.trim() || 'sqlite3'
  const envPath = `${cliBin}\0${process.env.PATH ?? ''}`
  if (sqliteCliMissingForPath === envPath) {
    return { raw: null, usedImmutable: preferImmutable, backend: 'none' }
  }
  const runCli = (immutable: boolean): string =>
    execFileSync(cliBin, ['-cmd', '.timeout 1000', buildSqliteFileUri(dbPath, immutable, platform), sql], {
      encoding: 'utf8',
      timeout: Math.max(1, deadline - Date.now()),
      maxBuffer: 8 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true
    })

  if (preferImmutable) {
    try {
      return { raw: runCli(true), usedImmutable: true, backend: 'sqlite3-cli' }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        sqliteCliMissingForPath = envPath
      }
      return { raw: null, usedImmutable: true, backend: 'sqlite3-cli' }
    }
  }
  try {
    return { raw: runCli(false), usedImmutable: false, backend: 'sqlite3-cli' }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT') {
      sqliteCliMissingForPath = envPath
      return { raw: null, usedImmutable: false, backend: 'none' }
    }
    if (code === 'ETIMEDOUT' || Date.now() >= deadline) {
      return { raw: null, usedImmutable: false, backend: 'sqlite3-cli' }
    }
    try {
      return { raw: runCli(true), usedImmutable: true, backend: 'sqlite3-cli' }
    } catch (fallbackErr) {
      if ((fallbackErr as NodeJS.ErrnoException)?.code === 'ENOENT') {
        sqliteCliMissingForPath = envPath
      }
      return { raw: null, usedImmutable: false, backend: 'sqlite3-cli' }
    }
  }
}

export type RowsSqliteQueryResult =
  | { ok: true; rows: Array<Record<string, unknown>>; backend: SqliteBackendKind }
  | { ok: false; transientLock: boolean; error: string; backend: SqliteBackendKind }

export type RowsSqliteQueryOptions = {
  cwd: string
  platform?: NodeJS.Platform
  sqlite3Bin?: string | null
  invoke?: Execute
  forceCli?: boolean
  nodeSqliteLoader?: NodeSqliteLoader
}

/**
 * Layered read-only multi-row SQLite query for native session cleanup:
 * Uses `node:sqlite` first (closing handles immediately in `finally`) unless the caller explicitly
 * overrides with a custom `sqlite3` binary or `execute` runner; falls back to `sqlite3 -readonly -json`.
 */
export async function querySqliteRowsReadOnly(
  dbPath: string,
  sql: string,
  options: RowsSqliteQueryOptions
): Promise<RowsSqliteQueryResult> {
  const platform = options.platform ?? process.platform

  if (!options.forceCli) {
    const nodeSqlite = loadNodeSqlite(options.nodeSqliteLoader)
    if (nodeSqlite) {
      const runWithNode = (immutable: boolean): Array<Record<string, unknown>> => {
        const uri = buildSqliteFileUri(dbPath, immutable, platform)
        const db = new nodeSqlite.DatabaseSync(uri, { readOnly: true, timeout: 1000 })
        try {
          const rows = db.prepare(sql).all()
          return Array.isArray(rows) ? rows.map(r => ({ ...r })) : []
        } finally {
          try { db.close() } catch { /* ignore */ }
        }
      }
      const useImmutableDirectly = !hasActiveJournalOrWalSidecar(dbPath)
      if (useImmutableDirectly) {
        try {
          return { ok: true, rows: runWithNode(true), backend: 'node-sqlite' }
        } catch (err) {
          const msg = String((err as Error)?.message || err).trim()
          return {
            ok: false,
            transientLock: isSqliteLockError(err),
            error: msg.slice(0, 300),
            backend: 'node-sqlite'
          }
        }
      }
      try {
        return { ok: true, rows: runWithNode(false), backend: 'node-sqlite' }
      } catch (err) {
        if (isSqliteLockError(err)) {
          const msg = String((err as Error)?.message || err).trim()
          return { ok: false, transientLock: true, error: msg.slice(0, 300), backend: 'node-sqlite' }
        }
        try {
          return { ok: true, rows: runWithNode(true), backend: 'node-sqlite' }
        } catch (fallbackErr) {
          const msg = String((fallbackErr as Error)?.message || fallbackErr).trim()
          return {
            ok: false,
            transientLock: isSqliteLockError(fallbackErr),
            error: msg.slice(0, 300),
            backend: 'node-sqlite'
          }
        }
      }
    }
  }

  if (!options.sqlite3Bin || !options.invoke) {
    return { ok: false, transientLock: false, error: 'SQLite reader unavailable', backend: 'none' }
  }
  try {
    const { stdout } = await options.invoke(options.sqlite3Bin, ['-readonly', '-json', dbPath, sql], options.cwd)
    const trimmed = stdout.trim()
    if (!trimmed) return { ok: true, rows: [], backend: 'sqlite3-cli' }
    const parsed = JSON.parse(trimmed) as unknown
    return {
      ok: true,
      rows: Array.isArray(parsed) ? (parsed as Array<Record<string, unknown>>) : [],
      backend: 'sqlite3-cli'
    }
  } catch (err) {
    const msg = String((err as { stderr?: string; message?: string })?.stderr || (err as Error)?.message || err).trim()
    return { ok: false, transientLock: isSqliteLockError(err), error: msg.slice(0, 300), backend: 'sqlite3-cli' }
  }
}
