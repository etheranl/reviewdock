import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { AgentId, CrStructuredFinding, FindingSeverity, LaunchSettings } from './protocol'

export type HeadlessRunMode = 'audit' | 'fix'

export type HeadlessCommandSpec = {
  agent: AgentId
  bin: string
  args: string[]
  stdinText?: string
  lastMessageFile?: string
}

export type HeadlessProgressUpdate = {
  activity?: string
  eventCount: number
  tokensUsed?: number
  threadId?: string
}

export type HeadlessSubprocessResult = {
  exitCode: number | null
  signal: NodeJS.Signals | null
  aborted: boolean
  timedOut: boolean
  finalText: string
  partialText: string
  stdoutTail: string
  stderrTail: string
  threadId?: string
  tokensUsed?: number
  eventCount: number
  authError?: string
  apiError?: string
  spawnError?: string
}

const AGENT_BINARIES: Record<AgentId, readonly string[]> = {
  codex: ['codex'],
  antigravity: ['agy'],
  claude: ['claude'],
  cursor: ['cursor-agent'],
  devin: ['devin'],
  opencode: ['opencode'],
  pi: ['pi'],
  'mimo-code': ['mimo']
}

const MAX_BUFFER_CHARS = 4 * 1024 * 1024
const MAX_INLINE_PROMPT_BYTES = 32 * 1024
const DEFAULT_HEADLESS_TIMEOUT_MS = 25 * 60 * 1000

function isExecutableFile(candidate: string): boolean {
  try {
    const st = fs.statSync(candidate)
    if (!st.isFile()) return false
    if (process.platform === 'win32') return true
    fs.accessSync(candidate, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

export function resolveHeadlessCliBin(agent: AgentId): string | null {
  const envKey = `CR_MODEL_SWITCHER_${agent.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_BIN`
  const override = process.env[envKey]?.trim()
  if (override) {
    if (override.toLowerCase() === 'none' || override.toLowerCase() === 'disabled') return null
    return isExecutableFile(override) ? override : override
  }

  const names = AGENT_BINARIES[agent]
  const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean)
  const home = os.homedir()
  const extraDirs = [
    path.join(home, '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    path.join(home, '.opencode', 'bin'),
    path.join(home, '.mimocode', 'bin'),
    path.join(home, '.antigravity', 'antigravity', 'bin'),
    path.join(home, '.bun', 'bin'),
    path.join(home, '.volta', 'bin'),
    path.join(home, '.npm-global', 'bin')
  ]
  const dirs = Array.from(new Set([...pathDirs, ...extraDirs]))
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : ['']

  for (const dir of dirs) {
    for (const name of names) {
      for (const ext of exts) {
        const full = path.join(dir, name + ext)
        if (isExecutableFile(full)) return full
      }
    }
  }
  return null
}

function sanitizeEffortToken(effort?: string): string | undefined {
  const clean = effort?.trim()
  if (!clean || !/^[a-zA-Z0-9_-]{1,24}$/.test(clean)) return undefined
  return clean
}

function buildInlineOrReferencePrompt(specPath: string, specMarkdown: string, mode: HeadlessRunMode): string {
  if (Buffer.byteLength(specMarkdown, 'utf8') <= MAX_INLINE_PROMPT_BYTES) {
    return specMarkdown
  }
  const kind = mode === 'fix' ? 'self-fix handoff spec' : 'code review spec'
  return `Read and execute the complete ${kind} file at ${specPath} and output the full structured Markdown report in your final response.`
}

export function buildHeadlessCommand(options: {
  agent: AgentId
  bin: string
  mode: HeadlessRunMode
  cwd: string
  specPath: string
  specMarkdown: string
  settings: LaunchSettings
  lastMessageFile?: string
}): HeadlessCommandSpec {
  const { agent, bin, mode, cwd, specPath, specMarkdown, settings, lastMessageFile } = options
  const model = settings.model && settings.model !== 'default' ? settings.model : undefined
  const effort = sanitizeEffortToken(settings.effort)
  const prompt = buildInlineOrReferencePrompt(specPath, specMarkdown, mode)

  if (agent === 'codex') {
    const args = [
      'exec',
      '-C', cwd,
      '-s', mode === 'fix' ? 'workspace-write' : 'read-only',
      '--skip-git-repo-check',
      '--ephemeral',
      '--json'
    ]
    if (lastMessageFile) args.push('-o', lastMessageFile)
    if (model) args.push('-m', model)
    if (effort) args.push('-c', `model_reasoning_effort="${effort}"`)
    args.push('-')
    return { agent, bin, args, stdinText: specMarkdown, ...(lastMessageFile ? { lastMessageFile } : {}) }
  }

  if (agent === 'antigravity') {
    const args: string[] = ['--disable-slash-commands']
    if (mode === 'fix') {
      const fixSettings = JSON.stringify({
        permissions: {
          deny: [
            'command(git commit)',
            'command(git push)',
            'command(git reset)',
            'command(git checkout)',
            'command(git switch)'
          ]
        }
      })
      args.push('--mode', 'auto', '--sandbox', '--settings', fixSettings)
    } else {
      const auditSettings = JSON.stringify({
        permissions: {
          allow: [
            'command(git status)',
            'command(git diff)',
            'command(git log)',
            'command(git show)',
            'command(git rev-parse)',
            'command(git merge-base)',
            'command(git branch)',
            'command(git ls-files)',
            'command(git grep)',
            'command(ls)',
            'command(wc)',
            'command(rg)',
            'command(grep)',
            'command(find)',
            'command(head)',
            'command(tail)'
          ],
          deny: ['write_file(*)']
        }
      })
      args.push('--settings', auditSettings)
    }
    args.push('--output-format', 'stream-json')
    if (model) args.push('--model', model)
    if (effort) args.push('--effort', effort)
    args.push('-p', prompt)
    return { agent, bin, args }
  }

  if (agent === 'claude') {
    const args = [
      '-p',
      '--permission-mode', mode === 'fix' ? 'acceptEdits' : 'plan',
      '--no-session-persistence',
      '--verbose',
      '--output-format', 'stream-json'
    ]
    if (mode === 'fix') {
      args.push(
        '--disallowedTools',
        'Bash(git commit *),Bash(git push *),Bash(git reset *),Bash(git checkout *),Bash(git switch *)'
      )
    } else {
      args.push(
        '--allowedTools',
        'Read,Glob,Grep,Bash(git status),Bash(git status *),Bash(git diff),Bash(git diff *),Bash(git log),Bash(git log *),Bash(git show *),Bash(git rev-parse *),Bash(git merge-base *),Bash(git branch *),Bash(git ls-files *)'
      )
    }
    if (model) args.push('--model', model)
    if (effort) args.push('--effort', effort)
    args.push('--', prompt)
    return { agent, bin, args }
  }

  if (agent === 'cursor') {
    const args = mode === 'fix' ? ['-f'] : ['--mode', 'plan']
    args.push('--output-format', 'stream-json', '--workspace', cwd)
    if (model) args.push('--model', model)
    args.push('-p', prompt)
    return { agent, bin, args }
  }

  if (agent === 'devin') {
    const args = ['-p', '--permission-mode', mode === 'fix' ? 'accept-edits' : 'auto']
    if (model) args.push('--model', model)
    args.push('--prompt-file', specPath)
    return { agent, bin, args }
  }

  if (agent === 'opencode') {
    const args = ['run', '--format', 'json']
    if (model) args.push('-m', model)
    args.push('--', prompt)
    return { agent, bin, args }
  }

  if (agent === 'pi') {
    const args = ['-p', '--no-session', '--mode', 'json']
    if (model) args.push('--model', model)
    if (effort) args.push('--thinking', effort)
    args.push('--', prompt)
    return { agent, bin, args }
  }

  // mimo-code
  const args = ['run', '--format', 'json']
  if (model) args.push('-m', model)
  args.push('--', prompt)
  return { agent, bin, args }
}

function summarizeActivity(raw: string, maxLen = 72): string {
  const clean = raw.replace(/\s+/g, ' ').trim()
  if (!clean) return ''
  return clean.length <= maxLen ? clean : clean.slice(0, maxLen - 1).trimEnd() + '…'
}

export function detectHeadlessAuthError(agent: AgentId, text: string): string | undefined {
  if (!text) return undefined
  if (!/not logged in|authentication[_ ]?failed|authentication required|please run \/login|run [`']?(?:agent|cursor-agent|devin|codex)\s+(?:auth\s+)?login|invalid api key|unauthorized/i.test(text)) {
    return undefined
  }
  if (agent === 'claude') return 'Claude CLI is not signed in — run `claude` and `/login` in your terminal'
  if (agent === 'cursor') return 'Cursor CLI is not signed in — run `cursor-agent login` or set CURSOR_API_KEY'
  if (agent === 'devin') return 'Devin CLI is not signed in — run `devin auth login` in your terminal'
  if (agent === 'codex') return 'Codex CLI is not signed in — run `codex login` in your terminal'
  if (agent === 'antigravity') return 'Antigravity CLI is not signed in — sign in via `agy` in your terminal'
  return `${agent} CLI requires authentication — sign in via your terminal`
}

export type StreamParserState = {
  threadId?: string
  activity?: string
  tokensUsed?: number
  eventCount: number
  finalText: string
  accumulatedText: string
  plainLines: string[]
  authError?: string
  apiError?: string
  sawJson: boolean
}

export function createHeadlessStreamParser(agent: AgentId) {
  const state: StreamParserState = {
    eventCount: 0,
    finalText: '',
    accumulatedText: '',
    plainLines: [],
    sawJson: false
  }
  let remainder = ''

  const recordUsage = (usage: unknown) => {
    if (!usage || typeof usage !== 'object') return
    const u = usage as Record<string, unknown>
    if (typeof u.total_tokens === 'number' && Number.isFinite(u.total_tokens) && u.total_tokens > 0) {
      state.tokensUsed = u.total_tokens
      return
    }
    const inp = typeof u.input_tokens === 'number' ? u.input_tokens : 0
    const out = typeof u.output_tokens === 'number' ? u.output_tokens : 0
    if (inp + out > 0) state.tokensUsed = inp + out
  }

  const processLine = (rawLine: string) => {
    const line = rawLine.trim()
    if (!line) return
    if (!line.startsWith('{')) {
      state.plainLines.push(rawLine)
      const auth = detectHeadlessAuthError(agent, line)
      if (auth && !state.authError) state.authError = auth
      return
    }
    let obj: Record<string, unknown>
    try {
      obj = JSON.parse(line) as Record<string, unknown>
    } catch {
      state.plainLines.push(rawLine)
      return
    }
    if (!obj || typeof obj !== 'object') return
    state.sawJson = true
    state.eventCount++

    // Thread / conversation / session IDs
    const tid = obj.thread_id || obj.conversation_id || obj.session_id ||
      (obj.step_update && typeof obj.step_update === 'object' ? (obj.step_update as Record<string, unknown>).conversation_id : undefined) ||
      (obj.result && typeof obj.result === 'object' ? (obj.result as Record<string, unknown>).conversation_id : undefined)
    if (typeof tid === 'string' && tid.trim() && !state.threadId) state.threadId = tid.trim()

    // 1. Codex JSONL events
    if (obj.type === 'turn.started') {
      state.activity = 'Analyzing diff…'
      return
    }
    if (obj.type === 'turn.completed') {
      recordUsage(obj.usage)
      state.activity = 'Finalizing report…'
      return
    }
    if ((obj.type === 'item.started' || obj.type === 'item.completed') && obj.item && typeof obj.item === 'object') {
      const item = obj.item as Record<string, unknown>
      if (item.type === 'agent_message' && typeof item.text === 'string' && item.text.trim()) {
        state.finalText = item.text
        state.accumulatedText = item.text
        state.activity = 'Writing report…'
      } else if (item.type === 'command_execution') {
        const cmd = typeof item.command === 'string' ? item.command : ''
        state.activity = summarizeActivity(cmd ? `Running ${cmd}` : 'Running command…')
      } else if (item.type === 'file_change') {
        state.activity = 'Applying edit…'
      } else if (item.type === 'reasoning') {
        state.activity = 'Reasoning…'
      } else if (item.type === 'mcp_tool_call') {
        const tool = typeof item.tool === 'string' ? item.tool : 'tool'
        state.activity = summarizeActivity(`Tool: ${tool}`)
      }
      return
    }

    // 2. Antigravity (agy) stream-json events
    if (obj.event === 'init') {
      state.activity = 'Initializing…'
      return
    }
    if (obj.event === 'step_update' && obj.step_update && typeof obj.step_update === 'object') {
      const su = obj.step_update as Record<string, unknown>
      const stType = typeof su.step_type === 'string' ? su.step_type : ''
      if (typeof su.text_delta === 'string' && su.text_delta) {
        state.accumulatedText += su.text_delta
        state.activity = 'Writing report…'
      } else if (stType && stType !== 'user_input') {
        const toolName = typeof su.tool_name === 'string' ? su.tool_name : ''
        const toolInfo = su.tool_info && typeof su.tool_info === 'object' ? (su.tool_info as Record<string, unknown>) : undefined
        const params = toolInfo?.parameters && typeof toolInfo.parameters === 'object' ? (toolInfo.parameters as Record<string, unknown>) : undefined
        const cmdLine = typeof params?.CommandLine === 'string' ? params.CommandLine : ''
        const fileTarget = typeof params?.AbsolutePath === 'string' ? path.basename(params.AbsolutePath) : typeof params?.Path === 'string' ? path.basename(params.Path) : ''
        const detail = cmdLine ? `Running ${cmdLine}` : fileTarget ? `${toolName || 'Reading'}: ${fileTarget}` : toolName ? `Tool: ${toolName}` : stType.replace(/_/g, ' ')
        state.activity = summarizeActivity(detail)
      }
      recordUsage(su.usage)
      return
    }
    if (obj.event === 'result' && obj.result && typeof obj.result === 'object') {
      const res = obj.result as Record<string, unknown>
      recordUsage(res.usage)
      if (typeof res.response === 'string' && res.response.trim()) {
        state.finalText = res.response
      }
      if (typeof res.status === 'string' && /error|fail/i.test(res.status)) {
        const msg = typeof res.error === 'string' ? res.error : typeof res.response === 'string' ? res.response : 'Agent run failed'
        const auth = detectHeadlessAuthError(agent, msg)
        if (auth) state.authError = auth
        else state.apiError = msg.slice(0, 400)
      }
      return
    }

    // 3. Claude / Cursor stream-json events
    if (obj.type === 'assistant' && obj.message && typeof obj.message === 'object') {
      const msg = obj.message as Record<string, unknown>
      if (typeof obj.error === 'string' && obj.error) {
        const auth = detectHeadlessAuthError(agent, obj.error)
        if (auth) state.authError = auth
      }
      const content = Array.isArray(msg.content) ? msg.content : []
      for (const block of content) {
        if (!block || typeof block !== 'object') continue
        const b = block as Record<string, unknown>
        if (b.type === 'text' && typeof b.text === 'string') {
          const auth = detectHeadlessAuthError(agent, b.text)
          if (auth) state.authError = auth
          else {
            state.accumulatedText += (state.accumulatedText ? '\n' : '') + b.text
            state.activity = 'Writing report…'
          }
        } else if (b.type === 'tool_use' && typeof b.name === 'string') {
          const inp = b.input && typeof b.input === 'object' ? (b.input as Record<string, unknown>) : {}
          const target = typeof inp.file_path === 'string' ? path.basename(inp.file_path) : typeof inp.path === 'string' ? path.basename(inp.path) : typeof inp.command === 'string' ? inp.command : ''
          state.activity = summarizeActivity(target ? `${b.name}: ${target}` : `Tool: ${b.name}`)
        }
      }
      recordUsage(msg.usage)
      return
    }
    if (obj.type === 'result') {
      recordUsage(obj.usage)
      const resText = typeof obj.result === 'string' ? obj.result : typeof obj.text === 'string' ? obj.text : ''
      if (obj.is_error === true) {
        const auth = detectHeadlessAuthError(agent, resText)
        if (auth) state.authError = auth
        else if (resText) state.apiError = resText.slice(0, 400)
      } else if (resText.trim()) {
        state.finalText = resText
      }
      return
    }

    // 4. Generic OpenCode / Pi / MiMo JSON events
    if (obj.part && typeof obj.part === 'object') {
      const part = obj.part as Record<string, unknown>
      if (part.type === 'text' && typeof part.text === 'string') {
        state.accumulatedText += part.text
        state.activity = 'Writing report…'
      } else if (part.type === 'tool' && typeof part.tool === 'string') {
        state.activity = summarizeActivity(`Tool: ${part.tool}`)
      }
      return
    }
    if (typeof obj.delta === 'string' && obj.delta) {
      state.accumulatedText += obj.delta
      state.activity = 'Writing report…'
    } else if (typeof obj.text === 'string' && obj.text.trim() && (obj.type === 'text' || obj.type === 'message' || obj.type === 'final')) {
      state.accumulatedText += (state.accumulatedText ? '\n' : '') + obj.text
      state.activity = 'Writing report…'
    } else if (typeof obj.error === 'string' && obj.error.trim()) {
      const auth = detectHeadlessAuthError(agent, obj.error)
      if (auth) state.authError = auth
      else state.apiError = obj.error.slice(0, 400)
    }
  }

  return {
    push(chunk: string) {
      remainder += chunk
      const parts = remainder.split(/\r?\n/)
      remainder = parts.pop() || ''
      for (const p of parts) processLine(p)
    },
    flush() {
      if (remainder.trim()) processLine(remainder)
      remainder = ''
    },
    getState(): StreamParserState {
      return state
    },
    resolveOutputText(): string {
      if (state.finalText.trim()) return state.finalText
      if (state.accumulatedText.trim()) return state.accumulatedText
      if (state.plainLines.length > 0) return state.plainLines.join('\n')
      return ''
    }
  }
}

export async function runHeadlessSubprocess(options: {
  command: HeadlessCommandSpec
  cwd: string
  signal?: AbortSignal
  timeoutMs?: number
  onProgress?: (update: HeadlessProgressUpdate) => void
}): Promise<HeadlessSubprocessResult> {
  const { command, cwd, signal, onProgress } = options
  const timeoutMs = options.timeoutMs ?? DEFAULT_HEADLESS_TIMEOUT_MS
  const parser = createHeadlessStreamParser(command.agent)

  return new Promise<HeadlessSubprocessResult>((resolve) => {
    let stdoutTail = ''
    let stderrTail = ''
    let settled = false
    let aborted = false
    let timedOut = false
    let lastEmitAt = 0
    let killEscalation: ReturnType<typeof setTimeout> | undefined

    const appendBounded = (prev: string, chunk: string) => {
      const next = prev + chunk
      return next.length > MAX_BUFFER_CHARS ? next.slice(next.length - MAX_BUFFER_CHARS) : next
    }

    let child: ReturnType<typeof spawn>
    try {
      child = spawn(command.bin, command.args, {
        cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
        env: { ...process.env }
      })
    } catch (err) {
      resolve({
        exitCode: null,
        signal: null,
        aborted: false,
        timedOut: false,
        finalText: '',
        partialText: '',
        stdoutTail: '',
        stderrTail: '',
        eventCount: 0,
        spawnError: String((err as Error)?.message || err)
      })
      return
    }

    const emitProgress = (force = false) => {
      if (!onProgress) return
      const now = Date.now()
      if (!force && now - lastEmitAt < 300) return
      lastEmitAt = now
      const st = parser.getState()
      onProgress({
        activity: st.activity,
        eventCount: st.eventCount,
        tokensUsed: st.tokensUsed,
        threadId: st.threadId
      })
    }

    const terminateChild = (reason: 'abort' | 'timeout') => {
      if (settled) return
      if (reason === 'abort') aborted = true
      else timedOut = true
      try { child.kill('SIGTERM') } catch { /* ignore */ }
      killEscalation = setTimeout(() => {
        if (!settled) {
          try { child.kill('SIGKILL') } catch { /* ignore */ }
        }
      }, 2000)
      if (typeof killEscalation.unref === 'function') killEscalation.unref()
    }

    const onAbort = () => terminateChild('abort')
    if (signal) {
      if (signal.aborted) {
        onAbort()
      } else {
        signal.addEventListener('abort', onAbort, { once: true })
      }
    }

    const timer = setTimeout(() => terminateChild('timeout'), timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()

    const cleanup = () => {
      clearTimeout(timer)
      if (killEscalation) clearTimeout(killEscalation)
      signal?.removeEventListener('abort', onAbort)
    }

    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      stdoutTail = appendBounded(stdoutTail, chunk)
      parser.push(chunk)
      emitProgress(false)
    })

    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      stderrTail = appendBounded(stderrTail, chunk)
    })

    if (command.stdinText !== undefined && child.stdin) {
      child.stdin.on('error', () => { /* ignore EPIPE if process exits early */ })
      child.stdin.end(command.stdinText, 'utf8')
    } else {
      child.stdin?.end()
    }

    const finish = (exitCode: number | null, exitSignal: NodeJS.Signals | null, spawnError?: string) => {
      if (settled) return
      settled = true
      cleanup()
      parser.flush()
      emitProgress(true)

      const st = parser.getState()
      let lastMsg = ''
      if (command.lastMessageFile) {
        try {
          if (fs.lstatSync(command.lastMessageFile, { throwIfNoEntry: false })?.isFile()) {
            lastMsg = fs.readFileSync(command.lastMessageFile, 'utf8')
          }
        } catch { /* ignore */ }
      }
      const parsedOut = parser.resolveOutputText()
      const finalText = (lastMsg.trim() ? lastMsg : parsedOut).trim()
      const partialText = (st.accumulatedText.trim() || parsedOut || lastMsg).trim()
      const authError = st.authError || detectHeadlessAuthError(command.agent, `${stderrTail}\n${finalText}`)
      resolve({
        exitCode,
        signal: exitSignal,
        aborted,
        timedOut,
        finalText,
        partialText,
        stdoutTail,
        stderrTail,
        threadId: st.threadId,
        tokensUsed: st.tokensUsed,
        eventCount: st.eventCount,
        ...(authError ? { authError } : {}),
        ...(st.apiError ? { apiError: st.apiError } : {}),
        ...(spawnError ? { spawnError } : {})
      })
    }

    child.on('error', (err) => finish(null, null, String(err.message || err)))
    child.on('close', (code, sig) => finish(code, sig))
  })
}

const SEVERITY_RANK: Record<FindingSeverity, number> = {
  high: 0,
  medium: 1,
  low: 2,
  info: 3
}

function normalizeFindingSeverity(raw: unknown): FindingSeverity | null {
  const s = String(raw || '').trim().toLowerCase()
  if (/^(p0|blocker|critical|high|高危|严重|嚴重)$/.test(s)) return 'high'
  if (/^(p1|major|medium|中危|中等)$/.test(s)) return 'medium'
  if (/^(p2|p3|minor|nit|low|低优|低優|低危|轻微|輕微)$/.test(s)) return 'low'
  if (/^(info|note|suggestion|提示|建议|建議)$/.test(s)) return 'info'
  return null
}

export function normalizeWorkspaceRelativePath(rawFile: unknown, workspacePath?: string): string | undefined {
  if (typeof rawFile !== 'string') return undefined
  let clean = rawFile.trim().replace(/^`+|`+$/g, '').replace(/^["']+|["']+$/g, '')
  if (!clean) return undefined
  clean = clean.replace(/:\d+(?::\d+)?$/, '')
  if (workspacePath) {
    const ws = workspacePath.replace(/\\/g, '/').replace(/\/+$/, '')
    const normalized = clean.replace(/\\/g, '/')
    if (normalized.startsWith(ws + '/')) {
      clean = normalized.slice(ws.length + 1)
    }
  }
  clean = clean.replace(/\\/g, '/').replace(/^\.\//, '')
  if (!clean || clean.startsWith('/') || /^[a-zA-Z]:/.test(clean) || clean.includes('\0') || clean.split('/').some(seg => seg === '..')) return undefined
  if (!/[./]/.test(clean)) return undefined
  return clean.slice(0, 260)
}

function tokenizeTitle(text: string): Set<string> {
  const tokens = text
    .toLowerCase()
    .replace(/[`'"()[\]{}:;,./\\|!?*+=-]+/g, ' ')
    .split(/\s+/)
    .filter(w => w.length >= 2 && !/^(the|and|for|with|that|this|from|into|when|not|are|was|were|have|has|can|should|issue|bug|fix|high|medium|low|info)$/.test(w))
  return new Set(tokens)
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0
  let intersection = 0
  for (const t of a) if (b.has(t)) intersection++
  const union = a.size + b.size - intersection
  return union === 0 ? 0 : intersection / union
}

function fingerprintFinding(severity: FindingSeverity, file: string | undefined, line: number | undefined, title: string): string {
  const bucket = line ? Math.floor(line / 6) : 0
  const stem = title.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ').trim().slice(0, 60)
  return createHash('sha256').update(`${file || ''}|${bucket}|${stem || severity}`).digest('hex').slice(0, 12)
}

export function extractStructuredFindings(
  markdown: string,
  agent: AgentId,
  workspacePath?: string
): CrStructuredFinding[] {
  const raw = String(markdown || '')
  if (!raw.trim()) return []
  const out: CrStructuredFinding[] = []

  // 1. Prefer deterministic fenced ```reviewdock-findings JSON block
  const jsonBlockRe = /```reviewdock-findings\s*\r?\n([\s\S]*?)```/i
  const blockMatch = raw.match(jsonBlockRe)
  if (blockMatch?.[1]) {
    try {
      const parsed = JSON.parse(blockMatch[1].trim())
      const arr = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.findings) ? parsed.findings : []
      for (const entry of arr) {
        if (!entry || typeof entry !== 'object') continue
        const rec = entry as Record<string, unknown>
        const severity = normalizeFindingSeverity(rec.severity)
        const title = typeof rec.title === 'string' ? rec.title.replace(/\s+/g, ' ').trim().slice(0, 180) : ''
        if (!severity || !title) continue
        const file = normalizeWorkspaceRelativePath(rec.file, workspacePath)
        const lineNum = typeof rec.line === 'number' && Number.isSafeInteger(rec.line) && rec.line >= 1
          ? rec.line
          : typeof rec.line === 'string' && /^\d+$/.test(rec.line.trim())
            ? Number(rec.line.trim())
            : undefined
        const detail = typeof rec.detail === 'string' && rec.detail.trim()
          ? rec.detail.replace(/\s+/g, ' ').trim().slice(0, 260)
          : undefined
        out.push({
          id: fingerprintFinding(severity, file, lineNum, title),
          severity,
          ...(file ? { file } : {}),
          ...(lineNum ? { line: lineNum } : {}),
          title,
          ...(detail ? { detail } : {}),
          sources: [agent],
          status: 'open'
        })
      }
      if (out.length > 0) return out
    } catch {
      // Fall through to Markdown heuristic extraction
    }
  }

  // 2. Fallback heuristic extraction from severity-tagged Markdown bullets & headings
  const lines = raw.replace(/^<!--\s*reviewdock-summary[\s\S]*?-->\s*/i, '').split(/\r?\n/)
  let activeSectionSeverity: FindingSeverity | null = null
  let inFence = false

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (trimmed.startsWith('```')) {
      inFence = !inFence
      continue
    }
    if (inFence || !trimmed) continue

    const headingMatch = trimmed.match(/^#{2,4}\s+(.+)$/)
    if (headingMatch) {
      const hText = headingMatch[1]
      if (/^(?:高危|high|critical|blocker|p0)\b/i.test(hText)) { activeSectionSeverity = 'high'; continue }
      if (/^(?:中危|medium|major|p1)\b/i.test(hText)) { activeSectionSeverity = 'medium'; continue }
      if (/^(?:低优|低優|低危|low|minor|nit|p2)\b/i.test(hText)) { activeSectionSeverity = 'low'; continue }
      if (/^(?:提示|建议|info|notes?)\b/i.test(hText)) { activeSectionSeverity = 'info'; continue }
      if (/^(?:摘要|概要|总结|summary|overview|verification|验证|已修复|applied fixes)/i.test(hText)) {
        activeSectionSeverity = null
        continue
      }
    }

    const isItem = /^(?:[-*+]\s+|\d+[.)]\s+|###\s+)/.test(trimmed)
    if (!isItem) continue

    let severity: FindingSeverity | null = null
    const tagMatch =
      trimmed.match(/[\[(【]\s*(high|medium|low|info|critical|blocker|major|minor|nit|p0|p1|p2|高危|中危|低危|低优|低優|严重|提示|建议)\s*[\])】]/i) ??
      trimmed.match(/^(?:[-*+]\s+|\d+[.)]\s+|#{2,4}\s+)\*\*(high|medium|low|info|critical|blocker|major|minor|nit|p0|p1|p2|高危|中危|低危|低优|低優|严重|提示|建议)\*\*/i)
    if (tagMatch) severity = normalizeFindingSeverity(tagMatch[1])
    else if (activeSectionSeverity) severity = activeSectionSeverity
    if (!severity) continue

    const pathMatch = trimmed.match(/`?([A-Za-z0-9_@.-]+(?:\/[A-Za-z0-9_@.-]+)+\.[A-Za-z0-9]{1,8})(?::(\d+))?`?/)
    const file = pathMatch ? normalizeWorkspaceRelativePath(pathMatch[1], workspacePath) : undefined
    const lineNum = pathMatch?.[2] ? Number(pathMatch[2]) : undefined

    const cleanedTitle = trimmed
      .replace(/^(?:[-*+]\s+|\d+[.)]\s+|#{2,4}\s+)/, '')
      .replace(/\*\*?[\[(【]\s*(?:high|medium|low|info|critical|blocker|major|minor|nit|p0|p1|p2|高危|中危|低危|低优|低優|严重|提示|建议)\s*[\])】]\*\*?\s*[:：-]?\s*/i, '')
      .replace(/^\*\*(?:high|medium|low|info|critical|blocker|major|minor|nit|p0|p1|p2|高危|中危|低危|低优|低優|严重|提示|建议)\*\*\s*[:：—–\-]?\s*/i, '')
      .replace(pathMatch ? pathMatch[0] : '', '')
      .replace(/^[:：—–\-\s]+/, '')
      .replace(/\*\*/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 180)
    if (cleanedTitle.length < 4) continue

    out.push({
      id: fingerprintFinding(severity, file, lineNum, cleanedTitle),
      severity,
      ...(file ? { file } : {}),
      ...(lineNum ? { line: lineNum } : {}),
      title: cleanedTitle,
      sources: [agent],
      status: 'open'
    })
    if (out.length >= 40) break
  }

  return out
}

export function deduplicateFindings(allFindings: CrStructuredFinding[]): CrStructuredFinding[] {
  const merged: Array<CrStructuredFinding & { _tokens: Set<string> }> = []

  for (const f of allFindings) {
    const tokens = tokenizeTitle(f.title)
    const match = merged.find((existing) => {
      if (existing.file && f.file && existing.file === f.file) {
        if (existing.line && f.line && Math.abs(existing.line - f.line) <= 6) return true
        if (jaccardSimilarity(existing._tokens, tokens) >= 0.45) return true
      }
      if (!existing.file || !f.file || existing.file === f.file) {
        if (jaccardSimilarity(existing._tokens, tokens) >= 0.72) return true
      }
      return false
    })

    if (match) {
      for (const src of f.sources) {
        if (!match.sources.includes(src)) match.sources.push(src)
      }
      if (SEVERITY_RANK[f.severity] < SEVERITY_RANK[match.severity]) {
        match.severity = f.severity
      }
      if (!match.file && f.file) match.file = f.file
      if (!match.line && f.line) match.line = f.line
      if (!match.detail && f.detail) match.detail = f.detail
      if (f.title.length > match.title.length && match.title.length < 24) {
        match.title = f.title
      }
    } else {
      merged.push({
        ...f,
        sources: [...f.sources],
        _tokens: tokens
      })
    }
  }

  merged.sort((a, b) =>
    SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
    b.sources.length - a.sources.length ||
    (a.file || '').localeCompare(b.file || '') ||
    (a.line || 0) - (b.line || 0) ||
    a.title.localeCompare(b.title)
  )

  return merged.map(({ _tokens: _, ...clean }) => clean)
}
