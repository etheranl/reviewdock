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
import type { CrCatalog, CrFindingsLedger, CrReviewLaunchResult } from './protocol'
import {
  attachAvailableRounds,
  buildAvailableRoundsIndex,
  buildRoundSnapshot,
  clearRoundIndexCache,
  continueFixAndReReview,
  continueNextRound,
  freezePriorRoundSnapshot,
  frozenReviewSummaryPath,
  frozenRoundSnapshotPath,
  readFrozenRoundSnapshot,
  readRunReportDocument,
  resolveRunRoundLineage,
  saveRun,
  writeCoordinatorState,
  writeFindingsLedger,
  writeRunSummaryArtifacts,
  type FocusedWorkspaceInfo
} from './review-runner'

function makeTestCatalog(): CrCatalog {
  return {
    devinVendors: [],
    agents: {
      codex: [{ id: 'gpt-5.4', label: 'GPT-5.4', efforts: ['medium', 'high'] }],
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
    devinSource: 'builtin',
    updatedAt: Date.now()
  }
}

function withIsolatedEnv<T>(fn: (tmpRoot: string, repoDir: string, reportsRoot: string) => Promise<T> | T): Promise<T> {
  const prevHome = process.env.HOME
  const prevReports = process.env.CR_MODEL_SWITCHER_REPORTS_DIR
  const prevConfig = process.env.CR_MODEL_SWITCHER_CONFIG_PATH
  const prevCache = process.env.CR_MODEL_SWITCHER_CACHE_HOME
  const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cr-pager-')))
  const repoDir = path.join(tmpRoot, 'demo-repo')
  const reportsRoot = path.join(tmpRoot, 'cr-reports')
  const cfgPath = path.join(tmpRoot, 'cr-models.json')
  fs.mkdirSync(repoDir, { recursive: true })
  fs.mkdirSync(reportsRoot, { recursive: true })
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'ignore' })
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true })
  fs.writeFileSync(path.join(repoDir, 'src', 'auth.ts'), 'export function check() { return true }\n')
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' })

  process.env.HOME = tmpRoot
  process.env.CR_MODEL_SWITCHER_REPORTS_DIR = reportsRoot
  process.env.CR_MODEL_SWITCHER_CONFIG_PATH = cfgPath
  process.env.CR_MODEL_SWITCHER_CACHE_HOME = path.join(tmpRoot, 'cache')
  clearRoundIndexCache()

  return Promise.resolve()
    .then(() => fn(tmpRoot, repoDir, reportsRoot))
    .finally(() => {
      clearRoundIndexCache()
      if (prevHome === undefined) delete process.env.HOME
      else process.env.HOME = prevHome
      if (prevReports === undefined) delete process.env.CR_MODEL_SWITCHER_REPORTS_DIR
      else process.env.CR_MODEL_SWITCHER_REPORTS_DIR = prevReports
      if (prevConfig === undefined) delete process.env.CR_MODEL_SWITCHER_CONFIG_PATH
      else process.env.CR_MODEL_SWITCHER_CONFIG_PATH = prevConfig
      if (prevCache === undefined) delete process.env.CR_MODEL_SWITCHER_CACHE_HOME
      else process.env.CR_MODEL_SWITCHER_CACHE_HOME = prevCache
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    })
}

function makeManagedRunBase(opts: {
  runId: string
  reportDir: string
  workspacePath: string
  round: number
  maxRounds: number
  previousRunId?: string
  clientRequestId?: string
}): CrReviewLaunchResult {
  fs.mkdirSync(opts.reportDir, { recursive: true, mode: 0o700 })
  return {
    runId: opts.runId,
    revision: 1,
    clientRequestId: opts.clientRequestId ?? randomUUID(),
    round: opts.round,
    startedAt: Date.now() - 60_000,
    completedAt: Date.now() - 10_000,
    project: 'demo-repo',
    workspacePath: opts.workspacePath,
    dispatchSettled: true,
    ownerPid: process.pid,
    workspaceId: 'ws-demo-1',
    hostId: 'local',
    kind: 'worktree',
    branch: 'main',
    reportDir: opts.reportDir,
    focus: 'Verify auth',
    reviewMode: 'code',
    reviewScope: 'auto',
    resolvedScopeSummary: 'uncommitted (1 path)',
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
    dispatchMode: 'orchestrated',
    coordinator: {
      strategy: 'focused-chat',
      reusedExisting: true,
      agent: 'antigravity',
      handle: 'orca_session_id:coord-1',
      launchSurface: 'chat',
      specPath: path.join(opts.reportDir, 'coordinator-spec.md')
    },
    leadReviewer: 'antigravity',
    ...(opts.previousRunId ? { previousRunId: opts.previousRunId } : {}),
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
        requested: { model: 'gpt-5.4', effort: 'high' },
        effective: { model: 'gpt-5.4', effort: 'high' },
        reportPath: path.join(opts.reportDir, 'codex-review.md'),
        startedAt: Date.now() - 55_000,
        completedAt: Date.now() - 20_000,
        findings: { parsed: true, verdict: 'blocked', high: 1, medium: 1, low: 0, info: 0, blocking: 2, total: 2, round: opts.round }
      },
      {
        agent: 'antigravity',
        status: 'accepted',
        stage: 'reportReady',
        requested: { model: 'gemini-3-pro', effort: 'high' },
        effective: { model: 'gemini-3-pro', effort: 'high' },
        reportPath: path.join(opts.reportDir, 'antigravity-review.md'),
        startedAt: Date.now() - 55_000,
        completedAt: Date.now() - 18_000,
        findings: { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0, round: opts.round }
      }
    ]
  }
}

test('single-round run omits availableRounds (zero payload overhead), while sibling + mixed cycles resolve strict 1..N lineage', () =>
  withIsolatedEnv((_tmpRoot, repoDir, reportsRoot) => {
    const bucketDir = path.join(reportsRoot, 'demo-repo-1111')
    const r1Id = '20261223T170000Z-r1'
    const r1Dir = path.join(bucketDir, r1Id)
    const r1 = makeManagedRunBase({ runId: r1Id, reportDir: r1Dir, workspacePath: repoDir, round: 1, maxRounds: 2 })
    fs.writeFileSync(path.join(r1Dir, 'codex-review.md'), '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":1,"low":0,"info":0} -->\n# Codex R1\n')
    fs.writeFileSync(path.join(r1Dir, 'antigravity-review.md'), '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\n# AG R1\n')
    r1.fixHandoff = {
      mode: 'multiAgentCrossReview',
      owner: 'originalSession',
      fixerRole: 'origin',
      fixer: 'antigravity',
      reReviewers: ['codex', 'antigravity'],
      phase: 'reReviewTriggered',
      startedAt: Date.now() - 15_000,
      completedAt: Date.now() - 12_000,
      reportPath: path.join(r1Dir, 'fix-summary-antigravity.md'),
      filesChanged: 2,
      testsPassed: true,
      queue: [{
        agent: 'antigravity',
        role: 'origin',
        ownedIssueIds: ['RD-001', 'RD-002'],
        phase: 'fixed',
        reportPath: path.join(r1Dir, 'fix-summary-antigravity.md'),
        patchPath: path.join(r1Dir, 'fix-origin.patch'),
        patchLines: 14,
        patchFiles: ['src/auth.ts'],
        filesChanged: 2,
        testsPassed: true,
        completedAt: Date.now() - 12_000
      }]
    }
    fs.writeFileSync(
      path.join(r1Dir, 'fix-summary-antigravity.md'),
      '<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":2,"testsPassed":true,"reason":"Fixed RD-001 and RD-002"} -->\n# R1 Fix\n- Fixed auth token expiry bug in `src/auth.ts:12`\n- Added regression test for empty session\n'
    )
    fs.writeFileSync(
      path.join(r1Dir, 'fix-origin.patch'),
      'diff --git a/src/auth.ts b/src/auth.ts\n--- a/src/auth.ts\n+++ b/src/auth.ts\n@@ -1 +1,2 @@\n export function check() { return true }\n+export const fixed = true\n'
    )
    const r1Ledger: CrFindingsLedger = {
      schemaVersion: 1,
      runId: r1Id,
      round: 1,
      updatedAt: new Date().toISOString(),
      leadReviewer: 'antigravity',
      leadConfirmationStatus: 'confirmed',
      leadConfirmationSummary: 'Confirmed RD-001 and RD-002.',
      entries: [
        {
          issueId: 'RD-001',
          severity: 'high',
          file: 'src/auth.ts',
          line: 12,
          title: 'Missing auth token expiry check',
          firstSeenRound: 1,
          lastSeenRound: 1,
          sources: ['codex'],
          observations: [{ slotId: 'codex', severity: 'high', file: 'src/auth.ts', line: 12, title: 'Missing auth token expiry check', round: 1 }],
          validity: 'confirmed',
          disposition: 'fixed',
          verification: 'unverified',
          leadDecision: 'confirmed',
          leadRank: 1,
          history: []
        },
        {
          issueId: 'RD-002',
          severity: 'medium',
          file: 'src/auth.ts',
          line: 24,
          title: 'Unhandled empty token payload',
          firstSeenRound: 1,
          lastSeenRound: 1,
          sources: ['codex', 'antigravity'],
          observations: [{ slotId: 'codex', severity: 'medium', file: 'src/auth.ts', line: 24, title: 'Unhandled empty token payload', round: 1 }],
          validity: 'confirmed',
          disposition: 'fixed',
          verification: 'unverified',
          leadDecision: 'confirmed',
          leadRank: 2,
          history: []
        }
      ]
    }
    writeFindingsLedger(r1Dir, r1Ledger)
    r1.findingsLedger = r1Ledger
    writeRunSummaryArtifacts(r1, 'en')
    saveRun(r1, 0)

    // Single-round check: availableRounds MUST be omitted (0 bytes overhead!)
    attachAvailableRounds(r1)
    assert.equal(r1.availableRounds, undefined, 'Single-round run must omit availableRounds')

    // Now create Round 2 sibling dir, then continue in-place to Round 3 inside round-3/ (MIXED A + B cycle!)
    const r2Id = '20261223T180000Z-r2'
    const r2Dir = path.join(bucketDir, r2Id)
    const r2 = makeManagedRunBase({
      runId: r2Id,
      reportDir: r2Dir,
      workspacePath: repoDir,
      round: 2,
      maxRounds: 2,
      previousRunId: r1Id
    })
    fs.writeFileSync(path.join(r2Dir, 'codex-review.md'), '<!-- reviewdock-summary {"round":2,"verdict":"BLOCKED","high":0,"medium":1,"low":0,"info":0} -->\n# Codex R2\n')
    fs.writeFileSync(path.join(r2Dir, 'antigravity-review.md'), '<!-- reviewdock-summary {"round":2,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\n# AG R2\n')
    fs.writeFileSync(path.join(r2Dir, 'lead-confirmation.md'), '# Lead R2\n```reviewdock-lead-confirmation\n{"round":2,"summary":"RD-001 verified fixed, RD-002 still open","items":[{"issueId":"RD-002","decision":"confirmed","severity":"medium"}]}\n```\n')
    const r2Ledger: CrFindingsLedger = {
      schemaVersion: 1,
      runId: r2Id,
      round: 2,
      previousRunId: r1Id,
      updatedAt: new Date().toISOString(),
      leadReviewer: 'antigravity',
      leadConfirmationStatus: 'confirmed',
      entries: [
        {
          ...r1Ledger.entries[0],
          verification: 'passed',
          verifications: [{ slotId: 'codex', round: 2, result: 'fixed', note: 'Verified fixed in auth.ts', at: new Date().toISOString() }]
        },
        {
          ...r1Ledger.entries[1],
          lastSeenRound: 2,
          verification: 'failed',
          verifications: [{ slotId: 'codex', round: 2, result: 'not_fixed', note: 'Edge case remains', at: new Date().toISOString() }]
        }
      ]
    }
    writeFindingsLedger(r2Dir, r2Ledger)
    r2.findingsLedger = r2Ledger
    r2.launched[0].findings = { parsed: true, verdict: 'blocked', high: 0, medium: 1, low: 0, info: 0, blocking: 1, total: 1, round: 2 }
    writeRunSummaryArtifacts(r2, 'en')
    saveRun(r2, 0)

    // Freeze Round 2 snapshot before in-place Round 3 overwrite
    freezePriorRoundSnapshot(r2, r2Dir, 2)
    assert.ok(fs.existsSync(frozenRoundSnapshotPath(r2Dir, 2)), 'Frozen round-2.json must be written')
    assert.ok(fs.existsSync(frozenReviewSummaryPath(r2Dir, 2)), 'Archived review-summary-r2.md must be written')
    assert.equal(readFrozenRoundSnapshot(r2Dir, 2)?.round, 2)

    // Create Round 3 in-place subdir inside r2Dir
    const r3Dir = path.join(r2Dir, 'round-3')
    fs.mkdirSync(r3Dir, { recursive: true, mode: 0o700 })
    fs.writeFileSync(path.join(r3Dir, 'previous-ledger.json'), JSON.stringify(r2Ledger, null, 2))
    fs.writeFileSync(
      path.join(r3Dir, 'owner-notes.md'),
      '# Owner Supplementary Notes — Round 3\n\nAuthoritative guidance, constraints, answers, or summary of manual edits provided by the owner before continuing this round:\n\nPlease fix RD-002 only and keep auth.ts minimal.\n'
    )
    fs.writeFileSync(
      path.join(r3Dir, 'fix-summary-antigravity.md'),
      '<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":1,"testsPassed":true,"reason":"Fixed RD-002 edge case"} -->\n# R3 Pre-review Fix\n- Handled empty token payload for RD-002 in `src/auth.ts:24`\n'
    )
    fs.writeFileSync(
      path.join(r3Dir, 'fix-origin.patch'),
      'diff --git a/src/auth.ts b/src/auth.ts\n--- a/src/auth.ts\n+++ b/src/auth.ts\n@@ -1,2 +1,3 @@\n export function check() { return true }\n export const fixed = true\n+export const r3 = true\n'
    )
    fs.writeFileSync(path.join(r3Dir, 'codex-review.md'), '<!-- reviewdock-summary {"round":3,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\n# Codex R3 PASS\n')
    fs.writeFileSync(path.join(r3Dir, 'antigravity-review.md'), '<!-- reviewdock-summary {"round":3,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\n# AG R3 PASS\n')

    r2.round = 3
    r2.maxRounds = 3
    r2.manualContinueRound = 3
    r2.manualExtensions = [{ at: Date.now(), fromRound: 2, fromMaxRounds: 2, toMaxRounds: 3, remainingHigh: 0, remainingMedium: 1, hasOwnerNotes: true, ownerNotesPath: 'round-3/owner-notes.md' }]
    r2.launched[0].reportPath = path.join(r3Dir, 'codex-review.md')
    r2.launched[0].findings = { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0, round: 3 }
    r2.launched[1].reportPath = path.join(r3Dir, 'antigravity-review.md')
    r2.fixHistory = [
      {
        round: 1,
        agent: 'antigravity',
        role: 'origin',
        ownedIssueIds: ['RD-001', 'RD-002'],
        runId: r1Id,
        reportDir: r1Dir,
        phase: 'fixed',
        reportPath: path.join(r1Dir, 'fix-summary-antigravity.md'),
        patchPath: path.join(r1Dir, 'fix-origin.patch'),
        filesChanged: 2,
        testsPassed: true
      }
    ]
    saveRun(r2, r2.revision)
    clearRoundIndexCache()

    // Resolve lineage across the mixed cycle: R1 (sibling) -> R2 (inplace-root) -> R3 (inplace-subdir)
    const lineage = resolveRunRoundLineage(r2)
    assert.deepEqual(
      lineage.map(n => ({ round: n.round, runId: n.runId, storageKind: n.storageKind })),
      [
        { round: 1, runId: r1Id, storageKind: 'sibling' },
        { round: 2, runId: r2Id, storageKind: 'inplace-root' },
        { round: 3, runId: r2Id, storageKind: 'inplace-subdir' }
      ]
    )

    const idx = buildAvailableRoundsIndex(r2)
    assert.ok(idx && idx.length === 3)
    assert.equal(idx[0].round, 1)
    assert.equal(idx[0].hasFix, true)
    assert.equal(idx[1].round, 2)
    assert.equal(idx[1].hasOwnerNotes, true)
    assert.equal(idx[2].round, 3)

    // Build Round 1 snapshot: verify findings, fixProcess (post-review), ownedIssueIds, patch, summary excerpt
    const snap1Res = buildRoundSnapshot(r2, { runId: r2.runId, round: 1 })
    assert.equal(snap1Res.ok, true)
    const snap1 = snap1Res.snapshot!
    assert.equal(snap1.round, 1)
    assert.equal(snap1.isHistorical, true)
    assert.equal(snap1.totalRounds, 3)
    assert.equal(snap1.findings.length, 2)
    assert.equal(snap1.newInRoundCount, 2)
    assert.equal(snap1.fixProcess?.timing, 'post-review')
    assert.equal(snap1.fixProcess?.steps.length, 1)
    assert.deepEqual(snap1.fixProcess?.steps[0].ownedIssueIds, ['RD-001', 'RD-002'])
    assert.equal(snap1.fixProcess?.steps[0].hasFixSummary, true)
    assert.equal(snap1.fixProcess?.steps[0].hasPatch, true)
    assert.ok((snap1.fixProcess?.steps[0].summaryExcerpt?.length ?? 0) >= 1)
    assert.equal(snap1.hasReviewSummaryDoc, true)
    assert.ok(Buffer.byteLength(JSON.stringify(snap1), 'utf8') < 64 * 1024)

    // Build Round 2 snapshot: verify outgoingOwnerNote (R2 -> R3), verifiedInRoundCount, and archived summary
    const snap2Res = buildRoundSnapshot(r2, { runId: r2.runId, round: 2 })
    assert.equal(snap2Res.ok, true)
    const snap2 = snap2Res.snapshot!
    assert.equal(snap2.round, 2)
    assert.equal(snap2.verifiedInRoundCount, 2)
    assert.equal(snap2.outgoingOwnerNote?.toRound, 3)
    assert.equal(snap2.outgoingOwnerNote?.hasOwnerNotes, true)
    assert.ok(snap2.outgoingOwnerNote?.excerpt.includes('RD-002'))
    assert.equal(snap2.hasReviewSummaryDoc, true)

    // Build Round 3 snapshot: verify pre-rereview timing & legacy RD-NNN extraction when ownedIssueIds absent on step
    const snap3Res = buildRoundSnapshot(r2, { runId: r2.runId, round: 3 })
    assert.equal(snap3Res.ok, true)
    assert.equal(snap3Res.snapshot?.fixProcess?.timing, 'pre-rereview')
    assert.ok(snap3Res.snapshot?.fixProcess?.steps[0].ownedIssueIds?.includes('RD-002'))

    // Read historical Round 1 patch, fix summary, agent report, and Round 2 archived summary + owner notes via readRunReportDocument
    const r1Patch = readRunReportDocument(r2, { kind: 'patch', agent: 'antigravity', targetRound: 1, targetRunId: r1Id })
    assert.equal(r1Patch.ok, true)
    assert.equal(r1Patch.fileName, 'fix-origin.patch')
    assert.ok(r1Patch.content?.includes('+export const fixed = true'))

    const r1Codex = readRunReportDocument(r2, { kind: 'agent', agent: 'codex', targetRound: 1 })
    assert.equal(r1Codex.ok, true)
    assert.ok(r1Codex.content?.includes('# Codex R1'))

    const r2Summary = readRunReportDocument(r2, { kind: 'summary', targetRound: 2 })
    assert.equal(r2Summary.ok, true)
    assert.equal(r2Summary.fileName, 'review-summary-r2.md')

    const r2Notes = readRunReportDocument(r2, { kind: 'notes', targetRound: 2 })
    assert.equal(r2Notes.ok, true)
    assert.ok(r2Notes.content?.includes('Please fix RD-002 only'))
  }))

test('legacy runs without round-snapshots/ reconstruct cleanly, security whitelist rejects traversal/foreign runs, and snapshot enforces < 64 KiB cap', () =>
  withIsolatedEnv((_tmpRoot, repoDir, reportsRoot) => {
    const bucketDir = path.join(reportsRoot, 'demo-repo-2222')
    const foreignDir = path.join(reportsRoot, 'other-repo-9999', '20261223T000000Z-foreign')
    fs.mkdirSync(foreignDir, { recursive: true })
    fs.writeFileSync(path.join(foreignDir, 'codex-review.md'), '# SECRET FOREIGN')

    const r1Id = '20261202T134420Z-r1'
    const r2Id = '20261202T144521Z-r2'
    const r1Dir = path.join(bucketDir, r1Id)
    const r2Dir = path.join(bucketDir, r2Id)
    fs.mkdirSync(r1Dir, { recursive: true })
    fs.mkdirSync(r2Dir, { recursive: true })

    // Legacy R1: NO findings-ledger.json, NO round-snapshots/, only raw codex-review.md + fix-summary + fix-codex.patch!
    fs.writeFileSync(
      path.join(r1Dir, 'codex-review.md'),
      '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n```reviewdock-findings\n[{"severity":"high","file":"src/auth.ts","line":7,"title":"Legacy SQL injection finding"}]\n```\n'
    )
    fs.writeFileSync(
      path.join(r1Dir, 'fix-summary-codex.md'),
      '<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":1,"testsPassed":true,"reason":"Parameterized query for RD-001"} -->\n# Legacy Fix\n- Fixed RD-001 parameterized query in `src/auth.ts:7`\n'
    )
    fs.writeFileSync(
      path.join(r1Dir, 'fix-codex.patch'),
      'diff --git a/src/auth.ts b/src/auth.ts\n--- a/src/auth.ts\n+++ b/src/auth.ts\n@@ -1 +1 @@\n-old\n+new\n'
    )

    // R2 managed run pointing to legacy R1 + oversized ledger to test 64 KiB cap
    const r2 = makeManagedRunBase({ runId: r2Id, reportDir: r2Dir, workspacePath: repoDir, round: 2, maxRounds: 2, previousRunId: r1Id })
    const hugeEntries = Array.from({ length: 220 }, (_, i) => ({
      issueId: `RD-${String(i + 1).padStart(3, '0')}`,
      severity: 'medium' as const,
      file: `src/module-${i}/handler.ts`,
      line: i + 10,
      title: `Oversized finding #${i + 1}: ${'x'.repeat(140)}`,
      firstSeenRound: 2,
      lastSeenRound: 2,
      sources: ['codex'],
      observations: [{ slotId: 'codex', severity: 'medium' as const, title: 'obs', round: 2 }],
      validity: 'confirmed' as const,
      validityReason: 'r'.repeat(200),
      disposition: 'none' as const,
      verification: 'unverified' as const,
      leadDecision: 'confirmed' as const,
      leadReason: 'l'.repeat(200),
      history: []
    }))
    const hugeLedger: CrFindingsLedger = {
      schemaVersion: 1,
      runId: r2Id,
      round: 2,
      previousRunId: r1Id,
      updatedAt: new Date().toISOString(),
      entries: hugeEntries
    }
    writeFindingsLedger(r2Dir, hugeLedger)
    r2.findingsLedger = hugeLedger
    saveRun(r2, 0)

    // Legacy R1 reconstruction without round-snapshots/ or findings-ledger.json
    const legacySnap = buildRoundSnapshot(r2, { runId: r1Id, round: 1 })
    assert.equal(legacySnap.ok, true)
    assert.equal(legacySnap.snapshot?.findings.length, 1)
    assert.equal(legacySnap.snapshot?.findings[0].title, 'Legacy SQL injection finding')
    assert.equal(legacySnap.snapshot?.fixProcess?.steps.length, 1)
    assert.equal(legacySnap.snapshot?.fixProcess?.steps[0].hasPatch, true)
    assert.deepEqual(legacySnap.snapshot?.fixProcess?.steps[0].ownedIssueIds, ['RD-001'])

    // Oversized Round 2 snapshot MUST be strictly under 64 KiB with findingsTruncated=true
    const bigSnap = buildRoundSnapshot(r2, { runId: r2Id, round: 2 })
    assert.equal(bigSnap.ok, true)
    const bytes = Buffer.byteLength(JSON.stringify(bigSnap.snapshot), 'utf8')
    assert.ok(bytes < 64 * 1024, `Snapshot must be < 64 KiB, got ${bytes}`)
    assert.equal(bigSnap.snapshot?.findingsTruncated, true)

    // Security whitelist rejections
    assert.equal(buildRoundSnapshot(r2, { runId: '../other-repo-9999', round: 1 }).ok, false)
    assert.equal(buildRoundSnapshot(r2, { runId: '20261223T000000Z-foreign', round: 1 }).ok, false)
    assert.equal(buildRoundSnapshot(r2, { runId: r2Id, round: 9 }).ok, false)
    assert.equal(buildRoundSnapshot(r2, { runId: r2Id, round: 0 }).ok, false)
    assert.equal(readRunReportDocument(r2, { kind: 'agent', agent: 'codex', targetRound: 9 }).ok, false)
    assert.equal(readRunReportDocument(r2, { kind: 'agent', agent: 'codex', targetRound: 1, targetRunId: '../other-repo-9999' }).ok, false)
  }))

test('continueFixAndReReview & continueNextRound preserve frozen round snapshots + ownedIssueIds in fixHistory, and worker RPC serves cr.getRoundSnapshot & cr.readReport(patch)', () =>
  withIsolatedEnv(async (_tmpRoot, repoDir, reportsRoot) => {
    const initCfg = readConfigFile(getConfigPath())
    const config = initCfg.config
    config.reviewers = ['codex', 'antigravity']
    config.leadReviewer = 'antigravity'
    config.reviewPolicy.maxRounds = 1
    config.reviewPolicy.autoFixAndReReview = true
    writeConfig(config, initCfg.etag, getConfigPath())

    const bucketDir = path.join(reportsRoot, 'demo-repo-3333')
    const runId = '20261224T010000Z-inplace'
    const runDir = path.join(bucketDir, runId)
    const run = makeManagedRunBase({ runId, reportDir: runDir, workspacePath: repoDir, round: 1, maxRounds: 1 })
    fs.writeFileSync(path.join(runDir, 'codex-review.md'), '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n# Codex R1\n')
    fs.writeFileSync(path.join(runDir, 'antigravity-review.md'), '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\n# AG R1\n')
    fs.writeFileSync(path.join(runDir, 'lead-confirmation.md'), '# Lead R1\n```reviewdock-lead-confirmation\n{"round":1,"summary":"Confirmed RD-001","items":[{"issueId":"RD-001","decision":"confirmed","severity":"high"}]}\n```\n')
    const r1Ledger: CrFindingsLedger = {
      schemaVersion: 1,
      runId,
      round: 1,
      updatedAt: new Date().toISOString(),
      leadReviewer: 'antigravity',
      leadConfirmationStatus: 'confirmed',
      entries: [{
        issueId: 'RD-001',
        severity: 'high',
        file: 'src/auth.ts',
        line: 1,
        title: 'Critical auth bypass',
        firstSeenRound: 1,
        lastSeenRound: 1,
        sources: ['codex'],
        observations: [{ slotId: 'codex', severity: 'high', file: 'src/auth.ts', line: 1, title: 'Critical auth bypass', round: 1 }],
        validity: 'confirmed',
        disposition: 'none',
        verification: 'unverified',
        leadDecision: 'confirmed',
        leadRank: 1,
        history: []
      }]
    }
    writeFindingsLedger(runDir, r1Ledger)
    run.findingsLedger = r1Ledger
    run.fixHandoff = {
      mode: 'multiAgentCrossReview',
      owner: 'originalSession',
      fixerRole: 'origin',
      fixer: 'antigravity',
      reReviewers: ['codex', 'antigravity'],
      phase: 'completed',
      startedAt: Date.now() - 20_000,
      completedAt: Date.now() - 10_000,
      reportPath: path.join(runDir, 'fix-summary-antigravity.md'),
      filesChanged: 1,
      testsPassed: true,
      queue: [{
        agent: 'antigravity',
        role: 'origin',
        ownedIssueIds: ['RD-001'],
        phase: 'fixed',
        reportPath: path.join(runDir, 'fix-summary-antigravity.md'),
        patchPath: path.join(runDir, 'fix-origin.patch'),
        filesChanged: 1,
        testsPassed: true,
        completedAt: Date.now() - 10_000
      }]
    }
    fs.writeFileSync(path.join(runDir, 'fix-summary-antigravity.md'), '<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":1,"testsPassed":true,"reason":"Patched RD-001"} -->\n# R1 Fix\n- Patched auth check\n')
    fs.writeFileSync(path.join(runDir, 'fix-origin.patch'), 'diff --git a/src/auth.ts b/src/auth.ts\n--- a/src/auth.ts\n+++ b/src/auth.ts\n@@ -1 +1 @@\n-return true\n+return false\n')
    writeRunSummaryArtifacts(run, 'en')
    saveRun(run, 0)

    // Register request index so getRunStatus/worker RPC can resolve it cleanly
    const reqDir = path.join(reportsRoot, '.requests')
    fs.mkdirSync(reqDir, { recursive: true, mode: 0o700 })
    const wsDir = path.join(reportsRoot, '.workspaces')
    fs.mkdirSync(wsDir, { recursive: true, mode: 0o700 })
    const reqKey = execFileSync('node', ['-e', `console.log(require('crypto').createHash('sha256').update(${JSON.stringify(run.clientRequestId)}).digest('hex') + '.json')`], { encoding: 'utf8' }).trim()
    fs.writeFileSync(path.join(reqDir, reqKey), JSON.stringify({ projectKey: 'demo-repo-3333', runId, clientRequestId: run.clientRequestId }))

    const mockExec = async (_bin: string, args: string[]) => {
      if (args[0] === 'terminal' && args[1] === 'list') return { stdout: JSON.stringify({ ok: true, result: { terminals: [], visualLayouts: [] } }), stderr: '' }
      if (args[0] === 'agent' && args[1] === 'list') {
        return { stdout: JSON.stringify({ ok: true, result: { agents: [{ orcaSessionId: 'coord-1', kind: 'chat', agent: 'antigravity', state: 'idle', title: 'Main' }] } }), stderr: '' }
      }
      if (args[0] === 'worktree' && args[1] === 'ps') {
        return { stdout: JSON.stringify({ ok: true, result: { worktrees: [{ worktreeId: run.workspaceId, hostId: 'local', path: repoDir, agents: [{ orcaSessionId: 'coord-1', taskTitle: 'Main', activity: { listed: true, childOf: null } }] }] } }), stderr: '' }
      }
      return {
        stdout: JSON.stringify({ ok: true, result: { status: 'accepted', receipt: { requestId: 'req-cont-1', orcaSessionId: 'coord-1', delivery: 'delivered' } } }),
        stderr: ''
      }
    }

    const continued = await continueFixAndReReview({
      run,
      config,
      catalog: makeTestCatalog(),
      ownerNote: 'Double-check edge case in auth.ts',
      uiLocale: 'en',
      execute: mockExec
    })

    assert.equal(continued.round, 2)
    assert.ok(fs.existsSync(frozenRoundSnapshotPath(runDir, 1)), 'continueFixAndReReview must freeze round-1.json')
    assert.ok(fs.existsSync(frozenReviewSummaryPath(runDir, 1)), 'continueFixAndReReview must backup review-summary-r1.md')
    assert.deepEqual(continued.fixHistory?.find(h => h.round === 1)?.ownedIssueIds, ['RD-001'])

    // Mount worker and exercise cr.getRoundSnapshot + cr.readReport(targetRound + patch)
    const host = mockHost({
      workspace: {
        id: 'ws-demo-1',
        name: 'demo-repo',
        project: 'demo-repo',
        path: repoDir,
        branch: 'main',
        hostId: 'local',
        kind: 'worktree'
      } as unknown as FocusedWorkspaceInfo
    })
    const worker = await mountWorker(main, { host })
    try {
      const snapRes = await worker.request('cr.getRoundSnapshot', {
        clientRequestId: continued.clientRequestId,
        runId: continued.runId,
        round: 1
      })
      assert.equal(snapRes.ok, true)
      assert.equal(snapRes.snapshot?.round, 1)
      assert.equal(snapRes.snapshot?.isHistorical, true)
      assert.equal(snapRes.snapshot?.findings[0]?.issueId, 'RD-001')
      assert.deepEqual(snapRes.snapshot?.fixProcess?.steps[0]?.ownedIssueIds, ['RD-001'])
      assert.equal(snapRes.snapshot?.outgoingOwnerNote?.toRound, 2)
      assert.ok(snapRes.snapshot?.outgoingOwnerNote?.excerpt.includes('Double-check edge case'))

      const patchRes = await worker.request('cr.readReport', {
        clientRequestId: continued.clientRequestId,
        kind: 'patch',
        agent: 'antigravity',
        targetRound: 1
      })
      assert.equal(patchRes.ok, true)
      assert.equal(patchRes.fileName, 'fix-origin.patch')
      assert.ok(patchRes.content?.includes('+return false'))

      // Also verify continueNextRound freezes Round 2 cleanly once Round 2 settles
      const r2Dir = path.join(runDir, 'round-2')
      const r2VerBlock = '\n```reviewdock-verification\n[{"issueId":"RD-001","result":"fixed","note":"Verified fixed"}]\n```\n'
      fs.writeFileSync(path.join(r2Dir, 'codex-review.md'), '<!-- reviewdock-summary {"round":2,"verdict":"PASS_WITH_NOTES","high":0,"medium":0,"low":1,"info":0} -->\n# Codex R2\n' + r2VerBlock)
      fs.writeFileSync(path.join(r2Dir, 'antigravity-review.md'), '<!-- reviewdock-summary {"round":2,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\n# AG R2\n' + r2VerBlock)
      fs.writeFileSync(
        path.join(r2Dir, 'lead-confirmation.md'),
        '# Lead R2\n```reviewdock-lead-confirmation\n{"round":2,"summary":"All blocking findings resolved","items":[{"issueId":"RD-001","decision":"confirmed","severity":"low"}]}\n```\n'
      )
      continued.autoFixAndReReview = false
      continued.allowDirectFixAndReReview = false
      continued.fixPlan = { executor: 'none', reason: 'policy-off', autoFixRequested: false, fixWithReviewerRequested: false, hasIndependentReReview: false }
      delete continued.fixHandoff
      continued.leadConfirmation = {
        slotId: 'antigravity',
        agent: 'antigravity',
        phase: 'confirmed',
        reportPath: path.join(r2Dir, 'lead-confirmation.md'),
        confirmedCount: 1,
        completedAt: Date.now()
      }
      continued.launched[0].status = 'accepted'
      continued.launched[0].stage = 'reportReady'
      continued.launched[0].findings = { parsed: true, verdict: 'passWithNotes', high: 0, medium: 0, low: 1, info: 0, blocking: 0, total: 1, round: 2 }
      continued.launched[1].status = 'accepted'
      continued.launched[1].stage = 'reportReady'
      continued.launched[1].findings = { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0, round: 2 }
      writeCoordinatorState(runDir, {
        schemaVersion: 1,
        runId,
        round: 2,
        maxRounds: 2,
        projectDir: repoDir,
        reviewMode: 'code',
        phase: 'completed',
        expectedReviewers: ['codex', 'antigravity'],
        updatedAt: Date.now()
      })
      saveRun(continued, continued.revision)

      const roNext = await continueNextRound({
        run: continued,
        config,
        catalog: makeTestCatalog(),
        ownerNote: 'Read-only verification pass',
        uiLocale: 'en',
        execute: mockExec
      })
      assert.equal(roNext.round, 3)
      assert.ok(fs.existsSync(frozenRoundSnapshotPath(runDir, 2)), 'continueNextRound must freeze round-2.json')
    } finally {
      await worker.deactivate()
    }
  }))
