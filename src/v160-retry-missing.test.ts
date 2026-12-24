import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { discoverCatalog } from './catalog'
import { clearGitCommonDirCache, createDefaultConfig } from './config'
import type { CrReviewLaunchResult, SupportedUiLocale } from './protocol'
import { reviewDocStrings } from './review-i18n'
import {
  buildCoordinatorSpecMarkdown,
  buildRunSummaryMarkdown,
  FINDINGS_LEDGER_FILENAME,
  getActiveDevinLaunchSlots,
  hasActiveReviewForAgent,
  planRetryCarryForward,
  readFindingsLedger,
  reconcileRunStatus,
  resolveGitScope,
  runMultiAgentReview,
  setRunFindingDecision,
  toRetryPreview,
  writeRunSummaryArtifacts,
  type FocusedWorkspaceInfo
} from './review-runner'
import * as main from './worker'

async function isolated(job: (dir: string) => Promise<void>): Promise<void> {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(process.cwd(), '.cr-v160-retry-')))
  const vars: Record<string, string> = {
    CR_MODEL_SWITCHER_CONFIG_PATH: path.join(dir, 'cr-models.json'),
    CR_MODEL_SWITCHER_REPORTS_DIR: path.join(dir, 'reports'),
    CR_MODEL_SWITCHER_SKIP_DISCOVERY: '1',
    CR_MODEL_SWITCHER_ORCA_BIN: path.join(dir, 'mock-orca'),
    GIT_CEILING_DIRECTORIES: process.cwd(),
    CR_MODEL_SWITCHER_REPORT_STABILITY_MS: '0',
    REVIEWDOCK_DEVIN_SESSIONS_DB: path.join(dir, 'no-devin.db'),
    CODEX_HOME: path.join(dir, 'no-codex'),
    REVIEWDOCK_UI_LOCALE: 'en'
  }
  const saved = new Map<string, string | undefined>()
  for (const k of Object.keys(vars)) saved.set(k, process.env[k])
  Object.assign(process.env, vars)
  clearGitCommonDirCache()
  try {
    await job(dir)
  } finally {
    for (const [k, v] of saved.entries()) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    clearGitCommonDirCache()
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

function initGitRepo(dir: string): string {
  const proj = path.join(dir, 'repo')
  fs.mkdirSync(proj, { recursive: true })
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', proj, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    }).trim()
  git('init', '-b', 'main')
  fs.writeFileSync(path.join(proj, 'index.ts'), 'export const value = 1\n')
  git('add', '.')
  git('commit', '-m', 'init')
  git('checkout', '-b', 'feat/retry-missing')
  fs.writeFileSync(path.join(proj, 'index.ts'), 'export const value = 2\n')
  git('add', '.')
  git('commit', '-m', 'update value')
  return fs.realpathSync(proj)
}

function makeWorkspace(proj: string, id = 'wt-retry'): FocusedWorkspaceInfo {
  return {
    workspaceId: id,
    hostId: 'local',
    kind: 'worktree',
    path: proj,
    displayName: path.basename(proj),
    project: 'retry-demo',
    branch: 'feat/retry-missing'
  }
}

const replyAccepted = (id = 'session-1') => JSON.stringify({
  ok: true,
  result: { status: 'accepted', launchRef: `orca_session_id:${id}`, launchSurface: 'chat' }
})

const tick = (ms = 40) => new Promise(resolve => setTimeout(resolve, ms))

test('Batch 3.1: planRetryCarryForward handles failed, unparsedReport, missingVerification, model/effort/speed change, baseline drift, stop cutoff, and retryScope=all', async () => isolated(async (dir) => {
  const proj = initGitRepo(dir)
  const ws = makeWorkspace(proj)
  const config = createDefaultConfig()
  config.reviewers = ['codex', 'antigravity']
  config.agents.codex = { model: 'gpt-5.3-codex', effort: 'high' }
  config.agents.antigravity = { model: 'gemini-3-pro', effort: 'high' }
  const catalog = discoverCatalog(true)
  const scope = resolveGitScope(proj, 'auto', ws.workspaceId, 'code')

  const srcDir = path.join(dir, 'reports', 'retry-demo', '20260101T000000Z-src')
  fs.mkdirSync(srcDir, { recursive: true })
  const codexReport = path.join(srcDir, 'codex-review.md')
  const agyReport = path.join(srcDir, 'antigravity-review.md')
  fs.writeFileSync(codexReport, '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nAll good.\n')
  fs.writeFileSync(agyReport, 'Malformed prose without structured counts\n')

  const baseNow = 1_767_225_600_000 // Fixed deterministic anchor (2026-01-01T00:00:00Z)
  const makeBaseSourceRun = (overrides: Partial<CrReviewLaunchResult> = {}): CrReviewLaunchResult => ({
    runId: '20260101T000000Z-src',
    revision: 2,
    clientRequestId: 'req-src',
    round: 1,
    startedAt: baseNow,
    completedAt: baseNow + 120_000,
    project: 'retry-demo',
    workspacePath: proj,
    dispatchSettled: true,
    ownerPid: process.pid,
    workspaceId: ws.workspaceId,
    hostId: 'local',
    kind: 'worktree',
    branch: ws.branch,
    reportDir: srcDir,
    focus: '',
    reviewMode: 'code',
    reviewScope: 'auto',
    scopeToken: scope.preview.scopeToken,
    headSha: scope.headSha,
    baselineDigest: scope.baselineDigest,
    maxRounds: 3,
    allowPassAtMaxRoundsWithoutMediumOrHigh: true,
    selectionSource: 'configured',
    authorizedSubstitutes: [],
    expected: ['codex', 'antigravity'],
    actual: ['codex'],
    failed: ['antigravity'],
    reportsComplete: false,
    launched: [
      {
        agent: 'codex',
        status: 'accepted',
        stage: 'reportReady',
        requested: { model: 'gpt-5.3-codex', effort: 'high' },
        effective: { model: 'gpt-5.3-codex', effort: 'high' },
        reportPath: codexReport,
        startedAt: baseNow,
        completedAt: baseNow + 90_000,
        findings: { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0 }
      },
      {
        agent: 'antigravity',
        status: 'failed',
        stage: 'cliExited',
        requested: { model: 'gemini-3-pro', effort: 'high' },
        effective: {},
        reportPath: agyReport,
        startedAt: baseNow,
        completedAt: baseNow + 120_000,
        error: 'Timed out'
      }
    ],
    ...overrides
  })

  // Case 1: 1 valid + 1 failed -> carry codex, rerun only antigravity
  const planFailed = planRetryCarryForward({
    sourceRun: makeBaseSourceRun(),
    selectedSlots: ['codex', 'antigravity'],
    config,
    catalog,
    workspace: ws,
    reviewMode: 'code',
    reviewScope: 'auto',
    targetRound: 1,
    scopeToken: scope.preview.scopeToken,
    headSha: scope.headSha,
    baselineDigest: scope.baselineDigest,
    nowMs: baseNow + 180_000
  })
  assert.equal(planFailed.eligible, true)
  assert.equal(planFailed.mode, 'partial')
  assert.deepEqual(planFailed.carriedForwardSlots, ['codex'])
  assert.deepEqual(planFailed.rerunSlots, ['antigravity'])
  assert.equal(planFailed.carriedForwardMeta[0].elapsedMs, 90_000)

  // Case 2: 1 valid + 1 unparsedReport -> carry codex, rerun only antigravity
  const unparsedSource = makeBaseSourceRun({
    actual: ['codex', 'antigravity'],
    failed: [],
    reportsComplete: true,
    launched: [
      makeBaseSourceRun().launched[0],
      {
        agent: 'antigravity',
        status: 'accepted',
        stage: 'reportReady',
        requested: { model: 'gemini-3-pro', effort: 'high' },
        effective: { model: 'gemini-3-pro', effort: 'high' },
        reportPath: agyReport,
        startedAt: baseNow,
        completedAt: baseNow + 100_000,
        findings: { parsed: false, verdict: 'unknown', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0 }
      }
    ]
  })
  const planUnparsed = planRetryCarryForward({
    sourceRun: unparsedSource,
    selectedSlots: ['codex', 'antigravity'],
    config,
    catalog,
    workspace: ws,
    reviewMode: 'code',
    reviewScope: 'auto',
    targetRound: 1,
    scopeToken: scope.preview.scopeToken,
    headSha: scope.headSha,
    baselineDigest: scope.baselineDigest,
    nowMs: baseNow + 180_000
  })
  assert.equal(planUnparsed.eligible, true)
  assert.deepEqual(planUnparsed.carriedForwardSlots, ['codex'])
  assert.deepEqual(planUnparsed.rerunSlots, ['antigravity'])

  // Case 3: R2 missingVerification -> slot with valid verification carries forward, missingVerification slot reruns
  fs.writeFileSync(agyReport, '<!-- reviewdock-summary {"round":2,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nNo verification block.\n')
  const r2MissingVerSource = makeBaseSourceRun({
    round: 2,
    previousRunId: '20260101T000000Z-r1',
    convergenceLocked: true,
    actual: ['codex', 'antigravity'],
    failed: [],
    reportsComplete: true,
    findingsLedger: {
      schemaVersion: 1,
      runId: '20260101T000000Z-src',
      round: 2,
      previousRunId: '20260101T000000Z-r1',
      updatedAt: '2026-01-01T00:02:00.000Z',
      missingVerificationSlots: ['antigravity'],
      missingVerificationIssueIds: ['RD-001'],
      entries: [
        {
          issueId: 'RD-001',
          severity: 'high',
          title: 'Null deref',
          firstSeenRound: 1,
          lastSeenRound: 1,
          sources: ['codex'],
          observations: [],
          validity: 'confirmed',
          disposition: 'fixed',
          verification: 'unverified',
          requiresVerification: true,
          history: []
        }
      ]
    },
    launched: [
      {
        ...makeBaseSourceRun().launched[0],
        verification: { present: true, parsed: true, items: [{ issueId: 'RD-001', result: 'fixed', note: 'Verified' }] }
      },
      {
        agent: 'antigravity',
        status: 'accepted',
        stage: 'reportReady',
        requested: { model: 'gemini-3-pro', effort: 'high' },
        effective: { model: 'gemini-3-pro', effort: 'high' },
        reportPath: agyReport,
        startedAt: baseNow,
        completedAt: baseNow + 100_000,
        findings: { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0 }
      }
    ]
  })
  const planMissingVer = planRetryCarryForward({
    sourceRun: r2MissingVerSource,
    selectedSlots: ['codex', 'antigravity'],
    config,
    catalog,
    workspace: ws,
    reviewMode: 'code',
    reviewScope: 'auto',
    targetRound: 2,
    scopeToken: scope.preview.scopeToken,
    headSha: scope.headSha,
    baselineDigest: scope.baselineDigest,
    nowMs: baseNow + 180_000
  })
  assert.equal(planMissingVer.eligible, true)
  assert.equal(planMissingVer.inheritConvergenceContext, true)
  assert.equal(planMissingVer.inheritedPreviousRunId, '20260101T000000Z-r1')
  assert.deepEqual(planMissingVer.carriedForwardSlots, ['codex'])
  assert.deepEqual(planMissingVer.rerunSlots, ['antigravity'])

  // Case 4: User changes model / effort / speed of valid slot -> invalidated, must rerun
  const changedEffortConfig = structuredClone(config)
  changedEffortConfig.agents.codex = { model: 'gpt-5.3-codex', effort: 'medium' }
  const planEffortChanged = planRetryCarryForward({
    sourceRun: makeBaseSourceRun(),
    selectedSlots: ['codex', 'antigravity'],
    config: changedEffortConfig,
    catalog,
    workspace: ws,
    reviewMode: 'code',
    reviewScope: 'auto',
    targetRound: 1,
    scopeToken: scope.preview.scopeToken,
    headSha: scope.headSha,
    baselineDigest: scope.baselineDigest,
    nowMs: baseNow + 180_000
  })
  assert.equal(planEffortChanged.eligible, false)
  assert.equal(planEffortChanged.fallbackReason, 'no-eligible-reports')
  assert.deepEqual(planEffortChanged.rerunSlots, ['codex', 'antigravity'])

  const changedSpeedConfig = structuredClone(config)
  changedSpeedConfig.agents.codex = { model: 'gpt-5.3-codex', effort: 'high', speed: 'fast', fast: true, serviceTier: 'priority' }
  const planSpeedChanged = planRetryCarryForward({
    sourceRun: makeBaseSourceRun(),
    selectedSlots: ['codex', 'antigravity'],
    config: changedSpeedConfig,
    catalog,
    workspace: ws,
    reviewMode: 'code',
    reviewScope: 'auto',
    targetRound: 1,
    scopeToken: scope.preview.scopeToken,
    headSha: scope.headSha,
    baselineDigest: scope.baselineDigest,
    nowMs: baseNow + 180_000
  })
  assert.equal(planSpeedChanged.eligible, false)
  assert.deepEqual(planSpeedChanged.rerunSlots, ['codex', 'antigravity'])

  // Case 5: Code baseline changed (edit in-place dirty file -> baselineDigest changes even if git status path list same!)
  fs.writeFileSync(path.join(proj, 'index.ts'), 'export const value = 3\n')
  const dirtyScope1 = resolveGitScope(proj, 'auto', ws.workspaceId, 'code')
  fs.writeFileSync(path.join(proj, 'index.ts'), 'export const value = 4\n')
  const dirtyScope2 = resolveGitScope(proj, 'auto', ws.workspaceId, 'code')
  assert.notEqual(dirtyScope1.baselineDigest, dirtyScope2.baselineDigest, 'in-place edit of dirty tracked file must change baselineDigest')
  const planDrift = planRetryCarryForward({
    sourceRun: makeBaseSourceRun({
      scopeToken: dirtyScope1.preview.scopeToken,
      headSha: dirtyScope1.headSha,
      baselineDigest: dirtyScope1.baselineDigest
    }),
    selectedSlots: ['codex', 'antigravity'],
    config,
    catalog,
    workspace: ws,
    reviewMode: 'code',
    reviewScope: 'auto',
    targetRound: 1,
    scopeToken: dirtyScope2.preview.scopeToken,
    headSha: dirtyScope2.headSha,
    baselineDigest: dirtyScope2.baselineDigest,
    nowMs: baseNow + 180_000
  })
  assert.equal(planDrift.eligible, false)
  assert.equal(planDrift.fallbackReason, 'baseline-changed')
  assert.deepEqual(planDrift.rerunSlots, ['codex', 'antigravity'])

  // Case 6: User stops run -> pre-stop report carries forward, post-stop interrupted report must rerun
  const stoppedSource = makeBaseSourceRun({
    stopRequestedAt: baseNow + 100_000,
    stopReason: 'user',
    actual: ['codex', 'antigravity'],
    failed: [],
    reportsComplete: true,
    launched: [
      { ...makeBaseSourceRun().launched[0], completedAt: baseNow + 80_000, reportMtimeMs: baseNow + 80_000 },
      {
        agent: 'antigravity',
        status: 'accepted',
        stage: 'reportReady',
        requested: { model: 'gemini-3-pro', effort: 'high' },
        effective: { model: 'gemini-3-pro', effort: 'high' },
        reportPath: agyReport,
        startedAt: baseNow,
        completedAt: baseNow + 105_000,
        reportMtimeMs: baseNow + 105_000,
        findings: { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0 }
      }
    ]
  })
  const planStopped = planRetryCarryForward({
    sourceRun: stoppedSource,
    selectedSlots: ['codex', 'antigravity'],
    config,
    catalog,
    workspace: ws,
    reviewMode: 'code',
    reviewScope: 'auto',
    targetRound: 1,
    scopeToken: scope.preview.scopeToken,
    headSha: scope.headSha,
    baselineDigest: scope.baselineDigest,
    nowMs: baseNow + 180_000
  })
  assert.equal(planStopped.eligible, true)
  assert.deepEqual(planStopped.carriedForwardSlots, ['codex'])
  assert.deepEqual(planStopped.rerunSlots, ['antigravity'])

  // Case 7: retryScope='all' forces full rerun
  const planAll = planRetryCarryForward({
    sourceRun: makeBaseSourceRun(),
    selectedSlots: ['codex', 'antigravity'],
    config,
    catalog,
    workspace: ws,
    reviewMode: 'code',
    reviewScope: 'auto',
    targetRound: 1,
    scopeToken: scope.preview.scopeToken,
    headSha: scope.headSha,
    baselineDigest: scope.baselineDigest,
    retryScope: 'all',
    nowMs: baseNow + 180_000
  })
  assert.equal(planAll.eligible, false)
  assert.equal(planAll.mode, 'full')
  assert.equal(planAll.fallbackReason, 'forced-all')
  assert.deepEqual(planAll.rerunSlots, ['codex', 'antigravity'])

  // Case 8: User unchecks failed reviewer -> zero-rerun settle preview
  const planSkip = planRetryCarryForward({
    sourceRun: makeBaseSourceRun(),
    selectedSlots: ['codex'],
    config,
    catalog,
    workspace: ws,
    reviewMode: 'code',
    reviewScope: 'auto',
    targetRound: 1,
    scopeToken: scope.preview.scopeToken,
    headSha: scope.headSha,
    baselineDigest: scope.baselineDigest,
    nowMs: baseNow + 180_000
  })
  assert.equal(planSkip.eligible, true)
  assert.equal(planSkip.mode, 'zero-rerun')
  assert.deepEqual(planSkip.carriedForwardSlots, ['codex'])
  assert.deepEqual(planSkip.rerunSlots, [])
  assert.equal(toRetryPreview(planSkip).zeroRerunSettle, true)
}))

test('Batch 3.2: Partial retry dispatches only rerunSlots (direct + orchestrated POSIX & PowerShell), preserves fixPlan over full lineup, O8 isolation, original elapsed time, user triage decisions, proposal-brief, and Devin hook isolation', async () => isolated(async (dir) => {
  const proj = initGitRepo(dir)
  const ws = makeWorkspace(proj)
  const config = createDefaultConfig()
  config.reviewers = ['codex', 'antigravity']
  config.reviewPolicy.autoFixAndReReview = true
  config.reviewPolicy.fixWithReviewer = true
  const catalog = discoverCatalog(true)

  // Run 1 (direct): codex succeeds with 1 blocking finding + 180s elapsed; antigravity fails
  const t1 = new Date('2026-01-01T10:00:00.000Z')
  const launchedAgentsR1: string[] = []
  const run1 = runMultiAgentReview({
    workspace: ws,
    config,
    catalog,
    clientRequestId: randomUUID(),
    dispatchMode: 'direct',
    now: t1,
    execute: async (_bin, args) => {
      const idx = args.indexOf('--agent')
      const ag = idx >= 0 ? args[idx + 1] : ''
      launchedAgentsR1.push(ag)
      if (ag === 'antigravity') throw Object.assign(Error('timeout'), { code: 'ENOENT' })
      return { stdout: replyAccepted('s1'), stderr: '' }
    }
  })
  await tick()
  const codexReportContent = [
    '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->',
    '```reviewdock-findings',
    JSON.stringify([
      {
        severity: 'high',
        file: 'index.ts',
        line: 1,
        title: 'Exported value must be validated before use',
        evidence: 'index.ts:1 exports unchecked constant'
      }
    ]),
    '```'
  ].join('\n')
  fs.writeFileSync(run1.launched[0].reportPath, codexReportContent)
  const fakeCompleteTime = new Date(t1.getTime() + 180_000)
  fs.utimesSync(run1.launched[0].reportPath, fakeCompleteTime, fakeCompleteTime)
  const settledR1 = reconcileRunStatus(run1.clientRequestId)!
  assert.equal(settledR1.gate?.verdict, 'INCOMPLETE')
  assert.equal(settledR1.launched[0].stage, 'reportReady')
  assert.equal(settledR1.launched[1].status, 'failed')

  // Persist user triage decision (actor === 'user') on RD-001 in run1
  const triagedR1 = setRunFindingDecision({
    clientRequestId: run1.clientRequestId,
    runId: settledR1.runId,
    round: 1,
    issueId: 'RD-001',
    action: 'accepted_risk',
    reason: 'Known constant for v1'
  })
  assert.equal(triagedR1.findingsLedger?.entries[0].disposition, 'accepted_risk')
  assert.equal(triagedR1.findingsLedger?.entries[0].dispositionActor, 'user')

  // Run 2 (partial retry, orchestrated): ONLY antigravity dispatched, codex carried forward!
  const t2 = new Date('2026-01-01T10:15:00.000Z')
  const orchCalls: string[][] = []
  const run2 = runMultiAgentReview({
    workspace: ws,
    config,
    catalog,
    clientRequestId: randomUUID(),
    dispatchMode: 'orchestrated',
    now: t2,
    execute: async (_bin, args) => {
      orchCalls.push(args)
      if (args[0] === 'terminal' && args[1] === 'list') {
        return { stdout: JSON.stringify({ ok: true, result: { terminals: [], visualLayouts: [] } }), stderr: '' }
      }
      if (args[0] === 'agent' && args[1] === 'list') {
        return { stdout: JSON.stringify({ ok: true, result: { agents: [] } }), stderr: '' }
      }
      if (args[0] === 'agent' && args[1] === 'launch') {
        return { stdout: replyAccepted('coord-retry'), stderr: '' }
      }
      return { stdout: JSON.stringify({ ok: true, result: {} }), stderr: '' }
    }
  })
  await tick()
  const run2Disk = reconcileRunStatus(run2.clientRequestId)!

  // Verify immutable source directory untouched
  assert.equal(fs.readFileSync(settledR1.launched[0].reportPath, 'utf8'), codexReportContent)
  assert.equal(run2Disk.retryOfRunId, settledR1.runId)
  assert.equal(run2Disk.retryScope, 'missing')
  assert.deepEqual(run2Disk.carriedForwardSlots?.map(c => c.slotId), ['codex'])
  assert.deepEqual(run2Disk.rerunSlots, ['antigravity'])
  assert.equal(run2Disk.round, 1)

  // Verify resolveFixPlan counted BOTH reviewers (2 slots), NOT downgraded to reviewer-fix-needs-peer!
  assert.equal(run2Disk.fixPlan?.executor, 'reviewer')
  assert.equal(run2Disk.fixPlan?.reason, 'ok')
  assert.equal(run2Disk.fixPlan?.hasIndependentReReview, true)

  // Verify carried-forward item state & original elapsed time preserved (180s = 3m, NOT 0s!)
  const cfCodex = run2Disk.launched.find(x => x.agent === 'codex')!
  const rerunAgy = run2Disk.launched.find(x => x.agent === 'antigravity')!
  assert.equal(cfCodex.carriedForward, true)
  assert.equal(cfCodex.carriedForwardFromRunId, settledR1.runId)
  assert.equal(cfCodex.stage, 'reportReady')
  assert.equal(cfCodex.carriedForwardElapsedMs, 180_000)
  assert.equal(rerunAgy.carriedForward, undefined)
  assert.equal(rerunAgy.stage, 'submitting')

  // Verify spec-codex.md was NOT written, spec-antigravity.md WAS written with O8 sibling isolation
  assert.equal(fs.existsSync(path.join(run2Disk.reportDir, 'spec-codex.md')), false)
  const agySpec = fs.readFileSync(path.join(run2Disk.reportDir, 'spec-antigravity.md'), 'utf8')
  assert.ok(agySpec.includes('Independent Review Isolation'))
  assert.ok(agySpec.includes('*-review.md') && agySpec.includes('spec-*.md'))

  // Verify coordinator-spec.md (POSIX & Windows PowerShell) lists carried-forward & dispatches ONLY antigravity!
  const coordPosix = buildCoordinatorSpecMarkdown(run2Disk, config, catalog, 'en', {
    reusedExisting: false,
    agent: 'antigravity',
    fixPlan: run2Disk.fixPlan,
    platform: 'darwin'
  })
  assert.ok(coordPosix.includes('Carried-Forward Valid Reports'))
  assert.ok(coordPosix.includes('DO NOT re-dispatch'))
  const coordPosixStep1 = coordPosix.slice(coordPosix.indexOf('## Step 1'), coordPosix.indexOf('## Step 2'))
  assert.ok(coordPosixStep1.includes('--agent antigravity'))
  assert.equal(coordPosixStep1.includes('--agent codex'), false, 'POSIX Step 1 dispatch script must NOT dispatch carried-forward codex')

  const coordWin = buildCoordinatorSpecMarkdown(run2Disk, config, catalog, 'en', {
    reusedExisting: false,
    agent: 'antigravity',
    fixPlan: run2Disk.fixPlan,
    platform: 'win32'
  })
  assert.ok(coordWin.includes('Carried-Forward Valid Reports'))
  const coordWinStep1 = coordWin.slice(coordWin.indexOf('## Step 1'), coordWin.indexOf('## Step 2'))
  assert.ok(coordWinStep1.includes(`'--agent', 'antigravity'`))
  assert.equal(coordWinStep1.includes(`'--agent', 'codex'`), false, 'PowerShell Step 1 dispatch script must NOT dispatch carried-forward codex')

  // Complete antigravity rerun report -> reconcile -> verify user triage decision survived & summary/HISTORY annotated across all 11 locales!
  fs.writeFileSync(
    rerunAgy.reportPath,
    '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nNo issues.\n'
  )
  fs.writeFileSync(path.join(run2.reportDir, 'codex-cross-review.md'), '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\n```reviewdock-cross-review\n{"round":1,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n')
  fs.writeFileSync(path.join(run2.reportDir, 'antigravity-cross-review.md'), '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\n```reviewdock-cross-review\n{"round":1,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n')
  const finalRun2 = reconcileRunStatus(run2.clientRequestId)!
  assert.equal(finalRun2.reportsComplete, true)
  const ledger2 = readFindingsLedger(finalRun2.reportDir)!
  assert.equal(ledger2.entries[0].issueId, 'RD-001')
  assert.equal(ledger2.entries[0].disposition, 'accepted_risk')
  assert.equal(ledger2.entries[0].dispositionActor, 'user')
  assert.equal(ledger2.entries[0].dispositionReason, 'Known constant for v1')
  assert.equal(finalRun2.gate?.verdict, 'PASS_WITH_NOTES')
  assert.equal(finalRun2.gate?.reason, 'userTriaged')

  // Summary & HISTORY annotations across all 11 locales + preserved 3m elapsed time
  const locales: SupportedUiLocale[] = ['en', 'zh', 'zh-Hant', 'ja', 'ko', 'es', 'fr', 'pt', 'ru', 'tr', 'de']
  for (const loc of locales) {
    const str = reviewDocStrings(loc)
    const md = buildRunSummaryMarkdown(finalRun2, loc)
    assert.ok(md.includes(str.carriedForwardField), `summary must include carriedForwardField in ${loc}`)
    assert.ok(md.includes(str.carriedForwardTag), `summary must include carriedForwardTag in ${loc}`)
    assert.ok(md.includes('codex 3m'), `summary must preserve original 3m elapsed time for carried codex in ${loc}`)
  }
  const written = writeRunSummaryArtifacts(finalRun2, 'zh')
  const historyMd = fs.readFileSync(written.historyDocPath, 'utf8')
  assert.ok(historyMd.includes('结转复用'))
  assert.ok(historyMd.includes(settledR1.runId))
  assert.ok(historyMd.includes('codex 3m (沿用)'))

  // Direct mode partial retry also launches ONLY missing slot
  const directInvoked: string[] = []
  const run3Src = runMultiAgentReview({
    workspace: ws,
    config,
    catalog,
    clientRequestId: 'req-direct-src',
    dispatchMode: 'direct',
    resetRound: true,
    now: new Date('2026-01-01T11:00:00.000Z'),
    execute: async (_bin, args) => {
      const ag = args[args.indexOf('--agent') + 1]
      if (ag === 'antigravity') throw Object.assign(Error('fail'), { code: 'ENOENT' })
      return { stdout: replyAccepted('s-dir-1'), stderr: '' }
    }
  })
  await tick()
  fs.writeFileSync(run3Src.launched[0].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nOK\n')
  reconcileRunStatus(run3Src.clientRequestId)
  const run3Retry = runMultiAgentReview({
    workspace: ws,
    config,
    catalog,
    clientRequestId: 'req-direct-retry',
    dispatchMode: 'direct',
    now: new Date('2026-01-01T11:05:00.000Z'),
    execute: async (_bin, args) => {
      directInvoked.push(args[args.indexOf('--agent') + 1])
      return { stdout: replyAccepted('s-dir-2'), stderr: '' }
    }
  })
  await tick()
  assert.deepEqual(directInvoked, ['antigravity'], 'Direct partial retry must ONLY invoke missing antigravity')
  assert.equal(run3Retry.launched.find(x => x.agent === 'codex')?.carriedForward, true)
}))

test('Batch 3.3: Zero-rerun settle launches 0 sessions and enforces reviewer-fix-needs-peer; architecture retry copies proposal-brief.md; Devin hook ignores carried-forward Devin slot; R2 retry keeps verification block', async () => isolated(async (dir) => {
  const proj = initGitRepo(dir)
  const ws = makeWorkspace(proj)
  const catalog = discoverCatalog(true)

  // 1. Zero-rerun settle (uncheck failed reviewer -> 1 slot left -> fixWithReviewer strictly downgraded to reviewer-fix-needs-peer!)
  const cfgZero = createDefaultConfig()
  cfgZero.reviewers = ['codex', 'antigravity']
  cfgZero.reviewPolicy.autoFixAndReReview = true
  cfgZero.reviewPolicy.fixWithReviewer = true

  const srcRun = runMultiAgentReview({
    workspace: ws,
    config: cfgZero,
    catalog,
    clientRequestId: 'req-zero-src',
    dispatchMode: 'direct',
    now: new Date('2026-01-01T12:00:00.000Z'),
    execute: async (_bin, args) => {
      if (args.includes('antigravity')) throw Object.assign(Error('fail'), { code: 'ENOENT' })
      return { stdout: replyAccepted('z1'), stderr: '' }
    }
  })
  await tick()
  fs.writeFileSync(
    srcRun.launched[0].reportPath,
    '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nClean.\n'
  )
  reconcileRunStatus(srcRun.clientRequestId)

  // Uncheck failed antigravity -> only codex remains
  const cfgSkipped = structuredClone(cfgZero)
  cfgSkipped.reviewers = ['codex']
  let zeroExecuteCount = 0
  const settledZero = runMultiAgentReview({
    workspace: ws,
    config: cfgSkipped,
    catalog,
    clientRequestId: 'req-zero-settle',
    dispatchMode: 'orchestrated',
    now: new Date('2026-01-01T12:05:00.000Z'),
    execute: async () => {
      zeroExecuteCount++
      throw Error('execute MUST NOT be called during zero-rerun settle')
    }
  })
  await tick()
  assert.equal(zeroExecuteCount, 0, 'Zero-rerun settle must launch 0 agent sessions')
  assert.equal(settledZero.dispatchSettled, true)
  assert.equal(settledZero.reportsComplete, true)
  assert.equal(settledZero.gate?.verdict, 'PASS')
  assert.deepEqual(settledZero.carriedForwardSlots?.map(c => c.slotId), ['codex'])
  assert.deepEqual(settledZero.rerunSlots, [])
  assert.equal(settledZero.fixPlan?.executor, 'reviewer', 'Zero-rerun shrinking to 1 slot resolves single-reviewer-direct self-fix')
  assert.equal(settledZero.fixPlan?.reason, 'single-reviewer-direct')
  assert.equal(settledZero.fixPlan?.reviewerFixMode, 'single-self-fix')
  assert.equal(settledZero.fixPlan?.hasIndependentReReview, false)
  assert.ok(settledZero.summaryDocPath && fs.existsSync(settledZero.summaryDocPath))
  assert.ok(settledZero.historyDocPath && fs.existsSync(settledZero.historyDocPath))

  // 2. Architecture mode partial retry copies proposal-brief.md without mutating source
  const cfgArch = createDefaultConfig()
  cfgArch.reviewMode = 'architecture'
  cfgArch.reviewers = ['codex', 'antigravity']
  const archSrc = runMultiAgentReview({
    workspace: ws,
    config: cfgArch,
    catalog,
    clientRequestId: 'req-arch-src',
    mode: 'architecture',
    dispatchMode: 'direct',
    resetRound: true,
    now: new Date('2026-01-01T13:00:00.000Z'),
    execute: async (_bin, args) => {
      if (args.includes('antigravity')) throw Object.assign(Error('fail'), { code: 'ENOENT' })
      return { stdout: replyAccepted('a1'), stderr: '' }
    }
  })
  await tick()
  const briefText = '# Proposal Brief\nEvent-sourced ledger architecture.\n'
  fs.writeFileSync(path.join(archSrc.reportDir, 'proposal-brief.md'), briefText)
  fs.writeFileSync(
    archSrc.launched[0].reportPath,
    '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nArchitecture looks sound.\n'
  )
  reconcileRunStatus(archSrc.clientRequestId)
  const archRetry = runMultiAgentReview({
    workspace: ws,
    config: cfgArch,
    catalog,
    clientRequestId: 'req-arch-retry',
    mode: 'architecture',
    dispatchMode: 'direct',
    now: new Date('2026-01-01T13:05:00.000Z'),
    execute: async () => ({ stdout: replyAccepted('a2'), stderr: '' })
  })
  await tick()
  assert.equal(fs.readFileSync(path.join(archRetry.reportDir, 'proposal-brief.md'), 'utf8'), briefText)
  assert.equal(fs.readFileSync(path.join(archSrc.reportDir, 'proposal-brief.md'), 'utf8'), briefText)

  // 3. Devin hook isolation: carried-forward Devin slot does NOT show up as active when only codex is rerun
  const cfgDevin = createDefaultConfig()
  cfgDevin.reviewers = ['devin', 'codex']
  cfgDevin.agents.devin = { vendor: 'OpenAI', family: 'GPT-5.3 Codex', model: 'gpt-5.3-codex-high' }
  const devinSrc = runMultiAgentReview({
    workspace: ws,
    config: cfgDevin,
    catalog,
    clientRequestId: 'req-devin-src',
    dispatchMode: 'direct',
    resetRound: true,
    now: new Date('2026-01-01T14:00:00.000Z'),
    execute: async (_bin, args) => {
      if (args.includes('codex')) throw Object.assign(Error('fail'), { code: 'ENOENT' })
      return { stdout: replyAccepted('d1'), stderr: '' }
    }
  })
  await tick()
  fs.writeFileSync(
    devinSrc.launched[0].reportPath,
    '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nDevin clean.\n'
  )
  reconcileRunStatus(devinSrc.clientRequestId)
  runMultiAgentReview({
    workspace: ws,
    config: cfgDevin,
    catalog,
    clientRequestId: 'req-devin-retry',
    dispatchMode: 'direct',
    now: new Date('2026-01-01T14:05:00.000Z'),
    execute: async () => ({ stdout: replyAccepted('d2'), stderr: '' })
  })
  await tick()
  assert.equal(getActiveDevinLaunchSlots(ws.workspaceId), null, 'Carried-forward Devin must not appear in getActiveDevinLaunchSlots')
  assert.equal(hasActiveReviewForAgent(ws.workspaceId, 'devin'), false, 'Carried-forward Devin must not keep hasActiveReviewForAgent active')

  // 4. R2 convergence-locked partial retry retains tracked issueIds and O12 verification block
  const cfgR2 = createDefaultConfig()
  cfgR2.reviewers = ['codex', 'antigravity']
  const r1Dir = path.join(path.dirname(devinSrc.reportDir), '20260101T150000Z-r1')
  fs.mkdirSync(r1Dir, { recursive: true })
  fs.writeFileSync(
    path.join(r1Dir, 'codex-review.md'),
    '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\nBug.\n'
  )
  fs.writeFileSync(
    path.join(r1Dir, FINDINGS_LEDGER_FILENAME),
    JSON.stringify({
      schemaVersion: 1,
      runId: '20260101T150000Z-r1',
      round: 1,
      updatedAt: '2026-01-01T15:00:00.000Z',
      entries: [
        {
          issueId: 'RD-001',
          severity: 'high',
          file: 'index.ts',
          line: 1,
          title: 'Missing validation guard',
          firstSeenRound: 1,
          lastSeenRound: 1,
          sources: ['codex'],
          observations: [],
          validity: 'rejected',
          validityActor: 'origin',
          validityReason: 'Validated by caller',
          counterEvidence: 'caller.ts:10 checks input',
          disposition: 'none',
          verification: 'unverified',
          history: []
        }
      ]
    })
  )
  const r2Src = runMultiAgentReview({
    workspace: ws,
    config: cfgR2,
    catalog,
    clientRequestId: 'req-r2-conv-src',
    dispatchMode: 'direct',
    handoffContext: {
      fixedBy: 'codex',
      previousRunId: '20260101T150000Z-r1',
      previousReports: [path.join(r1Dir, 'codex-review.md')],
      fixReportPath: path.join(r1Dir, 'fix-summary-codex.md'),
      originReviewers: ['codex', 'antigravity'],
      nextRound: 2
    },
    now: new Date('2026-01-01T15:05:00.000Z'),
    execute: async (_bin, args) => {
      if (args.includes('antigravity')) throw Object.assign(Error('fail'), { code: 'ENOENT' })
      return { stdout: replyAccepted('r2-1'), stderr: '' }
    }
  })
  await tick()
  fs.writeFileSync(
    r2Src.launched[0].reportPath,
    [
      '<!-- reviewdock-summary {"round":2,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->',
      '```reviewdock-verification',
      '[{"issueId":"RD-001","result":"withdrawn","note":"Confirmed caller guard","evidence":"caller.ts:10 validates input"}]',
      '```'
    ].join('\n')
  )
  const r2SrcReconciled = reconcileRunStatus(r2Src.clientRequestId)!
  assert.equal(r2SrcReconciled.round, 2)
  assert.equal(r2SrcReconciled.convergenceLocked, true)

  const r2Retry = runMultiAgentReview({
    workspace: ws,
    config: cfgR2,
    catalog,
    clientRequestId: 'req-r2-conv-retry',
    dispatchMode: 'direct',
    now: new Date('2026-01-01T15:10:00.000Z'),
    execute: async () => ({ stdout: replyAccepted('r2-2'), stderr: '' })
  })
  await tick()
  assert.equal(r2Retry.round, 2)
  assert.equal(r2Retry.convergenceLocked, true)
  assert.equal(r2Retry.previousRunId, '20260101T150000Z-r1')
  assert.deepEqual(r2Retry.carriedForwardSlots?.map(c => c.slotId), ['codex'])
  assert.deepEqual(r2Retry.rerunSlots, ['antigravity'])
  const r2AgySpec = fs.readFileSync(path.join(r2Retry.reportDir, 'spec-antigravity.md'), 'utf8')
  assert.ok(r2AgySpec.includes('Round 2+ Convergence Lock'))
  assert.ok(r2AgySpec.includes('RD-001'))
  assert.ok(r2AgySpec.includes('caller.ts:10 checks input'))

  // 5. Legacy run without carry-forward fields remains 100% compatible with summary builder & SKILL.md stays pure English
  const legacySummary = buildRunSummaryMarkdown(srcRun, 'en')
  assert.equal(legacySummary.includes('Carried Forward'), false)
  const skillMd = fs.readFileSync(path.resolve('skills/cr/SKILL.md'), 'utf8')
  assert.equal(/[\u4e00-\u9fff]/.test(skillMd), false, 'skills/cr/SKILL.md must stay pure English')
  assert.ok(skillMd.includes('carriedForwardSlots') && skillMd.includes('rerunSlots'))
}))

test('Batch 3.4: Worker RPC exposes live retryPreview on cr.getState & cr.getScopePreview, updates on reviewer/model/code changes, and honors retryScope=missing|all', async () => isolated(async (dir) => {
  const proj = initGitRepo(dir)
  const wsId = 'wt-rpc-retry'
  const showFile = path.join(dir, 'show.json')
  const psFile = path.join(dir, 'ps.json')
  const callLog = path.join(dir, 'calls.jsonl')
  fs.writeFileSync(
    showFile,
    JSON.stringify({ ok: true, result: { worktree: { id: wsId, hostId: 'local', path: proj, kind: 'worktree', name: 'repo', branch: 'feat/retry-missing' } } })
  )
  fs.writeFileSync(
    psFile,
    JSON.stringify({ ok: true, result: { worktrees: [{ worktreeId: wsId, workspaceKind: 'git', path: proj, hostId: 'local' }], truncated: false } })
  )
  fs.writeFileSync(
    process.env.CR_MODEL_SWITCHER_ORCA_BIN!,
    `#!/usr/bin/env python3
import json, sys
args = sys.argv[1:]
with open(${JSON.stringify(callLog)}, 'a') as f: print(json.dumps(args), file=f)
if args[:2] == ['worktree', 'show']:
  print(open(${JSON.stringify(showFile)}).read())
elif args[:2] == ['worktree', 'ps']:
  print(open(${JSON.stringify(psFile)}).read())
elif args[:2] == ['terminal', 'list']:
  print(json.dumps({"ok": True, "result": {"terminals": [], "visualLayouts": []}}))
elif args[:2] == ['agent', 'list']:
  print(json.dumps({"ok": True, "result": {"agents": []}}))
else:
  print(${JSON.stringify(replyAccepted('rpc-sess'))})
`,
    { mode: 0o700 }
  )

  const host = mockHost()
  host.respond('workspace.readContext', { workspaceId: wsId, displayName: 'repo', branch: 'feat/retry-missing', terminals: [] })
  host.respond('workspace.list', {
    workspaces: [{ id: wsId, name: 'repo', kind: 'worktree', branch: 'feat/retry-missing', path: proj, hostId: 'local' }],
    truncated: false
  })

  const worker = await mountWorker(main, { host })
  const initial = await worker.request('cr.getState')
  const withTwo = await worker.request('cr.setReviewers', {
    expectedRevision: initial.revision,
    reviewers: ['codex', 'antigravity']
  })
  const scopeBefore = await worker.request('cr.getScopePreview')
  assert.equal(scopeBefore.retryPreview, undefined)

  // Seed an incomplete managed run in this workspace (codex valid, antigravity failed)
  const seeded = runMultiAgentReview({
    workspace: makeWorkspace(proj, wsId),
    config: withTwo.config,
    catalog: withTwo.catalog,
    clientRequestId: randomUUID(),
    dispatchMode: 'direct',
    now: new Date(),
    execute: async (_bin, args) => {
      if (args.includes('antigravity')) throw Object.assign(Error('fail'), { code: 'ENOENT' })
      return { stdout: replyAccepted('rpc-s1'), stderr: '' }
    }
  })
  await tick()
  fs.writeFileSync(
    seeded.launched[0].reportPath,
    '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nValid.\n'
  )
  reconcileRunStatus(seeded.clientRequestId)

  // cr.getScopePreview & cr.getState report eligible partial retry preview
  const previewRetry = await worker.request('cr.getScopePreview')
  assert.equal(previewRetry.retryPreview?.eligible, true)
  assert.deepEqual(previewRetry.retryPreview?.carriedForwardSlots, ['codex'])
  assert.deepEqual(previewRetry.retryPreview?.rerunSlots, ['antigravity'])

  const snapRetry = await worker.request('cr.getState')
  assert.equal(snapRetry.retryPreview?.eligible, true)
  assert.deepEqual(snapRetry.retryPreview?.carriedForwardSlots, ['codex'])
  assert.deepEqual(snapRetry.retryPreview?.rerunSlots, ['antigravity'])

  // Unchecking failed antigravity updates snap.retryPreview to zero-rerun settle immediately!
  const snapSkipped = await worker.request('cr.toggleReviewer', {
    expectedRevision: snapRetry.revision,
    agent: 'antigravity'
  })
  assert.equal(snapSkipped.retryPreview?.eligible, true)
  assert.equal(snapSkipped.retryPreview?.zeroRerunSettle, true)
  assert.deepEqual(snapSkipped.retryPreview?.carriedForwardSlots, ['codex'])
  assert.deepEqual(snapSkipped.retryPreview?.rerunSlots, [])

  // Re-enable antigravity, then edit code -> cr.getScopePreview detects baseline-changed!
  const snapRestored = await worker.request('cr.toggleReviewer', {
    expectedRevision: snapSkipped.revision,
    agent: 'antigravity'
  })
  fs.writeFileSync(path.join(proj, 'index.ts'), 'export const value = 999\n')
  const previewDrift = await worker.request('cr.getScopePreview')
  assert.equal(previewDrift.retryPreview?.eligible, false)
  assert.equal(previewDrift.retryPreview?.fallbackReason, 'baseline-changed')

  // Restore original code & invoke cr.runReview with explicit retryScope: 'all'
  fs.writeFileSync(path.join(proj, 'index.ts'), 'export const value = 2\n')
  const previewBack = await worker.request('cr.getScopePreview')
  assert.equal(previewBack.retryPreview?.eligible, true)
  await assert.rejects(
    worker.request('cr.runReview', {
      clientRequestId: randomUUID(),
      expectedRevision: snapRestored.revision,
      retryScope: 'invalid' as 'missing'
    }),
    /Invalid retryScope/
  )
  const fullRetry = await worker.request('cr.runReview', {
    clientRequestId: randomUUID(),
    expectedRevision: snapRestored.revision,
    expectedScopeToken: previewBack.scopeToken,
    retryScope: 'all'
  })
  assert.equal(fullRetry.retryScope, 'all')
  assert.equal(fullRetry.retryFallbackReason, 'forced-all')
  assert.equal(fullRetry.carriedForwardSlots, undefined)
  assert.deepEqual(fullRetry.rerunSlots, ['codex', 'antigravity'])
}))
