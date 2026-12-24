import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { assert, test } from 'orca/testing'
import { discoverCatalog } from './catalog'
import { clearGitCommonDirCache, createDefaultConfig } from './config'
import { extractStructuredFindings } from './findings'
import type { CrReviewLaunchResult, SupportedUiLocale } from './protocol'
import { reviewDocStrings } from './review-i18n'
import {
  applyUserFindingDecision,
  buildCoordinatorSpecMarkdown,
  buildOrReconcileFindingsLedger,
  buildReviewSpecMarkdown,
  buildRunSummaryMarkdown,
  computeLedgerVerificationProgress,
  computeReviewerContributions,
  evaluateConvergenceHalt,
  evaluateGate,
  FINDINGS_LEDGER_FILENAME,
  isBlockingEntryResolved,
  latestWorkspaceRun,
  parseFixSummaryMarkdown,
  parseReviewReportSummary,
  parseReviewVerificationBlock,
  PREPARE_TRIAGE_SCRIPT_FILENAME,
  readFindingsLedger,
  reconcileExternalRunState,
  reconcileRunStatus,
  runMultiAgentReview,
  setRunFindingDecision,
  writeCoordinatorState,
  writeFindingsLedger,
  writePrepareTriageScript,
  writeRunSummaryArtifacts,
  type FocusedWorkspaceInfo
} from './review-runner'

async function isolated(job: (dir: string) => Promise<void>): Promise<void> {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(process.cwd(), '.cr-v160-ledger-')))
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

export function initGitRepoForLedger(dir: string): string {
  const proj = path.join(dir, 'repo')
  fs.mkdirSync(proj, { recursive: true })
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', proj, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    }).trim()
  git('init', '-b', 'main')
  fs.writeFileSync(path.join(proj, 'index.ts'), 'export const x = 1\n')
  git('add', '.')
  git('commit', '-m', 'init')
  return fs.realpathSync(proj)
}

test('O11-1: merges duplicate observations across two reviewers into 1 ledger entry, preserves evidence, and flags missingEvidence without altering severity', async () => isolated(async (dir) => {
  const reportDir = path.join(dir, 'reports', 'demo', '20260101T000000Z-r1')
  fs.mkdirSync(reportDir, { recursive: true })

  const codexMd = [
    '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":1,"low":0,"info":0} -->',
    '```reviewdock-findings',
    JSON.stringify([
      {
        severity: 'high',
        file: 'src/auth.ts',
        line: 42,
        title: 'Token signature is not verified before trusting user claims',
        detail: 'decode() parses payload without verifying HMAC',
        evidence: 'POST /api/profile with forged payload {"sub":"admin"} bypasses middleware at src/auth.ts:42'
      },
      {
        severity: 'medium',
        file: 'src/cache.ts',
        line: 18,
        title: 'Unbounded cache map grows without eviction'
      }
    ]),
    '```'
  ].join('\n')

  const agyMd = [
    '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":1,"info":0} -->',
    '```reviewdock-findings',
    JSON.stringify([
      {
        severity: 'high',
        file: 'src/auth.ts',
        line: 44,
        title: 'Token signature not verified before trusting claims',
        detail: 'Missing signature check lets forged JWT through'
      },
      {
        severity: 'low',
        file: 'src/util.ts',
        line: 9,
        title: 'Rename helper variable for clarity'
      }
    ]),
    '```'
  ].join('\n')

  const codexFindings = extractStructuredFindings(codexMd, 'codex')
  const agyFindings = extractStructuredFindings(agyMd, 'antigravity')
  assert.equal(codexFindings[0].evidence?.includes('forged payload'), true)
  assert.equal(codexFindings[1].evidence, undefined)

  const ledger = buildOrReconcileFindingsLedger({
    runId: '20260101T000000Z-r1',
    round: 1,
    reports: [
      { slotId: 'codex', parsed: true, findings: codexFindings },
      { slotId: 'antigravity', parsed: true, findings: agyFindings }
    ],
    nowIso: '2026-01-01T00:00:00.000Z'
  })

  assert.equal(ledger.schemaVersion, 1)
  assert.equal(ledger.entries.length, 3)

  // RD-001: High finding merged from both reviewers with 2 raw observations & preserved evidence
  const e1 = ledger.entries[0]
  assert.equal(e1.issueId, 'RD-001')
  assert.equal(e1.severity, 'high')
  assert.deepEqual(e1.sources, ['codex', 'antigravity'])
  assert.equal(e1.observations.length, 2)
  assert.ok(e1.evidence?.includes('forged payload'))
  assert.equal(e1.missingEvidence, undefined)
  assert.equal(e1.validity, 'pending')
  assert.equal(e1.disposition, 'none')
  assert.equal(e1.verification, 'unverified')

  // RD-002: Medium finding without evidence -> missingEvidence: true, severity stays 'medium'
  const e2 = ledger.entries[1]
  assert.equal(e2.issueId, 'RD-002')
  assert.equal(e2.severity, 'medium')
  assert.equal(e2.missingEvidence, true)
  assert.deepEqual(e2.sources, ['codex'])

  // RD-003: Low finding without evidence -> NOT flagged missingEvidence
  const e3 = ledger.entries[2]
  assert.equal(e3.issueId, 'RD-003')
  assert.equal(e3.severity, 'low')
  assert.equal(e3.missingEvidence, undefined)

  // Atomic disk persistence round-trip
  writeFindingsLedger(reportDir, ledger)
  assert.ok(fs.existsSync(path.join(reportDir, FINDINGS_LEDGER_FILENAME)))
  const reloaded = readFindingsLedger(reportDir)!
  assert.deepEqual(reloaded, ledger)
}))

test('O11-2: reviewdock-verification parsing is isolated from findings.parsed and supports multi-reviewer aggregation & O12 dispute rules', async () => {
  // 1. Malformed verification JSON never invalidates findings.parsed
  const malformedReport = [
    '<!-- reviewdock-summary {"round":2,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->',
    '```reviewdock-verification',
    '{ invalid json here',
    '```'
  ].join('\n')
  const parsedSummary = parseReviewReportSummary(malformedReport)
  assert.equal(parsedSummary.parsed, true)
  const parsedVer = parseReviewVerificationBlock(malformedReport)
  assert.equal(parsedVer.present, true)
  assert.equal(parsedVer.parsed, false)
  assert.deepEqual(parsedVer.items, [])

  // 2. Fix-summary per-item dispositions (both inline JSON and fenced reviewdock-dispositions block)
  const fixMd = [
    '<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":1,"changedFiles":["src/a.ts"],"testsPassed":true} -->',
    '```reviewdock-dispositions',
    JSON.stringify([
      { issueId: 'RD-001', action: 'accepted', reason: 'Added guard' },
      { issueId: 'RD-002', action: 'rejected', reason: 'Guarded by upstream validator', counterEvidence: 'src/middleware.ts:15 rejects empty payload before handler' }
    ]),
    '```'
  ].join('\n')
  const parsedFix = parseFixSummaryMarkdown(fixMd)
  assert.equal(parsedFix.status, 'fixed')
  assert.equal(parsedFix.dispositions?.length, 2)
  assert.equal(parsedFix.dispositions?.[1].counterEvidence?.includes('src/middleware.ts:15'), true)

  // 3. Round 1 -> fix-summary with 1 accepted + 1 rejected + 1 omitted blocker -> Round 2 verification aggregation
  const r1Ledger = buildOrReconcileFindingsLedger({
    runId: 'run-r1',
    round: 1,
    reports: [
      {
        slotId: 'codex',
        parsed: true,
        findings: [
          { id: 'f1', severity: 'high', file: 'src/a.ts', line: 10, title: 'Crash on null input', evidence: 'null input crashes', sources: ['codex'], status: 'open' },
          { id: 'f2', severity: 'medium', file: 'src/b.ts', line: 20, title: 'Unvalidated payload length', evidence: 'large body OOM', sources: ['codex'], status: 'open' },
          { id: 'f3', severity: 'medium', file: 'src/c.ts', line: 30, title: 'Race on concurrent save', evidence: 'two writers collide', sources: ['antigravity'], status: 'open' }
        ]
      }
    ],
    fixes: [
      {
        actor: 'origin',
        status: 'fixed',
        dispositions: parsedFix.dispositions!
      }
    ],
    nowIso: '2026-01-01T00:01:00.000Z'
  })

  // Unmentioned blocker RD-003 stays validity: 'pending' and never disappears
  assert.equal(r1Ledger.entries.find(e => e.issueId === 'RD-001')?.validity, 'confirmed')
  assert.equal(r1Ledger.entries.find(e => e.issueId === 'RD-001')?.disposition, 'fixed')
  assert.equal(r1Ledger.entries.find(e => e.issueId === 'RD-002')?.validity, 'rejected')
  assert.equal(r1Ledger.entries.find(e => e.issueId === 'RD-002')?.validityActor, 'origin')
  assert.equal(r1Ledger.entries.find(e => e.issueId === 'RD-003')?.validity, 'pending')

  // Case A: R2 multi-reviewer aggregation:
  // - RD-001: both vote fixed -> verification = 'passed'
  // - RD-002: codex votes withdrawn WITHOUT evidence, antigravity votes withdrawn WITH evidence -> conservatively 'disputed'!
  // - RD-003: codex votes fixed, antigravity votes not_fixed -> verification = 'failed'!
  // - New R2 regression in reviewdock-findings -> appended as RD-004 (no collision!)
  const r2CaseA = buildOrReconcileFindingsLedger({
    runId: 'run-r2',
    round: 2,
    previousRunId: 'run-r1',
    previousLedger: r1Ledger,
    reports: [
      {
        slotId: 'codex',
        parsed: true,
        findings: [
          { id: 'new1', severity: 'medium', file: 'src/a.ts', line: 14, title: 'Guard swallows valid empty string', evidence: 'empty string returns early', sources: ['codex'], status: 'open' }
        ],
        verification: parseReviewVerificationBlock(
          '```reviewdock-verification\n' +
          JSON.stringify([
            { issueId: 'RD-001', result: 'fixed', note: 'Verified' },
            { issueId: 'RD-002', result: 'withdrawn', note: 'Looks fine' }, // missing evidence!
            { issueId: 'RD-003', result: 'fixed', note: 'Locked' }
          ]) +
          '\n```'
        )
      },
      {
        slotId: 'antigravity',
        parsed: true,
        findings: [],
        verification: parseReviewVerificationBlock(
          '```reviewdock-verification\n' +
          JSON.stringify([
            { issueId: 'RD-001', result: 'fixed', note: 'Confirmed' },
            { issueId: 'RD-002', result: 'withdrawn', note: 'Checked middleware', evidence: 'Verified src/middleware.ts:15 rejects body > 1MB' },
            { issueId: 'RD-003', result: 'not_fixed', note: 'Second writer still bypasses lock' }
          ]) +
          '\n```'
        )
      }
    ],
    nowIso: '2026-01-01T00:05:00.000Z'
  })

  assert.equal(r2CaseA.missingVerificationSlots, undefined)
  assert.equal(r2CaseA.entries.length, 4)
  assert.equal(r2CaseA.entries.find(e => e.issueId === 'RD-001')?.verification, 'passed')
  assert.equal(isBlockingEntryResolved(r2CaseA.entries.find(e => e.issueId === 'RD-001')!), true)

  // Withdrawn without evidence -> conservatively disputed (NOT resolved!)
  const rd2A = r2CaseA.entries.find(e => e.issueId === 'RD-002')!
  assert.equal(rd2A.validity, 'disputed')
  assert.equal(rd2A.withdrawnWithEvidence, undefined)
  assert.equal(isBlockingEntryResolved(rd2A), false)

  // One not_fixed vote -> verification = 'failed'
  const rd3A = r2CaseA.entries.find(e => e.issueId === 'RD-003')!
  assert.equal(rd3A.verification, 'failed')
  assert.equal(isBlockingEntryResolved(rd3A), false)

  // New R2 regression gets fresh sequential RD-004
  const rd4A = r2CaseA.entries.find(e => e.issueId === 'RD-004')!
  assert.equal(rd4A.firstSeenRound, 2)
  assert.equal(rd4A.requiresVerification, undefined)
  assert.equal(isBlockingEntryResolved(rd4A), false)

  // Progress counts 1 / 3 verified
  assert.deepEqual(computeLedgerVerificationProgress(r2CaseA), { verified: 1, total: 3 })

  // Case B: Both R2 reviewers withdraw RD-002 WITH verified evidence -> resolved!
  const r2CaseB = buildOrReconcileFindingsLedger({
    runId: 'run-r2b',
    round: 2,
    previousRunId: 'run-r1',
    previousLedger: r1Ledger,
    reports: [
      {
        slotId: 'codex',
        parsed: true,
        findings: [],
        verification: parseReviewVerificationBlock(
          '```reviewdock-verification\n' +
          JSON.stringify([
            { issueId: 'RD-001', result: 'fixed' },
            { issueId: 'RD-002', result: 'withdrawn', evidence: 'Verified src/middleware.ts:15 guard' },
            { issueId: 'RD-003', result: 'fixed' }
          ]) +
          '\n```'
        )
      },
      {
        slotId: 'antigravity',
        parsed: true,
        findings: [],
        verification: parseReviewVerificationBlock(
          '```reviewdock-verification\n' +
          JSON.stringify([
            { issueId: 'RD-001', result: 'fixed' },
            { issueId: 'RD-002', result: 'withdrawn', evidence: 'Confirmed middleware size cap in tests' },
            { issueId: 'RD-003', result: 'fixed' }
          ]) +
          '\n```'
        )
      }
    ],
    nowIso: '2026-01-01T00:06:00.000Z'
  })
  const rd2B = r2CaseB.entries.find(e => e.issueId === 'RD-002')!
  assert.equal(rd2B.validity, 'rejected')
  assert.equal(rd2B.validityActor, 'reviewer')
  assert.equal(rd2B.withdrawnWithEvidence, true)
  assert.equal(isBlockingEntryResolved(rd2B), true)
  assert.deepEqual(computeLedgerVerificationProgress(r2CaseB), { verified: 3, total: 3 })

  // Case C: Reviewer omits RD-003 -> stays unverified & flags missingVerificationSlots + missingVerificationIssueIds
  const r2CaseC = buildOrReconcileFindingsLedger({
    runId: 'run-r2c',
    round: 2,
    previousRunId: 'run-r1',
    previousLedger: r1Ledger,
    reports: [
      {
        slotId: 'codex',
        parsed: true,
        findings: [],
        verification: parseReviewVerificationBlock(
          '```reviewdock-verification\n' +
          JSON.stringify([
            { issueId: 'RD-001', result: 'fixed' },
            { issueId: 'RD-002', result: 'withdrawn', evidence: 'Verified guard' }
          ]) +
          '\n```'
        )
      }
    ],
    nowIso: '2026-01-01T00:07:00.000Z'
  })
  assert.deepEqual(r2CaseC.missingVerificationSlots, ['codex'])
  assert.deepEqual(r2CaseC.missingVerificationIssueIds, ['RD-003'])
  assert.equal(r2CaseC.entries.find(e => e.issueId === 'RD-003')?.verification, 'unverified')

  // Case D: Orthogonal user triage decisions & A3 confirmed-unique stats (accepted_risk & deferred count as valid, not false positives)
  let triaged = applyUserFindingDecision(r1Ledger, {
    issueId: 'RD-003',
    action: 'accepted_risk',
    reason: 'Single-writer in current deployment',
    nowIso: '2026-01-01T00:08:00.000Z'
  })
  const rd3Triaged = triaged.entries.find(e => e.issueId === 'RD-003')!
  assert.equal(rd3Triaged.validity, 'confirmed', 'accepted_risk must keep validity=confirmed, never rejected')
  assert.equal(rd3Triaged.disposition, 'accepted_risk')
  assert.equal(rd3Triaged.dispositionActor, 'user')
  assert.equal(isBlockingEntryResolved(rd3Triaged), true)

  const stats = computeReviewerContributions(triaged, ['codex', 'antigravity'])
  assert.deepEqual(stats, [
    { slotId: 'codex', reported: 2, uniqueConfirmed: 1 }, // RD-001 confirmed, RD-002 rejected by origin
    { slotId: 'antigravity', reported: 1, uniqueConfirmed: 1 } // RD-003 accepted_risk counts as confirmed valid
  ])

  // User decision is strictly preserved across subsequent reconcile merges
  const reMerged = buildOrReconcileFindingsLedger({
    runId: 'run-r1',
    round: 1,
    existingLedger: triaged,
    reports: [
      {
        slotId: 'codex',
        parsed: true,
        findings: [
          { id: 'f1', severity: 'high', file: 'src/a.ts', line: 10, title: 'Crash on null input', evidence: 'null input crashes', sources: ['codex'], status: 'open' }
        ]
      }
    ],
    fixes: [
      {
        actor: 'origin',
        status: 'skipped',
        dispositions: [{ issueId: 'RD-003', action: 'rejected', reason: 'Origin tries to override user' }]
      }
    ],
    nowIso: '2026-01-01T00:09:00.000Z'
  })
  const rd3AfterMerge = reMerged.entries.find(e => e.issueId === 'RD-003')!
  assert.equal(rd3AfterMerge.disposition, 'accepted_risk')
  assert.equal(rd3AfterMerge.dispositionActor, 'user')
  assert.equal(rd3AfterMerge.validity, 'confirmed')
})

test('O11-3 + O12: prepare-triage.mjs matches reconcile.ts deterministically, preserves user decisions, and R2 specs carry both fixed & rejected items', async () => isolated(async (dir) => {
  const proj = initGitRepoForLedger(dir)
  const ws: FocusedWorkspaceInfo = {
    workspaceId: 'wt-ledger-triage',
    path: proj,
    displayName: path.basename(proj),
    project: path.basename(proj),
    branch: 'main',
    kind: 'worktree',
    hostId: 'local'
  }
  const catalog = discoverCatalog(true)
  const cfg = createDefaultConfig()
  cfg.reviewers = ['codex', 'antigravity']
  cfg.reviewPolicy.autoFixAndReReview = true
  cfg.reviewPolicy.fixWithReviewer = false
  cfg.reviewPolicy.maxRounds = 3

  const execChat = async (_bin: string, args: string[]) => {
    const cmd = args.slice(0, 2).join(' ')
    if (cmd === 'terminal list') return { stdout: JSON.stringify({ ok: true, result: { terminals: [], visualLayouts: [] } }), stderr: '' }
    if (cmd === 'agent list') return { stdout: JSON.stringify({ ok: true, result: { agents: [{ kind: 'chat', agent: 'claude', state: 'idle', orcaSessionId: 'chat-triage-1', title: 'Main' }] } }), stderr: '' }
    if (cmd === 'worktree ps') return { stdout: JSON.stringify({ ok: true, result: { worktrees: [{ worktreeId: ws.workspaceId, path: proj, hostId: 'local', agents: [{ orcaSessionId: 'chat-triage-1', activity: { listed: true } }] }] } }), stderr: '' }
    if (cmd === 'agent send') return { stdout: JSON.stringify({ ok: true, result: { status: 'accepted', receipt: { requestId: 'req-triage', orcaSessionId: 'chat-triage-1', delivery: 'immediate' } } }), stderr: '' }
    return { stdout: JSON.stringify({ ok: true }), stderr: '' }
  }

  const run = await new Promise<CrReviewLaunchResult>((resolve) => {
    runMultiAgentReview({
      workspace: ws,
      config: cfg,
      catalog,
      clientRequestId: `triage-${randomUUID()}`,
      resetRound: true,
      onSettled: resolve,
      execute: execChat
    })
  })

  // prepare-triage.mjs is written into reportDir at launch
  const scriptPath = path.join(run.reportDir, PREPARE_TRIAGE_SCRIPT_FILENAME)
  assert.ok(fs.existsSync(scriptPath), 'prepare-triage.mjs must be created in reportDir')

  // Coordinator spec references prepare-triage.mjs on both POSIX and Windows
  const coordSpecPosix = fs.readFileSync(run.coordinator!.specPath, 'utf8')
  assert.ok(coordSpecPosix.includes(PREPARE_TRIAGE_SCRIPT_FILENAME))
  assert.ok(coordSpecPosix.includes('reviewdock-dispositions'))
  assert.ok(coordSpecPosix.includes('reviewdock-verification'))
  const coordSpecWin = buildCoordinatorSpecMarkdown(run, cfg, catalog, 'en', { reusedExisting: true, agent: 'claude', platform: 'win32' })
  assert.ok(coordSpecWin.includes(`node '${scriptPath.replace(/'/g, "''")}'`))

  // Write R1 reports with 2 blocking findings (1 High, 1 Medium)
  fs.writeFileSync(
    run.launched[0].reportPath,
    [
      '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":1,"low":0,"info":0} -->',
      '```reviewdock-findings',
      JSON.stringify([
        { severity: 'high', file: 'index.ts', line: 1, title: 'Null deref on empty config', evidence: 'load(null) throws' },
        { severity: 'medium', file: 'index.ts', line: 1, title: 'Missing timeout on retry loop' }
      ]),
      '```'
    ].join('\n')
  )
  fs.writeFileSync(
    run.launched[1].reportPath,
    [
      '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->',
      '```reviewdock-findings',
      JSON.stringify([
        { severity: 'high', file: 'index.ts', line: 1, title: 'Null deref on empty config' }
      ]),
      '```'
    ].join('\n')
  )

  // Synchronously run prepare-triage.mjs BEFORE reconcileRunStatus -> immediate deterministic ledger
  const stdout = execFileSync(process.execPath, [scriptPath], { encoding: 'utf8', windowsHide: true })
  const triageOut = JSON.parse(stdout)
  assert.equal(triageOut.ok, true)
  assert.equal(triageOut.blockingCount, 2)
  assert.deepEqual(triageOut.issues.map((i: { issueId: string }) => i.issueId), ['RD-001', 'RD-002'])
  assert.equal(triageOut.issues[0].sources.length, 2)
  assert.equal(triageOut.issues[1].missingEvidence, true)

  // Simulate user clicking "Accept risk" on RD-002 before reconcile runs
  const diskLedger = readFindingsLedger(run.reportDir)!
  const userUpdated = applyUserFindingDecision(diskLedger, {
    issueId: 'RD-002',
    action: 'accepted_risk',
    reason: 'Local-only retry bounded by caller'
  })
  writeFindingsLedger(run.reportDir, userUpdated)

  // Now reconcileRunStatus runs -> must produce identical RD-001/RD-002 IDs AND preserve user's RD-002 decision!
  const reconciled = reconcileRunStatus(run.clientRequestId)!
  assert.deepEqual(reconciled.findingsLedger?.entries.map(e => e.issueId), ['RD-001', 'RD-002'])
  assert.equal(reconciled.findingsLedger?.entries[1].disposition, 'accepted_risk')
  assert.equal(reconciled.findingsLedger?.entries[1].dispositionActor, 'user')

  // Re-running prepare-triage.mjs again ALSO preserves user's RD-002 decision!
  execFileSync(process.execPath, [scriptPath], { encoding: 'utf8', windowsHide: true })
  const afterSecondScript = readFindingsLedger(run.reportDir)!
  assert.equal(afterSecondScript.entries[1].disposition, 'accepted_risk')
  assert.equal(afterSecondScript.entries[1].dispositionActor, 'user')

  // O12 partial rejection in R1 -> R2 spec lists both fixed RD-001 and author-rejected RD-002 with counterEvidence
  const partialLedger = buildOrReconcileFindingsLedger({
    runId: run.runId,
    round: 1,
    reports: [
      {
        slotId: 'codex',
        parsed: true,
        findings: [
          { id: 'a', severity: 'high', file: 'index.ts', line: 1, title: 'Null deref on empty config', evidence: 'throws', sources: ['codex'], status: 'open' },
          { id: 'b', severity: 'medium', file: 'index.ts', line: 1, title: 'Missing timeout on retry loop', evidence: 'loops', sources: ['codex'], status: 'open' }
        ]
      }
    ],
    fixes: [
      {
        actor: 'origin',
        status: 'fixed',
        dispositions: [
          { issueId: 'RD-001', action: 'accepted', reason: 'Added guard' },
          { issueId: 'RD-002', action: 'rejected', reason: 'Bounded by AbortSignal upstream', counterEvidence: 'caller.ts:12 passes 5s timeout signal' }
        ]
      }
    ]
  })
  const r2Spec = buildReviewSpecMarkdown(
    'codex',
    { ...reconciled, round: 2, previousRunId: run.runId },
    'Working tree fixes',
    path.join(run.reportDir, 'codex-review.md'),
    'en',
    {
      fixedBy: 'claude',
      previousRunId: run.runId,
      previousReports: [run.launched[0].reportPath],
      fixReportPath: path.join(run.reportDir, 'fix-summary-claude.md'),
      originReviewers: ['codex', 'antigravity'],
      nextRound: 2
    },
    { previousLedger: partialLedger }
  )
  assert.ok(r2Spec.includes('Items To Verify Fix'))
  assert.ok(r2Spec.includes('**RD-001**'))
  assert.ok(r2Spec.includes('Author-Rejected / Disputed Items To Adjudicate'))
  assert.ok(r2Spec.includes('**RD-002**'))
  assert.ok(r2Spec.includes('caller.ts:12 passes 5s timeout signal'))
  assert.ok(r2Spec.includes('```reviewdock-verification'))
  assert.ok(r2Spec.includes('missingVerification'))

  // Bundled English skills/cr/SKILL.md parity assertions for Batch 2
  const skillMd = fs.readFileSync(path.resolve('skills/cr/SKILL.md'), 'utf8')
  assert.ok(skillMd.includes('findings-ledger.json'))
  assert.ok(skillMd.includes('prepare-triage.mjs'))
  assert.ok(skillMd.includes('reviewdock-dispositions'))
  assert.ok(skillMd.includes('reviewdock-verification'))
  assert.ok(skillMd.includes('missingVerification'))
  assert.ok(skillMd.includes('"evidence"'))
}))

test('O11-4 + O7 + A3: ledger gate handles missingVerification without convergenceHalt, NEEDS_SIGN_OFF on disputes, PASS_WITH_NOTES on user triage, O7 n/N, and A3 stats across all 11 locales', async () => isolated(async (dir) => {
  const proj = initGitRepoForLedger(dir)
  const r1Dir = path.join(dir, 'reports', 'demo', '20260102T000000Z-r1')
  const r2Dir = path.join(dir, 'reports', 'demo', '20260102T000500Z-r2')
  fs.mkdirSync(r1Dir, { recursive: true })
  fs.mkdirSync(r2Dir, { recursive: true })
  const codexRep = path.join(r2Dir, 'codex-review.md')
  const agyRep = path.join(r2Dir, 'antigravity-review.md')
  fs.writeFileSync(codexRep, '<!-- reviewdock-summary {"round":2,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\n')
  fs.writeFileSync(agyRep, '<!-- reviewdock-summary {"round":2,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\n')

  const r1Ledger = buildOrReconcileFindingsLedger({
    runId: '20260102T000000Z-r1',
    round: 1,
    reports: [
      {
        slotId: 'codex',
        parsed: true,
        findings: [
          { id: '1', severity: 'high', file: 'index.ts', line: 1, title: 'Missing auth check', evidence: 'bypass at line 1', sources: ['codex'], status: 'open' },
          { id: '2', severity: 'medium', file: 'src/client.ts', line: 40, title: 'Missing timeout guard', sources: ['codex'], status: 'open' }
        ]
      },
      {
        slotId: 'antigravity',
        parsed: true,
        findings: [
          { id: '3', severity: 'medium', file: 'other.ts', line: 5, title: 'Stale cache entry after delete', evidence: 'delete leaves stale key', sources: ['antigravity'], status: 'open' }
        ]
      }
    ],
    fixes: [
      {
        actor: 'origin',
        status: 'fixed',
        dispositions: [
          { issueId: 'RD-001', action: 'accepted', reason: 'Added auth check' },
          { issueId: 'RD-002', action: 'rejected', reason: 'Caller enforces timeout', counterEvidence: 'caller.ts:10' },
          { issueId: 'RD-003', action: 'accepted', reason: 'Evicted cache key' }
        ]
      }
    ],
    nowIso: '2026-01-02T00:00:00.000Z'
  })
  writeFindingsLedger(r1Dir, r1Ledger)

  const mkR2Run = (ledger: typeof r1Ledger): CrReviewLaunchResult => ({
    runId: '20260102T000500Z-r2',
    revision: 2,
    clientRequestId: 'r2-gate-test-req',
    round: 2,
    maxRounds: 3,
    startedAt: 1700000000000,
    completedAt: 1700000060000,
    reportDir: r2Dir,
    project: 'demo',
    workspaceId: 'ws-demo',
    workspacePath: proj,
    dispatchSettled: true,
    ownerPid: process.pid,
    hostId: 'local',
    kind: 'worktree',
    branch: 'main',
    focus: '',
    reviewMode: 'code',
    convergenceLocked: true,
    previousRunId: '20260102T000000Z-r1',
    previousBlockingCount: 3,
    allowPassAtMaxRoundsWithoutMediumOrHigh: true,
    autoFixAndReReview: true,
    allowDirectFixAndReReview: true,
    selectionSource: 'configured',
    authorizedSubstitutes: [],
    expected: ['codex', 'antigravity'],
    actual: ['codex', 'antigravity'],
    failed: [],
    reportsComplete: true,
    findingsLedger: ledger,
    launched: [
      { agent: 'codex', status: 'accepted', stage: 'reportReady', startedAt: 1700000000000, completedAt: 1700000030000, requested: { model: 'gpt-5.4' }, effective: { model: 'gpt-5.4' }, reportPath: codexRep, findings: { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0, round: 2 } },
      { agent: 'antigravity', status: 'accepted', stage: 'reportReady', startedAt: 1700000000000, completedAt: 1700000045000, requested: { model: 'gemini-4' }, effective: { model: 'gemini-4' }, reportPath: agyRep, findings: { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0, round: 2 } }
    ]
  })

  // 1. Missing verification block on R2 -> INCOMPLETE (missingVerification), NEVER PASS and NEVER convergenceHalted!
  const missingVerLedger = buildOrReconcileFindingsLedger({
    runId: '20260102T000500Z-r2',
    round: 2,
    previousRunId: '20260102T000000Z-r1',
    previousLedger: r1Ledger,
    reports: [
      { slotId: 'codex', parsed: true, findings: [], verification: parseReviewVerificationBlock('```reviewdock-verification\n[{"issueId":"RD-001","result":"fixed"}]\n```') },
      { slotId: 'antigravity', parsed: true, findings: [] }
    ],
    nowIso: '2026-01-02T00:05:00.000Z'
  })
  const runMissing = mkR2Run(missingVerLedger)
  const gateMissing = evaluateGate(runMissing)
  assert.equal(gateMissing.verdict, 'INCOMPLETE')
  assert.equal(gateMissing.reason, 'missingVerification')
  assert.deepEqual(gateMissing.missingVerificationSlots, ['codex', 'antigravity'])
  assert.equal(evaluateConvergenceHalt(runMissing), undefined, 'missingVerification must NEVER trigger convergenceHalted')
  const sumMissing = buildRunSummaryMarkdown(runMissing, 'en')
  assert.ok(sumMissing.includes('Missing Verification'))
  assert.ok(sumMissing.includes('`antigravity`'))

  // 2. R2 verifies RD-001 & RD-003 fixed, upholds RD-002 (disputed) -> NEEDS_SIGN_OFF (authorRejectedFindings)
  const disputedLedger = buildOrReconcileFindingsLedger({
    runId: '20260102T000500Z-r2',
    round: 2,
    previousRunId: '20260102T000000Z-r1',
    previousLedger: r1Ledger,
    reports: [
      {
        slotId: 'codex',
        parsed: true,
        findings: [],
        verification: parseReviewVerificationBlock('```reviewdock-verification\n[{"issueId":"RD-001","result":"fixed"},{"issueId":"RD-002","result":"upheld","note":"Direct caller still skips timeout"},{"issueId":"RD-003","result":"fixed"}]\n```')
      },
      {
        slotId: 'antigravity',
        parsed: true,
        findings: [],
        verification: parseReviewVerificationBlock('```reviewdock-verification\n[{"issueId":"RD-001","result":"fixed"},{"issueId":"RD-002","result":"upheld","note":"Confirmed reachable"},{"issueId":"RD-003","result":"fixed"}]\n```')
      }
    ],
    nowIso: '2026-01-02T00:06:00.000Z'
  })
  const runDisputed = mkR2Run(disputedLedger)
  const gateDisputed = evaluateGate(runDisputed)
  assert.equal(gateDisputed.verdict, 'NEEDS_SIGN_OFF')
  assert.equal(gateDisputed.reason, 'authorRejectedFindings')
  assert.equal(gateDisputed.verifiedBlockingCount, 2)
  assert.equal(gateDisputed.trackedBlockingCount, 3)

  // 3. User accepts risk on RD-002 -> gate becomes PASS_WITH_NOTES (userTriaged), summary & HISTORY retain RD-002 + reason + A3 stats + O7 2/3!
  const userAcceptedLedger = applyUserFindingDecision(disputedLedger, {
    issueId: 'RD-002',
    action: 'accepted_risk',
    reason: 'Acceptable for internal CLI',
    nowIso: '2026-01-02T00:07:00.000Z'
  })
  writeFindingsLedger(r2Dir, userAcceptedLedger)
  const runTriaged = mkR2Run(userAcceptedLedger)
  const gateTriaged = evaluateGate(runTriaged)
  assert.equal(gateTriaged.verdict, 'PASS_WITH_NOTES')
  assert.equal(gateTriaged.reason, 'userTriaged')

  const { summaryDocPath, historyDocPath } = writeRunSummaryArtifacts(runTriaged, 'en')
  const summaryEn = fs.readFileSync(summaryDocPath, 'utf8')
  const historyEn = fs.readFileSync(historyDocPath, 'utf8')
  assert.ok(summaryEn.includes('"verdict":"PASS_WITH_NOTES"') && summaryEn.includes('"reason":"userTriaged"'))
  assert.ok(summaryEn.includes('Verified 2 / 3 blocking findings; full scope was not re-reviewed.'))
  assert.ok(summaryEn.includes('RD-002') && summaryEn.includes('Acceptable for internal CLI'))
  assert.ok(summaryEn.includes('[No evidence]'))
  // A3 stats: codex reported 2 (2 unique confirmed: RD-001 fixed + RD-002 accepted_risk!), antigravity reported 1 (1 unique confirmed: RD-003 fixed)
  assert.ok(summaryEn.includes('codex 2 (2 unique confirmed)') && summaryEn.includes('antigravity 1 (1 unique confirmed)'))
  assert.ok(historyEn.includes('codex 2 (2 unique confirmed)') && historyEn.includes('antigravity 1 (1 unique confirmed)'))
  assert.ok(historyEn.includes('RD-002') && historyEn.includes('Acceptable for internal CLI'))
  assert.ok(historyEn.includes('Verified 2 / 3 blocking findings; full scope was not re-reviewed.'))

  // Verify all 11 locales render localized O7 n/N, No evidence, Missing Verification, and A3 stats
  const allLocales: SupportedUiLocale[] = ['en', 'zh', 'zh-Hant', 'ja', 'ko', 'es', 'fr', 'pt', 'ru', 'tr', 'de']
  const enDoc = reviewDocStrings('en')
  for (const loc of allLocales) {
    const d = reviewDocStrings(loc)
    assert.ok(d.regressionVerifiedProgress(2, 3).includes('2') && d.regressionVerifiedProgress(2, 3).includes('3'), `${loc} O7 n/N`)
    assert.ok(d.noEvidenceTag.trim().length > 0, `${loc} noEvidenceTag`)
    assert.ok(d.missingVerificationNotice('codex', 'RD-001').includes('codex'), `${loc} missingVerificationNotice`)
    assert.ok(d.reviewerContribEntry('codex', 2, 1).includes('2') && d.reviewerContribEntry('codex', 2, 1).includes('1'), `${loc} reviewerContribEntry`)
    if (loc !== 'en') {
      assert.notEqual(d.noEvidenceTag, enDoc.noEvidenceTag, `${loc} noEvidenceTag must be localized`)
      assert.notEqual(d.regressionVerifiedProgress(2, 3), enDoc.regressionVerifiedProgress(2, 3), `${loc} O7 progress must be localized`)
    }
  }
}))

test('O11-5: setRunFindingDecision RPC persists triage across managed & external runs, updates gate/summary/HISTORY, restores baseline on reset, and protects newer LATEST-SUMMARY.md', async () => isolated(async (dir) => {
  const proj = initGitRepoForLedger(dir)
  const cfg = createDefaultConfig()
  cfg.reviewers = ['codex', 'antigravity']
  cfg.reviewPolicy = { ...cfg.reviewPolicy, autoFixAndReReview: false, maxRounds: 3 }
  const catalog = discoverCatalog(cfg)
  const ws: FocusedWorkspaceInfo = {
    workspaceId: 'ws-rpc-ledger',
    project: 'demo-rpc',
    branch: 'main',
    path: proj,
    hostId: 'local',
    kind: 'worktree'
  }
  const mockExec = (cmd: string, args: string[]) => {
    if (cmd.endsWith('mock-orca')) {
      if (args[0] === 'terminal' && args[1] === 'create') return { ok: true, stdout: '{"terminalId":"term-rpc-1"}\n', stderr: '' }
      return { ok: true, stdout: '{}\n', stderr: '' }
    }
    return { ok: true, stdout: '', stderr: '' }
  }

  // 1. Managed Round 1 run with 2 blocking findings (1 without evidence)
  const run = await new Promise<CrReviewLaunchResult>((resolve) => {
    runMultiAgentReview({
      workspace: ws,
      config: cfg,
      catalog,
      clientRequestId: randomUUID(),
      resetRound: true,
      uiLocale: 'en',
      onSettled: resolve,
      execute: mockExec
    })
  })
  fs.writeFileSync(
    run.launched[0].reportPath,
    '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":1,"low":0,"info":0} -->\n```reviewdock-findings\n[{"severity":"high","file":"index.ts","line":1,"title":"Unchecked token signature","evidence":"Forged JWT accepted"},{"severity":"medium","file":"src/http.ts","line":12,"title":"Missing request timeout"}]\n```\n'
  )
  fs.writeFileSync(
    run.launched[1].reportPath,
    '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nNo findings.\n'
  )
  fs.writeFileSync(path.join(run.reportDir, 'codex-cross-review.md'), '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":1,"low":0,"info":0} -->\n```reviewdock-cross-review\n{"round":1,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n')
  fs.writeFileSync(path.join(run.reportDir, 'antigravity-cross-review.md'), '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\n```reviewdock-cross-review\n{"round":1,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n')
  const ready = reconcileRunStatus(run.clientRequestId)!
  assert.equal(ready.findingsLedger?.entries.length, 2)
  assert.equal(ready.gate?.verdict, 'BLOCKED')

  // Validation guards
  assert.throws(
    () => setRunFindingDecision({ clientRequestId: run.clientRequestId, runId: 'wrong-id', round: 1, issueId: 'RD-001', action: 'to_fix' }),
    /does not match/
  )
  assert.throws(
    () => setRunFindingDecision({ clientRequestId: run.clientRequestId, runId: run.runId, round: 1, issueId: 'RD-999', action: 'to_fix' }),
    /not found/
  )
  assert.throws(
    () => setRunFindingDecision({ clientRequestId: run.clientRequestId, runId: run.runId, round: 1, issueId: 'RD-001', action: 'bogus' as never }),
    /Unsupported/
  )

  // Mark RD-001 to_fix -> still BLOCKED
  const afterFix = setRunFindingDecision({
    clientRequestId: run.clientRequestId,
    runId: run.runId,
    round: 1,
    issueId: 'RD-001',
    action: 'to_fix',
    uiLocale: 'en',
    now: 1700000100000
  })
  assert.equal(afterFix.findingsLedger?.entries[0].validity, 'confirmed')
  assert.equal(afterFix.findingsLedger?.entries[0].disposition, 'to_fix')
  assert.equal(afterFix.findingsLedger?.entries[0].dispositionActor, 'user')
  assert.equal(afterFix.gate?.verdict, 'BLOCKED')

  // Reject RD-001 & accept risk on RD-002 -> gate becomes PASS_WITH_NOTES (userTriaged), persisted on disk + summary + HISTORY
  const afterReject = setRunFindingDecision({
    clientRequestId: run.clientRequestId,
    runId: run.runId,
    round: 1,
    issueId: 'RD-001',
    action: 'rejected',
    reason: 'Verified upstream gateway signs token',
    uiLocale: 'en',
    now: 1700000200000
  })
  assert.equal(afterReject.gate?.verdict, 'BLOCKED', 'RD-002 is still unresolved')

  const afterAccept = setRunFindingDecision({
    clientRequestId: run.clientRequestId,
    runId: run.runId,
    round: 1,
    issueId: 'RD-002',
    action: 'accepted_risk',
    reason: 'Internal dev tool only',
    uiLocale: 'en',
    now: 1700000300000
  })
  assert.equal(afterAccept.gate?.verdict, 'PASS_WITH_NOTES')
  assert.equal(afterAccept.gate?.reason, 'userTriaged')
  const persistedLedger = readFindingsLedger(run.reportDir)!
  assert.equal(persistedLedger.entries.find(e => e.issueId === 'RD-001')?.validity, 'rejected')
  assert.equal(persistedLedger.entries.find(e => e.issueId === 'RD-001')?.validityActor, 'user')
  assert.equal(persistedLedger.entries.find(e => e.issueId === 'RD-002')?.disposition, 'accepted_risk')
  assert.equal(persistedLedger.entries.find(e => e.issueId === 'RD-002')?.validity, 'confirmed')

  const summaryMd = fs.readFileSync(afterAccept.summaryDocPath!, 'utf8')
  const historyMd = fs.readFileSync(afterAccept.historyDocPath!, 'utf8')
  assert.ok(summaryMd.includes('PASS_WITH_NOTES') && summaryMd.includes('Verified upstream gateway signs token'))
  assert.ok(summaryMd.includes('Internal dev tool only') && summaryMd.includes('[No evidence]'))
  assert.ok(historyMd.includes('RD-001') && historyMd.includes('RD-002'))

  // Reset RD-002 -> restores pending/none and returns gate to BLOCKED
  const afterReset = setRunFindingDecision({
    clientRequestId: run.clientRequestId,
    runId: run.runId,
    round: 1,
    issueId: 'RD-002',
    action: 'reset',
    uiLocale: 'en',
    now: 1700000400000
  })
  const resetRd2 = afterReset.findingsLedger?.entries.find(e => e.issueId === 'RD-002')!
  assert.equal(resetRd2.validity, 'pending')
  assert.equal(resetRd2.disposition, 'none')
  assert.equal(afterReset.gate?.verdict, 'BLOCKED')

  // 2. Superseded LATEST-SUMMARY.md protection: create a newer sibling run directory & LATEST-SUMMARY.md
  const bucketDir = path.dirname(run.reportDir)
  const newerRunId = `${Number(run.runId.slice(0, 4)) + 1}${run.runId.slice(4, 19)}-newer`
  const newerDir = path.join(bucketDir, newerRunId)
  fs.mkdirSync(newerDir, { recursive: true })
  fs.writeFileSync(path.join(newerDir, 'review-summary.md'), '# Newer Round 2 Summary\n')
  const latestPath = path.join(bucketDir, 'LATEST-SUMMARY.md')
  fs.writeFileSync(latestPath, '# Newer Round 2 Summary\n')

  setRunFindingDecision({
    clientRequestId: run.clientRequestId,
    runId: run.runId,
    round: 1,
    issueId: 'RD-002',
    action: 'accepted_risk',
    reason: 'Keep older round triaged',
    uiLocale: 'en',
    now: 1700000500000
  })
  assert.equal(fs.readFileSync(latestPath, 'utf8'), '# Newer Round 2 Summary\n', 'Updating an older round MUST NOT overwrite a newer LATEST-SUMMARY.md')

  // 3. External run support via fallbackRun
  const extDir = path.join(dir, 'reports', 'ext-demo', '20260103T000000Z-r2')
  fs.mkdirSync(extDir, { recursive: true })
  const extRep = path.join(extDir, 'codex-review.md')
  fs.writeFileSync(
    extRep,
    '<!-- reviewdock-summary {"round":2,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n```reviewdock-findings\n[{"severity":"high","file":"index.ts","line":1,"title":"External run blocker","evidence":"repro"}]\n```\n'
  )
  const extLedger = buildOrReconcileFindingsLedger({
    runId: '20260103T000000Z-r2',
    round: 2,
    reports: [{ slotId: 'codex', parsed: true, findings: [{ id: '1', severity: 'high', file: 'index.ts', line: 1, title: 'External run blocker', evidence: 'repro', sources: ['codex'], status: 'open' }] }],
    nowIso: '2026-01-03T00:00:00.000Z'
  })
  writeFindingsLedger(extDir, extLedger)
  const extFallback: CrReviewLaunchResult = {
    runId: '20260103T000000Z-r2',
    revision: 1,
    clientRequestId: 'external-20260103T000000Z-r2',
    round: 2,
    maxRounds: 3,
    startedAt: 1700001000000,
    completedAt: 1700001050000,
    reportDir: extDir,
    project: 'ext-demo',
    workspaceId: 'ws-ext',
    workspacePath: proj,
    dispatchSettled: true,
    ownerPid: process.pid,
    hostId: 'local',
    kind: 'worktree',
    branch: 'main',
    expected: ['codex'],
    actual: ['codex'],
    failed: [],
    reportsComplete: true,
    allowPassAtMaxRoundsWithoutMediumOrHigh: true,
    findingsLedger: extLedger,
    launched: [
      {
        agent: 'codex',
        status: 'accepted',
        stage: 'reportReady',
        requested: { model: 'gpt-5.4' },
        effective: { model: 'gpt-5.4' },
        reportPath: extRep,
        findings: { parsed: true, verdict: 'blocked', high: 1, medium: 0, low: 0, info: 0, blocking: 1, advisory: 0, total: 1 }
      }
    ]
  }
  const extUpdated = setRunFindingDecision({
    clientRequestId: extFallback.clientRequestId,
    runId: extFallback.runId,
    round: 2,
    issueId: 'RD-001',
    action: 'rejected',
    reason: 'External false positive',
    fallbackRun: extFallback,
    uiLocale: 'en',
    now: 1700001100000
  })
  assert.equal(extUpdated.gate?.verdict, 'PASS_WITH_NOTES')
  assert.equal(extUpdated.gate?.reason, 'userTriaged')
  assert.equal(readFindingsLedger(extDir)?.entries[0].validity, 'rejected')
  assert.ok(fs.existsSync(path.join(extDir, '.external-state.json')))
}))

test('CR R1 regression (RD-001): evaluateGate blocks untracked BLOCKED reports even when blockingEntries is non-empty and resolved', () => {
  const r1Ledger = buildOrReconcileFindingsLedger({
    runId: 'run-rd001-r1',
    round: 1,
    reports: [
      {
        slotId: 'codex',
        parsed: true,
        findings: [
          { id: '1', severity: 'high', file: 'src/a.ts', line: 10, title: 'R1 null deref', evidence: 'crashes on null', sources: ['codex'], status: 'open' }
        ]
      }
    ],
    fixes: [{ actor: 'origin', status: 'fixed', dispositions: [{ issueId: 'RD-001', action: 'accepted', reason: 'Fixed' }] }],
    nowIso: '2026-01-04T00:00:00.000Z'
  })

  // R2 verifies RD-001 as fixed -> blockingEntries.length === 1, unresolvedBlockers.length === 0
  const r2VerifiedLedger = buildOrReconcileFindingsLedger({
    runId: 'run-rd001-r2',
    round: 2,
    previousRunId: 'run-rd001-r1',
    previousLedger: r1Ledger,
    reports: [
      {
        slotId: 'codex',
        parsed: true,
        findings: [],
        verification: parseReviewVerificationBlock('```reviewdock-verification\n[{"issueId":"RD-001","result":"fixed"}]\n```')
      },
      {
        slotId: 'antigravity',
        parsed: true,
        findings: [],
        verification: parseReviewVerificationBlock('```reviewdock-verification\n[{"issueId":"RD-001","result":"fixed"}]\n```')
      }
    ],
    nowIso: '2026-01-04T00:05:00.000Z'
  })

  // Case 1: R2 parsed summary declares high:1 / verdict:'blocked' without a reviewdock-findings entry -> MUST BLOCK (never PASS)
  const gateUntrackedParsed = evaluateGate({
    runId: 'run-rd001-r2',
    round: 2,
    maxRounds: 2,
    allowPassAtMaxRoundsWithoutMediumOrHigh: true,
    dispatchSettled: true,
    findingsLedger: r2VerifiedLedger,
    launched: [
      { agent: 'codex', status: 'accepted', stage: 'reportReady', requested: {}, effective: {}, reportPath: '', findings: { parsed: true, verdict: 'blocked', high: 1, medium: 0, low: 0, info: 0, blocking: 1, total: 1, round: 2 } },
      { agent: 'antigravity', status: 'accepted', stage: 'reportReady', requested: {}, effective: {}, reportPath: '', findings: { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0, round: 2 } }
    ]
  })
  assert.equal(gateUntrackedParsed.verdict, 'BLOCKED')
  assert.equal(gateUntrackedParsed.reason, 'blockingFindings')

  // Case 2: R2 has parsed:false, verdict:'blocked' (anyBlockedVerdict=true) while RD-001 is resolved -> MUST BLOCK
  const gateUntrackedUnparsed = evaluateGate({
    runId: 'run-rd001-r2',
    round: 2,
    maxRounds: 2,
    allowPassAtMaxRoundsWithoutMediumOrHigh: true,
    dispatchSettled: true,
    findingsLedger: r2VerifiedLedger,
    launched: [
      { agent: 'codex', status: 'accepted', stage: 'reportReady', requested: {}, effective: {}, reportPath: '', findings: { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0, round: 2 } },
      { agent: 'antigravity', status: 'accepted', stage: 'reportReady', requested: {}, effective: {}, reportPath: '', findings: { parsed: false, verdict: 'blocked', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0, round: 2 } }
    ]
  })
  assert.equal(gateUntrackedUnparsed.verdict, 'BLOCKED')
  assert.equal(gateUntrackedUnparsed.reason, 'blockingFindings')

  // Case 3: R1 multi-reviewer where reviewer A's RD-001 is user-rejected while reviewer B returns parsed:false, verdict:'blocked' -> MUST BLOCK
  const r1UserRejected = applyUserFindingDecision(r1Ledger, {
    issueId: 'RD-001',
    action: 'rejected',
    reason: 'False positive',
    nowIso: '2026-01-04T00:02:00.000Z'
  })
  const gateR1Mixed = evaluateGate({
    runId: 'run-rd001-r1',
    round: 1,
    maxRounds: 2,
    allowPassAtMaxRoundsWithoutMediumOrHigh: true,
    dispatchSettled: true,
    findingsLedger: r1UserRejected,
    launched: [
      { agent: 'codex', status: 'accepted', stage: 'reportReady', requested: {}, effective: {}, reportPath: '', findings: { parsed: true, verdict: 'blocked', high: 1, medium: 0, low: 0, info: 0, blocking: 1, total: 1, round: 1 } },
      { agent: 'antigravity', status: 'accepted', stage: 'reportReady', requested: {}, effective: {}, reportPath: '', findings: { parsed: false, verdict: 'blocked', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0, round: 1 } }
    ]
  })
  assert.equal(gateR1Mixed.verdict, 'BLOCKED')

  // Case 4 (positive control): R2 reviewer counts an upheld disputed prior issue in summary (high:1, no new reviewdock-findings)
  // -> must stay NEEDS_SIGN_OFF (not falsely forced to BLOCKED) and resolve to PASS_WITH_NOTES once user accepts risk!
  const r1DisputedBase = buildOrReconcileFindingsLedger({
    runId: 'run-rd001-disp-r1',
    round: 1,
    reports: [
      { slotId: 'codex', parsed: true, findings: [{ id: '1', severity: 'high', file: 'src/a.ts', line: 10, title: 'Disputed check', evidence: 'path', sources: ['codex'], status: 'open' }] }
    ],
    fixes: [{ actor: 'origin', status: 'fixed', dispositions: [{ issueId: 'RD-001', action: 'rejected', reason: 'Guarded upstream', counterEvidence: 'src/mw.ts:5' }] }],
    nowIso: '2026-01-04T00:00:00.000Z'
  })
  const r2UpheldLedger = buildOrReconcileFindingsLedger({
    runId: 'run-rd001-disp-r2',
    round: 2,
    previousRunId: 'run-rd001-disp-r1',
    previousLedger: r1DisputedBase,
    reports: [
      {
        slotId: 'codex',
        parsed: true,
        findings: [],
        verification: parseReviewVerificationBlock('```reviewdock-verification\n[{"issueId":"RD-001","result":"upheld","note":"Direct path skips mw"}]\n```')
      }
    ],
    nowIso: '2026-01-04T00:05:00.000Z'
  })
  const gateUpheldSummary = evaluateGate({
    runId: 'run-rd001-disp-r2',
    round: 2,
    maxRounds: 2,
    allowPassAtMaxRoundsWithoutMediumOrHigh: true,
    dispatchSettled: true,
    findingsLedger: r2UpheldLedger,
    launched: [
      { agent: 'codex', status: 'accepted', stage: 'reportReady', requested: {}, effective: {}, reportPath: '', findings: { parsed: true, verdict: 'blocked', high: 1, medium: 0, low: 0, info: 0, blocking: 1, total: 1, round: 2 } }
    ]
  })
  assert.equal(gateUpheldSummary.verdict, 'NEEDS_SIGN_OFF')
  assert.equal(gateUpheldSummary.reason, 'authorRejectedFindings')

  const r2UserAccepted = applyUserFindingDecision(r2UpheldLedger, {
    issueId: 'RD-001',
    action: 'accepted_risk',
    reason: 'Accepted for CLI',
    nowIso: '2026-01-04T00:06:00.000Z'
  })
  const gateAfterUserTriage = evaluateGate({
    runId: 'run-rd001-disp-r2',
    round: 2,
    maxRounds: 2,
    allowPassAtMaxRoundsWithoutMediumOrHigh: true,
    dispatchSettled: true,
    findingsLedger: r2UserAccepted,
    launched: [
      { agent: 'codex', status: 'accepted', stage: 'reportReady', requested: {}, effective: {}, reportPath: '', findings: { parsed: true, verdict: 'blocked', high: 1, medium: 0, low: 0, info: 0, blocking: 1, total: 1, round: 2 } }
    ]
  })
  assert.equal(gateAfterUserTriage.verdict, 'PASS_WITH_NOTES')
  assert.equal(gateAfterUserTriage.reason, 'userTriaged')
})

test('CR R1 regression (RD-002): prepare-triage.mjs consumes Round 2+ reviewdock-verification & prior dispositions and stays isomorphic with reconcileExternalRunState', async () => isolated(async (dir) => {
  const proj = initGitRepoForLedger(dir)
  const bucketDir = path.join(dir, 'reports', 'rd002-demo')
  const r1Dir = path.join(bucketDir, '20260105T000000Z-r1')
  const r2Dir = path.join(bucketDir, '20260105T000500Z-r2')
  fs.mkdirSync(r1Dir, { recursive: true })
  fs.mkdirSync(r2Dir, { recursive: true })

  const scriptPath = writePrepareTriageScript(r1Dir)
  writeCoordinatorState(r1Dir, {
    schemaVersion: 1,
    runId: '20260105T000000Z-r1',
    round: 1,
    maxRounds: 2,
    projectDir: proj,
    phase: 'verifying',
    decision: 'fixed',
    expectedReviewers: ['codex', 'antigravity'],
    nextRoundDir: '20260105T000500Z-r2',
    updatedAt: 1700000001000
  })
  fs.writeFileSync(
    path.join(r1Dir, 'codex-review.md'),
    [
      '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":1,"low":0,"info":0} -->',
      '```reviewdock-findings',
      JSON.stringify([
        { severity: 'high', file: 'index.ts', line: 1, title: 'Missing null guard', evidence: 'throws on null' },
        { severity: 'medium', file: 'index.ts', line: 2, title: 'Unbounded cache size', evidence: 'grows unbounded' }
      ]),
      '```'
    ].join('\n')
  )
  fs.writeFileSync(
    path.join(r1Dir, 'antigravity-review.md'),
    '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nClean.\n'
  )

  // Step 1: Materialize R1 ledger via prepare-triage.mjs (before R1 fix-summary is written)
  const r1Out = JSON.parse(execFileSync(process.execPath, [scriptPath], { encoding: 'utf8', windowsHide: true }))
  assert.equal(r1Out.pendingBlockingCount, 2)

  // Write R1 fix-summary accepting RD-001 and rejecting RD-002 (WITHOUT re-reconciling R1 ledger first)
  fs.writeFileSync(
    path.join(r1Dir, 'fix-summary-antigravity.md'),
    [
      '<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":1,"changedFiles":["index.ts"],"testsPassed":true} -->',
      '```reviewdock-dispositions',
      JSON.stringify([
        { issueId: 'RD-001', action: 'accepted', reason: 'Added guard' },
        { issueId: 'RD-002', action: 'rejected', reason: 'Bounded upstream', counterEvidence: 'index.ts:1 caps map to 100' }
      ]),
      '```'
    ].join('\n')
  )

  // Step 2: R2 reports all pass: RD-001 fixed, RD-002 withdrawn WITH verified evidence
  writeCoordinatorState(r2Dir, {
    schemaVersion: 1,
    runId: '20260105T000500Z-r2',
    round: 2,
    maxRounds: 2,
    projectDir: proj,
    previousRunId: '20260105T000000Z-r1',
    phase: 'collecting',
    expectedReviewers: ['codex', 'antigravity'],
    updatedAt: 1700000002000
  })
  fs.writeFileSync(
    path.join(r2Dir, 'codex-review.md'),
    [
      '<!-- reviewdock-summary {"round":2,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->',
      '```reviewdock-verification',
      JSON.stringify([
        { issueId: 'RD-001', result: 'fixed', note: 'Verified guard' },
        { issueId: 'RD-002', result: 'withdrawn', note: 'Confirmed cap', evidence: 'Verified index.ts:1 caps entries at 100' }
      ]),
      '```'
    ].join('\n')
  )
  fs.writeFileSync(
    path.join(r2Dir, 'antigravity-review.md'),
    [
      '<!-- reviewdock-summary {"round":2,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->',
      '```reviewdock-verification',
      JSON.stringify([
        { issueId: 'RD-001', result: 'fixed', note: 'Guard looks good' },
        { issueId: 'RD-002', result: 'withdrawn', note: 'Checked caller cap', evidence: 'Confirmed cap at index.ts:1' }
      ]),
      '```'
    ].join('\n')
  )
  fs.writeFileSync(
    path.join(r2Dir, 'codex-cross-review.md'),
    '<!-- reviewdock-summary {"round":2,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\n```reviewdock-cross-review\n{"round":2,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n'
  )
  fs.writeFileSync(
    path.join(r2Dir, 'antigravity-cross-review.md'),
    '<!-- reviewdock-summary {"round":2,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\n```reviewdock-cross-review\n{"round":2,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n'
  )

  const r2Out = JSON.parse(
    execFileSync(process.execPath, [scriptPath, '--dir', r2Dir, '--prev', r1Dir], { encoding: 'utf8', windowsHide: true })
  )
  assert.equal(r2Out.pendingBlockingCount, 0, 'all fixed + withdrawn-with-evidence must yield pendingBlockingCount=0')
  assert.equal(r2Out.missingVerificationSlots, undefined)
  const r2Disk = readFindingsLedger(r2Dir)!
  assert.equal(r2Disk.entries.find(e => e.issueId === 'RD-001')?.verification, 'passed')
  assert.equal(r2Disk.entries.find(e => e.issueId === 'RD-002')?.validity, 'rejected')
  assert.equal(r2Disk.entries.find(e => e.issueId === 'RD-002')?.withdrawnWithEvidence, true)

  // Verify reconcileExternalRunState agrees and re-running prepare-triage.mjs afterwards NEVER regresses verification to unverified
  const ws: FocusedWorkspaceInfo = {
    workspaceId: 'ws-rd002',
    path: proj,
    displayName: path.basename(proj),
    project: 'rd002-demo',
    branch: 'main',
    kind: 'worktree',
    hostId: 'local'
  }
  const extRun = latestWorkspaceRun(ws, createDefaultConfig().reviewPolicy)!
  assert.equal(extRun.runId, '20260105T000500Z-r2')
  const reconciledExt = reconcileExternalRunState(extRun)
  assert.equal(reconciledExt.gate?.verdict, 'PASS')

  // Re-run prepare-triage.mjs AFTER plugin reconciliation -> still passed and PASS on pure read!
  const r2OutAgain = JSON.parse(
    execFileSync(process.execPath, [scriptPath, '--dir', r2Dir, '--prev', r1Dir], { encoding: 'utf8', windowsHide: true })
  )
  assert.equal(r2OutAgain.pendingBlockingCount, 0)
  assert.equal(readFindingsLedger(r2Dir)?.entries.find(e => e.issueId === 'RD-001')?.verification, 'passed')
  assert.equal(latestWorkspaceRun(ws, createDefaultConfig().reviewPolicy)?.gate?.verdict, 'PASS')

  // Step 3: Withdrawn WITHOUT evidence -> conservatively disputed (pendingBlockingCount = 1)
  const r2UnbackedDir = path.join(bucketDir, '20260105T000600Z-r2-unbacked')
  fs.mkdirSync(r2UnbackedDir, { recursive: true })
  writeCoordinatorState(r2UnbackedDir, {
    schemaVersion: 1,
    runId: '20260105T000600Z-r2-unbacked',
    round: 2,
    maxRounds: 2,
    projectDir: proj,
    previousRunId: '20260105T000000Z-r1',
    phase: 'collecting',
    expectedReviewers: ['codex', 'antigravity'],
    updatedAt: 1700000003000
  })
  fs.writeFileSync(
    path.join(r2UnbackedDir, 'codex-review.md'),
    '<!-- reviewdock-summary {"round":2,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\n```reviewdock-verification\n[{"issueId":"RD-001","result":"fixed"},{"issueId":"RD-002","result":"withdrawn","note":"No evidence"}]\n```\n'
  )
  fs.writeFileSync(
    path.join(r2UnbackedDir, 'antigravity-review.md'),
    '<!-- reviewdock-summary {"round":2,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\n```reviewdock-verification\n[{"issueId":"RD-001","result":"fixed"},{"issueId":"RD-002","result":"withdrawn","evidence":"index.ts:1"}]\n```\n'
  )
  const r2UnbackedOut = JSON.parse(
    execFileSync(process.execPath, [scriptPath, '--dir', r2UnbackedDir, '--prev', r1Dir], { encoding: 'utf8', windowsHide: true })
  )
  assert.equal(r2UnbackedOut.pendingBlockingCount, 1)
  const unbackedDisk = readFindingsLedger(r2UnbackedDir)!
  assert.equal(unbackedDisk.entries.find(e => e.issueId === 'RD-002')?.validity, 'disputed')
  assert.equal(unbackedDisk.entries.find(e => e.issueId === 'RD-002')?.withdrawnWithEvidence, undefined)

  // Step 4: not_fixed & missing reviewdock-verification -> failed + missingVerificationSlots/IssueIds populated
  const r2MissingDir = path.join(bucketDir, '20260105T000700Z-r2-missing')
  fs.mkdirSync(r2MissingDir, { recursive: true })
  writeCoordinatorState(r2MissingDir, {
    schemaVersion: 1,
    runId: '20260105T000700Z-r2-missing',
    round: 2,
    maxRounds: 2,
    projectDir: proj,
    previousRunId: '20260105T000000Z-r1',
    phase: 'collecting',
    expectedReviewers: ['codex', 'antigravity'],
    updatedAt: 1700000004000
  })
  fs.writeFileSync(
    path.join(r2MissingDir, 'codex-review.md'),
    '<!-- reviewdock-summary {"round":2,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n```reviewdock-verification\n[{"issueId":"RD-001","result":"not_fixed","note":"Still throws"}]\n```\n'
  )
  fs.writeFileSync(
    path.join(r2MissingDir, 'antigravity-review.md'),
    '<!-- reviewdock-summary {"round":2,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nForgot verification block.\n'
  )
  const r2MissingOut = JSON.parse(
    execFileSync(process.execPath, [scriptPath, '--dir', r2MissingDir, '--prev', r1Dir], { encoding: 'utf8', windowsHide: true })
  )
  assert.equal(r2MissingOut.pendingBlockingCount, 2)
  assert.deepEqual(r2MissingOut.missingVerificationSlots, ['codex', 'antigravity'])
  assert.deepEqual(r2MissingOut.missingVerificationIssueIds, ['RD-001', 'RD-002'])
  const missingDisk = readFindingsLedger(r2MissingDir)!
  assert.equal(missingDisk.entries.find(e => e.issueId === 'RD-001')?.verification, 'failed')
  assert.deepEqual(missingDisk.missingVerificationSlots, ['codex', 'antigravity'])
  assert.deepEqual(missingDisk.missingVerificationIssueIds, ['RD-001', 'RD-002'])
}))

test('Live findings write-lock: setRunFindingDecision rejects mutations while run is actively running (slot active / fixing / lead-confirming) and allows settled/stopped/incomplete runs', async () => isolated(async (dir) => {
  const proj = initGitRepoForLedger(dir)
  const cfg = createDefaultConfig()
  cfg.reviewers = ['codex', 'antigravity']
  cfg.leadReviewer = 'codex'
  cfg.reviewPolicy = { ...cfg.reviewPolicy, autoFixAndReReview: false, maxRounds: 3 }
  const catalog = discoverCatalog(cfg)
  const ws: FocusedWorkspaceInfo = {
    workspaceId: 'ws-live-lock',
    project: 'demo-live-lock',
    branch: 'main',
    path: proj,
    hostId: 'local',
    kind: 'worktree'
  }
  const mockExec = (cmd: string, args: string[]) => {
    if (cmd.endsWith('mock-orca')) {
      if (args[0] === 'terminal' && args[1] === 'create') return { ok: true, stdout: '{"terminalId":"term-lock-1"}\n', stderr: '' }
      return { ok: true, stdout: '{}\n', stderr: '' }
    }
    return { ok: true, stdout: '', stderr: '' }
  }

  const run = await new Promise<CrReviewLaunchResult>((resolve) => {
    runMultiAgentReview({
      workspace: ws,
      config: cfg,
      catalog,
      clientRequestId: randomUUID(),
      resetRound: true,
      uiLocale: 'en',
      onSettled: resolve,
      execute: mockExec
    })
  })

  // 1. Mid-run: Slot 1 finished, Slot 2 still actively running -> dedupedFindings populated, even if a seeded ledger exists, setRunFindingDecision MUST reject!
  fs.writeFileSync(
    run.launched[0].reportPath,
    '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n```reviewdock-findings\n[{"severity":"high","file":"index.ts","line":1,"title":"Mid-run blocker","evidence":"repro"}]\n```\n'
  )
  const seededMid = buildOrReconcileFindingsLedger({
    runId: run.runId,
    round: 1,
    reports: [{ slotId: 'codex', parsed: true, findings: [{ id: 'f1', severity: 'high', file: 'index.ts', line: 1, title: 'Mid-run blocker', evidence: 'repro', sources: ['codex'], status: 'open' }] }],
    nowIso: '2026-01-06T00:00:00.000Z'
  })
  writeFindingsLedger(run.reportDir, seededMid)
  const mid = reconcileRunStatus(run.clientRequestId)!
  assert.equal(mid.dedupedFindings?.length, 1, 'Mid-run dedupedFindings populated once Slot 1 completes')
  assert.equal(mid.gate?.verdict, 'IN_PROGRESS')
  assert.throws(
    () => setRunFindingDecision({ clientRequestId: run.clientRequestId, runId: run.runId, round: 1, issueId: 'RD-001', action: 'rejected' }),
    /actively in progress/i
  )

  // 2. Both reports ready, but Lead confirmation is still pending/confirming (active) -> MUST reject!
  fs.writeFileSync(
    run.launched[1].reportPath,
    '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nNo findings.\n'
  )
  const leadPending = reconcileRunStatus(run.clientRequestId)!
  assert.equal(leadPending.gate?.verdict, 'IN_PROGRESS')
  assert.equal(leadPending.gate?.reason, 'leadConfirming')
  assert.throws(
    () => setRunFindingDecision({ clientRequestId: run.clientRequestId, runId: run.runId, round: 1, issueId: 'RD-001', action: 'to_fix' }),
    /actively in progress/i
  )

  // 3. Lead finishes -> run settles as BLOCKED -> setRunFindingDecision MUST succeed!
  fs.writeFileSync(
    path.join(run.reportDir, 'lead-confirmation.md'),
    '```reviewdock-lead-confirmation\n{"round":1,"leadSlotId":"codex","summary":"Confirmed RD-001","items":[{"issueId":"RD-001","decision":"confirmed","severity":"high","rank":1,"reason":"Real bug"}]}\n```\n'
  )
  const settled = reconcileRunStatus(run.clientRequestId)!
  assert.equal(settled.gate?.verdict, 'BLOCKED')
  const triaged = setRunFindingDecision({
    clientRequestId: run.clientRequestId,
    runId: run.runId,
    round: 1,
    issueId: 'RD-001',
    action: 'accepted_risk',
    reason: 'Tracked for next release',
    uiLocale: 'en'
  })
  assert.equal(triaged.gate?.verdict, 'PASS_WITH_NOTES')
  assert.equal(triaged.findingsLedger?.entries[0].disposition, 'accepted_risk')

  // 4. External run in active fixing phase -> MUST reject; once halted/paused -> MUST allow!
  const extDir = path.join(dir, 'reports', 'ext-lock', '20260106T000000Z-r1')
  fs.mkdirSync(extDir, { recursive: true })
  const extRep = path.join(extDir, 'codex-review.md')
  fs.writeFileSync(
    extRep,
    '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n```reviewdock-findings\n[{"severity":"high","file":"index.ts","line":1,"title":"Ext fixing blocker","evidence":"repro"}]\n```\n'
  )
  const extLedger = buildOrReconcileFindingsLedger({
    runId: '20260106T000000Z-r1',
    round: 1,
    reports: [{ slotId: 'codex', parsed: true, findings: [{ id: '1', severity: 'high', file: 'index.ts', line: 1, title: 'Ext fixing blocker', evidence: 'repro', sources: ['codex'], status: 'open' }] }],
    nowIso: '2026-01-06T00:01:00.000Z'
  })
  writeFindingsLedger(extDir, extLedger)
  const extFixing: CrReviewLaunchResult = {
    runId: '20260106T000000Z-r1',
    revision: 1,
    clientRequestId: 'external-20260106T000000Z-r1',
    round: 1,
    maxRounds: 3,
    startedAt: 1700002000000,
    reportDir: extDir,
    project: 'ext-lock',
    workspaceId: 'ws-ext-lock',
    workspacePath: proj,
    dispatchSettled: true,
    ownerPid: process.pid,
    hostId: 'local',
    kind: 'worktree',
    branch: 'main',
    expected: ['codex'],
    actual: ['codex'],
    failed: [],
    reportsComplete: true,
    allowPassAtMaxRoundsWithoutMediumOrHigh: true,
    findingsLedger: extLedger,
    fixHandoff: {
      mode: 'singleDirectFix',
      fixer: 'codex',
      fixerRole: 'origin',
      reReviewers: ['codex'],
      phase: 'fixing',
      startedAt: Date.now(),
      reportPath: path.join(extDir, 'fix-summary-codex.md')
    },
    launched: [
      {
        agent: 'codex',
        status: 'accepted',
        stage: 'reportReady',
        requested: { model: 'gpt-5.4' },
        effective: { model: 'gpt-5.4' },
        reportPath: extRep,
        findings: { parsed: true, verdict: 'blocked', high: 1, medium: 0, low: 0, info: 0, blocking: 1, advisory: 0, total: 1 }
      }
    ]
  }
  assert.throws(
    () => setRunFindingDecision({
      clientRequestId: extFixing.clientRequestId,
      runId: extFixing.runId,
      round: 1,
      issueId: 'RD-001',
      action: 'rejected',
      fallbackRun: extFixing
    }),
    /actively in progress/i
  )
  // Transition external run on disk to halted via coordinator-state.json (real external reconcile path)
  writeCoordinatorState(extDir, {
    schemaVersion: 1,
    runId: extFixing.runId,
    round: 1,
    maxRounds: 3,
    projectDir: proj,
    phase: 'halted',
    decision: 'halted',
    reason: 'Paused for owner review',
    expectedReviewers: ['codex'],
    updatedAt: Date.now()
  })
  const extHalted: CrReviewLaunchResult = {
    ...extFixing,
    fixHandoff: { ...extFixing.fixHandoff!, phase: 'halted', completedAt: Date.now(), reason: 'Paused for owner review' }
  }
  const extHaltedUpdated = setRunFindingDecision({
    clientRequestId: extHalted.clientRequestId,
    runId: extHalted.runId,
    round: 1,
    issueId: 'RD-001',
    action: 'rejected',
    reason: 'Safe after halt',
    fallbackRun: extHalted
  })
  assert.equal(extHaltedUpdated.findingsLedger?.entries[0].validity, 'rejected')
}))
