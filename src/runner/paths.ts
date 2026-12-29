import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { promisify } from 'node:util'
import {
  buildWindowsCmdCommandLine,
  escapeWindowsCmdArg,
  escapeWindowsCmdCommand
} from '../cli-probe'
import { isValidReviewerSlotId, slotKeyOf } from '../config'
import { renameSyncWithRetry } from '../lock'
import type {
  CrConvergenceHalt,
  ReviewerSlotId,
  StopCoordinatorDelivery,
  SupportedUiLocale
} from '../protocol'
import { isPairedRemoteHostId, normalizeRemoteWorkspacePath } from './remote-host'
import type {
  Execute,
  ExternalRunSidecarState,
  FocusedWorkspaceInfo,
  Run,
  StopRequestedRecord
} from './types'

const exec = promisify(execFile)

export const STATUS_LOCK_TTL_MS = 30_000
export const FINALIZE_LOCK_TTL_MS = 180_000
export const DEFAULT_FIX_IDLE_GRACE_MS = 2 * 60 * 1000
export const DEFAULT_FIX_STALE_MS = 30 * 60 * 1000
export const DEFAULT_LIVE_WORKING_WINDOW_MS = 5 * 60 * 1000
// L1: Bound per-poll bucket scans; L-7: history pruning is opt-in (0 = disabled by default).
export const DEFAULT_MAX_BUCKET_SCAN_DIRS = 20
export const DEFAULT_MAX_RUNS_PER_PROJECT = 0
// L2: Relaxed Git scope probing limits for large repositories.
export const GIT_SCOPE_TIMEOUT_MS = 10_000
export const GIT_SCOPE_MAX_BUFFER = 16 * 1024 * 1024
// L3: Quiet window before treating an incomplete-looking non-empty report file as settled.
export const DEFAULT_REPORT_STABILITY_QUIET_MS = 3_000
// L8: Upper bound for an unsettled dispatch before considering the owner stuck/dead.
export const DEFAULT_DISPATCH_MAX_AGE_MS = 15 * 60 * 1000
// L9: Lifetime and inactivity bounds for managed active runs before downgrading to stalled.
export const DEFAULT_MANAGED_RUN_MAX_AGE_MS = 2 * 60 * 60 * 1000
export const DEFAULT_MANAGED_RUN_IDLE_STALL_MS = 45 * 60 * 1000
// M2: Bounded convergence timeout after user-initiated stop before forcing non-terminal items to cancelled.
export const DEFAULT_STOP_CONVERGENCE_TIMEOUT_MS = 120_000
export const MAX_REPORT_PARSE_BYTES = 256 * 1024
export const ROUND_CARRYOVER_WINDOW_MS = 24 * 60 * 60 * 1000
export const MAX_READER_BYTES = 180 * 1024

export function resolvePositiveIntEnv(name: string, fallback: number, min = 0): number {
  const raw = process.env[name]?.trim()
  if (raw) {
    const n = Number(raw)
    if (Number.isFinite(n) && n >= min) return Math.trunc(n)
  }
  return fallback
}

export function resolveFixIdleGraceMs(): number {
  return resolvePositiveIntEnv('CR_MODEL_SWITCHER_FIX_IDLE_GRACE_MS', DEFAULT_FIX_IDLE_GRACE_MS, 0)
}

export function resolveFixStaleMs(): number {
  return resolvePositiveIntEnv('CR_MODEL_SWITCHER_FIX_STALE_MS', DEFAULT_FIX_STALE_MS, 0)
}

export function resolveMaxBucketScanDirs(): number {
  return Math.max(1, resolvePositiveIntEnv('REVIEWDOCK_MAX_SCAN_RUNS', DEFAULT_MAX_BUCKET_SCAN_DIRS, 1))
}

export function resolveMaxRunsPerProject(): number {
  return resolvePositiveIntEnv('REVIEWDOCK_MAX_RUNS_PER_PROJECT', DEFAULT_MAX_RUNS_PER_PROJECT, 0)
}

export function resolveReportStabilityQuietMs(): number {
  return resolvePositiveIntEnv('CR_MODEL_SWITCHER_REPORT_STABILITY_MS', DEFAULT_REPORT_STABILITY_QUIET_MS, 0)
}

export function resolveDispatchMaxAgeMs(): number {
  return resolvePositiveIntEnv('CR_MODEL_SWITCHER_DISPATCH_TIMEOUT_MS', DEFAULT_DISPATCH_MAX_AGE_MS, 1000)
}

export function resolveManagedRunMaxAgeMs(): number {
  return resolvePositiveIntEnv('CR_MODEL_SWITCHER_RUN_MAX_AGE_MS', DEFAULT_MANAGED_RUN_MAX_AGE_MS, 100)
}

export function resolveManagedRunIdleStallMs(): number {
  return resolvePositiveIntEnv('CR_MODEL_SWITCHER_RUN_IDLE_STALL_MS', DEFAULT_MANAGED_RUN_IDLE_STALL_MS, 50)
}

export function resolveProbeFreshnessMs(idleGraceMs = resolveFixIdleGraceMs()): number {
  const defaultFreshMs = Math.max(30_000, Math.min(idleGraceMs, 60_000))
  return resolvePositiveIntEnv('CR_MODEL_SWITCHER_PROBE_FRESHNESS_MS', defaultFreshMs, 10)
}

export function resolveLiveWorkingWindowMs(): number {
  return resolvePositiveIntEnv('CR_MODEL_SWITCHER_LIVE_WORKING_WINDOW_MS', DEFAULT_LIVE_WORKING_WINDOW_MS, 50)
}

export function resolveGitScopeTimeoutMs(): number {
  return resolvePositiveIntEnv('CR_MODEL_SWITCHER_GIT_SCOPE_TIMEOUT_MS', GIT_SCOPE_TIMEOUT_MS, 50)
}

export function resolveStopConvergenceTimeoutMs(): number {
  return resolvePositiveIntEnv('CR_MODEL_SWITCHER_STOP_CONVERGENCE_TIMEOUT_MS', DEFAULT_STOP_CONVERGENCE_TIMEOUT_MS, 0)
}

export const REPORT_LANGUAGE_NAMES: Record<SupportedUiLocale, string> = {
  en: 'English',
  zh: 'Simplified Chinese (简体中文)',
  'zh-Hant': 'Traditional Chinese (繁體中文)',
  ko: 'Korean (한국어)',
  ja: 'Japanese (日本語)',
  es: 'Spanish (Español)',
  fr: 'French (Français)',
  pt: 'Portuguese (Português)',
  ru: 'Russian (Русский)',
  tr: 'Turkish (Türkçe)',
  de: 'German (Deutsch)'
}

/**
 * L6: Cross-platform Orca CLI binary discovery supporting macOS (.app), Linux (PATH), and Windows (.exe/.cmd).
 */
export function resolveOrcaCliBin(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  existsSync: (p: string) => boolean = fs.existsSync
): string {
  const explicit = env.CR_MODEL_SWITCHER_ORCA_BIN?.trim() || env.ORCA_CLI_COMMAND?.trim()
  if (explicit) return explicit

  if (platform === 'darwin') {
    const macAppBin = '/Applications/Orca.app/Contents/Resources/bin/orca'
    if (existsSync(macAppBin)) return macAppBin
  }

  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA?.trim()
    const programFiles = env.ProgramFiles?.trim()
    const winCandidates = [
      ...(localAppData
        ? [
            path.win32.join(localAppData, 'Programs', 'Orca', 'resources', 'bin', 'orca.exe'),
            path.win32.join(localAppData, 'Programs', 'Orca', 'resources', 'bin', 'orca.cmd')
          ]
        : []),
      ...(programFiles
        ? [
            path.win32.join(programFiles, 'Orca', 'resources', 'bin', 'orca.exe'),
            path.win32.join(programFiles, 'Orca', 'resources', 'bin', 'orca.cmd')
          ]
        : [])
    ]
    for (const candidate of winCandidates) {
      if (existsSync(candidate)) return candidate
    }
    const pathEntries = (env.PATH || env.Path || '').split(';').map(p => p.trim()).filter(Boolean)
    for (const dir of pathEntries) {
      for (const ext of ['orca.exe', 'orca.cmd', 'orca.bat']) {
        const candidate = path.win32.join(dir, ext)
        if (existsSync(candidate)) return candidate
      }
    }
    return 'orca.exe'
  }

  const pathEntries = (env.PATH || '').split(':').map(p => p.trim()).filter(Boolean)
  for (const dir of pathEntries) {
    const candidate = path.posix.join(dir, 'orca')
    if (existsSync(candidate)) return candidate
  }
  return 'orca'
}

export { buildWindowsCmdCommandLine, escapeWindowsCmdArg, escapeWindowsCmdCommand }

/**
 * L6 + L-8: Cross-platform child process execution helper that safely handles Windows `.cmd`/`.bat` wrappers
 * using strict cmd.exe metacharacter escaping and `windowsVerbatimArguments: true`.
 */
export function execCli(
  bin: string,
  args: string[],
  options: { cwd?: string; timeout?: number; maxBuffer?: number; signal?: AbortSignal; env?: NodeJS.ProcessEnv } = {}
): Promise<{ stdout: string; stderr: string }> {
  if (process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(bin)) {
    const comspec = process.env.ComSpec?.trim() || 'cmd.exe'
    const cmdLine = buildWindowsCmdCommandLine(bin, args)
    return exec(comspec, ['/d', '/s', '/c', cmdLine], {
      ...options,
      windowsHide: true,
      windowsVerbatimArguments: true
    })
  }
  return exec(bin, args, { ...options, windowsHide: true })
}

export const execute: Execute = (bin, args, cwd, signal) =>
  execCli(bin, args, { cwd, timeout: 120000, maxBuffer: 8 * 1024 * 1024, ...(signal ? { signal } : {}) })

export function sameFile(a: fs.Stats | fs.BigIntStats, b: fs.Stats | fs.BigIntStats): boolean {
  const inoA = a.ino
  const inoB = b.ino
  if (inoA === 0 || inoA === 0n || inoB === 0 || inoB === 0n) return false
  return a.dev === b.dev && inoA === inoB
}

export function normalizePathForCompare(p: string, platform: NodeJS.Platform = process.platform): string {
  const pathMod = platform === 'win32' ? path.win32 : path
  const normalized = pathMod.normalize(p).replace(/[\\/]+$/, '')
  return platform === 'win32' ? normalized.toLowerCase() : normalized
}

export function isSameRealPath(
  actual: string,
  expected: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  if (platform === 'win32') {
    return normalizePathForCompare(actual, 'win32') === normalizePathForCompare(expected, 'win32')
  }
  return actual === expected
}

export { renameSyncWithRetry }

function isSameOrDescendantPath(target: string, root: string, platform: NodeJS.Platform = process.platform): boolean {
  const normTarget = normalizePathForCompare(target, platform)
  const normRoot = normalizePathForCompare(root, platform)
  if (!normRoot) return false
  if (normTarget === normRoot) return true
  const sep = platform === 'win32' ? '\\' : path.sep
  return normTarget.startsWith(normRoot + sep)
}

function resolvePathEvenIfMissing(p: string): string {
  try {
    return fs.realpathSync(p)
  } catch {
    const abs = path.resolve(p)
    const suffix: string[] = []
    let cur = abs
    for (;;) {
      const parent = path.dirname(cur)
      if (parent === cur) return abs
      suffix.unshift(path.basename(cur))
      cur = parent
      try {
        return path.join(fs.realpathSync(cur), ...suffix)
      } catch {
        // Continue walking upward until an existing ancestor is found.
      }
    }
  }
}

export type ValidateProjectReviewPathOptions = {
  allowBotWorkspace?: boolean
  botHomes?: string[]
}

function resolveBotsContainerCandidates(): {
  resolvedPaths: string[]
  stats: fs.Stats[]
} {
  const home = os.homedir()
  const realHome = (() => { try { return fs.realpathSync(home) } catch { return home } })()
  const uniquePaths = Array.from(new Set([
    path.join(home, '.orca', 'bots'),
    path.join(realHome, '.orca', 'bots')
  ].filter(Boolean)))
  const stats = uniquePaths
    .map(p => fs.statSync(p, { throwIfNoEntry: false }))
    .filter((s): s is fs.Stats => !!s)
  const resolvedPaths = Array.from(
    new Set(uniquePaths.flatMap(p => [p, resolvePathEvenIfMissing(p)]))
  )
  return { resolvedPaths, stats }
}

function trimTrailingSeparators(raw: string): string {
  const root = path.parse(raw).root
  return raw === root ? raw : raw.replace(/[\\/]+$/, '')
}

/**
 * Returns true ONLY when `raw` is a concrete, non-symlink single-segment subdirectory
 * directly under `<home>/.orca/bots/<single-bot-dir>` (never the container itself, never nested deeper,
 * and never a symlink escaping outside `~/.orca/bots`).
 */
export function isConcreteBotWorkspacePath(raw: string | undefined): boolean {
  if (!raw || typeof raw !== 'string') return false
  if (!path.isAbsolute(raw) && !/^[a-zA-Z]:[\\/]/.test(raw)) return false
  try {
    const cleaned = trimTrailingSeparators(raw)
    const lstat = fs.lstatSync(cleaned, { throwIfNoEntry: false })
    if (!lstat || lstat.isSymbolicLink() || !lstat.isDirectory()) return false
    const resolved = fs.realpathSync(cleaned)
    const parent = path.dirname(resolved)
    const base = path.basename(resolved)
    if (!base || base === '.' || base === '..' || parent === resolved) return false
    const { resolvedPaths, stats } = resolveBotsContainerCandidates()
    const parentStat = fs.statSync(parent, { throwIfNoEntry: false })
    const parentMatchesContainer =
      (parentStat ? stats.some(st => sameFile(st, parentStat)) : false) ||
      resolvedPaths.some(bp => normalizePathForCompare(parent) === normalizePathForCompare(bp))
    if (!parentMatchesContainer) return false
    // Also verify the container directory itself is not a symlink redirecting out of ~/.orca/bots
    const rawParent = path.dirname(path.resolve(cleaned))
    const rawParentLstat = fs.lstatSync(rawParent, { throwIfNoEntry: false })
    if (rawParentLstat?.isSymbolicLink()) return false
    return true
  } catch {
    return false
  }
}

export function validateProjectReviewPath(
  raw: string,
  botHomesOrOpts: string[] | ValidateProjectReviewPathOptions = [],
  extraOpts?: { allowBotWorkspace?: boolean }
): { ok: true; resolved: string } | { ok: false; reason: string } {
  try {
    const botHomes = Array.isArray(botHomesOrOpts)
      ? botHomesOrOpts
      : (Array.isArray(botHomesOrOpts?.botHomes) ? botHomesOrOpts.botHomes : [])
    const allowBotWorkspace = Array.isArray(botHomesOrOpts)
      ? Boolean(extraOpts?.allowBotWorkspace)
      : Boolean(botHomesOrOpts?.allowBotWorkspace)
    if (!raw || typeof raw !== 'string') throw Error('Target path must be an absolute directory')
    if (!path.isAbsolute(raw) && !/^[a-zA-Z]:[\\/]/.test(raw)) throw Error('Target path must be an absolute directory')
    const cleanedRaw = trimTrailingSeparators(raw)
    const rawLstat = fs.lstatSync(cleanedRaw, { throwIfNoEntry: false })
    const resolved = fs.realpathSync(raw)
    const target = fs.statSync(resolved)
    if (!target.isDirectory()) throw Error('Target path must be a directory')
    const home = os.homedir()
    const realHome = (() => { try { return fs.realpathSync(home) } catch { return home } })()
    const orcaWorkspacesDir = path.join(home, 'orca', 'workspaces')
    const realOrcaWorkspacesDir = path.join(realHome, 'orca', 'workspaces')

    // Exact-only container guards: block root, home, and the ~/orca/workspaces container itself
    // without blocking Orca-managed project worktrees inside ~/orca/workspaces/<repo>/<worktree>.
    const exactBlocked = Array.from(new Set([home, realHome, orcaWorkspacesDir, realOrcaWorkspacesDir].filter(Boolean)))
    const exactBlockedStats = exactBlocked
      .map(p => fs.statSync(p, { throwIfNoEntry: false }))
      .filter((s): s is fs.Stats => !!s)
    const exactBlockedResolved = Array.from(
      new Set(exactBlocked.flatMap(p => [p, resolvePathEvenIfMissing(p)]))
    )
    if (
      resolved === path.parse(resolved).root ||
      exactBlockedStats.some(st => sameFile(target, st)) ||
      exactBlockedResolved.some(ep => normalizePathForCompare(resolved) === normalizePathForCompare(ep))
    ) {
      throw Error('Select a specific project directory')
    }

    const sysTmp = os.tmpdir()
    const realTmp = (() => { try { return fs.realpathSync(sysTmp) } catch { return sysTmp } })()

    // Always-blocked internal and temporary directory guards (never bypassed even with allowBotWorkspace).
    const alwaysBlockedGroups: Array<{ paths: string[]; message: string }> = [
      {
        paths: [
          path.join(orcaWorkspacesDir, '.orca-preparing'),
          path.join(realOrcaWorkspacesDir, '.orca-preparing'),
          path.join(home, '.codex'),
          path.join(realHome, '.codex')
        ],
        message: 'Target lies inside an internal directory. Switch to a project workspace.'
      },
      {
        paths: ['/tmp', '/var/tmp', '/var/folders', sysTmp, realTmp],
        message: 'Target lies inside a temporary directory. Switch to a project workspace.'
      }
    ]

    const prepareGroup = (paths: string[], message: string) => {
      const uniquePaths = Array.from(new Set(paths.filter(Boolean)))
      const roots = uniquePaths
        .map(p => fs.statSync(p, { throwIfNoEntry: false }))
        .filter((s): s is fs.Stats => !!s)
      const resolvedPaths = Array.from(
        new Set(uniquePaths.flatMap(p => [p, resolvePathEvenIfMissing(p)]))
      )
      return { roots, resolvedPaths, message }
    }

    const preparedAlwaysBlocked = alwaysBlockedGroups.map(g => prepareGroup(g.paths, g.message))

    const ancestors: Array<{ p: string; stat: fs.Stats }> = []
    for (let p = resolved; p !== path.dirname(p); p = path.dirname(p)) {
      ancestors.push({ p, stat: fs.statSync(p) })
    }

    for (const group of preparedAlwaysBlocked) {
      for (const anc of ancestors) {
        if (
          group.roots.some(root => sameFile(root, anc.stat)) ||
          group.resolvedPaths.some(bp => isSameOrDescendantPath(anc.p, bp))
        ) {
          throw Error(group.message)
        }
      }
    }

    // Bot Home guard:
    // - `~/.orca/bots` container itself is ALWAYS blocked.
    // - Any symlink placed inside `~/.orca/bots` escaping outside is ALWAYS blocked.
    // - When allowBotWorkspace is false (default), `~/.orca/bots/<bot>` and all `botHomes` are blocked.
    // - When allowBotWorkspace is true, ONLY a concrete single-segment subdirectory `<home>/.orca/bots/<bot>`
    //   (non-symlink, not container, not nested deeper) is allowed.
    const botsContainer = resolveBotsContainerCandidates()
    const botHomeError = 'Bot Home directories cannot be reviewed. Switch to a project workspace.'
    const rawLexical = path.resolve(cleanedRaw)
    const rawParentResolved = resolvePathEvenIfMissing(path.dirname(rawLexical))
    const rawInsideBotsContainer = botsContainer.resolvedPaths.some(
      bp => isSameOrDescendantPath(rawLexical, bp) || isSameOrDescendantPath(rawParentResolved, bp)
    )
    if (rawInsideBotsContainer && rawLstat?.isSymbolicLink()) {
      throw Error(botHomeError)
    }
    const isBotsContainerItself =
      botsContainer.stats.some(st => sameFile(st, target)) ||
      botsContainer.resolvedPaths.some(bp => normalizePathForCompare(resolved) === normalizePathForCompare(bp))
    if (isBotsContainerItself) {
      throw Error(botHomeError)
    }

    const botPathsToBlock = [
      path.join(home, '.orca', 'bots'),
      path.join(realHome, '.orca', 'bots'),
      ...botHomes
    ]
    const botGroup = prepareGroup(botPathsToBlock, botHomeError)
    const hitsBotHome = ancestors.some(
      anc =>
        botGroup.roots.some(root => sameFile(root, anc.stat)) ||
        botGroup.resolvedPaths.some(bp => isSameOrDescendantPath(anc.p, bp))
    )
    if (hitsBotHome) {
      if (!allowBotWorkspace || !isConcreteBotWorkspacePath(cleanedRaw)) {
        throw Error(botHomeError)
      }
      // Even with allowBotWorkspace, ensure resolved does not lie inside a DIFFERENT explicit botHome.
      const extraBotGroup = prepareGroup(botHomes, botHomeError)
      const hitsOtherExtraBot = ancestors.some(anc => {
        if (sameFile(anc.stat, target)) return false
        return (
          extraBotGroup.roots.some(root => sameFile(root, anc.stat)) ||
          extraBotGroup.resolvedPaths.some(bp => isSameOrDescendantPath(anc.p, bp))
        )
      })
      if (hitsOtherExtraBot) {
        throw Error(botHomeError)
      }
    }

    return { ok: true, resolved }
  } catch (err) { return { ok: false, reason: err instanceof Error ? err.message : String(err) } }
}

export function sameLocalWorkspacePath(
  candidatePath: string | undefined,
  targetPath: string | undefined,
  platform: NodeJS.Platform = process.platform
): boolean {
  const isAbs = (p: string) =>
    platform === 'win32'
      ? path.win32.isAbsolute(p) || /^[a-zA-Z]:[\\/]/.test(p)
      : path.isAbsolute(p)
  if (!candidatePath || !targetPath || !isAbs(candidatePath) || !isAbs(targetPath)) return false
  const normalize = (p: string) => {
    let resolved: string
    if (platform === process.platform) {
      try {
        resolved = fs.realpathSync(p)
      } catch {
        resolved = platform === 'win32' ? path.win32.resolve(p) : path.resolve(p)
      }
    } else {
      resolved = platform === 'win32' ? path.win32.resolve(p) : path.posix.resolve(p)
    }
    return normalizePathForCompare(resolved, platform)
  }
  return normalize(candidatePath) === normalize(targetPath)
}

export function toWorktreeSelector(workspaceId: string): string {
  const id = workspaceId.trim()
  if (/^(?:id:|identity:|folder:|path:|name:|branch:)/.test(id)) return id
  return 'id:' + id
}

export function segment(value: string): string {
  if (!value.trim() || value === '.' || value === '..' || /[/\\\x00-\x1f]/.test(value)) throw Error('Invalid path segment')
  return value
}

export const digest = (v: string): string => createHash('sha256').update(v).digest('hex')

export const reportsRoot = (): string => path.resolve(process.env.CR_MODEL_SWITCHER_REPORTS_DIR || path.join(os.homedir(), '.orca/cr-reports'))

export function safeDir(parent: string, name: string, create: boolean): string {
  const base = fs.realpathSync(parent)
  const dir = path.join(base, segment(name))
  if (create) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const stat = fs.lstatSync(dir)
  if (!stat.isDirectory() || !isSameRealPath(fs.realpathSync(dir), dir)) throw Error('Report path contains a symlink or invalid directory')
  return dir
}

export function rootDir(create: boolean): string {
  const dir = reportsRoot()
  if (create) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const stat = fs.lstatSync(dir)
  if (!stat.isDirectory() || !isSameRealPath(fs.realpathSync(dir), dir)) throw Error('Reports directory contains a symlink')
  return dir
}

export function workspaceKey(w: FocusedWorkspaceInfo): string {
  if (isPairedRemoteHostId(w.hostId)) {
    const norm = normalizeRemoteWorkspacePath(
      w.path,
      w.hostPlatform ?? (w.targetRuntime?.kind === 'paired-remote' ? w.targetRuntime.hostPlatform : 'unknown')
    )
    const canonicalPath = norm.ok ? norm.canonicalKey : w.path.trim()
    return digest(JSON.stringify([w.hostId, w.kind, w.workspaceId, canonicalPath]))
  }
  return digest(JSON.stringify([w.hostId, w.kind, w.workspaceId, fs.realpathSync(w.path)]))
}

export function requestKey(id: string): string {
  if (!/^[a-zA-Z0-9_-]{12,100}$/.test(id)) throw Error('Invalid request identifier format')
  return digest(id) + '.json'
}

export function sanitizeProjectKey(project: string, hash: string): string {
  const name = segment(project)
  return name.normalize('NFC').replace(/[^\p{L}\p{N}._-]+/gu, '-').slice(0, 40) + '-' + hash
}

export function assertReportDirInsideRoot(reportDir: string): string {
  const root = rootDir(false)
  const resolved = fs.realpathSync(reportDir)
  if (!isSameRealPath(resolved, reportDir)) throw Error('Report directory contains a symlink or is invalid')
  const rel = path.relative(root, resolved)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw Error('Report directory lies outside reports root')
  return resolved
}

export function resolveRegularFileInsideDir(
  baseDir: string,
  candidate: string | undefined
): { path: string; mtimeMs: number; size: number } | null {
  if (!candidate || typeof candidate !== 'string') return null
  try {
    const st = fs.lstatSync(candidate, { throwIfNoEntry: false })
    if (!st?.isFile()) return null
    const resolved = fs.realpathSync(candidate)
    if (!isSameRealPath(resolved, path.resolve(candidate))) return null
    const rel = path.relative(baseDir, resolved)
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null
    return { path: resolved, mtimeMs: Math.floor(st.mtimeMs), size: st.size }
  } catch {
    return null
  }
}

export function readJson(file: string): unknown {
  if (!fs.lstatSync(file).isFile()) throw Error('Run record is not a regular file')
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

export function atomicWriteFile(filePath: string, content: string): void {
  const dir = path.dirname(filePath)
  if (!isSameRealPath(fs.realpathSync(dir), dir)) throw Error('Target directory contains a symlink or is invalid')
  const tmp = `${filePath}.${randomUUID()}`
  fs.writeFileSync(tmp, content, { flag: 'wx', mode: 0o600 })
  renameSyncWithRetry(tmp, filePath)
}

export function readTextPrefix(file: string, maxBytes = 16 * 1024): string {
  try {
    const info = fs.lstatSync(file, { throwIfNoEntry: false })
    if (!info?.isFile()) return ''
    const fd = fs.openSync(file, 'r')
    try {
      const buf = Buffer.allocUnsafe(Math.min(maxBytes, Math.max(1, info.size)))
      const bytes = fs.readSync(fd, buf, 0, buf.length, 0)
      return buf.subarray(0, bytes).toString('utf8')
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return ''
  }
}

export function readBoundedUtf8(filePath: string, maxBytes: number): { content: string; truncated: boolean } {
  const fd = fs.openSync(filePath, 'r')
  try {
    const st = fs.fstatSync(fd)
    const toRead = Math.min(st.size, maxBytes)
    const buf = Buffer.allocUnsafe(toRead)
    let offset = 0
    while (offset < toRead) {
      const n = fs.readSync(fd, buf, offset, toRead - offset, offset)
      if (n <= 0) break
      offset += n
    }
    return { content: buf.subarray(0, offset).toString('utf8'), truncated: st.size > maxBytes }
  } finally {
    fs.closeSync(fd)
  }
}

export function parseRunIdTimestamp(runId: string): number | null {
  const m = runId.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(\d{3})?Z\b/)
  if (!m) return null
  const ms = Date.UTC(
    Number(m[1]),
    Number(m[2]) - 1,
    Number(m[3]),
    Number(m[4]),
    Number(m[5]),
    Number(m[6]),
    m[7] ? Number(m[7]) : 0
  )
  return Number.isFinite(ms) ? ms : null
}

export function resolveActiveRunStartedAt(
  run: Partial<Pick<Run, 'startedAt' | 'activeRoundStartedAt' | 'manualExtensions' | 'manualContinuations'>> | null | undefined
): number {
  if (!run) return 0
  let latest =
    typeof run.startedAt === 'number' && Number.isFinite(run.startedAt) && run.startedAt > 0
      ? run.startedAt
      : 0
  if (
    typeof run.activeRoundStartedAt === 'number' &&
    Number.isFinite(run.activeRoundStartedAt) &&
    run.activeRoundStartedAt > latest
  ) {
    latest = run.activeRoundStartedAt
  }
  if (Array.isArray(run.manualExtensions)) {
    for (const ext of run.manualExtensions) {
      if (typeof ext?.at === 'number' && Number.isFinite(ext.at) && ext.at > latest) {
        latest = ext.at
      }
    }
  }
  if (Array.isArray(run.manualContinuations)) {
    for (const cont of run.manualContinuations) {
      if (typeof cont?.at === 'number' && Number.isFinite(cont.at) && cont.at > latest) {
        latest = cont.at
      }
    }
  }
  return latest
}

export function runStartTimestamp(run: Run): number {
  return resolveActiveRunStartedAt(run) || parseRunIdTimestamp(run.runId) || 0
}

export function runActivityTimestamp(run: Run): number {
  let maxTs = Math.max(
    run.startedAt || 0,
    resolveActiveRunStartedAt(run),
    run.completedAt || 0,
    run.stopRequestedAt || 0
  )
  for (const item of run.launched) {
    maxTs = Math.max(maxTs, item.startedAt || 0, item.completedAt || 0, item.reportMtimeMs || 0)
  }
  return maxTs
}

export function latestDirFileActivityMs(dir: string): number {
  let maxTs = 0
  try {
    for (const name of fs.readdirSync(dir)) {
      if (name.startsWith('.status.lock') || name.startsWith('.finalize.lock')) continue
      const st = fs.lstatSync(path.join(dir, name), { throwIfNoEntry: false })
      if (st?.isFile()) maxTs = Math.max(maxTs, Math.floor(st.mtimeMs))
    }
  } catch { /* ignore */ }
  return maxTs
}

export function readStopRequested(dir: string): StopRequestedRecord | null {
  const file = path.join(dir, 'stop-requested.json')
  try {
    const info = fs.lstatSync(file, { throwIfNoEntry: false })
    if (!info?.isFile()) return null
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as {
      requestedAt?: unknown
      notifiedAgents?: unknown
      abortedAgents?: unknown
      reason?: unknown
      convergenceHalted?: unknown
      coordinatorDelivery?: unknown
      coordinatorError?: unknown
    }
    if (typeof raw?.requestedAt !== 'number' || !Number.isFinite(raw.requestedAt)) return null
    const notifiedAgents = Array.isArray(raw.notifiedAgents)
      ? raw.notifiedAgents.filter((a): a is ReviewerSlotId => isValidReviewerSlotId(a))
      : []
    const abortedAgents = Array.isArray(raw.abortedAgents)
      ? raw.abortedAgents.filter((a): a is ReviewerSlotId => isValidReviewerSlotId(a))
      : undefined
    const reason = raw.reason === 'convergence_halted' || raw.reason === 'user' ? raw.reason : undefined
    const coordinatorDelivery =
      raw.coordinatorDelivery === 'delivered' || raw.coordinatorDelivery === 'checkpointOnly'
        ? raw.coordinatorDelivery
        : undefined
    const coordinatorError = typeof raw.coordinatorError === 'string' && raw.coordinatorError.trim() ? raw.coordinatorError.trim() : undefined
    const convergenceHalted =
      raw.convergenceHalted && typeof raw.convergenceHalted === 'object' && !Array.isArray(raw.convergenceHalted)
        ? (raw.convergenceHalted as CrConvergenceHalt)
        : undefined
    return {
      requestedAt: raw.requestedAt,
      notifiedAgents,
      ...(abortedAgents ? { abortedAgents } : {}),
      ...(reason ? { reason } : {}),
      ...(convergenceHalted ? { convergenceHalted } : {}),
      ...(coordinatorDelivery ? { coordinatorDelivery } : {}),
      ...(coordinatorError ? { coordinatorError } : {})
    }
  } catch {
    return null
  }
}

export function writeStopRequested(
  dir: string,
  requestedAt: number,
  notifiedAgents: ReviewerSlotId[],
  abortedAgents: ReviewerSlotId[],
  extra?: {
    reason?: 'user' | 'convergence_halted'
    convergenceHalted?: CrConvergenceHalt
    coordinatorDelivery?: StopCoordinatorDelivery
    coordinatorError?: string
  }
): void {
  if (!isSameRealPath(fs.realpathSync(dir), dir)) throw Error('Report directory identity changed')
  const file = path.join(dir, 'stop-requested.json')
  const tmp = file + '.' + randomUUID()
  const payload = {
    requestedAt,
    notifiedAgents,
    abortedAgents,
    ...(extra?.reason ? { reason: extra.reason } : {}),
    ...(extra?.convergenceHalted ? { convergenceHalted: extra.convergenceHalted } : {}),
    ...(extra?.coordinatorDelivery ? { coordinatorDelivery: extra.coordinatorDelivery } : {}),
    ...(extra?.coordinatorError ? { coordinatorError: extra.coordinatorError } : {})
  }
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), { flag: 'wx', mode: 0o600 })
  renameSyncWithRetry(tmp, file)
}

export function readExternalRunSidecar(dir: string): ExternalRunSidecarState | null {
  try {
    const file = path.join(dir, '.external-state.json')
    const info = fs.lstatSync(file, { throwIfNoEntry: false })
    if (!info?.isFile()) return null
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    return parsed && typeof parsed === 'object' ? (parsed as ExternalRunSidecarState) : null
  } catch {
    return null
  }
}

export function writeExternalRunSidecar(run: Run): void {
  const dir = assertReportDirInsideRoot(run.reportDir)
  const itemClosures: NonNullable<ExternalRunSidecarState['itemClosures']> = {}
  for (const item of run.launched) {
    if (
      item.sessionCloseStatus ||
      item.sessionCloseDeferredAt ||
      item.sessionCloseAttempts ||
      item.nativeSessionCleanStatus ||
      item.nativeSessionCleanedAt !== undefined ||
      item.nativeSessionCleanAttempts !== undefined
    ) {
      itemClosures[slotKeyOf(item)] = {
        ...(item.sessionClosedAt !== undefined ? { sessionClosedAt: item.sessionClosedAt } : {}),
        ...(item.sessionCloseStatus ? { sessionCloseStatus: item.sessionCloseStatus } : {}),
        ...(item.sessionCloseError ? { sessionCloseError: item.sessionCloseError } : {}),
        ...(item.sessionCloseDeferredAt !== undefined ? { sessionCloseDeferredAt: item.sessionCloseDeferredAt } : {}),
        ...(item.sessionCloseLastAttemptAt !== undefined ? { sessionCloseLastAttemptAt: item.sessionCloseLastAttemptAt } : {}),
        ...(item.sessionCloseAttempts !== undefined ? { sessionCloseAttempts: item.sessionCloseAttempts } : {}),
        ...(item.nativeSessionCleanStatus ? { nativeSessionCleanStatus: item.nativeSessionCleanStatus } : {}),
        ...(item.nativeSessionCleanedAt !== undefined ? { nativeSessionCleanedAt: item.nativeSessionCleanedAt } : {}),
        ...(item.nativeSessionCleanAttempts !== undefined ? { nativeSessionCleanAttempts: item.nativeSessionCleanAttempts } : {}),
        ...(Array.isArray(item.nativeSessionIds) && item.nativeSessionIds.length > 0 ? { nativeSessionIds: [...item.nativeSessionIds] } : {}),
        ...(item.nativeSessionCleanError ? { nativeSessionCleanError: item.nativeSessionCleanError } : {})
      }
    }
  }
  const payload: ExternalRunSidecarState = {
    ...(run.summaryDocPath ? { summaryDocPath: run.summaryDocPath } : {}),
    ...(run.historyDocPath ? { historyDocPath: run.historyDocPath } : {}),
    ...(run.summaryUpdatedAt !== undefined ? { summaryUpdatedAt: run.summaryUpdatedAt } : {}),
    ...(run.summaryFingerprint ? { summaryFingerprint: run.summaryFingerprint } : {}),
    ...(run.reconciledCoordinatorUpdatedAt !== undefined ? { reconciledCoordinatorUpdatedAt: run.reconciledCoordinatorUpdatedAt } : {}),
    ...(run.sessionsClosedCount !== undefined ? { sessionsClosedCount: run.sessionsClosedCount } : {}),
    ...(run.sessionsClosedAt !== undefined ? { sessionsClosedAt: run.sessionsClosedAt } : {}),
    ...(run.fixHandoff ? { fixHandoff: run.fixHandoff } : {}),
    ...(run.leadReviewer ? { leadReviewer: run.leadReviewer } : {}),
    ...(run.leadConfirmation ? { leadConfirmation: run.leadConfirmation } : {}),
    ...(run.architectureCrossReview ? { architectureCrossReview: run.architectureCrossReview } : {}),
    ...(run.convergenceHalted ? { convergenceHalted: run.convergenceHalted } : {}),
    ...(run.userSignOff ? { userSignOff: run.userSignOff } : {}),
    ...(run.convergenceLocked !== undefined ? { convergenceLocked: run.convergenceLocked } : {}),
    ...(typeof run.previousBlockingCount === 'number' && Number.isSafeInteger(run.previousBlockingCount) && run.previousBlockingCount >= 0
      ? { previousBlockingCount: run.previousBlockingCount }
      : {}),
    ...(Object.keys(itemClosures).length > 0 ? { itemClosures } : {})
  }
  atomicWriteFile(path.join(dir, '.external-state.json'), JSON.stringify(payload, null, 2) + '\n')
}

export function listCandidateBucketDirs(root: string, w: FocusedWorkspaceInfo): Array<{ dir: string; unhashed: boolean }> {
  const hash = workspaceKey(w).slice(0, 16)
  const exactKey = sanitizeProjectKey(w.project, hash)
  const plainKey = segment(w.project).normalize('NFC').replace(/[^\p{L}\p{N}._-]+/gu, '-').slice(0, 40)
  const seen = new Set<string>()
  const buckets: Array<{ dir: string; unhashed: boolean }> = []
  const addIfSafeDir = (name: string, unhashed: boolean) => {
    if (!name || name.startsWith('.') || seen.has(name)) return
    const full = path.join(root, name)
    try {
      const st = fs.lstatSync(full)
      if (!st.isDirectory() || !isSameRealPath(fs.realpathSync(full), full)) return
      seen.add(name)
      buckets.push({ dir: full, unhashed })
    } catch {
      // Ignore missing or unreadable entries.
    }
  }
  addIfSafeDir(exactKey, false)
  let entries: string[] = []
  try { entries = fs.readdirSync(root) } catch { return buckets }
  for (const name of entries) {
    if (name.endsWith('-' + hash)) addIfSafeDir(name, false)
  }
  if (plainKey && plainKey !== exactKey) addIfSafeDir(plainKey, true)
  return buckets
}

export function inspectRunDirSortTimestamp(dir: string, runId: string): { sortTs: number; hasMeta: boolean; valid: boolean } {
  const metaPath = path.join(dir, 'run-meta.json')
  const metaStat = fs.lstatSync(metaPath, { throwIfNoEntry: false })
  if (metaStat?.isFile()) {
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as Partial<Run>
      const ts = resolveActiveRunStartedAt(meta) || parseRunIdTimestamp(runId) || Math.floor(metaStat.mtimeMs)
      return { sortTs: ts, hasMeta: true, valid: true }
    } catch {
      return { sortTs: parseRunIdTimestamp(runId) ?? Math.floor(metaStat.mtimeMs), hasMeta: true, valid: true }
    }
  }
  let entries: string[]
  try { entries = fs.readdirSync(dir) } catch { return { sortTs: 0, hasMeta: false, valid: false } }
  let maxMtime = 0
  let hasReviewFile = false
  for (const name of entries) {
    if (name === 'coordinator-state.json') {
      const st = fs.lstatSync(path.join(dir, name), { throwIfNoEntry: false })
      if (st?.isFile() && st.size > 0) {
        hasReviewFile = true
        maxMtime = Math.max(maxMtime, Math.floor(st.mtimeMs))
      }
      continue
    }
    const specMatch = name.match(/^spec-([a-z0-9_-]+)\.md$/)
    const repMatch = name.match(/^([a-z0-9_-]+)-review\.md$/)
    const slot = specMatch?.[1] || repMatch?.[1]
    if (slot && isValidReviewerSlotId(slot)) {
      hasReviewFile = true
      const st = fs.lstatSync(path.join(dir, name), { throwIfNoEntry: false })
      if (st?.isFile()) maxMtime = Math.max(maxMtime, Math.floor(st.mtimeMs))
    }
  }
  if (!hasReviewFile) return { sortTs: 0, hasMeta: false, valid: false }
  const idTs = parseRunIdTimestamp(runId)
  return { sortTs: idTs ?? maxMtime, hasMeta: false, valid: true }
}

export function selectRecentBucketEntries(bucketDir: string, maxScan: number): Array<{ dir: string; runId: string; estTs: number }> {
  let subNames: string[]
  try { subNames = fs.readdirSync(bucketDir) } catch { return [] }
  const stamped: Array<{ runId: string; estTs: number }> = []
  const unstampedNames: string[] = []

  // L1: First rank timestamped run directories purely in-memory by directory name (zero per-dir JSON.parse).
  for (const runId of subNames) {
    if (!runId || runId.startsWith('.')) continue
    const nameTs = parseRunIdTimestamp(runId)
    if (nameTs !== null) {
      stamped.push({ runId, estTs: nameTs })
    } else if (!/\.(?:md|json|txt|log|patch|lock)$/i.test(runId)) {
      unstampedNames.push(runId)
    }
  }
  stamped.sort((a, b) => b.estTs - a.estTs || b.runId.localeCompare(a.runId))

  const candidates: Array<{ dir: string; runId: string; estTs: number }> = []
  for (const entry of stamped.slice(0, maxScan)) {
    const full = path.join(bucketDir, entry.runId)
    try {
      const st = fs.lstatSync(full)
      if (!st.isDirectory() || !isSameRealPath(fs.realpathSync(full), full)) continue
      candidates.push({ dir: full, runId: entry.runId, estTs: entry.estTs })
    } catch {
      continue
    }
  }

  // Also inspect a bounded number of non-timestamped subdirectories (e.g. external manual round dirs)
  // without allowing unbounded directory scans.
  if (unstampedNames.length > 0) {
    const unstampedDirs: Array<{ dir: string; runId: string; estTs: number }> = []
    for (const runId of unstampedNames.slice(0, maxScan * 2)) {
      const full = path.join(bucketDir, runId)
      try {
        const st = fs.lstatSync(full)
        if (!st.isDirectory() || !isSameRealPath(fs.realpathSync(full), full)) continue
        unstampedDirs.push({ dir: full, runId, estTs: Math.floor(st.mtimeMs) })
      } catch {
        continue
      }
    }
    unstampedDirs.sort((a, b) => b.estTs - a.estTs || b.runId.localeCompare(a.runId))
    candidates.push(...unstampedDirs.slice(0, maxScan))
  }

  candidates.sort((a, b) => b.estTs - a.estTs || b.runId.localeCompare(a.runId))
  return candidates.slice(0, maxScan)
}
