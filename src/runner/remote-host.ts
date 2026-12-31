import * as path from 'node:path'
import type {
  CrRemoteCapabilities,
  CrTargetHostPlatform,
  CrTargetRuntime
} from '../protocol'

const RUNTIME_HOST_PREFIX = 'runtime:'
const SSH_HOST_PREFIX = 'ssh:'
const WINDOWS_DRIVE_RE = /^[a-zA-Z]:[\\/]/
const WINDOWS_DRIVE_ROOT_RE = /^[a-zA-Z]:[\\/]?$/
const WINDOWS_DEVICE_OR_UNC_RE = /^(?:\\\\|\/\/)/
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/

const REMOTE_SENSITIVE_FILENAME_PATTERNS: RegExp[] = [
  /^\.env(?:\..+)?$/i,
  /secret/i,
  /credential/i,
  /token/i,
  /\.pem$/i,
  /\.key$/i,
  /\.p12$/i,
  /\.pfx$/i,
  /^id_rsa(?:\..+)?$/i,
  /^id_ed25519(?:\..+)?$/i,
  /^id_ecdsa(?:\..+)?$/i,
  /^id_dsa(?:\..+)?$/i,
  /^\.npmrc$/i,
  /^\.netrc$/i,
  /^\.pypirc$/i,
  /^\.pgpass$/i,
  /^\.htpasswd$/i,
  /^auth\.json$/i
]

const REMOTE_SENSITIVE_DIR_SEGMENTS = new Set([
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.codex'
])

export function isPairedRemoteHostId(hostId: unknown): hostId is string {
  return (
    typeof hostId === 'string' &&
    hostId.startsWith(RUNTIME_HOST_PREFIX) &&
    hostId.length > RUNTIME_HOST_PREFIX.length
  )
}

export function isNonLocalHostId(hostId: unknown): hostId is string {
  if (typeof hostId !== 'string') return false
  const trimmed = hostId.trim()
  if (!trimmed || trimmed === 'local') return false
  return trimmed.startsWith(RUNTIME_HOST_PREFIX) || trimmed.startsWith(SSH_HOST_PREFIX)
}

export function extractEnvironmentIdFromHostId(hostId: unknown): string | null {
  if (!isPairedRemoteHostId(hostId)) return null
  const raw = hostId.slice(RUNTIME_HOST_PREFIX.length).trim()
  if (!raw || CONTROL_CHAR_RE.test(raw) || /\s/.test(raw)) return null
  try {
    const decoded = decodeURIComponent(raw)
    return decoded && !CONTROL_CHAR_RE.test(decoded) ? decoded : raw
  } catch {
    return raw
  }
}

export function normalizeTargetHostPlatform(raw: unknown): CrTargetHostPlatform {
  if (typeof raw !== 'string') return 'unknown'
  const lower = raw.trim().toLowerCase()
  if (lower === 'win32' || lower === 'windows') return 'win32'
  if (lower === 'darwin' || lower === 'macos' || lower === 'osx') return 'darwin'
  if (lower === 'linux') return 'linux'
  return 'unknown'
}

export function createLocalTargetRuntime(platform: NodeJS.Platform = process.platform): CrTargetRuntime {
  return {
    kind: 'local',
    hostId: 'local',
    hostPlatform: normalizeTargetHostPlatform(platform)
  }
}

export function createPairedRemoteTargetRuntime(input: {
  environmentId: string
  environmentName?: string
  hostPlatform?: unknown
  remoteReviewDockInstalled?: boolean
}): Extract<CrTargetRuntime, { kind: 'paired-remote' }> {
  const environmentId = input.environmentId.trim()
  const environmentName = (input.environmentName?.trim() || environmentId).slice(0, 120)
  return {
    kind: 'paired-remote',
    hostId: `${RUNTIME_HOST_PREFIX}${environmentId}`,
    environmentId,
    environmentName,
    hostPlatform: normalizeTargetHostPlatform(input.hostPlatform),
    ...(typeof input.remoteReviewDockInstalled === 'boolean'
      ? { remoteReviewDockInstalled: input.remoteReviewDockInstalled }
      : {})
  }
}

export function envArgsForTarget(target?: CrTargetRuntime | null): string[] {
  if (target?.kind === 'paired-remote' && target.environmentId.trim()) {
    return ['--environment', target.environmentId.trim()]
  }
  return ['--environment', 'local']
}

export function computeRemoteCapabilities(target?: CrTargetRuntime | null): CrRemoteCapabilities {
  if (!target || target.kind !== 'paired-remote') {
    return {
      scopePreview: true,
      designDocScan: true,
      patchUndo: true,
      remoteHooksAvailable: true
    }
  }
  return {
    scopePreview: false,
    designDocScan: false,
    patchUndo: false,
    remoteHooksAvailable: target.remoteReviewDockInstalled === true
  }
}

export type NormalizedRemoteWorkspacePathResult =
  | {
      ok: true
      normalized: string
      canonicalKey: string
      hostPlatform: CrTargetHostPlatform
    }
  | {
      ok: false
      reason: string
    }

/**
 * Pure lexical cross-OS remote workspace path validator & normalizer.
 * Performs ZERO local filesystem calls.
 */
export function normalizeRemoteWorkspacePath(
  rawPath: unknown,
  hostPlatform: CrTargetHostPlatform = 'unknown'
): NormalizedRemoteWorkspacePathResult {
  if (typeof rawPath !== 'string') {
    return { ok: false, reason: 'Remote workspace path must be a non-empty string' }
  }
  const trimmed = rawPath.trim()
  if (!trimmed) {
    return { ok: false, reason: 'Remote workspace path is empty' }
  }
  if (CONTROL_CHAR_RE.test(trimmed)) {
    return { ok: false, reason: 'Remote workspace path contains invalid control characters' }
  }
  if (WINDOWS_DEVICE_OR_UNC_RE.test(trimmed)) {
    return { ok: false, reason: 'UNC or Windows device paths are not supported as remote workspaces' }
  }

  const effectivePlatform: CrTargetHostPlatform =
    hostPlatform !== 'unknown'
      ? hostPlatform
      : WINDOWS_DRIVE_RE.test(trimmed)
        ? 'win32'
        : 'linux'

  if (effectivePlatform === 'win32') {
    if (!WINDOWS_DRIVE_RE.test(trimmed)) {
      return { ok: false, reason: 'Windows remote workspace path must include a drive letter (e.g. D:/project)' }
    }
    const rawSegments = trimmed.split(/[\\/]+/)
    if (rawSegments.some(seg => seg === '..')) {
      return { ok: false, reason: 'Remote workspace path must not contain ".." traversal segments' }
    }
    const normalizedWin = path.win32.normalize(trimmed)
    const stripped = normalizedWin.replace(/[\\/]+$/, '')
    if (!stripped || WINDOWS_DRIVE_ROOT_RE.test(stripped) || WINDOWS_DRIVE_ROOT_RE.test(normalizedWin)) {
      return { ok: false, reason: 'Select a specific project directory rather than a Windows drive root' }
    }
    // Preserve clean forward-slash display form for cross-OS readability while using win32 lowercase canonical key.
    const driveLetter = stripped[0].toUpperCase()
    const rest = stripped.slice(2).replace(/\\/g, '/')
    const displayNormalized = `${driveLetter}:${rest.startsWith('/') ? rest : '/' + rest}`
    return {
      ok: true,
      normalized: displayNormalized,
      canonicalKey: stripped.toLowerCase(),
      hostPlatform: 'win32'
    }
  }

  if (!trimmed.startsWith('/')) {
    return { ok: false, reason: 'POSIX remote workspace path must be absolute (starting with "/")' }
  }
  if (trimmed.includes('\\')) {
    return { ok: false, reason: 'POSIX remote workspace path must not contain backslashes' }
  }
  const rawSegments = trimmed.split('/')
  if (rawSegments.some(seg => seg === '..')) {
    return { ok: false, reason: 'Remote workspace path must not contain ".." traversal segments' }
  }
  const normalizedPosix = path.posix.normalize(trimmed)
  const stripped = normalizedPosix.replace(/\/+$/, '')
  if (!stripped || stripped === '/') {
    return { ok: false, reason: 'Select a specific project directory rather than "/"' }
  }
  return {
    ok: true,
    normalized: stripped,
    canonicalKey: stripped,
    hostPlatform: effectivePlatform
  }
}

export type ValidateRemoteRelativePathResult =
  | { ok: true; relPath: string }
  | { ok: false; errorCode: 'empty-path' | 'sensitive-path' | 'unreadable'; error: string }

/**
 * Pure lexical validator for remote repo-relative paths (used by remote `editor.open`
 * and user-entered remote design document paths). Performs ZERO local filesystem calls.
 */
export function validateRemoteRelativePath(rawInput: unknown): ValidateRemoteRelativePathResult {
  if (typeof rawInput !== 'string') {
    return { ok: false, errorCode: 'empty-path', error: 'Relative file path is required.' }
  }
  const cleaned = rawInput
    .trim()
    .replace(/^["'`]+|["'`]+$/g, '')
    .trim()
  if (!cleaned) {
    return { ok: false, errorCode: 'empty-path', error: 'Relative file path is empty.' }
  }
  if (CONTROL_CHAR_RE.test(cleaned)) {
    return { ok: false, errorCode: 'unreadable', error: 'File path contains invalid control characters.' }
  }
  if (cleaned.startsWith('/') || cleaned.startsWith('\\') || cleaned.startsWith('~') || /^[a-zA-Z]:/.test(cleaned)) {
    return { ok: false, errorCode: 'unreadable', error: 'Remote path must be workspace-relative (not absolute).' }
  }
  const normalizedSlash = cleaned.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
  if (!normalizedSlash) {
    return { ok: false, errorCode: 'empty-path', error: 'Relative file path is empty.' }
  }
  const segments = normalizedSlash.split('/').filter(Boolean)
  if (segments.length === 0 || segments.some(seg => seg === '.' || seg === '..')) {
    return { ok: false, errorCode: 'unreadable', error: 'Remote path must not contain "." or ".." traversal segments.' }
  }
  if (segments.some(seg => REMOTE_SENSITIVE_DIR_SEGMENTS.has(seg.toLowerCase()))) {
    return { ok: false, errorCode: 'sensitive-path', error: 'Access to sensitive or protected directories is blocked.' }
  }
  const baseName = segments[segments.length - 1]
  if (REMOTE_SENSITIVE_FILENAME_PATTERNS.some(re => re.test(baseName))) {
    return { ok: false, errorCode: 'sensitive-path', error: 'Access to sensitive or credential files is blocked.' }
  }
  const relPath = segments.join('/')
  if (relPath.length > 260) {
    return { ok: false, errorCode: 'unreadable', error: 'Relative file path is too long.' }
  }
  return { ok: true, relPath }
}

export function buildRemoteScopeToken(
  hostId: string,
  requestedScope: string,
  requestedMode: string
): string {
  return `remote:${hostId.trim()}:${requestedScope.trim()}:${requestedMode.trim()}`
}

export function buildPairedRemoteWorkspaceKey(
  hostId: string,
  rawPath: string,
  hostPlatform: CrTargetHostPlatform = 'unknown'
): string | null {
  if (!isPairedRemoteHostId(hostId)) return null
  const norm = normalizeRemoteWorkspacePath(rawPath, hostPlatform)
  if (!norm.ok) return null
  return `${hostId}::${norm.canonicalKey}`
}

export function isHostNamespacedWorkspaceKey(key: unknown): boolean {
  if (typeof key !== 'string') return false
  return key.startsWith(RUNTIME_HOST_PREFIX) || key.startsWith(SSH_HOST_PREFIX)
}

export function sameRemoteWorkspacePath(
  candidatePath: string | undefined,
  targetPath: string | undefined,
  hostPlatform: CrTargetHostPlatform = 'unknown'
): boolean {
  if (!candidatePath || !targetPath) return false
  const a = normalizeRemoteWorkspacePath(candidatePath, hostPlatform)
  const b = normalizeRemoteWorkspacePath(targetPath, hostPlatform)
  if (!a.ok || !b.ok) return false
  return a.canonicalKey === b.canonicalKey
}

export function remoteWorkspaceBaseName(
  rawPath: string,
  hostPlatform: CrTargetHostPlatform = 'unknown'
): string {
  const norm = normalizeRemoteWorkspacePath(rawPath, hostPlatform)
  const target = norm.ok ? norm.normalized : rawPath.trim()
  const parts = target.split(/[\\/]+/).filter(Boolean)
  return parts[parts.length - 1] || target || 'workspace'
}
