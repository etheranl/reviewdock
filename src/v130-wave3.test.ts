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
  fs.writeFileSync(path.join(runA.reportDir, 'codex-cross-review.md'), '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n```reviewdock-cross-review\n{"round":1,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n')
  fs.writeFileSync(path.join(runA.reportDir, 'devin-cross-review.md'), '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\n```reviewdock-cross-review\n{"round":1,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n')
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
  fs.writeFileSync(path.join(runB.reportDir, 'codex-cross-review.md'), '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n```reviewdock-cross-review\n{"round":1,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n')
  fs.writeFileSync(path.join(runB.reportDir, 'devin-cross-review.md'), '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\n```reviewdock-cross-review\n{"round":1,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n')
  fs.writeFileSync(path.join(runB.reportDir, 'fix-plan.md'), '<!-- reviewdock-fix-plan {"round":1,"attempt":1,"fixer":"claude","confirmers":["codex"]} -->\nPlan.\n')
  fs.writeFileSync(path.join(runB.reportDir, 'fix-plan-approval-codex.md'), '```reviewdock-fix-plan-approval\n{"round":1,"attempt":1,"reviewerSlotId":"codex","decision":"approved","summary":"OK"}\n```\n')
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

test('v1.3.0 Wave 4 (M02 + M03 + M06): trailing-only -rN runId parsing, heading/metadata round priority, and workspace profile defaultAgent preservation', async () => isolated(async (dir) => {
  // M03: Heading & explicit round metadata lines take priority over body references; earliest index wins within same priority tier
  const zhHeadingWithEnBody = parseSpecMetadata([
    '# 第 **2 / 2** 轮复审任务规范',
    '',
    '## 背景',
    '上一轮（Round 1 / 2）已定位并修复 3 个问题，本轮进行复核。'
  ].join('\n'))
  assert.equal(zhHeadingWithEnBody.round, 2, 'M03: Chinese heading round must beat later English body Round 1 / 2')
  assert.equal(zhHeadingWithEnBody.maxRounds, 2)

  const enBodyBeforeMetaLine = parseSpecMetadata([
    '# 独立复审任务书',
    '',
    '回顾历史：Round 1 / 4 存在若干阻塞缺陷。',
    '- **轮次与策略**：第 **3 / 4** 轮（`maxRounds: 4`）'
  ].join('\n'))
  assert.equal(enBodyBeforeMetaLine.round, 3, 'M03: explicit round metadata line must beat earlier body Round 1 / 4')
  assert.equal(enBodyBeforeMetaLine.maxRounds, 4)

  const bodyOnlyEarliestIndex = parseSpecMetadata([
    '# Audit Specification',
    '',
    '当前执行第 2 / 3 轮验证，历史记录参考 Round 1 / 3。'
  ].join('\n'))
  assert.equal(bodyOnlyEarliestIndex.round, 2, 'M03: when no heading/metadata line matches, earliest body match by index wins')
  assert.equal(bodyOnlyEarliestIndex.maxRounds, 3)

  const sameHeadingEarliest = parseSpecMetadata('# Round 3 / 5（对照第 1 / 5 轮）\n')
  assert.equal(sameHeadingEarliest.round, 3, 'M03: within same heading line, earliest match by index wins')
  assert.equal(sameHeadingEarliest.maxRounds, 5)

  // M02: External runId -rN parsing is strictly anchored at the end of runId
  const proj = path.join(dir, 'repo-m02')
  initGitRepo(proj, { 'src/app.ts': 'export const ok = true\n' })
  const ws = mkWorkspace(proj, 'ws-m02', 'repo-m02')
  const bucket = path.join(rootDir(true), sanitizeProjectKey(ws.project, workspaceKey(ws).slice(0, 16)))
  fs.mkdirSync(bucket, { recursive: true, mode: 0o700 })

  // Case 1: 20261204T090000Z-r1-fix-r2 -> trailing -r2 wins over mid-string -r1-
  const trailingR2Dir = path.join(bucket, '20261204T090000Z-r1-fix-r2')
  fs.mkdirSync(trailingR2Dir, { mode: 0o700 })
  fs.writeFileSync(
    path.join(trailingR2Dir, 'spec-codex.md'),
    `# Independent Audit\nProject directory: ${proj}\nExpected reviewers: codex\n`
  )
  const discoveredTrailingR2 = latestWorkspaceRun(ws)!
  assert.equal(discoveredTrailingR2.runId, '20261204T090000Z-r1-fix-r2')
  assert.equal(discoveredTrailingR2.round, 2, 'M02: trailing -r2 suffix must win over mid-string -r1-')

  // Case 2: 20261204T090001Z-r1-fix with report findings.round=3 -> mid-string -r1- must NOT preempt report round
  const midR1WithReportDir = path.join(bucket, '20261204T090001Z-r1-fix')
  fs.mkdirSync(midR1WithReportDir, { mode: 0o700 })
  fs.writeFileSync(
    path.join(midR1WithReportDir, 'spec-codex.md'),
    `# Independent Audit\nProject directory: ${proj}\nExpected reviewers: codex\n`
  )
  fs.writeFileSync(
    path.join(midR1WithReportDir, 'codex-review.md'),
    '<!-- reviewdock-summary {"round":3,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n- H1\n'
  )
  const discoveredMidWithReport = latestWorkspaceRun(ws)!
  assert.equal(discoveredMidWithReport.runId, '20261204T090001Z-r1-fix')
  assert.equal(discoveredMidWithReport.round, 3, 'M02: mid-string -r1- must not preempt report findings.round=3')

  // Case 3: 20261204T090002Z-r1-fix with no round metadata anywhere -> safely falls back to 1
  const midR1NoReportDir = path.join(bucket, '20261204T090002Z-r1-fix')
  fs.mkdirSync(midR1NoReportDir, { mode: 0o700 })
  fs.writeFileSync(
    path.join(midR1NoReportDir, 'spec-codex.md'),
    `# Independent Audit\nProject directory: ${proj}\nExpected reviewers: codex\n`
  )
  const discoveredMidPlain = latestWorkspaceRun(ws)!
  assert.equal(discoveredMidPlain.runId, '20261204T090002Z-r1-fix')
  assert.equal(discoveredMidPlain.round, 1, 'M02: mid-string -r1- without trailing -rN falls back to round=1')

  // M06: Workspace profile omitting reviewers with explicit valid defaultAgent preserves single-agent [defaultAgent]
  const base = createDefaultConfig()
  base.reviewers = ['codex', 'devin']
  base.defaultAgent = 'codex'
  const normalizedM06 = normalizeConfig({
    ...base,
    workspaceProfiles: {
      '/proj/single-default': {
        workspaceKey: '/proj/single-default',
        defaultAgent: 'claude',
        updatedAt: 100,
        lastUsedAt: 200
      },
      '/proj/no-default': {
        workspaceKey: '/proj/no-default',
        updatedAt: 100,
        lastUsedAt: 200
      }
    }
  })
  const singleDefault = normalizedM06.workspaceProfiles!['/proj/single-default']
  assert.deepEqual(singleDefault.reviewers, ['claude'], 'M06: omitted reviewers with valid defaultAgent preserves [defaultAgent] instead of inheriting global reviewers')
  assert.equal(singleDefault.defaultAgent, 'claude')
  const noDefault = normalizedM06.workspaceProfiles!['/proj/no-default']
  assert.deepEqual(noDefault.reviewers, ['codex', 'devin'], 'M06: omitted reviewers without valid defaultAgent falls back to global reviewers')
}))

test('v1.3.0 Wave 4 (M05 + L11): lazy git repoKey in agent.launch.before for never-focused sibling worktree & conservative conflicting autoFix IPC', async () => isolated(async (dir) => {
  const repoMain = path.join(dir, 'm05-main')
  const repoSibling = path.join(dir, 'm05-sibling')
  initGitRepo(repoMain, { 'src/app.ts': 'export const a = 1\n' })
  execFileSync('git', ['-C', repoMain, 'worktree', 'add', '-q', '-b', 'feat-m05', repoSibling], {
    stdio: 'ignore',
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull }
  })

  // Deliberately give sibling a DIFFERENT projectId so inheritance can ONLY succeed via canonical git common-dir repoKey
  const rows = [
    { id: 'ws-m05-main', kind: 'worktree' as const, path: repoMain, hostId: 'local', name: 'm05-main', project: 'm05-a', projectId: 'proj-m05-a', branch: 'main' },
    { id: 'ws-m05-sibling', kind: 'worktree' as const, path: repoSibling, hostId: 'local', name: 'm05-sibling', project: 'm05-b', projectId: 'proj-m05-b', branch: 'feat-m05' }
  ]

  const host = mockHost()
  // Always focused ONLY on ws-m05-main; ws-m05-sibling is NEVER focused
  host.respond('workspace.readContext', async () => ({
    workspaceId: 'ws-m05-main',
    displayName: 'm05-main',
    branch: 'main',
    terminals: []
  }))
  host.respond('workspace.list', async () => ({ workspaces: rows, truncated: false }))

  const worker = await mountWorker(main, { host })
  try {
    const s0 = await worker.request('cr.getState')
    // Set distinct Devin model on ws-m05-main workspace profile
    const s1 = await worker.request('cr.setDevinModel', {
      expectedRevision: s0.revision,
      expectedWorkspaceKey: repoMain,
      vendor: 'Claude',
      family: 'Claude Opus 5.5',
      model: 'claude-opus-m05-sibling'
    })
    assert.equal(s1.config.agents.devin.model, 'claude-opus-m05-sibling')

    // L11 (worker IPC): conflicting autoFixAndReReview & allowDirectFixAndReReview in one payload conservatively resolve to false
    const c1 = await worker.request('cr.setReviewPolicy', {
      expectedRevision: s1.revision,
      expectedWorkspaceKey: repoMain,
      autoFixAndReReview: true,
      allowDirectFixAndReReview: false
    })
    assert.equal(c1.config.reviewPolicy.autoFixAndReReview, false, 'L11 IPC: {autoFix:true, allowDirect:false} -> false')
    assert.equal(c1.config.reviewPolicy.allowDirectFixAndReReview, false)

    const c2 = await worker.request('cr.setReviewPolicy', {
      expectedRevision: c1.revision,
      expectedWorkspaceKey: repoMain,
      autoFixAndReReview: false,
      allowDirectFixAndReReview: true
    })
    assert.equal(c2.config.reviewPolicy.autoFixAndReReview, false, 'L11 IPC: {autoFix:false, allowDirect:true} -> false')
    assert.equal(c2.config.reviewPolicy.allowDirectFixAndReReview, false)

    const c3 = await worker.request('cr.setReviewPolicy', {
      expectedRevision: c2.revision,
      expectedWorkspaceKey: repoMain,
      autoFixAndReReview: true,
      allowDirectFixAndReReview: true
    })
    assert.equal(c3.config.reviewPolicy.autoFixAndReReview, true, 'L11 IPC: {autoFix:true, allowDirect:true} -> true')
    assert.equal(c3.config.reviewPolicy.allowDirectFixAndReReview, true)

    // M05: Fire agent.launch.before on NEVER-FOCUSED sibling worktree ws-m05-sibling
    const siblingHook = await worker.hooks.fire('agent.launch.before', {
      agent: 'devin',
      workspaceId: 'ws-m05-sibling',
      workspaceKind: 'worktree',
      command: '[CR R1] Read spec-devin.md and write report-devin.md',
      env: {}
    })
    assert.equal(
      siblingHook.event.env.DEVIN_MODEL,
      'claude-opus-m05-sibling',
      'M05: never-focused sibling worktree lazily resolves git common-dir repoKey and inherits same-repo DEVIN_MODEL'
    )
  } finally {
    await worker.deactivate()
  }
}))

test('v1.3.0 Wave 4 (M04 + L2): startup-window workspace switch suppresses stale broadcast and concurrent edits/reset-to-global are preserved', async () => isolated(async (dir) => {
  const repoAlphaMain = path.join(dir, 'w4-alpha-main')
  const repoAlphaFeat = path.join(dir, 'w4-alpha-feat')
  const repoGammaMain = path.join(dir, 'w4-gamma-main')
  const repoGammaFeat = path.join(dir, 'w4-gamma-feat')
  const repoBeta = path.join(dir, 'w4-beta')
  initGitRepo(repoAlphaMain, { 'src/a.ts': 'export const a = 1\n' })
  execFileSync('git', ['-C', repoAlphaMain, 'worktree', 'add', '-q', '-b', 'feat-a', repoAlphaFeat], {
    stdio: 'ignore',
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull }
  })
  initGitRepo(repoGammaMain, { 'src/g.ts': 'export const g = 1\n' })
  execFileSync('git', ['-C', repoGammaMain, 'worktree', 'add', '-q', '-b', 'feat-g', repoGammaFeat], {
    stdio: 'ignore',
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull }
  })
  initGitRepo(repoBeta, { 'src/b.ts': 'export const b = 1\n' })

  // Build deterministic git PATH shim that pauses executeReview inside resolveGitScopeAsync (--git-dir)
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
  const shimDir = path.join(dir, 'git-shim')
  fs.mkdirSync(shimDir, { recursive: true })
  fs.writeFileSync(
    path.join(shimDir, 'git'),
    '#!/usr/bin/env node\n' +
      'const fs = require("node:fs");\n' +
      'const path = require("node:path");\n' +
      'const { spawnSync } = require("node:child_process");\n' +
      `const realGit = ${JSON.stringify(realGit)};\n` +
      'const args = process.argv.slice(2);\n' +
      'const gateDir = process.env.CR_TEST_GIT_GATE_DIR;\n' +
      'if (gateDir && args.includes("--git-dir")) {\n' +
      '  const entered = path.join(gateDir, "entered");\n' +
      '  const release = path.join(gateDir, "release");\n' +
      '  if (!fs.existsSync(entered)) {\n' +
      '    fs.writeFileSync(entered, "1");\n' +
      '    const deadline = Date.now() + 5000;\n' +
      '    const sab = new SharedArrayBuffer(4);\n' +
      '    const view = new Int32Array(sab);\n' +
      '    while (!fs.existsSync(release) && Date.now() < deadline) {\n' +
      '      Atomics.wait(view, 0, 0, 5);\n' +
      '    }\n' +
      '  }\n' +
      '}\n' +
      'const res = spawnSync(realGit, args, { stdio: "inherit" });\n' +
      'process.exit(res.status ?? 1);\n',
    { mode: 0o755 }
  )

  const mockOrca = path.join(dir, 'mock-orca')
  const wsTableJson = JSON.stringify([
    { id: 'ws-a-main', worktreeId: 'ws-a-main', path: repoAlphaMain, hostId: 'local', workspaceKind: 'git' },
    { id: 'ws-a-feat', worktreeId: 'ws-a-feat', path: repoAlphaFeat, hostId: 'local', workspaceKind: 'git' },
    { id: 'ws-g-main', worktreeId: 'ws-g-main', path: repoGammaMain, hostId: 'local', workspaceKind: 'git' },
    { id: 'ws-g-feat', worktreeId: 'ws-g-feat', path: repoGammaFeat, hostId: 'local', workspaceKind: 'git' },
    { id: 'ws-b-main', worktreeId: 'ws-b-main', path: repoBeta, hostId: 'local', workspaceKind: 'git' }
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
      'console.log(JSON.stringify({ ok: true, result: { operationId: "op_w4", outcome: { kind: "structured", handle: "orca_session_id:w4-coord" }, prompt: { outcome: "journaled" } } }));\n',
    { mode: 0o755 }
  )

  const allRows = [
    { id: 'ws-a-main', kind: 'worktree' as const, path: repoAlphaMain, hostId: 'local', name: 'a-main', project: 'a', projectId: 'proj-a', branch: 'main' },
    { id: 'ws-a-feat', kind: 'worktree' as const, path: repoAlphaFeat, hostId: 'local', name: 'a-feat', project: 'a', projectId: 'proj-a', branch: 'feat-a' },
    { id: 'ws-g-main', kind: 'worktree' as const, path: repoGammaMain, hostId: 'local', name: 'g-main', project: 'g', projectId: 'proj-g', branch: 'main' },
    { id: 'ws-g-feat', kind: 'worktree' as const, path: repoGammaFeat, hostId: 'local', name: 'g-feat', project: 'g', projectId: 'proj-g', branch: 'feat-g' },
    { id: 'ws-b-main', kind: 'worktree' as const, path: repoBeta, hostId: 'local', name: 'b-main', project: 'b', projectId: 'proj-b', branch: 'main' }
  ]
  let activeWs = allRows[0]

  const host = mockHost()
  host.respond('workspace.readContext', async () => ({
    workspaceId: activeWs.id,
    displayName: activeWs.name,
    branch: activeWs.branch,
    terminals: []
  }))
  host.respond('workspace.list', async () => ({ workspaces: allRows, truncated: false }))

  const waitForFile = async (filePath: string, timeoutMs = 4000) => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (fs.existsSync(filePath)) return
      await sleep(10)
    }
    throw Error(`Timed out waiting for gate file ${filePath}`)
  }

  const origPath = process.env.PATH
  const origGateDir = process.env.CR_TEST_GIT_GATE_DIR
  process.env.PATH = `${shimDir}${path.delimiter}${origPath ?? ''}`
  delete process.env.CR_TEST_GIT_GATE_DIR

  const worker = await mountWorker(main, { host })
  try {
    // Seed alpha-main and gamma-main overrides so their sibling worktrees start as repo-inherited
    const sa0 = await worker.request('cr.getState')
    await worker.request('cr.setReviewers', {
      expectedRevision: sa0.revision,
      expectedWorkspaceKey: repoAlphaMain,
      reviewers: ['codex']
    })
    activeWs = allRows[2] // ws-g-main
    const sg0 = await worker.request('cr.getState')
    await worker.request('cr.setReviewers', {
      expectedRevision: sg0.revision,
      expectedWorkspaceKey: repoGammaMain,
      reviewers: ['codex']
    })
    // Seed beta workspace override
    activeWs = allRows[4] // ws-b-main
    const sb0 = await worker.request('cr.getState')
    await worker.request('cr.setReviewPolicy', {
      expectedRevision: sb0.revision,
      expectedWorkspaceKey: repoBeta,
      maxRounds: 4
    })

    // Scenario 1 (M04): alpha-feat (repo-inherited) starts cr.runReview -> user switches to beta mid-startup
    // Materialization must persist alpha-feat to disk, yet MUST NOT broadcast alpha-feat's cr.stateChanged to the panel
    activeWs = allRows[1] // ws-a-feat
    const sAlphaFeat = await worker.request('cr.getState')
    assert.equal(sAlphaFeat.workspaceProfile?.source, 'repo-inherited')

    const gate1 = path.join(dir, 'gate-m04')
    fs.mkdirSync(gate1, { recursive: true })
    process.env.CR_TEST_GIT_GATE_DIR = gate1
    const postsBeforeM04 = worker.posts.length
    const launchM04Promise = worker.request('cr.runReview', {
      clientRequestId: randomUUID(),
      expectedRevision: sAlphaFeat.revision,
      focus: 'M04 alpha-feat launch'
    })
    await waitForFile(path.join(gate1, 'entered'))
    // Switch active workspace to beta BEFORE executeReview reaches enqueueConfigWrite
    activeWs = allRows[4] // ws-b-main
    fs.writeFileSync(path.join(gate1, 'release'), '1')
    const launchedM04 = await launchM04Promise
    delete process.env.CR_TEST_GIT_GATE_DIR
    assert.ok(launchedM04.runId)
    assert.equal(
      readConfigFile().config.workspaceProfiles?.[repoAlphaFeat]?.focus,
      'M04 alpha-feat launch',
      'M04: alpha-feat profile still materializes cleanly to disk'
    )
    const staleAlphaBroadcasts = worker.posts
      .slice(postsBeforeM04)
      .filter((p) => {
        if (p.event !== 'cr.stateChanged') return false
        const payload = p.payload as { workspaceProfile?: { workspaceKey?: string | null } }
        return payload.workspaceProfile?.workspaceKey === repoAlphaFeat
      })
    assert.equal(
      staleAlphaBroadcasts.length,
      0,
      'M04: must NOT broadcast stale alpha-feat cr.stateChanged after active workspace switched to beta'
    )

    // Scenario 2 (L2a): gamma-feat (repo-inherited) starts cr.runReview -> concurrent resetWorkspaceProfile(global) during startup
    activeWs = allRows[3] // ws-g-feat
    const sGammaFeat = await worker.request('cr.getState')
    assert.equal(sGammaFeat.workspaceProfile?.source, 'repo-inherited')

    const gate2 = path.join(dir, 'gate-l2a')
    fs.mkdirSync(gate2, { recursive: true })
    process.env.CR_TEST_GIT_GATE_DIR = gate2
    const launchL2aPromise = worker.request('cr.runReview', {
      clientRequestId: randomUUID(),
      expectedRevision: sGammaFeat.revision,
      focus: 'Should not clobber reset'
    })
    await waitForFile(path.join(gate2, 'entered'))
    await worker.request('cr.resetWorkspaceProfile', {
      scope: 'global',
      expectedWorkspaceKey: repoGammaFeat
    })
    assert.equal(readConfigFile().config.workspaceProfiles?.[repoGammaFeat]?.inheritGlobal, true)
    fs.writeFileSync(path.join(gate2, 'release'), '1')
    const launchedL2a = await launchL2aPromise
    delete process.env.CR_TEST_GIT_GATE_DIR
    assert.ok(launchedL2a.runId)
    assert.equal(
      readConfigFile().config.workspaceProfiles?.[repoGammaFeat]?.inheritGlobal,
      true,
      'L2: concurrent reset-to-global (inheritGlobal=true) during startup must NOT be clobbered by launch materialization'
    )

    // Scenario 3 (L2b): beta (workspace) starts cr.runReview -> concurrent setReviewPolicy + setWorkspaceFocus during startup
    activeWs = allRows[4] // ws-b-main
    const sBeta = await worker.request('cr.getState')
    assert.equal(sBeta.workspaceProfile?.source, 'workspace')

    const gate3 = path.join(dir, 'gate-l2b')
    fs.mkdirSync(gate3, { recursive: true })
    process.env.CR_TEST_GIT_GATE_DIR = gate3
    const launchL2bPromise = worker.request('cr.runReview', {
      clientRequestId: randomUUID(),
      expectedRevision: sBeta.revision,
      focus: 'stale launch focus'
    })
    await waitForFile(path.join(gate3, 'entered'))
    await worker.request('cr.setReviewPolicy', {
      expectedWorkspaceKey: repoBeta,
      maxRounds: 12
    })
    await worker.request('cr.setWorkspaceFocus', {
      expectedWorkspaceKey: repoBeta,
      focus: 'newer concurrent focus'
    })
    fs.writeFileSync(path.join(gate3, 'release'), '1')
    const launchedL2b = await launchL2bPromise
    delete process.env.CR_TEST_GIT_GATE_DIR
    assert.ok(launchedL2b.runId)
    const betaAfterLaunch = readConfigFile().config.workspaceProfiles?.[repoBeta]
    assert.equal(betaAfterLaunch?.reviewPolicy.maxRounds, 12, 'L2: concurrent setReviewPolicy(maxRounds=12) during startup must be preserved')
    assert.equal(betaAfterLaunch?.focus, 'newer concurrent focus', 'L2: concurrent setWorkspaceFocus during startup must not be overwritten by stale launch focus')
  } finally {
    await worker.deactivate()
    if (origPath === undefined) delete process.env.PATH
    else process.env.PATH = origPath
    if (origGateDir === undefined) delete process.env.CR_TEST_GIT_GATE_DIR
    else process.env.CR_TEST_GIT_GATE_DIR = origGateDir
  }
}))

test('v1.3.0 Wave 5 (R3-03): ## historical section headings never override explicit Round metadata or # top-level title and preserve final-round NEEDS_SIGN_OFF', async () => isolated(async (dir) => {
  // Exact reproduction from Codex Round 3 R3-03
  const r303Spec = [
    '# 变更复审',
    '## 已修复问题（第 1 / 2 轮）',
    '上轮报告见附件。',
    '## 本轮安排',
    '- Round: 2 / 2'
  ].join('\n')
  const parsed = parseSpecMetadata(r303Spec)
  assert.equal(parsed.round, 2, 'R3-03: explicit `- Round: 2 / 2` must beat earlier `## 已修复问题（第 1 / 2 轮）`')
  assert.equal(parsed.maxRounds, 2)

  // Fenced code blocks containing `# Round 1 / 2` must not hijack Priority 1
  const fencedSpec = [
    '# 变更复审',
    '```markdown',
    '# Round 1 / 2 example inside code block',
    '```',
    '- Round: 2 / 2'
  ].join('\n')
  assert.equal(parseSpecMetadata(fencedSpec).round, 2, 'R3-03: fenced code block heading must not override explicit Round field')

  // 历史示例中可以包含旧轮次、旧策略和较短的结束标记。
  for (const fence of ['~~~', '````']) {
    const example = [fence + 'markdown', '```', '# Round 1 / 2', 'pass without blocking', fence].join('\n')
    const spec = [example, '## Round 2 / 2', 'explicitly confirmed by the user'].join('\n')
    assert.equal(parseSpecMetadata(spec).round, 2)
    assert.equal(parseSpecMetadata(spec).allowPassAtMaxRoundsWithoutMediumOrHigh, false)
    assert.equal(parseSpecMetadata(example).round, undefined)
    assert.equal(parseSpecMetadata([example, '本轮为 Round 2 / 2'].join('\n')).round, 2)
  }

  // Top-level `#` heading beats later `##` section heading
  const topTitleBeatsSub = parseSpecMetadata('# 第 **2 / 2** 轮复审\n## 已修复问题（第 1 / 2 轮）\n')
  assert.equal(topTitleBeatsSub.round, 2)
  assert.equal(topTitleBeatsSub.maxRounds, 2)

  // Priority 2 fallback: when neither `#` title nor explicit Round metadata exists, `##` beats body text
  const subHeadingFallback = parseSpecMetadata('# 变更复审\n正文先提 Round 1 / 3。\n## 第 2 / 3 轮清单\n')
  assert.equal(subHeadingFallback.round, 2, 'R3-03: Priority 2 `##` heading beats body text when Priority 1 has no match')
  assert.equal(subHeadingFallback.maxRounds, 3)

  // End-to-end external run synthesis + gate check: case-h2-r2 with 1 Low finding and allowPass=false -> NEEDS_SIGN_OFF
  const proj = path.join(dir, 'repo-r303')
  initGitRepo(proj, { 'src/app.ts': 'export const ok = true\n' })
  const ws = mkWorkspace(proj, 'ws-r303', 'repo-r303')
  const bucket = path.join(rootDir(true), sanitizeProjectKey(ws.project, workspaceKey(ws).slice(0, 16)))
  const runDir = path.join(bucket, '20261204T100000Z-case-h2-r2')
  fs.mkdirSync(runDir, { recursive: true, mode: 0o700 })
  fs.writeFileSync(
    path.join(runDir, 'spec-codex.md'),
    `~~~markdown\n# Round 1 / 2\n~~~\n${r303Spec}\n- Project directory: ${proj}\n- Expected reviewers: codex\n`
  )
  fs.writeFileSync(
    path.join(runDir, 'codex-review.md'),
    '<!-- reviewdock-summary {"round":2,"verdict":"PASS_WITH_NOTES","high":0,"medium":0,"low":1,"info":0} -->\n- L1: minor nit\n'
  )
  const strictPolicy = normalizeReviewPolicy({
    maxRounds: 2,
    allowPassAtMaxRoundsWithoutMediumOrHigh: false
  })
  const discovered = latestWorkspaceRun(ws, strictPolicy)!
  assert.equal(discovered.round, 2, 'R3-03: external run synthesizes round=2 instead of being hijacked by ## round 1 heading')
  assert.equal(discovered.maxRounds, 2)
  assert.equal(discovered.gate?.verdict, 'NEEDS_SIGN_OFF', 'R3-03: final round with Low finding and allowPass=false must enforce NEEDS_SIGN_OFF')
}))

test('R5-01：列表中的历史规格不改变末轮人工确认', async () => isolated(async dir => {
  const ws = mkWorkspace(dir, 'ws-r501', 'r501')
  const bucket = path.join(rootDir(true), sanitizeProjectKey(ws.project, workspaceKey(ws).slice(0, 16)))
  const runDir = path.join(bucket, '20261204T100000Z-list-example-r2')
  fs.mkdirSync(runDir, { recursive: true })
  const example = [
    '1. 历史规格示例',
    '',
    '    ```markdown',
    '    # Round 1 / 2',
    '    ```'
  ].join('\n')
  fs.writeFileSync(path.join(runDir, 'spec-codex.md'), [
    '## Round 2 / 2', '', example, '', `Project directory: ${dir}`, 'Expected reviewers: codex'
  ].join('\n'))
  fs.writeFileSync(path.join(runDir, 'codex-review.md'),
    '<!-- reviewdock-summary {"round":2,"verdict":"PASS_WITH_NOTES","high":0,"medium":0,"low":1,"info":0} -->\n')
  const policy = normalizeReviewPolicy({ maxRounds: 2, allowPassAtMaxRoundsWithoutMediumOrHigh: false })
  const run = latestWorkspaceRun(ws, policy)
  assert.deepEqual([run?.round, run?.maxRounds, run?.gate?.verdict], [2, 2, 'NEEDS_SIGN_OFF'])

  // 多位列表编号对应更深的内容缩进。较短的波浪号行仍属于示例。
  const longerFence = ['10. 旧配置', '', '     ~~~~markdown', '     ~~~', '     # Round 1 / 2', '     ~~~~']
  assert.equal(parseSpecMetadata([...longerFence, '', '本轮为 Round 2 / 2'].join('\n')).round, 2)

  // 离开列表项后，顶层标题生效，即使示例缺少结束围栏。
  const unclosed = ['- 历史记录', '', '    ```', '    # Round 1 / 2', '', '## Round 2 / 2']
  assert.equal(parseSpecMetadata(unclosed.join('\n')).round, 2)

  // 列表项首行也能打开围栏。
  const firstLine = ['- ```markdown', '  # Round 1 / 2', '  ```', '', '## Round 2 / 2']
  assert.equal(parseSpecMetadata(firstLine.join('\n')).round, 2)
}))

test('R3-04、R3-05、R5-02：切换工作区或刷新目录后，面板与派发使用同一继承策略，并保留并发编辑', async () => isolated(async (dir) => {
  const repoA = path.join(dir, 'w5-repo-a')
  const repoB = path.join(dir, 'w5-repo-b')
  const repoC = path.join(dir, 'w5-repo-c')
  const repoSolo = path.join(dir, 'w5-solo')
  initGitRepo(repoA, { 'src/a.ts': 'export const a = 1\n' })
  execFileSync('git', ['-C', repoA, 'worktree', 'add', '-q', '-b', 'wt-b', repoB], {
    stdio: 'ignore',
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull }
  })
  execFileSync('git', ['-C', repoA, 'worktree', 'add', '-q', '-b', 'wt-c', repoC], {
    stdio: 'ignore',
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull }
  })
  // repoSolo is a same-repo sibling worktree so cr.resetWorkspaceProfile({ scope: 'global' }) writes a real inheritGlobal:true tombstone
  execFileSync('git', ['-C', repoA, 'worktree', 'add', '-q', '-b', 'wt-solo', repoSolo], {
    stdio: 'ignore',
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull }
  })

  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
  const shimDir = path.join(dir, 'git-shim-w5')
  fs.mkdirSync(shimDir, { recursive: true })
  fs.writeFileSync(
    path.join(shimDir, 'git'),
    '#!/usr/bin/env node\n' +
      'const fs = require("node:fs");\n' +
      'const path = require("node:path");\n' +
      'const { spawnSync } = require("node:child_process");\n' +
      `const realGit = ${JSON.stringify(realGit)};\n` +
      'const args = process.argv.slice(2);\n' +
      'const gateDir = process.env.CR_TEST_GIT_GATE_DIR;\n' +
      'if (gateDir && args.includes("--git-dir")) {\n' +
      '  const entered = path.join(gateDir, "entered");\n' +
      '  const release = path.join(gateDir, "release");\n' +
      '  if (!fs.existsSync(entered)) {\n' +
      '    fs.writeFileSync(entered, "1");\n' +
      '    const deadline = Date.now() + 5000;\n' +
      '    const sab = new SharedArrayBuffer(4);\n' +
      '    const view = new Int32Array(sab);\n' +
      '    while (!fs.existsSync(release) && Date.now() < deadline) {\n' +
      '      Atomics.wait(view, 0, 0, 5);\n' +
      '    }\n' +
      '  }\n' +
      '}\n' +
      'const res = spawnSync(realGit, args, { stdio: "inherit" });\n' +
      'process.exit(res.status ?? 1);\n',
    { mode: 0o755 }
  )

  const mockOrca = path.join(dir, 'mock-orca')
  const wsTableJson = JSON.stringify([
    { id: 'ws-w5-a', worktreeId: 'ws-w5-a', path: repoA, hostId: 'local', workspaceKind: 'git' },
    { id: 'ws-w5-b', worktreeId: 'ws-w5-b', path: repoB, hostId: 'local', workspaceKind: 'git' },
    { id: 'ws-w5-c', worktreeId: 'ws-w5-c', path: repoC, hostId: 'local', workspaceKind: 'git' },
    { id: 'ws-w5-solo', worktreeId: 'ws-w5-solo', path: repoSolo, hostId: 'local', workspaceKind: 'git' }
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
      'console.log(JSON.stringify({ ok: true, result: { operationId: "op_w5", outcome: { kind: "structured", handle: "orca_session_id:w5-coord" }, prompt: { outcome: "journaled" } } }));\n',
    { mode: 0o755 }
  )

  const allRows = [
    { id: 'ws-w5-a', kind: 'worktree' as const, path: repoA, hostId: 'local', name: 'w5-a', project: 'w5', projectId: 'proj-w5', branch: 'main' },
    { id: 'ws-w5-b', kind: 'worktree' as const, path: repoB, hostId: 'local', name: 'w5-b', project: 'w5', projectId: 'proj-w5', branch: 'wt-b' },
    { id: 'ws-w5-c', kind: 'worktree' as const, path: repoC, hostId: 'local', name: 'w5-c', project: 'w5', projectId: 'proj-w5', branch: 'wt-c' },
    { id: 'ws-w5-solo', kind: 'worktree' as const, path: repoSolo, hostId: 'local', name: 'w5-solo', project: 'solo', projectId: 'proj-solo', branch: 'main' }
  ]
  let activeWs = allRows[0]
  const host = mockHost()
  host.respond('workspace.readContext', async () => ({
    workspaceId: activeWs.id,
    displayName: activeWs.name,
    branch: activeWs.branch,
    terminals: []
  }))
  let nextListGate: string | undefined
  let nextStatusFile: string | undefined
  host.respond('statusBar.update', async () => {
    // worker 在快照就绪后更新状态栏。该信号不必等待其他并发请求结束。
    if (nextStatusFile) fs.writeFileSync(nextStatusFile, '1')
    nextStatusFile = undefined
    return { ok: true }
  })
  host.respond('workspace.list', async () => {
    const gate = nextListGate
    nextListGate = undefined
    if (gate) {
      fs.writeFileSync(gate + '.entered', '1')
      await waitForFile(gate + '.release')
    }
    return { workspaces: allRows, truncated: false }
  })

  const waitForFile = async (filePath: string, timeoutMs = 4000) => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (fs.existsSync(filePath)) return
      await sleep(10)
    }
    throw Error(`Timed out waiting for gate file ${filePath}`)
  }

  const origPath = process.env.PATH
  const origGateDir = process.env.CR_TEST_GIT_GATE_DIR
  process.env.PATH = `${shimDir}${path.delimiter}${origPath ?? ''}`
  delete process.env.CR_TEST_GIT_GATE_DIR

  const worker = await mountWorker(main, { host })
  try {
    // --- R3-04: A has autoFix=true (older lastUsedAt), C has autoFix=false (newer lastUsedAt), B inherits from C (autoFix=false).
    // Launch on A updating focus -> switch to B mid-startup -> A writes and becomes newest -> B MUST receive a fresh B snapshot with autoFix=true & latest revision!
    activeWs = allRows[0] // ws-w5-a
    const saInit = await worker.request('cr.getState')
    await worker.request('cr.setReviewPolicy', {
      expectedRevision: saInit.revision,
      expectedWorkspaceKey: repoA,
      autoFixAndReReview: true,
      allowDirectFixAndReReview: true
    })
    await sleep(15)
    activeWs = allRows[2] // ws-w5-c (newer lastUsedAt, autoFix=false)
    const scInit = await worker.request('cr.getState')
    await worker.request('cr.setReviewPolicy', {
      expectedRevision: scInit.revision,
      expectedWorkspaceKey: repoC,
      autoFixAndReReview: false,
      allowDirectFixAndReReview: false
    })
    // Verify B currently inherits C (autoFix=false)
    activeWs = allRows[1] // ws-w5-b
    const sbCheck = await worker.request('cr.getState')
    assert.equal(sbCheck.workspaceProfile?.source, 'repo-inherited')
    assert.equal(sbCheck.config.reviewPolicy.autoFixAndReReview, false, 'R3-04 setup: B initially inherits C with autoFix=false')

    // Start review on A with new focus, switch to B during scope resolution
    activeWs = allRows[0] // ws-w5-a
    const saBeforeLaunch = await worker.request('cr.getState')
    const gateR304 = path.join(dir, 'gate-r304')
    fs.mkdirSync(gateR304, { recursive: true })
    process.env.CR_TEST_GIT_GATE_DIR = gateR304
    const postsBeforeR304 = worker.posts.length
    const launchR304 = worker.request('cr.runReview', {
      clientRequestId: randomUUID(),
      expectedRevision: saBeforeLaunch.revision,
      focus: 'A updated focus triggers R3-04'
    })
    await waitForFile(path.join(gateR304, 'entered'))
    // Switch to B and read B's initial pre-write snapshot (autoFix=false)
    activeWs = allRows[1] // ws-w5-b
    const sbMid = await worker.request('cr.getState')
    assert.equal(sbMid.config.reviewPolicy.autoFixAndReReview, false)
    fs.writeFileSync(path.join(gateR304, 'release'), '1')
    await launchR304
    delete process.env.CR_TEST_GIT_GATE_DIR

    const stateEventsR304 = worker.posts
      .slice(postsBeforeR304)
      .filter((p) => p.event === 'cr.stateChanged')
      .map((p) => p.payload as {
        revision: number
        config: { reviewPolicy: { autoFixAndReReview: boolean } }
        workspaceProfile?: { workspaceKey?: string | null; source?: string }
      })
    assert.equal(
      stateEventsR304.some((e) => e.workspaceProfile?.workspaceKey === repoA),
      false,
      'R3-04 / M04: must never broadcast stale workspace A snapshot after switching to B'
    )
    const latestBBroadcast = [...stateEventsR304].reverse().find((e) => e.workspaceProfile?.workspaceKey === repoB)
    assert.ok(latestBBroadcast, 'R3-04: must broadcast fresh snapshot for currently focused workspace B')
    assert.equal(latestBBroadcast!.config.reviewPolicy.autoFixAndReReview, true, 'R3-04: B broadcast reflects new inherited autoFix=true from A')
    assert.ok(latestBBroadcast!.revision > sbMid.revision, 'R3-04: B broadcast advances revision above B pre-write snapshot')
    // B's first config edit using that broadcast revision succeeds with zero revision conflict
    const sbEdited = await worker.request('cr.setReviewPolicy', {
      expectedRevision: latestBBroadcast!.revision,
      expectedWorkspaceKey: repoB,
      maxRounds: 6
    })
    assert.equal(sbEdited.config.reviewPolicy.maxRounds, 6, 'R3-04: B edit using broadcast revision succeeds without revision conflict')

    // R5-02：目录刷新先于 A 的写后广播完成。B 的面板和下一次派发必须使用同一策略。
    for (const entry of ['panel', 'command']) {
      await worker.request('cr.resetWorkspaceProfile', { expectedWorkspaceKey: repoB, scope: 'inherit' })
      activeWs = allRows[2]
      await worker.request('cr.setReviewPolicy', { expectedWorkspaceKey: repoC, autoFixAndReReview: false })
      activeWs = allRows[0]
      const savedA = await worker.request('cr.getState')
      const gateR502 = path.join(dir, 'gate-r502-' + entry)
      fs.mkdirSync(gateR502)
      process.env.CR_TEST_GIT_GATE_DIR = gateR502
      const launchA = worker.request('cr.runReview', {
        clientRequestId: randomUUID(), expectedRevision: savedA.revision,
        focus: savedA.workspaceProfile!.focus, resetRound: true
      })
      await waitForFile(path.join(gateR502, 'entered'))

      // 同时控制目录刷新和写后广播的回执，使 B 能在两次回执之间切入。
      const catalogList = path.join(gateR502, 'catalog-list')
      nextListGate = catalogList
      const catalogRefresh = entry === 'panel'
        ? worker.request('cr.refreshCatalog')
        : worker.command('reviewdock.refreshCatalog')
      await waitForFile(catalogList + '.entered')
      activeWs = allRows[1]
      const switchedFile = path.join(gateR502, 'b-snapshot')
      nextStatusFile = switchedFile
      const switched = worker.request('cr.getState')
      await waitForFile(switchedFile)
      const beforeRefresh = worker.posts.length
      const afterWriteList = path.join(gateR502, 'after-write-list')
      nextListGate = afterWriteList
      fs.writeFileSync(path.join(gateR502, 'release'), '1')
      await waitForFile(afterWriteList + '.entered')
      const refreshedFile = path.join(gateR502, 'catalog-snapshot')
      nextStatusFile = refreshedFile
      fs.writeFileSync(catalogList + '.release', '1')
      await waitForFile(refreshedFile)
      const refreshedB = worker.posts.slice(beforeRefresh).find(p => p.event === 'cr.stateChanged')?.payload as typeof savedA
      fs.writeFileSync(afterWriteList + '.release', '1')
      const [initialB] = await Promise.all([switched, catalogRefresh, launchA])
      delete process.env.CR_TEST_GIT_GATE_DIR
      assert.equal(initialB.workspaceProfile?.source, 'repo-inherited')
      assert.equal(initialB.config.reviewPolicy.autoFixAndReReview, false, 'B 切入时继承 C 的关闭策略')
      assert.equal(refreshedB?.workspaceProfile?.workspaceKey, repoB)
      assert.equal(refreshedB.config.reviewPolicy.autoFixAndReReview, true, 'A 更新最近使用时间后，目录刷新读到了 B 继承的新策略')

      // 面板只接受更高修订。使用它保留的修订和实际范围令牌启动 B。
      let acceptedB = initialB
      for (const event of worker.posts.slice(beforeRefresh)) {
        if (event.event !== 'cr.stateChanged') continue
        const next = event.payload as typeof initialB
        if (next.revision > acceptedB.revision) acceptedB = next
      }
      assert.equal(acceptedB.workspaceProfile?.workspaceKey, repoB)
      const previewB = await worker.request('cr.getScopePreview')
      assert.ok(previewB.scopeToken)
      const launchedB = await worker.request('cr.runReview', {
        clientRequestId: randomUUID(), expectedRevision: acceptedB.revision,
        expectedScopeToken: previewB.scopeToken, resetRound: true
      })
      assert.equal(launchedB.workspacePath, repoB)
      assert.equal(launchedB.autoFixAndReReview, true)
      assert.equal(acceptedB.config.reviewPolicy.autoFixAndReReview, launchedB.autoFixAndReReview,
        'R5-02：面板按修订接受的自动修复策略必须与 B 的实际派发策略一致')
    }

    // --- R3-05a: A2 (fresh sibling repoD inheriting C read-only autoFix=false) launches with new focus while
    // unrelated global devinLaunchHook toggles concurrently -> BOTH devinLaunchHook AND A2's focus + read-only profile persist!
    const repoD = path.join(dir, 'w5-repo-d')
    execFileSync('git', ['-C', repoA, 'worktree', 'add', '-q', '-b', 'wt-d', repoD], {
      stdio: 'ignore',
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull }
    })
    // Ensure C is the newest same-repo override with autoFix=false
    activeWs = allRows[2] // ws-w5-c
    const scRefresh = await worker.request('cr.getState')
    await worker.request('cr.setReviewPolicy', {
      expectedRevision: scRefresh.revision,
      expectedWorkspaceKey: repoC,
      autoFixAndReReview: false,
      allowDirectFixAndReReview: false
    })
    // Register repoD in allRows + mock-orca table by focusing repoSolo? Wait — let's update mock-orca and allRows for repoD cleanly:
    allRows.push({ id: 'ws-w5-d', kind: 'worktree' as const, path: repoD, hostId: 'local', name: 'w5-d', project: 'w5', projectId: 'proj-w5', branch: 'wt-d' })
    const updatedTableJson = JSON.stringify([
      { id: 'ws-w5-a', worktreeId: 'ws-w5-a', path: repoA, hostId: 'local', workspaceKind: 'git' },
      { id: 'ws-w5-b', worktreeId: 'ws-w5-b', path: repoB, hostId: 'local', workspaceKind: 'git' },
      { id: 'ws-w5-c', worktreeId: 'ws-w5-c', path: repoC, hostId: 'local', workspaceKind: 'git' },
      { id: 'ws-w5-d', worktreeId: 'ws-w5-d', path: repoD, hostId: 'local', workspaceKind: 'git' },
      { id: 'ws-w5-solo', worktreeId: 'ws-w5-solo', path: repoSolo, hostId: 'local', workspaceKind: 'git' }
    ])
    fs.writeFileSync(
      mockOrca,
      fs.readFileSync(mockOrca, 'utf8').replace(wsTableJson, updatedTableJson),
      { mode: 0o755 }
    )
    activeWs = allRows[4] // ws-w5-d
    const sd0 = await worker.request('cr.getState')
    assert.equal(sd0.workspaceProfile?.source, 'repo-inherited')
    assert.equal(sd0.config.reviewPolicy.autoFixAndReReview, false, 'R3-05a setup: D inherits read-only autoFix=false from C')

    const gateR305a = path.join(dir, 'gate-r305a')
    fs.mkdirSync(gateR305a, { recursive: true })
    process.env.CR_TEST_GIT_GATE_DIR = gateR305a
    const launchR305a = worker.request('cr.runReview', {
      clientRequestId: randomUUID(),
      expectedRevision: sd0.revision,
      focus: 'R3-05a D explicit focus'
    })
    await waitForFile(path.join(gateR305a, 'entered'))
    // Concurrent unrelated global write: toggle devinLaunchHook (deprecated; write config directly)
    const hookFileR305a = readConfigFile()
    writeConfig({ ...hookFileR305a.config, devinLaunchHook: true }, hookFileR305a.etag)
    fs.writeFileSync(path.join(gateR305a, 'release'), '1')
    await launchR305a
    delete process.env.CR_TEST_GIT_GATE_DIR

    const diskAfterR305a = readConfigFile().config
    assert.equal(diskAfterR305a.devinLaunchHook, true, 'R3-05a: unrelated global devinLaunchHook toggle is preserved')
    assert.equal(diskAfterR305a.workspaceProfiles?.[repoD]?.focus, 'R3-05a D explicit focus', 'R3-05a: D explicit focus persists despite unrelated global write')
    assert.equal(diskAfterR305a.workspaceProfiles?.[repoD]?.reviewPolicy.autoFixAndReReview, false, 'R3-05a: D materializes independent read-only autoFix=false')
    // Now flip C to autoFix=true -> D must stay autoFix=false because it materialized cleanly!
    activeWs = allRows[2] // ws-w5-c
    const scFlip = await worker.request('cr.getState')
    await worker.request('cr.setReviewPolicy', {
      expectedRevision: scFlip.revision,
      expectedWorkspaceKey: repoC,
      autoFixAndReReview: true,
      allowDirectFixAndReReview: true
    })
    activeWs = allRows[4] // ws-w5-d
    const sdAfterCFlip = await worker.request('cr.getState')
    assert.equal(sdAfterCFlip.workspaceProfile?.source, 'workspace')
    assert.equal(sdAfterCFlip.config.reviewPolicy.autoFixAndReReview, false, 'R3-05a: materialized D stays read-only even after C enables autoFix')

    // --- R3-05b: Workspace with PRE-EXISTING inheritGlobal:true launched with explicit new focus (no concurrent mutation) persists the focus!
    activeWs = allRows[3] // ws-w5-solo
    const sSolo0 = await worker.request('cr.getState')
    await worker.request('cr.resetWorkspaceProfile', {
      expectedRevision: sSolo0.revision,
      expectedWorkspaceKey: repoSolo,
      scope: 'global'
    })
    assert.equal(readConfigFile().config.workspaceProfiles?.[repoSolo]?.inheritGlobal, true, 'R3-05b setup: solo has pre-existing inheritGlobal=true')
    const sSolo1 = await worker.request('cr.getState')
    await worker.request('cr.runReview', {
      clientRequestId: randomUUID(),
      expectedRevision: sSolo1.revision,
      focus: 'R3-05b solo explicit focus'
    })
    const soloAfter = readConfigFile().config.workspaceProfiles?.[repoSolo]
    assert.equal(soloAfter?.focus, 'R3-05b solo explicit focus', 'R3-05b: pre-existing inheritGlobal=true with explicit new focus persists focus cleanly')
    assert.notEqual(soloAfter?.inheritGlobal, true, 'R3-05b: persisted explicit focus entry is no longer inheritGlobal tombstone')
  } finally {
    await worker.deactivate()
    if (origPath === undefined) delete process.env.PATH
    else process.env.PATH = origPath
    if (origGateDir === undefined) delete process.env.CR_TEST_GIT_GATE_DIR
    else process.env.CR_TEST_GIT_GATE_DIR = origGateDir
  }
}))
