import { execFileSync, spawnSync, type ExecFileSyncOptionsWithStringEncoding } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { AgentId } from './protocol'

const WINDOWS_CMD_META_RE = /([()[\]%!^"`<>&|;, ])/g

/**
 * L-8: Escape a Windows command path for `cmd.exe /d /s /c` with `windowsVerbatimArguments: true`.
 * Rejects CR/LF/NUL control characters because cmd.exe treats newlines as command separators even when escaped.
 */
export function escapeWindowsCmdCommand(command: string): string {
  if (/[\r\n\0]/.test(command)) {
    throw Error('Invalid control character in Windows CLI command path')
  }
  return command.replace(WINDOWS_CMD_META_RE, '^$1')
}

/**
 * L-8: Escape an arbitrary CLI argument for Windows `.cmd`/`.bat` execution via `cmd.exe /d /s /c`
 * with `windowsVerbatimArguments: true`. Applies Windows CRT quoting first, then caret-escapes
 * every cmd.exe shell metacharacter including `%`, `!`, `^`, `"`, `&`, `|`, `<`, `>`, `(`, `)`.
 */
export function escapeWindowsCmdArg(arg: string): string {
  if (/[\r\n\0]/.test(arg)) {
    throw Error('Invalid control character in Windows CLI argument')
  }
  const crtQuoted = '"' + arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1') + '"'
  return crtQuoted.replace(WINDOWS_CMD_META_RE, '^$1')
}

/**
 * L-8: Build the single verbatim command string passed to `cmd.exe /d /s /c` for `.cmd`/`.bat` binaries.
 */
export function buildWindowsCmdCommandLine(bin: string, args: string[]): string {
  const parts = [escapeWindowsCmdCommand(bin), ...args.map(escapeWindowsCmdArg)]
  return '"' + parts.join(' ') + '"'
}

/**
 * Cross-platform synchronous child process execution helper that safely handles Windows
 * `.cmd`/`.bat` wrappers and always sets `windowsHide: true`.
 */
export function execCliSync(
  bin: string,
  args: string[],
  options: Omit<ExecFileSyncOptionsWithStringEncoding, 'encoding'> & { platform?: NodeJS.Platform } = {}
): string {
  const { platform = process.platform, ...execOpts } = options
  if (platform === 'win32' && /\.(?:cmd|bat)$/i.test(bin)) {
    const comspec = process.env.ComSpec?.trim() || 'cmd.exe'
    const cmdLine = buildWindowsCmdCommandLine(bin, args)
    const res = spawnSync(comspec, ['/d', '/s', '/c', cmdLine], {
      ...execOpts,
      encoding: 'utf8',
      windowsHide: true,
      windowsVerbatimArguments: true
    })
    if (res.error) throw res.error
    if (res.status !== 0) {
      const err = Object.assign(new Error(`Command failed (${res.status}): ${bin}`), {
        status: res.status,
        signal: res.signal,
        stdout: res.stdout ?? '',
        stderr: res.stderr ?? ''
      })
      throw err
    }
    return res.stdout ?? ''
  }
  return execFileSync(bin, args, {
    ...execOpts,
    encoding: 'utf8',
    windowsHide: true
  })
}

export type ResolveCliBinOptions = {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  existsSync?: (p: string) => boolean
  /** When true, only inspect explicit env override and PATH (skip well-known home fallback directories). */
  pathOnly?: boolean
}

const AGENT_CLI_SPEC: Record<AgentId, { envVar: string; names: string[] }> = {
  codex: { envVar: 'REVIEWDOCK_CODEX_BIN', names: ['codex'] },
  devin: { envVar: 'REVIEWDOCK_DEVIN_BIN', names: ['devin'] },
  claude: { envVar: 'REVIEWDOCK_CLAUDE_BIN', names: ['claude'] },
  antigravity: { envVar: 'REVIEWDOCK_ANTIGRAVITY_BIN', names: ['agy', 'antigravity'] },
  pi: { envVar: 'REVIEWDOCK_PI_BIN', names: ['pi'] },
  cursor: { envVar: 'REVIEWDOCK_CURSOR_BIN', names: ['cursor-agent', 'agent', 'cursor'] },
  opencode: { envVar: 'REVIEWDOCK_OPENCODE_BIN', names: ['opencode'] },
  'mimo-code': { envVar: 'REVIEWDOCK_MIMO_CODE_BIN', names: ['mimo-code', 'mimo'] }
}

function expandBinaryNamesForPlatform(baseNames: string[], platform: NodeJS.Platform): string[] {
  if (platform !== 'win32') return [...baseNames]
  const out: string[] = []
  for (const name of baseNames) {
    if (/\.(?:exe|cmd|bat)$/i.test(name)) {
      if (!out.includes(name)) out.push(name)
      continue
    }
    for (const candidate of [`${name}.exe`, `${name}.cmd`, `${name}.bat`, name]) {
      if (!out.includes(candidate)) out.push(candidate)
    }
  }
  return out
}

export function findBinInPath(
  names: string[],
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  existsSync: (p: string) => boolean
): string | null {
  const rawPath = platform === 'win32' ? (env.PATH || env.Path || '') : (env.PATH || '')
  const sep = platform === 'win32' ? ';' : ':'
  const pathMod = platform === 'win32' ? path.win32 : path.posix
  const dirs = rawPath
    .split(sep)
    .map(s => {
      const trimmed = s.trim()
      if (platform === 'win32' && trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
        return trimmed.slice(1, -1).trim()
      }
      return trimmed
    })
    .filter(Boolean)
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

function commonInstallDirs(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
  const home = env.USERPROFILE?.trim() || env.HOME?.trim() || os.homedir()
  if (platform === 'win32') {
    const appData = env.APPDATA?.trim() || (home ? path.win32.join(home, 'AppData', 'Roaming') : '')
    const localAppData = env.LOCALAPPDATA?.trim() || (home ? path.win32.join(home, 'AppData', 'Local') : '')
    return [
      ...(home ? [path.win32.join(home, '.local', 'bin')] : []),
      ...(appData ? [path.win32.join(appData, 'npm')] : []),
      ...(home ? [path.win32.join(home, 'scoop', 'shims')] : []),
      ...(localAppData ? [path.win32.join(localAppData, 'Microsoft', 'WinGet', 'Links')] : []),
      ...(home ? [path.win32.join(home, '.bun', 'bin'), path.win32.join(home, '.cargo', 'bin')] : [])
    ]
  }
  const posixHome = env.HOME?.trim() || os.homedir()
  return [
    ...(posixHome ? [path.posix.join(posixHome, '.local', 'bin')] : []),
    '/opt/homebrew/bin',
    '/usr/local/bin'
  ]
}

export function resolveAgentCliBin(
  agent: AgentId,
  options: ResolveCliBinOptions = {}
): string | null {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const existsSync = options.existsSync ?? fs.existsSync
  const spec = AGENT_CLI_SPEC[agent]
  if (!spec) return null

  const fromEnv = resolveExplicitOrNamedBin(env[spec.envVar], platform, env, existsSync)
  if (fromEnv !== undefined) return fromEnv

  const expandedNames = expandBinaryNamesForPlatform(spec.names, platform)
  const fromPath = findBinInPath(expandedNames, platform, env, existsSync)
  if (fromPath) return fromPath

  if (options.pathOnly) return null

  const pathMod = platform === 'win32' ? path.win32 : path.posix
  for (const dir of commonInstallDirs(platform, env)) {
    for (const name of expandedNames) {
      const candidate = pathMod.join(dir, name)
      if (existsSync(candidate)) return candidate
    }
  }
  return null
}

export function resolveDevinBin(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  existsSync: (p: string) => boolean = fs.existsSync
): string | null {
  return resolveAgentCliBin('devin', { platform, env, existsSync })
}

export function resolveCodexBin(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  existsSync: (p: string) => boolean = fs.existsSync
): string | null {
  return resolveAgentCliBin('codex', { platform, env, existsSync })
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
