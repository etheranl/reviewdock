import { SAFE_SERVICE_TIER_RE } from './runner/spec'

export type ShellTokenSpan = {
  start: number
  end: number
  raw: string
  value: string
  quoted: boolean
}

const CODEX_BIN_RE = /^codex(?:\.(?:exe|cmd|bat|ps1))?$/i
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/
const SHELL_OP_SET = new Set([';', '&&', '||', '|'])
const CODEX_SUBCOMMANDS = new Set(['exec', 'e', 'review', 'resume', 'fork'])
const CODEX_VALUE_FLAGS = new Set([
  '-c',
  '--config',
  '-m',
  '--model',
  '-p',
  '--profile',
  '-s',
  '--sandbox',
  '-a',
  '--ask-for-approval',
  '-C',
  '--cd',
  '-i',
  '--image',
  '--add-dir',
  '--enable',
  '--disable',
  '--local-provider',
  '--remote',
  '--reasoning-effort',
  '--output-last-message',
  '--output-schema',
  '--color',
  '--log-dir'
])

/**
 * Tokenize a POSIX/PowerShell/cmd command string into character spans while
 * preserving exact offsets and unescaping Orca's POSIX `'\"\\\"'` and `'\''`
 * quote splices so flags can be inspected or rewritten without disturbing
 * unrelated quoting or prompt text.
 */
export function tokenizeShellCommandSpans(raw: string): ShellTokenSpan[] {
  const spans: ShellTokenSpan[] = []
  let i = 0
  const len = raw.length

  while (i < len) {
    while (i < len && (raw[i] === ' ' || raw[i] === '\t')) i++
    if (i >= len) break
    if (raw[i] === '\r' || raw[i] === '\n') {
      spans.push({ start: i, end: i + 1, raw: raw[i], value: raw[i], quoted: false })
      i++
      continue
    }
    if (raw[i] === ';') {
      spans.push({ start: i, end: i + 1, raw: ';', value: ';', quoted: false })
      i++
      continue
    }
    if ((raw[i] === '&' && raw[i + 1] === '&') || (raw[i] === '|' && raw[i + 1] === '|')) {
      const op = raw.slice(i, i + 2)
      spans.push({ start: i, end: i + 2, raw: op, value: op, quoted: false })
      i += 2
      continue
    }
    if (raw[i] === '|') {
      spans.push({ start: i, end: i + 1, raw: '|', value: '|', quoted: false })
      i++
      continue
    }
    if (raw[i] === '&' && (i + 1 >= len || /[\s'"]/.test(raw[i + 1]))) {
      spans.push({ start: i, end: i + 1, raw: '&', value: '&', quoted: false })
      i++
      continue
    }

    const start = i
    let value = ''
    let quoted = false
    while (i < len) {
      const ch = raw[i]
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') break
      if (ch === ';' || ch === '|') break
      if (ch === '&' && raw[i + 1] === '&') break

      if (ch === "'") {
        quoted = true
        i++
        while (i < len) {
          if (raw[i] === "'") {
            // PowerShell doubled single-quote escape inside single-quoted literal
            if (raw[i + 1] === "'" && i + 2 < len && raw[i + 2] !== ' ' && raw[i + 2] !== '\t' && raw[i + 2] !== '"' && raw[i + 2] !== '\\') {
              // Peek whether this is an adjacent POSIX empty-quote or PowerShell ''
              // Treat '' followed by non-whitespace/non-delimiter inside a string as literal '
              value += "'"
              i += 2
              continue
            }
            i++
            break
          }
          value += raw[i]
          i++
        }
        continue
      }

      if (ch === '"') {
        quoted = true
        i++
        while (i < len) {
          if (raw[i] === '\\' && i + 1 < len) {
            const next = raw[i + 1]
            if (next === '\\' || next === '"' || next === '$' || next === '`') {
              value += next
              i += 2
              continue
            }
          }
          if (raw[i] === '"') {
            i++
            break
          }
          value += raw[i]
          i++
        }
        continue
      }

      if (ch === '\\' && i + 1 < len) {
        const next = raw[i + 1]
        if (next === "'" || next === '"' || next === ' ') {
          value += next
          i += 2
          continue
        }
      }

      value += ch
      i++
    }
    spans.push({ start, end: i, raw: raw.slice(start, i), value, quoted })
  }

  return spans
}

function stripOuterQuotes(raw: string): string {
  const s = raw.trim()
  if (s.length >= 2 && ((s[0] === '"' && s[s.length - 1] === '"') || (s[0] === "'" && s[s.length - 1] === "'"))) {
    return s.slice(1, -1)
  }
  return s
}

function isCodexBinaryToken(value: string): boolean {
  const cleaned = value.trim()
  if (!cleaned) return false
  const parts = cleaned.split(/[\\/]/)
  const base = parts[parts.length - 1] ?? ''
  return CODEX_BIN_RE.test(base)
}

function findCodexExecutableIndex(spans: readonly ShellTokenSpan[]): number {
  let idx = 0
  while (idx < spans.length) {
    const tok = spans[idx]
    if (SHELL_OP_SET.has(tok.value) || tok.value === '\r' || tok.value === '\n') return -1
    if (tok.value === '&' && !tok.quoted) {
      idx++
      continue
    }
    if (!tok.quoted && ENV_ASSIGN_RE.test(tok.value)) {
      idx++
      continue
    }
    if (!tok.quoted && tok.value === 'env') {
      idx++
      while (idx < spans.length) {
        const sub = spans[idx]
        if (!sub.quoted && (ENV_ASSIGN_RE.test(sub.value) || sub.value === '-i' || sub.value === '-0')) {
          idx++
          continue
        }
        if (!sub.quoted && (sub.value === '-u' || sub.value === '-C' || sub.value === '-S')) {
          idx += 2
          continue
        }
        break
      }
      continue
    }
    return isCodexBinaryToken(tok.value) ? idx : -1
  }
  return -1
}

function parseCodexConfigPair(rawPair: string): { key: string; value: string } | null {
  const eqIdx = rawPair.indexOf('=')
  if (eqIdx <= 0) return null
  const key = rawPair.slice(0, eqIdx).trim()
  const value = stripOuterQuotes(rawPair.slice(eqIdx + 1))
  if (!key) return null
  return { key, value }
}

type ScannedCodexCli = {
  execIndex: number
  model?: string
  effort?: string
  serviceTierSpans: Array<{ start: number; end: number }>
}

function scanCodexCliOptions(spans: readonly ShellTokenSpan[]): ScannedCodexCli | null {
  const execIndex = findCodexExecutableIndex(spans)
  if (execIndex < 0) return null

  let model: string | undefined
  let effort: string | undefined
  const serviceTierSpans: Array<{ start: number; end: number }> = []
  let seenSubcommand = false

  let i = execIndex + 1
  while (i < spans.length) {
    const tok = spans[i]
    if (!tok.quoted && (SHELL_OP_SET.has(tok.value) || tok.value === '\r' || tok.value === '\n' || tok.value === '--')) {
      break
    }

    const v = tok.value
    if (v === '-c' || v === '--config') {
      const nextTok = spans[i + 1]
      if (!nextTok || (!nextTok.quoted && (SHELL_OP_SET.has(nextTok.value) || nextTok.value === '\r' || nextTok.value === '\n'))) {
        break
      }
      const pair = parseCodexConfigPair(nextTok.value)
      if (pair) {
        if (pair.key === 'service_tier') {
          serviceTierSpans.push({ start: tok.start, end: nextTok.end })
        } else if (pair.key === 'model' && pair.value) {
          model = pair.value
        } else if (pair.key === 'model_reasoning_effort' && pair.value) {
          effort = pair.value
        }
      }
      i += 2
      continue
    }

    if (v.startsWith('--config=') || v.startsWith('-c=')) {
      const pair = parseCodexConfigPair(v.slice(v.indexOf('=') + 1))
      if (pair) {
        if (pair.key === 'service_tier') {
          serviceTierSpans.push({ start: tok.start, end: tok.end })
        } else if (pair.key === 'model' && pair.value) {
          model = pair.value
        } else if (pair.key === 'model_reasoning_effort' && pair.value) {
          effort = pair.value
        }
      }
      i++
      continue
    }

    if (v === '-m' || v === '--model') {
      const nextTok = spans[i + 1]
      if (nextTok && (nextTok.quoted || !SHELL_OP_SET.has(nextTok.value))) {
        const val = nextTok.value.trim()
        if (val) model = val
        i += 2
        continue
      }
      break
    }

    if (v.startsWith('--model=') || v.startsWith('-m=')) {
      const val = stripOuterQuotes(v.slice(v.indexOf('=') + 1)).trim()
      if (val) model = val
      i++
      continue
    }

    if (v === '--reasoning-effort') {
      const nextTok = spans[i + 1]
      if (nextTok && (nextTok.quoted || !SHELL_OP_SET.has(nextTok.value))) {
        const val = nextTok.value.trim()
        if (val) effort = val
        i += 2
        continue
      }
      break
    }

    if (v.startsWith('--reasoning-effort=')) {
      const val = stripOuterQuotes(v.slice(v.indexOf('=') + 1)).trim()
      if (val) effort = val
      i++
      continue
    }

    if (CODEX_VALUE_FLAGS.has(v)) {
      i += 2
      continue
    }

    if (v.startsWith('-') && v.length > 1) {
      i++
      continue
    }

    if (!seenSubcommand && !tok.quoted && CODEX_SUBCOMMANDS.has(v.toLowerCase())) {
      seenSubcommand = true
      i++
      continue
    }

    // Positional prompt argument reached: stop option scanning so prompt text is never mistaken for flags.
    break
  }

  return { execIndex, model, effort, serviceTierSpans }
}

/**
 * Extract Codex `--model` / `-m` / `-c model=...` and `-c model_reasoning_effort=...`
 * from an `agent.launch.before` command string (or argv array) for slot disambiguation.
 */
export function extractCodexModelAndEffort(
  rawCommand: string | readonly string[],
  rawArgs?: readonly unknown[]
): { model?: string; effort?: string } {
  if (typeof rawCommand === 'string') {
    const spans = tokenizeShellCommandSpans(rawCommand)
    const scanned = scanCodexCliOptions(spans)
    if (scanned && (scanned.model || scanned.effort)) {
      return {
        ...(scanned.model ? { model: scanned.model } : {}),
        ...(scanned.effort ? { effort: scanned.effort } : {})
      }
    }
  }

  const tokens: string[] = []
  if (Array.isArray(rawCommand)) {
    for (const item of rawCommand) {
      if (typeof item === 'string') tokens.push(item)
    }
  }
  if (Array.isArray(rawArgs)) {
    for (const item of rawArgs) {
      if (typeof item === 'string') tokens.push(item)
    }
  }
  if (tokens.length === 0) return {}

  let model: string | undefined
  let effort: string | undefined
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]
    if (t === '--') break
    if ((t === '-m' || t === '--model') && i + 1 < tokens.length) {
      const val = tokens[i + 1].trim()
      if (val) model = val
      i++
    } else if (t.startsWith('--model=') || t.startsWith('-m=')) {
      const val = stripOuterQuotes(t.slice(t.indexOf('=') + 1)).trim()
      if (val) model = val
    } else if ((t === '-c' || t === '--config') && i + 1 < tokens.length) {
      const pair = parseCodexConfigPair(tokens[i + 1])
      if (pair?.key === 'model' && pair.value) model = pair.value
      else if (pair?.key === 'model_reasoning_effort' && pair.value) effort = pair.value
      i++
    } else if (t.startsWith('--config=') || t.startsWith('-c=')) {
      const pair = parseCodexConfigPair(t.slice(t.indexOf('=') + 1))
      if (pair?.key === 'model' && pair.value) model = pair.value
      else if (pair?.key === 'model_reasoning_effort' && pair.value) effort = pair.value
    } else if (t === '--reasoning-effort' && i + 1 < tokens.length) {
      const val = tokens[i + 1].trim()
      if (val) effort = val
      i++
    } else if (t.startsWith('--reasoning-effort=')) {
      const val = stripOuterQuotes(t.slice(t.indexOf('=') + 1)).trim()
      if (val) effort = val
    }
  }
  return {
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {})
  }
}

/**
 * Safely inject or replace `-c service_tier=<tier>` in a Codex Terminal launch command.
 * - Rejects unsafe or `'default'` tier values (strict `/^[a-zA-Z0-9_-]{1,64}$/` guard).
 * - Rejects non-Codex commands (fail-closed).
 * - Deduplicates/replaces any existing `-c service_tier=...` / `--config service_tier=...` options.
 * - Inserts `-c service_tier=<tier>` right after the `codex` binary (before flags, subcommands, `--`, and prompts)
 *   leaving all surrounding POSIX/PowerShell/cmd quoting byte-for-byte intact.
 */
export function injectCodexServiceTierIntoCommand(command: string, serviceTier: string): string | null {
  if (typeof command !== 'string' || !command.trim()) return null
  if (typeof serviceTier !== 'string') return null
  const tier = serviceTier.trim()
  if (!tier || tier.toLowerCase() === 'default' || !SAFE_SERVICE_TIER_RE.test(tier)) {
    return null
  }

  const spans = tokenizeShellCommandSpans(command)
  const scanned = scanCodexCliOptions(spans)
  if (!scanned) return null

  const flagFragment = `-c service_tier=${tier}`
  if (scanned.serviceTierSpans.length > 0) {
    // Apply edits from right to left so character offsets remain valid.
    let result = command
    for (let idx = scanned.serviceTierSpans.length - 1; idx >= 1; idx--) {
      const dup = scanned.serviceTierSpans[idx]
      let removeStart = dup.start
      let removeEnd = dup.end
      if (removeStart > 0 && (result[removeStart - 1] === ' ' || result[removeStart - 1] === '\t')) {
        removeStart--
      } else if (removeEnd < result.length && (result[removeEnd] === ' ' || result[removeEnd] === '\t')) {
        removeEnd++
      }
      result = result.slice(0, removeStart) + result.slice(removeEnd)
    }
    const first = scanned.serviceTierSpans[0]
    result = result.slice(0, first.start) + flagFragment + result.slice(first.end)
    return result
  }

  const insertPos = spans[scanned.execIndex].end
  return `${command.slice(0, insertPos)} ${flagFragment}${command.slice(insertPos)}`
}
