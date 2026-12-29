import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { assert, test } from 'orca/testing'
import { createDefaultConfig } from './config'
import type { CrCatalog, CrConfig, CrFindingsLedger, CrReviewLaunchResult } from './protocol'
import {
  buildContinuationCoordinatorSpecMarkdown,
  buildCoordinatorSpecMarkdown,
  buildReadOnlyContinuationCoordinatorSpecMarkdown,
  buildRunSummaryMarkdown,
  computeSummaryFingerprint,
  continueFixAndReReview,
  continueNextRound,
  evaluateGate,
  isDesignProposalRun,
  runMultiAgentReview
} from './review-runner'
import { buildOrReconcileFindingsLedger, syncRunFindingsLedger } from './runner/ledger'
import { parseReviewCrossReviewBlock } from './runner/report-parse'
import { saveRun } from './runner/run-store'
import { writePrepareTriageScript } from './runner/triage-script'

const TEST_CATALOG: CrCatalog = {
  devinVendors: [],
  agents: {
    codex: [{ id: 'gpt-5.4', label: 'GPT-5.4', efforts: ['medium', 'high'] }],
    claude: [{ id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', efforts: ['medium', 'high'] }],
    antigravity: [{ id: 'gemini-3-pro', label: 'Gemini 3 Pro', efforts: ['medium', 'high'] }],
    pi: [],
    'mimo-code': [],
    cursor: [],
    opencode: []
  },
  sources: {
    codex: 'builtin',
    claude: 'builtin',
    antigravity: 'builtin',
    pi: 'builtin',
    'mimo-code': 'builtin',
    cursor: 'builtin',
    opencode: 'builtin'
  },
  devinSource: 'builtin',
  refreshedAt: '2026-01-01T00:00:00Z'
}

function makeTempProject(): { root: string; repoDir: string; reportRoot: string; cleanup: () => void } {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(process.cwd(), '.cr-fixture-item131-')))
  const repoDir = path.join(root, 'sample-app')
  const reportRoot = path.join(root, 'cr-reports')
  const prevReportRoot = process.env.CR_MODEL_SWITCHER_REPORTS_DIR
  process.env.CR_MODEL_SWITCHER_REPORTS_DIR = reportRoot
  fs.mkdirSync(reportRoot, { recursive: true })
  fs.mkdirSync(path.join(repoDir, 'docs'), { recursive: true })
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true })
  fs.writeFileSync(path.join(repoDir, 'src', 'service.ts'), 'export async function loadItem(id: string) { return id }\n')
  fs.writeFileSync(path.join(repoDir, 'docs', 'design.md'), '# Sample Design\n\nCalls loadItem synchronously.\n')
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['add', '-A'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' })
  return {
    root,
    repoDir,
    reportRoot,
    cleanup: () => {
      if (prevReportRoot === undefined) delete process.env.CR_MODEL_SWITCHER_REPORTS_DIR
      else process.env.CR_MODEL_SWITCHER_REPORTS_DIR = prevReportRoot
      fs.rmSync(root, { recursive: true, force: true })
    }
  }
}

function makeDesignRunBase(repoDir: string, reportDir: string, opts: { leadReviewer?: 'codex' | 'claude'; autoFix?: boolean } = {}): CrReviewLaunchResult {
  fs.mkdirSync(reportDir, { recursive: true })
  const autoFix = Boolean(opts.autoFix)
  return {
    runId: '20260101T000000Z-sample01',
    revision: 1,
    clientRequestId: 'req-sample-01',
    round: 1,
    startedAt: 1700000000000,
    reportDir,
    project: 'sample-app',
    workspaceId: 'ws-sample',
    workspacePath: repoDir,
    dispatchSettled: true,
    dispatchMode: 'orchestrated',
    hostId: 'local',
    kind: 'repo',
    branch: 'main',
    focus: 'Check async boundaries',
    reviewMode: 'code',
    reviewScope: 'conversation',
    resolvedEffectiveMode: 'conversation',
    resolvedScopeSummary: 'conversation · docs/design.md',
    designDocs: [
      {
        inputPath: 'docs/design.md',
        resolvedPath: path.join(repoDir, 'docs', 'design.md'),
        relPath: 'docs/design.md',
        name: 'design.md',
        isExternal: false,
        snapshotPath: path.join(reportDir, 'design-inputs', '01-design.md'),
        sha256: 'abc123',
        bytes: 48,
        lineCount: 3,
        mtimeMs: 1700000000000
      }
    ],
    maxRounds: 3,
    allowPassAtMaxRoundsWithoutMediumOrHigh: true,
    autoFixAndReReview: autoFix,
    fixWithReviewer: false,
    fixPlan: autoFix
      ? {
          executor: 'origin',
          agent: 'codex',
          reason: 'origin-session',
          autoFixRequested: true,
          fixWithReviewerRequested: false,
          hasIndependentReReview: true
        }
      : {
          executor: 'none',
          reason: 'policy-off',
          autoFixRequested: false,
          fixWithReviewerRequested: false,
          hasIndependentReReview: false
        },
    allowDirectFixAndReReview: autoFix,
    autoCloseCompletedSessions: true,
    originReviewers: ['codex', 'claude'],
    ...(opts.leadReviewer ? { leadReviewer: opts.leadReviewer } : {}),
    selectionSource: 'configured',
    authorizedSubstitutes: [],
    expected: ['codex', 'claude'],
    actual: ['codex', 'claude'],
    failed: [],
    reportsComplete: true,
    launched: [
      {
        agent: 'codex',
        requested: { model: 'gpt-5.4', effort: 'high' },
        effective: { model: 'gpt-5.4', effort: 'high' },
        stage: 'reportReady',
        status: 'accepted',
        startedAt: 1700000000000,
        completedAt: 1700000010000,
        reportPath: path.join(reportDir, 'codex-review.md'),
        ...(!opts.leadReviewer ? { crossReviewReportPath: path.join(reportDir, 'codex-cross-review.md') } : {})
      },
      {
        agent: 'claude',
        requested: { model: 'claude-sonnet-4-6', effort: 'high' },
        effective: { model: 'claude-sonnet-4-6', effort: 'high' },
        stage: 'reportReady',
        status: 'accepted',
        startedAt: 1700000000000,
        completedAt: 1700000012000,
        reportPath: path.join(reportDir, 'claude-review.md'),
        ...(!opts.leadReviewer ? { crossReviewReportPath: path.join(reportDir, 'claude-cross-review.md') } : {})
      }
    ]
  }
}

test('Design / Plan + Lead: emits single consolidated design synthesis prompt (read-only & Round 2+), skips cross-review, and renders synthesis in review-summary.md', () => {
  const { repoDir, reportRoot, cleanup } = makeTempProject()
  try {
    const reportDir = path.join(reportRoot, 'sample-app', 'run-lead')
    const cfg: CrConfig = {
      ...createDefaultConfig(),
      reviewMode: 'code',
      reviewers: ['codex', 'claude'],
      leadReviewer: 'codex',
      reviewPolicy: {
        ...createDefaultConfig().reviewPolicy,
        reviewScope: 'conversation',
        autoFixAndReReview: false
      }
    }
    const run = makeDesignRunBase(repoDir, reportDir, { leadReviewer: 'codex', autoFix: false })
    assert.equal(isDesignProposalRun(run), true)

    // Round 1 coordinator spec: MUST skip Step 2.2 cross-review and require Lead consolidated design synthesis even in read-only mode.
    const r1Spec = buildCoordinatorSpecMarkdown(run, cfg, TEST_CATALOG, 'en', {
      reusedExisting: true,
      agent: 'codex'
    })
    assert.equal(r1Spec.includes('Step 2.2 — Sub-phase'), false, 'Lead active MUST skip peer cross-review')
    assert.equal(r1Spec.includes('Lead Reviewer Final Design Curation & Consolidated Synthesis'), true)
    assert.equal(r1Spec.includes('Final Consolidated Design Review Synthesis'), true)
    assert.equal(r1Spec.includes('"architectureRecommendation"'), true)
    assert.equal(r1Spec.includes('EVEN in read-only mode'), true)
    assert.equal(r1Spec.includes('0 blocking'), true)
    assert.equal(r1Spec.includes('Mandatory Lead Synthesis In Read-Only Mode'), true)

    // Round 2+ design continuation specs (both fix-and-rereview & read-only): MUST reference revised-proposal.md / proposal-r<n>.diff / designDocs.
    const round2Dir = path.join(reportDir, 'round-2')
    fs.mkdirSync(round2Dir, { recursive: true })
    const r2FixSpec = buildContinuationCoordinatorSpecMarkdown(
      { ...run, round: 2, maxRounds: 3, autoFixAndReReview: true },
      cfg,
      TEST_CATALOG,
      'en',
      {
        fromRound: 1,
        fromMaxRounds: 2,
        nextRound: 2,
        newMaxRounds: 3,
        roundDir: round2Dir,
        previousLedgerPath: path.join(round2Dir, 'previous-ledger.json'),
        previousReportPaths: [path.join(reportDir, 'codex-review.md')],
        reusedExisting: true,
        coordinatorAgent: 'codex'
      }
    )
    assert.equal(r2FixSpec.includes('revised-proposal.md'), true)
    assert.equal(r2FixSpec.includes('proposal-r<n>.diff'), true)
    assert.equal(r2FixSpec.includes('Final Consolidated Design Review Synthesis'), true)
    assert.equal(r2FixSpec.includes('architectureRecommendation'), true)

    const r2RoSpec = buildReadOnlyContinuationCoordinatorSpecMarkdown(
      { ...run, round: 2, maxRounds: 3 },
      cfg,
      TEST_CATALOG,
      'en',
      {
        fromRound: 1,
        fromMaxRounds: 2,
        nextRound: 2,
        newMaxRounds: 3,
        roundDir: round2Dir,
        previousLedgerPath: path.join(round2Dir, 'previous-ledger.json'),
        previousReportPaths: [path.join(reportDir, 'codex-review.md')],
        reusedExisting: true,
        coordinatorAgent: 'codex'
      }
    )
    assert.equal(r2RoSpec.includes('Final Consolidated Design Review Synthesis'), true)
    assert.equal(r2RoSpec.includes('architectureRecommendation'), true)

    // Gate check: with 0 blocking / Low-only findings + Lead pending -> MUST remain IN_PROGRESS (leadConfirming)
    run.launched[0].findings = { parsed: true, high: 0, medium: 0, low: 1, info: 0, total: 1, verdict: 'pass_with_notes' }
    run.launched[1].findings = { parsed: true, high: 0, medium: 0, low: 0, info: 0, total: 0, verdict: 'pass' }
    run.leadConfirmation = {
      slotId: 'codex',
      agent: 'codex',
      phase: 'confirming',
      reportPath: path.join(reportDir, 'lead-confirmation.md'),
      startedAt: Date.now()
    }
    const gatePending = evaluateGate(run)
    assert.equal(gatePending.verdict, 'IN_PROGRESS')
    assert.equal(gatePending.reason, 'leadConfirming')

    // Once Lead confirms with architectureRecommendation, review-summary.md MUST render the full consolidated design synthesis even under reviewMode === 'code'!
    fs.writeFileSync(path.join(reportDir, 'lead-confirmation.md'), '# Lead Consolidated Synthesis\n')
    run.leadConfirmation = {
      slotId: 'codex',
      agent: 'codex',
      phase: 'confirmed',
      reportPath: path.join(reportDir, 'lead-confirmation.md'),
      startedAt: 1700000015000,
      completedAt: 1700000020000,
      confirmedCount: 1,
      rejectedCount: 1,
      downgradedCount: 0,
      addedCount: 0,
      summary: 'Async contract needs explicit await boundary; speculative cache layer rejected.',
      architectureRecommendation: {
        confirmedOptimizations: ['#1 Make loadItem caller async and propagate cancellation token'],
        adjudicatedDisagreements: [
          { topic: 'Retry strategy', resolution: 'Use single bounded retry with jitter', rationale: 'Avoids thundering herd' }
        ],
        rejectedProposals: [
          { proposal: 'Introduce custom in-memory LRU cache', category: 'over-engineering', reason: 'Premature for current call volume' }
        ],
        remainingTradeOffs: ['Confirm timeout budget with API gateway'],
        simplerAlternative: 'Await loadItem directly at the handler boundary',
        falsificationCondition: 'Revisit caching if p99 latency exceeds 200ms'
      }
    }
    const fpBefore = computeSummaryFingerprint(run)
    const summaryMd = buildRunSummaryMarkdown(run, 'en')
    assert.equal(summaryMd.includes('Make loadItem caller async and propagate cancellation token'), true)
    assert.equal(summaryMd.includes('Retry strategy'), true)
    assert.equal(summaryMd.includes('Introduce custom in-memory LRU cache'), true)
    assert.equal(summaryMd.includes('Confirm timeout budget with API gateway'), true)
    assert.equal(summaryMd.includes('Await loadItem directly at the handler boundary'), true)
    assert.equal(summaryMd.includes('Revisit caching if p99 latency exceeds 200ms'), true)
    assert.equal(summaryMd.includes('[`lead-confirmation.md`](./lead-confirmation.md)'), true)

    run.leadConfirmation.architectureRecommendation!.simplerAlternative = 'Updated simpler alternative'
    const fpAfter = computeSummaryFingerprint(run)
    assert.notEqual(fpBefore, fpAfter, 'Changing architectureRecommendation must invalidate summary fingerprint')
  } finally {
    cleanup()
  }
})

test('Design / Plan + no Lead (>=2): conservative issueResolutions convergence matches across ledger.ts and prepare-triage.mjs, renders summary, and emits Round 2+ cross-review', () => {
  const { repoDir, reportRoot, cleanup } = makeTempProject()
  try {
    const reportDir = path.join(reportRoot, 'sample-app', 'run-cross')
    fs.mkdirSync(reportDir, { recursive: true })
    const cfg: CrConfig = {
      ...createDefaultConfig(),
      reviewMode: 'code',
      reviewers: ['codex', 'claude'],
      reviewPolicy: {
        ...createDefaultConfig().reviewPolicy,
        reviewScope: 'conversation',
        autoFixAndReReview: true,
        maxRounds: 3
      }
    }
    const run = makeDesignRunBase(repoDir, reportDir, { autoFix: true })

    // 1. Verify Round 1 & Round 2+ specs emit peer cross-review with issueResolutions & no legacy "Architecture round" wording in read-only.
    const roSpec = buildCoordinatorSpecMarkdown(
      makeDesignRunBase(repoDir, reportDir, { autoFix: false }),
      { ...cfg, reviewPolicy: { ...cfg.reviewPolicy, autoFixAndReReview: false } },
      TEST_CATALOG,
      'en',
      { reusedExisting: true, agent: 'codex' }
    )
    assert.equal(roSpec.includes('read-only Design / Plan round'), true)
    assert.equal(roSpec.includes('read-only Architecture round'), false)
    assert.equal(roSpec.includes('"issueResolutions"'), true)

    const autoSpec = buildCoordinatorSpecMarkdown(run, cfg, TEST_CATALOG, 'en', {
      reusedExisting: true,
      agent: 'codex'
    })
    assert.equal(autoSpec.includes('Round 2.2 Intra-Round Peer Cross-Review (No Lead Selected)'), true)
    assert.equal(autoSpec.includes('phase: "cross-reviewing"'), true)

    const round2Dir = path.join(reportDir, 'round-2')
    fs.mkdirSync(round2Dir, { recursive: true })
    const contPosix = buildContinuationCoordinatorSpecMarkdown(
      { ...run, round: 2, maxRounds: 3 },
      cfg,
      TEST_CATALOG,
      'en',
      {
        fromRound: 1,
        fromMaxRounds: 2,
        nextRound: 2,
        newMaxRounds: 3,
        roundDir: round2Dir,
        previousLedgerPath: path.join(round2Dir, 'previous-ledger.json'),
        previousReportPaths: [path.join(reportDir, 'codex-review.md')],
        reusedExisting: true,
        coordinatorAgent: 'codex',
        platform: 'darwin'
      }
    )
    assert.equal(contPosix.includes('Sub-phase 2.2 Intra-Round Peer Cross-Review'), true)
    assert.equal(contPosix.includes('phase: "cross-reviewing"'), true)
    assert.equal(contPosix.includes('orchestration send'), true)
    assert.equal(contPosix.includes('issueResolutions'), true)

    const contWin = buildContinuationCoordinatorSpecMarkdown(
      { ...run, round: 2, maxRounds: 3 },
      cfg,
      TEST_CATALOG,
      'en',
      {
        fromRound: 1,
        fromMaxRounds: 2,
        nextRound: 2,
        newMaxRounds: 3,
        roundDir: round2Dir,
        previousLedgerPath: path.join(round2Dir, 'previous-ledger.json'),
        previousReportPaths: [path.join(reportDir, 'codex-review.md')],
        reusedExisting: true,
        coordinatorAgent: 'codex',
        platform: 'win32'
      }
    )
    assert.equal(contWin.includes('Invoke-OrcaCapture'), true)
    assert.equal(contWin.includes('spec-cross-$slotId.md'), true)

    // 2. Parse cross-review block with issueResolutions (including conservative converged=false on dispute)
    const parsedCrossWithDispute = parseReviewCrossReviewBlock([
      '```reviewdock-cross-review',
      JSON.stringify({
        round: 1,
        converged: true,
        agreements: ['Keep handler stateless'],
        disagreements: [],
        additions: [],
        issueResolutions: [
          { issueId: 'RD-001', stance: 'dispute', reason: 'Still needed for retry idempotency' }
        ]
      }),
      '```'
    ].join('\n'))
    assert.equal(parsedCrossWithDispute?.parsed, true)
    assert.equal(parsedCrossWithDispute?.converged, false, 'Active dispute resolution must prevent converged=true')
    assert.equal(parsedCrossWithDispute?.issueResolutions?.length, 1)

    // 3. End-to-end conservative ledger convergence test across ALL 6 resolution scenarios in BOTH ledger.ts & prepare-triage.mjs:
    //   RD-001 (High, codex): proposer withdraws WITH evidence -> rejected + withdrawnWithEvidence=true (removed from blockers)
    //   RD-002 (High, codex): proposer withdraws WITHOUT evidence -> stays pending/open blocking!
    //   RD-003 (Medium, claude): unanimous confirm -> confirmed
    //   RD-004 (High, codex): unanimous downgrade to low with evidence -> severity lowered to low, originalSeverity=high
    //   RD-005 (High, claude): disagreement (claude confirm vs codex dispute) -> disputed, stays high & blocking
    //   RD-006 (High, codex): user pre-decided validityActor='user' (confirmed) -> NEVER overwritten even if codex withdraws with evidence!
    const codexR1 = [
      '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":4,"medium":0,"low":0,"info":0} -->',
      '```reviewdock-findings',
      JSON.stringify([
        { severity: 'high', file: 'docs/design.md', line: 10, title: 'False positive null path', evidence: 'line 10' },
        { severity: 'high', file: 'docs/design.md', line: 20, title: 'Unbacked withdrawal candidate', evidence: 'line 20' },
        { severity: 'high', file: 'docs/design.md', line: 30, title: 'Overstated severity issue', evidence: 'line 30' },
        { severity: 'high', file: 'docs/design.md', line: 40, title: 'User locked finding', evidence: 'line 40' }
      ]),
      '```'
    ].join('\n')
    const claudeR1 = [
      '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":1,"low":0,"info":0} -->',
      '```reviewdock-findings',
      JSON.stringify([
        { severity: 'medium', file: 'src/service.ts', line: 1, title: 'Confirmed async mismatch', evidence: 'src/service.ts:1' },
        { severity: 'high', file: 'docs/design.md', line: 50, title: 'Disputed timeout policy', evidence: 'line 50' }
      ]),
      '```'
    ].join('\n')
    fs.writeFileSync(path.join(reportDir, 'codex-review.md'), codexR1)
    fs.writeFileSync(path.join(reportDir, 'claude-review.md'), claudeR1)

    // Seed initial R1 ledger (so RD-001..RD-006 IDs exist and RD-006 can hold a user decision)
    saveRun(run)
    const triageScript = writePrepareTriageScript(reportDir)
    execFileSync(process.execPath, [triageScript], { cwd: repoDir, stdio: 'pipe' })
    const initialLedger = JSON.parse(fs.readFileSync(path.join(reportDir, 'findings-ledger.json'), 'utf8')) as CrFindingsLedger
    const byTitle = (t: string) => initialLedger.entries.find(e => e.title === t)!
    const idWithdrawOk = byTitle('False positive null path').issueId
    const idWithdrawNoEv = byTitle('Unbacked withdrawal candidate').issueId
    const idConfirm = byTitle('Confirmed async mismatch').issueId
    const idDowngrade = byTitle('Overstated severity issue').issueId
    const idDispute = byTitle('Disputed timeout policy').issueId
    const idUserLocked = byTitle('User locked finding').issueId

    // Mark idUserLocked with user override
    const userLockedEntry = initialLedger.entries.find(e => e.issueId === idUserLocked)!
    userLockedEntry.validity = 'confirmed'
    userLockedEntry.validityActor = 'user'
    userLockedEntry.validityReason = 'Owner explicitly wants this kept'
    fs.writeFileSync(path.join(reportDir, 'findings-ledger.json'), JSON.stringify(initialLedger, null, 2))

    // Write peer cross-review files
    const codexCross = [
      '# Codex Cross-Review',
      '```reviewdock-cross-review',
      JSON.stringify({
        round: 1,
        converged: false,
        agreements: ['Confirmed async boundary mismatch in src/service.ts:1'],
        disagreements: [{ topic: 'Timeout budget', peer: 'claude', stance: '30s is sufficient', material: true }],
        additions: ['Add cancellation test'],
        simplerAlternative: 'Reuse existing request context deadline',
        falsificationCondition: 'Revisit if upstream latency exceeds 15s',
        issueResolutions: [
          { issueId: idWithdrawOk, stance: 'withdraw', evidence: 'src/service.ts:1 guarantees non-null string', reason: 'Retracted after checking caller' },
          { issueId: idWithdrawNoEv, stance: 'withdraw', reason: 'Probably not an issue' },
          { issueId: idConfirm, stance: 'confirm', reason: 'Verified async signature mismatch' },
          { issueId: idDowngrade, stance: 'downgrade', severity: 'low', evidence: 'Only affects debug logs', reason: 'Non-blocking advisory' },
          { issueId: idDispute, stance: 'dispute', reason: 'Timeout already enforced at proxy' },
          { issueId: idUserLocked, stance: 'withdraw', evidence: 'src/service.ts:1 checked', reason: 'Attempted withdrawal of user-locked item' }
        ]
      }),
      '```'
    ].join('\n')
    const claudeCross = [
      '# Claude Cross-Review',
      '```reviewdock-cross-review',
      JSON.stringify({
        round: 1,
        converged: false,
        agreements: ['Agreed RD-001 is guarded'],
        disagreements: [{ topic: 'Timeout budget', peer: 'codex', stance: 'Need explicit client timeout', material: true }],
        additions: [],
        issueResolutions: [
          { issueId: idWithdrawOk, stance: 'withdraw', evidence: 'Confirmed non-null contract in src/service.ts:1' },
          { issueId: idConfirm, stance: 'confirm', reason: 'Confirmed blocking mismatch' },
          { issueId: idDowngrade, stance: 'downgrade', severity: 'low', reason: 'Agree it is advisory only' },
          { issueId: idDispute, stance: 'confirm', reason: 'Client still needs explicit timeout' },
          { issueId: idUserLocked, stance: 'withdraw', evidence: 'Agreed redundant' }
        ]
      }),
      '```'
    ].join('\n')
    fs.writeFileSync(path.join(reportDir, 'codex-cross-review.md'), codexCross)
    fs.writeFileSync(path.join(reportDir, 'claude-cross-review.md'), claudeCross)

    // Run prepare-triage.mjs
    execFileSync(process.execPath, [triageScript], { cwd: repoDir, stdio: 'pipe' })
    const scriptLedger = JSON.parse(fs.readFileSync(path.join(reportDir, 'findings-ledger.json'), 'utf8')) as CrFindingsLedger

    // Also run ledger.ts independently against initialLedger (starting from the pre-cross-review ledger)
    const tsLedger = buildOrReconcileFindingsLedger({
      runId: run.runId,
      round: 1,
      existingLedger: initialLedger,
      reports: [
        {
          slotId: 'codex',
          parsed: true,
          findings: [],
          crossReview: parseReviewCrossReviewBlock(codexCross)
        },
        {
          slotId: 'claude',
          parsed: true,
          findings: [],
          crossReview: parseReviewCrossReviewBlock(claudeCross)
        }
      ],
      expectedSlots: ['codex', 'claude'],
      allReportsReady: true
    })

    for (const [label, led] of [['prepare-triage.mjs', scriptLedger], ['ledger.ts', tsLedger]] as const) {
      const get = (id: string) => led.entries.find(e => e.issueId === id)!
      // 1) All proposers withdraw with evidence -> rejected + withdrawnWithEvidence=true
      assert.equal(get(idWithdrawOk).validity, 'rejected', `${label}: withdrawn item must be rejected`)
      assert.equal(get(idWithdrawOk).withdrawnWithEvidence, true, `${label}: withdrawn item must set withdrawnWithEvidence`)
      // 2) Missing evidence -> stays pending & open
      assert.equal(get(idWithdrawNoEv).validity, 'pending', `${label}: withdrawal without evidence must stay pending`)
      assert.equal(get(idWithdrawNoEv).withdrawnWithEvidence, undefined)
      // 3) Unanimous confirm -> confirmed
      assert.equal(get(idConfirm).validity, 'confirmed', `${label}: unanimous confirm must set confirmed`)
      // 4) Unanimous downgrade -> severity lowered to low, originalSeverity=high
      assert.equal(get(idDowngrade).severity, 'low', `${label}: unanimous downgrade must lower severity`)
      assert.equal(get(idDowngrade).originalSeverity, 'high', `${label}: originalSeverity preserved`)
      // 5) Disagreement -> disputed & severity unchanged (high)
      assert.equal(get(idDispute).validity, 'disputed', `${label}: disagreement must mark disputed`)
      assert.equal(get(idDispute).severity, 'high', `${label}: disagreement must NOT downgrade severity`)
      // 6) User decision NEVER overwritten
      assert.equal(get(idUserLocked).validity, 'confirmed', `${label}: user decision must not be overwritten`)
      assert.equal(get(idUserLocked).validityActor, 'user', `${label}: validityActor=user preserved`)
    }

    // 4. Verify review-summary.md & fingerprint render Peer Cross-Review highlights under reviewMode === 'code'
    run.launched[0].findings = { parsed: true, high: 4, medium: 0, low: 0, info: 0, total: 4, verdict: 'blocked' }
    run.launched[1].findings = { parsed: true, high: 1, medium: 1, low: 0, info: 0, total: 2, verdict: 'blocked' }
    run.launched[0].crossReviewReady = true
    run.launched[1].crossReviewReady = true
    run.launched[0].crossReview = parseReviewCrossReviewBlock(codexCross)
    run.launched[1].crossReview = parseReviewCrossReviewBlock(claudeCross)
    run.findingsLedger = scriptLedger
    run.architectureCrossReview = {
      phase: 'completed',
      round: 1,
      maxRounds: 3,
      intraRound: true,
      readySlots: ['codex', 'claude'],
      pendingSlots: [],
      convergedSlots: [],
      unconvergedSlots: ['codex', 'claude'],
      openDisagreementTopics: ['Timeout budget']
    }
    const fp1 = computeSummaryFingerprint(run)
    const summaryMd = buildRunSummaryMarkdown(run, 'en')
    assert.equal(summaryMd.includes('False positive null path'), true)
    assert.equal(summaryMd.includes('Overstated severity issue'), true)
    assert.equal(summaryMd.includes('Disputed timeout policy'), true)
    assert.equal(summaryMd.includes('Timeout budget'), true)
    assert.equal(summaryMd.includes('Reuse existing request context deadline'), true)
    assert.equal(summaryMd.includes('Revisit if upstream latency exceeds 15s'), true)
    run.launched[0].crossReview!.simplerAlternative = 'Changed simpler alternative'
    assert.notEqual(fp1, computeSummaryFingerprint(run), 'Cross-review simplerAlternative change must update summary fingerprint')
  } finally {
    cleanup()
  }
})

test('dispatch.ts pre-populates crossReviewReportPath for no-Lead >=2 Design / Plan runs and omits it when Lead is set or Bot Home', () => {
  const { repoDir, cleanup } = makeTempProject()
  try {
    const baseCfg = createDefaultConfig()
    const noLeadCfg: CrConfig = {
      ...baseCfg,
      reviewMode: 'code',
      reviewers: ['codex', 'claude'],
      reviewPolicy: { ...baseCfg.reviewPolicy, reviewScope: 'conversation', autoFixAndReReview: false }
    }
    const runNoLead = runMultiAgentReview({
      workspace: { workspaceId: 'ws-sample', project: 'sample-app', path: repoDir, hostId: 'local', kind: 'repo', branch: 'main' },
      config: noLeadCfg,
      catalog: TEST_CATALOG,
      clientRequestId: 'req-cross-prepop',
      dispatchMode: 'orchestrated',
      execute: () => ({ status: 0, stdout: '{}', stderr: '' })
    })
    assert.equal(runNoLead.launched.every(x => Boolean(x.crossReviewReportPath?.endsWith('-cross-review.md'))), true)
    assert.equal(runNoLead.architectureCrossReview?.intraRound, true)
    assert.equal(runNoLead.architectureCrossReview?.phase, 'independent')

    const withLeadCfg: CrConfig = { ...noLeadCfg, leadReviewer: 'codex' }
    const runWithLead = runMultiAgentReview({
      workspace: { workspaceId: 'ws-sample', project: 'sample-app', path: repoDir, hostId: 'local', kind: 'repo', branch: 'main' },
      config: withLeadCfg,
      catalog: TEST_CATALOG,
      clientRequestId: 'req-lead-prepop',
      dispatchMode: 'orchestrated',
      execute: () => ({ status: 0, stdout: '{}', stderr: '' })
    })
    assert.equal(runWithLead.launched.every(x => x.crossReviewReportPath === undefined), true)
    assert.equal(runWithLead.architectureCrossReview, undefined)
    assert.equal(runWithLead.leadReviewer, 'codex')
  } finally {
    cleanup()
  }
})
