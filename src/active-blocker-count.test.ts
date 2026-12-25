import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type {
  CrFindingsLedger,
  CrReviewLaunchResult,
  CrRunGate,
  LedgerFindingEntry
} from './protocol'
import {
  buildAvailableRoundsIndex,
  buildOrReconcileFindingsLedger,
  buildRoundSnapshot,
  buildRunSummaryMarkdown,
  clearRoundIndexCache,
  evaluateConvergenceHalt,
  evaluateGate,
  frozenRoundSnapshotPath,
  isBlockingEntryResolved,
  isLedgerEntryClosed,
  reconcileRunStatus,
  saveRun,
  writeFindingsLedger,
  writeRunSummaryArtifacts
} from './review-runner'

async function isolated(fn: (dir: string, proj: string, reportsRoot: string) => Promise<void> | void): Promise<void> {
  const prevHome = process.env.HOME
  const prevReports = process.env.CR_MODEL_SWITCHER_REPORTS_DIR
  const prevConfig = process.env.CR_MODEL_SWITCHER_CONFIG_PATH
  const prevCache = process.env.CR_MODEL_SWITCHER_CACHE_HOME
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cr-active-blocker-')))
  const proj = path.join(root, 'repo')
  const reportsRoot = path.join(root, 'reports')
  fs.mkdirSync(proj, { recursive: true })
  fs.mkdirSync(reportsRoot, { recursive: true })
  execFileSync('git', ['init', '-b', 'main'], { cwd: proj, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: proj, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: proj, stdio: 'ignore' })
  fs.mkdirSync(path.join(proj, 'src'), { recursive: true })
  fs.writeFileSync(path.join(proj, 'src', 'app.ts'), 'export const app = 1\n')
  fs.writeFileSync(path.join(proj, 'src', 'other.ts'), 'export const other = 2\n')
  execFileSync('git', ['add', '.'], { cwd: proj, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: proj, stdio: 'ignore' })

  process.env.HOME = root
  process.env.CR_MODEL_SWITCHER_REPORTS_DIR = reportsRoot
  process.env.CR_MODEL_SWITCHER_CONFIG_PATH = path.join(root, 'cr-models.json')
  process.env.CR_MODEL_SWITCHER_CACHE_HOME = path.join(root, 'cache')
  clearRoundIndexCache()

  try {
    await fn(root, proj, reportsRoot)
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
    fs.rmSync(root, { recursive: true, force: true })
  }
}

function mkEntry(partial: Partial<LedgerFindingEntry> & Pick<LedgerFindingEntry, 'issueId' | 'severity' | 'title'>): LedgerFindingEntry {
  return {
    firstSeenRound: 1,
    lastSeenRound: 1,
    sources: ['codex'],
    observations: [],
    validity: 'confirmed',
    disposition: 'none',
    verification: 'unverified',
    history: [],
    ...partial
  }
}

function mkRun(opts: {
  runId: string
  reportDir: string
  workspacePath: string
  round: number
  maxRounds: number
  previousRunId?: string
  ledger?: CrFindingsLedger
  leadReviewer?: 'antigravity' | 'codex'
  launched: CrReviewLaunchResult['launched']
}): CrReviewLaunchResult {
  fs.mkdirSync(opts.reportDir, { recursive: true, mode: 0o700 })
  return {
    runId: opts.runId,
    revision: 1,
    clientRequestId: `req-${opts.runId}`,
    round: opts.round,
    startedAt: 1700000000000 + opts.round * 60_000,
    completedAt: 1700000030000 + opts.round * 60_000,
    project: 'demo-repo',
    workspaceId: 'ws-demo',
    workspacePath: opts.workspacePath,
    dispatchSettled: true,
    ownerPid: process.pid,
    hostId: 'local',
    kind: 'worktree',
    branch: 'main',
    reportDir: opts.reportDir,
    focus: '',
    reviewMode: 'code',
    reviewScope: 'auto',
    resolvedScopeSummary: 'uncommitted (2 paths)',
    convergenceLocked: opts.round >= 2,
    ...(opts.previousRunId ? { previousRunId: opts.previousRunId } : {}),
    maxRounds: opts.maxRounds,
    allowPassAtMaxRoundsWithoutMediumOrHigh: true,
    autoFixAndReReview: true,
    allowDirectFixAndReReview: true,
    fixWithReviewer: false,
    fixPlan: {
      executor: 'origin',
      agent: 'antigravity',
      reason: 'ok',
      autoFixRequested: true,
      fixWithReviewerRequested: false,
      hasIndependentReReview: true
    },
    ...(opts.leadReviewer
      ? {
          leadReviewer: opts.leadReviewer,
          leadConfirmation: {
            slotId: opts.leadReviewer,
            agent: opts.leadReviewer,
            phase: 'confirmed',
            reportPath: path.join(opts.reportDir, 'lead-confirmation.md'),
            completedAt: 1700000025000 + opts.round * 60_000
          }
        }
      : {}),
    selectionSource: 'configured',
    authorizedSubstitutes: [],
    expected: opts.launched.map(x => x.slotId ?? x.agent),
    actual: opts.launched.map(x => x.slotId ?? x.agent),
    failed: [],
    reportsComplete: true,
    ...(opts.ledger ? { findingsLedger: opts.ledger } : {}),
    launched: opts.launched
  }
}

test('Item #120 Scenario 1: R1 15 blockers -> R2 verifies 8 fixed/passed + 1 Lead-rejected + 2 new Mediums -> gate strictly counts ONLY open blockers while preserving verified progress', () =>
  isolated((_dir, proj, reportsRoot) => {
    const bucket = path.join(reportsRoot, 'demo-repo-120a')
    const r2Dir = path.join(bucket, '20261225T090000Z-r2')
    fs.mkdirSync(r2Dir, { recursive: true })
    const codexRep = path.join(r2Dir, 'codex-review.md')
    const agRep = path.join(r2Dir, 'antigravity-review.md')
    fs.writeFileSync(codexRep, '<!-- reviewdock-summary {"round":2,"verdict":"BLOCKED","high":1,"medium":6,"low":0,"info":0} -->\n')
    fs.writeFileSync(agRep, '<!-- reviewdock-summary {"round":2,"verdict":"BLOCKED","high":0,"medium":2,"low":1,"info":0} -->\n')

    const entries: LedgerFindingEntry[] = []
    // 8 R1 blockers verified fixed/passed (2 High + 6 Medium) -> MUST be excluded from active gate counts!
    for (let i = 1; i <= 8; i++) {
      const id = `RD-${String(i).padStart(3, '0')}`
      entries.push(
        mkEntry({
          issueId: id,
          severity: i <= 2 ? 'high' : 'medium',
          title: `R1 fixed blocker ${i}`,
          file: 'src/app.ts',
          line: i * 10,
          disposition: 'fixed',
          verification: 'passed',
          requiresVerification: true,
          leadDecision: 'confirmed',
          verifications: [
            { slotId: 'codex', round: 2, result: 'fixed', at: '2026-12-25T09:05:00Z' },
            { slotId: 'antigravity', round: 2, result: 'fixed', at: '2026-12-25T09:05:00Z' }
          ]
        })
      )
    }
    // 1 R1 Medium Lead-rejected -> MUST be excluded from active gate counts!
    entries.push(
      mkEntry({
        issueId: 'RD-009',
        severity: 'medium',
        title: 'R1 Lead-rejected false positive',
        file: 'src/app.ts',
        line: 90,
        validity: 'rejected',
        validityActor: 'antigravity',
        disposition: 'none',
        verification: 'unverified',
        leadDecision: 'rejected'
      })
    )
    // 6 R1 blockers still unresolved (1 High failed + 3 Medium failed + 2 Medium fixed/unverified) -> MUST remain counted!
    entries.push(
      mkEntry({
        issueId: 'RD-010',
        severity: 'high',
        title: 'R1 High regressed in R2',
        file: 'src/app.ts',
        line: 100,
        lastSeenRound: 2,
        disposition: 'fixed',
        verification: 'failed',
        requiresVerification: true,
        leadDecision: 'confirmed',
        verifications: [{ slotId: 'codex', round: 2, result: 'regressed', at: '2026-12-25T09:05:00Z' }]
      })
    )
    for (let i = 11; i <= 13; i++) {
      entries.push(
        mkEntry({
          issueId: `RD-${String(i).padStart(3, '0')}`,
          severity: 'medium',
          title: `R1 Medium not fixed ${i}`,
          file: 'src/other.ts',
          line: i * 5,
          lastSeenRound: 2,
          disposition: 'fixed',
          verification: 'failed',
          requiresVerification: true,
          leadDecision: 'confirmed',
          verifications: [{ slotId: 'codex', round: 2, result: 'not_fixed', at: '2026-12-25T09:05:00Z' }]
        })
      )
    }
    for (let i = 14; i <= 15; i++) {
      entries.push(
        mkEntry({
          issueId: `RD-${String(i).padStart(3, '0')}`,
          severity: 'medium',
          title: `R1 Medium still unverified ${i}`,
          file: 'src/other.ts',
          line: i * 5,
          disposition: 'fixed',
          verification: 'unverified',
          requiresVerification: true,
          leadDecision: 'confirmed'
        })
      )
    }
    // 2 new R2 Mediums -> MUST be counted!
    for (let i = 16; i <= 17; i++) {
      entries.push(
        mkEntry({
          issueId: `RD-${String(i).padStart(3, '0')}`,
          severity: 'medium',
          title: `R2 new regression ${i}`,
          file: 'src/other.ts',
          line: i * 3,
          firstSeenRound: 2,
          lastSeenRound: 2,
          sources: ['codex', 'antigravity'],
          observations: [
            { slotId: 'codex', severity: 'medium', file: 'src/other.ts', line: i * 3, title: `R2 new regression ${i}`, round: 2 },
            { slotId: 'antigravity', severity: 'medium', file: 'src/other.ts', line: i * 3, title: `R2 new regression ${i}`, round: 2 }
          ],
          validity: 'confirmed',
          disposition: 'none',
          verification: 'unverified',
          leadDecision: 'confirmed'
        })
      )
    }
    // 1 open Low advisory
    entries.push(
      mkEntry({
        issueId: 'RD-018',
        severity: 'low',
        title: 'Minor naming nit',
        file: 'src/app.ts',
        line: 5,
        sources: ['antigravity'],
        leadDecision: 'confirmed'
      })
    )

    const ledger: CrFindingsLedger = {
      schemaVersion: 1,
      runId: '20261225T090000Z-r2',
      round: 2,
      updatedAt: '2026-12-25T09:06:00Z',
      leadReviewer: 'antigravity',
      leadConfirmationStatus: 'confirmed',
      entries
    }
    writeFindingsLedger(r2Dir, ledger)

    const run = mkRun({
      runId: '20261225T090000Z-r2',
      reportDir: r2Dir,
      workspacePath: proj,
      round: 2,
      maxRounds: 2,
      previousRunId: '20261225T080000Z-r1',
      leadReviewer: 'antigravity',
      ledger,
      launched: [
        {
          agent: 'codex',
          status: 'accepted',
          stage: 'reportReady',
          requested: {},
          effective: {},
          reportPath: codexRep,
          findings: { parsed: true, verdict: 'blocked', high: 1, medium: 5, low: 0, info: 0, blocking: 6, total: 6, round: 2 }
        },
        {
          agent: 'antigravity',
          status: 'accepted',
          stage: 'reportReady',
          requested: {},
          effective: {},
          reportPath: agRep,
          findings: { parsed: true, verdict: 'blocked', high: 0, medium: 2, low: 1, info: 0, blocking: 2, total: 3, round: 2 }
        }
      ]
    })

    const gate = evaluateGate(run)
    assert.equal(gate.verdict, 'BLOCKED')
    assert.equal(gate.reason, 'blockingFindings')
    // Strictly open blockers: 1 High (RD-010) + 7 Medium (RD-011..RD-017) = 8 blocking (NOT 16!)
    assert.equal(gate.high, 1, 'Only 1 open High (2 passed R1 Highs excluded)')
    assert.equal(gate.medium, 7, 'Only 7 open Mediums (6 passed R1 Mediums + 1 Lead-rejected excluded)')
    assert.equal(gate.blocking, 8)
    assert.equal(gate.low, 1)
    assert.equal(gate.info, 0)
    assert.equal(gate.advisory, 1)
    assert.equal(gate.total, 9)
    // Verified progress preserved accurately: 8 passed out of 14 requiresVerification entries
    assert.equal(gate.verifiedBlockingCount, 8)
    assert.equal(gate.trackedBlockingCount, 14)

    // Summary & HISTORY.md reflect open counts (1H / 7M / 1L) AND Verified 8 / 14 progress
    const { summaryDocPath, historyDocPath } = writeRunSummaryArtifacts(run, 'en')
    const summaryMd = fs.readFileSync(summaryDocPath, 'utf8')
    const historyMd = fs.readFileSync(historyDocPath, 'utf8')
    assert.ok(summaryMd.includes('"high":1,"medium":7,"low":1,"info":0'), `Unexpected summary header: ${summaryMd.slice(0, 400)}`)
    assert.ok(summaryMd.includes('**BLOCKED** (1H / 7M / 1L / 0I)'))
    assert.ok(summaryMd.includes('Verified 8 / 14 blocking findings'))
    assert.ok(historyMd.includes('BLOCKED (1H / 7M / 1L)'))
  }))

test('Item #120 Scenario 2: Final PASS_WITH_NOTES (advisoryOnly) after all R1-R4 blockers are fixed/passed reports 0H / 0M / 0 blocking (never cumulative 15/18/33)', () =>
  isolated((_dir, proj, reportsRoot) => {
    const bucket = path.join(reportsRoot, 'demo-repo-120b')
    const runDir = path.join(bucket, '20261225T100000Z-r2')
    fs.mkdirSync(runDir, { recursive: true })
    const codexRep = path.join(runDir, 'codex-review.md')
    const agRep = path.join(runDir, 'antigravity-review.md')
    fs.writeFileSync(codexRep, '<!-- reviewdock-summary {"round":5,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\n')
    fs.writeFileSync(agRep, '<!-- reviewdock-summary {"round":5,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\n')

    const entries: LedgerFindingEntry[] = []
    let num = 1
    // 15 High + 18 Medium cumulative R1-R4 blockers all verified fixed/passed
    for (let i = 0; i < 15; i++) {
      entries.push(
        mkEntry({
          issueId: `RD-${String(num++).padStart(3, '0')}`,
          severity: 'high',
          title: `Historical fixed High ${i + 1}`,
          firstSeenRound: (i % 3) + 1,
          lastSeenRound: (i % 3) + 1,
          disposition: 'fixed',
          verification: 'passed',
          requiresVerification: i < 2,
          leadDecision: 'confirmed'
        })
      )
    }
    for (let i = 0; i < 18; i++) {
      entries.push(
        mkEntry({
          issueId: `RD-${String(num++).padStart(3, '0')}`,
          severity: 'medium',
          title: `Historical fixed Medium ${i + 1}`,
          firstSeenRound: (i % 4) + 1,
          lastSeenRound: (i % 4) + 1,
          disposition: 'fixed',
          verification: 'passed',
          requiresVerification: i === 0,
          leadDecision: 'confirmed'
        })
      )
    }
    // 5 open Low advisories
    for (let i = 0; i < 5; i++) {
      entries.push(
        mkEntry({
          issueId: `RD-${String(num++).padStart(3, '0')}`,
          severity: 'low',
          title: `Advisory note ${i + 1}`,
          disposition: 'none',
          verification: 'unverified',
          leadDecision: 'downgraded'
        })
      )
    }

    const ledger: CrFindingsLedger = {
      schemaVersion: 1,
      runId: '20261225T100000Z-r2',
      round: 5,
      updatedAt: '2026-12-25T10:30:00Z',
      leadReviewer: 'antigravity',
      leadConfirmationStatus: 'confirmed',
      entries
    }
    writeFindingsLedger(runDir, ledger)

    const run = mkRun({
      runId: '20261225T100000Z-r2',
      reportDir: runDir,
      workspacePath: proj,
      round: 5,
      maxRounds: 5,
      previousRunId: '20261225T090000Z-r1',
      leadReviewer: 'antigravity',
      ledger,
      launched: [
        {
          agent: 'codex',
          status: 'accepted',
          stage: 'reportReady',
          requested: {},
          effective: {},
          reportPath: codexRep,
          findings: { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0, round: 5 }
        },
        {
          agent: 'antigravity',
          status: 'accepted',
          stage: 'reportReady',
          requested: {},
          effective: {},
          reportPath: agRep,
          findings: { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0, round: 5 }
        }
      ]
    })

    const gate = evaluateGate(run)
    assert.equal(gate.verdict, 'PASS_WITH_NOTES')
    assert.equal(gate.reason, 'advisoryOnly')
    assert.equal(gate.high, 0, 'Final advisory-only pass MUST report 0 High')
    assert.equal(gate.medium, 0, 'Final advisory-only pass MUST report 0 Medium')
    assert.equal(gate.blocking, 0, 'Final advisory-only pass MUST report 0 blocking')
    assert.equal(gate.low, 5)
    assert.equal(gate.advisory, 5)
    assert.equal(gate.total, 5)
    assert.equal(gate.verifiedBlockingCount, 3)
    assert.equal(gate.trackedBlockingCount, 3)

    const summary = buildRunSummaryMarkdown(run, 'en')
    assert.ok(summary.includes('"verdict":"PASS_WITH_NOTES"'))
    assert.ok(summary.includes('"high":0,"medium":0,"low":5,"info":0'))
    assert.ok(summary.includes('**PASS_WITH_NOTES** (0H / 0M / 5L / 0I)'))
    assert.ok(summary.includes('Verified 3 / 3 blocking findings'))
  }))

test('Item #120 Scenario 3: evaluateConvergenceHalt compares strictly OPEN blockers (no false halt on decrease, still halts on non-decrease/oscillation, no false oscillation from verified-fixed files)', () =>
  isolated((_dir, proj, reportsRoot) => {
    const bucket = path.join(reportsRoot, 'demo-repo-120c')
    const r1Id = '20261225T110000Z-r1'
    const r2Id = '20261225T111000Z-r2'
    const r1Dir = path.join(bucket, r1Id)
    const r2Dir = path.join(bucket, r2Id)
    fs.mkdirSync(r1Dir, { recursive: true })
    fs.mkdirSync(r2Dir, { recursive: true })

    // R1: 15 open blockers (all unverified) + fix-summary patching src/app.ts
    const r1Entries: LedgerFindingEntry[] = []
    for (let i = 1; i <= 15; i++) {
      r1Entries.push(
        mkEntry({
          issueId: `RD-${String(i).padStart(3, '0')}`,
          severity: i <= 3 ? 'high' : 'medium',
          title: `R1 blocker ${i}`,
          file: i <= 8 ? 'src/app.ts' : 'src/other.ts',
          line: i * 5,
          leadDecision: 'confirmed'
        })
      )
    }
    const r1Ledger: CrFindingsLedger = {
      schemaVersion: 1,
      runId: r1Id,
      round: 1,
      updatedAt: '2026-12-25T11:01:00Z',
      leadReviewer: 'antigravity',
      leadConfirmationStatus: 'confirmed',
      entries: r1Entries
    }
    writeFindingsLedger(r1Dir, r1Ledger)
    fs.writeFileSync(
      path.join(r1Dir, 'fix-summary-antigravity.md'),
      '<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":1,"changedFiles":["src/app.ts"],"testsPassed":true} -->\nFixed app.ts\n'
    )
    const r1Run = mkRun({
      runId: r1Id,
      reportDir: r1Dir,
      workspacePath: proj,
      round: 1,
      maxRounds: 3,
      leadReviewer: 'antigravity',
      ledger: r1Ledger,
      launched: [
        { agent: 'codex', status: 'accepted', stage: 'reportReady', requested: {}, effective: {}, reportPath: path.join(r1Dir, 'codex-review.md'), findings: { parsed: true, verdict: 'blocked', high: 3, medium: 12, low: 0, info: 0, blocking: 15, total: 15, round: 1 } },
        { agent: 'antigravity', status: 'accepted', stage: 'reportReady', requested: {}, effective: {}, reportPath: path.join(r1Dir, 'antigravity-review.md'), findings: { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0, round: 1 } }
      ]
    })
    saveRun(r1Run, 0)

    // Case A: R2 verifies 8 passed + 2 new R2 Mediums -> 9 open (< 15), cumulative ledger has 17 H/M -> MUST NOT halt!
    const r2DecreasedEntries: LedgerFindingEntry[] = [
      ...r1Entries.slice(0, 8).map(e => ({ ...e, disposition: 'fixed' as const, verification: 'passed' as const, requiresVerification: true })),
      ...r1Entries.slice(8).map(e => ({ ...e, disposition: 'fixed' as const, verification: 'failed' as const, requiresVerification: true })),
      mkEntry({ issueId: 'RD-016', severity: 'medium', title: 'R2 new 1', file: 'src/other.ts', firstSeenRound: 2, lastSeenRound: 2, leadDecision: 'confirmed' }),
      mkEntry({ issueId: 'RD-017', severity: 'medium', title: 'R2 new 2', file: 'src/other.ts', firstSeenRound: 2, lastSeenRound: 2, leadDecision: 'confirmed' })
    ]
    const r2DecreasedLedger: CrFindingsLedger = {
      schemaVersion: 1,
      runId: r2Id,
      round: 2,
      previousRunId: r1Id,
      updatedAt: '2026-12-25T11:11:00Z',
      leadReviewer: 'antigravity',
      leadConfirmationStatus: 'confirmed',
      entries: r2DecreasedEntries
    }
    const r2DecreasedRun = mkRun({
      runId: r2Id,
      reportDir: r2Dir,
      workspacePath: proj,
      round: 2,
      maxRounds: 3,
      previousRunId: r1Id,
      leadReviewer: 'antigravity',
      ledger: r2DecreasedLedger,
      launched: [
        { agent: 'codex', status: 'accepted', stage: 'reportReady', requested: {}, effective: {}, reportPath: path.join(r2Dir, 'codex-review.md'), findings: { parsed: true, verdict: 'blocked', high: 0, medium: 9, low: 0, info: 0, blocking: 9, total: 9, round: 2 } },
        { agent: 'antigravity', status: 'accepted', stage: 'reportReady', requested: {}, effective: {}, reportPath: path.join(r2Dir, 'antigravity-review.md'), findings: { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0, round: 2 } }
      ]
    })
    assert.equal(evaluateConvergenceHalt(r2DecreasedRun), undefined, 'Real open blocker decrease (15 -> 9) must NOT trigger convergenceHalted')

    // Case B: R2 verifies 8 passed on src/app.ts, but adds 8 new Mediums on unpatched src/other.ts -> 15 open (>= 15) -> halts as non-converging (NOT oscillation on verified-fixed src/app.ts!)
    const r2NonConvEntries: LedgerFindingEntry[] = [
      ...r1Entries.slice(0, 8).map(e => ({ ...e, disposition: 'fixed' as const, verification: 'passed' as const, requiresVerification: true })),
      ...r1Entries.slice(8).map(e => ({ ...e, disposition: 'fixed' as const, verification: 'failed' as const, requiresVerification: true })),
      ...Array.from({ length: 8 }, (_, idx) =>
        mkEntry({
          issueId: `RD-${String(16 + idx).padStart(3, '0')}`,
          severity: 'medium',
          title: `R2 unpatched file issue ${idx + 1}`,
          file: 'src/other.ts',
          firstSeenRound: 2,
          lastSeenRound: 2,
          leadDecision: 'confirmed'
        })
      )
    ]
    const r2NonConvRun = {
      ...r2DecreasedRun,
      findingsLedger: { ...r2DecreasedLedger, entries: r2NonConvEntries },
      // Even if dedupedFindings still mentions src/app.ts, ledger knows src/app.ts entries are resolved!
      dedupedFindings: [{ id: 'stale-1', severity: 'high' as const, file: 'src/app.ts', line: 5, title: 'Fixed item', sources: ['codex'] }]
    }
    const haltNonConv = evaluateConvergenceHalt(r2NonConvRun)
    assert.ok(haltNonConv, 'Non-decreasing open blockers (15 -> 15) MUST still halt')
    assert.equal(haltNonConv.reason, 'non-converging', 'Verified-fixed src/app.ts must NOT cause false oscillation')
    assert.equal(haltNonConv.previousBlocking, 15)
    assert.equal(haltNonConv.currentBlocking, 15)

    // Case C: One open blocker IS on patched src/app.ts -> halts as oscillation with files: ['src/app.ts']!
    const r2OscEntries = structuredClone(r2NonConvEntries)
    r2OscEntries[r2OscEntries.length - 1].file = 'src/app.ts'
    const r2OscRun = {
      ...r2DecreasedRun,
      findingsLedger: { ...r2DecreasedLedger, entries: r2OscEntries }
    }
    const haltOsc = evaluateConvergenceHalt(r2OscRun)
    assert.ok(haltOsc)
    assert.equal(haltOsc.reason, 'oscillation')
    assert.deepEqual(haltOsc.files, ['src/app.ts'])
  }))

test('Item #120 Scenario 4: dismissed, accepted_risk, Lead-rejected, user-rejected, withdrawnWithEvidence, and mergedInto entries are never counted as open (with or without Lead); pre-fix frozen snapshots reconcile cleanly with zero revision conflict churn', () =>
  isolated((_dir, proj, reportsRoot) => {
    const bucket = path.join(reportsRoot, 'demo-repo-120d')
    const r2Dir = path.join(bucket, '20261225T120000Z-r2')
    fs.mkdirSync(r2Dir, { recursive: true })
    const codexRep = path.join(r2Dir, 'codex-review.md')
    fs.writeFileSync(codexRep, '<!-- reviewdock-summary {"round":2,"verdict":"BLOCKED","high":1,"medium":1,"low":0,"info":0} -->\n')

    const entries: LedgerFindingEntry[] = [
      // Closed entries — ALL MUST BE EXCLUDED:
      mkEntry({ issueId: 'RD-001', severity: 'high', title: 'Verified passed', disposition: 'fixed', verification: 'passed' }),
      mkEntry({ issueId: 'RD-002', severity: 'high', title: 'Dismissed', disposition: 'dismissed', verification: 'unverified' }),
      mkEntry({ issueId: 'RD-003', severity: 'medium', title: 'Accepted risk', disposition: 'accepted_risk', dispositionActor: 'user', verification: 'unverified' }),
      mkEntry({ issueId: 'RD-004', severity: 'high', title: 'User rejected', validity: 'rejected', validityActor: 'user', verification: 'unverified' }),
      mkEntry({ issueId: 'RD-005', severity: 'medium', title: 'Reviewer withdrawn with evidence', validity: 'rejected', validityActor: 'reviewer', withdrawnWithEvidence: true }),
      mkEntry({ issueId: 'RD-006', severity: 'high', title: 'Lead rejected', validity: 'rejected', validityActor: 'antigravity', leadDecision: 'rejected' }),
      mkEntry({ issueId: 'RD-007', severity: 'medium', title: 'Merged away via mergedInto', mergedInto: 'RD-008', leadDecision: 'merged' }),
      // Even without leadDecision === 'merged', mergedInto alone excludes the duplicate unless user overrode:
      mkEntry({ issueId: 'RD-010', severity: 'high', title: 'Merged via mergedInto only', mergedInto: 'RD-008' }),
      // Open entries — MUST BE COUNTED:
      mkEntry({
        issueId: 'RD-008',
        severity: 'high',
        title: 'Still open unverified High',
        firstSeenRound: 2,
        lastSeenRound: 2,
        observations: [{ slotId: 'codex', severity: 'high', file: 'src/app.ts', line: 1, title: 'Still open unverified High', round: 2 }],
        disposition: 'fixed',
        verification: 'unverified'
      }),
      mkEntry({
        issueId: 'RD-009',
        severity: 'medium',
        title: 'Still open failed Medium',
        firstSeenRound: 2,
        lastSeenRound: 2,
        observations: [{ slotId: 'codex', severity: 'medium', file: 'src/app.ts', line: 2, title: 'Still open failed Medium', round: 2 }],
        disposition: 'fixed',
        verification: 'failed'
      })
    ]

    for (const closedId of ['RD-001', 'RD-002', 'RD-003', 'RD-004', 'RD-005', 'RD-006', 'RD-007', 'RD-010']) {
      const e = entries.find(x => x.issueId === closedId)!
      assert.equal(isLedgerEntryClosed(e), true, `${closedId} must be closed`)
      assert.equal(isBlockingEntryResolved(e), true, `${closedId} must be resolved`)
    }
    for (const openId of ['RD-008', 'RD-009']) {
      const e = entries.find(x => x.issueId === openId)!
      assert.equal(isLedgerEntryClosed(e), false, `${openId} must remain open`)
      assert.equal(isBlockingEntryResolved(e), false, `${openId} must remain unresolved`)
    }

    // Check WITHOUT Lead Reviewer (non-Lead run!)
    const nonLeadLedger: CrFindingsLedger = {
      schemaVersion: 1,
      runId: '20261225T120000Z-r2',
      round: 2,
      updatedAt: '2026-12-25T12:00:00Z',
      entries
    }
    const nonLeadRun = mkRun({
      runId: '20261225T120000Z-r2',
      reportDir: r2Dir,
      workspacePath: proj,
      round: 2,
      maxRounds: 2,
      ledger: nonLeadLedger,
      launched: [
        {
          agent: 'codex',
          status: 'accepted',
          stage: 'reportReady',
          requested: {},
          effective: {},
          reportPath: codexRep,
          findings: { parsed: true, verdict: 'blocked', high: 1, medium: 1, low: 0, info: 0, blocking: 2, total: 2, round: 2 }
        }
      ]
    })
    const nonLeadGate = evaluateGate(nonLeadRun)
    assert.equal(nonLeadGate.verdict, 'BLOCKED')
    assert.equal(nonLeadGate.high, 1)
    assert.equal(nonLeadGate.medium, 1)
    assert.equal(nonLeadGate.blocking, 2)

    // Check WITH Lead Reviewer confirmed
    const leadLedger: CrFindingsLedger = { ...nonLeadLedger, leadReviewer: 'antigravity', leadConfirmationStatus: 'confirmed' }
    const leadGate = evaluateGate({ ...nonLeadRun, findingsLedger: leadLedger })
    assert.equal(leadGate.high, 1)
    assert.equal(leadGate.medium, 1)
    assert.equal(leadGate.blocking, 2)

    // Pre-fix frozen snapshot on disk with inflated gate (high: 6, medium: 4, blocking: 10) alongside round-3/previous-ledger.json
    // -> buildAvailableRoundsIndex & buildRoundSnapshot normalize read-only to 1H / 1M / 2 blocking without modifying disk!
    const snapDir = path.join(r2Dir, 'round-snapshots')
    const r3Dir = path.join(r2Dir, 'round-3')
    fs.mkdirSync(snapDir, { recursive: true })
    fs.mkdirSync(r3Dir, { recursive: true })
    writeFindingsLedger(r2Dir, { ...leadLedger, round: 3 })
    fs.writeFileSync(path.join(r3Dir, 'previous-ledger.json'), JSON.stringify(leadLedger, null, 2))
    const inflatedFrozenGate: CrRunGate = {
      ...leadGate,
      high: 6,
      medium: 4,
      blocking: 10,
      total: 10
    }
    const frozenPath = frozenRoundSnapshotPath(r2Dir, 2)
    fs.writeFileSync(
      frozenPath,
      JSON.stringify(
        {
          schemaVersion: 1,
          runId: nonLeadRun.runId,
          round: 2,
          maxRounds: 2,
          artifactRelDir: '',
          frozenAt: Date.now() - 5000,
          reviewMode: 'code',
          gate: inflatedFrozenGate,
          launched: nonLeadRun.launched
        },
        null,
        2
      )
    )
    const frozenRawBefore = fs.readFileSync(frozenPath, 'utf8')
    const r3CodexRep = path.join(r3Dir, 'codex-review.md')
    fs.writeFileSync(
      r3CodexRep,
      [
        '<!-- reviewdock-summary {"round":3,"verdict":"BLOCKED","high":1,"medium":1,"low":0,"info":0} -->',
        '```reviewdock-verification',
        '[{"issueId":"RD-008","result":"not_fixed"},{"issueId":"RD-009","result":"not_fixed"}]',
        '```'
      ].join('\n')
    )
    const r3Run: CrReviewLaunchResult = {
      ...nonLeadRun,
      round: 3,
      maxRounds: 3,
      manualContinueRound: 3,
      fixPlanConfirmation: {
        phase: 'approved',
        attempt: 1,
        maxAttempts: 2,
        confirmers: ['codex'],
        planPath: path.join(r3Dir, 'fix-plan.md'),
        startedAt: 1700000180000,
        completedAt: 1700000190000
      },
      fixHandoff: {
        mode: 'multiAgentCrossReview',
        owner: 'originalSession',
        fixerRole: 'origin',
        fixer: 'antigravity',
        reReviewers: ['codex'],
        phase: 'halted',
        reason: 'Reached maxRounds=3',
        startedAt: 1700000195000,
        completedAt: 1700000200000
      },
      launched: [
        {
          ...nonLeadRun.launched[0],
          reportPath: r3CodexRep,
          findings: { parsed: true, verdict: 'blocked', high: 1, medium: 1, low: 0, info: 0, blocking: 2, total: 2, round: 3 }
        }
      ],
      findingsLedger: {
        ...leadLedger,
        round: 3,
        entries: leadLedger.entries.map(e =>
          e.issueId === 'RD-008' || e.issueId === 'RD-009'
            ? {
                ...e,
                requiresVerification: true,
                verifications: [{ slotId: 'codex' as const, round: 3, result: 'not_fixed' as const, at: '2026-12-25T12:05:00Z' }]
              }
            : e
        )
      },
      gate: { ...leadGate, high: 6, medium: 4, blocking: 10, total: 10 }
    }
    // Persist a pre-fix run-meta.json (with inflated gate counts) and its .requests pointer to verify
    // single-pass reconcile normalization with ZERO revision conflict churn on subsequent polls.
    fs.writeFileSync(path.join(r2Dir, 'run-meta.json'), JSON.stringify(r3Run, null, 2))
    const reqDir = path.join(reportsRoot, '.requests')
    fs.mkdirSync(reqDir, { recursive: true, mode: 0o700 })
    const reqHash = createHash('sha256').update(r3Run.clientRequestId).digest('hex')
    fs.writeFileSync(
      path.join(reqDir, `${reqHash}.json`),
      JSON.stringify({ clientRequestId: r3Run.clientRequestId, projectKey: 'demo-repo-120d', runId: r3Run.runId })
    )
    clearRoundIndexCache()

    const idx = buildAvailableRoundsIndex(r3Run)
    assert.ok(idx && idx.length === 2)
    const r2Idx = idx.find(x => x.round === 2)!
    assert.equal(r2Idx.high, 1, 'Index normalizes pre-fix frozen R2 high count')
    assert.equal(r2Idx.medium, 1, 'Index normalizes pre-fix frozen R2 medium count')

    const snapRes = buildRoundSnapshot(r3Run, { runId: r3Run.runId, round: 2 })
    assert.equal(snapRes.ok, true)
    assert.equal(snapRes.snapshot?.gate.high, 1)
    assert.equal(snapRes.snapshot?.gate.medium, 1)
    assert.equal(snapRes.snapshot?.gate.blocking, 2)
    assert.equal(fs.readFileSync(frozenPath, 'utf8'), frozenRawBefore, 'Read-only snapshot normalization must NOT mutate frozen file on disk')

    // Reconcile idempotency: updating stale pre-fix gate settles on 1 save with ZERO revision churn on subsequent polls
    const rec1 = reconcileRunStatus(r3Run.clientRequestId)!
    assert.ok(rec1, 'reconcileRunStatus must load pre-fix run')
    assert.equal(rec1.gate?.high, 1)
    assert.equal(rec1.gate?.medium, 1)
    assert.equal(rec1.gate?.blocking, 2)
    const revAfterFirst = rec1.revision
    const rec2 = reconcileRunStatus(r3Run.clientRequestId)!
    assert.equal(rec2.revision, revAfterFirst, 'Subsequent reconcile polls must not bump revision or cause revision conflict churn')

    // Ensure buildOrReconcileFindingsLedger preserves disposition: 'dismissed' through round-trip normalization
    const roundTripped = buildOrReconcileFindingsLedger({
      runId: 'rt-dismissed',
      round: 1,
      existingLedger: nonLeadLedger,
      reports: [],
      nowIso: '2026-12-25T12:01:00Z'
    })
    assert.equal(roundTripped.entries.find(e => e.issueId === 'RD-002')?.disposition, 'dismissed')
  }))
