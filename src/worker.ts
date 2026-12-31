import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  checkRemoteReviewDockInstalled,
  clearRemoteDiscoveryCaches,
  detectOrcaUiLocale,
  discoverCatalog,
  discoverRemoteCatalog,
  listPairedEnvironments,
  readActiveWorkspaceExecutionHost,
  resolveRemoteWorktreeById
} from './catalog'
import {
  baseAgentOf,
  buildStandardChoice,
  buildWorkspaceProfileEntry,
  DEFAULT_AGENT_ORDER,
  DEFAULT_REVIEW_MODE,
  DEFAULT_REVIEW_SCOPE,
  findDirectWorkspaceProfile,
  formatStatusSummary,
  getConfigPath,
  getSlotChoice,
  inferSpeedFromModelId,
  isAgentId,
  isExtraSlotId,
  isFastSpeedValue,
  isKnownSlotInConfig,
  isLatestTrackableAgent,
  isReviewMode,
  isReviewScopeMode,
  isStandardAgentId,
  isValidReviewerSlotId,
  MAX_EXTRA_SLOTS_PER_AGENT,
  MAX_TOTAL_EXTRA_SLOTS,
  nextExtraSlotId,
  normalizeAgentLayout,
  normalizeBotWorkspaceKey,
  normalizeDevinChoice,
  normalizeLeadReviewer,
  normalizeReviewers,
  normalizeReviewMode,
  normalizeReviewPolicy,
  normalizeStandardChoice,
  pickDistinctChoiceForNewSlot,
  readConfigFile,
  resolveConfigWithCatalog,
  resolveEffectiveConfigForWorkspace,
  resolveEffectiveSlotChoice,
  resolveGitCommonDirRepoKey,
  resolveLatestChoiceForAgent,
  resolveWorkspaceProfileIdentifiers,
  sanitizeWorkspaceFocus,
  slotKeyOf,
  syncAllFollowLatestMirrors,
  type WorkspaceProfileContext,
  workspaceProfileCoreEquals,
  writeConfig
} from './config'
import { extractCodexModelAndEffort, injectCodexServiceTierIntoCommand } from './codex-launch-hook'
import { normalizeWorkspaceRelativePath } from './findings'
import { releaseAllProcessLocks } from './lock'
import type {
  AgentId,
  AgentModelSelection,
  CatalogSourceKind,
  CoordinatorStrategy,
  CrBotWorkspaceMeta,
  CrCatalog,
  CrConfig,
  CrExtraSlot,
  CrFixPlan,
  CrFocusedWorkspaceMeta,
  CrFocusRunSessionResult,
  CrPresetApplyResult,
  CrRemoteCapabilities,
  CrRemoteHostError,
  CrReviewLaunchResult,
  CrReviewPolicy,
  CrRetryPreview,
  CrStateSnapshot,
  CrTargetRuntime,
  CrWorkspaceProfile,
  DevinModelChoice,
  ReviewerSelection,
  ReviewerSlotId,
  ReviewMode,
  ReviewScopeMode,
  RetryScope,
  StandardAgentId,
  SupportedUiLocale
} from './protocol'
import { attachAvailableRounds, buildRemoteScopeToken, buildRoundSnapshot, clearWorkspaceRun, computeRemoteCapabilities, continueFixAndReReview, continueNextRound, createLocalTargetRuntime, createPairedRemoteTargetRuntime, detectFocusedConversationForWorkspace, evaluateContinueFixAndReReview, execCli, extractEnvironmentIdFromHostId, finalizeRunLifecycle, type FocusedWorkspaceInfo, getActiveCodexLaunchSlots, getActiveDevinLaunchSlots, getRunStatus, hasActiveReviewForAgent, isConcreteBotWorkspacePath, isDesignProposalRun, isPairedRemoteHostId, isRunActive, latestWorkspaceRun, listWorkspaceDesignDocCandidates, markManagedAncestorStopped, MAX_DESIGN_DOCS, needsPostReviewFinalization, normalizeOwnerContinueNote, normalizeRemoteWorkspacePath, planRetryCarryForward, previewWorkspaceScopeAsync, probeRunLiveStates, readRunReportDocument, reapplyFixerPatch, reconcileExternalRunState, reconcileRunStatus, resolveActiveRunStartedAt, resolveEffectiveMaxRounds, resolveFixPlan, resolveGitScopeAsync, resolveNextRound, reuseRunRequest, revertFixerPatch, launchCapabilities, resolveOrcaCliBin, runMultiAgentReview, SAFE_SERVICE_TIER_RE, sameLocalWorkspacePath, sameRemoteWorkspacePath, selectWorkspace, setRunFindingDecision, signOffReviewRun, stopActiveReview, toRetryPreview, validateDesignDocPath, validateProjectReviewPath, validateRemoteRelativePath, verifyWorkspace, workspacePointerRun } from './review-runner'

export { extractCodexModelAndEffort, injectCodexServiceTierIntoCommand }

const activeWorkerDisposers = new Set<() => void>()

// L1: Short-TTL cache + in-flight deduplication for probeRunLiveStates so overlapping
// panel (3s) and watcher (4s) polls do not duplicate Orca CLI spawns.
const DEFAULT_LIVE_PROBE_CACHE_TTL_MS = 2200
const DEFAULT_CATALOG_RECHECK_COOLDOWN_MS = 30_000

function resolveLiveProbeCacheTtlMs(): number {
  const raw = process.env.CR_MODEL_SWITCHER_LIVE_PROBE_TTL_MS?.trim()
  if (raw) {
    const parsed = Number.parseInt(raw, 10)
    if (Number.isFinite(parsed) && parsed >= 0) return parsed
  }
  return DEFAULT_LIVE_PROBE_CACHE_TTL_MS
}

function resolveCatalogRecheckCooldownMs(): number {
  const raw = process.env.CR_MODEL_SWITCHER_CATALOG_RECHECK_COOLDOWN_MS?.trim()
  if (raw) {
    const parsed = Number.parseInt(raw, 10)
    if (Number.isFinite(parsed) && parsed >= 0) return parsed
  }
  return DEFAULT_CATALOG_RECHECK_COOLDOWN_MS
}

export function isCatalogDegraded(catalog: CrCatalog): boolean {
  if (catalog.devinSource === 'orca-cache' || catalog.devinSource === 'builtin') {
    return true
  }
  for (const source of Object.values(catalog.sources)) {
    if (source === 'builtin') return true
  }
  return false
}

function devinSourceQualityRank(source: CatalogSourceKind): number {
  if (source === 'devin-cache') return 3
  if (source === 'devin-cli') return 2
  if (source === 'orca-cache') return 1
  return 0
}

function standardSourceQualityRank(source: CatalogSourceKind): number {
  return source === 'orca-cache' ? 1 : 0
}

export function mergeHigherQualityCatalog(
  current: CrCatalog,
  candidate: CrCatalog
): { catalog: CrCatalog; upgraded: boolean } {
  let upgraded = false
  let devinVendors = current.devinVendors
  let devinSource = current.devinSource
  if (devinSourceQualityRank(candidate.devinSource) > devinSourceQualityRank(current.devinSource)) {
    devinVendors = candidate.devinVendors
    devinSource = candidate.devinSource
    upgraded = true
  }

  const agents: CrCatalog['agents'] = { ...current.agents }
  const sources: CrCatalog['sources'] = { ...current.sources }
  const configuredModels: Partial<Record<StandardAgentId, string>> = {
    ...(current.configuredModels ?? {})
  }
  for (const id of Object.keys(current.sources) as StandardAgentId[]) {
    if (standardSourceQualityRank(candidate.sources[id]) > standardSourceQualityRank(current.sources[id])) {
      agents[id] = candidate.agents[id]
      sources[id] = candidate.sources[id]
      if (candidate.configuredModels?.[id]) {
        configuredModels[id] = candidate.configuredModels[id]
      }
      upgraded = true
    }
  }

  if (!upgraded) return { catalog: current, upgraded: false }
  return {
    catalog: {
      devinVendors,
      agents,
      sources,
      devinSource,
      ...(Object.keys(configuredModels).length > 0 ? { configuredModels } : {}),
      updatedAt: candidate.updatedAt
    },
    upgraded: true
  }
}

// Returns true when the preset's model selection exists in the given catalog
// for the agent. Used to skip preset writes for models missing from a
// non-builtin (locally discovered) catalog source.
export function presetModelInCatalog(catalog: CrCatalog, agent: AgentId, wanted: AgentModelSelection): boolean {
  if (agent === 'devin') {
    const devinWanted = wanted as DevinModelChoice
    return catalog.devinVendors.some(
      (v) =>
        v.vendor === devinWanted.vendor &&
        v.models.some(
          (m) => m.family === devinWanted.family && m.efforts.some((e) => e.id === devinWanted.model)
        )
    )
  }
  const entries = (catalog.agents as Record<string, { id: string }[]> | undefined)?.[agent]
  return Array.isArray(entries) && entries.some((m) => m.id === wanted.model)
}

// L4: Strict runtime input validators for panel config-mutating RPC handlers.
function assertAgentId(value: unknown, label = 'agent'): AgentId {
  if (!isAgentId(value)) throw Error(`Invalid ${label}: expected a supported AgentId`)
  return value
}

function assertValidSlotId(value: unknown, label = 'agent'): ReviewerSlotId {
  if (!isValidReviewerSlotId(value)) throw Error(`Invalid ${label}: expected a supported ReviewerSlotId`)
  return value
}

function assertExistingSlotId(effective: CrConfig, value: unknown, label = 'agent'): ReviewerSlotId {
  const slotId = assertValidSlotId(value, label)
  if (!isKnownSlotInConfig(effective, slotId)) {
    throw Error(`Unknown ${label}: slot "${slotId}" does not exist`)
  }
  return slotId
}

function assertOptionalSlotLabel(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw Error('Invalid label: expected a string')
  const trimmed = value.trim().slice(0, 60)
  return trimmed || undefined
}

function parseOptionalExtraChoice(
  baseAgent: AgentId,
  raw: unknown,
  fallbackAgents: CrConfig['agents']
): AgentModelSelection | undefined {
  if (raw === undefined) return undefined
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw Error('Invalid choice: expected an object')
  }
  const rec = raw as Record<string, unknown>
  if (typeof rec.model !== 'string' || !rec.model.trim()) {
    throw Error('Invalid choice.model: expected a non-empty string')
  }
  if (baseAgent === 'devin') {
    const model = rec.model.trim()
    const family = typeof rec.family === 'string' ? rec.family.trim() : ''
    if (/fusion/i.test(model) || /fusion/i.test(family)) {
      throw Error('Fusion models are not supported')
    }
    return normalizeDevinChoice(rec, fallbackAgents.devin)
  }
  return normalizeStandardChoice(rec, fallbackAgents[baseAgent])
}

function assertNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw Error(`Invalid ${label}: expected a non-empty string`)
  return value.trim()
}

function assertOptionalString(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw Error(`Invalid ${label}: expected a string`)
  return value
}

function assertOptionalBoolean(value: unknown, label: string): boolean | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') throw Error(`Invalid ${label}: expected a boolean`)
  return value
}

// L1: Validate optional workspace binding passed by workspace-scoped panel writes.
function assertOptionalWorkspaceKey(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !value.trim()) {
    throw Error('Invalid expectedWorkspaceKey: expected a non-empty string')
  }
  return value.trim()
}

function assertRequiredRevision(value: unknown): void {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw Error('Invalid expectedRevision: expected a safe integer')
  }
}

class WorkspaceChangedError extends Error {
  constructor() {
    super('WORKSPACE_CHANGED: Active workspace changed. Refresh and retry.')
  }
}

function assertExpectedWorkspaceMatch(
  expectedWorkspaceKey: string | undefined,
  resolvedWorkspaceKey: string | null
): void {
  if (expectedWorkspaceKey !== undefined && expectedWorkspaceKey !== resolvedWorkspaceKey) {
    throw new WorkspaceChangedError()
  }
}

export function deactivate(): void {
  for (const dispose of activeWorkerDisposers) {
    try { dispose() } catch { /* ignore */ }
  }
  activeWorkerDisposers.clear()
  // Release any exclusive file locks held by this worker process (M5).
  try { releaseAllProcessLocks() } catch { /* ignore */ }
}
const DEFAULT_PROBE_TIMEOUT_MS = 140

type WorkerStrings = {
  statusErrorText: string
  statusErrorTooltip: string
  startedReview: (agents: string, dir: string) => string
  refreshedCatalog: (devinCount: number, codexCount: number) => string
}

const WORKER_I18N: Record<SupportedUiLocale, WorkerStrings> = {
  en: {
    statusErrorText: 'ReviewDock error',
    statusErrorTooltip: 'Open ReviewDock panel for details',
    startedReview: (a, dir) => `Started ${a}. Report directory: ${dir}`,
    refreshedCatalog: (d, c) => `Refreshed model catalogs (${d} Devin families, ${c} Codex models)`
  },
  zh: {
    statusErrorText: 'ReviewDock 读取失败',
    statusErrorTooltip: '打开面板查看原因',
    startedReview: (a, dir) => `已启动 ${a}。报告目录：${dir}`,
    refreshedCatalog: (d, c) => `已刷新模型目录（Devin ${d} 个模型系列，Codex ${c} 个模型）`
  },
  'zh-Hant': {
    statusErrorText: 'ReviewDock 讀取失敗',
    statusErrorTooltip: '開啟面板查看原因',
    startedReview: (a, dir) => `已啟動 ${a}。報告目錄：${dir}`,
    refreshedCatalog: (d, c) => `已重新整理模型目錄（Devin ${d} 個模型系列，Codex ${c} 個模型）`
  },
  ja: {
    statusErrorText: 'ReviewDock エラー',
    statusErrorTooltip: 'パネルを開いて詳細を確認してください',
    startedReview: (a, dir) => `${a} を起動しました。レポート出力先: ${dir}`,
    refreshedCatalog: (d, c) => `モデル一覧を更新しました（Devin ${d} シリーズ、Codex ${c} モデル）`
  },
  ko: {
    statusErrorText: 'ReviewDock 오류',
    statusErrorTooltip: '패널을 열어 세부 정보를 확인하세요',
    startedReview: (a, dir) => `${a} 시작됨. 리포트 경로: ${dir}`,
    refreshedCatalog: (d, c) => `모델 목록 새로고침 완료 (Devin ${d}개 제품군, Codex ${c}개 모델)`
  },
  es: {
    statusErrorText: 'Error de ReviewDock',
    statusErrorTooltip: 'Abre el panel de ReviewDock para ver detalles',
    startedReview: (a, dir) => `Iniciado: ${a}. Directorio de informes: ${dir}`,
    refreshedCatalog: (d, c) => `Catálogos actualizados (${d} familias Devin, ${c} modelos Codex)`
  },
  fr: {
    statusErrorText: 'Erreur ReviewDock',
    statusErrorTooltip: 'Ouvrez le panneau ReviewDock pour plus de détails',
    startedReview: (a, dir) => `Lancé : ${a}. Dossier des rapports : ${dir}`,
    refreshedCatalog: (d, c) => `Catalogues actualisés (${d} familles Devin, ${c} modèles Codex)`
  },
  pt: {
    statusErrorText: 'Erro no ReviewDock',
    statusErrorTooltip: 'Abra o painel ReviewDock para ver detalhes',
    startedReview: (a, dir) => `Iniciado: ${a}. Diretório de relatórios: ${dir}`,
    refreshedCatalog: (d, c) => `Catálogos atualizados (${d} famílias Devin, ${c} modelos Codex)`
  },
  ru: {
    statusErrorText: 'Ошибка ReviewDock',
    statusErrorTooltip: 'Откройте панель ReviewDock для подробностей',
    startedReview: (a, dir) => `Запущено: ${a}. Каталог отчётов: ${dir}`,
    refreshedCatalog: (d, c) => `Каталоги обновлены (Devin: ${d}, Codex: ${c})`
  },
  tr: {
    statusErrorText: 'ReviewDock hatası',
    statusErrorTooltip: 'Ayrıntılar için ReviewDock panelini açın',
    startedReview: (a, dir) => `Başlatıldı: ${a}. Rapor dizini: ${dir}`,
    refreshedCatalog: (d, c) => `Model katalogları yenilendi (${d} Devin ailesi, ${c} Codex modeli)`
  },
  de: {
    statusErrorText: 'ReviewDock-Fehler',
    statusErrorTooltip: 'ReviewDock-Panel für Details öffnen',
    startedReview: (a, dir) => `Gestartet: ${a}. Berichtsverzeichnis: ${dir}`,
    refreshedCatalog: (d, c) => `Modellkataloge aktualisiert (${d} Devin-Serien, ${c} Codex-Modelle)`
  }
}


function resolveProbeTimeoutMs(): number {
  const raw = process.env.CR_MODEL_SWITCHER_PROBE_TIMEOUT_MS?.trim()
  if (!raw) return DEFAULT_PROBE_TIMEOUT_MS
  const parsed = Number.parseInt(raw, 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_PROBE_TIMEOUT_MS
}

export function readPluginVersion(manifestPath?: string): string {
  const override = manifestPath !== undefined ? manifestPath : process.env.CR_MODEL_SWITCHER_MANIFEST_PATH
  let candidates: string[]
  if (override !== undefined) {
    const trimmedPath = override.trim()
    if (!trimmedPath) return ''
    candidates = [trimmedPath]
  } else {
    const here = path.dirname(fileURLToPath(import.meta.url))
    candidates = [
      path.resolve(here, '..', 'orca-plugin.json'),
      path.resolve(here, 'orca-plugin.json')
    ]
  }
  for (const candidate of candidates) {
    try {
      const raw = fs.readFileSync(candidate, 'utf8')
      const parsed = JSON.parse(raw) as { version?: unknown }
      if (typeof parsed?.version === 'string') {
        const trimmed = parsed.version.trim()
        if (trimmed) return trimmed
      }
    } catch {
      // Safe fallback: missing or unreadable manifest must never throw.
    }
  }
  return ''
}

type RunFocusRole = 'coordinator' | 'reviewer' | 'fixer'
export type RunFocusTerminalCandidate = { terminalId: string; role: RunFocusRole; agent?: AgentId; slotId?: ReviewerSlotId }
export type RunFocusSessionCandidate = { handle: string; role: RunFocusRole; agent?: AgentId; slotId?: ReviewerSlotId }
export type RunFocusTargets = {
  terminals: RunFocusTerminalCandidate[]
  sessions: RunFocusSessionCandidate[]
  fallbackTarget?: { role: RunFocusRole; agent?: AgentId; slotId?: ReviewerSlotId }
}

function isTerminalHandle(value: unknown): value is string {
  return typeof value === 'string' && value.trim().startsWith('term_')
}

export function normalizeSessionHandle(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const raw = value.trim()
  if (!raw || /\s/.test(raw)) return null
  if (raw.startsWith('orca_session_id:')) {
    const id = raw.slice('orca_session_id:'.length)
    return /^[a-zA-Z0-9._:-]+$/.test(id) ? `orca_session_id:${id}` : null
  }
  if (raw.startsWith('structured-agent-session-')) {
    const rest = raw.slice('structured-agent-session-'.length)
    const colonIdx = rest.indexOf(':')
    const id = colonIdx >= 0 ? rest.slice(0, colonIdx) : rest
    if (!/^[a-zA-Z0-9._-]+$/.test(id)) return null
    if (colonIdx >= 0) {
      const paneId = rest.slice(colonIdx + 1)
      if (!/^[a-zA-Z0-9._:-]+$/.test(paneId)) return null
    }
    return `orca_session_id:${id}`
  }
  return null
}

type HostWorkspaceRow = {
  id: string
  kind: 'worktree' | 'folder'
  path: string
  hostId: string | null
}

function normalizeHostWorkspaceId(id?: string): string {
  return typeof id === 'string' ? id.trim().replace(/^id:/, '') : ''
}

function isLocalWorkspaceRow(row: HostWorkspaceRow): boolean {
  return row.hostId === 'local' || (row.hostId === null && row.kind === 'folder')
}

export function resolveHostWorkspaceId(
  run: Pick<CrReviewLaunchResult, 'workspaceId' | 'workspacePath' | 'kind'>,
  workspaces?: readonly HostWorkspaceRow[]
): string | undefined {
  const rawRunId = typeof run.workspaceId === 'string' ? run.workspaceId.trim() : ''
  const normalizedRunId = normalizeHostWorkspaceId(rawRunId)
  const rows = Array.isArray(workspaces) ? workspaces : []

  if (rawRunId) {
    const byId = rows.find(w => {
      if (!w?.id) return false
      return w.id === rawRunId || normalizeHostWorkspaceId(w.id) === normalizedRunId
    })
    if (byId?.id) return byId.id
  }

  if (run.workspacePath) {
    const localPathMatches = rows.filter(w =>
      w?.id && isLocalWorkspaceRow(w) && sameLocalWorkspacePath(w.path, run.workspacePath)
    )
    if (localPathMatches.length === 1) {
      return localPathMatches[0].id
    }
    if (localPathMatches.length > 1) {
      const kindMatch = run.kind
        ? localPathMatches.find(w => w.kind === run.kind)
        : undefined
      if (kindMatch?.id) return kindMatch.id
      return localPathMatches[0].id
    }
  }

  if (rawRunId && !rawRunId.startsWith('identity:')) {
    return rawRunId
  }
  return undefined
}

export function collectRunFocusTargets(run: CrReviewLaunchResult): RunFocusTargets {
  const terminals: RunFocusTerminalCandidate[] = []
  const sessions: RunFocusSessionCandidate[] = []
  const seenTerms = new Set<string>()
  const seenSessions = new Set<string>()
  let fallbackTarget: { role: RunFocusRole; agent?: AgentId; slotId?: ReviewerSlotId } | undefined

  const pushHandle = (raw: unknown, role: RunFocusRole, agent?: AgentId, slotId?: ReviewerSlotId) => {
    if (isTerminalHandle(raw)) {
      const id = raw.trim()
      if (!seenTerms.has(id)) {
        seenTerms.add(id)
        terminals.push({ terminalId: id, role, ...(agent ? { agent } : {}), ...(slotId ? { slotId } : {}) })
      }
    } else {
      const handle = normalizeSessionHandle(raw)
      if (handle && !seenSessions.has(handle)) {
        seenSessions.add(handle)
        sessions.push({ handle, role, ...(agent ? { agent } : {}), ...(slotId ? { slotId } : {}) })
      }
    }
  }

  // 1. Coordinator handle (open first)
  if (run.coordinator && run.coordinator.handle) {
    pushHandle(run.coordinator.handle, 'coordinator', run.coordinator.agent)
    if (!fallbackTarget) fallbackTarget = { role: 'coordinator', ...(run.coordinator.agent ? { agent: run.coordinator.agent } : {}) }
  }

  // 2. Active / incomplete reviewers: liveState === 'working' first, then accepted/pending/unknown
  const launched = Array.isArray(run.launched) ? run.launched : []
  const isIncompleteReviewer = (item: CrReviewLaunchResult['launched'][number]) =>
    item.stage !== 'reportReady' && item.status !== 'failed' && item.status !== 'cancelled' && !item.sessionClosedAt

  for (const item of launched) {
    if (isIncompleteReviewer(item) && item.liveState === 'working') {
      pushHandle(item.launchRef, 'reviewer', item.agent, item.slotId)
      if (!fallbackTarget) fallbackTarget = { role: 'reviewer', agent: item.agent, ...(item.slotId ? { slotId: item.slotId } : {}) }
    }
  }
  for (const item of launched) {
    if (isIncompleteReviewer(item) && (item.status === 'accepted' || item.status === 'pending' || item.status === 'unknown')) {
      pushHandle(item.launchRef, 'reviewer', item.agent, item.slotId)
      if (!fallbackTarget) fallbackTarget = { role: 'reviewer', agent: item.agent, ...(item.slotId ? { slotId: item.slotId } : {}) }
    }
  }

  // 2.5. Active Lead Reviewer confirmation session
  if (
    run.leadConfirmation &&
    (run.leadConfirmation.phase === 'confirming' || run.leadConfirmation.phase === 'pending') &&
    !run.leadConfirmation.sessionClosedAt
  ) {
    if (run.leadConfirmation.launchRef) {
      pushHandle(run.leadConfirmation.launchRef, 'reviewer', run.leadConfirmation.agent, run.leadConfirmation.slotId)
      if (!fallbackTarget) {
        fallbackTarget = { role: 'reviewer', agent: run.leadConfirmation.agent, slotId: run.leadConfirmation.slotId }
      }
    } else if (run.leadReviewer) {
      const leadItem = launched.find(item => slotKeyOf(item) === run.leadReviewer && !item.sessionClosedAt)
      if (leadItem?.launchRef) {
        pushHandle(leadItem.launchRef, 'reviewer', leadItem.agent, leadItem.slotId)
        if (!fallbackTarget) {
          fallbackTarget = { role: 'reviewer', agent: leadItem.agent, ...(leadItem.slotId ? { slotId: leadItem.slotId } : {}) }
        }
      }
    }
  }

  // 3. Active fixer in fixHandoff (queue fixing -> fixHandoff.launchRef -> queue queued)
  const handoff = run.fixHandoff
  if (handoff) {
    const queue = Array.isArray(handoff.queue) ? handoff.queue : []
    for (const step of queue) {
      if (step.phase === 'fixing' && !step.sessionClosedAt) {
        pushHandle(step.launchRef, 'fixer', step.agent, step.slotId)
        if (!fallbackTarget) fallbackTarget = { role: 'fixer', agent: step.agent, ...(step.slotId ? { slotId: step.slotId } : {}) }
      }
    }
    if ((handoff.phase === 'fixing' || handoff.phase === 'fixApplied') && handoff.launchRef) {
      pushHandle(handoff.launchRef, 'fixer', handoff.fixer, handoff.fixerSlotId)
      if (!fallbackTarget) fallbackTarget = { role: 'fixer', agent: handoff.fixer, ...(handoff.fixerSlotId ? { slotId: handoff.fixerSlotId } : {}) }
    }
    for (const step of queue) {
      if (step.phase === 'queued' && !step.sessionClosedAt) {
        pushHandle(step.launchRef, 'fixer', step.agent, step.slotId)
        if (!fallbackTarget) fallbackTarget = { role: 'fixer', agent: step.agent, ...(step.slotId ? { slotId: step.slotId } : {}) }
      }
    }
  }

  // 4. Fallback: any remaining open reviewer/fixer/coordinator handle (e.g. just completed)
  for (const item of launched) {
    if (!item.sessionClosedAt) {
      pushHandle(item.launchRef, 'reviewer', item.agent, item.slotId)
      if (!fallbackTarget) fallbackTarget = { role: 'reviewer', agent: item.agent, ...(item.slotId ? { slotId: item.slotId } : {}) }
    }
  }
  if (handoff?.queue) {
    for (const step of handoff.queue) {
      if (!step.sessionClosedAt) pushHandle(step.launchRef, 'fixer', step.agent, step.slotId)
    }
  }
  if (run.coordinator?.handle) {
    pushHandle(run.coordinator.handle, 'coordinator', run.coordinator.agent)
  }

  return { terminals, sessions, ...(fallbackTarget ? { fallbackTarget } : {}) }
}

async function inspectAgentSession(handle: string): Promise<{ title?: string; terminalId?: string }> {
  const clean = handle.trim()
  if (!clean) return {}
  try {
    const cli = resolveOrcaCliBin()
    const { stdout } = await execCli(
      cli,
      ['agent', 'show', clean, '--environment', 'local', '--json'],
      { timeout: 1500, maxBuffer: 2 * 1024 * 1024 }
    )
    const parsed = JSON.parse(stdout) as {
      ok?: boolean
      result?: {
        title?: string
        terminalHandle?: string
        handle?: string
        places?: Array<{ title?: string; terminalHandle?: string; handle?: string }>
      }
    }
    if (parsed?.ok !== true || !parsed.result) return {}
    const places = Array.isArray(parsed.result.places) ? parsed.result.places : []
    const first = places[0] ?? parsed.result
    const title = typeof first?.title === 'string' && first.title.trim()
      ? first.title.trim()
      : (typeof parsed.result.title === 'string' && parsed.result.title.trim() ? parsed.result.title.trim() : undefined)
    const termPlace = places.find(p => isTerminalHandle(p?.terminalHandle) || isTerminalHandle(p?.handle))
    const rawTerm = termPlace?.terminalHandle ?? termPlace?.handle ?? parsed.result.terminalHandle ?? parsed.result.handle
    const terminalId = isTerminalHandle(rawTerm) ? rawTerm.trim() : undefined
    return { ...(title ? { title } : {}), ...(terminalId ? { terminalId } : {}) }
  } catch {
    return {}
  }
}

async function inspectAgentSessionFromList(handle: string, workspaceSelector?: string): Promise<{ title?: string; terminalId?: string }> {
  const normalized = normalizeSessionHandle(handle)
  if (!normalized) return {}
  const bareId = normalized.replace(/^orca_session_id:/, '')
  const trimmedSelector = typeof workspaceSelector === 'string' ? workspaceSelector.trim() : ''
  const selector = trimmedSelector
    ? (/^(?:id:|identity:|folder:|path:|name:|branch:)/.test(trimmedSelector) ? trimmedSelector : `id:${trimmedSelector}`)
    : ''
  try {
    const cli = resolveOrcaCliBin()
    const args = selector
      ? ['agent', 'list', '--worktree', selector, '--environment', 'local', '--json']
      : ['agent', 'list', '--environment', 'local', '--json']
    const { stdout } = await execCli(cli, args, { timeout: 1500, maxBuffer: 2 * 1024 * 1024 })
    const parsed = JSON.parse(stdout) as {
      ok?: boolean
      result?: {
        agents?: Array<{
          orcaSessionId?: string
          title?: string
          terminalHandle?: string
          handle?: string
          paneKey?: string
        }>
      }
    }
    if (parsed?.ok !== true || !Array.isArray(parsed.result?.agents)) return {}
    const matched = parsed.result.agents.find(a => {
      if (!a) return false
      const sid = typeof a.orcaSessionId === 'string' ? a.orcaSessionId.trim() : ''
      if (sid && (sid === bareId || sid === normalized || normalizeSessionHandle(sid) === normalized)) return true
      if (normalizeSessionHandle(a.handle) === normalized) return true
      if (normalizeSessionHandle(a.paneKey) === normalized) return true
      return false
    })
    if (!matched) return {}
    const title = typeof matched.title === 'string' && matched.title.trim() ? matched.title.trim() : undefined
    const rawTerm = isTerminalHandle(matched.terminalHandle)
      ? matched.terminalHandle
      : (isTerminalHandle(matched.handle) ? matched.handle : undefined)
    const terminalId = rawTerm ? rawTerm.trim() : undefined
    return { ...(title ? { title } : {}), ...(terminalId ? { terminalId } : {}) }
  } catch {
    return {}
  }
}

const WINDOWS_DRIVE_PATH_RE = /^[A-Za-z]:[\\/]/
const SHELL_QUOTE_SPLICE_RE = /'(?:"\\\\"|\\'|"'")'/

function isAnyAbsolutePath(targetPath: string): boolean {
  return path.isAbsolute(targetPath) || WINDOWS_DRIVE_PATH_RE.test(targetPath)
}

function canonicalizeExistingPath(targetPath: string): string {
  const resolved = path.resolve(targetPath)
  try {
    return fs.realpathSync(resolved)
  } catch {
    try {
      const parentReal = fs.realpathSync(path.dirname(resolved))
      return path.join(parentReal, path.basename(resolved))
    } catch {
      return resolved
    }
  }
}

/**
 * Tokenize a POSIX shell-quoted command string (including Orca's terminal launcher
 * backslash splices `'"\\"'` and single-quote splices `'\''` / `'"'"'`) into unescaped
 * argv-like tokens while preserving unquoted Windows backslashes (`C:\Users\...`).
 */
export function tokenizeOrcaShellCommand(raw: string): string[] {
  const tokens: string[] = []
  let current = ''
  let hasToken = false
  let mode: 'none' | 'single' | 'double' = 'none'

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (mode === 'single') {
      if (ch === "'") {
        mode = 'none'
      } else {
        current += ch
      }
      continue
    }
    if (mode === 'double') {
      if (ch === '"') {
        mode = 'none'
      } else if (ch === '\\' && i + 1 < raw.length) {
        const next = raw[i + 1]
        if (next === '\\' || next === '"' || next === '$' || next === '`') {
          current += next
          i++
        } else {
          current += ch
        }
      } else {
        current += ch
      }
      continue
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current)
        current = ''
        hasToken = false
      }
      continue
    }
    if (ch === "'") {
      mode = 'single'
      hasToken = true
      continue
    }
    if (ch === '"') {
      mode = 'double'
      hasToken = true
      continue
    }
    if (ch === '\\' && i + 1 < raw.length) {
      const next = raw[i + 1]
      if (next === "'" || next === '"') {
        current += next
        hasToken = true
        i++
        continue
      }
    }
    current += ch
    hasToken = true
  }
  if (hasToken) {
    tokens.push(current)
  }
  return tokens
}

export function isPathContainedInDirForPlatform(
  candidatePath: string,
  dirPath: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  const winMode =
    platform === 'win32' ||
    (WINDOWS_DRIVE_PATH_RE.test(candidatePath) && WINDOWS_DRIVE_PATH_RE.test(dirPath))
  if (winMode) {
    const resolveWin = (target: string): string => {
      if (platform === 'win32' && process.platform === 'win32') {
        return canonicalizeExistingPath(target)
      }
      return path.win32.resolve(target.replace(/\//g, '\\'))
    }
    const resolvedDir = resolveWin(dirPath).toLowerCase()
    const resolvedCandidate = resolveWin(candidatePath).toLowerCase()
    const rel = path.win32.relative(resolvedDir, resolvedCandidate)
    return Boolean(rel) && !rel.startsWith('..') && !path.win32.isAbsolute(rel)
  }
  const resolvedDir = canonicalizeExistingPath(dirPath)
  const resolvedCandidate = canonicalizeExistingPath(candidatePath)
  const rel = path.relative(resolvedDir, resolvedCandidate)
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel)
}

const DEFAULT_PANEL_TRANSPORT_MAX_BYTES = 220 * 1024

function truncateTransportString(value: string | undefined, maxChars: number): string | undefined {
  if (typeof value !== 'string') return value
  if (value.length <= maxChars) return value
  return value.slice(0, Math.max(1, maxChars - 1)) + '…'
}

function isLedgerEntryOpenBlockerForTransport(entry: CrFindingsLedger['entries'][number]): boolean {
  if (entry.severity !== 'high' && entry.severity !== 'medium') return false
  if (entry.validity === 'rejected' || entry.validity === 'withdrawn') return false
  if (entry.disposition === 'accepted_risk' || entry.disposition === 'wont_fix' || entry.disposition === 'deferred') return false
  if (entry.verification === 'fixed') return false
  return true
}

function transportEntryPriority(entry: CrFindingsLedger['entries'][number]): number {
  const openBlocker = isLedgerEntryOpenBlockerForTransport(entry)
  const sevRank = entry.severity === 'high' ? 0 : entry.severity === 'medium' ? 1 : entry.severity === 'low' ? 2 : 3
  if (openBlocker) return sevRank
  const closed =
    entry.validity === 'rejected' ||
    entry.validity === 'withdrawn' ||
    entry.disposition === 'accepted_risk' ||
    entry.disposition === 'wont_fix' ||
    entry.disposition === 'deferred' ||
    entry.verification === 'fixed'
  return (closed ? 20 : 10) + sevRank
}

/**
 * Pure, non-mutating IPC transport projection ensuring `orca.panels.post("cr.runChanged", ...)`
 * and panel RPC run snapshots stay safely under Orca's 256 KiB post payload ceiling.
 * Disk `run-meta.json` and `findings-ledger.json` are NEVER modified.
 */
export function projectRunForPanelTransport<T extends CrReviewLaunchResult | null>(
  run: T,
  maxBytes = DEFAULT_PANEL_TRANSPORT_MAX_BYTES
): T {
  if (!run) return run
  const budget = Math.max(32 * 1024, Math.floor(maxBytes))
  const projected = structuredClone(run) as CrReviewLaunchResult

  // Stage 0: Always strip `findingsLedger.entries[].history` (unused by panel UI).
  if (projected.findingsLedger && Array.isArray(projected.findingsLedger.entries)) {
    for (const entry of projected.findingsLedger.entries) {
      if (Array.isArray(entry.history) && entry.history.length > 0) {
        entry.history = []
      }
    }
  }
  const measure = () => Buffer.byteLength(JSON.stringify(projected), 'utf8')
  if (measure() <= budget) return projected as T

  // Stage 1: Gracefully trim verbose per-entry text fields & redundant observation/verification details.
  if (projected.findingsLedger && Array.isArray(projected.findingsLedger.entries)) {
    for (const entry of projected.findingsLedger.entries) {
      entry.detail = truncateTransportString(entry.detail, 240)
      entry.evidence = truncateTransportString(entry.evidence, 240)
      entry.leadReason = truncateTransportString(entry.leadReason, 220)
      entry.leadRevisedSummary = truncateTransportString(entry.leadRevisedSummary, 220)
      entry.leadRecommendedFix = truncateTransportString(entry.leadRecommendedFix, 220)
      entry.validityReason = truncateTransportString(entry.validityReason, 180)
      entry.dispositionReason = truncateTransportString(entry.dispositionReason, 180)
      entry.verificationReason = truncateTransportString(entry.verificationReason, 180)
      entry.counterEvidence = truncateTransportString(entry.counterEvidence, 180)
      if (Array.isArray(entry.observations) && entry.observations.length > 0) {
        entry.observations = entry.observations.slice(-4).map((o) => ({
          ...o,
          ...(o.title ? { title: truncateTransportString(o.title, 160)! } : {}),
          ...(o.detail ? { detail: truncateTransportString(o.detail, 120) } : {}),
          ...(o.evidence ? { evidence: truncateTransportString(o.evidence, 120) } : {})
        }))
      }
      if (Array.isArray(entry.verifications) && entry.verifications.length > 0) {
        entry.verifications = entry.verifications.slice(-4).map((v) => ({
          ...v,
          ...(v.reason ? { reason: truncateTransportString(v.reason, 120) } : {}),
          ...(v.evidence ? { evidence: truncateTransportString(v.evidence, 120) } : {})
        }))
      }
    }
  }
  if (Array.isArray(projected.dedupedFindings)) {
    for (const f of projected.dedupedFindings) {
      f.detail = truncateTransportString(f.detail, 240)
      f.evidence = truncateTransportString(f.evidence, 240)
    }
  }
  if (projected.leadConfirmation?.summary) {
    projected.leadConfirmation.summary = truncateTransportString(projected.leadConfirmation.summary, 1200)
  }
  if (measure() <= budget) return projected as T

  // Stage 2: When findingsLedger is populated, trim redundant dedupedFindings copy.
  if (
    projected.findingsLedger &&
    Array.isArray(projected.findingsLedger.entries) &&
    projected.findingsLedger.entries.length > 0 &&
    Array.isArray(projected.dedupedFindings) &&
    projected.dedupedFindings.length > 40
  ) {
    projected.dedupedFindings = projected.dedupedFindings.slice(0, 40)
    if (measure() <= budget) return projected as T
  }

  // Stage 3: Compact and cap extreme ledgers (prioritizing open High/Medium blockers).
  if (projected.findingsLedger && Array.isArray(projected.findingsLedger.entries) && projected.findingsLedger.entries.length > 0) {
    const totalEntryCount = projected.findingsLedger.entries.length
    const prioritized = [...projected.findingsLedger.entries]
      .sort((a, b) => {
        const pa = transportEntryPriority(a)
        const pb = transportEntryPriority(b)
        if (pa !== pb) return pa - pb
        return (b.lastSeenRound || 0) - (a.lastSeenRound || 0)
      })
      .map((entry) => ({
        issueId: entry.issueId,
        severity: entry.severity,
        ...(entry.file ? { file: entry.file } : {}),
        ...(entry.line !== undefined ? { line: entry.line } : {}),
        ...(entry.isDirectory ? { isDirectory: true } : {}),
        title: truncateTransportString(entry.title, 140) || entry.issueId,
        firstSeenRound: entry.firstSeenRound,
        lastSeenRound: entry.lastSeenRound,
        sources: entry.sources,
        observations: [],
        validity: entry.validity,
        ...(entry.validityActor ? { validityActor: entry.validityActor } : {}),
        ...(entry.withdrawnWithEvidence ? { withdrawnWithEvidence: true } : {}),
        disposition: entry.disposition,
        ...(entry.dispositionActor ? { dispositionActor: entry.dispositionActor } : {}),
        verification: entry.verification,
        ...(entry.verificationActor ? { verificationActor: entry.verificationActor } : {}),
        ...(entry.requiresVerification ? { requiresVerification: true } : {}),
        ...(entry.originalSeverity ? { originalSeverity: entry.originalSeverity } : {}),
        ...(entry.leadDecision ? { leadDecision: entry.leadDecision } : {}),
        ...(entry.leadSeverity ? { leadSeverity: entry.leadSeverity } : {}),
        ...(entry.leadRank !== undefined ? { leadRank: entry.leadRank } : {}),
        ...(entry.mergedInto ? { mergedInto: entry.mergedInto } : {}),
        history: []
      }))

    projected.findingsLedger.entries = prioritized
    if (measure() > budget) {
      let lo = 0
      let hi = prioritized.length
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2)
        projected.findingsLedger.entries = prioritized.slice(0, mid)
        if (measure() <= budget) lo = mid
        else hi = mid - 1
      }
      projected.findingsLedger.entries = prioritized.slice(0, lo)
      if (lo < totalEntryCount) {
        projected.findingsLedger.truncatedForTransport = true
        projected.findingsLedger.totalEntryCount = totalEntryCount
      }
    }
    if (measure() <= budget) return projected as T
  }

  // Stage 4: Final defensive backstop for extreme non-ledger fields.
  if (Array.isArray(projected.dedupedFindings) && projected.dedupedFindings.length > 0) {
    projected.dedupedFindings = projected.dedupedFindings.slice(0, 20).map((f) => ({
      ...f,
      title: truncateTransportString(f.title, 140) || f.id,
      detail: undefined,
      evidence: undefined
    }))
  }
  if (Array.isArray(projected.launched)) {
    for (const item of projected.launched) {
      if (item.error) item.error = truncateTransportString(item.error, 500)
    }
  }
  if (measure() > budget && Array.isArray(projected.availableRounds) && projected.availableRounds.length > 5) {
    projected.availableRounds = projected.availableRounds.slice(-5)
  }
  return projected as T
}

export function buildWatcherRunSignature(run: CrReviewLaunchResult): string {
  const launchedSig = (run.launched || [])
    .map(x => [
      x.slotId || x.agent,
      x.status,
      x.stage,
      x.liveState || '',
      x.waitingOnHuman ? 1 : 0,
      x.reportMtimeMs || 0,
      x.reportSize || 0,
      x.findings?.parsed ? `${x.findings.verdict}:${x.findings.high}:${x.findings.medium}:${x.findings.low}:${x.findings.info}` : '',
      x.crossReviewReady ? 1 : 0,
      x.error || ''
    ].join(':'))
    .join('|')
  const dedupSig = Array.isArray(run.dedupedFindings)
    ? run.dedupedFindings.map(d => `${d.id}:${d.issueId || ''}:${d.severity}:${(d.sources || []).join('+')}`).join(',')
    : ''
  const ledgerSig = run.findingsLedger && Array.isArray(run.findingsLedger.entries)
    ? `${run.findingsLedger.round}:${run.findingsLedger.leadConfirmationStatus || ''}:${run.findingsLedger.entries.map(e => `${e.issueId}:${e.severity}:${e.validity}:${e.disposition}:${e.verification}:${e.leadDecision || ''}:${(e.sources || []).join('+')}:${Array.isArray(e.observations) ? e.observations.length : 0}:${Array.isArray(e.verifications) ? e.verifications.map(v => `${v.slotId}@${v.round}:${v.result}`).join(';') : ''}`).join(',')}`
    : ''
  const gateSig = run.gate
    ? `${run.gate.verdict}:${run.gate.reason || ''}:${run.gate.coverageStatus || ''}:${run.gate.high}:${run.gate.medium}:${run.gate.low}:${run.gate.info}`
    : ''
  const leadSig = run.leadConfirmation
    ? `${run.leadConfirmation.phase}:${run.leadConfirmation.confirmedCount || 0}:${run.leadConfirmation.rejectedCount || 0}:${run.leadConfirmation.downgradedCount || 0}:${run.leadConfirmation.addedCount || 0}:${run.leadConfirmation.error || ''}`
    : ''
  const planSig = run.fixPlanConfirmation
    ? `${run.fixPlanConfirmation.phase}:${run.fixPlanConfirmation.attempt}:${run.fixPlanConfirmation.error || ''}:${(run.fixPlanConfirmation.approvals || []).map(a => `${a.slotId}:${a.verdict || ''}:${a.liveState || ''}:${a.attempt || 0}`).join(',')}`
    : ''
  const archCrossSig = run.architectureCrossReview
    ? `${run.architectureCrossReview.phase}:${run.architectureCrossReview.round}:${(run.architectureCrossReview.readySlots || []).join('+')}`
    : ''
  const fixSig = run.fixHandoff
    ? `${run.fixHandoff.phase}:${run.fixHandoff.liveState || ''}:${(run.fixHandoff.queue || []).map(s => `${s.slotId || s.agent}:${s.phase}:${s.liveState || ''}:${s.patchPath || ''}`).join(',')}`
    : ''
  return [
    run.runId,
    run.round,
    run.convergenceLocked ? 1 : 0,
    run.stalledAt || 0,
    run.stopRequestedAt || 0,
    run.summaryUpdatedAt || 0,
    run.sessionsClosedCount || 0,
    launchedSig,
    dedupSig,
    ledgerSig,
    gateSig,
    leadSig,
    planSig,
    archCrossSig,
    fixSig
  ].join('#')
}

export default function activate(orca: OrcaWorkerApi): void {
  let saved: ReturnType<typeof readConfigFile> | undefined
  let revision = Date.now() * 1000
  let cachedCatalog: CrCatalog = discoverCatalog()
  let lastCatalogCheckAt = Date.now()
  let uiLocale: SupportedUiLocale = detectOrcaUiLocale()
  const pluginVersion = readPluginVersion()
  const strings = () => WORKER_I18N[uiLocale] ?? WORKER_I18N.en

  const maybeRecheckDegradedCatalog = (): boolean => {
    if (process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY === '1') return false
    if (!isCatalogDegraded(cachedCatalog)) return false
    const now = Date.now()
    if (now - lastCatalogCheckAt < resolveCatalogRecheckCooldownMs()) return false
    try {
      const candidate = discoverCatalog()
      const merged = mergeHigherQualityCatalog(cachedCatalog, candidate)
      if (merged.upgraded) {
        cachedCatalog = merged.catalog
        revision++
        return true
      }
      return false
    } finally {
      lastCatalogCheckAt = Date.now()
    }
  }

  // Per-workspace profile state & sync cache for agent.launch.before
  const workspaceCtxById = new Map<string, WorkspaceProfileContext>()
  const lastResolvedScopeByWs = new Map<string, {
    reviewMode: ReviewMode
    reviewScope: ReviewScopeMode
    scopeToken?: string
    headSha?: string
    baselineDigest?: string
  }>()
  let workspaceGeneration = 0
  let lastSnapshotWorkspaceKey: string | null = null
  let lastSnapshotBotWorkspaceId: string | null = null
  let lastVisibleProfile: string | undefined
  let lastSnapshotRevision = 0

  type WorkspaceListRow = {
    id: string
    kind: 'worktree' | 'folder'
    path: string
    hostId: string | null
    name: string
    project?: string | null
    projectId?: string | null
    branch: string | null
  }

  type ResolvedFocusedContext = {
    rawWorkspace: FocusedWorkspaceInfo
    targetWorkspace: FocusedWorkspaceInfo
    isBotWorkspace: boolean
    isBotHomeOnly: boolean
    botWorkspace?: CrBotWorkspaceMeta
    coordinatorWorkspaceId?: string
    coordinatorWorkspacePath?: string
    targetRuntime?: CrTargetRuntime
    remoteCapabilities?: CrRemoteCapabilities
    remoteCatalog?: CrCatalog
    remoteError?: CrRemoteHostError
  }

  const safeBotDisplayName = (rawName: string | undefined, resolvedPath: string): string => {
    const fallback = path.basename(resolvedPath) || 'Bot'
    if (typeof rawName !== 'string') return fallback
    const trimmed = rawName.trim()
    if (!trimmed || trimmed === 'Bots' || trimmed === '.' || trimmed === '..' || /[/\\\x00-\x1f]/.test(trimmed)) {
      return fallback
    }
    return trimmed
  }

  const isLocalBotFolderRow = (row: { kind?: string; project?: string | null; path?: string; hostId?: string | null }): boolean => {
    if (!row?.path || row.kind !== 'folder') return false
    if (row.hostId !== 'local' && row.hostId !== null) return false
    return row.project === 'Bots' || isConcreteBotWorkspacePath(row.path)
  }

  // L9: Index non-focused rows in memory without running synchronous git rev-parse across all N rows.
  const buildProfileCtxFromRow = (row: {
    id: string
    kind: 'worktree' | 'folder'
    path: string
    hostId: string | null
    name: string
    project?: string | null
    projectId?: string | null
  }): WorkspaceProfileContext | null => {
    if (!row?.id || !row.path) return null
    if (row.hostId !== 'local' && !(row.hostId === null && row.kind === 'folder')) return null
    if (isLocalBotFolderRow(row)) {
      if (!isConcreteBotWorkspacePath(row.path)) return null
      const validBot = validateProjectReviewPath(row.path, [], { allowBotWorkspace: true })
      if (!validBot.ok) return null
      return {
        workspaceId: row.id,
        path: validBot.resolved,
        displayName: safeBotDisplayName(row.name, validBot.resolved),
        skipRepoInheritance: true
      }
    }
    const valid = validateProjectReviewPath(row.path)
    if (!valid.ok) return null
    const prevCached = workspaceCtxById.get(row.id) ?? workspaceCtxById.get(normalizeHostWorkspaceId(row.id))
    const preservedRepoKey =
      prevCached && prevCached.path === valid.resolved && prevCached.repoKey
        ? prevCached.repoKey
        : typeof row.projectId === 'string' && row.projectId.trim()
          ? `repo:${row.projectId.trim()}`
          : undefined
    return {
      workspaceId: row.id,
      path: valid.resolved,
      ...(preservedRepoKey ? { repoKey: preservedRepoKey } : {}),
      displayName: row.name || row.project || undefined
    }
  }

  // L9: Resolve git --git-common-dir repoKey ONLY for the single focused workspace.
  const buildProfileCtxFromFocusedWorkspace = (w: FocusedWorkspaceInfo): WorkspaceProfileContext | null => {
    if (!w?.workspaceId || !w.path) return null
    if (isPairedRemoteHostId(w.hostId)) {
      const hostPlatform =
        w.hostPlatform ??
        (w.targetRuntime?.kind === 'paired-remote' ? w.targetRuntime.hostPlatform : 'unknown')
      const norm = normalizeRemoteWorkspacePath(w.path, hostPlatform)
      if (!norm.ok) return null
      const ctx: WorkspaceProfileContext = {
        workspaceId: w.workspaceId,
        path: norm.normalized,
        hostId: w.hostId,
        hostPlatform: norm.hostPlatform,
        ...(w.isBotHomeOnly ? { skipRepoInheritance: true } : {}),
        ...(!w.isBotHomeOnly && typeof w.projectId === 'string' && w.projectId.trim()
          ? { repoKey: `repo:${w.projectId.trim()}` }
          : {}),
        displayName: w.displayName || w.project || undefined
      }
      workspaceCtxById.set(w.workspaceId, ctx)
      const normId = normalizeHostWorkspaceId(w.workspaceId)
      if (normId) workspaceCtxById.set(normId, ctx)
      return ctx
    }
    if (w.hostId !== 'local') return null
    const isBot = Boolean(w.isBotHomeOnly || (w.kind === 'folder' && (w.project === 'Bots' || isConcreteBotWorkspacePath(w.path))))
    if (isBot) {
      if (!isConcreteBotWorkspacePath(w.path)) return null
      const validBot = validateProjectReviewPath(w.path, [], { allowBotWorkspace: true })
      if (!validBot.ok) return null
      const ctx: WorkspaceProfileContext = {
        workspaceId: w.workspaceId,
        path: validBot.resolved,
        displayName: safeBotDisplayName(w.displayName, validBot.resolved),
        skipRepoInheritance: true
      }
      workspaceCtxById.set(w.workspaceId, ctx)
      const normId = normalizeHostWorkspaceId(w.workspaceId)
      if (normId) workspaceCtxById.set(normId, ctx)
      return ctx
    }
    const valid = validateProjectReviewPath(w.path)
    if (!valid.ok) return null
    const gitRepoKey = resolveGitCommonDirRepoKey(valid.resolved)
    const fallbackRepoKey =
      !gitRepoKey && typeof w.projectId === 'string' && w.projectId.trim()
        ? `repo:${w.projectId.trim()}`
        : undefined
    const ctx: WorkspaceProfileContext = {
      workspaceId: w.workspaceId,
      path: valid.resolved,
      ...(gitRepoKey ? { repoKey: gitRepoKey } : fallbackRepoKey ? { repoKey: fallbackRepoKey } : {}),
      displayName: w.displayName || w.project || undefined
    }
    workspaceCtxById.set(w.workspaceId, ctx)
    const normId = normalizeHostWorkspaceId(w.workspaceId)
    if (normId) workspaceCtxById.set(normId, ctx)
    return ctx
  }

  const indexWorkspaceListRows = (rows: ReadonlyArray<{
    id: string
    kind: 'worktree' | 'folder'
    path: string
    hostId: string | null
    name: string
    project?: string | null
    projectId?: string | null
  }>) => {
    for (const row of rows) {
      const ctx = buildProfileCtxFromRow(row)
      if (!ctx) continue
      workspaceCtxById.set(row.id, ctx)
      const normId = normalizeHostWorkspaceId(row.id)
      if (normId) workspaceCtxById.set(normId, ctx)
    }
  }

  const tryResolvePairedRemoteFocusedContext = async (
    ctx: { workspaceId?: string; displayName: string; branch: string },
    list: { workspaces: WorkspaceListRow[]; truncated: boolean }
  ): Promise<{ focusedCtx?: ResolvedFocusedContext; remoteError?: CrRemoteHostError } | null> => {
    const matchedRemoteRow = ctx.workspaceId
      ? list.workspaces.find(w => w.id === ctx.workspaceId && isPairedRemoteHostId(w.hostId))
      : undefined
    let hostId = matchedRemoteRow?.hostId ?? null
    let targetWsId = ctx.workspaceId?.trim() || ''
    if (!hostId) {
      const execHost = readActiveWorkspaceExecutionHost()
      if (execHost && isPairedRemoteHostId(execHost.executionHostId)) {
        hostId = execHost.executionHostId
        if (!targetWsId) targetWsId = execHost.workspaceKey || execHost.worktreeId || ''
      }
    }
    if (!hostId || !isPairedRemoteHostId(hostId)) return null
    const environmentId = extractEnvironmentIdFromHostId(hostId)
    if (!environmentId) return null

    const orcaBin = resolveOrcaCliBin()
    const envs = await listPairedEnvironments(orcaBin).catch(() => [])
    const matchedEnv = envs.find(e => e.id === environmentId || e.name === environmentId)
    const environmentName = matchedEnv?.name || environmentId
    const envPlatform = matchedEnv?.hostPlatform ?? 'unknown'

    const worktreeRes = targetWsId
      ? await resolveRemoteWorktreeById(orcaBin, environmentId, targetWsId)
      : { ok: false as const, code: 'not-found' as const, error: `No active workspace selected on paired host "${environmentName}"` }

    if (!worktreeRes.ok) {
      return {
        remoteError: {
          code: worktreeRes.code,
          hostId,
          environmentId,
          environmentName,
          message:
            worktreeRes.code === 'offline'
              ? `Paired host "${environmentName}" is offline or unreachable.`
              : worktreeRes.error
        }
      }
    }

    const wt = worktreeRes.worktree
    const norm = normalizeRemoteWorkspacePath(wt.path, envPlatform)
    if (!norm.ok) {
      return {
        remoteError: {
          code: 'unsupported',
          hostId,
          environmentId,
          environmentName,
          message: norm.reason
        }
      }
    }

    const [remoteHooksInstalled, remoteCatRes] = await Promise.all([
      checkRemoteReviewDockInstalled(orcaBin, environmentId).catch(() => false),
      discoverRemoteCatalog(orcaBin, environmentId).catch(() => ({ ok: false as const, error: 'Catalog unavailable' }))
    ])

    const targetRuntime = createPairedRemoteTargetRuntime({
      environmentId,
      environmentName,
      hostPlatform: norm.hostPlatform,
      remoteReviewDockInstalled: remoteHooksInstalled
    })
    const remoteCapabilities = computeRemoteCapabilities(targetRuntime)
    const isRemoteBot = wt.botOwned === true
    const remoteBotName = isRemoteBot ? (wt.displayName || wt.project || 'bot') : undefined
    const remoteWorkspace: FocusedWorkspaceInfo = {
      workspaceId: wt.id,
      hostId: targetRuntime.hostId,
      kind: wt.kind,
      path: norm.normalized,
      displayName: wt.displayName || ctx.displayName || wt.project,
      project: wt.project || wt.displayName,
      ...(wt.projectId ? { projectId: wt.projectId } : {}),
      branch: wt.branch || ctx.branch || '',
      targetRuntime,
      environmentId,
      environmentName,
      hostPlatform: norm.hostPlatform,
      remoteReviewDockInstalled: remoteHooksInstalled,
      ...(isRemoteBot ? { isBotWorkspace: true, isBotHomeOnly: true } : {})
    }
    return {
      focusedCtx: {
        rawWorkspace: remoteWorkspace,
        targetWorkspace: remoteWorkspace,
        isBotWorkspace: isRemoteBot,
        isBotHomeOnly: isRemoteBot,
        ...(isRemoteBot && remoteBotName
          ? {
              botWorkspace: {
                workspaceId: wt.id,
                name: remoteBotName,
                path: norm.normalized
              }
            }
          : {}),
        targetRuntime,
        remoteCapabilities,
        ...(remoteCatRes.ok ? { remoteCatalog: remoteCatRes.catalog } : {})
      }
    }
  }

  const resolveFocusedContextFromList = (
    ctx: { workspaceId?: string; displayName: string; branch: string },
    list: { workspaces: WorkspaceListRow[]; truncated: boolean }
  ): ResolvedFocusedContext => {
    const rawWorkspace = selectWorkspace(ctx, list)
    const looksLikeBot =
      rawWorkspace.hostId === 'local' &&
      rawWorkspace.kind === 'folder' &&
      (rawWorkspace.project === 'Bots' || isConcreteBotWorkspacePath(rawWorkspace.path))
    const validBot =
      looksLikeBot && isConcreteBotWorkspacePath(rawWorkspace.path)
        ? validateProjectReviewPath(rawWorkspace.path, [], { allowBotWorkspace: true })
        : null
    const isBotWorkspace = Boolean(looksLikeBot && validBot?.ok && isConcreteBotWorkspacePath(validBot.resolved))
    if (!isBotWorkspace) {
      return {
        rawWorkspace,
        targetWorkspace: rawWorkspace,
        isBotWorkspace: false,
        isBotHomeOnly: false,
        targetRuntime: createLocalTargetRuntime()
      }
    }
    const botResolvedPath = (validBot as { ok: true; resolved: string }).resolved
    const botName = safeBotDisplayName(rawWorkspace.displayName, botResolvedPath)
    const normalizedBotRaw: FocusedWorkspaceInfo = {
      ...rawWorkspace,
      path: botResolvedPath,
      displayName: botName,
      project: botName,
      isBotWorkspace: true
    }
    // Orca Bot workspaces always review the current Bot conversation in strictly read-only mode
    // (ignoring any legacy botTargets entries that may remain in ~/.orca/cr-models.json).
    const botOnlyWorkspace: FocusedWorkspaceInfo = {
      ...normalizedBotRaw,
      isBotHomeOnly: true
    }
    return {
      rawWorkspace: normalizedBotRaw,
      targetWorkspace: botOnlyWorkspace,
      isBotWorkspace: true,
      isBotHomeOnly: true,
      targetRuntime: createLocalTargetRuntime(),
      botWorkspace: {
        workspaceId: rawWorkspace.workspaceId,
        name: botName,
        path: botResolvedPath
      }
    }
  }

  const resolveFocusedContextWithPairedFallback = async (
    ctx: { workspaceId?: string; displayName: string; branch: string },
    list: { workspaces: WorkspaceListRow[]; truncated: boolean }
  ): Promise<{ focusedCtx: ResolvedFocusedContext | null; remoteError?: CrRemoteHostError }> => {
    try {
      return { focusedCtx: resolveFocusedContextFromList(ctx, list) }
    } catch (localErr) {
      const paired = await tryResolvePairedRemoteFocusedContext(ctx, list)
      if (paired?.focusedCtx) return { focusedCtx: paired.focusedCtx }
      if (paired?.remoteError) return { focusedCtx: null, remoteError: paired.remoteError }
      throw localErr
    }
  }

  type ConfigSnapshot = {
    config: CrConfig
    etag: string
    revision: number
  }

  const currentConfigSnapshot = (): ConfigSnapshot | null => {
    if (!saved) return null
    return { config: saved.config, etag: saved.etag, revision }
  }

  const shouldRetryFocusedRead = (generation: number, snap: ConfigSnapshot | null, pinned?: ConfigSnapshot): boolean => {
    if (generation !== workspaceGeneration) {
      // Reads can follow the new workspace; an edit or launch cannot.
      if (pinned) throw new WorkspaceChangedError()
      return true
    }
    return !pinned && (saved?.etag !== snap?.etag || (snap !== null && revision !== snap.revision))
  }

  const tryResolveFocusedState = async (
    pinnedConfigSnap?: ConfigSnapshot
  ): Promise<{
    wsCtx: WorkspaceProfileContext | null
    focusedCtx: ResolvedFocusedContext | null
    configSnap: ConfigSnapshot | null
    remoteError?: CrRemoteHostError
  }> => {
    if (!orca.host.has('workspace.readContext') || !orca.host.has('workspace.list')) {
      return { wsCtx: null, focusedCtx: null, configSnap: pinnedConfigSnap ?? currentConfigSnapshot() }
    }
    const initialGeneration = workspaceGeneration
    try {
      // 切区通知或配置更新可在两次主机查询之间到达。
      // 只使用同一工作区代次与同一配置版本下读取的上下文和列表，重试时始终重新读取最新配置。
      for (let attempt = 0; attempt < 20; attempt++) {
        const generation = workspaceGeneration
        const snapBefore = pinnedConfigSnap ?? currentConfigSnapshot()
        const ctx = await orca.host.call('workspace.readContext')
        if (shouldRetryFocusedRead(generation, snapBefore, pinnedConfigSnap)) continue
        if (!ctx) return { wsCtx: null, focusedCtx: null, configSnap: snapBefore }
        const list = await orca.host.call('workspace.list')
        if (shouldRetryFocusedRead(generation, snapBefore, pinnedConfigSnap)) continue
        if (!list || !Array.isArray(list.workspaces)) return { wsCtx: null, focusedCtx: null, configSnap: snapBefore }
        indexWorkspaceListRows(list.workspaces)
        const activeSnap = pinnedConfigSnap ?? currentConfigSnapshot()
        const resolved = await resolveFocusedContextWithPairedFallback(ctx, list)
        if (shouldRetryFocusedRead(generation, snapBefore, pinnedConfigSnap)) continue
        if (resolved.remoteError) {
          return { wsCtx: null, focusedCtx: null, configSnap: activeSnap, remoteError: resolved.remoteError }
        }
        if (!resolved.focusedCtx) {
          return { wsCtx: null, focusedCtx: null, configSnap: activeSnap }
        }
        const wsCtx = buildProfileCtxFromFocusedWorkspace(resolved.focusedCtx.targetWorkspace)
        return { wsCtx, focusedCtx: resolved.focusedCtx, configSnap: activeSnap }
      }
      return { wsCtx: null, focusedCtx: null, configSnap: pinnedConfigSnap ?? currentConfigSnapshot() }
    } catch {
      // A failed host call after a switch must not turn a pinned edit into a global edit.
      if (pinnedConfigSnap && initialGeneration !== workspaceGeneration) throw new WorkspaceChangedError()
      return { wsCtx: null, focusedCtx: null, configSnap: pinnedConfigSnap ?? currentConfigSnapshot() }
    }
  }

  const reloadSnapshot = (requireSame = false): ConfigSnapshot => {
    const file = readConfigFile()
    if (requireSame && saved && saved.etag !== file.etag) throw Error('Config was modified elsewhere. Refresh and retry.')
    if (!saved || saved.etag !== file.etag) revision = Math.max(revision + 1, file.config.revision)
    saved = file
    return { config: file.config, etag: file.etag, revision }
  }
  const reload = (requireSame = false) => reloadSnapshot(requireSame).config
  const forEditSnapshot = (expectedRevision?: number, conflictMessage?: string): ConfigSnapshot => {
    const snap = reloadSnapshot(true)
    if (expectedRevision !== undefined && snap.revision !== expectedRevision) {
      throw Error(conflictMessage ?? 'Config revision changed. Refresh and retry.')
    }
    return snap
  }
  const assertEditSnapshotStillCurrent = (
    base: ConfigSnapshot,
    expectedRevision?: number,
    conflictMessage?: string
  ): void => {
    if (!saved || saved.etag !== base.etag) {
      throw Error('Config was modified elsewhere. Refresh and retry.')
    }
    if (expectedRevision !== undefined && revision !== expectedRevision) {
      throw Error(conflictMessage ?? 'Config revision changed. Refresh and retry.')
    }
  }

  const computeRetryPreviewForWorkspace = (
    workspace: FocusedWorkspaceInfo | null | undefined,
    effective: CrConfig,
    opts?: {
      reviewMode?: ReviewMode
      reviewScope?: ReviewScopeMode
      scopeToken?: string
      headSha?: string
      baselineDigest?: string
      workspaceKey?: string | null
    }
  ): CrRetryPreview | undefined => {
    if (!workspace) return undefined
    try {
      const sourceRun = latestWorkspaceRun(workspace, effective.reviewPolicy)
      if (!sourceRun) return undefined
      const activeMode: ReviewMode = opts?.reviewMode ?? normalizeReviewMode(effective.reviewMode)
      const activeScope: ReviewScopeMode = opts?.reviewScope ?? (effective.reviewPolicy.reviewScope ?? DEFAULT_REVIEW_SCOPE)
      const isBotHomeOnly = Boolean(workspace.isBotHomeOnly)
      const maxRounds = resolveEffectiveMaxRounds({
        reviewMode: activeMode,
        isBotHomeOnly,
        configuredMaxRounds: effective.reviewPolicy.maxRounds,
        reviewerCount: effective.reviewers.length
      })
      const cachedScope = opts?.workspaceKey ? lastResolvedScopeByWs.get(opts.workspaceKey) : undefined
      const matchingCached = cachedScope && cachedScope.reviewMode === activeMode && cachedScope.reviewScope === activeScope
        ? cachedScope
        : undefined
      const scopeToken = opts?.scopeToken ?? matchingCached?.scopeToken
      const headSha = opts?.headSha ?? matchingCached?.headSha
      const baselineDigest = opts?.baselineDigest ?? matchingCached?.baselineDigest
      const targetRound = isBotHomeOnly
        ? 1
        : resolveNextRound(sourceRun, workspace, Date.now(), false, {
            scopeToken,
            headSha,
            baselineDigest,
            reviewScope: activeScope,
            reviewMode: activeMode,
            isBotHomeOnly,
            maxRounds
          })
      const plan = planRetryCarryForward({
        sourceRun,
        selectedSlots: effective.reviewers,
        config: effective,
        catalog: cachedCatalog,
        workspace,
        reviewMode: activeMode,
        reviewScope: activeScope,
        targetRound,
        scopeToken,
        headSha,
        baselineDigest
      })
      if (!plan.eligible && plan.fallbackReason === 'not-retryable-verdict') {
        return undefined
      }
      return toRetryPreview(plan)
    } catch {
      return undefined
    }
  }

  const snapshot = (
    wsCtx?: WorkspaceProfileContext | null,
    focusedCtx?: ResolvedFocusedContext | null,
    configSnap?: ConfigSnapshot | null,
    remoteError?: CrRemoteHostError
  ): CrStateSnapshot => {
    const activeConfig = configSnap?.config ?? saved!.config
    const isStaleConfigSnap = Boolean(configSnap && saved && configSnap.etag !== saved.etag)
    const activeCatalog = focusedCtx?.remoteCatalog ?? cachedCatalog
    const resolved = resolveEffectiveConfigForWorkspace(activeConfig, wsCtx ?? undefined)
    const resolvedEffective = resolveConfigWithCatalog(resolved.config, activeCatalog).config
    const { workspaceProfiles: _profiles, botTargets: _botTargets, ...panelConfig } = resolvedEffective
    const workspaceProfile = {
      workspaceKey: resolved.workspaceKey,
      repoKey: resolved.repoKey,
      ...(resolved.displayName ? { displayName: resolved.displayName } : {}),
      source: resolved.source,
      hasOverride: resolved.hasOverride,
      focus: resolved.focus
    }
    const isBotWorkspace = Boolean(focusedCtx?.isBotWorkspace)
    const effectiveRemoteError = remoteError ?? focusedCtx?.remoteError
    const targetRuntime = focusedCtx?.targetRuntime
    const isPairedRemote = targetRuntime?.kind === 'paired-remote'
    const remoteCapabilities = isPairedRemote ? (focusedCtx?.remoteCapabilities ?? computeRemoteCapabilities(targetRuntime)) : undefined
    const installedAgents = isPairedRemote ? activeCatalog.installedAgents : undefined
    const focusedWorkspaceMeta: CrFocusedWorkspaceMeta = {
      isBotWorkspace,
      ...(focusedCtx?.rawWorkspace?.workspaceId ? { workspaceId: focusedCtx.rawWorkspace.workspaceId } : {}),
      ...(focusedCtx?.rawWorkspace?.displayName ? { name: focusedCtx.rawWorkspace.displayName } : {}),
      ...(isPairedRemote && focusedCtx?.rawWorkspace?.path ? { path: focusedCtx.rawWorkspace.path } : {}),
      ...(isPairedRemote && focusedCtx?.rawWorkspace?.branch ? { branch: focusedCtx.rawWorkspace.branch } : {}),
      ...(isPairedRemote && focusedCtx?.rawWorkspace?.hostId ? { hostId: focusedCtx.rawWorkspace.hostId } : {}),
      ...(isPairedRemote ? { targetRuntime, remoteCapabilities } : {}),
      ...(effectiveRemoteError ? { remoteError: effectiveRemoteError } : {})
    }
    const botWorkspaceMeta = isBotWorkspace ? focusedCtx?.botWorkspace : undefined
    const nextBotWorkspaceId = botWorkspaceMeta ? botWorkspaceMeta.workspaceId : null
    let snapRevision = isStaleConfigSnap && configSnap ? configSnap.revision : revision
    if (!isStaleConfigSnap) {
      // 面板修订号反映当前工作区可见的变化。磁盘修订号和其他工作区的使用时间不参与比较。
      const visibleProfile = JSON.stringify([workspaceProfile, botWorkspaceMeta ?? null, targetRuntime ?? null, effectiveRemoteError ?? null, { ...panelConfig, revision: 0 }])
      if (
        lastVisibleProfile !== undefined &&
        (resolved.workspaceKey !== lastSnapshotWorkspaceKey || nextBotWorkspaceId !== lastSnapshotBotWorkspaceId)
      ) {
        workspaceGeneration++
      }
      if (lastVisibleProfile !== undefined && visibleProfile !== lastVisibleProfile && revision <= lastSnapshotRevision) {
        revision = Math.max(revision + 1, activeConfig.revision)
      }
      lastSnapshotRevision = revision
      lastVisibleProfile = visibleProfile
      lastSnapshotWorkspaceKey = resolved.workspaceKey
      lastSnapshotBotWorkspaceId = nextBotWorkspaceId
      snapRevision = revision
    }
    const retryPreview = computeRetryPreviewForWorkspace(
      focusedCtx?.targetWorkspace,
      resolvedEffective,
      { workspaceKey: resolved.workspaceKey }
    )
    return {
      config: panelConfig,
      revision: snapRevision,
      uiLocale,
      launchCapabilities,
      catalog: activeCatalog,
      configPath: getConfigPath(),
      pluginVersion,
      workspaceProfile,
      focusedWorkspace: focusedWorkspaceMeta,
      ...(isPairedRemote ? { targetRuntime, remoteCapabilities } : {}),
      ...(installedAgents ? { installedAgents } : {}),
      ...(effectiveRemoteError ? { remoteError: effectiveRemoteError } : {}),
      isBotWorkspace,
      ...(botWorkspaceMeta ? { botWorkspace: botWorkspaceMeta } : {}),
      ...(retryPreview ? { retryPreview } : {})
    }
  }

  // L2: In-process serial write queue so concurrent config writes always reload after await and never lose updates.
  let configWriteQueue: Promise<void> = Promise.resolve()
  const enqueueConfigWrite = <T>(task: () => Promise<T>): Promise<T> => {
    const next = configWriteQueue.then(task, task)
    configWriteQueue = next.then(() => undefined, () => undefined)
    return next
  }

  const syncFollowLatestMirrorsToDisk = async (): Promise<void> => {
    try {
      await enqueueConfigWrite(async () => {
        const latest = reloadSnapshot()
        if (latest.etag === 'missing') return
        const synced = syncAllFollowLatestMirrors(latest.config, cachedCatalog)
        if (!synced.changed) return
        const written = writeConfig(synced.config, latest.etag, getConfigPath(), {
          preserveRevision: true
        })
        saved = written
      })
    } catch {
      // Fail-soft: mirror sync must never block reads, refresh, or concurrent writers.
    }
  }

  const syncStatusBar = async (
    wsCtx?: WorkspaceProfileContext | null,
    focusedCtx?: ResolvedFocusedContext | null
  ): Promise<void> => {
    const dict = strings()
    const effectiveConfig = saved
      ? resolveConfigWithCatalog(
          resolveEffectiveConfigForWorkspace(saved.config, wsCtx ?? undefined).config,
          cachedCatalog
        ).config
      : undefined
    const { text, tooltip } = effectiveConfig
      ? formatStatusSummary(effectiveConfig, uiLocale, {
          isBotHomeOnly: Boolean(focusedCtx?.isBotHomeOnly)
        })
      : {
          text: dict.statusErrorText,
          tooltip: dict.statusErrorTooltip
        }
    try {
      await orca.host.call('statusBar.update', {
        id: 'cr-status',
        text,
        tone: 'accent',
        tooltip
      })
    } catch {
      // Status bar may be unavailable in headless or test environments.
    }
  }

  const persistAndBroadcast = async (
    next: CrConfig,
    expectedEtag: string,
    wsCtx?: WorkspaceProfileContext | null,
    protectedWorkspaceKey?: string | null,
    focusedCtx?: ResolvedFocusedContext | null,
    protectedBotKey?: string | null
  ): Promise<CrStateSnapshot> => {
    const written = writeConfig(next, expectedEtag, getConfigPath(), {
      protectedWorkspaceKey: protectedWorkspaceKey ?? undefined,
      protectedBotKey: protectedBotKey ?? undefined
    })
    saved = written
    revision = Math.max(revision + 1, written.config.revision)
    const writtenSnap: ConfigSnapshot = { config: written.config, etag: written.etag, revision }
    const snap = snapshot(wsCtx, focusedCtx, writtenSnap)
    orca.panels.post('cr.stateChanged', snap)
    await syncStatusBar(wsCtx, focusedCtx)
    return snap
  }

  const persistWorkspaceIndependentEdit = async (
    expectedRevision: number | undefined,
    mutate: (
      effective: CrConfig,
      currentGlobal: CrConfig,
      wsCtx: WorkspaceProfileContext | null
    ) => { nextEffective: CrConfig; focus?: string; includeLayout?: boolean },
    expectedWorkspaceKey?: string
  ): Promise<CrStateSnapshot> => {
    return enqueueConfigWrite(async () => {
      const base = forEditSnapshot(expectedRevision)
      const currentGlobal = base.config
      const { wsCtx, focusedCtx } = await tryResolveFocusedState(base)
      assertEditSnapshotStillCurrent(base, expectedRevision)
      const resolved = resolveEffectiveConfigForWorkspace(currentGlobal, wsCtx ?? undefined)
      assertExpectedWorkspaceMatch(expectedWorkspaceKey, resolved.workspaceKey)
      const activeCatalog = focusedCtx?.remoteCatalog ?? cachedCatalog
      const { nextEffective: rawNextEffective, focus, includeLayout } = mutate(
        resolveConfigWithCatalog(resolved.config, activeCatalog).config,
        currentGlobal,
        wsCtx
      )
      const nextEffective = resolveConfigWithCatalog(rawNextEffective, activeCatalog).config
      if (wsCtx && resolved.workspaceKey) {
        const now = Date.now()
        const existingEntry = findDirectWorkspaceProfile(currentGlobal, resolved.workspaceKey, wsCtx.workspaceId)
        const nextFocus = focus !== undefined ? sanitizeWorkspaceFocus(focus) : resolved.focus
        const entry = buildWorkspaceProfileEntry(nextEffective, {
          workspaceKey: resolved.workspaceKey,
          repoKey: resolved.repoKey,
          displayName: resolved.displayName,
          focus: nextFocus,
          updatedAt: now,
          lastUsedAt: now,
          includeLayout: Boolean(
            includeLayout ||
            existingEntry?.agentOrder ||
            existingEntry?.primaryAgents ||
            resolved.hasExplicitLayout
          )
        })
        const nextProfiles: Record<string, CrWorkspaceProfile> = {
          ...(currentGlobal.workspaceProfiles ?? {}),
          [resolved.workspaceKey]: entry
        }
        if (
          wsCtx.workspaceId &&
          wsCtx.workspaceId !== resolved.workspaceKey &&
          Object.hasOwn(nextProfiles, wsCtx.workspaceId)
        ) {
          delete nextProfiles[wsCtx.workspaceId]
        }
        return persistAndBroadcast(
          {
            ...currentGlobal,
            workspaceProfiles: nextProfiles
          },
          base.etag,
          wsCtx,
          resolved.workspaceKey,
          focusedCtx
        )
      }
      const nextGlobal: CrConfig = {
        ...currentGlobal,
        defaultAgent: nextEffective.defaultAgent,
        reviewers: nextEffective.reviewers,
        agentOrder: nextEffective.agentOrder,
        primaryAgents: nextEffective.primaryAgents,
        activePreset: nextEffective.activePreset,
        agents: nextEffective.agents,
        reviewMode: normalizeReviewMode(nextEffective.reviewMode),
        reviewPolicy: nextEffective.reviewPolicy
      }
      const nextGlobalLead = normalizeLeadReviewer(nextEffective.leadReviewer, nextEffective.reviewers)
      if (nextGlobalLead) {
        nextGlobal.leadReviewer = nextGlobalLead
      } else {
        delete nextGlobal.leadReviewer
      }
      if (nextEffective.extraSlots && Object.keys(nextEffective.extraSlots).length > 0) {
        nextGlobal.extraSlots = structuredClone(nextEffective.extraSlots)
      } else {
        delete nextGlobal.extraSlots
      }
      return persistAndBroadcast(nextGlobal, base.etag, null, null, focusedCtx)
    })
  }

  try { reload() } catch { /* Detailed error will be surfaced when the panel reads state. */ }
  void tryResolveFocusedState()
    .then(({ wsCtx, focusedCtx }) => syncStatusBar(wsCtx, focusedCtx))
    .catch(() => syncStatusBar(null))

  try {
    const wsSub = orca.events?.on?.('workspace.changed', async () => {
      workspaceGeneration++
      try {
        reloadSnapshot()
        maybeRecheckDegradedCatalog()
        const { wsCtx, focusedCtx, configSnap, remoteError } = await tryResolveFocusedState()
        const snap = snapshot(wsCtx, focusedCtx, configSnap, remoteError)
        orca.panels.post('cr.stateChanged', snap)
        await syncStatusBar(wsCtx, focusedCtx)
      } catch {
        // Ignore transient errors while workspace switches.
      }
    })
    if (wsSub && typeof wsSub.dispose === 'function') {
      activeWorkerDisposers.add(() => wsSub.dispose())
    }
  } catch {
    // Host environment may not expose events subscription.
  }

  orca.panels.handle('cr.getState', async () => {
    reloadSnapshot()
    const nextLocale = detectOrcaUiLocale()
    if (nextLocale !== uiLocale) {
      uiLocale = nextLocale
      revision++
    }
    if (maybeRecheckDegradedCatalog()) {
      void syncFollowLatestMirrorsToDisk()
    }
    const { wsCtx, focusedCtx, configSnap, remoteError } = await tryResolveFocusedState()
    const snap = snapshot(wsCtx, focusedCtx, configSnap, remoteError)
    void syncStatusBar(wsCtx, focusedCtx)
    return snap
  })

  const refreshCatalog = async (): Promise<CrStateSnapshot> => {
    reloadSnapshot()
    clearRemoteDiscoveryCaches()
    cachedCatalog = discoverCatalog()
    lastCatalogCheckAt = Date.now()
    uiLocale = detectOrcaUiLocale()
    await syncFollowLatestMirrorsToDisk()
    revision++
    const { wsCtx, focusedCtx, configSnap, remoteError } = await tryResolveFocusedState()
    const snap = snapshot(wsCtx, focusedCtx, configSnap, remoteError)
    orca.panels.post('cr.stateChanged', snap)
    await syncStatusBar(wsCtx, focusedCtx)
    return snap
  }
  orca.panels.handle('cr.refreshCatalog', refreshCatalog)

  orca.panels.handle('cr.setDefaultAgent', async (input) => {
    const slotId = assertValidSlotId(input?.agent)
    const expectedWorkspaceKey = assertOptionalWorkspaceKey(input?.expectedWorkspaceKey)
    return persistWorkspaceIndependentEdit(
      input?.expectedRevision,
      (effective) => {
        const verified = assertExistingSlotId(effective, slotId, 'agent')
        const nextReviewers = [verified]
        const nextLead = normalizeLeadReviewer(effective.leadReviewer, nextReviewers)
        const nextEffective: CrConfig = {
          ...effective,
          defaultAgent: verified,
          reviewers: nextReviewers
        }
        if (nextLead) nextEffective.leadReviewer = nextLead
        else delete nextEffective.leadReviewer
        return { nextEffective }
      },
      expectedWorkspaceKey
    )
  })

  orca.panels.handle('cr.setReviewers', async (input) => {
    if (!Array.isArray(input?.reviewers)) throw Error('Invalid reviewers: expected an array of ReviewerSlotId')
    const validated = input.reviewers.map(id => assertValidSlotId(id, 'reviewer'))
    const expectedWorkspaceKey = assertOptionalWorkspaceKey(input?.expectedWorkspaceKey)
    return persistWorkspaceIndependentEdit(
      input?.expectedRevision,
      (effective) => {
        const verified = validated.map(id => assertExistingSlotId(effective, id, 'reviewer'))
        const next = normalizeReviewers(verified, effective.agentOrder, effective.defaultAgent)
        const nextLead = normalizeLeadReviewer(effective.leadReviewer, next.reviewers)
        const nextEffective: CrConfig = {
          ...effective,
          reviewers: next.reviewers,
          defaultAgent: next.defaultAgent
        }
        if (nextLead) nextEffective.leadReviewer = nextLead
        else delete nextEffective.leadReviewer
        return { nextEffective }
      },
      expectedWorkspaceKey
    )
  })

  orca.panels.handle('cr.toggleReviewer', async (input) => {
    const slotId = assertValidSlotId(input?.agent)
    const expectedWorkspaceKey = assertOptionalWorkspaceKey(input?.expectedWorkspaceKey)
    return persistWorkspaceIndependentEdit(
      input?.expectedRevision,
      (effective) => {
        const verified = assertExistingSlotId(effective, slotId, 'agent')
        const existing = effective.reviewers
        const candidate: ReviewerSlotId[] = existing.includes(verified)
          ? existing.filter((id) => id !== verified)
          : [...existing, verified]
        const next = normalizeReviewers(candidate, effective.agentOrder, effective.defaultAgent)
        const nextLead = normalizeLeadReviewer(effective.leadReviewer, next.reviewers)
        const nextEffective: CrConfig = {
          ...effective,
          reviewers: next.reviewers,
          defaultAgent: next.defaultAgent
        }
        if (nextLead) nextEffective.leadReviewer = nextLead
        else delete nextEffective.leadReviewer
        return { nextEffective }
      },
      expectedWorkspaceKey
    )
  })

  orca.panels.handle('cr.setLeadReviewer', async (input) => {
    const rawAgent = input?.agent
    const expectedWorkspaceKey = assertOptionalWorkspaceKey(input?.expectedWorkspaceKey)
    if (rawAgent !== null && rawAgent !== undefined && rawAgent !== '') {
      assertValidSlotId(rawAgent, 'leadReviewer')
    }
    return persistWorkspaceIndependentEdit(
      input?.expectedRevision,
      (effective) => {
        const nextEffective: CrConfig = { ...effective }
        if (rawAgent === null || rawAgent === undefined || rawAgent === '') {
          delete nextEffective.leadReviewer
          return { nextEffective }
        }
        const verified = assertExistingSlotId(effective, rawAgent, 'leadReviewer')
        if (!effective.reviewers.includes(verified)) {
          throw Error('Lead reviewer must be one of the currently selected reviewers')
        }
        nextEffective.leadReviewer = verified
        return { nextEffective }
      },
      expectedWorkspaceKey
    )
  })

  orca.panels.handle('cr.addExtraSlot', async (input) => {
    const baseAgent = assertAgentId(input?.baseAgent, 'baseAgent')
    const label = assertOptionalSlotLabel(input?.label)
    const selectInReviewers = assertOptionalBoolean(input?.selectInReviewers, 'selectInReviewers')
    const expectedWorkspaceKey = assertOptionalWorkspaceKey(input?.expectedWorkspaceKey)
    let createdSlotId: ReviewerSlotId = ''
    const snap = await persistWorkspaceIndependentEdit(
      input?.expectedRevision,
      (effective) => {
        const slotId = nextExtraSlotId(baseAgent, effective.extraSlots)
        if (!slotId) {
          throw Error(
            `Extra slot limit reached (max ${MAX_EXTRA_SLOTS_PER_AGENT} extra slots per agent, ${MAX_TOTAL_EXTRA_SLOTS} total)`
          )
        }
        const explicitChoice = parseOptionalExtraChoice(baseAgent, input?.choice, effective.agents)
        const choice = explicitChoice ?? pickDistinctChoiceForNewSlot(baseAgent, effective, cachedCatalog)
        const newSlot: CrExtraSlot = {
          id: slotId,
          baseAgent,
          ...(label ? { label } : {}),
          choice
        }
        const nextExtraSlots: Record<string, CrExtraSlot> = {
          ...(effective.extraSlots ? structuredClone(effective.extraSlots) : {}),
          [slotId]: newSlot
        }
        const layout = normalizeAgentLayout(effective.primaryAgents, effective.agentOrder, nextExtraSlots)
        const candidateReviewers =
          selectInReviewers === false
            ? effective.reviewers
            : [...effective.reviewers, slotId]
        const nextRev = normalizeReviewers(candidateReviewers, layout.agentOrder, effective.defaultAgent)
        createdSlotId = slotId
        return {
          nextEffective: {
            ...effective,
            extraSlots: nextExtraSlots,
            primaryAgents: layout.primaryAgents,
            agentOrder: layout.agentOrder,
            reviewers: nextRev.reviewers,
            defaultAgent: nextRev.defaultAgent
          }
        }
      },
      expectedWorkspaceKey
    )
    return { snapshot: snap, slotId: createdSlotId }
  })

  orca.panels.handle('cr.removeExtraSlot', async (input) => {
    const slotId = assertValidSlotId(input?.slotId, 'slotId')
    if (!isExtraSlotId(slotId)) {
      throw Error('Cannot remove a primary agent slot')
    }
    const expectedWorkspaceKey = assertOptionalWorkspaceKey(input?.expectedWorkspaceKey)
    return persistWorkspaceIndependentEdit(
      input?.expectedRevision,
      (effective) => {
        assertExistingSlotId(effective, slotId, 'slotId')
        const clonedExtra: Record<string, CrExtraSlot> = effective.extraSlots
          ? structuredClone(effective.extraSlots)
          : {}
        delete clonedExtra[slotId]
        const nextExtraSlots = Object.keys(clonedExtra).length > 0 ? clonedExtra : undefined
        const layout = normalizeAgentLayout(
          effective.primaryAgents.filter((id) => id !== slotId),
          effective.agentOrder.filter((id) => id !== slotId),
          nextExtraSlots
        )
        const remainingReviewers = effective.reviewers.filter((id) => id !== slotId)
        const fallbackDefault =
          effective.defaultAgent === slotId
            ? (remainingReviewers[0] ?? baseAgentOf(slotId))
            : effective.defaultAgent
        const nextRev = normalizeReviewers(remainingReviewers, layout.agentOrder, fallbackDefault)
        const nextLead = normalizeLeadReviewer(effective.leadReviewer, nextRev.reviewers)
        const nextEffective: CrConfig = {
          ...effective,
          primaryAgents: layout.primaryAgents,
          agentOrder: layout.agentOrder,
          reviewers: nextRev.reviewers,
          defaultAgent: nextRev.defaultAgent
        }
        if (nextLead) nextEffective.leadReviewer = nextLead
        else delete nextEffective.leadReviewer
        if (nextExtraSlots) {
          nextEffective.extraSlots = nextExtraSlots
        } else {
          delete nextEffective.extraSlots
        }
        return { nextEffective }
      },
      expectedWorkspaceKey
    )
  })

  orca.panels.handle('cr.applyPreset', async (input) => {
    const preset = assertNonEmptyString(input?.preset, 'preset')
    const expectedWorkspaceKey = assertOptionalWorkspaceKey(input?.expectedWorkspaceKey)
    const result: CrPresetApplyResult = { preset, changed: 0, unchanged: 0, skipped: 0, agents: [] }
    const snapshot = await persistWorkspaceIndependentEdit(
      input?.expectedRevision,
      (effective, currentGlobal) => {
        if (!Object.hasOwn(currentGlobal.presets, preset)) throw Error('Preset does not exist')
        const entry = currentGlobal.presets[preset as keyof CrConfig['presets']]
        const nextAgents = { ...effective.agents }
        for (const id of DEFAULT_AGENT_ORDER) {
          const rawWanted = entry.agents[id]
          const prev = resolveEffectiveSlotChoice(id, effective, cachedCatalog)
          if (rawWanted.followLatest === true && isLatestTrackableAgent(id)) {
            const resolvedWanted = resolveLatestChoiceForAgent(id, cachedCatalog, rawWanted)
            if (JSON.stringify(prev) === JSON.stringify(resolvedWanted)) {
              result.agents.push({ agent: id, status: 'unchanged', to: resolvedWanted.model })
              result.unchanged++
            } else {
              result.agents.push({ agent: id, status: 'changed', from: prev.model, to: resolvedWanted.model })
              result.changed++
            }
            nextAgents[id] = resolvedWanted as never
            continue
          }
          const wanted = rawWanted
          const source = id === 'devin' ? cachedCatalog.devinSource : cachedCatalog.sources[id]
          const isSpecialValue = wanted.model === 'default' || wanted.model === 'auto'
          if (source !== 'builtin' && !isSpecialValue && !presetModelInCatalog(cachedCatalog, id, wanted)) {
            result.agents.push({ agent: id, status: 'skipped' })
            result.skipped++
            continue
          }
          if (JSON.stringify(prev) === JSON.stringify(wanted)) {
            result.agents.push({ agent: id, status: 'unchanged', to: wanted.model })
            result.unchanged++
          } else {
            result.agents.push({ agent: id, status: 'changed', from: prev.model, to: wanted.model })
            result.changed++
          }
          nextAgents[id] = { ...wanted } as never
        }
        return {
          nextEffective: {
            ...effective,
            activePreset: preset as 'fast' | 'balanced' | 'deep',
            agents: nextAgents
          }
        }
      },
      expectedWorkspaceKey
    )
    return { snapshot, result }
  })

  orca.panels.handle('cr.setAgentModel', async (input) => {
    const slotId = assertValidSlotId(input?.agent)
    const baseAgent = baseAgentOf(slotId)
    if (!isStandardAgentId(baseAgent)) {
      throw Error('Invalid agent: expected a supported non-Devin AgentId')
    }
    const followLatest = assertOptionalBoolean(input?.followLatest, 'followLatest')
    const rawModel =
      followLatest === true && isLatestTrackableAgent(baseAgent)
        ? assertOptionalString(input?.model, 'model')?.trim() ?? ''
        : assertNonEmptyString(input?.model, 'model')
    if (followLatest !== true && (rawModel === '__latest__' || rawModel === 'latest')) {
      throw Error('Invalid model: concrete model ID required when followLatest is not enabled')
    }
    const effort = assertOptionalString(input?.effort, 'effort')
    const speed = assertOptionalString(input?.speed, 'speed')
    const fast = assertOptionalBoolean(input?.fast, 'fast')
    const serviceTier = assertOptionalString(input?.serviceTier, 'serviceTier')
    const expectedWorkspaceKey = assertOptionalWorkspaceKey(input?.expectedWorkspaceKey)
    const nextChoice =
      followLatest === true && isLatestTrackableAgent(baseAgent)
        ? (resolveLatestChoiceForAgent(baseAgent, cachedCatalog, {
            model: rawModel,
            effort,
            speed,
            fast,
            serviceTier,
            followLatest: true
          }) as CrConfig['agents'][StandardAgentId])
        : buildStandardChoice({ model: rawModel, effort, speed, fast, serviceTier })
    return persistWorkspaceIndependentEdit(
      input?.expectedRevision,
      (effective) => {
        const verified = assertExistingSlotId(effective, slotId, 'agent')
        if (!isExtraSlotId(verified)) {
          return {
            nextEffective: {
              ...effective,
              activePreset: 'custom',
              agents: {
                ...effective.agents,
                [baseAgent]: nextChoice
              }
            }
          }
        }
        const existingExtra = effective.extraSlots![verified]
        return {
          nextEffective: {
            ...effective,
            activePreset: 'custom',
            extraSlots: {
              ...structuredClone(effective.extraSlots!),
              [verified]: {
                ...existingExtra,
                choice: nextChoice
              }
            }
          }
        }
      },
      expectedWorkspaceKey
    )
  })

  orca.panels.handle('cr.setDevinModel', async (input) => {
    const rawTarget = input?.slotId ?? input?.agent ?? 'devin'
    const slotId = assertValidSlotId(rawTarget, 'slotId')
    if (baseAgentOf(slotId) !== 'devin') {
      throw Error('Invalid slotId: expected Devin or a Devin extra slot')
    }
    const followLatest = assertOptionalBoolean(input?.followLatest, 'followLatest')
    const vendor = assertNonEmptyString(input?.vendor, 'vendor')
    const family =
      followLatest === true
        ? assertOptionalString(input?.family, 'family')?.trim() ?? ''
        : assertNonEmptyString(input?.family, 'family')
    const model =
      followLatest === true
        ? assertOptionalString(input?.model, 'model')?.trim() ?? ''
        : assertNonEmptyString(input?.model, 'model')
    if (/fusion/i.test(model) || /fusion/i.test(family)) {
      throw Error('Fusion models are not supported')
    }
    if (followLatest !== true && (model === '__latest__' || model === 'latest' || family === '__latest__')) {
      throw Error('Invalid model: concrete Devin model ID required when followLatest is not enabled')
    }
    const speed = assertOptionalString(input?.speed, 'speed')
    const fast = assertOptionalBoolean(input?.fast, 'fast')
    const expectedWorkspaceKey = assertOptionalWorkspaceKey(input?.expectedWorkspaceKey)
    const rawSpeed = speed?.trim().toLowerCase()
    const resolvedSpeed =
      rawSpeed && rawSpeed !== 'standard' && rawSpeed !== 'default'
        ? rawSpeed
        : inferSpeedFromModelId(model)
    const resolvedFast = typeof fast === 'boolean' ? fast : isFastSpeedValue(resolvedSpeed)
    const nextDevinChoice: DevinModelChoice =
      followLatest === true
        ? (resolveLatestChoiceForAgent('devin', cachedCatalog, {
            vendor,
            family,
            model,
            ...(resolvedSpeed ? { speed: resolvedSpeed } : {}),
            fast: resolvedFast,
            followLatest: true
          }) as DevinModelChoice)
        : {
            vendor,
            family,
            model,
            ...(resolvedSpeed ? { speed: resolvedSpeed } : {}),
            fast: resolvedFast
          }
    return persistWorkspaceIndependentEdit(
      input?.expectedRevision,
      (effective) => {
        const verified = assertExistingSlotId(effective, slotId, 'slotId')
        if (!isExtraSlotId(verified)) {
          return {
            nextEffective: {
              ...effective,
              activePreset: 'custom',
              agents: {
                ...effective.agents,
                devin: nextDevinChoice
              }
            }
          }
        }
        const existingExtra = effective.extraSlots![verified]
        return {
          nextEffective: {
            ...effective,
            activePreset: 'custom',
            extraSlots: {
              ...structuredClone(effective.extraSlots!),
              [verified]: {
                ...existingExtra,
                choice: nextDevinChoice
              }
            }
          }
        }
      },
      expectedWorkspaceKey
    )
  })

  orca.panels.handle('cr.setDevinLaunchHook', async (input) => {
    if (typeof input?.enabled !== 'boolean') throw Error('Invalid enabled flag: expected a boolean')
    if (input.enabled) throw Error('devinLaunchHook is deprecated: the global DEVIN_MODEL launch hook can no longer be enabled. Pass enabled: false to disable an existing configuration.')
    return enqueueConfigWrite(async () => {
      const base = forEditSnapshot(input?.expectedRevision)
      const current = base.config
      const { wsCtx, focusedCtx } = await tryResolveFocusedState(base)
      assertEditSnapshotStillCurrent(base, input?.expectedRevision)
      return persistAndBroadcast(
        {
          ...current,
          devinLaunchHook: input.enabled
        },
        base.etag,
        wsCtx,
        null,
        focusedCtx
      )
    })
  })

  orca.panels.handle('cr.setAgentLayout', async (input) => {
    assertRequiredRevision(input?.expectedRevision)
    const slotId = assertValidSlotId(input?.agent)
    const group = input?.group
    if (group !== 'primary' && group !== 'secondary') throw Error('Invalid agent move')
    const before = input?.before
    if (before !== null && !isValidReviewerSlotId(before)) throw Error('Invalid target position')
    const expectedWorkspaceKey = assertOptionalWorkspaceKey(input?.expectedWorkspaceKey)
    return enqueueConfigWrite(async () => {
      const base = forEditSnapshot(input?.expectedRevision, 'Agent layout changed. Refresh and retry.')
      const current = base.config
      const { wsCtx, focusedCtx } = await tryResolveFocusedState(base)
      assertEditSnapshotStillCurrent(base, input?.expectedRevision, 'Agent layout changed. Refresh and retry.')
      const resolved = resolveEffectiveConfigForWorkspace(current, wsCtx ?? undefined)
      assertExpectedWorkspaceMatch(expectedWorkspaceKey, resolved.workspaceKey)
      if (!resolved.config.agentOrder.includes(slotId)) throw Error('Invalid agent move')

      const reorderLayout = (baseLayout: Pick<CrConfig, 'primaryAgents' | 'agentOrder' | 'extraSlots'>) => {
        const primary = baseLayout.primaryAgents.filter(id => id !== slotId)
        const secondary = baseLayout.agentOrder.filter(id => id !== slotId && !baseLayout.primaryAgents.includes(id))
        const target = group === 'primary' ? primary : secondary
        const at = before === null ? target.length : target.indexOf(before)
        if (at < 0) return null
        target.splice(at, 0, slotId)
        return normalizeAgentLayout(primary, [...primary, ...secondary], baseLayout.extraSlots)
      }

      const existingEntry = wsCtx && resolved.workspaceKey
        ? findDirectWorkspaceProfile(current, resolved.workspaceKey, wsCtx.workspaceId)
        : undefined
      const hasWorkspaceExplicitLayout = Boolean(
        (existingEntry && !existingEntry.inheritGlobal && (existingEntry.agentOrder || existingEntry.primaryAgents)) ||
        resolved.hasExplicitLayout ||
        (existingEntry && !existingEntry.inheritGlobal && (isExtraSlotId(slotId) || (before !== null && isExtraSlotId(before))))
      )
      const isWorkspaceLocalLayout = Boolean(
        wsCtx &&
        resolved.workspaceKey &&
        (hasWorkspaceExplicitLayout ||
          !current.agentOrder.includes(slotId) ||
          (before !== null && !current.agentOrder.includes(before)))
      )

      if (isWorkspaceLocalLayout && wsCtx && resolved.workspaceKey) {
        const wsLayout = reorderLayout(resolved.config)
        if (!wsLayout) throw Error('Target position changed')
        const nextRev = normalizeReviewers(resolved.config.reviewers, wsLayout.agentOrder, resolved.config.defaultAgent)
        const now = Date.now()
        const entry = buildWorkspaceProfileEntry(
          {
            ...resolved.config,
            primaryAgents: wsLayout.primaryAgents,
            agentOrder: wsLayout.agentOrder,
            reviewers: nextRev.reviewers,
            defaultAgent: nextRev.defaultAgent
          },
          {
            workspaceKey: resolved.workspaceKey,
            repoKey: resolved.repoKey,
            displayName: resolved.displayName,
            focus: resolved.focus,
            updatedAt: now,
            lastUsedAt: now,
            includeLayout: true
          }
        )
        const nextProfiles: Record<string, CrWorkspaceProfile> = {
          ...(current.workspaceProfiles ?? {}),
          [resolved.workspaceKey]: entry
        }
        if (
          wsCtx.workspaceId &&
          wsCtx.workspaceId !== resolved.workspaceKey &&
          Object.hasOwn(nextProfiles, wsCtx.workspaceId)
        ) {
          delete nextProfiles[wsCtx.workspaceId]
        }
        return persistAndBroadcast(
          {
            ...current,
            workspaceProfiles: nextProfiles
          },
          base.etag,
          wsCtx,
          resolved.workspaceKey,
          focusedCtx
        )
      }

      const globalLayout = reorderLayout(current)
      if (!globalLayout) throw Error('Target position changed')
      const nextGlobalRev = normalizeReviewers(current.reviewers, globalLayout.agentOrder, current.defaultAgent)
      let nextProfiles = current.workspaceProfiles
      if (wsCtx && resolved.workspaceKey) {
        const existingEntry = findDirectWorkspaceProfile(current, resolved.workspaceKey, wsCtx.workspaceId)
        if (existingEntry && !existingEntry.inheritGlobal && (existingEntry.agentOrder || existingEntry.primaryAgents)) {
          const syncedWsLayout = reorderLayout(resolved.config)
          if (syncedWsLayout) {
            const syncedRev = normalizeReviewers(resolved.config.reviewers, syncedWsLayout.agentOrder, resolved.config.defaultAgent)
            const now = Date.now()
            nextProfiles = {
              ...(current.workspaceProfiles ?? {}),
              [resolved.workspaceKey]: buildWorkspaceProfileEntry(
                {
                  ...resolved.config,
                  primaryAgents: syncedWsLayout.primaryAgents,
                  agentOrder: syncedWsLayout.agentOrder,
                  reviewers: syncedRev.reviewers,
                  defaultAgent: syncedRev.defaultAgent
                },
                {
                  workspaceKey: resolved.workspaceKey,
                  repoKey: resolved.repoKey,
                  displayName: resolved.displayName,
                  focus: resolved.focus,
                  updatedAt: now,
                  lastUsedAt: now,
                  includeLayout: true
                }
              )
            }
          }
        }
      }
      return persistAndBroadcast(
        {
          ...current,
          primaryAgents: globalLayout.primaryAgents,
          agentOrder: globalLayout.agentOrder,
          reviewers: nextGlobalRev.reviewers,
          defaultAgent: nextGlobalRev.defaultAgent,
          ...(nextProfiles ? { workspaceProfiles: nextProfiles } : {})
        },
        base.etag,
        wsCtx,
        resolved.workspaceKey,
        focusedCtx
      )
    })
  })

  orca.panels.handle('cr.setWorkspaceFocus', async (input) => {
    if (typeof input?.focus !== 'string') throw Error('Invalid focus: expected a string')
    const expectedWorkspaceKey = assertOptionalWorkspaceKey(input?.expectedWorkspaceKey)
    return enqueueConfigWrite(async () => {
      const base = forEditSnapshot(input?.expectedRevision)
      const currentGlobal = base.config
      const { wsCtx, focusedCtx } = await tryResolveFocusedState(base)
      assertEditSnapshotStillCurrent(base, input?.expectedRevision)
      const resolved = resolveEffectiveConfigForWorkspace(currentGlobal, wsCtx ?? undefined)
      assertExpectedWorkspaceMatch(expectedWorkspaceKey, resolved.workspaceKey)
      if (!wsCtx || !resolved.workspaceKey) {
        return snapshot(null, focusedCtx, base)
      }
      const now = Date.now()
      const existingEntry = findDirectWorkspaceProfile(currentGlobal, resolved.workspaceKey, wsCtx.workspaceId)
      const nextFocus = sanitizeWorkspaceFocus(input.focus)
      const entry = buildWorkspaceProfileEntry(resolved.config, {
        workspaceKey: resolved.workspaceKey,
        repoKey: resolved.repoKey,
        displayName: resolved.displayName,
        focus: nextFocus,
        updatedAt: now,
        lastUsedAt: now,
        includeLayout: Boolean(
          existingEntry?.agentOrder ||
          existingEntry?.primaryAgents ||
          resolved.hasExplicitLayout
        )
      })
      const nextProfiles: Record<string, CrWorkspaceProfile> = {
        ...(currentGlobal.workspaceProfiles ?? {}),
        [resolved.workspaceKey]: entry
      }
      if (
        wsCtx.workspaceId &&
        wsCtx.workspaceId !== resolved.workspaceKey &&
        Object.hasOwn(nextProfiles, wsCtx.workspaceId)
      ) {
        delete nextProfiles[wsCtx.workspaceId]
      }
      return persistAndBroadcast(
        {
          ...currentGlobal,
          workspaceProfiles: nextProfiles
        },
        base.etag,
        wsCtx,
        resolved.workspaceKey,
        focusedCtx
      )
    })
  })

  orca.panels.handle('cr.saveWorkspaceAsGlobalDefault', async (input) => {
    const expectedWorkspaceKey = assertOptionalWorkspaceKey(input?.expectedWorkspaceKey)
    return enqueueConfigWrite(async () => {
      const base = forEditSnapshot(input?.expectedRevision)
      const currentGlobal = base.config
      const { wsCtx, focusedCtx } = await tryResolveFocusedState(base)
      assertEditSnapshotStillCurrent(base, input?.expectedRevision)
      const resolved = resolveEffectiveConfigForWorkspace(currentGlobal, wsCtx ?? undefined)
      assertExpectedWorkspaceMatch(expectedWorkspaceKey, resolved.workspaceKey)
      const resolvedConfig = resolveConfigWithCatalog(resolved.config, cachedCatalog).config
      const nextExtraSlots =
        resolvedConfig.extraSlots && Object.keys(resolvedConfig.extraSlots).length > 0
          ? structuredClone(resolvedConfig.extraSlots)
          : undefined
      const nextLayout = normalizeAgentLayout(
        resolvedConfig.primaryAgents,
        resolvedConfig.agentOrder,
        nextExtraSlots
      )
      const nextRev = normalizeReviewers(
        resolvedConfig.reviewers,
        nextLayout.agentOrder,
        resolvedConfig.defaultAgent
      )
      const nextLead = normalizeLeadReviewer(resolvedConfig.leadReviewer, nextRev.reviewers)
      const nextGlobal: CrConfig = {
        ...currentGlobal,
        defaultAgent: nextRev.defaultAgent,
        reviewers: nextRev.reviewers,
        primaryAgents: nextLayout.primaryAgents,
        agentOrder: nextLayout.agentOrder,
        activePreset: resolvedConfig.activePreset,
        agents: structuredClone(resolvedConfig.agents),
        reviewMode: normalizeReviewMode(resolvedConfig.reviewMode),
        reviewPolicy: normalizeReviewPolicy(resolvedConfig.reviewPolicy)
      }
      if (nextLead) {
        nextGlobal.leadReviewer = nextLead
      } else {
        delete nextGlobal.leadReviewer
      }
      if (nextExtraSlots) {
        nextGlobal.extraSlots = nextExtraSlots
      } else {
        delete nextGlobal.extraSlots
      }
      return persistAndBroadcast(nextGlobal, base.etag, wsCtx, resolved.workspaceKey, focusedCtx)
    })
  })

  orca.panels.handle('cr.resetWorkspaceProfile', async (input) => {
    const expectedWorkspaceKey = assertOptionalWorkspaceKey(input?.expectedWorkspaceKey)
    return enqueueConfigWrite(async () => {
      const base = forEditSnapshot(input?.expectedRevision)
      const currentGlobal = base.config
      const { wsCtx, focusedCtx } = await tryResolveFocusedState(base)
      assertEditSnapshotStillCurrent(base, input?.expectedRevision)
      const ids = resolveWorkspaceProfileIdentifiers(wsCtx ?? undefined)
      assertExpectedWorkspaceMatch(expectedWorkspaceKey, ids.workspaceKey)
      if (!wsCtx || !ids.workspaceKey) {
        return snapshot(null, focusedCtx, base)
      }
      const resetToGlobal = !(input?.scope === 'inherit' || input?.toGlobal === false)
      const nextProfiles: Record<string, CrWorkspaceProfile> = { ...(currentGlobal.workspaceProfiles ?? {}) }
      delete nextProfiles[ids.workspaceKey]
      if (wsCtx.workspaceId && wsCtx.workspaceId !== ids.workspaceKey) {
        delete nextProfiles[wsCtx.workspaceId]
      }
      const hasSameRepoSibling = Boolean(
        ids.repoKey &&
        Object.values(nextProfiles).some((p) => p && p.repoKey === ids.repoKey && p.inheritGlobal !== true)
      )
      if (resetToGlobal && hasSameRepoSibling) {
        const now = Date.now()
        nextProfiles[ids.workspaceKey] = buildWorkspaceProfileEntry(currentGlobal, {
          workspaceKey: ids.workspaceKey,
          repoKey: ids.repoKey,
          displayName: ids.displayName,
          updatedAt: now,
          lastUsedAt: now,
          inheritGlobal: true
        })
      }
      const nextGlobal: CrConfig = { ...currentGlobal }
      if (Object.keys(nextProfiles).length > 0) {
        nextGlobal.workspaceProfiles = nextProfiles
      } else {
        delete nextGlobal.workspaceProfiles
      }
      return persistAndBroadcast(nextGlobal, base.etag, wsCtx, ids.workspaceKey, focusedCtx)
    })
  })

  async function resolveFocusedContextForAction(
    pinnedConfigSnap?: ConfigSnapshot
  ): Promise<{ focusedCtx: ResolvedFocusedContext; configSnap: ConfigSnapshot | null }> {
    for (let attempt = 0; attempt < 20; attempt++) {
      const generation = workspaceGeneration
      const snapBefore = pinnedConfigSnap ?? currentConfigSnapshot()
      const ctx = await orca.host.call('workspace.readContext')
      if (shouldRetryFocusedRead(generation, snapBefore, pinnedConfigSnap)) continue
      if (!ctx) throw Error('Focus a target project workspace first')
      const list = await orca.host.call('workspace.list')
      if (shouldRetryFocusedRead(generation, snapBefore, pinnedConfigSnap)) continue
      if (list && Array.isArray(list.workspaces)) {
        indexWorkspaceListRows(list.workspaces)
      }
      const activeSnap = pinnedConfigSnap ?? currentConfigSnapshot()
      const resolved = await resolveFocusedContextWithPairedFallback(ctx, list)
      if (shouldRetryFocusedRead(generation, snapBefore, pinnedConfigSnap)) continue
      if (resolved.remoteError) {
        throw Error(`REMOTE_HOST_${resolved.remoteError.code.toUpperCase()}: ${resolved.remoteError.message}`)
      }
      if (!resolved.focusedCtx) throw Error('Could not uniquely identify the focused workspace. Please select a project again.')
      return {
        focusedCtx: resolved.focusedCtx,
        configSnap: activeSnap
      }
    }
    const ctx = await orca.host.call('workspace.readContext')
    if (!ctx) throw Error('Focus a target project workspace first')
    const list = await orca.host.call('workspace.list')
    if (list && Array.isArray(list.workspaces)) {
      indexWorkspaceListRows(list.workspaces)
    }
    const activeSnap = pinnedConfigSnap ?? currentConfigSnapshot()
    const resolved = await resolveFocusedContextWithPairedFallback(ctx, list)
    if (resolved.remoteError) {
      throw Error(`REMOTE_HOST_${resolved.remoteError.code.toUpperCase()}: ${resolved.remoteError.message}`)
    }
    if (!resolved.focusedCtx) throw Error('Could not uniquely identify the focused workspace. Please select a project again.')
    return {
      focusedCtx: resolved.focusedCtx,
      configSnap: activeSnap
    }
  }

  async function focusedWorkspace(pinnedConfigSnap?: ConfigSnapshot): Promise<FocusedWorkspaceInfo> {
    return (await resolveFocusedContextForAction(pinnedConfigSnap)).focusedCtx.targetWorkspace
  }
  const effectivePolicyForWorkspace = (workspace?: FocusedWorkspaceInfo | null): CrReviewPolicy => {
    if (!saved?.config) return normalizeReviewPolicy(undefined)
    const wsCtx = workspace ? buildProfileCtxFromFocusedWorkspace(workspace) : null
    return resolveEffectiveConfigForWorkspace(saved.config, wsCtx ?? undefined).config.reviewPolicy
  }
  const currentMaxRounds = (workspace?: FocusedWorkspaceInfo | null) => effectivePolicyForWorkspace(workspace).maxRounds
  type WatcherMode = 'active' | 'stalled'
  const runWatchers = new Map<string, { timer: ReturnType<typeof setInterval>; mode: WatcherMode }>()
  const watcherLastSigByWs = new Map<string, string>()
  // L1: Short-TTL cache + in-flight deduplication for probeRunLiveStates.
  const liveProbeCache = new Map<string, { key: string; expiresAt: number; value: CrReviewLaunchResult }>()
  const liveProbeInFlight = new Map<string, Promise<CrReviewLaunchResult | null>>()
  // Track assigned Devin/Codex slots per runId so multi-slot launches never cross-talk hook injections.
  const devinSlotCursorByRun = new Map<string, { assignedSlots: Set<ReviewerSlotId>; updatedAt: number }>()
  const codexSlotCursorByRun = new Map<string, { assignedSlots: Set<ReviewerSlotId>; updatedAt: number }>()
  const lastFixPlanPreviewByWs = new Map<string, { plan: CrFixPlan; isGit: boolean }>()
  const continuingWorkspaces = new Set<string>()
  const clearSlotCursorsForRun = (runId: string) => {
    const prefix = `${runId}:`
    for (const map of [devinSlotCursorByRun, codexSlotCursorByRun]) {
      map.delete(runId)
      for (const k of Array.from(map.keys())) {
        if (k.startsWith(prefix)) map.delete(k)
      }
    }
  }
  activeWorkerDisposers.add(() => {
    for (const entry of runWatchers.values()) clearInterval(entry.timer)
    runWatchers.clear()
    watcherLastSigByWs.clear()
    liveProbeCache.clear()
    liveProbeInFlight.clear()
    devinSlotCursorByRun.clear()
    codexSlotCursorByRun.clear()
    lastFixPlanPreviewByWs.clear()
    continuingWorkspaces.clear()
    workspaceCtxById.clear()
    lastResolvedScopeByWs.clear()
  })

  function resolveWatchIntervalMs(envName: string, fallback: number, min: number): number {
    const raw = process.env[envName]?.trim()
    if (raw) {
      const parsed = Number.parseInt(raw, 10)
      if (Number.isFinite(parsed) && parsed >= min) return parsed
    }
    return fallback
  }

  function buildLiveProbeCacheKey(run: CrReviewLaunchResult): string {
    return `${run.runId}:${run.revision}:${run.stopRequestedAt || 0}:${run.stalledAt || 0}:${run.fixHandoff?.phase || ''}`
  }

  function invalidateLiveProbeCache(runId?: string): void {
    if (!runId) {
      liveProbeCache.clear()
      return
    }
    liveProbeCache.delete(runId)
  }

  async function probeRunLiveStatesCached(run: CrReviewLaunchResult | null, bypassCache = false): Promise<CrReviewLaunchResult | null> {
    if (!run) return null
    const ttlMs = resolveLiveProbeCacheTtlMs()
    const cacheKey = buildLiveProbeCacheKey(run)
    const now = Date.now()
    if (!bypassCache && ttlMs > 0) {
      const hit = liveProbeCache.get(run.runId)
      if (hit && hit.key === cacheKey && now < hit.expiresAt) {
        return structuredClone(hit.value)
      }
      const inFlight = liveProbeInFlight.get(cacheKey)
      if (inFlight) {
        const res = await inFlight
        return res ? structuredClone(res) : null
      }
    }
    const promise = probeRunLiveStates(run, undefined, { uiLocale })
      .then((probed) => {
        if (probed && ttlMs > 0) {
          // Key cached snapshot by the post-probe revision so throttled liveState persistence doesn't bust the next immediate poll.
          liveProbeCache.set(run.runId, {
            key: buildLiveProbeCacheKey(probed),
            expiresAt: Date.now() + ttlMs,
            value: structuredClone(probed)
          })
        }
        return probed
      })
      .finally(() => {
        if (liveProbeInFlight.get(cacheKey) === promise) {
          liveProbeInFlight.delete(cacheKey)
        }
      })
    if (ttlMs > 0) liveProbeInFlight.set(cacheKey, promise)
    const result = await promise
    return result ? structuredClone(result) : null
  }

  function stopRunWatcher(workspaceId: string) {
    const entry = runWatchers.get(workspaceId)
    if (entry) {
      clearInterval(entry.timer)
      runWatchers.delete(workspaceId)
    }
    watcherLastSigByWs.delete(workspaceId)
  }

  const EXTERNAL_WATCH_MAX_AGE_MS = 2 * 60 * 60 * 1000
  const DEFAULT_ACTIVE_WATCH_INTERVAL_MS = 4_000
  const DEFAULT_STALLED_WATCH_INTERVAL_MS = 30_000
  const DEFAULT_STALLED_WATCH_MAX_DURATION_MS = 6 * 60 * 60 * 1000

  function singleRunNeedsWatching(run: CrReviewLaunchResult | null): boolean {
    if (!run) return false
    if (run.clientRequestId.startsWith('external-')) {
      const activeStartedAt = resolveActiveRunStartedAt(run)
      const recent = !activeStartedAt || Date.now() - activeStartedAt <= EXTERNAL_WATCH_MAX_AGE_MS
      return (recent && isRunActive(run)) || needsPostReviewFinalization(run)
    }
    return isRunActive(run) || needsPostReviewFinalization(run)
  }

  function singleRunWatchMode(run: CrReviewLaunchResult | null): WatcherMode | 'none' {
    if (!run) return 'none'
    if (singleRunNeedsWatching(run)) return 'active'
    // L-4: Keep a low-frequency background watcher on stalled managed runs so late-landing reports
    // still auto-finalize even while the ReviewDock panel is hidden.
    if (!run.clientRequestId.startsWith('external-') && run.stalledAt && !run.stopRequestedAt) {
      const maxStalledWatchMs = resolveWatchIntervalMs('CR_MODEL_SWITCHER_STALLED_WATCH_MAX_MS', DEFAULT_STALLED_WATCH_MAX_DURATION_MS, 100)
      if (Date.now() - run.stalledAt <= maxStalledWatchMs) return 'stalled'
    }
    return 'none'
  }

  function workspaceWatchMode(workspace: FocusedWorkspaceInfo, run: CrReviewLaunchResult | null): WatcherMode | 'none' {
    let mode = singleRunWatchMode(run)
    if (mode === 'active') return 'active'
    try {
      const pointerRun = workspacePointerRun(workspace)
      if (pointerRun && pointerRun.reportDir !== run?.reportDir) {
        const ptrMode = singleRunWatchMode(pointerRun)
        if (ptrMode === 'active') return 'active'
        if (ptrMode === 'stalled') mode = 'stalled'
      }
    } catch {
      // Ignore transient pointer read errors
    }
    return mode
  }

  function workspaceNeedsWatching(workspace: FocusedWorkspaceInfo, run: CrReviewLaunchResult | null): boolean {
    return workspaceWatchMode(workspace, run) !== 'none'
  }

  function enrichRunForPanel<T extends CrReviewLaunchResult | null>(run: T): T {
    const enriched = attachAvailableRounds(run)
    if (
      enriched &&
      saved?.config &&
      !enriched.isBotHomeOnly &&
      enriched.fixPlan?.reason !== 'bot-home-readonly' &&
      enriched.fixPlan?.reason !== 'architecture-mode' &&
      (enriched.fixPlan as { source?: string } | undefined)?.source !== 'architectureMode'
    ) {
      try {
        const wsCtx =
          workspaceCtxById.get(enriched.workspaceId) ??
          workspaceCtxById.get(normalizeHostWorkspaceId(enriched.workspaceId)) ??
          (enriched.workspacePath
            ? {
                workspaceId: enriched.workspaceId,
                path: enriched.workspacePath,
                skipRepoInheritance: isConcreteBotWorkspacePath(enriched.workspacePath)
              }
            : undefined)
        const resolved = resolveEffectiveConfigForWorkspace(saved.config, wsCtx)
        const effective = resolved.config
        const cachedPreview = resolved.workspaceKey ? lastFixPlanPreviewByWs.get(resolved.workspaceKey) : undefined
        const liveAutoFix =
          typeof effective.reviewPolicy.autoFixAndReReview === 'boolean'
            ? effective.reviewPolicy.autoFixAndReReview
            : Boolean(effective.reviewPolicy.allowDirectFixAndReReview)
        const liveFixWithReviewer = Boolean(effective.reviewPolicy.fixWithReviewer)
        const reviewers = Array.isArray(effective.reviewers) ? effective.reviewers : []
        const cachedMatches = Boolean(
          cachedPreview &&
          Boolean(cachedPreview.plan.autoFixRequested) === liveAutoFix &&
          Boolean(cachedPreview.plan.fixWithReviewerRequested) === liveFixWithReviewer &&
          (cachedPreview.plan.executor !== 'reviewer' ||
            (reviewers.length === 1 && cachedPreview.plan.hasIndependentReReview === false && (cachedPreview.plan.slotId || cachedPreview.plan.agent) === reviewers[0]) ||
            (reviewers.length >= 2 && cachedPreview.plan.hasIndependentReReview === true))
        )
        const targetFixPlan = cachedMatches
          ? cachedPreview!.plan
          : resolveFixPlan({
              policy: {
                autoFixAndReReview: liveAutoFix,
                fixWithReviewer: liveFixWithReviewer
              },
              isGitWorkspace: cachedPreview?.isGit ?? (enriched.fixPlan?.reason !== 'non-git'),
              dispatchMode: 'orchestrated',
              coordinatorStrategy: !liveFixWithReviewer
                ? (cachedPreview?.plan.reason === 'no-origin-session' ? 'launched-session' : 'focused-chat')
                : 'launched-session',
              reviewers,
              reviewMode: enriched.reviewMode ?? 'code',
              isBotHomeOnly: false
            })
        const liveElig = evaluateContinueFixAndReReview(enriched, enriched.gate, { targetFixPlan })
        enriched.canContinueFixAndReReview = liveElig.eligible
        enriched.continueFixEligibility = liveElig
      } catch {
        // Keep base eligibility if live workspace config resolution fails transiently.
      }
    }
    return projectRunForPanelTransport(enriched)
  }

  function postRunChanged(run: CrReviewLaunchResult): void {
    if (run.workspaceId) {
      watcherLastSigByWs.set(run.workspaceId, buildWatcherRunSignature(run))
    }
    orca.panels.post('cr.runChanged', enrichRunForPanel(run))
  }

  async function tickRunLifecycle(
    workspace: FocusedWorkspaceInfo,
    run: CrReviewLaunchResult | null,
    onNotify?: (updated: CrReviewLaunchResult) => void
  ): Promise<CrReviewLaunchResult | null> {
    let current: CrReviewLaunchResult | null = run
    try {
      const pointerRun = workspacePointerRun(workspace)
      if (pointerRun && (!current || pointerRun.reportDir !== current.reportDir)) {
        const reconciledPtr = reconcileRunStatus(pointerRun.clientRequestId) ?? pointerRun
        if (needsPostReviewFinalization(reconciledPtr)) {
          await finalizeRunLifecycle({
            run: reconciledPtr,
            uiLocale,
            updateLatest: !current
          })
        }
      }
      if (!current) {
        if (workspaceNeedsWatching(workspace, null)) ensureRunWatcher(workspace, null)
        else stopRunWatcher(workspace.workspaceId)
        return null
      }
      current = (await finalizeRunLifecycle({
        run: current,
        uiLocale,
        notify: updated => {
          if (onNotify) onNotify(updated)
          else postRunChanged(updated)
        }
      })) ?? current
      if (workspaceNeedsWatching(workspace, current)) {
        ensureRunWatcher(workspace, current)
      } else {
        stopRunWatcher(workspace.workspaceId)
      }
      return current
    } catch {
      return current
    }
  }

  function ensureRunWatcher(workspace: FocusedWorkspaceInfo, run: CrReviewLaunchResult | null) {
    const mode = workspaceWatchMode(workspace, run)
    if (mode === 'none') {
      stopRunWatcher(workspace.workspaceId)
      return
    }
    if (run && !watcherLastSigByWs.has(workspace.workspaceId)) {
      watcherLastSigByWs.set(workspace.workspaceId, buildWatcherRunSignature(run))
    }
    const existing = runWatchers.get(workspace.workspaceId)
    if (existing && existing.mode === mode) return
    if (existing) stopRunWatcher(workspace.workspaceId)
    if (run) {
      watcherLastSigByWs.set(workspace.workspaceId, buildWatcherRunSignature(run))
    }
    const intervalMs =
      mode === 'active'
        ? resolveWatchIntervalMs('CR_MODEL_SWITCHER_ACTIVE_WATCH_MS', DEFAULT_ACTIVE_WATCH_INTERVAL_MS, 20)
        : resolveWatchIntervalMs('CR_MODEL_SWITCHER_STALLED_WATCH_MS', DEFAULT_STALLED_WATCH_INTERVAL_MS, 40)
    let ticking = false
    const timer = setInterval(() => {
      if (ticking) return
      ticking = true
      Promise.resolve()
        .then(async () => {
          const latest = latestWorkspaceRun(workspace, effectivePolicyForWorkspace(workspace))
          if (workspaceWatchMode(workspace, latest) === 'none') {
            stopRunWatcher(workspace.workspaceId)
            return
          }
          let notifiedInTick = false
          let advanced = await tickRunLifecycle(workspace, latest, updated => {
            notifiedInTick = true
            postRunChanged(updated)
          })
          // R2-M2 + L-4: Keep liveState & idleCheckedAt fresh even when the ReviewDock panel is hidden.
          if (
            mode === 'active' &&
            advanced &&
            (advanced.fixHandoff?.phase === 'fixing' ||
              advanced.launched.some(x => x.status === 'accepted' && x.stage !== 'reportReady'))
          ) {
            const probed = await probeRunLiveStatesCached(advanced)
            if (probed) {
              advanced = probed
            }
          }
          if (advanced) {
            const nextSig = buildWatcherRunSignature(advanced)
            const prevSig = watcherLastSigByWs.get(workspace.workspaceId)
            if (!notifiedInTick && prevSig !== nextSig) {
              postRunChanged(advanced)
            } else {
              watcherLastSigByWs.set(workspace.workspaceId, nextSig)
            }
          }
          const nextMode = workspaceWatchMode(workspace, advanced)
          if (nextMode === 'none') {
            stopRunWatcher(workspace.workspaceId)
          } else if (nextMode !== mode) {
            ensureRunWatcher(workspace, advanced)
          }
        })
        .catch(() => {})
        .finally(() => { ticking = false })
    }, intervalMs)
    if (typeof timer.unref === 'function') timer.unref()
    runWatchers.set(workspace.workspaceId, { timer, mode })
  }

  orca.panels.handle('cr.getLatestRun', async () => {
    const workspace = await focusedWorkspace()
    const latest = latestWorkspaceRun(workspace, effectivePolicyForWorkspace(workspace))
    const advanced = await tickRunLifecycle(workspace, latest)
    const probed = await probeRunLiveStatesCached(advanced)
    if (probed) {
      watcherLastSigByWs.set(workspace.workspaceId, buildWatcherRunSignature(probed))
    }
    return enrichRunForPanel(probed)
  })
  orca.panels.handle('cr.clearLatestRun', async () => {
    const workspace = await focusedWorkspace()
    stopRunWatcher(workspace.workspaceId)
    invalidateLiveProbeCache()
    return { cleared: clearWorkspaceRun(workspace) }
  })

  async function computeFixPlanPreview(
    workspace: FocusedWorkspaceInfo,
    effective: CrConfig,
    isGitWorkspace: boolean,
    signal?: AbortSignal,
    reviewMode?: ReviewMode,
    isDesignProposal = false
  ): Promise<CrFixPlan> {
    const policy = effective.reviewPolicy
    const reviewers = effective.reviewers
    const activeMode: ReviewMode = reviewMode ?? normalizeReviewMode(effective.reviewMode)
    const isBotHomeOnly = Boolean(workspace.isBotHomeOnly)
    if (isBotHomeOnly) {
      return resolveFixPlan({
        policy,
        isGitWorkspace: false,
        dispatchMode: 'orchestrated',
        reviewers,
        reviewMode: activeMode,
        isBotHomeOnly: true
      })
    }
    if (!policy.autoFixAndReReview || (!isGitWorkspace && !isDesignProposal)) {
      return resolveFixPlan({
        policy,
        isGitWorkspace,
        isDesignProposal,
        dispatchMode: 'orchestrated',
        reviewers,
        reviewMode: activeMode
      })
    }
    if (policy.fixWithReviewer && reviewers.length >= 2) {
      return resolveFixPlan({
        policy,
        isGitWorkspace,
        isDesignProposal,
        dispatchMode: 'orchestrated',
        coordinatorStrategy: 'launched-session',
        coordinatorAgent: baseAgentOf(reviewers[0]),
        reviewers,
        reviewMode: activeMode
      })
    }
    const focused = await detectFocusedConversationForWorkspace(workspace, signal)
    const shouldOrchestrate =
      focused.found ||
      focused.hasNativeChat ||
      Boolean(focused.hasBusyTerminal) ||
      reviewers.length >= 2
    if (!shouldOrchestrate) {
      return resolveFixPlan({
        policy,
        isGitWorkspace,
        isDesignProposal,
        dispatchMode: 'direct',
        reviewers,
        reviewMode: activeMode
      })
    }
    const strategy: CoordinatorStrategy = focused.found
      ? (focused.surface === 'chat' ? 'focused-chat' : 'focused-terminal')
      : 'launched-session'
    const fallbackCoordAgent = reviewers.length > 0 ? baseAgentOf(reviewers[0]) : baseAgentOf(effective.defaultAgent)
    return resolveFixPlan({
      policy,
      isGitWorkspace,
      isDesignProposal,
      dispatchMode: 'orchestrated',
      coordinatorStrategy: strategy,
      coordinatorAgent: focused.found ? (focused.agent ?? fallbackCoordAgent) : fallbackCoordAgent,
      reviewers,
      reviewMode: activeMode
    })
  }

  orca.panels.handle('cr.getScopePreview', async (input, context) => {
    reloadSnapshot()
    const { focusedCtx, configSnap } = await resolveFocusedContextForAction()
    const currentGlobal = configSnap?.config ?? saved!.config
    const workspace = focusedCtx.targetWorkspace
    const isBotHomeOnly = focusedCtx.isBotHomeOnly
    if (isPairedRemoteHostId(workspace.hostId)) {
      const targetRuntime = focusedCtx.targetRuntime ?? workspace.targetRuntime
      const remoteCapabilities = focusedCtx.remoteCapabilities ?? computeRemoteCapabilities(targetRuntime)
      const wsCtx = buildProfileCtxFromFocusedWorkspace(workspace)
      const resolvedProfile = resolveEffectiveConfigForWorkspace(currentGlobal, wsCtx ?? undefined)
      const effective = resolvedProfile.config
      const requestedScope: ReviewScopeMode = isReviewScopeMode(input?.scope)
        ? input!.scope
        : (effective.reviewPolicy.reviewScope ?? DEFAULT_REVIEW_SCOPE)
      const requestedMode: ReviewMode = isReviewMode(input?.mode)
        ? input!.mode
        : normalizeReviewMode(effective.reviewMode)
      const scopeHostId = targetRuntime?.hostId || workspace.hostId
      const scopeToken = buildRemoteScopeToken(scopeHostId, requestedScope, requestedMode)
      const envName =
        (targetRuntime?.kind === 'paired-remote' ? targetRuntime.environmentName : workspace.environmentName) ||
        workspace.hostId
      const effectiveMode = isBotHomeOnly
        ? ('non-git' as const)
        : requestedScope === 'conversation'
          ? ('conversation' as const)
          : ('remote' as const)
      const isDesignProposal = !isBotHomeOnly && requestedScope === 'conversation'
      const reviewers = effective.reviewers
      const fallbackCoordAgent = reviewers.length > 0 ? baseAgentOf(reviewers[0]) : baseAgentOf(effective.defaultAgent)
      const fixPlanPreview = resolveFixPlan({
        policy: effective.reviewPolicy,
        isGitWorkspace: !isBotHomeOnly,
        isDesignProposal,
        dispatchMode: 'orchestrated',
        coordinatorStrategy: 'launched-session',
        coordinatorAgent: fallbackCoordAgent,
        reviewers,
        reviewMode: requestedMode,
        isBotHomeOnly
      })
      if (resolvedProfile.workspaceKey) {
        lastResolvedScopeByWs.set(resolvedProfile.workspaceKey, {
          reviewMode: requestedMode,
          reviewScope: requestedScope,
          scopeToken
        })
      }
      const retryPreview = computeRetryPreviewForWorkspace(workspace, effective, {
        reviewMode: requestedMode,
        reviewScope: requestedScope,
        scopeToken,
        workspaceKey: resolvedProfile.workspaceKey
      })
      return {
        scopeToken,
        reviewMode: requestedMode,
        requestedMode: requestedScope,
        effectiveMode,
        isGit: !isBotHomeOnly,
        ...(workspace.branch ? { branch: workspace.branch } : {}),
        uncommittedCount: 0,
        summary: isBotHomeOnly
          ? `Remote Bot Home (${envName}) — strictly read-only`
          : `Remote host (${envName}) — git scope resolved on remote host at launch`,
        isRemoteUnprobed: true,
        ...(targetRuntime ? { targetRuntime } : {}),
        remoteCapabilities,
        workspaceKey: resolvedProfile.workspaceKey,
        targetWorkspaceId: workspace.workspaceId,
        ...(focusedCtx.isBotWorkspace && focusedCtx.botWorkspace
          ? { botWorkspaceId: focusedCtx.botWorkspace.workspaceId }
          : {}),
        fixPlanPreview,
        ...(retryPreview ? { retryPreview } : {})
      }
    }
    const valid = validateProjectReviewPath(workspace.path, [], { allowBotWorkspace: isBotHomeOnly })
    if (!valid.ok || workspace.hostId !== 'local') {
      throw Error('Project validation failed: ' + (valid.ok ? 'unsupported host' : valid.reason))
    }
    const resolvedWs: FocusedWorkspaceInfo = { ...workspace, path: valid.resolved }
    const wsCtx = buildProfileCtxFromFocusedWorkspace(resolvedWs)
    const resolvedProfile = resolveEffectiveConfigForWorkspace(currentGlobal, wsCtx ?? undefined)
    const effective = resolvedProfile.config
    const requestedScope: ReviewScopeMode = isReviewScopeMode(input?.scope)
      ? input!.scope
      : (effective.reviewPolicy.reviewScope ?? DEFAULT_REVIEW_SCOPE)
    const requestedMode: ReviewMode = isReviewMode(input?.mode)
      ? input!.mode
      : normalizeReviewMode(effective.reviewMode)
    const resolvedScope = await resolveGitScopeAsync(
      valid.resolved,
      requestedScope,
      workspace.workspaceId,
      requestedMode,
      { isBotHomeOnly }
    )
    const preview = resolvedScope.preview
    if (resolvedProfile.workspaceKey) {
      lastResolvedScopeByWs.set(resolvedProfile.workspaceKey, {
        reviewMode: requestedMode,
        reviewScope: requestedScope,
        scopeToken: preview.scopeToken,
        headSha: resolvedScope.headSha,
        baselineDigest: resolvedScope.baselineDigest
      })
    }
    const isDesignProposal = !isBotHomeOnly && requestedScope === 'conversation'
    const fixPlanPreview = await computeFixPlanPreview(
      resolvedWs,
      effective,
      isBotHomeOnly ? false : preview.isGit,
      context?.signal,
      requestedMode,
      isDesignProposal
    )
    if (resolvedProfile.workspaceKey && !isBotHomeOnly) {
      lastFixPlanPreviewByWs.set(resolvedProfile.workspaceKey, {
        plan: fixPlanPreview,
        isGit: Boolean(preview.isGit)
      })
    }
    const retryPreview = computeRetryPreviewForWorkspace(resolvedWs, effective, {
      reviewMode: requestedMode,
      reviewScope: requestedScope,
      scopeToken: preview.scopeToken,
      headSha: resolvedScope.headSha,
      baselineDigest: resolvedScope.baselineDigest,
      workspaceKey: resolvedProfile.workspaceKey
    })
    return {
      ...preview,
      workspaceKey: resolvedProfile.workspaceKey,
      targetWorkspaceId: resolvedWs.workspaceId,
      ...(focusedCtx.isBotWorkspace && focusedCtx.botWorkspace
        ? {
            botWorkspaceId: focusedCtx.botWorkspace.workspaceId
          }
        : {}),
      fixPlanPreview,
      ...(retryPreview ? { retryPreview } : {})
    }
  })

  orca.panels.handle('cr.getFixPlanPreview', async (input, context) => {
    reloadSnapshot()
    const { focusedCtx, configSnap } = await resolveFocusedContextForAction()
    const currentGlobal = configSnap?.config ?? saved!.config
    const workspace = focusedCtx.targetWorkspace
    const isBotHomeOnly = focusedCtx.isBotHomeOnly
    if (isPairedRemoteHostId(workspace.hostId)) {
      const wsCtx = buildProfileCtxFromFocusedWorkspace(workspace)
      const resolvedProfile = resolveEffectiveConfigForWorkspace(currentGlobal, wsCtx ?? undefined)
      const effective = resolvedProfile.config
      const requestedScope: ReviewScopeMode = isReviewScopeMode(input?.scope)
        ? input!.scope
        : (effective.reviewPolicy.reviewScope ?? DEFAULT_REVIEW_SCOPE)
      const requestedMode: ReviewMode = isReviewMode(input?.mode)
        ? input!.mode
        : normalizeReviewMode(effective.reviewMode)
      const reviewers = effective.reviewers
      const fallbackCoordAgent = reviewers.length > 0 ? baseAgentOf(reviewers[0]) : baseAgentOf(effective.defaultAgent)
      return resolveFixPlan({
        policy: effective.reviewPolicy,
        isGitWorkspace: !isBotHomeOnly,
        isDesignProposal: !isBotHomeOnly && requestedScope === 'conversation',
        dispatchMode: 'orchestrated',
        coordinatorStrategy: 'launched-session',
        coordinatorAgent: fallbackCoordAgent,
        reviewers,
        reviewMode: requestedMode,
        isBotHomeOnly
      })
    }
    const valid = validateProjectReviewPath(workspace.path, [], { allowBotWorkspace: isBotHomeOnly })
    if (!valid.ok || workspace.hostId !== 'local') {
      throw Error('Project validation failed: ' + (valid.ok ? 'unsupported host' : valid.reason))
    }
    const resolvedWs: FocusedWorkspaceInfo = { ...workspace, path: valid.resolved }
    const wsCtx = buildProfileCtxFromFocusedWorkspace(resolvedWs)
    const resolvedProfile = resolveEffectiveConfigForWorkspace(currentGlobal, wsCtx ?? undefined)
    const effective = resolvedProfile.config
    const requestedScope: ReviewScopeMode = isReviewScopeMode(input?.scope)
      ? input!.scope
      : (effective.reviewPolicy.reviewScope ?? DEFAULT_REVIEW_SCOPE)
    const requestedMode: ReviewMode = isReviewMode(input?.mode)
      ? input!.mode
      : normalizeReviewMode(effective.reviewMode)
    const preview = await previewWorkspaceScopeAsync(
      valid.resolved,
      requestedScope,
      workspace.workspaceId,
      requestedMode,
      { isBotHomeOnly }
    )
    const isDesignProposal = !isBotHomeOnly && requestedScope === 'conversation'
    const plan = await computeFixPlanPreview(
      resolvedWs,
      effective,
      isBotHomeOnly ? false : preview.isGit,
      context?.signal,
      requestedMode,
      isDesignProposal
    )
    if (resolvedProfile.workspaceKey && !isBotHomeOnly) {
      lastFixPlanPreviewByWs.set(resolvedProfile.workspaceKey, {
        plan,
        isGit: Boolean(preview.isGit)
      })
    }
    return plan
  })

  orca.panels.handle('cr.listDesignDocs', async (_input, context) => {
    const { focusedCtx } = await resolveFocusedContextForAction()
    const workspace = focusedCtx.targetWorkspace
    const isBotHomeOnly = focusedCtx.isBotHomeOnly
    if (isBotHomeOnly) {
      return { workspacePath: workspace.path, candidates: [], hasFocusedConversation: true }
    }
    if (isPairedRemoteHostId(workspace.hostId)) {
      return { workspacePath: workspace.path, candidates: [], hasFocusedConversation: false }
    }
    const valid = validateProjectReviewPath(workspace.path, [], { allowBotWorkspace: false })
    if (!valid.ok || workspace.hostId !== 'local') {
      return { workspacePath: workspace.path, candidates: [], hasFocusedConversation: false }
    }
    const resolvedWs: FocusedWorkspaceInfo = { ...workspace, path: valid.resolved }
    const [candidates, focused] = await Promise.all([
      listWorkspaceDesignDocCandidates(valid.resolved),
      detectFocusedConversationForWorkspace(resolvedWs, context?.signal).catch(() => ({ found: false, hasNativeChat: false }))
    ])
    return {
      workspacePath: valid.resolved,
      candidates,
      hasFocusedConversation: Boolean(focused.found)
    }
  })

  orca.panels.handle('cr.validateDesignDoc', async (input) => {
    const rawPath = typeof input?.path === 'string' ? input.path : ''
    const { focusedCtx } = await resolveFocusedContextForAction()
    const workspace = focusedCtx.targetWorkspace
    if (focusedCtx.isBotHomeOnly) {
      return { ok: false as const, errorCode: 'sensitive-path' as const, error: 'Design documents are disabled in Bot Home read-only mode.' }
    }
    if (isPairedRemoteHostId(workspace.hostId)) {
      const lex = validateRemoteRelativePath(rawPath)
      if (!lex.ok) return lex
      const name = lex.relPath.split('/').pop() || lex.relPath
      return {
        ok: true as const,
        doc: {
          inputPath: rawPath.trim(),
          resolvedPath: lex.relPath,
          relPath: lex.relPath,
          name,
          isExternal: false,
          bytes: 0,
          lineCount: 0,
          mtimeMs: Date.now()
        }
      }
    }
    const valid = validateProjectReviewPath(workspace.path, [], { allowBotWorkspace: false })
    if (!valid.ok || workspace.hostId !== 'local') {
      return { ok: false as const, errorCode: 'unreadable' as const, error: 'Focus a local project workspace first.' }
    }
    return validateDesignDocPath(valid.resolved, rawPath)
  })

  async function executeReview(
    input: {
      clientRequestId: string
      expectedRevision: number
      focus?: string
      resetRound?: boolean
      scope?: ReviewScopeMode
      mode?: ReviewMode
      retryScope?: RetryScope
      designDocs?: string[]
      expectedScopeToken?: string
      expectedTargetWorkspaceKey?: string
      expectedBotWorkspaceId?: string | null
    },
    signal?: AbortSignal,
    commandSelection?: ReviewerSelection
  ): Promise<CrReviewLaunchResult> {
    assertRequiredRevision(input?.expectedRevision)
    if (input.mode !== undefined && !isReviewMode(input.mode)) {
      throw Error('Invalid review mode')
    }
    if (input.retryScope !== undefined && input.retryScope !== 'missing' && input.retryScope !== 'all') {
      throw Error('Invalid retryScope: expected "missing" or "all"')
    }
    const expectedTargetWorkspaceKey = assertOptionalWorkspaceKey(input.expectedTargetWorkspaceKey)
    let expectedBotNorm: string | undefined
    if (input.expectedBotWorkspaceId != null) {
      const botKey = normalizeBotWorkspaceKey(input.expectedBotWorkspaceId)
      const norm = normalizeHostWorkspaceId(botKey)
      if (!botKey || !norm) {
        throw Error('Invalid expectedBotWorkspaceId: expected a valid Bot workspace identifier')
      }
      expectedBotNorm = norm
    }
    const previous = input.clientRequestId.startsWith('external-') ? null : getRunStatus(input.clientRequestId)
    if (previous) return (await probeRunLiveStatesCached(previous)) ?? previous
    const base = forEditSnapshot(input.expectedRevision, 'Config revision changed. Refresh before starting.')
    const currentGlobal = base.config
    const { focusedCtx } = await resolveFocusedContextForAction(base)
    assertEditSnapshotStillCurrent(base, input.expectedRevision, 'Config revision changed. Refresh before starting.')
    if (input.expectedBotWorkspaceId === null && focusedCtx.isBotWorkspace) throw new WorkspaceChangedError()
    if (expectedBotNorm !== undefined) {
      if (!focusedCtx.isBotWorkspace || !focusedCtx.botWorkspace) {
        throw Error('WORKSPACE_CHANGED: Active workspace is no longer a Bot workspace. Refresh before starting.')
      }
      const actualBotNorm = normalizeHostWorkspaceId(focusedCtx.botWorkspace.workspaceId)
      if (!actualBotNorm || actualBotNorm !== expectedBotNorm) {
        throw Error('WORKSPACE_CHANGED: Active Bot workspace changed. Refresh before starting.')
      }
    }
    const isBotHomeOnly = focusedCtx.isBotHomeOnly
    const verifiedTarget = await verifyWorkspace(focusedCtx.targetWorkspace, { allowBotWorkspace: isBotHomeOnly })
    const workspace: FocusedWorkspaceInfo = {
      ...verifiedTarget,
      ...(isBotHomeOnly ? { isBotWorkspace: true, isBotHomeOnly: true } : {}),
      ...(focusedCtx.coordinatorWorkspaceId
        ? {
            coordinatorWorkspaceId: focusedCtx.coordinatorWorkspaceId,
            coordinatorWorkspacePath: focusedCtx.coordinatorWorkspacePath
          }
        : {})
    }
    uiLocale = detectOrcaUiLocale()
    const wsCtx = buildProfileCtxFromFocusedWorkspace(workspace)
    const resolved = resolveEffectiveConfigForWorkspace(currentGlobal, wsCtx ?? undefined)
    assertExpectedWorkspaceMatch(expectedTargetWorkspaceKey, resolved.workspaceKey)
    const launchInitialSource = resolved.source
    const launchInitialEntry = findDirectWorkspaceProfile(currentGlobal, resolved.workspaceKey, wsCtx?.workspaceId)
    const effective = resolved.config
    const effectiveFocus = input.focus !== undefined ? sanitizeWorkspaceFocus(input.focus) : resolved.focus
    const requestedScope: ReviewScopeMode = isReviewScopeMode(input.scope)
      ? input.scope
      : (effective.reviewPolicy.reviewScope ?? DEFAULT_REVIEW_SCOPE)
    const requestedMode: ReviewMode = isReviewMode(input.mode)
      ? input.mode
      : normalizeReviewMode(effective.reviewMode)
    const isReadOnlyLocked = isBotHomeOnly
    const requestedReviewerCount = commandSelection?.reviewers?.length ?? effective.reviewers.length
    const effectiveMaxRounds = resolveEffectiveMaxRounds({
      reviewMode: requestedMode,
      isBotHomeOnly,
      configuredMaxRounds: effective.reviewPolicy.maxRounds,
      reviewerCount: requestedReviewerCount
    })
    const effectiveAutoFix = isReadOnlyLocked ? false : effective.reviewPolicy.autoFixAndReReview
    const effectiveFixWithReviewer = isReadOnlyLocked ? false : effective.reviewPolicy.fixWithReviewer
    const isPairedRemote = isPairedRemoteHostId(workspace.hostId)
    const targetRuntime: CrTargetRuntime | undefined = isPairedRemote
      ? (workspace.targetRuntime?.kind === 'paired-remote'
          ? workspace.targetRuntime
          : createPairedRemoteTargetRuntime({
              environmentId: workspace.environmentId || extractEnvironmentIdFromHostId(workspace.hostId) || workspace.hostId,
              environmentName: workspace.environmentName || workspace.hostId,
              hostPlatform: workspace.hostPlatform ?? 'unknown',
              ...(typeof workspace.remoteReviewDockInstalled === 'boolean'
                ? { remoteReviewDockInstalled: workspace.remoteReviewDockInstalled }
                : {})
            }))
      : undefined
    const resolvedScope = isPairedRemote && targetRuntime?.kind === 'paired-remote'
      ? {
          preview: {
            requestedMode: requestedScope,
            reviewMode: requestedMode,
            effectiveMode: isBotHomeOnly
              ? ('non-git' as const)
              : requestedScope === 'conversation'
                ? ('conversation' as const)
                : ('remote' as const),
            isGit: !isBotHomeOnly,
            uncommittedCount: 0,
            summary: isBotHomeOnly
              ? `Remote Bot Home (${targetRuntime.environmentName}) — strictly read-only`
              : `Remote host (${targetRuntime.environmentName}) — git scope resolved on remote host at launch`,
            scopeToken: buildRemoteScopeToken(targetRuntime.hostId, requestedScope, requestedMode),
            isRemoteUnprobed: true,
            targetRuntime,
            remoteCapabilities: computeRemoteCapabilities(targetRuntime)
          },
          promptText: isBotHomeOnly
            ? `Remote Bot Home (${targetRuntime.environmentName}) — strictly read-only conversation review.`
            : `Remote host (${targetRuntime.environmentName}) — resolve ${requestedScope} scope natively on remote host.`
        }
      : await resolveGitScopeAsync(
          workspace.path,
          requestedScope,
          workspace.workspaceId,
          requestedMode,
          { isBotHomeOnly }
        )
    if (resolved.workspaceKey) {
      lastResolvedScopeByWs.set(resolved.workspaceKey, {
        reviewMode: requestedMode,
        reviewScope: requestedScope,
        scopeToken: resolvedScope.preview.scopeToken,
        headSha: resolvedScope.headSha,
        baselineDigest: resolvedScope.baselineDigest
      })
    }
    const cleanedDesignDocs: string[] = []
    if (!isBotHomeOnly && Array.isArray(input.designDocs)) {
      for (const rawDoc of input.designDocs) {
        if (typeof rawDoc !== 'string') throw Error('Invalid designDocs: expected string paths')
        const trimmed = rawDoc.trim()
        if (!trimmed) continue
        if (cleanedDesignDocs.length >= MAX_DESIGN_DOCS) {
          throw Error(`At most ${MAX_DESIGN_DOCS} design documents may be attached to a single review.`)
        }
        if (isPairedRemote) {
          const check = validateRemoteRelativePath(trimmed)
          if (!check.ok) {
            throw Error(`Invalid remote design document (${trimmed}): ${check.error}`)
          }
          if (!cleanedDesignDocs.includes(check.relPath)) {
            cleanedDesignDocs.push(check.relPath)
          }
        } else {
          const check = validateDesignDocPath(workspace.path, trimmed)
          if (!check.ok) {
            throw Error(`Invalid design document (${trimmed}): ${check.error}`)
          }
          if (!cleanedDesignDocs.includes(trimmed)) {
            cleanedDesignDocs.push(trimmed)
          }
        }
      }
    }
    if (input.expectedScopeToken !== undefined && input.expectedScopeToken !== resolvedScope.preview.scopeToken) {
      throw Error('REVIEW_SCOPE_CHANGED')
    }
    const isExplicitDesignRun = !isBotHomeOnly && (requestedScope === 'conversation' || cleanedDesignDocs.length > 0)
    // Case D fail-closed: explicit Design / Plan run with 0 attached design docs and empty Focus requires a focused conversation.
    if (isExplicitDesignRun && cleanedDesignDocs.length === 0 && !effectiveFocus.trim()) {
      const focused = isPairedRemote
        ? { found: false, hasNativeChat: false }
        : await detectFocusedConversationForWorkspace(workspace, signal).catch(() => ({
            found: false,
            hasNativeChat: false
          }))
      if (!focused.found) {
        const msg =
          uiLocale === 'zh'
            ? 'DESIGN_INPUT_REQUIRED: 未检测到活跃对话。请先聚焦包含方案讨论的对话、选择/粘贴设计文档路径，或在审阅重点中填写方案摘要。'
            : uiLocale === 'zh-Hant'
              ? 'DESIGN_INPUT_REQUIRED: 未偵測到活躍對話。請先聚焦包含方案討論的對話、選擇/貼上設計文件路徑，或在審閱重點中填寫方案摘要。'
              : 'DESIGN_INPUT_REQUIRED: No active conversation detected. Focus a chat discussing the design, attach a design document, or enter a proposal summary in Focus.'
        throw Error(msg)
      }
    }
    if (!input.resetRound && !commandSelection?.reviewers && !commandSelection?.authorizedSubstitutes) {
      let last = latestWorkspaceRun(workspace, effective.reviewPolicy)
      if (last && !last.clientRequestId.startsWith('external-') && isRunActive(last)) {
        last = reconcileRunStatus(last.clientRequestId) ?? last
      }
      // 命令入口未传 expectedScopeToken 时仍需核对实时解析出的 scopeToken，避免新提交产生后误复用旧范围活跃运行。
      // 同时隔离主控来源（coordinatorWorkspaceId 与 isBotHomeOnly），防止 Bot B 跨主控复用 Bot A 或项目本体的活跃运行。
      const lastAutoFix = typeof last?.autoFixAndReReview === 'boolean'
        ? last.autoFixAndReReview
        : Boolean(last?.allowDirectFixAndReReview)
      const lastFixWithReviewer = Boolean(last?.fixWithReviewer)
      const currentCoordWsNorm = normalizeHostWorkspaceId(workspace.coordinatorWorkspaceId)
      const lastCoordWsNorm = normalizeHostWorkspaceId(last?.coordinatorWorkspaceId)
      const equivalent = last && !last.stopRequestedAt && !last.clientRequestId.startsWith('external-') &&
        last.selectionSource === 'configured' && last.focus === effectiveFocus.trim() &&
        lastCoordWsNorm === currentCoordWsNorm &&
        Boolean(last.isBotHomeOnly) === Boolean(workspace.isBotHomeOnly) &&
        (last.reviewMode ?? DEFAULT_REVIEW_MODE) === requestedMode &&
        (last.reviewScope ?? DEFAULT_REVIEW_SCOPE) === requestedScope &&
        JSON.stringify((last.designDocs ?? []).map(d => d.inputPath)) === JSON.stringify(cleanedDesignDocs) &&
        (!last.scopeToken || last.scopeToken === resolvedScope.preview.scopeToken) &&
        last.maxRounds === effectiveMaxRounds &&
        last.allowPassAtMaxRoundsWithoutMediumOrHigh === effective.reviewPolicy.allowPassAtMaxRoundsWithoutMediumOrHigh &&
        lastAutoFix === effectiveAutoFix &&
        lastFixWithReviewer === effectiveFixWithReviewer &&
        (last.autoCloseCompletedSessions ?? true) === effective.reviewPolicy.autoCloseCompletedSessions &&
        JSON.stringify(last.expected) === JSON.stringify(effective.reviewers) &&
        last.launched.every(item => JSON.stringify(item.requested) === JSON.stringify(getSlotChoice(effective, slotKeyOf(item))))
      if (last && equivalent && isRunActive(last)) {
        const reused = reuseRunRequest(input.clientRequestId, last)
        ensureRunWatcher(workspace, reused)
        return (await probeRunLiveStatesCached(reused)) ?? reused
      }
    }
    // 启动时只更新目标工作区的配置。并发编辑以磁盘上最新的条目为准。
    if (
      wsCtx &&
      resolved.workspaceKey &&
      (resolved.source === 'repo-inherited' || resolved.source === 'workspace' || effectiveFocus !== resolved.focus)
    ) {
      const broadcastAfterLaunchProfileWrite = async (didMaterialize: boolean): Promise<void> => {
        const { wsCtx: liveWsCtx, focusedCtx: liveFocusedCtx, configSnap: liveConfigSnap } = await tryResolveFocusedState()
        if (!liveWsCtx) {
          if (didMaterialize) revision = Math.max(revision + 1, saved!.config.revision)
          return
        }
        const priorProfile = lastVisibleProfile
        const snap = snapshot(liveWsCtx, liveFocusedCtx, liveConfigSnap)
        if (lastVisibleProfile !== priorProfile || didMaterialize) {
          orca.panels.post('cr.stateChanged', snap)
          void syncStatusBar(liveWsCtx, liveFocusedCtx)
        }
      }

      try {
        await enqueueConfigWrite(async () => {
          const latestSnap = reloadSnapshot(false)
          const latestGlobal = latestSnap.config
          const latestResolved = resolveEffectiveConfigForWorkspace(latestGlobal, wsCtx)
          const targetKey = latestResolved.workspaceKey ?? resolved.workspaceKey!
          const existingEntry = findDirectWorkspaceProfile(latestGlobal, targetKey, wsCtx.workspaceId)
          const entryMutatedConcurrently = launchInitialEntry
            ? (!existingEntry || !workspaceProfileCoreEquals(launchInitialEntry, existingEntry))
            : Boolean(existingEntry)
          if (entryMutatedConcurrently) {
            // L2 + R3-05: Workspace A's own entry was concurrently created, deleted, edited, or reset-to-global.
            // Never overwrite concurrent changes; if A still has an active workspace override, only refresh lastUsedAt.
            if (existingEntry && !existingEntry.inheritGlobal && latestResolved.source === 'workspace') {
              const refreshedProfiles: Record<string, CrWorkspaceProfile> = {
                ...(latestGlobal.workspaceProfiles ?? {}),
                [existingEntry.workspaceKey]: {
                  ...existingEntry,
                  lastUsedAt: Date.now()
                }
              }
              saved = writeConfig(
                { ...latestGlobal, workspaceProfiles: refreshedProfiles },
                latestSnap.etag,
                getConfigPath(),
                { preserveRevision: true, protectedWorkspaceKey: existingEntry.workspaceKey }
              )
              await broadcastAfterLaunchProfileWrite(false)
            }
            return
          }
          const hasExplicitFocusChange = input.focus !== undefined && effectiveFocus !== latestResolved.focus
          // R3-05: If workspace A already had inheritGlobal:true before launch and no explicit new focus was supplied,
          // keep inheritGlobal intact instead of materializing an override. If explicit new focus was supplied without
          // concurrent mutation, persist it cleanly.
          if (existingEntry?.inheritGlobal === true && !hasExplicitFocusChange) return
          const materialized =
            latestResolved.source !== 'workspace' ||
            hasExplicitFocusChange
          const now = Date.now()
          const baseEffective = launchInitialSource === 'repo-inherited' ? effective : latestResolved.config
          const nextFocus = input.focus !== undefined ? effectiveFocus : latestResolved.focus
          const entry = buildWorkspaceProfileEntry(baseEffective, {
            workspaceKey: targetKey,
            repoKey: latestResolved.repoKey ?? resolved.repoKey,
            displayName: latestResolved.displayName ?? resolved.displayName,
            focus: nextFocus,
            updatedAt:
              !materialized && existingEntry
                ? existingEntry.updatedAt
                : now,
            lastUsedAt: now,
            includeLayout: Boolean(
              existingEntry?.agentOrder ||
              existingEntry?.primaryAgents ||
              latestResolved.hasExplicitLayout ||
              (launchInitialSource === 'repo-inherited' && resolved.hasExplicitLayout)
            )
          })
          const nextProfiles: Record<string, CrWorkspaceProfile> = {
            ...(latestGlobal.workspaceProfiles ?? {}),
            [targetKey]: entry
          }
          if (
            wsCtx.workspaceId &&
            wsCtx.workspaceId !== targetKey &&
            Object.hasOwn(nextProfiles, wsCtx.workspaceId)
          ) {
            delete nextProfiles[wsCtx.workspaceId]
          }
          saved = writeConfig(
            { ...latestGlobal, workspaceProfiles: nextProfiles },
            latestSnap.etag,
            getConfigPath(),
            { preserveRevision: !materialized, protectedWorkspaceKey: targetKey }
          )
          await broadcastAfterLaunchProfileWrite(materialized)
        })
      } catch {
        // Non-fatal: failing to refresh lastUsedAt/profile cache must not block starting the review.
      }
    }
    const activeCatalog = isPairedRemote && focusedCtx.remoteCatalog ? focusedCtx.remoteCatalog : cachedCatalog
    const resolvedLaunchEffective = resolveConfigWithCatalog(effective, activeCatalog).config
    const launched = runMultiAgentReview({ config: resolvedLaunchEffective, workspace, catalog: activeCatalog, clientRequestId: input.clientRequestId,
      uiLocale, focus: effectiveFocus, ...(cleanedDesignDocs.length > 0 ? { designDocs: cleanedDesignDocs } : {}), mode: requestedMode, scope: requestedScope, resolvedScope, resetRound: input.resetRound, retryScope: input.retryScope, signal, selection: commandSelection,
      notify: run => postRunChanged(run),
      onSettled: settledRun => { void tickRunLifecycle(workspace, settledRun) } })
    ensureRunWatcher(workspace, launched)
    return enrichRunForPanel(launched)
  }
  orca.panels.handle('cr.runReview', (input, context) => executeReview(input, context.signal))
  orca.panels.handle('cr.getRunStatus', async ({ clientRequestId }) => {
    const direct = clientRequestId.startsWith('external-') ? null : reconcileRunStatus(clientRequestId)
    if (direct) {
      const finalized = (await finalizeRunLifecycle({
        run: direct,
        uiLocale,
        notify: updated => postRunChanged(updated)
      })) ?? direct
      return enrichRunForPanel(await probeRunLiveStatesCached(finalized))
    }
    try {
      const workspace = await focusedWorkspace()
      const latest = latestWorkspaceRun(workspace, effectivePolicyForWorkspace(workspace))
      if (latest && latest.clientRequestId === clientRequestId) {
        const advanced = await tickRunLifecycle(workspace, latest)
        return enrichRunForPanel(await probeRunLiveStatesCached(advanced))
      }
    } catch {
      // No focused workspace available
    }
    return null
  })
  orca.panels.handle('cr.getRoundSnapshot', async ({ clientRequestId, runId, round }) => {
    let run: CrReviewLaunchResult | null = null
    if (clientRequestId && !clientRequestId.startsWith('external-')) {
      try {
        run = getRunStatus(clientRequestId)
      } catch {
        run = null
      }
    }
    if (!run) {
      try {
        const ws = await focusedWorkspace()
        run = latestWorkspaceRun(ws, effectivePolicyForWorkspace(ws))
      } catch {
        run = null
      }
    }
    if (!run) return { ok: false, error: 'No review run found for the focused workspace' }
    return buildRoundSnapshot(run, { runId, round })
  })
  orca.panels.handle('cr.focusRunSession', async (input): Promise<CrFocusRunSessionResult> => {
    let run: CrReviewLaunchResult | null = null
    if (input?.clientRequestId && !input.clientRequestId.startsWith('external-')) {
      try {
        run = getRunStatus(input.clientRequestId)
      } catch {
        run = null
      }
    }
    let currentCtx: { workspaceId?: string; branch: string; displayName: string; terminals: { id: string; title?: string }[] } | null = null
    try {
      currentCtx = await orca.host.call('workspace.readContext')
    } catch {
      currentCtx = null
    }
    let workspaceList: { workspaces: (HostWorkspaceRow & { name: string; project?: string | null; branch: string | null })[]; truncated: boolean } | null = null
    const readWorkspaceList = async () => {
      if (workspaceList) return workspaceList
      if (!orca.host.has('workspace.list')) return null
      try {
        workspaceList = await orca.host.call('workspace.list')
        return workspaceList
      } catch {
        return null
      }
    }
    if (!run) {
      try {
        const list = await readWorkspaceList()
        if (currentCtx && list) {
          const resolvedCtx = resolveFocusedContextFromList(currentCtx, list)
          const workspace = resolvedCtx.targetWorkspace
          run = latestWorkspaceRun(workspace, effectivePolicyForWorkspace(workspace))
        }
      } catch {
        run = null
      }
    }
    if (!run) {
      return {
        ok: false,
        focused: false,
        surface: 'none',
        reason: 'noActiveRun',
        error: 'No active review run found'
      }
    }

    const round = Number.isSafeInteger(run.round) && run.round >= 1 ? run.round : 1
    const maxRounds = Number.isSafeInteger(run.maxRounds) && run.maxRounds >= 1 ? run.maxRounds : currentMaxRounds()
    const totalCount = Array.isArray(run.launched) ? run.launched.length : 0
    const completedCount = (Array.isArray(run.launched) ? run.launched : []).filter(
      item => item.stage === 'reportReady' || item.status === 'failed' || item.status === 'cancelled'
    ).length
    const hasReport = Boolean(run.summaryDocPath || (Array.isArray(run.launched) && run.launched.some(item => item.stage === 'reportReady')))

    if (run.executionMode === 'paired-remote-federated' || isPairedRemoteHostId(run.hostId)) {
      return {
        ok: true,
        focused: false,
        surface: 'chat',
        workspaceSwitched: false,
        workspaceId: run.workspaceId,
        ...(run.coordinator?.handle ? { sessionHandle: run.coordinator.handle } : {}),
        ...(run.coordinator?.agent ? { targetAgent: run.coordinator.agent } : {}),
        targetRole: 'coordinator',
        round,
        maxRounds,
        completedCount,
        totalCount,
        hasReport,
        reason: 'pairedRemoteSession'
      }
    }

    // 1. Resolve the true host workspaceId via workspace.list before checking sameWorkspace or calling workspace.open.
    //    When a review was orchestrated from a REUSED Bot chat (coordinatorWorkspaceId + coordinator.reusedExisting),
    //    focus the coordinator's Bot workspace so clicking "Open session" keeps the user in (or returns to) the Bot
    //    conversation. When Strategy 2 launched a fresh coordinator session in run.workspaceId, focus run.workspaceId.
    const targets = collectRunFocusTargets(run)
    const preferCoordinatorWorkspace = Boolean(
      run.coordinatorWorkspaceId &&
      run.coordinator?.reusedExisting
    )
    let workspaceSwitched = false
    const listedWorkspaces = await readWorkspaceList()
    const hostWorkspaceId = preferCoordinatorWorkspace
      ? (resolveHostWorkspaceId(
          {
            workspaceId: run.coordinatorWorkspaceId!,
            workspacePath: run.coordinatorWorkspacePath || run.workspacePath,
            kind: 'folder'
          },
          listedWorkspaces?.workspaces
        ) ?? run.coordinatorWorkspaceId!)
      : resolveHostWorkspaceId(run, listedWorkspaces?.workspaces)
    const currentWsNorm = normalizeHostWorkspaceId(currentCtx?.workspaceId)
    const targetWsNorm = normalizeHostWorkspaceId(hostWorkspaceId)
    const sameWorkspace = Boolean(
      currentWsNorm && (
        (targetWsNorm && currentWsNorm === targetWsNorm) ||
        (!targetWsNorm && run.workspaceId && currentWsNorm === normalizeHostWorkspaceId(run.workspaceId))
      )
    )
    if (hostWorkspaceId && !sameWorkspace && orca.host.has('workspace.open')) {
      try {
        await orca.host.call('workspace.open', { workspaceId: hostWorkspaceId })
        workspaceSwitched = true
      } catch {
        // Best-effort workspace switch; continue to terminal focus / chat feedback.
      }
    }

    const resolveTerminalTitle = async (terminalId: string): Promise<string | undefined> => {
      const fromCtx = currentCtx?.terminals?.find(t => t.id === terminalId)?.title?.trim()
      if (fromCtx) return fromCtx
      if (hostWorkspaceId && orca.host.has('terminal.list')) {
        try {
          const listed = await orca.host.call('terminal.list', { workspaceId: hostWorkspaceId })
          const match = listed?.terminals?.find(t => t.id === terminalId)?.title?.trim()
          if (match) return match
        } catch {
          // Ignore optional title lookup error.
        }
      }
      return undefined
    }

    let terminalFocusReason: string | undefined
    const tryFocusTerminal = async (
      terminalId: string,
      role: RunFocusRole,
      agent?: AgentId,
      knownTitle?: string,
      slotId?: ReviewerSlotId
    ): Promise<CrFocusRunSessionResult | null> => {
      if (!orca.host.has('terminal.focus')) {
        terminalFocusReason = 'terminalFocusUnavailable'
        return null
      }
      try {
        const res = await orca.host.call('terminal.focus', { terminalId })
        if (!res?.focused) {
          terminalFocusReason = 'terminalFocusFailed'
          return null
        }
        const sessionTitle = knownTitle || await resolveTerminalTitle(terminalId)
        return {
          ok: true,
          focused: true,
          surface: 'terminal',
          workspaceSwitched,
          workspaceId: hostWorkspaceId ?? run!.workspaceId,
          terminalId,
          ...(sessionTitle ? { sessionTitle } : {}),
          targetRole: role,
          ...(agent ? { targetAgent: agent } : {}),
          ...(slotId ? { targetSlotId: slotId } : {}),
          round,
          maxRounds,
          completedCount,
          totalCount,
          hasReport
        }
      } catch {
        terminalFocusReason = 'terminalFocusFailed'
        return null
      }
    }

    // 2. Prioritize focusing an active terminal handle (coordinator -> active reviewer -> active fixer).
    for (const cand of targets.terminals) {
      const focused = await tryFocusTerminal(cand.terminalId, cand.role, cand.agent, undefined, cand.slotId)
      if (focused) return focused
    }

    // 3. Native Chat compatibility (orca_session_id:... / structured-agent-session-...): inspect live session metadata safely.
    const chatCand = targets.sessions[0]
    let sessionTitle: string | undefined
    if (chatCand) {
      const info = await inspectAgentSession(chatCand.handle)
      sessionTitle = info.title
      if (info.terminalId) {
        const focused = await tryFocusTerminal(info.terminalId, chatCand.role, chatCand.agent, sessionTitle, chatCand.slotId)
        if (focused) return focused
      }
      if (!sessionTitle) {
        const listInfo = await inspectAgentSessionFromList(chatCand.handle, hostWorkspaceId ?? run.workspaceId)
        if (listInfo.title) sessionTitle = listInfo.title
        if (listInfo.terminalId) {
          const focused = await tryFocusTerminal(listInfo.terminalId, chatCand.role, chatCand.agent, sessionTitle, chatCand.slotId)
          if (focused) return focused
        }
      }
    }

    const targetRole = chatCand?.role ?? targets.fallbackTarget?.role
    const targetAgent = chatCand?.agent ?? targets.fallbackTarget?.agent
    const targetSlotId = chatCand?.slotId ?? targets.fallbackTarget?.slotId
    return {
      ok: true,
      focused: false,
      surface: chatCand ? 'chat' : (workspaceSwitched ? 'workspace' : 'none'),
      workspaceSwitched,
      workspaceId: hostWorkspaceId ?? run.workspaceId,
      ...(chatCand ? { sessionHandle: chatCand.handle } : {}),
      ...(sessionTitle ? { sessionTitle } : {}),
      ...(targetRole ? { targetRole } : {}),
      ...(targetAgent ? { targetAgent } : {}),
      ...(targetSlotId ? { targetSlotId } : {}),
      round,
      maxRounds,
      completedCount,
      totalCount,
      hasReport,
      ...(terminalFocusReason ? { reason: terminalFocusReason } : {})
    }
  })
  orca.panels.handle('cr.stopReview', async (input) => {
    let run: CrReviewLaunchResult | null = null
    if (input?.clientRequestId && !input.clientRequestId.startsWith('external-')) {
      run = reconcileRunStatus(input.clientRequestId)
    }
    let workspace: FocusedWorkspaceInfo | null = null
    try {
      workspace = await focusedWorkspace()
    } catch {
      workspace = null
    }
    if (!run && workspace) {
      const latest = latestWorkspaceRun(workspace, effectivePolicyForWorkspace(workspace))
      run = latest
        ? (latest.clientRequestId.startsWith('external-')
            ? reconcileExternalRunState(latest)
            : (reconcileRunStatus(latest.clientRequestId) ?? latest))
        : null
    }
    if (!run) throw Error('No active review run to stop')
    uiLocale = detectOrcaUiLocale()
    const result = await stopActiveReview({ run, uiLocale })
    if (result.run.clientRequestId.startsWith('external-') && workspace) {
      const stoppedAncestor = markManagedAncestorStopped(
        workspacePointerRun(workspace),
        result.run,
        result.notified,
        result.aborted
      )
      if (stoppedAncestor) {
        await finalizeRunLifecycle({ run: stoppedAncestor, uiLocale })
      }
    }
    const finalized = (await finalizeRunLifecycle({
      run: result.run,
      uiLocale,
      notify: updated => postRunChanged(updated)
    })) ?? result.run
    if (workspace && workspaceNeedsWatching(workspace, finalized)) {
      ensureRunWatcher(workspace, finalized)
    } else {
      stopRunWatcher(finalized.workspaceId)
    }
    invalidateLiveProbeCache(finalized.runId)
    const hydrated = enrichRunForPanel((await probeRunLiveStatesCached(finalized, true)) ?? finalized)
    postRunChanged(hydrated)
    return { ...result, run: hydrated }
  })

  orca.panels.handle('cr.setReviewPolicy', async (policy) => {
    if (!policy || typeof policy !== 'object' || Array.isArray(policy)) {
      throw Error('Invalid review policy payload')
    }
    if (policy.maxRounds !== undefined && (typeof policy.maxRounds !== 'number' || !Number.isFinite(policy.maxRounds))) {
      throw Error('Invalid maxRounds: expected a finite number')
    }
    assertOptionalBoolean(policy.allowPassAtMaxRoundsWithoutMediumOrHigh, 'allowPassAtMaxRoundsWithoutMediumOrHigh')
    assertOptionalBoolean(policy.autoFixAndReReview, 'autoFixAndReReview')
    assertOptionalBoolean(policy.fixWithReviewer, 'fixWithReviewer')
    assertOptionalBoolean(policy.allowDirectFixAndReReview, 'allowDirectFixAndReReview')
    assertOptionalBoolean(policy.autoCloseCompletedSessions, 'autoCloseCompletedSessions')
    if (policy.reviewScope !== undefined && !isReviewScopeMode(policy.reviewScope)) {
      throw Error('Invalid reviewScope')
    }
    if (policy.reviewMode !== undefined && !isReviewMode(policy.reviewMode)) {
      throw Error('Invalid reviewMode')
    }
    const expectedWorkspaceKey = assertOptionalWorkspaceKey(policy.expectedWorkspaceKey)
    return persistWorkspaceIndependentEdit(
      policy.expectedRevision,
      (effective) => {
        const { expectedWorkspaceKey: _omitWsKey, expectedRevision: _omitRev, reviewMode: nextMode, ...policyFields } = policy
        const merged: Record<string, unknown> = { ...effective.reviewPolicy, ...policyFields }
        const hasNewAutoFix = typeof policy.autoFixAndReReview === 'boolean'
        const hasLegacyAutoFix = typeof policy.allowDirectFixAndReReview === 'boolean'
        if (hasNewAutoFix && hasLegacyAutoFix) {
          // L11: Conservative resolution when a single IPC payload sends conflicting new/legacy autoFix flags.
          const nextAutoFix = Boolean(policy.autoFixAndReReview && policy.allowDirectFixAndReReview)
          merged.autoFixAndReReview = nextAutoFix
          merged.allowDirectFixAndReReview = nextAutoFix
        } else if (hasNewAutoFix) {
          merged.autoFixAndReReview = policy.autoFixAndReReview
          merged.allowDirectFixAndReReview = policy.autoFixAndReReview
        } else if (hasLegacyAutoFix) {
          merged.autoFixAndReReview = policy.allowDirectFixAndReReview
          merged.allowDirectFixAndReReview = policy.allowDirectFixAndReReview
        }
        const reviewPolicy = normalizeReviewPolicy(merged)
        return {
          nextEffective: {
            ...effective,
            ...(nextMode !== undefined ? { reviewMode: nextMode } : {}),
            reviewPolicy
          }
        }
      },
      expectedWorkspaceKey
    )
  })

  orca.panels.handle('cr.setReviewMode', async (input) => {
    const candidate = input?.reviewMode ?? input?.mode
    if (!isReviewMode(candidate)) throw Error('Invalid review mode')
    const expectedWorkspaceKey = assertOptionalWorkspaceKey(input?.expectedWorkspaceKey)
    return persistWorkspaceIndependentEdit(
      input?.expectedRevision,
      (effective) => ({
        nextEffective: {
          ...effective,
          reviewMode: candidate
        }
      }),
      expectedWorkspaceKey
    )
  })

  orca.panels.handle('cr.setReviewScope', async (input) => {
    const candidate = input?.reviewScope ?? input?.scope
    if (!isReviewScopeMode(candidate)) throw Error('Invalid review scope')
    const expectedWorkspaceKey = assertOptionalWorkspaceKey(input?.expectedWorkspaceKey)
    return persistWorkspaceIndependentEdit(
      input?.expectedRevision,
      (effective) => ({
        nextEffective: {
          ...effective,
          reviewPolicy: normalizeReviewPolicy({ ...effective.reviewPolicy, reviewScope: candidate })
        }
      }),
      expectedWorkspaceKey
    )
  })

  orca.panels.handle('cr.openFindingFile', async ({ file, line, clientRequestId }) => {
    let targetPath: string | undefined
    let targetWorkspaceId: string | undefined
    let targetHostId: string | undefined
    if (clientRequestId && !clientRequestId.startsWith('external-')) {
      try {
        const run = getRunStatus(clientRequestId)
        if (run?.workspacePath) {
          targetPath = run.workspacePath
          targetWorkspaceId = run.workspaceId
          targetHostId = run.hostId
        }
      } catch { /* fall back to focused target workspace */ }
    }
    if (!targetPath || !targetWorkspaceId) {
      const workspace = await focusedWorkspace()
      targetPath = workspace.path
      targetWorkspaceId = workspace.workspaceId
      targetHostId = workspace.hostId
    }
    if (isPairedRemoteHostId(targetHostId)) {
      const lex = validateRemoteRelativePath(file)
      if (!lex.ok) return { opened: false, error: lex.error }
      try {
        if (orca.host.has('editor.open')) {
          await orca.host.call('editor.open', { workspaceId: targetWorkspaceId, path: lex.relPath })
          return { opened: true, path: lex.relPath }
        }
      } catch (err) {
        return { opened: false, error: String((err as Error)?.message || err) }
      }
      return { opened: false, error: 'Direct editor open is unavailable for this paired remote workspace.' }
    }
    const validTarget = validateProjectReviewPath(targetPath, [], { allowBotWorkspace: true })
    if (!validTarget.ok) {
      return { opened: false, error: 'Invalid workspace path: ' + validTarget.reason }
    }
    targetPath = validTarget.resolved
    const rel = normalizeWorkspaceRelativePath(file, targetPath)
    if (!rel) return { opened: false, error: 'Invalid workspace file path' }
    let realWs: string
    let realTarget: string
    try {
      realWs = fs.realpathSync(targetPath)
      realTarget = fs.realpathSync(path.join(realWs, rel))
      const checkRel = path.relative(realWs, realTarget)
      if (!checkRel || checkRel.startsWith('..') || path.isAbsolute(checkRel) || !fs.lstatSync(realTarget).isFile()) {
        return { opened: false, error: 'File does not exist inside the focused workspace' }
      }
    } catch {
      return { opened: false, error: 'File not found in focused workspace' }
    }

    const validLine =
      typeof line === 'number' && Number.isSafeInteger(line)
        ? line >= 1
          ? line
          : line === 0
            ? 1
            : undefined
        : undefined
    if (validLine) {
      try {
        const cli = resolveOrcaCliBin()
        await execCli(
          cli,
          ['file', 'open', '--path', rel, '--line', String(validLine), '--worktree', `path:${realWs}`, '--focus', '--environment', 'local', '--json'],
          { cwd: realWs, timeout: 5000, maxBuffer: 2 * 1024 * 1024 }
        )
        return { opened: true, path: rel }
      } catch {
        // Fall back to plugin host editor.open below
      }
    }

    try {
      if (orca.host.has('editor.open')) {
        await orca.host.call('editor.open', { workspaceId: targetWorkspaceId, path: rel })
        return { opened: true, path: rel }
      }
    } catch (err) {
      return { opened: false, error: String((err as Error)?.message || err) }
    }
    return { opened: false, error: 'Editor open is unavailable in this environment' }
  })

  orca.panels.handle('cr.readReport', async ({ kind, docId, clientRequestId, agent, slotId, targetRunId, targetReportDir, targetRound }) => {
    let run: CrReviewLaunchResult | null = null
    if (clientRequestId && !clientRequestId.startsWith('external-')) {
      run = getRunStatus(clientRequestId)
    }
    if (!run) {
      try {
        const ws = await focusedWorkspace()
        run = latestWorkspaceRun(ws, effectivePolicyForWorkspace(ws))
      } catch {
        run = null
      }
    }
    if (!run) return { ok: false, error: 'No review report found for the focused workspace' }
    return readRunReportDocument(run, { kind, docId, agent, slotId, targetRunId, targetReportDir, targetRound })
  })

  async function resolvePatchFallbackRun(clientRequestId: string): Promise<CrReviewLaunchResult | null> {
    if (!clientRequestId.startsWith('external-')) return null
    try {
      const ws = await focusedWorkspace()
      return latestWorkspaceRun(ws, effectivePolicyForWorkspace(ws))
    } catch {
      return null
    }
  }

  orca.panels.handle('cr.revertFixPatch', async ({ clientRequestId, agent, slotId, targetRunId, targetReportDir, targetRound }) => {
    uiLocale = detectOrcaUiLocale()
    const fallbackRun = await resolvePatchFallbackRun(clientRequestId)
    const res = revertFixerPatch({ clientRequestId, agent, slotId, targetRunId, targetReportDir, targetRound, fallbackRun, uiLocale })
    const enriched = enrichRunForPanel(res.run)
    postRunChanged(enriched)
    return { ...res, run: enriched }
  })

  orca.panels.handle('cr.reapplyFixPatch', async ({ clientRequestId, agent, slotId, targetRunId, targetReportDir, targetRound }) => {
    uiLocale = detectOrcaUiLocale()
    const fallbackRun = await resolvePatchFallbackRun(clientRequestId)
    const res = reapplyFixerPatch({ clientRequestId, agent, slotId, targetRunId, targetReportDir, targetRound, fallbackRun, uiLocale })
    const enriched = enrichRunForPanel(res.run)
    postRunChanged(enriched)
    return { ...res, run: enriched }
  })

  orca.panels.handle('cr.signOffRun', async ({ clientRequestId, runId, round, reason }) => {
    uiLocale = detectOrcaUiLocale()
    const fallbackRun = await resolvePatchFallbackRun(clientRequestId)
    const updated = enrichRunForPanel(signOffReviewRun({ clientRequestId, runId, round, reason, fallbackRun, uiLocale }))
    postRunChanged(updated)
    return updated
  })

  orca.panels.handle('cr.setFindingDecision', async ({ clientRequestId, runId, round, issueId, action, reason }) => {
    uiLocale = detectOrcaUiLocale()
    const fallbackRun = await resolvePatchFallbackRun(clientRequestId)
    const updated = enrichRunForPanel(setRunFindingDecision({ clientRequestId, runId, round, issueId, action, reason, fallbackRun, uiLocale }))
    postRunChanged(updated)
    return updated
  })

  orca.panels.handle('cr.continueFixAndReReview', async (input, context) => {
    uiLocale = detectOrcaUiLocale()
    reloadSnapshot()
    // Fail-closed ownerNote validation BEFORE touching workspace locks or state.
    const validatedNote = normalizeOwnerContinueNote(input?.ownerNote)
    const { focusedCtx, configSnap } = await resolveFocusedContextForAction()
    if (focusedCtx.isBotHomeOnly) {
      throw Error('Bot Home review mode is strictly read-only and cannot continue with code fixes.')
    }
    const verifiedTarget = await verifyWorkspace(focusedCtx.targetWorkspace, { allowBotWorkspace: false })
    const workspace: FocusedWorkspaceInfo = {
      ...verifiedTarget,
      ...(focusedCtx.coordinatorWorkspaceId
        ? {
            coordinatorWorkspaceId: focusedCtx.coordinatorWorkspaceId,
            coordinatorWorkspacePath: focusedCtx.coordinatorWorkspacePath
          }
        : {})
    }
    const lockKey = normalizeHostWorkspaceId(workspace.workspaceId) || workspace.path
    if (continuingWorkspaces.has(lockKey)) {
      throw Error('A manual +1 continuation is already starting for this workspace.')
    }
    continuingWorkspaces.add(lockKey)
    try {
      const currentGlobal = configSnap?.config ?? saved!.config
      const wsCtx = buildProfileCtxFromFocusedWorkspace(workspace)
      const effective = resolveEffectiveConfigForWorkspace(currentGlobal, wsCtx ?? undefined).config

      // Check latest workspace run first to guarantee NO active review run is currently executing.
      // Only reconcile a *different* active run here; never mutate the target run's disk revision
      // before dispatch.ts validates expectedRevision under .continue.lock.
      let latest = latestWorkspaceRun(workspace, effective.reviewPolicy)
      const latestIsTarget = Boolean(
        latest &&
        ((input?.clientRequestId && latest.clientRequestId === input.clientRequestId) ||
          (input?.runId && latest.runId === input.runId))
      )
      if (latest && !latest.clientRequestId.startsWith('external-') && isRunActive(latest) && !latestIsTarget) {
        latest = reconcileRunStatus(latest.clientRequestId) ?? latest
      }
      if (latest && isRunActive(latest)) {
        throw Error('A review run is currently active for this workspace. Wait for it to finish before continuing.')
      }

      let targetRun: CrReviewLaunchResult | null = null
      const isPairedRemote = isPairedRemoteHostId(workspace.hostId)
      if (input?.clientRequestId && !input.clientRequestId.startsWith('external-')) {
        targetRun = getRunStatus(input.clientRequestId)
        const sameWs = targetRun
          ? (isPairedRemote
              ? targetRun.hostId === workspace.hostId &&
                sameRemoteWorkspacePath(targetRun.workspacePath, workspace.path, workspace.hostPlatform ?? 'unknown')
              : sameLocalWorkspacePath(targetRun.workspacePath, workspace.path))
          : false
        if (targetRun && !sameWs) {
          throw Error('WORKSPACE_CHANGED: Target review run belongs to a different workspace.')
        }
      }
      if (!targetRun) {
        targetRun = latest
          ? (latest.clientRequestId.startsWith('external-')
              ? reconcileExternalRunState(latest)
              : (getRunStatus(latest.clientRequestId) ?? latest))
          : null
      }
      if (!targetRun) {
        throw Error('No settled review run found to continue.')
      }
      if (input?.runId && targetRun.runId !== input.runId) {
        throw Error('RUN_MISMATCH: Active review run changed. Refresh and retry.')
      }

      clearSlotCursorsForRun(targetRun.runId)
      const continueCatalog = isPairedRemote && focusedCtx.remoteCatalog ? focusedCtx.remoteCatalog : cachedCatalog
      let continued: CrReviewLaunchResult
      try {
        continued = await continueFixAndReReview({
          run: targetRun,
          config: effective,
          catalog: continueCatalog,
          ownerNote: validatedNote,
          uiLocale,
          expectedRevision: input?.expectedRevision,
          signal: context?.signal,
          notify: updated => postRunChanged(updated),
          onSettled: settledRun => { void tickRunLifecycle(workspace, settledRun) }
        })
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (/RUN_REVISION_CONFLICT/i.test(msg)) {
          const freshReadOnly =
            (!targetRun.clientRequestId.startsWith('external-') ? getRunStatus(targetRun.clientRequestId) : null) ??
            latestWorkspaceRun(workspace, effective.reviewPolicy)
          if (freshReadOnly) {
            postRunChanged(freshReadOnly)
          }
        }
        throw err
      }
      clearSlotCursorsForRun(continued.runId)
      invalidateLiveProbeCache(continued.runId)
      ensureRunWatcher(workspace, continued)
      const enriched = enrichRunForPanel(continued)
      postRunChanged(enriched)
      return enriched
    } finally {
      continuingWorkspaces.delete(lockKey)
    }
  })

  orca.panels.handle('cr.continueNextRound', async (input, context) => {
    uiLocale = detectOrcaUiLocale()
    reloadSnapshot()
    // Fail-closed ownerNote validation BEFORE touching workspace locks or state.
    const validatedNote = normalizeOwnerContinueNote(input?.ownerNote)
    const { focusedCtx, configSnap } = await resolveFocusedContextForAction()
    if (focusedCtx.isBotHomeOnly) {
      throw Error('Bot Home review mode is strictly single-round read-only and cannot continue to another round.')
    }
    const verifiedTarget = await verifyWorkspace(focusedCtx.targetWorkspace, { allowBotWorkspace: false })
    const workspace: FocusedWorkspaceInfo = {
      ...verifiedTarget,
      ...(focusedCtx.coordinatorWorkspaceId
        ? {
            coordinatorWorkspaceId: focusedCtx.coordinatorWorkspaceId,
            coordinatorWorkspacePath: focusedCtx.coordinatorWorkspacePath
          }
        : {})
    }
    const lockKey = normalizeHostWorkspaceId(workspace.workspaceId) || workspace.path
    if (continuingWorkspaces.has(lockKey)) {
      throw Error('A manual continuation is already starting for this workspace.')
    }
    continuingWorkspaces.add(lockKey)
    try {
      const currentGlobal = configSnap?.config ?? saved!.config
      const wsCtx = buildProfileCtxFromFocusedWorkspace(workspace)
      const effective = resolveEffectiveConfigForWorkspace(currentGlobal, wsCtx ?? undefined).config

      // Check latest workspace run first to guarantee NO active review run is currently executing.
      // Only reconcile a *different* active run here; never mutate the target run's disk revision
      // before dispatch.ts validates expectedRevision under .continue.lock.
      let latest = latestWorkspaceRun(workspace, effective.reviewPolicy)
      const latestIsTarget = Boolean(
        latest &&
        ((input?.clientRequestId && latest.clientRequestId === input.clientRequestId) ||
          (input?.runId && latest.runId === input.runId))
      )
      if (latest && !latest.clientRequestId.startsWith('external-') && isRunActive(latest) && !latestIsTarget) {
        latest = reconcileRunStatus(latest.clientRequestId) ?? latest
      }
      if (latest && isRunActive(latest)) {
        throw Error('A review run is currently active for this workspace. Wait for it to finish before continuing.')
      }

      let targetRun: CrReviewLaunchResult | null = null
      const isPairedRemote = isPairedRemoteHostId(workspace.hostId)
      if (input?.clientRequestId && !input.clientRequestId.startsWith('external-')) {
        targetRun = getRunStatus(input.clientRequestId)
        const sameWs = targetRun
          ? (isPairedRemote
              ? targetRun.hostId === workspace.hostId &&
                sameRemoteWorkspacePath(targetRun.workspacePath, workspace.path, workspace.hostPlatform ?? 'unknown')
              : sameLocalWorkspacePath(targetRun.workspacePath, workspace.path))
          : false
        if (targetRun && !sameWs) {
          throw Error('WORKSPACE_CHANGED: Target review run belongs to a different workspace.')
        }
      }
      if (!targetRun) {
        targetRun = latest
          ? (latest.clientRequestId.startsWith('external-')
              ? reconcileExternalRunState(latest)
              : (getRunStatus(latest.clientRequestId) ?? latest))
          : null
      }
      if (!targetRun) {
        throw Error('No settled review run found to continue.')
      }
      if (input?.runId && targetRun.runId !== input.runId) {
        throw Error('RUN_MISMATCH: Active review run changed. Refresh and retry.')
      }

      clearSlotCursorsForRun(targetRun.runId)
      const continueCatalog = isPairedRemote && focusedCtx.remoteCatalog ? focusedCtx.remoteCatalog : cachedCatalog
      let continued: CrReviewLaunchResult
      try {
        continued = await continueNextRound({
          run: targetRun,
          config: effective,
          catalog: continueCatalog,
          ownerNote: validatedNote,
          uiLocale,
          expectedRevision: input?.expectedRevision,
          signal: context?.signal,
          notify: updated => postRunChanged(updated),
          onSettled: settledRun => { void tickRunLifecycle(workspace, settledRun) }
        })
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (/RUN_REVISION_CONFLICT/i.test(msg)) {
          const freshReadOnly =
            (!targetRun.clientRequestId.startsWith('external-') ? getRunStatus(targetRun.clientRequestId) : null) ??
            latestWorkspaceRun(workspace, effective.reviewPolicy)
          if (freshReadOnly) {
            postRunChanged(freshReadOnly)
          }
        }
        throw err
      }
      clearSlotCursorsForRun(continued.runId)
      invalidateLiveProbeCache(continued.runId)
      ensureRunWatcher(workspace, continued)
      const enriched = enrichRunForPanel(continued)
      postRunChanged(enriched)
      return enriched
    } finally {
      continuingWorkspaces.delete(lockKey)
    }
  })

  type VisibilityProbe = {
    resolve: (visible: boolean) => void
    cleanup: () => void
  }
  const pendingProbes = new Map<string, VisibilityProbe>()
  let probeSeq = 0
  let toggleInFlight = false

  orca.panels.handle('cr.pongVisibility', ({ nonce, visible }) => {
    const probe = pendingProbes.get(nonce)
    if (probe && visible) {
      probe.cleanup()
      probe.resolve(true)
    }
    return { ok: true as const }
  })

  function probePanelVisible(signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return Promise.resolve(false)
    const nonce = `v-${Date.now()}-${++probeSeq}`
    const timeoutMs = resolveProbeTimeoutMs()
    return new Promise<boolean>((resolve) => {
      const cleanup = (): void => {
        clearTimeout(timer)
        pendingProbes.delete(nonce)
        signal?.removeEventListener('abort', onAbort)
      }
      const onAbort = (): void => {
        cleanup()
        resolve(false)
      }
      const timer = setTimeout(() => {
        cleanup()
        resolve(false)
      }, timeoutMs)
      pendingProbes.set(nonce, { resolve, cleanup })
      signal?.addEventListener('abort', onAbort, { once: true })
      orca.panels.post('cr.pingVisibility', { nonce })
    })
  }

  let cachedPluginKey: string | undefined

  async function resolveOwnPluginKey(cli: string): Promise<string> {
    const override = process.env.REVIEWDOCK_PLUGIN_KEY?.trim()
    if (override) return override
    if (cachedPluginKey) return cachedPluginKey
    try {
      const { stdout } = await execCli(
        cli,
        ['plugin', 'list', '--environment', 'local', '--json'],
        { timeout: 3000, maxBuffer: 4 * 1024 * 1024 }
      )
      const parsed = JSON.parse(stdout) as {
        ok?: boolean
        result?: {
          plugins?: Array<{
            pluginKey?: string
            status?: string
            panels?: Array<{ id?: string }>
          }>
        }
      }
      const plugins = parsed?.ok && Array.isArray(parsed.result?.plugins) ? parsed.result.plugins : []
      const hasPanel = (p: { panels?: Array<{ id?: string }> }) =>
        Array.isArray(p.panels) && p.panels.some((panel) => panel.id === 'reviewdock')
      const match =
        plugins.find((p) => p.status === 'running' && hasPanel(p) && typeof p.pluginKey === 'string') ||
        plugins.find((p) => hasPanel(p) && typeof p.pluginKey === 'string') ||
        plugins.find((p) => typeof p.pluginKey === 'string' && p.pluginKey.endsWith('.reviewdock'))
      if (match?.pluginKey) {
        cachedPluginKey = match.pluginKey
        return cachedPluginKey
      }
    } catch {
      // Fallback to local key when plugin list cannot be queried.
    }
    return 'local.reviewdock'
  }

  orca.commands.register('reviewdock.togglePanel', async (_args, context) => {
    if (toggleInFlight) return
    toggleInFlight = true
    try {
      const visible = await probePanelVisible(context?.signal)
      if (visible && orca.host.has('commands.run')) {
        await orca.host.call('commands.run', { action: 'sidebar.right.toggle' })
        return
      }
      const cli = resolveOrcaCliBin()
      const pluginKey = await resolveOwnPluginKey(cli)
      await execCli(
        cli,
        ['plugin', 'open', pluginKey, '--panel', 'reviewdock', '--environment', 'local', '--json'],
        { timeout: 5000 }
      )
    } finally {
      toggleInFlight = false
    }
  })

  orca.commands.register('reviewdock.runReview', async (args, context) => {
    reload()
    uiLocale = detectOrcaUiLocale()
    const selection: ReviewerSelection = args && typeof args === 'object' ? args : {}
    const run = await executeReview({ clientRequestId: randomUUID(), expectedRevision: revision }, context.signal, selection)
    const sep = uiLocale === 'zh' || uiLocale === 'zh-Hant' ? '、' : ', '
    return strings().startedReview(
      run.launched.map(r => r.displayLabel || r.slotId || r.agent).join(sep),
      run.reportDir
    )
  })

  orca.commands.register('reviewdock.refreshCatalog', async () => {
    await refreshCatalog()
    const devinCount = cachedCatalog.devinVendors.reduce((acc, v) => acc + v.models.length, 0)
    return strings().refreshedCatalog(devinCount, cachedCatalog.agents.codex.length)
  })

  // L7: Scope DEVIN_MODEL injection to ReviewDock-initiated Devin reviews or workspaces with an active
  // ReviewDock Devin run by default (DEFAULT_CONFIG.devinLaunchHook === false), so ordinary non-review
  // Devin sessions are untouched unless the user explicitly enables the global devinLaunchHook toggle.
  const DEVIN_CURSOR_TTL_MS = 6 * 60 * 60 * 1000
  const getOrCreateSlotCursor = (
    store: Map<string, { assignedSlots: Set<ReviewerSlotId>; updatedAt: number }>,
    runId: string
  ): { assignedSlots: Set<ReviewerSlotId>; updatedAt: number } => {
    const now = Date.now()
    if (store.size > 64) {
      for (const [k, v] of store) {
        if (now - v.updatedAt > DEVIN_CURSOR_TTL_MS) store.delete(k)
      }
    }
    let cursor = store.get(runId)
    if (!cursor) {
      cursor = { assignedSlots: new Set<ReviewerSlotId>(), updatedAt: now }
      store.set(runId, cursor)
    } else {
      cursor.updatedAt = now
    }
    return cursor
  }
  const getOrCreateDevinCursor = (runId: string) => getOrCreateSlotCursor(devinSlotCursorByRun, runId)
  const getOrCreateCodexCursor = (runId: string) => getOrCreateSlotCursor(codexSlotCursorByRun, runId)

  const isPathContainedInDir = (candidatePath: string, dirPath: string): boolean =>
    isPathContainedInDirForPlatform(candidatePath, dirPath)

  const isStoppedReportDir = (dirPath: string): boolean => {
    try {
      if (fs.existsSync(path.join(dirPath, 'stop-requested.json'))) return true
      if (fs.existsSync(path.join(dirPath, '.stop-requested'))) return true
      const metaPath = path.join(dirPath, 'run-meta.json')
      if (fs.existsSync(metaPath)) {
        const raw = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as { stopRequestedAt?: unknown; stalledAt?: unknown }
        if (raw?.stopRequestedAt || raw?.stalledAt) return true
      }
    } catch { /* ignore unreadable metadata */ }
    return false
  }

  const escapeRegexLiteral = (raw: string): string => raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

  const extractCommandSpecMatches = (
    rawCommand: string | string[],
    rawArgs?: readonly unknown[],
    activeReportDir?: string,
    targetAgent: 'devin' | 'codex' = 'devin'
  ): { coordTokens: string[]; slotTokens: Array<{ token: string; slotId: ReviewerSlotId }> } => {
    const coordTokens: string[] = []
    const slotTokens: Array<{ token: string; slotId: ReviewerSlotId }> = []
    const seenCoord = new Set<string>()
    const seenSlot = new Set<string>()

    const addCoord = (rawToken: string) => {
      const token = rawToken.trim()
      if (!token || seenCoord.has(token)) return
      seenCoord.add(token)
      coordTokens.push(token)
    }
    const addSlot = (rawToken: string, candidateSlot: string) => {
      const token = rawToken.trim()
      const normalizedSlot = candidateSlot.toLowerCase()
      if (!token || !isValidReviewerSlotId(normalizedSlot)) return
      const key = `${normalizedSlot}\0${token}`
      if (seenSlot.has(key)) return
      seenSlot.add(key)
      slotTokens.push({ token, slotId: normalizedSlot })
    }

    const slotAgentPattern = `${targetAgent}(?:__(?:[2-9]|[1-9]\\d))?`
    const COORD_TAIL_RE = /^(?:.*[\\/])?coordinator-(?:spec|continue(?:-readonly)?-r\d+)\.md$/i
    const SLOT_TAIL_RE = new RegExp(`^(?:.*[\\\\/])?(?:review-)?spec-(?:fix-|lead-|cross-)?(${slotAgentPattern})\\.md$`, 'i')

    // Refine an absolute match that may have spanned across an earlier absolute path (e.g. "compare /a b.ts with /review reports/r1/spec-devin__2.md")
    const refineAbsoluteSpecCandidate = (rawMatch: string): string => {
      const starts: number[] = [0]
      const absStartRe = /\s(?=\/|[A-Za-z]:[\\/])/g
      let m: RegExpExecArray | null
      while ((m = absStartRe.exec(rawMatch)) !== null) {
        starts.push(m.index + 1)
      }
      if (starts.length === 1) return rawMatch
      // Prefer the rightmost candidate whose file or parent directory exists on disk; otherwise take the rightmost start.
      for (let i = starts.length - 1; i >= 0; i--) {
        const sub = rawMatch.slice(starts[i])
        try {
          if (fs.existsSync(sub) || fs.existsSync(path.dirname(sub))) return sub
        } catch { /* continue */ }
      }
      return rawMatch.slice(starts[starts.length - 1])
    }

    // Reject spurious absolute matches that merged an absolute executable path with a relative path
    // (e.g. `/usr/local/bin/devin read docs/spec-devin.md`): a spaced absolute path is only accepted when
    // the file or its parent directory actually exists on disk (or was passed as an explicit quoted/array path).
    const isPlausibleAbsoluteSpecPath = (candidate: string, allowUnverifiedSpaced = false): boolean => {
      if (!isAnyAbsolutePath(candidate)) return false
      if (!/\s/.test(candidate)) return true
      if (/\s--?[a-zA-Z]/.test(candidate) || /\[CR(?:\s|\])/i.test(candidate)) return false
      try {
        if (fs.existsSync(candidate) || fs.existsSync(path.dirname(candidate))) return true
      } catch { /* ignore */ }
      return allowUnverifiedSpaced
    }

    const stripPairedOuterQuotes = (raw: string): string => {
      let s = raw.trim()
      while (s.length >= 2) {
        const first = s[0]
        const last = s[s.length - 1]
        if ((first === '"' || first === "'" || first === '`') && last === first) {
          s = s.slice(1, -1).trim()
        } else {
          break
        }
      }
      return s
    }

    // Only accept a standalone file path argument (never a full command line containing an executable + prompt/flags).
    const classifyStandalonePathArg = (raw: string, allowUnverifiedSpaced = false) => {
      const stripped = stripPairedOuterQuotes(raw).replace(/[.,;:!?)\]}]+$/, '')
      if (!stripped || /[\r\n"'`]/.test(stripped)) return
      if (!isAnyAbsolutePath(stripped) && /\s/.test(stripped)) return
      if (/\s--?[a-zA-Z]/.test(stripped) || /\[CR(?:\s|\])/i.test(stripped)) return
      const candidate = isAnyAbsolutePath(stripped) ? refineAbsoluteSpecCandidate(stripped) : stripped
      if (!candidate) return
      if (isAnyAbsolutePath(candidate) && !isPlausibleAbsoluteSpecPath(candidate, allowUnverifiedSpaced)) return
      if (COORD_TAIL_RE.test(candidate)) {
        addCoord(candidate)
        return
      }
      const sm = candidate.match(SLOT_TAIL_RE)
      if (sm?.[1]) addSlot(candidate, sm[1])
    }

    // Boundary after `.md`: end of string, whitespace, quotes, closing brackets, or sentence punctuation (e.g. `docs/spec-devin.md.`).
    // Never matches alphanumeric suffixes such as `.mdx` or `.md5`.
    const SPEC_BOUNDARY = String.raw`(?=$|[\s"'\x60,.;:!?)\]}])`

    const scanText = (text: string) => {
      if (!text) return
      // 1. Anchored prefix scan against active reportDir and its parent bucketDir (exact match for paths with spaces)
      if (activeReportDir) {
        const anchoredDirs = new Set<string>([
          activeReportDir,
          ...(WINDOWS_DRIVE_PATH_RE.test(activeReportDir)
            ? [path.win32.resolve(activeReportDir), path.win32.dirname(path.win32.resolve(activeReportDir))]
            : [
                path.resolve(activeReportDir),
                canonicalizeExistingPath(activeReportDir),
                path.dirname(path.resolve(activeReportDir)),
                path.dirname(canonicalizeExistingPath(activeReportDir))
              ])
        ])
        for (const baseDir of anchoredDirs) {
          if (!baseDir) continue
          const escaped = escapeRegexLiteral(baseDir).replace(/\\\\|\//g, '[\\\\/]')
          const anchoredRe = new RegExp(
            `(${escaped}(?:[\\\\/][^"'\\\`\\r\\n]*?)?[\\\\/](coordinator-(?:spec|continue(?:-readonly)?-r\\d+)\\.md|(?:review-)?spec-(?:fix-|lead-|cross-|plan-)?(${slotAgentPattern})\\.md))${SPEC_BOUNDARY}`,
            'gi'
          )
          let am: RegExpExecArray | null
          while ((am = anchoredRe.exec(text)) !== null) {
            if (!am[1]) continue
            const refined = refineAbsoluteSpecCandidate(am[1])
            if (!isPlausibleAbsoluteSpecPath(refined, true)) continue
            if (am[3]) addSlot(refined, am[3])
            else addCoord(refined)
          }
        }
      }

      // 2. Quoted single-path fragments (e.g. "'/path with spaces/spec-devin__2.md'")
      const quotedRe = /(["'`])((?:\\.|(?!\1)[^\\\r\n])+)\1/g
      let qm: RegExpExecArray | null
      while ((qm = quotedRe.exec(text)) !== null) {
        if (qm[2]) classifyStandalonePathArg(qm[2], true)
      }

      // 3. General absolute paths (including spaces) ending in coordinator-spec.md, coordinator-continue(-readonly)-rN.md, or spec-<agent>*.md
      const absSpecRe = new RegExp(
        `(?:^|[\\s"'\\\`(=])((?:\\/|[A-Za-z]:[\\\\/])[^"'\\\`\\r\\n]*?[\\\\/](coordinator-(?:spec|continue(?:-readonly)?-r\\d+)\\.md|(?:review-)?spec-(?:fix-|lead-|cross-|plan-)?(${slotAgentPattern})\\.md))${SPEC_BOUNDARY}`,
        'gi'
      )
      let abm: RegExpExecArray | null
      while ((abm = absSpecRe.exec(text)) !== null) {
        if (!abm[1]) continue
        const refined = refineAbsoluteSpecCandidate(abm[1])
        if (!isPlausibleAbsoluteSpecPath(refined, false)) continue
        if (abm[3]) addSlot(refined, abm[3])
        else addCoord(refined)
      }

      // 4. Relative paths (e.g. docs/spec-devin.md.) and bare filenames (e.g. spec-devin.md)
      const coordRe = new RegExp(`([^\\s"'\\\`]*?coordinator-(?:spec|continue(?:-readonly)?-r\\d+)\\.md)${SPEC_BOUNDARY}`, 'gi')
      let cm: RegExpExecArray | null
      while ((cm = coordRe.exec(text)) !== null) {
        if (cm[1]) addCoord(cm[1])
      }
      const slotRe = new RegExp(
        `([^\\s"'\\\`]*?(?:review-)?spec-(?:fix-|lead-|cross-|plan-)?(${slotAgentPattern})\\.md)${SPEC_BOUNDARY}`,
        'gi'
      )
      let sm: RegExpExecArray | null
      while ((sm = slotRe.exec(text)) !== null) {
        if (sm[1] && sm[2]) addSlot(sm[1], sm[2])
      }
    }

    const argStrings: string[] = []
    if (Array.isArray(rawCommand)) {
      for (const item of rawCommand) {
        if (typeof item === 'string') argStrings.push(item)
      }
    }
    if (Array.isArray(rawArgs)) {
      for (const item of rawArgs) {
        if (typeof item === 'string') argStrings.push(item)
      }
    }
    for (const arg of argStrings) {
      classifyStandalonePathArg(arg, true)
      scanText(arg)
    }
    if (typeof rawCommand === 'string') {
      // R3-2: Never classify a full command string (e.g. `/usr/local/bin/devin "[CR] ... /stopped/spec-devin__2.md"`)
      // as a single path argument; rely on structured extraction in scanText (and standalone path check only when verified).
      // Also tokenize POSIX shell-quoted commands (including Orca's `'"\\"'` Windows backslash splices) so
      // escaped Windows absolute paths are reconstructed cleanly before spec extraction.
      const hasShellSplice = SHELL_QUOTE_SPLICE_RE.test(rawCommand)
      const shellTokens = hasShellSplice || /['"]/.test(rawCommand) ? tokenizeOrcaShellCommand(rawCommand) : []
      if (hasShellSplice && shellTokens.length > 0) {
        for (const tok of shellTokens) {
          classifyStandalonePathArg(tok, true)
          scanText(tok)
        }
      } else {
        classifyStandalonePathArg(rawCommand, false)
        scanText(rawCommand)
        for (const tok of shellTokens) {
          if (tok !== rawCommand) {
            classifyStandalonePathArg(tok, true)
            scanText(tok)
          }
        }
      }
    }

    // Drop truncated non-absolute suffixes that are already covered by an extracted absolute path
    const pruneTruncatedSuffixes = <T extends { token: string }>(items: T[]): T[] => {
      const absTokens = items.filter(i => isAnyAbsolutePath(i.token)).map(i => i.token)
      if (absTokens.length === 0) return items
      return items.filter(i => {
        if (isAnyAbsolutePath(i.token)) return true
        const lowerTok = i.token.toLowerCase()
        return !absTokens.some(abs => {
          const lowerAbs = abs.toLowerCase()
          return lowerAbs.endsWith(lowerTok) && abs.length > i.token.length
        })
      })
    }

    const prunedCoords = pruneTruncatedSuffixes(coordTokens.map(token => ({ token }))).map(x => x.token)
    const prunedSlots = pruneTruncatedSuffixes(slotTokens)
    return { coordTokens: prunedCoords, slotTokens: prunedSlots }
  }

  orca.hooks.on('agent.launch.before', (event, next) => {
    if (event.agent === 'codex') {
      if (typeof event.command !== 'string' || !event.command.trim()) return
      const activeCodexRun = getActiveCodexLaunchSlots(event.workspaceId, cachedCatalog)
      // Strictly fail-closed: never modify Codex launches outside an active ReviewDock run.
      if (!activeCodexRun) return
      let wsPath: string | undefined = event.workspaceId
        ? (workspaceCtxById.get(event.workspaceId)?.path ??
            workspaceCtxById.get(normalizeHostWorkspaceId(event.workspaceId))?.path)
        : undefined
      if (!wsPath && activeCodexRun.workspacePath) {
        const validActivePath = validateProjectReviewPath(activeCodexRun.workspacePath, [], { allowBotWorkspace: true })
        if (validActivePath.ok) wsPath = validActivePath.resolved
      }
      const rawArgs = (event as { args?: readonly unknown[] }).args
      const { coordTokens, slotTokens } = extractCommandSpecMatches(
        event.command,
        rawArgs,
        activeCodexRun.reportDir,
        'codex'
      )
      const tokenBelongsToActiveDir = (token: string, reportDir: string): boolean => {
        if (isAnyAbsolutePath(token)) {
          return isPathContainedInDir(token, reportDir)
        }
        if (!token.includes('/') && !token.includes('\\')) {
          return fs.existsSync(path.join(reportDir, token))
        }
        if (wsPath) {
          return isPathContainedInDir(path.resolve(wsPath, token), reportDir)
        }
        return false
      }
      const isActiveCoordinatorCmd = coordTokens.some(t => tokenBelongsToActiveDir(t, activeCodexRun.reportDir))
      const activeMatchedSlot = slotTokens.find(s => tokenBelongsToActiveDir(s.token, activeCodexRun.reportDir))?.slotId
      const hasExplicitSpecRef = coordTokens.length > 0 || slotTokens.length > 0
      const hasForeignExplicitSpecRef = hasExplicitSpecRef && !isActiveCoordinatorCmd && !activeMatchedSlot
      // R2-1: Never bind a foreign or stopped spec path to an active ReviewDock run.
      if (hasForeignExplicitSpecRef) return

      let resolvedServiceTier: string | undefined
      if (activeMatchedSlot) {
        const matched = activeCodexRun.slots.find(s => s.slotId === activeMatchedSlot)
        if (!matched) return
        getOrCreateCodexCursor(activeCodexRun.runId).assignedSlots.add(activeMatchedSlot)
        resolvedServiceTier = matched.serviceTier
      } else if (isActiveCoordinatorCmd || activeCodexRun.coordinatorStarting) {
        // M5: Strategy 2 coordinator startup must not consume sub-reviewer slot cursors.
        resolvedServiceTier = activeCodexRun.coordinatorServiceTier
      } else if (activeCodexRun.slots.length > 0) {
        const { model: cmdModel, effort: cmdEffort } = extractCodexModelAndEffort(event.command, rawArgs)
        let candidates = activeCodexRun.slots
        if (cmdModel) {
          candidates = candidates.filter(s => !s.model || s.model.toLowerCase() === cmdModel.toLowerCase())
          // Fail closed when an explicit --model/-m matches none of the active ReviewDock Codex slots.
          if (candidates.length === 0) return
        }
        if (cmdEffort) {
          const effortMatched = candidates.filter(s => !s.effort || s.effort.toLowerCase() === cmdEffort.toLowerCase())
          if (effortMatched.length === 0) return
          candidates = effortMatched
        }
        const distinctTiers = new Set(candidates.map(s => s.serviceTier ?? ''))
        if (distinctTiers.size >= 2) {
          const cursor = getOrCreateCodexCursor(activeCodexRun.runId)
          let picked = candidates.find(s => !cursor.assignedSlots.has(s.slotId))
          if (!picked) {
            cursor.assignedSlots.clear()
            picked = candidates[0]
          }
          cursor.assignedSlots.add(picked.slotId)
          resolvedServiceTier = picked.serviceTier
        } else {
          resolvedServiceTier = candidates[0]?.serviceTier
        }
      }

      if (!resolvedServiceTier || !SAFE_SERVICE_TIER_RE.test(resolvedServiceTier)) return
      const rewritten = injectCodexServiceTierIntoCommand(event.command, resolvedServiceTier)
      if (!rewritten || rewritten === event.command) return
      return next({
        ...event,
        command: rewritten
      })
    }

    if (event.agent !== 'devin') return
    let cachedConfig: CrConfig
    try { cachedConfig = reload() } catch { return }
    let wsCtx: WorkspaceProfileContext | undefined = event.workspaceId
      ? (workspaceCtxById.get(event.workspaceId) ??
          workspaceCtxById.get(normalizeHostWorkspaceId(event.workspaceId)) ?? { workspaceId: event.workspaceId })
      : undefined
    const activeDevinRun = getActiveDevinLaunchSlots(event.workspaceId)
    if (activeDevinRun?.workspacePath && (!wsCtx || !wsCtx.path)) {
      const validActivePath = validateProjectReviewPath(activeDevinRun.workspacePath, [], { allowBotWorkspace: true })
      if (validActivePath.ok) {
        const isBotPath = isConcreteBotWorkspacePath(validActivePath.resolved)
        wsCtx = {
          ...(wsCtx ?? {}),
          ...(event.workspaceId ? { workspaceId: event.workspaceId } : {}),
          path: validActivePath.resolved,
          ...(isBotPath ? { skipRepoInheritance: true } : {})
        }
      }
    }
    const rawArgs = (event as { args?: readonly unknown[] }).args
    const rawCommandText = Array.isArray(event.command)
      ? event.command.filter((x): x is string => typeof x === 'string').join(' ')
      : (typeof event.command === 'string' ? event.command : '')
    const { coordTokens, slotTokens } = extractCommandSpecMatches(
      event.command as string | string[],
      rawArgs,
      activeDevinRun?.reportDir
    )

    const tokenBelongsToActiveDir = (token: string, reportDir: string): boolean => {
      if (isAnyAbsolutePath(token)) {
        return isPathContainedInDir(token, reportDir)
      }
      if (!token.includes('/') && !token.includes('\\')) {
        return fs.existsSync(path.join(reportDir, token))
      }
      if (wsCtx?.path) {
        return isPathContainedInDir(path.resolve(wsCtx.path, token), reportDir)
      }
      return false
    }

    const isActiveCoordinatorCmd = Boolean(
      activeDevinRun && coordTokens.some(t => tokenBelongsToActiveDir(t, activeDevinRun.reportDir))
    )
    const activeMatchedSlot = activeDevinRun
      ? slotTokens.find(s => tokenBelongsToActiveDir(s.token, activeDevinRun.reportDir))?.slotId
      : undefined

    // Compatibility guard for direct `[CR]` prompts carrying an absolute spec path without an active workspace pointer:
    // reject relative project paths (e.g. `docs/spec-devin.md`) and reject any spec residing inside a stopped run directory.
    const hasCrPrefix = /\[CR(?:\s+(?:Fix|R\d+))?[^\]]*\]/i.test(rawCommandText)
    let legacyMatchedSlot: ReviewerSlotId | undefined
    let isExplicitLegacyCrCmd = false
    const isBareFilename = (token: string): boolean => !token.includes('/') && !token.includes('\\')
    if (!activeDevinRun && hasCrPrefix) {
      for (const s of slotTokens) {
        if ((isAnyAbsolutePath(s.token) && !isStoppedReportDir(path.dirname(s.token))) || isBareFilename(s.token)) {
          legacyMatchedSlot = s.slotId
          isExplicitLegacyCrCmd = true
          break
        }
      }
      if (!isExplicitLegacyCrCmd) {
        for (const t of coordTokens) {
          if ((isAnyAbsolutePath(t) && !isStoppedReportDir(path.dirname(t))) || isBareFilename(t)) {
            isExplicitLegacyCrCmd = true
            break
          }
        }
      }
    }

    // R2-1: If the command explicitly references a spec-devin*.md / coordinator-spec.md outside the active run
    // (e.g. a stopped prior run directory or ordinary docs/spec-devin.md), NEVER bind it to the active run or
    // advance the active run's sequential slot cursor.
    const hasExplicitSpecRef = coordTokens.length > 0 || slotTokens.length > 0
    const hasForeignExplicitSpecRef =
      hasExplicitSpecRef &&
      !isActiveCoordinatorCmd &&
      !activeMatchedSlot &&
      !isExplicitLegacyCrCmd

    const isReviewDockLaunch =
      !hasForeignExplicitSpecRef &&
      (Boolean(activeMatchedSlot) ||
        isActiveCoordinatorCmd ||
        isExplicitLegacyCrCmd ||
        Boolean(activeDevinRun) ||
        hasActiveReviewForAgent(event.workspaceId, 'devin'))
    if (!cachedConfig.devinLaunchHook && !isReviewDockLaunch) return
    // Do not override if the command already explicitly passes --model.
    const parsedCmdTokens = typeof event.command === 'string' && /['"]/.test(event.command)
      ? tokenizeOrcaShellCommand(event.command)
      : []
    const hasExplicitModelFlag =
      /(?:^|\s)--model(?:=|\s)/.test(rawCommandText) ||
      parsedCmdTokens.some(t => t === '--model' || t.startsWith('--model=')) ||
      (Array.isArray(rawArgs) &&
        rawArgs.some(a => typeof a === 'string' && (a === '--model' || a.startsWith('--model='))))
    if (hasExplicitModelFlag) {
      if (activeMatchedSlot && activeDevinRun && !isActiveCoordinatorCmd) {
        getOrCreateDevinCursor(activeDevinRun.runId).assignedSlots.add(activeMatchedSlot)
      }
      return
    }
    // M05: Lazily resolve canonical git common-dir repoKey for a never-focused sibling worktree
    // when agent.launch.before actually fires, keeping workspace.list enumeration free of sync git calls.
    if (wsCtx?.path && isConcreteBotWorkspacePath(wsCtx.path)) {
      wsCtx = { ...wsCtx, skipRepoInheritance: true }
    } else if (wsCtx?.path && !wsCtx.skipRepoInheritance && (!wsCtx.repoKey || !wsCtx.repoKey.startsWith('git:'))) {
      const gitRepoKey = resolveGitCommonDirRepoKey(wsCtx.path)
      if (gitRepoKey) {
        wsCtx = { ...wsCtx, repoKey: gitRepoKey }
        if (event.workspaceId) {
          workspaceCtxById.set(event.workspaceId, wsCtx)
          const normId = normalizeHostWorkspaceId(event.workspaceId)
          if (normId) workspaceCtxById.set(normId, wsCtx)
        }
      }
    }
    const effectiveConfig = resolveConfigWithCatalog(
      resolveEffectiveConfigForWorkspace(cachedConfig, wsCtx).config,
      cachedCatalog
    ).config
    const resolveEntryModel = (entry: { slotId: ReviewerSlotId; model?: string; useClientDefault?: boolean }): string => {
      if (entry.useClientDefault) return ''
      return (entry.model ?? getSlotChoice(effectiveConfig, entry.slotId)?.model ?? '').trim()
    }
    let model = ''
    if (hasForeignExplicitSpecRef) {
      // Only reachable when global devinLaunchHook is enabled; use workspace default without touching active review cursor.
      model = effectiveConfig.agents.devin.model?.trim() ?? ''
    } else if (activeMatchedSlot && activeDevinRun) {
      const activeMatch = activeDevinRun.slots.find(s => s.slotId === activeMatchedSlot)
      model = activeMatch
        ? resolveEntryModel(activeMatch)
        : (getSlotChoice(effectiveConfig, activeMatchedSlot)?.model ?? '').trim()
      getOrCreateDevinCursor(activeDevinRun.runId).assignedSlots.add(activeMatchedSlot)
    } else if (activeDevinRun && (isActiveCoordinatorCmd || activeDevinRun.coordinatorStarting)) {
      // M5: Strategy 2 coordinator session launch MUST NOT consume sub-reviewer slot cursors.
      if (activeDevinRun.coordinatorUseClientDefault) {
        model = ''
      } else {
        const coordFallbackSlot = activeDevinRun.coordinatorSlotId ?? 'devin'
        model = (activeDevinRun.coordinatorModel ?? getSlotChoice(effectiveConfig, coordFallbackSlot)?.model ?? '').trim()
      }
    } else if (activeDevinRun && activeDevinRun.slots.length > 0) {
      const distinctTargets = new Set(
        activeDevinRun.slots.map(s => {
          const resolvedModel = resolveEntryModel(s)
          return resolvedModel && resolvedModel !== 'default' ? resolvedModel : '__default__'
        })
      )
      if (distinctTargets.size >= 2) {
        const cursor = getOrCreateDevinCursor(activeDevinRun.runId)
        let picked = activeDevinRun.slots.find(s => !cursor.assignedSlots.has(s.slotId))
        if (!picked) {
          cursor.assignedSlots.clear()
          picked = activeDevinRun.slots[0]
        }
        cursor.assignedSlots.add(picked.slotId)
        model = resolveEntryModel(picked)
      } else {
        model = resolveEntryModel(activeDevinRun.slots[0])
      }
    } else if (legacyMatchedSlot) {
      model = (getSlotChoice(effectiveConfig, legacyMatchedSlot)?.model ?? '').trim()
    } else {
      model = effectiveConfig.agents.devin.model?.trim() ?? ''
    }
    if (!model || model === 'default') return
    return next({
      ...event,
      env: {
        ...event.env,
        DEVIN_MODEL: model
      }
    })
  })
}
