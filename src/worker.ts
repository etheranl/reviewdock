import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import type { OrcaWorkerApi } from 'orca/worker'
import { detectOrcaUiLocale, discoverCatalog } from './catalog'
import {
  buildStandardChoice,
  formatStatusSummary,
  getConfigPath,
  inferSpeedFromModelId,
  isFastSpeedValue,
  normalizeAgentLayout,
  normalizeReviewers,
  normalizeReviewPolicy,
  readConfigFile,
  writeConfig
} from './config'
import type { AgentId, CrCatalog, CrConfig, CrReviewLaunchResult, CrStateSnapshot, ReviewerSelection, SupportedUiLocale } from './protocol'
import { getRunStatus, latestWorkspaceRun, reuseRunRequest, launchCapabilities, resolveOrcaCliBin, runMultiAgentReview, selectWorkspace, verifyWorkspace } from './review-runner'

const execFileAsync = promisify(execFile)
const PRESET_CYCLE: readonly ('fast' | 'balanced' | 'deep')[] = ['fast', 'balanced', 'deep']
const DEFAULT_PROBE_TIMEOUT_MS = 140

function resolveProbeTimeoutMs(): number {
  const raw = process.env.CR_MODEL_SWITCHER_PROBE_TIMEOUT_MS?.trim()
  if (!raw) return DEFAULT_PROBE_TIMEOUT_MS
  const parsed = Number.parseInt(raw, 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_PROBE_TIMEOUT_MS
}

export default function activate(orca: OrcaWorkerApi): void {
  let saved: ReturnType<typeof readConfigFile> | undefined
  let revision = Date.now() * 1000
  let cachedCatalog: CrCatalog = discoverCatalog()
  let uiLocale: SupportedUiLocale = detectOrcaUiLocale()
  const reload = (requireSame = false) => {
    const file = readConfigFile()
    if (requireSame && saved && saved.etag !== file.etag) throw Error('配置已在其他入口变更。请刷新后重试。')
    if (!saved || saved.etag !== file.etag) revision = Math.max(revision + 1, file.config.revision)
    saved = file
    return file.config
  }
  const forEdit = (expectedRevision?: number) => {
    const current = reload(true)
    if (expectedRevision !== undefined && revision !== expectedRevision) throw Error('配置版本已变更。请刷新后重试。')
    return current
  }
  const snapshot = (): CrStateSnapshot => ({
    config: saved!.config, revision, uiLocale, launchCapabilities, catalog: cachedCatalog, configPath: getConfigPath()
  })

  const syncStatusBar = async (): Promise<void> => {
    const isZh = uiLocale === 'zh' || uiLocale === 'zh-Hant'
    const { text, tooltip } = saved
      ? formatStatusSummary(saved.config, uiLocale)
      : {
          text: isZh ? 'ReviewDock 读取失败' : 'ReviewDock error',
          tooltip: isZh ? '打开面板查看原因' : 'Open ReviewDock panel for details'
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

  try { reload() } catch { /* 面板读取时返回具体错误。 */ }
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

  orca.panels.handle('cr.setDefaultAgent', async ({ expectedRevision, agent }) => {
    const current = forEdit(expectedRevision)
    return persistAndBroadcast({
      ...current,
      defaultAgent: agent,
      reviewers: [agent]
    })
  })

  orca.panels.handle('cr.setReviewers', async ({ expectedRevision, reviewers }) => {
    const current = forEdit(expectedRevision)
    const next = normalizeReviewers(reviewers, current.agentOrder, current.defaultAgent)
    return persistAndBroadcast({
      ...current,
      reviewers: next.reviewers,
      defaultAgent: next.defaultAgent
    })
  })

  orca.panels.handle('cr.toggleReviewer', async ({ expectedRevision, agent }) => {
    const current = forEdit(expectedRevision)
    const existing = current.reviewers.length > 0 ? current.reviewers : [current.defaultAgent]
    let candidate: AgentId[]
    if (existing.includes(agent)) {
      if (existing.length <= 1) {
        return snapshot()
      }
      candidate = existing.filter((id) => id !== agent)
    } else {
      candidate = [...existing, agent]
    }
    const next = normalizeReviewers(candidate, current.agentOrder, current.defaultAgent)
    return persistAndBroadcast({
      ...current,
      reviewers: next.reviewers,
      defaultAgent: next.defaultAgent
    })
  })

  orca.panels.handle('cr.applyPreset', async ({ expectedRevision, preset }) => {
    const current = forEdit(expectedRevision)
    if (!Object.hasOwn(current.presets, preset)) throw Error("预设不存在")
    const entry = current.presets[preset]
    return persistAndBroadcast({
      ...current,
      activePreset: preset,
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

  orca.panels.handle('cr.setAgentModel', async ({ expectedRevision, agent, model, effort, speed, fast, serviceTier }) => {
    const current = forEdit(expectedRevision)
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

  orca.panels.handle('cr.setDevinModel', async ({ expectedRevision, vendor, family, model, speed, fast }) => {
    const current = forEdit(expectedRevision)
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

  orca.panels.handle('cr.setDevinLaunchHook', async ({ expectedRevision, enabled }) => {
    const current = forEdit(expectedRevision)
    return persistAndBroadcast({
      ...current,
      devinLaunchHook: enabled
    })
  })

  orca.panels.handle('cr.setAgentLayout', async ({ agent, group, before, expectedRevision }) => {
    const current = reload(true)
    if (revision !== expectedRevision) throw Error('布局已变更。请刷新后重试。')
    if (!current.agentOrder.includes(agent) || !['primary', 'secondary'].includes(group)) throw Error('无效移动')
    const primary = current.primaryAgents.filter(id => id !== agent)
    const secondary = current.agentOrder.filter(id => id !== agent && !current.primaryAgents.includes(id))
    const target = group === 'primary' ? primary : secondary
    const at = before === null ? target.length : target.indexOf(before)
    if (at < 0) throw Error('目标位置已变更')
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
    if (!ctx) throw Error('请先聚焦目标项目工作区')
    return selectWorkspace(ctx, await orca.host.call('workspace.list'))
  }
  orca.panels.handle('cr.getLatestRun', async () => latestWorkspaceRun(await focusedWorkspace()))

  async function executeReview(input: { clientRequestId: string; expectedRevision: number; focus?: string }, signal?: AbortSignal, commandSelection?: ReviewerSelection): Promise<CrReviewLaunchResult> {
    const previous = getRunStatus(input.clientRequestId)
    if (previous) return previous
    const workspace = await verifyWorkspace(await focusedWorkspace())
    const current = reload(true)
    if (input.expectedRevision !== revision) throw Error('配置版本已变更。请刷新后启动。')
    if (!commandSelection?.reviewers && !commandSelection?.authorizedSubstitutes) {
      const last = latestWorkspaceRun(workspace)
      const equivalent = last && last.selectionSource === 'configured' && last.focus === (input.focus?.trim() || '') &&
        last.maxRounds === current.reviewPolicy.maxRounds && last.allowPassAtMaxRoundsWithoutMediumOrHigh === current.reviewPolicy.allowPassAtMaxRoundsWithoutMediumOrHigh &&
        JSON.stringify(last.expected) === JSON.stringify(current.reviewers) &&
        last.launched.every(item => JSON.stringify(item.requested) === JSON.stringify(current.agents[item.agent]))
      if (equivalent && last.launched.some(r => r.stage === 'sessionRequired' || r.status === 'pending' || r.status === 'unknown' ||
          r.status === 'accepted' && r.stage !== 'reportReady')) return reuseRunRequest(input.clientRequestId, last)
    }
    return runMultiAgentReview({ config: current, workspace, catalog: cachedCatalog, clientRequestId: input.clientRequestId,
      focus: input.focus, signal, selection: commandSelection, notify: run => orca.panels.post('cr.runChanged', run) })
  }
  orca.panels.handle('cr.runReview', (input, context) => executeReview(input, context.signal))
  orca.panels.handle('cr.getRunStatus', ({ clientRequestId }) => getRunStatus(clientRequestId))

  orca.panels.handle('cr.setReviewPolicy', async (policy) => {
    const current = forEdit(policy.expectedRevision)
    const reviewPolicy = normalizeReviewPolicy({ ...current.reviewPolicy, ...policy })
    return persistAndBroadcast({
      ...current,
      reviewPolicy
    })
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
      const { stdout } = await execFileAsync(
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
      await execFileAsync(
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
    const selection: ReviewerSelection = args && typeof args === 'object' ? args : {}
    const run = await executeReview({ clientRequestId: randomUUID(), expectedRevision: revision }, context.signal, selection)
    return '已启动 ' + run.launched.map(r => r.agent).join('、') + '。报告目录：' + run.reportDir +
      (run.launched.some(r => r.agent === 'codex') ? '。请点面板「复制 /cr」到项目聊天补跑 Codex。' : '')
  })

  orca.commands.register('reviewdock.cyclePreset', async () => {
    const current = reload()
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
    return `ReviewDock 已切换为「${entry.label}」`
  })

  orca.commands.register('reviewdock.refreshCatalog', async () => {
    cachedCatalog = discoverCatalog()
    revision++
    const snap = snapshot()
    orca.panels.post('cr.stateChanged', snap)
    const devinCount = cachedCatalog.devinVendors.reduce((acc, v) => acc + v.models.length, 0)
    return `已刷新模型目录（Devin ${devinCount} 个模型系列，Codex ${cachedCatalog.agents.codex.length} 个模型）`
  })

  orca.hooks.on('agent.launch.before', (event, next) => {
    if (event.agent !== 'devin') return
    let cachedConfig: CrConfig
    try { cachedConfig = reload() } catch { return }
    if (!cachedConfig.devinLaunchHook) return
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
