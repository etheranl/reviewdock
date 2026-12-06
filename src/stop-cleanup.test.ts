import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { assert, test } from 'orca/testing'
import { discoverCatalog } from './catalog'
import { createDefaultConfig } from './config'
import type { CrReviewLaunchResult } from './protocol'
import {
  cleanupNativeClientSessionForItem,
  evaluateGate,
  finalizeRunLifecycle,
  isItemEligibleForNativeSessionCleanup,
  isRunActive,
  mutateRunMeta,
  needsPostReviewFinalization,
  reconcileRunStatus,
  resolveCodexBin,
  resolveDevinBin,
  runMultiAgentReview,
  stopActiveReview,
  writeCoordinatorState
} from './review-runner'

const ENV_KEYS = [
  'CR_MODEL_SWITCHER_CONFIG_PATH',
  'CR_MODEL_SWITCHER_REPORTS_DIR',
  'CR_MODEL_SWITCHER_ORCA_BIN',
  'CR_MODEL_SWITCHER_REPORT_STABILITY_MS',
  'CR_MODEL_SWITCHER_LIVE_PROBE_TTL_MS',
  'CR_MODEL_SWITCHER_SKIP_DISCOVERY',
  'REVIEWDOCK_DEVIN_SESSIONS_DB',
  'REVIEWDOCK_DEVIN_BIN',
  'REVIEWDOCK_CODEX_BIN',
  'REVIEWDOCK_SQLITE3_BIN',
  'CODEX_HOME'
] as const

async function isolated(fn: (dir: string) => Promise<void> | void) {
  const dir = fs.mkdtempSync(path.join(os.homedir(), '.cr-stop-cleanup-test-'))
  const saved = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]))
  process.env.CR_MODEL_SWITCHER_CONFIG_PATH = path.join(dir, 'cr-models.json')
  process.env.CR_MODEL_SWITCHER_REPORTS_DIR = path.join(dir, 'reports')
  process.env.CR_MODEL_SWITCHER_ORCA_BIN = path.join(dir, 'missing-orca')
  process.env.CR_MODEL_SWITCHER_REPORT_STABILITY_MS = '0'
  process.env.CR_MODEL_SWITCHER_LIVE_PROBE_TTL_MS = '0'
  process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY = '1'
  // Isolate native client paths by default so unit tests never touch host state.
  process.env.REVIEWDOCK_DEVIN_SESSIONS_DB = path.join(dir, 'missing-devin-sessions.db')
  process.env.REVIEWDOCK_DEVIN_BIN = path.join(dir, 'missing-devin')
  process.env.REVIEWDOCK_CODEX_BIN = path.join(dir, 'missing-codex')
  process.env.CODEX_HOME = path.join(dir, 'codex-home')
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

function mkWorkspace(dir: string, workspaceId = 'id:ws-stop-cleanup') {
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

function okLaunchReply(handle = `orca_session_id:${randomUUID()}`) {
  return JSON.stringify({
    ok: true,
    result: {
      operationId: `op_${randomUUID().slice(0, 8)}`,
      outcome: { kind: 'structured', handle },
      prompt: { outcome: 'journaled' }
    }
  })
}

function createLoggingMockCli(binPath: string, logPath: string): string {
  const script = [
    '#!/bin/sh',
    `printf '%s\\n' "$*" >> "${logPath.replace(/"/g, '\\"')}"`,
    'exit 0'
  ].join('\n') + '\n'
  fs.writeFileSync(binPath, script, { mode: 0o700 })
  return binPath
}

function readLoggedCalls(logPath: string): string[] {
  if (!fs.existsSync(logPath)) return []
  return fs.readFileSync(logPath, 'utf8').split(/\r?\n/).map(s => s.trim()).filter(Boolean)
}

function createDevinTestDb(
  dbPath: string,
  rows: {
    sessions: Array<{ id: string; workingDirectory: string; createdAtSec: number }>
    messageNodes?: Array<{ sessionId: string; nodeId: number; chatMessage: string; createdAtSec: number }>
    promptHistory?: Array<{ sessionId: string; content: string; timestampSec: number }>
  }
): void {
  const q = (s: string) => `'${s.replace(/'/g, "''")}'`
  const statements: string[] = [
    'CREATE TABLE sessions (id TEXT PRIMARY KEY, working_directory TEXT NOT NULL, backend_type TEXT NOT NULL, model TEXT NOT NULL, agent_mode TEXT NOT NULL, created_at INTEGER NOT NULL, last_activity_at INTEGER NOT NULL);',
    'CREATE TABLE message_nodes (row_id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, node_id INTEGER NOT NULL, parent_node_id INTEGER, chat_message TEXT NOT NULL, created_at INTEGER NOT NULL);',
    'CREATE TABLE prompt_history (id INTEGER PRIMARY KEY AUTOINCREMENT, content TEXT NOT NULL, timestamp INTEGER NOT NULL, session_id TEXT NOT NULL);'
  ]
  for (const s of rows.sessions) {
    statements.push(
      `INSERT INTO sessions (id, working_directory, backend_type, model, agent_mode, created_at, last_activity_at) VALUES (${q(s.id)}, ${q(s.workingDirectory)}, 'cli', 'default', 'default', ${Math.trunc(s.createdAtSec)}, ${Math.trunc(s.createdAtSec)});`
    )
  }
  for (const m of rows.messageNodes ?? []) {
    statements.push(
      `INSERT INTO message_nodes (session_id, node_id, parent_node_id, chat_message, created_at) VALUES (${q(m.sessionId)}, ${Math.trunc(m.nodeId)}, NULL, ${q(m.chatMessage)}, ${Math.trunc(m.createdAtSec)});`
    )
  }
  for (const p of rows.promptHistory ?? []) {
    statements.push(
      `INSERT INTO prompt_history (content, timestamp, session_id) VALUES (${q(p.content)}, ${Math.trunc(p.timestampSec)}, ${q(p.sessionId)});`
    )
  }
  execFileSync('sqlite3', [dbPath, statements.join('\n')], { encoding: 'utf8' })
}

function writeCodexRollout(
  codexHome: string,
  dateMs: number,
  fileName: string,
  sessionId: string,
  bodyLines: string[],
  metaTimestampIsoOrOpts?: string | {
    metaTimestampIso?: string
    omitTimestamp?: boolean
    cwd?: string
    dirMode?: 'utc' | 'local'
    dirDateMs?: number
  }
): string {
  const opts = typeof metaTimestampIsoOrOpts === 'string'
    ? { metaTimestampIso: metaTimestampIsoOrOpts }
    : (metaTimestampIsoOrOpts ?? {})
  const d = new Date(dateMs)
  const dirDate = new Date(opts.dirDateMs ?? dateMs)
  const useLocal = opts.dirMode === 'local'
  const yyyy = String(useLocal ? dirDate.getFullYear() : dirDate.getUTCFullYear()).padStart(4, '0')
  const mm = String((useLocal ? dirDate.getMonth() : dirDate.getUTCMonth()) + 1).padStart(2, '0')
  const dd = String(useLocal ? dirDate.getDate() : dirDate.getUTCDate()).padStart(2, '0')
  const dayDir = path.join(codexHome, 'sessions', yyyy, mm, dd)
  fs.mkdirSync(dayDir, { recursive: true })
  const fullPath = path.join(dayDir, fileName)
  const tsValue = opts.metaTimestampIso ?? d.toISOString()
  const metaLine = JSON.stringify({
    ...(opts.omitTimestamp ? {} : { timestamp: tsValue }),
    type: 'session_meta',
    payload: {
      session_id: sessionId,
      id: sessionId,
      ...(opts.omitTimestamp ? {} : { timestamp: tsValue }),
      ...(opts.cwd ? { cwd: opts.cwd } : {})
    }
  })
  fs.writeFileSync(fullPath, [metaLine, ...bodyLines].join('\n') + '\n', 'utf8')
  return fullPath
}

// ── Scenario 1: launched-session + stopRequestedAt + coordinator-state.json halted/stopped -> immediate STOPPED & inactive ──
test('Scenario 1: launched-session stop converges immediately via coordinator-state halted/stopped & undispatched cancellation', async () => isolated(async (dir) => {
  const proj = path.join(dir, 'repo-s1')
  fs.mkdirSync(proj, { recursive: true })
  const ws = mkWorkspace(proj)
  const cfg = createDefaultConfig()
  cfg.reviewers = ['codex', 'devin']

  const coordUuid = randomUUID()
  const run = await new Promise<CrReviewLaunchResult>(resolve =>
    runMultiAgentReview({
      workspace: ws,
      config: cfg,
      catalog: discoverCatalog(true),
      clientRequestId: `req_s1_${randomUUID().slice(0, 10)}`,
      dispatchMode: 'orchestrated',
      onSettled: resolve,
      execute: async (_bin, args) => {
        if (args[0] === 'terminal' && args[1] === 'list') return { stdout: JSON.stringify({ ok: true, result: { terminals: [], visualLayouts: [] } }), stderr: '' }
        if (args[0] === 'agent' && args[1] === 'list') return { stdout: JSON.stringify({ ok: true, result: { agents: [] } }), stderr: '' }
        return { stdout: okLaunchReply(`orca_session_id:${coordUuid}`), stderr: '' }
      }
    })
  )
  assert.equal(run.coordinator?.strategy, 'launched-session')
  assert.equal(isRunActive(run), true)

  // Case 1A: Even with a bound dispatchId on codex and undispatched devin, once stopRequestedAt + coordinator-state.json phase='halted'
  // (with codex no longer in active dispatches) are present, reconcileRunStatus immediately cancels all unfinished items.
  const stopTs = Date.now()
  mutateRunMeta(run.reportDir, (disk) => {
    disk.stopRequestedAt = stopTs
    disk.stopReason = 'user'
    disk.stopCoordinatorDelivery = 'delivered'
    disk.launched[0].dispatchId = 'ctx_s1_codex'
    return true
  })
  writeCoordinatorState(run.reportDir, {
    schemaVersion: 1,
    runId: run.runId,
    round: 1,
    maxRounds: 3,
    projectDir: proj,
    phase: 'halted',
    decision: 'halted',
    reason: 'Stopped by user request',
    expectedReviewers: ['codex', 'devin'],
    dispatches: [
      { agent: 'codex', dispatchId: 'ctx_s1_codex', status: 'completed' }
    ],
    updatedAt: stopTs
  })

  const reconciled = reconcileRunStatus(run.clientRequestId)!
  assert.equal(reconciled.launched[0].status, 'cancelled', 'bound item not in active dispatches must converge to cancelled on coordinator halted')
  assert.equal(reconciled.launched[1].status, 'cancelled', 'undispatched launched-session item must converge to cancelled')
  assert.equal(evaluateGate(reconciled).verdict, 'STOPPED')
  assert.equal(isRunActive(reconciled), false)
  assert.ok(reconciled.completedAt, 'converged stopped run must record completedAt')

  // Case 1B: coordinator-state.json explicitly accepts phase='stopped' and converges launched-session even without dispatchIds
  const run2 = await new Promise<CrReviewLaunchResult>(resolve =>
    runMultiAgentReview({
      workspace: ws,
      config: cfg,
      catalog: discoverCatalog(true),
      clientRequestId: `req_s1b_${randomUUID().slice(0, 10)}`,
      dispatchMode: 'orchestrated',
      resetRound: true,
      onSettled: resolve,
      execute: async (_bin, args) => {
        if (args[0] === 'terminal' && args[1] === 'list') return { stdout: JSON.stringify({ ok: true, result: { terminals: [], visualLayouts: [] } }), stderr: '' }
        if (args[0] === 'agent' && args[1] === 'list') return { stdout: JSON.stringify({ ok: true, result: { agents: [] } }), stderr: '' }
        return { stdout: okLaunchReply(), stderr: '' }
      }
    })
  )
  const stop2 = await stopActiveReview({
    run: run2,
    execute: async () => ({ stdout: JSON.stringify({ ok: true, result: { status: 'accepted' } }), stderr: '' })
  })
  writeCoordinatorState(run2.reportDir, {
    schemaVersion: 1,
    runId: run2.runId,
    round: 1,
    maxRounds: 3,
    projectDir: proj,
    phase: 'stopped',
    expectedReviewers: ['codex', 'devin'],
    updatedAt: Date.now()
  })
  const reconciled2 = reconcileRunStatus(run2.clientRequestId)!
  assert.equal(stop2.run.launched.every(x => x.status === 'cancelled'), true, 'launched-session stopActiveReview must cancel undispatched items immediately')
  assert.equal(evaluateGate(reconciled2).verdict, 'STOPPED')
  assert.equal(isRunActive(reconciled2), false)
}))

// ── Scenario 2: stopActiveReview refreshes latest disk evidence, chains worker-stop -> worker-release, and sweeps stragglers via worker-list --run ──
test('Scenario 2: stopActiveReview chains worker-stop + worker-release and sweeps straggler workers via worker-list --run', async () => isolated(async (dir) => {
  const proj = path.join(dir, 'repo-s2')
  fs.mkdirSync(proj, { recursive: true })
  const ws = mkWorkspace(proj)
  const cfg = createDefaultConfig()
  cfg.reviewers = ['codex', 'devin', 'claude']

  const coordUuid = randomUUID()
  const run = await new Promise<CrReviewLaunchResult>(resolve =>
    runMultiAgentReview({
      workspace: ws,
      config: cfg,
      catalog: discoverCatalog(true),
      clientRequestId: `req_s2_${randomUUID().slice(0, 10)}`,
      dispatchMode: 'orchestrated',
      onSettled: resolve,
      execute: async (_bin, args) => {
        if (args[0] === 'terminal' && args[1] === 'list') return { stdout: JSON.stringify({ ok: true, result: { terminals: [], visualLayouts: [] } }), stderr: '' }
        if (args[0] === 'agent' && args[1] === 'list') return { stdout: JSON.stringify({ ok: true, result: { agents: [] } }), stderr: '' }
        return { stdout: okLaunchReply(`orca_session_id:${coordUuid}`), stderr: '' }
      }
    })
  )

  // Simulate Stop clicked seconds after launch: memory `run` still has dispatchId=undefined & orchestrationRunId=undefined,
  // while `orchestration-run.json` and `dispatch-codex.out` just landed on disk, and `devin` / `claude` only appear in `worker-list --run`!
  fs.writeFileSync(
    path.join(run.reportDir, 'orchestration-run.json'),
    JSON.stringify({ ok: true, result: { runId: 'run_sweep_99' } })
  )
  fs.writeFileSync(
    path.join(run.reportDir, 'dispatch-codex.out'),
    JSON.stringify({ ok: true, result: { dispatchId: 'ctx_codex_1', taskId: 'task_codex_1', terminal: `structworker_${randomUUID()}`, mode: 'structured' } })
  )

  const cliCalls: string[][] = []
  const stopRes = await stopActiveReview({
    run, // stale snapshot without dispatchId / orchestrationRunId
    execute: async (_bin, args) => {
      cliCalls.push(args)
      if (args[0] === 'orchestration' && args[1] === 'worker-list') {
        assert.ok(args.includes('--run') && args.includes('run_sweep_99'))
        return {
          stdout: JSON.stringify({
            ok: true,
            result: {
              workers: [
                // Coordinator itself -> MUST be skipped!
                { dispatchId: 'ctx_coord_self', liveness: 'live', terminalState: 'active', terminal: `orca_session_id:${coordUuid}`, agent: 'codex' },
                // Already released -> MUST be skipped!
                { dispatchId: 'ctx_already_gone', liveness: 'exited', terminalState: 'released', agent: 'pi' },
                // Straggler live devin worker whose dispatch-devin.out hasn't landed yet -> worker-stop THEN worker-release!
                { dispatchId: 'ctx_devin_straggler', taskId: 'task_devin_2', liveness: 'live', terminalState: 'active', terminal: `structworker_${randomUUID()}`, agent: 'devin/default' },
                // Exited claude worker stuck in reclaimable -> worker-release directly (no duplicate worker-stop needed)!
                { dispatchId: 'ctx_claude_reclaim', taskId: 'task_claude_3', liveness: 'exited', terminalState: 'reclaimable', terminal: 'term_claude_3', agent: 'claude/opus' }
              ]
            }
          }),
          stderr: ''
        }
      }
      if (args[0] === 'orchestration' && args[1] === 'worker-release') {
        return { stdout: JSON.stringify({ ok: true, result: { terminalState: 'released' } }), stderr: '' }
      }
      return { stdout: JSON.stringify({ ok: true, result: { status: 'accepted' } }), stderr: '' }
    }
  })

  // 1) codex (refreshed from dispatch-codex.out): worker-stop immediately followed by worker-release
  const codexStopIdx = cliCalls.findIndex(a => a[0] === 'orchestration' && a[1] === 'worker-stop' && a.includes('ctx_codex_1'))
  const codexRelIdx = cliCalls.findIndex(a => a[0] === 'orchestration' && a[1] === 'worker-release' && a.includes('ctx_codex_1'))
  assert.ok(codexStopIdx >= 0 && codexRelIdx > codexStopIdx, 'codex must call worker-stop immediately followed by worker-release')

  // 2) straggler devin (from worker-list --run): worker-stop followed by worker-release
  const devinStopIdx = cliCalls.findIndex(a => a[0] === 'orchestration' && a[1] === 'worker-stop' && a.includes('ctx_devin_straggler'))
  const devinRelIdx = cliCalls.findIndex(a => a[0] === 'orchestration' && a[1] === 'worker-release' && a.includes('ctx_devin_straggler'))
  assert.ok(devinStopIdx >= 0 && devinRelIdx > devinStopIdx, 'straggler live devin worker must be stopped and released')

  // 3) reclaimable exited claude (from worker-list --run): worker-release without unnecessary worker-stop
  assert.equal(cliCalls.some(a => a[0] === 'orchestration' && a[1] === 'worker-stop' && a.includes('ctx_claude_reclaim')), false)
  assert.equal(cliCalls.some(a => a[0] === 'orchestration' && a[1] === 'worker-release' && a.includes('ctx_claude_reclaim')), true)

  // 4) coordinator self & already-released workers MUST NEVER be touched
  assert.equal(cliCalls.some(a => a.includes('ctx_coord_self')), false, 'coordinator worker must never be stopped or released')
  assert.equal(cliCalls.some(a => a.includes('ctx_already_gone')), false, 'already-released worker must be skipped')

  // 5) Persisted run-meta.json records orchestrationRunId, dispatchIds, taskIds, release statuses, and STOPPED verdict
  const persisted = reconcileRunStatus(run.clientRequestId)!
  assert.equal(persisted.coordinator?.orchestrationRunId, 'run_sweep_99')
  assert.equal(persisted.launched.find(x => x.agent === 'codex')?.sessionCloseStatus, 'closed')
  assert.equal(persisted.launched.find(x => x.agent === 'codex')?.taskId, 'task_codex_1')
  assert.equal(persisted.launched.find(x => x.agent === 'devin')?.dispatchId, 'ctx_devin_straggler')
  assert.equal(persisted.launched.find(x => x.agent === 'devin')?.sessionCloseStatus, 'closed')
  assert.equal(persisted.launched.find(x => x.agent === 'claude')?.sessionCloseStatus, 'closed')
  assert.equal(evaluateGate(persisted).verdict, 'STOPPED')
  assert.equal(isRunActive(persisted), false)
  assert.equal(stopRes.aborted.includes('codex'), true)
  assert.equal(stopRes.aborted.includes('devin'), true)
}))

// ── Scenario 3: finalizeRunLifecycle under stopRequestedAt releases cancelled/failed sub-reviewers immediately with zero 45s grace ──
test('Scenario 3: finalizeRunLifecycle forces immediate worker-stop + worker-release (and term close fallback) without 45s grace on stopRequestedAt', async () => isolated(async (dir) => {
  const proj = path.join(dir, 'repo-s3')
  fs.mkdirSync(proj, { recursive: true })
  const ws = mkWorkspace(proj)
  const cfg = createDefaultConfig()
  cfg.reviewers = ['codex', 'devin']

  const run = await new Promise<CrReviewLaunchResult>(resolve =>
    runMultiAgentReview({
      workspace: ws,
      config: cfg,
      catalog: discoverCatalog(true),
      clientRequestId: `req_s3_${randomUUID().slice(0, 10)}`,
      dispatchMode: 'orchestrated',
      onSettled: resolve,
      execute: async (_bin, args) => {
        if (args[0] === 'terminal' && args[1] === 'list') return { stdout: JSON.stringify({ ok: true, result: { terminals: [], visualLayouts: [] } }), stderr: '' }
        if (args[0] === 'agent' && args[1] === 'list') return { stdout: JSON.stringify({ ok: true, result: { agents: [] } }), stderr: '' }
        return { stdout: okLaunchReply(), stderr: '' }
      }
    })
  )

  const now = Date.now()
  // Both items are cancelled / failed (ZERO reportReady items!), with active dispatchIds and a term_* handle on devin.
  const stoppedMeta = mutateRunMeta(run.reportDir, (disk) => {
    disk.stopRequestedAt = now
    disk.stopReason = 'user'
    disk.launched[0].status = 'cancelled'
    disk.launched[0].completedAt = now
    disk.launched[0].dispatchId = 'ctx_s3_codex'
    disk.launched[0].launchRef = `structworker_${randomUUID()}`
    disk.launched[1].status = 'failed'
    disk.launched[1].completedAt = now
    disk.launched[1].dispatchId = 'ctx_s3_devin'
    disk.launched[1].launchRef = 'term_s3_devin'
    return true
  })

  assert.equal(needsPostReviewFinalization(stoppedMeta), true, 'cancelled/failed stopped items must trigger post-review finalization even with zero reportReady')

  const calls: string[][] = []
  let codexStopped = false
  const finalized = (await finalizeRunLifecycle({
    run: stoppedMeta,
    now,
    settleGraceMs: 45_000, // full 45s grace configured, must be bypassed because stopRequestedAt is set!
    execute: async (_bin, args) => {
      calls.push(args)
      if (args[0] === 'orchestration' && args[1] === 'worker-release' && args.includes('ctx_s3_codex')) {
        if (!codexStopped) {
          return { stdout: JSON.stringify({ ok: false, error: { code: 'dispatch_inactive', message: 'only a settled worker can release' } }), stderr: '' }
        }
        return { stdout: JSON.stringify({ ok: true, result: { terminalState: 'released' } }), stderr: '' }
      }
      if (args[0] === 'orchestration' && args[1] === 'worker-stop' && args.includes('ctx_s3_codex')) {
        codexStopped = true
        return { stdout: JSON.stringify({ ok: true }), stderr: '' }
      }
      if (args[0] === 'orchestration' && args[1] === 'worker-release' && args.includes('ctx_s3_devin')) {
        // Always pending -> forces fallback to `terminal close --tab` on term_s3_devin!
        return { stdout: JSON.stringify({ ok: false, error: { code: 'dispatch_inactive', message: 'release_pending' } }), stderr: '' }
      }
      if (args[0] === 'orchestration' && args[1] === 'worker-stop' && args.includes('ctx_s3_devin')) {
        return { stdout: JSON.stringify({ ok: true }), stderr: '' }
      }
      if (args[0] === 'terminal' && args[1] === 'close' && args.includes('term_s3_devin')) {
        assert.ok(args.includes('--tab'))
        return { stdout: JSON.stringify({ ok: true }), stderr: '' }
      }
      return { stdout: JSON.stringify({ ok: true }), stderr: '' }
    }
  }))!

  // codex: worker-release(pending) -> immediate worker-stop -> worker-release(closed) in a SINGLE pass!
  const codexSeq = calls.filter(a => a.includes('ctx_s3_codex')).map(a => a[1])
  assert.deepEqual(codexSeq, ['worker-release', 'worker-stop', 'worker-release'])
  assert.equal(finalized.launched[0].sessionCloseStatus, 'closed')

  // devin: worker-release(pending) -> immediate worker-stop -> worker-release(pending) -> terminal close --tab(closed)!
  assert.equal(calls.some(a => a[0] === 'orchestration' && a[1] === 'worker-stop' && a.includes('ctx_s3_devin')), true)
  assert.equal(calls.some(a => a[0] === 'terminal' && a[1] === 'close' && a.includes('term_s3_devin') && a.includes('--tab')), true)
  assert.equal(finalized.launched[1].sessionCloseStatus, 'closed')
  assert.equal(needsPostReviewFinalization(finalized), false)
}))

// ── Scenario 4: Devin native SQLite cleanup matches ONLY strong-fingerprinted worker sessions, never touches unrelated/coordinator sessions, and handles missing DB safely ──
test('Scenario 4: Devin native cleanup uses strict multi-factor matching, spares unrelated/coordinator sessions, and skips missing DB without creating 0-byte file', async () => isolated(async (dir) => {
  const proj = path.join(dir, 'repo-s4')
  const otherProj = path.join(dir, 'repo-other')
  fs.mkdirSync(proj, { recursive: true })
  fs.mkdirSync(otherProj, { recursive: true })
  const startedAt = Date.now()
  const startedSec = Math.floor(startedAt / 1000)
  const dynamicRunId = `${new Date(startedAt).toISOString().replace(/[-:.]/g, '')}-s4`
  const reportDir = path.join(dir, 'reports', 'bucket', dynamicRunId)
  fs.mkdirSync(reportDir, { recursive: true })
  const workerUuid = randomUUID()
  const coordUuid = randomUUID()

  const baseRun: CrReviewLaunchResult = {
    runId: dynamicRunId,
    revision: 1,
    clientRequestId: `req_s4_${randomUUID().slice(0, 10)}`,
    round: 1,
    startedAt,
    stopRequestedAt: startedAt + 5_000,
    stopReason: 'user',
    project: 'repo-s4',
    workspacePath: proj,
    dispatchSettled: true,
    ownerPid: process.pid,
    workspaceId: 'id:ws-s4',
    hostId: 'local',
    kind: 'worktree',
    branch: 'main',
    reportDir,
    focus: '',
    maxRounds: 3,
    allowPassAtMaxRoundsWithoutMediumOrHigh: false,
    autoCloseCompletedSessions: true,
    dispatchMode: 'orchestrated',
    coordinator: {
      strategy: 'launched-session',
      reusedExisting: false,
      agent: 'devin',
      handle: `orca_session_id:${coordUuid}`,
      launchSurface: 'chat',
      specPath: path.join(reportDir, 'coordinator-spec.md')
    },
    selectionSource: 'configured',
    authorizedSubstitutes: [],
    expected: ['devin'],
    actual: [],
    failed: ['devin'],
    reportsComplete: false,
    launched: [
      {
        agent: 'devin',
        status: 'cancelled',
        stage: 'promptDelivered',
        requested: {},
        effective: {},
        reportPath: path.join(reportDir, 'devin-review.md'),
        launchRef: `structworker_${workerUuid}`,
        dispatchId: 'ctx_devin_s4',
        taskId: 'task_devin_unique_42'
      }
    ]
  }

  // Part A: Missing DB file -> must skip cleanly and MUST NOT create a 0-byte file!
  const missingDb = path.join(dir, 'does-not-exist', 'sessions.db')
  const devinLog = path.join(dir, 'devin-calls.log')
  const mockDevin = createLoggingMockCli(path.join(dir, 'mock-devin.sh'), devinLog)
  process.env.REVIEWDOCK_DEVIN_SESSIONS_DB = missingDb
  process.env.REVIEWDOCK_DEVIN_BIN = mockDevin

  const missingRes = await cleanupNativeClientSessionForItem(baseRun, structuredClone(baseRun.launched[0]), { now: startedAt + 6_000 })
  assert.equal(missingRes.status, 'skipped')
  assert.equal(fs.existsSync(missingDb), false, 'missing sessions.db must NEVER be created as a 0-byte file')
  assert.deepEqual(readLoggedCalls(devinLog), [])

  // Part B: Populated SQLite DB with 7 sessions -> ONLY exact worker-exclusive fingerprinted sub-reviewer sessions are removed (M1)!
  const dbPath = path.join(dir, 'sessions.db')
  const devinSpecPath = path.join(reportDir, 'spec-devin.md')
  createDevinTestDb(dbPath, {
    sessions: [
      // Match 1: matched via message_nodes containing worker-exclusive spec-devin.md
      { id: 'devin-match-spec', workingDirectory: proj, createdAtSec: startedSec + 2 },
      // Match 2: matched via prompt_history containing item.taskId
      { id: 'devin-match-task', workingDirectory: proj, createdAtSec: startedSec + 3 },
      // M1 Negative Guard: User session referencing ONLY item.reportPath/reportDir without worker-exclusive fingerprint -> MUST NOT BE TOUCHED!
      { id: 'devin-user-mentions-report', workingDirectory: proj, createdAtSec: startedSec + 3 },
      // Unrelated user Devin session in SAME workspace created at the same time -> MUST NOT BE TOUCHED!
      { id: 'devin-user-chat', workingDirectory: proj, createdAtSec: startedSec + 4 },
      // Different workspace even with matching text -> MUST NOT BE TOUCHED!
      { id: 'devin-other-ws', workingDirectory: otherProj, createdAtSec: startedSec + 2 },
      // Older timestamp (< startedSec - 10) -> MUST NOT BE TOUCHED!
      { id: 'devin-too-old', workingDirectory: proj, createdAtSec: startedSec - 120 },
      // Coordinator's own Devin session referencing coordinator-spec.md in reportDir -> MUST NOT BE TOUCHED!
      { id: 'devin-coordinator-own', workingDirectory: proj, createdAtSec: startedSec }
    ],
    messageNodes: [
      { sessionId: 'devin-match-spec', nodeId: 1, chatMessage: JSON.stringify({ role: 'user', content: `Read and execute the read-only review spec at ${devinSpecPath}` }), createdAtSec: startedSec + 2 },
      { sessionId: 'devin-user-mentions-report', nodeId: 1, chatMessage: JSON.stringify({ role: 'user', content: `Please read ${baseRun.launched[0].reportPath} in ${reportDir} and summarize findings` }), createdAtSec: startedSec + 3 },
      { sessionId: 'devin-user-chat', nodeId: 1, chatMessage: JSON.stringify({ role: 'user', content: 'Please refactor the login page button styling' }), createdAtSec: startedSec + 4 },
      { sessionId: 'devin-other-ws', nodeId: 1, chatMessage: JSON.stringify({ role: 'user', content: `Spec path: ${devinSpecPath}` }), createdAtSec: startedSec + 2 },
      { sessionId: 'devin-too-old', nodeId: 1, chatMessage: JSON.stringify({ role: 'user', content: `Spec path: ${devinSpecPath}` }), createdAtSec: startedSec - 120 },
      { sessionId: 'devin-coordinator-own', nodeId: 1, chatMessage: JSON.stringify({ role: 'user', content: `Read and execute coordinator brief at ${path.join(reportDir, 'coordinator-spec.md')} (orca_session_id:${coordUuid})` }), createdAtSec: startedSec }
    ],
    promptHistory: [
      { sessionId: 'devin-match-task', content: 'You are a dispatched worker. Your task ID is: task_devin_unique_42', timestampSec: startedSec + 3 }
    ]
  })
  process.env.REVIEWDOCK_DEVIN_SESSIONS_DB = dbPath

  const res = await cleanupNativeClientSessionForItem(baseRun, structuredClone(baseRun.launched[0]), { now: startedAt + 6_000 })
  assert.equal(res.status, 'deleted')
  assert.deepEqual([...(res.sessionIds ?? [])].sort(), ['devin-match-spec', 'devin-match-task'])

  const calls = readLoggedCalls(devinLog).sort()
  assert.deepEqual(calls, ['rm --force devin-match-spec', 'rm --force devin-match-task'])
}))

// ── Scenario 5: Codex native archiving calls ONLY `codex archive <uuid>` (NEVER `delete`), respects review-summary.md gate on normal completion, and spares unrelated/coordinator sessions ──
test('Scenario 5: Codex native archiving calls only `codex archive <uuid>` (never delete) and spares unrelated & coordinator sessions', async () => isolated(async (dir) => {
  const proj = path.join(dir, 'repo-s5')
  fs.mkdirSync(proj, { recursive: true })
  const ws = mkWorkspace(proj)
  const cfg = createDefaultConfig()
  cfg.reviewers = ['codex']

  const codexHome = path.join(dir, 'codex-home-s5')
  const codexLog = path.join(dir, 'codex-calls.log')
  const mockCodex = createLoggingMockCli(path.join(dir, 'mock-codex.sh'), codexLog)
  process.env.CODEX_HOME = codexHome
  process.env.REVIEWDOCK_CODEX_BIN = mockCodex

  const coordUuid = randomUUID()
  const workerUuid = randomUUID()
  const run = await new Promise<CrReviewLaunchResult>(resolve =>
    runMultiAgentReview({
      workspace: ws,
      config: cfg,
      catalog: discoverCatalog(true),
      clientRequestId: `req_s5_${randomUUID().slice(0, 10)}`,
      dispatchMode: 'orchestrated',
      onSettled: resolve,
      execute: async (_bin, args) => {
        if (args[0] === 'terminal' && args[1] === 'list') return { stdout: JSON.stringify({ ok: true, result: { terminals: [], visualLayouts: [] } }), stderr: '' }
        if (args[0] === 'agent' && args[1] === 'list') return { stdout: JSON.stringify({ ok: true, result: { agents: [] } }), stderr: '' }
        return { stdout: okLaunchReply(`orca_session_id:${coordUuid}`), stderr: '' }
      }
    })
  )

  const startedAt = run.startedAt || Date.now()
  fs.writeFileSync(
    path.join(run.reportDir, 'dispatch-codex.out'),
    JSON.stringify({ ok: true, result: { dispatchId: 'ctx_codex_s5', taskId: 'task_codex_s5_99', terminal: `structworker_${workerUuid}`, mode: 'structured' } })
  )
  fs.writeFileSync(
    run.launched[0].reportPath,
    '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nAll clean.\n'
  )

  const matchRolloutUuid = randomUUID()
  const unrelatedRolloutUuid = randomUUID()
  const coordRolloutUuid = randomUUID()
  const oldRolloutUuid = randomUUID()

  // 1) Matching sub-reviewer rollout containing exact worker fingerprint
  writeCodexRollout(
    codexHome,
    startedAt + 2_000,
    'rollout-match.jsonl',
    matchRolloutUuid,
    [JSON.stringify({ type: 'response_item', payload: { text: `Your task ID is: task_codex_s5_99\nReport: ${run.launched[0].reportPath}` } })],
    { cwd: proj }
  )
  // 2) Unrelated user Codex conversation in same workspace & same day -> MUST NOT BE ARCHIVED!
  writeCodexRollout(
    codexHome,
    startedAt + 3_000,
    'rollout-user.jsonl',
    unrelatedRolloutUuid,
    [JSON.stringify({ type: 'response_item', payload: { text: `Working in ${proj} on regular feature development` } })],
    { cwd: proj }
  )
  // 3) Coordinator's own Codex conversation referencing coordinator-spec.md & coordUuid -> MUST NOT BE ARCHIVED!
  writeCodexRollout(
    codexHome,
    startedAt + 1_000,
    'rollout-coord.jsonl',
    coordRolloutUuid,
    [JSON.stringify({ type: 'response_item', payload: { text: `Read and execute coordinator brief at ${path.join(run.reportDir, 'coordinator-spec.md')} (orca_session_id:${coordUuid})` } })],
    { cwd: proj }
  )
  // 4) Stale earlier session (> 60s before startedAt) -> MUST NOT BE ARCHIVED!
  writeCodexRollout(
    codexHome,
    startedAt - 180_000,
    'rollout-old.jsonl',
    oldRolloutUuid,
    [JSON.stringify({ type: 'response_item', payload: { text: `Report dir: ${run.reportDir}` } })],
    { metaTimestampIso: new Date(startedAt - 180_000).toISOString(), cwd: proj }
  )

  // Before review-summary.md exists on disk, normal completion item is NOT yet eligible for native archive!
  const beforeFinalize = reconcileRunStatus(run.clientRequestId)!
  assert.equal(beforeFinalize.launched[0].stage, 'reportReady')
  assert.equal(isItemEligibleForNativeSessionCleanup(beforeFinalize, beforeFinalize.launched[0]), false, 'normal completion must wait until review-summary.md is persisted')

  // finalizeRunLifecycle writes review-summary.md first, releases worker, then runs `codex archive <uuid>`!
  const finalized = (await finalizeRunLifecycle({
    run: beforeFinalize,
    now: startedAt + 5_000,
    execute: async () => ({ stdout: JSON.stringify({ ok: true, result: { terminalState: 'released' } }), stderr: '' })
  }))!

  assert.ok(finalized.summaryDocPath && fs.existsSync(finalized.summaryDocPath), 'review-summary.md must be persisted before archiving')
  assert.equal(finalized.launched[0].nativeSessionCleanStatus, 'archived')
  assert.deepEqual(finalized.launched[0].nativeSessionIds, [matchRolloutUuid])
  assert.ok(finalized.launched[0].nativeSessionCleanedAt)

  const codexCalls = readLoggedCalls(codexLog)
  assert.deepEqual(codexCalls, [`archive ${matchRolloutUuid}`])
  assert.equal(codexCalls.some(c => /\bdelete\b/i.test(c)), false, 'MUST NEVER call `codex delete`')
}))

// ── Scenario 6: Both completion & stop paths preserve coordinator conversation and are idempotent on repeated reconcile/finalize ──
test('Scenario 6: coordinator session is preserved across normal completion and stop, with full idempotency and autoClose=false guard', async () => isolated(async (dir) => {
  const proj = path.join(dir, 'repo-s6')
  fs.mkdirSync(proj, { recursive: true })
  const ws = mkWorkspace(proj)

  const codexHome = path.join(dir, 'codex-home-s6')
  const codexLog = path.join(dir, 'codex-s6.log')
  const devinLog = path.join(dir, 'devin-s6.log')
  const dbPath = path.join(dir, 'devin-s6.db')
  process.env.CODEX_HOME = codexHome
  process.env.REVIEWDOCK_CODEX_BIN = createLoggingMockCli(path.join(dir, 'mock-codex-s6.sh'), codexLog)
  process.env.REVIEWDOCK_DEVIN_BIN = createLoggingMockCli(path.join(dir, 'mock-devin-s6.sh'), devinLog)
  process.env.REVIEWDOCK_DEVIN_SESSIONS_DB = dbPath

  // Part A: Reused focused-chat coordinator + stop path -> coordinator is NEVER closed/archived, sub-reviewers cleaned ONCE (idempotent)
  const cfg = createDefaultConfig()
  cfg.reviewers = ['codex', 'devin']
  const reusedCoordUuid = randomUUID()
  const codexWorkerUuid = randomUUID()
  const devinWorkerUuid = randomUUID()

  const execFocusedChat = async (_bin: string, args: string[]) => {
    const cmd = args.slice(0, 2).join(' ')
    if (cmd === 'terminal list') return { stdout: JSON.stringify({ ok: true, result: { terminals: [], visualLayouts: [] } }), stderr: '' }
    if (cmd === 'agent list') return { stdout: JSON.stringify({ ok: true, result: { agents: [{ kind: 'chat', agent: 'codex', state: 'idle', orcaSessionId: reusedCoordUuid, title: 'User Main Chat' }] } }), stderr: '' }
    if (cmd === 'worktree ps') return { stdout: JSON.stringify({ ok: true, result: { worktrees: [{ worktreeId: ws.workspaceId, path: proj, hostId: 'local', agents: [{ orcaSessionId: reusedCoordUuid, activity: { listed: true } }] }] } }), stderr: '' }
    if (cmd === 'agent send') return { stdout: JSON.stringify({ ok: true, result: { status: 'accepted', receipt: { requestId: 'req-chat-s6', orcaSessionId: reusedCoordUuid, delivery: 'immediate' } } }), stderr: '' }
    return { stdout: JSON.stringify({ ok: true }), stderr: '' }
  }

  const runStop = await new Promise<CrReviewLaunchResult>(resolve =>
    runMultiAgentReview({
      workspace: ws,
      config: cfg,
      catalog: discoverCatalog(true),
      clientRequestId: `req_s6_stop_${randomUUID().slice(0, 10)}`,
      onSettled: resolve,
      execute: execFocusedChat
    })
  )
  assert.equal(runStop.coordinator?.strategy, 'focused-chat')

  const startedAt = runStop.startedAt || Date.now()
  const startedSec = Math.floor(startedAt / 1000)
  fs.writeFileSync(path.join(runStop.reportDir, 'dispatch-codex.out'), JSON.stringify({ ok: true, result: { dispatchId: 'ctx_s6_codex', taskId: 'task_s6_codex', terminal: `structworker_${codexWorkerUuid}`, mode: 'structured' } }))
  fs.writeFileSync(path.join(runStop.reportDir, 'dispatch-devin.out'), JSON.stringify({ ok: true, result: { dispatchId: 'ctx_s6_devin', taskId: 'task_s6_devin', terminal: `structworker_${devinWorkerUuid}`, mode: 'structured' } }))

  const codexSubUuid = randomUUID()
  const codexCoordRolloutUuid = randomUUID()
  writeCodexRollout(codexHome, startedAt + 1_000, 'sub-codex.jsonl', codexSubUuid, [JSON.stringify({ text: `orca_session_id:${codexWorkerUuid}` })], { cwd: proj })
  writeCodexRollout(codexHome, startedAt + 500, 'coord-codex.jsonl', codexCoordRolloutUuid, [JSON.stringify({ text: `orca_session_id:${reusedCoordUuid} ${path.join(runStop.reportDir, 'coordinator-spec.md')}` })], { cwd: proj })
  createDevinTestDb(dbPath, {
    sessions: [{ id: 'devin-sub-s6', workingDirectory: proj, createdAtSec: startedSec + 1 }],
    messageNodes: [{ sessionId: 'devin-sub-s6', nodeId: 1, chatMessage: JSON.stringify({ role: 'user', content: `task_s6_devin ${runStop.launched[1].reportPath}` }), createdAtSec: startedSec + 1 }]
  })

  const orcaStopCalls: string[][] = []
  const stopped = await stopActiveReview({
    run: runStop,
    execute: async (_bin, args) => {
      orcaStopCalls.push(args)
      return { stdout: JSON.stringify({ ok: true, result: { status: 'accepted', terminalState: 'released' } }), stderr: '' }
    }
  })

  assert.equal(evaluateGate(stopped.run).verdict, 'STOPPED')
  assert.equal(isRunActive(stopped.run), false)
  // Coordinator handle was NEVER released or closed
  assert.equal(orcaStopCalls.some(a => (a[1] === 'worker-release' || a[1] === 'close') && a.some(x => x.includes(reusedCoordUuid))), false)
  assert.deepEqual(readLoggedCalls(codexLog), [`archive ${codexSubUuid}`])
  assert.deepEqual(readLoggedCalls(devinLog), ['rm --force devin-sub-s6'])

  // Repeat finalizeRunLifecycle & reconcileRunStatus -> summary written once, then completely idempotent (zero duplicate cleanups!)
  const afterFinalize1 = (await finalizeRunLifecycle({
    run: stopped.run,
    execute: async (_bin, args) => {
      orcaStopCalls.push(args)
      return { stdout: JSON.stringify({ ok: true }), stderr: '' }
    }
  }))!
  const callCountAfterFirstFinalize = orcaStopCalls.length
  assert.equal(needsPostReviewFinalization(afterFinalize1), false)
  const afterFinalize2 = (await finalizeRunLifecycle({
    run: afterFinalize1,
    execute: async (_bin, args) => {
      orcaStopCalls.push(args)
      return { stdout: JSON.stringify({ ok: true }), stderr: '' }
    }
  }))!
  assert.equal(orcaStopCalls.length, callCountAfterFirstFinalize, 'repeated finalizeRunLifecycle must make zero Orca CLI calls')
  assert.deepEqual(readLoggedCalls(codexLog), [`archive ${codexSubUuid}`], 'codex archive must remain idempotent')
  assert.deepEqual(readLoggedCalls(devinLog), ['rm --force devin-sub-s6'], 'devin rm must remain idempotent')
  assert.equal(afterFinalize2.launched[0].nativeSessionCleanStatus, 'archived')
  assert.equal(afterFinalize2.launched[1].nativeSessionCleanStatus, 'deleted')

  // Part B: autoCloseCompletedSessions === false must NOT touch native sessions
  const cfgNoClose = createDefaultConfig()
  cfgNoClose.reviewers = ['codex']
  cfgNoClose.reviewPolicy.autoCloseCompletedSessions = false
  const runNoClose = await new Promise<CrReviewLaunchResult>(resolve =>
    runMultiAgentReview({
      workspace: ws,
      config: cfgNoClose,
      catalog: discoverCatalog(true),
      clientRequestId: `req_s6_noclose_${randomUUID().slice(0, 10)}`,
      dispatchMode: 'orchestrated',
      resetRound: true,
      onSettled: resolve,
      execute: execFocusedChat
    })
  )
  const noCloseRolloutUuid = randomUUID()
  writeCodexRollout(codexHome, Date.now() + 1_000, 'noclose-codex.jsonl', noCloseRolloutUuid, [JSON.stringify({ text: runNoClose.launched[0].reportPath })], { cwd: proj })
  await stopActiveReview({
    run: runNoClose,
    execute: async () => ({ stdout: JSON.stringify({ ok: true, result: { status: 'accepted' } }), stderr: '' })
  })
  assert.deepEqual(readLoggedCalls(codexLog), [`archive ${codexSubUuid}`], 'autoCloseCompletedSessions=false must skip native session cleanup')
}))

// ── Scenario 7: Real Orca dispatched-worker format for Devin & coordinator protection against leaked worker taskId/reportPath ──
test('Scenario 7: Devin cleanup matches real Orca dispatched-worker header (with coordinator UUID declaration) while unconditionally sparing coordinator session echoing taskId/reportPath', async () => isolated(async (dir) => {
  const proj = path.join(dir, 'repo-s7')
  fs.mkdirSync(proj, { recursive: true })
  const startedAt = Date.now()
  const startedSec = Math.floor(startedAt / 1000)
  const runId = `${new Date(startedAt).toISOString().replace(/[-:.]/g, '')}-s7`
  const reportDir = path.join(dir, 'reports', 'bucket', runId)
  fs.mkdirSync(reportDir, { recursive: true })

  const coordUuid = randomUUID()
  const workerOrcaUuid = randomUUID()
  const differentLaunchRefUuid = randomUUID()
  const taskId = 'task_devin_real_orca_77'
  const reportPath = path.join(reportDir, 'devin-review.md')
  const specPath = path.join(reportDir, 'spec-devin.md')
  const coordSpecPath = path.join(reportDir, 'coordinator-spec.md')

  const run: CrReviewLaunchResult = {
    runId,
    revision: 1,
    clientRequestId: `req_s7_${randomUUID().slice(0, 10)}`,
    round: 1,
    startedAt,
    stopRequestedAt: startedAt + 5_000,
    stopReason: 'user',
    project: 'repo-s7',
    workspacePath: proj,
    dispatchSettled: true,
    ownerPid: process.pid,
    workspaceId: 'id:ws-s7',
    hostId: 'local',
    kind: 'worktree',
    branch: 'main',
    reportDir,
    focus: '',
    maxRounds: 3,
    allowPassAtMaxRoundsWithoutMediumOrHigh: false,
    autoCloseCompletedSessions: true,
    dispatchMode: 'orchestrated',
    coordinator: {
      strategy: 'focused-chat',
      reusedExisting: true,
      agent: 'devin',
      handle: `orca_session_id:${coordUuid}`,
      launchSurface: 'chat',
      specPath: coordSpecPath
    },
    selectionSource: 'configured',
    authorizedSubstitutes: [],
    expected: ['devin'],
    actual: [],
    failed: ['devin'],
    reportsComplete: false,
    launched: [
      {
        agent: 'devin',
        status: 'cancelled',
        stage: 'promptDelivered',
        requested: {},
        effective: {},
        reportPath,
        // Deliberately use a different structworker UUID than the worker's orca_session_id in prompt
        launchRef: `structworker_${differentLaunchRefUuid}`,
        dispatchId: 'ctx_devin_s7',
        taskId
      }
    ]
  }

  const dbPath = path.join(dir, 'devin-s7.db')
  const devinLog = path.join(dir, 'devin-s7.log')
  process.env.REVIEWDOCK_DEVIN_SESSIONS_DB = dbPath
  process.env.REVIEWDOCK_DEVIN_BIN = createLoggingMockCli(path.join(dir, 'mock-devin-s7.sh'), devinLog)

  const realWorkerPrompt = [
    'You are working inside Orca, a multi-agent IDE. You are a dispatched worker.',
    `Your coordinator's Orca session ID is: orca_session_id:${coordUuid}`,
    `Your task ID is: ${taskId}`,
    `Your Orca session ID is: orca_session_id:${workerOrcaUuid}`,
    '',
    `Read ${specPath} and review code that mentions literal "coordinator-spec.md" in source.`,
    `Write report to ${reportPath}.`
  ].join('\n')

  // Coordinator's own Devin session: has <reportDir>/coordinator-spec.md AND echoes child worker's taskId & reportPath in tool output!
  const coordInitialPrompt = `Read and execute the ReviewDock orchestration coordinator brief at ${coordSpecPath}`
  const coordToolEcho = `Dispatched devin worker: taskId=${taskId}, spec=${specPath}, report=${reportPath}`

  // Another coordinator session identified solely by its own Orca session ID (without coordinator-spec.md)
  const coordUuidOnlyPrompt = `Your Orca session ID is: orca_session_id:${coordUuid}\nTracking ${taskId} -> ${reportPath}`

  createDevinTestDb(dbPath, {
    sessions: [
      { id: 'devin-real-worker-1', workingDirectory: proj, createdAtSec: startedSec + 2 },
      { id: 'devin-coord-echo-1', workingDirectory: proj, createdAtSec: startedSec },
      { id: 'devin-coord-uuid-only', workingDirectory: proj, createdAtSec: startedSec + 1 }
    ],
    messageNodes: [
      { sessionId: 'devin-real-worker-1', nodeId: 1, chatMessage: JSON.stringify({ role: 'user', content: realWorkerPrompt }), createdAtSec: startedSec + 2 },
      { sessionId: 'devin-coord-echo-1', nodeId: 1, chatMessage: JSON.stringify({ role: 'user', content: coordInitialPrompt }), createdAtSec: startedSec },
      { sessionId: 'devin-coord-echo-1', nodeId: 2, chatMessage: JSON.stringify({ role: 'assistant', content: coordToolEcho }), createdAtSec: startedSec + 2 },
      { sessionId: 'devin-coord-uuid-only', nodeId: 1, chatMessage: JSON.stringify({ role: 'user', content: coordUuidOnlyPrompt }), createdAtSec: startedSec + 1 }
    ]
  })

  const res = await cleanupNativeClientSessionForItem(run, structuredClone(run.launched[0]), { now: startedAt + 6_000 })
  assert.equal(res.status, 'deleted')
  assert.deepEqual(res.sessionIds, ['devin-real-worker-1'])
  assert.deepEqual(readLoggedCalls(devinLog), ['rm --force devin-real-worker-1'])
}))

// ── Scenario 8: Real Codex rollout (>300 KiB preamble, payload.cwd isolation, coordinator echo protection, local-date dir, and CLI fallback paths) ──
test('Scenario 8: Codex two-stage scan handles >300 KiB preamble, payload.cwd isolation, coordinator protection, local/next-day date dirs, and binary fallbacks', async () => isolated(async (dir) => {
  const proj = path.join(dir, 'repo-s8')
  const otherProj = path.join(dir, 'repo-s8-other')
  fs.mkdirSync(proj, { recursive: true })
  fs.mkdirSync(otherProj, { recursive: true })

  const startedAt = Date.now()
  const runId = `${new Date(startedAt).toISOString().replace(/[-:.]/g, '')}-s8`
  const reportDir = path.join(dir, 'reports', 'bucket', runId)
  fs.mkdirSync(reportDir, { recursive: true })
  const summaryPath = path.join(reportDir, 'review-summary.md')
  fs.writeFileSync(summaryPath, '# Summary\nDone.\n', 'utf8')

  const coordUuid = randomUUID()
  const workerOrcaUuid = randomUUID()
  const launchRefUuid = randomUUID()
  const taskId = 'task_codex_real_orca_88'
  const reportPath = path.join(reportDir, 'codex-review.md')
  const specPath = path.join(reportDir, 'spec-codex.md')
  const coordSpecPath = path.join(reportDir, 'coordinator-spec.md')

  const run: CrReviewLaunchResult = {
    runId,
    revision: 1,
    clientRequestId: `req_s8_${randomUUID().slice(0, 10)}`,
    round: 1,
    startedAt,
    project: 'repo-s8',
    workspacePath: proj,
    dispatchSettled: true,
    ownerPid: process.pid,
    workspaceId: 'id:ws-s8',
    hostId: 'local',
    kind: 'worktree',
    branch: 'main',
    reportDir,
    summaryDocPath: summaryPath,
    focus: '',
    maxRounds: 3,
    allowPassAtMaxRoundsWithoutMediumOrHigh: false,
    autoCloseCompletedSessions: true,
    dispatchMode: 'orchestrated',
    coordinator: {
      strategy: 'focused-chat',
      reusedExisting: true,
      agent: 'codex',
      handle: `orca_session_id:${coordUuid}`,
      launchSurface: 'chat',
      specPath: coordSpecPath
    },
    selectionSource: 'configured',
    authorizedSubstitutes: [],
    expected: ['codex'],
    actual: ['codex'],
    failed: [],
    reportsComplete: true,
    launched: [
      {
        agent: 'codex',
        status: 'accepted',
        stage: 'reportReady',
        requested: {},
        effective: {},
        reportPath,
        launchRef: `structworker_${launchRefUuid}`,
        dispatchId: 'ctx_codex_s8',
        taskId
      }
    ]
  }

  const codexHome = path.join(dir, 'codex-home-s8')
  const codexLog = path.join(dir, 'codex-s8.log')
  process.env.CODEX_HOME = codexHome
  process.env.REVIEWDOCK_CODEX_BIN = createLoggingMockCli(path.join(dir, 'mock-codex-s8.sh'), codexLog)

  const pad300KiB = JSON.stringify({ type: 'response_item', payload: { text: 'A'.repeat(305 * 1024) } })
  const pad250KiB = JSON.stringify({ type: 'response_item', payload: { text: 'B'.repeat(250 * 1024) } })

  const workerLargeUuid = randomUUID()
  const workerLocalDayUuid = randomUUID()
  const coordLargeEchoUuid = randomUUID()
  const otherWorkspaceUuid = randomUUID()

  // 1) Real worker rollout with >300 KiB preamble before Orca worker header (including coordinator UUID declaration)
  writeCodexRollout(
    codexHome,
    startedAt + 2_000,
    'rollout-worker-300k.jsonl',
    workerLargeUuid,
    [
      pad300KiB,
      JSON.stringify({
        type: 'response_item',
        payload: {
          text: [
            'You are working inside Orca, a multi-agent IDE. You are a dispatched worker.',
            `Your coordinator's Orca session ID is: orca_session_id:${coordUuid}`,
            `Your task ID is: ${taskId}`,
            `Your Orca session ID is: orca_session_id:${workerOrcaUuid}`,
            `Review spec: ${specPath} -> ${reportPath}`
          ].join('\n')
        }
      })
    ],
    { cwd: proj }
  )

  // 2) Same-workspace coordinator rollout: >300 KiB preamble -> coordinator-spec.md -> 550 KiB tool echo of worker taskId & codex-review.md -> MUST BE SPARED!
  writeCodexRollout(
    codexHome,
    startedAt + 1_000,
    'rollout-coord-550k.jsonl',
    coordLargeEchoUuid,
    [
      pad300KiB,
      JSON.stringify({ type: 'response_item', payload: { text: `Read and execute coordinator brief at ${coordSpecPath}` } }),
      pad250KiB,
      JSON.stringify({ type: 'response_item', payload: { text: `Tool output: taskId=${taskId}, report=${reportPath}, spec=${specPath}` } })
    ],
    { cwd: proj }
  )

  // 3) Other-workspace rollout (payload.cwd = otherProj) even mentioning item.reportPath -> MUST BE SKIPPED!
  writeCodexRollout(
    codexHome,
    startedAt + 3_000,
    'rollout-other-ws.jsonl',
    otherWorkspaceUuid,
    [
      JSON.stringify({ type: 'response_item', payload: { text: `Mentions ${reportPath} and ${taskId}` } })
    ],
    { cwd: otherProj }
  )

  // 4) Matching worker rollout stored under local-date / +1 day boundary directory (simulating UTC vs local timezone date rollover) -> MUST BE FOUND & ARCHIVED!
  writeCodexRollout(
    codexHome,
    startedAt + 4_000,
    'rollout-local-day-boundary.jsonl',
    workerLocalDayUuid,
    [
      JSON.stringify({
        type: 'response_item',
        payload: {
          text: `Your coordinator's Orca session ID is: orca_session_id:${coordUuid}\nYour task ID is: ${taskId}\nReport: ${reportPath}`
        }
      })
    ],
    { cwd: proj, dirMode: 'local', dirDateMs: startedAt + 86_400_000 }
  )

  const res = await cleanupNativeClientSessionForItem(run, structuredClone(run.launched[0]), { now: startedAt + 10_000 })
  assert.equal(res.status, 'archived')
  assert.deepEqual([...(res.sessionIds ?? [])].sort(), [workerLargeUuid, workerLocalDayUuid].sort())

  const calls = readLoggedCalls(codexLog).sort()
  assert.deepEqual(calls, [`archive ${workerLargeUuid}`, `archive ${workerLocalDayUuid}`].sort())
  assert.equal(calls.some(c => /\bdelete\b/i.test(c)), false, 'MUST NEVER call `codex delete`')

  // Verify macOS/Linux fallback binary paths for resolveCodexBin and resolveDevinBin
  const fakeHome = '/mock-home'
  assert.equal(
    resolveCodexBin('linux', { PATH: '', HOME: fakeHome }, p => p === '/usr/local/bin/codex'),
    '/usr/local/bin/codex'
  )
  assert.equal(
    resolveCodexBin('linux', { PATH: '', HOME: fakeHome }, p => p === `${fakeHome}/.local/bin/codex`),
    `${fakeHome}/.local/bin/codex`
  )
  assert.equal(
    resolveDevinBin('darwin', { PATH: '', HOME: fakeHome }, p => p === '/opt/homebrew/bin/devin'),
    '/opt/homebrew/bin/devin'
  )
  assert.equal(
    resolveDevinBin('linux', { PATH: '', HOME: fakeHome }, p => p === '/usr/local/bin/devin'),
    '/usr/local/bin/devin'
  )
}))

// ── Scenario 9: Strict negative guards for missing Codex cwd/timestamp and user sessions mentioning only reportDir/reportPath ──
test('Scenario 9: Codex rollouts missing cwd or timestamp are skipped even with workerExclusive fingerprints, and user Devin/Codex sessions mentioning only reportDir/reportPath are never deleted or archived', async () => isolated(async (dir) => {
  const proj = path.join(dir, 'repo-s9')
  fs.mkdirSync(proj, { recursive: true })
  const startedAt = Date.now()
  const startedSec = Math.floor(startedAt / 1000)
  const runId = `${new Date(startedAt).toISOString().replace(/[-:.]/g, '')}-s9`
  const reportDir = path.join(dir, 'reports', 'bucket', runId)
  fs.mkdirSync(reportDir, { recursive: true })
  const summaryPath = path.join(reportDir, 'review-summary.md')
  fs.writeFileSync(summaryPath, '# Summary\nDone.\n', 'utf8')

  const coordUuid = randomUUID()
  const devinWorkerUuid = randomUUID()
  const codexWorkerUuid = randomUUID()
  const devinTaskId = 'task_s9_devin_only_11'
  const codexTaskId = 'task_s9_codex_only_22'
  const devinReportPath = path.join(reportDir, 'devin-review.md')
  const codexReportPath = path.join(reportDir, 'codex-review.md')
  const codexSpecPath = path.join(reportDir, 'spec-codex.md')
  fs.writeFileSync(devinReportPath, '# devin report\n', 'utf8')
  fs.writeFileSync(codexReportPath, '# codex report\n', 'utf8')

  const run: CrReviewLaunchResult = {
    runId,
    revision: 1,
    clientRequestId: `req_s9_${randomUUID().slice(0, 10)}`,
    round: 1,
    startedAt,
    project: 'repo-s9',
    workspacePath: proj,
    dispatchSettled: true,
    ownerPid: process.pid,
    workspaceId: 'id:ws-s9',
    hostId: 'local',
    kind: 'worktree',
    branch: 'main',
    reportDir,
    summaryDocPath: summaryPath,
    focus: '',
    maxRounds: 3,
    allowPassAtMaxRoundsWithoutMediumOrHigh: true,
    autoCloseCompletedSessions: true,
    dispatchMode: 'orchestrated',
    coordinator: {
      strategy: 'focused-chat',
      reusedExisting: true,
      agent: 'antigravity',
      handle: `orca_session_id:${coordUuid}`,
      launchSurface: 'chat',
      specPath: path.join(reportDir, 'coordinator-spec.md')
    },
    selectionSource: 'configured',
    authorizedSubstitutes: [],
    expected: ['devin', 'codex'],
    actual: ['devin', 'codex'],
    failed: [],
    reportsComplete: true,
    launched: [
      {
        agent: 'devin',
        status: 'accepted',
        stage: 'reportReady',
        requested: {},
        effective: {},
        reportPath: devinReportPath,
        launchRef: `structworker_${devinWorkerUuid}`,
        dispatchId: 'ctx_s9_devin',
        taskId: devinTaskId
      },
      {
        agent: 'codex',
        status: 'accepted',
        stage: 'reportReady',
        requested: {},
        effective: {},
        reportPath: codexReportPath,
        launchRef: `structworker_${codexWorkerUuid}`,
        dispatchId: 'ctx_s9_codex',
        taskId: codexTaskId
      }
    ]
  }

  // Part A: Codex rollouts with missing cwd, missing timestamp (even with ALL workerExclusive fingerprints),
  // AND a valid same-workspace user rollout mentioning ONLY reportDir + reportPath -> ALL MUST BE SKIPPED!
  const codexHome = path.join(dir, 'codex-home-s9')
  const codexLog = path.join(dir, 'codex-s9.log')
  process.env.CODEX_HOME = codexHome
  process.env.REVIEWDOCK_CODEX_BIN = createLoggingMockCli(path.join(dir, 'mock-codex-s9.sh'), codexLog)

  const fullWorkerBody = [
    JSON.stringify({
      type: 'response_item',
      payload: {
        text: [
          `Your task ID is: ${codexTaskId}`,
          `Your Orca session ID is: orca_session_id:${codexWorkerUuid}`,
          `Spec: ${codexSpecPath}`,
          `Report: ${codexReportPath}`
        ].join('\n')
      }
    })
  ]

  // 1) Missing cwd (has valid timestamp + complete workerExclusive fingerprints)
  writeCodexRollout(codexHome, startedAt + 1_000, 'rollout-missing-cwd.jsonl', randomUUID(), fullWorkerBody)
  // 2) Missing timestamp (has valid cwd + complete workerExclusive fingerprints)
  writeCodexRollout(codexHome, startedAt + 2_000, 'rollout-missing-ts.jsonl', randomUUID(), fullWorkerBody, {
    cwd: proj,
    omitTimestamp: true
  })
  // 3) User manual Codex session (valid cwd + timestamp) referencing ONLY reportDir & item.reportPath
  writeCodexRollout(
    codexHome,
    startedAt + 3_000,
    'rollout-user-report-only.jsonl',
    randomUUID(),
    [
      JSON.stringify({
        type: 'response_item',
        payload: {
          text: `Please help me review the report at ${codexReportPath} inside ${reportDir}.`
        }
      })
    ],
    { cwd: proj }
  )

  const codexRes = await cleanupNativeClientSessionForItem(run, structuredClone(run.launched[1]), { now: startedAt + 8_000 })
  assert.equal(codexRes.status, 'notFound', 'Codex must skip rollouts missing cwd/timestamp and user sessions mentioning only reportDir/reportPath')
  assert.deepEqual(readLoggedCalls(codexLog), [], 'codex archive must never be invoked for missing-meta or report-only rollouts')

  // Part B: User manual Devin session in same workspace & window mentioning ONLY reportDir & item.reportPath -> MUST NOT BE DELETED!
  const devinDb = path.join(dir, 'devin-s9.db')
  const devinLog = path.join(dir, 'devin-s9.log')
  process.env.REVIEWDOCK_DEVIN_SESSIONS_DB = devinDb
  process.env.REVIEWDOCK_DEVIN_BIN = createLoggingMockCli(path.join(dir, 'mock-devin-s9.sh'), devinLog)
  createDevinTestDb(devinDb, {
    sessions: [
      { id: 'devin-user-report-only-msg', workingDirectory: proj, createdAtSec: startedSec + 1 },
      { id: 'devin-user-report-only-prompt', workingDirectory: proj, createdAtSec: startedSec + 2 }
    ],
    messageNodes: [
      {
        sessionId: 'devin-user-report-only-msg',
        nodeId: 1,
        chatMessage: JSON.stringify({ role: 'user', content: `Summarize ${devinReportPath} in ${reportDir}` }),
        createdAtSec: startedSec + 1
      }
    ],
    promptHistory: [
      {
        sessionId: 'devin-user-report-only-prompt',
        content: `Inspect findings in ${reportDir} (${devinReportPath})`,
        timestampSec: startedSec + 2
      }
    ]
  })

  const devinRes = await cleanupNativeClientSessionForItem(run, structuredClone(run.launched[0]), { now: startedAt + 8_000 })
  assert.equal(devinRes.status, 'notFound', 'Devin must never delete user sessions mentioning only reportDir/reportPath')
  assert.deepEqual(readLoggedCalls(devinLog), [], 'devin rm must never be invoked for report-only user sessions')
}))
