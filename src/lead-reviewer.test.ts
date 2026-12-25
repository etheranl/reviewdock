import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { discoverCatalog, normalizeStandardAgentModels } from './catalog'
import {
  buildWorkspaceProfileEntry,
  createDefaultConfig,
  normalizeConfig,
  normalizeLeadReviewer,
  readConfigFile,
  resolveEffectiveConfigForWorkspace,
  writeConfig
} from './config'
import type { CrReviewLaunchResult } from './protocol'
import {
  buildCoordinatorSpecMarkdown,
  buildRunSummaryMarkdown,
  evaluateGate,
  finalizeRunLifecycle,
  getActiveCodexLaunchSlots,
  getActiveDevinLaunchSlots,
  isLeadConfirmationEnabled,
  isLeadConfirmationRequiredForRound,
  isRunActive,
  LEAD_CONFIRMATION_FILENAME,
  parseLeadConfirmationMarkdown,
  readFindingsLedger,
  readRunReportDocument,
  reconcileRunStatus,
  runMultiAgentReview,
  stopActiveReview,
  writeCoordinatorState,
  writeRunSummaryArtifacts
} from './review-runner'
import * as main from './worker'

function isolated(fn: (dir: string) => Promise<void> | void) {
  return async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(process.cwd(), '.cr-lead-test-')))
    const envKeys = [
      'CR_MODEL_SWITCHER_CONFIG_PATH',
      'CR_MODEL_SWITCHER_REPORTS_DIR',
      'CR_MODEL_SWITCHER_SKIP_DISCOVERY',
      'CR_MODEL_SWITCHER_SKIP_DEVIN_CLI',
      'CR_MODEL_SWITCHER_CACHE_HOME',
      'CR_MODEL_SWITCHER_REPORT_STABILITY_MS'
    ] as const
    const prev = Object.fromEntries(envKeys.map(k => [k, process.env[k]]))
    process.env.CR_MODEL_SWITCHER_CONFIG_PATH = path.join(dir, 'cr-models.json')
    process.env.CR_MODEL_SWITCHER_REPORTS_DIR = path.join(dir, 'cr-reports')
    process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY = '1'
    process.env.CR_MODEL_SWITCHER_SKIP_DEVIN_CLI = '1'
    process.env.CR_MODEL_SWITCHER_CACHE_HOME = path.join(dir, 'cache')
    process.env.CR_MODEL_SWITCHER_REPORT_STABILITY_MS = '0'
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

function initGitRepo(repoDir: string): void {
  fs.mkdirSync(repoDir, { recursive: true })
  const runGit = (args: string[]) =>
    execFileSync('git', args, {
      cwd: repoDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'tester',
        GIT_AUTHOR_EMAIL: 'tester@example.com',
        GIT_COMMITTER_NAME: 'tester',
        GIT_COMMITTER_EMAIL: 'tester@example.com'
      }
    })
  runGit(['init', '-b', 'main'])
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true })
  fs.writeFileSync(path.join(repoDir, 'src', 'auth.ts'), 'export function checkAuth(x: string) { return Boolean(x) }\n')
  fs.writeFileSync(path.join(repoDir, 'src', 'ui.ts'), 'export const label = "ok"\n')
  runGit(['add', '-A'])
  runGit(['commit', '-m', 'init'])
  fs.writeFileSync(path.join(repoDir, 'src', 'auth.ts'), 'export function checkAuth(x: string) { return x.length >= 0 }\n')
}

const mkWorkspace = (dir: string, id = 'ws-lead') => ({
  workspaceId: id,
  hostId: 'local',
  kind: 'worktree' as const,
  path: dir,
  displayName: 'lead-proj',
  project: 'lead-proj',
  branch: 'feat/lead'
})

const mkCodeReport = (round: number, findings: Array<Record<string, unknown>>, verdict = 'BLOCKED') => {
  const high = findings.filter(f => f.severity === 'high').length
  const medium = findings.filter(f => f.severity === 'medium').length
  const low = findings.filter(f => f.severity === 'low').length
  const info = findings.filter(f => f.severity === 'info').length
  return [
    `<!-- reviewdock-summary {"round":${round},"verdict":"${verdict}","high":${high},"medium":${medium},"low":${low},"info":${info}} -->`,
    `# Review Report Round ${round}`,
    '',
    '```reviewdock-findings',
    JSON.stringify(findings, null, 2),
    '```',
    ''
  ].join('\n')
}

const mkArchReport = (
  round: number,
  findings: Array<Record<string, unknown>>,
  cross?: { converged: boolean; agreements?: string[]; disagreements?: Array<{ topic: string; material?: boolean }> }
) => {
  const parts = [mkCodeReport(round, findings, findings.some(f => f.severity === 'high' || f.severity === 'medium') ? 'BLOCKED' : 'PASS')]
  if (cross) {
    parts.push(
      '```reviewdock-cross-review',
      JSON.stringify({
        round,
        converged: cross.converged,
        agreements: cross.agreements ?? ['Keep modular boundary'],
        disagreements: cross.disagreements ?? [],
        additions: [],
        simplerAlternative: 'Single service process',
        falsificationCondition: 'If throughput exceeds 10k req/s'
      }),
      '```'
    )
  }
  return parts.join('\n')
}

function makeOrchestratedExec(focusedSessionId = 'orca_session_id:chat-origin-1') {
  return async (_bin: string, args: string[]) => {
    const joined = args.join(' ')
    if (args[0] === 'worktree' && args[1] === 'ps') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            worktrees: [
              {
                worktreeId: 'ws-lead',
                agents: [
                  {
                    orcaSessionId: focusedSessionId,
                    conversationName: 'Main feature chat',
                    activity: { listed: true, childOf: null }
                  }
                ]
              }
            ]
          }
        }),
        stderr: ''
      }
    }
    if (args[0] === 'agent' && args[1] === 'list') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            agents: [
              {
                orcaSessionId: focusedSessionId,
                kind: 'chat',
                agent: 'claude',
                state: 'waiting',
                worktreeId: 'ws-lead',
                hostId: 'local'
              }
            ]
          }
        }),
        stderr: ''
      }
    }
    if (args[0] === 'agent' && args[1] === 'send') {
      return {
        stdout: JSON.stringify({ ok: true, result: { status: 'accepted', requestId: 'req-1', delivery: 'queued' } }),
        stderr: ''
      }
    }
    if (joined.includes('orchestration worker-stop') || joined.includes('orchestration worker-release')) {
      return { stdout: JSON.stringify({ ok: true, result: { status: 'released' } }), stderr: '' }
    }
    if (joined.includes('orchestration workers')) {
      return { stdout: JSON.stringify({ ok: true, result: { workers: [] } }), stderr: '' }
    }
    return { stdout: JSON.stringify({ ok: true, result: { status: 'accepted' } }), stderr: '' }
  }
}

async function waitForSettled(clientRequestId: string, timeoutMs = 4000): Promise<CrReviewLaunchResult> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const r = reconcileRunStatus(clientRequestId)
    if (r?.dispatchSettled) return r
    await new Promise(res => setTimeout(res, 20))
  }
  throw Error('Timed out waiting for dispatchSettled')
}

// ── 1. Config persistence, 3-tier workspace profile inheritance, single-Lead enforcement, auto-clear & RPC ──
test('Lead Reviewer config persistence, 3-tier workspace inheritance, extra-slot support, auto-clear, and cr.setLeadReviewer RPC', isolated(async (dir) => {
  // Backward-compatible load without leadReviewer
  const legacyCfgPath = process.env.CR_MODEL_SWITCHER_CONFIG_PATH!
  const legacyRaw = createDefaultConfig()
  delete (legacyRaw as Record<string, unknown>).leadReviewer
  fs.writeFileSync(legacyCfgPath, JSON.stringify(legacyRaw, null, 2))
  const loadedLegacy = readConfigFile(legacyCfgPath)
  assert.equal(loadedLegacy.config.leadReviewer, undefined)

  // Normalization drops unknown/unselected leadReviewer
  assert.equal(normalizeLeadReviewer('claude', ['codex', 'devin']), undefined)
  assert.equal(normalizeLeadReviewer('codex__2', ['codex', 'codex__2']), 'codex__2')
  const normalized = normalizeConfig({ ...legacyRaw, reviewers: ['codex', 'devin'], leadReviewer: 'claude' })
  assert.equal(normalized.leadReviewer, undefined)

  // 3-tier workspace profile inheritance (workspace -> repo-inherited -> global)
  const wsA = path.join(dir, 'repo-wt-a')
  const wsB = path.join(dir, 'repo-wt-b')
  const wsOther = path.join(dir, 'other-repo')
  fs.mkdirSync(wsA, { recursive: true })
  fs.mkdirSync(wsB, { recursive: true })
  fs.mkdirSync(wsOther, { recursive: true })

  const globalCfg = createDefaultConfig()
  globalCfg.reviewers = ['codex', 'devin']
  globalCfg.leadReviewer = 'codex'
  const wtACfg = structuredClone(globalCfg)
  wtACfg.reviewers = ['codex', 'claude']
  wtACfg.leadReviewer = 'claude'
  const nowTs = Date.now()
  globalCfg.workspaceProfiles = {
    [fs.realpathSync(wsA)]: buildWorkspaceProfileEntry(wtACfg, {
      workspaceKey: fs.realpathSync(wsA),
      repoKey: 'git:/shared-repo',
      updatedAt: nowTs,
      lastUsedAt: nowTs
    })
  }
  writeConfig(globalCfg, loadedLegacy.etag, legacyCfgPath)
  const reloaded = readConfigFile(legacyCfgPath).config
  assert.equal(reloaded.leadReviewer, 'codex')
  // Layer 1 direct match
  const resA = resolveEffectiveConfigForWorkspace(reloaded, { path: wsA, repoKey: 'git:/shared-repo' })
  assert.equal(resA.source, 'workspace')
  assert.equal(resA.config.leadReviewer, 'claude')
  // Layer 2 same-repo inheritance
  const resB = resolveEffectiveConfigForWorkspace(reloaded, { path: wsB, repoKey: 'git:/shared-repo' })
  assert.equal(resB.source, 'repo-inherited')
  assert.equal(resB.config.leadReviewer, 'claude')
  // Layer 3 global fallback
  const resOther = resolveEffectiveConfigForWorkspace(reloaded, { path: wsOther, repoKey: 'git:/other-repo' })
  assert.equal(resOther.source, 'global')
  assert.equal(resOther.config.leadReviewer, 'codex')

  // Worker RPC cr.setLeadReviewer: single-Lead, extra slot, reject unselected, auto-clear on unselect/remove/reset
  const host = mockHost({
    workspaces: [{ id: 'ws-rpc-a', name: 'wt-a', path: wsA, kind: 'worktree', hostId: 'local', branch: 'main' }],
    focusedWorkspaceId: 'ws-rpc-a'
  })
  const w = await mountWorker(main, { host })
  try {
    let snap = await w.request('cr.getState')
    snap = await w.request('cr.setReviewers', { expectedRevision: snap.revision, reviewers: ['codex', 'claude'] })
    // Reject setting unselected slot as Lead
    let rejected = false
    try {
      await w.request('cr.setLeadReviewer', { expectedRevision: snap.revision, agent: 'devin' })
    } catch {
      rejected = true
    }
    assert.equal(rejected, true)

    // Set Lead to codex -> moves to claude -> add extra slot codex__2 -> set Lead to codex__2
    snap = await w.request('cr.setLeadReviewer', { expectedRevision: snap.revision, agent: 'codex' })
    assert.equal(snap.config.leadReviewer, 'codex')
    snap = await w.request('cr.setLeadReviewer', { expectedRevision: snap.revision, agent: 'claude' })
    assert.equal(snap.config.leadReviewer, 'claude')

    const added = await w.request('cr.addExtraSlot', { expectedRevision: snap.revision, baseAgent: 'codex', selectInReviewers: true })
    assert.equal(added.slotId, 'codex__2')
    snap = await w.request('cr.setLeadReviewer', { expectedRevision: added.snapshot.revision, agent: 'codex__2' })
    assert.equal(snap.config.leadReviewer, 'codex__2')

    // Removing the extra slot marked as Lead auto-clears leadReviewer cleanly
    snap = await w.request('cr.removeExtraSlot', { expectedRevision: snap.revision, slotId: 'codex__2' })
    assert.equal(snap.config.leadReviewer, undefined)

    // Unselecting Lead via toggleReviewer auto-clears leadReviewer
    snap = await w.request('cr.setLeadReviewer', { expectedRevision: snap.revision, agent: 'claude' })
    assert.equal(snap.config.leadReviewer, 'claude')
    snap = await w.request('cr.toggleReviewer', { expectedRevision: snap.revision, agent: 'claude' })
    assert.equal(snap.config.leadReviewer, undefined)

    // Explicit clear via agent: null
    snap = await w.request('cr.setReviewers', { expectedRevision: snap.revision, reviewers: ['codex', 'claude'] })
    snap = await w.request('cr.setLeadReviewer', { expectedRevision: snap.revision, agent: 'codex' })
    assert.equal(snap.config.leadReviewer, 'codex')
    snap = await w.request('cr.setLeadReviewer', { expectedRevision: snap.revision, agent: null })
    assert.equal(snap.config.leadReviewer, undefined)
  } finally {
    main.deactivate()
  }
}))

// ── 2. Code Mode: R1 -> lead-confirming -> Lead confirms RD-001, rejects RD-002, downgrades RD-003 -> ONLY RD-001 enters fix queue (both origin & proposer-sequential) ──
test('Code Mode with Lead: enters lead-confirming before fix, prepare-triage --apply-lead filters fix queue to confirmed blockers only, respects user override, and renders Lead report & summary', isolated(async (dir) => {
  const repoDir = path.join(dir, 'repo')
  initGitRepo(repoDir)
  const catalog = discoverCatalog(true)

  for (const fixWithReviewer of [false, true]) {
    const cfg = createDefaultConfig()
    cfg.reviewers = ['codex', 'claude']
    cfg.leadReviewer = 'codex'
    cfg.reviewPolicy.autoFixAndReReview = true
    cfg.reviewPolicy.fixWithReviewer = fixWithReviewer
    cfg.reviewPolicy.allowDirectFixAndReReview = true

    const reqId = `lead-code-${fixWithReviewer ? 'rev' : 'orig'}-${randomUUID()}`
    runMultiAgentReview({
      config: cfg,
      workspace: mkWorkspace(repoDir, 'ws-lead'),
      catalog,
      clientRequestId: reqId,
      execute: makeOrchestratedExec(),
      now: new Date(Date.now() - 30_000)
    })
    let run = await waitForSettled(reqId)
    assert.equal(run.leadReviewer, 'codex')
    assert.equal(isLeadConfirmationEnabled(run), true)

    // Write both peer reports (Lead participates in Round 1 independent review too!)
    const codexReport = mkCodeReport(1, [
      { severity: 'high', file: 'src/auth.ts', line: 1, title: 'Auth check always returns true', evidence: 'length >= 0 is always true' }
    ])
    const claudeReport = mkCodeReport(1, [
      { severity: 'high', file: 'src/auth.ts', line: 1, title: 'Missing null guard on token', evidence: 'checkAuth(null)' },
      { severity: 'medium', file: 'src/ui.ts', line: 1, title: 'Label constant not localized', evidence: 'src/ui.ts:1' }
    ])
    fs.writeFileSync(path.join(run.reportDir, 'codex-review.md'), codexReport)
    fs.writeFileSync(path.join(run.reportDir, 'claude-review.md'), claudeReport)

    // Run prepare-triage.mjs BEFORE Lead confirmation -> builds RD-001..RD-003 and marks leadConfirmationRequired: true
    const preOut = JSON.parse(
      execFileSync('node', [path.join(run.reportDir, 'prepare-triage.mjs')], { encoding: 'utf8' })
    )
    assert.equal(preOut.leadReviewer, 'codex')
    assert.equal(preOut.leadConfirmationRequired, true)
    assert.equal(preOut.leadConfirmationStatus, 'pending')
    assert.equal(preOut.issues.length, 3)

    // Mark coordinator-state.json phase: 'lead-confirming' -> MUST stay IN_PROGRESS (leadConfirming) and NEVER enter fixHandoff!
    writeCoordinatorState(run.reportDir, {
      schemaVersion: 1,
      runId: run.runId,
      round: 1,
      maxRounds: 3,
      projectDir: repoDir,
      phase: 'lead-confirming',
      expectedReviewers: ['codex', 'claude'],
      leadReviewer: 'codex',
      leadConfirmationPath: LEAD_CONFIRMATION_FILENAME,
      dispatches: [
        { agent: 'codex', dispatchId: 'disp-codex-1', handle: 'orca_session_id:codex-1', workerMode: 'structured', status: 'completed' },
        { agent: 'claude', dispatchId: 'disp-claude-1', handle: 'orca_session_id:claude-1', workerMode: 'structured', status: 'completed' }
      ],
      updatedAt: Date.now()
    })
    run = reconcileRunStatus(reqId)!
    assert.equal(run.gate?.verdict, 'IN_PROGRESS')
    assert.equal(run.gate?.reason, 'leadConfirming')
    assert.equal(run.leadConfirmation?.phase, 'confirming')
    assert.equal(run.fixHandoff, undefined, 'Must NEVER initialize fixHandoff while Lead confirmation is in progress')
    assert.equal(isRunActive(run), true)

    // Now Lead writes lead-confirmation.md: confirms RD-001 (High), rejects RD-002 (false positive), downgrades RD-003 (Medium -> Low)
    const idAuth = preOut.issues.find((i: { title: string }) => i.title.includes('always returns true')).issueId
    const idFp = preOut.issues.find((i: { title: string }) => i.title.includes('Missing null guard')).issueId
    const idDowngrade = preOut.issues.find((i: { title: string }) => i.title.includes('not localized')).issueId
    const leadMd = [
      '# Lead Reviewer Final Confirmation — Round 1',
      '',
      'Verified all findings against source code.',
      '',
      '```reviewdock-lead-confirmation',
      JSON.stringify({
        round: 1,
        leadSlotId: 'codex',
        summary: 'Confirmed real auth bug; rejected null-guard false positive; downgraded label nit to low.',
        decisions: [
          { issueId: idAuth, decision: 'confirmed', severity: 'high', reason: 'Verified x.length >= 0 is always true' },
          { issueId: idFp, decision: 'rejected', reason: 'TypeScript enforces non-null string parameter' },
          { issueId: idDowngrade, decision: 'downgraded', severity: 'low', reason: 'UI copy nit, non-blocking' }
        ]
      }, null, 2),
      '```',
      ''
    ].join('\n')
    fs.writeFileSync(path.join(run.reportDir, LEAD_CONFIRMATION_FILENAME), leadMd)

    // Run prepare-triage.mjs --apply-lead -> ONLY idAuth (owned by codex) enters proposerFixQueue!
    const postOut = JSON.parse(
      execFileSync('node', [path.join(run.reportDir, 'prepare-triage.mjs'), '--apply-lead'], { encoding: 'utf8' })
    )
    assert.equal(postOut.ok, true)
    assert.equal(postOut.leadConfirmationStatus, 'confirmed')
    assert.equal(postOut.leadConfirmation.confirmedCount, 1)
    assert.equal(postOut.leadConfirmation.rejectedCount, 1)
    assert.equal(postOut.leadConfirmation.downgradedCount, 1)
    assert.equal(postOut.proposerFixQueue.length, 1)
    assert.equal(postOut.proposerFixQueue[0].slotId, 'codex')
    assert.deepEqual(postOut.proposerFixQueue[0].issueIds, [idAuth])

    // Reconcile run -> leadConfirmation is confirmed, ledger reflects all Lead fields, and fixHandoff queues ONLY idAuth!
    run = reconcileRunStatus(reqId)!
    assert.equal(run.leadConfirmation?.phase, 'confirmed')
    const ledger = readFindingsLedger(run.reportDir)!
    assert.equal(ledger.leadConfirmationStatus, 'confirmed')
    const eConfirmed = ledger.entries.find(e => e.issueId === idAuth)!
    const eRejected = ledger.entries.find(e => e.issueId === idFp)!
    const eDowngraded = ledger.entries.find(e => e.issueId === idDowngrade)!
    assert.equal(eConfirmed.leadDecision, 'confirmed')
    assert.equal(eConfirmed.severity, 'high')
    assert.equal(eRejected.leadDecision, 'rejected')
    assert.equal(eRejected.leadSlotId, 'codex')
    assert.equal(eDowngraded.leadDecision, 'downgraded')
    assert.equal(eDowngraded.severity, 'low')

    // Fix queue check: in fixWithReviewer=true mode, claude (whose findings were rejected/downgraded) is NOT in fixHandoff.queue!
    // In origin mode (fixWithReviewer=false), Item #119 holds in plan-confirming with Lead ONLY until Lead approves fix-plan.md.
    if (fixWithReviewer) {
      assert.ok(run.fixHandoff, 'fixHandoff should initialize after Lead confirmed blocking RD-001')
      assert.equal(run.fixHandoff!.queue?.length, 1)
      assert.equal(run.fixHandoff!.queue?.[0].agent, 'codex')
      assert.deepEqual(run.fixHandoff!.queue?.[0].ownedIssueIds, [idAuth])
    } else {
      assert.equal(run.fixPlanConfirmation?.phase, 'pending')
      assert.deepEqual(run.fixPlanConfirmation?.confirmers, ['codex'])
      assert.equal(run.fixHandoff, undefined, 'origin fix must not enter fixing before Lead approves fix-plan.md')
      fs.writeFileSync(
        path.join(run.reportDir, 'fix-plan.md'),
        `<!-- reviewdock-fix-plan {"round":1,"attempt":1,"fixer":"claude","targetIssueIds":["${idAuth}"],"confirmers":["codex"]} -->\nPlan for ${idAuth}.\n`
      )
      fs.writeFileSync(
        path.join(run.reportDir, 'fix-plan-approval-codex.md'),
        '```reviewdock-fix-plan-approval\n{"round":1,"attempt":1,"reviewerSlotId":"codex","decision":"approved","summary":"Approved by Lead"}\n```\n'
      )
      run = reconcileRunStatus(reqId)!
      assert.equal(run.fixPlanConfirmation?.phase, 'approved')
      assert.ok(run.fixHandoff, 'fixHandoff should initialize after Lead approves fix-plan.md')
      assert.equal(run.fixHandoff!.fixerRole, 'origin')
    }

    // Summary & Report Viewer check
    const summaryMd = buildRunSummaryMarkdown(run, 'en')
    assert.ok(summaryMd.includes('Confirmed by Lead'))
    assert.ok(summaryMd.includes('Rejected by Lead'))
    assert.ok(summaryMd.includes('Downgraded by Lead'))
    assert.ok(summaryMd.includes('lead-confirmation.md'))
    const leadDoc = readRunReportDocument(run, { kind: 'lead' })
    assert.equal(leadDoc.ok, true)
    assert.equal(leadDoc.activeId, 'lead')
    assert.ok(leadDoc.docs?.some(d => d.kind === 'lead'))
  }
}))

// ── 3. Lead rejects ALL peers' blocking findings -> settles cleanly WITHOUT entering fix phase ──
test('Code Mode with Lead: rejecting all blocking findings settles cleanly as PASS without entering fix phase', isolated(async (dir) => {
  const repoDir = path.join(dir, 'repo')
  initGitRepo(repoDir)
  const catalog = discoverCatalog(true)
  const cfg = createDefaultConfig()
  cfg.reviewers = ['codex', 'claude']
  cfg.leadReviewer = 'codex'
  cfg.reviewPolicy.autoFixAndReReview = true
  cfg.reviewPolicy.fixWithReviewer = true
  cfg.reviewPolicy.allowDirectFixAndReReview = true

  const reqId = `lead-reject-all-${randomUUID()}`
  runMultiAgentReview({
    config: cfg,
    workspace: mkWorkspace(repoDir, 'ws-lead'),
    catalog,
    clientRequestId: reqId,
    execute: makeOrchestratedExec(),
    now: new Date(Date.now() - 20_000)
  })
  let run = await waitForSettled(reqId)
  fs.writeFileSync(path.join(run.reportDir, 'codex-review.md'), mkCodeReport(1, [], 'PASS'))
  fs.writeFileSync(
    path.join(run.reportDir, 'claude-review.md'),
    mkCodeReport(1, [{ severity: 'high', file: 'src/auth.ts', line: 1, title: 'Suspected SQL injection', evidence: 'no sql here' }])
  )
  const preOut = JSON.parse(execFileSync('node', [path.join(run.reportDir, 'prepare-triage.mjs')], { encoding: 'utf8' }))
  const issueId = preOut.issues[0].issueId
  fs.writeFileSync(
    path.join(run.reportDir, LEAD_CONFIRMATION_FILENAME),
    [
      '# Lead Confirmation',
      '```reviewdock-lead-confirmation',
      JSON.stringify({
        round: 1,
        leadSlotId: 'codex',
        summary: 'All peer blockers are false positives.',
        decisions: [{ issueId, decision: 'rejected', reason: 'No SQL queries exist in src/auth.ts' }]
      }),
      '```'
    ].join('\n')
  )
  const postOut = JSON.parse(execFileSync('node', [path.join(run.reportDir, 'prepare-triage.mjs'), '--apply-lead'], { encoding: 'utf8' }))
  assert.equal(postOut.proposerFixQueue.length, 0)

  run = reconcileRunStatus(reqId)!
  assert.equal(run.leadConfirmation?.phase, 'confirmed')
  assert.equal(run.fixHandoff, undefined, 'Must NOT enter fixHandoff when Lead rejected all blocking findings')
  assert.equal(run.gate?.verdict, 'PASS')
  assert.equal(run.gate?.blocking, 0)
  const docs = writeRunSummaryArtifacts(run, 'en')
  const summaryText = fs.readFileSync(docs.summaryDocPath, 'utf8')
  const historyText = fs.readFileSync(docs.historyDocPath, 'utf8')
  assert.ok(summaryText.includes('Rejected by Lead'))
  assert.ok(historyText.includes('Rejected by Lead'))
}))

// ── 4. Fail-Closed Safety (O1): missing or malformed Lead confirmation NEVER settles as PASS ──
test('Fail-Closed O1: malformed/missing reviewdock-lead-confirmation holds verdict at INCOMPLETE (leadConfirmationUnparsed) and blocks fix start', isolated(async (dir) => {
  // Unit parser checks
  assert.equal(parseLeadConfirmationMarkdown('No block here').parsed, false)
  assert.equal(parseLeadConfirmationMarkdown('```reviewdock-lead-confirmation\n{bad json\n```').parsed, false)
  assert.equal(parseLeadConfirmationMarkdown('```reviewdock-lead-confirmation\n{"round":1,"decisions":[]}').parsed, false)

  const repoDir = path.join(dir, 'repo')
  initGitRepo(repoDir)
  const catalog = discoverCatalog(true)
  const cfg = createDefaultConfig()
  cfg.reviewers = ['codex', 'claude']
  cfg.leadReviewer = 'codex'
  cfg.reviewPolicy.autoFixAndReReview = false
  cfg.reviewPolicy.allowDirectFixAndReReview = false

  const reqId = `lead-fail-closed-${randomUUID()}`
  runMultiAgentReview({
    config: cfg,
    workspace: mkWorkspace(repoDir, 'ws-lead'),
    catalog,
    clientRequestId: reqId,
    execute: makeOrchestratedExec(),
    now: new Date(Date.now() - 20_000)
  })
  let run = await waitForSettled(reqId)
  fs.writeFileSync(path.join(run.reportDir, 'codex-review.md'), mkCodeReport(1, [], 'PASS'))
  fs.writeFileSync(path.join(run.reportDir, 'claude-review.md'), mkCodeReport(1, [], 'PASS'))

  // Case A: Coordinator prematurely marks completed WITHOUT lead-confirmation.md -> fail-closed INCOMPLETE!
  writeCoordinatorState(run.reportDir, {
    schemaVersion: 1,
    runId: run.runId,
    round: 1,
    maxRounds: 3,
    projectDir: repoDir,
    phase: 'completed',
    expectedReviewers: ['codex', 'claude'],
    leadReviewer: 'codex',
    updatedAt: Date.now()
  })
  run = reconcileRunStatus(reqId)!
  assert.equal(run.gate?.verdict, 'INCOMPLETE')
  assert.equal(run.gate?.reason, 'leadConfirmationUnparsed')

  // Case B: Malformed JSON in lead-confirmation.md -> fail-closed INCOMPLETE!
  fs.writeFileSync(
    path.join(run.reportDir, LEAD_CONFIRMATION_FILENAME),
    '# Broken Lead Report\n```reviewdock-lead-confirmation\n{invalid json\n```\n'
  )
  const applyOut = JSON.parse(
    execFileSync('node', [path.join(run.reportDir, 'prepare-triage.mjs'), '--apply-lead'], { encoding: 'utf8' })
  )
  assert.equal(applyOut.ok, false)
  assert.equal(applyOut.leadConfirmationStatus, 'unparsed')
  run = reconcileRunStatus(reqId)!
  assert.equal(run.leadConfirmation?.phase, 'unparsed')
  assert.equal(run.gate?.verdict, 'INCOMPLETE')
  assert.equal(run.gate?.reason, 'leadConfirmationUnparsed')
}))

// ── 5. Active Devin & Codex launch hooks during lead-confirming + POSIX/PowerShell specs ──
test('Active Devin & Codex launch hooks resolve Lead extra slots during lead-confirming, and POSIX/PowerShell specs emit exact reuse + fallback commands', isolated(async (dir) => {
  const repoDir = path.join(dir, 'repo')
  initGitRepo(repoDir)
  const catalog = discoverCatalog(true)
  catalog.agents.codex = normalizeStandardAgentModels('codex', [
    {
      id: 'gpt-6.3-astra',
      label: 'GPT-6.3-Astra',
      efforts: [{ value: 'high' }, { value: 'ultra' }],
      serviceTiers: [{ value: 'priority', label: 'Fast' }]
    }
  ])

  const cfg = createDefaultConfig()
  cfg.agents.codex = { model: 'gpt-6.3-astra', effort: 'high' }
  cfg.agents.devin = { vendor: 'Claude', family: 'Claude Fable 5.2', model: 'claude-fable-5-2-high', fast: false }
  cfg.extraSlots = {
    codex__2: {
      id: 'codex__2',
      baseAgent: 'codex',
      choice: { model: 'gpt-6.3-astra', effort: 'ultra', speed: 'fast', fast: true, serviceTier: 'priority' }
    },
    devin__2: {
      id: 'devin__2',
      baseAgent: 'devin',
      choice: { vendor: 'Claude', family: 'Claude Opus 5.5', model: 'claude-opus-5-5-xhigh', fast: false }
    }
  }
  cfg.reviewers = ['codex', 'codex__2', 'devin__2']
  cfg.leadReviewer = 'codex__2'

  const reqId = `lead-hooks-${randomUUID()}`
  runMultiAgentReview({
    config: cfg,
    workspace: mkWorkspace(repoDir, 'ws-lead-hooks'),
    catalog,
    clientRequestId: reqId,
    execute: makeOrchestratedExec(),
    now: new Date(Date.now() - 10_000)
  })
  const run = await waitForSettled(reqId)

  // Verify POSIX and PowerShell coordinator specs include Lead confirmation section, session reuse, fallback, and --apply-lead
  const posixSpec = buildCoordinatorSpecMarkdown(run, cfg, catalog, 'en', { reusedExisting: true, agent: 'claude', platform: 'darwin' })
  assert.ok(posixSpec.includes('Step 2.5 — Lead Reviewer Final Confirmation'))
  assert.ok(posixSpec.includes('spec-lead-codex__2.md'))
  assert.ok(posixSpec.includes('--apply-lead'))
  assert.ok(posixSpec.includes('orchestration send --environment local --to "dispatch:$LEAD_DISPATCH_ID"'))
  assert.ok(posixSpec.includes('service_tier=priority'))

  const winSpec = buildCoordinatorSpecMarkdown(run, cfg, catalog, 'en', { reusedExisting: true, agent: 'claude', platform: 'win32' })
  assert.ok(winSpec.includes('Step 2.5 — Lead Reviewer Final Confirmation'))
  assert.ok(winSpec.includes('spec-lead-codex__2.md'))
  assert.ok(winSpec.includes('--apply-lead'))
  assert.ok(winSpec.includes('Invoke-OrcaCapture'))

  // Mark all 3 Round 1 reports ready & enter lead-confirming -> Codex hook must resolve codex__2 with serviceTier='priority'
  for (const s of ['codex', 'codex__2', 'devin__2']) {
    fs.writeFileSync(path.join(run.reportDir, `${s}-review.md`), mkCodeReport(1, [], 'PASS'))
  }
  fs.writeFileSync(path.join(run.reportDir, 'spec-lead-codex__2.md'), '# Lead confirmation spec\n')
  writeCoordinatorState(run.reportDir, {
    schemaVersion: 1,
    runId: run.runId,
    round: 1,
    maxRounds: 3,
    projectDir: repoDir,
    phase: 'lead-confirming',
    expectedReviewers: ['codex', 'codex__2', 'devin__2'],
    leadReviewer: 'codex__2',
    updatedAt: Date.now()
  })
  reconcileRunStatus(reqId)

  const activeCodex = getActiveCodexLaunchSlots('ws-lead-hooks', catalog)
  assert.ok(activeCodex)
  assert.equal(activeCodex!.phase, 'lead')
  assert.equal(activeCodex!.slots.length, 1)
  assert.equal(activeCodex!.slots[0].slotId, 'codex__2')
  assert.equal(activeCodex!.slots[0].serviceTier, 'priority')

  // Test Devin Lead slot resolution during lead-confirming too!
  const cfgDevinLead = structuredClone(cfg)
  cfgDevinLead.leadReviewer = 'devin__2'
  const reqDevin = `lead-devin-hook-${randomUUID()}`
  runMultiAgentReview({
    config: cfgDevinLead,
    workspace: mkWorkspace(repoDir, 'ws-lead-devin'),
    catalog,
    clientRequestId: reqDevin,
    execute: makeOrchestratedExec(),
    now: new Date(Date.now() - 8_000)
  })
  const runDevin = await waitForSettled(reqDevin)
  for (const s of ['codex', 'codex__2', 'devin__2']) {
    fs.writeFileSync(path.join(runDevin.reportDir, `${s}-review.md`), mkCodeReport(1, [], 'PASS'))
  }
  fs.writeFileSync(path.join(runDevin.reportDir, 'spec-lead-devin__2.md'), '# Devin Lead spec\n')
  writeCoordinatorState(runDevin.reportDir, {
    schemaVersion: 1,
    runId: runDevin.runId,
    round: 1,
    maxRounds: 3,
    projectDir: repoDir,
    phase: 'lead-confirming',
    expectedReviewers: ['codex', 'codex__2', 'devin__2'],
    leadReviewer: 'devin__2',
    updatedAt: Date.now()
  })
  reconcileRunStatus(reqDevin)
  const activeDevin = getActiveDevinLaunchSlots('ws-lead-devin')
  assert.ok(activeDevin)
  assert.equal(activeDevin!.phase, 'lead')
  assert.equal(activeDevin!.slots.length, 1)
  assert.equal(activeDevin!.slots[0].slotId, 'devin__2')
  assert.equal(activeDevin!.slots[0].model, 'claude-opus-5-5-xhigh')
}))

// ── 6. Architecture Mode with Lead: skips intra-round peer cross-review and proceeds directly to Lead Final Architecture Confirmation ──
test('Architecture Mode with Lead: skips intra-round cross-review and runs Lead Final Architecture Confirmation directly inside Round 1', isolated(async (dir) => {
  const repoDir = path.join(dir, 'repo')
  initGitRepo(repoDir)
  const catalog = discoverCatalog(true)
  const cfg = createDefaultConfig()
  cfg.reviewMode = 'architecture'
  cfg.reviewers = ['codex', 'claude']
  cfg.leadReviewer = 'codex'
  cfg.reviewPolicy.maxRounds = 3
  cfg.reviewPolicy.autoFixAndReReview = false
  cfg.reviewPolicy.allowDirectFixAndReReview = false

  // Round 1: after independent reports land, Lead selected skips cross-review and enters Lead confirmation directly!
  const reqId = `lead-arch-${randomUUID()}`
  runMultiAgentReview({
    config: cfg,
    workspace: mkWorkspace(repoDir, 'ws-lead'),
    catalog,
    clientRequestId: reqId,
    execute: makeOrchestratedExec(),
    now: new Date(Date.now() - 20_000)
  })
  let r1 = await waitForSettled(reqId)
  fs.writeFileSync(path.join(r1.reportDir, 'codex-review.md'), mkArchReport(1, []))
  fs.writeFileSync(path.join(r1.reportDir, 'claude-review.md'), mkArchReport(1, []))
  const r1Triage = JSON.parse(execFileSync('node', [path.join(r1.reportDir, 'prepare-triage.mjs')], { encoding: 'utf8' }))
  assert.equal(r1Triage.architectureCrossReview, undefined, 'Lead selected -> NO intra-round peer cross-review')
  assert.equal(r1Triage.leadConfirmationRequired, true)

  r1 = reconcileRunStatus(reqId)!
  assert.equal(r1.architectureCrossReview, undefined)
  assert.equal(isLeadConfirmationRequiredForRound(r1), true)
  assert.equal(r1.gate?.verdict, 'IN_PROGRESS')
  assert.equal(r1.gate?.reason, 'leadConfirming')

  // Lead Final Architecture Confirmation lands inside Round 1!
  fs.writeFileSync(
    path.join(r1.reportDir, LEAD_CONFIRMATION_FILENAME),
    [
      '# Lead Final Architecture Confirmation',
      '```reviewdock-lead-confirmation',
      JSON.stringify({
        round: 1,
        leadSlotId: 'codex',
        summary: 'Adopted modular monolith with async worker queue; rejected microservice split.',
        decisions: [],
        architectureRecommendation: {
          confirmedOptimizations: ['Keep single deployable modular monolith with bounded worker queue'],
          adjudicatedDisagreements: [{ topic: 'Service split', resolution: 'Defer microservice split', rationale: 'Avoid distributed transaction overhead at current scale' }],
          rejectedProposals: [{ proposal: 'Split auth into standalone gRPC service', reason: 'Premature operational complexity' }],
          remainingTradeOffs: ['Choose SQLite WAL vs Postgres for multi-node rollout'],
          simplerAlternative: 'In-process job queue backed by SQLite',
          falsificationCondition: 'Revisit if sustained write concurrency exceeds 500 TPS'
        }
      }, null, 2),
      '```'
    ].join('\n')
  )
  const r1PostLead = JSON.parse(execFileSync('node', [path.join(r1.reportDir, 'prepare-triage.mjs'), '--apply-lead'], { encoding: 'utf8' }))
  assert.equal(r1PostLead.leadConfirmationStatus, 'confirmed')
  r1 = reconcileRunStatus(reqId)!
  assert.equal(r1.leadConfirmation?.phase, 'confirmed')
  assert.equal(r1.gate?.verdict, 'PASS')
  assert.equal(r1.canContinueNextRound, true)
  const docs = writeRunSummaryArtifacts(r1, 'en')
  const summaryMd = fs.readFileSync(docs.summaryDocPath, 'utf8')
  assert.ok(summaryMd.includes('Lead-Confirmed Final Architecture Optimization Recommendation'))
  assert.ok(summaryMd.includes('Keep single deployable modular monolith'))
  assert.ok(summaryMd.includes('Defer microservice split'))
  assert.ok(summaryMd.includes('Premature operational complexity'))
  assert.ok(summaryMd.includes('In-process job queue backed by SQLite'))
  assert.ok(summaryMd.includes('<!-- reviewdock-run-summary '))
}))

// ── 7. Single reviewer bypasses Lead cleanly & Stop mid-lead-confirming preserves collected reports ──
test('Single reviewer bypasses Lead confirmation cleanly; stopping mid-lead-confirming stops Lead worker and preserves collected peer reports', isolated(async (dir) => {
  const repoDir = path.join(dir, 'repo')
  initGitRepo(repoDir)
  const catalog = discoverCatalog(true)

  // Single reviewer with leadReviewer set -> automatically bypassed!
  const cfgSingle = createDefaultConfig()
  cfgSingle.reviewers = ['codex']
  cfgSingle.leadReviewer = 'codex'
  cfgSingle.reviewPolicy.autoFixAndReReview = false
  cfgSingle.reviewPolicy.allowDirectFixAndReReview = false
  const reqOne = `lead-single-bypass-${randomUUID()}`
  runMultiAgentReview({
    config: cfgSingle,
    workspace: mkWorkspace(repoDir, 'ws-lead-one'),
    catalog,
    clientRequestId: reqOne,
    execute: makeOrchestratedExec(),
    now: new Date(Date.now() - 10_000)
  })
  let runOne = await waitForSettled(reqOne)
  assert.equal(isLeadConfirmationEnabled(runOne), false)
  const specOne = buildCoordinatorSpecMarkdown(runOne, cfgSingle, catalog, 'en')
  assert.equal(specOne.includes('Lead Reviewer Final Confirmation'), false)
  fs.writeFileSync(path.join(runOne.reportDir, 'codex-review.md'), mkCodeReport(1, [], 'PASS'))
  runOne = reconcileRunStatus(reqOne)!
  assert.equal(runOne.gate?.verdict, 'PASS')

  // Stop mid-lead-confirming -> stops Lead dispatch, marks STOPPED (never PASS), preserves both collected reports!
  const cfgTwo = createDefaultConfig()
  cfgTwo.reviewers = ['codex', 'claude']
  cfgTwo.leadReviewer = 'codex'
  const reqStop = `lead-stop-mid-${randomUUID()}`
  runMultiAgentReview({
    config: cfgTwo,
    workspace: mkWorkspace(repoDir, 'ws-lead'),
    catalog,
    clientRequestId: reqStop,
    execute: makeOrchestratedExec(),
    now: new Date(Date.now() - 10_000)
  })
  let runStop = await waitForSettled(reqStop)
  fs.writeFileSync(path.join(runStop.reportDir, 'codex-review.md'), mkCodeReport(1, [], 'PASS'))
  fs.writeFileSync(path.join(runStop.reportDir, 'claude-review.md'), mkCodeReport(1, [], 'PASS'))
  writeCoordinatorState(runStop.reportDir, {
    schemaVersion: 1,
    runId: runStop.runId,
    round: 1,
    maxRounds: 3,
    projectDir: repoDir,
    phase: 'lead-confirming',
    expectedReviewers: ['codex', 'claude'],
    leadReviewer: 'codex',
    leadDispatch: { agent: 'codex', dispatchId: 'disp-lead-stop-1', handle: 'orca_session_id:lead-1', workerMode: 'structured', status: 'dispatched' },
    updatedAt: Date.now()
  })
  runStop = reconcileRunStatus(reqStop)!
  assert.equal(runStop.leadConfirmation?.phase, 'confirming')
  assert.equal(runStop.gate?.reason, 'leadConfirming')

  const stoppedCalls: string[] = []
  const stopRes = await stopActiveReview({
    run: runStop,
    execute: async (_bin, args) => {
      stoppedCalls.push(args.join(' '))
      return { stdout: JSON.stringify({ ok: true, result: { status: 'released' } }), stderr: '' }
    }
  })
  assert.ok(stoppedCalls.some(c => c.includes('worker-stop') && c.includes('disp-lead-stop-1')))
  assert.equal(stopRes.run.leadConfirmation?.phase, 'stopped')
  assert.equal(stopRes.run.gate?.verdict, 'STOPPED')
  assert.equal(stopRes.run.launched.every(x => x.stage === 'reportReady'), true, 'All collected peer reports preserved on stop mid-lead-confirming')
}))

// ── 8. Batch 3 retry carry-forward preserves frozen leadReviewer and runs Lead confirmation once missing reviewer completes ──
test('Batch 3 retry carry-forward preserves frozen leadReviewer and requires Lead confirmation once missing reviewer completes', isolated(async (dir) => {
  const repoDir = path.join(dir, 'repo')
  initGitRepo(repoDir)
  const catalog = discoverCatalog(true)
  const cfg = createDefaultConfig()
  cfg.reviewers = ['codex', 'claude']
  cfg.leadReviewer = 'codex'
  cfg.reviewPolicy.autoFixAndReReview = false
  cfg.reviewPolicy.allowDirectFixAndReReview = false

  // First attempt: codex ready, claude failed (INCOMPLETE)
  const req1 = `lead-retry-src-${randomUUID()}`
  runMultiAgentReview({
    config: cfg,
    workspace: mkWorkspace(repoDir, 'ws-lead'),
    catalog,
    clientRequestId: req1,
    execute: makeOrchestratedExec(),
    now: new Date(Date.now() - 40_000)
  })
  let srcRun = await waitForSettled(req1)
  fs.writeFileSync(path.join(srcRun.reportDir, 'codex-review.md'), mkCodeReport(1, [], 'PASS'))
  writeCoordinatorState(srcRun.reportDir, {
    schemaVersion: 1,
    runId: srcRun.runId,
    round: 1,
    maxRounds: 3,
    projectDir: repoDir,
    phase: 'collecting',
    expectedReviewers: ['codex', 'claude'],
    leadReviewer: 'codex',
    dispatches: [
      { agent: 'codex', dispatchId: 'd-c-1', status: 'completed' },
      { agent: 'claude', dispatchId: 'd-cl-1', status: 'failed', error: 'timeout' }
    ],
    updatedAt: Date.now()
  })
  srcRun = reconcileRunStatus(req1)!
  assert.equal(srcRun.gate?.verdict, 'INCOMPLETE')

  // Retry missing: carries forward codex, re-dispatches claude, preserves frozen leadReviewer='codex'
  const req2 = `lead-retry-next-${randomUUID()}`
  runMultiAgentReview({
    config: cfg,
    workspace: mkWorkspace(repoDir, 'ws-lead'),
    catalog,
    clientRequestId: req2,
    retryScope: 'missing',
    sourceRun: srcRun,
    execute: makeOrchestratedExec(),
    now: new Date(Date.now() - 10_000)
  })
  let retryRun = await waitForSettled(req2)
  assert.equal(retryRun.leadReviewer, 'codex')
  assert.deepEqual(retryRun.carriedForwardSlots?.map(c => c.slotId), ['codex'])
  assert.deepEqual(retryRun.rerunSlots, ['claude'])

  // Once claude completes, retryRun enters lead-confirming (pending) before settling!
  fs.writeFileSync(path.join(retryRun.reportDir, 'claude-review.md'), mkCodeReport(1, [], 'PASS'))
  retryRun = reconcileRunStatus(req2)!
  assert.equal(retryRun.gate?.verdict, 'IN_PROGRESS')
  assert.equal(retryRun.gate?.reason, 'leadConfirming')

  // After Lead writes valid confirmation -> settles cleanly as PASS
  fs.writeFileSync(
    path.join(retryRun.reportDir, LEAD_CONFIRMATION_FILENAME),
    '```reviewdock-lead-confirmation\n{"round":1,"leadSlotId":"codex","summary":"Verified clean.","decisions":[]}\n```\n'
  )
  retryRun = reconcileRunStatus(req2)!
  assert.equal(retryRun.leadConfirmation?.phase, 'confirmed')
  assert.equal(retryRun.gate?.verdict, 'PASS')

  // Finalize closes completed non-coordinator sessions once Lead confirmation settled
  const finalized = await finalizeRunLifecycle({
    run: retryRun,
    uiLocale: 'en',
    execute: makeOrchestratedExec(),
    settleGraceMs: 0
  })
  assert.ok(finalized?.summaryDocPath && fs.existsSync(finalized.summaryDocPath))
}))

// ── 9. Lead Curation Gate: Re-Merge (transitive + addedFindings + fail-closed cycle/self/dangling guards) ──
test('Lead Curation Re-Merge: consolidates duplicates & transitive chains, absorbs sources, excludes merged items from blocking/fix queues, and fails closed on self-merge, cycles, and dangling targets', isolated(async (dir) => {
  const repoDir = path.join(dir, 'repo')
  initGitRepo(repoDir)
  const catalog = discoverCatalog(true)
  const cfg = createDefaultConfig()
  cfg.reviewers = ['codex', 'claude', 'devin']
  cfg.leadReviewer = 'codex'
  cfg.reviewPolicy.autoFixAndReReview = true
  cfg.reviewPolicy.fixWithReviewer = true
  cfg.reviewPolicy.allowDirectFixAndReReview = true

  // Parser-level fail-closed validation: self-merge, cycle, missing mergedInto, invalid rank
  const selfMerge = parseLeadConfirmationMarkdown(
    '```reviewdock-lead-confirmation\n{"round":1,"decisions":[{"issueId":"RD-001","decision":"merged","mergedInto":"RD-001"}]}\n```'
  )
  assert.equal(selfMerge.parsed, false)
  assert.ok(selfMerge.error?.toLowerCase().includes('self-merge'))

  const cycleMerge = parseLeadConfirmationMarkdown(
    '```reviewdock-lead-confirmation\n{"round":1,"decisions":[{"issueId":"RD-001","decision":"merged","mergedInto":"RD-002"},{"issueId":"RD-002","decision":"merged","mergedInto":"RD-001"}]}\n```'
  )
  assert.equal(cycleMerge.parsed, false)
  assert.ok(cycleMerge.error?.toLowerCase().includes('cycle'))

  const missingTarget = parseLeadConfirmationMarkdown(
    '```reviewdock-lead-confirmation\n{"round":1,"decisions":[{"issueId":"RD-001","decision":"merged"}]}\n```'
  )
  assert.equal(missingTarget.parsed, false)

  const invalidRank = parseLeadConfirmationMarkdown(
    '```reviewdock-lead-confirmation\n{"round":1,"decisions":[{"issueId":"RD-001","decision":"confirmed","rank":0}]}\n```'
  )
  assert.equal(invalidRank.parsed, false)

  // End-to-end run with 3 separate findings that represent root cause + 2 symptoms (transitive chain RD-003 -> RD-002 -> RD-001)
  const reqId = `lead-merge-e2e-${randomUUID()}`
  runMultiAgentReview({
    config: cfg,
    workspace: mkWorkspace(repoDir, 'ws-lead'),
    catalog,
    clientRequestId: reqId,
    execute: makeOrchestratedExec(),
    now: new Date(Date.now() - 10_000)
  })
  let run = await waitForSettled(reqId)
  fs.writeFileSync(
    path.join(run.reportDir, 'codex-review.md'),
    mkCodeReport(1, [
      { severity: 'high', file: 'src/auth.ts', line: 10, title: 'Missing auth token validation', evidence: 'empty token accepted' }
    ])
  )
  fs.writeFileSync(
    path.join(run.reportDir, 'claude-review.md'),
    mkCodeReport(1, [
      { severity: 'high', file: 'src/session.ts', line: 42, title: 'Unauthenticated session created', evidence: 'caller passes empty token' }
    ])
  )
  fs.writeFileSync(
    path.join(run.reportDir, 'devin-review.md'),
    mkCodeReport(1, [
      { severity: 'medium', file: 'src/profile.ts', line: 88, title: 'Profile API returns 500 on empty token', evidence: 'downstream of empty session' }
    ])
  )
  const preOut = JSON.parse(execFileSync('node', [path.join(run.reportDir, 'prepare-triage.mjs')], { encoding: 'utf8' }))
  assert.equal(preOut.totalCount, 3)
  const idRoot = preOut.issues.find((i: { file?: string }) => i.file === 'src/auth.ts').issueId
  const idMid = preOut.issues.find((i: { file?: string }) => i.file === 'src/session.ts').issueId
  const idLeaf = preOut.issues.find((i: { file?: string }) => i.file === 'src/profile.ts').issueId

  // 1) Dangling mergedInto target (RD-999 does not exist) -> MUST fail-closed (ok=false, INCOMPLETE)!
  fs.writeFileSync(
    path.join(run.reportDir, LEAD_CONFIRMATION_FILENAME),
    [
      '# Lead Curation',
      '```reviewdock-lead-confirmation',
      JSON.stringify({
        round: 1,
        leadSlotId: 'codex',
        summary: 'Invalid merge target test',
        decisions: [
          { issueId: idRoot, decision: 'confirmed', severity: 'high', rank: 1 },
          { issueId: idMid, decision: 'merged', mergedInto: 'RD-999', reason: 'Nonexistent target' }
        ]
      }, null, 2),
      '```'
    ].join('\n')
  )
  const badTriage = JSON.parse(execFileSync('node', [path.join(run.reportDir, 'prepare-triage.mjs'), '--apply-lead'], { encoding: 'utf8' }))
  assert.equal(badTriage.ok, false)
  assert.equal(badTriage.leadConfirmationStatus, 'unparsed')
  run = reconcileRunStatus(reqId)!
  assert.equal(run.leadConfirmation?.phase, 'unparsed')
  assert.equal(run.gate?.verdict, 'INCOMPLETE')
  assert.equal(run.gate?.reason, 'leadConfirmationUnparsed')

  // 2) Valid transitive chain: idLeaf -> idMid -> idRoot, plus revisedTitle/revisedSummary/recommendedFix
  fs.writeFileSync(
    path.join(run.reportDir, LEAD_CONFIRMATION_FILENAME),
    [
      '# Lead Curation',
      '```reviewdock-lead-confirmation',
      JSON.stringify({
        round: 1,
        leadSlotId: 'codex',
        summary: 'Consolidated 2 downstream symptoms into root cause auth validation.',
        priorityOrder: [idRoot],
        decisions: [
          {
            issueId: idRoot,
            decision: 'confirmed',
            severity: 'high',
            rank: 1,
            revisedTitle: 'Root cause: reject empty auth token at ingress',
            revisedSummary: 'Single guard in checkAuth prevents downstream session & profile failures.',
            recommendedFix: 'Validate non-empty token in src/auth.ts:10 before creating session.',
            reason: 'Root cause verified across all 3 reports'
          },
          { issueId: idMid, decision: 'merged', mergedInto: idRoot, reason: 'Downstream symptom of missing auth guard' },
          { issueId: idLeaf, decision: 'merged', mergedInto: idMid, reason: 'Transitive symptom via empty session' }
        ]
      }, null, 2),
      '```'
    ].join('\n')
  )
  const postOut = JSON.parse(execFileSync('node', [path.join(run.reportDir, 'prepare-triage.mjs'), '--apply-lead'], { encoding: 'utf8' }))
  assert.equal(postOut.ok, true)
  assert.equal(postOut.leadConfirmationStatus, 'confirmed')
  assert.equal(postOut.blockingCount, 1, 'Merged duplicates excluded from active blocking count')
  assert.equal(postOut.pendingBlockingCount, 1)
  assert.equal(postOut.leadConfirmation.mergedCount, 2)
  assert.equal(postOut.proposerFixQueue.length, 1, 'Only root owner slot enters proposerFixQueue')
  assert.equal(postOut.proposerFixQueue[0].slotId, 'codex')
  assert.deepEqual(postOut.proposerFixQueue[0].issueIds, [idRoot])

  run = reconcileRunStatus(reqId)!
  assert.equal(run.leadConfirmation?.phase, 'confirmed')
  assert.equal(run.leadConfirmation?.mergedCount, 2)
  assert.equal(run.fixHandoff?.phase, 'fixing', 'Lead confirmation with 1 canonical blocker automatically enters proposer-sequential fix phase')
  assert.deepEqual(run.fixHandoff?.queue?.map(s => ({ slotId: s.slotId ?? s.agent, ownedIssueIds: s.ownedIssueIds })), [{ slotId: 'codex', ownedIssueIds: [idRoot] }])
  assert.equal(evaluateGate({ ...run, fixHandoff: undefined }).verdict, 'BLOCKED')
  assert.equal(run.gate?.blocking, 1)
  const ledger = readFindingsLedger(run.reportDir)!
  const rootEntry = ledger.entries.find(e => e.issueId === idRoot)!
  const midEntry = ledger.entries.find(e => e.issueId === idMid)!
  const leafEntry = ledger.entries.find(e => e.issueId === idLeaf)!
  assert.equal(rootEntry.title, 'Root cause: reject empty auth token at ingress')
  assert.equal(rootEntry.leadRevisedSummary, 'Single guard in checkAuth prevents downstream session & profile failures.')
  assert.equal(rootEntry.leadRecommendedFix, 'Validate non-empty token in src/auth.ts:10 before creating session.')
  assert.deepEqual(rootEntry.sources.slice().sort(), ['claude', 'codex', 'devin'], 'Canonical entry absorbs all merged sources')
  assert.deepEqual(rootEntry.mergedFrom?.slice().sort(), [idMid, idLeaf].sort(), 'Transitive chain collapses cleanly to root')
  assert.equal(midEntry.mergedInto, idRoot)
  assert.equal(leafEntry.mergedInto, idRoot, 'Transitive leaf collapses directly to canonical root')

  // 3) Merging into a canonical finding declared in addedFindings works cleanly!
  fs.writeFileSync(
    path.join(run.reportDir, LEAD_CONFIRMATION_FILENAME),
    [
      '# Lead Curation With Synthesized Canonical Root',
      '```reviewdock-lead-confirmation',
      JSON.stringify({
        round: 1,
        leadSlotId: 'codex',
        summary: 'Synthesized canonical RD-010 root cause.',
        decisions: [
          { issueId: idRoot, decision: 'merged', mergedInto: 'RD-010', reason: 'Subsumed by RD-010' },
          { issueId: idMid, decision: 'merged', mergedInto: 'RD-010', reason: 'Subsumed by RD-010' },
          { issueId: idLeaf, decision: 'merged', mergedInto: 'RD-010', reason: 'Subsumed by RD-010' }
        ],
        addedFindings: [
          {
            issueId: 'RD-010',
            severity: 'high',
            rank: 1,
            file: 'src/auth.ts',
            line: 1,
            title: 'Unified ingress auth pipeline missing',
            evidence: 'Auth check bypassed across ingress handlers'
          }
        ]
      }, null, 2),
      '```'
    ].join('\n')
  )
  const synthOut = JSON.parse(execFileSync('node', [path.join(run.reportDir, 'prepare-triage.mjs'), '--apply-lead'], { encoding: 'utf8' }))
  assert.equal(synthOut.ok, true)
  assert.equal(synthOut.blockingCount, 1)
  assert.deepEqual(synthOut.proposerFixQueue[0].issueIds, ['RD-010'])
}))

// ── 10. Lead Curation: Re-Ranking, Severity Upgrades & Downgrades, Pruning Categories, Fix-Queue Order, Summary & Backward Compat ──
test('Lead Curation Re-Ranking, Severity Upgrades/Downgrades, Pruning Categories, Fix-Queue Order, Summary (EN/ZH), and Legacy Payload Compatibility', isolated(async (dir) => {
  const repoDir = path.join(dir, 'repo')
  initGitRepo(repoDir)
  const catalog = discoverCatalog(true)
  const cfg = createDefaultConfig()
  cfg.reviewers = ['codex', 'claude']
  cfg.leadReviewer = 'codex'
  cfg.reviewPolicy.autoFixAndReReview = true
  cfg.reviewPolicy.fixWithReviewer = true
  cfg.reviewPolicy.allowDirectFixAndReReview = true

  const reqId = `lead-curation-full-${randomUUID()}`
  runMultiAgentReview({
    config: cfg,
    workspace: mkWorkspace(repoDir, 'ws-lead'),
    catalog,
    clientRequestId: reqId,
    execute: makeOrchestratedExec(),
    now: new Date(Date.now() - 10_000)
  })
  let run = await waitForSettled(reqId)
  // Codex reports 2 blockers (RD-001 high, RD-002 medium) and 1 low (RD-003 low -> Lead will UPGRADE to High & rank #1!).
  // Claude reports 2 blockers (RD-004 high -> Lead will PRUNE as unreasonable-change, RD-005 medium -> Lead will PRUNE as over-engineering)
  // and 1 blocker (RD-006 high -> Lead will DOWNGRADE to Low).
  fs.writeFileSync(
    path.join(run.reportDir, 'codex-review.md'),
    mkCodeReport(1, [
      { severity: 'high', file: 'src/a.ts', line: 10, title: 'Secondary cache race', evidence: 'stale read on concurrent update' },
      { severity: 'medium', file: 'src/b.ts', line: 20, title: 'Retry backoff missing', evidence: 'tight retry loop' },
      { severity: 'low', file: 'src/auth.ts', line: 5, title: 'Token signature skip on fallback', evidence: 'fallback branch skips verify()' }
    ])
  )
  fs.writeFileSync(
    path.join(run.reportDir, 'claude-review.md'),
    mkCodeReport(1, [
      { severity: 'high', file: 'src/c.ts', line: 30, title: 'Rewrite whole parser in custom FSM', evidence: 'speculative perf tweak' },
      { severity: 'medium', file: 'src/d.ts', line: 40, title: 'Introduce abstract factory DI container', evidence: 'only 1 implementation exists' },
      { severity: 'high', file: 'src/e.ts', line: 50, title: 'Log wording inconsistent', evidence: 'minor log text difference' }
    ])
  )
  const preOut = JSON.parse(execFileSync('node', [path.join(run.reportDir, 'prepare-triage.mjs')], { encoding: 'utf8' }))
  const byFile = (f: string) => preOut.issues.find((i: { file?: string }) => i.file === f).issueId as string
  const idRace = byFile('src/a.ts')
  const idRetry = byFile('src/b.ts')
  const idTokenLow = byFile('src/auth.ts')
  const idUnreasonable = byFile('src/c.ts')
  const idOverEng = byFile('src/d.ts')
  const idDowngraded = byFile('src/e.ts')

  fs.writeFileSync(
    path.join(run.reportDir, LEAD_CONFIRMATION_FILENAME),
    [
      '# Lead Curation Report',
      '```reviewdock-lead-confirmation',
      JSON.stringify({
        round: 1,
        leadSlotId: 'codex',
        summary: 'Upgraded token bypass to #1 High; ranked backoff #2 before cache race #3; pruned 2 unreasonable suggestions and downgraded 1 log nit.',
        priorityOrder: [idTokenLow, idRetry, idRace],
        decisions: [
          { issueId: idTokenLow, decision: 'upgraded', severity: 'high', rank: 1, reason: 'Actual auth bypass when fallback triggers' },
          { issueId: idRetry, decision: 'confirmed', severity: 'medium', rank: 2, reason: 'Root cause of retry storm' },
          { issueId: idRace, decision: 'confirmed', severity: 'high', rank: 3, reason: 'Confirmed race after backoff fixed' },
          { issueId: idUnreasonable, decision: 'rejected', rejectionCategory: 'unreasonable-change', reason: 'Unnecessary high-risk rewrite of working parser' },
          { issueId: idOverEng, decision: 'rejected', rejectionCategory: 'over-engineering', reason: 'DI container adds complexity for single implementation' },
          { issueId: idDowngraded, decision: 'downgraded', severity: 'low', reason: 'Cosmetic log wording only' }
        ]
      }, null, 2),
      '```'
    ].join('\n')
  )

  const postOut = JSON.parse(execFileSync('node', [path.join(run.reportDir, 'prepare-triage.mjs'), '--apply-lead'], { encoding: 'utf8' }))
  assert.equal(postOut.ok, true)
  assert.equal(postOut.blockingCount, 3, 'Upgraded Low->High enters blocking; pruned & downgraded leave blocking')
  assert.deepEqual(postOut.priorityOrder, [idTokenLow, idRetry, idRace])
  // Proposer fix queue: ONLY codex has actionable blockers, and its worklist is strictly in Lead #1, #2, #3 order!
  assert.equal(postOut.proposerFixQueue.length, 1, 'Claude had only pruned/downgraded items -> excluded from fix queue')
  assert.equal(postOut.proposerFixQueue[0].slotId, 'codex')
  assert.deepEqual(postOut.proposerFixQueue[0].issueIds, [idTokenLow, idRetry, idRace], 'Proposer fix worklist follows Lead rank #1 -> #2 -> #3')

  run = reconcileRunStatus(reqId)!
  assert.equal(run.fixHandoff?.phase, 'fixing', 'Upgraded Low->High enters proposer-sequential fix queue automatically')
  assert.deepEqual(run.fixHandoff?.queue?.map(s => ({ slotId: s.slotId ?? s.agent, ownedIssueIds: s.ownedIssueIds })), [{ slotId: 'codex', ownedIssueIds: [idTokenLow, idRetry, idRace] }])
  assert.equal(evaluateGate({ ...run, fixHandoff: undefined }).verdict, 'BLOCKED')
  assert.equal(run.gate?.high, 2, '2 High (1 upgraded + 1 confirmed)')
  assert.equal(run.gate?.medium, 1, '1 Medium confirmed')
  assert.equal(run.gate?.low, 1, '1 Low (downgraded from High)')
  assert.equal(run.leadConfirmation?.upgradedCount, 1)
  assert.equal(run.leadConfirmation?.prunedUnreasonableCount, 2)

  const ledger = readFindingsLedger(run.reportDir)!
  // Active entries ordered by leadRank #1, #2, #3 first!
  assert.deepEqual(ledger.entries.slice(0, 3).map(e => e.issueId), [idTokenLow, idRetry, idRace])
  assert.equal(ledger.entries[0].originalSeverity, 'low')
  assert.equal(ledger.entries[0].severity, 'high')
  assert.equal(ledger.entries[0].leadRank, 1)
  const downgradedEntry = ledger.entries.find(e => e.issueId === idDowngraded)!
  assert.equal(downgradedEntry.originalSeverity, 'high')
  assert.equal(downgradedEntry.severity, 'low')
  const prunedEntry = ledger.entries.find(e => e.issueId === idUnreasonable)!
  assert.equal(prunedEntry.leadRejectionCategory, 'unreasonable-change')

  // Summary & HISTORY.md (EN + ZH-CN) render priority order, severity recalibration, and distinct pruning categories
  const enDocs = writeRunSummaryArtifacts(run, 'en')
  const enSummary = fs.readFileSync(enDocs.summaryDocPath, 'utf8')
  const enHistory = fs.readFileSync(enDocs.historyDocPath, 'utf8')
  assert.ok(enSummary.indexOf(`#1 · \`${idTokenLow}\``) < enSummary.indexOf(`#2 · \`${idRetry}\``))
  assert.ok(enSummary.indexOf(`#2 · \`${idRetry}\``) < enSummary.indexOf(`#3 · \`${idRace}\``))
  assert.ok(enSummary.includes('Low → High'), 'Summary renders severity upgrade Low → High')
  assert.ok(enSummary.includes('High → Low'), 'Summary renders severity downgrade High → Low')
  assert.ok(enSummary.includes('Pruned · Unreasonable change'), 'Summary distinguishes unreasonable change pruning')
  assert.ok(enSummary.includes('Pruned · Over-engineering'), 'Summary distinguishes over-engineering pruning')
  assert.ok(enHistory.includes('Low → High') && enHistory.includes(`#1 · \`${idTokenLow}\``))

  const zhSummary = buildRunSummaryMarkdown(run, 'zh')
  assert.ok(zhSummary.includes('已裁剪 · 不合理改动'))
  assert.ok(zhSummary.includes('已裁剪 · 过度设计'))
  assert.ok(zhSummary.includes('Lead 已升级'))

  // Backward compatibility: legacy reviewdock-lead-confirmation without rank/mergedInto/rejectionCategory parses & applies cleanly
  const legacyParsed = parseLeadConfirmationMarkdown(
    '```reviewdock-lead-confirmation\n{"round":1,"leadSlotId":"codex","summary":"Legacy OK","decisions":[{"issueId":"RD-001","decision":"confirmed","severity":"high"},{"issueId":"RD-002","decision":"rejected","reason":"fp"},{"issueId":"RD-003","decision":"downgraded","severity":"low"}]}\n```'
  )
  assert.equal(legacyParsed.parsed, true)
  assert.equal(legacyParsed.items.length, 3)
  assert.equal(legacyParsed.priorityOrder, undefined)
}))

// ── 11. Round 2+ Code-Mode Fix-Diff Audit & Architecture-Mode Curation Spec (POSIX + Windows) ──
test('Lead Curation Specs: Round 2+ Code Mode includes mandatory fix-diff unreasonable-edit audit (POSIX & Win32); Architecture Mode includes consolidation, ranking, and pruned proposals', isolated(async (dir) => {
  const repoDir = path.join(dir, 'repo')
  initGitRepo(repoDir)
  const catalog = discoverCatalog(true)

  const codeCfg = createDefaultConfig()
  codeCfg.reviewers = ['codex', 'claude']
  codeCfg.leadReviewer = 'codex'
  codeCfg.reviewPolicy.autoFixAndReReview = true
  codeCfg.reviewPolicy.allowDirectFixAndReReview = true
  codeCfg.reviewPolicy.fixWithReviewer = false

  const reqCode = `lead-spec-r2-${randomUUID()}`
  runMultiAgentReview({
    config: codeCfg,
    workspace: mkWorkspace(repoDir, 'ws-lead'),
    catalog,
    clientRequestId: reqCode,
    execute: makeOrchestratedExec(),
    now: new Date(Date.now() - 10_000)
  })
  const runR1 = await waitForSettled(reqCode)
  const runR2: CrReviewLaunchResult = { ...structuredClone(runR1), round: 2 }

  for (const plat of ['darwin', 'win32'] as const) {
    const specR2 = buildCoordinatorSpecMarkdown(runR2, codeCfg, catalog, 'en', { platform: plat })
    assert.ok(specR2.includes('Round 2 Fix-Diff & Unreasonable-Edit Audit (MANDATORY)'), `Missing R2 fix-diff audit on ${plat}`)
    assert.ok(specR2.includes('fix-*.patch') && specR2.includes('git diff'), `Missing diff/patch audit instructions on ${plat}`)
    assert.ok(specR2.includes('mergedInto') && specR2.includes('priorityOrder') && specR2.includes('rejectionCategory'), `Missing curation schema fields on ${plat}`)
    assert.ok(specR2.includes('unreasonable-change'), `Missing unreasonable-change category on ${plat}`)
  }

  const archCfg = createDefaultConfig()
  archCfg.reviewMode = 'architecture'
  archCfg.reviewers = ['codex', 'claude']
  archCfg.leadReviewer = 'codex'
  archCfg.reviewPolicy.maxRounds = 2
  const reqArch = `lead-spec-arch-${randomUUID()}`
  runMultiAgentReview({
    config: archCfg,
    workspace: mkWorkspace(repoDir, 'ws-lead'),
    catalog,
    mode: 'architecture',
    clientRequestId: reqArch,
    execute: makeOrchestratedExec(),
    now: new Date(Date.now() - 10_000)
  })
  const runArch = await waitForSettled(reqArch)
  const archSpec = buildCoordinatorSpecMarkdown(runArch, archCfg, catalog, 'en')
  assert.ok(archSpec.includes('Pruned / Rejected Proposals'))
  assert.ok(archSpec.includes('priorityOrder') && archSpec.includes('mergedInto') && archSpec.includes('rejectionCategory'))
}))
