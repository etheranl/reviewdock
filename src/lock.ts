import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'

export const PROCESS_INSTANCE_ID = randomUUID()
export const PROCESS_STARTED_AT = Date.now()

export type LockMetadata = {
  pid: number
  instanceId?: string
  ownerStartedAt?: number
  token: string
  createdAt: number
  expiresAt: number
}

export type AcquiredLock = LockMetadata & {
  lockPath: string
  release: () => void
}

const activeProcessLocks = new Set<AcquiredLock>()

export function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  if (pid === process.pid) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    // EPERM means the process exists under another UID; ONLY ESRCH proves it is dead.
    if (code === 'ESRCH') return false
    return true
  }
}

/**
 * L8: Hardened owner-liveness check combining process instance UUID, process start time,
 * OS PID check, and an upper-bound timeout so recycled PIDs or EPERM can never stall a run forever.
 */
export function isOwnerInstanceAlive(
  owner: {
    pid?: number
    instanceId?: string
    ownerStartedAt?: number
    startedAt?: number
    maxAgeMs?: number
  },
  now = Date.now()
): boolean {
  if (
    typeof owner.startedAt === 'number' &&
    Number.isFinite(owner.startedAt) &&
    typeof owner.maxAgeMs === 'number' &&
    Number.isFinite(owner.maxAgeMs) &&
    owner.maxAgeMs >= 0 &&
    now - owner.startedAt > owner.maxAgeMs
  ) {
    return false
  }
  if (owner.instanceId && owner.pid === process.pid) {
    if (owner.instanceId === PROCESS_INSTANCE_ID) return true
    // Same PID as current process but a different instance UUID proves the old worker crashed and PID was recycled.
    return false
  }
  if (
    owner.pid === process.pid &&
    typeof owner.ownerStartedAt === 'number' &&
    Number.isFinite(owner.ownerStartedAt) &&
    owner.ownerStartedAt < PROCESS_STARTED_AT - 1000
  ) {
    return false
  }
  if (typeof owner.pid !== 'number' || !Number.isSafeInteger(owner.pid) || owner.pid <= 0) {
    return false
  }
  return isProcessAlive(owner.pid)
}

const RETRYABLE_WIN_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
const UNSUPPORTED_LINK_CODES = new Set(['EPERM', 'ENOTSUP', 'EXDEV'])

function sleepSync(ms: number): void {
  if (ms <= 0) return
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {
    const end = Date.now() + ms
    while (Date.now() < end) { /* fallback */ }
  }
}

export function renameSyncWithRetry(
  src: string,
  dest: string,
  options: {
    platform?: NodeJS.Platform
    maxAttempts?: number
    baseDelayMs?: number
    renameSync?: (oldPath: string, newPath: string) => void
  } = {}
): void {
  const platform = options.platform ?? process.platform
  const doRename = options.renameSync ?? fs.renameSync
  const maxAttempts = platform === 'win32' ? Math.max(1, options.maxAttempts ?? 5) : 1
  const baseDelayMs = Math.max(1, options.baseDelayMs ?? 15)
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      doRename(src, dest)
      return
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (platform === 'win32' && attempt < maxAttempts && code && RETRYABLE_WIN_RENAME_CODES.has(code)) {
        sleepSync(baseDelayMs * attempt)
        continue
      }
      throw err
    }
  }
}

function sameStats(a: fs.Stats | fs.BigIntStats, b: fs.Stats | fs.BigIntStats): boolean {
  if (a.ino === 0 || a.ino === 0n || b.ino === 0 || b.ino === 0n) return false
  return a.dev === b.dev && a.ino === b.ino
}

function inspectExistingLock(lockPath: string, fallbackTtlMs: number, now: number): {
  stale: boolean
  stat: fs.Stats | null
  meta?: Partial<LockMetadata>
} {
  let stat: fs.Stats | undefined
  try {
    stat = fs.lstatSync(lockPath, { throwIfNoEntry: false })
  } catch {
    return { stale: false, stat: null }
  }
  if (!stat) return { stale: true, stat: null }
  if (!stat.isFile()) {
    throw Error(`Refusing to acquire lock over non-regular file: ${lockPath}`)
  }

  let raw = ''
  try {
    raw = fs.readFileSync(lockPath, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { stale: true, stat: null }
    return { stale: false, stat }
  }

  const trimmed = raw.trim()
  const mtimeAgeMs = now - stat.mtimeMs
  const mtimeExpired = Number.isFinite(mtimeAgeMs) && mtimeAgeMs >= fallbackTtlMs
  if (!trimmed) {
    // An empty lockfile may belong to a legacy wx-flag holder; only reclaim once its mtime exceeds TTL.
    return { stale: mtimeExpired, stat }
  }

  let parsed: Record<string, unknown>
  try {
    const obj = JSON.parse(trimmed)
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      // L-5: Non-object JSON (e.g. plain-text PID) may belong to a live external holder; respect mtime + TTL.
      return { stale: mtimeExpired, stat }
    }
    parsed = obj as Record<string, unknown>
  } catch {
    // L-5: Non-JSON external lockfile must not be immediately preempted while fresh; respect mtime + TTL.
    return { stale: mtimeExpired, stat }
  }

  const pid = typeof parsed.pid === 'number' && Number.isSafeInteger(parsed.pid) && parsed.pid > 0 ? parsed.pid : undefined
  const instanceId = typeof parsed.instanceId === 'string' && parsed.instanceId.trim() ? parsed.instanceId.trim() : undefined
  const ownerStartedAt = typeof parsed.ownerStartedAt === 'number' && Number.isFinite(parsed.ownerStartedAt) ? parsed.ownerStartedAt : undefined
  const token = typeof parsed.token === 'string' && parsed.token.trim() ? parsed.token.trim() : undefined
  const createdAt = typeof parsed.createdAt === 'number' && Number.isFinite(parsed.createdAt) ? parsed.createdAt : undefined
  const expiresAt = typeof parsed.expiresAt === 'number' && Number.isFinite(parsed.expiresAt) ? parsed.expiresAt : undefined

  const meta: Partial<LockMetadata> = {
    ...(pid !== undefined ? { pid } : {}),
    ...(instanceId ? { instanceId } : {}),
    ...(ownerStartedAt !== undefined ? { ownerStartedAt } : {}),
    ...(token ? { token } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {})
  }

  if (expiresAt !== undefined) {
    if (now > expiresAt) return { stale: true, stat, meta }
  } else if (createdAt !== undefined) {
    if (now - createdAt > fallbackTtlMs) return { stale: true, stat, meta }
  } else {
    // L-5: JSON lockfile missing timestamps — reclaim immediately only if PID is proven dead; otherwise respect mtime + TTL.
    if (pid !== undefined && !isOwnerInstanceAlive({ pid, instanceId, ownerStartedAt }, now)) {
      return { stale: true, stat, meta }
    }
    return { stale: mtimeExpired, stat, meta }
  }

  if (pid !== undefined && !isOwnerInstanceAlive({ pid, instanceId, ownerStartedAt }, now)) {
    return { stale: true, stat, meta }
  }

  return { stale: false, stat, meta }
}

export type AtomicLinkLockFs = {
  linkSync?: (existingPath: string, newPath: string) => void
  writeFileSync?: typeof fs.writeFileSync
  unlinkSync?: (filePath: string) => void
}

export function tryAtomicLinkLock(
  lockPath: string,
  payload: string,
  fsOps?: AtomicLinkLockFs
): { ok: true } | { ok: false; code?: string; err: unknown } {
  const doLink = fsOps?.linkSync ?? fs.linkSync
  const doWrite = fsOps?.writeFileSync ?? fs.writeFileSync
  const doUnlink = fsOps?.unlinkSync ?? fs.unlinkSync
  const dir = path.dirname(lockPath)
  const tmp = path.join(dir, `.lock-tmp-${process.pid}-${randomUUID()}`)
  try {
    doWrite(tmp, payload, { flag: 'wx', mode: 0o600 })
    try {
      doLink(tmp, lockPath)
      return { ok: true }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code && UNSUPPORTED_LINK_CODES.has(code)) {
        try {
          doWrite(lockPath, payload, { flag: 'wx', mode: 0o600 })
          return { ok: true }
        } catch (wxErr) {
          return { ok: false, code: (wxErr as NodeJS.ErrnoException).code, err: wxErr }
        }
      }
      return { ok: false, code, err }
    }
  } finally {
    try { doUnlink(tmp) } catch { /* ignore */ }
  }
}

export function tryAcquireExclusiveLock(lockPath: string, ttlMs: number): AcquiredLock | null {
  const safeTtlMs = Math.max(1000, Math.trunc(ttlMs))
  const token = randomUUID()

  for (let attempt = 0; attempt < 4; attempt++) {
    const createdAt = Date.now()
    const expiresAt = createdAt + safeTtlMs
    const payload =
      JSON.stringify({
        pid: process.pid,
        instanceId: PROCESS_INSTANCE_ID,
        ownerStartedAt: PROCESS_STARTED_AT,
        token,
        createdAt,
        expiresAt
      }) + '\n'
    const linked = tryAtomicLinkLock(lockPath, payload)
    if (linked.ok) {
      let released = false
      const handle: AcquiredLock = {
        lockPath,
        token,
        pid: process.pid,
        instanceId: PROCESS_INSTANCE_ID,
        ownerStartedAt: PROCESS_STARTED_AT,
        createdAt,
        expiresAt,
        release: () => {
          if (released) return
          released = true
          activeProcessLocks.delete(handle)
          try {
            const st = fs.lstatSync(lockPath, { throwIfNoEntry: false })
            if (!st?.isFile()) return
            const content = fs.readFileSync(lockPath, 'utf8')
            const parsed = JSON.parse(content) as { token?: unknown }
            if (parsed?.token === token) {
              fs.unlinkSync(lockPath)
            }
          } catch {
            // Lock already removed or replaced after expiry — never delete another owner's lock.
          }
        }
      }
      activeProcessLocks.add(handle)
      return handle
    }

    if (linked.code !== 'EEXIST') {
      throw linked.err
    }

    if (attempt >= 3) return null

    const inspection = inspectExistingLock(lockPath, safeTtlMs, createdAt)
    if (!inspection.stale) return null

    // L-5: Atomically move the stale lock aside to a unique claim path before unlinking,
    // then re-verify inode/token/staleness on the claimed file so a racing live winner is never deleted.
    if (inspection.stat) {
      const claimTmpPath = path.join(path.dirname(lockPath), `.lock-reclaim-${process.pid}-${randomUUID()}`)
      let renamed = false
      try {
        const currentStat = fs.lstatSync(lockPath, { throwIfNoEntry: false })
        if (!currentStat) continue
        if (!currentStat.isFile()) {
          throw Error(`Refusing to preempt non-regular lock file: ${lockPath}`)
        }
        if (!sameStats(currentStat, inspection.stat)) {
          // Another process already replaced it; re-inspect on next iteration.
          continue
        }
        renameSyncWithRetry(lockPath, claimTmpPath)
        renamed = true
        const claimedStat = fs.lstatSync(claimTmpPath, { throwIfNoEntry: false })
        const claimedInspection = inspectExistingLock(claimTmpPath, safeTtlMs, Date.now())
        const sameInode = Boolean(claimedStat && sameStats(claimedStat, inspection.stat))
        const tokenMatches = !inspection.meta?.token || claimedInspection.meta?.token === inspection.meta.token
        if (sameInode && tokenMatches && claimedInspection.stale) {
          try { fs.unlinkSync(claimTmpPath) } catch { /* already gone */ }
        } else {
          // A racing process replaced lockPath with a live lock right before rename; restore it immediately.
          try { fs.linkSync(claimTmpPath, lockPath) } catch { /* another lock already occupies lockPath */ }
          try { fs.unlinkSync(claimTmpPath) } catch { /* ignore */ }
          return null
        }
      } catch (err) {
        if (renamed) {
          try { fs.unlinkSync(claimTmpPath) } catch { /* ignore */ }
        }
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          continue
        }
        if (err instanceof Error && err.message.startsWith('Refusing to preempt')) {
          throw err
        }
        return null
      }
    }
  }

  return null
}

export function releaseAllProcessLocks(): number {
  const locks = Array.from(activeProcessLocks)
  let released = 0
  for (const lock of locks) {
    try {
      lock.release()
      released++
    } catch {
      // Ignore release errors during shutdown
    }
  }
  activeProcessLocks.clear()
  return released
}

export function getActiveProcessLockCount(): number {
  return activeProcessLocks.size
}
