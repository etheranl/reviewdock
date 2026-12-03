import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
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

function querySqliteJson(dbPath: string, sql: string, deadline: number): string | null {
  try {
    const envPath = process.env.PATH ?? ''
    if (sqliteMissingForPath === envPath) return null
    if (Date.now() >= deadline || !fs.existsSync(dbPath)) return null
    // L6: Cross-platform read-only SQLite URI (normalize Windows backslashes) + graceful fallback if sqlite3 CLI is absent.
    const normalizedPath = process.platform === 'win32'
      ? '/' + dbPath.replace(/\\/g, '/').replace(/^\/+/, '')
      : dbPath
    const uri = `file:${normalizedPath}?mode=ro`
    const out = execFileSync('sqlite3', ['-cmd', '.timeout 1000', uri, sql], {
      encoding: 'utf8',
      timeout: Math.max(1, deadline - Date.now()),
      maxBuffer: 8 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore']
    })
    return out
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      sqliteMissingForPath = process.env.PATH ?? ''
    }
    return null
  }
}

type RawOrcaCatalogModel = {
  id?: string
  label?: string
  efforts?: Array<{ value?: string }>
  supportsFastMode?: boolean
  serviceTiers?: Array<{ value?: string; label?: string; description?: string }>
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
      { id: 'claude-opus-4-8', label: 'Claude Opus 4.8', efforts: [] },
      { id: 'gpt-5.3-codex', label: 'GPT-5.3 Codex', efforts: [] }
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

function loadOrcaAgentCatalog(deadline: number, cacheHome: string): Partial<Record<StandardAgentId, CatalogModel[]>> {
  const dbPath = path.join(cacheHome, 'orca', 'agent-model-catalog.db')
  const raw = querySqliteJson(dbPath, 'SELECT json_group_array(value) FROM (SELECT value FROM rows ORDER BY seq ASC);', deadline)
  if (!raw) return {}

  try {
    const values = JSON.parse(raw.trim()) as string[]
    const result: Partial<Record<StandardAgentId, CatalogModel[]>> = {}
    const supported = new Set<string>(['codex', 'claude', 'antigravity', 'pi', 'mimo-code', 'cursor', 'opencode'])

    for (const itemText of values) {
      if (Date.now() >= deadline) break
      try {
        const parsed = JSON.parse(itemText) as {
          agent?: string
          discovered?: {
            models?: RawOrcaCatalogModel[]
          }
        }
        const agent = parsed.agent
        const models = parsed.discovered?.models
        if (!agent || !supported.has(agent) || !Array.isArray(models) || models.length === 0) continue

        const mapped = normalizeStandardAgentModels(agent as StandardAgentId, models)
        if (mapped.length === 0) continue
        const existing = result[agent as StandardAgentId]
        const hasMeta = mapped.some((m) => m.efforts.length > 0 || (m.speeds?.length ?? 0) > 0)
        if (!existing || hasMeta) {
          result[agent as StandardAgentId] = mapped
        }
      } catch { continue }
    }
    return result
  } catch {
    return {}
  }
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
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support')
  if (process.platform === 'win32') return process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming')
  return process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config')
}

export function detectOrcaUiLocale(cacheHome = defaultCacheHome(), budgetMs = 400): SupportedUiLocale {
  const override = process.env.REVIEWDOCK_UI_LOCALE?.trim()
  if (override) return normalizeUiLocale(override)
  const deadline = Date.now() + budgetMs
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

  for (const dbPath of candidateDbs) {
    if (Date.now() >= deadline) break
    const raw = querySqliteJson(
      dbPath,
      "SELECT payload FROM profile_state_documents WHERE domain = 'settings' LIMIT 1;",
      deadline
    )
    if (!raw || !raw.trim()) continue
    try {
      const parsed = JSON.parse(raw.trim()) as { uiLanguage?: unknown }
      if (typeof parsed.uiLanguage === 'string' && parsed.uiLanguage.trim()) {
        return normalizeUiLocale(parsed.uiLanguage)
      }
    } catch {
      continue
    }
  }
  return normalizeUiLocale('system')
}

export function discoverCatalog(skipLiveDiscovery = false, cacheHome = defaultCacheHome(), budgetMs = 1200): CrCatalog {
  const fallbackAgents = createFallbackAgents()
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

  const liveOrca = loadOrcaAgentCatalog(deadline, cacheHome)
  for (const id of Object.keys(liveOrca) as StandardAgentId[]) sources[id] = 'orca-cache'
  const agents: Record<StandardAgentId, CatalogModel[]> = {
    codex: liveOrca.codex ?? fallbackAgents.codex,
    claude: liveOrca.claude ?? fallbackAgents.claude,
    antigravity: liveOrca.antigravity ?? fallbackAgents.antigravity,
    pi: liveOrca.pi ?? fallbackAgents.pi,
    'mimo-code': liveOrca['mimo-code'] ?? fallbackAgents['mimo-code'],
    cursor: liveOrca.cursor ?? fallbackAgents.cursor,
    opencode: liveOrca.opencode ?? fallbackAgents.opencode
  }

  const devinLive = loadDevinCatalogFromDesktopCache(deadline, cacheHome)
  return {
    devinVendors: devinLive?.vendors ?? createFallbackDevinVendors(),
    agents,
    sources,
    devinSource: devinLive?.source ?? 'builtin',
    updatedAt: Date.now()
  }
}
