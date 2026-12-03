import { createHash, randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { tryAcquireExclusiveLock } from './lock'
import type { AgentId, AgentModelChoice, CrConfig, CrReviewPolicy, ReviewScopeMode, StandardAgentId, SupportedUiLocale } from './protocol'

export const MIN_REVIEW_ROUNDS = 1
export const MAX_REVIEW_ROUNDS = 20
export const DEFAULT_MAX_REVIEW_ROUNDS = 3
export const DEFAULT_REVIEW_SCOPE: ReviewScopeMode = 'auto'
export const REVIEW_SCOPE_MODES: readonly ReviewScopeMode[] = ['auto', 'uncommitted', 'branch', 'last-commit', 'full-repo']

export function isReviewScopeMode(value: unknown): value is ReviewScopeMode {
  return typeof value === 'string' && REVIEW_SCOPE_MODES.includes(value as ReviewScopeMode)
}

export const STANDARD_AGENT_IDS: readonly StandardAgentId[] = [
  'codex',
  'claude',
  'antigravity',
  'pi',
  'mimo-code',
  'cursor',
  'opencode'
]

export const DEFAULT_PRIMARY_AGENTS: AgentId[] = ['codex', 'devin', 'antigravity', 'cursor']

export const DEFAULT_AGENT_ORDER: AgentId[] = [
  'codex',
  'devin',
  'antigravity',
  'cursor',
  'claude',
  'pi',
  'mimo-code',
  'opencode'
]

export function inferSpeedFromModelId(modelId: string): string | undefined {
  const m = modelId.trim().match(/-(fast|priority|lightning|ultrafast|ultraspeed|flex)$/i)
  if (!m) return undefined
  const s = m[1].toLowerCase()
  if (s === 'fast' || s === 'priority') return 'fast'
  if (s === 'lightning' || s === 'ultrafast') return 'ultrafast'
  if (s === 'ultraspeed') return 'ultraspeed'
  return 'flex'
}

export function isFastSpeedValue(speed: string | undefined): boolean {
  if (!speed) return false
  const s = speed.toLowerCase()
  return s === 'fast' || s === 'priority' || s === 'ultrafast' || s === 'ultraspeed'
}

export function formatSpeedBadgeLabel(speed: string | undefined): string | undefined {
  if (!speed || speed === 'standard') return undefined
  const s = speed.toLowerCase()
  if (s === 'fast' || s === 'priority') return 'Fast'
  if (s === 'ultrafast') return 'Ultrafast'
  if (s === 'ultraspeed') return 'UltraSpeed'
  if (s === 'flex') return 'Flex'
  return speed
}

export function getConfigPath(): string {
  const override = process.env.CR_MODEL_SWITCHER_CONFIG_PATH?.trim()
  if (override) return override
  return path.join(os.homedir(), '.orca', 'cr-models.json')
}

export function createDefaultConfig(): CrConfig {
  return {
    revision: 0,
    version: 1,
    defaultAgent: 'codex',
    reviewers: ['codex'],
    agentOrder: [...DEFAULT_AGENT_ORDER],
    primaryAgents: [...DEFAULT_PRIMARY_AGENTS],
    activePreset: 'balanced',
    // L7: Default off so ordinary non-review Devin sessions are never modified unless explicitly opted in.
    devinLaunchHook: false,
    reviewPolicy: {
      maxRounds: DEFAULT_MAX_REVIEW_ROUNDS,
      allowPassAtMaxRoundsWithoutMediumOrHigh: true,
      allowDirectFixAndReReview: false,
      autoCloseCompletedSessions: true,
      reviewScope: DEFAULT_REVIEW_SCOPE
    },
    agents: {
      codex: { model: 'gpt-6.2-astra', effort: 'high' },
      devin: { vendor: 'Claude', family: 'Claude Fable 5.2', model: 'claude-fable-5-2-high', fast: false },
      claude: { model: 'claude-opus-5-5', effort: 'high' },
      antigravity: { model: 'gemini-4-neon', effort: 'high' },
      pi: { model: 'default' },
      'mimo-code': { model: 'xiaomi/mimo-v2.6-pro' },
      cursor: { model: 'auto' },
      opencode: { model: 'default' }
    },
    presets: {
      fast: {
        label: 'Fast',
        description: 'Quick & light',
        agents: {
          codex: { model: 'gpt-6.2-sol', effort: 'medium' },
          devin: { vendor: 'Claude', family: 'Claude Sonnet 5.5', model: 'claude-sonnet-5-5-medium', fast: false },
          claude: { model: 'claude-sonnet-5-5', effort: 'medium' },
          antigravity: { model: 'gemini-4-carbon', effort: 'medium' },
          pi: { model: 'default' },
          'mimo-code': { model: 'xiaomi/mimo-v2.6-flash' },
          cursor: { model: 'auto' },
          opencode: { model: 'default' }
        }
      },
      balanced: {
        label: 'Balanced',
        description: 'Daily driver',
        agents: {
          codex: { model: 'gpt-6.2-astra', effort: 'high' },
          devin: { vendor: 'Claude', family: 'Claude Fable 5.2', model: 'claude-fable-5-2-high', fast: false },
          claude: { model: 'claude-opus-5-5', effort: 'high' },
          antigravity: { model: 'gemini-4-neon', effort: 'high' },
          pi: { model: 'default' },
          'mimo-code': { model: 'xiaomi/mimo-v2.6-pro' },
          cursor: { model: 'auto' },
          opencode: { model: 'default' }
        }
      },
      deep: {
        label: 'Deep',
        description: 'Thorough audit',
        agents: {
          codex: { model: 'gpt-6.2-astra', effort: 'ultra' },
          devin: { vendor: 'Claude', family: 'Claude Opus 5.5', model: 'claude-opus-5-5-xhigh', fast: false },
          claude: { model: 'claude-opus-5-5', effort: 'max' },
          antigravity: { model: 'gemini-4-neon', effort: 'xhigh' },
          pi: { model: 'default' },
          'mimo-code': { model: 'xiaomi/mimo-v2.6-pro' },
          cursor: { model: 'auto' },
          opencode: { model: 'default' }
        }
      }
    }
  }
}

export function isAgentId(value: unknown): value is AgentId {
  return typeof value === 'string' && DEFAULT_AGENT_ORDER.includes(value as AgentId)
}

export function isStandardAgentId(value: unknown): value is StandardAgentId {
  return typeof value === 'string' && STANDARD_AGENT_IDS.includes(value as StandardAgentId)
}

function dedupeAgentIds(raw: unknown): AgentId[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<AgentId>()
  const out: AgentId[] = []
  for (const item of raw) {
    if (isAgentId(item) && !seen.has(item)) {
      seen.add(item)
      out.push(item)
    }
  }
  return out
}

export function normalizeAgentLayout(
  rawPrimary: unknown,
  rawOrder: unknown
): { primaryAgents: AgentId[]; agentOrder: AgentId[] } {
  const hasExplicitPrimary = Array.isArray(rawPrimary)
  const primaryAgents = hasExplicitPrimary ? dedupeAgentIds(rawPrimary) : [...DEFAULT_PRIMARY_AGENTS]
  const primarySet = new Set<AgentId>(primaryAgents)

  const secondaryAgents: AgentId[] = []
  const seen = new Set<AgentId>(primaryAgents)
  for (const id of dedupeAgentIds(rawOrder)) {
    if (!seen.has(id) && !primarySet.has(id)) {
      seen.add(id)
      secondaryAgents.push(id)
    }
  }
  for (const id of DEFAULT_AGENT_ORDER) {
    if (!seen.has(id)) {
      seen.add(id)
      secondaryAgents.push(id)
    }
  }

  return {
    primaryAgents,
    agentOrder: [...primaryAgents, ...secondaryAgents]
  }
}

export function normalizeReviewers(
  rawReviewers: unknown,
  agentOrder: readonly AgentId[],
  fallbackDefault: AgentId
): { reviewers: AgentId[]; defaultAgent: AgentId } {
  if (Array.isArray(rawReviewers)) {
    const rawList = dedupeAgentIds(rawReviewers)
    const selectedSet = new Set<AgentId>(rawList)
    // Keep selected reviewers sorted according to the user's priority order, allowing an explicit empty lineup.
    const ordered = agentOrder.filter((id) => selectedSet.has(id))
    return {
      reviewers: ordered,
      defaultAgent: ordered[0] ?? fallbackDefault
    }
  }
  const ordered = agentOrder.includes(fallbackDefault) ? [fallbackDefault] : [DEFAULT_AGENT_ORDER[0]]
  return {
    reviewers: ordered,
    defaultAgent: ordered[0]
  }
}

export function normalizeReviewPolicy(raw: unknown): CrReviewPolicy {
  if (!raw || typeof raw !== 'object') {
    return {
      maxRounds: DEFAULT_MAX_REVIEW_ROUNDS,
      allowPassAtMaxRoundsWithoutMediumOrHigh: true,
      allowDirectFixAndReReview: false,
      autoCloseCompletedSessions: true,
      reviewScope: DEFAULT_REVIEW_SCOPE
    }
  }
  const rec = raw as Record<string, unknown>
  const num = typeof rec.maxRounds === 'number' ? rec.maxRounds : Number(rec.maxRounds)
  const clamped = Number.isFinite(num)
    ? Math.min(MAX_REVIEW_ROUNDS, Math.max(MIN_REVIEW_ROUNDS, Math.round(num)))
    : DEFAULT_MAX_REVIEW_ROUNDS
  const allowPass =
    typeof rec.allowPassAtMaxRoundsWithoutMediumOrHigh === 'boolean'
      ? rec.allowPassAtMaxRoundsWithoutMediumOrHigh
      : true
  const allowDirectFix =
    typeof rec.allowDirectFixAndReReview === 'boolean'
      ? rec.allowDirectFixAndReReview
      : false
  const autoCloseCompletedSessions =
    typeof rec.autoCloseCompletedSessions === 'boolean'
      ? rec.autoCloseCompletedSessions
      : true
  const reviewScope: ReviewScopeMode = isReviewScopeMode(rec.reviewScope)
    ? rec.reviewScope
    : DEFAULT_REVIEW_SCOPE
  return {
    maxRounds: clamped,
    allowPassAtMaxRoundsWithoutMediumOrHigh: allowPass,
    allowDirectFixAndReReview: allowDirectFix,
    autoCloseCompletedSessions,
    reviewScope
  }
}

export function buildStandardChoice(input: {
  model: string
  effort?: string
  speed?: string
  fast?: boolean
  serviceTier?: string
}): AgentModelChoice {
  const model = input.model.trim()
  const effort = input.effort?.trim() || undefined
  const rawSpeed = input.speed?.trim().toLowerCase()
  const inferredSpeed = inferSpeedFromModelId(model)
  const rawTier = input.serviceTier?.trim()

  let speed: string | undefined
  if (rawSpeed && rawSpeed !== 'standard' && rawSpeed !== 'default') {
    speed = rawSpeed
  } else if (inferredSpeed) {
    speed = inferredSpeed
  } else if (rawTier && rawTier.toLowerCase() !== 'default') {
    speed = rawTier.toLowerCase() === 'priority' ? 'fast' : rawTier.toLowerCase()
  } else if (input.fast === true) {
    speed = 'fast'
  }

  const fast = typeof input.fast === 'boolean' ? input.fast : isFastSpeedValue(speed)
  const serviceTier = speed && rawTier && rawTier.toLowerCase() !== 'default' ? rawTier : undefined

  const choice: AgentModelChoice = { model }
  if (effort) choice.effort = effort
  if (speed) choice.speed = speed
  if (fast || typeof input.fast === 'boolean') choice.fast = fast
  if (serviceTier) choice.serviceTier = serviceTier
  return choice
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function normalizeChoices(raw: unknown, defaults: CrConfig['agents']): CrConfig['agents'] {
  const rawAgents = asRecord(raw)
  const agents = { ...defaults }
  for (const id of STANDARD_AGENT_IDS) {
    const entry = rawAgents[id]
    if (entry && typeof entry === 'object') {
      const rec = entry as Record<string, unknown>
      const model = typeof rec.model === 'string' && rec.model.trim() ? rec.model.trim() : agents[id].model
      const effort = typeof rec.effort === 'string' && rec.effort.trim() ? rec.effort.trim() : undefined
      const speed = typeof rec.speed === 'string' && rec.speed.trim() ? rec.speed.trim() : undefined
      const fast = typeof rec.fast === 'boolean' ? rec.fast : undefined
      const serviceTier =
        typeof rec.serviceTier === 'string' && rec.serviceTier.trim() ? rec.serviceTier.trim() : undefined
      agents[id] = buildStandardChoice({ model, effort, speed, fast, serviceTier })
    }
  }

  const rawDevin = rawAgents.devin
  if (rawDevin && typeof rawDevin === 'object') {
    const rec = rawDevin as Record<string, unknown>
    const model = typeof rec.model === 'string' && rec.model.trim() ? rec.model.trim() : agents.devin.model
    const inferred = inferSpeedFromModelId(model)
    const speed =
      typeof rec.speed === 'string' && rec.speed.trim() && rec.speed.trim().toLowerCase() !== 'standard'
        ? rec.speed.trim().toLowerCase()
        : inferred
    const fast = typeof rec.fast === 'boolean' ? rec.fast : isFastSpeedValue(speed)
    const rawVendor = typeof rec.vendor === 'string' && rec.vendor.trim() ? rec.vendor.trim() : agents.devin.vendor
    const vendor = rawVendor === '其他' || rawVendor.toLowerCase() === 'other' ? 'Other' : rawVendor
    agents.devin = {
      vendor,
      family: typeof rec.family === 'string' && rec.family.trim() ? rec.family.trim() : agents.devin.family,
      model,
      ...(speed ? { speed } : {}),
      fast
    }
  }

  return agents
}

const KNOWN_CONFIG_TOP_KEYS = new Set<string>([
  'revision',
  'version',
  'defaultAgent',
  'reviewers',
  'agentOrder',
  'primaryAgents',
  'activePreset',
  'devinLaunchHook',
  'reviewPolicy',
  'agents',
  'presets'
])

const FORBIDDEN_EXTRA_KEYS = new Set<string>(['__proto__', 'constructor', 'prototype'])

/**
 * L4: Shared strict runtime schema validator used by BOTH readConfigFile and writeConfig
 * so worker writes can never persist a self-locking config rejected on subsequent reads.
 */
export function validateConfigObject(data: unknown): asserts data is Record<string, unknown> {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw Error('Config root must be a JSON object')
  }
  const obj = data as Record<string, unknown>
  for (const key of ['agents', 'presets', 'reviewPolicy']) {
    if (key in obj && (!obj[key] || typeof obj[key] !== 'object' || Array.isArray(obj[key]))) {
      throw Error(`Invalid format for "${key}"`)
    }
  }
  if (obj.reviewers !== undefined && (!Array.isArray(obj.reviewers) || !obj.reviewers.every(isAgentId))) {
    throw Error('Reviewers list contains an unrecognized agent; check the config file')
  }
  if (!Array.isArray(obj.reviewers) || obj.reviewers.length === 0) {
    if (obj.defaultAgent !== undefined && !isAgentId(obj.defaultAgent)) {
      throw Error('Default agent is unavailable; explicitly select a replacement')
    }
  } else if (obj.defaultAgent !== undefined && !isAgentId(obj.defaultAgent)) {
    throw Error('Default agent is unrecognized')
  }
  if (obj.revision !== undefined && (!Number.isSafeInteger(obj.revision) || (obj.revision as number) < 0)) {
    throw Error('Invalid config revision number')
  }
  if (obj.version !== undefined && (typeof obj.version !== 'number' || !Number.isFinite(obj.version) || obj.version < 1)) {
    throw Error('Invalid config version number')
  }
  if (obj.devinLaunchHook !== undefined && typeof obj.devinLaunchHook !== 'boolean') {
    throw Error('Invalid devinLaunchHook flag')
  }
  for (const layoutKey of ['primaryAgents', 'agentOrder'] as const) {
    const val = obj[layoutKey]
    if (val !== undefined && (!Array.isArray(val) || !val.every(isAgentId))) {
      throw Error(`Invalid agent list for "${layoutKey}"`)
    }
  }
  for (const [id, value] of Object.entries(asRecord(obj.agents))) {
    if (!isAgentId(id)) continue
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw Error(`Corrupted agent config for "${id}"`)
    }
    const entry = asRecord(value)
    if ('model' in entry && (typeof entry.model !== 'string' || !entry.model.trim())) {
      throw Error(`Corrupted model config for "${id}"`)
    }
    if ('effort' in entry && entry.effort !== undefined && typeof entry.effort !== 'string') {
      throw Error(`Corrupted effort config for "${id}"`)
    }
    if ('speed' in entry && entry.speed !== undefined && typeof entry.speed !== 'string') {
      throw Error(`Corrupted speed config for "${id}"`)
    }
    if ('fast' in entry && entry.fast !== undefined && typeof entry.fast !== 'boolean') {
      throw Error(`Corrupted fast flag for "${id}"`)
    }
    if (id === 'devin') {
      if ('vendor' in entry && (typeof entry.vendor !== 'string' || !entry.vendor.trim())) {
        throw Error('Corrupted vendor config for "devin"')
      }
      if ('family' in entry && (typeof entry.family !== 'string' || !entry.family.trim())) {
        throw Error('Corrupted family config for "devin"')
      }
    }
  }
  for (const [presetKey, presetVal] of Object.entries(asRecord(obj.presets))) {
    if (!presetVal || typeof presetVal !== 'object' || Array.isArray(presetVal)) {
      throw Error(`Corrupted preset "${presetKey}"`)
    }
    const presetRec = asRecord(presetVal)
    if (presetRec.agents !== undefined) {
      if (!presetRec.agents || typeof presetRec.agents !== 'object' || Array.isArray(presetRec.agents)) {
        throw Error(`Corrupted agents map in preset "${presetKey}"`)
      }
      for (const [id, value] of Object.entries(asRecord(presetRec.agents))) {
        if (!isAgentId(id)) continue
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
          throw Error(`Corrupted agent config for "${id}" in preset "${presetKey}"`)
        }
        const entry = asRecord(value)
        if ('model' in entry && (typeof entry.model !== 'string' || !entry.model.trim())) {
          throw Error(`Corrupted model config for "${id}" in preset "${presetKey}"`)
        }
      }
    }
  }
}

export function normalizeConfig(raw: unknown): CrConfig {
  const fallback = createDefaultConfig()
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fallback
  const obj = raw as Record<string, unknown>

  const defaultAgent = isAgentId(obj.defaultAgent) ? obj.defaultAgent : fallback.defaultAgent
  const devinLaunchHook =
    typeof obj.devinLaunchHook === 'boolean' ? obj.devinLaunchHook : fallback.devinLaunchHook

  const agents = normalizeChoices(obj.agents, fallback.agents)
  const stored = asRecord(obj.presets)
  const presets: CrConfig['presets'] = Object.create(null)
  for (const key of new Set([...Object.keys(fallback.presets), ...Object.keys(stored)])) {
    const base = Object.hasOwn(fallback.presets, key) ? fallback.presets[key] : fallback.presets.balanced
    const saved = asRecord(stored[key])
    presets[key] = {
      label: typeof saved.label === 'string' ? saved.label : base.label,
      description: typeof saved.description === 'string' ? saved.description : base.description,
      agents: normalizeChoices(saved.agents, base.agents)
    }
  }
  const layout = normalizeAgentLayout(obj.primaryAgents, obj.agentOrder)
  const reviewerState = normalizeReviewers(obj.reviewers, layout.agentOrder, defaultAgent)
  const reviewPolicy = normalizeReviewPolicy(obj.reviewPolicy)

  // L13: Preserve valid schema version (>= 1) and any unknown top-level extension fields for forward compatibility.
  const preservedVersion =
    typeof obj.version === 'number' && Number.isFinite(obj.version) && obj.version >= 1
      ? obj.version
      : fallback.version

  const unknownExtras: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(obj)) {
    if (!KNOWN_CONFIG_TOP_KEYS.has(k) && !FORBIDDEN_EXTRA_KEYS.has(k)) {
      unknownExtras[k] = v
    }
  }

  return {
    ...unknownExtras,
    ...fallback,
    version: preservedVersion,
    revision: Number.isSafeInteger(obj.revision) && Number(obj.revision) >= 0 ? Number(obj.revision) : 0,
    presets,
    defaultAgent: reviewerState.defaultAgent,
    reviewers: reviewerState.reviewers,
    agentOrder: layout.agentOrder,
    primaryAgents: layout.primaryAgents,
    activePreset: typeof obj.activePreset === "string" && (obj.activePreset === "custom" || Object.hasOwn(presets, obj.activePreset)) ? obj.activePreset : fallback.activePreset,
    devinLaunchHook,
    reviewPolicy,
    agents
  } as CrConfig
}

export function readConfigFile(configPath = getConfigPath()): { config: CrConfig; etag: string } {
  try {
    let raw: string
    try {
      raw = fs.readFileSync(configPath, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT' || fs.lstatSync(configPath, { throwIfNoEntry: false })) throw err
      return { config: createDefaultConfig(), etag: 'missing' }
    }
    const data = JSON.parse(raw)
    validateConfigObject(data)
    return { config: normalizeConfig(data), etag: createHash('sha256').update(raw).digest('hex') }
  } catch (err) {
    throw Error(`Unable to read config ${configPath}. Fix the JSON or file permissions and refresh; the original file was preserved. ${String(err)}`)
  }
}

export const CONFIG_LOCK_TTL_MS = 15_000

export function writeConfig(config: CrConfig, expectedEtag: string, configPath = getConfigPath()) {
  const next = { ...config, revision: Math.max(Date.now() * 1000, config.revision + 1) }
  // L4: Enforce the exact same schema check before touching disk so invalid writes fail closed.
  validateConfigObject(next)
  fs.mkdirSync(path.dirname(configPath), { recursive: true })
  const lockPath = configPath + '.lock'
  const lock = tryAcquireExclusiveLock(lockPath, CONFIG_LOCK_TTL_MS)
  if (!lock) {
    throw Error(`Could not acquire config write lock. Wait for other writers to finish and refresh.`)
  }
  const temp = configPath + '.tmp-' + randomUUID()
  try {
    const raw = JSON.stringify(next, null, 2) + '\n'
    fs.writeFileSync(temp, raw, { flag: 'wx', mode: 0o600 })
    if (readConfigFile(configPath).etag !== expectedEtag) throw Error('Config was modified externally. Refresh and retry.')
    fs.renameSync(temp, configPath)
    return { config: next, etag: createHash('sha256').update(raw).digest('hex') }
  } finally {
    try { fs.rmSync(temp, { force: true }) } finally { lock.release() }
  }
}

export function formatAgentSummary(choice: AgentModelChoice): string {
  const parts: string[] = []
  if (choice.effort) parts.push(choice.effort)
  const speedLabel = formatSpeedBadgeLabel(choice.speed)
  if (speedLabel && !inferSpeedFromModelId(choice.model)) {
    parts.push(speedLabel)
  }
  const shortModel = choice.model.includes('/') ? choice.model.split('/').pop() ?? choice.model : choice.model
  return parts.length > 0 ? `${shortModel} (${parts.join(' · ')})` : shortModel
}

const TOOLTIP_I18N: Record<
  SupportedUiLocale,
  {
    none: string
    noneShort: string
    joint: (n: number, list: string) => string
    single: (agent: string) => string
    otherVendor: string
    rounds: (n: number, autoPass: boolean) => string
    hint: string
  }
> = {
  en: {
    none: 'No reviewers selected',
    noneShort: 'None',
    joint: (n, list) => `Joint reviewers (${n}): ${list}`,
    single: (a) => `Default reviewer: ${a}`,
    otherVendor: 'Other',
    rounds: (n, ok) => `Max rounds: ${n} (${ok ? 'auto-pass if no Medium/High' : 'manual sign-off required'})`,
    hint: 'Click to toggle the ReviewDock sidebar panel'
  },
  zh: {
    none: '当前未选中任何评审代理',
    noneShort: '未选',
    joint: (n, list) => `联合评审代理（${n}）：${list}`,
    single: (a) => `默认评审代理：${a}`,
    otherVendor: '其他',
    rounds: (n, ok) => `最大评审轮数：${n} 轮（${ok ? '无中高危自动通过' : '低优建议需人工确认'}）`,
    hint: '点击打开或关闭右侧 ReviewDock 面板'
  },
  'zh-Hant': {
    none: '目前未選取任何評審代理',
    noneShort: '未選',
    joint: (n, list) => `聯合評審代理（${n}）：${list}`,
    single: (a) => `預設評審代理：${a}`,
    otherVendor: '其他',
    rounds: (n, ok) => `最大評審輪數：${n} 輪（${ok ? '無中高危自動通過' : '低優建議須人工確認'}）`,
    hint: '點擊開啟或關閉右側 ReviewDock 面板'
  },
  ja: {
    none: 'レビュー担当が選択されていません',
    noneShort: '未選択',
    joint: (n, list) => `合同レビュー担当 (${n}): ${list}`,
    single: (a) => `既定のレビュー担当: ${a}`,
    otherVendor: 'その他',
    rounds: (n, ok) => `最大ラウンド数: ${n} 回（${ok ? '中・高問題なしで自動承認' : '低優先度も手動確認'}）`,
    hint: 'クリックして右側の ReviewDock パネルを開閉'
  },
  ko: {
    none: '선택된 리뷰어가 없습니다',
    noneShort: '없음',
    joint: (n, list) => `합동 리뷰어 (${n}): ${list}`,
    single: (a) => `기본 리뷰어: ${a}`,
    otherVendor: '기타',
    rounds: (n, ok) => `최대 라운드: ${n}회 (${ok ? '중/고위험 없으면 자동 통과' : '저위험도 수동 확인'})`,
    hint: '클릭하여 오른쪽 ReviewDock 패널 열기/닫기'
  },
  es: {
    none: 'Ningún revisor seleccionado',
    noneShort: 'Ninguno',
    joint: (n, list) => `Revisores conjuntos (${n}): ${list}`,
    single: (a) => `Revisor predeterminado: ${a}`,
    otherVendor: 'Otros',
    rounds: (n, ok) => `Rondas máx.: ${n} (${ok ? 'aprobación auto sin Medium/High' : 'requiere confirmación'})`,
    hint: 'Haz clic para abrir o cerrar el panel lateral de ReviewDock'
  },
  fr: {
    none: 'Aucun réviseur sélectionné',
    noneShort: 'Aucun',
    joint: (n, list) => `Réviseurs conjoints (${n}) : ${list}`,
    single: (a) => `Réviseur par défaut : ${a}`,
    otherVendor: 'Autres',
    rounds: (n, ok) => `Tours max : ${n} (${ok ? 'validation auto sans Medium/High' : 'validation manuelle requise'})`,
    hint: 'Cliquer pour afficher ou masquer le panneau ReviewDock'
  },
  pt: {
    none: 'Nenhum revisor selecionado',
    noneShort: 'Nenhum',
    joint: (n, list) => `Revisores conjuntos (${n}): ${list}`,
    single: (a) => `Revisor padrão: ${a}`,
    otherVendor: 'Outros',
    rounds: (n, ok) => `Máx. rodadas: ${n} (${ok ? 'aprovar auto sem Medium/High' : 'confirmação manual necessária'})`,
    hint: 'Clique para abrir ou fechar o painel lateral ReviewDock'
  },
  ru: {
    none: 'Ревьюеры не выбраны',
    noneShort: 'Нет',
    joint: (n, list) => `Совместные ревьюеры (${n}): ${list}`,
    single: (a) => `Ревьюер по умолчанию: ${a}`,
    otherVendor: 'Другие',
    rounds: (n, ok) => `Макс. раундов: ${n} (${ok ? 'автопропуск без Medium/High' : 'требуется подтверждение'})`,
    hint: 'Нажмите, чтобы открыть или скрыть панель ReviewDock'
  },
  tr: {
    none: 'Seçili inceleyici yok',
    noneShort: 'Yok',
    joint: (n, list) => `Ortak inceleyiciler (${n}): ${list}`,
    single: (a) => `Varsayılan inceleyici: ${a}`,
    otherVendor: 'Diğer',
    rounds: (n, ok) => `Maks. tur: ${n} (${ok ? 'Medium/High yoksa otomatik geç' : 'manuel onay gerekli'})`,
    hint: 'ReviewDock yan panelini açmak veya kapatmak için tıklayın'
  },
  de: {
    none: 'Keine Prüfer ausgewählt',
    noneShort: 'Keine',
    joint: (n, list) => `Gemeinsame Prüfer (${n}): ${list}`,
    single: (a) => `Standard-Prüfer: ${a}`,
    otherVendor: 'Sonstige',
    rounds: (n, ok) => `Max. Runden: ${n} (${ok ? 'Auto-Freigabe ohne Medium/High' : 'manuelle Bestätigung nötig'})`,
    hint: 'Klicken, um die ReviewDock-Seitenleiste umzuschalten'
  }
}

export function formatStatusSummary(config: CrConfig, uiLocale: SupportedUiLocale = 'en'): { text: string; tooltip: string } {
  const reviewers = config.reviewers
  const dict = TOOLTIP_I18N[uiLocale] ?? TOOLTIP_I18N.en
  const sep = uiLocale === 'zh' || uiLocale === 'zh-Hant' ? '、' : ', '
  let text: string
  let firstLine: string
  if (reviewers.length === 0) {
    text = `ReviewDock · ${dict.noneShort}`
    firstLine = dict.none
  } else if (reviewers.length > 1) {
    text = `ReviewDock (${reviewers.length}) · ${reviewers.join('+')}`
    firstLine = dict.joint(reviewers.length, reviewers.join(sep))
  } else {
    const agent = reviewers[0]
    const summary =
      agent === 'devin'
        ? config.agents.devin.model
        : formatAgentSummary(config.agents[agent])
    text = `ReviewDock · ${agent} · ${summary}`
    firstLine = dict.single(agent)
  }
  const devinVendor = config.agents.devin.vendor === 'Other' ? dict.otherVendor : config.agents.devin.vendor
  const tooltip = [
    firstLine,
    `Codex: ${formatAgentSummary(config.agents.codex)}`,
    `Devin: ${devinVendor} / ${config.agents.devin.model}`,
    dict.rounds(config.reviewPolicy.maxRounds, config.reviewPolicy.allowPassAtMaxRoundsWithoutMediumOrHigh),
    dict.hint
  ].join('\n')
  return { text, tooltip }
}
