import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { slotKeyOf } from '../config'
import type { NativeSessionCleanStatus } from '../protocol'
import { execCli, readTextPrefix, sameLocalWorkspacePath } from './paths'
import { isPrimaryResultSession } from './summary'
import type { AgentResult, Execute, Run } from './types'

const SAFE_DEVIN_SESSION_ID_RE = /^[a-zA-Z0-9._-]+$/
const STRICT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SAFE_TASK_ID_RE = /^[a-zA-Z0-9._:-]{6,200}$/
const MAX_CODEX_SCAN_FILES = 100
const MAX_CODEX_META_BYTES = 64 * 1024
const MAX_CODEX_ROLLOUT_BYTES = 1024 * 1024
const MAX_CODEX_DAY_SPAN = 14
const NATIVE_CLI_TIMEOUT_MS = 15_000
const NATIVE_CLI_MAX_BUFFER = 4 * 1024 * 1024
export const MAX_NATIVE_CLEAN_ATTEMPTS = 2

export type NativeSessionCleanupOutcome = {
  status: NativeSessionCleanStatus
  cleanedAt: number
  sessionIds?: string[]
  error?: string
}

export type NativeSessionCleanupOptions = {
  now?: number
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  execute?: Execute
  pendingSelfFix?: boolean
}

function findBinInPath(
  names: string[],
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  existsSync: (p: string) => boolean
): string | null {
  const rawPath = platform === 'win32' ? (env.PATH || env.Path || '') : (env.PATH || '')
  const sep = platform === 'win32' ? ';' : ':'
  const pathMod = platform === 'win32' ? path.win32 : path.posix
  const dirs = rawPath.split(sep).map(s => s.trim()).filter(Boolean)
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = pathMod.join(dir, name)
      if (existsSync(candidate)) return candidate
    }
  }
  return null
}

function resolveExplicitOrNamedBin(
  explicit: string | undefined,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  existsSync: (p: string) => boolean
): string | null | undefined {
  if (!explicit) return undefined
  const trimmed = explicit.trim()
  if (!trimmed) return undefined
  if (trimmed.includes('/') || trimmed.includes('\\')) {
    return existsSync(trimmed) ? trimmed : null
  }
  const names = platform === 'win32' && !/\.(?:exe|cmd|bat)$/i.test(trimmed)
    ? [trimmed, `${trimmed}.exe`, `${trimmed}.cmd`, `${trimmed}.bat`]
    : [trimmed]
  return findBinInPath(names, platform, env, existsSync)
}

export function resolveDevinBin(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  existsSync: (p: string) => boolean = fs.existsSync
): string | null {
  const fromEnv = resolveExplicitOrNamedBin(env.REVIEWDOCK_DEVIN_BIN, platform, env, existsSync)
  if (fromEnv !== undefined) return fromEnv

  const names = platform === 'win32' ? ['devin.exe', 'devin.cmd', 'devin.bat', 'devin'] : ['devin']
  const fromPath = findBinInPath(names, platform, env, existsSync)
  if (fromPath) return fromPath

  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || os.homedir()
  const localCandidates = platform === 'win32'
    ? [path.win32.join(home, '.local', 'bin', 'devin.exe'), path.win32.join(home, '.local', 'bin', 'devin.cmd')]
    : [
        path.posix.join(home, '.local', 'bin', 'devin'),
        '/opt/homebrew/bin/devin',
        '/usr/local/bin/devin'
      ]
  for (const candidate of localCandidates) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

export function resolveCodexBin(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  existsSync: (p: string) => boolean = fs.existsSync
): string | null {
  const fromEnv = resolveExplicitOrNamedBin(env.REVIEWDOCK_CODEX_BIN, platform, env, existsSync)
  if (fromEnv !== undefined) return fromEnv

  const names = platform === 'win32' ? ['codex.exe', 'codex.cmd', 'codex.bat', 'codex'] : ['codex']
  const fromPath = findBinInPath(names, platform, env, existsSync)
  if (fromPath) return fromPath

  if (platform !== 'win32') {
    const home = env.HOME?.trim() || env.USERPROFILE?.trim() || os.homedir()
    const fallbackCandidates = [
      '/opt/homebrew/bin/codex',
      '/usr/local/bin/codex',
      path.posix.join(home, '.local', 'bin', 'codex')
    ]
    for (const candidate of fallbackCandidates) {
      if (existsSync(candidate)) return candidate
    }
  }
  return null
}

export function resolveSqlite3Bin(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  existsSync: (p: string) => boolean = fs.existsSync
): string | null {
  const fromEnv = resolveExplicitOrNamedBin(env.REVIEWDOCK_SQLITE3_BIN, platform, env, existsSync)
  if (fromEnv !== undefined) return fromEnv

  const names = platform === 'win32' ? ['sqlite3.exe', 'sqlite3'] : ['sqlite3']
  const fromPath = findBinInPath(names, platform, env, existsSync)
  if (fromPath) return fromPath

  if (platform !== 'win32' && existsSync('/usr/bin/sqlite3')) {
    return '/usr/bin/sqlite3'
  }
  return null
}

export function extractOrcaSessionUuid(handle?: string): string | null {
  if (!handle || typeof handle !== 'string') return null
  const trimmed = handle.trim()
  if (!trimmed) return null
  const prefixes = [
    /^orca_session_id:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:[:\s]|$)/i,
    /^structured-agent-session-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:[:\s]|$)/i,
    /^structworker_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:[:\s]|$)/i
  ]
  for (const re of prefixes) {
    const m = trimmed.match(re)
    if (m?.[1] && STRICT_UUID_RE.test(m[1])) {
      return m[1].toLowerCase()
    }
  }
  if (STRICT_UUID_RE.test(trimmed)) return trimmed.toLowerCase()
  return null
}

export function hasPersistedReviewSummary(run: Pick<Run, 'reportDir' | 'summaryDocPath'>): boolean {
  const candidates: string[] = []
  if (typeof run.summaryDocPath === 'string' && run.summaryDocPath.trim()) {
    candidates.push(run.summaryDocPath.trim())
  }
  if (typeof run.reportDir === 'string' && run.reportDir.trim()) {
    candidates.push(path.join(run.reportDir.trim(), 'review-summary.md'))
  }
  for (const filePath of candidates) {
    try {
      const st = fs.lstatSync(filePath, { throwIfNoEntry: false })
      if (st?.isFile() && st.size > 0) return true
    } catch {
      // Ignore unreadable path
    }
  }
  return false
}

function isSameAsCoordinatorHandle(run: Run, item: Pick<AgentResult, 'launchRef'>): boolean {
  const coordHandle = run.coordinator?.handle?.trim()
  const itemHandle = item.launchRef?.trim()
  if (!coordHandle || !itemHandle) return false
  if (coordHandle === itemHandle) return true
  const coordUuid = extractOrcaSessionUuid(coordHandle)
  const itemUuid = extractOrcaSessionUuid(itemHandle)
  return Boolean(coordUuid && itemUuid && coordUuid === itemUuid)
}

export function isItemEligibleForNativeSessionCleanup(
  run: Run,
  item: AgentResult,
  opts?: { pendingSelfFix?: boolean }
): boolean {
  if (run.autoCloseCompletedSessions === false) return false
  if (item.agent !== 'devin' && item.agent !== 'codex') return false
  if (item.nativeSessionCleanedAt !== undefined) return false
  if ((item.nativeSessionCleanAttempts ?? 0) >= MAX_NATIVE_CLEAN_ATTEMPTS) return false
  if (isPrimaryResultSession(run, item)) return false
  if (isSameAsCoordinatorHandle(run, item)) return false

  const userStopped = Boolean(run.stopRequestedAt && run.stopReason !== 'convergence_halted')
  if (userStopped && (item.status === 'cancelled' || item.status === 'failed')) {
    return true
  }
  if (item.stage !== 'reportReady') return false
  if (opts?.pendingSelfFix) return false
  return hasPersistedReviewSummary(run)
}

type StrongFingerprints = {
  all: string[]
  workerExclusive: string[]
  coordSessionUuid: string | null
  coordSpecPaths: string[]
}

function addPathVariants(target: Set<string>, raw: string | undefined, extraTarget?: Set<string>): void {
  if (!raw || typeof raw !== 'string') return
  const trimmed = raw.trim()
  if (trimmed.length < 8) return
  const push = (value: string) => {
    if (value.length < 8) return
    target.add(value)
    if (extraTarget) extraTarget.add(value)
  }
  push(trimmed)
  const resolved = path.resolve(trimmed)
  push(resolved)
  try {
    push(fs.realpathSync(trimmed))
  } catch {
    // Target file may not exist yet; still resolve symlinked parent directory when possible.
    try {
      const realParent = fs.realpathSync(path.dirname(resolved))
      push(path.join(realParent, path.basename(resolved)))
    } catch {
      // Ignore unresolvable parent
    }
  }
}

function collectStrongFingerprints(run: Run, item: AgentResult): StrongFingerprints {
  const all = new Set<string>()
  const workerExclusive = new Set<string>()
  const coordSpecPaths = new Set<string>()
  const coordSessionUuid = extractOrcaSessionUuid(run.coordinator?.handle)

  addPathVariants(all, run.reportDir)
  addPathVariants(all, item.reportPath)
  if (typeof run.reportDir === 'string' && run.reportDir.trim()) {
    const slotKey = slotKeyOf(item)
    addPathVariants(all, path.join(run.reportDir.trim(), `spec-${slotKey}.md`), workerExclusive)
    addPathVariants(coordSpecPaths, path.join(run.reportDir.trim(), 'coordinator-spec.md'))
  }
  addPathVariants(coordSpecPaths, run.coordinator?.specPath)

  if (typeof item.taskId === 'string') {
    const cleanTask = item.taskId.trim()
    if (SAFE_TASK_ID_RE.test(cleanTask)) {
      all.add(cleanTask)
      workerExclusive.add(cleanTask)
    }
  }

  const itemSessionUuid = extractOrcaSessionUuid(item.launchRef)
  if (itemSessionUuid && itemSessionUuid !== coordSessionUuid) {
    all.add(itemSessionUuid)
    workerExclusive.add(itemSessionUuid)
  }

  return {
    all: Array.from(all),
    workerExclusive: Array.from(workerExclusive),
    coordSessionUuid,
    coordSpecPaths: Array.from(coordSpecPaths)
  }
}

function textContainsToken(haystack: string, token: string): boolean {
  if (!token) return false
  if (haystack.includes(token)) return true
  // Also match JSON-escaped paths (e.g. Windows backslashes inside JSON strings).
  const jsonEscaped = JSON.stringify(token).slice(1, -1)
  if (jsonEscaped !== token && haystack.includes(jsonEscaped)) return true
  if (STRICT_UUID_RE.test(token) && haystack.toLowerCase().includes(token.toLowerCase())) return true
  return false
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function matchesWorkerFingerprints(haystack: string, fp: StrongFingerprints): boolean {
  if (!haystack || fp.workerExclusive.length === 0) return false

  // Rule 1: Unconditional coordinator spec path exclusion — never allow workerExclusive
  // tokens echoed in coordinator tool outputs to override coordinator protection.
  if (fp.coordSpecPaths.some(p => textContainsToken(haystack, p))) {
    return false
  }

  // Rule 2: Unconditional coordinator UUID exclusion, while explicitly allowing the
  // standard Orca dispatched-worker header declaration `Your coordinator's Orca session ID is:`.
  if (fp.coordSessionUuid) {
    const escapedUuid = escapeRegExp(fp.coordSessionUuid)
    const workerCoordDeclRe = new RegExp(
      `Your coordinator(?:'|\\\\'|\\\\u0027)s Orca session ID is:\\s*(?:orca_session_id:)?${escapedUuid}`,
      'gi'
    )
    const stripped = haystack.replace(workerCoordDeclRe, '')
    if (textContainsToken(stripped, fp.coordSessionUuid)) {
      return false
    }
  }

  // Rule 3 (M1): Require an explicit worker-exclusive fingerprint (`spec-<agent>.md`, `item.taskId`,
  // or a non-coordinator worker session UUID). Never match solely on run-level `reportDir` or
  // `item.reportPath`, so a user chat referencing a review report path is never deleted or archived.
  return fp.workerExclusive.some(tok => textContainsToken(haystack, tok))
}

function defaultInvoke(env: NodeJS.ProcessEnv): Execute {
  return (bin, args, cwd, signal) =>
    execCli(bin, args, {
      cwd,
      timeout: NATIVE_CLI_TIMEOUT_MS,
      maxBuffer: NATIVE_CLI_MAX_BUFFER,
      env,
      ...(signal ? { signal } : {})
    })
}

type SqliteQueryResult =
  | { ok: true; rows: Array<Record<string, unknown>> }
  | { ok: false; transientLock: boolean; error: string }

async function querySqliteReadOnlyJson(
  sqlite3Bin: string,
  dbPath: string,
  sql: string,
  cwd: string,
  invoke: Execute
): Promise<SqliteQueryResult> {
  try {
    const { stdout } = await invoke(sqlite3Bin, ['-readonly', '-json', dbPath, sql], cwd)
    const trimmed = stdout.trim()
    if (!trimmed) return { ok: true, rows: [] }
    const parsed = JSON.parse(trimmed) as unknown
    return { ok: true, rows: Array.isArray(parsed) ? (parsed as Array<Record<string, unknown>>) : [] }
  } catch (err) {
    const msg = String((err as { stderr?: string; message?: string })?.stderr || (err as Error)?.message || err).trim()
    const transientLock = /database\s+is\s+locked|sqlite_busy|busy|temporarily\s+unavailable/i.test(msg)
    return { ok: false, transientLock, error: msg.slice(0, 300) }
  }
}

async function cleanupDevinNativeSessions(
  run: Run,
  fp: StrongFingerprints,
  now: number,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  invoke: Execute
): Promise<NativeSessionCleanupOutcome> {
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || os.homedir()
  const dbPath =
    env.REVIEWDOCK_DEVIN_SESSIONS_DB?.trim() ||
    path.join(home, '.local', 'share', 'devin', 'cli', 'sessions.db')

  // Never create an empty DB file when sessions.db does not exist.
  const dbStat = fs.statSync(dbPath, { throwIfNoEntry: false })
  if (!dbStat?.isFile()) {
    return { status: 'skipped', cleanedAt: now }
  }

  const sqlite3Bin = resolveSqlite3Bin(platform, env)
  const devinBin = resolveDevinBin(platform, env)
  if (!sqlite3Bin || !devinBin) {
    return { status: 'skipped', cleanedAt: now }
  }

  const startedAtMs = typeof run.startedAt === 'number' && Number.isFinite(run.startedAt) && run.startedAt > 0
    ? run.startedAt
    : now
  const minCreatedAtSec = Math.max(0, Math.floor(startedAtMs / 1000) - 10)

  const sessionQuery = await querySqliteReadOnlyJson(
    sqlite3Bin,
    dbPath,
    `SELECT id, working_directory, created_at FROM sessions WHERE created_at >= ${minCreatedAtSec} ORDER BY created_at DESC LIMIT 200;`,
    run.workspacePath,
    invoke
  )
  if (!sessionQuery.ok) {
    if (sessionQuery.transientLock) {
      return { status: 'failed', cleanedAt: now, error: sessionQuery.error || 'SQLite database is locked' }
    }
    return { status: 'skipped', cleanedAt: now }
  }
  const sessionRows = sessionQuery.rows

  const matchedIds: string[] = []
  let hadTransientReadError: string | undefined
  for (const row of sessionRows) {
    const rawId = typeof row.id === 'string' ? row.id.trim() : ''
    const rawDir = typeof row.working_directory === 'string' ? row.working_directory.trim() : ''
    const createdAt = typeof row.created_at === 'number' ? row.created_at : Number(row.created_at)
    if (!rawId || !SAFE_DEVIN_SESSION_ID_RE.test(rawId)) continue
    if (!Number.isFinite(createdAt) || createdAt < minCreatedAtSec) continue
    if (!sameLocalWorkspacePath(rawDir, run.workspacePath)) continue

    const parts: string[] = []
    const msgQuery = await querySqliteReadOnlyJson(
      sqlite3Bin,
      dbPath,
      `SELECT substr(chat_message, 1, 65536) AS content FROM message_nodes WHERE session_id = '${rawId}' ORDER BY row_id ASC LIMIT 30;`,
      run.workspacePath,
      invoke
    )
    if (msgQuery.ok) {
      for (const m of msgQuery.rows) {
        if (typeof m.content === 'string' && m.content) parts.push(m.content)
      }
    } else if (msgQuery.transientLock) {
      hadTransientReadError = hadTransientReadError || msgQuery.error
    }
    const promptQuery = await querySqliteReadOnlyJson(
      sqlite3Bin,
      dbPath,
      `SELECT substr(content, 1, 65536) AS content FROM prompt_history WHERE session_id = '${rawId}' ORDER BY id ASC LIMIT 30;`,
      run.workspacePath,
      invoke
    )
    if (promptQuery.ok) {
      for (const p of promptQuery.rows) {
        if (typeof p.content === 'string' && p.content) parts.push(p.content)
      }
    } else if (promptQuery.transientLock) {
      hadTransientReadError = hadTransientReadError || promptQuery.error
    }

    const haystack = parts.join('\n')
    if (matchesWorkerFingerprints(haystack, fp)) {
      if (!matchedIds.includes(rawId)) matchedIds.push(rawId)
    }
  }

  if (matchedIds.length === 0) {
    if (hadTransientReadError) {
      return { status: 'failed', cleanedAt: now, error: hadTransientReadError }
    }
    return { status: 'notFound', cleanedAt: now }
  }

  const deletedIds: string[] = []
  const errors: string[] = []
  for (const sessionId of matchedIds) {
    try {
      await invoke(devinBin, ['rm', '--force', sessionId], run.workspacePath)
      deletedIds.push(sessionId)
    } catch (err) {
      const msg = String((err as { stderr?: string; message?: string })?.stderr || (err as Error)?.message || err).trim()
      if (/not\s+found|no\s+such\s+session|does\s+not\s+exist/i.test(msg)) {
        deletedIds.push(sessionId)
      } else {
        errors.push(`${sessionId}: ${msg.slice(0, 200)}`)
      }
    }
  }

  if (errors.length === 0) {
    return { status: 'deleted', cleanedAt: now, sessionIds: deletedIds }
  }
  return {
    status: 'failed',
    cleanedAt: now,
    ...(deletedIds.length > 0 ? { sessionIds: deletedIds } : {}),
    error: errors.join('; ').slice(0, 400)
  }
}

function listCandidateDateSegments(startMs: number, endMs: number): Array<{ yyyy: string; mm: string; dd: string }> {
  const safeStart = Math.min(startMs, endMs)
  const safeEnd = Math.max(startMs, endMs)
  const expandedStart = safeStart - 86_400_000
  const expandedEnd = safeEnd + 86_400_000
  const clampedStart = Math.max(expandedStart, expandedEnd - MAX_CODEX_DAY_SPAN * 86_400_000)
  const seen = new Set<string>()
  const days: Array<{ yyyy: string; mm: string; dd: string }> = []

  const pushDate = (yyyyNum: number, mmNum: number, ddNum: number) => {
    const yyyy = String(yyyyNum).padStart(4, '0')
    const mm = String(mmNum).padStart(2, '0')
    const dd = String(ddNum).padStart(2, '0')
    const key = `${yyyy}/${mm}/${dd}`
    if (!seen.has(key)) {
      seen.add(key)
      days.push({ yyyy, mm, dd })
    }
  }

  const addUtcAndLocalDay = (ms: number) => {
    const d = new Date(ms)
    if (Number.isNaN(d.getTime())) return
    pushDate(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate())
    pushDate(d.getFullYear(), d.getMonth() + 1, d.getDate())
  }

  addUtcAndLocalDay(expandedStart)
  addUtcAndLocalDay(safeStart)
  const stepStart = Date.UTC(
    new Date(clampedStart).getUTCFullYear(),
    new Date(clampedStart).getUTCMonth(),
    new Date(clampedStart).getUTCDate()
  )
  const stepEnd = Date.UTC(
    new Date(expandedEnd).getUTCFullYear(),
    new Date(expandedEnd).getUTCMonth(),
    new Date(expandedEnd).getUTCDate()
  )
  for (let ts = stepStart; ts <= stepEnd; ts += 86_400_000) {
    addUtcAndLocalDay(ts)
  }
  addUtcAndLocalDay(expandedEnd)
  return days
}

function parseCodexSessionMetaLine(firstLine: string): { sessionId: string; timestampMs?: number; cwd?: string } | null {
  try {
    const obj = JSON.parse(firstLine) as {
      type?: unknown
      timestamp?: unknown
      session_id?: unknown
      cwd?: unknown
      payload?: {
        session_id?: unknown
        id?: unknown
        timestamp?: unknown
        cwd?: unknown
      }
    }
    if (!obj || typeof obj !== 'object') return null
    if (obj.type !== 'session_meta') return null
    const rawId = [obj.payload?.session_id, obj.payload?.id, obj.session_id].find(
      (v): v is string => typeof v === 'string' && v.trim().length > 0
    )
    if (!rawId) return null
    const cleanId = rawId.trim().toLowerCase()
    if (!STRICT_UUID_RE.test(cleanId)) return null

    let timestampMs: number | undefined
    const rawTs = obj.payload?.timestamp ?? obj.timestamp
    if (typeof rawTs === 'string' && rawTs.trim()) {
      const parsed = Date.parse(rawTs.trim())
      if (Number.isFinite(parsed)) timestampMs = parsed
    } else if (typeof rawTs === 'number' && Number.isFinite(rawTs)) {
      timestampMs = rawTs < 1e12 ? rawTs * 1000 : rawTs
    }
    const rawCwd = [obj.payload?.cwd, obj.cwd].find(
      (v): v is string => typeof v === 'string' && v.trim().length > 0
    )
    const cwd = rawCwd?.trim()
    return {
      sessionId: cleanId,
      ...(timestampMs !== undefined ? { timestampMs } : {}),
      ...(cwd ? { cwd } : {})
    }
  } catch {
    return null
  }
}

async function archiveCodexNativeSessions(
  run: Run,
  fp: StrongFingerprints,
  now: number,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  invoke: Execute
): Promise<NativeSessionCleanupOutcome> {
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || os.homedir()
  const codexHome = env.CODEX_HOME?.trim() || path.join(home, '.codex')
  const sessionsRoot = path.join(codexHome, 'sessions')
  const rootStat = fs.statSync(sessionsRoot, { throwIfNoEntry: false })
  if (!rootStat?.isDirectory()) {
    return { status: 'skipped', cleanedAt: now }
  }

  const codexBin = resolveCodexBin(platform, env)
  if (!codexBin) {
    return { status: 'skipped', cleanedAt: now }
  }

  const startedAtMs = typeof run.startedAt === 'number' && Number.isFinite(run.startedAt) && run.startedAt > 0
    ? run.startedAt
    : now
  const minMs = startedAtMs - 60_000
  const maxMs = Math.max(now, startedAtMs) + 60_000
  const candidateDays = listCandidateDateSegments(minMs, maxMs)

  const candidates: Array<{ filePath: string; mtimeMs: number; size: number }> = []
  for (const day of candidateDays) {
    const dayDir = path.join(sessionsRoot, day.yyyy, day.mm, day.dd)
    let names: string[]
    try {
      names = fs.readdirSync(dayDir)
    } catch {
      continue
    }
    for (const name of names) {
      if (!name.endsWith('.jsonl')) continue
      const fullPath = path.join(dayDir, name)
      const st = fs.lstatSync(fullPath, { throwIfNoEntry: false })
      if (!st?.isFile() || st.size === 0) continue
      candidates.push({ filePath: fullPath, mtimeMs: Math.floor(st.mtimeMs), size: st.size })
    }
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || b.filePath.localeCompare(a.filePath))
  const bounded = candidates.slice(0, MAX_CODEX_SCAN_FILES)

  const matchedIds: string[] = []
  for (const entry of bounded) {
    // Stage 1: Lightweight read of the first 64 KiB to parse `session_meta` (session_id, timestamp, cwd)
    // and quickly filter out stale or other-workspace rollouts before doing a larger read.
    const metaPrefix = readTextPrefix(entry.filePath, MAX_CODEX_META_BYTES)
    if (!metaPrefix) continue
    const nl = metaPrefix.indexOf('\n')
    const firstLine = (nl >= 0 ? metaPrefix.slice(0, nl) : metaPrefix).trim()
    if (!firstLine) continue
    const meta = parseCodexSessionMetaLine(firstLine)
    if (!meta) continue
    if (meta.timestampMs !== undefined && meta.timestampMs < minMs) continue
    if (meta.cwd && !sameLocalWorkspacePath(meta.cwd, run.workspacePath)) continue

    // Stage 2: Read up to 1 MiB for same-workspace, in-window candidates so prompts appearing after
    // large system instructions / AGENTS.md / skills headers (~250–305 KiB) are reliably inspected.
    const fullPrefix = entry.size <= MAX_CODEX_META_BYTES
      ? metaPrefix
      : readTextPrefix(entry.filePath, MAX_CODEX_ROLLOUT_BYTES)
    if (!fullPrefix) continue
    if (matchesWorkerFingerprints(fullPrefix, fp)) {
      if (!matchedIds.includes(meta.sessionId)) matchedIds.push(meta.sessionId)
    }
  }

  if (matchedIds.length === 0) {
    return { status: 'notFound', cleanedAt: now }
  }

  // Safety invariant: NEVER invoke `codex delete`. Always use official recoverable `codex archive <uuid>`.
  const archivedIds: string[] = []
  const errors: string[] = []
  for (const sessionId of matchedIds) {
    try {
      await invoke(codexBin, ['archive', sessionId], run.workspacePath)
      archivedIds.push(sessionId)
    } catch (err) {
      const msg = String((err as { stderr?: string; message?: string })?.stderr || (err as Error)?.message || err).trim()
      if (/already\s+archived/i.test(msg)) {
        archivedIds.push(sessionId)
      } else {
        errors.push(`${sessionId}: ${msg.slice(0, 200)}`)
      }
    }
  }

  if (errors.length === 0) {
    return { status: 'archived', cleanedAt: now, sessionIds: archivedIds }
  }
  return {
    status: 'failed',
    cleanedAt: now,
    ...(archivedIds.length > 0 ? { sessionIds: archivedIds } : {}),
    error: errors.join('; ').slice(0, 400)
  }
}

export async function cleanupNativeClientSessionForItem(
  run: Run,
  item: AgentResult,
  options?: NativeSessionCleanupOptions
): Promise<NativeSessionCleanupOutcome> {
  const now = options?.now ?? Date.now()
  const env = options?.env ?? process.env
  const platform = options?.platform ?? process.platform

  if (!isItemEligibleForNativeSessionCleanup(run, item, { pendingSelfFix: options?.pendingSelfFix })) {
    return { status: 'skipped', cleanedAt: now }
  }

  const fp = collectStrongFingerprints(run, item)
  if (fp.workerExclusive.length === 0) {
    return { status: 'skipped', cleanedAt: now }
  }

  const invoke = options?.execute ?? defaultInvoke(env)
  try {
    if (item.agent === 'devin') {
      return await cleanupDevinNativeSessions(run, fp, now, env, platform, invoke)
    }
    if (item.agent === 'codex') {
      return await archiveCodexNativeSessions(run, fp, now, env, platform, invoke)
    }
    return { status: 'skipped', cleanedAt: now }
  } catch (err) {
    return {
      status: 'failed',
      cleanedAt: now,
      error: String((err as Error)?.message || err).slice(0, 300)
    }
  }
}
