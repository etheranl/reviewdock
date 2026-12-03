import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { discoverCatalog } from './catalog'
import { createDefaultConfig } from './config'
import type { CrCoordinatorState, CrReviewLaunchResult } from './protocol'
import * as reviewRunner from './review-runner'
import {
  buildCoordinatorSpecMarkdown,
  COORDINATOR_STATE_FILENAME,
  evaluateGate,
  getRunStatus,
  hasActiveReviewForAgent,
  latestWorkspaceRun,
  needsMoreCycles,
  readCoordinatorState,
  reconcileExternalRunState,
  reconcileRunStatus,
  runMultiAgentReview,
  writeCoordinatorState
} from './review-runner'
import * as main from './worker'

function okReply(extra: Record<string, unknown> = {}) {
  return JSON.stringify({
    ok: true,
    result: {
      operationId: `op_${randomUUID().slice(0, 8)}`,
      outcome: { kind: 'structured', handle: `structured-agent-session-${randomUUID().slice(0, 8)}` },
      prompt: { outcome: 'journaled' },
      ...extra
    }
  })
}

async function isolated(fn: (dir: string) => Promise<void> | void) {
  const base = fs.mkdtempSync(path.join(os.homedir(), '.cr-wave3-test-'))
  const prevEnv: Record<string, string | undefined> = {
    CR_MODEL_SWITCHER_CONFIG_PATH: process.env.CR_MODEL_SWITCHER_CONFIG_PATH,
    CR_MODEL_SWITCHER_REPORTS_DIR: process.env.CR_MODEL_SWITCHER_REPORTS_DIR,
    CR_MODEL_SWITCHER_ORCA_CACHE_DIR: process.env.CR_MODEL_SWITCHER_ORCA_CACHE_DIR,
    CR_MODEL_SWITCHER_DEVIN_CONFIG: process.env.CR_MODEL_SWITCHER_DEVIN_CONFIG,
    CR_MODEL_SWITCHER_ORCA_BIN: process.env.CR_MODEL_SWITCHER_ORCA_BIN,
    CR_MODEL_SWITCHER_LIVE_PROBE_TTL_MS: process.env.CR_MODEL_SWITCHER_LIVE_PROBE_TTL_MS,
    CR_MODEL_SWITCHER_REPORT_STABILITY_MS: process.env.CR_MODEL_SWITCHER_REPORT_STABILITY_MS
  }
  process.env.CR_MODEL_SWITCHER_CONFIG_PATH = path.join(base, 'cr-models.json')
  process.env.CR_MODEL_SWITCHER_REPORTS_DIR = path.join(base, 'reports')
  process.env.CR_MODEL_SWITCHER_ORCA_CACHE_DIR = path.join(base, 'orca-cache')
  process.env.CR_MODEL_SWITCHER_DEVIN_CONFIG = path.join(base, 'devin-config.json')
  process.env.CR_MODEL_SWITCHER_LIVE_PROBE_TTL_MS = '0'
  process.env.CR_MODEL_SWITCHER_REPORT_STABILITY_MS = '0'
  try {
    await fn(base)
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    fs.rmSync(base, { recursive: true, force: true })
  }
}

function mkWorkspace(dir: string, workspaceId = 'id:ws-wave3-1') {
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
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(proj, rel)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, content)
  }
  git('add', '.')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', 'init')
}

function mkChatExec(wsId: string, proj: string, sessionId = 'wave3-chat-1') {
  return async (_bin: string, args: string[]) => {
    const cmd = args.slice(0, 2).join(' ')
    if (cmd === 'terminal list') return { stdout: JSON.stringify({ ok: true, result: { terminals: [], visualLayouts: [] } }), stderr: '' }
    if (cmd === 'agent list') return { stdout: JSON.stringify({ ok: true, result: { agents: [{ kind: 'chat', agent: 'antigravity', state: 'idle', orcaSessionId: sessionId, title: 'Main' }] } }), stderr: '' }
    if (cmd === 'worktree ps') return { stdout: JSON.stringify({ ok: true, result: { worktrees: [{ worktreeId: wsId, path: proj, hostId: 'local', agents: [{ orcaSessionId: sessionId, activity: { listed: true } }] }] } }), stderr: '' }
    if (cmd === 'agent send') return { stdout: JSON.stringify({ ok: true, result: { status: 'accepted', receipt: { requestId: `req_${randomUUID().slice(0, 8)}`, orcaSessionId: sessionId, delivery: 'immediate' } } }), stderr: '' }
    return { stdout: JSON.stringify({ ok: true }), stderr: '' }
  }
}

// ── 1. Pure read-only getRunStatus & latestWorkspaceRun vs explicit reconcileRunStatus / reconcileExternalRunState ──
test('Wave 3.1: getRunStatus and latestWorkspaceRun are strictly pure read-only while reconcileRunStatus advances state', async () => isolated(async (dir) => {
  const proj = path.join(dir, 'pure-read-proj')
  initGitRepo(proj, { 'src/app.ts': 'export const value = 1\n', 'src/r2.ts': 'export const r2 = 1\n' })
  const ws = mkWorkspace(proj, 'id:ws-pure-read')
  const cfg = createDefaultConfig()
  cfg.reviewers = ['codex', 'devin']
  cfg.reviewPolicy.allowDirectFixAndReReview = true
  cfg.reviewPolicy.maxRounds = 3
  cfg.reviewPolicy.autoCloseCompletedSessions = false

  const run = await new Promise<CrReviewLaunchResult>(resolve =>
    runMultiAgentReview({
      workspace: ws,
      config: cfg,
      catalog: discoverCatalog(true),
      clientRequestId: `req_pure_${randomUUID().slice(0, 12)}`,
      onSettled: resolve,
      execute: mkChatExec(ws.workspaceId, proj, 'pure-chat')
    })
  )

  const metaPath = path.join(run.reportDir, 'run-meta.json')
  const metaBeforeRaw = fs.readFileSync(metaPath, 'utf8')
  const metaBeforeStat = fs.lstatSync(metaPath)
  const lockPath = path.join(run.reportDir, '.status.lock')
  const preFixMarker = path.join(run.reportDir, '.fix-tree-pre-fix.marker')

  // Drop new reports, dispatch receipt, and a fix summary + worktree edit on disk.
  fs.writeFileSync(path.join(run.reportDir, 'dispatch-codex.out'), JSON.stringify({ ok: true, result: { dispatchId: 'ctx_pure_codex', handle: 'structworker_pure_codex', mode: 'structured' } }))
  fs.writeFileSync(run.launched[0].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\nBug in src/app.ts\n')
  fs.writeFileSync(run.launched[1].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nClean\n')
  fs.writeFileSync(path.join(proj, 'src/app.ts'), 'export const value = 200 // fixed\n')
  fs.writeFileSync(
    path.join(run.reportDir, 'fix-summary-antigravity.md'),
    '<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":1,"changedFiles":["src/app.ts"],"testsPassed":true} -->\nFixed value\n'
  )

  // Calling pure read-only getRunStatus() MUST NOT acquire .status.lock, write run-meta.json, capture git patches, or mutate disk.
  const readOnly = getRunStatus(run.clientRequestId)!
  assert.equal(readOnly.runId, run.runId)
  assert.equal(readOnly.revision, run.revision)
  assert.equal(readOnly.launched[0].stage, 'promptDelivered', 'pure getRunStatus must reflect persisted run-meta.json without advancing stage')
  assert.equal(readOnly.launched[0].dispatchId, undefined, 'pure getRunStatus must not reconcile dispatch-*.out onto disk')
  assert.equal(readOnly.fixHandoff, undefined)
  assert.ok(readOnly.gate, 'pure getRunStatus still computes summarize/gate in memory')
  assert.equal(fs.existsSync(lockPath), false, 'pure getRunStatus must never create .status.lock')
  assert.equal(fs.existsSync(preFixMarker), false, 'pure getRunStatus must never create pre-fix markers')
  assert.equal(fs.existsSync(path.join(run.reportDir, 'fix-antigravity.patch')), false, 'pure getRunStatus must never capture git patches')
  assert.equal(fs.readFileSync(metaPath, 'utf8'), metaBeforeRaw, 'run-meta.json content must remain byte-for-byte identical')
  assert.equal(fs.lstatSync(metaPath).mtimeMs, metaBeforeStat.mtimeMs, 'run-meta.json mtimeMs must remain untouched')

  // hasActiveReviewForAgent also stays pure read-only.
  assert.equal(hasActiveReviewForAgent(ws.workspaceId, 'codex'), false)
  assert.equal(fs.readFileSync(metaPath, 'utf8'), metaBeforeRaw)

  // Explicit reconcileRunStatus() advances reports, dispatch receipts, fixHandoff, git patch capture, and persists via CAS.
  const reconciled = reconcileRunStatus(run.clientRequestId)!
  assert.ok(reconciled.revision > run.revision)
  assert.equal(reconciled.reportsComplete, true)
  assert.equal(reconciled.launched[0].dispatchId, 'ctx_pure_codex')
  assert.equal(reconciled.fixHandoff?.phase, 'fixApplied')
  const patchPath = reconciled.fixHandoff?.queue?.find(s => s.agent === 'antigravity')?.patchPath
  assert.ok(patchPath && fs.existsSync(patchPath), 'reconcileRunStatus must capture incremental git patch')
  assert.equal(fs.existsSync(lockPath), false, 'reconcileRunStatus must release .status.lock after persisting')

  // Pure read-only getRunStatus() now reads back the newly reconciled snapshot without further mutation.
  const afterMetaRaw = fs.readFileSync(metaPath, 'utf8')
  const readAfter = getRunStatus(run.clientRequestId)!
  assert.equal(readAfter.revision, reconciled.revision)
  assert.equal(readAfter.fixHandoff?.phase, 'fixApplied')
  assert.equal(fs.readFileSync(metaPath, 'utf8'), afterMetaRaw)

  // Pure read-only latestWorkspaceRun() on an external Round 2 dir MUST NOT write .external-state.json or .fix-tree-cursor.txt.
  const bucketDir = path.dirname(run.reportDir)
  const extR2Stamp = new Date(Date.now() + 60_000).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
  const extR2Dir = path.join(bucketDir, `${extR2Stamp}-r2`)
  fs.mkdirSync(extR2Dir, { mode: 0o700 })
  fs.writeFileSync(path.join(extR2Dir, 'spec-codex.md'), `# Spec\n- Round: 2 / 3\n- Previous run: ${run.runId}\n- Workspace path: ${proj}\n`)
  fs.writeFileSync(path.join(extR2Dir, 'codex-review.md'), '<!-- reviewdock-summary {"round":2,"verdict":"BLOCKED","high":0,"medium":1,"low":0,"info":0} -->\nFix r2.ts\n')
  fs.writeFileSync(path.join(proj, 'src/r2.ts'), 'export const r2 = 200 // fixed\n')
  fs.writeFileSync(
    path.join(extR2Dir, 'fix-summary-antigravity.md'),
    '<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":1,"changedFiles":["src/r2.ts"],"testsPassed":true} -->\nFixed r2\n'
  )

  const extPure = latestWorkspaceRun(ws, 3)!
  assert.equal(extPure.round, 2)
  assert.equal(fs.existsSync(path.join(extR2Dir, '.external-state.json')), false, 'latestWorkspaceRun must not write .external-state.json')
  assert.equal(fs.existsSync(path.join(extR2Dir, '.fix-tree-cursor.txt')), false, 'latestWorkspaceRun must not write .fix-tree-cursor.txt')
  assert.equal(fs.existsSync(path.join(extR2Dir, 'fix-antigravity.patch')), false, 'latestWorkspaceRun must not capture git patches')

  // Explicit reconcileExternalRunState() captures Round 2 patch and persists .external-state.json.
  const extReconciled = reconcileExternalRunState(extPure)
  assert.ok(fs.existsSync(path.join(extR2Dir, '.external-state.json')))
  assert.ok(extReconciled.fixHandoff?.queue?.some(s => s.agent === 'antigravity' && Boolean(s.patchPath)))
}))

// ── 2. Structured coordinator-state.json (schema v1) protocol ──
test('Wave 3.2: coordinator-state.json drives dispatches, triage decisions, external Round 2 synthesis, and nextRoundDir lineage', async () => isolated(async (dir) => {
  const proj = path.join(dir, 'coord-state-proj')
  initGitRepo(proj, { 'src/index.ts': 'export const ok = true\n' })
  const ws = mkWorkspace(proj, 'id:ws-coord-state')
  const cfg = createDefaultConfig()
  cfg.reviewers = ['codex', 'devin']
  cfg.reviewPolicy.allowDirectFixAndReReview = true
  cfg.reviewPolicy.maxRounds = 3
  cfg.reviewPolicy.autoCloseCompletedSessions = false

  // A. Dispatches + skipped decision driven purely by coordinator-state.json (no dispatch-*.out, no coordinator-decision.json, no fix-summary-*.md)
  const runSkip = await new Promise<CrReviewLaunchResult>(resolve =>
    runMultiAgentReview({
      workspace: ws,
      config: cfg,
      catalog: discoverCatalog(true),
      clientRequestId: `req_cs_skip_${randomUUID().slice(0, 12)}`,
      onSettled: resolve,
      execute: mkChatExec(ws.workspaceId, proj, 'cs-chat-skip')
    })
  )

  const skipState: CrCoordinatorState = {
    schemaVersion: 1,
    runId: runSkip.runId,
    round: 1,
    maxRounds: 3,
    projectDir: proj,
    phase: 'collecting',
    expectedReviewers: ['codex', 'devin'],
    dispatches: [
      {
        agent: 'codex',
        dispatchId: 'ctx_cs_codex',
        handle: 'structworker_cs_codex',
        workerMode: 'structured',
        orchestrationRunId: 'run_cs_001',
        status: 'dispatched'
      },
      {
        agent: 'devin',
        dispatchId: 'ctx_cs_devin',
        handle: 'term_cs_devin',
        workerMode: 'terminal',
        status: 'failed',
        error: 'Devin quota exceeded'
      }
    ],
    updatedAt: Date.now()
  }
  const written = writeCoordinatorState(runSkip.reportDir, skipState)
  assert.deepEqual(readCoordinatorState(runSkip.reportDir), written)

  const afterDispatches = reconcileRunStatus(runSkip.clientRequestId)!
  assert.equal(afterDispatches.coordinator?.orchestrationRunId, 'run_cs_001')
  assert.equal(afterDispatches.launched[0].dispatchId, 'ctx_cs_codex')
  assert.equal(afterDispatches.launched[0].launchRef, 'structworker_cs_codex')
  assert.equal(afterDispatches.launched[0].workerMode, 'structured')
  assert.equal(afterDispatches.launched[0].launchSurface, 'chat')
  assert.equal(afterDispatches.launched[1].status, 'failed')
  assert.equal(afterDispatches.launched[1].error, 'Devin quota exceeded')

  // Now complete both reports and write coordinator-state.json with decision: 'skipped'
  writeCoordinatorState(runSkip.reportDir, {
    ...skipState,
    phase: 'skipped',
    decision: 'skipped',
    reason: 'Confirmed all reported findings are false positives',
    dispatches: [
      { agent: 'codex', dispatchId: 'ctx_cs_codex', handle: 'structworker_cs_codex', workerMode: 'structured', status: 'completed' },
      { agent: 'devin', dispatchId: 'ctx_cs_devin', handle: 'term_cs_devin', workerMode: 'terminal', status: 'completed' }
    ],
    updatedAt: Date.now() + 10
  })
  // Reset devin status so reportReady promotes cleanly
  const skipMetaPath = path.join(runSkip.reportDir, 'run-meta.json')
  const skipMeta = JSON.parse(fs.readFileSync(skipMetaPath, 'utf8')) as CrReviewLaunchResult
  skipMeta.launched[1].status = 'accepted'
  fs.writeFileSync(skipMetaPath, JSON.stringify(skipMeta, null, 2))
  fs.writeFileSync(runSkip.launched[0].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\nFalse positive\n')
  fs.writeFileSync(runSkip.launched[1].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nClean\n')

  const skippedRun = reconcileRunStatus(runSkip.clientRequestId)!
  assert.equal(skippedRun.fixHandoff?.phase, 'skipped')
  assert.equal(skippedRun.fixHandoff?.reason, 'Confirmed all reported findings are false positives')

  // B. Coordinator-state.json nextRoundDir + external Round 2 dir containing ONLY coordinator-state.json (zero spec-*.md / dispatch-*.out!)
  const runFix = await new Promise<CrReviewLaunchResult>(resolve =>
    runMultiAgentReview({
      workspace: ws,
      config: cfg,
      catalog: discoverCatalog(true),
      clientRequestId: `req_cs_fix_${randomUUID().slice(0, 12)}`,
      resetRound: true,
      onSettled: resolve,
      execute: mkChatExec(ws.workspaceId, proj, 'cs-chat-fix')
    })
  )
  fs.writeFileSync(runFix.launched[0].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\nFix src/index.ts\n')
  fs.writeFileSync(runFix.launched[1].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nClean\n')
  reconcileRunStatus(runFix.clientRequestId)

  const bucketDir = path.dirname(runFix.reportDir)
  const extR2Stamp = new Date(Date.now() + 120_000).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
  const extR2Name = `${extR2Stamp}-r2-state`
  const extR2Dir = path.join(bucketDir, extR2Name)
  fs.mkdirSync(extR2Dir, { mode: 0o700 })
  writeCoordinatorState(extR2Dir, {
    schemaVersion: 1,
    runId: extR2Name,
    round: 2,
    maxRounds: 3,
    projectDir: proj,
    previousRunId: runFix.runId,
    phase: 'collecting',
    expectedReviewers: ['codex', 'devin'],
    dispatches: [
      { agent: 'codex', dispatchId: 'ctx_r2_state_codex', handle: 'structworker_r2_codex', workerMode: 'structured', orchestrationRunId: 'run_r2_state', status: 'dispatched' }
    ],
    updatedAt: Date.now() + 50
  })

  // Link Round 1 -> Round 2 via coordinator-state.json (fixed + verifying + nextRoundDir)
  writeCoordinatorState(runFix.reportDir, {
    schemaVersion: 1,
    runId: runFix.runId,
    round: 1,
    maxRounds: 3,
    projectDir: proj,
    phase: 'verifying',
    decision: 'fixed',
    expectedReviewers: ['codex', 'devin'],
    nextRoundDir: extR2Name,
    updatedAt: Date.now() + 60
  })

  const linkedR1 = reconcileRunStatus(runFix.clientRequestId)!
  assert.equal(linkedR1.fixHandoff?.phase, 'reReviewTriggered')
  assert.equal(linkedR1.fixHandoff?.nextRunId, extR2Name)

  // External Round 2 is discovered purely via coordinator-state.json without any spec-*.md or dispatch-*.out!
  const discoveredR2 = latestWorkspaceRun(ws, 3)!
  assert.equal(discoveredR2.runId, extR2Name)
  assert.equal(discoveredR2.round, 2)
  assert.equal(discoveredR2.previousRunId, runFix.runId)
  assert.deepEqual(discoveredR2.expected, ['codex', 'devin'])
  assert.equal(discoveredR2.launched[0].dispatchId, 'ctx_r2_state_codex')
  assert.equal(discoveredR2.launched[0].launchRef, 'structworker_r2_codex')
  assert.equal(discoveredR2.coordinator?.orchestrationRunId, 'run_r2_state')

  // Spec markdown & bundled /cr skill both document coordinator-state.json checkpoints
  const coordSpec = buildCoordinatorSpecMarkdown(runFix, cfg, discoverCatalog(true), 'en', { reusedExisting: true, agent: 'antigravity' })
  assert.ok(coordSpec.includes(COORDINATOR_STATE_FILENAME))
  assert.ok(coordSpec.includes('"schemaVersion":1'))
  const skillMd = fs.readFileSync(path.resolve('skills/cr/SKILL.md'), 'utf8')
  assert.ok(skillMd.includes(COORDINATOR_STATE_FILENAME))
}))

// ── 3. Security & fail-closed validation of readCoordinatorState + legacy fallback ──
test('Wave 3.3: readCoordinatorState fails closed on corrupt/symlink/traversal/oversized files and falls back to legacy artifacts', async () => isolated(async (dir) => {
  const proj = path.join(dir, 'sec-proj')
  initGitRepo(proj, { 'src/app.ts': 'export const ok = true\n' })
  const ws = mkWorkspace(proj, 'id:ws-sec')
  const cfg = createDefaultConfig()
  cfg.reviewers = ['codex']
  cfg.reviewPolicy.allowDirectFixAndReReview = true

  const run = await new Promise<CrReviewLaunchResult>(resolve =>
    runMultiAgentReview({
      workspace: ws,
      config: cfg,
      catalog: discoverCatalog(true),
      clientRequestId: `req_sec_${randomUUID().slice(0, 12)}`,
      onSettled: resolve,
      execute: mkChatExec(ws.workspaceId, proj, 'sec-chat')
    })
  )

  const statePath = path.join(run.reportDir, COORDINATOR_STATE_FILENAME)
  const baseValid: CrCoordinatorState = {
    schemaVersion: 1,
    runId: run.runId,
    round: 1,
    maxRounds: 3,
    projectDir: proj,
    phase: 'collecting',
    expectedReviewers: ['codex'],
    updatedAt: Date.now()
  }

  // 1. Corrupt JSON
  fs.writeFileSync(statePath, '{not-valid-json')
  assert.equal(readCoordinatorState(run.reportDir), null)

  // 2. Wrong schemaVersion
  fs.writeFileSync(statePath, JSON.stringify({ ...baseValid, schemaVersion: 2 }))
  assert.equal(readCoordinatorState(run.reportDir), null)

  // 3. Unknown / invalid AgentId in expectedReviewers or dispatches
  fs.writeFileSync(statePath, JSON.stringify({ ...baseValid, expectedReviewers: ['codex', 'evil-agent'] }))
  assert.equal(readCoordinatorState(run.reportDir), null)
  fs.writeFileSync(statePath, JSON.stringify({ ...baseValid, dispatches: [{ agent: 'evil-agent', dispatchId: 'ctx_1' }] }))
  assert.equal(readCoordinatorState(run.reportDir), null)

  // 4. Path traversal in fixSummaryPath and nextRoundDir
  fs.writeFileSync(statePath, JSON.stringify({ ...baseValid, fixSummaryPath: '../escape.md' }))
  assert.equal(readCoordinatorState(run.reportDir), null)
  fs.writeFileSync(statePath, JSON.stringify({ ...baseValid, fixSummaryPath: '/etc/passwd' }))
  assert.equal(readCoordinatorState(run.reportDir), null)
  fs.writeFileSync(statePath, JSON.stringify({ ...baseValid, nextRoundDir: '../../outside' }))
  assert.equal(readCoordinatorState(run.reportDir), null)
  fs.writeFileSync(statePath, JSON.stringify({ ...baseValid, nextRoundDir: path.join(dir, 'outside-dir') }))
  assert.equal(readCoordinatorState(run.reportDir), null)
  assert.throws(() => writeCoordinatorState(run.reportDir, { ...baseValid, nextRoundDir: '../escape' }), /Invalid coordinator-state\.json/i)

  // 5. Symlink pointing outside reportDir
  const outsideFile = path.join(dir, 'outside-state.json')
  fs.writeFileSync(outsideFile, JSON.stringify(baseValid))
  fs.unlinkSync(statePath)
  fs.symlinkSync(outsideFile, statePath)
  assert.equal(readCoordinatorState(run.reportDir), null, 'symlinked coordinator-state.json must be rejected')
  fs.unlinkSync(statePath)

  // 6. Oversized payload (> 256 KiB)
  fs.writeFileSync(statePath, JSON.stringify({ ...baseValid, reason: 'x'.repeat(300 * 1024) }))
  assert.equal(readCoordinatorState(run.reportDir), null, 'oversized coordinator-state.json must be rejected')

  // 7. Legacy fallback still works cleanly when coordinator-state.json is invalid!
  fs.writeFileSync(statePath, '{corrupted-on-purpose')
  fs.writeFileSync(path.join(run.reportDir, 'dispatch-codex.out'), JSON.stringify({ ok: true, result: { dispatchId: 'ctx_legacy_fb', mode: 'structured' } }))
  fs.writeFileSync(run.launched[0].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\nBug\n')
  fs.writeFileSync(path.join(run.reportDir, 'coordinator-decision.json'), JSON.stringify({ decision: 'halted', reason: 'Legacy halt fallback', round: 1 }))

  const fallbackRun = reconcileRunStatus(run.clientRequestId)!
  assert.equal(fallbackRun.launched[0].dispatchId, 'ctx_legacy_fb')
  assert.equal(fallbackRun.fixHandoff?.phase, 'halted')
  assert.equal(fallbackRun.fixHandoff?.reason, 'Legacy halt fallback')
}))

// ── 4. Worker RPC integration + thin barrel & acyclic DAG invariants ──
test('Wave 3.4: worker RPC reconciles on cr.getRunStatus, keeps cr.readReport read-only, and src/runner/* stays acyclic with thin barrel', async () => isolated(async (dir) => {
  // Barrel line count & public export surface
  const barrelLines = fs.readFileSync(path.resolve('src/review-runner.ts'), 'utf8').split('\n').length
  assert.ok(barrelLines < 150, `src/review-runner.ts barrel must stay < 150 lines (got ${barrelLines})`)

  const exportsObj = reviewRunner as Record<string, unknown>
  for (const name of [
    'getRunStatus',
    'reconcileRunStatus',
    'reconcileExternalRunState',
    'readCoordinatorState',
    'writeCoordinatorState',
    'needsMoreCycles',
    'evaluateGate',
    'roundGate',
    'runMultiAgentReview',
    'finalizeRunLifecycle',
    'stopActiveReview',
    'revertFixerPatch',
    'reapplyFixerPatch',
    'hasActiveReviewForAgent',
    'latestWorkspaceRun',
    'workspacePointerRun',
    'pruneOldRunsInBucket',
    'clearWorkspaceRun',
    'RunRevisionConflictError',
    'saveRun',
    'mutateRunMeta'
  ]) {
    assert.ok(name in exportsObj, `src/review-runner.ts must export ${name}`)
  }
  // L5 dead exports must remain absent
  assert.equal('advanceAutoFixLoop' in exportsObj, false)
  assert.equal('shouldTriggerMultiAgentFixHandoff' in exportsObj, false)

  // Verify acyclic dependency DAG across src/runner/*.ts
  const runnerDir = path.resolve('src/runner')
  const files = fs.readdirSync(runnerDir).filter(f => f.endsWith('.ts'))
  assert.ok(files.length >= 12, 'expected modular src/runner/*.ts files')
  const graph: Record<string, string[]> = {}
  for (const f of files) {
    const src = fs.readFileSync(path.join(runnerDir, f), 'utf8')
    graph[f] = Array.from(new Set(Array.from(src.matchAll(/from\s+['"]\.\/([^'"]+)['"]/g)).map(m => `${m[1]}.ts`)))
  }
  const visiting = new Set<string>()
  const visited = new Set<string>()
  const dfs = (node: string, trail: string[]) => {
    visiting.add(node)
    for (const next of graph[node] || []) {
      assert.equal(visiting.has(next), false, `circular dependency detected: ${[...trail, next].join(' -> ')}`)
      if (!visited.has(next)) dfs(next, [...trail, next])
    }
    visiting.delete(node)
    visited.add(node)
  }
  for (const f of files) if (!visited.has(f)) dfs(f, [f])

  // Verify needsMoreCycles helper agrees with evaluateGate
  assert.equal(
    needsMoreCycles({
      round: 1,
      maxRounds: 3,
      allowDirectFixAndReReview: true,
      allowPassAtMaxRoundsWithoutMediumOrHigh: true,
      dispatchSettled: true,
      launched: [{ agent: 'codex', status: 'accepted', stage: 'reportReady', requested: {}, effective: {}, reportPath: '', findings: { parsed: true, verdict: 'blocked', high: 1, medium: 0, low: 0, info: 0, blocking: 1, total: 1 } }]
    }),
    true
  )
  assert.equal(
    needsMoreCycles({
      round: 1,
      maxRounds: 3,
      allowDirectFixAndReReview: true,
      allowPassAtMaxRoundsWithoutMediumOrHigh: true,
      dispatchSettled: true,
      launched: [{ agent: 'codex', status: 'accepted', stage: 'reportReady', requested: {}, effective: {}, reportPath: '', findings: { parsed: true, verdict: 'passWithNotes', high: 0, medium: 0, low: 2, info: 1, blocking: 0, total: 3 } }]
    }),
    false
  )
  assert.equal(
    evaluateGate({
      round: 1,
      maxRounds: 3,
      allowPassAtMaxRoundsWithoutMediumOrHigh: true,
      dispatchSettled: true,
      launched: [{ agent: 'codex', status: 'accepted', stage: 'reportReady', requested: {}, effective: {}, reportPath: '', findings: { parsed: true, verdict: 'passWithNotes', high: 0, medium: 0, low: 2, info: 1, blocking: 0, total: 3 } }]
    }).verdict,
    'PASS_WITH_NOTES'
  )

  // Worker RPC integration: cr.readReport stays read-only (does not mutate run-meta.json), while cr.getRunStatus reconciles!
  const proj = path.join(dir, 'worker-rpc-proj')
  fs.mkdirSync(proj)
  const ws = mkWorkspace(proj, 'id:ws-rpc-w3')
  const cfg = createDefaultConfig()
  cfg.reviewers = ['codex']
  cfg.reviewPolicy.autoCloseCompletedSessions = false
  const run = await new Promise<CrReviewLaunchResult>(resolve =>
    runMultiAgentReview({
      workspace: ws,
      config: cfg,
      catalog: discoverCatalog(true),
      clientRequestId: `req_rpc_${randomUUID().slice(0, 12)}`,
      dispatchMode: 'direct',
      onSettled: resolve,
      execute: async () => ({ stdout: okReply(), stderr: '' })
    })
  )
  const metaPath = path.join(run.reportDir, 'run-meta.json')
  const rawBefore = fs.readFileSync(metaPath, 'utf8')
  fs.writeFileSync(run.launched[0].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nAll clear\n')

  const host = mockHost({
    handlers: {
      'workspace.readContext': () => ({ workspaceId: ws.workspaceId, displayName: ws.displayName, branch: ws.branch, terminals: [] }),
      'workspace.list': () => ({ workspaces: [{ id: ws.workspaceId, name: ws.displayName, path: proj, kind: 'worktree', hostId: 'local', project: ws.project, branch: ws.branch }], truncated: false })
    }
  })
  const worker = await mountWorker(main, { host })
  try {
    const doc = await worker.request('cr.readReport', { kind: 'agent', agent: 'codex', clientRequestId: run.clientRequestId })
    assert.equal(doc.ok, true)
    assert.ok(doc.content?.includes('All clear'))
    assert.equal(fs.readFileSync(metaPath, 'utf8'), rawBefore, 'cr.readReport must stay pure read-only and never mutate run-meta.json')

    const status = (await worker.request('cr.getRunStatus', { clientRequestId: run.clientRequestId }))!
    assert.equal(status.reportsComplete, true, 'cr.getRunStatus must reconcile disk reports via reconcileRunStatus')
    assert.equal(status.gate?.verdict, 'PASS')
    assert.notEqual(fs.readFileSync(metaPath, 'utf8'), rawBefore)
  } finally {
    await worker.deactivate()
  }
}))
