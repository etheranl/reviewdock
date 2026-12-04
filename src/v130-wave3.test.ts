import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { discoverCatalog } from './catalog'
import {
  clearGitCommonDirCache,
  createDefaultConfig,
  normalizeConfig,
  normalizeReviewPolicy,
  readConfigFile,
  writeConfig
} from './config'
import type { CrReviewLaunchResult } from './protocol'
import {
  clearWorkspaceRun,
  finalizeRunLifecycle,
  getRunStatus,
  latestWorkspaceRun,
  mutateRunMeta,
  needsPostReviewFinalization,
  probeRunLiveStates,
  reconcileExternalRunState,
  reconcileRunStatus,
  runMultiAgentReview,
  writeCoordinatorState,
  type FocusedWorkspaceInfo
} from './review-runner'
import { resolveStopConvergenceTimeoutMs, rootDir, sanitizeProjectKey, workspaceKey } from './runner/paths'
import { parseSpecMetadata } from './runner/report-parse'
import * as main from './worker'

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

async function isolated(job: (dir: string) => Promise<void>): Promise<void> {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(process.cwd(), '.cr-v130-w3-fixture-')))
  const vars: Record<string, string> = {
    CR_MODEL_SWITCHER_CONFIG_PATH: path.join(dir, 'cr-models.json'),
    CR_MODEL_SWITCHER_REPORTS_DIR: path.join(dir, 'reports'),
    CR_MODEL_SWITCHER_SKIP_DISCOVERY: '1',
    CR_MODEL_SWITCHER_ORCA_BIN: path.join(dir, 'mock-orca'),
    GIT_CEILING_DIRECTORIES: process.cwd(),
    CR_MODEL_SWITCHER_REPORT_STABILITY_MS: '0',
    CR_MODEL_SWITCHER_LIVE_PROBE_TTL_MS: '0',
    REVIEWDOCK_DEVIN_SESSIONS_DB: path.join(dir, 'no-devin.db'),
    CODEX_HOME: path.join(dir, 'no-codex'),
    REVIEWDOCK_UI_LOCALE: 'en'
  }
  const extraUnset = [
    'CR_MODEL_SWITCHER_STOP_CONVERGENCE_TIMEOUT_MS',
    'CR_MODEL_SWITCHER_FIX_IDLE_GRACE_MS',
    'CR_MODEL_SWITCHER_PROBE_FRESHNESS_MS',
    'CR_MODEL_SWITCHER_LIVE_WORKING_WINDOW_MS'
  ]
  const saved = new Map<string, string | undefined>()
  for (const k of [...Object.keys(vars), ...extraUnset]) {
    saved.set(k, process.env[k])
  }
  Object.assign(process.env, vars)
  for (const k of extraUnset) delete process.env[k]
  clearGitCommonDirCache()
  try {
    await job(dir)
  } finally {
    clearGitCommonDirCache()
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

function initGitRepo(repoDir: string, files: Record<string, string>): void {
  fs.mkdirSync(repoDir, { recursive: true })
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', repoDir, '-c', 'user.name=tester', '-c', 'user.email=tester@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull }
    }).trim()
  git('init', '-b', 'main')
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(repoDir, rel)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, content)
  }
  git('add', '.')
  git('commit', '-qm', 'init')
}

function mkWorkspace(projDir: string, id = 'ws-w3-1', name = path.basename(projDir)): FocusedWorkspaceInfo {
  return {
    workspaceId: id,
    path: projDir,
    displayName: name,
    project: name,
    branch: 'main',
    kind: 'worktree',
    hostId: 'local'
  }
}

test('v1.3.0 Wave 3 (M-1): external stopped run convergence timeout uses deterministic timestamp, settles idempotently, and honors clearWorkspaceRun', async () => isolated(async (dir) => {
  process.env.CR_MODEL_SWITCHER_STOP_CONVERGENCE_TIMEOUT_MS = '500'
  const proj = path.join(dir, 'repo-m1')
  initGitRepo(proj, { 'src/app.ts': 'export const x = 1\n' })
  const ws = mkWorkspace(proj, 'ws-m1', 'repo-m1')

  // Create an external run directory (no run-meta.json) with two reviewers:
  // - codex: explicitly aborted at stopRequestedAt
  // - devin: timed out via stop convergence deadline (never finished)
  const bucket = path.join(rootDir(true), sanitizeProjectKey(ws.project, workspaceKey(ws).slice(0, 16)))
  fs.mkdirSync(bucket, { recursive: true, mode: 0o700 })
  const runId = '20261204T050000000Z-extm1'
  const runDir = path.join(bucket, runId)
  fs.mkdirSync(runDir, { recursive: true, mode: 0o700 })
  fs.writeFileSync(path.join(runDir, 'spec-codex.md'), `# Codex review\n- Project: ${proj}\n- Round: 1 / 3\n`)
  fs.writeFileSync(path.join(runDir, 'spec-devin.md'), `# Devin review\n- Project: ${proj}\n- Round: 1 / 3\n`)

  const requestedAt = Date.now() - 2_000
  const expectedDeadline = requestedAt + resolveStopConvergenceTimeoutMs()
  fs.writeFileSync(
    path.join(runDir, 'stop-requested.json'),
    JSON.stringify({
      requestedAt,
      notifiedAgents: ['codex', 'devin'],
      abortedAgents: ['codex'],
      reason: 'user',
      coordinatorDelivery: 'checkpointOnly'
    })
  )

  // Repeated synthesizeExternalRun calls (via latestWorkspaceRun) across time must return identical deterministic timestamps.
  const synth1 = latestWorkspaceRun(ws)!
  assert.ok(synth1, 'external stopped run must be discovered')
  await sleep(30)
  const synth2 = latestWorkspaceRun(ws)!

  const codex1 = synth1.launched.find(x => x.agent === 'codex')!
  const devin1 = synth1.launched.find(x => x.agent === 'devin')!
  const codex2 = synth2.launched.find(x => x.agent === 'codex')!
  const devin2 = synth2.launched.find(x => x.agent === 'devin')!

  assert.equal(codex1.status, 'cancelled')
  assert.equal(devin1.status, 'cancelled')
  assert.equal(codex1.completedAt, requestedAt, 'aborted reviewer keeps deterministic stopInfo.requestedAt')
  assert.equal(devin1.completedAt, expectedDeadline, 'timed-out reviewer uses deterministic stopDeadlineTs')
  assert.equal(devin2.completedAt, devin1.completedAt, 'repeated synthesis must not drift completedAt with nowMs')
  assert.equal(synth2.completedAt, synth1.completedAt)
  assert.equal(synth2.revision, synth1.revision)

  // Repeated reconcileExternalRunState calls must also keep deterministic timestamps.
  const rec1 = reconcileExternalRunState(synth1)
  await sleep(30)
  const rec2 = reconcileExternalRunState(synth2)
  assert.equal(rec1.launched.find(x => x.agent === 'devin')!.completedAt, expectedDeadline)
  assert.equal(rec2.launched.find(x => x.agent === 'devin')!.completedAt, expectedDeadline)
  assert.equal(rec1.completedAt, expectedDeadline)
  assert.equal(rec2.completedAt, expectedDeadline)

  // Finalize once -> subsequent polls across time must NOT re-trigger needsPostReviewFinalization (no infinite summary rewrite loop).
  const finalized = (await finalizeRunLifecycle({ run: rec1, uiLocale: 'en' }))!
  assert.ok(finalized.summaryUpdatedAt && finalized.summaryUpdatedAt >= expectedDeadline)
  await sleep(30)
  const afterFinalize = latestWorkspaceRun(ws)!
  assert.equal(needsPostReviewFinalization(afterFinalize), false, 'finalized stopped external run must remain settled with needsPostReviewFinalization=false')
  assert.equal(needsPostReviewFinalization(reconcileExternalRunState(afterFinalize)), false)

  // clearWorkspaceRun must permanently hide the stopped external run (activity timestamp must not drift above clearedAt).
  assert.equal(clearWorkspaceRun(ws), true)
  await sleep(30)
  assert.equal(latestWorkspaceRun(ws), null, 'cleared stopped external run must not reappear')
}))

test('v1.3.0 Wave 3 (M-2): reviewer-delegated fix watchdog never probes coordinator.handle while origin-fix watchdog still halts on idle', async () => isolated(async (dir) => {
  process.env.CR_MODEL_SWITCHER_FIX_IDLE_GRACE_MS = '40'
  process.env.CR_MODEL_SWITCHER_PROBE_FRESHNESS_MS = '5000'
  process.env.CR_MODEL_SWITCHER_LIVE_WORKING_WINDOW_MS = '5000'

  const proj = path.join(dir, 'repo-m2')
  initGitRepo(proj, { 'src/app.ts': 'export const v = 1\n' })
  const ws = mkWorkspace(proj, 'ws-m2', 'repo-m2')

  const launchOk = (handle: string) =>
    JSON.stringify({
      ok: true,
      result: {
        operationId: `op_${randomUUID().slice(0, 8)}`,
        outcome: { kind: 'structured', handle },
        prompt: { outcome: 'journaled' }
      }
    })

  // Case A: fixWithReviewer=true (fixerRole === 'reviewer') -> coordinator idles while waiting for worker_done.
  // Probing must NOT touch coordinator.handle and must NOT falsely halt the fix step.
  const reviewerCfg = createDefaultConfig()
  reviewerCfg.reviewers = ['codex', 'devin']
  reviewerCfg.reviewPolicy.autoFixAndReReview = true
  reviewerCfg.reviewPolicy.allowDirectFixAndReReview = true
  reviewerCfg.reviewPolicy.fixWithReviewer = true
  reviewerCfg.reviewPolicy.maxRounds = 3

  const coordHandleA = 'orca_session_id:coord-idle-reviewer-mode'
  const runA = await new Promise<CrReviewLaunchResult>((resolve) =>
    runMultiAgentReview({
      workspace: ws,
      config: reviewerCfg,
      catalog: discoverCatalog(true),
      clientRequestId: `req_m2_rev_${randomUUID().slice(0, 10)}`,
      dispatchMode: 'orchestrated',
      onSettled: resolve,
      execute: async (_bin, args) => {
        if (args[0] === 'terminal' && args[1] === 'list') return { stdout: JSON.stringify({ ok: true, result: { terminals: [], visualLayouts: [] } }), stderr: '' }
        if (args[0] === 'agent' && args[1] === 'list') return { stdout: JSON.stringify({ ok: true, result: { agents: [] } }), stderr: '' }
        if (args[0] === 'agent' && args[1] === 'launch') return { stdout: launchOk(coordHandleA), stderr: '' }
        return { stdout: launchOk(coordHandleA), stderr: '' }
      }
    })
  )
  // Finish Round 1 reports with a High finding so reconcileRunStatus enters fixing phase with fixerRole='reviewer'
  fs.writeFileSync(runA.launched[0].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n- H1\n')
  fs.writeFileSync(runA.launched[1].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nOK\n')
  const fixingA = reconcileRunStatus(runA.clientRequestId)!
  assert.equal(fixingA.fixHandoff?.phase, 'fixing')
  assert.equal(fixingA.fixHandoff?.fixerRole, 'reviewer')

  const probedArgsA: string[][] = []
  const idleExec = async (_bin: string, args: string[]) => {
    probedArgsA.push(args)
    return { stdout: JSON.stringify({ ok: true, result: { state: 'done', updatedAt: Date.now() } }), stderr: '' }
  }
  await probeRunLiveStates(fixingA, idleExec)
  await sleep(60)
  await probeRunLiveStates(getRunStatus(runA.clientRequestId), idleExec)

  assert.equal(probedArgsA.length, 0, 'reviewer-delegated fix without own launchRef/dispatchId must NEVER probe coordinator.handle')
  assert.equal(getRunStatus(runA.clientRequestId)?.fixHandoff?.phase, 'fixing', 'reviewer-delegated fix must NOT falsely halt on coordinator idle')

  // Sub-case A2: When reviewer-delegated fix step HAS its own dispatchId, probing queries worker-show on that dispatchId (not coordinator)
  mutateRunMeta(runA.reportDir, (disk) => {
    if (!disk.fixHandoff?.queue?.[0]) return false
    disk.fixHandoff.queue[0].dispatchId = 'ctx_rev_fix_own_1'
    return true
  })
  const workerProbeArgs: string[][] = []
  const probedWithDispatch = await probeRunLiveStates(getRunStatus(runA.clientRequestId), async (_bin, args) => {
    workerProbeArgs.push(args)
    return { stdout: JSON.stringify({ ok: true, result: { state: 'running', liveness: 'live' } }), stderr: '' }
  })
  assert.equal(workerProbeArgs.length, 1)
  assert.equal(workerProbeArgs[0][0], 'orchestration')
  assert.equal(workerProbeArgs[0][1], 'worker-show')
  assert.ok(workerProbeArgs[0].includes('ctx_rev_fix_own_1'))
  assert.equal(probedWithDispatch?.fixHandoff?.liveState, 'working')

  // Case B: origin-fix mode (fixerRole === 'origin') -> coordinator.handle IS probed and halts after idleGraceMs
  const originCfg = createDefaultConfig()
  originCfg.reviewers = ['codex', 'devin']
  originCfg.reviewPolicy.autoFixAndReReview = true
  originCfg.reviewPolicy.allowDirectFixAndReReview = true
  originCfg.reviewPolicy.fixWithReviewer = false
  originCfg.reviewPolicy.maxRounds = 3

  const coordHandleB = 'orca_session_id:coord-origin-fix-1'
  const runB = await new Promise<CrReviewLaunchResult>((resolve) =>
    runMultiAgentReview({
      workspace: ws,
      config: originCfg,
      catalog: discoverCatalog(true),
      clientRequestId: `req_m2_orig_${randomUUID().slice(0, 10)}`,
      dispatchMode: 'orchestrated',
      onSettled: resolve,
      execute: async (_bin, args) => {
        if (args[0] === 'terminal' && args[1] === 'list') return { stdout: JSON.stringify({ ok: true, result: { terminals: [], visualLayouts: [] } }), stderr: '' }
        if (args[0] === 'worktree' && args[1] === 'ps') {
          return {
            stdout: JSON.stringify({
              ok: true,
              result: {
                worktrees: [{ worktreeId: ws.workspaceId, path: proj, hostId: 'local', agents: [{ orcaSessionId: 'coord-origin-fix-1', activity: { listed: true } }] }]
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
                agents: [{ kind: 'chat', agent: 'antigravity', state: 'idle', orcaSessionId: 'coord-origin-fix-1', title: 'Main Origin Chat', updatedAt: Date.now() }]
              }
            }),
            stderr: ''
          }
        }
        if (args[0] === 'agent' && args[1] === 'send') {
          return {
            stdout: JSON.stringify({
              ok: true,
              result: { status: 'accepted', receipt: { requestId: 'r-m2-orig', orcaSessionId: 'coord-origin-fix-1', delivery: 'immediate' } }
            }),
            stderr: ''
          }
        }
        return { stdout: launchOk(coordHandleB), stderr: '' }
      }
    })
  )
  fs.writeFileSync(runB.launched[0].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n- H1\n')
  fs.writeFileSync(runB.launched[1].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nOK\n')
  const fixingB = reconcileRunStatus(runB.clientRequestId)!
  assert.equal(fixingB.fixHandoff?.phase, 'fixing')
  assert.equal(fixingB.fixHandoff?.fixerRole, 'origin')

  const probedArgsB: string[][] = []
  const idleExecB = async (_bin: string, args: string[]) => {
    probedArgsB.push(args)
    return { stdout: JSON.stringify({ ok: true, result: { state: 'done', updatedAt: Date.now() } }), stderr: '' }
  }
  await probeRunLiveStates(fixingB, idleExecB)
  await sleep(60)
  await probeRunLiveStates(getRunStatus(runB.clientRequestId), idleExecB)
  assert.ok(probedArgsB.some(a => a[0] === 'agent' && a[1] === 'show' && a[2] === coordHandleB), 'origin-fix mode must still probe coordinator.handle')
  assert.equal(getRunStatus(runB.clientRequestId)?.fixHandoff?.phase, 'halted', 'origin-fix mode must still halt when coordinator idles past grace window')
}))

test('v1.3.0 Wave 3 (L10 + L11): normalizeWorkspaceProfile tolerates unknown reviewers & inherits global reviewPolicy; conflicting autoFix keys fail conservatively to false', async () => isolated(async () => {
  // L11: conflicting boolean autoFixAndReReview vs legacy allowDirectFixAndReReview conservatively yields false
  assert.equal(normalizeReviewPolicy({ autoFixAndReReview: true, allowDirectFixAndReReview: false }).autoFixAndReReview, false)
  assert.equal(normalizeReviewPolicy({ autoFixAndReReview: true, allowDirectFixAndReReview: false }).allowDirectFixAndReReview, false)
  assert.equal(normalizeReviewPolicy({ autoFixAndReReview: false, allowDirectFixAndReReview: true }).autoFixAndReReview, false)
  assert.equal(normalizeReviewPolicy({ autoFixAndReReview: true, allowDirectFixAndReReview: true }).autoFixAndReReview, true)
  assert.equal(normalizeReviewPolicy({ autoFixAndReReview: true }).autoFixAndReReview, true)
  assert.equal(normalizeReviewPolicy({ allowDirectFixAndReReview: true }).autoFixAndReReview, true)
  assert.equal(normalizeReviewPolicy({ allowDirectFixAndReReview: false }).autoFixAndReReview, false)
  assert.equal(normalizeReviewPolicy({}).autoFixAndReReview, true)

  // L10: symmetric tolerance in workspaceProfiles normalization
  const base = createDefaultConfig()
  base.reviewers = ['claude', 'devin']
  base.defaultAgent = 'claude'
  base.reviewPolicy = normalizeReviewPolicy({
    maxRounds: 7,
    allowPassAtMaxRoundsWithoutMediumOrHigh: false,
    autoFixAndReReview: false,
    allowDirectFixAndReReview: false,
    fixWithReviewer: true,
    autoCloseCompletedSessions: false,
    reviewScope: 'branch'
  })

  const normalized = normalizeConfig({
    ...base,
    workspaceProfiles: {
      '/proj/mixed-unknown': {
        workspaceKey: '/proj/mixed-unknown',
        reviewers: ['codex', 'future-agent-x'],
        defaultAgent: 'future-agent-x',
        updatedAt: 100,
        lastUsedAt: 200
        // reviewPolicy omitted -> must fall back to global base.reviewPolicy (maxRounds=7, branch, autoFix=false)
      },
      '/proj/all-unknown': {
        workspaceKey: '/proj/all-unknown',
        reviewers: ['future-agent-only'],
        updatedAt: 100,
        lastUsedAt: 200
      },
      '/proj/explicit-empty': {
        workspaceKey: '/proj/explicit-empty',
        reviewers: [],
        updatedAt: 100,
        lastUsedAt: 200
      },
      '/proj/bad-reviewers-shape': {
        workspaceKey: '/proj/bad-reviewers-shape',
        reviewers: 'not-an-array',
        updatedAt: 100,
        lastUsedAt: 200
      }
    }
  })

  assert.deepEqual(
    Object.keys(normalized.workspaceProfiles ?? {}).sort(),
    ['/proj/all-unknown', '/proj/explicit-empty', '/proj/mixed-unknown'],
    'only structurally malformed profile is dropped; unknown agent IDs are tolerated'
  )
  const mixed = normalized.workspaceProfiles!['/proj/mixed-unknown']
  assert.deepEqual(mixed.reviewers, ['codex'], 'unknown reviewer is filtered out while known reviewer stays')
  assert.equal(mixed.defaultAgent, 'codex')
  assert.equal(mixed.reviewPolicy.maxRounds, 7, 'omitted reviewPolicy inherits global maxRounds instead of hardcoded 3')
  assert.equal(mixed.reviewPolicy.reviewScope, 'branch', 'omitted reviewPolicy inherits global reviewScope')
  assert.equal(mixed.reviewPolicy.autoFixAndReReview, false, 'omitted reviewPolicy inherits global autoFixAndReReview=false')
  assert.equal(mixed.reviewPolicy.autoCloseCompletedSessions, false)

  const allUnknown = normalized.workspaceProfiles!['/proj/all-unknown']
  assert.deepEqual(allUnknown.reviewers, ['devin', 'claude'], 'all-unknown reviewers falls back to global reviewers ordered by agentOrder')

  const explicitEmpty = normalized.workspaceProfiles!['/proj/explicit-empty']
  assert.deepEqual(explicitEmpty.reviewers, [], 'explicit empty reviewers array is preserved')
}))

test('v1.3.0 Wave 3 (L1 + L2 + L5 + L9 + I1): expectedWorkspaceKey guard, serialized config writes, launch materialization broadcast, lazy repoKey & stripped snapshot', async () => isolated(async (dir) => {
  const repoAlphaMain = path.join(dir, 'alpha-main')
  const repoAlphaSibling = path.join(dir, 'alpha-feat')
  const repoBeta = path.join(dir, 'beta-main')
  initGitRepo(repoAlphaMain, { 'src/a.ts': 'export const a = 1\n' })
  execFileSync('git', ['-C', repoAlphaMain, 'worktree', 'add', '-q', '-b', 'feat', repoAlphaSibling], {
    stdio: 'ignore',
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull }
  })
  initGitRepo(repoBeta, { 'src/b.ts': 'export const b = 2\n' })

  // Create a fake orca CLI that satisfies verifyWorkspace (worktree show/ps) + orchestration launch
  const mockOrca = path.join(dir, 'mock-orca')
  const wsTableJson = JSON.stringify([
    { id: 'ws-alpha-main', worktreeId: 'ws-alpha-main', path: repoAlphaMain, hostId: 'local', workspaceKind: 'git' },
    { id: 'ws-alpha-feat', worktreeId: 'ws-alpha-feat', path: repoAlphaSibling, hostId: 'local', workspaceKind: 'git' },
    { id: 'ws-beta-main', worktreeId: 'ws-beta-main', path: repoBeta, hostId: 'local', workspaceKind: 'git' }
  ])
  fs.writeFileSync(
    mockOrca,
    '#!/usr/bin/env node\n' +
      `const wsTable = ${wsTableJson};\n` +
      'const args = process.argv.slice(2);\n' +
      'if (args[0] === "worktree" && args[1] === "show") {\n' +
      '  const idx = args.indexOf("--worktree");\n' +
      '  const sel = (idx >= 0 ? args[idx + 1] : "").replace(/^id:/, "");\n' +
      '  const row = wsTable.find(w => w.id === sel) || wsTable[0];\n' +
      '  console.log(JSON.stringify({ ok: true, result: { worktree: { id: row.id, path: row.path, hostId: "local" } } }));\n' +
      '  process.exit(0);\n' +
      '}\n' +
      'if (args[0] === "worktree" && args[1] === "ps") {\n' +
      '  console.log(JSON.stringify({ ok: true, result: { truncated: false, worktrees: wsTable } }));\n' +
      '  process.exit(0);\n' +
      '}\n' +
      'if (args[0] === "terminal" && args[1] === "list") { console.log(JSON.stringify({ ok: true, result: { terminals: [], visualLayouts: [] } })); process.exit(0); }\n' +
      'if (args[0] === "agent" && args[1] === "list") { console.log(JSON.stringify({ ok: true, result: { agents: [] } })); process.exit(0); }\n' +
      'console.log(JSON.stringify({ ok: true, result: { operationId: "op_w3", outcome: { kind: "structured", handle: "orca_session_id:w3-coord" }, prompt: { outcome: "journaled" } } }));\n',
    { mode: 0o755 }
  )

  let activeWs: { id: string; path: string; name: string; branch: string; projectId: string } | null = {
    id: 'ws-alpha-main',
    path: repoAlphaMain,
    name: 'alpha-main',
    branch: 'main',
    projectId: 'proj-alpha'
  }
  const allRows = [
    { id: 'ws-alpha-main', kind: 'worktree' as const, path: repoAlphaMain, hostId: 'local', name: 'alpha-main', project: 'alpha', projectId: 'proj-alpha', branch: 'main' },
    { id: 'ws-alpha-feat', kind: 'worktree' as const, path: repoAlphaSibling, hostId: 'local', name: 'alpha-feat', project: 'alpha', projectId: 'proj-alpha', branch: 'feat' },
    { id: 'ws-beta-main', kind: 'worktree' as const, path: repoBeta, hostId: 'local', name: 'beta-main', project: 'beta', projectId: 'proj-beta', branch: 'main' }
  ]

  let delayReadContextMs = 0
  const host = mockHost()
  host.respond('workspace.readContext', async () => {
    if (delayReadContextMs > 0) await sleep(delayReadContextMs)
    if (!activeWs) return null
    return { workspaceId: activeWs.id, displayName: activeWs.name, branch: activeWs.branch, terminals: [] }
  })
  host.respond('workspace.list', async () => ({ workspaces: allRows, truncated: false }))

  const worker = await mountWorker(main, { host })
  const collectStateChanged = (fromIdx = 0) =>
    worker.posts
      .slice(fromIdx)
      .filter((p) => p.event === 'cr.stateChanged')
      .map((p) => {
        const payload = p.payload as {
          revision: number
          config?: Record<string, unknown>
          workspaceProfile?: { source?: string; workspaceKey?: string | null }
        }
        return {
          revision: payload.revision,
          source: payload.workspaceProfile?.source,
          workspaceKey: payload.workspaceProfile?.workspaceKey,
          hasWorkspaceProfilesKey: Boolean(payload.config && Object.hasOwn(payload.config, 'workspaceProfiles'))
        }
      })
  try {
    // 1. Seed alpha-main workspace override
    const s0 = await worker.request('cr.getState')
    assert.equal(Object.hasOwn(s0.config, 'workspaceProfiles'), false, 'I1: cr.getState must strip workspaceProfiles from config snapshot')
    assert.equal(s0.workspaceProfile?.workspaceKey, repoAlphaMain)

    const s1 = await worker.request('cr.setReviewers', {
      expectedRevision: s0.revision,
      expectedWorkspaceKey: repoAlphaMain,
      reviewers: ['codex', 'claude']
    })
    assert.equal(Object.hasOwn(s1.config, 'workspaceProfiles'), false, 'I1: write response snapshot must strip workspaceProfiles')
    assert.equal(collectStateChanged().every(e => !e.hasWorkspaceProfilesKey), true, 'I1: broadcast cr.stateChanged must strip workspaceProfiles')

    // 2. L1: Mismatched expectedWorkspaceKey is rejected both when switched to another workspace AND when unfocused (null)
    activeWs = { id: 'ws-beta-main', path: repoBeta, name: 'beta-main', branch: 'main', projectId: 'proj-beta' }
    await assert.rejects(
      worker.request('cr.setWorkspaceFocus', {
        expectedRevision: s1.revision,
        expectedWorkspaceKey: repoAlphaMain,
        focus: 'must-not-leak-to-beta'
      }),
      /WORKSPACE_CHANGED/,
      'L1: stale expectedWorkspaceKey must be rejected on cr.setWorkspaceFocus'
    )
    await assert.rejects(
      worker.request('cr.setReviewPolicy', {
        expectedRevision: s1.revision,
        expectedWorkspaceKey: repoAlphaMain,
        maxRounds: 9
      }),
      /WORKSPACE_CHANGED/,
      'L1: stale expectedWorkspaceKey must be rejected on cr.setReviewPolicy'
    )
    // Verify beta was NOT polluted
    const diskAfterReject = readConfigFile().config
    assert.equal(diskAfterReject.workspaceProfiles?.[repoBeta], undefined, 'L1: beta profile must stay clean after rejected write')

    // Unfocused (null workspace) with expectedWorkspaceKey must also reject and NEVER write to top-level global
    const globalBeforeNull = readConfigFile().config.reviewPolicy.maxRounds
    activeWs = null
    await assert.rejects(
      worker.request('cr.setReviewPolicy', {
        expectedRevision: s1.revision,
        expectedWorkspaceKey: repoAlphaMain,
        maxRounds: 11
      }),
      /WORKSPACE_CHANGED/,
      'L1: expectedWorkspaceKey must reject when active workspace momentarily resolves to null'
    )
    assert.equal(readConfigFile().config.reviewPolicy.maxRounds, globalBeforeNull, 'L1: null workspace reject must never corrupt top-level global config')

    // 3. L2: Two concurrent config writes without expectedRevision serialize cleanly without losing either update
    activeWs = { id: 'ws-beta-main', path: repoBeta, name: 'beta-main', branch: 'main', projectId: 'proj-beta' }
    await worker.request('cr.getState')
    delayReadContextMs = 25
    const [w1, w2] = await Promise.all([
      worker.request('cr.setReviewPolicy', { expectedWorkspaceKey: repoBeta, maxRounds: 8 }),
      worker.request('cr.setWorkspaceFocus', { expectedWorkspaceKey: repoBeta, focus: 'Beta concurrent focus' })
    ])
    delayReadContextMs = 0
    assert.ok(w2.revision > w1.revision, 'L2: serialized concurrent writes advance revision monotonically')
    const betaDisk = readConfigFile().config.workspaceProfiles?.[repoBeta]
    assert.equal(betaDisk?.reviewPolicy.maxRounds, 8, 'L2: first write maxRounds preserved')
    assert.equal(betaDisk?.focus, 'Beta concurrent focus', 'L2: second write focus preserved without etag collision or lost update')

    // 4. L5: Launching review on repo-inherited alpha-feat materializes workspace profile, advances revision, and broadcasts cr.stateChanged
    activeWs = { id: 'ws-alpha-feat', path: repoAlphaSibling, name: 'alpha-feat', branch: 'feat', projectId: 'proj-alpha' }
    const sInherited = await worker.request('cr.getState')
    assert.equal(sInherited.workspaceProfile?.source, 'repo-inherited', 'alpha-feat starts as repo-inherited from alpha-main')
    assert.equal(readConfigFile().config.workspaceProfiles?.[repoAlphaSibling], undefined, 'reading inherited state stays pure read-only')

    const postsBeforeLaunch = worker.posts.length
    const reqId = randomUUID()
    const launched = await worker.request('cr.runReview', {
      clientRequestId: reqId,
      expectedRevision: sInherited.revision,
      focus: 'Feat launch focus'
    })
    assert.ok(launched.runId)
    const afterLaunchEvents = collectStateChanged(postsBeforeLaunch)
    const matEvent = afterLaunchEvents.find(e => e.workspaceKey === repoAlphaSibling && e.source === 'workspace')
    assert.ok(matEvent, 'L5: materializing repo-inherited profile during cr.runReview must broadcast cr.stateChanged with source=workspace')
    assert.ok(matEvent!.revision > sInherited.revision, 'L5: materialization broadcast must advance revision')
    assert.equal(matEvent!.hasWorkspaceProfilesKey, false, 'I1: materialization broadcast also strips workspaceProfiles')
    assert.equal(readConfigFile().config.workspaceProfiles?.[repoAlphaSibling]?.focus, 'Feat launch focus')

    // Idempotent retry with SAME clientRequestId must still return the exact same run even though revision advanced!
    const retrySameReq = await worker.request('cr.runReview', {
      clientRequestId: reqId,
      expectedRevision: sInherited.revision
    })
    assert.equal(retrySameReq.runId, launched.runId, 'L5: same clientRequestId retry remains idempotent after materialization')

    // Subsequent launch with a DIFFERENT clientRequestId using the latest revision reuses active run via reuseRunRequest without bumping revision again
    const latestState = await worker.request('cr.getState')
    assert.equal(latestState.workspaceProfile?.source, 'workspace')
    const secondReqId = randomUUID()
    const reused = await worker.request('cr.runReview', {
      clientRequestId: secondReqId,
      expectedRevision: latestState.revision,
      focus: 'Feat launch focus'
    })
    assert.equal(reused.runId, launched.runId, 'L5: equivalent active run reuse remains intact')

    // 5. L9: Verify non-focused workspaces in workspace.list do NOT fail or block when their directories are invalid/unrelated
    // and focused workspace still gets exact git repoKey via buildProfileCtxFromFocusedWorkspace.
    const latestDisk = readConfigFile().config
    assert.ok(latestDisk.workspaceProfiles?.[repoAlphaSibling]?.repoKey?.startsWith('git:'), 'L9: focused worktree resolves git common-dir repoKey')
    assert.equal(
      latestDisk.workspaceProfiles?.[repoAlphaSibling]?.repoKey,
      latestDisk.workspaceProfiles?.[repoAlphaMain]?.repoKey,
      'L9: sibling worktrees share identical canonical git common-dir repoKey'
    )
  } finally {
    await worker.deactivate()
  }
}))

test('v1.3.0 Wave 3 (follow-up): parseSpecMetadata and external runId -rN round/maxRounds resolution', async () => isolated(async (dir) => {
  // 1. Real production sample: `# Round 2 / 2 ...` + bold Chinese `第 **2 / 2** 轮（\`maxRounds: 2\`）`
  const prodSample = [
    '# Round 2 / 2 独立只读代码复审任务规范（Antigravity · gemini-4-carbon）',
    '',
    '## 1. 评审定位与硬性约束',
    '- **角色与配置**：`antigravity`（模型 `gemini-4-carbon`，effort `high`，用户显式指定单独复审，`selectionSource: explicit`）。',
    '- **轮次与策略**：第 **2 / 2** 轮（`maxRounds: 2`，`allowPassAtMaxRoundsWithoutMediumOrHigh: true`）。'
  ].join('\n')
  const parsedProd = parseSpecMetadata(prodSample)
  assert.equal(parsedProd.round, 2)
  assert.equal(parsedProd.maxRounds, 2)

  // Individual format coverage
  assert.deepEqual(
    { round: parseSpecMetadata('第 **2 / 2** 轮（`maxRounds: 2`）').round, maxRounds: parseSpecMetadata('第 **2 / 2** 轮（`maxRounds: 2`）').maxRounds },
    { round: 2, maxRounds: 2 }
  )
  assert.deepEqual(
    { round: parseSpecMetadata('第 **3** 轮（共 **5** 轮）').round, maxRounds: parseSpecMetadata('第 **3** 轮（共 **5** 轮）').maxRounds },
    { round: 3, maxRounds: 5 }
  )
  assert.deepEqual(
    { round: parseSpecMetadata('Round 2 of 4 review').round, maxRounds: parseSpecMetadata('Round 2 of 4 review').maxRounds },
    { round: 2, maxRounds: 4 }
  )
  assert.deepEqual(
    { round: parseSpecMetadata('- Round: 3 / 6\n').round, maxRounds: parseSpecMetadata('- Round: 3 / 6\n').maxRounds },
    { round: 3, maxRounds: 6 }
  )
  assert.deepEqual(
    { round: parseSpecMetadata('(Round 2 / 3)').round, maxRounds: parseSpecMetadata('(Round 2 / 3)').maxRounds },
    { round: 2, maxRounds: 3 }
  )
  // maxRounds fallback with backticks/bold/plain without a round pair
  assert.equal(parseSpecMetadata('- policy (`maxRounds: 2`)').maxRounds, 2)
  assert.equal(parseSpecMetadata('Max rounds: 4').maxRounds, 4)
  assert.equal(parseSpecMetadata('**maxRounds**: **7**').maxRounds, 7)
  // Out-of-range numbers (>20) are ignored without blocking subsequent valid metadata
  const withNoise = parseSpecMetadata('Note Round 1 / 99 irrelevant\n# Round 2 / 3 real\n')
  assert.equal(withNoise.round, 2)
  assert.equal(withNoise.maxRounds, 3)
  assert.equal(parseSpecMetadata('maxRounds: 99').maxRounds, undefined)

  // 2. External run discovery: bucket has multiple historical directories; newest is 20261204T050704Z-r2
  const proj = path.join(dir, 'repo-ext-round')
  initGitRepo(proj, { 'src/index.ts': 'export const ok = true\n' })
  const ws = mkWorkspace(proj, 'ws-ext-round', 'repo-ext-round')
  const bucket = path.join(rootDir(true), sanitizeProjectKey(ws.project, workspaceKey(ws).slice(0, 16)))
  fs.mkdirSync(bucket, { recursive: true, mode: 0o700 })
  // Seed 5 older historical directories so any accidental bucket-count fallback would report 6 instead of 2 or 1
  for (let i = 1; i <= 5; i++) {
    const oldDir = path.join(bucket, `20261201T00000${i}Z-hist-${i}`)
    fs.mkdirSync(oldDir, { mode: 0o700 })
    fs.writeFileSync(path.join(oldDir, 'spec-codex.md'), `# Historical ${i}\nProject directory: ${proj}\n`)
  }

  // Case A: 20261204T050704Z-r2 with NO parseable round text in spec -> resolves round=2 from -r2 suffix
  const r2NoTextDir = path.join(bucket, '20261204T050704Z-r2')
  fs.mkdirSync(r2NoTextDir, { mode: 0o700 })
  fs.writeFileSync(
    path.join(r2NoTextDir, 'spec-antigravity.md'),
    `# Independent Audit\nProject directory: ${proj}\nExpected reviewers: antigravity\n`
  )
  const discoveredR2 = latestWorkspaceRun(ws)!
  assert.equal(discoveredR2.runId, '20261204T050704Z-r2')
  assert.equal(discoveredR2.round, 2, 'must resolve round=2 from -r2 runId suffix when spec lacks round text')

  // Case B: Priority check — spec round overrides -rN suffix, and coordinator-state.round overrides spec
  fs.writeFileSync(
    path.join(r2NoTextDir, 'spec-antigravity.md'),
    `# Round 3 / 4 Audit\nProject directory: ${proj}\nExpected reviewers: antigravity\n`
  )
  const discoveredFromSpec = latestWorkspaceRun(ws)!
  assert.equal(discoveredFromSpec.round, 3, 'spec metadata round must take precedence over runId -r2 suffix')
  assert.equal(discoveredFromSpec.maxRounds, 4)

  writeCoordinatorState(r2NoTextDir, {
    schemaVersion: 1,
    runId: '20261204T050704Z-r2',
    round: 4,
    maxRounds: 5,
    projectDir: proj,
    phase: 'collecting',
    expectedReviewers: ['antigravity'],
    updatedAt: Date.now()
  })
  const discoveredFromCoord = latestWorkspaceRun(ws)!
  assert.equal(discoveredFromCoord.round, 4, 'coordinator-state.round must take precedence over spec and runId')
  assert.equal(discoveredFromCoord.maxRounds, 5)

  // Case C: Real production spec inside 20261204T050705Z-r2
  const prodDir = path.join(bucket, '20261204T050705Z-r2')
  fs.mkdirSync(prodDir, { mode: 0o700 })
  fs.writeFileSync(
    path.join(prodDir, 'spec-antigravity.md'),
    `${prodSample}\nProject directory: ${proj}\nExpected reviewers: antigravity\n`
  )
  const discoveredProd = latestWorkspaceRun(ws)!
  assert.equal(discoveredProd.runId, '20261204T050705Z-r2')
  assert.equal(discoveredProd.round, 2)
  assert.equal(discoveredProd.maxRounds, 2)

  // Case D: No round hints anywhere AND no -rN suffix -> safely falls back to round=1 (never bucket count)
  const noHintDir = path.join(bucket, '20261204T050706Z-plain')
  fs.mkdirSync(noHintDir, { mode: 0o700 })
  fs.writeFileSync(
    path.join(noHintDir, 'spec-antigravity.md'),
    `# Plain Audit\nProject directory: ${proj}\nExpected reviewers: antigravity\n`
  )
  const discoveredPlain = latestWorkspaceRun(ws)!
  assert.equal(discoveredPlain.runId, '20261204T050706Z-plain')
  assert.equal(discoveredPlain.round, 1, 'must fall back to round=1 when neither metadata nor -rN suffix exists')

  // Case E: Out-of-range -r99 suffix in runId -> ignored, safely falls back to round=1
  const outOfRangeDir = path.join(bucket, '20261204T050707Z-r99')
  fs.mkdirSync(outOfRangeDir, { mode: 0o700 })
  fs.writeFileSync(
    path.join(outOfRangeDir, 'spec-antigravity.md'),
    `# Out Of Range Suffix\nProject directory: ${proj}\nExpected reviewers: antigravity\n`
  )
  const discoveredOutOfRange = latestWorkspaceRun(ws)!
  assert.equal(discoveredOutOfRange.runId, '20261204T050707Z-r99')
  assert.equal(discoveredOutOfRange.round, 1, 'out-of-range -r99 suffix must be ignored and fall back to round=1')
}))
