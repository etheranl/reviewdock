import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { mockHost, mountWorker } from 'orca/testing'
import { createDefaultConfig, getConfigPath, readConfigFile, writeConfig } from './config'
import * as main from './worker'
import type { CrCatalog, CrConfig, CrFindingsLedger, CrReviewLaunchResult, SupportedUiLocale } from './protocol'
import {
  buildContinuationCoordinatorSpecMarkdown,
  buildRoundSnapshot,
  buildRunSummaryMarkdown,
  continueFixAndReReview,
  continueNextRound,
  countRemainingActionableBlocking,
  evaluateContinueFixAndReReview,
  evaluateConvergenceHalt,
  evaluateGate,
  getActiveCodexLaunchSlots,
  getActiveDevinLaunchSlots,
  getRunStatus,
  needsMoreCycles,
  planRetryCarryForward,
  readCoordinatorState,
  readFindingsLedger,
  readFrozenRoundSnapshot,
  reapplyFixerPatch,
  reconcileRunStatus,
  resolveNextRound,
  revertFixerPatch,
  runMultiAgentReview,
  setRunFindingDecision,
  stopActiveReview,
  writeCoordinatorState,
  writeRunSummaryArtifacts,
  type FocusedWorkspaceInfo
} from './review-runner'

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
    updatedAt: Date.now()
  }
}

function initGitWorkspace(dir: string): void {
  fs.mkdirSync(dir, { recursive: true })
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' })
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'src', 'auth.ts'), 'export function check(x: any) { return !!x }\n')
  fs.writeFileSync(path.join(dir, 'src', 'api.ts'), 'export function callApi() { return 1 }\n')
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' })
  // Make an uncommitted change so scope is non-empty
  fs.writeFileSync(path.join(dir, 'src', 'auth.ts'), 'export function check(x: any) { return x != null }\n')
}

function makeWorkspace(wsPath: string, id = 'ws-continue-test'): FocusedWorkspaceInfo {
  return {
    workspaceId: id,
    path: wsPath,
    displayName: path.basename(wsPath),
    project: 'demo-app',
    branch: 'main',
    kind: 'worktree',
    hostId: 'local'
  }
}

function withIsolatedEnv<T>(fn: (tmpRoot: string) => Promise<T> | T): Promise<T> {
  const keys = [
    'CR_MODEL_SWITCHER_REPORTS_DIR',
    'CR_MODEL_SWITCHER_CONFIG_PATH',
    'CR_MODEL_SWITCHER_SKIP_DISCOVERY',
    'CR_MODEL_SWITCHER_SKIP_DEVIN_CLI',
    'CR_MODEL_SWITCHER_CACHE_HOME',
    'CR_MODEL_SWITCHER_REPORT_STABILITY_MS'
  ] as const
  const prev: Partial<Record<(typeof keys)[number], string | undefined>> = {}
  for (const k of keys) prev[k] = process.env[k]
  const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(process.cwd(), '.cr-continue-test-')))
  process.env.CR_MODEL_SWITCHER_REPORTS_DIR = path.join(tmpRoot, 'reports')
  process.env.CR_MODEL_SWITCHER_CONFIG_PATH = path.join(tmpRoot, 'cr-models.json')
  process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY = '1'
  process.env.CR_MODEL_SWITCHER_SKIP_DEVIN_CLI = '1'
  process.env.CR_MODEL_SWITCHER_CACHE_HOME = path.join(tmpRoot, 'cache')
  process.env.CR_MODEL_SWITCHER_REPORT_STABILITY_MS = '0'
  return Promise.resolve()
    .then(() => fn(tmpRoot))
    .finally(() => {
      for (const k of keys) {
        if (prev[k] === undefined) delete process.env[k]
        else process.env[k] = prev[k]
      }
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    })
}

function makeBaseSettledRun(overrides: Partial<CrReviewLaunchResult> = {}): CrReviewLaunchResult {
  const now = Date.now()
  return {
    runId: 'run-base-r2',
    revision: 5,
    clientRequestId: 'req-base-r2',
    round: 2,
    maxRounds: 2,
    startedAt: now - 60_000,
    completedAt: now - 5_000,
    project: 'demo-app',
    workspacePath: '/tmp/demo-app',
    dispatchSettled: true,
    ownerPid: process.pid,
    workspaceId: 'ws-1',
    hostId: 'local',
    kind: 'worktree',
    branch: 'main',
    reportDir: '/tmp/reports/demo-app/run-base-r2',
    focus: '',
    reviewMode: 'code',
    allowPassAtMaxRoundsWithoutMediumOrHigh: true,
    autoFixAndReReview: true,
    fixWithReviewer: false,
    allowDirectFixAndReReview: true,
    fixPlan: {
      executor: 'origin',
      agent: 'codex',
      reason: 'ok',
      autoFixRequested: true,
      fixWithReviewerRequested: false,
      hasIndependentReReview: true
    },
    dispatchMode: 'orchestrated',
    selectionSource: 'configured',
    authorizedSubstitutes: [],
    expected: ['codex', 'claude'],
    actual: ['codex', 'claude'],
    failed: [],
    reportsComplete: true,
    launched: [
      {
        agent: 'codex',
        status: 'accepted',
        stage: 'reportReady',
        requested: { model: 'gpt-5.4', effort: 'high' },
        effective: { model: 'gpt-5.4', effort: 'high' },
        reportPath: '/tmp/reports/demo-app/run-base-r2/codex-review.md',
        findings: { parsed: true, verdict: 'blocked', high: 1, medium: 1, low: 0, info: 0, blocking: 2, total: 2, round: 2 }
      },
      {
        agent: 'claude',
        status: 'accepted',
        stage: 'reportReady',
        requested: { model: 'claude-opus-4-6', effort: 'high' },
        effective: { model: 'claude-opus-4-6', effort: 'high' },
        reportPath: '/tmp/reports/demo-app/run-base-r2/claude-review.md',
        findings: { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 1, info: 0, blocking: 0, total: 1, round: 2 }
      }
    ],
    findingsLedger: {
      schemaVersion: 1,
      runId: 'run-base-r2',
      round: 2,
      updatedAt: new Date(now).toISOString(),
      entries: [
        {
          issueId: 'RD-001',
          severity: 'high',
          file: 'src/auth.ts',
          line: 1,
          title: 'Missing null guard',
          firstSeenRound: 1,
          lastSeenRound: 2,
          sources: ['codex'],
          observations: [],
          validity: 'confirmed',
          disposition: 'none',
          verification: 'failed',
          history: []
        },
        {
          issueId: 'RD-002',
          severity: 'medium',
          file: 'src/api.ts',
          line: 1,
          title: 'Unchecked retry timeout',
          firstSeenRound: 1,
          lastSeenRound: 2,
          sources: ['codex'],
          observations: [],
          validity: 'confirmed',
          disposition: 'none',
          verification: 'unverified',
          history: []
        },
        {
          issueId: 'RD-003',
          severity: 'low',
          file: 'src/api.ts',
          line: 1,
          title: 'Minor naming nit',
          firstSeenRound: 1,
          lastSeenRound: 2,
          sources: ['claude'],
          observations: [],
          validity: 'pending',
          disposition: 'none',
          verification: 'unverified',
          history: []
        }
      ]
    },
    ...overrides
  }
}

test('Continue +1 Eligibility Matrix: strict fail-closed invariants for mode, fixPlan, active state, triage, and Lead curation', () => {
  // 1. Eligible: Code mode + fixEnabled + settled at maxRounds + remaining High/Medium > 0
  const eligible = evaluateContinueFixAndReReview(makeBaseSettledRun())
  assert.equal(eligible.eligible, true)
  assert.equal(eligible.reason, 'ok')
  assert.equal(eligible.remainingHigh, 1)
  assert.equal(eligible.remainingMedium, 1)
  assert.equal(eligible.nextRound, 3)
  assert.equal(eligible.nextMaxRounds, 3)

  // 2. Eligible: Convergence-halted before maxRounds (round 2 / 3)
  const convHalted = evaluateContinueFixAndReReview(
    makeBaseSettledRun({
      round: 2,
      maxRounds: 3,
      stopRequestedAt: Date.now() - 1000,
      stopReason: 'convergence_halted',
      convergenceHalted: { reason: 'non-converging', previousRound: 1, previousBlocking: 2, currentBlocking: 2 }
    })
  )
  assert.equal(convHalted.eligible, true)
  assert.equal(convHalted.nextRound, 3)
  assert.equal(convHalted.nextMaxRounds, 3)

  // 3a. Eligible: Writable Architecture mode (autoFix enabled) at maxRounds with H/M remaining
  const archWritableElig = evaluateContinueFixAndReReview(makeBaseSettledRun({ reviewMode: 'architecture' }))
  assert.equal(archWritableElig.eligible, true)
  assert.equal(archWritableElig.reason, 'ok')

  // 3b. Ineligible: Legacy read-only Architecture mode (fixPlan.reason === 'architecture-mode')
  const archLegacyElig = evaluateContinueFixAndReReview(
    makeBaseSettledRun({
      reviewMode: 'architecture',
      autoFixAndReReview: false,
      allowDirectFixAndReReview: false,
      fixPlan: { executor: 'none', reason: 'architecture-mode', autoFixRequested: false, fixWithReviewerRequested: false, hasIndependentReReview: false }
    })
  )
  assert.equal(archLegacyElig.eligible, false)
  assert.equal(archLegacyElig.reason, 'architecture-mode')

  // 4. Ineligible: Bot Home read-only mode
  const botElig = evaluateContinueFixAndReReview(makeBaseSettledRun({ isBotHomeOnly: true }))
  assert.equal(botElig.eligible, false)
  assert.equal(botElig.reason, 'bot-home-readonly')

  // 5. Ineligible: Read-only code run (fixEnabled === false)
  const roElig = evaluateContinueFixAndReReview(
    makeBaseSettledRun({
      autoFixAndReReview: false,
      allowDirectFixAndReReview: false,
      fixPlan: { executor: 'none', reason: 'policy-off', autoFixRequested: false, fixWithReviewerRequested: false, hasIndependentReReview: false }
    })
  )
  assert.equal(roElig.eligible, false)
  assert.equal(roElig.reason, 'fix-disabled')

  // 6. Ineligible: Active / in-progress run
  const activeRun = makeBaseSettledRun()
  activeRun.launched[0].stage = 'promptDelivered'
  activeRun.reportsComplete = false
  const activeElig = evaluateContinueFixAndReReview(activeRun)
  assert.equal(activeElig.eligible, false)
  assert.equal(activeElig.reason, 'run-active')

  // 7. Ineligible: Not yet at maxRounds and not halted (round 1 / 3)
  const earlyElig = evaluateContinueFixAndReReview(makeBaseSettledRun({ round: 1, maxRounds: 3 }))
  assert.equal(earlyElig.eligible, false)
  assert.equal(earlyElig.reason, 'not-settled-at-cap')

  // 8. Ineligible: PASS / Low-only (0 High + Medium)
  const lowOnly = makeBaseSettledRun()
  lowOnly.launched[0].findings = { parsed: true, verdict: 'passWithNotes', high: 0, medium: 0, low: 1, info: 0, blocking: 0, total: 1, round: 2 }
  lowOnly.findingsLedger!.entries = [lowOnly.findingsLedger!.entries[2]]
  const lowElig = evaluateContinueFixAndReReview(lowOnly)
  assert.equal(lowElig.eligible, false)
  assert.equal(lowElig.reason, 'no-blocking-findings')

  // 9. Ineligible: All H/M dismissed or accepted-risk by user
  const userResolved = makeBaseSettledRun()
  userResolved.findingsLedger!.entries[0].validity = 'rejected'
  userResolved.findingsLedger!.entries[0].validityActor = 'user'
  userResolved.findingsLedger!.entries[1].disposition = 'accepted_risk'
  userResolved.findingsLedger!.entries[1].dispositionActor = 'user'
  const userElig = evaluateContinueFixAndReReview(userResolved)
  assert.equal(userElig.eligible, false)
  assert.equal(userElig.reason, 'no-blocking-findings')

  // 10. Ineligible: Lead Reviewer rejected / merged / downgraded all H/M
  const leadCleared = makeBaseSettledRun({ leadReviewer: 'codex' })
  leadCleared.leadConfirmation = { slotId: 'codex', agent: 'codex', phase: 'confirmed', reportPath: '/tmp/lead-confirmation.md' }
  leadCleared.findingsLedger!.leadReviewer = 'codex'
  leadCleared.findingsLedger!.leadConfirmationStatus = 'confirmed'
  leadCleared.findingsLedger!.entries[0].leadDecision = 'rejected'
  leadCleared.findingsLedger!.entries[0].leadRejectionCategory = 'false-positive'
  leadCleared.findingsLedger!.entries[1].leadDecision = 'downgraded'
  leadCleared.findingsLedger!.entries[1].severity = 'low'
  leadCleared.findingsLedger!.entries[1].originalSeverity = 'medium'
  const leadClearedElig = evaluateContinueFixAndReReview(leadCleared)
  assert.equal(leadClearedElig.eligible, false)
  assert.equal(leadClearedElig.reason, 'no-blocking-findings')

  // 11. Ineligible: Unparsed report / user-stopped run (must use Retry instead!)
  const unparsed = makeBaseSettledRun()
  unparsed.launched[0].findings = { parsed: false, verdict: 'unknown', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0 }
  assert.equal(evaluateContinueFixAndReReview(unparsed).eligible, false)
  assert.equal(evaluateContinueFixAndReReview(unparsed).reason, 'incomplete-run')

  const userStopped = makeBaseSettledRun({ stopRequestedAt: Date.now() - 1000, stopReason: 'user' })
  assert.equal(evaluateContinueFixAndReReview(userStopped).eligible, false)
  assert.equal(evaluateContinueFixAndReReview(userStopped).reason, 'incomplete-run')
})

test('In-Place Continue +1 Protocol: keeps cr-models.json untouched, preserves RD-NNN & Lead curation & prior patches, runs POSIX/PowerShell specs, and hard-stops at N+1', async () => {
  await withIsolatedEnv(async (tmpRoot) => {
    const wsPath = path.join(tmpRoot, 'repo')
    initGitWorkspace(wsPath)
    const ws = makeWorkspace(wsPath)
    const catalog = makeTestCatalog()

    // Persist saved config with maxRounds = 2
    const cfg = createDefaultConfig()
    cfg.reviewers = ['codex', 'claude']
    cfg.leadReviewer = 'codex'
    cfg.reviewPolicy.maxRounds = 2
    cfg.reviewPolicy.autoFixAndReReview = true
    cfg.reviewPolicy.fixWithReviewer = false
    writeConfig(cfg, readConfigFile(getConfigPath()).etag, getConfigPath())
    const savedConfigBefore = fs.readFileSync(getConfigPath(), 'utf8')

    // Start managed Round 2 run (simulating settled Round 2 / 2 with remaining blockers + Lead curation + user triage)
    const mockChatExecute = async (_bin: string, args: string[]) => {
      if (args[0] === 'terminal' && args[1] === 'list') {
        return { stdout: JSON.stringify({ ok: true, result: { terminals: [], visualLayouts: [] } }), stderr: '' }
      }
      if (args[0] === 'agent' && args[1] === 'list') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: {
              agents: [{ orcaSessionId: 'sess-origin-1', kind: 'chat', agent: 'codex', state: 'idle', title: 'Feature work' }]
            }
          }),
          stderr: ''
        }
      }
      if (args[0] === 'worktree' && args[1] === 'ps') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: {
              worktrees: [
                {
                  worktreeId: ws.workspaceId,
                  hostId: 'local',
                  path: wsPath,
                  agents: [{ orcaSessionId: 'sess-origin-1', taskTitle: 'Feature work', activity: { listed: true, childOf: null } }]
                }
              ]
            }
          }),
          stderr: ''
        }
      }
      if (args[0] === 'agent' && args[1] === 'send') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: { status: 'accepted', receipt: { requestId: 'req-send-1', orcaSessionId: 'sess-origin-1', delivery: 'delivered' } }
          }),
          stderr: ''
        }
      }
      return { stdout: JSON.stringify({ ok: true, result: {} }), stderr: '' }
    }

    const r2Cfg = structuredClone(cfg)
    r2Cfg.reviewPolicy.maxRounds = 2
    let settledResolve!: () => void
    const settledP = new Promise<void>(r => { settledResolve = r })
    const initialRun = runMultiAgentReview({
      config: r2Cfg,
      workspace: ws,
      catalog,
      clientRequestId: randomUUID(),
      dispatchMode: 'orchestrated',
      execute: mockChatExecute,
      onSettled: () => settledResolve()
    })
    await settledP

    // Simulate Round 2 reaching cap (round=2, maxRounds=2) with a Round 2 fix-origin.patch and remaining High/Medium findings
    const dir = initialRun.reportDir
    fs.writeFileSync(
      path.join(dir, 'codex-review.md'),
      [
        '<!-- reviewdock-summary {"round":2,"verdict":"BLOCKED","high":1,"medium":1,"low":0,"info":0} -->',
        '```reviewdock-findings',
        JSON.stringify([
          { severity: 'high', file: 'src/auth.ts', line: 1, title: 'Null bypass in check()', evidence: 'check(undefined) returns false inconsistently' },
          { severity: 'medium', file: 'src/api.ts', line: 1, title: 'Missing timeout guard', evidence: 'callApi has no abort signal' },
          { severity: 'medium', file: 'src/auth.ts', line: 1, title: 'Duplicate symptom of null bypass', evidence: 'Same root cause' }
        ]),
        '```'
      ].join('\n')
    )
    fs.writeFileSync(
      path.join(dir, 'claude-review.md'),
      [
        '<!-- reviewdock-summary {"round":2,"verdict":"PASS","high":0,"medium":0,"low":1,"info":0} -->',
        '```reviewdock-findings',
        JSON.stringify([{ severity: 'low', file: 'src/api.ts', line: 1, title: 'Advisory style note' }]),
        '```'
      ].join('\n')
    )
    // Make Round 2 cap state on disk
    const metaPath = path.join(dir, 'run-meta.json')
    const rawMeta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as CrReviewLaunchResult
    rawMeta.round = 2
    rawMeta.maxRounds = 2
    fs.writeFileSync(metaPath, JSON.stringify(rawMeta, null, 2))

    // First reconcile to build ledger (RD-001, RD-002, RD-003, RD-004)
    let reconciled = reconcileRunStatus(initialRun.clientRequestId)!
    assert.ok(reconciled.findingsLedger && reconciled.findingsLedger.entries.length >= 3)

    // Write Lead Confirmation curating RD-001 (rank 1), merging RD-003 -> RD-001, confirming RD-002 (rank 2)
    fs.writeFileSync(
      path.join(dir, 'lead-confirmation.md'),
      [
        '# Lead Confirmation',
        '```reviewdock-lead-confirmation',
        JSON.stringify({
          round: 2,
          leadSlotId: 'codex',
          summary: 'Prioritized RD-001 then RD-002; merged RD-003 into RD-001.',
          priorityOrder: ['RD-001', 'RD-002'],
          decisions: [
            { issueId: 'RD-001', decision: 'confirmed', severity: 'high', rank: 1, recommendedFix: 'Add strict typeof check' },
            { issueId: 'RD-002', decision: 'confirmed', severity: 'medium', rank: 2, recommendedFix: 'Pass AbortSignal' },
            { issueId: 'RD-003', decision: 'merged', mergedInto: 'RD-001', reason: 'Duplicate of RD-001' }
          ]
        }),
        '```'
      ].join('\n')
    )
    // Record a Round 2 fix-origin.patch so we can verify it is NEVER overwritten by Round 3!
    const r2PatchPath = path.join(dir, 'fix-origin.patch')
    fs.writeFileSync(r2PatchPath, 'diff --git a/src/api.ts b/src/api.ts\n--- a/src/api.ts\n+++ b/src/api.ts\n@@ -1 +1 @@\n-export function callApi() { return 1 }\n+export function callApi() { return 2 }\n')

    reconciled = reconcileRunStatus(initialRun.clientRequestId)!
    assert.equal(reconciled.leadConfirmation?.phase, 'confirmed')
    assert.equal(reconciled.canContinueFixAndReReview, true)
    assert.equal(reconciled.continueFixEligibility?.remainingHigh, 1)
    assert.equal(reconciled.continueFixEligibility?.remainingMedium, 1)

    // User rejects RD-002 in panel -> remaining should drop to 1 High / 0 Medium (still eligible!)
    const afterUserReject = setRunFindingDecision({
      clientRequestId: initialRun.clientRequestId,
      runId: initialRun.runId,
      round: 2,
      issueId: 'RD-002',
      action: 'rejected',
      reason: 'Intentional sync API'
    })
    assert.equal(afterUserReject.canContinueFixAndReReview, true)
    assert.equal(afterUserReject.continueFixEligibility?.remainingHigh, 1)
    assert.equal(afterUserReject.continueFixEligibility?.remainingMedium, 0)

    const revBefore = afterUserReject.revision

    // Invoke continueFixAndReReview (+1 round: 2 -> 3)!
    const continued = await continueFixAndReReview({
      run: afterUserReject,
      config: readConfigFile(getConfigPath()).config,
      catalog,
      uiLocale: 'zh',
      expectedRevision: revBefore,
      execute: mockChatExecute,
      platform: 'darwin'
    })

    // 1. ~/.orca/cr-models.json MUST BE COMPLETELY UNTOUCHED!
    assert.equal(fs.readFileSync(getConfigPath(), 'utf8'), savedConfigBefore)
    assert.equal(readConfigFile(getConfigPath()).config.reviewPolicy.maxRounds, 2)

    // 2. Same runDir, round=3, maxRounds=3, manualContinueRound=3, manualExtensions audit trail, revision incremented
    assert.equal(continued.reportDir, dir)
    assert.equal(continued.runId, initialRun.runId)
    assert.equal(continued.round, 3)
    assert.equal(continued.maxRounds, 3)
    assert.equal(continued.manualContinueRound, 3)
    assert.ok(continued.revision > revBefore)
    assert.equal(continued.canContinueFixAndReReview, false)
    assert.equal(continued.manualExtensions?.length, 1)
    assert.deepEqual(
      {
        fromRound: continued.manualExtensions![0].fromRound,
        fromMaxRounds: continued.manualExtensions![0].fromMaxRounds,
        toMaxRounds: continued.manualExtensions![0].toMaxRounds,
        remainingHigh: continued.manualExtensions![0].remainingHigh,
        remainingMedium: continued.manualExtensions![0].remainingMedium
      },
      { fromRound: 2, fromMaxRounds: 2, toMaxRounds: 3, remainingHigh: 1, remainingMedium: 0 }
    )
    assert.equal(continued.fixPlanConfirmation?.phase, 'pending')
    assert.deepEqual(continued.fixPlanConfirmation?.confirmers, ['codex'])
    assert.equal(continued.gate?.verdict, 'IN_PROGRESS')
    assert.equal(continued.gate?.reason, 'planConfirming')

    // 3. Convergence halt MUST NOT immediately trip before Round 3 completes
    assert.equal(evaluateConvergenceHalt(continued), undefined)

    // 4. Shared findings-ledger.json preserved RD-NNN, user decision on RD-002, and Lead merge on RD-003!
    const ledgerDuringR3 = readFindingsLedger(dir)!
    assert.equal(ledgerDuringR3.entries.find(e => e.issueId === 'RD-002')?.validityActor, 'user')
    assert.equal(ledgerDuringR3.entries.find(e => e.issueId === 'RD-003')?.leadDecision, 'merged')
    assert.ok(fs.existsSync(path.join(dir, 'round-3', 'previous-ledger.json')))

    // 5. Continuation coordinator spec exists (POSIX & verify Win32 PowerShell spec builder too!)
    const posixSpec = fs.readFileSync(path.join(dir, 'coordinator-continue-r3.md'), 'utf8')
    assert.match(posixSpec, /Round 3 \/ 3/)
    assert.match(posixSpec, /HARD STOP AT ROUND 3 \/ 3/)
    assert.match(posixSpec, /RD-001/)
    assert.match(posixSpec, /RD-002.*user-rejected/)
    assert.match(posixSpec, /--capture-patch/)
    assert.match(posixSpec, /--apply-lead/)
    const winSpec = buildContinuationCoordinatorSpecMarkdown(continued, cfg, catalog, 'en', {
      fromRound: 2,
      fromMaxRounds: 2,
      nextRound: 3,
      newMaxRounds: 3,
      roundDir: path.join(dir, 'round-3'),
      previousLedgerPath: path.join(dir, 'round-3', 'previous-ledger.json'),
      previousReportPaths: [path.join(dir, 'codex-review.md')],
      remainingHigh: 1,
      remainingMedium: 0,
      reusedExisting: true,
      coordinatorAgent: 'codex',
      platform: 'win32'
    })
    assert.match(winSpec, /```powershell/)
    assert.match(winSpec, /Invoke-OrcaCapture/)
    assert.doesNotMatch(winSpec, /\$\(date -u/)

    // 6. Simulate Round 3 Pre-Fix Plan Confirmation (Lead codex approves), then Fix Phase writing round-3/fix-summary-codex.md & modifying src/auth.ts
    fs.writeFileSync(
      path.join(dir, 'round-3', 'fix-plan.md'),
      '<!-- reviewdock-fix-plan {"round":3,"attempt":1,"fixer":"codex","targetIssueIds":["RD-001"],"confirmers":["codex"]} -->\nPlan for RD-001.\n'
    )
    fs.writeFileSync(
      path.join(dir, 'round-3', 'fix-plan-approval-codex.md'),
      '```reviewdock-fix-plan-approval\n{"round":3,"attempt":1,"reviewerSlotId":"codex","decision":"approved","summary":"Approved"}\n```\n'
    )
    const afterPlanApprove = reconcileRunStatus(initialRun.clientRequestId)!
    assert.equal(afterPlanApprove.fixPlanConfirmation?.phase, 'approved')
    assert.equal(afterPlanApprove.fixHandoff?.phase, 'fixing')

    fs.writeFileSync(path.join(wsPath, 'src', 'auth.ts'), 'export function check(x: unknown) { return typeof x === "string" && x.length > 0 }\n')
    fs.writeFileSync(
      path.join(dir, 'round-3', 'fix-summary-codex.md'),
      [
        '<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":1,"changedFiles":["src/auth.ts"],"testsPassed":true} -->',
        '```reviewdock-dispositions',
        JSON.stringify([{ issueId: 'RD-001', action: 'accepted', reason: 'Added strict typeof check' }]),
        '```'
      ].join('\n')
    )
    const afterFixReconcile = reconcileRunStatus(initialRun.clientRequestId)!
    assert.equal(afterFixReconcile.fixHandoff?.phase, 'fixApplied')
    assert.ok(afterFixReconcile.fixHandoff?.queue?.[0]?.patchPath?.endsWith(path.join('round-3', 'fix-origin.patch')))
    // Round 2 patch MUST remain completely intact!
    assert.match(fs.readFileSync(r2PatchPath, 'utf8'), /return 2/)

    // 7. Simulate Round 3 Regression Re-Review reports + Round 3 Lead Confirmation (still 1 Medium regression!)
    fs.writeFileSync(
      path.join(dir, 'round-3', 'codex-review.md'),
      [
        '<!-- reviewdock-summary {"round":3,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->',
        '```reviewdock-verification',
        JSON.stringify([{ issueId: 'RD-001', result: 'fixed', note: 'Verified' }]),
        '```'
      ].join('\n')
    )
    fs.writeFileSync(
      path.join(dir, 'round-3', 'claude-review.md'),
      [
        '<!-- reviewdock-summary {"round":3,"verdict":"BLOCKED","high":0,"medium":1,"low":0,"info":0} -->',
        '```reviewdock-verification',
        JSON.stringify([{ issueId: 'RD-001', result: 'fixed', note: 'Verified' }]),
        '```',
        '```reviewdock-findings',
        JSON.stringify([{ severity: 'medium', file: 'src/auth.ts', line: 1, title: 'Empty whitespace bypass', evidence: 'check("   ") returns true' }]),
        '```'
      ].join('\n')
    )
    // Run prepare-triage.mjs against shared dir -> merges Round 3 reports into shared findings-ledger.json!
    const triageOut = execFileSync(process.execPath, [path.join(dir, 'prepare-triage.mjs'), '--dir', dir], { encoding: 'utf8' })
    const triageJson = JSON.parse(triageOut)
    assert.equal(triageJson.round, 3)
    assert.ok(triageJson.issues.some((i: { issueId: string; verification: string }) => i.issueId === 'RD-001' && i.verification === 'passed'))
    const newRegIssue = triageJson.issues.find((i: { title: string }) => i.title.includes('whitespace'))
    assert.ok(newRegIssue, 'Round 3 regression should be appended with fresh RD-NNN ID')

    // Write Round 3 Lead Confirmation inside round-3/lead-confirmation.md
    fs.writeFileSync(
      path.join(dir, 'round-3', 'lead-confirmation.md'),
      [
        '# Round 3 Lead Confirmation',
        '```reviewdock-lead-confirmation',
        JSON.stringify({
          round: 3,
          leadSlotId: 'codex',
          summary: 'RD-001 verified fixed; confirmed whitespace edge regression.',
          priorityOrder: [newRegIssue.issueId],
          decisions: [{ issueId: newRegIssue.issueId, decision: 'confirmed', severity: 'medium', rank: 1 }]
        }),
        '```'
      ].join('\n')
    )
    execFileSync(process.execPath, [path.join(dir, 'prepare-triage.mjs'), '--dir', dir, '--apply-lead'], { encoding: 'utf8' })

    // Reconcile Round 3 settlement -> MUST hard-stop at 3/3 (NEVER auto-start Round 4) and offer +1 again!
    const settledR3 = reconcileRunStatus(initialRun.clientRequestId)!
    assert.equal(settledR3.round, 3)
    assert.equal(settledR3.maxRounds, 3)
    assert.equal(settledR3.leadConfirmation?.phase, 'confirmed')
    assert.equal(settledR3.gate?.verdict, 'BLOCKED')
    assert.equal(settledR3.gate?.needsNextRound, false)
    assert.equal(needsMoreCycles(settledR3), false)
    assert.equal(settledR3.canContinueFixAndReReview, true)
    assert.equal(settledR3.continueFixEligibility?.remainingHigh, 0)
    assert.equal(settledR3.continueFixEligibility?.remainingMedium, 1)
    assert.equal(settledR3.continueFixEligibility?.nextRound, 4)

    // Summary & HISTORY include manual extension metadata in EN and ZH
    const docsEn = writeRunSummaryArtifacts(settledR3, 'en')
    const sumEn = fs.readFileSync(docsEn.summaryDocPath, 'utf8')
    const histEn = fs.readFileSync(docsEn.historyDocPath, 'utf8')
    assert.match(sumEn, /Manual Extensions/)
    assert.match(sumEn, /2 → 3/)
    assert.match(sumEn, /round-3\/codex-review\.md/)
    assert.match(histEn, /Manual extension/)
    const sumZh = buildRunSummaryMarkdown(settledR3, 'zh')
    assert.match(sumZh, /手动续轮/)
    assert.match(sumZh, /\+1 轮/)
  })
})

test('Repeated Manual Extensions (2 -> 3 -> 4) & Cross-Round LIFO Patch Undo / FIFO Reapply', async () => {
  await withIsolatedEnv(async (tmpRoot) => {
    const wsPath = path.join(tmpRoot, 'repo-lifo')
    initGitWorkspace(wsPath)
    const ws = makeWorkspace(wsPath, 'ws-lifo')
    const catalog = makeTestCatalog()
    const cfg = createDefaultConfig()
    cfg.reviewers = ['codex']
    cfg.reviewPolicy.maxRounds = 2
    cfg.reviewPolicy.autoFixAndReReview = true
    cfg.reviewPolicy.fixWithReviewer = false

    const mockExec = async (_bin: string, args: string[]) => {
      if (args[0] === 'terminal' && args[1] === 'list') return { stdout: JSON.stringify({ ok: true, result: { terminals: [], visualLayouts: [] } }), stderr: '' }
      if (args[0] === 'agent' && args[1] === 'list') {
        return { stdout: JSON.stringify({ ok: true, result: { agents: [{ orcaSessionId: 'sess-lifo', kind: 'chat', agent: 'codex', state: 'idle', title: 'Main' }] } }), stderr: '' }
      }
      if (args[0] === 'worktree' && args[1] === 'ps') {
        return { stdout: JSON.stringify({ ok: true, result: { worktrees: [{ worktreeId: ws.workspaceId, hostId: 'local', path: wsPath, agents: [{ orcaSessionId: 'sess-lifo', taskTitle: 'Main', activity: { listed: true, childOf: null } }] }] } }), stderr: '' }
      }
      if (args[0] === 'agent' && args[1] === 'send') {
        return { stdout: JSON.stringify({ ok: true, result: { status: 'accepted', receipt: { requestId: 'req-lifo', orcaSessionId: 'sess-lifo', delivery: 'delivered' } } }), stderr: '' }
      }
      return { stdout: JSON.stringify({ ok: true, result: {} }), stderr: '' }
    }

    let settled!: () => void
    const p = new Promise<void>(r => { settled = r })
    const run = runMultiAgentReview({ config: cfg, workspace: ws, catalog, clientRequestId: randomUUID(), dispatchMode: 'orchestrated', execute: mockExec, onSettled: () => settled() })
    await p

    // Settle Round 2/2 with 1 High blocker
    const dir = run.reportDir
    fs.writeFileSync(
      path.join(dir, 'codex-review.md'),
      '<!-- reviewdock-summary {"round":2,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n```reviewdock-findings\n[{"severity":"high","file":"src/auth.ts","line":1,"title":"Bug A","evidence":"fails"}]\n```\n'
    )
    const meta = JSON.parse(fs.readFileSync(path.join(dir, 'run-meta.json'), 'utf8')) as CrReviewLaunchResult
    meta.round = 2
    meta.maxRounds = 2
    fs.writeFileSync(path.join(dir, 'run-meta.json'), JSON.stringify(meta, null, 2))
    let cur = reconcileRunStatus(run.clientRequestId)!
    assert.equal(cur.canContinueFixAndReReview, true)

    // Extension #1: 2 -> 3 (edits src/auth.ts line 1)
    cur = await continueFixAndReReview({ run: cur, config: cfg, catalog, execute: mockExec })
    assert.equal(cur.round, 3)
    assert.equal(cur.maxRounds, 3)
    const contentBeforeR3 = fs.readFileSync(path.join(wsPath, 'src', 'auth.ts'), 'utf8')
    const contentAfterR3 = 'export function check(x: any) { return x != null && x !== "" }\n'
    fs.writeFileSync(
      path.join(dir, 'round-3', 'fix-plan.md'),
      '<!-- reviewdock-fix-plan {"round":3,"attempt":1,"fixer":"codex","targetIssueIds":["RD-001"],"confirmers":["codex"]} -->\nPlan R3.\n'
    )
    fs.writeFileSync(
      path.join(dir, 'round-3', 'fix-plan-approval-codex.md'),
      '```reviewdock-fix-plan-approval\n{"round":3,"attempt":1,"reviewerSlotId":"codex","decision":"approved","summary":"Approved R3"}\n```\n'
    )
    reconcileRunStatus(run.clientRequestId)
    fs.writeFileSync(path.join(wsPath, 'src', 'auth.ts'), contentAfterR3)
    fs.writeFileSync(
      path.join(dir, 'round-3', 'fix-summary-codex.md'),
      '<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":1,"changedFiles":["src/auth.ts"],"testsPassed":true} -->\n'
    )
    cur = reconcileRunStatus(run.clientRequestId)!
    assert.ok(cur.fixHandoff?.queue?.[0]?.patchPath?.endsWith(path.join('round-3', 'fix-origin.patch')))

    // Settle Round 3/3 still blocked by 1 Medium
    fs.writeFileSync(
      path.join(dir, 'round-3', 'codex-review.md'),
      '<!-- reviewdock-summary {"round":3,"verdict":"BLOCKED","high":0,"medium":1,"low":0,"info":0} -->\n```reviewdock-verification\n[{"issueId":"RD-001","result":"fixed"}]\n```\n```reviewdock-findings\n[{"severity":"medium","file":"src/auth.ts","line":1,"title":"Bug B","evidence":"trim missing"}]\n```\n'
    )
    cur = reconcileRunStatus(run.clientRequestId)!
    assert.equal(cur.round, 3)
    assert.equal(cur.canContinueFixAndReReview, true)

    // Extension #2: 3 -> 4 (edits same src/auth.ts!)
    cur = await continueFixAndReReview({ run: cur, config: cfg, catalog, execute: mockExec })
    assert.equal(cur.round, 4)
    assert.equal(cur.maxRounds, 4)
    assert.equal(cur.manualExtensions?.length, 2)
    const contentAfterR4 = 'export function check(x: any) { return typeof x === "string" && x.trim().length > 0 }\n'
    fs.writeFileSync(
      path.join(dir, 'round-4', 'fix-plan.md'),
      '<!-- reviewdock-fix-plan {"round":4,"attempt":1,"fixer":"codex","targetIssueIds":["RD-002"],"confirmers":["codex"]} -->\nPlan R4.\n'
    )
    fs.writeFileSync(
      path.join(dir, 'round-4', 'fix-plan-approval-codex.md'),
      '```reviewdock-fix-plan-approval\n{"round":4,"attempt":1,"reviewerSlotId":"codex","decision":"approved","summary":"Approved R4"}\n```\n'
    )
    reconcileRunStatus(run.clientRequestId)
    fs.writeFileSync(path.join(wsPath, 'src', 'auth.ts'), contentAfterR4)
    fs.writeFileSync(
      path.join(dir, 'round-4', 'fix-summary-codex.md'),
      '<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":1,"changedFiles":["src/auth.ts"],"testsPassed":true} -->\n'
    )
    fs.writeFileSync(
      path.join(dir, 'round-4', 'codex-review.md'),
      '<!-- reviewdock-summary {"round":4,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\n```reviewdock-verification\n[{"issueId":"RD-002","result":"fixed"}]\n```\n'
    )
    cur = reconcileRunStatus(run.clientRequestId)!
    assert.equal(
      cur.gate?.verdict,
      'PASS',
      `Expected PASS, got ${JSON.stringify({ gate: cur.gate, fixPhase: cur.fixHandoff?.phase, ledgerEntries: cur.findingsLedger?.entries.map(e => ({ id: e.issueId, sev: e.severity, val: e.validity, disp: e.disposition, ver: e.verification, req: e.requiresVerification })) })}`
    )
    assert.equal(cur.canContinueFixAndReReview, false)

    // Both round-3/fix-origin.patch AND round-4/fix-origin.patch exist intact!
    assert.ok(fs.existsSync(path.join(dir, 'round-3', 'fix-origin.patch')))
    assert.ok(fs.existsSync(path.join(dir, 'round-4', 'fix-origin.patch')))

    // LIFO undo: attempting to revert Round 3 BEFORE Round 4 must fail with LIFO guidance!
    const badOrder = revertFixerPatch({
      clientRequestId: run.clientRequestId,
      agent: 'codex',
      targetRunId: cur.runId,
      targetReportDir: path.join(dir, 'round-3')
    })
    assert.equal(badOrder.reverted, false)
    assert.match(badOrder.error || '', /LIFO/i)

    // Revert Round 4 first -> restores contentAfterR3
    const revR4 = revertFixerPatch({
      clientRequestId: run.clientRequestId,
      agent: 'codex',
      targetRunId: cur.runId,
      targetReportDir: path.join(dir, 'round-4')
    })
    assert.equal(revR4.reverted, true)
    assert.equal(fs.readFileSync(path.join(wsPath, 'src', 'auth.ts'), 'utf8'), contentAfterR3)

    // Then revert Round 3 -> restores contentBeforeR3
    const revR3 = revertFixerPatch({
      clientRequestId: run.clientRequestId,
      agent: 'codex',
      targetRunId: cur.runId,
      targetReportDir: path.join(dir, 'round-3')
    })
    assert.equal(revR3.reverted, true)
    assert.equal(fs.readFileSync(path.join(wsPath, 'src', 'auth.ts'), 'utf8'), contentBeforeR3)

    // Reapply FIFO: Round 3 then Round 4 -> restores contentAfterR4
    const reR3 = reapplyFixerPatch({
      clientRequestId: run.clientRequestId,
      agent: 'codex',
      targetRunId: cur.runId,
      targetReportDir: path.join(dir, 'round-3')
    })
    assert.equal(reR3.reverted === undefined && reR3.reapplied, true)
    const reR4 = reapplyFixerPatch({
      clientRequestId: run.clientRequestId,
      agent: 'codex',
      targetRunId: cur.runId,
      targetReportDir: path.join(dir, 'round-4')
    })
    assert.equal(reR4.reapplied, true)
    assert.equal(fs.readFileSync(path.join(wsPath, 'src', 'auth.ts'), 'utf8'), contentAfterR4)
  })
})

test('Proposer-Owned Sequential fixWithReviewer=true, Single-Reviewer Warning, and Active Devin/Codex Hooks During Continuation Round', async () => {
  await withIsolatedEnv(async (tmpRoot) => {
    const wsPath = path.join(tmpRoot, 'repo-seq')
    initGitWorkspace(wsPath)
    const ws = makeWorkspace(wsPath, 'ws-seq')
    const catalog = makeTestCatalog()

    const cfg = createDefaultConfig()
    cfg.reviewers = ['devin', 'codex']
    cfg.leadReviewer = 'devin'
    cfg.agents.devin = { vendor: 'Anthropic', family: 'Claude Sonnet', model: 'claude-sonnet-4-5-max', fast: false }
    cfg.agents.codex = { model: 'gpt-5.4', effort: 'high', speed: 'fast', fast: true, serviceTier: 'priority' }
    cfg.reviewPolicy.maxRounds = 1
    cfg.reviewPolicy.autoFixAndReReview = true
    cfg.reviewPolicy.fixWithReviewer = true

    const mockLaunch = async (_bin: string, args: string[]) => {
      if (args[0] === 'terminal' && args[1] === 'list') return { stdout: JSON.stringify({ ok: true, result: { terminals: [], visualLayouts: [] } }), stderr: '' }
      if (args[0] === 'agent' && args[1] === 'list') return { stdout: JSON.stringify({ ok: true, result: { agents: [] } }), stderr: '' }
      if (args[0] === 'agent' && args[1] === 'launch') {
        return { stdout: JSON.stringify({ ok: true, result: { status: 'accepted', launchRef: 'orca_session_id:coord-seq-1', launchSurface: 'chat' } }), stderr: '' }
      }
      return { stdout: JSON.stringify({ ok: true, result: {} }), stderr: '' }
    }

    let settled!: () => void
    const p = new Promise<void>(r => { settled = r })
    const run = runMultiAgentReview({ config: cfg, workspace: ws, catalog, clientRequestId: randomUUID(), dispatchMode: 'orchestrated', execute: mockLaunch, onSettled: () => settled() })
    await p

    const dir = run.reportDir
    fs.writeFileSync(
      path.join(dir, 'devin-review.md'),
      '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n```reviewdock-findings\n[{"severity":"high","file":"src/auth.ts","line":1,"title":"Devin blocker","evidence":"missing check"}]\n```\n'
    )
    fs.writeFileSync(
      path.join(dir, 'codex-review.md'),
      '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":0,"medium":1,"low":0,"info":0} -->\n```reviewdock-findings\n[{"severity":"medium","file":"src/api.ts","line":1,"title":"Codex blocker","evidence":"timeout missing"}]\n```\n'
    )
    reconcileRunStatus(run.clientRequestId)
    fs.writeFileSync(
      path.join(dir, 'lead-confirmation.md'),
      '```reviewdock-lead-confirmation\n{"round":1,"leadSlotId":"devin","decisions":[{"issueId":"RD-001","decision":"confirmed","severity":"high","rank":1},{"issueId":"RD-002","decision":"confirmed","severity":"medium","rank":2}]}\n```\n'
    )
    const r1Settled = reconcileRunStatus(run.clientRequestId)!
    assert.equal(r1Settled.canContinueFixAndReReview, true)
    assert.equal(r1Settled.fixPlan?.reviewerFixMode, 'proposer-sequential')

    // Continue +1 round (1 -> 2) under proposer-sequential fixWithReviewer = true
    const continued = await continueFixAndReReview({ run: r1Settled, config: cfg, catalog, execute: mockLaunch })
    assert.equal(continued.round, 2)
    assert.equal(continued.maxRounds, 2)
    assert.equal(continued.fixHandoff?.fixerRole, 'reviewer')
    assert.deepEqual(continued.fixHandoff?.queue?.map(s => s.agent), ['devin', 'codex'])

    const seqSpec = fs.readFileSync(path.join(dir, 'coordinator-continue-r2.md'), 'utf8')
    assert.match(seqSpec, /Proposer-Owned Sequential Self-Fix/)
    assert.match(seqSpec, /round-2\/spec-fix-devin\.md/)
    assert.match(seqSpec, /round-2\/spec-fix-codex\.md/)

    // Active Devin & Codex hooks resolve frozen model & serviceTier during Round 2 review/fix!
    const activeDevin = getActiveDevinLaunchSlots(ws.workspaceId)
    assert.ok(activeDevin)
    assert.equal(activeDevin.slots[0]?.model, 'claude-sonnet-4-5-max')
    const activeCodex = getActiveCodexLaunchSlots(ws.workspaceId, catalog)
    assert.ok(activeCodex)
    assert.equal(activeCodex.slots[0]?.serviceTier, 'priority')

    // Single-reviewer self-fix spec retains hasIndependentReReview: false warning
    const singleRun = makeBaseSettledRun({
      expected: ['codex'],
      actual: ['codex'],
      originReviewers: ['codex'],
      launched: [makeBaseSettledRun().launched[0]],
      fixWithReviewer: true,
      fixPlan: {
        executor: 'reviewer',
        agent: 'codex',
        reviewerFixMode: 'single-self-fix',
        reason: 'single-reviewer-direct',
        autoFixRequested: true,
        fixWithReviewerRequested: true,
        hasIndependentReReview: false
      }
    })
    const singleSpec = buildContinuationCoordinatorSpecMarkdown(singleRun, cfg, catalog, 'en', {
      fromRound: 2,
      fromMaxRounds: 2,
      nextRound: 3,
      newMaxRounds: 3,
      roundDir: '/tmp/reports/demo-app/run-base-r2/round-3',
      previousLedgerPath: '/tmp/reports/demo-app/run-base-r2/round-3/previous-ledger.json',
      previousReportPaths: ['/tmp/reports/demo-app/run-base-r2/codex-review.md'],
      remainingHigh: 1,
      remainingMedium: 0,
      reusedExisting: false,
      coordinatorAgent: 'codex'
    })
    assert.match(singleSpec, /hasIndependentReReview: false/)
    assert.match(singleSpec, /not independently re-verified/)
  })
})

test('Fail-Closed Concurrency, Convergence-Halt Recovery, Stop Safety, and Batch 3 Retry Compatibility on Extended Round', async () => {
  await withIsolatedEnv(async (tmpRoot) => {
    const wsPath = path.join(tmpRoot, 'repo-edge')
    initGitWorkspace(wsPath)
    const ws = makeWorkspace(wsPath, 'ws-edge')
    const catalog = makeTestCatalog()
    const cfg = createDefaultConfig()
    cfg.reviewers = ['codex', 'claude']
    cfg.reviewPolicy.maxRounds = 2
    cfg.reviewPolicy.autoFixAndReReview = true
    cfg.reviewPolicy.fixWithReviewer = false

    const mockExec = async (_bin: string, args: string[]) => {
      if (args[0] === 'terminal' && args[1] === 'list') return { stdout: JSON.stringify({ ok: true, result: { terminals: [], visualLayouts: [] } }), stderr: '' }
      if (args[0] === 'agent' && args[1] === 'list') {
        return { stdout: JSON.stringify({ ok: true, result: { agents: [{ orcaSessionId: 'coord-edge', kind: 'chat', agent: 'codex', state: 'idle', title: 'Main' }] } }), stderr: '' }
      }
      if (args[0] === 'worktree' && args[1] === 'ps') {
        return { stdout: JSON.stringify({ ok: true, result: { worktrees: [{ worktreeId: ws.workspaceId, hostId: 'local', path: wsPath, agents: [{ orcaSessionId: 'coord-edge', taskTitle: 'Main', activity: { listed: true, childOf: null } }] }] } }), stderr: '' }
      }
      if (args[0] === 'agent' && args[1] === 'send') {
        return { stdout: JSON.stringify({ ok: true, result: { status: 'accepted', receipt: { requestId: 'req-edge', orcaSessionId: 'coord-edge', delivery: 'delivered' } } }), stderr: '' }
      }
      if (args[0] === 'agent' && args[1] === 'launch') {
        return { stdout: JSON.stringify({ ok: true, result: { status: 'accepted', launchRef: 'orca_session_id:coord-edge', launchSurface: 'chat' } }), stderr: '' }
      }
      return { stdout: JSON.stringify({ ok: true, result: {} }), stderr: '' }
    }

    let settled!: () => void
    const p = new Promise<void>(r => { settled = r })
    const run = runMultiAgentReview({ config: cfg, workspace: ws, catalog, clientRequestId: randomUUID(), dispatchMode: 'orchestrated', execute: mockExec, onSettled: () => settled() })
    await p

    const dir = run.reportDir
    fs.writeFileSync(
      path.join(dir, 'codex-review.md'),
      '<!-- reviewdock-summary {"round":2,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n```reviewdock-findings\n[{"severity":"high","file":"src/auth.ts","line":1,"title":"Edge blocker","evidence":"repro"}]\n```\n'
    )
    fs.writeFileSync(
      path.join(dir, 'claude-review.md'),
      '<!-- reviewdock-summary {"round":2,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\n'
    )
    // Simulate convergence-halted Round 2 / 3 with stop-requested.json
    const meta = JSON.parse(fs.readFileSync(path.join(dir, 'run-meta.json'), 'utf8')) as CrReviewLaunchResult
    meta.round = 2
    meta.maxRounds = 3
    meta.fixPlan = { executor: 'origin', agent: 'codex', reason: 'ok', autoFixRequested: true, fixWithReviewerRequested: false, hasIndependentReReview: true }
    meta.stopRequestedAt = Date.now() - 2000
    meta.stopReason = 'convergence_halted'
    meta.convergenceHalted = { reason: 'oscillation', previousRound: 1, previousBlocking: 1, currentBlocking: 1, files: ['src/auth.ts'] }
    fs.writeFileSync(path.join(dir, 'run-meta.json'), JSON.stringify(meta, null, 2))
    fs.writeFileSync(path.join(dir, 'stop-requested.json'), JSON.stringify({ requestedAt: Date.now() - 2000, reason: 'convergence_halted', notifiedAgents: [] }))

    const haltedRun = reconcileRunStatus(run.clientRequestId)!
    assert.equal(haltedRun.canContinueFixAndReReview, true)

    // Concurrency fail-closed: holding .continue.lock rejects concurrent continueFixAndReReview cleanly
    const lockPath = path.join(dir, '.continue.lock')
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, createdAt: Date.now() }))
    await assert.rejects(
      () => continueFixAndReReview({ run: haltedRun, config: cfg, catalog, execute: mockExec }),
      /active/i
    )
    fs.rmSync(lockPath, { force: true })

    // Now continue from convergence-halted Round 2 -> Round 3
    const continued = await continueFixAndReReview({ run: haltedRun, config: cfg, catalog, execute: mockExec })
    assert.equal(continued.round, 3)
    assert.equal(continued.maxRounds, 3)
    assert.equal(continued.manualContinueRound, 3)
    assert.equal(continued.convergenceHalted, undefined)
    assert.equal(continued.stopRequestedAt, undefined)
    assert.equal(fs.existsSync(path.join(dir, 'stop-requested.json')), false)
    assert.equal(readCoordinatorState(dir)?.phase, 'plan-confirming')
    assert.equal(evaluateConvergenceHalt(continued), undefined)

    // Reject a second call while active!
    await assert.rejects(
      () => continueFixAndReReview({ run: continued, config: cfg, catalog, execute: mockExec }),
      /active/i
    )

    // Simulate Round 3 pre-fix plan approval, then codex succeeds, claude fails -> stopped/incomplete -> Batch 3 Retry carry-forward works!
    fs.writeFileSync(
      path.join(dir, 'round-3', 'fix-plan.md'),
      '<!-- reviewdock-fix-plan {"round":3,"attempt":1,"fixer":"codex","targetIssueIds":["RD-001"],"confirmers":["codex"]} -->\nPlan R3.\n'
    )
    fs.writeFileSync(
      path.join(dir, 'round-3', 'fix-plan-approval-codex.md'),
      '```reviewdock-fix-plan-approval\n{"round":3,"attempt":1,"reviewerSlotId":"codex","decision":"approved","summary":"Approved"}\n```\n'
    )
    reconcileRunStatus(run.clientRequestId)
    fs.writeFileSync(
      path.join(dir, 'round-3', 'fix-summary-codex.md'),
      '<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":0,"changedFiles":[],"testsPassed":true} -->\n'
    )
    fs.writeFileSync(
      path.join(dir, 'round-3', 'codex-review.md'),
      '<!-- reviewdock-summary {"round":3,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\n```reviewdock-verification\n[{"issueId":"RD-001","result":"fixed"}]\n```\n'
    )
    reconcileRunStatus(run.clientRequestId)
    const stoppedRes = await stopActiveReview({ run: getRunStatus(run.clientRequestId)!, execute: mockExec })
    assert.equal(stoppedRes.run.gate?.verdict, 'STOPPED')
    assert.equal(stoppedRes.run.canContinueFixAndReReview, false)

    // Batch 3 Retry on extended Round 3 while saved config maxRounds is still 2!
    const targetRound = resolveNextRound(stoppedRes.run, ws, Date.now(), false, {
      reviewMode: 'code',
      reviewScope: stoppedRes.run.reviewScope,
      scopeToken: stoppedRes.run.scopeToken,
      headSha: stoppedRes.run.headSha,
      baselineDigest: stoppedRes.run.baselineDigest,
      maxRounds: 2
    })
    assert.equal(targetRound, 3, 'resolveNextRound must preserve extended Round 3 even when saved config maxRounds=2')

    const retryPlan = planRetryCarryForward({
      sourceRun: stoppedRes.run,
      selectedSlots: ['codex', 'claude'],
      config: cfg,
      catalog,
      workspace: { workspaceId: ws.workspaceId, path: wsPath, branch: 'main' },
      reviewMode: 'code',
      reviewScope: stoppedRes.run.reviewScope ?? 'auto',
      targetRound,
      scopeToken: stoppedRes.run.scopeToken,
      headSha: stoppedRes.run.headSha,
      baselineDigest: stoppedRes.run.baselineDigest
    })
    assert.equal(retryPlan.eligible, true)
    assert.deepEqual(retryPlan.carriedForwardSlots, ['codex'])
    assert.deepEqual(retryPlan.rerunSlots, ['claude'])
  })
})

test('External Coordinator-Created Round 2 Run Promotion In-Place & Fail-Closed Ineligible Rejection', async () => {
  await withIsolatedEnv(async (tmpRoot) => {
    const wsPath = path.join(tmpRoot, 'repo-ext')
    initGitWorkspace(wsPath)
    const ws = makeWorkspace(wsPath, 'ws-ext')
    const catalog = makeTestCatalog()
    const cfg = createDefaultConfig()
    cfg.reviewers = ['codex', 'claude']
    cfg.reviewPolicy.maxRounds = 2
    cfg.reviewPolicy.autoFixAndReReview = true
    cfg.reviewPolicy.fixWithReviewer = false

    const reportsRoot = process.env.CR_MODEL_SWITCHER_REPORTS_DIR!
    const extRunId = new Date(Date.now() - 60_000).toISOString().replace(/[-:.]/g, '') + '-r2'
    const extDir = path.join(reportsRoot, 'demo-app-ext', extRunId)
    fs.mkdirSync(extDir, { recursive: true })
    const nowIso = new Date().toISOString()
    const extLedger: CrFindingsLedger = {
      schemaVersion: 1,
      runId: extRunId,
      round: 2,
      updatedAt: nowIso,
      entries: [
        {
          issueId: 'RD-001',
          severity: 'high',
          file: 'src/auth.ts',
          line: 1,
          title: 'External round blocker',
          firstSeenRound: 1,
          lastSeenRound: 2,
          sources: ['codex'],
          observations: [],
          validity: 'confirmed',
          disposition: 'none',
          verification: 'failed',
          history: []
        }
      ]
    }
    fs.writeFileSync(path.join(extDir, 'findings-ledger.json'), JSON.stringify(extLedger, null, 2))
    fs.writeFileSync(path.join(extDir, 'codex-review.md'), '<!-- reviewdock-summary {"round":2,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n')
    fs.writeFileSync(path.join(extDir, 'claude-review.md'), '<!-- reviewdock-summary {"round":2,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\n')

    const extRun = makeBaseSettledRun({
      runId: extRunId,
      clientRequestId: 'external-abcdef1234567890abcdef12',
      workspaceId: ws.workspaceId,
      workspacePath: wsPath,
      reportDir: extDir,
      findingsLedger: extLedger,
      launched: [
        {
          agent: 'codex',
          status: 'accepted',
          stage: 'reportReady',
          requested: { model: 'gpt-5.4' },
          effective: { model: 'gpt-5.4' },
          reportPath: path.join(extDir, 'codex-review.md'),
          findings: { parsed: true, verdict: 'blocked', high: 1, medium: 0, low: 0, info: 0, blocking: 1, total: 1, round: 2 }
        },
        {
          agent: 'claude',
          status: 'accepted',
          stage: 'reportReady',
          requested: { model: 'claude-opus-4-6' },
          effective: { model: 'claude-opus-4-6' },
          reportPath: path.join(extDir, 'claude-review.md'),
          findings: { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0, round: 2 }
        }
      ]
    })

    const mockExec = async (_bin: string, args: string[]) => {
      if (args[0] === 'terminal' && args[1] === 'list') return { stdout: JSON.stringify({ ok: true, result: { terminals: [], visualLayouts: [] } }), stderr: '' }
      if (args[0] === 'agent' && args[1] === 'list') {
        return { stdout: JSON.stringify({ ok: true, result: { agents: [{ orcaSessionId: 'coord-ext', kind: 'chat', agent: 'codex', state: 'idle', title: 'Main' }] } }), stderr: '' }
      }
      if (args[0] === 'worktree' && args[1] === 'ps') {
        return { stdout: JSON.stringify({ ok: true, result: { worktrees: [{ worktreeId: ws.workspaceId, hostId: 'local', path: wsPath, agents: [{ orcaSessionId: 'coord-ext', taskTitle: 'Main', activity: { listed: true, childOf: null } }] }] } }), stderr: '' }
      }
      if (args[0] === 'agent' && args[1] === 'send') {
        return { stdout: JSON.stringify({ ok: true, result: { status: 'accepted', receipt: { requestId: 'req-ext', orcaSessionId: 'coord-ext', delivery: 'delivered' } } }), stderr: '' }
      }
      if (args[0] === 'agent' && args[1] === 'launch') {
        return { stdout: JSON.stringify({ ok: true, result: { status: 'accepted', launchRef: 'orca_session_id:coord-ext', launchSurface: 'chat' } }), stderr: '' }
      }
      return { stdout: JSON.stringify({ ok: true, result: {} }), stderr: '' }
    }

    // Fail-closed rejection when read-only / legacy Architecture mode or bot-home-readonly is passed
    await assert.rejects(
      () => continueFixAndReReview({
        run: {
          ...extRun,
          reviewMode: 'architecture',
          autoFixAndReReview: false,
          allowDirectFixAndReReview: false,
          fixPlan: { executor: 'none', reason: 'architecture-mode', autoFixRequested: false, fixWithReviewerRequested: false, hasIndependentReReview: false }
        },
        config: cfg,
        catalog,
        execute: mockExec
      }),
      /read-only/i
    )
    await assert.rejects(
      () => continueFixAndReReview({ run: { ...extRun, isBotHomeOnly: true }, config: cfg, catalog, execute: mockExec }),
      /Bot Home|read-only/i
    )

    // External run promotes cleanly in-place with a valid UUID clientRequestId and run-meta.json!
    const promoted = await continueFixAndReReview({ run: extRun, config: cfg, catalog, execute: mockExec })
    assert.equal(promoted.reportDir, extDir)
    assert.equal(promoted.runId, extRunId)
    assert.equal(promoted.round, 3)
    assert.equal(promoted.maxRounds, 3)
    assert.ok(!promoted.clientRequestId.startsWith('external-'))
    assert.ok(fs.existsSync(path.join(extDir, 'run-meta.json')))
    assert.equal(getRunStatus(promoted.clientRequestId)?.round, 3)
  })
})

test('Worker RPC cr.continueFixAndReReview: fail-closed guards and happy-path +1 dispatch without touching cr-models.json', async () => {
  await withIsolatedEnv(async (tmpRoot) => {
    const prevHome = process.env.HOME
    const prevUserProfile = process.env.USERPROFILE
    const prevOrcaBin = process.env.CR_MODEL_SWITCHER_ORCA_BIN
    const prevLocale = process.env.REVIEWDOCK_UI_LOCALE
    const fakeHome = path.join(tmpRoot, 'fake-home')
    const wsPath = path.join(tmpRoot, 'repo-rpc')
    const otherWsPath = path.join(tmpRoot, 'repo-other')
    const botHomePath = path.join(fakeHome, '.orca', 'bots', 'trade')
    initGitWorkspace(wsPath)
    initGitWorkspace(otherWsPath)
    fs.mkdirSync(botHomePath, { recursive: true })
    fs.writeFileSync(path.join(botHomePath, 'bot.json'), '{"name":"trade"}\n')

    const fakeCli = path.join(tmpRoot, 'fake-orca')
    fs.writeFileSync(
      fakeCli,
      `#!/usr/bin/env python3
import json, sys
args = sys.argv[1:]
if args[:2] == ["worktree", "show"]:
  print(json.dumps({"ok": True, "result": {"worktree": {"id": "ws-rpc-cont", "path": ${JSON.stringify(wsPath)}, "hostId": "local", "branch": "main", "repo": "demo-app"}}}))
elif args[:2] == ["worktree", "ps"]:
  print(json.dumps({"ok": True, "result": {"truncated": False, "worktrees": [{"worktreeId": "ws-rpc-cont", "hostId": "local", "path": ${JSON.stringify(wsPath)}, "workspaceKind": "git", "repo": "demo-app", "branch": "main", "agents": [{"orcaSessionId": "coord-rpc-happy", "taskTitle": "Main", "activity": {"listed": True, "childOf": None}}]}]}}))
elif args[:2] == ["terminal", "list"]:
  print(json.dumps({"ok": True, "result": {"terminals": [], "visualLayouts": []}}))
elif args[:2] == ["agent", "list"]:
  print(json.dumps({"ok": True, "result": {"agents": [{"orcaSessionId": "coord-rpc-happy", "kind": "chat", "agent": "codex", "state": "idle", "title": "Main"}]}}))
elif args[:2] == ["agent", "send"]:
  print(json.dumps({"ok": True, "result": {"status": "accepted", "receipt": {"requestId": "req-rpc-happy", "orcaSessionId": "coord-rpc-happy", "delivery": "delivered"}}}))
elif args[:2] == ["agent", "launch"]:
  print(json.dumps({"ok": True, "result": {"outcome": {"kind": "structured", "handle": "orca_session_id:coord-rpc-happy"}, "prompt": {"outcome": "journaled"}, "operationId": "op-rpc-1"}}))
else:
  print(json.dumps({"ok": True, "result": {}}))
`,
      { mode: 0o700 }
    )

    process.env.HOME = fakeHome
    process.env.USERPROFILE = fakeHome
    process.env.CR_MODEL_SWITCHER_ORCA_BIN = fakeCli
    process.env.REVIEWDOCK_UI_LOCALE = 'en'
    try {
      const ws = makeWorkspace(wsPath, 'ws-rpc-cont')
      const otherWs = makeWorkspace(otherWsPath, 'ws-rpc-other')
      const catalog = makeTestCatalog()

      const cfg = createDefaultConfig()
      cfg.reviewers = ['codex']
      cfg.reviewPolicy.maxRounds = 2
      cfg.reviewPolicy.autoFixAndReReview = true
      cfg.reviewPolicy.fixWithReviewer = false
      const initCfg = readConfigFile(getConfigPath())
      writeConfig(cfg, initCfg.etag, getConfigPath())
      const configRawBefore = fs.readFileSync(getConfigPath(), 'utf8')

      const rows = [
        { id: 'ws-rpc-cont', name: 'repo-rpc', path: wsPath, kind: 'worktree' as const, hostId: 'local' as const, branch: 'main', project: 'demo-app' },
        { id: 'ws-rpc-other', name: 'repo-other', path: otherWsPath, kind: 'worktree' as const, hostId: 'local' as const, branch: 'main', project: 'other-app' },
        { id: 'folder:bot-trade', name: 'trade', path: botHomePath, kind: 'folder' as const, hostId: null, branch: null, project: 'Bots' }
      ]
      let activeId = 'ws-rpc-cont'
      const host = mockHost()
      host.respond('workspace.readContext', () => {
        const row = rows.find(r => r.id === activeId)
        return row ? { workspaceId: row.id, displayName: row.name, branch: row.branch ?? '', terminals: [] } : null
      })
      host.respond('workspace.list', () => ({ workspaces: rows, truncated: false }))

      const w = await mountWorker(main, { host })
      try {
        // 1. No settled run -> fails closed
        await assert.rejects(
          () => w.request('cr.continueFixAndReReview', {}),
          /No settled review run found/i
        )

        // 2. Create an active run on ws-rpc-cont -> RPC rejects because run is active
        const mockExec = async (_bin: string, args: string[]) => {
          if (args[0] === 'terminal' && args[1] === 'list') return { stdout: JSON.stringify({ ok: true, result: { terminals: [], visualLayouts: [] } }), stderr: '' }
          if (args[0] === 'agent' && args[1] === 'list') return { stdout: JSON.stringify({ ok: true, result: { agents: [] } }), stderr: '' }
          if (args[0] === 'agent' && args[1] === 'launch') {
            return { stdout: JSON.stringify({ ok: true, result: { status: 'accepted', launchRef: 'orca_session_id:coord-rpc', launchSurface: 'chat' } }), stderr: '' }
          }
          return { stdout: JSON.stringify({ ok: true, result: {} }), stderr: '' }
        }
        let settled!: () => void
        const p = new Promise<void>(r => { settled = r })
        const activeRun = runMultiAgentReview({
          config: cfg,
          workspace: ws,
          catalog,
          clientRequestId: randomUUID(),
          dispatchMode: 'orchestrated',
          execute: mockExec,
          onSettled: () => settled()
        })
        await p

        await assert.rejects(
          () => w.request('cr.continueFixAndReReview', { clientRequestId: activeRun.clientRequestId }),
          /currently active/i
        )

        // 3. Settle run as Architecture mode at maxRounds -> RPC fails closed (read-only)
        fs.writeFileSync(
          path.join(activeRun.reportDir, 'codex-review.md'),
          '<!-- reviewdock-summary {"round":2,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n```reviewdock-findings\n[{"severity":"high","file":"src/auth.ts","line":1,"title":"Arch issue","evidence":"e"}]\n```\n'
        )
        const meta = JSON.parse(fs.readFileSync(path.join(activeRun.reportDir, 'run-meta.json'), 'utf8')) as CrReviewLaunchResult
        meta.round = 2
        meta.maxRounds = 2
        meta.reviewMode = 'architecture'
        meta.fixPlan = { executor: 'none', fixEnabled: false, source: 'architectureMode' }
        fs.writeFileSync(path.join(activeRun.reportDir, 'run-meta.json'), JSON.stringify(meta, null, 2))
        reconcileRunStatus(activeRun.clientRequestId)

        await assert.rejects(
          () => w.request('cr.continueFixAndReReview', { clientRequestId: activeRun.clientRequestId }),
          /read-only|architecture|ineligible|auto-fix/i
        )

        // 4. Create a run in otherWs and attempt to continue it while focused on ws-rpc-cont -> WORKSPACE_CHANGED
        let settledOther!: () => void
        const pOther = new Promise<void>(r => { settledOther = r })
        const otherRun = runMultiAgentReview({
          config: cfg,
          workspace: otherWs,
          catalog,
          clientRequestId: randomUUID(),
          dispatchMode: 'orchestrated',
          execute: mockExec,
          onSettled: () => settledOther()
        })
        await pOther
        await assert.rejects(
          () => w.request('cr.continueFixAndReReview', { clientRequestId: otherRun.clientRequestId }),
          /WORKSPACE_CHANGED/i
        )

        // 5. Switch focus to Bot Home workspace -> fails closed immediately
        activeId = 'folder:bot-trade'
        await assert.rejects(
          () => w.request('cr.continueFixAndReReview', {}),
          /Bot Home/i
        )

        // 6. Switch back to ws-rpc-cont, make settled run eligible Code mode -> RPC succeeds!
        activeId = 'ws-rpc-cont'
        const metaCode = JSON.parse(fs.readFileSync(path.join(activeRun.reportDir, 'run-meta.json'), 'utf8')) as CrReviewLaunchResult
        metaCode.reviewMode = 'code'
        metaCode.fixPlan = { executor: 'origin', fixEnabled: true, source: 'originSession' }
        fs.writeFileSync(path.join(activeRun.reportDir, 'run-meta.json'), JSON.stringify(metaCode, null, 2))
        const settledCode = reconcileRunStatus(activeRun.clientRequestId)!
        assert.equal(settledCode.canContinueFixAndReReview, true)

        // 6a. Fail-closed ownerNote validation on cr.continueFixAndReReview (non-string & >16 KiB)
        await assert.rejects(
          () => w.request('cr.continueFixAndReReview', {
            clientRequestId: activeRun.clientRequestId,
            runId: settledCode.runId,
            ownerNote: 123 as unknown as string
          }),
          /string/i
        )
        await assert.rejects(
          () => w.request('cr.continueFixAndReReview', {
            clientRequestId: activeRun.clientRequestId,
            runId: settledCode.runId,
            ownerNote: 'a'.repeat(16 * 1024 + 1)
          }),
          /16 KiB/i
        )

        // 6b. Optional ownerNote on cr.continueFixAndReReview is persisted to round-3/owner-notes.md (0o600)
        // and referenced strictly by path (never shell-interpolated!) in both POSIX and PowerShell specs
        const guidanceNote = 'Keep existing export signature; do not run $(whoami) or `id`.'
        const continued = await w.request('cr.continueFixAndReReview', {
          clientRequestId: activeRun.clientRequestId,
          runId: settledCode.runId,
          expectedRevision: settledCode.revision,
          ownerNote: guidanceNote
        })
        assert.equal(continued.round, 3)
        assert.equal(continued.maxRounds, 3)
        assert.equal(continued.manualContinueRound, 3)
        assert.equal(continued.dedupedFindings, undefined, 'continueFixAndReReview must clear stale prior-round dedupedFindings')
        assert.equal(continued.manualExtensions?.length, 1)
        assert.equal(continued.manualExtensions?.[0].hasOwnerNotes, true)
        assert.equal(continued.ownerNotesPath, 'round-3/owner-notes.md')
        const notesPath = path.join(continued.reportDir, 'round-3', 'owner-notes.md')
        assert.ok(fs.existsSync(notesPath))
        if (process.platform !== 'win32') {
          assert.equal(fs.statSync(notesPath).mode & 0o777, 0o600)
        }
        assert.ok(fs.readFileSync(notesPath, 'utf8').includes(guidanceNote))
        const contSpecPosix = fs.readFileSync(path.join(continued.reportDir, 'coordinator-continue-r3.md'), 'utf8')
        assert.ok(contSpecPosix.includes(notesPath), 'coordinator-continue-r3.md references owner-notes.md by path')
        assert.equal(contSpecPosix.includes('$(whoami)'), false, 'raw ownerNote must never appear in coordinator-continue-r3.md')
        const contSpecWin = buildContinuationCoordinatorSpecMarkdown(continued, cfg, catalog, 'en', {
          fromRound: 2,
          fromMaxRounds: 2,
          nextRound: 3,
          newMaxRounds: 3,
          roundDir: path.join(continued.reportDir, 'round-3'),
          previousLedgerPath: path.join(continued.reportDir, 'round-3', 'previous-ledger.json'),
          previousReportPaths: [path.join(continued.reportDir, 'codex-review.md')],
          remainingHigh: 1,
          remainingMedium: 0,
          ownerNotesPath: notesPath,
          reusedExisting: true,
          platform: 'win32'
        })
        assert.ok(contSpecWin.includes('Invoke-OrcaCapture') && contSpecWin.includes(notesPath))
        assert.equal(contSpecWin.includes('$(whoami)'), false)
        assert.equal(fs.readFileSync(getConfigPath(), 'utf8'), configRawBefore, 'RPC must never mutate cr-models.json')
      } finally {
        await w.deactivate()
      }
    } finally {
      if (prevHome === undefined) delete process.env.HOME
      else process.env.HOME = prevHome
      if (prevUserProfile === undefined) delete process.env.USERPROFILE
      else process.env.USERPROFILE = prevUserProfile
      if (prevOrcaBin === undefined) delete process.env.CR_MODEL_SWITCHER_ORCA_BIN
      else process.env.CR_MODEL_SWITCHER_ORCA_BIN = prevOrcaBin
      if (prevLocale === undefined) delete process.env.REVIEWDOCK_UI_LOCALE
      else process.env.REVIEWDOCK_UI_LOCALE = prevLocale
    }
  })
})

test('Option 1+ Editable Config on Continuation: Origin -> Reviewer switch, removed proposer & empty sources fallback, followLatest, FrozenRoundSnapshot fixPlan, mixed LIFO undo/reapply, and single-reviewer self-fix', async () => {
  await withIsolatedEnv(async (tmpRoot) => {
    const wsPath = path.join(tmpRoot, 'repo-opt1-switch')
    initGitWorkspace(wsPath)
    const ws = makeWorkspace(wsPath, 'ws-opt1-switch')
    const catalog = makeTestCatalog()
    catalog.agents.antigravity = [
      { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', efforts: ['low', 'high'] },
      { id: 'gemini-3.5-pro', label: 'Gemini 3.5 Pro', efforts: ['low', 'high'], isDefault: true, defaultEffort: 'high' }
    ]

    const cfg = createDefaultConfig()
    cfg.reviewers = ['codex', 'claude']
    cfg.leadReviewer = 'claude'
    cfg.reviewPolicy.maxRounds = 1
    cfg.reviewPolicy.autoFixAndReReview = true
    cfg.reviewPolicy.fixWithReviewer = false

    const makeChatExec = (hasFocusedChat: boolean) => async (_bin: string, args: string[]) => {
      if (args[0] === 'terminal' && args[1] === 'list') return { stdout: JSON.stringify({ ok: true, result: { terminals: [], visualLayouts: [] } }), stderr: '' }
      if (args[0] === 'agent' && args[1] === 'list') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: {
              agents: hasFocusedChat
                ? [{ orcaSessionId: 'sess-opt1', kind: 'chat', agent: 'codex', state: 'idle', title: 'Main' }]
                : []
            }
          }),
          stderr: ''
        }
      }
      if (args[0] === 'worktree' && args[1] === 'ps') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: {
              worktrees: [{
                worktreeId: ws.workspaceId,
                hostId: 'local',
                path: wsPath,
                agents: hasFocusedChat
                  ? [{ orcaSessionId: 'sess-opt1', taskTitle: 'Main', activity: { listed: true, childOf: null } }]
                  : []
              }]
            }
          }),
          stderr: ''
        }
      }
      if (args[0] === 'agent' && args[1] === 'send') {
        return { stdout: JSON.stringify({ ok: true, result: { status: 'accepted', receipt: { requestId: 'req-opt1', orcaSessionId: 'sess-opt1', delivery: 'delivered' } } }), stderr: '' }
      }
      if (args[0] === 'agent' && args[1] === 'launch') {
        return { stdout: JSON.stringify({ ok: true, result: { status: 'accepted', launchRef: 'orca_session_id:coord-rev', launchSurface: 'chat' } }), stderr: '' }
      }
      return { stdout: JSON.stringify({ ok: true, result: {} }), stderr: '' }
    }

    let settled!: () => void
    const p = new Promise<void>(r => { settled = r })
    const r1 = runMultiAgentReview({ config: cfg, workspace: ws, catalog, clientRequestId: randomUUID(), dispatchMode: 'orchestrated', execute: makeChatExec(true), onSettled: () => settled() })
    await p

    const dir = r1.reportDir
    // Round 1 settles with origin fix patch + 3 remaining blockers (codex proposed RD-001, claude proposed RD-002, empty sources RD-003)
    fs.writeFileSync(
      path.join(dir, 'codex-review.md'),
      '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n```reviewdock-findings\n[{"severity":"high","file":"src/auth.ts","line":1,"title":"Removed proposer bug","evidence":"null"}]\n```\n'
    )
    fs.writeFileSync(
      path.join(dir, 'claude-review.md'),
      '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":0,"medium":1,"low":0,"info":0} -->\n```reviewdock-findings\n[{"severity":"medium","file":"src/auth.ts","line":1,"title":"Claude bug","evidence":"empty"}]\n```\n'
    )
    fs.writeFileSync(
      path.join(dir, 'lead-confirmation.md'),
      '# Lead R1\n```reviewdock-lead-confirmation\n{"round":1,"summary":"Confirmed both","items":[{"issueId":"RD-001","decision":"confirmed","severity":"high","rank":1},{"issueId":"RD-002","decision":"confirmed","severity":"medium","rank":2}]}\n```\n'
    )
    // Apply R1 origin edit + fix-summary-codex.md so R1 captures fix-origin.patch
    const r1Edited = 'export function check(x: any) { return x != null && x !== undefined }\n'
    fs.writeFileSync(path.join(wsPath, 'src', 'auth.ts'), r1Edited)
    fs.writeFileSync(
      path.join(dir, 'fix-summary-codex.md'),
      '<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":1,"changedFiles":["src/auth.ts"],"testsPassed":true} -->\n# R1 Origin Fix\n'
    )
    let r1Settled = reconcileRunStatus(r1.clientRequestId)!
    assert.equal(r1Settled.fixPlan?.executor, 'origin')
    assert.ok(fs.existsSync(path.join(dir, 'fix-origin.patch')))

    // Inject an edge-case orphan entry with empty sources[] into findings-ledger.json
    const ledgerDisk = readFindingsLedger(dir)!
    ledgerDisk.entries.push({
      issueId: 'RD-003',
      severity: 'medium',
      file: 'src/auth.ts',
      line: 1,
      title: 'Orphan finding with empty sources',
      firstSeenRound: 1,
      lastSeenRound: 1,
      sources: [],
      observations: [],
      validity: 'confirmed',
      disposition: 'none',
      verification: 'unverified',
      history: []
    })
    fs.writeFileSync(path.join(dir, 'findings-ledger.json'), JSON.stringify(ledgerDisk, null, 2))
    r1Settled = reconcileRunStatus(r1.clientRequestId)!

    // Switch live config before Round 2:
    // - Origin -> Reviewer (fixWithReviewer: true)
    // - Replace codex with antigravity (with followLatest: true -> resolves gemini-3.5-pro!)
    // - Keep claude as Lead Reviewer
    const cfgR2 = structuredClone(cfg)
    cfgR2.reviewPolicy.fixWithReviewer = true
    cfgR2.reviewers = ['antigravity', 'claude']
    cfgR2.leadReviewer = 'claude'
    cfgR2.agents.antigravity = { model: 'gemini-2.5-pro', effort: 'high', followLatest: true }

    // Reviewer mode succeeds even with NO focused chat (Strategy 2 orchestrator-only launch is legal for reviewer self-fix)
    const r2 = await continueFixAndReReview({ run: r1Settled, config: cfgR2, catalog, execute: makeChatExec(false) })
    assert.equal(r2.round, 2)
    assert.equal(r2.fixPlan?.executor, 'reviewer')
    assert.equal(r2.fixPlan?.reviewerFixMode, 'proposer-sequential')
    assert.deepEqual(r2.expected, ['antigravity', 'claude'])
    assert.equal(r2.leadReviewer, 'claude')
    assert.equal(r2.launched.find(x => x.agent === 'antigravity')?.effective.model, 'gemini-3.5-pro', 'followLatest must resolve live against catalog on continuation')
    assert.equal(r2.manualExtensions?.[0]?.fixerRole, 'reviewer')
    assert.deepEqual(r2.manualExtensions?.[0]?.reviewers, ['antigravity', 'claude'])
    assert.equal(r2.manualExtensions?.[0]?.leadReviewer, 'claude')

    // Removed proposer RD-001 (was codex) AND empty-sources RD-003 must both reassign to Lead (claude) with zero dropped blockers!
    assert.deepEqual(r2.fixHandoff?.queue?.map(s => s.agent), ['claude'])
    assert.deepEqual(r2.fixHandoff?.queue?.[0]?.ownedIssueIds, ['RD-001', 'RD-002', 'RD-003'])
    const specR2 = fs.readFileSync(path.join(dir, 'coordinator-continue-r2.md'), 'utf8')
    assert.ok(specR2.includes('reassigned from removed/unmapped proposer'), 'continuation spec must note reassigned proposer ownership')

    // Verify FrozenRoundSnapshotFile preserved Round 1's frozen origin fixPlan & old expected lineup accurately
    const frozenR1 = readFrozenRoundSnapshot(dir, 1)
    assert.ok(frozenR1)
    assert.equal(frozenR1.fixPlan?.executor, 'origin')
    assert.deepEqual(frozenR1.expected, ['codex', 'claude'])
    const snapR1Before = buildRoundSnapshot(r2, { runId: r2.runId, round: 1 })
    assert.equal(snapR1Before.ok, true)
    assert.deepEqual(snapR1Before.snapshot?.launched.map(s => s.agent), ['codex', 'claude'])
    assert.equal(snapR1Before.snapshot?.fixProcess?.steps[0]?.role, 'origin')

    // Apply Round 2 reviewer edit on same file src/auth.ts -> captures round-2/fix-reviewer-claude.patch
    const r2Edited = 'export function check(x: any) { return typeof x === "string" && x.length > 0 }\n'
    fs.writeFileSync(path.join(wsPath, 'src', 'auth.ts'), r2Edited)
    fs.writeFileSync(
      path.join(dir, 'round-2', 'fix-summary-claude.md'),
      '<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":1,"changedFiles":["src/auth.ts"],"testsPassed":true} -->\n# R2 Reviewer Fix\n'
    )
    const r2Mid = reconcileRunStatus(r2.clientRequestId)!
    assert.ok(fs.existsSync(path.join(dir, 'round-2', 'fix-reviewer-claude.patch')))

    // LIFO check: reverting R1 origin patch before R2 reviewer patch must fail with LIFO guidance
    const badOrder = revertFixerPatch({
      clientRequestId: r2Mid.clientRequestId,
      agent: 'codex',
      targetRunId: r2Mid.runId,
      targetReportDir: dir
    })
    assert.equal(badOrder.reverted, false)
    assert.match(badOrder.error || '', /LIFO|overlap/i)

    // Proper LIFO undo: R2 reviewer patch -> R1 origin patch, then FIFO reapply R1 -> R2
    const undoR2 = revertFixerPatch({
      clientRequestId: r2Mid.clientRequestId,
      agent: 'claude',
      targetRunId: r2Mid.runId,
      targetReportDir: path.join(dir, 'round-2')
    })
    assert.equal(undoR2.reverted, true)
    assert.equal(fs.readFileSync(path.join(wsPath, 'src', 'auth.ts'), 'utf8'), r1Edited)

    const undoR1 = revertFixerPatch({
      clientRequestId: undoR2.run.clientRequestId,
      agent: 'codex',
      targetRunId: undoR2.run.runId,
      targetReportDir: dir
    })
    assert.equal(undoR1.reverted, true)
    // Snapshot for R1 reflects revertedAt immediately
    const snapR1Reverted = buildRoundSnapshot(undoR1.run, { runId: undoR1.run.runId, round: 1 })
    assert.ok(snapR1Reverted.snapshot?.fixProcess?.steps[0]?.revertedAt)

    const reapplyR1 = reapplyFixerPatch({
      clientRequestId: undoR1.run.clientRequestId,
      agent: 'codex',
      targetRunId: undoR1.run.runId,
      targetReportDir: dir
    })
    assert.equal(reapplyR1.reverted !== undefined ? false : reapplyR1.reapplied, true)
    // Snapshot for R1 authoritatively clears revertedAt after reapply!
    const snapR1Reapplied = buildRoundSnapshot(reapplyR1.run, { runId: reapplyR1.run.runId, round: 1 })
    assert.equal(snapR1Reapplied.snapshot?.fixProcess?.steps[0]?.revertedAt, undefined)

    // Settle R2 with blocking finding and test switching to single-reviewer self-fix on R3
    fs.writeFileSync(
      path.join(dir, 'round-2', 'antigravity-review.md'),
      '<!-- reviewdock-summary {"round":2,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n```reviewdock-verification\n[{"issueId":"RD-001","result":"not_fixed","note":"still broken"},{"issueId":"RD-002","result":"fixed"},{"issueId":"RD-003","result":"fixed"}]\n```\n'
    )
    fs.writeFileSync(
      path.join(dir, 'round-2', 'claude-review.md'),
      '<!-- reviewdock-summary {"round":2,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\n```reviewdock-verification\n[{"issueId":"RD-001","result":"fixed"},{"issueId":"RD-002","result":"fixed"},{"issueId":"RD-003","result":"fixed"}]\n```\n'
    )
    fs.writeFileSync(
      path.join(dir, 'round-2', 'lead-confirmation.md'),
      '# Lead R2\n```reviewdock-lead-confirmation\n{"round":2,"summary":"RD-001 still open","items":[{"issueId":"RD-001","decision":"confirmed","severity":"high","rank":1}]}\n```\n'
    )
    const r2Settled = reconcileRunStatus(r2.clientRequestId)!
    const cfgSingle = structuredClone(cfgR2)
    cfgSingle.reviewers = ['antigravity']
    const r3 = await continueFixAndReReview({ run: r2Settled, config: cfgSingle, catalog, execute: makeChatExec(false) })
    assert.equal(r3.round, 3)
    assert.equal(r3.fixPlan?.executor, 'reviewer')
    assert.equal(r3.fixPlan?.reviewerFixMode, 'single-self-fix')
    assert.equal(r3.fixPlan?.hasIndependentReReview, false)
    assert.equal(r3.leadReviewer, undefined, 'Single reviewer must automatically clear Lead Reviewer')
  })
})

test('Option 1+ Fail-Closed Reviewer -> Origin Guard: rejects no-origin-session & non-git BEFORE mutating run-meta.json or freezing snapshots', async () => {
  await withIsolatedEnv(async (tmpRoot) => {
    const wsPath = path.join(tmpRoot, 'repo-failclosed-origin')
    initGitWorkspace(wsPath)
    const ws = makeWorkspace(wsPath, 'ws-failclosed-origin')
    const catalog = makeTestCatalog()
    const cfg = createDefaultConfig()
    cfg.reviewers = ['codex', 'claude']
    cfg.reviewPolicy.maxRounds = 1
    cfg.reviewPolicy.autoFixAndReReview = true
    cfg.reviewPolicy.fixWithReviewer = true

    const noSessionExec = async (_bin: string, args: string[]) => {
      if (args[0] === 'terminal' && args[1] === 'list') return { stdout: JSON.stringify({ ok: true, result: { terminals: [], visualLayouts: [] } }), stderr: '' }
      if (args[0] === 'agent' && args[1] === 'list') return { stdout: JSON.stringify({ ok: true, result: { agents: [] } }), stderr: '' }
      if (args[0] === 'agent' && args[1] === 'launch') {
        return { stdout: JSON.stringify({ ok: true, result: { status: 'accepted', launchRef: 'orca_session_id:coord-rev', launchSurface: 'chat' } }), stderr: '' }
      }
      return { stdout: JSON.stringify({ ok: true, result: {} }), stderr: '' }
    }

    let settled!: () => void
    const p = new Promise<void>(r => { settled = r })
    const r1 = runMultiAgentReview({ config: cfg, workspace: ws, catalog, clientRequestId: randomUUID(), dispatchMode: 'orchestrated', execute: noSessionExec, onSettled: () => settled() })
    await p

    const dir = r1.reportDir
    fs.writeFileSync(
      path.join(dir, 'codex-review.md'),
      '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n```reviewdock-findings\n[{"severity":"high","file":"src/auth.ts","line":1,"title":"Bug","evidence":"e"}]\n```\n'
    )
    fs.writeFileSync(
      path.join(dir, 'claude-review.md'),
      '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\n'
    )
    const r1Settled = reconcileRunStatus(r1.clientRequestId)!
    const metaRawBefore = fs.readFileSync(path.join(dir, 'run-meta.json'), 'utf8')

    // Switch live config to origin (fixWithReviewer: false) with NO focused session -> MUST reject BEFORE any disk write!
    const cfgOrigin = structuredClone(cfg)
    cfgOrigin.reviewPolicy.fixWithReviewer = false
    await assert.rejects(
      () => continueFixAndReReview({ run: r1Settled, config: cfgOrigin, catalog, execute: noSessionExec }),
      /No reusable active chat|no-origin-session/i
    )
    assert.equal(fs.readFileSync(path.join(dir, 'run-meta.json'), 'utf8'), metaRawBefore, 'run-meta.json must be untouched on fail-closed rejection')
    assert.equal(fs.existsSync(path.join(dir, 'round-snapshots', 'round-1.json')), false, 'must not freeze snapshot on fail-closed rejection')
    assert.equal(fs.existsSync(path.join(dir, 'round-2')), false, 'must not create round-2 dir on fail-closed rejection')

    // Non-Git directory check (created inside os.tmpdir(), outside any git repo) -> rejects with non-git BEFORE any disk write!
    const nonGitDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cr-nongit-test-')))
    try {
      const nonGitRun = { ...structuredClone(r1Settled), workspacePath: nonGitDir, kind: 'folder' as const }
      const metaNonGit = JSON.parse(metaRawBefore) as CrReviewLaunchResult
      metaNonGit.workspacePath = nonGitDir
      metaNonGit.kind = 'folder'
      fs.writeFileSync(path.join(dir, 'run-meta.json'), JSON.stringify(metaNonGit, null, 2))
      const metaNonGitBefore = fs.readFileSync(path.join(dir, 'run-meta.json'), 'utf8')
      await assert.rejects(
        () => continueFixAndReReview({ run: nonGitRun, config: cfg, catalog, execute: noSessionExec }),
        /Git/i
      )
      assert.equal(fs.readFileSync(path.join(dir, 'run-meta.json'), 'utf8'), metaNonGitBefore, 'non-git fail-closed must leave run-meta.json untouched')
    } finally {
      fs.rmSync(nonGitDir, { recursive: true, force: true })
    }
  })
})

test('Option 1+ Read-Only Paused -> Fix Unlock, Triage-Script Round-Scoped Continuation & Cleared Lead, Arch Review Mode Spec & History Patch Undo After Read-Only', async () => {
  await withIsolatedEnv(async (tmpRoot) => {
    const wsPath = path.join(tmpRoot, 'repo-ro-to-fix')
    initGitWorkspace(wsPath)
    const ws = makeWorkspace(wsPath, 'ws-ro-to-fix')
    const catalog = makeTestCatalog()

    // Start Architecture Mode in read-only (autoFix = false, maxRounds = 3) with Lead = claude
    const cfg = createDefaultConfig()
    cfg.reviewMode = 'architecture'
    cfg.reviewers = ['codex', 'claude']
    cfg.leadReviewer = 'claude'
    cfg.reviewPolicy.maxRounds = 3
    cfg.reviewPolicy.autoFixAndReReview = false
    cfg.reviewPolicy.allowDirectFixAndReReview = false
    cfg.reviewPolicy.fixWithReviewer = false

    const mockExec = async (_bin: string, args: string[]) => {
      if (args[0] === 'terminal' && args[1] === 'list') return { stdout: JSON.stringify({ ok: true, result: { terminals: [], visualLayouts: [] } }), stderr: '' }
      if (args[0] === 'agent' && args[1] === 'list') return { stdout: JSON.stringify({ ok: true, result: { agents: [] } }), stderr: '' }
      if (args[0] === 'agent' && args[1] === 'launch') {
        return { stdout: JSON.stringify({ ok: true, result: { status: 'accepted', launchRef: 'orca_session_id:coord-ro', launchSurface: 'chat' } }), stderr: '' }
      }
      return { stdout: JSON.stringify({ ok: true, result: {} }), stderr: '' }
    }

    let settled!: () => void
    const p = new Promise<void>(r => { settled = r })
    const r1 = runMultiAgentReview({ config: cfg, workspace: ws, catalog, clientRequestId: randomUUID(), dispatchMode: 'orchestrated', execute: mockExec, onSettled: () => settled() })
    await p

    const dir = r1.reportDir
    fs.writeFileSync(
      path.join(dir, 'codex-review.md'),
      '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n```reviewdock-findings\n[{"severity":"high","file":"src/auth.ts","line":1,"title":"Arch flaw","evidence":"missing check"}]\n```\n'
    )
    fs.writeFileSync(
      path.join(dir, 'claude-review.md'),
      '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\n'
    )
    fs.writeFileSync(
      path.join(dir, 'codex-cross-review.md'),
      '# Cross\n```reviewdock-cross-review\n{"round":1,"converged":true,"agreements":["fix auth"],"disagreements":[],"additions":[]}\n```\n'
    )
    fs.writeFileSync(
      path.join(dir, 'claude-cross-review.md'),
      '# Cross\n```reviewdock-cross-review\n{"round":1,"converged":true,"agreements":["fix auth"],"disagreements":[],"additions":[]}\n```\n'
    )
    fs.writeFileSync(
      path.join(dir, 'lead-confirmation.md'),
      '# Lead\n```reviewdock-lead-confirmation\n{"round":1,"summary":"Confirmed","items":[{"issueId":"RD-001","decision":"confirmed","severity":"high","rank":1}]}\n```\n'
    )
    const r1Settled = reconcileRunStatus(r1.clientRequestId)!
    assert.equal(r1Settled.round, 1)
    assert.equal(r1Settled.maxRounds, 3)
    assert.equal(r1Settled.fixPlan?.executor, 'none')
    assert.equal(evaluateContinueFixAndReReview(r1Settled).eligible, false, 'without live targetFixPlan, historical read-only run stays fix-disabled')

    // Flip live config ON (fixWithReviewer: true) AND intentionally clear leadReviewer!
    const cfgFix = structuredClone(cfg)
    cfgFix.reviewPolicy.autoFixAndReReview = true
    cfgFix.reviewPolicy.allowDirectFixAndReReview = true
    cfgFix.reviewPolicy.fixWithReviewer = true
    delete cfgFix.leadReviewer

    const liveElig = evaluateContinueFixAndReReview(r1Settled, undefined, {
      targetFixPlan: {
        executor: 'reviewer',
        reviewerFixMode: 'proposer-sequential',
        reason: 'ok',
        autoFixRequested: true,
        fixWithReviewerRequested: true,
        hasIndependentReReview: true
      }
    })
    assert.equal(liveElig.eligible, true, 'read-only paused run at R1/3 with H/M must unlock when live targetFixPlan enables fixing')

    const r2 = await continueFixAndReReview({ run: r1Settled, config: cfgFix, catalog, execute: mockExec })
    assert.equal(r2.round, 2)
    assert.equal(r2.manualContinueRound, 2)
    assert.equal(r2.fixPlan?.executor, 'reviewer')
    assert.equal(r2.leadReviewer, undefined, 'clearing Lead Reviewer must clear target.leadReviewer')
    assert.equal(readCoordinatorState(dir)?.leadReviewer, undefined)

    // Verify Architecture coordinator spec outputs `Review mode: architecture` (not hardcoded `code`)
    const specR2 = fs.readFileSync(path.join(dir, 'coordinator-continue-r2.md'), 'utf8')
    assert.ok(specR2.includes('Review mode: architecture'), 'coordinator-continue-r2.md must use run.reviewMode (architecture)')

    // Apply R2 fix patch, write R2 reports, and execute prepare-triage.mjs directly!
    fs.writeFileSync(path.join(wsPath, 'src', 'auth.ts'), 'export function check(x: any) { return Boolean(x) }\n')
    fs.writeFileSync(
      path.join(dir, 'round-2', 'fix-summary-codex.md'),
      '<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":1,"changedFiles":["src/auth.ts"],"testsPassed":true} -->\n# R2 Fix\n'
    )
    fs.writeFileSync(
      path.join(dir, 'round-2', 'codex-review.md'),
      '<!-- reviewdock-summary {"round":2,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n```reviewdock-verification\n[{"issueId":"RD-001","result":"not_fixed","note":"needs more"}]\n```\n'
    )
    fs.writeFileSync(
      path.join(dir, 'round-2', 'claude-review.md'),
      '<!-- reviewdock-summary {"round":2,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n```reviewdock-verification\n[{"issueId":"RD-001","result":"not_fixed","note":"needs more"}]\n```\n'
    )
    fs.writeFileSync(
      path.join(dir, 'round-2', 'codex-cross-review.md'),
      '# Cross\n```reviewdock-cross-review\n{"round":2,"converged":true,"agreements":["still open"],"disagreements":[],"additions":[]}\n```\n'
    )
    fs.writeFileSync(
      path.join(dir, 'round-2', 'claude-cross-review.md'),
      '# Cross\n```reviewdock-cross-review\n{"round":2,"converged":true,"agreements":["still open"],"disagreements":[],"additions":[]}\n```\n'
    )
    // Run prepare-triage.mjs to verify round-scoped continuation & cleared Lead non-resurrection
    execFileSync(
      process.execPath,
      [
        path.join(dir, 'prepare-triage.mjs'),
        '--dir', dir,
        '--round-dir', path.join(dir, 'round-2'),
        '--prev', path.join(dir, 'round-2', 'previous-ledger.json')
      ],
      { encoding: 'utf8' }
    )
    const r2Ledger = readFindingsLedger(dir)!
    assert.equal(r2Ledger.leadReviewer, undefined, 'prepare-triage.mjs must NOT resurrect cleared leadReviewer')
    assert.equal(r2Ledger.entries.find(e => e.issueId === 'RD-001')?.requiresVerification, true, 'R2 fix round must require verification of R1 blocker')

    const r2Settled = reconcileRunStatus(r2.clientRequestId)!
    assert.ok(fs.existsSync(path.join(dir, 'round-2', 'fix-reviewer-codex.patch')))

    // Now switch back to read-only (autoFix = false) via continueNextRound -> Round 3
    const cfgBackRo = structuredClone(cfgFix)
    cfgBackRo.reviewPolicy.autoFixAndReReview = false
    cfgBackRo.reviewPolicy.allowDirectFixAndReReview = false
    const r3Ro = await continueNextRound({ run: r2Settled, config: cfgBackRo, catalog, execute: mockExec })
    assert.equal(r3Ro.round, 3)
    assert.equal(r3Ro.fixPlan?.executor, 'none')

    // Reverting Round 2's architecture patch MUST still succeed even though Round 3 switched back to read-only!
    const undoArch = revertFixerPatch({
      clientRequestId: r3Ro.clientRequestId,
      agent: 'codex',
      targetRunId: r3Ro.runId,
      targetReportDir: path.join(dir, 'round-2')
    })
    assert.equal(undoArch.reverted, true, 'Switching an architecture run back to read-only must NOT block undoing patches from earlier writable rounds')
  })
})

test('Option 1+ Active Hook Cursor Isolation (runId:rN) when Codex Fast & Devin slots change on continuation', async () => {
  await withIsolatedEnv(async (tmpRoot) => {
    const wsPath = path.join(tmpRoot, 'repo-hook-iso')
    initGitWorkspace(wsPath)
    const ws = makeWorkspace(wsPath, 'ws-hook-iso')
    const catalog = makeTestCatalog()

    const cfg = createDefaultConfig()
    cfg.reviewers = ['codex', 'devin']
    cfg.reviewPolicy.maxRounds = 1
    cfg.reviewPolicy.autoFixAndReReview = false
    cfg.reviewPolicy.allowDirectFixAndReReview = false
    cfg.agents.codex = { model: 'gpt-5.4', effort: 'high' } // R1: standard speed
    cfg.agents.devin = { vendor: 'Anthropic', family: 'Claude Sonnet 4.6', model: 'swe-1.5' }

    const mockExec = async (_bin: string, args: string[]) => {
      if (args[0] === 'terminal' && args[1] === 'list') return { stdout: JSON.stringify({ ok: true, result: { terminals: [], visualLayouts: [] } }), stderr: '' }
      if (args[0] === 'agent' && args[1] === 'list') return { stdout: JSON.stringify({ ok: true, result: { agents: [] } }), stderr: '' }
      if (args[0] === 'agent' && args[1] === 'launch') {
        return { stdout: JSON.stringify({ ok: true, result: { status: 'accepted', launchRef: 'orca_session_id:coord-hook', launchSurface: 'chat' } }), stderr: '' }
      }
      return { stdout: JSON.stringify({ ok: true, result: {} }), stderr: '' }
    }

    let settled!: () => void
    const p = new Promise<void>(r => { settled = r })
    const r1 = runMultiAgentReview({ config: cfg, workspace: ws, catalog, clientRequestId: randomUUID(), dispatchMode: 'orchestrated', execute: mockExec, onSettled: () => settled() })
    await p

    const r1Codex = getActiveCodexLaunchSlots(ws.workspaceId, catalog)
    const r1Devin = getActiveDevinLaunchSlots(ws.workspaceId)
    assert.equal(r1Codex?.runId, `${r1.runId}:r1`)
    assert.equal(r1Devin?.runId, `${r1.runId}:r1`)
    assert.equal(r1Codex?.slots[0]?.serviceTier, undefined)
    assert.equal(r1Devin?.slots[0]?.model, 'swe-1.5')

    // Settle R1 (2 reviewers without Lead -> r.1 + r.2 peer cross-review)
    fs.writeFileSync(path.join(r1.reportDir, 'codex-review.md'), '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\n')
    fs.writeFileSync(path.join(r1.reportDir, 'devin-review.md'), '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\n')
    fs.writeFileSync(path.join(r1.reportDir, 'codex-cross-review.md'), '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\n```reviewdock-cross-review\n{"round":1,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n')
    fs.writeFileSync(path.join(r1.reportDir, 'devin-cross-review.md'), '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\n```reviewdock-cross-review\n{"round":1,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n')
    const r1Settled = reconcileRunStatus(r1.clientRequestId)!

    // Update R2 config: enable Codex Fast (priority) + change Devin model to claude-opus-4-6-fast
    const cfgR2 = structuredClone(cfg)
    cfgR2.agents.codex = { model: 'gpt-5.4', effort: 'high', speed: 'fast', fast: true, serviceTier: 'priority' }
    cfgR2.agents.devin = { vendor: 'Anthropic', family: 'Claude Opus 4.6', model: 'claude-opus-4-6-fast', speed: 'fast', fast: true }

    const r2 = await continueNextRound({ run: r1Settled, config: cfgR2, catalog, execute: mockExec })
    const r2Codex = getActiveCodexLaunchSlots(ws.workspaceId, catalog)
    const r2Devin = getActiveDevinLaunchSlots(ws.workspaceId)
    assert.equal(r2Codex?.runId, `${r2.runId}:r2`, 'R2 active Codex hook runId must isolate cursor by round')
    assert.equal(r2Devin?.runId, `${r2.runId}:r2`, 'R2 active Devin hook runId must isolate cursor by round')
    assert.equal(r2Codex?.slots[0]?.serviceTier, 'priority', 'R2 Codex hook must pick up updated Fast serviceTier')
    assert.equal(r2Devin?.slots[0]?.model, 'claude-opus-4-6-fast', 'R2 Devin hook must pick up updated DEVIN_MODEL')
  })
})
