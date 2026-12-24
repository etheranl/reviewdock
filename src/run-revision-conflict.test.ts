import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { mockHost, mountWorker } from 'orca/testing'
import { createDefaultConfig, getConfigPath, readConfigFile, writeConfig } from './config'
import * as main from './worker'
import type { CrCatalog, CrFindingsLedger, CrReviewLaunchResult } from './protocol'
import {
  continueFixAndReReview,
  continueNextRound,
  mutateRunMeta,
  readFindingsLedger,
  reconcileRunStatus,
  runMultiAgentReview,
  writeFindingsLedger,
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
    devinSource: 'devin-cache',
    updatedAt: Date.now()
  }
}

function initGitWorkspace(dir: string): void {
  fs.mkdirSync(dir, { recursive: true })
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' })
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'src', 'auth.ts'), 'export function check(x: any) { return !!x }\n')
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' })
  fs.writeFileSync(path.join(dir, 'src', 'auth.ts'), 'export function check(x: any) { return x != null }\n')
}

function makeWorkspace(wsPath: string, id = 'ws-rev-conflict'): FocusedWorkspaceInfo {
  return {
    workspaceId: id,
    path: wsPath,
    displayName: path.basename(wsPath),
    project: 'demo-app',
    branch: 'main',
    kind: 'worktree',
    hostId: 'local'
  }
}

async function withIsolatedEnv<T>(fn: (tmpRoot: string) => Promise<T> | T): Promise<T> {
  const keys = [
    'CR_MODEL_SWITCHER_REPORTS_DIR',
    'CR_MODEL_SWITCHER_CONFIG_PATH',
    'CR_MODEL_SWITCHER_SKIP_DISCOVERY',
    'CR_MODEL_SWITCHER_SKIP_DEVIN_CLI',
    'CR_MODEL_SWITCHER_CACHE_HOME',
    'CR_MODEL_SWITCHER_ORCA_BIN',
    'CR_MODEL_SWITCHER_REPORT_STABILITY_MS'
  ] as const
  const prev: Record<string, string | undefined> = {}
  for (const k of keys) prev[k] = process.env[k]

  const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(process.cwd(), '.cr-rev-conflict-test-')))
  process.env.CR_MODEL_SWITCHER_REPORTS_DIR = path.join(tmpRoot, 'cr-reports')
  process.env.CR_MODEL_SWITCHER_CONFIG_PATH = path.join(tmpRoot, 'cr-models.json')
  process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY = '1'
  process.env.CR_MODEL_SWITCHER_SKIP_DEVIN_CLI = '1'
  process.env.CR_MODEL_SWITCHER_CACHE_HOME = path.join(tmpRoot, 'cache')
  process.env.CR_MODEL_SWITCHER_REPORT_STABILITY_MS = '0'

  try {
    return await fn(tmpRoot)
  } finally {
    for (const k of keys) {
      if (prev[k] === undefined) delete process.env[k]
      else process.env[k] = prev[k]
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  }
}

function makeMockExec(wsPath?: string, wsId = 'ws-rev-conflict') {
  return async (_bin: string, args: string[]) => {
    if (args[0] === 'worktree' && args[1] === 'ps' && wsPath) {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            truncated: false,
            worktrees: [
              {
                worktreeId: wsId,
                hostId: 'local',
                path: wsPath,
                workspaceKind: 'git',
                repo: 'demo-app',
                branch: 'main',
                agents: [{ orcaSessionId: 'coord-rev-test', taskTitle: 'Main', activity: { listed: true, childOf: null } }]
              }
            ]
          }
        }),
        stderr: ''
      }
    }
    if (args[0] === 'terminal' && args[1] === 'list') {
      return { stdout: JSON.stringify({ ok: true, result: { terminals: [], visualLayouts: [] } }), stderr: '' }
    }
    if (args[0] === 'agent' && args[1] === 'list') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            agents: wsPath
              ? [{ orcaSessionId: 'coord-rev-test', kind: 'chat', agent: 'codex', state: 'idle', title: 'Main' }]
              : []
          }
        }),
        stderr: ''
      }
    }
    if (args[0] === 'agent' && args[1] === 'send') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: { status: 'accepted', receipt: { requestId: 'req-rev-test', orcaSessionId: 'coord-rev-test', delivery: 'delivered' } }
        }),
        stderr: ''
      }
    }
    if (args[0] === 'agent' && args[1] === 'launch') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: { status: 'accepted', launchRef: 'orca_session_id:coord-rev-test', launchSurface: 'chat' }
        }),
        stderr: ''
      }
    }
    return { stdout: JSON.stringify({ ok: true, result: {} }), stderr: '' }
  }
}

function writeLeadSettledR2Reports(run: CrReviewLaunchResult): void {
  // Seed a Round 1 previous-ledger.json so Round 2 exercises inherited verification + Lead curation merges/upgrades
  const r2Dir = run.reportDir
  const prevLedger: CrFindingsLedger = {
    schemaVersion: 1,
    runId: 'prev-run-r1',
    round: 1,
    updatedAt: '2026-12-23T18:00:00.000Z',
    leadReviewer: 'antigravity',
    entries: [
      {
        issueId: 'RD-001',
        severity: 'medium',
        file: 'src/auth.ts',
        line: 1,
        title: 'Auth null check bypass',
        detail: 'Check accepts loose nullish values',
        evidence: 'src/auth.ts:1 returns x != null',
        firstSeenRound: 1,
        lastSeenRound: 1,
        sources: ['codex'],
        observations: [
          {
            slotId: 'codex',
            severity: 'medium',
            file: 'src/auth.ts',
            line: 1,
            title: 'Auth null check bypass',
            evidence: 'src/auth.ts:1 returns x != null',
            round: 1
          }
        ],
        validity: 'confirmed',
        disposition: 'to_fix',
        verification: 'unverified',
        history: []
      },
      {
        issueId: 'RD-002',
        severity: 'medium',
        file: 'src/auth.ts',
        line: 1,
        title: 'Duplicate auth null check warning',
        detail: 'Same root cause as RD-001',
        evidence: 'src/auth.ts:1 duplicate report',
        firstSeenRound: 1,
        lastSeenRound: 1,
        sources: ['antigravity'],
        observations: [
          {
            slotId: 'antigravity',
            severity: 'medium',
            file: 'src/auth.ts',
            line: 1,
            title: 'Duplicate auth null check warning',
            evidence: 'src/auth.ts:1 duplicate report',
            round: 1
          }
        ],
        validity: 'confirmed',
        disposition: 'to_fix',
        verification: 'unverified',
        history: []
      },
      {
        issueId: 'RD-003',
        severity: 'low',
        file: 'src/auth.ts',
        line: 1,
        title: 'Inherited out-of-scope note pruned in R1',
        detail: 'Unrelated stylistic suggestion rejected by Lead in R1',
        evidence: 'src/auth.ts:1 style note',
        firstSeenRound: 1,
        lastSeenRound: 1,
        sources: ['codex'],
        observations: [
          {
            slotId: 'codex',
            severity: 'low',
            file: 'src/auth.ts',
            line: 1,
            title: 'Inherited out-of-scope note pruned in R1',
            evidence: 'src/auth.ts:1 style note',
            round: 1
          }
        ],
        validity: 'rejected',
        validityActor: 'antigravity',
        validityReason: 'Out of scope',
        disposition: 'none',
        verification: 'unverified',
        leadDecision: 'rejected',
        leadRejectionCategory: 'out_of_scope',
        leadSlotId: 'antigravity',
        leadUpdatedAt: '2026-12-23T18:00:00.000Z',
        history: []
      }
    ]
  }
  const prevDir = path.join(path.dirname(r2Dir), 'prev-run-r1')
  fs.mkdirSync(prevDir, { recursive: true })
  writeFindingsLedger(prevDir, prevLedger)

  mutateRunMeta(r2Dir, (disk) => {
    disk.round = 2
    disk.maxRounds = 2
    disk.previousRunId = 'prev-run-r1'
    disk.leadReviewer = 'antigravity'
    return true
  })

  fs.writeFileSync(
    path.join(r2Dir, 'codex-review.md'),
    [
      '<!-- reviewdock-summary {"round":2,"verdict":"BLOCKED","high":0,"medium":1,"low":0,"info":0} -->',
      '```reviewdock-findings',
      JSON.stringify([
        {
          issueId: 'RD-001',
          severity: 'medium',
          file: 'src/auth.ts',
          line: 1,
          title: 'Auth null check bypass',
          evidence: 'src/auth.ts:1 still loose'
        }
      ]),
      '```',
      '```reviewdock-verification',
      JSON.stringify([
        { issueId: 'RD-001', result: 'not_fixed', note: 'Still reproducible on line 1' },
        { issueId: 'RD-002', result: 'not_fixed', note: 'Duplicate of RD-001' }
      ]),
      '```'
    ].join('\n')
  )
  fs.writeFileSync(
    path.join(r2Dir, 'antigravity-review.md'),
    [
      '<!-- reviewdock-summary {"round":2,"verdict":"BLOCKED","high":0,"medium":1,"low":0,"info":0} -->',
      '```reviewdock-findings',
      JSON.stringify([
        {
          issueId: 'RD-001',
          severity: 'medium',
          file: 'src/auth.ts',
          line: 1,
          title: 'Auth null check bypass',
          evidence: 'src/auth.ts:1 confirmed'
        }
      ]),
      '```',
      '```reviewdock-verification',
      JSON.stringify([
        { issueId: 'RD-001', result: 'not_fixed', note: 'Confirmed still broken' },
        { issueId: 'RD-002', result: 'not_fixed', note: 'Same root cause' }
      ]),
      '```'
    ].join('\n')
  )
  fs.writeFileSync(
    path.join(r2Dir, 'lead-confirmation.md'),
    [
      '```reviewdock-lead-confirmation',
      JSON.stringify({
        round: 2,
        leadReviewer: 'antigravity',
        summary: 'Merged RD-002 into RD-001 and upgraded RD-001 to high.',
        items: [
          {
            issueId: 'RD-001',
            decision: 'upgraded',
            severity: 'high',
            rank: 1,
            reason: 'Auth bypass affects all callers'
          },
          {
            issueId: 'RD-002',
            decision: 'merged',
            mergedInto: 'RD-001',
            reason: 'Same root cause as RD-001'
          }
        ]
      }),
      '```'
    ].join('\n')
  )
}

test('Scenario 1 & 2: Ledger idempotency, canonical key order (history last), and legacy non-canonical disk compatibility', async () => {
  await withIsolatedEnv(async (tmpRoot) => {
    const wsPath = path.join(tmpRoot, 'repo-idempotent')
    initGitWorkspace(wsPath)
    const ws = makeWorkspace(wsPath, 'ws-idempotent')
    const catalog = makeTestCatalog()
    const cfg = createDefaultConfig()
    cfg.reviewers = ['codex', 'antigravity']
    cfg.leadReviewer = 'antigravity'
    cfg.reviewPolicy.maxRounds = 2
    cfg.reviewPolicy.autoFixAndReReview = true
    cfg.reviewPolicy.allowDirectFixAndReReview = true

    let settled!: () => void
    const p = new Promise<void>(r => { settled = r })
    const run = runMultiAgentReview({
      config: cfg,
      workspace: ws,
      catalog,
      clientRequestId: randomUUID(),
      dispatchMode: 'orchestrated',
      execute: makeMockExec(),
      onSettled: () => settled()
    })
    await p

    writeLeadSettledR2Reports(run)

    // First reconcile computes ledger with mergedFrom, originalSeverity, leadRank, requiresVerification, verifications, etc.
    const r1 = reconcileRunStatus(run.clientRequestId)!
    const ledgerPath = path.join(run.reportDir, 'findings-ledger.json')
    const diskLedger1 = JSON.parse(fs.readFileSync(ledgerPath, 'utf8')) as CrFindingsLedger
    const mtime1 = fs.statSync(ledgerPath).mtimeMs
    const rd1 = diskLedger1.entries.find(e => e.issueId === 'RD-001')!
    assert.deepEqual(rd1.mergedFrom, ['RD-002'])
    assert.equal(rd1.originalSeverity, 'medium')
    assert.equal(rd1.severity, 'high')
    assert.equal(rd1.leadRank, 1)
    assert.equal(rd1.requiresVerification, true)
    assert.ok(Array.isArray(rd1.verifications) && rd1.verifications.length > 0)
    assert.equal(r1.leadConfirmation?.prunedUnreasonableCount, 1, 'Inherited R1 pruned unreasonable count must populate leadConfirmation without ping-pong')

    // Every entry written to findings-ledger.json MUST have `history` as its final key
    for (const entry of diskLedger1.entries) {
      const keys = Object.keys(entry)
      assert.equal(keys[keys.length - 1], 'history', `Expected history as last key on ${entry.issueId}, got ${keys.join(',')}`)
    }

    // Scenario 1: 3 consecutive reconcileRunStatus() calls MUST NOT rewrite ledger or increment revision
    const r2 = reconcileRunStatus(run.clientRequestId)!
    const r3 = reconcileRunStatus(run.clientRequestId)!
    const r4 = reconcileRunStatus(run.clientRequestId)!
    assert.equal(r2.revision, r1.revision, '2nd reconcile must not bump revision')
    assert.equal(r3.revision, r1.revision, '3rd reconcile must not bump revision')
    assert.equal(r4.revision, r1.revision, '4th reconcile must not bump revision')
    const diskLedgerAfter = JSON.parse(fs.readFileSync(ledgerPath, 'utf8')) as CrFindingsLedger
    assert.equal(diskLedgerAfter.updatedAt, diskLedger1.updatedAt, 'findings-ledger.json updatedAt must remain unchanged')
    assert.equal(fs.statSync(ledgerPath).mtimeMs, mtime1, 'findings-ledger.json mtime must remain unchanged')

    // Scenario 2: Manually rewrite both findings-ledger.json and run-meta.json with legacy non-canonical key order
    // (mergedFrom, requiresVerification, originalSeverity placed AFTER history) -> reconcileRunStatus MUST NOT bump revision!
    const corruptKeyOrder = (entry: Record<string, unknown>) => {
      const copy: Record<string, unknown> = {}
      const deferred: Array<[string, unknown]> = []
      for (const [k, v] of Object.entries(entry)) {
        if (k === 'mergedFrom' || k === 'requiresVerification' || k === 'originalSeverity') {
          deferred.push([k, v])
        } else {
          copy[k] = v
        }
      }
      for (const [k, v] of deferred) copy[k] = v
      return copy
    }
    const legacyLedger = {
      ...diskLedger1,
      entries: diskLedger1.entries.map(e => corruptKeyOrder(e as unknown as Record<string, unknown>))
    }
    fs.writeFileSync(ledgerPath, JSON.stringify(legacyLedger, null, 2) + '\n')
    const metaPath = path.join(run.reportDir, 'run-meta.json')
    const metaRaw = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as Record<string, unknown>
    metaRaw.findingsLedger = legacyLedger
    fs.writeFileSync(metaPath, JSON.stringify(metaRaw, null, 2))
    const revBeforeLegacyReconcile = metaRaw.revision as number

    // Verify our fixture genuinely placed keys after history
    const legacyRd1Keys = Object.keys(legacyLedger.entries[0])
    assert.notEqual(legacyRd1Keys[legacyRd1Keys.length - 1], 'history')

    const afterLegacyReconcile = reconcileRunStatus(run.clientRequestId)!
    assert.equal(
      afterLegacyReconcile.revision,
      revBeforeLegacyReconcile,
      'Legacy non-canonical ledger key order on disk must NOT trigger spurious revision bump'
    )
  })
})

test('Scenario 3: End-to-end Continuation CAS (happy path on Lead-merged run, stale revision fail-closed + push, async-window CAS)', async () => {
  await withIsolatedEnv(async (tmpRoot) => {
    const wsPath = path.join(tmpRoot, 'repo-cas')
    initGitWorkspace(wsPath)
    const ws = makeWorkspace(wsPath, 'ws-cas')
    const catalog = makeTestCatalog()

    const fakeOrcaBin = path.join(tmpRoot, 'fake-orca')
    fs.writeFileSync(
      fakeOrcaBin,
      `#!/usr/bin/env python3
import json, sys
args = sys.argv[1:]
if args[:2] == ["worktree", "show"]:
  print(json.dumps({"ok": True, "result": {"worktree": {"id": "ws-cas", "path": ${JSON.stringify(wsPath)}, "hostId": "local", "branch": "main", "repo": "demo-app"}}}))
elif args[:2] == ["worktree", "ps"]:
  print(json.dumps({"ok": True, "result": {"truncated": False, "worktrees": [{"worktreeId": "ws-cas", "hostId": "local", "path": ${JSON.stringify(wsPath)}, "workspaceKind": "git", "repo": "demo-app", "branch": "main", "agents": [{"orcaSessionId": "coord-cas", "taskTitle": "Main", "activity": {"listed": True, "childOf": None}}]}]}}))
elif args[:2] == ["terminal", "list"]:
  print(json.dumps({"ok": True, "result": {"terminals": [], "visualLayouts": []}}))
elif args[:2] == ["agent", "list"]:
  print(json.dumps({"ok": True, "result": {"agents": [{"orcaSessionId": "coord-cas", "kind": "chat", "agent": "codex", "state": "idle", "title": "Main"}]}}))
elif args[:2] == ["agent", "send"]:
  print(json.dumps({"ok": True, "result": {"status": "accepted", "receipt": {"requestId": "req-cas", "orcaSessionId": "coord-cas", "delivery": "delivered"}}}))
elif args[:2] == ["agent", "launch"]:
  print(json.dumps({"ok": True, "result": {"outcome": {"kind": "structured", "handle": "orca_session_id:coord-cas"}, "prompt": {"outcome": "journaled"}, "operationId": "op-cas-1"}}))
else:
  print(json.dumps({"ok": True, "result": {}}))
`,
      { mode: 0o700 }
    )
    process.env.CR_MODEL_SWITCHER_ORCA_BIN = fakeOrcaBin

    const cfg = createDefaultConfig()
    cfg.reviewers = ['codex', 'antigravity']
    cfg.leadReviewer = 'antigravity'
    cfg.reviewPolicy.maxRounds = 2
    cfg.reviewPolicy.autoFixAndReReview = true
    cfg.reviewPolicy.allowDirectFixAndReReview = true
    const initCfg = readConfigFile(getConfigPath())
    writeConfig(cfg, initCfg.etag, getConfigPath())

    const rows = [
      { id: ws.workspaceId, name: ws.displayName, path: ws.path, kind: 'worktree' as const, hostId: 'local' as const, branch: 'main', project: 'demo-app' }
    ]
    const host = mockHost()
    host.respond('workspace.readContext', () => ({
      workspaceId: ws.workspaceId,
      displayName: ws.displayName,
      branch: 'main',
      terminals: []
    }))
    host.respond('workspace.list', () => ({ workspaces: rows, truncated: false }))
    const w = await mountWorker(main, { host })
    try {

    // Helper to create a settled R2 run with Lead mergedFrom
    const createSettledLeadRun = async () => {
      let settled!: () => void
      const p = new Promise<void>(r => { settled = r })
      const run = runMultiAgentReview({
        config: cfg,
        workspace: ws,
        catalog,
        clientRequestId: randomUUID(),
        dispatchMode: 'orchestrated',
        execute: makeMockExec(),
        onSettled: () => settled()
      })
      await p
      writeLeadSettledR2Reports(run)
      return reconcileRunStatus(run.clientRequestId)!
    }

    // 3a-1: Happy path cr.continueFixAndReReview on settled Lead-merged run (first try succeeds with expectedRevision)
    const runFix = await createSettledLeadRun()
    const contFix = await w.request('cr.continueFixAndReReview', {
      clientRequestId: runFix.clientRequestId,
      runId: runFix.runId,
      expectedRevision: runFix.revision
    })
    assert.equal(contFix.round, 3)
    assert.equal(contFix.maxRounds, 3)

    // 3a-2: Happy path cr.continueNextRound on a settled Lead-merged run (first try succeeds with expectedRevision)
    const runNext = await createSettledLeadRun()
    // 3b: Real concurrent conflict A — user mutates a finding decision via cr.setFindingDecision,
    // bumping disk revision; stale expectedRevision MUST fail closed with RUN_REVISION_CONFLICT
    // AND worker MUST proactively push the refreshed run via cr.runChanged!
    const staleRev = runNext.revision
    const afterTriage = await w.request('cr.setFindingDecision', {
      clientRequestId: runNext.clientRequestId,
      runId: runNext.runId,
      round: runNext.round,
      issueId: 'RD-001',
      action: 'to_fix',
      reason: 'Confirm fix before continuing'
    })
    assert.ok(afterTriage.revision > staleRev, 'setFindingDecision must increment revision')

    const postsBeforeFixConflict = w.posts.length
    await assert.rejects(
      () => w.request('cr.continueFixAndReReview', {
        clientRequestId: runNext.clientRequestId,
        runId: runNext.runId,
        expectedRevision: staleRev
      }),
      /RUN_REVISION_CONFLICT/
    )
    const pushedOnFixConflict = w.posts.slice(postsBeforeFixConflict).filter(e => e.event === 'cr.runChanged')
    assert.ok(
      pushedOnFixConflict.some(e => (e.payload as CrReviewLaunchResult)?.revision === afterTriage.revision),
      'Worker must proactively push latest read-only run on RUN_REVISION_CONFLICT from cr.continueFixAndReReview'
    )

    const postsBeforeNextConflict = w.posts.length
    await assert.rejects(
      () => w.request('cr.continueNextRound', {
        clientRequestId: runNext.clientRequestId,
        runId: runNext.runId,
        expectedRevision: staleRev
      }),
      /RUN_REVISION_CONFLICT/
    )
    const pushedOnNextConflict = w.posts.slice(postsBeforeNextConflict).filter(e => e.event === 'cr.runChanged')
    assert.ok(
      pushedOnNextConflict.some(e => (e.payload as CrReviewLaunchResult)?.revision === afterTriage.revision),
      'Worker must proactively push latest read-only run on RUN_REVISION_CONFLICT from cr.continueNextRound'
    )

    // Retrying with the refreshed revision succeeds cleanly!
    const contNext = await w.request('cr.continueNextRound', {
      clientRequestId: runNext.clientRequestId,
      runId: runNext.runId,
      expectedRevision: afterTriage.revision
    })
    assert.equal(contNext.round, 3)
    assert.equal(contNext.maxRounds, 3)

    // 3c: Real concurrent conflict B — disk revision mutated during async pre-check window
    // (after preDisk check & reconcileRunStatus, before final mutateRunMeta) MUST fail closed!
    const runAsyncFix = await createSettledLeadRun()
    let injectedFixRace = false
    const raceExecFix = async (bin: string, args: string[]) => {
      if (!injectedFixRace && args[0] === 'agent' && args[1] === 'list') {
        injectedFixRace = true
        mutateRunMeta(runAsyncFix.reportDir, (disk) => {
          disk.focus = 'concurrent-edit-during-async-window'
          return true
        })
      }
      return makeMockExec(wsPath, ws.workspaceId)(bin, args)
    }
    await assert.rejects(
      () => continueFixAndReReview({
        run: runAsyncFix,
        config: cfg,
        catalog,
        expectedRevision: runAsyncFix.revision,
        execute: raceExecFix
      }),
      /RUN_REVISION_CONFLICT/
    )
    assert.equal(injectedFixRace, true)
    assert.equal(
      (JSON.parse(fs.readFileSync(path.join(runAsyncFix.reportDir, 'run-meta.json'), 'utf8')) as CrReviewLaunchResult).round,
      2,
      'Async-window conflict must abort before advancing round'
    )

    const runAsyncNext = await createSettledLeadRun()
    let injectedNextRace = false
    const nextPromise = continueNextRound({
      run: runAsyncNext,
      config: cfg,
      catalog,
      expectedRevision: runAsyncNext.revision,
      execute: makeMockExec(wsPath, ws.workspaceId)
    })
    // continueNextRound runs synchronously through preDisk check & reconcileRunStatus, then yields
    // at `await resolveGitScopeAsync(...)` before the final mutateRunMeta — inject a concurrent mutation here.
    setImmediate(() => {
      injectedNextRace = true
      mutateRunMeta(runAsyncNext.reportDir, (disk) => {
        disk.focus = 'concurrent-edit-during-async-window'
        return true
      })
    })
    await assert.rejects(
      () => nextPromise,
      /RUN_REVISION_CONFLICT/
    )
    assert.equal(injectedNextRace, true)
    assert.equal(
      (JSON.parse(fs.readFileSync(path.join(runAsyncNext.reportDir, 'run-meta.json'), 'utf8')) as CrReviewLaunchResult).round,
      2,
      'Async-window conflict on continueNextRound must abort before advancing round'
    )

    // Verify ledger remains intact on disk
    assert.ok(readFindingsLedger(runAsyncNext.reportDir))
    } finally {
      await w.deactivate()
    }
  })
})
