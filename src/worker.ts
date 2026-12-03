import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { OrcaWorkerApi } from 'orca/worker'
import { detectOrcaUiLocale, discoverCatalog } from './catalog'
import {
  buildStandardChoice,
  DEFAULT_REVIEW_SCOPE,
  formatStatusSummary,
  getConfigPath,
  inferSpeedFromModelId,
  isAgentId,
  isFastSpeedValue,
  isReviewScopeMode,
  isStandardAgentId,
  normalizeAgentLayout,
  normalizeReviewers,
  normalizeReviewPolicy,
  readConfigFile,
  writeConfig
} from './config'
import { normalizeWorkspaceRelativePath } from './findings'
import { releaseAllProcessLocks } from './lock'
import type { AgentId, CrCatalog, CrConfig, CrFocusRunSessionResult, CrReviewLaunchResult, CrStateSnapshot, ReviewerSelection, ReviewScopeMode, SupportedUiLocale } from './protocol'
import { clearWorkspaceRun, execCli, finalizeRunLifecycle, type FocusedWorkspaceInfo, getRunStatus, hasActiveReviewForAgent, isRunActive, latestWorkspaceRun, markManagedAncestorStopped, needsPostReviewFinalization, previewWorkspaceScopeAsync, probeRunLiveStates, readRunReportDocument, reapplyFixerPatch, reconcileExternalRunState, reconcileRunStatus, resolveGitScopeAsync, reuseRunRequest, revertFixerPatch, launchCapabilities, resolveOrcaCliBin, runMultiAgentReview, sameLocalWorkspacePath, selectWorkspace, stopActiveReview, validateProjectReviewPath, verifyWorkspace, workspacePointerRun } from './review-runner'

const activeWorkerDisposers = new Set<() => void>()

// L1: Short-TTL cache + in-flight deduplication for probeRunLiveStates so overlapping
// panel (3s) and watcher (4s) polls do not duplicate Orca CLI spawns.
const DEFAULT_LIVE_PROBE_CACHE_TTL_MS = 2200

function resolveLiveProbeCacheTtlMs(): number {
  const raw = process.env.CR_MODEL_SWITCHER_LIVE_PROBE_TTL_MS?.trim()
  if (raw) {
    const parsed = Number.parseInt(raw, 10)
    if (Number.isFinite(parsed) && parsed >= 0) return parsed
  }
  return DEFAULT_LIVE_PROBE_CACHE_TTL_MS
}

// L4: Strict runtime input validators for panel config-mutating RPC handlers.
function assertAgentId(value: unknown, label = 'agent'): AgentId {
  if (!isAgentId(value)) throw Error(`Invalid ${label}: expected a supported AgentId`)
  return value
}

function assertStandardAgentId(value: unknown): Exclude<AgentId, 'devin'> {
  if (!isStandardAgentId(value)) throw Error('Invalid agent: expected a supported non-Devin AgentId')
  return value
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

export function deactivate(): void {
  for (const dispose of activeWorkerDisposers) {
    try { dispose() } catch { /* ignore */ }
  }
  activeWorkerDisposers.clear()
  // Release any exclusive file locks held by this worker process (M5).
  try { releaseAllProcessLocks() } catch { /* ignore */ }
}
const PRESET_CYCLE: readonly ('fast' | 'balanced' | 'deep')[] = ['fast', 'balanced', 'deep']
const DEFAULT_PROBE_TIMEOUT_MS = 140

type WorkerStrings = {
  statusErrorText: string
  statusErrorTooltip: string
  presetLabels: Record<'fast' | 'balanced' | 'deep', string>
  startedReview: (agents: string, dir: string) => string
  switchedPreset: (label: string) => string
  refreshedCatalog: (devinCount: number, codexCount: number) => string
}

const WORKER_I18N: Record<SupportedUiLocale, WorkerStrings> = {
  en: {
    statusErrorText: 'ReviewDock error',
    statusErrorTooltip: 'Open ReviewDock panel for details',
    presetLabels: { fast: 'Fast', balanced: 'Balanced', deep: 'Deep' },
    startedReview: (a, dir) => `Started ${a}. Report directory: ${dir}`,
    switchedPreset: (label) => `ReviewDock switched to "${label}"`,
    refreshedCatalog: (d, c) => `Refreshed model catalogs (${d} Devin families, ${c} Codex models)`
  },
  zh: {
    statusErrorText: 'ReviewDock 读取失败',
    statusErrorTooltip: '打开面板查看原因',
    presetLabels: { fast: '快速 CR', balanced: '均衡 CR', deep: '深度 CR' },
    startedReview: (a, dir) => `已启动 ${a}。报告目录：${dir}`,
    switchedPreset: (label) => `ReviewDock 已切换为「${label}」`,
    refreshedCatalog: (d, c) => `已刷新模型目录（Devin ${d} 个模型系列，Codex ${c} 个模型）`
  },
  'zh-Hant': {
    statusErrorText: 'ReviewDock 讀取失敗',
    statusErrorTooltip: '開啟面板查看原因',
    presetLabels: { fast: '快速 CR', balanced: '均衡 CR', deep: '深度 CR' },
    startedReview: (a, dir) => `已啟動 ${a}。報告目錄：${dir}`,
    switchedPreset: (label) => `ReviewDock 已切換為「${label}」`,
    refreshedCatalog: (d, c) => `已重新整理模型目錄（Devin ${d} 個模型系列，Codex ${c} 個模型）`
  },
  ja: {
    statusErrorText: 'ReviewDock エラー',
    statusErrorTooltip: 'パネルを開いて詳細を確認してください',
    presetLabels: { fast: '高速', balanced: 'バランス', deep: '詳細' },
    startedReview: (a, dir) => `${a} を起動しました。レポート出力先: ${dir}`,
    switchedPreset: (label) => `ReviewDock を「${label}」に切り替えました`,
    refreshedCatalog: (d, c) => `モデル一覧を更新しました（Devin ${d} シリーズ、Codex ${c} モデル）`
  },
  ko: {
    statusErrorText: 'ReviewDock 오류',
    statusErrorTooltip: '패널을 열어 세부 정보를 확인하세요',
    presetLabels: { fast: '빠름', balanced: '균형', deep: '정밀' },
    startedReview: (a, dir) => `${a} 시작됨. 리포트 경로: ${dir}`,
    switchedPreset: (label) => `ReviewDock 프리셋을 "${label}"(으)로 전환했습니다`,
    refreshedCatalog: (d, c) => `모델 목록 새로고침 완료 (Devin ${d}개 제품군, Codex ${c}개 모델)`
  },
  es: {
    statusErrorText: 'Error de ReviewDock',
    statusErrorTooltip: 'Abre el panel de ReviewDock para ver detalles',
    presetLabels: { fast: 'Rápido', balanced: 'Equilibrado', deep: 'Profundo' },
    startedReview: (a, dir) => `Iniciado: ${a}. Directorio de informes: ${dir}`,
    switchedPreset: (label) => `ReviewDock cambió a "${label}"`,
    refreshedCatalog: (d, c) => `Catálogos actualizados (${d} familias Devin, ${c} modelos Codex)`
  },
  fr: {
    statusErrorText: 'Erreur ReviewDock',
    statusErrorTooltip: 'Ouvrez le panneau ReviewDock pour plus de détails',
    presetLabels: { fast: 'Rapide', balanced: 'Équilibré', deep: 'Approfondi' },
    startedReview: (a, dir) => `Lancé : ${a}. Dossier des rapports : ${dir}`,
    switchedPreset: (label) => `ReviewDock basculé sur « ${label} »`,
    refreshedCatalog: (d, c) => `Catalogues actualisés (${d} familles Devin, ${c} modèles Codex)`
  },
  pt: {
    statusErrorText: 'Erro no ReviewDock',
    statusErrorTooltip: 'Abra o painel ReviewDock para ver detalhes',
    presetLabels: { fast: 'Rápido', balanced: 'Equilibrado', deep: 'Profundo' },
    startedReview: (a, dir) => `Iniciado: ${a}. Diretório de relatórios: ${dir}`,
    switchedPreset: (label) => `ReviewDock alternado para "${label}"`,
    refreshedCatalog: (d, c) => `Catálogos atualizados (${d} famílias Devin, ${c} modelos Codex)`
  },
  ru: {
    statusErrorText: 'Ошибка ReviewDock',
    statusErrorTooltip: 'Откройте панель ReviewDock для подробностей',
    presetLabels: { fast: 'Быстро', balanced: 'Баланс', deep: 'Глубоко' },
    startedReview: (a, dir) => `Запущено: ${a}. Каталог отчётов: ${dir}`,
    switchedPreset: (label) => `ReviewDock переключён на «${label}»`,
    refreshedCatalog: (d, c) => `Каталоги обновлены (Devin: ${d}, Codex: ${c})`
  },
  tr: {
    statusErrorText: 'ReviewDock hatası',
    statusErrorTooltip: 'Ayrıntılar için ReviewDock panelini açın',
    presetLabels: { fast: 'Hızlı', balanced: 'Dengeli', deep: 'Derin' },
    startedReview: (a, dir) => `Başlatıldı: ${a}. Rapor dizini: ${dir}`,
    switchedPreset: (label) => `ReviewDock "${label}" ön ayarına geçirildi`,
    refreshedCatalog: (d, c) => `Model katalogları yenilendi (${d} Devin ailesi, ${c} Codex modeli)`
  },
  de: {
    statusErrorText: 'ReviewDock-Fehler',
    statusErrorTooltip: 'ReviewDock-Panel für Details öffnen',
    presetLabels: { fast: 'Schnell', balanced: 'Ausgewogen', deep: 'Gründlich' },
    startedReview: (a, dir) => `Gestartet: ${a}. Berichtsverzeichnis: ${dir}`,
    switchedPreset: (label) => `ReviewDock auf „${label}“ umgestellt`,
    refreshedCatalog: (d, c) => `Modellkataloge aktualisiert (${d} Devin-Serien, ${c} Codex-Modelle)`
  }
}

const DEFAULT_PRESET_LABELS: Record<'fast' | 'balanced' | 'deep', readonly string[]> = {
  fast: ['Fast', '快速 CR'],
  balanced: ['Balanced', '均衡 CR'],
  deep: ['Deep', '深度 CR']
}

function localizedPresetLabel(id: 'fast' | 'balanced' | 'deep', rawLabel: string, locale: SupportedUiLocale): string {
  if (DEFAULT_PRESET_LABELS[id].includes(rawLabel)) {
    return (WORKER_I18N[locale] ?? WORKER_I18N.en).presetLabels[id]
  }
  return rawLabel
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
export type RunFocusTerminalCandidate = { terminalId: string; role: RunFocusRole; agent?: AgentId }
export type RunFocusSessionCandidate = { handle: string; role: RunFocusRole; agent?: AgentId }
export type RunFocusTargets = {
  terminals: RunFocusTerminalCandidate[]
  sessions: RunFocusSessionCandidate[]
  fallbackTarget?: { role: RunFocusRole; agent?: AgentId }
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
  let fallbackTarget: { role: RunFocusRole; agent?: AgentId } | undefined

  const pushHandle = (raw: unknown, role: RunFocusRole, agent?: AgentId) => {
    if (isTerminalHandle(raw)) {
      const id = raw.trim()
      if (!seenTerms.has(id)) {
        seenTerms.add(id)
        terminals.push({ terminalId: id, role, ...(agent ? { agent } : {}) })
      }
    } else {
      const handle = normalizeSessionHandle(raw)
      if (handle && !seenSessions.has(handle)) {
        seenSessions.add(handle)
        sessions.push({ handle, role, ...(agent ? { agent } : {}) })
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
      pushHandle(item.launchRef, 'reviewer', item.agent)
      if (!fallbackTarget) fallbackTarget = { role: 'reviewer', agent: item.agent }
    }
  }
  for (const item of launched) {
    if (isIncompleteReviewer(item) && (item.status === 'accepted' || item.status === 'pending' || item.status === 'unknown')) {
      pushHandle(item.launchRef, 'reviewer', item.agent)
      if (!fallbackTarget) fallbackTarget = { role: 'reviewer', agent: item.agent }
    }
  }

  // 3. Active fixer in fixHandoff (queue fixing -> fixHandoff.launchRef -> queue queued)
  const handoff = run.fixHandoff
  if (handoff) {
    const queue = Array.isArray(handoff.queue) ? handoff.queue : []
    for (const step of queue) {
      if (step.phase === 'fixing' && !step.sessionClosedAt) {
        pushHandle(step.launchRef, 'fixer', step.agent)
        if (!fallbackTarget) fallbackTarget = { role: 'fixer', agent: step.agent }
      }
    }
    if ((handoff.phase === 'fixing' || handoff.phase === 'fixApplied') && handoff.launchRef) {
      pushHandle(handoff.launchRef, 'fixer', handoff.fixer)
      if (!fallbackTarget) fallbackTarget = { role: 'fixer', agent: handoff.fixer }
    }
    for (const step of queue) {
      if (step.phase === 'queued' && !step.sessionClosedAt) {
        pushHandle(step.launchRef, 'fixer', step.agent)
        if (!fallbackTarget) fallbackTarget = { role: 'fixer', agent: step.agent }
      }
    }
  }

  // 4. Fallback: any remaining open reviewer/fixer/coordinator handle (e.g. just completed)
  for (const item of launched) {
    if (!item.sessionClosedAt) {
      pushHandle(item.launchRef, 'reviewer', item.agent)
      if (!fallbackTarget) fallbackTarget = { role: 'reviewer', agent: item.agent }
    }
  }
  if (handoff?.queue) {
    for (const step of handoff.queue) {
      if (!step.sessionClosedAt) pushHandle(step.launchRef, 'fixer', step.agent)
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

export default function activate(orca: OrcaWorkerApi): void {
  let saved: ReturnType<typeof readConfigFile> | undefined
  let revision = Date.now() * 1000
  let cachedCatalog: CrCatalog = discoverCatalog()
  let uiLocale: SupportedUiLocale = detectOrcaUiLocale()
  const pluginVersion = readPluginVersion()
  const strings = () => WORKER_I18N[uiLocale] ?? WORKER_I18N.en
  const reload = (requireSame = false) => {
    const file = readConfigFile()
    if (requireSame && saved && saved.etag !== file.etag) throw Error('Config was modified elsewhere. Refresh and retry.')
    if (!saved || saved.etag !== file.etag) revision = Math.max(revision + 1, file.config.revision)
    saved = file
    return file.config
  }
  const forEdit = (expectedRevision?: number) => {
    const current = reload(true)
    if (expectedRevision !== undefined && revision !== expectedRevision) throw Error('Config revision changed. Refresh and retry.')
    return current
  }
  const snapshot = (): CrStateSnapshot => ({
    config: saved!.config, revision, uiLocale, launchCapabilities, catalog: cachedCatalog, configPath: getConfigPath(), pluginVersion
  })

  const syncStatusBar = async (): Promise<void> => {
    const dict = strings()
    const { text, tooltip } = saved
      ? formatStatusSummary(saved.config, uiLocale)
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

  const persistAndBroadcast = async (next: CrConfig): Promise<CrStateSnapshot> => {
    saved = writeConfig(next, saved!.etag)
    revision = Math.max(revision + 1, saved.config.revision)
    const snap = snapshot()
    orca.panels.post('cr.stateChanged', snap)
    await syncStatusBar()
    return snap
  }

  try { reload() } catch { /* Detailed error will be surfaced when the panel reads state. */ }
  void syncStatusBar()

  orca.panels.handle('cr.getState', async () => {
    reload()
    const nextLocale = detectOrcaUiLocale()
    if (nextLocale !== uiLocale) {
      uiLocale = nextLocale
      revision++
    }
    void syncStatusBar()
    return snapshot()
  })

  orca.panels.handle('cr.refreshCatalog', async () => {
    reload()
    cachedCatalog = discoverCatalog()
    uiLocale = detectOrcaUiLocale()
    revision++
    const snap = snapshot()
    orca.panels.post('cr.stateChanged', snap)
    await syncStatusBar()
    return snap
  })

  orca.panels.handle('cr.setDefaultAgent', async (input) => {
    const agent = assertAgentId(input?.agent)
    const current = forEdit(input?.expectedRevision)
    return persistAndBroadcast({
      ...current,
      defaultAgent: agent,
      reviewers: [agent]
    })
  })

  orca.panels.handle('cr.setReviewers', async (input) => {
    if (!Array.isArray(input?.reviewers)) throw Error('Invalid reviewers: expected an array of AgentId')
    const validated = input.reviewers.map(id => assertAgentId(id, 'reviewer'))
    const current = forEdit(input?.expectedRevision)
    const next = normalizeReviewers(validated, current.agentOrder, current.defaultAgent)
    return persistAndBroadcast({
      ...current,
      reviewers: next.reviewers,
      defaultAgent: next.defaultAgent
    })
  })

  orca.panels.handle('cr.toggleReviewer', async (input) => {
    const agent = assertAgentId(input?.agent)
    const current = forEdit(input?.expectedRevision)
    const existing = current.reviewers
    const candidate: AgentId[] = existing.includes(agent)
      ? existing.filter((id) => id !== agent)
      : [...existing, agent]
    const next = normalizeReviewers(candidate, current.agentOrder, current.defaultAgent)
    return persistAndBroadcast({
      ...current,
      reviewers: next.reviewers,
      defaultAgent: next.defaultAgent
    })
  })

  orca.panels.handle('cr.applyPreset', async (input) => {
    const preset = assertNonEmptyString(input?.preset, 'preset')
    const current = forEdit(input?.expectedRevision)
    if (!Object.hasOwn(current.presets, preset)) throw Error('Preset does not exist')
    const entry = current.presets[preset as keyof CrConfig['presets']]
    return persistAndBroadcast({
      ...current,
      activePreset: preset as 'fast' | 'balanced' | 'deep',
      agents: {
        ...current.agents,
        codex: { ...entry.agents.codex },
        devin: { ...entry.agents.devin },
        claude: { ...entry.agents.claude },
        antigravity: { ...entry.agents.antigravity },
        pi: { ...entry.agents.pi },
        'mimo-code': { ...entry.agents['mimo-code'] },
        cursor: { ...entry.agents.cursor },
        opencode: { ...entry.agents.opencode }
      }
    })
  })

  orca.panels.handle('cr.setAgentModel', async (input) => {
    const agent = assertStandardAgentId(input?.agent)
    const model = assertNonEmptyString(input?.model, 'model')
    const effort = assertOptionalString(input?.effort, 'effort')
    const speed = assertOptionalString(input?.speed, 'speed')
    const fast = assertOptionalBoolean(input?.fast, 'fast')
    const serviceTier = assertOptionalString(input?.serviceTier, 'serviceTier')
    const current = forEdit(input?.expectedRevision)
    const nextChoice = buildStandardChoice({ model, effort, speed, fast, serviceTier })
    return persistAndBroadcast({
      ...current,
      activePreset: 'custom',
      agents: {
        ...current.agents,
        [agent]: nextChoice
      }
    })
  })

  orca.panels.handle('cr.setDevinModel', async (input) => {
    const vendor = assertNonEmptyString(input?.vendor, 'vendor')
    const family = assertNonEmptyString(input?.family, 'family')
    const model = assertNonEmptyString(input?.model, 'model')
    const speed = assertOptionalString(input?.speed, 'speed')
    const fast = assertOptionalBoolean(input?.fast, 'fast')
    const current = forEdit(input?.expectedRevision)
    const rawSpeed = speed?.trim().toLowerCase()
    const resolvedSpeed =
      rawSpeed && rawSpeed !== 'standard' && rawSpeed !== 'default'
        ? rawSpeed
        : inferSpeedFromModelId(model)
    const resolvedFast = typeof fast === 'boolean' ? fast : isFastSpeedValue(resolvedSpeed)
    return persistAndBroadcast({
      ...current,
      activePreset: 'custom',
      agents: {
        ...current.agents,
        devin: {
          vendor,
          family,
          model,
          ...(resolvedSpeed ? { speed: resolvedSpeed } : {}),
          fast: resolvedFast
        }
      }
    })
  })

  orca.panels.handle('cr.setDevinLaunchHook', async (input) => {
    if (typeof input?.enabled !== 'boolean') throw Error('Invalid enabled flag: expected a boolean')
    const current = forEdit(input?.expectedRevision)
    return persistAndBroadcast({
      ...current,
      devinLaunchHook: input.enabled
    })
  })

  orca.panels.handle('cr.setAgentLayout', async (input) => {
    const agent = assertAgentId(input?.agent)
    const group = input?.group
    if (group !== 'primary' && group !== 'secondary') throw Error('Invalid agent move')
    const before = input?.before
    if (before !== null && !isAgentId(before)) throw Error('Invalid target position')
    const current = reload(true)
    if (revision !== input?.expectedRevision) throw Error('Agent layout changed. Refresh and retry.')
    if (!current.agentOrder.includes(agent)) throw Error('Invalid agent move')
    const primary = current.primaryAgents.filter(id => id !== agent)
    const secondary = current.agentOrder.filter(id => id !== agent && !current.primaryAgents.includes(id))
    const target = group === 'primary' ? primary : secondary
    const at = before === null ? target.length : target.indexOf(before)
    if (at < 0) throw Error('Target position changed')
    target.splice(at, 0, agent)
    const layout = normalizeAgentLayout(primary, [...primary, ...secondary])
    const nextRev = normalizeReviewers(current.reviewers, layout.agentOrder, current.defaultAgent)
    return persistAndBroadcast({
      ...current,
      primaryAgents: layout.primaryAgents,
      agentOrder: layout.agentOrder,
      reviewers: nextRev.reviewers,
      defaultAgent: nextRev.defaultAgent
    })
  })

  async function focusedWorkspace() {
    const ctx = await orca.host.call('workspace.readContext')
    if (!ctx) throw Error('Focus a target project workspace first')
    return selectWorkspace(ctx, await orca.host.call('workspace.list'))
  }
  const currentMaxRounds = () => saved?.config.reviewPolicy.maxRounds ?? 3
  type WatcherMode = 'active' | 'stalled'
  const runWatchers = new Map<string, { timer: ReturnType<typeof setInterval>; mode: WatcherMode }>()
  // L1: Short-TTL cache + in-flight deduplication for probeRunLiveStates.
  const liveProbeCache = new Map<string, { key: string; expiresAt: number; value: CrReviewLaunchResult }>()
  const liveProbeInFlight = new Map<string, Promise<CrReviewLaunchResult | null>>()
  activeWorkerDisposers.add(() => {
    for (const entry of runWatchers.values()) clearInterval(entry.timer)
    runWatchers.clear()
    liveProbeCache.clear()
    liveProbeInFlight.clear()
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
    const promise = probeRunLiveStates(run)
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
  }

  const EXTERNAL_WATCH_MAX_AGE_MS = 2 * 60 * 60 * 1000
  const DEFAULT_ACTIVE_WATCH_INTERVAL_MS = 4_000
  const DEFAULT_STALLED_WATCH_INTERVAL_MS = 30_000
  const DEFAULT_STALLED_WATCH_MAX_DURATION_MS = 6 * 60 * 60 * 1000

  function singleRunNeedsWatching(run: CrReviewLaunchResult | null): boolean {
    if (!run) return false
    if (run.clientRequestId.startsWith('external-')) {
      const recent = !run.startedAt || Date.now() - run.startedAt <= EXTERNAL_WATCH_MAX_AGE_MS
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

  async function tickRunLifecycle(workspace: FocusedWorkspaceInfo, run: CrReviewLaunchResult | null): Promise<CrReviewLaunchResult | null> {
    let current: CrReviewLaunchResult | null = run
    try {
      const pointerRun = workspacePointerRun(workspace)
      if (pointerRun && (!current || pointerRun.reportDir !== current.reportDir)) {
        const reconciledPtr = reconcileRunStatus(pointerRun.clientRequestId) ?? pointerRun
        if (needsPostReviewFinalization(reconciledPtr)) {
          await finalizeRunLifecycle({
            run: reconciledPtr,
            uiLocale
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
        notify: updated => orca.panels.post('cr.runChanged', updated)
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
    const existing = runWatchers.get(workspace.workspaceId)
    if (existing && existing.mode === mode) return
    if (existing) stopRunWatcher(workspace.workspaceId)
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
          const latest = latestWorkspaceRun(workspace, currentMaxRounds())
          if (workspaceWatchMode(workspace, latest) === 'none') {
            stopRunWatcher(workspace.workspaceId)
            return
          }
          let advanced = await tickRunLifecycle(workspace, latest)
          // R2-M2 + L-4: Keep liveState & idleCheckedAt fresh even when the ReviewDock panel is hidden.
          if (
            mode === 'active' &&
            advanced &&
            (advanced.fixHandoff?.phase === 'fixing' ||
              advanced.launched.some(x => x.status === 'accepted' && x.stage !== 'reportReady'))
          ) {
            const probed = await probeRunLiveStatesCached(advanced)
            if (probed) {
              if (probed.revision !== advanced.revision) {
                orca.panels.post('cr.runChanged', probed)
              }
              advanced = probed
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
    const latest = latestWorkspaceRun(workspace, currentMaxRounds())
    const advanced = await tickRunLifecycle(workspace, latest)
    return probeRunLiveStatesCached(advanced)
  })
  orca.panels.handle('cr.clearLatestRun', async () => {
    const workspace = await focusedWorkspace()
    stopRunWatcher(workspace.workspaceId)
    invalidateLiveProbeCache()
    return { cleared: clearWorkspaceRun(workspace) }
  })

  orca.panels.handle('cr.getScopePreview', async (input) => {
    const workspace = await focusedWorkspace()
    const valid = validateProjectReviewPath(workspace.path)
    if (!valid.ok || workspace.hostId !== 'local') {
      throw Error('Project validation failed: ' + (valid.ok ? 'unsupported host' : valid.reason))
    }
    const current = reload()
    const requestedScope: ReviewScopeMode = isReviewScopeMode(input?.scope)
      ? input!.scope
      : (current.reviewPolicy.reviewScope ?? DEFAULT_REVIEW_SCOPE)
    return previewWorkspaceScopeAsync(valid.resolved, requestedScope, workspace.workspaceId)
  })

  async function executeReview(input: { clientRequestId: string; expectedRevision: number; focus?: string; resetRound?: boolean; scope?: ReviewScopeMode; expectedScopeToken?: string }, signal?: AbortSignal, commandSelection?: ReviewerSelection): Promise<CrReviewLaunchResult> {
    const previous = input.clientRequestId.startsWith('external-') ? null : getRunStatus(input.clientRequestId)
    if (previous) return (await probeRunLiveStatesCached(previous)) ?? previous
    const workspace = await verifyWorkspace(await focusedWorkspace())
    const current = reload(true)
    if (input.expectedRevision !== revision) throw Error('Config revision changed. Refresh before starting.')
    uiLocale = detectOrcaUiLocale()
    const requestedScope: ReviewScopeMode = isReviewScopeMode(input.scope)
      ? input.scope
      : (current.reviewPolicy.reviewScope ?? DEFAULT_REVIEW_SCOPE)
    const resolvedScope = await resolveGitScopeAsync(workspace.path, requestedScope, workspace.workspaceId)
    if (input.expectedScopeToken !== undefined && input.expectedScopeToken !== resolvedScope.preview.scopeToken) {
      throw Error('REVIEW_SCOPE_CHANGED')
    }
    if (!input.resetRound && !commandSelection?.reviewers && !commandSelection?.authorizedSubstitutes) {
      let last = latestWorkspaceRun(workspace, current.reviewPolicy.maxRounds)
      if (last && !last.clientRequestId.startsWith('external-') && isRunActive(last)) {
        last = reconcileRunStatus(last.clientRequestId) ?? last
      }
      // 命令入口未传 expectedScopeToken 时仍需核对实时解析出的 scopeToken，避免新提交产生后误复用旧范围活跃运行。
      const equivalent = last && !last.stopRequestedAt && !last.clientRequestId.startsWith('external-') &&
        last.selectionSource === 'configured' && last.focus === (input.focus?.trim() || '') &&
        (last.reviewScope ?? DEFAULT_REVIEW_SCOPE) === requestedScope &&
        (!last.scopeToken || last.scopeToken === resolvedScope.preview.scopeToken) &&
        last.maxRounds === current.reviewPolicy.maxRounds &&
        last.allowPassAtMaxRoundsWithoutMediumOrHigh === current.reviewPolicy.allowPassAtMaxRoundsWithoutMediumOrHigh &&
        Boolean(last.allowDirectFixAndReReview) === current.reviewPolicy.allowDirectFixAndReReview &&
        (last.autoCloseCompletedSessions ?? true) === current.reviewPolicy.autoCloseCompletedSessions &&
        JSON.stringify(last.expected) === JSON.stringify(current.reviewers) &&
        last.launched.every(item => JSON.stringify(item.requested) === JSON.stringify(current.agents[item.agent]))
      if (last && equivalent && isRunActive(last)) {
        const reused = reuseRunRequest(input.clientRequestId, last)
        ensureRunWatcher(workspace, reused)
        return (await probeRunLiveStatesCached(reused)) ?? reused
      }
    }
    const launched = runMultiAgentReview({ config: current, workspace, catalog: cachedCatalog, clientRequestId: input.clientRequestId,
      uiLocale, focus: input.focus, scope: requestedScope, resolvedScope, resetRound: input.resetRound, signal, selection: commandSelection,
      notify: run => orca.panels.post('cr.runChanged', run),
      onSettled: settledRun => { void tickRunLifecycle(workspace, settledRun) } })
    ensureRunWatcher(workspace, launched)
    return launched
  }
  orca.panels.handle('cr.runReview', (input, context) => executeReview(input, context.signal))
  orca.panels.handle('cr.getRunStatus', async ({ clientRequestId }) => {
    const direct = clientRequestId.startsWith('external-') ? null : reconcileRunStatus(clientRequestId)
    if (direct) {
      const finalized = (await finalizeRunLifecycle({
        run: direct,
        uiLocale,
        notify: updated => orca.panels.post('cr.runChanged', updated)
      })) ?? direct
      return probeRunLiveStatesCached(finalized)
    }
    try {
      const workspace = await focusedWorkspace()
      const latest = latestWorkspaceRun(workspace, currentMaxRounds())
      if (latest && latest.clientRequestId === clientRequestId) {
        const advanced = await tickRunLifecycle(workspace, latest)
        return probeRunLiveStatesCached(advanced)
      }
    } catch {
      // No focused workspace available
    }
    return null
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
          const workspace = selectWorkspace(currentCtx, list)
          run = latestWorkspaceRun(workspace, currentMaxRounds())
        }
      } catch {
        run = null
      }
    }
    if (!run) {
      return { ok: false, focused: false, surface: 'none', reason: 'noActiveRun' }
    }

    const round = Number.isSafeInteger(run.round) && run.round >= 1 ? run.round : 1
    const maxRounds = Number.isSafeInteger(run.maxRounds) && run.maxRounds >= 1 ? run.maxRounds : currentMaxRounds()
    const totalCount = Array.isArray(run.launched) ? run.launched.length : 0
    const completedCount = (Array.isArray(run.launched) ? run.launched : []).filter(
      item => item.stage === 'reportReady' || item.status === 'failed' || item.status === 'cancelled'
    ).length
    const hasReport = Boolean(run.summaryDocPath || (Array.isArray(run.launched) && run.launched.some(item => item.stage === 'reportReady')))

    // 1. Resolve the true host workspaceId via workspace.list before checking sameWorkspace or calling workspace.open.
    let workspaceSwitched = false
    const listedWorkspaces = await readWorkspaceList()
    const hostWorkspaceId = resolveHostWorkspaceId(run, listedWorkspaces?.workspaces)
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

    const tryFocusTerminal = async (
      terminalId: string,
      role: RunFocusRole,
      agent?: AgentId,
      knownTitle?: string
    ): Promise<CrFocusRunSessionResult | null> => {
      if (!orca.host.has('terminal.focus')) return null
      try {
        const res = await orca.host.call('terminal.focus', { terminalId })
        if (!res?.focused) return null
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
          round,
          maxRounds,
          completedCount,
          totalCount,
          hasReport
        }
      } catch {
        return null
      }
    }

    const targets = collectRunFocusTargets(run)

    // 2. Prioritize focusing an active terminal handle (coordinator -> active reviewer -> active fixer).
    for (const cand of targets.terminals) {
      const focused = await tryFocusTerminal(cand.terminalId, cand.role, cand.agent)
      if (focused) return focused
    }

    // 3. Native Chat compatibility (orca_session_id:... / structured-agent-session-...): inspect live session metadata for clear feedback.
    const chatCand = targets.sessions[0]
    let sessionTitle: string | undefined
    if (chatCand) {
      const info = await inspectAgentSession(chatCand.handle)
      sessionTitle = info.title
      if (info.terminalId) {
        const focused = await tryFocusTerminal(info.terminalId, chatCand.role, chatCand.agent, sessionTitle)
        if (focused) return focused
      }
      if (!sessionTitle) {
        const listInfo = await inspectAgentSessionFromList(chatCand.handle, hostWorkspaceId ?? run.workspaceId)
        if (listInfo.title) sessionTitle = listInfo.title
        if (listInfo.terminalId) {
          const focused = await tryFocusTerminal(listInfo.terminalId, chatCand.role, chatCand.agent, sessionTitle)
          if (focused) return focused
        }
      }
    }

    const targetRole = chatCand?.role ?? targets.fallbackTarget?.role
    const targetAgent = chatCand?.agent ?? targets.fallbackTarget?.agent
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
      round,
      maxRounds,
      completedCount,
      totalCount,
      hasReport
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
      const latest = latestWorkspaceRun(workspace, currentMaxRounds())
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
      notify: updated => orca.panels.post('cr.runChanged', updated)
    })) ?? result.run
    if (workspace && workspaceNeedsWatching(workspace, finalized)) {
      ensureRunWatcher(workspace, finalized)
    } else {
      stopRunWatcher(finalized.workspaceId)
    }
    invalidateLiveProbeCache(finalized.runId)
    const hydrated = (await probeRunLiveStatesCached(finalized, true)) ?? finalized
    orca.panels.post('cr.runChanged', hydrated)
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
    assertOptionalBoolean(policy.allowDirectFixAndReReview, 'allowDirectFixAndReReview')
    assertOptionalBoolean(policy.autoCloseCompletedSessions, 'autoCloseCompletedSessions')
    if (policy.reviewScope !== undefined && !isReviewScopeMode(policy.reviewScope)) {
      throw Error('Invalid reviewScope')
    }
    const current = forEdit(policy.expectedRevision)
    const reviewPolicy = normalizeReviewPolicy({ ...current.reviewPolicy, ...policy })
    return persistAndBroadcast({
      ...current,
      reviewPolicy
    })
  })

  orca.panels.handle('cr.setReviewScope', async (input) => {
    const candidate = input?.reviewScope ?? input?.scope
    if (!isReviewScopeMode(candidate)) throw Error('Invalid review scope')
    const current = forEdit(input?.expectedRevision)
    const reviewPolicy = normalizeReviewPolicy({ ...current.reviewPolicy, reviewScope: candidate })
    return persistAndBroadcast({
      ...current,
      reviewPolicy
    })
  })

  orca.panels.handle('cr.openFindingFile', async ({ file, line }) => {
    const workspace = await focusedWorkspace()
    const rel = normalizeWorkspaceRelativePath(file, workspace.path)
    if (!rel) return { opened: false, error: 'Invalid workspace file path' }
    let realWs: string
    let realTarget: string
    try {
      realWs = fs.realpathSync(workspace.path)
      realTarget = fs.realpathSync(path.join(realWs, rel))
      const checkRel = path.relative(realWs, realTarget)
      if (!checkRel || checkRel.startsWith('..') || path.isAbsolute(checkRel) || !fs.lstatSync(realTarget).isFile()) {
        return { opened: false, error: 'File does not exist inside the focused workspace' }
      }
    } catch {
      return { opened: false, error: 'File not found in focused workspace' }
    }

    const validLine = typeof line === 'number' && Number.isSafeInteger(line) && line >= 1 ? line : undefined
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
        await orca.host.call('editor.open', { workspaceId: workspace.workspaceId, path: rel })
        return { opened: true, path: rel }
      }
    } catch (err) {
      return { opened: false, error: String((err as Error)?.message || err) }
    }
    return { opened: false, error: 'Editor open is unavailable in this environment' }
  })

  orca.panels.handle('cr.readReport', async ({ kind, clientRequestId, agent, targetRunId, targetReportDir }) => {
    let run: CrReviewLaunchResult | null = null
    if (clientRequestId && !clientRequestId.startsWith('external-')) {
      run = getRunStatus(clientRequestId)
    }
    if (!run) {
      try {
        run = latestWorkspaceRun(await focusedWorkspace(), currentMaxRounds())
      } catch {
        run = null
      }
    }
    if (!run) return { ok: false, error: 'No review report found for the focused workspace' }
    return readRunReportDocument(run, { kind, agent, targetRunId, targetReportDir })
  })

  async function resolvePatchFallbackRun(clientRequestId: string): Promise<CrReviewLaunchResult | null> {
    if (!clientRequestId.startsWith('external-')) return null
    try {
      return latestWorkspaceRun(await focusedWorkspace(), currentMaxRounds())
    } catch {
      return null
    }
  }

  orca.panels.handle('cr.revertFixPatch', async ({ clientRequestId, agent, targetRunId, targetReportDir }) => {
    uiLocale = detectOrcaUiLocale()
    const fallbackRun = await resolvePatchFallbackRun(clientRequestId)
    const res = revertFixerPatch({ clientRequestId, agent, targetRunId, targetReportDir, fallbackRun, uiLocale })
    orca.panels.post('cr.runChanged', res.run)
    return res
  })

  orca.panels.handle('cr.reapplyFixPatch', async ({ clientRequestId, agent, targetRunId, targetReportDir }) => {
    uiLocale = detectOrcaUiLocale()
    const fallbackRun = await resolvePatchFallbackRun(clientRequestId)
    const res = reapplyFixerPatch({ clientRequestId, agent, targetRunId, targetReportDir, fallbackRun, uiLocale })
    orca.panels.post('cr.runChanged', res.run)
    return res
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
      run.launched.map(r => r.agent).join(sep),
      run.reportDir
    )
  })

  orca.commands.register('reviewdock.cyclePreset', async () => {
    const current = reload()
    uiLocale = detectOrcaUiLocale()
    const idx = PRESET_CYCLE.indexOf(current.activePreset as 'fast' | 'balanced' | 'deep')
    const nextPreset = PRESET_CYCLE[(idx + 1) % PRESET_CYCLE.length]
    const entry = current.presets[nextPreset]
    await persistAndBroadcast({
      ...current,
      activePreset: nextPreset,
      agents: {
        ...current.agents,
        codex: { ...entry.agents.codex },
        devin: { ...entry.agents.devin },
        claude: { ...entry.agents.claude },
        antigravity: { ...entry.agents.antigravity },
        pi: { ...entry.agents.pi },
        'mimo-code': { ...entry.agents['mimo-code'] },
        cursor: { ...entry.agents.cursor },
        opencode: { ...entry.agents.opencode }
      }
    })
    return strings().switchedPreset(localizedPresetLabel(nextPreset, entry.label, uiLocale))
  })

  orca.commands.register('reviewdock.refreshCatalog', async () => {
    cachedCatalog = discoverCatalog()
    uiLocale = detectOrcaUiLocale()
    revision++
    const snap = snapshot()
    orca.panels.post('cr.stateChanged', snap)
    await syncStatusBar()
    const devinCount = cachedCatalog.devinVendors.reduce((acc, v) => acc + v.models.length, 0)
    return strings().refreshedCatalog(devinCount, cachedCatalog.agents.codex.length)
  })

  // L7: Scope DEVIN_MODEL injection to ReviewDock-initiated Devin reviews or workspaces with an active
  // ReviewDock Devin run by default (DEFAULT_CONFIG.devinLaunchHook === false), so ordinary non-review
  // Devin sessions are untouched unless the user explicitly enables the global devinLaunchHook toggle.
  orca.hooks.on('agent.launch.before', (event, next) => {
    if (event.agent !== 'devin') return
    let cachedConfig: CrConfig
    try { cachedConfig = reload() } catch { return }
    const isReviewDockLaunch =
      /\[CR(?:\s+(?:Fix|R\d+))?[^\]]*\].*(?:spec-(?:fix-)?devin|coordinator-spec)\.md/i.test(event.command) ||
      hasActiveReviewForAgent(event.workspaceId, 'devin')
    if (!cachedConfig.devinLaunchHook && !isReviewDockLaunch) return
    const model = cachedConfig.agents.devin.model?.trim()
    if (!model || model === 'default') return
    // Do not override if the command already explicitly passes --model.
    if (/(?:^|\s)--model(?:=|\s)/.test(event.command)) return
    return next({
      ...event,
      env: {
        ...event.env,
        DEVIN_MODEL: model
      }
    })
  })
}
