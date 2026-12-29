import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { renameSyncWithRetry, tryAcquireExclusiveLock } from './lock'
import {
  buildPairedRemoteWorkspaceKey,
  isHostNamespacedWorkspaceKey,
  isPairedRemoteHostId,
  normalizeRemoteWorkspacePath
} from './runner/remote-host'
import type {
  AgentId,
  AgentModelChoice,
  AgentModelSelection,
  CatalogModel,
  CatalogSpeedOption,
  CrCatalog,
  CrConfig,
  CrExtraSlot,
  CrReviewPolicy,
  CrTargetHostPlatform,
  CrWorkspaceProfile,
  CrWorkspaceProfileSource,
  DevinEffortOption,
  DevinModelChoice,
  DevinModelGroup,
  LaunchSettings,
  ReviewerSlotId,
  ReviewMode,
  ReviewScopeMode,
  StandardAgentId,
  SupportedUiLocale
} from './protocol'

export const MIN_REVIEW_ROUNDS = 1
export const MAX_REVIEW_ROUNDS = 20
export const DEFAULT_MAX_REVIEW_ROUNDS = 3
export const DEFAULT_REVIEW_MODE: ReviewMode = 'code'
export const REVIEW_MODES: readonly ReviewMode[] = ['code', 'architecture']
export const DEFAULT_REVIEW_SCOPE: ReviewScopeMode = 'auto'
export const REVIEW_SCOPE_MODES: readonly ReviewScopeMode[] = ['auto', 'uncommitted', 'branch', 'last-commit', 'full-repo', 'conversation']
export const MAX_WORKSPACE_PROFILES = 200
export const MAX_BOT_TARGETS = 100
export const BOT_CHAT_TARGET_KEY = '__bot_chat__' as const
export const MAX_WORKSPACE_FOCUS_CHARS = 4000
export const MAX_EXTRA_SLOTS_PER_AGENT = 3
export const MAX_TOTAL_EXTRA_SLOTS = 12
export const EXTRA_SLOT_ID_RE = /^(codex|claude|devin|antigravity|pi|mimo-code|cursor|opencode)__([2-9]|[1-9]\d)$/
const FORBIDDEN_EXTRA_KEYS = new Set<string>(['__proto__', 'constructor', 'prototype'])

export function isReviewMode(value: unknown): value is ReviewMode {
  return typeof value === 'string' && REVIEW_MODES.includes(value as ReviewMode)
}

export function normalizeReviewMode(value: unknown, fallback: ReviewMode = DEFAULT_REVIEW_MODE): ReviewMode {
  return isReviewMode(value) ? value : fallback
}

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

export const LATEST_TRACKABLE_AGENTS: readonly AgentId[] = [
  'codex',
  'claude',
  'antigravity',
  'mimo-code',
  'devin'
]

export const CLIENT_ROUTED_AGENTS: readonly StandardAgentId[] = [
  'cursor',
  'pi',
  'opencode'
]

export function isLatestTrackableAgent(agent: AgentId): boolean {
  return LATEST_TRACKABLE_AGENTS.includes(agent)
}

export function isClientRoutedAgent(agent: AgentId): agent is 'cursor' | 'pi' | 'opencode' {
  return CLIENT_ROUTED_AGENTS.includes(agent as StandardAgentId)
}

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
    reviewMode: DEFAULT_REVIEW_MODE,
    reviewPolicy: {
      maxRounds: DEFAULT_MAX_REVIEW_ROUNDS,
      allowPassAtMaxRoundsWithoutMediumOrHigh: true,
      autoFixAndReReview: true,
      fixWithReviewer: false,
      allowDirectFixAndReReview: true,
      autoCloseCompletedSessions: true,
      reviewScope: DEFAULT_REVIEW_SCOPE
    },
    agents: {
      codex: { model: 'gpt-6.3-astra', effort: 'high', followLatest: true },
      devin: { vendor: 'Claude', family: 'Claude Fable 5.2', model: 'claude-fable-5-2-high', fast: false, followLatest: true },
      claude: { model: 'claude-opus-5-5', effort: 'high', followLatest: true },
      antigravity: { model: 'gemini-4-neon', effort: 'high', followLatest: true },
      pi: { model: 'default' },
      'mimo-code': { model: 'xiaomi/mimo-v2.6-pro', followLatest: true },
      cursor: { model: 'default' },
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
          cursor: { model: 'default' },
          opencode: { model: 'default' }
        }
      },
      balanced: {
        label: 'Balanced',
        description: 'Daily driver',
        agents: {
          codex: { model: 'gpt-6.3-astra', effort: 'high', followLatest: true },
          devin: { vendor: 'Claude', family: 'Claude Fable 5.2', model: 'claude-fable-5-2-high', fast: false, followLatest: true },
          claude: { model: 'claude-opus-5-5', effort: 'high', followLatest: true },
          antigravity: { model: 'gemini-4-neon', effort: 'high', followLatest: true },
          pi: { model: 'default' },
          'mimo-code': { model: 'xiaomi/mimo-v2.6-pro', followLatest: true },
          cursor: { model: 'default' },
          opencode: { model: 'default' }
        }
      },
      deep: {
        label: 'Deep',
        description: 'Thorough audit',
        agents: {
          codex: { model: 'gpt-6.3-astra', effort: 'ultra', followLatest: true },
          devin: { vendor: 'Claude', family: 'Claude Fable 5.2', model: 'claude-fable-5-2-xhigh', fast: false, followLatest: true },
          claude: { model: 'claude-opus-5-5', effort: 'max', followLatest: true },
          antigravity: { model: 'gemini-4-neon', effort: 'xhigh', followLatest: true },
          pi: { model: 'default' },
          'mimo-code': { model: 'xiaomi/mimo-v2.6-pro', followLatest: true },
          cursor: { model: 'default' },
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

export type ParsedReviewerSlotId = {
  slotId: ReviewerSlotId
  baseAgent: AgentId
  instanceNumber: number
  isExtra: boolean
}

export function parseReviewerSlotId(id: string): ParsedReviewerSlotId | null {
  if (typeof id !== 'string') return null
  if (isAgentId(id)) {
    return { slotId: id, baseAgent: id, instanceNumber: 1, isExtra: false }
  }
  const match = id.match(EXTRA_SLOT_ID_RE)
  if (!match) return null
  const baseAgent = match[1] as AgentId
  const instanceNumber = Number(match[2])
  if (!Number.isSafeInteger(instanceNumber) || instanceNumber < 2 || instanceNumber > 99) return null
  return { slotId: id, baseAgent, instanceNumber, isExtra: true }
}

export function isValidReviewerSlotId(id: unknown): id is ReviewerSlotId {
  return typeof id === 'string' && parseReviewerSlotId(id) !== null
}

export function isExtraSlotId(slotId: string): boolean {
  return parseReviewerSlotId(slotId)?.isExtra === true
}

export function baseAgentOf(slotId: string): AgentId {
  return parseReviewerSlotId(slotId)?.baseAgent ?? DEFAULT_AGENT_ORDER[0]
}

export function slotKeyOf(entry: { slotId?: ReviewerSlotId; agent: AgentId }): ReviewerSlotId {
  return entry.slotId && isValidReviewerSlotId(entry.slotId) ? entry.slotId : entry.agent
}

export function isKnownSlotInConfig(config: Pick<CrConfig, 'extraSlots'>, slotId: unknown): slotId is ReviewerSlotId {
  if (typeof slotId !== 'string') return false
  if (isAgentId(slotId)) return true
  if (!isExtraSlotId(slotId)) return false
  return Boolean(config.extraSlots && Object.hasOwn(config.extraSlots, slotId))
}

export function nextExtraSlotId(
  baseAgent: AgentId,
  existingExtraSlots?: Record<string, CrExtraSlot>
): string | null {
  if (!isAgentId(baseAgent)) return null
  const existing = existingExtraSlots && typeof existingExtraSlots === 'object' ? existingExtraSlots : {}
  let total = 0
  let forAgent = 0
  const usedNumbers = new Set<number>()
  for (const key of Object.keys(existing)) {
    if (FORBIDDEN_EXTRA_KEYS.has(key)) continue
    const parsed = parseReviewerSlotId(key)
    if (!parsed || !parsed.isExtra) continue
    total++
    if (parsed.baseAgent === baseAgent) {
      forAgent++
      usedNumbers.add(parsed.instanceNumber)
    }
  }
  if (total >= MAX_TOTAL_EXTRA_SLOTS || forAgent >= MAX_EXTRA_SLOTS_PER_AGENT) return null
  for (let n = 2; n <= 99; n++) {
    if (!usedNumbers.has(n)) return `${baseAgent}__${n}`
  }
  return null
}

export function getSlotChoice(config: CrConfig, slotId: ReviewerSlotId): AgentModelSelection | undefined {
  const parsed = parseReviewerSlotId(slotId)
  if (!parsed) return undefined
  if (!parsed.isExtra) return config.agents[parsed.baseAgent]
  if (config.extraSlots && Object.hasOwn(config.extraSlots, slotId)) {
    return config.extraSlots[slotId]?.choice
  }
  return undefined
}

const AGENT_DISPLAY_NAMES: Record<AgentId, string> = {
  codex: 'Codex',
  claude: 'Claude',
  devin: 'Devin',
  antigravity: 'Antigravity',
  pi: 'Pi',
  'mimo-code': 'MiMo Code',
  cursor: 'Cursor',
  opencode: 'OpenCode'
}

const BARE_MODEL_ALIASES = new Set(['opus', 'sonnet', 'haiku', 'default', 'auto'])

const EFFORT_RANK_MAP = new Map<string, number>([
  ['none', 0],
  ['off', 0],
  ['default', 1],
  ['minimal', 2],
  ['low', 3],
  ['medium', 4],
  ['high', 5],
  ['xhigh', 6],
  ['extra-high', 6],
  ['max', 7],
  ['ultra', 8],
  ['persistent', 9]
])

function extractModelDateCode(text: string): number {
  const full = text.match(/(?:^|[\s/_-])(20\d{6})(?=$|[\s/_-])/i)
  if (full) return Number(full[1])
  const mmdd = text.match(/(?:^|[\s/_-])((?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01]))(?=$|[\s/_-])/i)
  if (mmdd) return Number(mmdd[1])
  return 0
}

function extractModelVersionTuple(text: string): [number, number, number] {
  const cleaned = text
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\b\d+(?:\.\d+)?[bmk]\b/gi, ' ')
    .replace(/(?:^|[\s/_-])20\d{6}(?=$|[\s/_-])/g, ' ')
    .replace(/(?:^|[\s/_-])(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])(?=$|[\s/_-])/g, ' ')
  const m = cleaned.match(/(?:^|[\s/_-]|[a-z])(\d{1,2})(?:[.\-p](\d{1,2})(?:[.\-](\d{1,2}))?)?(?=$|[\s/_-]|[^0-9a-z])/i)
  if (!m) return [0, 0, 0]
  return [Number(m[1]) || 0, Number(m[2]) || 0, Number(m[3]) || 0]
}

function extractModelTierWeight(text: string): number {
  const lower = text.toLowerCase()
  if (/\borchestrator\b|\badaptive\b|\bslow\b/.test(lower)) return 0
  if (/\bfable\b/.test(lower)) return 5
  if (/\b(?:opus|astra|neon|ultra|pro)\b/.test(lower)) return 4
  if (/\b(?:haiku|flash|mini|nano|argon|luna|lightning)\b/.test(lower)) return 1
  if (/\b(?:sonnet|sol|terra|carbon|hydrogen|helium|super)\b/.test(lower)) return 2
  return 3
}

function isBareAliasOrOrchestrator(model: Pick<CatalogModel, 'id' | 'label'>): boolean {
  const idLower = model.id.trim().toLowerCase()
  if (BARE_MODEL_ALIASES.has(idLower)) return true
  if (/\borchestrator\b/i.test(idLower) || /\borchestrator\b/i.test(model.label)) return true
  return false
}

function compareVersionTuplesDesc(a: [number, number, number], b: [number, number, number]): number {
  if (b[0] !== a[0]) return b[0] - a[0]
  if (b[1] !== a[1]) return b[1] - a[1]
  return b[2] - a[2]
}

export function rankDevinFamiliesForVendor(
  vendor: string,
  families: readonly DevinModelGroup[]
): DevinModelGroup[] {
  if (!Array.isArray(families) || families.length <= 1) return [...families]
  const canonicalVendor = vendor === '其他' ? 'Other' : vendor.trim()
  if (canonicalVendor === 'Other') {
    return [...families]
  }
  const isClaude = canonicalVendor.toLowerCase() === 'claude'
  const decorated = families.map((group, idx) => {
    const sampleId = group.efforts?.[0]?.id ?? ''
    const ver = extractModelVersionTuple(group.family)
    const effectiveVer: [number, number, number] =
      ver[0] === 0 && ver[1] === 0 && sampleId ? extractModelVersionTuple(sampleId) : ver
    const date = extractModelDateCode(group.family) || extractModelDateCode(sampleId)
    const tier = extractModelTierWeight(group.family)
    return { group, idx, ver: effectiveVer, date, tier }
  })
  decorated.sort((a, b) => {
    if (isClaude) {
      // Preserve Devin's official Claude flagship tier hierarchy within each major generation
      // (e.g., Claude Fable 5.2 ahead of Claude Opus 5.6, while sorting 5.x above 4.x and 5.6 above 5.5).
      if (b.ver[0] !== a.ver[0]) return b.ver[0] - a.ver[0]
      if (b.tier !== a.tier) return b.tier - a.tier
      if (b.ver[1] !== a.ver[1]) return b.ver[1] - a.ver[1]
      if (b.ver[2] !== a.ver[2]) return b.ver[2] - a.ver[2]
      if (b.date !== a.date) return b.date - a.date
      return a.idx - b.idx
    }
    const vCmp = compareVersionTuplesDesc(a.ver, b.ver)
    if (vCmp !== 0) return vCmp
    if (b.date !== a.date) return b.date - a.date
    if (b.tier !== a.tier) return b.tier - a.tier
    return a.idx - b.idx
  })
  return decorated.map((d) => d.group)
}

export function rankStandardModels(
  agent: StandardAgentId,
  models: readonly CatalogModel[],
  configuredModelId?: string
): CatalogModel[] {
  if (!Array.isArray(models) || models.length <= 1) return [...models]
  if (agent === 'codex' || agent === 'claude' || agent === 'antigravity') {
    return [...models]
  }
  if (agent === 'cursor') {
    return [...models]
  }
  const cfgLower = typeof configuredModelId === 'string' ? configuredModelId.trim().toLowerCase() : ''
  const decorated = models.map((model, idx) => {
    const idLower = model.id.trim().toLowerCase()
    const isDefaultSpecial = idLower === 'default' || idLower === 'auto'
    const isConfigured = Boolean(cfgLower && idLower === cfgLower)
    const tail = model.id.includes('/') ? model.id.split('/').pop() ?? model.id : model.id
    const ver = extractModelVersionTuple(tail)
    const date = extractModelDateCode(tail) || extractModelDateCode(model.label)
    const tier = extractModelTierWeight(`${tail} ${model.label}`)
    return { model, idx, isDefaultSpecial, isConfigured, ver, date, tier }
  })
  decorated.sort((a, b) => {
    if (a.isDefaultSpecial !== b.isDefaultSpecial) return a.isDefaultSpecial ? -1 : 1
    if (agent === 'pi' || agent === 'opencode') {
      if (a.isConfigured !== b.isConfigured) return a.isConfigured ? -1 : 1
    }
    const vCmp = compareVersionTuplesDesc(a.ver, b.ver)
    if (vCmp !== 0) return vCmp
    if (b.date !== a.date) return b.date - a.date
    if (b.tier !== a.tier) return b.tier - a.tier
    return a.idx - b.idx
  })
  return decorated.map((d) => d.model)
}

function pickCompatibleStandardEffort(
  efforts: readonly unknown[],
  preferredEffort?: string,
  modelDefaultEffort?: string
): string | undefined {
  if (!Array.isArray(efforts) || efforts.length === 0) return undefined
  const validEfforts = efforts.filter((e): e is string => typeof e === 'string' && e.trim().length > 0)
  if (validEfforts.length === 0) return undefined
  if (preferredEffort && validEfforts.includes(preferredEffort)) return preferredEffort
  if (preferredEffort) {
    const targetRank = EFFORT_RANK_MAP.get(preferredEffort.trim().toLowerCase())
    if (targetRank !== undefined) {
      let best: string | undefined
      let bestDist = Infinity
      let bestRank = -1
      for (const e of validEfforts) {
        const rank = EFFORT_RANK_MAP.get(e.trim().toLowerCase())
        if (rank === undefined) continue
        const dist = Math.abs(rank - targetRank)
        if (dist < bestDist || (dist === bestDist && rank > bestRank)) {
          best = e
          bestDist = dist
          bestRank = rank
        }
      }
      if (best) return best
    }
  }
  if (modelDefaultEffort && validEfforts.includes(modelDefaultEffort)) return modelDefaultEffort
  if (validEfforts.includes('high')) return 'high'
  if (validEfforts.includes('medium')) return 'medium'
  return validEfforts[0]
}

function matchCompatibleSpeedOption(
  speeds: readonly CatalogSpeedOption[] | undefined,
  currentChoice?: Partial<AgentModelChoice>
): CatalogSpeedOption | undefined {
  if (!Array.isArray(speeds) || speeds.length === 0 || !currentChoice) return undefined
  const rawTier = typeof currentChoice.serviceTier === 'string' ? currentChoice.serviceTier.trim().toLowerCase() : ''
  if (rawTier && rawTier !== 'default') {
    const byTier = speeds.find(
      (s) => s.kind === 'serviceTier' && typeof s.serviceTier === 'string' && s.serviceTier.trim().toLowerCase() === rawTier
    )
    if (byTier) return byTier
  }
  const rawSpeed = typeof currentChoice.speed === 'string' ? currentChoice.speed.trim().toLowerCase() : ''
  if (rawSpeed && rawSpeed !== 'standard' && rawSpeed !== 'default') {
    const byVal = speeds.find((s) => s.value.toLowerCase() === rawSpeed)
    if (byVal) return byVal
    if (isFastSpeedValue(rawSpeed)) {
      const byFast = speeds.find((s) => isFastSpeedValue(s.value))
      if (byFast) return byFast
    }
  }
  if (currentChoice.fast === true) {
    return speeds.find((s) => isFastSpeedValue(s.value)) ?? speeds[0]
  }
  return undefined
}

function pickCompatibleDevinEffort(
  efforts: readonly DevinEffortOption[],
  preferredModelId?: string
): DevinEffortOption | undefined {
  if (!Array.isArray(efforts) || efforts.length === 0) return undefined
  const suffixMatch = typeof preferredModelId === 'string' ? preferredModelId.trim().match(SLOT_EFFORT_SUFFIX_RE) : null
  const desiredToken = suffixMatch?.[1]?.toLowerCase()
  if (desiredToken) {
    const exact = efforts.find((e) => typeof e?.label === 'string' && e.label.trim().toLowerCase() === desiredToken)
    if (exact) return exact
    const targetRank = EFFORT_RANK_MAP.get(desiredToken)
    if (targetRank !== undefined) {
      let best: DevinEffortOption | undefined
      let bestDist = Infinity
      let bestRank = -1
      for (const e of efforts) {
        if (typeof e?.label !== 'string') continue
        const rank = EFFORT_RANK_MAP.get(e.label.trim().toLowerCase())
        if (rank === undefined) continue
        const dist = Math.abs(rank - targetRank)
        if (dist < bestDist || (dist === bestDist && rank > bestRank)) {
          best = e
          bestDist = dist
          bestRank = rank
        }
      }
      if (best) return best
    }
  }
  return (
    efforts.find((e) => typeof e?.label === 'string' && e.label.trim().toLowerCase() === 'high') ??
    efforts.find((e) => typeof e?.label === 'string' && e.label.trim().toLowerCase() === 'medium') ??
    efforts[0]
  )
}

export function resolveLatestStandardModel(
  agent: StandardAgentId,
  catalog: CrCatalog
): CatalogModel | undefined {
  const rawModels = catalog.agents?.[agent] ?? []
  if (rawModels.length === 0) return undefined
  if (agent === 'mimo-code') {
    const ranked = rankStandardModels(agent, rawModels, catalog.configuredModels?.[agent])
    return ranked.find((m) => !isBareAliasOrOrchestrator(m)) ?? ranked[0]
  }
  const nonAlias = rawModels.filter((m) => !isBareAliasOrOrchestrator(m))
  const explicitDefault = nonAlias.find((m) => m.isDefault === true)
  if (explicitDefault) return explicitDefault
  return nonAlias[0] ?? rawModels[0]
}

export function resolveLatestChoiceForAgent(
  agent: AgentId,
  catalog: CrCatalog,
  currentChoice?: AgentModelSelection
): AgentModelSelection {
  if (agent === 'devin') {
    const devCur = currentChoice as Partial<DevinModelChoice> | undefined
    const rawVendor = typeof devCur?.vendor === 'string' && devCur.vendor.trim() ? devCur.vendor.trim() : 'Claude'
    const canonicalVendor = rawVendor === '其他' || rawVendor.toLowerCase() === 'other' ? 'Other' : rawVendor
    const vendors = catalog.devinVendors ?? []
    const vendorGroup =
      vendors.find((v) => v.vendor === canonicalVendor) ??
      vendors.find((v) => v.vendor.toLowerCase() === canonicalVendor.toLowerCase()) ??
      vendors[0]
    if (!vendorGroup || !Array.isArray(vendorGroup.models) || vendorGroup.models.length === 0) {
      const fb = createDefaultConfig().agents.devin
      return {
        ...fb,
        ...(devCur?.vendor ? { vendor: canonicalVendor } : {}),
        ...(devCur?.family ? { family: devCur.family } : {}),
        ...(devCur?.model ? { model: devCur.model } : {}),
        followLatest: true
      }
    }
    const rankedFamilies = rankDevinFamiliesForVendor(vendorGroup.vendor, vendorGroup.models)
    const topFamily = rankedFamilies.find((g) => Array.isArray(g.efforts) && g.efforts.length > 0) ?? rankedFamilies[0]
    const effortObj = pickCompatibleDevinEffort(topFamily.efforts, devCur?.model)
    if (!effortObj) {
      return {
        ...createDefaultConfig().agents.devin,
        vendor: vendorGroup.vendor,
        family: topFamily.family,
        followLatest: true
      }
    }
    const effortSpeeds: CatalogSpeedOption[] =
      effortObj.speeds && effortObj.speeds.length > 0
        ? effortObj.speeds
        : effortObj.fastId
          ? [{ value: 'fast', label: 'Fast', kind: 'variant', modelId: effortObj.fastId }]
          : []
    const matchedSpeed = matchCompatibleSpeedOption(effortSpeeds, {
      speed: devCur?.speed,
      fast: devCur?.fast
    })
    const model = matchedSpeed?.modelId ?? effortObj.id
    const speed = matchedSpeed?.value
    const fast = matchedSpeed ? isFastSpeedValue(matchedSpeed.value) : false
    return {
      vendor: vendorGroup.vendor,
      family: topFamily.family,
      model,
      ...(speed ? { speed } : {}),
      fast,
      followLatest: true
    }
  }

  if (isClientRoutedAgent(agent)) {
    return { model: 'default' }
  }

  const stdCur = currentChoice as Partial<AgentModelChoice> | undefined
  const targetModel = resolveLatestStandardModel(agent, catalog)
  if (!targetModel) {
    const fb = createDefaultConfig().agents[agent]
    return buildStandardChoice({
      model: stdCur?.model || fb.model,
      effort: stdCur?.effort ?? fb.effort,
      speed: stdCur?.speed,
      fast: stdCur?.fast,
      serviceTier: stdCur?.serviceTier,
      followLatest: true
    })
  }
  const effort = pickCompatibleStandardEffort(targetModel.efforts, stdCur?.effort, targetModel.defaultEffort)
  const matchedSpeed = matchCompatibleSpeedOption(targetModel.speeds, stdCur)
  let model = targetModel.id
  let speed: string | undefined
  let serviceTier: string | undefined
  let fast: boolean | undefined = typeof stdCur?.fast === 'boolean' ? false : undefined
  if (matchedSpeed) {
    if (matchedSpeed.kind === 'variant' && matchedSpeed.modelId) {
      model = matchedSpeed.modelId
    }
    speed = matchedSpeed.value
    fast = isFastSpeedValue(matchedSpeed.value)
    if (matchedSpeed.kind === 'serviceTier' && matchedSpeed.serviceTier) {
      serviceTier = matchedSpeed.serviceTier
    }
  }
  return buildStandardChoice({
    model,
    effort,
    speed,
    fast,
    serviceTier,
    followLatest: true
  })
}

export function resolveEffectiveSlotChoice(
  slotId: ReviewerSlotId,
  config: CrConfig,
  catalog?: CrCatalog
): AgentModelSelection {
  const base = baseAgentOf(slotId)
  const raw = getSlotChoice(config, slotId) ?? config.agents[base]
  if (!catalog || !raw || raw.followLatest !== true || !isLatestTrackableAgent(base)) {
    return raw
  }
  return resolveLatestChoiceForAgent(base, catalog, raw)
}

export function resolveAgentsMapWithCatalog(
  agents: CrConfig['agents'],
  catalog: CrCatalog
): { agents: CrConfig['agents']; changed: boolean } {
  let changed = false
  const nextAgents: CrConfig['agents'] = { ...agents }
  for (const id of STANDARD_AGENT_IDS) {
    const cur = agents[id]
    if (cur?.followLatest === true && isLatestTrackableAgent(id)) {
      const resolved = resolveLatestChoiceForAgent(id, catalog, cur) as AgentModelChoice
      if (JSON.stringify(resolved) !== JSON.stringify(cur)) {
        nextAgents[id] = resolved
        changed = true
      }
    }
  }
  const curDevin = agents.devin
  if (curDevin?.followLatest === true) {
    const resolvedDevin = resolveLatestChoiceForAgent('devin', catalog, curDevin) as DevinModelChoice
    if (JSON.stringify(resolvedDevin) !== JSON.stringify(curDevin)) {
      nextAgents.devin = resolvedDevin
      changed = true
    }
  }
  return { agents: changed ? nextAgents : agents, changed }
}

export function resolveConfigWithCatalog(
  config: CrConfig,
  catalog: CrCatalog
): { config: CrConfig; changed: boolean } {
  const resolvedMain = resolveAgentsMapWithCatalog(config.agents, catalog)
  let changed = resolvedMain.changed
  let nextExtraSlots = config.extraSlots
  if (config.extraSlots && typeof config.extraSlots === 'object') {
    const cloned: Record<string, CrExtraSlot> = {}
    let extraChanged = false
    for (const [slotId, entry] of Object.entries(config.extraSlots)) {
      if (!entry) continue
      if (entry.choice?.followLatest === true && isLatestTrackableAgent(entry.baseAgent)) {
        const resolvedChoice = resolveLatestChoiceForAgent(entry.baseAgent, catalog, entry.choice)
        if (JSON.stringify(resolvedChoice) !== JSON.stringify(entry.choice)) {
          cloned[slotId] = { ...entry, choice: resolvedChoice }
          extraChanged = true
          continue
        }
      }
      cloned[slotId] = entry
    }
    if (extraChanged) {
      nextExtraSlots = cloned
      changed = true
    }
  }
  if (!changed) return { config, changed: false }
  return {
    config: {
      ...config,
      agents: resolvedMain.agents,
      ...(nextExtraSlots ? { extraSlots: nextExtraSlots } : {})
    },
    changed: true
  }
}

export function syncAllFollowLatestMirrors(
  globalConfig: CrConfig,
  catalog: CrCatalog
): { config: CrConfig; changed: boolean } {
  const topResolved = resolveConfigWithCatalog(globalConfig, catalog)
  let changed = topResolved.changed
  let nextProfiles = globalConfig.workspaceProfiles
  if (globalConfig.workspaceProfiles && typeof globalConfig.workspaceProfiles === 'object') {
    const clonedProfiles: Record<string, CrWorkspaceProfile> = {}
    let profilesChanged = false
    for (const [key, profile] of Object.entries(globalConfig.workspaceProfiles)) {
      if (!profile) continue
      const resAgents = resolveAgentsMapWithCatalog(profile.agents, catalog)
      let extraChanged = false
      let nextExtra = profile.extraSlots
      if (profile.extraSlots && typeof profile.extraSlots === 'object') {
        const clonedExtra: Record<string, CrExtraSlot> = {}
        for (const [slotId, entry] of Object.entries(profile.extraSlots)) {
          if (!entry) continue
          if (entry.choice?.followLatest === true && isLatestTrackableAgent(entry.baseAgent)) {
            const resolvedChoice = resolveLatestChoiceForAgent(entry.baseAgent, catalog, entry.choice)
            if (JSON.stringify(resolvedChoice) !== JSON.stringify(entry.choice)) {
              clonedExtra[slotId] = { ...entry, choice: resolvedChoice }
              extraChanged = true
              continue
            }
          }
          clonedExtra[slotId] = entry
        }
        if (extraChanged) nextExtra = clonedExtra
      }
      if (resAgents.changed || extraChanged) {
        clonedProfiles[key] = {
          ...profile,
          agents: resAgents.agents,
          ...(nextExtra ? { extraSlots: nextExtra } : {})
        }
        profilesChanged = true
      } else {
        clonedProfiles[key] = profile
      }
    }
    if (profilesChanged) {
      nextProfiles = clonedProfiles
      changed = true
    }
  }
  if (!changed) return { config: globalConfig, changed: false }
  return {
    config: {
      ...topResolved.config,
      ...(nextProfiles ? { workspaceProfiles: nextProfiles } : {})
    },
    changed: true
  }
}

export function pickDistinctChoiceForNewSlot(
  baseAgent: AgentId,
  config: CrConfig,
  catalog: CrCatalog
): AgentModelSelection {
  const siblingChoices: AgentModelSelection[] = [resolveEffectiveSlotChoice(baseAgent, config, catalog)]
  if (config.extraSlots && typeof config.extraSlots === 'object') {
    for (const [key, entry] of Object.entries(config.extraSlots)) {
      if (FORBIDDEN_EXTRA_KEYS.has(key)) continue
      const parsed = parseReviewerSlotId(key)
      if (parsed?.isExtra && parsed.baseAgent === baseAgent && entry?.choice) {
        siblingChoices.push(resolveEffectiveSlotChoice(key, config, catalog))
      }
    }
  }

  if (baseAgent === 'devin') {
    const usedFamilies = new Set<string>()
    const usedModels = new Set<string>()
    for (const ch of siblingChoices) {
      if ('family' in ch && typeof ch.family === 'string' && ch.family.trim()) {
        usedFamilies.add(ch.family.trim().toLowerCase())
      }
      if (typeof ch.model === 'string' && ch.model.trim()) {
        usedModels.add(ch.model.trim().toLowerCase())
      }
    }
    const pickEffort = (efforts: { id: string; label: string }[]) =>
      efforts.find(e => e.label.toLowerCase() === 'high') ??
      efforts.find(e => e.label.toLowerCase() === 'medium') ??
      efforts[0]

    for (const vendor of catalog.devinVendors ?? []) {
      const rankedGroups = rankDevinFamiliesForVendor(vendor.vendor, vendor.models ?? [])
      for (const group of rankedGroups) {
        if (!group.family || /fusion/i.test(group.family) || !Array.isArray(group.efforts) || group.efforts.length === 0) {
          continue
        }
        if (usedFamilies.has(group.family.trim().toLowerCase())) continue
        const eff = pickEffort(group.efforts)
        if (!eff || /fusion/i.test(eff.id)) continue
        const speed = inferSpeedFromModelId(eff.id)
        return {
          vendor: vendor.vendor,
          family: group.family,
          model: eff.id,
          ...(speed ? { speed } : {}),
          fast: isFastSpeedValue(speed)
        }
      }
    }
    for (const vendor of catalog.devinVendors ?? []) {
      const rankedGroups = rankDevinFamiliesForVendor(vendor.vendor, vendor.models ?? [])
      for (const group of rankedGroups) {
        if (!group.family || /fusion/i.test(group.family)) continue
        for (const eff of group.efforts ?? []) {
          if (!eff?.id || /fusion/i.test(eff.id)) continue
          if (usedModels.has(eff.id.trim().toLowerCase())) continue
          const speed = inferSpeedFromModelId(eff.id)
          return {
            vendor: vendor.vendor,
            family: group.family,
            model: eff.id,
            ...(speed ? { speed } : {}),
            fast: isFastSpeedValue(speed)
          }
        }
      }
    }
    const { followLatest: _omitDevinLatest, ...fallbackDevin } = siblingChoices[0] as DevinModelChoice
    return { ...fallbackDevin }
  }

  const usedModels = new Set<string>()
  for (const ch of siblingChoices) {
    if (typeof ch.model === 'string' && ch.model.trim()) {
      const lower = ch.model.trim().toLowerCase()
      usedModels.add(lower)
      const stripped = lower.replace(/-(?:fast|priority|lightning|ultrafast|ultraspeed|flex)$/i, '')
      usedModels.add(stripped)
    }
  }
  const mainChoice = siblingChoices[0] as AgentModelChoice
  const catalogModels = rankStandardModels(
    baseAgent,
    catalog.agents?.[baseAgent] ?? [],
    catalog.configuredModels?.[baseAgent]
  )
  const pickStandardEffort = (efforts: string[]): string | undefined => {
    if (!Array.isArray(efforts) || efforts.length === 0) return undefined
    if (mainChoice.effort && efforts.includes(mainChoice.effort)) return mainChoice.effort
    if (efforts.includes('high')) return 'high'
    if (efforts.includes('medium')) return 'medium'
    return efforts[0]
  }
  // Prefer concrete non-default/non-alias models first, then aliases, then 'default' if unused.
  const orderedCandidates = [
    ...catalogModels.filter(m => !isBareAliasOrOrchestrator(m)),
    ...catalogModels.filter(m => isBareAliasOrOrchestrator(m) && m.id.trim().toLowerCase() !== 'default'),
    ...catalogModels.filter(m => m.id.trim().toLowerCase() === 'default')
  ]
  for (const m of orderedCandidates) {
    const idLower = m.id.trim().toLowerCase()
    if (!idLower || usedModels.has(idLower)) continue
    const effort = pickStandardEffort(m.efforts)
    return buildStandardChoice({ model: m.id, ...(effort ? { effort } : {}) })
  }
  const { followLatest: _omitStdLatest, ...fallbackMain } = mainChoice
  return { ...fallbackMain }
}

export function formatSlotDisplayLabel(
  slotId: ReviewerSlotId,
  choice: LaunchSettings | AgentModelSelection | undefined,
  catalog: CrCatalog | undefined,
  siblingSlotIds: readonly string[],
  customLabel?: string
): string {
  const parsed = parseReviewerSlotId(slotId)
  if (!parsed) return slotId
  const baseName = AGENT_DISPLAY_NAMES[parsed.baseAgent] ?? parsed.baseAgent
  const sameBaseSlots = new Set<string>([slotId])
  for (const sib of siblingSlotIds) {
    const sibParsed = parseReviewerSlotId(sib)
    if (sibParsed && sibParsed.baseAgent === parsed.baseAgent) {
      sameBaseSlots.add(sib)
    }
  }
  if (sameBaseSlots.size <= 1) {
    return baseName
  }

  const cleanCustom = typeof customLabel === 'string' ? customLabel.trim() : ''
  if (cleanCustom) {
    return `${baseName} · ${cleanCustom}`
  }

  const rawModel = typeof choice?.model === 'string' ? choice.model.trim() : ''
  let modelTag = ''
  if (parsed.baseAgent === 'devin') {
    if (choice && 'family' in choice && typeof choice.family === 'string' && choice.family.trim()) {
      modelTag = choice.family.trim()
    } else if (rawModel && catalog?.devinVendors) {
      outer: for (const vendor of catalog.devinVendors) {
        for (const group of vendor.models) {
          for (const eff of group.efforts) {
            if (eff.id === rawModel || eff.fastId === rawModel || eff.speeds?.some(s => s.modelId === rawModel)) {
              modelTag = group.family
              break outer
            }
          }
        }
      }
    }
  } else if (rawModel && rawModel !== 'default') {
    const match = catalog?.agents?.[parsed.baseAgent]?.find(
      m => m.id === rawModel || m.speeds?.some(s => s.modelId === rawModel)
    )
    if (match?.label?.trim()) {
      modelTag = match.label.trim()
    }
  }

  if (!modelTag && rawModel && rawModel !== 'default') {
    modelTag = rawModel.includes('/') ? rawModel.split('/').pop() ?? rawModel : rawModel
  }

  if (modelTag) {
    return `${baseName} · ${modelTag}`
  }
  return parsed.isExtra ? `${baseName} #${parsed.instanceNumber}` : baseName
}

const SLOT_EFFORT_SUFFIX_RE = /-(minimal|low|medium|high|xhigh|max|ultra)(?:-(?:fast|priority|lightning|ultrafast|ultraspeed|flex))?$/i

function formatEffortDisplayToken(raw: string): string {
  const lower = raw.trim().toLowerCase()
  if (!lower || lower === 'default') return ''
  if (lower === 'minimal') return 'Min'
  if (lower === 'low') return 'Low'
  if (lower === 'medium') return 'Med'
  if (lower === 'high') return 'High'
  if (lower === 'xhigh') return 'XHigh'
  if (lower === 'max') return 'Max'
  if (lower === 'ultra') return 'Ultra'
  if (lower === 'none') return 'None'
  return raw.trim()
}

export function resolveSlotEffortDisplayTag(
  slotId: ReviewerSlotId,
  choice: LaunchSettings | AgentModelSelection | undefined,
  catalog?: CrCatalog
): string {
  const parsed = parseReviewerSlotId(slotId)
  if (!parsed || !choice) return ''
  if ('effort' in choice && typeof choice.effort === 'string' && choice.effort.trim()) {
    return formatEffortDisplayToken(choice.effort)
  }
  const rawModel = typeof choice.model === 'string' ? choice.model.trim() : ''
  if (parsed.baseAgent === 'devin' && rawModel && rawModel !== 'default') {
    if (catalog?.devinVendors) {
      for (const vendor of catalog.devinVendors) {
        for (const group of vendor.models) {
          for (const eff of group.efforts) {
            if (eff.id === rawModel || eff.fastId === rawModel || eff.speeds?.some(s => s.modelId === rawModel)) {
              const lbl = eff.label?.trim() || ''
              if (lbl && lbl.toLowerCase() !== 'default') return lbl
            }
          }
        }
      }
    }
    const suffixMatch = rawModel.match(SLOT_EFFORT_SUFFIX_RE)
    if (suffixMatch) {
      return formatEffortDisplayToken(suffixMatch[1])
    }
  }
  return ''
}

export function disambiguateSlotDisplayLabels(
  entries: ReadonlyArray<{
    slotId: ReviewerSlotId
    baseLabel: string
    choice?: LaunchSettings | AgentModelSelection
  }>,
  catalog?: CrCatalog
): Map<ReviewerSlotId, string> {
  const result = new Map<ReviewerSlotId, string>()
  const byBaseLabel = new Map<string, Array<{ slotId: ReviewerSlotId; baseLabel: string; choice?: LaunchSettings | AgentModelSelection }>>()
  for (const e of entries) {
    const list = byBaseLabel.get(e.baseLabel) ?? []
    list.push(e)
    byBaseLabel.set(e.baseLabel, list)
  }
  for (const group of byBaseLabel.values()) {
    if (group.length <= 1) {
      result.set(group[0].slotId, group[0].baseLabel)
      continue
    }
    const withEffort = group.map(e => {
      const eff = resolveSlotEffortDisplayTag(e.slotId, e.choice, catalog)
      const alreadyHasEff = eff && e.baseLabel.toLowerCase().includes(eff.toLowerCase())
      return {
        ...e,
        label: eff && !alreadyHasEff ? `${e.baseLabel} · ${eff}` : e.baseLabel
      }
    })
    const counts = new Map<string, number>()
    for (const item of withEffort) {
      counts.set(item.label, (counts.get(item.label) ?? 0) + 1)
    }
    for (const item of withEffort) {
      if ((counts.get(item.label) ?? 0) <= 1) {
        result.set(item.slotId, item.label)
      } else {
        const parsed = parseReviewerSlotId(item.slotId)
        result.set(
          item.slotId,
          parsed?.isExtra ? `${item.label} #${parsed.instanceNumber}` : item.label
        )
      }
    }
  }
  return result
}

function dedupeSlotIds(raw: unknown, allowedSet?: ReadonlySet<string>): ReviewerSlotId[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<ReviewerSlotId>()
  const out: ReviewerSlotId[] = []
  for (const item of raw) {
    if (!isValidReviewerSlotId(item)) continue
    if (allowedSet && !allowedSet.has(item)) continue
    if (!seen.has(item)) {
      seen.add(item)
      out.push(item)
    }
  }
  return out
}

export function normalizeAgentLayout(
  rawPrimary: unknown,
  rawOrder: unknown,
  extraSlots?: Record<string, CrExtraSlot>
): { primaryAgents: ReviewerSlotId[]; agentOrder: ReviewerSlotId[] } {
  const validExtraIds: ReviewerSlotId[] = []
  if (extraSlots && typeof extraSlots === 'object') {
    for (const key of Object.keys(extraSlots)) {
      if (FORBIDDEN_EXTRA_KEYS.has(key)) continue
      const parsed = parseReviewerSlotId(key)
      if (parsed?.isExtra) validExtraIds.push(key)
    }
  }
  validExtraIds.sort((a, b) => {
    const pa = parseReviewerSlotId(a)!
    const pb = parseReviewerSlotId(b)!
    return (
      DEFAULT_AGENT_ORDER.indexOf(pa.baseAgent) - DEFAULT_AGENT_ORDER.indexOf(pb.baseAgent) ||
      pa.instanceNumber - pb.instanceNumber
    )
  })
  const allowedSet = new Set<string>([...DEFAULT_AGENT_ORDER, ...validExtraIds])

  const hasExplicitPrimary = Array.isArray(rawPrimary)
  const primaryAgents = hasExplicitPrimary
    ? dedupeSlotIds(rawPrimary, allowedSet)
    : [...DEFAULT_PRIMARY_AGENTS]
  const primarySet = new Set<ReviewerSlotId>(primaryAgents)

  const secondaryAgents: ReviewerSlotId[] = []
  const seen = new Set<ReviewerSlotId>(primaryAgents)
  for (const id of dedupeSlotIds(rawOrder, allowedSet)) {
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

  // Ensure every valid extra slot appears in agentOrder, defaulting right after its baseAgent & existing siblings
  // and inheriting its baseAgent's primary vs secondary membership.
  for (const extraId of validExtraIds) {
    if (seen.has(extraId)) continue
    const base = baseAgentOf(extraId)
    const targetList = primarySet.has(base) ? primaryAgents : secondaryAgents
    let insertAt = targetList.length
    for (let i = targetList.length - 1; i >= 0; i--) {
      if (baseAgentOf(targetList[i]) === base) {
        insertAt = i + 1
        break
      }
    }
    targetList.splice(insertAt, 0, extraId)
    if (targetList === primaryAgents) primarySet.add(extraId)
    seen.add(extraId)
  }

  return {
    primaryAgents,
    agentOrder: [...primaryAgents, ...secondaryAgents]
  }
}

export function normalizeLeadReviewer(
  rawLead: unknown,
  reviewers: readonly ReviewerSlotId[]
): ReviewerSlotId | undefined {
  if (typeof rawLead !== 'string') return undefined
  const trimmed = rawLead.trim()
  if (!trimmed || !isValidReviewerSlotId(trimmed)) return undefined
  return reviewers.includes(trimmed) ? trimmed : undefined
}

export function normalizeReviewers(
  rawReviewers: unknown,
  agentOrder: readonly ReviewerSlotId[],
  fallbackDefault: ReviewerSlotId
): { reviewers: ReviewerSlotId[]; defaultAgent: ReviewerSlotId } {
  const allowedSet = new Set<string>(agentOrder)
  const safeFallback: ReviewerSlotId = allowedSet.has(fallbackDefault)
    ? fallbackDefault
    : (agentOrder[0] ?? DEFAULT_AGENT_ORDER[0])
  if (Array.isArray(rawReviewers)) {
    const rawList = dedupeSlotIds(rawReviewers, allowedSet)
    const selectedSet = new Set<ReviewerSlotId>(rawList)
    // Keep selected reviewers sorted according to the user's priority order, allowing an explicit empty lineup.
    const ordered = agentOrder.filter((id) => selectedSet.has(id))
    return {
      reviewers: ordered,
      defaultAgent: ordered[0] ?? safeFallback
    }
  }
  return {
    reviewers: [safeFallback],
    defaultAgent: safeFallback
  }
}

export function normalizeReviewPolicy(raw: unknown): CrReviewPolicy {
  if (!raw || typeof raw !== 'object') {
    return {
      maxRounds: DEFAULT_MAX_REVIEW_ROUNDS,
      allowPassAtMaxRoundsWithoutMediumOrHigh: true,
      autoFixAndReReview: true,
      fixWithReviewer: false,
      allowDirectFixAndReReview: true,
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
  // Strict backward-compatible migration + L11 conservative conflict resolution:
  // 1. If both autoFixAndReReview and legacy allowDirectFixAndReReview are booleans and disagree
  //    (e.g. an older external tool disabled allowDirectFixAndReReview), fail conservatively to false.
  // 2. Otherwise honor whichever boolean key is present.
  // 3. Default to true only when neither field is present (brand-new install).
  const hasNewAutoFix = typeof rec.autoFixAndReReview === 'boolean'
  const hasLegacyAutoFix = typeof rec.allowDirectFixAndReReview === 'boolean'
  const autoFixAndReReview =
    hasNewAutoFix && hasLegacyAutoFix
      ? Boolean(rec.autoFixAndReReview && rec.allowDirectFixAndReReview)
      : hasNewAutoFix
        ? (rec.autoFixAndReReview as boolean)
        : hasLegacyAutoFix
          ? (rec.allowDirectFixAndReReview as boolean)
          : true
  const fixWithReviewer =
    typeof rec.fixWithReviewer === 'boolean'
      ? rec.fixWithReviewer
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
    autoFixAndReReview,
    fixWithReviewer,
    // Dual-write compatibility mirror always synchronized with autoFixAndReReview.
    allowDirectFixAndReReview: autoFixAndReReview,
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
  followLatest?: boolean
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
  if (input.followLatest === true) choice.followLatest = true
  return choice
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

export function normalizeStandardChoice(raw: unknown, fallback: AgentModelChoice): AgentModelChoice {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...fallback }
  const rec = raw as Record<string, unknown>
  const model = typeof rec.model === 'string' && rec.model.trim() ? rec.model.trim() : fallback.model
  const effort = typeof rec.effort === 'string' && rec.effort.trim() ? rec.effort.trim() : undefined
  const speed = typeof rec.speed === 'string' && rec.speed.trim() ? rec.speed.trim() : undefined
  const fast = typeof rec.fast === 'boolean' ? rec.fast : undefined
  const serviceTier =
    typeof rec.serviceTier === 'string' && rec.serviceTier.trim() ? rec.serviceTier.trim() : undefined
  const followLatest = rec.followLatest === true ? true : undefined
  return buildStandardChoice({ model, effort, speed, fast, serviceTier, followLatest })
}

export function normalizeDevinChoice(raw: unknown, fallback: DevinModelChoice): DevinModelChoice {
  const safeFallback: DevinModelChoice =
    /fusion/i.test(fallback.model) || /fusion/i.test(fallback.family)
      ? createDefaultConfig().agents.devin
      : fallback
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...safeFallback }
  const rec = raw as Record<string, unknown>
  const rawModel = typeof rec.model === 'string' && rec.model.trim() ? rec.model.trim() : safeFallback.model
  const rawFamily = typeof rec.family === 'string' && rec.family.trim() ? rec.family.trim() : safeFallback.family
  if (/fusion/i.test(rawModel) || /fusion/i.test(rawFamily)) {
    return { ...safeFallback }
  }
  const inferred = inferSpeedFromModelId(rawModel)
  const speed =
    typeof rec.speed === 'string' && rec.speed.trim() && rec.speed.trim().toLowerCase() !== 'standard'
      ? rec.speed.trim().toLowerCase()
      : inferred
  const fast = typeof rec.fast === 'boolean' ? rec.fast : isFastSpeedValue(speed)
  const rawVendor = typeof rec.vendor === 'string' && rec.vendor.trim() ? rec.vendor.trim() : safeFallback.vendor
  const vendor = rawVendor === '其他' || rawVendor.toLowerCase() === 'other' ? 'Other' : rawVendor
  const followLatest = rec.followLatest === true ? true : undefined
  return {
    vendor,
    family: rawFamily,
    model: rawModel,
    ...(speed ? { speed } : {}),
    fast,
    ...(followLatest ? { followLatest: true } : {})
  }
}

function normalizeChoices(raw: unknown, defaults: CrConfig['agents']): CrConfig['agents'] {
  const rawAgents = asRecord(raw)
  const agents = { ...defaults }
  for (const id of STANDARD_AGENT_IDS) {
    const entry = rawAgents[id]
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      agents[id] = normalizeStandardChoice(entry, agents[id])
    }
  }

  const rawDevin = rawAgents.devin
  if (rawDevin && typeof rawDevin === 'object' && !Array.isArray(rawDevin)) {
    agents.devin = normalizeDevinChoice(rawDevin, agents.devin)
  }

  return agents
}

export function normalizeExtraSlots(
  raw: unknown,
  mainAgents: CrConfig['agents']
): Record<string, CrExtraSlot> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out: Record<string, CrExtraSlot> = {}
  let total = 0
  const perAgent = new Map<AgentId, number>()
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (FORBIDDEN_EXTRA_KEYS.has(key)) continue
    const parsed = parseReviewerSlotId(key)
    if (!parsed || !parsed.isExtra) continue
    if (!val || typeof val !== 'object' || Array.isArray(val)) continue
    const rec = val as Record<string, unknown>
    if (rec.id !== key || rec.baseAgent !== parsed.baseAgent) continue
    const agentCount = perAgent.get(parsed.baseAgent) ?? 0
    if (total >= MAX_TOTAL_EXTRA_SLOTS || agentCount >= MAX_EXTRA_SLOTS_PER_AGENT) continue
    const choice: AgentModelSelection =
      parsed.baseAgent === 'devin'
        ? normalizeDevinChoice(rec.choice, mainAgents.devin)
        : normalizeStandardChoice(rec.choice, mainAgents[parsed.baseAgent])
    const rawLabel = typeof rec.label === 'string' ? rec.label.replace(/[\x00-\x1f]/g, '').trim().slice(0, 60) : ''
    out[key] = {
      id: key,
      baseAgent: parsed.baseAgent,
      ...(rawLabel ? { label: rawLabel } : {}),
      choice
    }
    total++
    perAgent.set(parsed.baseAgent, agentCount + 1)
  }
  return total > 0 ? out : undefined
}

const KNOWN_CONFIG_TOP_KEYS = new Set<string>([
  'revision',
  'version',
  'defaultAgent',
  'reviewers',
  'leadReviewer',
  'agentOrder',
  'primaryAgents',
  'activePreset',
  'devinLaunchHook',
  'reviewMode',
  'reviewPolicy',
  'agents',
  'extraSlots',
  'presets',
  'workspaceProfiles',
  'botTargets'
])

export type WorkspaceProfileContext = {
  workspaceId?: string
  path?: string
  repoKey?: string
  displayName?: string
  hostId?: string | null
  hostPlatform?: CrTargetHostPlatform
  /** When true (e.g. Orca Bot Home), never run git common-dir discovery or inherit/donate repo-level sibling profiles. */
  skipRepoInheritance?: boolean
}

export type ResolvedWorkspaceConfig = {
  config: CrConfig
  workspaceKey: string | null
  repoKey: string | null
  displayName?: string
  source: CrWorkspaceProfileSource
  hasOverride: boolean
  hasExplicitLayout?: boolean
  focus: string
}

export function sanitizeWorkspaceFocus(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  return raw.replace(/\x00/g, '').slice(0, MAX_WORKSPACE_FOCUS_CHARS)
}

function isAbsoluteLocalPath(raw: string): boolean {
  return path.isAbsolute(raw) || /^[a-zA-Z]:[\\/]/.test(raw)
}

export function canonicalizeWorkspacePath(rawPath: string): string {
  const trimmed = rawPath.trim()
  if (!trimmed) return ''
  let resolved: string
  try {
    resolved = fs.realpathSync(trimmed)
  } catch {
    resolved = path.resolve(trimmed)
  }
  const normalized = path.normalize(resolved)
  const root = path.parse(normalized).root
  const withoutTrailing = normalized === root ? normalized : normalized.replace(/[\\/]+$/, '')
  return process.platform === 'win32' ? withoutTrailing.toLowerCase() : withoutTrailing
}

const gitCommonDirCache = new Map<string, { repoKey: string | null; expiresAt: number }>()
// L9: Long positive TTL (5 min) avoids repeated sync git rev-parse calls while keeping negative TTL short (30s).
const GIT_COMMON_DIR_POSITIVE_TTL_MS = 5 * 60_000
const GIT_COMMON_DIR_NEGATIVE_TTL_MS = 30_000
const GIT_COMMON_DIR_CACHE_MAX = 500

export function clearGitCommonDirCache(): void {
  gitCommonDirCache.clear()
}

export function resolveGitCommonDirRepoKey(workspacePath: string): string | undefined {
  const canonical = canonicalizeWorkspacePath(workspacePath)
  if (!canonical) return undefined
  const now = Date.now()
  const cached = gitCommonDirCache.get(canonical)
  if (cached && now < cached.expiresAt) {
    return cached.repoKey ?? undefined
  }
  let repoKey: string | null = null
  try {
    if (fs.lstatSync(canonical, { throwIfNoEntry: false })?.isDirectory()) {
      const raw = execFileSync(
        'git',
        ['--no-optional-locks', '-C', canonical, 'rev-parse', '--git-common-dir'],
        {
          encoding: 'utf8',
          timeout: 1500,
          env: { ...process.env, LC_ALL: 'C' },
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true
        }
      ).trim()
      if (raw) {
        const commonAbs = path.isAbsolute(raw) ? raw : path.resolve(canonical, raw)
        const commonCanonical = canonicalizeWorkspacePath(commonAbs)
        if (commonCanonical) repoKey = `git:${commonCanonical}`
      }
    }
  } catch {
    repoKey = null
  }
  if (gitCommonDirCache.size >= GIT_COMMON_DIR_CACHE_MAX) {
    gitCommonDirCache.clear()
  }
  gitCommonDirCache.set(canonical, {
    repoKey,
    expiresAt: now + (repoKey ? GIT_COMMON_DIR_POSITIVE_TTL_MS : GIT_COMMON_DIR_NEGATIVE_TTL_MS)
  })
  return repoKey ?? undefined
}

export function extractRepoKeyFromWorkspaceId(workspaceId: string | undefined): string | undefined {
  if (typeof workspaceId !== 'string') return undefined
  const trimmed = workspaceId.trim().replace(/^(?:id:|identity:)/, '')
  const sepIdx = trimmed.indexOf('::')
  if (sepIdx <= 0) return undefined
  const prefix = trimmed.slice(0, sepIdx).trim()
  return prefix ? `repo:${prefix}` : undefined
}

export function resolveWorkspaceProfileIdentifiers(wsCtx?: WorkspaceProfileContext): {
  workspaceKey: string | null
  repoKey: string | null
  displayName?: string
} {
  if (!wsCtx) return { workspaceKey: null, repoKey: null }
  const rawPath = typeof wsCtx.path === 'string' && wsCtx.path.trim() ? wsCtx.path.trim() : ''
  const rawWsId = typeof wsCtx.workspaceId === 'string' && wsCtx.workspaceId.trim() ? wsCtx.workspaceId.trim() : ''
  const displayName =
    typeof wsCtx.displayName === 'string' && wsCtx.displayName.trim()
      ? wsCtx.displayName.trim().slice(0, 200)
      : undefined

  // Paired remote workspaces: NEVER run local fs.realpathSync or local git rev-parse.
  // Namespace both workspaceKey and repoKey by hostId to prevent collisions with local paths.
  if (isPairedRemoteHostId(wsCtx.hostId)) {
    const hostId = wsCtx.hostId
    const norm = rawPath ? normalizeRemoteWorkspacePath(rawPath, wsCtx.hostPlatform ?? 'unknown') : null
    const workspaceKey = rawPath
      ? (buildPairedRemoteWorkspaceKey(hostId, rawPath, wsCtx.hostPlatform ?? 'unknown') ?? `${hostId}::${rawPath}`)
      : rawWsId
        ? `${hostId}::${rawWsId}`
        : null
    let repoKey: string | null = null
    if (!wsCtx.skipRepoInheritance) {
      const explicitRepo = typeof wsCtx.repoKey === 'string' && wsCtx.repoKey.trim() ? wsCtx.repoKey.trim() : ''
      const extracted = extractRepoKeyFromWorkspaceId(rawWsId)
      if (explicitRepo) {
        repoKey = explicitRepo.startsWith(`${hostId}::`) ? explicitRepo : `${hostId}::${explicitRepo}`
      } else if (extracted) {
        repoKey = `${hostId}::${extracted}`
      } else if (norm?.ok) {
        repoKey = `${hostId}::path:${norm.canonicalKey}`
      }
    }
    return {
      workspaceKey,
      repoKey,
      ...(displayName ? { displayName } : {})
    }
  }

  const workspaceKey = rawPath
    ? canonicalizeWorkspacePath(rawPath)
    : rawWsId
      ? rawWsId
      : null

  let repoKey: string | null = null
  if (!wsCtx.skipRepoInheritance) {
    if (typeof wsCtx.repoKey === 'string' && wsCtx.repoKey.trim()) {
      const rawRepo = wsCtx.repoKey.trim()
      repoKey = isAbsoluteLocalPath(rawRepo) ? `git:${canonicalizeWorkspacePath(rawRepo)}` : rawRepo
    } else if (rawPath) {
      repoKey = resolveGitCommonDirRepoKey(rawPath) ?? extractRepoKeyFromWorkspaceId(rawWsId) ?? null
    } else if (rawWsId) {
      repoKey = extractRepoKeyFromWorkspaceId(rawWsId) ?? null
    }
  }

  return {
    workspaceKey,
    repoKey,
    ...(displayName ? { displayName } : {})
  }
}

function isValidAgentsMapStrict(rawAgents: unknown): boolean {
  if (!rawAgents || typeof rawAgents !== 'object' || Array.isArray(rawAgents)) return false
  for (const [id, value] of Object.entries(asRecord(rawAgents))) {
    if (!isAgentId(id)) continue
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false
    const entry = asRecord(value)
    if ('model' in entry && (typeof entry.model !== 'string' || !entry.model.trim())) return false
    if ('effort' in entry && entry.effort !== undefined && typeof entry.effort !== 'string') return false
    if ('speed' in entry && entry.speed !== undefined && typeof entry.speed !== 'string') return false
    if ('fast' in entry && entry.fast !== undefined && typeof entry.fast !== 'boolean') return false
    if ('followLatest' in entry && entry.followLatest !== undefined && typeof entry.followLatest !== 'boolean') return false
    if ('serviceTier' in entry && entry.serviceTier !== undefined && typeof entry.serviceTier !== 'string') return false
    if (id === 'devin') {
      if ('vendor' in entry && (typeof entry.vendor !== 'string' || !entry.vendor.trim())) return false
      if ('family' in entry && (typeof entry.family !== 'string' || !entry.family.trim())) return false
    }
  }
  return true
}

function normalizeStoredWorkspaceKey(rawKey: string): string {
  const trimmed = rawKey.trim()
  if (!trimmed || FORBIDDEN_EXTRA_KEYS.has(trimmed) || /[\x00-\x1f]/.test(trimmed)) return ''
  if (isAbsoluteLocalPath(trimmed)) {
    const normalized = path.normalize(trimmed)
    const root = path.parse(normalized).root
    const withoutTrailing = normalized === root ? normalized : normalized.replace(/[\\/]+$/, '')
    return process.platform === 'win32' ? withoutTrailing.toLowerCase() : withoutTrailing
  }
  return trimmed
}

export function normalizeBotWorkspaceKey(rawKey: unknown): string {
  if (typeof rawKey !== 'string') return ''
  const trimmed = rawKey.trim()
  if (!trimmed || trimmed.length > 256 || FORBIDDEN_EXTRA_KEYS.has(trimmed) || /[\x00-\x1f]/.test(trimmed)) return ''
  return trimmed
}

export function normalizeBotTargetValue(rawTarget: unknown): string {
  if (typeof rawTarget !== 'string') return ''
  const trimmed = rawTarget.trim()
  if (!trimmed || trimmed.length > 512 || FORBIDDEN_EXTRA_KEYS.has(trimmed) || /[\x00-\x1f]/.test(trimmed)) return ''
  if (trimmed === BOT_CHAT_TARGET_KEY) return BOT_CHAT_TARGET_KEY
  return normalizeStoredWorkspaceKey(trimmed)
}

export function pruneBotTargets(
  rawTargets: Record<string, string>,
  options?: { maxEntries?: number; protectedKey?: string | null }
): Record<string, string> {
  const maxEntries = Math.max(1, Math.trunc(options?.maxEntries ?? MAX_BOT_TARGETS))
  const entries: Array<[string, string]> = []
  for (const [k, v] of Object.entries(rawTargets)) {
    const botKey = normalizeBotWorkspaceKey(k)
    const targetVal = normalizeBotTargetValue(v)
    if (!botKey || !targetVal) continue
    entries.push([botKey, targetVal])
  }
  const protectedKey = options?.protectedKey ? normalizeBotWorkspaceKey(options.protectedKey) : ''
  // Keep most-recent entries (tail of insertion-ordered object), always preserving protectedKey.
  const keptEntries = entries.length <= maxEntries
    ? entries
    : (() => {
        const dropCount = entries.length - maxEntries
        const out: Array<[string, string]> = []
        let dropped = 0
        for (const entry of entries) {
          if (dropped < dropCount && (!protectedKey || entry[0] !== protectedKey)) {
            dropped++
            continue
          }
          out.push(entry)
        }
        return out.slice(-maxEntries)
      })()
  const out: Record<string, string> = {}
  for (const [k, v] of keptEntries) out[k] = v
  return out
}

export function normalizeBotTargets(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const pruned = pruneBotTargets(raw as Record<string, string>)
  return Object.keys(pruned).length > 0 ? pruned : undefined
}

function normalizeWorkspaceProfileEntry(
  rawKey: string,
  rawVal: unknown,
  fallbackAgents: CrConfig['agents'],
  fallbackDefaultAgent: ReviewerSlotId,
  fallbackReviewers: readonly ReviewerSlotId[],
  fallbackReviewMode: ReviewMode,
  fallbackReviewPolicy: CrReviewPolicy,
  fallbackPreset: string,
  presets: CrConfig['presets'],
  globalPrimaryAgents: readonly ReviewerSlotId[],
  globalAgentOrder: readonly ReviewerSlotId[]
): CrWorkspaceProfile | null {
  if (FORBIDDEN_EXTRA_KEYS.has(rawKey)) return null
  if (!rawVal || typeof rawVal !== 'object' || Array.isArray(rawVal)) return null
  const obj = rawVal as Record<string, unknown>

  const keyCandidate = typeof obj.workspaceKey === 'string' && obj.workspaceKey.trim()
    ? obj.workspaceKey
    : rawKey
  const workspaceKey = normalizeStoredWorkspaceKey(keyCandidate)
  if (!workspaceKey) return null

  if (obj.repoKey !== undefined && typeof obj.repoKey !== 'string') return null
  if (obj.displayName !== undefined && typeof obj.displayName !== 'string') return null
  if (obj.focus !== undefined && typeof obj.focus !== 'string') return null
  if (obj.inheritGlobal !== undefined && typeof obj.inheritGlobal !== 'boolean') return null
  if (obj.updatedAt !== undefined && (typeof obj.updatedAt !== 'number' || !Number.isFinite(obj.updatedAt) || obj.updatedAt < 0)) return null
  if (obj.lastUsedAt !== undefined && (typeof obj.lastUsedAt !== 'number' || !Number.isFinite(obj.lastUsedAt) || obj.lastUsedAt < 0)) return null
  if (obj.reviewers !== undefined && !Array.isArray(obj.reviewers)) return null
  if (obj.leadReviewer !== undefined && typeof obj.leadReviewer !== 'string') return null
  if (obj.agentOrder !== undefined && !Array.isArray(obj.agentOrder)) return null
  if (obj.primaryAgents !== undefined && !Array.isArray(obj.primaryAgents)) return null
  if (obj.defaultAgent !== undefined && typeof obj.defaultAgent !== 'string') return null
  if (obj.activePreset !== undefined && typeof obj.activePreset !== 'string') return null
  if (obj.reviewMode !== undefined && typeof obj.reviewMode !== 'string') return null
  if (obj.reviewPolicy !== undefined && (!obj.reviewPolicy || typeof obj.reviewPolicy !== 'object' || Array.isArray(obj.reviewPolicy))) return null
  if (obj.agents !== undefined && !isValidAgentsMapStrict(obj.agents)) return null
  if (obj.extraSlots !== undefined && (!obj.extraSlots || typeof obj.extraSlots !== 'object' || Array.isArray(obj.extraSlots))) return null

  const agents = normalizeChoices(obj.agents, fallbackAgents)
  const extraSlots = normalizeExtraSlots(obj.extraSlots, agents)
  const hasExplicitLayout = Array.isArray(obj.primaryAgents) || Array.isArray(obj.agentOrder)
  const entryLayout = normalizeAgentLayout(
    Array.isArray(obj.primaryAgents) ? obj.primaryAgents : globalPrimaryAgents,
    Array.isArray(obj.agentOrder) ? obj.agentOrder : globalAgentOrder,
    extraSlots
  )
  const entryAllowed = new Set<string>(entryLayout.agentOrder)

  // L10 + M06 + R3-06: Symmetrically tolerate unknown/orphaned slot IDs (filter them out; fall back to global reviewers if none remain)
  // while preserving single-agent `[defaultAgent]` semantics when `reviewers` is omitted alongside a valid `defaultAgent`.
  const rawDefaultAgent = obj.defaultAgent
  const hasValidEntryDefault = typeof rawDefaultAgent === 'string' && entryAllowed.has(rawDefaultAgent)
  const entryDefault: ReviewerSlotId = hasValidEntryDefault
    ? rawDefaultAgent
    : (entryAllowed.has(fallbackDefaultAgent) ? fallbackDefaultAgent : (entryLayout.agentOrder[0] ?? DEFAULT_AGENT_ORDER[0]))
  const safeFallbackReviewers = fallbackReviewers.filter(id => entryAllowed.has(id))
  const fallbackRevOrDefault = safeFallbackReviewers.length > 0 ? safeFallbackReviewers : [entryDefault]
  let rawReviewerInput: readonly ReviewerSlotId[] | undefined
  if (Array.isArray(obj.reviewers)) {
    if (obj.reviewers.length === 0) {
      rawReviewerInput = []
    } else {
      const known = dedupeSlotIds(obj.reviewers, entryAllowed)
      rawReviewerInput = known.length > 0 ? known : fallbackRevOrDefault
    }
  } else {
    rawReviewerInput = hasValidEntryDefault ? undefined : fallbackRevOrDefault
  }
  const reviewerState = normalizeReviewers(rawReviewerInput, entryLayout.agentOrder, entryDefault)
  const leadReviewer = normalizeLeadReviewer(obj.leadReviewer, reviewerState.reviewers)
  const reviewMode = obj.reviewMode !== undefined ? normalizeReviewMode(obj.reviewMode, DEFAULT_REVIEW_MODE) : fallbackReviewMode
  const reviewPolicy = obj.reviewPolicy !== undefined ? normalizeReviewPolicy(obj.reviewPolicy) : { ...fallbackReviewPolicy }
  const activePreset =
    typeof obj.activePreset === 'string' && (obj.activePreset === 'custom' || Object.hasOwn(presets, obj.activePreset))
      ? obj.activePreset
      : fallbackPreset

  const updatedAt = typeof obj.updatedAt === 'number' ? Math.trunc(obj.updatedAt) : 0
  const lastUsedAt = typeof obj.lastUsedAt === 'number' ? Math.trunc(obj.lastUsedAt) : updatedAt
  const repoKey = typeof obj.repoKey === 'string' && obj.repoKey.trim() ? obj.repoKey.trim() : undefined
  const displayName = typeof obj.displayName === 'string' && obj.displayName.trim() ? obj.displayName.trim().slice(0, 200) : undefined
  const focus = typeof obj.focus === 'string' ? sanitizeWorkspaceFocus(obj.focus) : undefined

  return {
    workspaceKey,
    ...(repoKey ? { repoKey } : {}),
    ...(displayName ? { displayName } : {}),
    updatedAt,
    lastUsedAt,
    defaultAgent: reviewerState.defaultAgent,
    reviewers: reviewerState.reviewers,
    ...(leadReviewer ? { leadReviewer } : {}),
    ...(hasExplicitLayout ? { agentOrder: entryLayout.agentOrder, primaryAgents: entryLayout.primaryAgents } : {}),
    activePreset,
    agents,
    ...(extraSlots ? { extraSlots } : {}),
    reviewMode,
    reviewPolicy,
    ...(focus !== undefined && focus.length > 0 ? { focus } : {}),
    ...(obj.inheritGlobal === true ? { inheritGlobal: true } : {})
  }
}

function normalizeWorkspaceProfilesMap(
  raw: unknown,
  fallbackAgents: CrConfig['agents'],
  fallbackDefaultAgent: ReviewerSlotId,
  fallbackReviewers: readonly ReviewerSlotId[],
  fallbackReviewMode: ReviewMode,
  fallbackReviewPolicy: CrReviewPolicy,
  fallbackPreset: string,
  presets: CrConfig['presets'],
  globalPrimaryAgents: readonly ReviewerSlotId[],
  globalAgentOrder: readonly ReviewerSlotId[]
): Record<string, CrWorkspaceProfile> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out: Record<string, CrWorkspaceProfile> = Object.create(null)
  let count = 0
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const normalized = normalizeWorkspaceProfileEntry(
      k,
      v,
      fallbackAgents,
      fallbackDefaultAgent,
      fallbackReviewers,
      fallbackReviewMode,
      fallbackReviewPolicy,
      fallbackPreset,
      presets,
      globalPrimaryAgents,
      globalAgentOrder
    )
    if (normalized) {
      out[normalized.workspaceKey] = normalized
      count++
    }
  }
  return count > 0 ? out : undefined
}

export function pruneWorkspaceProfiles(
  profiles: Record<string, CrWorkspaceProfile>,
  options?: {
    maxProfiles?: number
    protectedKey?: string | null
    pathExists?: (p: string) => boolean
  }
): Record<string, CrWorkspaceProfile> {
  const maxProfiles = Math.max(1, Math.trunc(options?.maxProfiles ?? MAX_WORKSPACE_PROFILES))
  const entries = Object.entries(profiles).filter(([k]) => !FORBIDDEN_EXTRA_KEYS.has(k))
  if (entries.length <= maxProfiles) {
    const copy: Record<string, CrWorkspaceProfile> = {}
    for (const [k, v] of entries) copy[k] = v
    return copy
  }
  const protectedKey = options?.protectedKey || null
  const pathExists = options?.pathExists ?? fs.existsSync
  const sortOldestFirst = (
    a: [string, CrWorkspaceProfile],
    b: [string, CrWorkspaceProfile]
  ) =>
    (a[1].lastUsedAt - b[1].lastUsedAt) ||
    (a[1].updatedAt - b[1].updatedAt) ||
    a[0].localeCompare(b[0])

  const missingOnDisk: Array<[string, CrWorkspaceProfile]> = []
  const existingOrOpaque: Array<[string, CrWorkspaceProfile]> = []
  for (const entry of entries) {
    const [key] = entry
    if (protectedKey && key === protectedKey) continue
    if (!isHostNamespacedWorkspaceKey(key) && isAbsoluteLocalPath(key)) {
      let exists = false
      try { exists = Boolean(pathExists(key)) } catch { exists = false }
      if (!exists) {
        missingOnDisk.push(entry)
        continue
      }
    }
    existingOrOpaque.push(entry)
  }
  missingOnDisk.sort(sortOldestFirst)
  existingOrOpaque.sort(sortOldestFirst)

  const dropSet = new Set<string>()
  let remaining = entries.length
  for (const [key] of [...missingOnDisk, ...existingOrOpaque]) {
    if (remaining <= maxProfiles) break
    dropSet.add(key)
    remaining--
  }

  const kept: Record<string, CrWorkspaceProfile> = {}
  for (const [k, v] of entries) {
    if (!dropSet.has(k)) kept[k] = v
  }
  return kept
}

// 旧版配置以工作区 ID 为键。读取策略和检测并发修改时须使用同一查找顺序。
export function findDirectWorkspaceProfile(
  config: CrConfig,
  workspaceKey: string | null,
  workspaceId?: string
): CrWorkspaceProfile | undefined {
  const profiles = config.workspaceProfiles
  if (!profiles || !workspaceKey) return undefined
  if (Object.hasOwn(profiles, workspaceKey)) return profiles[workspaceKey]
  const id = workspaceId?.trim()
  return id && Object.hasOwn(profiles, id) ? profiles[id] : undefined
}

export function resolveEffectiveConfigForWorkspace(
  config: CrConfig,
  wsCtx?: WorkspaceProfileContext
): ResolvedWorkspaceConfig {
  const ids = resolveWorkspaceProfileIdentifiers(wsCtx)
  const profiles = config.workspaceProfiles
  if (!ids.workspaceKey || !profiles || typeof profiles !== 'object') {
    return {
      config,
      workspaceKey: ids.workspaceKey,
      repoKey: ids.repoKey,
      ...(ids.displayName ? { displayName: ids.displayName } : {}),
      source: 'global',
      hasOverride: false,
      focus: ''
    }
  }

  const applyProfile = (
    profile: CrWorkspaceProfile,
    source: 'workspace' | 'repo-inherited'
  ): ResolvedWorkspaceConfig => {
    const resolvedExtraSlots =
      profile.extraSlots && Object.keys(profile.extraSlots).length > 0
        ? normalizeExtraSlots(structuredClone(profile.extraSlots), profile.agents)
        : undefined
    const resolvedLayout = normalizeAgentLayout(
      profile.primaryAgents ?? config.primaryAgents,
      profile.agentOrder ?? config.agentOrder,
      resolvedExtraSlots
    )
    const reviewerState = normalizeReviewers(profile.reviewers, resolvedLayout.agentOrder, profile.defaultAgent)
    const resolvedLead = normalizeLeadReviewer(profile.leadReviewer, reviewerState.reviewers)
    const activePreset =
      profile.activePreset === 'custom' || Object.hasOwn(config.presets, profile.activePreset)
        ? profile.activePreset
        : 'custom'
    const effectiveConfig: CrConfig = {
      ...config,
      defaultAgent: reviewerState.defaultAgent,
      reviewers: reviewerState.reviewers,
      agentOrder: resolvedLayout.agentOrder,
      primaryAgents: resolvedLayout.primaryAgents,
      activePreset,
      agents: structuredClone(profile.agents),
      reviewMode: profile.reviewMode !== undefined ? normalizeReviewMode(profile.reviewMode) : normalizeReviewMode(config.reviewMode),
      reviewPolicy: normalizeReviewPolicy(profile.reviewPolicy)
    }
    if (resolvedLead) {
      effectiveConfig.leadReviewer = resolvedLead
    } else {
      delete effectiveConfig.leadReviewer
    }
    if (resolvedExtraSlots) {
      effectiveConfig.extraSlots = resolvedExtraSlots
    } else {
      delete effectiveConfig.extraSlots
    }
    return {
      config: effectiveConfig,
      workspaceKey: ids.workspaceKey,
      repoKey: ids.repoKey ?? profile.repoKey ?? null,
      ...(ids.displayName || profile.displayName ? { displayName: ids.displayName || profile.displayName } : {}),
      source,
      hasOverride: source === 'workspace',
      hasExplicitLayout: Boolean(profile.agentOrder || profile.primaryAgents),
      focus: source === 'workspace' ? sanitizeWorkspaceFocus(profile.focus) : ''
    }
  }

  // Layer 1: Direct workspace match (by canonical path key, or fallback workspaceId key)
  const directMatch = findDirectWorkspaceProfile(config, ids.workspaceKey, wsCtx?.workspaceId)
  if (directMatch) {
    if (directMatch.inheritGlobal === true) {
      return {
        config,
        workspaceKey: ids.workspaceKey,
        repoKey: ids.repoKey ?? directMatch.repoKey ?? null,
        ...(ids.displayName || directMatch.displayName ? { displayName: ids.displayName || directMatch.displayName } : {}),
        source: 'global',
        hasOverride: false,
        hasExplicitLayout: false,
        focus: ''
      }
    }
    return applyProfile(directMatch, 'workspace')
  }

  // Layer 2: Same-repo inheritance (pick most recently used profile sharing repoKey; pure read-only, never writes disk)
  if (ids.repoKey) {
    const repoMatches = Object.values(profiles).filter(
      (p) => p && p.repoKey === ids.repoKey && p.inheritGlobal !== true
    )
    if (repoMatches.length > 0) {
      repoMatches.sort(
        (a, b) =>
          (b.lastUsedAt - a.lastUsedAt) ||
          (b.updatedAt - a.updatedAt) ||
          b.workspaceKey.localeCompare(a.workspaceKey)
      )
      return applyProfile(repoMatches[0], 'repo-inherited')
    }
  }

  // Layer 3: Global default fallback
  return {
    config,
    workspaceKey: ids.workspaceKey,
    repoKey: ids.repoKey,
    ...(ids.displayName ? { displayName: ids.displayName } : {}),
    source: 'global',
    hasOverride: false,
    hasExplicitLayout: false,
    focus: ''
  }
}

export function buildWorkspaceProfileEntry(
  effectiveConfig: CrConfig,
  meta: {
    workspaceKey: string
    repoKey?: string | null
    displayName?: string
    focus?: string
    updatedAt?: number
    lastUsedAt?: number
    inheritGlobal?: boolean
    includeLayout?: boolean
  }
): CrWorkspaceProfile {
  const now = Date.now()
  const updatedAt = meta.updatedAt ?? now
  const lastUsedAt = meta.lastUsedAt ?? now
  const focus = sanitizeWorkspaceFocus(meta.focus)
  const clonedAgents = structuredClone(effectiveConfig.agents)
  const extraSlots = normalizeExtraSlots(effectiveConfig.extraSlots, clonedAgents)
  const leadReviewer = normalizeLeadReviewer(effectiveConfig.leadReviewer, effectiveConfig.reviewers)
  return {
    workspaceKey: meta.workspaceKey,
    ...(meta.repoKey ? { repoKey: meta.repoKey } : {}),
    ...(meta.displayName ? { displayName: meta.displayName.slice(0, 200) } : {}),
    updatedAt,
    lastUsedAt,
    defaultAgent: effectiveConfig.defaultAgent,
    reviewers: [...effectiveConfig.reviewers],
    ...(leadReviewer ? { leadReviewer } : {}),
    ...(meta.includeLayout
      ? {
          agentOrder: [...effectiveConfig.agentOrder],
          primaryAgents: [...effectiveConfig.primaryAgents]
        }
      : {}),
    activePreset: effectiveConfig.activePreset,
    agents: clonedAgents,
    ...(extraSlots ? { extraSlots } : {}),
    reviewMode: normalizeReviewMode(effectiveConfig.reviewMode),
    reviewPolicy: normalizeReviewPolicy(effectiveConfig.reviewPolicy),
    ...(focus.length > 0 ? { focus } : {}),
    ...(meta.inheritGlobal === true ? { inheritGlobal: true } : {})
  }
}

export function workspaceProfileCoreEquals(a: CrWorkspaceProfile, b: CrWorkspaceProfile): boolean {
  return (
    a.updatedAt === b.updatedAt &&
    Boolean(a.inheritGlobal) === Boolean(b.inheritGlobal) &&
    (a.focus ?? '') === (b.focus ?? '') &&
    (a.repoKey ?? '') === (b.repoKey ?? '') &&
    a.defaultAgent === b.defaultAgent &&
    (a.leadReviewer ?? '') === (b.leadReviewer ?? '') &&
    a.activePreset === b.activePreset &&
    normalizeReviewMode(a.reviewMode) === normalizeReviewMode(b.reviewMode) &&
    JSON.stringify(a.reviewers) === JSON.stringify(b.reviewers) &&
    JSON.stringify(a.agentOrder ?? null) === JSON.stringify(b.agentOrder ?? null) &&
    JSON.stringify(a.primaryAgents ?? null) === JSON.stringify(b.primaryAgents ?? null) &&
    JSON.stringify(a.reviewPolicy) === JSON.stringify(b.reviewPolicy) &&
    JSON.stringify(a.agents) === JSON.stringify(b.agents) &&
    JSON.stringify(a.extraSlots ?? {}) === JSON.stringify(b.extraSlots ?? {})
  )
}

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
  if (obj.extraSlots !== undefined && (!obj.extraSlots || typeof obj.extraSlots !== 'object' || Array.isArray(obj.extraSlots))) {
    throw Error('Invalid format for "extraSlots"')
  }
  if (obj.botTargets !== undefined && (!obj.botTargets || typeof obj.botTargets !== 'object' || Array.isArray(obj.botTargets))) {
    throw Error('Invalid format for "botTargets"')
  }
  if (obj.reviewers !== undefined && (!Array.isArray(obj.reviewers) || !obj.reviewers.every(isValidReviewerSlotId))) {
    throw Error('Reviewers list contains an unrecognized agent; check the config file')
  }
  if (obj.leadReviewer !== undefined && !isValidReviewerSlotId(obj.leadReviewer)) {
    throw Error('Lead reviewer is unrecognized')
  }
  if (!Array.isArray(obj.reviewers) || obj.reviewers.length === 0) {
    if (obj.defaultAgent !== undefined && !isValidReviewerSlotId(obj.defaultAgent)) {
      throw Error('Default agent is unavailable; explicitly select a replacement')
    }
  } else if (obj.defaultAgent !== undefined && !isValidReviewerSlotId(obj.defaultAgent)) {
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
  if (obj.reviewMode !== undefined && typeof obj.reviewMode !== 'string') {
    throw Error('Invalid reviewMode value')
  }
  for (const layoutKey of ['primaryAgents', 'agentOrder'] as const) {
    const val = obj[layoutKey]
    if (val !== undefined && (!Array.isArray(val) || !val.every(isValidReviewerSlotId))) {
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
    if ('followLatest' in entry && entry.followLatest !== undefined && typeof entry.followLatest !== 'boolean') {
      throw Error(`Corrupted followLatest flag for "${id}"`)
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
        if ('followLatest' in entry && entry.followLatest !== undefined && typeof entry.followLatest !== 'boolean') {
          throw Error(`Corrupted followLatest flag for "${id}" in preset "${presetKey}"`)
        }
      }
    }
  }
}

export function normalizeConfig(raw: unknown): CrConfig {
  const fallback = createDefaultConfig()
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fallback
  const obj = raw as Record<string, unknown>

  const agents = normalizeChoices(obj.agents, fallback.agents)
  const extraSlots = normalizeExtraSlots(obj.extraSlots, agents)
  const layout = normalizeAgentLayout(obj.primaryAgents, obj.agentOrder, extraSlots)
  const allowedGlobalSlots = new Set<string>(layout.agentOrder)
  const defaultAgent: ReviewerSlotId =
    typeof obj.defaultAgent === 'string' && allowedGlobalSlots.has(obj.defaultAgent)
      ? obj.defaultAgent
      : fallback.defaultAgent
  const devinLaunchHook =
    typeof obj.devinLaunchHook === 'boolean' ? obj.devinLaunchHook : fallback.devinLaunchHook
  const reviewMode = normalizeReviewMode(obj.reviewMode, fallback.reviewMode)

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
  let reviewerInput: unknown = obj.reviewers
  if (Array.isArray(obj.reviewers) && obj.reviewers.length > 0) {
    const knownGlobalReviewers = dedupeSlotIds(obj.reviewers, allowedGlobalSlots)
    reviewerInput = knownGlobalReviewers.length > 0 ? knownGlobalReviewers : [defaultAgent]
  }
  const reviewerState = normalizeReviewers(reviewerInput, layout.agentOrder, defaultAgent)
  const leadReviewer = normalizeLeadReviewer(obj.leadReviewer, reviewerState.reviewers)
  const reviewPolicy = normalizeReviewPolicy(obj.reviewPolicy)
  const activePreset =
    typeof obj.activePreset === 'string' && (obj.activePreset === 'custom' || Object.hasOwn(presets, obj.activePreset))
      ? obj.activePreset
      : fallback.activePreset
  // Strictly validate each workspaceProfiles entry and ignore malformed entries without breaking valid global config.
  const workspaceProfiles = normalizeWorkspaceProfilesMap(
    obj.workspaceProfiles,
    agents,
    reviewerState.defaultAgent,
    reviewerState.reviewers,
    reviewMode,
    reviewPolicy,
    activePreset,
    presets,
    layout.primaryAgents,
    layout.agentOrder
  )
  const botTargets = normalizeBotTargets(obj.botTargets)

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
    ...(leadReviewer ? { leadReviewer } : {}),
    agentOrder: layout.agentOrder,
    primaryAgents: layout.primaryAgents,
    activePreset,
    devinLaunchHook,
    reviewMode,
    reviewPolicy,
    agents,
    ...(extraSlots ? { extraSlots } : {}),
    ...(workspaceProfiles ? { workspaceProfiles } : {}),
    ...(botTargets ? { botTargets } : {})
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

export function writeConfig(
  config: CrConfig,
  expectedEtag: string,
  configPath = getConfigPath(),
  options?: {
    preserveRevision?: boolean
    maxWorkspaceProfiles?: number
    protectedWorkspaceKey?: string | null
    maxBotTargets?: number
    protectedBotKey?: string | null
    pathExists?: (p: string) => boolean
  }
) {
  let prunedProfiles: Record<string, CrWorkspaceProfile> | undefined
  if (config.workspaceProfiles && typeof config.workspaceProfiles === 'object' && !Array.isArray(config.workspaceProfiles)) {
    const pruned = pruneWorkspaceProfiles(config.workspaceProfiles, {
      maxProfiles: options?.maxWorkspaceProfiles,
      protectedKey: options?.protectedWorkspaceKey,
      pathExists: options?.pathExists
    })
    if (Object.keys(pruned).length > 0) {
      prunedProfiles = pruned
    }
  }
  let prunedBotTargets: Record<string, string> | undefined
  if (config.botTargets && typeof config.botTargets === 'object' && !Array.isArray(config.botTargets)) {
    const pruned = pruneBotTargets(config.botTargets, {
      maxEntries: options?.maxBotTargets,
      protectedKey: options?.protectedBotKey
    })
    if (Object.keys(pruned).length > 0) {
      prunedBotTargets = pruned
    }
  }
  if (config.reviewMode !== undefined && typeof config.reviewMode !== 'string') {
    throw Error('Invalid reviewMode value')
  }
  const base: CrConfig = {
    ...config,
    reviewMode: normalizeReviewMode(config.reviewMode),
    revision: options?.preserveRevision ? config.revision : Math.max(Date.now() * 1000, config.revision + 1)
  }
  if (prunedProfiles) {
    base.workspaceProfiles = prunedProfiles
  } else {
    delete base.workspaceProfiles
  }
  if (prunedBotTargets) {
    base.botTargets = prunedBotTargets
  } else {
    delete base.botTargets
  }
  if (!base.extraSlots || Object.keys(base.extraSlots).length === 0) {
    delete base.extraSlots
  }
  const normalizedLead = normalizeLeadReviewer(base.leadReviewer, base.reviewers)
  if (normalizedLead) {
    base.leadReviewer = normalizedLead
  } else {
    delete base.leadReviewer
  }
  const next = base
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
    renameSyncWithRetry(temp, configPath)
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
    archRounds: (autoPass: boolean) => string
    botReadOnlyRounds: (autoPass: boolean) => string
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
    archRounds: (ok) => `Mode: Architecture (read-only · 1 round · ${ok ? 'auto-pass if no Medium/High' : 'manual sign-off required'})`,
    botReadOnlyRounds: (ok) => `Mode: Bot Chat (read-only · 1 round · ${ok ? 'auto-pass if no Medium/High' : 'manual sign-off required'})`,
    hint: 'Click to toggle the ReviewDock sidebar panel'
  },
  zh: {
    none: '当前未选中任何评审代理',
    noneShort: '未选',
    joint: (n, list) => `联合评审代理（${n}）：${list}`,
    single: (a) => `默认评审代理：${a}`,
    otherVendor: '其他',
    rounds: (n, ok) => `最大评审轮数：${n} 轮（${ok ? '无中高危自动通过' : '低优建议需人工确认'}）`,
    archRounds: (ok) => `模式：架构方案（严格只读 · 1 轮 · ${ok ? '无中高危自动通过' : '低优建议需人工确认'}）`,
    botReadOnlyRounds: (ok) => `模式：Bot 对话（严格只读 · 1 轮 · ${ok ? '无中高危自动通过' : '低优建议需人工确认'}）`,
    hint: '点击打开或关闭右侧 ReviewDock 面板'
  },
  'zh-Hant': {
    none: '目前未選取任何評審代理',
    noneShort: '未選',
    joint: (n, list) => `聯合評審代理（${n}）：${list}`,
    single: (a) => `預設評審代理：${a}`,
    otherVendor: '其他',
    rounds: (n, ok) => `最大評審輪數：${n} 輪（${ok ? '無中高危自動通過' : '低優建議須人工確認'}）`,
    archRounds: (ok) => `模式：架構方案（嚴格唯讀 · 1 輪 · ${ok ? '無中高危自動通過' : '低優建議須人工確認'}）`,
    botReadOnlyRounds: (ok) => `模式：Bot 對話（嚴格唯讀 · 1 輪 · ${ok ? '無中高危自動通過' : '低優建議須人工確認'}）`,
    hint: '點擊開啟或關閉右側 ReviewDock 面板'
  },
  ja: {
    none: 'レビュー担当が選択されていません',
    noneShort: '未選択',
    joint: (n, list) => `合同レビュー担当 (${n}): ${list}`,
    single: (a) => `既定のレビュー担当: ${a}`,
    otherVendor: 'その他',
    rounds: (n, ok) => `最大ラウンド数: ${n} 回（${ok ? '中・高問題なしで自動承認' : '低優先度も手動確認'}）`,
    archRounds: (ok) => `モード: 設計・構成（読み取り専用・1 回・${ok ? '中・高問題なしで自動承認' : '低優先度も手動確認'}）`,
    botReadOnlyRounds: (ok) => `モード: Bot チャット（読み取り専用・1 回・${ok ? '中・高問題なしで自動承認' : '低優先度も手動確認'}）`,
    hint: 'クリックして右側の ReviewDock パネルを開閉'
  },
  ko: {
    none: '선택된 리뷰어가 없습니다',
    noneShort: '없음',
    joint: (n, list) => `합동 리뷰어 (${n}): ${list}`,
    single: (a) => `기본 리뷰어: ${a}`,
    otherVendor: '기타',
    rounds: (n, ok) => `최대 라운드: ${n}회 (${ok ? '중/고위험 없으면 자동 통과' : '저위험도 수동 확인'})`,
    archRounds: (ok) => `모드: 아키텍처 (읽기 전용 · 1회 · ${ok ? '중/고위험 없으면 자동 통과' : '저위험도 수동 확인'})`,
    botReadOnlyRounds: (ok) => `모드: Bot 채팅 (읽기 전용 · 1회 · ${ok ? '중/고위험 없으면 자동 통과' : '저위험도 수동 확인'})`,
    hint: '클릭하여 오른쪽 ReviewDock 패널 열기/닫기'
  },
  es: {
    none: 'Ningún revisor seleccionado',
    noneShort: 'Ninguno',
    joint: (n, list) => `Revisores conjuntos (${n}): ${list}`,
    single: (a) => `Revisor predeterminado: ${a}`,
    otherVendor: 'Otros',
    rounds: (n, ok) => `Rondas máx.: ${n} (${ok ? 'aprobación auto sin Medium/High' : 'requiere confirmación'})`,
    archRounds: (ok) => `Modo: Arquitectura (solo lectura · 1 ronda · ${ok ? 'aprobación auto sin Medium/High' : 'requiere confirmación'})`,
    botReadOnlyRounds: (ok) => `Modo: Chat de Bot (solo lectura · 1 ronda · ${ok ? 'aprobación auto sin Medium/High' : 'requiere confirmación'})`,
    hint: 'Haz clic para abrir o cerrar el panel lateral de ReviewDock'
  },
  fr: {
    none: 'Aucun réviseur sélectionné',
    noneShort: 'Aucun',
    joint: (n, list) => `Réviseurs conjoints (${n}) : ${list}`,
    single: (a) => `Réviseur par défaut : ${a}`,
    otherVendor: 'Autres',
    rounds: (n, ok) => `Tours max : ${n} (${ok ? 'validation auto sans Medium/High' : 'validation manuelle requise'})`,
    archRounds: (ok) => `Mode : Architecture (lecture seule · 1 tour · ${ok ? 'validation auto sans Medium/High' : 'validation manuelle requise'})`,
    botReadOnlyRounds: (ok) => `Mode : Chat Bot (lecture seule · 1 tour · ${ok ? 'validation auto sans Medium/High' : 'validation manuelle requise'})`,
    hint: 'Cliquer pour afficher ou masquer le panneau ReviewDock'
  },
  pt: {
    none: 'Nenhum revisor selecionado',
    noneShort: 'Nenhum',
    joint: (n, list) => `Revisores conjuntos (${n}): ${list}`,
    single: (a) => `Revisor padrão: ${a}`,
    otherVendor: 'Outros',
    rounds: (n, ok) => `Máx. rodadas: ${n} (${ok ? 'aprovar auto sem Medium/High' : 'confirmação manual necessária'})`,
    archRounds: (ok) => `Modo: Arquitetura (somente leitura · 1 rodada · ${ok ? 'aprovar auto sem Medium/High' : 'confirmação manual necessária'})`,
    botReadOnlyRounds: (ok) => `Modo: Chat do Bot (somente leitura · 1 rodada · ${ok ? 'aprovar auto sem Medium/High' : 'confirmação manual necessária'})`,
    hint: 'Clique para abrir ou fechar o painel lateral ReviewDock'
  },
  ru: {
    none: 'Ревьюеры не выбраны',
    noneShort: 'Нет',
    joint: (n, list) => `Совместные ревьюеры (${n}): ${list}`,
    single: (a) => `Ревьюер по умолчанию: ${a}`,
    otherVendor: 'Другие',
    rounds: (n, ok) => `Макс. раундов: ${n} (${ok ? 'автопропуск без Medium/High' : 'требуется подтверждение'})`,
    archRounds: (ok) => `Режим: Архитектура (только чтение · 1 раунд · ${ok ? 'автопропуск без Medium/High' : 'требуется подтверждение'})`,
    botReadOnlyRounds: (ok) => `Режим: Чат бота (только чтение · 1 раунд · ${ok ? 'автопропуск без Medium/High' : 'требуется подтверждение'})`,
    hint: 'Нажмите, чтобы открыть или скрыть панель ReviewDock'
  },
  tr: {
    none: 'Seçili inceleyici yok',
    noneShort: 'Yok',
    joint: (n, list) => `Ortak inceleyiciler (${n}): ${list}`,
    single: (a) => `Varsayılan inceleyici: ${a}`,
    otherVendor: 'Diğer',
    rounds: (n, ok) => `Maks. tur: ${n} (${ok ? 'Medium/High yoksa otomatik geç' : 'manuel onay gerekli'})`,
    archRounds: (ok) => `Mod: Mimari (salt okunur · 1 tur · ${ok ? 'Medium/High yoksa otomatik geç' : 'manuel onay gerekli'})`,
    botReadOnlyRounds: (ok) => `Mod: Bot Sohbeti (salt okunur · 1 tur · ${ok ? 'Medium/High yoksa otomatik geç' : 'manuel onay gerekli'})`,
    hint: 'ReviewDock yan panelini açmak veya kapatmak için tıklayın'
  },
  de: {
    none: 'Keine Prüfer ausgewählt',
    noneShort: 'Keine',
    joint: (n, list) => `Gemeinsame Prüfer (${n}): ${list}`,
    single: (a) => `Standard-Prüfer: ${a}`,
    otherVendor: 'Sonstige',
    rounds: (n, ok) => `Max. Runden: ${n} (${ok ? 'Auto-Freigabe ohne Medium/High' : 'manuelle Bestätigung nötig'})`,
    archRounds: (ok) => `Modus: Architektur (schreibgeschützt · 1 Runde · ${ok ? 'Auto-Freigabe ohne Medium/High' : 'manuelle Bestätigung nötig'})`,
    botReadOnlyRounds: (ok) => `Modus: Bot-Chat (schreibgeschützt · 1 Runde · ${ok ? 'Auto-Freigabe ohne Medium/High' : 'manuelle Bestätigung nötig'})`,
    hint: 'Klicken, um die ReviewDock-Seitenleiste umzuschalten'
  }
}

export function formatStatusSummary(
  config: CrConfig,
  uiLocale: SupportedUiLocale = 'en',
  options?: { isBotHomeOnly?: boolean }
): { text: string; tooltip: string } {
  const reviewers = config.reviewers
  const dict = TOOLTIP_I18N[uiLocale] ?? TOOLTIP_I18N.en
  const sep = uiLocale === 'zh' || uiLocale === 'zh-Hant' ? '、' : ', '
  let text: string
  let firstLine: string
  if (reviewers.length === 0) {
    text = `ReviewDock · ${dict.noneShort}`
    firstLine = dict.none
  } else if (reviewers.length > 1) {
    const counts = new Map<AgentId, number>()
    for (const slotId of reviewers) {
      const base = baseAgentOf(slotId)
      counts.set(base, (counts.get(base) ?? 0) + 1)
    }
    const hasDuplicateBase = Array.from(counts.values()).some(c => c > 1)
    const grouped = Array.from(counts.entries()).map(([base, count]) => (count > 1 ? `${base} ×${count}` : base))
    if (hasDuplicateBase && counts.size === 1) {
      text = `ReviewDock · ${grouped[0]}`
    } else if (hasDuplicateBase) {
      text = `ReviewDock (${reviewers.length}) · ${grouped.join('+')}`
    } else {
      text = `ReviewDock (${reviewers.length}) · ${reviewers.join('+')}`
    }
    const displayLabels = reviewers.map(slotId => {
      if (!hasDuplicateBase && !isExtraSlotId(slotId)) return slotId
      const choice = getSlotChoice(config, slotId)
      const customLabel = isExtraSlotId(slotId) ? config.extraSlots?.[slotId]?.label : undefined
      return formatSlotDisplayLabel(slotId, choice, undefined, reviewers, customLabel)
    })
    firstLine = dict.joint(reviewers.length, displayLabels.join(sep))
  } else {
    const slotId = reviewers[0]
    const base = baseAgentOf(slotId)
    const choice = getSlotChoice(config, slotId)
    const summary =
      base === 'devin'
        ? ((choice as DevinModelChoice | undefined)?.model ?? config.agents.devin.model)
        : formatAgentSummary((choice as AgentModelChoice | undefined) ?? config.agents[base])
    text = `ReviewDock · ${base} · ${summary}`
    firstLine = dict.single(isExtraSlotId(slotId) ? formatSlotDisplayLabel(slotId, choice, undefined, reviewers, config.extraSlots?.[slotId]?.label) : base)
  }
  const devinVendor = config.agents.devin.vendor === 'Other' ? dict.otherVendor : config.agents.devin.vendor
  const roundsLine = options?.isBotHomeOnly
    ? dict.botReadOnlyRounds(config.reviewPolicy.allowPassAtMaxRoundsWithoutMediumOrHigh)
    : dict.rounds(config.reviewPolicy.maxRounds, config.reviewPolicy.allowPassAtMaxRoundsWithoutMediumOrHigh)
  const tooltip = [
    firstLine,
    `Codex: ${formatAgentSummary(config.agents.codex)}`,
    `Devin: ${devinVendor} / ${config.agents.devin.model}`,
    roundsLine,
    dict.hint
  ].join('\n')
  return { text, tooltip }
}
