import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { assert, test } from 'orca/testing'
import { discoverCatalog } from './catalog'
import { clearGitCommonDirCache, createDefaultConfig } from './config'
import type { CrReviewLaunchResult, SupportedUiLocale } from './protocol'
import { reviewDocStrings } from './review-i18n'
import {
  assessReportFileReadiness,
  buildCoordinatorSpecMarkdown,
  buildReviewSpecMarkdown,
  buildRunSummaryMarkdown,
  evaluateArchitectureCrossReview,
  evaluateGate,
  finalizeRunLifecycle,
  getRunStatus,
  isArchitectureCrossReviewAwaitingNextRound,
  isArchitectureCrossReviewEnabled,
  isRunActive,
  latestWorkspaceRun,
  markManagedAncestorStopped,
  needsPostReviewFinalization,
  parseReviewCrossReviewBlock,
  parseReviewReportSummary,
  PREPARE_TRIAGE_SCRIPT_FILENAME,
  reconcileExternalRunState,
  reconcileRunStatus,
  resolveEffectiveMaxRounds,
  resolveFixPlan,
  resolveGitScope,
  runMultiAgentReview,
  stopActiveReview,
  writeCoordinatorState,
  writePrepareTriageScript,
  writeRunSummaryArtifacts,
  type FocusedWorkspaceInfo
} from './review-runner'

async function isolated(job: (dir: string) => Promise<void>): Promise<void> {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(process.cwd(), '.cr-arch-xrev-')))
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

function initGitRepo(dir: string, name = 'arch-xrev-repo'): string {
  const proj = path.join(dir, name)
  fs.mkdirSync(proj, { recursive: true })
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      ['-C', proj, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
    ).trim()
  git('init', '-b', 'main')
  fs.writeFileSync(path.join(proj, 'rfc.md'), '# Proposal: Distributed Cache & Event Bus\n')
  git('add', '.')
  git('commit', '-m', 'init')
  return fs.realpathSync(proj)
}

function makeWorkspace(proj: string, id = 'wt-arch-xrev', extra?: Partial<FocusedWorkspaceInfo>): FocusedWorkspaceInfo {
  return {
    workspaceId: id,
    hostId: 'local',
    kind: 'worktree',
    path: proj,
    displayName: path.basename(proj),
    project: path.basename(proj),
    branch: 'main',
    ...extra
  }
}

function makeOrchestratedExecutor(repo: string) {
  return async (_bin: string, args: string[]) => {
    if (args[0] === 'terminal' && args[1] === 'list') {
      return { stdout: JSON.stringify({ ok: true, result: { terminals: [], visualLayouts: [] } }), stderr: '' }
    }
    if (args[0] === 'agent' && args[1] === 'list') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: { agents: [{ kind: 'chat', agent: 'claude', orcaSessionId: 'sess-arch-coord', title: 'Arch review' }] }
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
              worktreeId: 'wt-arch-xrev',
              hostId: 'local',
              path: repo,
              agents: [{ orcaSessionId: 'sess-arch-coord', activity: { listed: true, title: 'Arch review' } }]
            }]
          }
        }),
        stderr: ''
      }
    }
    if (args[0] === 'agent' && args[1] === 'send') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: { status: 'accepted', receipt: { orcaSessionId: 'orca_session_id:sess-arch-coord', requestId: 'req-coord', delivery: 'delivered' } }
        }),
        stderr: ''
      }
    }
    return { stdout: JSON.stringify({ ok: true, result: {} }), stderr: '' }
  }
}

const tick = (ms = 35) => new Promise(resolve => setTimeout(resolve, ms))

async function waitForSettled(clientRequestId: string): Promise<CrReviewLaunchResult> {
  for (let i = 0; i < 40; i++) {
    await tick(20)
    const cur = getRunStatus(clientRequestId)
    if (cur?.dispatchSettled) return cur
  }
  const last = getRunStatus(clientRequestId)
  assert.ok(last, 'run must exist')
  return last!
}

function makeArchReport(opts: {
  round: number
  verdict?: 'PASS' | 'PASS_WITH_NOTES' | 'BLOCKED'
  high?: number
  medium?: number
  low?: number
  findings?: Array<{ severity: string; file?: string; line?: number; title: string; detail?: string }>
  crossReview?: Record<string, unknown> | string
}): string {
  const high = opts.high ?? 0
  const medium = opts.medium ?? 0
  const low = opts.low ?? 0
  const verdict = opts.verdict ?? (high + medium > 0 ? 'BLOCKED' : low > 0 ? 'PASS_WITH_NOTES' : 'PASS')
  const lines = [
    `<!-- reviewdock-summary {"round":${opts.round},"verdict":"${verdict}","high":${high},"medium":${medium},"low":${low},"info":0} -->`,
    `# Architecture Review (Round ${opts.round})`,
    '## Blocking Design Flaws & Risks'
  ]
  if (opts.findings && opts.findings.length > 0) {
    lines.push('```reviewdock-findings', JSON.stringify(opts.findings), '```')
  } else {
    lines.push('None.')
  }
  if (opts.crossReview !== undefined) {
    lines.push(
      '```reviewdock-cross-review',
      typeof opts.crossReview === 'string' ? opts.crossReview : JSON.stringify(opts.crossReview),
      '```'
    )
  }
  return lines.join('\n')
}

test('Arch Cross-Review 1: resolveEffectiveMaxRounds honors configured maxRounds for Code & Architecture and enforces 1 strictly for bot-home-readonly', () => {
  assert.equal(resolveEffectiveMaxRounds({ reviewMode: 'architecture', configuredMaxRounds: 3, reviewerCount: 2 }), 3)
  assert.equal(resolveEffectiveMaxRounds({ reviewMode: 'architecture', configuredMaxRounds: 5, reviewerCount: 4 }), 5)
  assert.equal(resolveEffectiveMaxRounds({ reviewMode: 'architecture', configuredMaxRounds: 1, reviewerCount: 3 }), 1)
  assert.equal(resolveEffectiveMaxRounds({ reviewMode: 'architecture', configuredMaxRounds: 4, reviewerCount: 1 }), 4)
  assert.equal(resolveEffectiveMaxRounds({ reviewMode: 'architecture', isBotHomeOnly: true, configuredMaxRounds: 4, reviewerCount: 3 }), 1)
  assert.equal(resolveEffectiveMaxRounds({ reviewMode: 'code', isBotHomeOnly: true, configuredMaxRounds: 4, reviewerCount: 3 }), 1)
  assert.equal(resolveEffectiveMaxRounds({ reviewMode: 'code', configuredMaxRounds: 4, reviewerCount: 1 }), 4)
  assert.equal(resolveEffectiveMaxRounds({ reviewMode: 'code', configuredMaxRounds: 4, reviewerCount: 3 }), 4)
})

test('Arch Cross-Review 2: parseReviewCrossReviewBlock parses valid blocks, conservatively downgrades converged+material disagreement, and isolates malformed JSON from findings.parsed', () => {
  const validMd = makeArchReport({
    round: 2,
    verdict: 'PASS',
    crossReview: {
      round: 2,
      converged: true,
      agreements: ['Adopt single-writer WAL lease', 'Keep HTTP RPC without Kafka'],
      disagreements: [],
      additions: ['Add schema version header'],
      simplerAlternative: 'SQLite WAL with single writer process',
      falsificationCondition: 'If writes exceed 5k/sec across regions, migrate to Raft'
    }
  })
  const parsed = parseReviewCrossReviewBlock(validMd)
  assert.ok(parsed)
  assert.equal(parsed!.round, 2)
  assert.equal(parsed!.converged, true)
  assert.deepEqual(parsed!.agreements, ['Adopt single-writer WAL lease', 'Keep HTTP RPC without Kafka'])
  assert.deepEqual(parsed!.disagreements, [])
  assert.deepEqual(parsed!.additions, ['Add schema version header'])
  assert.equal(parsed!.simplerAlternative, 'SQLite WAL with single writer process')
  assert.equal(parsed!.falsificationCondition, 'If writes exceed 5k/sec across regions, migrate to Raft')

  // Conservative guard: converged: true with a material disagreement MUST downgrade to converged: false
  const contradictoryMd = makeArchReport({
    round: 2,
    verdict: 'PASS_WITH_NOTES',
    crossReview: {
      round: 2,
      converged: true,
      agreements: ['Keep synchronous API'],
      disagreements: [{ topic: 'Event bus vs direct RPC', peer: 'antigravity', stance: 'Direct RPC avoids broker ops', material: true }],
      additions: []
    }
  })
  const parsedContradiction = parseReviewCrossReviewBlock(contradictoryMd)
  assert.ok(parsedContradiction)
  assert.equal(parsedContradiction!.converged, false, 'material disagreement must conservatively override converged=true')
  assert.equal(parsedContradiction!.disagreements.length, 1)

  // Non-material disagreement allows converged: true
  const minorDisagreementMd = makeArchReport({
    round: 2,
    verdict: 'PASS',
    crossReview: {
      round: 2,
      converged: true,
      agreements: ['Adopted'],
      disagreements: [{ topic: 'Metric naming', peer: 'codex', stance: 'minor preference', material: false }],
      additions: []
    }
  })
  assert.equal(parseReviewCrossReviewBlock(minorDisagreementMd)?.converged, true)

  // Malformed JSON inside reviewdock-cross-review MUST isolate cleanly (parsed: false) and NEVER invalidate findings.parsed (never triggers unparsedReport)
  const malformedMd = makeArchReport({
    round: 2,
    verdict: 'PASS',
    crossReview: '{ malformed json :::'
  })
  const parsedMalformed = parseReviewCrossReviewBlock(malformedMd)
  assert.equal(parsedMalformed?.present, true)
  assert.equal(parsedMalformed?.parsed, false)
  const fin = parseReviewReportSummary(malformedMd)
  assert.equal(fin.parsed, true)
  assert.equal(fin.verdict, 'pass')
})

test('Arch Cross-Review 3: Multi-reviewer Architecture R1.1 independent -> R1.2 intra-round peer cross-review -> converges inside Round 1, releases sessions, and renders 11-locale summary', async () => isolated(async (dir) => {
  const proj = initGitRepo(dir, 'arch-converge-repo')
  const ws = makeWorkspace(proj)
  const catalog = discoverCatalog(true)
  const cfg = createDefaultConfig()
  cfg.reviewMode = 'architecture'
  cfg.reviewers = ['codex', 'antigravity']
  cfg.reviewPolicy.maxRounds = 3
  cfg.reviewPolicy.autoFixAndReReview = false
  cfg.reviewPolicy.allowDirectFixAndReReview = false
  cfg.reviewPolicy.fixWithReviewer = false

  const now0 = new Date(Date.now() - 60_000)
  runMultiAgentReview({
    workspace: ws,
    config: cfg,
    catalog,
    clientRequestId: 'req-arch-conv-r1',
    mode: 'architecture',
    dispatchMode: 'orchestrated',
    resetRound: true,
    now: now0,
    execute: makeOrchestratedExecutor(proj)
  })
  const r1 = await waitForSettled('req-arch-conv-r1')
  assert.equal(r1.reviewMode, 'architecture')
  assert.equal(r1.round, 1)
  assert.equal(r1.maxRounds, 3)
  assert.equal(r1.fixPlan?.executor, 'none')
  assert.equal(r1.fixPlan?.reason, 'policy-off')
  assert.equal(isArchitectureCrossReviewEnabled(r1), true)
  assert.equal(r1.architectureLenses, undefined)

  // Verify Round 1 specs enforce unified full rubric + O8 isolation (no lens division)
  const specCodex = fs.readFileSync(path.join(r1.reportDir, 'spec-codex.md'), 'utf8')
  const specAgy = fs.readFileSync(path.join(r1.reportDir, 'spec-antigravity.md'), 'utf8')
  for (const s of [specCodex, specAgy]) {
    assert.ok(s.includes('## Unified Full Architecture & Design Review Rubric (Complete Balanced Audit)'))
    assert.ok(s.includes('Independent Review Isolation'))
    assert.equal(s.includes('Assigned architecture lens'), false)
    assert.equal(s.includes('Part B · Your Assigned Specialist Lens'), false)
  }

  // Simulate dispatched R1 workers with live dispatchIds
  writeCoordinatorState(r1.reportDir, {
    schemaVersion: 1,
    runId: r1.runId,
    round: 1,
    maxRounds: 3,
    reviewMode: 'architecture',
    projectDir: proj,
    phase: 'collecting',
    expectedReviewers: ['codex', 'antigravity'],
    dispatches: [
      { agent: 'codex', dispatchId: 'disp-codex-1', handle: 'orca_session_id:s-codex', workerMode: 'structured', status: 'dispatched' },
      { agent: 'antigravity', dispatchId: 'disp-agy-1', handle: 'orca_session_id:s-agy', workerMode: 'structured', status: 'dispatched' }
    ],
    updatedAt: Date.now() - 20_000
  })

  // Write Round 1.1 independent reports
  fs.writeFileSync(
    path.join(r1.reportDir, 'codex-review.md'),
    makeArchReport({
      round: 1,
      verdict: 'BLOCKED',
      high: 1,
      findings: [{ severity: 'high', file: 'rfc.md', line: 0, title: 'Event bus adds dual-write failure mode' }]
    })
  )
  fs.writeFileSync(
    path.join(r1.reportDir, 'antigravity-review.md'),
    makeArchReport({
      round: 1,
      verdict: 'PASS_WITH_NOTES',
      low: 1,
      findings: [{ severity: 'low', file: 'rfc.md', line: 0, title: 'Clarify cache TTL eviction policy' }]
    })
  )

  const recR1 = reconcileRunStatus('req-arch-conv-r1')!
  assert.equal(recR1.reportsComplete, true)
  assert.equal(recR1.fixHandoff, undefined, 'read-only architecture mode must NEVER enter fixing')
  assert.equal(recR1.architectureCrossReview?.intraRound, true)
  assert.equal(recR1.architectureCrossReview?.phase, 'awaitingCrossReview')
  assert.equal(isArchitectureCrossReviewAwaitingNextRound(recR1), true)
  const gateR1 = evaluateGate(recR1)
  assert.equal(gateR1.verdict, 'IN_PROGRESS', 'R1.1 must NOT settle early while R1.2 intra-round peer cross-review is pending')
  assert.equal(gateR1.reason, 'crossReviewing')
  assert.equal(isRunActive(recR1), true)

  // finalizeRunLifecycle MUST defer worker-release while awaiting R1.2 so live sessions stay reusable!
  const releasedDuringR1: string[] = []
  await finalizeRunLifecycle({
    run: recR1,
    uiLocale: 'en',
    execute: async (_bin, args) => {
      if (args.includes('worker-release')) releasedDuringR1.push(args.join(' '))
      return { stdout: JSON.stringify({ ok: true }), stderr: '' }
    }
  })
  assert.equal(releasedDuringR1.length, 0, 'must NOT release live reviewer sessions while awaiting R1.2 peer cross-review')

  // Execute real prepare-triage.mjs after R1.1 -> action must be run-intra-round-cross-review
  writePrepareTriageScript(r1.reportDir)
  const r1TriageOut = JSON.parse(
    execFileSync(process.execPath, [path.join(r1.reportDir, PREPARE_TRIAGE_SCRIPT_FILENAME), '--dir', r1.reportDir], {
      encoding: 'utf8'
    })
  ) as {
    proposerFixQueue: unknown[]
    missingVerificationSlots?: string[]
    architectureCrossReview: { intraRound: boolean; action: string; round: number; maxRounds: number }
  }
  assert.equal(r1TriageOut.proposerFixQueue.length, 0)
  assert.equal((r1TriageOut.missingVerificationSlots ?? []).length, 0)
  assert.equal(r1TriageOut.architectureCrossReview.intraRound, true)
  assert.equal(r1TriageOut.architectureCrossReview.action, 'run-intra-round-cross-review')

  // Write intra-round R1.2 peer cross-review reports INSIDE the same Round 1 directory!
  fs.writeFileSync(
    path.join(r1.reportDir, 'codex-cross-review.md'),
    makeArchReport({
      round: 1,
      verdict: 'PASS',
      crossReview: {
        round: 1,
        converged: true,
        agreements: ['Drop event bus in favor of outbox table + transactional RPC', 'Adopt explicit cache TTL'],
        disagreements: [],
        additions: ['Document outbox retention policy'],
        simplerAlternative: 'Transactional outbox table in existing Postgres',
        falsificationCondition: 'If throughput exceeds 10k events/s, introduce dedicated broker'
      }
    })
  )
  fs.writeFileSync(
    path.join(r1.reportDir, 'antigravity-cross-review.md'),
    makeArchReport({
      round: 1,
      verdict: 'PASS',
      crossReview: {
        round: 1,
        converged: true,
        agreements: ['Agreed with codex on transactional outbox over dual-write event bus'],
        disagreements: [],
        additions: [],
        simplerAlternative: 'Single-DB transactional outbox',
        falsificationCondition: 'Multi-region active-active write requirements'
      }
    })
  )

  // Re-run prepare-triage.mjs -> MUST report synthesize-converged inside Round 1!
  const r1PostCrossOut = JSON.parse(
    execFileSync(process.execPath, [path.join(r1.reportDir, PREPARE_TRIAGE_SCRIPT_FILENAME), '--dir', r1.reportDir], {
      encoding: 'utf8'
    })
  ) as {
    missingVerificationSlots?: string[]
    architectureCrossReview: { intraRound: boolean; action: string; converged: boolean; convergedSlots: string[]; unconvergedSlots: string[] }
  }
  assert.equal((r1PostCrossOut.missingVerificationSlots ?? []).length, 0)
  assert.equal(r1PostCrossOut.architectureCrossReview.intraRound, true)
  assert.equal(r1PostCrossOut.architectureCrossReview.action, 'synthesize-converged')
  assert.equal(r1PostCrossOut.architectureCrossReview.converged, true)
  assert.equal(r1PostCrossOut.architectureCrossReview.convergedSlots.length, 2)
  assert.equal(r1PostCrossOut.architectureCrossReview.unconvergedSlots.length, 0)

  const recR1Done = reconcileRunStatus('req-arch-conv-r1')!
  assert.equal(recR1Done.round, 1, 'intra-round cross-review stays inside Round 1 and never consumes Round 2')
  assert.equal(recR1Done.architectureCrossReview?.phase, 'converged')
  assert.equal(recR1Done.canContinueNextRound, true, 'read-only settled Architecture run exposes manual Continue to Round 2')
  assert.equal(isRunActive(recR1Done), false)

  // Now that Round 1 settled, finalizeRunLifecycle releases worker sessions & writes summaries
  const releasedAfterConverge: string[] = []
  assert.equal(needsPostReviewFinalization(recR1Done), true)
  const finR1 = await finalizeRunLifecycle({
    run: recR1Done,
    uiLocale: 'en',
    execute: async (_bin, args) => {
      if (args.includes('worker-release')) releasedAfterConverge.push(args.join(' '))
      return { stdout: JSON.stringify({ ok: true, result: { state: 'released' } }), stderr: '' }
    }
  })
  assert.ok(finR1)
  assert.equal(releasedAfterConverge.length, 2, 'settled converged architecture run must release both worker sessions')

  // Summary & HISTORY render converged outcome cleanly across all 11 locales
  const locales: SupportedUiLocale[] = ['en', 'zh', 'zh-Hant', 'ja', 'ko', 'es', 'fr', 'pt', 'ru', 'tr', 'de']
  for (const loc of locales) {
    const str = reviewDocStrings(loc)
    const md = buildRunSummaryMarkdown(finR1!, loc, { summaryUpdatedAt: Date.now() })
    assert.ok(md.includes(str.archOutcomeConverged(1, 3)), `${loc}: summary must show converged outcome`)
    assert.ok(md.includes(str.archCrossReviewHighlightsHeading), `${loc}: fallback summary must include peer cross-review highlights`)
    assert.ok(md.includes('Transactional outbox table in existing Postgres'))
  }
  const docs = writeRunSummaryArtifacts(finR1!, 'en')
  assert.ok(fs.readFileSync(docs.historyDocPath, 'utf8').includes('Converged after Round 1/3 peer cross-review'))
}))

test('Arch Cross-Review 4 (Legacy v1.6.2 Backward Compatibility): Historical architecture-mode runs still advance R2 -> R3 -> cap at maxRounds=3 and trigger deadlockHalted', async () => isolated(async (dir) => {
  const proj = initGitRepo(dir, 'arch-deadlock-repo')
  const ws = makeWorkspace(proj, 'wt-deadlock')
  const bucketDir = path.join(process.env.CR_MODEL_SWITCHER_REPORTS_DIR!, path.basename(proj))
  const r1Dir = path.join(bucketDir, '20261215T100000Z-r1')
  const r2Dir = path.join(bucketDir, '20261215T100500Z-r2')
  const r3ProgressDir = path.join(bucketDir, '20261215T101000Z-r3p')
  const r3DeadlockDir = path.join(bucketDir, '20261215T101500Z-r3d')
  const legacyArchFixPlan = { executor: 'none' as const, reason: 'architecture-mode' as const, autoFixRequested: false, fixWithReviewerRequested: false, hasIndependentReReview: false }
  for (const d of [r1Dir, r2Dir, r3ProgressDir, r3DeadlockDir]) {
    fs.mkdirSync(d, { recursive: true })
    fs.writeFileSync(path.join(d, 'run-meta.json'), JSON.stringify({ reviewMode: 'architecture', fixPlan: legacyArchFixPlan }))
  }
  writePrepareTriageScript(r1Dir)
  const triageScript = path.join(r1Dir, PREPARE_TRIAGE_SCRIPT_FILENAME)

  // R1 reports
  fs.writeFileSync(path.join(r1Dir, 'codex-review.md'), makeArchReport({ round: 1, verdict: 'PASS' }))
  fs.writeFileSync(path.join(r1Dir, 'antigravity-review.md'), makeArchReport({ round: 1, verdict: 'PASS' }))

  // R2 reports: unresolved disagreement on topic A ("Kafka broker vs Postgres queue") -> must continue to R3
  fs.writeFileSync(
    path.join(r2Dir, 'codex-review.md'),
    makeArchReport({
      round: 2,
      verdict: 'PASS_WITH_NOTES',
      crossReview: {
        round: 2,
        converged: false,
        agreements: ['Shared schema versioning'],
        disagreements: [{ topic: 'Kafka broker vs Postgres outbox queue', peer: 'antigravity', stance: 'Postgres outbox avoids extra infra', material: true }],
        additions: []
      }
    })
  )
  fs.writeFileSync(
    path.join(r2Dir, 'antigravity-review.md'),
    makeArchReport({
      round: 2,
      verdict: 'PASS_WITH_NOTES',
      crossReview: {
        round: 2,
        converged: false,
        agreements: ['Shared schema versioning'],
        disagreements: [{ topic: 'Kafka broker vs Postgres outbox queue', peer: 'codex', stance: 'Kafka gives replay partition isolation', material: true }],
        additions: []
      }
    })
  )
  writeCoordinatorState(r2Dir, {
    schemaVersion: 1,
    runId: path.basename(r2Dir),
    round: 2,
    maxRounds: 3,
    reviewMode: 'architecture',
    projectDir: proj,
    previousRunId: path.basename(r1Dir),
    phase: 'collecting',
    expectedReviewers: ['codex', 'antigravity'],
    updatedAt: Date.now()
  })

  const r2Triage = JSON.parse(
    execFileSync(process.execPath, [triageScript, '--dir', r2Dir, '--prev', r1Dir], { encoding: 'utf8' })
  ) as { architectureCrossReview: { action: string; nextRound: number | null; phase: string } }
  assert.equal(r2Triage.architectureCrossReview.action, 'continue-cross-review')
  assert.equal(r2Triage.architectureCrossReview.nextRound, 3)

  // Case A: R3 narrows to 1 unconverged reviewer on a brand-new narrower topic (progress, NOT deadlock) at round=3===maxRounds -> maxRoundsReached (never R4!)
  fs.writeFileSync(
    path.join(r3ProgressDir, 'codex-review.md'),
    makeArchReport({
      round: 3,
      verdict: 'PASS',
      crossReview: {
        round: 3,
        converged: true,
        agreements: ['Agreed on Postgres outbox for v1'],
        disagreements: [],
        additions: []
      }
    })
  )
  fs.writeFileSync(
    path.join(r3ProgressDir, 'antigravity-review.md'),
    makeArchReport({
      round: 3,
      verdict: 'PASS',
      crossReview: {
        round: 3,
        converged: false,
        agreements: ['Agreed on Postgres outbox for v1'],
        disagreements: [{ topic: 'Retention window 7d vs 30d', peer: 'codex', stance: '30d aids audit replay', material: true }],
        additions: []
      }
    })
  )
  writeCoordinatorState(r3ProgressDir, {
    schemaVersion: 1,
    runId: path.basename(r3ProgressDir),
    round: 3,
    maxRounds: 3,
    reviewMode: 'architecture',
    projectDir: proj,
    previousRunId: path.basename(r2Dir),
    phase: 'collecting',
    expectedReviewers: ['codex', 'antigravity'],
    updatedAt: Date.now()
  })

  const r3ProgressTriage = JSON.parse(
    execFileSync(process.execPath, [triageScript, '--dir', r3ProgressDir, '--prev', r2Dir], { encoding: 'utf8' })
  ) as { architectureCrossReview: { action: string; nextRound?: number; deadlockDetected: boolean } }
  assert.equal(r3ProgressTriage.architectureCrossReview.action, 'synthesize-max-rounds')
  assert.equal(r3ProgressTriage.architectureCrossReview.nextRound, undefined)
  assert.equal(r3ProgressTriage.architectureCrossReview.deadlockDetected, false)

  // Verify evaluateGate caps clean PASS to PASS_WITH_NOTES when maxRoundsReached has open trade-offs
  const r3ProgRun: CrReviewLaunchResult = {
    runId: path.basename(r3ProgressDir),
    revision: 1,
    clientRequestId: 'req-r3-prog',
    round: 3,
    maxRounds: 3,
    startedAt: Date.now() - 10_000,
    project: ws.project,
    workspacePath: proj,
    workspaceId: ws.workspaceId,
    hostId: ws.hostId,
    kind: ws.kind,
    branch: ws.branch,
    reportDir: r3ProgressDir,
    focus: '',
    reviewMode: 'architecture',
    fixPlan: legacyArchFixPlan,
    previousRunId: path.basename(r2Dir),
    dispatchMode: 'orchestrated',
    dispatchSettled: true,
    ownerPid: process.pid,
    allowPassAtMaxRoundsWithoutMediumOrHigh: true,
    selectionSource: 'configured',
    authorizedSubstitutes: [],
    expected: ['codex', 'antigravity'],
    actual: ['codex', 'antigravity'],
    failed: [],
    reportsComplete: true,
    launched: [
      {
        agent: 'codex',
        status: 'accepted',
        stage: 'reportReady',
        requested: {},
        effective: {},
        reportPath: path.join(r3ProgressDir, 'codex-review.md'),
        findings: { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0 },
        crossReview: parseReviewCrossReviewBlock(fs.readFileSync(path.join(r3ProgressDir, 'codex-review.md'), 'utf8'))
      },
      {
        agent: 'antigravity',
        status: 'accepted',
        stage: 'reportReady',
        requested: {},
        effective: {},
        reportPath: path.join(r3ProgressDir, 'antigravity-review.md'),
        findings: { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0 },
        crossReview: parseReviewCrossReviewBlock(fs.readFileSync(path.join(r3ProgressDir, 'antigravity-review.md'), 'utf8'))
      }
    ]
  }
  r3ProgRun.architectureCrossReview = evaluateArchitectureCrossReview(r3ProgRun, r3ProgressDir)
  assert.equal(r3ProgRun.architectureCrossReview?.phase, 'maxRoundsReached')
  const gateProg = evaluateGate(r3ProgRun)
  assert.equal(gateProg.verdict, 'PASS_WITH_NOTES', 'open trade-offs at maxRounds must not fake clean PASS')
  assert.equal(gateProg.needsNextRound, false)

  // Case B: R3 repeats the EXACT SAME unresolved disagreement as R2 even with maxRounds=4 -> deadlockHalted immediately!
  fs.writeFileSync(
    path.join(r3DeadlockDir, 'codex-review.md'),
    makeArchReport({
      round: 3,
      verdict: 'PASS',
      crossReview: {
        round: 3,
        converged: false,
        agreements: ['Shared schema versioning'],
        disagreements: [{ topic: 'Kafka broker vs Postgres outbox queue', peer: 'antigravity', stance: 'Still prefer Postgres outbox', material: true }],
        additions: []
      }
    })
  )
  fs.writeFileSync(
    path.join(r3DeadlockDir, 'antigravity-review.md'),
    makeArchReport({
      round: 3,
      verdict: 'PASS',
      crossReview: {
        round: 3,
        converged: false,
        agreements: ['Shared schema versioning'],
        disagreements: [{ topic: 'Kafka broker vs Postgres outbox queue', peer: 'codex', stance: 'Still prefer Kafka broker', material: true }],
        additions: []
      }
    })
  )
  writeCoordinatorState(r3DeadlockDir, {
    schemaVersion: 1,
    runId: path.basename(r3DeadlockDir),
    round: 3,
    maxRounds: 4,
    reviewMode: 'architecture',
    projectDir: proj,
    previousRunId: path.basename(r2Dir),
    phase: 'collecting',
    expectedReviewers: ['codex', 'antigravity'],
    updatedAt: Date.now()
  })

  const r3DeadlockTriage = JSON.parse(
    execFileSync(process.execPath, [triageScript, '--dir', r3DeadlockDir, '--prev', r2Dir], { encoding: 'utf8' })
  ) as { architectureCrossReview: { action: string; nextRound?: number; deadlockDetected: boolean } }
  assert.equal(r3DeadlockTriage.architectureCrossReview.action, 'synthesize-deadlock')
  assert.equal(r3DeadlockTriage.architectureCrossReview.nextRound, undefined)
  assert.equal(r3DeadlockTriage.architectureCrossReview.deadlockDetected, true)

  const r3DeadRun: CrReviewLaunchResult = {
    ...structuredClone(r3ProgRun),
    runId: path.basename(r3DeadlockDir),
    reportDir: r3DeadlockDir,
    maxRounds: 4,
    launched: [
      {
        ...structuredClone(r3ProgRun.launched[0]),
        reportPath: path.join(r3DeadlockDir, 'codex-review.md'),
        crossReview: parseReviewCrossReviewBlock(fs.readFileSync(path.join(r3DeadlockDir, 'codex-review.md'), 'utf8'))
      },
      {
        ...structuredClone(r3ProgRun.launched[1]),
        reportPath: path.join(r3DeadlockDir, 'antigravity-review.md'),
        crossReview: parseReviewCrossReviewBlock(fs.readFileSync(path.join(r3DeadlockDir, 'antigravity-review.md'), 'utf8'))
      }
    ]
  }
  r3DeadRun.architectureCrossReview = evaluateArchitectureCrossReview(r3DeadRun, r3DeadlockDir)
  assert.equal(r3DeadRun.architectureCrossReview?.phase, 'deadlockHalted')
  const gateDead = evaluateGate(r3DeadRun)
  assert.equal(gateDead.verdict, 'PASS_WITH_NOTES')
  assert.equal(gateDead.needsNextRound, false)
}))

test('Arch Cross-Review 5: Malformed/missing reviewdock-cross-review stays isolated (never unparsedReport), and single-reviewer / maxRounds=1 / bot-home-readonly skip cross-review cleanly', async () => isolated(async (dir) => {
  const proj = initGitRepo(dir, 'arch-iso-repo')
  const ws = makeWorkspace(proj, 'wt-iso')
  const catalog = discoverCatalog(true)

  // 1. Malformed / missing reviewdock-cross-review NEVER triggers unparsedReport (both intra-round & legacy v1.6.2)
  const tmpDir = path.join(dir, 'r1-malformed')
  fs.mkdirSync(tmpDir, { recursive: true })
  const malformedPath = path.join(tmpDir, 'codex-review.md')
  const missingPath = path.join(tmpDir, 'antigravity-review.md')
  const malformedCrossPath = path.join(tmpDir, 'codex-cross-review.md')
  const missingCrossPath = path.join(tmpDir, 'antigravity-cross-review.md')
  fs.writeFileSync(malformedPath, makeArchReport({ round: 1, verdict: 'PASS' }))
  fs.writeFileSync(missingPath, makeArchReport({ round: 1, verdict: 'PASS' }))
  fs.writeFileSync(malformedCrossPath, makeArchReport({ round: 1, verdict: 'PASS', crossReview: '{ bad json' }))
  fs.writeFileSync(missingCrossPath, makeArchReport({ round: 1, verdict: 'PASS' }))
  const rMalformed = assessReportFileReadiness(malformedCrossPath, fs.lstatSync(malformedCrossPath), { liveState: 'done' })
  const rMissing = assessReportFileReadiness(missingCrossPath, fs.lstatSync(missingCrossPath), { liveState: 'done' })
  assert.equal(rMalformed.ready, true)
  assert.equal(rMalformed.findings?.parsed, true)
  assert.equal(rMalformed.crossReview?.present, true)
  assert.equal(rMalformed.crossReview?.parsed, false)
  assert.equal(rMissing.ready, true)
  assert.equal(rMissing.findings?.parsed, true)
  assert.equal(rMissing.crossReview, undefined)

  const runMalformed: CrReviewLaunchResult = {
    runId: 'run-r1-malformed',
    revision: 1,
    clientRequestId: 'req-r1-malformed',
    round: 1,
    maxRounds: 2,
    startedAt: Date.now() - 5_000,
    project: ws.project,
    workspacePath: proj,
    workspaceId: ws.workspaceId,
    hostId: ws.hostId,
    kind: ws.kind,
    branch: ws.branch,
    reportDir: tmpDir,
    focus: '',
    reviewMode: 'architecture',
    dispatchMode: 'orchestrated',
    dispatchSettled: true,
    ownerPid: process.pid,
    allowPassAtMaxRoundsWithoutMediumOrHigh: true,
    selectionSource: 'configured',
    authorizedSubstitutes: [],
    expected: ['codex', 'antigravity'],
    actual: ['codex', 'antigravity'],
    failed: [],
    reportsComplete: true,
    launched: [
      { agent: 'codex', status: 'accepted', stage: 'reportReady', requested: {}, effective: {}, reportPath: malformedPath, crossReviewReportPath: malformedCrossPath, crossReviewReady: true, findings: rMalformed.findings, crossReview: rMalformed.crossReview },
      { agent: 'antigravity', status: 'accepted', stage: 'reportReady', requested: {}, effective: {}, reportPath: missingPath, crossReviewReportPath: missingCrossPath, crossReviewReady: true, findings: rMissing.findings }
    ]
  }
  runMalformed.architectureCrossReview = evaluateArchitectureCrossReview(runMalformed, tmpDir)
  const gateMal = evaluateGate(runMalformed)
  assert.notEqual(gateMal.reason, 'unparsedReport', 'malformed/missing reviewdock-cross-review must NEVER trigger unparsedReport')
  assert.equal(runMalformed.architectureCrossReview?.intraRound, true)
  assert.equal(runMalformed.architectureCrossReview?.unconvergedSlots?.length, 2, 'missing/malformed cross-review conservatively counts as unconverged')
  assert.equal(runMalformed.architectureCrossReview?.phase, 'completed')

  // 2. Single-reviewer architecture mode -> honors configured maxRounds, skips intra-round cross-review cleanly
  const cfgSingle = createDefaultConfig()
  cfgSingle.reviewMode = 'architecture'
  cfgSingle.reviewers = ['codex']
  cfgSingle.reviewPolicy.maxRounds = 4
  cfgSingle.reviewPolicy.autoFixAndReReview = false
  cfgSingle.reviewPolicy.allowDirectFixAndReReview = false
  runMultiAgentReview({
    workspace: ws,
    config: cfgSingle,
    catalog,
    clientRequestId: 'req-single-arch',
    mode: 'architecture',
    dispatchMode: 'orchestrated',
    resetRound: true,
    now: new Date(Date.now() - 30_000),
    execute: makeOrchestratedExecutor(proj)
  })
  const singleRun = await waitForSettled('req-single-arch')
  assert.equal(singleRun.maxRounds, 4)
  assert.equal(isArchitectureCrossReviewEnabled(singleRun), false)
  fs.writeFileSync(path.join(singleRun.reportDir, 'codex-review.md'), makeArchReport({ round: 1, verdict: 'PASS' }))
  const recSingle = reconcileRunStatus('req-single-arch')!
  assert.equal(recSingle.architectureCrossReview?.phase, 'completed')
  assert.equal(evaluateGate(recSingle).verdict, 'PASS')
  assert.equal(evaluateGate(recSingle).needsNextRound, false)

  // 3. Multi-reviewer architecture mode with maxRounds = 1 -> STILL runs intra-round peer cross-review inside Round 1!
  const cfgOneRound = createDefaultConfig()
  cfgOneRound.reviewMode = 'architecture'
  cfgOneRound.reviewers = ['codex', 'antigravity']
  cfgOneRound.reviewPolicy.maxRounds = 1
  cfgOneRound.reviewPolicy.autoFixAndReReview = false
  cfgOneRound.reviewPolicy.allowDirectFixAndReReview = false
  runMultiAgentReview({
    workspace: ws,
    config: cfgOneRound,
    catalog,
    clientRequestId: 'req-one-round-arch',
    mode: 'architecture',
    dispatchMode: 'orchestrated',
    resetRound: true,
    now: new Date(Date.now() - 20_000),
    execute: makeOrchestratedExecutor(proj)
  })
  const oneRoundRun = await waitForSettled('req-one-round-arch')
  assert.equal(oneRoundRun.maxRounds, 1)
  assert.equal(isArchitectureCrossReviewEnabled(oneRoundRun), true)
  fs.writeFileSync(path.join(oneRoundRun.reportDir, 'codex-review.md'), makeArchReport({ round: 1, verdict: 'PASS' }))
  fs.writeFileSync(path.join(oneRoundRun.reportDir, 'antigravity-review.md'), makeArchReport({ round: 1, verdict: 'PASS' }))
  const recOnePre = reconcileRunStatus('req-one-round-arch')!
  assert.equal(recOnePre.architectureCrossReview?.phase, 'awaitingCrossReview')
  fs.writeFileSync(path.join(oneRoundRun.reportDir, 'codex-cross-review.md'), makeArchReport({ round: 1, verdict: 'PASS', crossReview: { round: 1, converged: true, agreements: ['OK'], disagreements: [], additions: [] } }))
  fs.writeFileSync(path.join(oneRoundRun.reportDir, 'antigravity-cross-review.md'), makeArchReport({ round: 1, verdict: 'PASS', crossReview: { round: 1, converged: true, agreements: ['OK'], disagreements: [], additions: [] } }))
  const recOne = reconcileRunStatus('req-one-round-arch')!
  assert.equal(recOne.architectureCrossReview?.phase, 'converged')
  assert.equal(evaluateGate(recOne).verdict, 'PASS')

  // 4. bot-home-readonly stays strictly 1-round read-only even with 2+ reviewers and maxRounds=4
  const botWs = makeWorkspace(proj, 'bot-ws-1', { isBotHomeOnly: true, isBotWorkspace: true })
  const botPlan = resolveFixPlan({
    policy: { autoFixAndReReview: true, fixWithReviewer: true },
    isGitWorkspace: true,
    dispatchMode: 'orchestrated',
    reviewers: ['codex', 'antigravity'],
    reviewMode: 'architecture',
    isBotHomeOnly: true
  })
  assert.equal(botPlan.executor, 'none')
  assert.equal(botPlan.reason, 'bot-home-readonly')
  const cfgBot = createDefaultConfig()
  cfgBot.reviewMode = 'architecture'
  cfgBot.reviewers = ['codex', 'antigravity']
  cfgBot.reviewPolicy.maxRounds = 4
  runMultiAgentReview({
    workspace: botWs,
    config: cfgBot,
    catalog,
    clientRequestId: 'req-bot-arch',
    mode: 'architecture',
    dispatchMode: 'orchestrated',
    resetRound: true,
    now: new Date(Date.now() - 10_000),
    execute: makeOrchestratedExecutor(proj)
  })
  const botRun = await waitForSettled('req-bot-arch')
  assert.equal(botRun.maxRounds, 1)
  assert.equal(botRun.isBotHomeOnly, true)
  assert.equal(botRun.fixPlan?.reason, 'bot-home-readonly')
  assert.equal(isArchitectureCrossReviewEnabled(botRun), false)
}))

test('Arch Cross-Review 6: POSIX (sh) and Windows (PowerShell) coordinator specs both support intra-round peer cross-review with session reuse, worker-start fallback, read-only pause, and writable target-aware fixes', async () => isolated(async (dir) => {
  const proj = initGitRepo(dir, 'arch-xplat-repo')
  const ws = makeWorkspace(proj, 'wt-xplat')
  const catalog = discoverCatalog(true)
  const cfg = createDefaultConfig()
  cfg.reviewMode = 'architecture'
  cfg.reviewers = ['codex', 'antigravity', 'devin']
  cfg.reviewPolicy.maxRounds = 3
  cfg.reviewPolicy.autoFixAndReReview = false
  cfg.reviewPolicy.allowDirectFixAndReReview = false

  runMultiAgentReview({
    workspace: ws,
    config: cfg,
    catalog,
    clientRequestId: 'req-xplat-arch',
    mode: 'architecture',
    dispatchMode: 'orchestrated',
    resetRound: true,
    now: new Date(Date.now() - 15_000),
    execute: makeOrchestratedExecutor(proj)
  })
  const run = await waitForSettled('req-xplat-arch')
  const readOnlyPlan = resolveFixPlan({
    policy: cfg.reviewPolicy,
    isGitWorkspace: true,
    dispatchMode: 'orchestrated',
    reviewers: cfg.reviewers,
    reviewMode: 'architecture'
  })

  // POSIX read-only coordinator spec (intra-round r.2 cross-review + pause, zero fixing)
  const posixSpec = buildCoordinatorSpecMarkdown(run, cfg, catalog, 'en', {
    reusedExisting: true,
    agent: 'claude',
    fixPlan: readOnlyPlan,
    platform: 'darwin'
  })
  assert.ok(posixSpec.includes('Step 2.2 — Sub-phase 1.2 Intra-Round Peer Cross-Review'))
  assert.ok(posixSpec.includes('orchestration send --environment local --to "dispatch:$R1_DISPATCH_ID"'))
  assert.ok(posixSpec.includes('spec-cross-'))
  assert.ok(posixSpec.includes('worker-start'))
  assert.ok(posixSpec.includes('prepare-triage.mjs'))
  assert.ok(posixSpec.includes('`phase: "cross-reviewing"`'))
  assert.ok(posixSpec.includes('DEVIN_MODEL'))
  assert.ok(posixSpec.includes('Final Architecture Optimization Recommendation'))
  assert.equal(posixSpec.includes('"phase": "fixing"'), false)
  assert.equal(posixSpec.includes('Architecture Lens Allocation'), false)

  // Windows PowerShell read-only coordinator spec
  const winSpec = buildCoordinatorSpecMarkdown(run, cfg, catalog, 'en', {
    reusedExisting: true,
    agent: 'claude',
    fixPlan: readOnlyPlan,
    platform: 'win32'
  })
  assert.ok(winSpec.includes('Step 2.2 — Sub-phase 1.2 Intra-Round Peer Cross-Review'))
  assert.ok(winSpec.includes("'orchestration', 'send', '--environment', 'local', '--to', \"dispatch:$r1DispatchId\""))
  assert.ok(winSpec.includes('spec-cross-'))
  assert.ok(winSpec.includes('worker-start'))
  assert.ok(winSpec.includes('prepare-triage.mjs'))
  assert.ok(winSpec.includes('`phase: "cross-reviewing"`'))
  assert.ok(winSpec.includes('Final Architecture Optimization Recommendation'))
  assert.equal(winSpec.includes('"phase": "fixing"'), false)
  assert.equal(winSpec.includes('Architecture Lens Allocation'), false)

  // Writable Architecture coordinator spec (autoFix = true) includes target-aware code/proposal modification!
  const writablePlan = resolveFixPlan({
    policy: { ...cfg.reviewPolicy, autoFixAndReReview: true, allowDirectFixAndReReview: true },
    isGitWorkspace: true,
    dispatchMode: 'orchestrated',
    coordinatorStrategy: 'focused-chat',
    coordinatorAgent: 'claude',
    reviewers: cfg.reviewers,
    reviewMode: 'architecture'
  })
  assert.equal(writablePlan.executor, 'origin')
  const posixWritableSpec = buildCoordinatorSpecMarkdown(run, cfg, catalog, 'en', {
    reusedExisting: true,
    agent: 'claude',
    fixPlan: writablePlan,
    platform: 'darwin'
  })
  assert.ok(posixWritableSpec.includes('Step 2.2 — Sub-phase 1.2 Intra-Round Peer Cross-Review'))
  assert.ok(posixWritableSpec.includes('Target-Aware Architecture Modification'))
  assert.ok(posixWritableSpec.includes('revised-proposal.md'))
}))

test('Arch Cross-Review 7: Stopping mid-cross-review marks managed Round 1 ancestor stopped, preserves partial findings, and never flips to PASS', async () => isolated(async (dir) => {
  const proj = initGitRepo(dir, 'arch-stop-repo')
  const ws = makeWorkspace(proj, 'wt-arch-stop')
  const catalog = discoverCatalog(true)
  const cfg = createDefaultConfig()
  cfg.reviewMode = 'architecture'
  cfg.reviewers = ['codex', 'antigravity']
  cfg.reviewPolicy.maxRounds = 3

  runMultiAgentReview({
    workspace: ws,
    config: cfg,
    catalog,
    clientRequestId: 'req-arch-stop-r1',
    mode: 'architecture',
    dispatchMode: 'orchestrated',
    resetRound: true,
    now: new Date(Date.now() - 40_000),
    execute: makeOrchestratedExecutor(proj)
  })
  const r1 = await waitForSettled('req-arch-stop-r1')
  fs.writeFileSync(path.join(r1.reportDir, 'codex-review.md'), makeArchReport({ round: 1, verdict: 'PASS' }))
  fs.writeFileSync(path.join(r1.reportDir, 'antigravity-review.md'), makeArchReport({ round: 1, verdict: 'PASS' }))
  const recR1 = reconcileRunStatus('req-arch-stop-r1')!
  assert.equal(recR1.architectureCrossReview?.phase, 'awaitingCrossReview')

  // External Round 2 in progress (only codex finished; antigravity still running)
  const r2RunId = `${r1.runId.slice(0, 16)}-r2`
  const r2Dir = path.join(path.dirname(r1.reportDir), r2RunId)
  fs.mkdirSync(r2Dir, { recursive: true })
  writeCoordinatorState(r2Dir, {
    schemaVersion: 1,
    runId: r2RunId,
    round: 2,
    maxRounds: 3,
    reviewMode: 'architecture',
    projectDir: proj,
    previousRunId: r1.runId,
    phase: 'collecting',
    expectedReviewers: ['codex', 'antigravity'],
    dispatches: [
      { agent: 'codex', dispatchId: 'd-c', handle: 'orca_session_id:sc', workerMode: 'structured', status: 'completed' },
      { agent: 'antigravity', dispatchId: 'd-a', handle: 'orca_session_id:sa', workerMode: 'structured', status: 'dispatched' }
    ],
    updatedAt: Date.now() - 2_000
  })
  fs.writeFileSync(
    path.join(r2Dir, 'codex-review.md'),
    makeArchReport({
      round: 2,
      verdict: 'PASS_WITH_NOTES',
      low: 1,
      findings: [{ severity: 'low', file: 'rfc.md', line: 0, title: 'Document backpressure limit' }]
    })
  )

  const extR2 = latestWorkspaceRun(ws, cfg.reviewPolicy)!
  assert.equal(extR2.runId, r2RunId)
  assert.equal(extR2.round, 2)
  assert.equal(isRunActive(extR2), true)

  const stopRes = await stopActiveReview({
    run: extR2,
    uiLocale: 'en',
    execute: async () => ({ stdout: JSON.stringify({ ok: true }), stderr: '' })
  })
  assert.equal(stopRes.run.stopRequestedAt !== undefined, true)
  const stoppedGate = evaluateGate(stopRes.run)
  assert.equal(stoppedGate.verdict, 'STOPPED', 'stopped mid-cross-review must conclude STOPPED, never PASS')
  assert.equal(stoppedGate.low, 1, 'partial Round 2 findings must be preserved')

  const stoppedAncestor = markManagedAncestorStopped(recR1, stopRes.run, stopRes.notified, stopRes.aborted)
  assert.ok(stoppedAncestor?.stopRequestedAt, 'managed Round 1 architecture ancestor must be marked stopped')
  assert.equal(isRunActive(stoppedAncestor!), false)
}))
