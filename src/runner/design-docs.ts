import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { promisify } from 'node:util'
import type {
  CrDesignDocCandidate,
  CrDesignDocRef,
  CrProposalSnapshot,
  CrValidateDesignDocErrorCode,
  CrValidateDesignDocResult
} from '../protocol'
import {
  atomicWriteFile,
  isSameRealPath,
  normalizePathForCompare,
  resolveRegularFileInsideDir
} from './paths'

const exec = promisify(execFile)

export const MAX_DESIGN_DOCS = 3
export const MAX_DESIGN_DOC_BYTES = 512 * 1024
export const MAX_DESIGN_CANDIDATES = 12
const MAX_SCAN_DEPTH = 4
const MAX_SCANNED_ENTRIES = 2000
const BINARY_PROBE_BYTES = 8 * 1024
const GIT_PROBE_TIMEOUT_MS = 2500

const SKIP_DIR_NAMES = new Set([
  '.git',
  'node_modules',
  'vendor',
  '.venv',
  'venv',
  'dist',
  'build',
  'out',
  'target',
  '.next',
  '.nuxt',
  '.cache',
  '.turbo',
  '.parcel-cache',
  'coverage',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.gradle',
  '.idea',
  '.vscode'
])

const DESIGN_DIR_ROOTS = [
  'docs',
  'design',
  'plans',
  'plan',
  'rfcs',
  'rfc',
  'adr',
  'specs',
  '.claude/plans'
] as const

const BOILERPLATE_BASENAMES = new Set([
  'changelog.md',
  'changelog.txt',
  'license',
  'license.md',
  'license.txt',
  'contributing.md',
  'code_of_conduct.md',
  'security.md',
  'authors.md',
  'notice',
  'notice.md'
])

const SENSITIVE_FILENAME_PATTERNS: RegExp[] = [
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

const DOC_EXTENSIONS = new Set(['.md', '.mdx', '.txt', '.rst'])

function sha256Hex(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex')
}

function countTextLines(content: string): number {
  if (!content) return 0
  let count = 1
  for (let i = 0; i < content.length; i++) {
    if (content.charCodeAt(i) === 10) count++
  }
  if (content.endsWith('\n')) count = Math.max(1, count - 1)
  return count
}

function isBoilerplateDocName(relPath: string): boolean {
  const base = path.basename(relPath).toLowerCase()
  if (BOILERPLATE_BASENAMES.has(base)) return true
  if (base.startsWith('license.') || base.startsWith('license-')) return true
  return false
}

function isReadmeFile(relPath: string): boolean {
  const base = path.basename(relPath).toLowerCase()
  return /^readme(?:\.[a-z0-9_-]+)?\.(?:md|mdx|txt|rst)$/i.test(base)
}

function hasDocExtension(fileName: string): boolean {
  const ext = path.extname(fileName).toLowerCase()
  return DOC_EXTENSIONS.has(ext)
}

function isSameOrInsidePath(target: string, root: string, platform: NodeJS.Platform = process.platform): boolean {
  const normTarget = normalizePathForCompare(target, platform)
  const normRoot = normalizePathForCompare(root, platform)
  if (!normTarget || !normRoot) return false
  if (normTarget === normRoot) return true
  const sep = platform === 'win32' ? '\\' : path.sep
  return normTarget.startsWith(normRoot + sep)
}

function resolveSensitivePaths(homeDir: string, platform: NodeJS.Platform): {
  blockedDirs: string[]
  blockedExactFiles: string[]
} {
  const realHome = (() => {
    try { return fs.realpathSync(homeDir) } catch { return homeDir }
  })()
  const homes = Array.from(new Set([homeDir, realHome].filter(Boolean)))
  const blockedDirs: string[] = []
  const blockedExactFiles: string[] = []

  for (const h of homes) {
    blockedDirs.push(
      path.join(h, '.ssh'),
      path.join(h, '.aws'),
      path.join(h, '.gnupg'),
      path.join(h, '.kube'),
      path.join(h, '.config', 'gh'),
      path.join(h, '.orca', 'bots'),
      path.join(h, '.codex')
    )
    blockedExactFiles.push(
      path.join(h, '.orca', 'cr-models.json')
    )
  }

  if (platform === 'win32') {
    const winDir = process.env.SystemRoot || 'C:\\Windows'
    const appData = process.env.APPDATA
    blockedDirs.push(
      path.join(winDir, 'System32'),
      path.join(winDir, 'SysWOW64')
    )
    if (appData) {
      blockedDirs.push(path.join(appData, 'Microsoft', 'Credentials'))
    }
  } else {
    blockedDirs.push('/etc', '/private/etc', '/proc', '/sys', '/var/db', '/private/var/db')
  }

  const expandReal = (list: string[]): string[] => {
    const out = new Set<string>()
    for (const p of list) {
      out.add(p)
      try { out.add(fs.realpathSync(p)) } catch { /* ignore */ }
    }
    return [...out]
  }

  return {
    blockedDirs: expandReal(blockedDirs),
    blockedExactFiles: expandReal(blockedExactFiles)
  }
}

export function isSensitiveDesignDocPath(
  resolvedPath: string,
  options?: { homeDir?: string; platform?: NodeJS.Platform }
): boolean {
  const platform = options?.platform ?? process.platform
  const homeDir = options?.homeDir ?? os.homedir()
  const { blockedDirs, blockedExactFiles } = resolveSensitivePaths(homeDir, platform)

  for (const dir of blockedDirs) {
    if (isSameOrInsidePath(resolvedPath, dir, platform)) return true
  }
  const normTarget = normalizePathForCompare(resolvedPath, platform)
  for (const file of blockedExactFiles) {
    if (normTarget === normalizePathForCompare(file, platform)) return true
  }

  // Block ~/.claude/settings* and ~/.claude/*credentials* while still allowing ~/.claude/plans/*.md
  const realHome = (() => {
    try { return fs.realpathSync(homeDir) } catch { return homeDir }
  })()
  for (const h of Array.from(new Set([homeDir, realHome].filter(Boolean)))) {
    const claudeDir = path.join(h, '.claude')
    if (isSameOrInsidePath(resolvedPath, claudeDir, platform)) {
      const base = path.basename(resolvedPath).toLowerCase()
      if (base.startsWith('settings') || base.includes('credential') || base.includes('oauth') || base.includes('auth')) {
        return true
      }
    }
  }

  const baseName = path.basename(resolvedPath)
  for (const re of SENSITIVE_FILENAME_PATTERNS) {
    if (re.test(baseName)) return true
  }
  return false
}

export function expandTildePath(rawInput: string, homeDir = os.homedir()): string {
  const trimmed = rawInput.trim()
  if (trimmed === '~') return homeDir
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(homeDir, trimmed.slice(2))
  }
  return trimmed
}

function failValidation(errorCode: CrValidateDesignDocErrorCode, error: string): CrValidateDesignDocResult {
  return { ok: false, errorCode, error }
}

/**
 * Strictly fail-closed design document path validator.
 * Supports workspace-relative paths, leading `~/`, and explicit absolute external paths
 * while rejecting directories, devices, symlinks to blocked locations, oversized or binary
 * files, and sensitive credential/config/Bot Home paths.
 */
export function validateDesignDocPath(
  workspacePath: string,
  rawInputPath: string,
  options?: { homeDir?: string; platform?: NodeJS.Platform }
): CrValidateDesignDocResult {
  if (typeof rawInputPath !== 'string') {
    return failValidation('empty-path', 'Design document path is required.')
  }
  const cleaned = rawInputPath
    .trim()
    .replace(/^["'`]+|["'`]+$/g, '')
    .trim()
  if (!cleaned || cleaned.includes('\0')) {
    return failValidation('empty-path', 'Design document path is empty or invalid.')
  }

  const platform = options?.platform ?? process.platform
  const homeDir = options?.homeDir ?? os.homedir()
  const expanded = expandTildePath(cleaned, homeDir)
  const candidateAbs = path.isAbsolute(expanded) || /^[a-zA-Z]:[\\/]/.test(expanded)
    ? path.resolve(expanded)
    : path.resolve(workspacePath, expanded)

  let realWs: string
  try {
    realWs = fs.realpathSync(workspacePath)
  } catch {
    realWs = path.resolve(workspacePath)
  }

  // Pre-check lexical path against sensitive denylist before even following symlinks.
  if (isSensitiveDesignDocPath(candidateAbs, { homeDir, platform })) {
    return failValidation('sensitive-path', 'Access to sensitive or protected system/config files is blocked.')
  }

  let lstat: fs.Stats | undefined
  try {
    lstat = fs.lstatSync(candidateAbs)
  } catch {
    return failValidation('not-found', `File not found: ${cleaned}`)
  }

  let resolvedPath: string
  let stat: fs.Stats
  try {
    resolvedPath = fs.realpathSync(candidateAbs)
    stat = fs.statSync(resolvedPath)
  } catch {
    return failValidation('not-found', `File not found: ${cleaned}`)
  }

  if (isSensitiveDesignDocPath(resolvedPath, { homeDir, platform })) {
    return failValidation('sensitive-path', 'Access to sensitive or protected system/config files is blocked.')
  }

  if (!stat.isFile()) {
    return failValidation('not-file', 'Target path must be a regular file, not a directory or special file.')
  }

  if (stat.size <= 0) {
    return failValidation('empty-file', 'Design document is empty (0 bytes).')
  }
  if (stat.size > MAX_DESIGN_DOC_BYTES) {
    return failValidation(
      'too-large',
      `Design document exceeds the ${Math.round(MAX_DESIGN_DOC_BYTES / 1024)} KiB limit (${Math.ceil(stat.size / 1024)} KiB).`
    )
  }

  let content: Buffer
  try {
    content = fs.readFileSync(resolvedPath)
  } catch {
    return failValidation('unreadable', `Unable to read file: ${cleaned}`)
  }

  const probeLen = Math.min(content.length, BINARY_PROBE_BYTES)
  for (let i = 0; i < probeLen; i++) {
    if (content[i] === 0) {
      return failValidation('binary-file', 'Binary files are not supported as design documents.')
    }
  }

  // Classify in-repo vs external:
  // If candidateAbs is a symlink inside workspace pointing outside workspace, treat as external (or rejected if sensitive).
  const insideViaRegular = !lstat.isSymbolicLink()
    ? resolveRegularFileInsideDir(realWs, candidateAbs)
    : null
  const insideResolved = isSameOrInsidePath(resolvedPath, realWs, platform) &&
    !isSameRealPath(resolvedPath, realWs, platform)
  const isExternal = !(insideViaRegular !== null || (!lstat.isSymbolicLink() && insideResolved))

  let relPath: string | undefined
  if (!isExternal) {
    const rel = path.relative(realWs, resolvedPath).replace(/\\/g, '/')
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      relPath = rel
    }
  }

  const text = content.toString('utf8')
  const lineCount = countTextLines(text)

  return {
    ok: true,
    doc: {
      inputPath: cleaned,
      resolvedPath,
      ...(relPath ? { relPath } : {}),
      name: path.basename(resolvedPath),
      isExternal,
      bytes: content.length,
      lineCount,
      mtimeMs: Math.floor(stat.mtimeMs)
    }
  }
}

function sanitizeSnapshotName(fileName: string): string {
  const ext = path.extname(fileName).toLowerCase()
  const safeExt = /^\.[a-z0-9]{1,8}$/.test(ext) ? ext : '.md'
  const stem = path.basename(fileName, ext)
    .normalize('NFC')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'design-doc'
  return `${stem}${safeExt}`
}

/**
 * Validate, deduplicate (by realpath), and atomically snapshot up to MAX_DESIGN_DOCS
 * design documents into `<reportDir>/design-inputs/`, writing `design-manifest.json`.
 */
export function snapshotDesignDocsIntoRun(
  workspacePath: string,
  reportDir: string,
  inputPaths: readonly string[] | undefined,
  options?: { homeDir?: string; platform?: NodeJS.Platform }
): CrDesignDocRef[] {
  if (!Array.isArray(inputPaths) || inputPaths.length === 0) return []
  const cleanedList = inputPaths
    .map(p => (typeof p === 'string' ? p.trim() : ''))
    .filter(Boolean)
  if (cleanedList.length === 0) return []

  const deduped: Array<{
    inputPath: string
    resolvedPath: string
    relPath?: string
    name: string
    isExternal: boolean
    bytes: number
    lineCount: number
    content: Buffer
  }> = []
  const seenReal = new Set<string>()
  const platform = options?.platform ?? process.platform

  for (const raw of cleanedList) {
    const res = validateDesignDocPath(workspacePath, raw, options)
    if (!res.ok) {
      throw Error(`Invalid design document (${raw}): ${res.error}`)
    }
    const key = normalizePathForCompare(res.doc.resolvedPath, platform)
    if (seenReal.has(key)) continue
    if (deduped.length >= MAX_DESIGN_DOCS) {
      throw Error(`At most ${MAX_DESIGN_DOCS} design documents may be attached to a single review.`)
    }
    seenReal.add(key)
    const content = fs.readFileSync(res.doc.resolvedPath)
    deduped.push({
      ...res.doc,
      content
    })
  }

  if (deduped.length === 0) return []

  const inputsDir = path.join(reportDir, 'design-inputs')
  fs.mkdirSync(inputsDir, { recursive: true, mode: 0o700 })

  const refs: CrDesignDocRef[] = deduped.map((entry, idx) => {
    const prefix = String(idx + 1).padStart(2, '0')
    const fileName = `${prefix}-${sanitizeSnapshotName(entry.name)}`
    const snapshotPath = path.join(inputsDir, fileName)
    atomicWriteFile(snapshotPath, entry.content.toString('utf8'))
    return {
      inputPath: entry.inputPath,
      resolvedPath: entry.resolvedPath,
      ...(entry.relPath ? { relPath: entry.relPath } : {}),
      name: entry.name,
      isExternal: entry.isExternal,
      snapshotPath,
      sha256: sha256Hex(entry.content),
      bytes: entry.content.length,
      lineCount: entry.lineCount
    }
  })

  const manifestPath = path.join(reportDir, 'design-manifest.json')
  atomicWriteFile(
    manifestPath,
    JSON.stringify(
      {
        schemaVersion: 1,
        createdAt: new Date().toISOString(),
        docs: refs.map(d => ({
          name: d.name,
          relPath: d.relPath,
          isExternal: d.isExternal,
          snapshotFile: path.relative(reportDir, d.snapshotPath).replace(/\\/g, '/'),
          sha256: d.sha256,
          bytes: d.bytes,
          lineCount: d.lineCount
        }))
      },
      null,
      2
    ) + '\n'
  )

  return refs
}

/**
 * On Round 2+ continuation, refresh snapshots for in-repo design docs so manual edits made
 * while paused are reflected in `round-<N>/design-inputs/`, while keeping external docs pinned
 * to their original immutable snapshots.
 */
export function refreshInRepoDesignDocSnapshots(
  workspacePath: string,
  roundDir: string,
  existingDocs: readonly CrDesignDocRef[] | undefined,
  options?: { homeDir?: string; platform?: NodeJS.Platform }
): CrDesignDocRef[] {
  if (!Array.isArray(existingDocs) || existingDocs.length === 0) return []
  const inputsDir = path.join(roundDir, 'design-inputs')
  fs.mkdirSync(inputsDir, { recursive: true, mode: 0o700 })

  const refreshed: CrDesignDocRef[] = []
  for (let idx = 0; idx < existingDocs.length; idx++) {
    const doc = existingDocs[idx]
    const prefix = String(idx + 1).padStart(2, '0')
    const fileName = `${prefix}-${sanitizeSnapshotName(doc.name)}`
    const nextSnapPath = path.join(inputsDir, fileName)

    if (!doc.isExternal && doc.relPath) {
      const check = validateDesignDocPath(workspacePath, doc.relPath, options)
      if (check.ok && !check.doc.isExternal) {
        try {
          const content = fs.readFileSync(check.doc.resolvedPath)
          atomicWriteFile(nextSnapPath, content.toString('utf8'))
          refreshed.push({
            ...doc,
            resolvedPath: check.doc.resolvedPath,
            snapshotPath: nextSnapPath,
            sha256: sha256Hex(content),
            bytes: content.length,
            lineCount: check.doc.lineCount
          })
          continue
        } catch {
          // Fall back to copying previous snapshot below
        }
      }
    }

    // External docs (or in-repo doc that was removed/unreadable): keep pinned to prior snapshot
    try {
      const prevSt = fs.lstatSync(doc.snapshotPath, { throwIfNoEntry: false })
      if (prevSt?.isFile()) {
        const content = fs.readFileSync(doc.snapshotPath)
        atomicWriteFile(nextSnapPath, content.toString('utf8'))
        refreshed.push({
          ...doc,
          snapshotPath: nextSnapPath
        })
        continue
      }
    } catch { /* ignore */ }
    refreshed.push({ ...doc })
  }

  return refreshed
}

function unquoteGitPorcelainPath(raw: string): string {
  const s = raw.trim()
  if (s.length < 2 || !s.startsWith('"') || !s.endsWith('"')) return s
  const inner = s.slice(1, -1)
  const bytes: number[] = []
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]
    if (ch !== '\\') {
      bytes.push(...Buffer.from(ch, 'utf8'))
      continue
    }
    if (i + 1 >= inner.length) {
      bytes.push(0x5c)
      break
    }
    const oct = inner.slice(i + 1, i + 4).match(/^[0-7]{1,3}/)
    if (oct) {
      bytes.push(parseInt(oct[0], 8) & 0xff)
      i += oct[0].length
      continue
    }
    const next = inner[++i]
    const escMap: Record<string, number> = {
      a: 0x07, b: 0x08, t: 0x09, n: 0x0a, v: 0x0b, f: 0x0c, r: 0x0d, '"': 0x22, '\\': 0x5c
    }
    if (escMap[next] !== undefined) bytes.push(escMap[next])
    else bytes.push(...Buffer.from(next, 'utf8'))
  }
  return Buffer.from(bytes).toString('utf8')
}

async function probeGitDocLists(workspacePath: string): Promise<{
  dirtyPaths: Set<string>
  branchDiffPaths: Set<string>
}> {
  const dirtyPaths = new Set<string>()
  const branchDiffPaths = new Set<string>()
  const runGit = async (...args: string[]): Promise<string> => {
    const { stdout } = await exec('git', ['--no-optional-locks', '-C', workspacePath, ...args], {
      timeout: GIT_PROBE_TIMEOUT_MS,
      maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, LC_ALL: 'C' },
      windowsHide: true
    })
    return stdout
  }

  try {
    const statusOut = await runGit('status', '--porcelain=v1', '--untracked-files=all')
    for (const line of statusOut.split(/\r?\n/)) {
      if (line.length < 4) continue
      const xy = line.slice(0, 2)
      if (xy.includes('D')) continue
      let rel = line.slice(3).trim()
      if (rel.includes(' -> ')) rel = rel.split(' -> ').pop()!.trim()
      rel = unquoteGitPorcelainPath(rel).replace(/\\/g, '/')
      if (rel && hasDocExtension(rel) && !isBoilerplateDocName(rel)) {
        dirtyPaths.add(rel)
      }
    }
  } catch {
    return { dirtyPaths, branchDiffPaths }
  }

  try {
    const baseCandidates = ['origin/main', 'main', 'origin/master', 'master']
    let baseRef = ''
    for (const cand of baseCandidates) {
      try {
        await runGit('rev-parse', '--verify', `${cand}^{commit}`)
        baseRef = cand
        break
      } catch { /* try next */ }
    }
    if (baseRef) {
      const mergeBase = (await runGit('merge-base', 'HEAD', baseRef)).trim()
      if (mergeBase) {
        const diffOut = await runGit('diff', '--name-only', '--diff-filter=ACMR', `${mergeBase}..HEAD`)
        for (const raw of diffOut.split(/\r?\n/)) {
          const rel = raw.trim().replace(/\\/g, '/')
          if (rel && hasDocExtension(rel) && !isBoilerplateDocName(rel)) {
            branchDiffPaths.add(rel)
          }
        }
      }
    }
  } catch { /* ignore */ }

  return { dirtyPaths, branchDiffPaths }
}

/**
 * Bounded, fast workspace design document discovery.
 * Ranks up to `maxCandidates` (default 12) across 4 tiers:
 * 1. git-dirty modified/untracked docs
 * 2. branch-diff docs vs base branch
 * 3. design-dir docs (`docs/`, `design/`, `plans/`, `plan/`, `rfcs/`, `rfc/`, `adr/`, `specs/`, `.claude/plans/`)
 * 4. root-md workspace root docs (`README.md` ranked lowest)
 */
export async function listWorkspaceDesignDocCandidates(
  workspacePath: string,
  options?: { maxCandidates?: number; homeDir?: string; platform?: NodeJS.Platform }
): Promise<CrDesignDocCandidate[]> {
  const maxCandidates = Math.max(1, Math.min(30, options?.maxCandidates ?? MAX_DESIGN_CANDIDATES))
  let realWs: string
  try {
    realWs = fs.realpathSync(workspacePath)
  } catch {
    return []
  }

  const { dirtyPaths, branchDiffPaths } = await probeGitDocLists(realWs)
  const byRel = new Map<string, CrDesignDocCandidate>()
  let scannedEntries = 0

  const tryRegister = (relPath: string, source: CrDesignDocCandidate['source'], dirty = false) => {
    const normRel = relPath.replace(/\\/g, '/').replace(/^\.\//, '')
    if (!normRel || normRel.startsWith('..') || path.isAbsolute(normRel)) return
    if (!hasDocExtension(normRel) || isBoilerplateDocName(normRel)) return
    const existing = byRel.get(normRel)
    const tierOrder: Record<CrDesignDocCandidate['source'], number> = {
      'git-dirty': 0,
      'branch-diff': 1,
      'design-dir': 2,
      'root-md': 3
    }
    if (existing && tierOrder[existing.source] <= tierOrder[source]) {
      if (dirty) existing.dirty = true
      return
    }
    const fullPath = path.join(realWs, normRel)
    const info = resolveRegularFileInsideDir(realWs, fullPath)
    if (!info || info.size <= 0 || info.size > MAX_DESIGN_DOC_BYTES) return
    if (isSensitiveDesignDocPath(info.path, options)) return
    byRel.set(normRel, {
      relPath: normRel,
      mtimeMs: info.mtimeMs,
      size: info.size,
      ...(dirty ? { dirty: true } : {}),
      source
    })
  }

  for (const rel of dirtyPaths) {
    tryRegister(rel, 'git-dirty', true)
  }
  for (const rel of branchDiffPaths) {
    tryRegister(rel, 'branch-diff', dirtyPaths.has(rel))
  }

  const walkDesignDir = (relDir: string, depth: number) => {
    if (depth > MAX_SCAN_DEPTH || scannedEntries >= MAX_SCANNED_ENTRIES) return
    const absDir = path.join(realWs, relDir)
    let dirStat: fs.Stats | undefined
    try {
      dirStat = fs.lstatSync(absDir)
    } catch {
      return
    }
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) return
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true })
    } catch {
      return
    }
    for (const ent of entries) {
      if (scannedEntries >= MAX_SCANNED_ENTRIES) break
      scannedEntries++
      if (ent.isSymbolicLink()) continue
      const childRel = relDir ? `${relDir}/${ent.name}` : ent.name
      if (ent.isDirectory()) {
        if (SKIP_DIR_NAMES.has(ent.name)) continue
        walkDesignDir(childRel, depth + 1)
      } else if (ent.isFile()) {
        if (hasDocExtension(ent.name)) {
          tryRegister(childRel, 'design-dir', dirtyPaths.has(childRel))
        }
      }
    }
  }

  for (const rootDirName of DESIGN_DIR_ROOTS) {
    walkDesignDir(rootDirName, 1)
  }

  // Scan workspace root for top-level .md/.mdx/.txt files
  try {
    const rootEntries = fs.readdirSync(realWs, { withFileTypes: true })
    for (const ent of rootEntries) {
      if (scannedEntries >= MAX_SCANNED_ENTRIES) break
      scannedEntries++
      if (ent.isSymbolicLink() || !ent.isFile()) continue
      if (hasDocExtension(ent.name)) {
        tryRegister(ent.name, 'root-md', dirtyPaths.has(ent.name))
      }
    }
  } catch { /* ignore */ }

  const tierRank: Record<CrDesignDocCandidate['source'], number> = {
    'git-dirty': 0,
    'branch-diff': 1,
    'design-dir': 2,
    'root-md': 3
  }

  return [...byRel.values()]
    .sort((a, b) => {
      const aReadme = isReadmeFile(a.relPath) ? 1 : 0
      const bReadme = isReadmeFile(b.relPath) ? 1 : 0
      // Keep dirty/branch-diff docs above everything; demote README.md within root-md/design-dir tiers.
      if (tierRank[a.source] !== tierRank[b.source]) {
        return tierRank[a.source] - tierRank[b.source]
      }
      if (a.source !== 'git-dirty' && a.source !== 'branch-diff' && aReadme !== bReadme) {
        return aReadme - bReadme
      }
      if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs
      return a.relPath.localeCompare(b.relPath)
    })
    .slice(0, maxCandidates)
}

/**
 * Pure TypeScript unified diff generator (LCS-based with line-count bound fallback) so
 * proposal revision diffs work reliably without requiring git.
 */
export function buildUnifiedTextDiff(
  beforeText: string,
  afterText: string,
  fromLabel = 'a/proposal.md',
  toLabel = 'b/proposal.md'
): string {
  const normBefore = beforeText.replace(/\r\n/g, '\n')
  const normAfter = afterText.replace(/\r\n/g, '\n')
  if (normBefore === normAfter) return ''

  const a = normBefore.length === 0 ? [] : normBefore.split('\n')
  const b = normAfter.length === 0 ? [] : normAfter.split('\n')

  // Bound LCS DP table to keep diff generation O(1) memory/fast on very large documents.
  const MAX_LCS_CELLS = 600_000
  type EditOp = { kind: ' ' | '-' | '+'; line: string }
  const ops: EditOp[] = []

  // Trim common prefix & suffix first
  let prefix = 0
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++
  let suffix = 0
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++
  }

  for (let i = 0; i < prefix; i++) ops.push({ kind: ' ', line: a[i] })

  const midA = a.slice(prefix, a.length - suffix)
  const midB = b.slice(prefix, b.length - suffix)

  if (midA.length * midB.length <= MAX_LCS_CELLS) {
    const m = midA.length
    const n = midB.length
    const dp = new Uint32Array((m + 1) * (n + 1))
    const stride = n + 1
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        if (midA[i] === midB[j]) {
          dp[i * stride + j] = dp[(i + 1) * stride + (j + 1)] + 1
        } else {
          const down = dp[(i + 1) * stride + j]
          const right = dp[i * stride + (j + 1)]
          dp[i * stride + j] = down >= right ? down : right
        }
      }
    }
    let i = 0
    let j = 0
    while (i < m && j < n) {
      if (midA[i] === midB[j]) {
        ops.push({ kind: ' ', line: midA[i] })
        i++
        j++
      } else if (dp[(i + 1) * stride + j] >= dp[i * stride + (j + 1)]) {
        ops.push({ kind: '-', line: midA[i] })
        i++
      } else {
        ops.push({ kind: '+', line: midB[j] })
        j++
      }
    }
    while (i < m) ops.push({ kind: '-', line: midA[i++] })
    while (j < n) ops.push({ kind: '+', line: midB[j++] })
  } else {
    for (const line of midA) ops.push({ kind: '-', line })
    for (const line of midB) ops.push({ kind: '+', line })
  }

  for (let i = a.length - suffix; i < a.length; i++) ops.push({ kind: ' ', line: a[i] })

  // Group into unified hunks with 3 lines of context
  const CONTEXT = 3
  const changedIdx: number[] = []
  for (let idx = 0; idx < ops.length; idx++) {
    if (ops[idx].kind !== ' ') changedIdx.push(idx)
  }
  if (changedIdx.length === 0) return ''

  const ranges: Array<[number, number]> = []
  let start = Math.max(0, changedIdx[0] - CONTEXT)
  let end = Math.min(ops.length - 1, changedIdx[0] + CONTEXT)
  for (let k = 1; k < changedIdx.length; k++) {
    const nextStart = Math.max(0, changedIdx[k] - CONTEXT)
    const nextEnd = Math.min(ops.length - 1, changedIdx[k] + CONTEXT)
    if (nextStart <= end + 1) {
      end = Math.max(end, nextEnd)
    } else {
      ranges.push([start, end])
      start = nextStart
      end = nextEnd
    }
  }
  ranges.push([start, end])

  // Compute 1-based line numbers for each op index
  const lineA: number[] = []
  const lineB: number[] = []
  let curA = 1
  let curB = 1
  for (const op of ops) {
    lineA.push(curA)
    lineB.push(curB)
    if (op.kind !== '+') curA++
    if (op.kind !== '-') curB++
  }

  const out: string[] = [`--- ${fromLabel}`, `+++ ${toLabel}`]
  for (const [rStart, rEnd] of ranges) {
    let countA = 0
    let countB = 0
    const body: string[] = []
    for (let idx = rStart; idx <= rEnd; idx++) {
      const op = ops[idx]
      if (op.kind !== '+') countA++
      if (op.kind !== '-') countB++
      body.push(`${op.kind}${op.line}`)
    }
    const startA = countA === 0 ? Math.max(0, lineA[rStart] - 1) : lineA[rStart]
    const startB = countB === 0 ? Math.max(0, lineB[rStart] - 1) : lineB[rStart]
    out.push(`@@ -${startA},${countA} +${startB},${countB} @@`)
    out.push(...body)
  }

  return out.join('\n') + '\n'
}

/**
 * Snapshot initial proposal (`proposal-v0.md`) inside `<reportDir>` once, without overwriting.
 */
export function ensureInitialProposalSnapshot(
  reportDir: string,
  sourcePath: string,
  existingSnapshots: CrProposalSnapshot[] | undefined
): CrProposalSnapshot | null {
  const existingInit = (existingSnapshots ?? []).find(s => s.phase === 'initial' && s.round === 0)
  const v0Path = path.join(reportDir, 'proposal-v0.md')
  if (existingInit && fs.lstatSync(v0Path, { throwIfNoEntry: false })?.isFile()) {
    return null
  }
  const srcInfo = resolveRegularFileInsideDir(reportDir, sourcePath)
  if (!srcInfo || srcInfo.size <= 0) return null
  const content = fs.readFileSync(srcInfo.path, 'utf8')
  if (!fs.lstatSync(v0Path, { throwIfNoEntry: false })?.isFile()) {
    atomicWriteFile(v0Path, content)
  }
  const finalContent = fs.readFileSync(v0Path, 'utf8')
  return {
    round: 0,
    phase: 'initial',
    path: v0Path,
    sha256: sha256Hex(finalContent),
    updatedAt: new Date().toISOString()
  }
}

/**
 * Capture a versioned revised proposal snapshot (`proposal-v<round>.md`) and unified diff
 * (`proposal-r<round>.diff`) inside `<reportDir>` against the previous snapshot (or `proposal-v0.md`).
 */
export function captureProposalRevisionSnapshot(
  reportDir: string,
  artifactDir: string,
  round: number,
  existingSnapshots: CrProposalSnapshot[] | undefined
): CrProposalSnapshot | null {
  const revisedCand =
    resolveRegularFileInsideDir(reportDir, path.join(artifactDir, 'revised-proposal.md')) ??
    resolveRegularFileInsideDir(reportDir, path.join(reportDir, 'revised-proposal.md'))
  const briefCand =
    resolveRegularFileInsideDir(reportDir, path.join(artifactDir, 'proposal-brief.md')) ??
    resolveRegularFileInsideDir(reportDir, path.join(reportDir, 'proposal-brief.md'))
  const source = revisedCand ?? briefCand
  if (!source || source.size <= 0) return null

  const afterText = fs.readFileSync(source.path, 'utf8')
  const afterHash = sha256Hex(afterText)

  const list = Array.isArray(existingSnapshots) ? existingSnapshots : []
  const already = list.find(s => s.round === round && s.phase === 'revised' && s.sha256 === afterHash)
  if (already) return null

  // Find baseline text: latest snapshot before this round (or proposal-v0.md)
  const prior = [...list]
    .filter(s => s.round < round)
    .sort((a, b) => b.round - a.round)[0]
  let beforeText = ''
  let fromLabel = 'a/proposal-v0.md'
  if (prior) {
    const priorInfo = resolveRegularFileInsideDir(reportDir, prior.path)
    if (priorInfo) {
      beforeText = fs.readFileSync(priorInfo.path, 'utf8')
      fromLabel = `a/${path.basename(priorInfo.path)}`
    }
  } else {
    const v0Info = resolveRegularFileInsideDir(reportDir, path.join(reportDir, 'proposal-v0.md'))
    if (v0Info) {
      beforeText = fs.readFileSync(v0Info.path, 'utf8')
      fromLabel = 'a/proposal-v0.md'
    } else if (revisedCand && briefCand && revisedCand.path !== briefCand.path) {
      beforeText = fs.readFileSync(briefCand.path, 'utf8')
      fromLabel = 'a/proposal-brief.md'
    }
  }

  const snapFile = path.join(reportDir, `proposal-v${round}.md`)
  atomicWriteFile(snapFile, afterText)

  let diffPath: string | undefined
  if (beforeText && beforeText !== afterText) {
    const diffText = buildUnifiedTextDiff(beforeText, afterText, fromLabel, `b/proposal-v${round}.md`)
    if (diffText.trim()) {
      diffPath = path.join(reportDir, `proposal-r${round}.diff`)
      atomicWriteFile(diffPath, diffText)
    }
  }

  return {
    round,
    phase: 'revised',
    path: snapFile,
    ...(diffPath ? { diffPath } : {}),
    sha256: afterHash,
    updatedAt: new Date().toISOString()
  }
}

/**
 * Compute any modified git paths that fall outside the allowed in-repo design document whitelist.
 */
export function detectNonDesignModifiedFiles(
  touchedFiles: readonly string[] | undefined,
  designDocs: readonly CrDesignDocRef[] | undefined,
  repoPrefix = ''
): string[] {
  if (!Array.isArray(touchedFiles) || touchedFiles.length === 0) return []
  const allowed = new Set<string>()
  for (const doc of designDocs ?? []) {
    if (!doc.isExternal && doc.relPath) {
      const norm = doc.relPath.replace(/\\/g, '/').replace(/^\.\//, '')
      allowed.add(norm)
      if (repoPrefix) {
        allowed.add(`${repoPrefix.replace(/\/+$/, '')}/${norm}`)
      }
    }
  }
  const violations: string[] = []
  for (const raw of touchedFiles) {
    const norm = raw.replace(/\\/g, '/').replace(/^\.\//, '')
    const wsRel = repoPrefix && norm.startsWith(repoPrefix.replace(/\/+$/, '') + '/')
      ? norm.slice(repoPrefix.replace(/\/+$/, '').length + 1)
      : norm
    if (!allowed.has(norm) && !allowed.has(wsRel)) {
      violations.push(wsRel)
    }
  }
  return Array.from(new Set(violations))
}
