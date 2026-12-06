import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as zlib from 'node:zlib'
import type {
  CatalogModel,
  CatalogSourceKind,
  CatalogSpeedOption,
  CrCatalog,
  DevinEffortOption,
  DevinModelGroup,
  DevinVendorGroup,
  StandardAgentId,
  SupportedUiLocale
} from './protocol'

export const SUPPORTED_UI_LOCALES: readonly SupportedUiLocale[] = [
  'en',
  'zh',
  'zh-Hant',
  'ko',
  'ja',
  'es',
  'fr',
  'pt',
  'ru',
  'tr',
  'de'
]

const VENDOR_ORDER = [
  'Claude',
  'OpenAI',
  'Google',
  'Cognition',
  'DeepSeek',
  'Kimi',
  'GLM',
  'Grok',
  'Other'
] as const

const SPEED_SUFFIX_RE = /^(.+)-(fast|priority|lightning|ultrafast|ultraspeed|flex)$/i

const SPEED_ORDER = new Map<string, number>([
  ['fast', 1],
  ['ultrafast', 2],
  ['ultraspeed', 3],
  ['flex', 4]
])

export function speedSuffixToOption(suffix: string, modelId: string): CatalogSpeedOption {
  const s = suffix.toLowerCase()
  if (s === 'fast' || s === 'priority') {
    return { value: 'fast', label: 'Fast', kind: 'variant', modelId }
  }
  if (s === 'lightning' || s === 'ultrafast') {
    return { value: 'ultrafast', label: 'Ultrafast', kind: 'variant', modelId }
  }
  if (s === 'ultraspeed') {
    return { value: 'ultraspeed', label: 'UltraSpeed', kind: 'variant', modelId }
  }
  return { value: 'flex', label: 'Flex', kind: 'variant', modelId }
}

function sortSpeedOptions(options: CatalogSpeedOption[]): CatalogSpeedOption[] {
  const dedup = new Map<string, CatalogSpeedOption>()
  for (const opt of options) {
    if (!dedup.has(opt.value)) {
      dedup.set(opt.value, opt)
    }
  }
  return [...dedup.values()].sort(
    (a, b) => (SPEED_ORDER.get(a.value) ?? 50) - (SPEED_ORDER.get(b.value) ?? 50)
  )
}

export function classifyDevinVendor(familyName: string): string {
  const fn = familyName.toLowerCase()
  if (fn.includes('claude')) return 'Claude'
  if (fn.includes('gpt')) return 'OpenAI'
  if (fn.includes('gemini')) return 'Google'
  if (fn.includes('swe') || fn.includes('adaptive')) return 'Cognition'
  if (fn.includes('deepseek')) return 'DeepSeek'
  if (fn.includes('kimi')) return 'Kimi'
  if (fn.includes('glm')) return 'GLM'
  if (fn.includes('grok')) return 'Grok'
  return 'Other'
}

export function cleanEffortLabel(familyName: string, fullLabel: string): string {
  let s = fullLabel.trim()
  if (s.toLowerCase().startsWith(familyName.toLowerCase())) {
    s = s.slice(familyName.length).trim()
  }
  if (/^no\s+thinking$/i.test(s)) return 'None'
  s = s.replace(/\bThinking\b/g, '').replace(/\s+/g, ' ').trim()
  return s || 'Default'
}

let sqliteMissingForPath: string | null = null
let devinCliMissingForPath: string | null = null

export type DevinCliRunner = (timeoutMs: number) => string | null

export type DiscoverCatalogOptions = {
  devinCliRunner?: DevinCliRunner
  allowHostDevinCli?: boolean
}

function querySqliteJson(dbPath: string, sql: string, deadline: number): string | null {
  const envPath = process.env.PATH ?? ''
  if (sqliteMissingForPath === envPath) return null
  if (Date.now() >= deadline || !fs.existsSync(dbPath)) return null
  // L6: Cross-platform read-only SQLite URI (normalize Windows backslashes) + graceful fallback if sqlite3 CLI is absent.
  const normalizedPath = process.platform === 'win32'
    ? '/' + dbPath.replace(/\\/g, '/').replace(/^\/+/, '')
    : dbPath
  const runQuery = (uri: string): string => execFileSync('sqlite3', ['-cmd', '.timeout 1000', uri, sql], {
    encoding: 'utf8',
    timeout: Math.max(1, deadline - Date.now()),
    maxBuffer: 8 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore']
  })
  try {
    return runQuery(`file:${normalizedPath}?mode=ro`)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT') {
      sqliteMissingForPath = envPath
      return null
    }
    if (code === 'ETIMEDOUT' || Date.now() >= deadline) return null
    // Closed WAL-mode databases without a -shm sidecar fail under ?mode=ro with
    // SQLITE_CANTOPEN (14) because creating -shm requires write access. Retry once
    // with &immutable=1 for a read-only snapshot without creating -shm/-wal files.
    try {
      return runQuery(`file:${normalizedPath}?mode=ro&immutable=1`)
    } catch (fallbackErr) {
      if ((fallbackErr as NodeJS.ErrnoException)?.code === 'ENOENT') {
        sqliteMissingForPath = envPath
      }
      return null
    }
  }
}

type RawOrcaCatalogModel = {
  id?: string
  label?: string
  efforts?: Array<{ value?: string; label?: string }>
  supportsFastMode?: boolean
  serviceTiers?: Array<{ value?: string; label?: string; description?: string }>
}

const MAX_ZSTD_CATALOG_OUTPUT_BYTES = 64 * 1024 * 1024
const STRICT_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/
const ZSTD_STANDARD_MAGIC = 0xfd2fb528
const ZSTD_SKIPPABLE_MAGIC_MASK = 0xfffffff0
const ZSTD_SKIPPABLE_MAGIC_BASE = 0x184d2a50

/**
 * Scan RFC 8878 Zstd frame & block boundaries before decompression and return
 * `[start, end)` byte slices for every standard Zstd frame (skipping valid
 * Skippable frames `0x184D2A50..5F`).
 *
 * Node's `zlib.zstdDecompressSync` silently returns partial output on truncated
 * frames and only returns the first frame when multiple frames are concatenated;
 * scanning and decompressing frame-by-frame ensures both truncated payloads fail
 * closed and valid multi-frame streams decompress completely under a shared cap.
 */
function scanCompleteZstdStandardFrames(buf: Buffer): Array<[number, number]> | null {
  let offset = 0
  const frames: Array<[number, number]> = []
  while (offset < buf.length) {
    const frameStart = offset
    if (offset + 4 > buf.length) return null
    const magic = buf.readUInt32LE(offset)
    offset += 4
    if ((magic & ZSTD_SKIPPABLE_MAGIC_MASK) >>> 0 === ZSTD_SKIPPABLE_MAGIC_BASE) {
      if (offset + 4 > buf.length) return null
      const skipSize = buf.readUInt32LE(offset)
      offset += 4 + skipSize
      if (offset > buf.length) return null
      continue
    }
    if (magic !== ZSTD_STANDARD_MAGIC) return null
    if (offset >= buf.length) return null
    const fhd = buf[offset++]
    if (((fhd >> 3) & 1) !== 0) return null
    const fcsFlag = (fhd >> 6) & 3
    const singleSegment = (fhd >> 5) & 1
    const checksumFlag = (fhd >> 2) & 1
    const dictIdFlag = fhd & 3
    const windowDescSize = singleSegment ? 0 : 1
    const dictIdSize = dictIdFlag === 0 ? 0 : 1 << (dictIdFlag - 1)
    const fcsSize = fcsFlag === 0 ? (singleSegment ? 1 : 0) : 1 << fcsFlag
    offset += windowDescSize + dictIdSize + fcsSize
    if (offset > buf.length) return null

    let sawLastBlock = false
    while (!sawLastBlock) {
      if (offset + 3 > buf.length) return null
      const bh = buf[offset] | (buf[offset + 1] << 8) | (buf[offset + 2] << 16)
      offset += 3
      const lastBlock = bh & 1
      const blockType = (bh >> 1) & 3
      const blockSize = bh >>> 3
      if (blockType === 3) return null
      const payloadBytes = blockType === 1 ? 1 : blockSize
      offset += payloadBytes
      if (offset > buf.length) return null
      if (lastBlock === 1) sawLastBlock = true
    }
    if (checksumFlag === 1) {
      offset += 4
      if (offset > buf.length) return null
    }
    frames.push([frameStart, offset])
  }
  return frames.length > 0 && offset === buf.length ? frames : null
}

/**
 * Decode a single `rows.value` entry from Orca's `agent-model-catalog.db`.
 * - Plain JSON rows (no `z1:` prefix) are returned as-is.
 * - `z1:` rows are Base64-decoded and Zstd-decompressed frame-by-frame with a
 *   shared 64 MiB total output cap (supporting multi-frame and Skippable frames).
 * - Corrupt, truncated, invalid Base64, unsupported runtime, or oversized payloads fail closed with `null`.
 */
export function decodeOrcaCatalogRowValue(raw: string): string | null {
  if (typeof raw !== 'string') return null
  if (!raw.startsWith('z1:')) return raw
  const payload = raw.slice(3)
  if (!payload || payload.length % 4 !== 0 || !STRICT_BASE64_RE.test(payload)) {
    return null
  }
  const zstdDecompressSync = (zlib as typeof zlib & {
    zstdDecompressSync?: (input: Uint8Array, options?: { maxOutputLength?: number }) => Buffer
  }).zstdDecompressSync
  if (typeof zstdDecompressSync !== 'function') return null
  try {
    const compressed = Buffer.from(payload, 'base64')
    if (compressed.length === 0) return null
    const frameRanges = scanCompleteZstdStandardFrames(compressed)
    if (!frameRanges) return null
    let remainingBudget = MAX_ZSTD_CATALOG_OUTPUT_BYTES
    const chunks: Buffer[] = []
    for (const [start, end] of frameRanges) {
      if (remainingBudget <= 0) return null
      const chunk = zstdDecompressSync(compressed.subarray(start, end), { maxOutputLength: remainingBudget })
      if (chunk.length > remainingBudget) return null
      remainingBudget -= chunk.length
      if (chunk.length > 0) chunks.push(chunk)
    }
    if (chunks.length === 0) return null
    const decompressed = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks)
    return decompressed.toString('utf8')
  } catch {
    return null
  }
}

/**
 * Normalize discovered models for any standard agent:
 * - Pairs suffix speed variants (`-fast`, `-priority`, `-lightning`, `-ultraspeed`, `-flex`)
 *   onto their base model whenever the base model ID also exists in the list.
 * - Extracts native `serviceTiers` (e.g. Codex priority -> Fast) and `supportsFastMode` (e.g. Claude Opus).
 */
export function normalizeStandardAgentModels(
  agent: StandardAgentId,
  rawModels: readonly RawOrcaCatalogModel[]
): CatalogModel[] {
  const valid = rawModels.filter(
    (m): m is RawOrcaCatalogModel & { id: string } => m && typeof m.id === 'string' && m.id.trim().length > 0
  )
  const idSet = new Set(valid.map((m) => m.id.trim()))
  const variantsByBase = new Map<string, CatalogSpeedOption[]>()
  const pairedVariantIds = new Set<string>()

  for (const m of valid) {
    const id = m.id.trim()
    const match = id.match(SPEED_SUFFIX_RE)
    if (match && idSet.has(match[1])) {
      const baseId = match[1]
      const list = variantsByBase.get(baseId) ?? []
      list.push(speedSuffixToOption(match[2], id))
      variantsByBase.set(baseId, list)
      pairedVariantIds.add(id)
    }
  }

  const out: CatalogModel[] = []
  for (const m of valid) {
    const id = m.id.trim()
    if (pairedVariantIds.has(id)) continue

    const efforts = Array.isArray(m.efforts)
      ? m.efforts.map((e) => e?.value).filter((v): v is string => typeof v === 'string' && v.length > 0)
      : []
    const speeds: CatalogSpeedOption[] = [...(variantsByBase.get(id) ?? [])]

    if (Array.isArray(m.serviceTiers)) {
      for (const tier of m.serviceTiers) {
        const tierVal = typeof tier?.value === 'string' ? tier.value.trim() : ''
        if (!tierVal || tierVal.toLowerCase() === 'default') continue
        const label = typeof tier.label === 'string' && tier.label.trim() ? tier.label.trim() : tierVal
        const description =
          typeof tier.description === 'string' && tier.description.trim() ? tier.description.trim() : undefined
        const normalizedValue =
          tierVal.toLowerCase() === 'priority' || label.toLowerCase() === 'fast'
            ? 'fast'
            : tierVal.toLowerCase()
        speeds.push({
          value: normalizedValue,
          label,
          ...(description ? { description } : {}),
          kind: 'serviceTier',
          serviceTier: tierVal
        })
      }
    }

    if (m.supportsFastMode === true && !speeds.some((s) => s.value === 'fast')) {
      speeds.push({
        value: 'fast',
        label: 'Fast',
        kind: 'fastMode'
      })
    }

    const sortedSpeeds = sortSpeedOptions(speeds)
    out.push({
      id,
      label: typeof m.label === 'string' && m.label.trim() || id,
      efforts,
      ...(sortedSpeeds.length > 0 ? { speeds: sortedSpeeds } : {})
    })
  }
  return out
}

const CODEX_FAST_2X: CatalogSpeedOption[] = [
  { value: 'fast', label: 'Fast', description: '2x speed, increased usage', kind: 'serviceTier', serviceTier: 'priority' }
]
const CODEX_FAST_15X: CatalogSpeedOption[] = [
  { value: 'fast', label: 'Fast', description: '1.5x speed', kind: 'serviceTier', serviceTier: 'priority' }
]
const CLAUDE_FAST: CatalogSpeedOption[] = [{ value: 'fast', label: 'Fast', kind: 'fastMode' }]

function createFallbackAgents(): Record<StandardAgentId, CatalogModel[]> {
  return {
    codex: [
      { id: 'gpt-6.2-astra', label: 'GPT-6.2-Astra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], speeds: CODEX_FAST_2X },
      { id: 'gpt-6.2-sol', label: 'GPT-6.2-Sol', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], speeds: CODEX_FAST_2X },
      { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], speeds: CODEX_FAST_15X },
      { id: 'gpt-6.1-sol', label: 'GPT-6.1-Sol', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], speeds: CODEX_FAST_2X },
      { id: 'gpt-6-astra', label: 'GPT-6-Astra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], speeds: CODEX_FAST_2X },
      { id: 'gpt-6-sol', label: 'GPT-6-Sol', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], speeds: CODEX_FAST_15X }
    ],
    claude: [
      { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], speeds: CLAUDE_FAST },
      { id: 'claude-fable-5-1', label: 'Claude Fable 5.1', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
      { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
      { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5', efforts: [] },
      { id: 'opus', label: 'Opus', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], speeds: CLAUDE_FAST },
      { id: 'sonnet', label: 'Sonnet', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] }
    ],
    antigravity: [
      { id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'] },
      { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon', efforts: ['low', 'medium', 'high'] },
      { id: 'gemini-4-argon', label: 'Gemini 4 Argon', efforts: ['low', 'medium', 'high'] },
      { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen', efforts: ['low', 'medium', 'high', 'xhigh'] },
      { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', efforts: ['low', 'medium', 'high'] },
      { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', efforts: ['low', 'medium', 'high'] }
    ],
    pi: [
      { id: 'default', label: 'Config default', efforts: [] },
      { id: 'anthropic/claude-sonnet-4-5', label: 'anthropic/Claude Sonnet 4.5', efforts: ['low', 'medium', 'high', 'max'] },
      { id: 'openai/gpt-5.4', label: 'openai/GPT-5.4', efforts: ['low', 'medium', 'high', 'xhigh'] }
    ],
    'mimo-code': [
      {
        id: 'xiaomi/mimo-v2.6-pro',
        label: 'MiMo V2.6 Pro',
        efforts: [],
        speeds: [{ value: 'ultraspeed', label: 'UltraSpeed', kind: 'variant', modelId: 'xiaomi/mimo-v2.6-pro-ultraspeed' }]
      },
      { id: 'xiaomi/mimo-v2.6-flash', label: 'MiMo V2.6 Flash', efforts: [] }
    ],
    cursor: [
      { id: 'auto', label: 'Auto', efforts: [] },
      { id: 'composer-2.5', label: 'Composer 2.5', efforts: [] },
      { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', efforts: [] },
      { id: 'claude-fable-5-2', label: 'Claude Fable 5.2', efforts: [] },
      { id: 'gpt-6.2-astra', label: 'GPT-6.2-Astra', efforts: [] },
      { id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: [] }
    ],
    opencode: [
      { id: 'default', label: 'Config default', efforts: [] },
      {
        id: 'openai/gpt-5.5',
        label: 'openai/GPT-5.5',
        efforts: [],
        speeds: [
          { value: 'fast', label: 'Fast', kind: 'variant', modelId: 'openai/gpt-5.5-fast' },
          { value: 'flex', label: 'Flex', kind: 'variant', modelId: 'openai/gpt-5.5-flex' }
        ]
      }
    ]
  }
}

function makeDevinEffort(id: string, label: string, fastSuffix?: 'fast' | 'priority' | 'lightning'): DevinEffortOption {
  if (!fastSuffix) return { id, label }
  const variantId = `${id}-${fastSuffix}`
  const speedOpt = speedSuffixToOption(fastSuffix, variantId)
  return {
    id,
    label,
    fastId: variantId,
    speeds: [speedOpt]
  }
}

function createFallbackDevinVendors(): DevinVendorGroup[] {
  return [
    {
      vendor: 'Claude',
      models: [
        {
          family: 'Claude Fable 5.2',
          efforts: [
            makeDevinEffort('claude-fable-5-2-low', 'Low', 'fast'),
            makeDevinEffort('claude-fable-5-2-medium', 'Medium', 'fast'),
            makeDevinEffort('claude-fable-5-2-high', 'High', 'fast'),
            makeDevinEffort('claude-fable-5-2-xhigh', 'XHigh', 'fast'),
            makeDevinEffort('claude-fable-5-2-max', 'Max', 'fast')
          ]
        },
        {
          family: 'Claude Opus 5.5',
          efforts: [
            makeDevinEffort('claude-opus-5-5-low', 'Low', 'fast'),
            makeDevinEffort('claude-opus-5-5-medium', 'Medium', 'fast'),
            makeDevinEffort('claude-opus-5-5-high', 'High', 'fast'),
            makeDevinEffort('claude-opus-5-5-xhigh', 'XHigh', 'fast'),
            makeDevinEffort('claude-opus-5-5-max', 'Max', 'fast')
          ]
        },
        {
          family: 'Claude Sonnet 5.5',
          efforts: [
            makeDevinEffort('claude-sonnet-5-5-low', 'Low'),
            makeDevinEffort('claude-sonnet-5-5-medium', 'Medium'),
            makeDevinEffort('claude-sonnet-5-5-high', 'High'),
            makeDevinEffort('claude-sonnet-5-5-xhigh', 'XHigh'),
            makeDevinEffort('claude-sonnet-5-5-max', 'Max')
          ]
        }
      ]
    },
    {
      vendor: 'OpenAI',
      models: [
        {
          family: 'GPT-6.2 Astra',
          efforts: [
            makeDevinEffort('gpt-6-2-astra-low', 'Low', 'priority'),
            makeDevinEffort('gpt-6-2-astra-medium', 'Medium', 'priority'),
            makeDevinEffort('gpt-6-2-astra-high', 'High', 'priority'),
            makeDevinEffort('gpt-6-2-astra-xhigh', 'XHigh', 'priority'),
            makeDevinEffort('gpt-6-2-astra-max', 'Max', 'priority')
          ]
        }
      ]
    },
    {
      vendor: 'Google',
      models: [
        {
          family: 'Gemini 4 Neon',
          efforts: [
            makeDevinEffort('gemini-4-neon-low', 'Low'),
            makeDevinEffort('gemini-4-neon-medium', 'Medium'),
            makeDevinEffort('gemini-4-neon-high', 'High'),
            makeDevinEffort('gemini-4-neon-xhigh', 'XHigh')
          ]
        }
      ]
    },
    {
      vendor: 'Cognition',
      models: [
        {
          family: 'SWE-2.1',
          efforts: [
            makeDevinEffort('swe-2-1-low', 'Low', 'lightning'),
            makeDevinEffort('swe-2-1-medium', 'Medium', 'lightning'),
            makeDevinEffort('swe-2-1-high', 'High', 'lightning'),
            makeDevinEffort('swe-2-1-xhigh', 'XHigh', 'lightning'),
            makeDevinEffort('swe-2-1-max', 'Max', 'lightning')
          ]
        },
        {
          family: 'Adaptive',
          efforts: [makeDevinEffort('adaptive', 'Default')]
        }
      ]
    }
  ]
}

const EFFORT_LABEL_ORDER = new Map<string, number>([
  ['none', 0],
  ['default', 1],
  ['minimal', 2],
  ['low', 3],
  ['medium', 4],
  ['high', 5],
  ['xhigh', 6],
  ['max', 7],
  ['ultra', 8]
])

const DEVIN_EFFORT_SUFFIX_RE = /^(.+)-(none|minimal|low|medium|high|xhigh|max|ultra)$/i

function formatDevinEffortToken(token: string): string {
  const lower = token.trim().toLowerCase()
  if (lower === 'xhigh') return 'XHigh'
  if (lower === 'none') return 'None'
  if (lower === 'default') return 'Default'
  if (lower === 'minimal') return 'Minimal'
  if (lower === 'low') return 'Low'
  if (lower === 'medium') return 'Medium'
  if (lower === 'high') return 'High'
  if (lower === 'max') return 'Max'
  if (lower === 'ultra') return 'Ultra'
  return token.trim() || 'Default'
}

function stripTrailingEffortFromDevinLabel(rawLabel: string, effortToken: string): string {
  let trimmed = rawLabel.trim()
  if (!trimmed) return ''
  trimmed = trimmed.replace(/\s+(?:fast|priority|lightning|ultrafast|ultraspeed|flex)$/i, '').trim()
  const escaped = effortToken.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const patterns = [
    /\s+(?:no\s+thinking)$/i,
    new RegExp(`\\s+${escaped}(?:\\s+thinking)?$`, 'i')
  ]
  for (const re of patterns) {
    if (re.test(trimmed)) {
      const stripped = trimmed.replace(re, '').trim()
      if (stripped.length > 0) return stripped
    }
  }
  return trimmed
}

/**
 * Build `DevinVendorGroup[]` from an Orca `agent-model-catalog.db` `devin` row.
 * Filters out Fusion entries, groups models by vendor (`classifyDevinVendor`) and family,
 * expands explicit `efforts` arrays, and pairs speed suffixes (`-fast`/`-priority`/`-lightning` etc.).
 */
export function parseDevinOrcaCatalogModels(rawModels: readonly RawOrcaCatalogModel[]): DevinVendorGroup[] {
  if (!Array.isArray(rawModels) || rawModels.length === 0) return []

  type ExpandedDevinEntry = {
    id: string
    family: string
    effortLabel: string
    idx: number
    extraSpeeds: CatalogSpeedOption[]
  }

  const nonFusion = rawModels.filter((m): m is RawOrcaCatalogModel & { id: string } => {
    if (!m || typeof m !== 'object' || typeof m.id !== 'string' || !m.id.trim()) return false
    const id = m.id.trim()
    const label = typeof m.label === 'string' ? m.label.trim() : ''
    if (/fusion/i.test(id) || /fusion/i.test(label)) return false
    return true
  })
  if (nonFusion.length === 0) return []

  const expanded: ExpandedDevinEntry[] = []
  let seqIdx = 0

  for (const m of nonFusion) {
    const id = m.id.trim()
    const rawLabel = typeof m.label === 'string' && m.label.trim() ? m.label.trim() : id
    const explicitSpeeds: CatalogSpeedOption[] = []
    if (Array.isArray(m.serviceTiers)) {
      for (const tier of m.serviceTiers) {
        const tierVal = typeof tier?.value === 'string' ? tier.value.trim() : ''
        if (!tierVal || tierVal.toLowerCase() === 'default') continue
        const tLabel = typeof tier.label === 'string' && tier.label.trim() ? tier.label.trim() : tierVal
        const tDesc = typeof tier.description === 'string' && tier.description.trim() ? tier.description.trim() : undefined
        const normalizedVal =
          tierVal.toLowerCase() === 'priority' || tLabel.toLowerCase() === 'fast'
            ? 'fast'
            : tierVal.toLowerCase()
        explicitSpeeds.push({
          value: normalizedVal,
          label: tLabel,
          ...(tDesc ? { description: tDesc } : {}),
          kind: 'serviceTier',
          serviceTier: tierVal
        })
      }
    }
    if (m.supportsFastMode === true && !explicitSpeeds.some(s => s.value === 'fast')) {
      explicitSpeeds.push({ value: 'fast', label: 'Fast', kind: 'fastMode' })
    }

    const explicitEfforts = Array.isArray(m.efforts)
      ? m.efforts
          .filter((e): e is { value: string; label?: string } => Boolean(e && typeof e.value === 'string' && e.value.trim()))
          .map(e => ({
            value: e.value.trim().toLowerCase(),
            label: typeof e.label === 'string' && e.label.trim() ? e.label.trim() : formatDevinEffortToken(e.value)
          }))
      : []

    if (explicitEfforts.length > 0 && !SPEED_SUFFIX_RE.test(id)) {
      const idEffortMatch = id.match(DEVIN_EFFORT_SUFFIX_RE)
      const stem = idEffortMatch ? idEffortMatch[1] : id
      const family = idEffortMatch ? stripTrailingEffortFromDevinLabel(rawLabel, idEffortMatch[2]) : rawLabel
      for (const eff of explicitEfforts) {
        const concreteId = eff.value === 'default' ? stem : `${stem}-${eff.value}`
        expanded.push({
          id: concreteId,
          family: family || rawLabel,
          effortLabel: cleanEffortLabel(family || rawLabel, eff.label) || formatDevinEffortToken(eff.value),
          idx: seqIdx++,
          extraSpeeds: explicitSpeeds
        })
      }
      continue
    }

    const speedMatch = id.match(SPEED_SUFFIX_RE)
    const baseCandidateId = speedMatch ? speedMatch[1] : id
    const effMatch = baseCandidateId.match(DEVIN_EFFORT_SUFFIX_RE)
    if (effMatch) {
      const effortToken = effMatch[2]
      const family = stripTrailingEffortFromDevinLabel(rawLabel, effortToken) || rawLabel
      expanded.push({
        id,
        family,
        effortLabel: formatDevinEffortToken(effortToken),
        idx: seqIdx++,
        extraSpeeds: explicitSpeeds
      })
    } else {
      expanded.push({
        id,
        family: rawLabel,
        effortLabel: 'Default',
        idx: seqIdx++,
        extraSpeeds: explicitSpeeds
      })
    }
  }

  const allIds = new Set(expanded.map(e => e.id))
  const speedsByBaseId = new Map<string, CatalogSpeedOption[]>()
  const pairedFastIds = new Set<string>()

  for (const entry of expanded) {
    const sm = entry.id.match(SPEED_SUFFIX_RE)
    if (sm && allIds.has(sm[1])) {
      const list = speedsByBaseId.get(sm[1]) ?? []
      list.push(speedSuffixToOption(sm[2], entry.id))
      speedsByBaseId.set(sm[1], list)
      pairedFastIds.add(entry.id)
    }
  }

  const familyOrder: string[] = []
  const byFamily = new Map<string, Map<string, { option: DevinEffortOption; rank: number; idx: number }>>()

  for (const entry of expanded) {
    if (pairedFastIds.has(entry.id)) continue
    let familyMap = byFamily.get(entry.family)
    if (!familyMap) {
      familyMap = new Map()
      byFamily.set(entry.family, familyMap)
      familyOrder.push(entry.family)
    }
    const mergedSpeeds = sortSpeedOptions([
      ...(speedsByBaseId.get(entry.id) ?? []),
      ...entry.extraSpeeds
    ])
    const primaryFast = mergedSpeeds.find(s => s.value !== 'flex') ?? mergedSpeeds[0]
    const option: DevinEffortOption =
      mergedSpeeds.length > 0
        ? {
            id: entry.id,
            label: entry.effortLabel,
            ...(primaryFast?.modelId ? { fastId: primaryFast.modelId } : {}),
            speeds: mergedSpeeds
          }
        : { id: entry.id, label: entry.effortLabel }
    const rank = EFFORT_LABEL_ORDER.get(entry.effortLabel.toLowerCase()) ?? 100 + entry.idx
    const prev = familyMap.get(entry.id)
    if (!prev || ((option.speeds?.length ?? 0) > (prev.option.speeds?.length ?? 0))) {
      familyMap.set(entry.id, { option, rank, idx: prev?.idx ?? entry.idx })
    }
  }

  const byVendor = new Map<string, DevinModelGroup[]>()
  for (const v of VENDOR_ORDER) byVendor.set(v, [])

  for (const family of familyOrder) {
    const entries = Array.from(byFamily.get(family)?.values() ?? [])
    if (entries.length === 0) continue
    entries.sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.idx - b.idx))
    const vendor = classifyDevinVendor(family)
    byVendor.get(vendor)?.push({
      family,
      efforts: entries.map(e => e.option)
    })
  }

  const vendors: DevinVendorGroup[] = []
  for (const v of VENDOR_ORDER) {
    const models = byVendor.get(v) ?? []
    if (models.length > 0) {
      vendors.push({ vendor: v, models })
    }
  }
  return vendors
}

type OrcaCatalogLoadResult = {
  agents: Partial<Record<StandardAgentId, CatalogModel[]>>
  devinVendors?: DevinVendorGroup[]
}

function rawDevinModelsHaveMetadata(
  rawModels: readonly RawOrcaCatalogModel[],
  parsedDevin: readonly DevinVendorGroup[]
): boolean {
  for (const m of rawModels) {
    if (!m || typeof m.id !== 'string') continue
    const id = m.id.trim()
    const label = typeof m.label === 'string' ? m.label.trim() : ''
    if (!id || /fusion/i.test(id) || /fusion/i.test(label)) continue
    if (
      Array.isArray(m.efforts) &&
      m.efforts.some(
        e => typeof e?.value === 'string' && e.value.trim().length > 0 && e.value.trim().toLowerCase() !== 'default'
      )
    ) {
      return true
    }
    if (
      m.supportsFastMode === true ||
      (Array.isArray(m.serviceTiers) &&
        m.serviceTiers.some(
          t => typeof t?.value === 'string' && t.value.trim().length > 0 && t.value.trim().toLowerCase() !== 'default'
        ))
    ) {
      return true
    }
    const speedMatch = id.match(SPEED_SUFFIX_RE)
    if (speedMatch) return true
    if (DEVIN_EFFORT_SUFFIX_RE.test(id)) return true
  }
  return parsedDevin.some(v =>
    v.models.some(g =>
      g.efforts.length > 1 ||
      g.efforts.some(e => (e.speeds?.length ?? 0) > 0 || e.label.toLowerCase() !== 'default')
    )
  )
}

function loadOrcaAgentCatalog(deadline: number, cacheHome: string): OrcaCatalogLoadResult {
  const dbPath = path.join(cacheHome, 'orca', 'agent-model-catalog.db')
  const raw = querySqliteJson(dbPath, 'SELECT json_group_array(value) FROM (SELECT value FROM rows ORDER BY seq ASC);', deadline)
  if (!raw) return { agents: {} }

  try {
    const values = JSON.parse(raw.trim()) as unknown[]
    if (!Array.isArray(values)) return { agents: {} }
    const result: Partial<Record<StandardAgentId, CatalogModel[]>> = {}
    const existingHasMetaByAgent: Partial<Record<StandardAgentId, boolean>> = {}
    let devinVendors: DevinVendorGroup[] | undefined
    let devinExistingHasMeta = false
    const supported = new Set<string>(['codex', 'claude', 'antigravity', 'pi', 'mimo-code', 'cursor', 'opencode'])

    for (const rawItem of values) {
      if (Date.now() >= deadline) break
      if (typeof rawItem !== 'string') continue
      const itemText = decodeOrcaCatalogRowValue(rawItem)
      if (!itemText) continue
      try {
        const parsed = JSON.parse(itemText) as {
          agent?: string
          discovered?: {
            models?: RawOrcaCatalogModel[]
          }
        }
        const agent = parsed.agent
        const models = parsed.discovered?.models
        if (!agent || !Array.isArray(models) || models.length === 0) continue

        if (agent === 'devin') {
          const parsedDevin = parseDevinOrcaCatalogModels(models)
          if (parsedDevin.length === 0) continue
          const hasMeta = rawDevinModelsHaveMetadata(models, parsedDevin)
          if (!devinVendors || hasMeta || !devinExistingHasMeta) {
            devinVendors = parsedDevin
            devinExistingHasMeta = hasMeta
          }
          continue
        }

        if (!supported.has(agent)) continue
        const stdAgent = agent as StandardAgentId
        const mapped = normalizeStandardAgentModels(stdAgent, models)
        if (mapped.length === 0) continue
        const existing = result[stdAgent]
        const existingHasMeta = existingHasMetaByAgent[stdAgent] === true
        const hasMeta = mapped.some((m) => m.efforts.length > 0 || (m.speeds?.length ?? 0) > 0)
        if (!existing || hasMeta || !existingHasMeta) {
          result[stdAgent] = mapped
          existingHasMetaByAgent[stdAgent] = hasMeta
        }
      } catch { continue }
    }
    return {
      agents: result,
      ...(devinVendors && devinVendors.length > 0 ? { devinVendors } : {})
    }
  } catch {
    return { agents: {} }
  }
}

export function parseDevinConfigOptions(rawOptions: unknown): DevinVendorGroup[] {
  if (!Array.isArray(rawOptions)) return []
  const byVendor = new Map<string, DevinModelGroup[]>()
  for (const v of VENDOR_ORDER) byVendor.set(v, [])

  for (const group of rawOptions) {
    if (!group || typeof group !== 'object') continue
    const rec = group as { name?: unknown; options?: unknown }
    const name = typeof rec.name === 'string' ? rec.name.trim() : ''
    if (!name || name.toLowerCase().includes('fusion') || !Array.isArray(rec.options) || rec.options.length === 0) {
      continue
    }

    const rawItems: { id: string; fullLabel: string; idx: number }[] = []
    for (const opt of rec.options) {
      if (!opt || typeof opt !== 'object') continue
      const o = opt as { value?: unknown; name?: unknown }
      if (typeof o.value !== 'string' || !o.value.trim()) continue
      const id = o.value.trim()
      const fullLabel = typeof o.name === 'string' && o.name.trim() ? o.name.trim() : id
      rawItems.push({ id, fullLabel, idx: rawItems.length })
    }

    const allIds = new Set(rawItems.map((item) => item.id))
    const speedsByBaseId = new Map<string, CatalogSpeedOption[]>()
    const pairedFastIds = new Set<string>()

    for (const item of rawItems) {
      const m = item.id.match(SPEED_SUFFIX_RE)
      if (m && allIds.has(m[1])) {
        const list = speedsByBaseId.get(m[1]) ?? []
        list.push(speedSuffixToOption(m[2], item.id))
        speedsByBaseId.set(m[1], list)
        pairedFastIds.add(item.id)
      }
    }

    const baseItems = rawItems
      .filter((item) => !pairedFastIds.has(item.id))
      .map((item) => {
        const label = cleanEffortLabel(name, item.fullLabel)
        const speeds = sortSpeedOptions(speedsByBaseId.get(item.id) ?? [])
        const primaryFast = speeds.find((s) => s.value !== 'flex') ?? speeds[0]
        const option: DevinEffortOption =
          speeds.length > 0
            ? {
                id: item.id,
                label,
                ...(primaryFast?.modelId ? { fastId: primaryFast.modelId } : {}),
                speeds
              }
            : { id: item.id, label }
        const rank = EFFORT_LABEL_ORDER.get(label.toLowerCase()) ?? 100 + item.idx
        return { option, rank, idx: item.idx }
      })

    baseItems.sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.idx - b.idx))
    const efforts = baseItems.map((entry) => entry.option)

    if (efforts.length === 0) continue
    const vendor = classifyDevinVendor(name)
    byVendor.get(vendor)?.push({ family: name, efforts })
  }

  const vendors: DevinVendorGroup[] = []
  for (const v of VENDOR_ORDER) {
    const models = byVendor.get(v) ?? []
    if (models.length > 0) {
      vendors.push({ vendor: v, models })
    }
  }
  return vendors
}

export function parseDevinCliModelsList(stdout: string): DevinVendorGroup[] {
  if (typeof stdout !== 'string' || !stdout.trim()) return []
  const cleaned = stdout.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
  const lines = cleaned.split(/\r?\n/)

  type CliGroup = {
    name: string
    options: Array<{ value: string; name: string }>
    seenIds: Set<string>
  }
  const groups: CliGroup[] = []
  const groupByName = new Map<string, CliGroup>()
  let currentGroup: CliGroup | null = null

  for (const rawLine of lines) {
    const line = rawLine.replace(/\s+$/, '')
    if (!line.trim()) continue
    if (/^Available models\b/i.test(line)) {
      currentGroup = null
      continue
    }

    if (!/^\s/.test(line)) {
      const headerMatch = line.match(/^(.+?)\s+\(([A-Za-z0-9][A-Za-z0-9._:/-]*)\)\s*$/)
      if (!headerMatch) {
        currentGroup = null
        continue
      }
      const familyName = headerMatch[1].trim()
      const familySlug = headerMatch[2].trim()
      if (!familyName || /fusion/i.test(familyName) || /fusion/i.test(familySlug)) {
        currentGroup = null
        continue
      }
      let entry = groupByName.get(familyName)
      if (!entry) {
        entry = { name: familyName, options: [], seenIds: new Set() }
        groupByName.set(familyName, entry)
        groups.push(entry)
      }
      currentGroup = entry
      continue
    }

    if (!currentGroup) continue
    if (/^\s+aliases:/i.test(line)) continue

    const itemMatch = line.match(/^\s{2,}(\S+)\s{2,}(.+)$/)
    if (!itemMatch) continue
    const id = itemMatch[1].trim()
    const rawDisplay = itemMatch[2].replace(/\s+\[[^\]]*\]\s*$/, '').trim()
    const fullLabel = rawDisplay || id
    if (!id || /fusion/i.test(id) || /fusion/i.test(fullLabel)) continue
    if (currentGroup.seenIds.has(id)) continue
    currentGroup.seenIds.add(id)
    currentGroup.options.push({ value: id, name: fullLabel })
  }

  return parseDevinConfigOptions(groups)
}

function loadDevinCatalogFromCli(
  timeoutMs: number,
  options?: DiscoverCatalogOptions,
  isCustomCacheHome = false
): { vendors: DevinVendorGroup[]; source: 'devin-cli' } | null {
  if (timeoutMs <= 0) return null
  if (process.env.CR_MODEL_SWITCHER_SKIP_DEVIN_CLI === '1') return null

  let stdout: string | null = null
  if (options?.devinCliRunner) {
    try {
      stdout = options.devinCliRunner(timeoutMs)
    } catch {
      return null
    }
  } else {
    if (isCustomCacheHome && options?.allowHostDevinCli !== true) return null
    const envPath = process.env.PATH ?? ''
    if (devinCliMissingForPath === envPath) return null
    try {
      stdout = execFileSync('devin', ['models', 'list'], {
        encoding: 'utf8',
        timeout: Math.max(1, timeoutMs),
        maxBuffer: 4 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'ignore']
      })
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        devinCliMissingForPath = envPath
      }
      return null
    }
  }

  if (typeof stdout !== 'string' || !stdout.trim()) return null
  const vendors = parseDevinCliModelsList(stdout)
  if (vendors.length === 0) return null
  return { vendors, source: 'devin-cli' }
}

function loadDevinCatalogFromDesktopCache(deadline: number, cacheHome: string): { vendors: DevinVendorGroup[]; source: CatalogSourceKind } | null {
  const dir = path.join(cacheHome, 'Devin', 'User', 'acp-messages')
  try {
    if (!fs.existsSync(dir)) return null
    const dbs: { full: string; mtimeMs: number }[] = []
    for (const name of fs.readdirSync(dir)) {
      if (Date.now() >= deadline) break
      if (!name.endsWith('.db')) continue
      const full = path.join(dir, name)
      try { dbs.push({ full, mtimeMs: fs.statSync(full).mtimeMs }) } catch { continue }
    }
    dbs.sort((a, b) => b.mtimeMs - a.mtimeMs)

    for (const { full } of dbs.slice(0, 12)) {
      if (Date.now() >= deadline) break
      try {
        const infoRaw = querySqliteJson(full, "SELECT value FROM meta WHERE key = 'info';", deadline)
        if (!infoRaw) continue
        const info = JSON.parse(infoRaw.trim()) as {
          configOptions?: Array<{ id?: string; category?: string; options?: unknown }>
        }
        const modelOpt = info.configOptions?.find((o) => o.id === 'model' || o.category === 'model')
        if (!modelOpt) continue
        const vendors = parseDevinConfigOptions(modelOpt.options)
        if (vendors.length > 0) {
          return { vendors, source: 'devin-cache' }
        }
      } catch { continue }
    }
    return null
  } catch {
    return null
  }
}

export function normalizeUiLocale(raw: unknown, systemLocale?: string): SupportedUiLocale {
  const matchTag = (tagValue: unknown): SupportedUiLocale | null => {
    if (typeof tagValue !== 'string') return null
    let value = tagValue.trim()
    if (!value || value.length > 128) return null
    const pluginMatch = value.match(/^plugin:[^/]+\/([a-z]{2,3}(?:-[a-z0-9]{2,8})*)$/i)
    if (pluginMatch) value = pluginMatch[1]
    const [rawTag, modifier] = value.split('@')
    const cleaned = rawTag.replace(/\.[A-Za-z0-9-]+$/, '').replace(/_/g, '-')
    if (/^(c|posix|system)$/i.test(cleaned)) return null
    const parts = cleaned.split('-')
    const base = parts[0]?.toLowerCase()
    if (!base) return null
    if (base === 'zh') {
      const mod = modifier?.toLowerCase()
      if (mod === 'hant') return 'zh-Hant'
      if (mod === 'hans') return 'zh'
      for (const sub of parts.slice(1)) {
        const low = sub.toLowerCase()
        if (low === 'hant' || low === 'tw' || low === 'hk' || low === 'mo') return 'zh-Hant'
        if (low === 'hans' || low === 'cn' || low === 'sg') return 'zh'
      }
      return 'zh'
    }
    return SUPPORTED_UI_LOCALES.find((loc) => loc === base) ?? null
  }

  if (typeof raw === 'string' && raw.trim().toLowerCase() !== 'system') {
    const direct = matchTag(raw)
    if (direct) return direct
  }
  const sysCandidates = [
    systemLocale,
    process.env.LC_ALL,
    process.env.LC_MESSAGES,
    process.env.LANG,
    (() => {
      try {
        return Intl.DateTimeFormat().resolvedOptions().locale
      } catch {
        return undefined
      }
    })()
  ]
  for (const candidate of sysCandidates) {
    const matched = matchTag(candidate)
    if (matched) return matched
  }
  return 'en'
}

function defaultCacheHome(): string {
  const override = process.env.CR_MODEL_SWITCHER_CACHE_HOME?.trim()
  if (override) return override
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support')
  if (process.platform === 'win32') return process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming')
  return process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config')
}

function collectOrcaProfileStateDbs(cacheHome: string): string[] {
  const candidateDbs: string[] = [
    path.join(cacheHome, 'orca', 'profiles', 'local-default', 'profile-state.db')
  ]
  const profilesDir = path.join(cacheHome, 'orca', 'profiles')
  try {
    if (fs.existsSync(profilesDir)) {
      for (const entry of fs.readdirSync(profilesDir)) {
        const db = path.join(profilesDir, entry, 'profile-state.db')
        if (!candidateDbs.includes(db)) candidateDbs.push(db)
      }
    }
  } catch {
    // Ignore unreadable profile directory.
  }
  return candidateDbs
}

export function detectOrcaUiLocale(cacheHome = defaultCacheHome(), budgetMs = 400): SupportedUiLocale {
  const override = process.env.REVIEWDOCK_UI_LOCALE?.trim()
  if (override) return normalizeUiLocale(override)
  const deadline = Date.now() + budgetMs
  const candidateDbs = collectOrcaProfileStateDbs(cacheHome)

  for (const dbPath of candidateDbs) {
    if (Date.now() >= deadline) break
    const raw = querySqliteJson(
      dbPath,
      "SELECT json_extract(payload, '$.uiLanguage') FROM profile_state_documents WHERE domain = 'settings' LIMIT 1;",
      deadline
    )
    if (!raw) continue
    const trimmed = raw.trim()
    if (!trimmed) continue
    let candidate: unknown = trimmed
    if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
      try {
        candidate = JSON.parse(trimmed)
      } catch {
        continue
      }
    } else if (
      trimmed.startsWith('{') ||
      trimmed.startsWith('[') ||
      /^(?:null|true|false|-?\d+(?:\.\d+)?)$/i.test(trimmed)
    ) {
      continue
    }
    if (typeof candidate === 'string' && candidate.trim()) {
      return normalizeUiLocale(candidate.trim())
    }
  }
  return normalizeUiLocale('system')
}

const STRICT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function sameLocalPathForProfile(candidatePath: string | undefined, targetPath: string | undefined): boolean {
  if (!candidatePath || !targetPath || !path.isAbsolute(candidatePath) || !path.isAbsolute(targetPath)) {
    return false
  }
  const normalize = (p: string): string => {
    const resolved = (() => {
      try {
        return fs.realpathSync(p)
      } catch {
        return path.resolve(p)
      }
    })()
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved
  }
  return normalize(candidatePath) === normalize(targetPath)
}

function normalizeWorktreeKeyId(raw: string): string {
  return raw.trim().replace(/^id:/, '')
}

function matchesWorkspaceKeyExact(candidateKey: string, normalizedIds: readonly string[]): boolean {
  const trimmed = candidateKey.trim()
  if (!trimmed) return false
  const stripped = normalizeWorktreeKeyId(trimmed)
  for (const id of normalizedIds) {
    if (trimmed === id || stripped === normalizeWorktreeKeyId(id)) {
      return true
    }
  }
  return false
}

function matchesWorkspaceKeyByPath(candidateKey: string, workspacePath: string): boolean {
  if (!workspacePath) return false
  const sepIdx = candidateKey.indexOf('::')
  if (sepIdx < 0) return false
  const suffixPath = candidateKey.slice(sepIdx + 2)
  return sameLocalPathForProfile(suffixPath, workspacePath)
}

function findMatchingRecordKeys<T>(
  record: Record<string, T> | undefined,
  normalizedIds: readonly string[],
  workspacePath: string
): { exactKeys: string[]; pathKeys: string[] } {
  const exactKeys: string[] = []
  const pathKeys: string[] = []
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    return { exactKeys, pathKeys }
  }
  const keys = Object.keys(record)
  for (const id of normalizedIds) {
    const idStripped = normalizeWorktreeKeyId(id)
    for (const key of keys) {
      if (exactKeys.includes(key)) continue
      const trimmed = key.trim()
      if (!trimmed) continue
      if (trimmed === id || normalizeWorktreeKeyId(trimmed) === idStripped) {
        exactKeys.push(key)
      }
    }
  }
  if (exactKeys.length === 0 && workspacePath) {
    for (const key of keys) {
      if (matchesWorkspaceKeyByPath(key, workspacePath)) {
        pathKeys.push(key)
      }
    }
  }
  return { exactKeys, pathKeys }
}

function extractChatSessionIdFromTabId(tabId: string): string | undefined {
  const trimmed = tabId.trim()
  if (!trimmed) return undefined
  const structuredMatch = trimmed.match(/^structured-agent-session-([a-zA-Z0-9._-]+)$/i)
  if (structuredMatch?.[1]) {
    return STRICT_UUID_RE.test(structuredMatch[1]) ? structuredMatch[1].toLowerCase() : structuredMatch[1]
  }
  const orcaPrefixMatch = trimmed.match(/^orca_session_id:([a-zA-Z0-9._-]+)$/i)
  if (orcaPrefixMatch?.[1]) {
    return STRICT_UUID_RE.test(orcaPrefixMatch[1]) ? orcaPrefixMatch[1].toLowerCase() : orcaPrefixMatch[1]
  }
  if (STRICT_UUID_RE.test(trimmed)) {
    return trimmed.toLowerCase()
  }
  return undefined
}

type RawWorkspaceSessionTabGroup = {
  id?: unknown
  activeTabId?: unknown
}

type RawWorkspaceSessionUnifiedTab = {
  id?: unknown
  entityId?: unknown
  contentType?: unknown
}

type RawWorkspaceSessionDoc = {
  activeWorktreeId?: unknown
  activeTabId?: unknown
  tabGroups?: Record<string, unknown>
  activeGroupIdByWorktree?: Record<string, unknown>
  activeTabIdByWorktree?: Record<string, unknown>
  unifiedTabs?: Record<string, unknown>
}

function resolveTabIdToChatSession(tabId: string, unifiedTabs: unknown): string | undefined {
  const trimmedTabId = tabId.trim()
  if (!trimmedTabId) return undefined
  if (Array.isArray(unifiedTabs)) {
    const matchedTab = unifiedTabs.find(
      (t): t is RawWorkspaceSessionUnifiedTab =>
        Boolean(
          t &&
          typeof t === 'object' &&
          typeof (t as RawWorkspaceSessionUnifiedTab).id === 'string' &&
          (t as RawWorkspaceSessionUnifiedTab).id === trimmedTabId
        )
    )
    if (matchedTab) {
      const contentType = typeof matchedTab.contentType === 'string' ? matchedTab.contentType.trim() : ''
      if (contentType && contentType !== 'agent-session') {
        return undefined
      }
      const fromId = extractChatSessionIdFromTabId(trimmedTabId)
      if (fromId) return fromId
      if (contentType === 'agent-session' && typeof matchedTab.entityId === 'string') {
        return extractChatSessionIdFromTabId(matchedTab.entityId)
      }
      return undefined
    }
  }
  return extractChatSessionIdFromTabId(trimmedTabId)
}

function resolveActiveChatFromWorkspaceSessionDoc(
  doc: RawWorkspaceSessionDoc,
  normalizedIds: readonly string[],
  workspacePath: string
): { matchedWorkspace: boolean; sessionId?: string } {
  const unifiedTabsMap =
    doc.unifiedTabs && typeof doc.unifiedTabs === 'object' && !Array.isArray(doc.unifiedTabs)
      ? doc.unifiedTabs
      : undefined
  const activeGroupMap =
    doc.activeGroupIdByWorktree && typeof doc.activeGroupIdByWorktree === 'object' && !Array.isArray(doc.activeGroupIdByWorktree)
      ? doc.activeGroupIdByWorktree
      : undefined

  let matchedAny = false

  // 1. Priority 1: tabGroups (paired with activeGroupIdByWorktree)
  const tabGroupsMap =
    doc.tabGroups && typeof doc.tabGroups === 'object' && !Array.isArray(doc.tabGroups)
      ? doc.tabGroups
      : undefined
  if (tabGroupsMap) {
    const { exactKeys, pathKeys } = findMatchingRecordKeys(tabGroupsMap, normalizedIds, workspacePath)
    const keysToInspect = exactKeys.length > 0 ? exactKeys : pathKeys
    if (keysToInspect.length > 0) {
      matchedAny = true
      const groupResults: Array<{ authoritative: boolean; sessionId?: string }> = []
      for (const key of keysToInspect) {
        const rawGroups = tabGroupsMap[key]
        if (!Array.isArray(rawGroups)) continue
        const groups = rawGroups.filter(
          (g): g is RawWorkspaceSessionTabGroup => Boolean(g && typeof g === 'object')
        )
        if (groups.length === 0) continue
        let rawActiveGroupId = activeGroupMap?.[key]
        if (rawActiveGroupId === undefined && activeGroupMap) {
          const fallbackGroupKeys = findMatchingRecordKeys(activeGroupMap, [key], '')
          if (fallbackGroupKeys.exactKeys.length === 1) {
            rawActiveGroupId = activeGroupMap[fallbackGroupKeys.exactKeys[0]]
          }
        }
        const activeGroupId =
          typeof rawActiveGroupId === 'string' && rawActiveGroupId.trim() ? rawActiveGroupId.trim() : undefined
        let chosenGroup: RawWorkspaceSessionTabGroup | undefined
        if (activeGroupId) {
          chosenGroup = groups.find(g => typeof g.id === 'string' && g.id.trim() === activeGroupId)
        }
        if (!chosenGroup) {
          if (groups.length === 1) {
            chosenGroup = groups[0]
          } else {
            // Multiple tab groups without an identifiable active group -> fail closed.
            groupResults.push({ authoritative: true, sessionId: undefined })
            continue
          }
        }
        const activeTabId = typeof chosenGroup.activeTabId === 'string' ? chosenGroup.activeTabId.trim() : ''
        if (activeTabId) {
          groupResults.push({
            authoritative: true,
            sessionId: resolveTabIdToChatSession(activeTabId, unifiedTabsMap?.[key])
          })
        }
      }
      const authoritative = groupResults.filter(r => r.authoritative)
      if (authoritative.length === 1) {
        return { matchedWorkspace: true, sessionId: authoritative[0].sessionId }
      }
      if (authoritative.length > 1) {
        const distinct = new Set(authoritative.map(r => r.sessionId ?? ''))
        if (distinct.size === 1) {
          return { matchedWorkspace: true, sessionId: authoritative[0].sessionId }
        }
        return { matchedWorkspace: true, sessionId: undefined }
      }
    }
  }

  // 2. Priority 2: activeTabIdByWorktree[worktreeKey]
  const activeTabMap =
    doc.activeTabIdByWorktree && typeof doc.activeTabIdByWorktree === 'object' && !Array.isArray(doc.activeTabIdByWorktree)
      ? doc.activeTabIdByWorktree
      : undefined
  if (activeTabMap) {
    const { exactKeys, pathKeys } = findMatchingRecordKeys(activeTabMap, normalizedIds, workspacePath)
    const keysToInspect = exactKeys.length > 0 ? exactKeys : pathKeys
    if (keysToInspect.length > 0) {
      matchedAny = true
      const resolvedEntries: Array<{ sessionId?: string }> = []
      for (const key of keysToInspect) {
        const rawTabId = activeTabMap[key]
        const tabId = typeof rawTabId === 'string' ? rawTabId.trim() : ''
        if (tabId) {
          resolvedEntries.push({
            sessionId: resolveTabIdToChatSession(tabId, unifiedTabsMap?.[key])
          })
        }
      }
      if (resolvedEntries.length === 1) {
        return { matchedWorkspace: true, sessionId: resolvedEntries[0].sessionId }
      }
      if (resolvedEntries.length > 1) {
        const distinct = new Set(resolvedEntries.map(r => r.sessionId ?? ''))
        if (distinct.size === 1) {
          return { matchedWorkspace: true, sessionId: resolvedEntries[0].sessionId }
        }
        return { matchedWorkspace: true, sessionId: undefined }
      }
    }
  }

  // 3. Priority 3: top-level activeWorktreeId + activeTabId
  const topWorktreeId = typeof doc.activeWorktreeId === 'string' ? doc.activeWorktreeId.trim() : ''
  if (
    topWorktreeId &&
    (matchesWorkspaceKeyExact(topWorktreeId, normalizedIds) || matchesWorkspaceKeyByPath(topWorktreeId, workspacePath))
  ) {
    matchedAny = true
    const topTabId = typeof doc.activeTabId === 'string' ? doc.activeTabId.trim() : ''
    if (topTabId) {
      return {
        matchedWorkspace: true,
        sessionId: resolveTabIdToChatSession(topTabId, unifiedTabsMap?.[topWorktreeId])
      }
    }
  }

  return { matchedWorkspace: matchedAny }
}

/**
 * Read-only lookup of the currently focused native Chat `orcaSessionId` for a workspace
 * from Orca's `profile-state.db` (`domain = 'workspaceSession'`).
 *
 * Respects `CR_MODEL_SWITCHER_SKIP_DISCOVERY === '1'` unless an explicit `cacheHome` is provided.
 */
export function detectActiveChatSessionIdForWorkspace(
  workspaceIds: readonly string[],
  workspacePath: string,
  cacheHome?: string,
  budgetMs = 400
): string | undefined {
  const explicitCacheHome = typeof cacheHome === 'string' && cacheHome.trim() ? cacheHome.trim() : undefined
  if (!explicitCacheHome && process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY === '1') {
    return undefined
  }
  const normalizedIds = Array.from(
    new Set(
      workspaceIds
        .filter((id): id is string => typeof id === 'string')
        .map(id => id.trim())
        .filter(Boolean)
    )
  )
  const cleanWorkspacePath = typeof workspacePath === 'string' ? workspacePath.trim() : ''
  if (normalizedIds.length === 0 && !cleanWorkspacePath) {
    return undefined
  }
  const resolvedCacheHome = explicitCacheHome ?? defaultCacheHome()
  const deadline = Date.now() + budgetMs
  const candidateDbs = collectOrcaProfileStateDbs(resolvedCacheHome)

  const workspaceSessionSql =
    "SELECT CASE WHEN json_valid(payload) THEN json_object(" +
    "'activeWorktreeId', json_extract(payload, '$.activeWorktreeId'), " +
    "'activeTabId', json_extract(payload, '$.activeTabId'), " +
    "'activeTabIdByWorktree', json_extract(payload, '$.activeTabIdByWorktree'), " +
    "'activeGroupIdByWorktree', json_extract(payload, '$.activeGroupIdByWorktree'), " +
    "'tabGroups', json_extract(payload, '$.tabGroups'), " +
    "'unifiedTabs', json_extract(payload, '$.unifiedTabs')" +
    ") WHEN substr(payload, 1, 3) = 'z1:' THEN payload ELSE NULL END " +
    "FROM profile_state_documents WHERE domain = 'workspaceSession' LIMIT 1;"

  for (const dbPath of candidateDbs) {
    if (Date.now() >= deadline) break
    const raw = querySqliteJson(dbPath, workspaceSessionSql, deadline)
    if (!raw || !raw.trim()) continue
    try {
      const decoded = decodeOrcaCatalogRowValue(raw.trim())
      if (!decoded) continue
      const parsed = JSON.parse(decoded) as RawWorkspaceSessionDoc
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
      const resolved = resolveActiveChatFromWorkspaceSessionDoc(parsed, normalizedIds, cleanWorkspacePath)
      if (resolved.matchedWorkspace) {
        return resolved.sessionId
      }
    } catch {
      continue
    }
  }
  return undefined
}

export function discoverCatalog(
  skipLiveDiscovery = false,
  cacheHome?: string,
  budgetMs = 1200,
  options?: DiscoverCatalogOptions
): CrCatalog {
  const fallbackAgents = createFallbackAgents()
  const effectiveDefaultCacheHome = defaultCacheHome()
  const resolvedCacheHome = cacheHome ?? effectiveDefaultCacheHome
  const isCustomCacheHome =
    cacheHome !== undefined &&
    path.resolve(cacheHome) !== path.resolve(effectiveDefaultCacheHome)
  const deadline = Date.now() + budgetMs
  const sources = Object.fromEntries(Object.keys(fallbackAgents).map(id => [id, 'builtin'])) as CrCatalog['sources']
  if (skipLiveDiscovery || process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY === '1') {
    return {
      devinVendors: createFallbackDevinVendors(),
      agents: fallbackAgents,
      sources,
      devinSource: 'builtin',
      updatedAt: Date.now()
    }
  }

  const liveOrca = loadOrcaAgentCatalog(deadline, resolvedCacheHome)
  for (const id of Object.keys(liveOrca.agents) as StandardAgentId[]) sources[id] = 'orca-cache'
  const agents: Record<StandardAgentId, CatalogModel[]> = {
    codex: liveOrca.agents.codex ?? fallbackAgents.codex,
    claude: liveOrca.agents.claude ?? fallbackAgents.claude,
    antigravity: liveOrca.agents.antigravity ?? fallbackAgents.antigravity,
    pi: liveOrca.agents.pi ?? fallbackAgents.pi,
    'mimo-code': liveOrca.agents['mimo-code'] ?? fallbackAgents['mimo-code'],
    cursor: liveOrca.agents.cursor ?? fallbackAgents.cursor,
    opencode: liveOrca.agents.opencode ?? fallbackAgents.opencode
  }

  const devinDesktop = loadDevinCatalogFromDesktopCache(deadline, resolvedCacheHome)
  const cliTimeoutMs = budgetMs <= 0 ? 0 : Math.min(3000, Math.max(2500, Math.max(0, deadline - Date.now())))
  const devinResolved = devinDesktop
    ? devinDesktop
    : loadDevinCatalogFromCli(cliTimeoutMs, options, isCustomCacheHome)
      ?? (liveOrca.devinVendors && liveOrca.devinVendors.length > 0
        ? { vendors: liveOrca.devinVendors, source: 'orca-cache' as const }
        : null)
  return {
    devinVendors: devinResolved?.vendors ?? createFallbackDevinVendors(),
    agents,
    sources,
    devinSource: devinResolved?.source ?? 'builtin',
    updatedAt: Date.now()
  }
}
