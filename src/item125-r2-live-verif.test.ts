import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { mockHost, mountWorker } from 'orca/testing'
import { discoverCatalog } from './catalog'
import { createDefaultConfig } from './config'
import { clusterStructuredFindings } from './findings'
import type { CrFindingsLedger, CrReviewLaunchResult, CrStructuredFinding } from './protocol'
import {
  buildOrReconcileFindingsLedger,
  buildReviewSpecMarkdown,
  clearRoundIndexCache,
  evaluateGate,
  latestWorkspaceRun,
  recomputeRunDedupedFindings,
  reconcileExternalRunState,
  runMultiAgentReview,
  writeFindingsLedger,
  type FocusedWorkspaceInfo
} from './review-runner'
import { isRunConvergenceLocked, runRequiresCoverageDeclaration } from './runner/gate'
import * as workerMod from './worker'
const { buildWatcherRunSignature } = workerMod

async function isolated(fn: (dir: string, repo: string) => Promise<void> | void): Promise<void> {
  const prevHome = process.env.HOME
  const prevReports = process.env.CR_MODEL_SWITCHER_REPORTS_DIR
  const prevConfig = process.env.CR_MODEL_SWITCHER_CONFIG_PATH
  const prevCache = process.env.CR_MODEL_SWITCHER_CACHE_HOME
  const prevCeiling = process.env.GIT_CEILING_DIRECTORIES
  const prevStability = process.env.CR_MODEL_SWITCHER_REPORT_STABILITY_MS
  const prevWatchInterval = process.env.CR_MODEL_SWITCHER_ACTIVE_WATCH_MS

  const dir = fs.realpathSync(fs.mkdtempSync(path.join(process.cwd(), '.cr-item125-')))
  const repo = path.join(dir, 'sample-app')
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true })
  fs.writeFileSync(path.join(repo, 'src', 'health.ts'), 'export function checkHealth() { return true }\n')
  fs.writeFileSync(path.join(repo, 'src', 'auth.ts'), 'export function verifyToken(t: string) { return t.length > 0 }\n')
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repo, stdio: 'ignore' })
  execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' })

  process.env.GIT_CEILING_DIRECTORIES = process.cwd()
  process.env.CR_MODEL_SWITCHER_REPORT_STABILITY_MS = '0'
  process.env.CR_MODEL_SWITCHER_ACTIVE_WATCH_MS = '30'
  process.env.HOME = dir
  process.env.CR_MODEL_SWITCHER_REPORTS_DIR = path.join(dir, 'reports')
  process.env.CR_MODEL_SWITCHER_CONFIG_PATH = path.join(dir, 'cr-models.json')
  process.env.CR_MODEL_SWITCHER_CACHE_HOME = path.join(dir, 'cache')
  clearRoundIndexCache()

  try {
    await fn(dir, repo)
  } finally {
    clearRoundIndexCache()
    if (prevHome === undefined) delete process.env.HOME
    else process.env.HOME = prevHome
    if (prevReports === undefined) delete process.env.CR_MODEL_SWITCHER_REPORTS_DIR
    else process.env.CR_MODEL_SWITCHER_REPORTS_DIR = prevReports
    if (prevConfig === undefined) delete process.env.CR_MODEL_SWITCHER_CONFIG_PATH
    else process.env.CR_MODEL_SWITCHER_CONFIG_PATH = prevConfig
    if (prevCache === undefined) delete process.env.CR_MODEL_SWITCHER_CACHE_HOME
    else process.env.CR_MODEL_SWITCHER_CACHE_HOME = prevCache
    if (prevCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES
    else process.env.GIT_CEILING_DIRECTORIES = prevCeiling
    if (prevStability === undefined) delete process.env.CR_MODEL_SWITCHER_REPORT_STABILITY_MS
    else process.env.CR_MODEL_SWITCHER_REPORT_STABILITY_MS = prevStability
    if (prevWatchInterval === undefined) delete process.env.CR_MODEL_SWITCHER_ACTIVE_WATCH_MS
    else process.env.CR_MODEL_SWITCHER_ACTIVE_WATCH_MS = prevWatchInterval
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

function makeWorkspace(repo: string): FocusedWorkspaceInfo {
  return {
    workspaceId: 'ws-sample-app',
    project: 'sample-app',
    displayName: 'sample-app',
    kind: 'worktree',
    path: repo,
    branch: 'main',
    hostId: 'local'
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

test('Item #125 Bug 1: clusterStructuredFindings coalesces identical normalized issueId across slots', () => {
  const findings: CrStructuredFinding[] = [
    {
      id: 'f-a',
      issueId: ' rd-008 ',
      severity: 'medium',
      file: 'src/health.ts',
      line: 116,
      title: 'Health probe ignores timeout budget',
      evidence: 'Slot 1 R2 verification evidence',
      sources: ['antigravity'],
      status: 'open'
    },
    {
      id: 'f-b',
      issueId: 'RD-008',
      severity: 'high',
      file: 'src/health.ts',
      line: 118,
      title: 'Timeout budget still missing in health check',
      detail: 'Deadline is never propagated to dialer',
      sources: ['codex'],
      status: 'open'
    },
    {
      id: 'f-c',
      issueId: 'RD-009',
      severity: 'medium',
      file: 'src/health.ts',
      line: 117,
      title: 'Distinct adjacent issue with its own issueId',
      sources: ['codex'],
      status: 'open'
    }
  ]

  const clusters = clusterStructuredFindings(findings)
  assert.equal(clusters.length, 2, 'Same normalized issueId must merge; distinct explicit issueIds must stay separate')
  const rd008 = clusters.find(c => c.representative.issueId === 'RD-008')
  assert.ok(rd008, 'RD-008 cluster exists')
  assert.deepEqual(rd008!.representative.sources.slice().sort(), ['antigravity', 'codex'])
  assert.equal(rd008!.representative.severity, 'high', 'Highest severity wins when merging identical issueId')
  assert.equal(rd008!.representative.evidence, 'Slot 1 R2 verification evidence')
  assert.equal(rd008!.representative.detail, 'Deadline is never propagated to dialer')
})

test('Item #125 Bug 1 + Bug 2: external R2 mid-run surfaces not_fixed/regressed verification items without writing ledger or false coverage warning', async () => isolated(async (_dir, repo) => {
  const ws = makeWorkspace(repo)
  const catalog = discoverCatalog(true)
  const cfg = createDefaultConfig()
  cfg.reviewMode = 'architecture'
  cfg.reviewScope = 'full-repo'
  cfg.reviewers = ['antigravity', 'codex']
  cfg.reviewPolicy.maxRounds = 3
  cfg.reviewPolicy.autoFixAndReReview = true
  cfg.reviewPolicy.allowDirectFixAndReReview = true
  cfg.reviewPolicy.fixWithReviewer = false
  cfg.reviewPolicy.autoCloseCompletedSessions = false

  const r1 = await new Promise<CrReviewLaunchResult>((resolve) => {
    runMultiAgentReview({
      workspace: ws,
      config: cfg,
      catalog,
      clientRequestId: `item125-r1-${randomUUID()}`,
      mode: 'architecture',
      scope: 'full-repo',
      dispatchMode: 'orchestrated',
      resetRound: true,
      now: new Date(Date.now() - 20_000),
      onSettled: resolve,
      execute: async (_cmd, args) => {
        if (args[0] === 'agent' && args[1] === 'list') {
          return { stdout: JSON.stringify({ ok: true, result: { agents: [{ agent: 'codex', sessionId: 'sess-origin-1', state: 'idle' }] } }), stderr: '' }
        }
        return { stdout: JSON.stringify({ ok: true, result: { handle: 'orca_session_id:sess-origin-1', outcome: { kind: 'structured' } } }), stderr: '' }
      }
    })
  })

  const r1Ledger = buildOrReconcileFindingsLedger({
    runId: r1.runId,
    round: 1,
    reports: [
      {
        slotId: 'antigravity',
        parsed: true,
        findings: [
          { id: 'r1-1', severity: 'high', file: 'src/auth.ts', line: 42, title: 'Token signature skip on empty issuer', evidence: 'auth.ts:42 accepts empty issuer', sources: ['antigravity'], status: 'open' },
          { id: 'r1-2', severity: 'medium', file: 'src/health.ts', line: 116, title: 'Health probe ignores timeout budget', evidence: 'health.ts:116 awaits unbounded socket', sources: ['antigravity'], status: 'open' }
        ]
      }
    ],
    nowIso: '2026-12-25T18:00:00.000Z'
  })
  writeFindingsLedger(r1.reportDir, r1Ledger)
  assert.equal(r1Ledger.entries.length, 2)
  const rd001 = r1Ledger.entries.find(e => e.file === 'src/auth.ts')!.issueId
  const rd002 = r1Ledger.entries.find(e => e.file === 'src/health.ts')!.issueId

  // Create external Round 2 directory with convergenceLocked: true in .external-state.json
  const bucketDir = path.dirname(r1.reportDir)
  const r2RunId = `${new Date(Date.now() + 2000).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}-r2`
  const r2Dir = path.join(bucketDir, r2RunId)
  fs.mkdirSync(r2Dir, { recursive: true })
  fs.writeFileSync(
    path.join(r2Dir, 'coordinator-state.json'),
    JSON.stringify({
      schemaVersion: 1,
      runId: r2RunId,
      round: 2,
      maxRounds: 3,
      projectDir: repo,
      previousRunId: r1.runId,
      reviewMode: 'architecture',
      phase: 'collecting',
      expectedReviewers: ['antigravity', 'codex'],
      dispatches: [
        { agent: 'antigravity', dispatchId: 'ctx_ag', status: 'completed', workerMode: 'structured' },
        { agent: 'codex', dispatchId: 'ctx_cx', status: 'dispatched', workerMode: 'structured' }
      ],
      updatedAt: Date.now()
    }, null, 2)
  )
  fs.writeFileSync(
    path.join(r2Dir, '.external-state.json'),
    JSON.stringify({ convergenceLocked: true, previousBlockingCount: 2 }, null, 2)
  )
  fs.writeFileSync(
    path.join(r2Dir, 'antigravity-review.md'),
    [
      '<!-- reviewdock-summary {"round":2,"verdict":"BLOCKED","high":0,"medium":1,"low":0,"info":0} -->',
      '# Round 2 Verification',
      '```reviewdock-findings',
      '[]',
      '```',
      '```reviewdock-verification',
      JSON.stringify([
        { issueId: rd001, status: 'fixed', note: 'Issuer check verified in src/auth.ts' },
        { issueId: rd002, status: 'not_fixed', note: 'Socket wait still lacks deadline', evidence: 'src/health.ts:116 still calls connect() without timeout' }
      ]),
      '```'
    ].join('\n') + '\n'
  )

  const synth = latestWorkspaceRun(ws, cfg.reviewPolicy)!
  assert.ok(synth, 'External R2 run must be synthesized')
  assert.equal(synth.runId, r2RunId)
  assert.equal(synth.round, 2)
  assert.equal(synth.reviewMode, 'architecture')
  assert.equal(synth.convergenceLocked, true)
  assert.equal(fs.existsSync(path.join(r2Dir, 'findings-ledger.json')), false, 'Pure synthesis must not write findings-ledger.json mid-run')

  // Bug 1 assertions on pure synthesis & reconcileExternalRunState (1/2 ready)
  assert.equal(synth.dedupedFindings?.length, 1, 'Only not_fixed RD-002 should surface mid-run (fixed RD-001 omitted)')
  assert.equal(synth.dedupedFindings![0].issueId, rd002)
  assert.equal(synth.dedupedFindings![0].severity, 'medium')
  assert.equal(synth.dedupedFindings![0].file, 'src/health.ts')
  assert.equal(synth.dedupedFindings![0].line, 116)
  assert.equal(synth.dedupedFindings![0].title, 'Health probe ignores timeout budget')
  assert.equal(synth.dedupedFindings![0].evidence, 'src/health.ts:116 still calls connect() without timeout')
  assert.deepEqual(synth.dedupedFindings![0].sources, ['antigravity'])

  const recMid = reconcileExternalRunState(synth)
  assert.equal(fs.existsSync(path.join(r2Dir, 'findings-ledger.json')), false, 'reconcileExternalRunState must keep findings-ledger.json unwritten until allTerminal')
  assert.equal(recMid.dedupedFindings?.length, 1)
  assert.equal(recMid.gate?.verdict, 'IN_PROGRESS')
  assert.equal(recMid.gate?.high, 0, 'Must NOT prematurely count still-unverified R1 high blocker mid-run')
  assert.equal(recMid.gate?.medium, 1)
  // Bug 2 assertions: convergence-locked Architecture R2 suppresses full-repo coverage warning
  assert.equal(runRequiresCoverageDeclaration(recMid), false)
  assert.equal(recMid.gate?.coverageStatus, 'notApplicable')

  // Reviewer 2 also marks rd002 as not_fixed (case-insensitive) AND marks rd001 as regressed -> coalesces cleanly
  fs.writeFileSync(
    path.join(r2Dir, 'codex-review.md'),
    [
      '<!-- reviewdock-summary {"round":2,"verdict":"BLOCKED","high":1,"medium":1,"low":0,"info":0} -->',
      '# Round 2 Verification',
      '```reviewdock-findings',
      '[]',
      '```',
      '```reviewdock-verification',
      JSON.stringify([
        { issueId: rd001, result: 'regressed', note: 'Fallback path re-introduced empty issuer bypass', evidence: 'src/auth.ts:48 bypasses issuer check' },
        { issueId: rd002.toLowerCase(), result: 'not_fixed', note: 'Confirmed missing timeout' }
      ]),
      '```'
    ].join('\n') + '\n'
  )
  const recDone = reconcileExternalRunState(latestWorkspaceRun(ws, cfg.reviewPolicy)!)
  assert.equal(recDone.dedupedFindings?.length, 2)
  const mergedRd002 = recDone.dedupedFindings!.find(f => f.issueId === rd002)!
  assert.deepEqual(mergedRd002.sources.slice().sort(), ['antigravity', 'codex'])
  const regressedRd001 = recDone.dedupedFindings!.find(f => f.issueId === rd001)!
  assert.equal(regressedRd001.severity, 'high')
  assert.equal(regressedRd001.file, 'src/auth.ts')
  assert.equal(regressedRd001.evidence, 'src/auth.ts:48 bypasses issuer check')
  assert.equal(recDone.gate?.coverageStatus, 'notApplicable')
}))

test('Item #125 Bug 1: in-place round-2/previous-ledger.json lookup, graceful missing-ledger fallback, and path-traversal rejection', async () => isolated(async (dir, repo) => {
  const runDir = path.join(dir, 'reports', 'sample-app', '20261225T190000Z-inplace')
  const round2Dir = path.join(runDir, 'round-2')
  fs.mkdirSync(round2Dir, { recursive: true })
  const prevLedger: CrFindingsLedger = {
    schemaVersion: 1,
    runId: '20261225T190000Z-inplace',
    round: 1,
    updatedAt: '2026-12-25T18:00:00.000Z',
    entries: [
      {
        issueId: 'RD-004',
        severity: 'high',
        file: 'src/auth.ts',
        line: 10,
        title: 'Unchecked session expiry',
        evidence: 'R1 evidence',
        firstSeenRound: 1,
        lastSeenRound: 1,
        sources: ['codex'],
        observations: [],
        validity: 'disputed',
        disposition: 'none',
        verification: 'unverified',
        history: []
      }
    ]
  }
  fs.writeFileSync(path.join(round2Dir, 'previous-ledger.json'), JSON.stringify(prevLedger, null, 2))
  const reportPath = path.join(round2Dir, 'codex-review.md')
  fs.writeFileSync(
    reportPath,
    [
      '<!-- reviewdock-summary {"round":2,"verdict":"BLOCKED","high":1,"medium":1,"low":0,"info":0} -->',
      '```reviewdock-findings',
      '[]',
      '```',
      '```reviewdock-verification',
      JSON.stringify([
        { issueId: 'RD-004', result: 'upheld', note: 'Expiry check is still missing on refresh path', evidence: 'src/auth.ts:12' },
        { issueId: 'RD-099', result: 'regressed', note: 'New regression without prior ledger entry' },
        { issueId: 'RD-005', result: 'withdrawn', note: 'False positive', evidence: 'Verified safe' }
      ]),
      '```'
    ].join('\n') + '\n'
  )

  const run = {
    runId: '20261225T190000Z-inplace',
    revision: 1,
    clientRequestId: 'req-inplace-125',
    round: 2,
    manualContinueRound: 2,
    previousRunId: '../escape-attempt',
    startedAt: Date.now(),
    reportDir: runDir,
    project: 'sample-app',
    workspaceId: 'ws-sample-app',
    workspacePath: repo,
    dispatchSettled: true,
    hostId: 'local',
    kind: 'worktree',
    branch: 'main',
    focus: '',
    maxRounds: 3,
    allowDirectFixAndReReview: true,
    allowPassAtMaxRoundsWithoutMediumOrHigh: true,
    autoCloseCompletedSessions: false,
    selectionSource: 'configured',
    authorizedSubstitutes: [],
    expected: ['codex', 'claude'],
    actual: ['codex'],
    failed: [],
    reportsComplete: false,
    launched: [
      { agent: 'codex', status: 'accepted', stage: 'reportReady', requested: {}, effective: {}, reportPath },
      { agent: 'claude', status: 'accepted', stage: 'promptDelivered', requested: {}, effective: {}, reportPath: path.join(round2Dir, 'claude-review.md') }
    ]
  } as CrReviewLaunchResult

  const deduped = recomputeRunDedupedFindings(run)
  assert.equal(deduped.length, 2, 'upheld RD-004 and fallback regressed RD-099 surface; withdrawn RD-005 omitted')
  const rd004 = deduped.find(f => f.issueId === 'RD-004')!
  assert.equal(rd004.severity, 'high')
  assert.equal(rd004.file, 'src/auth.ts')
  assert.equal(rd004.line, 10)
  assert.equal(rd004.title, 'Unchecked session expiry')
  assert.equal(rd004.evidence, 'src/auth.ts:12')
  const rd099 = deduped.find(f => f.issueId === 'RD-099')!
  assert.equal(rd099.severity, 'medium', 'Fallback severity defaults to medium when prior metadata is unavailable')
  assert.ok(rd099.title.includes('RD-099'))
}))

test('Item #125 Bug 2: gate, spec, and reconcileExternalRunState suppress coverage warnings on R2+ convergence lock while preserving R1 full-repo enforcement', async () => isolated(async (dir, repo) => {
  // 1. Round 1 full-repo (code & architecture) still enforce coverage declarations
  const r1Code = {
    round: 1,
    maxRounds: 2,
    reviewMode: 'code' as const,
    reviewScope: 'full-repo' as const,
    allowPassAtMaxRoundsWithoutMediumOrHigh: true,
    dispatchSettled: true,
    launched: [
      { agent: 'codex' as const, status: 'accepted' as const, stage: 'reportReady' as const, requested: {}, effective: {}, reportPath: '', findings: { parsed: true, verdict: 'pass' as const, high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0 } }
    ]
  }
  assert.equal(runRequiresCoverageDeclaration(r1Code), true)
  assert.equal(evaluateGate(r1Code).coverageStatus, 'undeclared')

  const r1Arch = {
    ...r1Code,
    reviewMode: 'architecture' as const,
    resolvedScopeSummary: 'architecture-baseline (main@abc1234)'
  }
  assert.equal(runRequiresCoverageDeclaration(r1Arch), true)
  assert.equal(evaluateGate(r1Arch).coverageStatus, 'undeclared')

  // 2. Round 2 convergence-locked (code & architecture, even without fixPlan hydrated) suppresses coverage
  const r2CodeLocked = {
    ...r1Code,
    round: 2,
    previousRunId: '20261225T170000Z-r1',
    convergenceLocked: true
  }
  assert.equal(isRunConvergenceLocked(r2CodeLocked), true)
  assert.equal(runRequiresCoverageDeclaration(r2CodeLocked), false)
  assert.equal(evaluateGate(r2CodeLocked).coverageStatus, 'notApplicable')

  const r2ArchLockedNoFixPlan = {
    ...r1Arch,
    round: 2,
    previousRunId: '20261225T170000Z-r1',
    convergenceLocked: true
  }
  assert.equal(isRunConvergenceLocked(r2ArchLockedNoFixPlan), true, 'Explicit convergenceLocked: true honored for architecture mode even without fixPlan')
  assert.equal(runRequiresCoverageDeclaration(r2ArchLockedNoFixPlan), false)
  assert.equal(evaluateGate(r2ArchLockedNoFixPlan).coverageStatus, 'notApplicable')

  // 3. Architecture R2 convergence-locked spec must NOT emit reviewdock-coverage instructions (R1 still does)
  const baseRunForSpec = {
    runId: '20261225T181827Z-r2',
    revision: 1,
    clientRequestId: 'req-spec-125',
    round: 2,
    maxRounds: 3,
    startedAt: Date.now(),
    reportDir: path.join(dir, 'reports', 'sample-app', '20261225T181827Z-r2'),
    project: 'sample-app',
    workspaceId: 'ws-sample-app',
    workspacePath: repo,
    dispatchSettled: true,
    hostId: 'local',
    kind: 'worktree',
    branch: 'main',
    focus: '',
    reviewMode: 'architecture' as const,
    reviewScope: 'full-repo' as const,
    allowDirectFixAndReReview: true,
    autoFixAndReReview: true,
    allowPassAtMaxRoundsWithoutMediumOrHigh: true,
    autoCloseCompletedSessions: false,
    selectionSource: 'configured' as const,
    authorizedSubstitutes: [],
    expected: ['antigravity', 'codex'],
    actual: [],
    failed: [],
    reportsComplete: false,
    launched: []
  } as CrReviewLaunchResult

  const r1ArchSpec = buildReviewSpecMarkdown(
    'antigravity',
    { ...baseRunForSpec, round: 1 },
    'Scope mode: architecture · full-repo',
    path.join(baseRunForSpec.reportDir, 'antigravity-review.md'),
    'en'
  )
  assert.equal(r1ArchSpec.includes('```reviewdock-coverage'), true, 'Round 1 architecture full-repo spec still requires reviewdock-coverage')

  const r2ArchSpec = buildReviewSpecMarkdown(
    'antigravity',
    { ...baseRunForSpec, round: 2, previousRunId: '20261225T170000Z-r1', convergenceLocked: true },
    'Scope mode: architecture · full-repo',
    path.join(baseRunForSpec.reportDir, 'antigravity-review.md'),
    'en',
    undefined,
    {
      sameScopeConfirmed: true,
      previousRunId: '20261225T170000Z-r1',
      previousReports: [path.join(dir, 'reports', 'sample-app', '20261225T170000Z-r1', 'antigravity-review.md')]
    }
  )
  assert.equal(r2ArchSpec.includes('```reviewdock-coverage'), false, 'Round 2 convergence-locked architecture spec must NOT request reviewdock-coverage')

  // 4. reconcileExternalRunState re-copies sidecar.convergenceLocked & sidecar.previousBlockingCount
  const extDir = path.join(dir, 'reports', 'sample-app', '20261225T191900Z-r2')
  fs.mkdirSync(extDir, { recursive: true })
  fs.writeFileSync(
    path.join(extDir, '.external-state.json'),
    JSON.stringify({ convergenceLocked: true, previousBlockingCount: 9 }, null, 2)
  )
  const extReconciled = reconcileExternalRunState({
    ...baseRunForSpec,
    runId: '20261225T191900Z-r2',
    clientRequestId: 'external-sidecar-check',
    reportDir: extDir,
    convergenceLocked: undefined,
    previousBlockingCount: undefined,
    launched: [
      { agent: 'antigravity', status: 'accepted', stage: 'promptDelivered', requested: {}, effective: {}, reportPath: path.join(extDir, 'antigravity-review.md') }
    ]
  })
  assert.equal(extReconciled.convergenceLocked, true)
  assert.equal(extReconciled.previousBlockingCount, 9)
}))

test('Item #125 worker watcher signature & live push detect verification votes, issueId, coverageStatus, and convergenceLocked', async () => isolated(async (_dir, repo) => {
  const baseRun = {
    runId: '20261225T200000Z-sig',
    revision: 1,
    clientRequestId: 'req-sig-125',
    round: 2,
    maxRounds: 3,
    startedAt: Date.now(),
    reportDir: path.join(process.env.CR_MODEL_SWITCHER_REPORTS_DIR!, 'sample-app', '20261225T200000Z-sig'),
    project: 'sample-app',
    workspaceId: 'ws-sample-app',
    workspacePath: repo,
    dispatchSettled: true,
    hostId: 'local',
    kind: 'worktree',
    branch: 'main',
    focus: '',
    reviewMode: 'architecture',
    reviewScope: 'full-repo',
    allowDirectFixAndReReview: true,
    allowPassAtMaxRoundsWithoutMediumOrHigh: true,
    autoCloseCompletedSessions: false,
    selectionSource: 'configured',
    authorizedSubstitutes: [],
    expected: ['antigravity', 'codex'],
    actual: [],
    failed: [],
    reportsComplete: false,
    launched: [],
    dedupedFindings: [{ id: 'f1', severity: 'medium', title: 'Probe timeout', sources: ['antigravity'], status: 'open' }],
    findingsLedger: {
      schemaVersion: 1,
      runId: '20261225T200000Z-sig',
      round: 2,
      updatedAt: '2026-12-25T20:00:00.000Z',
      entries: [
        {
          issueId: 'RD-008',
          severity: 'medium',
          title: 'Probe timeout',
          firstSeenRound: 1,
          lastSeenRound: 1,
          sources: ['antigravity'],
          observations: [],
          validity: 'confirmed',
          disposition: 'fixed',
          verification: 'failed',
          verifications: [{ slotId: 'antigravity', round: 2, result: 'not_fixed', at: '2026-12-25T20:00:00.000Z' }],
          history: []
        }
      ]
    },
    gate: {
      verdict: 'IN_PROGRESS',
      reason: 'active',
      high: 0,
      medium: 1,
      low: 0,
      info: 0,
      blocking: 1,
      advisory: 0,
      total: 1,
      parsedCount: 1,
      coverageStatus: 'undeclared',
      reportsComplete: false,
      anyBlockedVerdict: true,
      needsNextRound: false,
      nextRound: 2,
      canAutoPass: true
    }
  } as CrReviewLaunchResult

  const sig0 = buildWatcherRunSignature(baseRun)
  const sigIssueId = buildWatcherRunSignature({
    ...structuredClone(baseRun),
    dedupedFindings: [{ id: 'f1', issueId: 'RD-008', severity: 'medium', title: 'Probe timeout', sources: ['antigravity'], status: 'open' }]
  })
  assert.notEqual(sigIssueId, sig0, 'dedupSig must reflect issueId')

  const withSecondVote = structuredClone(baseRun)
  withSecondVote.findingsLedger!.entries[0].verifications!.push({
    slotId: 'codex',
    round: 2,
    result: 'not_fixed',
    at: '2026-12-25T20:01:00.000Z'
  })
  assert.notEqual(buildWatcherRunSignature(withSecondVote), sig0, 'ledgerSig must reflect additional verification votes even when entry.verification stays failed')

  const withCoverageChanged = structuredClone(baseRun)
  withCoverageChanged.gate!.coverageStatus = 'notApplicable'
  assert.notEqual(buildWatcherRunSignature(withCoverageChanged), sig0, 'gateSig must reflect coverageStatus')

  const withConvLocked = structuredClone(baseRun)
  withConvLocked.convergenceLocked = true
  assert.notEqual(buildWatcherRunSignature(withConvLocked), sig0, 'watcher signature must reflect convergenceLocked')

  // Real mountWorker end-to-end live push when Slot 1 finishes an external R2 run with not_fixed RD-008
  const ws = makeWorkspace(repo)
  const catalog = discoverCatalog(true)
  const cfg = createDefaultConfig()
  cfg.reviewMode = 'architecture'
  cfg.reviewScope = 'full-repo'
  cfg.reviewers = ['antigravity', 'codex']
  cfg.reviewPolicy.autoFixAndReReview = true
  cfg.reviewPolicy.allowDirectFixAndReReview = true
  cfg.reviewPolicy.autoCloseCompletedSessions = false

  const r1 = await new Promise<CrReviewLaunchResult>((resolve) => {
    runMultiAgentReview({
      workspace: ws,
      config: cfg,
      catalog,
      clientRequestId: `item125-worker-r1-${randomUUID()}`,
      mode: 'architecture',
      scope: 'full-repo',
      dispatchMode: 'orchestrated',
      resetRound: true,
      now: new Date(Date.now() - 20_000),
      onSettled: resolve,
      execute: async (_cmd, args) => {
        if (args[0] === 'agent' && args[1] === 'list') {
          return { stdout: JSON.stringify({ ok: true, result: { agents: [{ agent: 'codex', sessionId: 'sess-origin-w', state: 'idle' }] } }), stderr: '' }
        }
        return { stdout: JSON.stringify({ ok: true, result: { handle: 'orca_session_id:sess-origin-w', outcome: { kind: 'structured' } } }), stderr: '' }
      }
    })
  })
  writeFindingsLedger(r1.reportDir, {
    schemaVersion: 1,
    runId: r1.runId,
    round: 1,
    updatedAt: '2026-12-25T18:00:00.000Z',
    entries: [
      {
        issueId: 'RD-008',
        severity: 'medium',
        file: 'src/health.ts',
        line: 116,
        title: 'Health probe ignores timeout budget',
        evidence: 'R1 evidence',
        firstSeenRound: 1,
        lastSeenRound: 1,
        sources: ['antigravity'],
        observations: [],
        validity: 'confirmed',
        disposition: 'fixed',
        verification: 'unverified',
        history: []
      }
    ]
  })
  const r2RunId = `${new Date(Date.now() + 2000).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}-r2`
  const r2Dir = path.join(path.dirname(r1.reportDir), r2RunId)
  fs.mkdirSync(r2Dir, { recursive: true })
  fs.writeFileSync(
    path.join(r2Dir, 'coordinator-state.json'),
    JSON.stringify({
      schemaVersion: 1,
      runId: r2RunId,
      round: 2,
      maxRounds: 3,
      projectDir: repo,
      previousRunId: r1.runId,
      reviewMode: 'architecture',
      phase: 'collecting',
      expectedReviewers: ['antigravity', 'codex'],
      updatedAt: Date.now()
    }, null, 2)
  )
  fs.writeFileSync(path.join(r2Dir, '.external-state.json'), JSON.stringify({ convergenceLocked: true }, null, 2))

  const host = mockHost()
  host.respond('workspace.getFocused', { workspaceId: ws.workspaceId, displayName: ws.displayName, kind: ws.kind, path: repo, branch: ws.branch, hostId: 'local' })
  host.respond('workspace.readContext', { workspaceId: ws.workspaceId, displayName: ws.displayName, branch: ws.branch, terminals: [] })
  host.respond('workspace.list', { workspaces: [{ id: ws.workspaceId, name: ws.displayName, kind: ws.kind, branch: ws.branch, path: repo, hostId: 'local' }], truncated: false })

  const worker = await mountWorker(workerMod, { host })
  try {
    const initial = await worker.request('cr.getLatestRun') as CrReviewLaunchResult | null
    assert.ok(initial && initial.runId === r2RunId)
    const postsBefore = worker.posts.filter(p => p.event === 'cr.runChanged').length

    fs.writeFileSync(
      path.join(r2Dir, 'antigravity-review.md'),
      [
        '<!-- reviewdock-summary {"round":2,"verdict":"BLOCKED","high":0,"medium":1,"low":0,"info":0} -->',
        '```reviewdock-findings',
        '[]',
        '```',
        '```reviewdock-verification',
        JSON.stringify([{ issueId: 'RD-008', status: 'not_fixed', evidence: 'src/health.ts:116 still unbounded' }]),
        '```'
      ].join('\n') + '\n'
    )

    const deadline = Date.now() + 2000
    let pushed: CrReviewLaunchResult | undefined
    while (Date.now() < deadline) {
      pushed = worker.posts
        .slice(postsBefore)
        .filter(p => p.event === 'cr.runChanged')
        .map(p => p.payload as CrReviewLaunchResult)
        .find(r => r.runId === r2RunId && r.dedupedFindings?.some(f => f.issueId === 'RD-008'))
      if (pushed) break
      await sleep(30)
    }
    assert.ok(pushed, 'Worker watcher must immediately push cr.runChanged with mid-run RD-008 verification finding')
    assert.equal(pushed!.gate?.coverageStatus, 'notApplicable')
    assert.equal(fs.existsSync(path.join(r2Dir, 'findings-ledger.json')), false)
  } finally {
    await worker.deactivate()
  }
}))
