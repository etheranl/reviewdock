import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { createDefaultConfig, writeConfig } from './config'
import type { CrCatalog, CrConfig, CrReviewLaunchResult } from './protocol'
import {
  continueFixAndReReview,
  continueNextRound,
  evaluateGate,
  getActiveCodexLaunchSlots,
  getActiveDevinLaunchSlots,
  getRunStatus,
  hasActiveReviewForAgent,
  isRunActive,
  planRetryCarryForward,
  reconcileRunStatus,
  resolveActiveRunStartedAt,
  resolveNextRound,
  runMultiAgentReview,
  type FocusedWorkspaceInfo
} from './review-runner'
import main from './worker'

function makeTestCatalog(): CrCatalog {
  return {
    devinVendors: [
      {
        vendor: 'Anthropic',
        models: [
          {
            family: 'Claude Sonnet',
            efforts: [
              { id: 'claude-sonnet-4-5-high', label: 'High' },
              { id: 'claude-sonnet-4-5-max', label: 'Max' }
            ]
          }
        ]
      }
    ],
    agents: {
      codex: [
        {
          id: 'gpt-5.4',
          label: 'GPT-5.4',
          efforts: ['medium', 'high', 'xhigh'],
          speeds: [{ value: 'fast', label: 'Fast', kind: 'serviceTier', serviceTier: 'priority' }]
        }
      ],
      claude: [{ id: 'claude-opus-4-6', label: 'Claude Opus 4.6', efforts: ['medium', 'high'] }],
      antigravity: [{ id: 'gemini-3-pro', label: 'Gemini 3 Pro', efforts: ['high'] }],
      pi: [{ id: 'gpt-5.4', label: 'GPT-5.4', efforts: ['high'] }],
      'mimo-code': [],
      cursor: [{ id: 'composer-1', label: 'Composer 1', efforts: [] }],
      opencode: [{ id: 'opencode-default', label: 'OpenCode', efforts: [] }]
    },
    sources: {
      codex: 'orca-cache',
      claude: 'orca-cache',
      antigravity: 'orca-cache',
      pi: 'orca-cache',
      'mimo-code': 'builtin',
      cursor: 'orca-cache',
      opencode: 'orca-cache'
    },
    devinSource: 'devin-cache',
    updatedAt: new Date().toISOString()
  }
}

function initGitRepo(dir: string): void {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'app.ts'), 'export const v = 1\n')
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' })
  fs.writeFileSync(path.join(dir, 'app.ts'), 'export const v = 2\n')
}

function isolated(fn: (dir: string) => Promise<void> | void) {
  return async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-cont-watchdog-'))
    const envKeys = [
      'CR_MODEL_SWITCHER_CONFIG_PATH',
      'CR_MODEL_SWITCHER_REPORTS_DIR',
      'CR_MODEL_SWITCHER_SKIP_DISCOVERY',
      'CR_MODEL_SWITCHER_SKIP_DEVIN_CLI',
      'CR_MODEL_SWITCHER_CACHE_HOME',
      'CR_MODEL_SWITCHER_RUN_MAX_AGE_MS',
      'CR_MODEL_SWITCHER_IDLE_STALL_MS',
      'CR_MODEL_SWITCHER_DISPATCH_TIMEOUT_MS'
    ] as const
    const prev = Object.fromEntries(envKeys.map(k => [k, process.env[k]]))
    process.env.CR_MODEL_SWITCHER_CONFIG_PATH = path.join(dir, 'cr-models.json')
    process.env.CR_MODEL_SWITCHER_REPORTS_DIR = path.join(dir, 'cr-reports')
    process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY = '1'
    process.env.CR_MODEL_SWITCHER_SKIP_DEVIN_CLI = '1'
    process.env.CR_MODEL_SWITCHER_CACHE_HOME = path.join(dir, 'cache')
    try {
      await fn(dir)
    } finally {
      for (const k of envKeys) {
        if (prev[k] === undefined) delete process.env[k]
        else process.env[k] = prev[k]
      }
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
}

function mkWorkspace(dir: string, id = 'ws-cont-wd'): FocusedWorkspaceInfo {
  return {
    workspaceId: id,
    hostId: 'local',
    kind: 'worktree',
    path: dir,
    displayName: path.basename(dir),
    project: path.basename(dir),
    branch: 'main'
  }
}

function makeMockExec(wsId: string) {
  return async (_bin: string, args: string[]) => {
    const cmd = args.slice(0, 2).join(' ')
    if (cmd === 'terminal list') {
      return { stdout: JSON.stringify({ ok: true, result: { terminals: [] } }), stderr: '' }
    }
    if (cmd === 'agent list') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            agents: [
              { kind: 'chat', agent: 'claude', state: 'done', orcaSessionId: 'coord-chat-1', title: 'Main work' }
            ]
          }
        }),
        stderr: ''
      }
    }
    if (cmd === 'worktree ps') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            worktrees: [
              {
                worktreeId: wsId,
                agents: [
                  { orcaSessionId: 'coord-chat-1', parentPaneKey: null, conversationName: 'Main work', activity: { listed: true } }
                ]
              }
            ]
          }
        }),
        stderr: ''
      }
    }
    if (cmd === 'agent send') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: { status: 'accepted', receipt: { requestId: 'req-send-1', orcaSessionId: 'coord-chat-1', delivery: 'admitted_submitted' } }
        }),
        stderr: ''
      }
    }
    return {
      stdout: JSON.stringify({
        ok: true,
        result: { status: 'accepted', receipt: { orcaSessionId: 'launched-coord-1', delivery: 'handed_to_agent' } }
      }),
      stderr: ''
    }
  }
}

function writeBlockedReport(reportPath: string, round: number, title = 'Null pointer dereference'): void {
  fs.mkdirSync(path.dirname(reportPath), { recursive: true })
  fs.writeFileSync(
    reportPath,
    [
      `<!-- reviewdock-summary {"round":${round},"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->`,
      '```reviewdock-findings',
      JSON.stringify([{ severity: 'high', file: 'app.ts', line: 1, title, detail: 'Guard against undefined input.' }]),
      '```',
      '',
      'Blocking issue found.'
    ].join('\n')
  )
}

function writePassReport(reportPath: string, round: number): void {
  fs.mkdirSync(path.dirname(reportPath), { recursive: true })
  fs.writeFileSync(
    reportPath,
    `<!-- reviewdock-summary {"round":${round},"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nAll clear.\n`
  )
}

function ageRunOnDisk(reportDir: string, startedAtMs: number, extra?: Partial<CrReviewLaunchResult>): void {
  const metaPath = path.join(reportDir, 'run-meta.json')
  const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as CrReviewLaunchResult
  meta.startedAt = startedAtMs
  meta.completedAt = startedAtMs + 60_000
  meta.sessionsClosedAt = startedAtMs + 61_000
  meta.sessionsClosedCount = 2
  meta.directFixPatchCheckedAt = startedAtMs + 59_000
  for (const item of meta.launched) {
    item.startedAt = startedAtMs
    if (item.completedAt) item.completedAt = startedAtMs + 50_000
  }
  if (extra) Object.assign(meta, extra)
  fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2))
}

// ── 1. cr.continueFixAndReReview on >24h-old settled run: NO instant watchdog halt, real max-age STILL halts ──
test('Watchdog + cr.continueFixAndReReview: >24h-old settled run does NOT instantly stall, clears stale fields, completes normally, and still halts if continued round itself exceeds max lifetime', () => isolated(async (dir) => {
  const repo = path.join(dir, 'repo-fix')
  initGitRepo(repo)
  const ws = mkWorkspace(repo, 'ws-fix-overnight')
  const catalog = makeTestCatalog()
  const cfg: CrConfig = createDefaultConfig()
  cfg.reviewers = ['codex', 'claude']
  cfg.reviewPolicy.maxRounds = 2
  cfg.reviewPolicy.autoFixAndReReview = true
  cfg.reviewPolicy.fixWithReviewer = false
  writeConfig(cfg)

  const mockExec = makeMockExec(ws.workspaceId)
  const oldStartedAt = Date.now() - 25 * 60 * 60 * 1000 // 25 hours ago (>24h, >> 2h max active lifetime)

  const initial = await new Promise<CrReviewLaunchResult>(resolve =>
    runMultiAgentReview({
      workspace: ws,
      config: cfg,
      catalog,
      clientRequestId: `req_fix_old_${randomUUID().slice(0, 8)}`,
      dispatchMode: 'orchestrated',
      now: new Date(oldStartedAt),
      execute: mockExec,
      onSettled: resolve
    })
  )

  // Settle initial run as Round 2 / 2 BLOCKED (matching production incident: 25h-old run)
  for (const item of initial.launched) {
    writeBlockedReport(item.reportPath, 2)
  }
  const metaPre = JSON.parse(fs.readFileSync(path.join(initial.reportDir, 'run-meta.json'), 'utf8')) as CrReviewLaunchResult
  metaPre.round = 2
  metaPre.maxRounds = 2
  metaPre.fixHandoff = {
    mode: 'multiAgentCrossReview',
    fixerRole: 'origin',
    fixer: 'claude',
    reReviewers: ['codex', 'claude'],
    phase: 'halted',
    haltSource: 'watchdog',
    reason: 'Prior round stale halt',
    startedAt: oldStartedAt + 10_000,
    completedAt: oldStartedAt + 40_000,
    reportPath: path.join(initial.reportDir, 'fix-summary-claude.md')
  }
  fs.writeFileSync(path.join(initial.reportDir, 'run-meta.json'), JSON.stringify(metaPre, null, 2))
  ageRunOnDisk(initial.reportDir, oldStartedAt)

  const settled = reconcileRunStatus(initial.clientRequestId)!
  assert.equal(settled.canContinueFixAndReReview, true)
  assert.equal(settled.startedAt, oldStartedAt)

  // Trigger cr.continueFixAndReReview NOW (25 hours after original startedAt)
  const continued = await continueFixAndReReview({
    run: settled,
    config: cfg,
    catalog,
    execute: mockExec
  })

  // Original startedAt preserved for audit history; activeRoundStartedAt is fresh; stale terminal fields cleared
  assert.equal(continued.startedAt, oldStartedAt, 'original startedAt preserved for audit history')
  assert.ok(typeof continued.activeRoundStartedAt === 'number' && continued.activeRoundStartedAt > oldStartedAt)
  assert.equal(resolveActiveRunStartedAt(continued), continued.activeRoundStartedAt)
  assert.equal(continued.completedAt, undefined, 'stale completedAt cleared')
  assert.equal(continued.stalledAt, undefined, 'stale stalledAt cleared')
  assert.equal(continued.stalledReason, undefined, 'stale stalledReason cleared')
  assert.equal(continued.stopReason, undefined, 'stale stopReason cleared')
  assert.equal(continued.directFixPatchCheckedAt, undefined, 'stale directFixPatchCheckedAt cleared')
  assert.equal(continued.sessionsClosedAt, undefined, 'stale sessionsClosedAt cleared')
  assert.equal(continued.sessionsClosedCount, undefined, 'stale sessionsClosedCount cleared')
  assert.equal(continued.fixHandoff?.phase, 'fixing')
  assert.equal(continued.fixHandoff?.haltSource, undefined, 'prior watchdog haltSource cleared')

  // Immediately reconcile (reproducing the 6ms post-dispatch reconcile from production!)
  const reconciled = reconcileRunStatus(continued.clientRequestId)!
  assert.equal(reconciled.stalledAt, undefined, 'immediate reconcile MUST NOT trigger watchdog halt')
  assert.equal(reconciled.stalledReason, undefined)
  assert.equal(reconciled.fixHandoff?.phase, 'fixing')
  assert.equal(reconciled.fixHandoff?.haltSource, undefined)
  assert.equal(isRunActive(reconciled), true)
  assert.equal(evaluateGate(reconciled).verdict, 'IN_PROGRESS')

  // Legacy compatibility: even if activeRoundStartedAt is absent on disk (pre-fix continued run),
  // manualExtensions[].at still prevents false watchdog halt!
  const diskLegacy = JSON.parse(fs.readFileSync(path.join(continued.reportDir, 'run-meta.json'), 'utf8')) as CrReviewLaunchResult
  delete diskLegacy.activeRoundStartedAt
  fs.writeFileSync(path.join(continued.reportDir, 'run-meta.json'), JSON.stringify(diskLegacy, null, 2))
  const reconciledLegacy = reconcileRunStatus(continued.clientRequestId)!
  assert.equal(reconciledLegacy.stalledAt, undefined, 'legacy continued run without activeRoundStartedAt still uses manualExtensions[].at')
  assert.equal(isRunActive(reconciledLegacy), true)

  // When Round 3 fix + reports arrive, run completes cleanly
  fs.writeFileSync(
    continued.fixHandoff!.reportPath,
    '<!-- reviewdock-fix {"round":3,"status":"fixed","filesChanged":1,"testsPassed":true} -->\nFixed.\n'
  )
  for (const item of continued.launched) {
    writePassReport(item.reportPath, 3)
  }
  const finished = reconcileRunStatus(continued.clientRequestId)!
  assert.equal(finished.stalledAt, undefined)
  assert.equal(evaluateGate(finished).verdict, 'PASS')

  // Now verify watchdog STILL halts when the continuation round ITSELF exceeds max active lifetime!
  const repo2 = path.join(dir, 'repo-fix-real-timeout')
  initGitRepo(repo2)
  const ws2 = mkWorkspace(repo2, 'ws-fix-real-timeout')
  const initial2 = await new Promise<CrReviewLaunchResult>(resolve =>
    runMultiAgentReview({
      workspace: ws2,
      config: cfg,
      catalog,
      clientRequestId: `req_fix_to_${randomUUID().slice(0, 8)}`,
      dispatchMode: 'orchestrated',
      now: new Date(oldStartedAt),
      execute: makeMockExec(ws2.workspaceId),
      onSettled: resolve
    })
  )
  for (const item of initial2.launched) writeBlockedReport(item.reportPath, 2)
  const meta2 = JSON.parse(fs.readFileSync(path.join(initial2.reportDir, 'run-meta.json'), 'utf8')) as CrReviewLaunchResult
  meta2.round = 2
  meta2.maxRounds = 2
  fs.writeFileSync(path.join(initial2.reportDir, 'run-meta.json'), JSON.stringify(meta2, null, 2))
  ageRunOnDisk(initial2.reportDir, oldStartedAt)
  const settled2 = reconcileRunStatus(initial2.clientRequestId)!

  const contStart = Date.now() - 5_000
  const continued2 = await continueFixAndReReview({
    run: settled2,
    config: cfg,
    catalog,
    now: new Date(contStart),
    execute: makeMockExec(ws2.workspaceId)
  })
  // Shrink max active lifetime to 1000ms (< 5000ms elapsed since continuation started)
  process.env.CR_MODEL_SWITCHER_RUN_MAX_AGE_MS = '1000'
  const halted = reconcileRunStatus(continued2.clientRequestId)!
  assert.ok(typeof halted.stalledAt === 'number' && halted.stalledAt > 0, 'continued round genuinely exceeding max lifetime MUST halt')
  assert.equal(halted.stalledReason, 'Review run exceeded maximum active lifetime without completing')
  assert.equal(halted.fixHandoff?.phase, 'halted')
  assert.equal(halted.fixHandoff?.haltSource, 'watchdog')
  assert.equal(evaluateGate(halted).verdict, 'INCOMPLETE')
  assert.equal(evaluateGate(halted).reason, 'stalled')
  // Retry / next-round carryover still sees the fresh continuation timestamp (not 25h-old startedAt)
  assert.equal(resolveNextRound(halted, ws2, Date.now(), false, { reviewMode: 'code', reviewScope: halted.reviewScope, scopeToken: halted.scopeToken, maxRounds: 3 }), 3)
  const retryPlan = planRetryCarryForward({
    sourceRun: halted,
    selectedSlots: ['codex', 'claude'],
    config: cfg,
    catalog,
    workspace: ws2,
    reviewMode: 'code',
    reviewScope: halted.reviewScope ?? 'auto',
    targetRound: 3,
    retryScope: 'missing',
    headSha: halted.headSha,
    baselineDigest: halted.baselineDigest,
    scopeToken: halted.scopeToken,
    nowMs: Date.now()
  })
  assert.notEqual(retryPlan.fallbackReason, 'expired', 'retry carryover must use activeRoundStartedAt, not 25h-old startedAt')
}))

// ── 2. cr.continueNextRound (writable re-review AND read-only Code/Architecture) on >24h-old runs ──
test('Watchdog + cr.continueNextRound: writable re-review, read-only Code, and read-only Architecture >24h-old runs survive reconcile & dispatch-in-flight, and still halt on genuine continuation timeout', () => isolated(async (dir) => {
  const catalog = makeTestCatalog()
  const oldStartedAt = Date.now() - 26 * 60 * 60 * 1000 // 26 hours old

  const scenarios: Array<{ name: string; reviewMode: 'code' | 'architecture'; autoFix: boolean }> = [
    { name: 'writable-rereview-only', reviewMode: 'code', autoFix: true },
    { name: 'readonly-code', reviewMode: 'code', autoFix: false },
    { name: 'readonly-architecture', reviewMode: 'architecture', autoFix: false }
  ]

  for (const sc of scenarios) {
    delete process.env.CR_MODEL_SWITCHER_RUN_MAX_AGE_MS
    const repo = path.join(dir, `repo-${sc.name}`)
    initGitRepo(repo)
    const ws = mkWorkspace(repo, `ws-${sc.name}`)
    const cfg: CrConfig = createDefaultConfig()
    cfg.reviewers = ['codex', 'claude']
    cfg.reviewMode = sc.reviewMode
    cfg.reviewPolicy.maxRounds = 2
    cfg.reviewPolicy.autoFixAndReReview = sc.autoFix
    cfg.reviewPolicy.fixWithReviewer = false
    writeConfig(cfg)

    const initial = await new Promise<CrReviewLaunchResult>(resolve =>
      runMultiAgentReview({
        workspace: ws,
        config: cfg,
        catalog,
        mode: sc.reviewMode,
        clientRequestId: `req_nr_${sc.name}_${randomUUID().slice(0, 6)}`,
        dispatchMode: 'orchestrated',
        now: new Date(oldStartedAt),
        execute: makeMockExec(ws.workspaceId),
        onSettled: resolve
      })
    )

    for (const item of initial.launched) {
      writeBlockedReport(item.reportPath, sc.autoFix ? 2 : 1)
    }
    if (sc.reviewMode === 'architecture') {
      for (const item of initial.launched) {
        if (item.crossReviewReportPath) {
          fs.writeFileSync(
            item.crossReviewReportPath,
            '<!-- reviewdock-cross-review {"round":1,"agreements":1,"disagreements":0,"converged":true} -->\nCross done.\n'
          )
        }
      }
    }
    if (sc.autoFix) {
      const m = JSON.parse(fs.readFileSync(path.join(initial.reportDir, 'run-meta.json'), 'utf8')) as CrReviewLaunchResult
      m.round = 2
      m.maxRounds = 2
      fs.writeFileSync(path.join(initial.reportDir, 'run-meta.json'), JSON.stringify(m, null, 2))
    }
    ageRunOnDisk(initial.reportDir, oldStartedAt)

    const settled = reconcileRunStatus(initial.clientRequestId)!
    assert.equal(settled.canContinueNextRound, true, `${sc.name}: must be eligible for continueNextRound`)

    // Verify in-flight reconcile (`dispatchSettled: false`) during continuation does NOT mark reviewers cancelled!
    let checkedInFlight = false
    const inFlightExec = async (bin: string, args: string[]) => {
      if (!checkedInFlight && args[0] === 'agent' && args[1] === 'send') {
        checkedInFlight = true
        const mid = reconcileRunStatus(settled.clientRequestId)!
        assert.equal(mid.dispatchSettled, false, `${sc.name}: in-flight reconcile must not prematurely settle via stale dispatchExpired`)
        assert.equal(mid.launched.every(x => x.status === 'pending'), true, `${sc.name}: in-flight reviewers must remain pending`)
      }
      return makeMockExec(ws.workspaceId)(bin, args)
    }

    const continued = await continueNextRound({
      run: settled,
      config: cfg,
      catalog,
      ownerNote: `Follow-up note for ${sc.name}`,
      execute: inFlightExec
    })
    assert.equal(checkedInFlight, true, `${sc.name}: in-flight check executed`)
    assert.equal(continued.startedAt, oldStartedAt, `${sc.name}: original startedAt preserved`)
    assert.ok(typeof continued.activeRoundStartedAt === 'number' && continued.activeRoundStartedAt > oldStartedAt)
    assert.equal(continued.completedAt, undefined)
    assert.equal(continued.stalledAt, undefined)
    assert.equal(continued.sessionsClosedAt, undefined)

    // Immediate post-dispatch reconcile MUST NOT trigger watchdog halt
    const reconciled = reconcileRunStatus(continued.clientRequestId)!
    assert.equal(reconciled.stalledAt, undefined, `${sc.name}: immediate reconcile must NOT stall`)
    assert.equal(isRunActive(reconciled), true, `${sc.name}: continued run stays active`)
    assert.equal(evaluateGate(reconciled).verdict, 'IN_PROGRESS')

    // Genuine continuation timeout MUST still halt!
    const backdatedContTs = Date.now() - 5_000
    const disk = JSON.parse(fs.readFileSync(path.join(continued.reportDir, 'run-meta.json'), 'utf8')) as CrReviewLaunchResult
    disk.activeRoundStartedAt = backdatedContTs
    if (disk.manualContinuations?.length) {
      disk.manualContinuations[disk.manualContinuations.length - 1].at = backdatedContTs
    }
    fs.writeFileSync(path.join(continued.reportDir, 'run-meta.json'), JSON.stringify(disk, null, 2))
    process.env.CR_MODEL_SWITCHER_RUN_MAX_AGE_MS = '1000'
    const stalled = reconcileRunStatus(continued.clientRequestId)!
    assert.ok(typeof stalled.stalledAt === 'number' && stalled.stalledAt > 0, `${sc.name}: genuine continuation timeout must halt`)
    assert.equal(stalled.stalledReason, 'Review run exceeded maximum active lifetime without completing')
    assert.equal(evaluateGate(stalled).verdict, 'INCOMPLETE')
    assert.equal(evaluateGate(stalled).reason, 'stalled')
  }
}))

// ── 3. Devin DEVIN_MODEL & Codex Fast service_tier=priority hooks match on >24h-old continued runs ──
test('Active-run launch hooks: Devin DEVIN_MODEL and Codex Fast service_tier=priority inject accurately on >24h-old continued runs (both continueFixAndReReview & continueNextRound)', () => isolated(async (dir) => {
  const repo = path.join(dir, 'repo-hooks')
  initGitRepo(repo)
  const ws = mkWorkspace(repo, 'ws-hooks-overnight')
  const catalog = makeTestCatalog()
  const cfg: CrConfig = createDefaultConfig()
  cfg.reviewers = ['devin', 'codex']
  cfg.agents.devin = { vendor: 'Anthropic', family: 'Claude Sonnet', model: 'claude-sonnet-4-5-max' }
  cfg.agents.codex = { model: 'gpt-5.4', effort: 'high', speed: 'fast', fast: true, serviceTier: 'priority' }
  cfg.reviewPolicy.maxRounds = 2
  cfg.reviewPolicy.autoFixAndReReview = true
  cfg.reviewPolicy.fixWithReviewer = false
  writeConfig(cfg)

  const oldStartedAt = Date.now() - 28 * 60 * 60 * 1000 // 28 hours old
  const initial = await new Promise<CrReviewLaunchResult>(resolve =>
    runMultiAgentReview({
      workspace: ws,
      config: cfg,
      catalog,
      clientRequestId: `req_hooks_${randomUUID().slice(0, 8)}`,
      dispatchMode: 'orchestrated',
      now: new Date(oldStartedAt),
      execute: makeMockExec(ws.workspaceId),
      onSettled: resolve
    })
  )

  for (const item of initial.launched) writeBlockedReport(item.reportPath, 2)
  const m = JSON.parse(fs.readFileSync(path.join(initial.reportDir, 'run-meta.json'), 'utf8')) as CrReviewLaunchResult
  m.round = 2
  m.maxRounds = 2
  fs.writeFileSync(path.join(initial.reportDir, 'run-meta.json'), JSON.stringify(m, null, 2))
  ageRunOnDisk(initial.reportDir, oldStartedAt)

  const settled = reconcileRunStatus(initial.clientRequestId)!
  assert.equal(settled.canContinueFixAndReReview, true)

  // Continue via continueFixAndReReview (+1 round) on the 28h-old run
  const contFix = await continueFixAndReReview({
    run: settled,
    config: cfg,
    catalog,
    execute: makeMockExec(ws.workspaceId)
  })
  assert.equal(contFix.startedAt, oldStartedAt)

  // Pure read-only slot lookups MUST match the 28h-old continued run!
  const devinSlotsFix = getActiveDevinLaunchSlots(ws.workspaceId)
  assert.ok(devinSlotsFix, 'getActiveDevinLaunchSlots must match >24h-old continueFixAndReReview run')
  assert.equal(devinSlotsFix!.slots[0].model, 'claude-sonnet-4-5-max')

  const codexSlotsFix = getActiveCodexLaunchSlots(ws.workspaceId, catalog)
  assert.ok(codexSlotsFix, 'getActiveCodexLaunchSlots must match >24h-old continueFixAndReReview run')
  assert.equal(codexSlotsFix!.slots[0].serviceTier, 'priority')

  assert.equal(hasActiveReviewForAgent(ws.workspaceId, 'devin'), true)
  assert.equal(hasActiveReviewForAgent(ws.workspaceId, 'codex'), true)

  // Mount real worker and fire agent.launch.before for BOTH Devin and Codex!
  const host = mockHost()
  const worker = await mountWorker(main, { host })
  try {
    const r3Dir = path.join(contFix.reportDir, 'round-3')
    fs.writeFileSync(path.join(r3Dir, 'spec-devin.md'), '# Spec Devin R3\n')
    fs.writeFileSync(path.join(r3Dir, 'spec-codex.md'), '# Spec Codex R3\n')

    const devinHookRes = await worker.hooks.fire('agent.launch.before', {
      agent: 'devin',
      workspaceId: ws.workspaceId,
      workspaceKind: 'worktree',
      command: `devin -- '[CR] Read ${path.join(r3Dir, 'spec-devin.md')}'`,
      env: {}
    })
    assert.equal(devinHookRes.kind, 'continue')
    if (devinHookRes.kind === 'continue') {
      assert.equal(devinHookRes.event.env?.DEVIN_MODEL, 'claude-sonnet-4-5-max', 'Devin hook injects DEVIN_MODEL on >24h-old continueFixAndReReview run')
    }

    const codexHookRes = await worker.hooks.fire('agent.launch.before', {
      agent: 'codex',
      workspaceId: ws.workspaceId,
      workspaceKind: 'worktree',
      command: `codex -m gpt-5.4 -c 'model_reasoning_effort="high"' -- '[CR] Read ${path.join(r3Dir, 'spec-codex.md')}'`,
      env: {}
    })
    assert.equal(codexHookRes.kind, 'continue')
    if (codexHookRes.kind === 'continue') {
      assert.ok(
        codexHookRes.event.command.includes('-c service_tier=priority'),
        `Codex hook injects -c service_tier=priority on >24h-old continueFixAndReReview run: ${codexHookRes.event.command}`
      )
    }

    // Complete Round 3 as BLOCKED, then test continueNextRound on the same >24h-old run!
    fs.writeFileSync(
      contFix.fixHandoff!.reportPath,
      '<!-- reviewdock-fix {"round":3,"status":"fixed","filesChanged":1,"testsPassed":true} -->\nFixed.\n'
    )
    for (const item of contFix.launched) writeBlockedReport(item.reportPath, 3, 'Residual issue')
    const r3Settled = reconcileRunStatus(contFix.clientRequestId)!
    assert.equal(r3Settled.canContinueNextRound, true)

    const contNext = await continueNextRound({
      run: r3Settled,
      config: cfg,
      catalog,
      execute: makeMockExec(ws.workspaceId)
    })
    assert.equal(contNext.startedAt, oldStartedAt)
    assert.equal(contNext.round, 4)

    const r4Dir = path.join(contNext.reportDir, 'round-4')
    const devinHookR4 = await worker.hooks.fire('agent.launch.before', {
      agent: 'devin',
      workspaceId: ws.workspaceId,
      workspaceKind: 'worktree',
      command: `devin -- '[CR] Read ${path.join(r4Dir, 'spec-devin.md')}'`,
      env: {}
    })
    assert.equal(devinHookR4.kind, 'continue')
    if (devinHookR4.kind === 'continue') {
      assert.equal(devinHookR4.event.env?.DEVIN_MODEL, 'claude-sonnet-4-5-max', 'Devin hook injects DEVIN_MODEL on >24h-old continueNextRound run')
    }

    const codexHookR4 = await worker.hooks.fire('agent.launch.before', {
      agent: 'codex',
      workspaceId: ws.workspaceId,
      workspaceKind: 'worktree',
      command: `codex -m gpt-5.4 -c 'model_reasoning_effort="high"' -- '[CR] Read ${path.join(r4Dir, 'spec-codex.md')}'`,
      env: {}
    })
    assert.equal(codexHookR4.kind, 'continue')
    if (codexHookR4.kind === 'continue') {
      assert.ok(
        codexHookR4.event.command.includes('-c service_tier=priority'),
        `Codex hook injects -c service_tier=priority on >24h-old continueNextRound run: ${codexHookR4.event.command}`
      )
    }

    // Verify getRunStatus exposes fresh activeRoundStartedAt cleanly
    const snap = getRunStatus(contNext.clientRequestId)!
    assert.equal(snap.startedAt, oldStartedAt)
    assert.ok(typeof snap.activeRoundStartedAt === 'number' && snap.activeRoundStartedAt > oldStartedAt)
  } finally {
    await worker.deactivate()
  }
}))
