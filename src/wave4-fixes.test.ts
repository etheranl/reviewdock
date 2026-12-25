import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { discoverCatalog } from './catalog'
import { createDefaultConfig } from './config'
import { tryAcquireExclusiveLock } from './lock'
import type { CrReviewLaunchResult } from './protocol'
import {
  assessReportFileReadiness,
  buildStopSingleLinePrompt,
  buildWindowsCmdCommandLine,
  escapeWindowsCmdArg,
  finalizeRunLifecycle,
  getRunStatus,
  isReportActivelyBeingWritten,
  latestWorkspaceRun,
  mutateRunMeta,
  needsPostReviewFinalization,
  probeRunLiveStates,
  pruneOldRunsInBucket,
  reapplyFixerPatch,
  reconcileExternalRunState,
  reconcileRunStatus,
  revertFixerPatch,
  runMultiAgentReview,
  writeCoordinatorState
} from './review-runner'
import { DEFAULT_MAX_RUNS_PER_PROJECT, resolveMaxRunsPerProject } from './runner/paths'
import * as main from './worker'

const ENV_KEYS = [
  'CR_MODEL_SWITCHER_CONFIG_PATH',
  'CR_MODEL_SWITCHER_REPORTS_DIR',
  'CR_MODEL_SWITCHER_ORCA_BIN',
  'CR_MODEL_SWITCHER_FIX_IDLE_GRACE_MS',
  'CR_MODEL_SWITCHER_FIX_STALE_MS',
  'CR_MODEL_SWITCHER_PROBE_FRESHNESS_MS',
  'CR_MODEL_SWITCHER_LIVE_WORKING_WINDOW_MS',
  'CR_MODEL_SWITCHER_REPORT_STABILITY_MS',
  'CR_MODEL_SWITCHER_RUN_MAX_AGE_MS',
  'CR_MODEL_SWITCHER_RUN_IDLE_STALL_MS',
  'CR_MODEL_SWITCHER_LIVE_PROBE_TTL_MS',
  'CR_MODEL_SWITCHER_ACTIVE_WATCH_MS',
  'CR_MODEL_SWITCHER_STALLED_WATCH_MS',
  'CR_MODEL_SWITCHER_STALLED_WATCH_MAX_MS',
  'REVIEWDOCK_MAX_RUNS_PER_PROJECT',
  'CR_MODEL_SWITCHER_SKIP_DISCOVERY'
] as const

async function isolated(fn: (dir: string) => Promise<void> | void) {
  const dir = fs.mkdtempSync(path.join(os.homedir(), '.cr-w4-test-'))
  const saved = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]))
  process.env.CR_MODEL_SWITCHER_CONFIG_PATH = path.join(dir, 'cr-models.json')
  process.env.CR_MODEL_SWITCHER_REPORTS_DIR = path.join(dir, 'reports')
  process.env.CR_MODEL_SWITCHER_ORCA_BIN = path.join(dir, 'missing-orca')
  process.env.CR_MODEL_SWITCHER_REPORT_STABILITY_MS = '0'
  process.env.CR_MODEL_SWITCHER_LIVE_PROBE_TTL_MS = '0'
  process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY = '1'
  try {
    await fn(dir)
  } finally {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

function mkWorkspace(dir: string, workspaceId = 'id:ws-wave4-1') {
  return {
    workspaceId,
    path: dir,
    displayName: path.basename(dir),
    project: path.basename(dir),
    branch: 'main',
    kind: 'worktree' as const,
    hostId: 'local'
  }
}

function initGitRepo(proj: string, files: Record<string, string>) {
  fs.mkdirSync(proj, { recursive: true })
  const git = (...args: string[]) => execFileSync('git', ['-C', proj, ...args], { encoding: 'utf8' }).trim()
  git('init', '-b', 'main')
  git('config', 'user.name', 'tester')
  git('config', 'user.email', 'tester@example.invalid')
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(proj, rel)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, content)
  }
  git('add', '.')
  git('commit', '-qm', 'init')
  return git
}

function okReply(extra: Record<string, unknown> = {}) {
  return JSON.stringify({
    ok: true,
    result: {
      operationId: `op_${randomUUID().slice(0, 8)}`,
      outcome: { kind: 'structured', handle: `orca_session_id:w4-${randomUUID().slice(0, 8)}` },
      prompt: { outcome: 'journaled' },
      ...extra
    }
  })
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

// ── R2-M1: External R2+ coordinator-state.json decision='fixed' backfills changedFiles so Undo/Reapply succeeds ──
test('R2-M1: external round projected from coordinator-state.json hydrates changedFiles from fix-summary and supports Undo/Reapply', async () => isolated(async (dir) => {
  const proj = path.join(dir, 'repo-r2m1')
  initGitRepo(proj, { 'src/app.ts': 'export const value = 1\n' })
  const ws = mkWorkspace(proj)

  const cfg = createDefaultConfig()
  cfg.reviewers = ['codex', 'devin']
  cfg.reviewPolicy.allowDirectFixAndReReview = true
  cfg.reviewPolicy.fixWithReviewer = true
  cfg.reviewPolicy.maxRounds = 3

  const r1 = await new Promise<CrReviewLaunchResult>(resolve =>
    runMultiAgentReview({
      workspace: ws,
      config: cfg,
      catalog: discoverCatalog(true),
      clientRequestId: `req_r2m1_${randomUUID().slice(0, 12)}`,
      dispatchMode: 'orchestrated',
      onSettled: resolve,
      execute: async (_bin, args) => {
        if (args[0] === 'terminal' && args[1] === 'list') return { stdout: JSON.stringify({ ok: true, result: { terminals: [], visualLayouts: [] } }), stderr: '' }
        if (args[0] === 'agent' && args[1] === 'list') return { stdout: JSON.stringify({ ok: true, result: { agents: [] } }), stderr: '' }
        return { stdout: okReply(), stderr: '' }
      }
    })
  )
  // Finish R1 reports & fix so R1 has a valid .fix-tree-cursor.txt
  fs.writeFileSync(r1.launched[0].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n- H1\n')
  fs.writeFileSync(r1.launched[1].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nOK\n')
  reconcileRunStatus(r1.clientRequestId)
  fs.writeFileSync(path.join(proj, 'src/app.ts'), 'export const value = 2\n')
  fs.writeFileSync(
    path.join(r1.reportDir, 'fix-summary-codex.md'),
    '<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":1,"testsPassed":true,"changedFiles":["src/app.ts"]} -->\nFixed R1.\n'
  )
  reconcileRunStatus(r1.clientRequestId)

  // Coordinator starts external R2 directory without run-meta.json, edits src/app.ts again,
  // and writes BOTH coordinator-state.json (decision: "fixed") AND fix-summary-codex.md before first poll!
  const bucketDir = path.dirname(r1.reportDir)
  const r2Stamp = new Date(Date.now() + 60_000).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
  const r2Dir = path.join(bucketDir, `${r2Stamp}-r2`)
  fs.mkdirSync(r2Dir, { mode: 0o700 })
  fs.writeFileSync(path.join(r2Dir, 'codex-review.md'), '<!-- reviewdock-summary {"round":2,"verdict":"BLOCKED","high":0,"medium":1,"low":0,"info":0} -->\n- M1\n')
  fs.writeFileSync(path.join(r2Dir, 'devin-review.md'), '<!-- reviewdock-summary {"round":2,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nOK\n')
  fs.writeFileSync(path.join(proj, 'src/app.ts'), 'export const value = 3\n')
  fs.writeFileSync(
    path.join(r2Dir, 'fix-summary-codex.md'),
    '<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":1,"testsPassed":true,"changedFiles":["src/app.ts"]} -->\nFixed R2.\n'
  )
  writeCoordinatorState(r2Dir, {
    schemaVersion: 1,
    runId: path.basename(r2Dir),
    round: 2,
    maxRounds: 3,
    projectDir: proj,
    previousRunId: r1.runId,
    phase: 'verifying',
    decision: 'fixed',
    expectedReviewers: ['codex', 'devin'],
    fixSummaryPath: 'fix-summary-codex.md',
    updatedAt: Date.now()
  })

  // Layer A: pure read-only synthesis already hydrates changedFiles/filesChanged/testsPassed
  const synth = latestWorkspaceRun(ws, 3)!
  assert.equal(synth.runId, path.basename(r2Dir))
  assert.equal(synth.fixHandoff?.queue?.[0]?.phase, 'fixed')
  assert.deepEqual(synth.fixHandoff?.queue?.[0]?.changedFiles, ['src/app.ts'])
  assert.equal(synth.fixHandoff?.queue?.[0]?.filesChanged, 1)
  assert.equal(synth.fixHandoff?.queue?.[0]?.testsPassed, true)

  // Layer B: reconcileExternalRunState captures fix-codex.patch AND preserves changedFiles;
  // also verify backfilling an older sidecar that lacked changedFiles.
  const reconciled = reconcileExternalRunState(synth)
  const step = reconciled.fixHandoff?.queue?.[0]
  assert.ok(step?.patchPath && fs.existsSync(step.patchPath), 'R2 patch must be captured')
  assert.deepEqual(step?.changedFiles, ['src/app.ts'])

  // Simulate legacy sidecar missing changedFiles -> reconcileExternalRunState must backfill it
  const sidecarPath = path.join(r2Dir, '.external-state.json')
  const legacySidecar = JSON.parse(fs.readFileSync(sidecarPath, 'utf8'))
  delete legacySidecar.fixHandoff.queue[0].changedFiles
  delete legacySidecar.fixHandoff.queue[0].filesChanged
  fs.writeFileSync(sidecarPath, JSON.stringify(legacySidecar, null, 2))
  const backfilled = reconcileExternalRunState(latestWorkspaceRun(ws, 3)!)
  assert.deepEqual(backfilled.fixHandoff?.queue?.[0]?.changedFiles, ['src/app.ts'], 'missing changedFiles must be backfilled from fix-summary')
  assert.equal(backfilled.fixHandoff?.queue?.[0]?.filesChanged, 1)

  // Undo & Reapply must succeed cleanly on the R2 external round!
  const reverted = revertFixerPatch({ clientRequestId: backfilled.clientRequestId, agent: 'codex', fallbackRun: backfilled })
  assert.equal(reverted.reverted, true, `Undo should succeed, got error: ${reverted.error}`)
  assert.equal(fs.readFileSync(path.join(proj, 'src/app.ts'), 'utf8'), 'export const value = 2\n')

  const reapplied = reapplyFixerPatch({ clientRequestId: backfilled.clientRequestId, agent: 'codex', fallbackRun: reverted.run })
  assert.equal(reapplied.reapplied, true, `Reapply should succeed, got error: ${reapplied.error}`)
  assert.equal(fs.readFileSync(path.join(proj, 'src/app.ts'), 'utf8'), 'export const value = 3\n')
}))

// ── R2-M2: Fix-phase watchdog anti-false-positive (stale idleSince, active working) & recovery from watchdog-halted ──
test('R2-M2: fix watchdog avoids false positives on stale idleSince/working probes and recovers when real fix artifacts arrive', async () => isolated(async (dir) => {
  const proj = path.join(dir, 'repo-r2m2')
  initGitRepo(proj, { 'src/calc.ts': 'export const n = 1\n' })
  const ws = mkWorkspace(proj)
  const cfg = createDefaultConfig()
  cfg.reviewers = ['codex', 'devin']
  cfg.reviewPolicy.allowDirectFixAndReReview = true
  cfg.reviewPolicy.fixWithReviewer = true
  cfg.reviewPolicy.maxRounds = 3

  const run = await new Promise<CrReviewLaunchResult>(resolve =>
    runMultiAgentReview({
      workspace: ws,
      config: cfg,
      catalog: discoverCatalog(true),
      clientRequestId: `req_r2m2_${randomUUID().slice(0, 12)}`,
      dispatchMode: 'orchestrated',
      onSettled: resolve,
      execute: async (_bin, args) => {
        if (args[0] === 'terminal' && args[1] === 'list') return { stdout: JSON.stringify({ ok: true, result: { terminals: [], visualLayouts: [] } }), stderr: '' }
        if (args[0] === 'agent' && args[1] === 'list') return { stdout: JSON.stringify({ ok: true, result: { agents: [] } }), stderr: '' }
        return { stdout: okReply(), stderr: '' }
      }
    })
  )
  // Bind explicit coordinator handle so probeRunLiveStates can query it
  mutateRunMeta(run.reportDir, (disk) => {
    if (disk.coordinator) disk.coordinator.handle = 'orca_session_id:coord-r2m2'
    return true
  })
  fs.writeFileSync(run.launched[0].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n- H1\n')
  fs.writeFileSync(run.launched[1].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nOK\n')
  fs.writeFileSync(path.join(run.reportDir, 'codex-cross-review.md'), '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n```reviewdock-cross-review\n{"round":1,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n')
  fs.writeFileSync(path.join(run.reportDir, 'devin-cross-review.md'), '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\n```reviewdock-cross-review\n{"round":1,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n')
  const fixing = reconcileRunStatus(run.clientRequestId)!
  assert.equal(fixing.fixHandoff?.phase, 'fixing')

  // Case A: Stale idleSince (panel hidden / probe timed out past probeFreshMs) MUST NOT trip idleTimedOut
  process.env.CR_MODEL_SWITCHER_FIX_IDLE_GRACE_MS = '40'
  process.env.CR_MODEL_SWITCHER_PROBE_FRESHNESS_MS = '40'
  process.env.CR_MODEL_SWITCHER_FIX_STALE_MS = '60000'
  const past = Date.now() - 500
  mutateRunMeta(run.reportDir, (disk) => {
    // M-2: Under reviewer-delegated fixes (fixerRole='reviewer'), the idle watchdog probes the
    // fixer's own launchRef (never coordinator.handle). Bind the fixer step's own handle here.
    disk.fixHandoff!.launchRef = 'orca_session_id:fixer-r2m2'
    if (disk.fixHandoff!.queue?.[0]) disk.fixHandoff!.queue[0].launchRef = 'orca_session_id:fixer-r2m2'
    disk.fixHandoff!.idleSince = past
    disk.fixHandoff!.idleCheckedAt = past
    return true
  })
  const notHaltedByStaleIdle = reconcileRunStatus(run.clientRequestId)!
  assert.equal(notHaltedByStaleIdle.fixHandoff?.phase, 'fixing', 'stale idleSince without a fresh probe must not halt fixing')

  // Next single 'done' probe after the blind gap resets idleSince instead of halting immediately
  const afterGapProbe = (await probeRunLiveStates(notHaltedByStaleIdle, async () => ({
    stdout: JSON.stringify({ ok: true, result: { places: [{ state: 'done', updatedAt: Date.now() }] } }),
    stderr: ''
  })))!
  assert.equal(afterGapProbe.fixHandoff?.phase, 'fixing', 'first done observation after unmonitored gap must reset idleSince')
  assert.ok((afterGapProbe.fixHandoff?.idleSince || 0) > past)

  // Case B: Active 'working' probe suppresses staleTimedOut even when dir file activity exceeds CR_MODEL_SWITCHER_FIX_STALE_MS
  process.env.CR_MODEL_SWITCHER_FIX_STALE_MS = '30'
  process.env.CR_MODEL_SWITCHER_LIVE_WORKING_WINDOW_MS = '60000'
  const workingRun = (await probeRunLiveStates(afterGapProbe, async () => ({
    stdout: JSON.stringify({ ok: true, result: { places: [{ state: 'working', updatedAt: Date.now() }] } }),
    stderr: ''
  })))!
  assert.equal(workingRun.fixHandoff?.idleSince, undefined, 'working probe clears idleSince')
  await sleep(60)
  const stillFixingWorking = reconcileRunStatus(run.clientRequestId)!
  assert.equal(stillFixingWorking.fixHandoff?.phase, 'fixing', 'active working probe must suppress staleTimedOut')

  // Case C: Continuous 'done' across idleGraceMs halts with haltSource='watchdog' -> later real fix-summary RECOVERS cleanly!
  process.env.CR_MODEL_SWITCHER_FIX_STALE_MS = '60000'
  process.env.CR_MODEL_SWITCHER_FIX_IDLE_GRACE_MS = '25'
  process.env.CR_MODEL_SWITCHER_PROBE_FRESHNESS_MS = '5000'
  const probeDone = async () => ({
    stdout: JSON.stringify({ ok: true, result: { places: [{ state: 'done', updatedAt: Date.now() }] } }),
    stderr: ''
  })
  const p1 = (await probeRunLiveStates(stillFixingWorking, probeDone))!
  await sleep(45)
  const halted = (await probeRunLiveStates(p1, probeDone))!
  assert.equal(halted.fixHandoff?.phase, 'halted')
  assert.equal(halted.fixHandoff?.haltSource, 'watchdog')
  assert.equal(halted.fixHandoff?.queue?.[0]?.haltSource, 'watchdog')

  // Now the coordinator finishes fixing and writes fix-summary-codex.md -> run MUST recover to fixApplied + capture patch!
  fs.writeFileSync(path.join(proj, 'src/calc.ts'), 'export const n = 2\n')
  fs.writeFileSync(
    path.join(run.reportDir, 'fix-summary-codex.md'),
    '<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":1,"testsPassed":true,"changedFiles":["src/calc.ts"]} -->\nRecovered fix.\n'
  )
  const recovered = reconcileRunStatus(run.clientRequestId)!
  assert.equal(recovered.fixHandoff?.phase, 'fixApplied', 'watchdog-halted run must recover to fixApplied once fix-summary arrives')
  assert.equal(recovered.fixHandoff?.haltSource, undefined)
  assert.equal(recovered.fixHandoff?.queue?.[0]?.phase, 'fixed')
  assert.ok(recovered.fixHandoff?.queue?.[0]?.patchPath, 'patch must be captured upon watchdog recovery')
  assert.deepEqual(recovered.fixHandoff?.queue?.[0]?.changedFiles, ['src/calc.ts'])

  // Case D: Coordinator-authored halt (haltSource='coordinator') must NOT be overwritten on subsequent reconcile
  const coordHaltRun = await new Promise<CrReviewLaunchResult>(resolve =>
    runMultiAgentReview({
      workspace: ws,
      config: cfg,
      catalog: discoverCatalog(true),
      clientRequestId: `req_r2m2_coord_${randomUUID().slice(0, 12)}`,
      dispatchMode: 'orchestrated',
      resetRound: true,
      onSettled: resolve,
      execute: async (_bin, args) => {
        if (args[0] === 'terminal' && args[1] === 'list') return { stdout: JSON.stringify({ ok: true, result: { terminals: [], visualLayouts: [] } }), stderr: '' }
        if (args[0] === 'agent' && args[1] === 'list') return { stdout: JSON.stringify({ ok: true, result: { agents: [] } }), stderr: '' }
        return { stdout: okReply(), stderr: '' }
      }
    })
  )
  fs.writeFileSync(coordHaltRun.launched[0].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n- H1\n')
  fs.writeFileSync(coordHaltRun.launched[1].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nOK\n')
  fs.writeFileSync(
    path.join(coordHaltRun.reportDir, 'coordinator-decision.json'),
    JSON.stringify({ decision: 'halted', round: 1, reason: 'Reviewers disagreed on API contract' })
  )
  const coordHalted = reconcileRunStatus(coordHaltRun.clientRequestId)!
  assert.equal(coordHalted.fixHandoff?.phase, 'halted')
  assert.equal(coordHalted.fixHandoff?.haltSource, 'coordinator')
  fs.writeFileSync(
    path.join(coordHaltRun.reportDir, 'fix-summary-codex.md'),
    '<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":1,"changedFiles":["src/calc.ts"]} -->\nShould not override explicit coordinator halt.\n'
  )
  const stillCoordHalted = reconcileRunStatus(coordHaltRun.clientRequestId)!
  assert.equal(stillCoordHalted.fixHandoff?.phase, 'halted', 'explicit coordinator halt must remain halted')
  assert.equal(stillCoordHalted.fixHandoff?.haltSource, 'coordinator')
}))

// ── L-1: Single-reviewer direct-dispatch zero-edit checks git worktree once, not on every poll ──
test('L-1: single-reviewer direct-fix with zero workspace edits records directFixPatchCheckedAt and skips repeat git snapshots', async () => isolated(async (dir) => {
  const proj = path.join(dir, 'repo-l1')
  initGitRepo(proj, { 'src/index.ts': 'export const ok = true\n' })
  const ws = mkWorkspace(proj)
  const cfg = createDefaultConfig()
  cfg.reviewers = ['codex']
  cfg.reviewPolicy.allowDirectFixAndReReview = true
  cfg.reviewPolicy.fixWithReviewer = true

  const run = await new Promise<CrReviewLaunchResult>(resolve =>
    runMultiAgentReview({
      workspace: ws,
      config: cfg,
      catalog: discoverCatalog(true),
      clientRequestId: `req_l1_${randomUUID().slice(0, 12)}`,
      dispatchMode: 'direct',
      onSettled: resolve,
      execute: async () => ({ stdout: okReply(), stderr: '' })
    })
  )
  // Legacy compat: new runs never emit single-reviewer-direct (reviewer-fix-needs-peer instead);
  // seed an old-style fixPlan to keep covering the singleDirectFix patch-snapshot read path.
  mutateRunMeta(run.reportDir, (disk) => {
    disk.fixPlan = {
      executor: 'reviewer',
      agent: 'codex',
      reason: 'single-reviewer-direct',
      autoFixRequested: true,
      fixWithReviewerRequested: true,
      hasIndependentReReview: false
    }
    disk.dispatchMode = 'direct'
    disk.allowDirectFixAndReReview = true
    return true
  })
  // Reviewer finishes with zero code changes
  fs.writeFileSync(run.launched[0].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nNo edits needed.\n')
  const first = reconcileRunStatus(run.clientRequestId)!
  assert.equal(first.launched[0].stage, 'reportReady')
  assert.equal(first.fixHandoff, undefined)
  assert.ok(typeof first.directFixPatchCheckedAt === 'number' && first.directFixPatchCheckedAt > 0, 'first reconcile must stamp directFixPatchCheckedAt')

  // Even if an unrelated edit happens later in the workspace while the report mtime hasn't changed,
  // subsequent reconcile polls must skip captureIncrementalFixPatch completely (no git add/write-tree).
  fs.writeFileSync(path.join(proj, 'src/index.ts'), 'export const ok = false\n')
  const second = reconcileRunStatus(run.clientRequestId)!
  assert.equal(second.revision, first.revision, 'subsequent poll must not re-run snapshot or mutate revision')
  assert.equal(second.fixHandoff, undefined)
  assert.equal(fs.existsSync(path.join(run.reportDir, 'fix-codex.patch')), false)
}))

// ── L-2: buildStopSingleLinePrompt passes run.maxRounds (number), never reportLang ──
test('L-2: buildStopSingleLinePrompt formats round/maxRounds properly across locales without leaking reportLang', () => {
  const run = { round: 2, maxRounds: 4 } as unknown as CrReviewLaunchResult
  const item = { agent: 'codex', reportPath: '/reports/codex-review.md' } as unknown as CrReviewLaunchResult['launched'][number]

  const en = buildStopSingleLinePrompt(item, run, 'en')
  assert.ok(en.includes('Round 2/4'), `expected Round 2/4, got: ${en}`)
  assert.equal(en.includes('English'), false)

  const zh = buildStopSingleLinePrompt(item, run, 'zh')
  assert.ok(zh.includes('第 2/4 轮'), `expected 第 2/4 轮, got: ${zh}`)
  assert.equal(zh.includes('Simplified Chinese'), false)

  const ja = buildStopSingleLinePrompt(item, run, 'ja')
  assert.ok(ja.includes('ラウンド 2/4'), `expected ラウンド 2/4, got: ${ja}`)
  assert.equal(ja.includes('Japanese'), false)
})

// ── L-3: Streaming report with line-1 summary header is held back within quiet window & protected from 45s force-stop ──
test('L-3: line-1 summary-header streaming report waits quiet window and defers 45s force worker-stop until quiet or done', async () => isolated(async (dir) => {
  process.env.CR_MODEL_SWITCHER_REPORT_STABILITY_MS = '5000'
  const reportPath = path.join(dir, 'codex-review.md')
  fs.writeFileSync(
    reportPath,
    '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n## Streaming body...\n'
  )
  const st = fs.lstatSync(reportPath)
  const nowMs = Date.now()

  // While reviewer is still working (not done/closed) and mtime is fresh -> NOT ready & actively being written!
  const workingReadiness = assessReportFileReadiness(reportPath, st, { liveState: 'working' }, nowMs)
  assert.equal(workingReadiness.ready, false)
  assert.equal(workingReadiness.activelyStreaming, true)
  assert.equal(isReportActivelyBeingWritten(reportPath, nowMs, { liveState: 'working' }), true)

  // Once reviewer is confirmed done -> ready immediately and no longer actively being written!
  const doneReadiness = assessReportFileReadiness(reportPath, st, { liveState: 'done' }, nowMs)
  assert.equal(doneReadiness.ready, true)
  assert.equal(isReportActivelyBeingWritten(reportPath, nowMs, { liveState: 'done' }), false)

  // Once quiet window elapses without writes -> ready & not actively being written!
  const laterMs = nowMs + 6000
  const quietReadiness = assessReportFileReadiness(reportPath, st, { liveState: 'working' }, laterMs)
  assert.equal(quietReadiness.ready, true)
  assert.equal(isReportActivelyBeingWritten(reportPath, laterMs, { liveState: 'working' }), false)

  // End-to-end finalizeRunLifecycle: fresh line-1 summary-header report defers 45s force worker-stop
  const proj = path.join(dir, 'proj-l3-e2e')
  fs.mkdirSync(proj)
  const ws = mkWorkspace(proj, 'id:ws-l3-e2e')
  const cfg = createDefaultConfig()
  cfg.reviewers = ['codex', 'devin']
  const run = await new Promise<CrReviewLaunchResult>(resolve =>
    runMultiAgentReview({
      workspace: ws,
      config: cfg,
      catalog: discoverCatalog(true),
      clientRequestId: `req_l3_e2e_${randomUUID().slice(0, 12)}`,
      dispatchMode: 'orchestrated',
      onSettled: resolve,
      execute: async (_bin, args) => {
        if (args[0] === 'terminal' && args[1] === 'list') return { stdout: JSON.stringify({ ok: true, result: { terminals: [], visualLayouts: [] } }), stderr: '' }
        if (args[0] === 'agent' && args[1] === 'list') return { stdout: JSON.stringify({ ok: true, result: { agents: [] } }), stderr: '' }
        return { stdout: okReply(), stderr: '' }
      }
    })
  )
  fs.writeFileSync(path.join(run.reportDir, 'dispatch-codex.out'), JSON.stringify({ ok: true, result: { dispatchId: 'ctx_l3_codex', mode: 'structured' } }))
  fs.writeFileSync(path.join(run.reportDir, 'dispatch-devin.out'), JSON.stringify({ ok: true, result: { dispatchId: 'ctx_l3_devin', mode: 'structured' } }))
  const pastSec = (nowMs - 60_000) / 1000
  fs.writeFileSync(run.launched[0].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nOK\n')
  fs.writeFileSync(run.launched[1].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nOK\n')
  for (const s of ['codex', 'devin']) {
    const crp = path.join(run.reportDir, `${s}-cross-review.md`)
    fs.writeFileSync(crp, '```reviewdock-cross-review\n{"round":1,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n')
    fs.utimesSync(crp, pastSec, pastSec)
  }
  fs.utimesSync(run.launched[0].reportPath, pastSec, pastSec)
  fs.utimesSync(run.launched[1].reportPath, pastSec, pastSec)
  const settled = reconcileRunStatus(run.clientRequestId)!
  // Codex begins re-writing with line-1 summary header right before grace expires
  fs.writeFileSync(settled.launched[0].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\nStreaming...')
  mutateRunMeta(run.reportDir, (disk) => {
    disk.launched[0].sessionCloseDeferredAt = nowMs - 60_000
    disk.launched[1].sessionCloseDeferredAt = nowMs - 60_000
    return true
  })
  const stoppedDispatches: string[] = []
  await finalizeRunLifecycle({
    run: getRunStatus(run.clientRequestId)!,
    uiLocale: 'en',
    now: Date.now(),
    settleGraceMs: 45_000,
    retryBackoffMs: 0,
    execute: async (_bin, args) => {
      if (args[0] === 'orchestration' && args[1] === 'worker-stop') {
        stoppedDispatches.push(args[args.indexOf('--dispatch') + 1])
        return { stdout: JSON.stringify({ ok: true }), stderr: '' }
      }
      if (args[0] === 'orchestration' && args[1] === 'worker-release') {
        throw Object.assign(new Error('dispatch_inactive'), { stderr: 'dispatch_inactive: worker is running; only a settled worker can release' })
      }
      return { stdout: JSON.stringify({ ok: true }), stderr: '' }
    }
  })
  assert.equal(stoppedDispatches.includes('ctx_l3_codex'), false, 'line-1 summary-header streaming report must defer 45s force worker-stop')
  assert.equal(stoppedDispatches.includes('ctx_l3_devin'), true, 'quiet devin report past grace period is stopped normally')
}))

// ── L-4: Live 'working' suppresses idle stall & low-frequency stalled watcher auto-finalizes late reports while panel is hidden ──
test('L-4: active working live probe prevents false idle stall and stalled-run watcher auto-finalizes late reports', async () => isolated(async (dir) => {
  const proj = path.join(dir, 'proj-l4')
  fs.mkdirSync(proj)
  const ws = mkWorkspace(proj, 'id:ws-l4-1')
  const cfg = createDefaultConfig()
  cfg.reviewers = ['codex']

  // Part 1: Live 'working' suppresses idle stall
  process.env.CR_MODEL_SWITCHER_RUN_IDLE_STALL_MS = '60'
  process.env.CR_MODEL_SWITCHER_RUN_MAX_AGE_MS = '60000'
  process.env.CR_MODEL_SWITCHER_LIVE_WORKING_WINDOW_MS = '60000'
  const activeRun = await new Promise<CrReviewLaunchResult>(resolve =>
    runMultiAgentReview({
      workspace: ws,
      config: cfg,
      catalog: discoverCatalog(true),
      clientRequestId: `req_l4_work_${randomUUID().slice(0, 12)}`,
      dispatchMode: 'direct',
      onSettled: resolve,
      execute: async () => ({ stdout: okReply(), stderr: '' })
    })
  )
  await probeRunLiveStates(activeRun, async () => ({
    stdout: JSON.stringify({ ok: true, result: { places: [{ state: 'working', updatedAt: Date.now() }] } }),
    stderr: ''
  }))
  await sleep(90)
  const stillNotStalled = reconcileRunStatus(activeRun.clientRequestId)!
  assert.equal(stillNotStalled.stalledAt, undefined, 'recent live working probe must prevent false idle stall')

  // Part 2: Stalled run keeps low-frequency background watcher and auto-finalizes when a late report lands
  process.env.CR_MODEL_SWITCHER_RUN_IDLE_STALL_MS = '50'
  process.env.CR_MODEL_SWITCHER_RUN_MAX_AGE_MS = '50'
  process.env.CR_MODEL_SWITCHER_STALLED_WATCH_MS = '60'
  process.env.CR_MODEL_SWITCHER_ACTIVE_WATCH_MS = '60'
  const stalledCandidate = await new Promise<CrReviewLaunchResult>(resolve =>
    runMultiAgentReview({
      workspace: ws,
      config: cfg,
      catalog: discoverCatalog(true),
      clientRequestId: `req_l4_stall_${randomUUID().slice(0, 12)}`,
      dispatchMode: 'direct',
      resetRound: true,
      onSettled: resolve,
      execute: async () => ({ stdout: okReply(), stderr: '' })
    })
  )
  await sleep(80)
  const stalled = reconcileRunStatus(stalledCandidate.clientRequestId)!
  assert.ok(stalled.stalledAt, 'run past max age must enter stalled state')

  const host = mockHost()
  host.respond('workspace.readContext', { workspaceId: ws.workspaceId, displayName: ws.displayName, branch: ws.branch, terminals: [] })
  host.respond('workspace.list', { workspaces: [{ id: ws.workspaceId, name: ws.displayName, kind: 'worktree', branch: ws.branch, path: proj, hostId: 'local' }], truncated: false })
  const worker = await mountWorker(main, { host })
  try {
    // Panel asks once while stalled -> arms low-frequency stalled watcher; then panel is "hidden" (no further RPCs)
    const initial = await worker.request('cr.getLatestRun')
    assert.ok(initial?.stalledAt)

    // Late report lands on disk while panel is closed
    fs.writeFileSync(
      stalled.launched[0].reportPath,
      '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nLate report complete.\n'
    )

    // Wait for low-frequency watcher to auto-reconcile & finalize without any panel poll
    const deadline = Date.now() + 1500
    let recovered: CrReviewLaunchResult | null = null
    while (Date.now() < deadline) {
      recovered = getRunStatus(stalled.clientRequestId)
      if (recovered && !recovered.stalledAt && recovered.summaryDocPath) break
      await sleep(40)
    }
    assert.ok(recovered, 'run must remain readable')
    assert.equal(recovered!.stalledAt, undefined, 'stalled watcher must clear stalledAt once late report lands')
    assert.ok(recovered!.summaryDocPath && fs.existsSync(recovered!.summaryDocPath), 'stalled watcher must auto-write summary artifacts')
    assert.ok(
      worker.posts.some(p => {
        if (p.event !== 'cr.runChanged') return false
        const e = p.payload as CrReviewLaunchResult
        return e.runId === stalled.runId && !e.stalledAt && Boolean(e.summaryDocPath)
      }),
      'watcher must push cr.runChanged upon auto-finalization'
    )
  } finally {
    await worker.deactivate()
  }
}))

// ── L-5 & I-5: Non-JSON/missing-timestamp lock TTL + real cross-process lock contention & atomic rename preemption ──
test('L-5 + I-5: non-JSON/missing-timestamp external locks honor TTL and cross-process rename preemption never deletes a live winner', async () => isolated(async (dir) => {
  const lockPath = path.join(dir, 'external.lock')

  // Plain-text PID lockfile (non-object JSON) respects mtime + TTL
  fs.writeFileSync(lockPath, '12345\n')
  assert.equal(tryAcquireExclusiveLock(lockPath, 60_000), null, 'fresh plain-text PID lock must not be preempted immediately')
  const oldSec = (Date.now() - 120_000) / 1000
  fs.utimesSync(lockPath, oldSec, oldSec)
  const reclaimedPlain = tryAcquireExclusiveLock(lockPath, 60_000)
  assert.ok(reclaimedPlain, 'expired plain-text PID lock must be reclaimed')
  reclaimedPlain.release()

  // JSON lock missing timestamps with live PID respects mtime + TTL; with dead PID is reclaimed immediately
  fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid }))
  assert.equal(tryAcquireExclusiveLock(lockPath, 60_000), null, 'live-PID JSON without timestamps must respect TTL')
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 99999999 }))
  const reclaimedDead = tryAcquireExclusiveLock(lockPath, 60_000)
  assert.ok(reclaimedDead, 'dead-PID JSON without timestamps is reclaimed immediately')
  reclaimedDead.release()

  // Real multi-process contention race via child_process.spawn against a stale lockfile
  const raceLockPath = path.join(dir, 'race.lock')
  fs.writeFileSync(
    raceLockPath,
    JSON.stringify({ pid: 99999999, token: 'stale-initial-token', createdAt: Date.now() - 120_000, expiresAt: Date.now() - 60_000 }) + '\n'
  )
  const lockModulePath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'lock.ts')
  const childScript = `
    import * as fs from 'node:fs'
    import { tryAcquireExclusiveLock } from ${JSON.stringify(lockModulePath)}
    const lockPath = process.argv[2]
    const lock = tryAcquireExclusiveLock(lockPath, 30000)
    if (!lock) {
      console.log(JSON.stringify({ acquired: false }))
      process.exit(0)
    }
    await new Promise(r => setTimeout(r, 400))
    let preservedToken = false
    try {
      const disk = JSON.parse(fs.readFileSync(lockPath, 'utf8'))
      preservedToken = disk.token === lock.token
    } catch {
      preservedToken = false
    }
    lock.release()
    console.log(JSON.stringify({ acquired: true, preservedToken }))
  `
  const childFile = path.join(dir, 'lock-racer.mjs')
  fs.writeFileSync(childFile, childScript)

  const spawnRacer = () =>
    new Promise<{ acquired: boolean; preservedToken?: boolean }>((resolve, reject) => {
      const child = spawn(process.execPath, ['--experimental-strip-types', childFile, raceLockPath], {
        stdio: ['ignore', 'pipe', 'pipe']
      })
      let out = ''
      let err = ''
      child.stdout.on('data', d => { out += String(d) })
      child.stderr.on('data', d => { err += String(d) })
      child.on('error', reject)
      child.on('close', (code) => {
        if (code !== 0) return reject(new Error(`lock racer exited ${code}: ${err}`))
        const lastLine = out.trim().split('\n').pop() || '{}'
        resolve(JSON.parse(lastLine) as { acquired: boolean; preservedToken?: boolean })
      })
    })

  const results = await Promise.all(Array.from({ length: 6 }, () => spawnRacer()))
  const winners = results.filter(r => r.acquired)
  assert.equal(winners.length, 1, `exactly 1 concurrent process must win the stale lock, got ${winners.length}`)
  assert.equal(winners[0].preservedToken, true, 'atomic rename preemption must never delete or corrupt the winning process live lock')
  assert.equal(fs.existsSync(raceLockPath), false, 'lockfile must be cleanly released after winner exits')
  const leftovers = fs.readdirSync(dir).filter(f => f.startsWith('.lock-reclaim-') || f.startsWith('.lock-tmp-'))
  assert.deepEqual(leftovers, [], 'no temporary lock claim files may remain on disk')
}))

// ── L-6: mutateRunMeta retries transient lock contention; revert/reapply roll back git apply if persistence fails ──
test('L-6: mutateRunMeta retries transient .status.lock contention and revertFixerPatch rolls back git apply on persistent lock failure', async () => isolated(async (dir) => {
  const proj = path.join(dir, 'repo-l6')
  initGitRepo(proj, { 'src/file.ts': 'export const v = 1\n' })
  const ws = mkWorkspace(proj)
  const cfg = createDefaultConfig()
  cfg.reviewers = ['codex']
  cfg.reviewPolicy.allowDirectFixAndReReview = true
  cfg.reviewPolicy.fixWithReviewer = true

  const run = await new Promise<CrReviewLaunchResult>(resolve =>
    runMultiAgentReview({
      workspace: ws,
      config: cfg,
      catalog: discoverCatalog(true),
      clientRequestId: `req_l6_${randomUUID().slice(0, 12)}`,
      dispatchMode: 'direct',
      onSettled: resolve,
      execute: async () => ({ stdout: okReply(), stderr: '' })
    })
  )
  // Legacy compat: seed an old-style single-reviewer direct-fix plan (new runs resolve to
  // reviewer-fix-needs-peer instead) to keep covering the patch capture/revert read path.
  mutateRunMeta(run.reportDir, (disk) => {
    disk.fixPlan = {
      executor: 'reviewer',
      agent: 'codex',
      reason: 'single-reviewer-direct',
      autoFixRequested: true,
      fixWithReviewerRequested: true,
      hasIndependentReReview: false
    }
    disk.dispatchMode = 'direct'
    disk.allowDirectFixAndReReview = true
    return true
  })
  fs.writeFileSync(path.join(proj, 'src/file.ts'), 'export const v = 2\n')
  fs.writeFileSync(
    run.launched[0].reportPath,
    '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0,"changedFiles":["src/file.ts"]} -->\nFixed.\n'
  )
  const fixedRun = reconcileRunStatus(run.clientRequestId)!
  assert.ok(fixedRun.fixHandoff?.queue?.[0]?.patchPath, 'patch must be captured')

  // Part 1: Transient lock contention (< 100ms) released by another process -> mutateRunMeta succeeds via bounded retry
  const statusLockPath = path.join(run.reportDir, '.status.lock')
  const holderToken = randomUUID()
  fs.writeFileSync(
    statusLockPath,
    JSON.stringify({ pid: process.pid, token: holderToken, createdAt: Date.now(), expiresAt: Date.now() + 30_000 }) + '\n'
  )
  const releaser = spawn(process.execPath, ['-e', `setTimeout(() => { try { require('node:fs').unlinkSync(${JSON.stringify(statusLockPath)}) } catch {} }, 60)`], {
    stdio: 'ignore'
  })
  const mutated = mutateRunMeta(run.reportDir, (disk) => {
    disk.focus = 'updated-after-retry'
    return true
  })
  await new Promise(resolve => releaser.on('close', resolve))
  assert.equal(mutated.focus, 'updated-after-retry', 'mutateRunMeta must succeed after transient lock release')

  // Part 2: Persistent live lock held beyond retry budget -> revertFixerPatch MUST roll back git apply!
  const persistentLock = tryAcquireExclusiveLock(statusLockPath, 30_000)
  assert.ok(persistentLock)
  try {
    const failedRevert = revertFixerPatch({ clientRequestId: run.clientRequestId, agent: 'codex' })
    assert.equal(failedRevert.reverted, false)
    assert.match(failedRevert.error || '', /automatically restored|Failed to persist revert metadata/i)
    assert.equal(
      fs.readFileSync(path.join(proj, 'src/file.ts'), 'utf8'),
      'export const v = 2\n',
      'working tree file must be automatically restored when metadata persistence fails'
    )
    assert.equal(getRunStatus(run.clientRequestId)?.fixHandoff?.queue?.[0]?.revertedAt, undefined)
  } finally {
    persistentLock.release()
  }

  // Once lock is released, revert succeeds, and then locking again tests reapply rollback too!
  const okRevert = revertFixerPatch({ clientRequestId: run.clientRequestId, agent: 'codex' })
  assert.equal(okRevert.reverted, true)
  assert.equal(fs.readFileSync(path.join(proj, 'src/file.ts'), 'utf8'), 'export const v = 1\n')

  const persistentLock2 = tryAcquireExclusiveLock(statusLockPath, 30_000)
  assert.ok(persistentLock2)
  try {
    const failedReapply = reapplyFixerPatch({ clientRequestId: run.clientRequestId, agent: 'codex' })
    assert.equal(failedReapply.reapplied, false)
    assert.match(failedReapply.error || '', /automatically rolled back|Failed to persist reapply metadata/i)
    assert.equal(
      fs.readFileSync(path.join(proj, 'src/file.ts'), 'utf8'),
      'export const v = 1\n',
      'working tree must roll back to reverted state when reapply metadata persistence fails'
    )
  } finally {
    persistentLock2.release()
  }
}))

// ── L-7: History pruning defaults to 0 (opt-in OFF) unless REVIEWDOCK_MAX_RUNS_PER_PROJECT is set ──
test('L-7: DEFAULT_MAX_RUNS_PER_PROJECT is 0 (opt-in OFF) and pruning only runs when explicitly enabled', async () => isolated(async (dir) => {
  delete process.env.REVIEWDOCK_MAX_RUNS_PER_PROJECT
  assert.equal(DEFAULT_MAX_RUNS_PER_PROJECT, 0)
  assert.equal(resolveMaxRunsPerProject(), 0)

  const proj = path.join(dir, 'proj-l7')
  fs.mkdirSync(proj)
  const ws = mkWorkspace(proj, 'id:ws-l7-1')
  const cfg = createDefaultConfig()
  cfg.reviewers = ['codex']

  const runs: CrReviewLaunchResult[] = []
  for (let i = 0; i < 4; i++) {
    const r = await new Promise<CrReviewLaunchResult>(resolve =>
      runMultiAgentReview({
        workspace: ws,
        config: cfg,
        catalog: discoverCatalog(true),
        clientRequestId: `req_l7_${i}_${randomUUID().slice(0, 12)}`,
        dispatchMode: 'direct',
        resetRound: true,
        onSettled: resolve,
        execute: async () => ({ stdout: okReply(), stderr: '' })
      })
    )
    fs.writeFileSync(r.launched[0].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nOK\n')
    reconcileRunStatus(r.clientRequestId)
    runs.push(r)
  }
  const bucketDir = path.dirname(runs[0].reportDir)
  assert.equal(pruneOldRunsInBucket(bucketDir), 0, 'opt-in OFF default must never prune historical runs')
  for (const r of runs) assert.equal(fs.existsSync(r.reportDir), true)

  // Explicitly enabling REVIEWDOCK_MAX_RUNS_PER_PROJECT=2 prunes older settled runs
  process.env.REVIEWDOCK_MAX_RUNS_PER_PROJECT = '2'
  assert.equal(resolveMaxRunsPerProject(), 2)
  assert.equal(pruneOldRunsInBucket(bucketDir), 2)
}))

// ── L-8, I-3, I-4: Windows .cmd escaping & single execCli / dead-code cleanup checks ──
test('L-8 + I-3 + I-4: Windows .cmd argument escaping blocks metacharacters/newlines and dead code remnants are removed', () => {
  const escaped = escapeWindowsCmdArg('hello & calc | whoami > out.txt %TEMP% !VAR! (sub) "quoted" C:\\dir\\')
  assert.equal(escaped.includes('^&'), true)
  assert.equal(escaped.includes('^|'), true)
  assert.equal(escaped.includes('^>'), true)
  assert.equal(escaped.includes('^%TEMP^%'), true)
  assert.equal(escaped.includes('^!VAR^!'), true)
  assert.equal(escaped.includes('^(sub^)'), true)
  assert.equal(escaped.includes('\\^"quoted\\^"'), true)

  const cmdLine = buildWindowsCmdCommandLine('C:\\Program Files\\Orca\\orca.cmd', ['agent', 'send', '--text', 'a & b'])
  assert.ok(cmdLine.startsWith('"C:\\Program^ Files\\Orca\\orca.cmd '))
  assert.ok(cmdLine.endsWith('"'))
  assert.equal(cmdLine.includes('^&'), true)

  // Reject CR / LF / NUL control characters
  assert.throws(() => escapeWindowsCmdArg('line1\nwhoami'), /control character/i)
  assert.throws(() => escapeWindowsCmdArg('line1\rwhoami'), /control character/i)
  assert.throws(() => escapeWindowsCmdArg('line1\0whoami'), /control character/i)
  assert.throws(() => buildWindowsCmdCommandLine('orca.cmd\ncalc', []), /control character/i)

  // I-4: worker.ts must reuse execCli from review-runner instead of duplicating execOrcaCli
  const srcDir = path.dirname(fileURLToPath(import.meta.url))
  const workerSrc = fs.readFileSync(path.join(srcDir, 'worker.ts'), 'utf8')
  assert.equal(workerSrc.includes('function execOrcaCli'), false, 'worker.ts must not duplicate execOrcaCli')
  assert.equal(workerSrc.includes('execCli('), true, 'worker.ts must reuse shared execCli')

  // I-3: Dead remnants removed (note: spec-fix-* and nextQueued are active again for proposer-sequential reviewer self-fix)
  const protocolSrc = fs.readFileSync(path.join(srcDir, 'protocol.ts'), 'utf8')
  const dispatchSrc = fs.readFileSync(path.join(srcDir, 'runner', 'dispatch.ts'), 'utf8')
  const reconcileSrc = fs.readFileSync(path.join(srcDir, 'runner', 'reconcile.ts'), 'utf8')
  assert.equal(protocolSrc.includes('nextClientRequestId'), false, 'unused nextClientRequestId must be removed from protocol.ts')
  assert.equal(dispatchSrc.includes('spec-fix-'), true, 'active proposer-sequential Devin launch routing must inspect spec-fix-*')
  assert.equal(reconcileSrc.includes("owner: singleAuthorFix ? 'originalSession' : 'reviewers'"), false, 'dead owner: reviewers branch must be removed from reconcile.ts')
  assert.equal(reconcileSrc.includes('const nextQueued = preferredNext ?? queue.find'), true, 'active proposer-sequential reconciliation must promote the next queued fixer')
})

// ── Item #121: Mid-run watcher pushes cr.runChanged immediately when Reviewer 1 finishes while Reviewer 2 is still running ──
test('Item #121: ensureRunWatcher emits cr.runChanged immediately on mid-run Reviewer 1 reportReady without spamming idle ticks', async () => isolated(async (dir) => {
  const proj = path.join(dir, 'repo-live-push')
  fs.mkdirSync(proj, { recursive: true })
  const ws = mkWorkspace(proj, 'ws_live_push_121')
  const cfg = createDefaultConfig()
  cfg.reviewers = ['codex', 'claude']
  cfg.reviewPolicy.maxRounds = 2
  cfg.reviewPolicy.autoFixAndReReview = false

  process.env.CR_MODEL_SWITCHER_ACTIVE_WATCH_MS = '40'
  process.env.CR_MODEL_SWITCHER_STALLED_WATCH_MS = '60'
  process.env.CR_MODEL_SWITCHER_RUN_IDLE_STALL_MS = '60000'
  process.env.CR_MODEL_SWITCHER_RUN_MAX_AGE_MS = '60000'

  const activeRun = await new Promise<CrReviewLaunchResult>(resolve =>
    runMultiAgentReview({
      workspace: ws,
      config: cfg,
      catalog: discoverCatalog(true),
      clientRequestId: `req_live_push_${randomUUID().slice(0, 12)}`,
      dispatchMode: 'direct',
      onSettled: resolve,
      execute: async () => ({ stdout: okReply(), stderr: '' })
    })
  )
  assert.equal(activeRun.launched.length, 2)
  assert.equal(activeRun.launched.every(x => x.stage === 'promptDelivered'), true)

  const host = mockHost()
  host.respond('workspace.readContext', { workspaceId: ws.workspaceId, displayName: ws.displayName, branch: ws.branch, terminals: [] })
  host.respond('workspace.list', { workspaces: [{ id: ws.workspaceId, name: ws.displayName, kind: 'worktree', branch: ws.branch, path: proj, hostId: 'local' }], truncated: false })
  const worker = await mountWorker(main, { host })
  try {
    // Arm the active watcher via initial panel hydration
    const initial = await worker.request('cr.getLatestRun')
    assert.ok(initial && initial.runId === activeRun.runId)

    // Idle ticks while neither reviewer has finished must NOT spam cr.runChanged
    const postsAfterInit = worker.posts.filter(p => p.event === 'cr.runChanged').length
    await sleep(160)
    assert.equal(
      worker.posts.filter(p => p.event === 'cr.runChanged').length,
      postsAfterInit,
      'idle watcher ticks without state change must not spam cr.runChanged'
    )

    // Reviewer 1 (codex) finishes writing its report while Reviewer 2 (claude) is STILL running
    fs.writeFileSync(
      activeRun.launched[0].reportPath,
      [
        '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->',
        '# Review',
        '### [High] Missing authorization check in token refresh (`src/auth.ts:42`)',
        '- Evidence: `src/auth.ts:42` skips session owner verification.'
      ].join('\n') + '\n'
    )

    // Watcher must push cr.runChanged immediately even though needsPostReviewFinalization is still false
    const deadline = Date.now() + 1500
    let midPush: CrReviewLaunchResult | undefined
    while (Date.now() < deadline) {
      midPush = worker.posts
        .slice(postsAfterInit)
        .filter(p => p.event === 'cr.runChanged')
        .map(p => p.payload as CrReviewLaunchResult)
        .find(r => r.runId === activeRun.runId && r.launched[0]?.stage === 'reportReady' && Array.isArray(r.dedupedFindings) && r.dedupedFindings.length === 1)
      if (midPush) break
      await sleep(30)
    }
    assert.ok(midPush, 'ensureRunWatcher must push cr.runChanged immediately when Reviewer 1 finishes mid-run')
    assert.equal(midPush!.launched[1].stage, 'promptDelivered', 'Reviewer 2 must still be actively running')
    assert.equal(needsPostReviewFinalization(midPush!), false, 'mid-run push must fire while needsPostReviewFinalization is still false')

    // Subsequent idle ticks after the mid-run push must NOT re-spam cr.runChanged
    const postsAfterMidPush = worker.posts.filter(p => p.event === 'cr.runChanged').length
    await sleep(160)
    assert.equal(
      worker.posts.filter(p => p.event === 'cr.runChanged').length,
      postsAfterMidPush,
      'subsequent unchanged ticks after mid-run push must not spam cr.runChanged'
    )
  } finally {
    await worker.deactivate()
  }
}))
