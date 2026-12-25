import * as fs from 'node:fs'
import * as path from 'node:path'
import * as os from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { createDefaultConfig, DEFAULT_AGENT_ORDER, formatStatusSummary, readConfigFile, writeConfig } from './config'
import { detectActiveChatSessionIdForWorkspace, detectActiveWorkspaceTabForWorkspace, detectOrcaUiLocale, discoverCatalog, normalizeUiLocale, SUPPORTED_UI_LOCALES } from './catalog'
import { buildCoordinatorSpecMarkdown, buildReviewSpecMarkdown, buildRunSummaryMarkdown, clearWorkspaceRun, evaluateConvergenceHalt, evaluateGate, finalizeRunLifecycle, getRunStatus, hasActiveReviewForAgent, isRunActive, latestWorkspaceRun, mutateRunMeta, needsMoreCycles, needsPostReviewFinalization, parseFixSummaryMarkdown, parseLaunchReceipt, parseReviewReportSummary, previewWorkspaceScope, previewWorkspaceScopeAsync, probeRunLiveStates, readRunReportDocument, reapplyFixerPatch, reconcileExternalRunState, reconcileRunStatus, resolveEffectiveFixPlan, resolveFixPlan, resolveGitScope, resolveGitScopeAsync, resolveNextRound, revertFixerPatch, roundGate, runMultiAgentReview, RunRevisionConflictError, saveRun, selectWorkspace, stopActiveReview, validateProjectReviewPath, verifyWorkspace, writeRunSummaryArtifacts } from './review-runner'
import { getActiveProcessLockCount, isProcessAlive, tryAcquireExclusiveLock } from './lock'
import { deduplicateFindings, extractStructuredFindings } from './findings'
import { parseSpecMetadata } from './runner/report-parse'
import { reconcileExternalRoundFixArtifacts } from './runner/reconcile'
import type { CrReviewLaunchResult } from './protocol'
import * as main from './worker'

async function isolated(job: (dir: string) => Promise<void>) {
  const dir = fs.mkdtempSync(path.join(process.cwd(), '.cr-fixture-'))
  const vars = { CR_MODEL_SWITCHER_CONFIG_PATH: path.join(dir, 'config.json'), CR_MODEL_SWITCHER_REPORTS_DIR: path.join(dir, '报告'),
    CR_MODEL_SWITCHER_SKIP_DISCOVERY: '1', CR_MODEL_SWITCHER_ORCA_BIN: path.join(dir, 'orca'), GIT_CEILING_DIRECTORIES: process.cwd(),
    CR_MODEL_SWITCHER_REPORT_STABILITY_MS: '0',
    REVIEWDOCK_DEVIN_SESSIONS_DB: path.join(dir, 'no-devin.db'),
    CODEX_HOME: path.join(dir, 'no-codex'),
    REVIEWDOCK_UI_LOCALE: 'en' }
  const old = new Map(Object.keys(vars).map(k => [k, process.env[k]]))
  Object.assign(process.env, vars)
  try { await job(dir) } finally {
    for (const [k,v] of old) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
    fs.rmSync(dir, { recursive: true, force: true })
  }
}
function workspace(dir: string) {
  return { workspaceId: 'folder:fixture', path: dir, displayName: '项目', project: '中文项目', branch: '', kind: 'folder' as const, hostId: 'local' }
}
const tick = () => new Promise<void>(resolve => setImmediate(resolve))
const reply = (outcome = 'journaled') => JSON.stringify({ ok: true, result: {
  outcome: { kind: 'structured', handle: 'orca_session_id:fixture' }, prompt: { outcome }, operationId: 'operation-1', dispatchId: 'dispatch-1' } })

test('workspace focus resolution, ambiguity, remote hosts, truncation, and path containment', async () => isolated(async dir => {
  const base = { id: 'folder:fixture', name: '同名', kind: 'folder' as const, branch: 'main', path: dir, hostId: 'local' }
  const rows = [{ ...base, id: 'remote', hostId: 'ssh:remote' }, { ...base, id: 'id:git', kind: 'worktree' as const }, base]
  const ctx = { workspaceId: base.id, displayName: '同名', branch: 'main' }
  const select = (id: string, truncated = false) => selectWorkspace({ ...ctx, workspaceId: id }, { workspaces: rows, truncated })
  assert.equal(select(base.id).workspaceId, base.id)
  assert.equal(select('id:git').kind, 'worktree')
  for (const id of ['', 'missing', 'remote']) assert.throws(() => select(id))
  assert.throws(() => select(base.id, true))
  for (const id of ['identity:primary', 'raw-id', 'id:repo::dir']) {
    assert.equal(selectWorkspace({ ...ctx, workspaceId: id }, { workspaces: [{ ...base, id }], truncated: false }).workspaceId, id)
  }
  const meta = path.join(dir, 'ps.json')
  const show = path.join(dir, 'show.json')
  const log = path.join(dir, 'args.jsonl')
  fs.writeFileSync(process.env.CR_MODEL_SWITCHER_ORCA_BIN!, `#!/usr/bin/env python3
import json,sys
args=sys.argv[1:]
with open(${JSON.stringify(log)},'a') as f: print(json.dumps(args),file=f)
if args[:2]==['agent','launch']:
  print(${JSON.stringify(reply())})
else:
  print(open(${JSON.stringify(show)} if args[1]=='show' else ${JSON.stringify(meta)}).read())
`, { mode: 0o700 })
  const row = { worktreeId: base.id, workspaceKind: 'folder-workspace', path: dir, hostId: 'local' }
  const put = (list: object[], truncated = false) => fs.writeFileSync(meta, JSON.stringify({ ok: true, result: { worktrees: list, truncated } }))
  fs.writeFileSync(show, JSON.stringify({ ok: true, result: { worktree: base } }))
  put([{ ...row, worktreeId: 'git-1', workspaceKind: 'git' }, row])
  const w = await verifyWorkspace(select(base.id))
  assert.equal(w.kind, 'folder')
  const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  assert.ok(calls.some(a => a.includes(base.id)))
  for (const a of calls) assert.equal(a[a.indexOf('--environment') + 1], 'local')
  for (const items of [[], [{ ...row, hostId: 'ssh:remote' }], [{ ...row, botHome: true }], [{ ...row, path: os.tmpdir() }]]) {
    put(items)
    await assert.rejects(verifyWorkspace(w))
  }
  put([row], true)
  await assert.rejects(verifyWorkspace(w))
  assert.equal(fs.existsSync(process.env.CR_MODEL_SWITCHER_REPORTS_DIR!), false)
  const alias = path.join(dir, 'alias')
  fs.symlinkSync('/var/tmp', alias)
  for (const p of ['/', '~', '.', os.homedir(), '/var/tmp', '/var/folders', alias, meta, path.join(dir, 'missing')]) assert.equal(validateProjectReviewPath(p).ok, false)
  const sameVolume = path.join(dir, 'Blocked')
  fs.mkdirSync(sameVolume)
  assert.equal(validateProjectReviewPath(path.join(dir, 'blocked'), [sameVolume]).ok, false)
  assert.equal(validateProjectReviewPath(dir).ok, true)
  put([row])
  const host = mockHost()
  host.respond('workspace.readContext', { ...ctx, terminals: [{ id: 'unrelated' }] })
  host.respond('workspace.list', { workspaces: rows, truncated: false })
  const worker = await mountWorker(main, { host })
  const before = await worker.request('cr.getState')
  const confirmed = await worker.request('cr.setReviewPolicy', { maxRounds: 1, allowPassAtMaxRoundsWithoutMediumOrHigh: false })
  const request = { clientRequestId: randomUUID(), expectedRevision: before.revision }
  await assert.rejects(worker.request('cr.runReview', request))
  const preview = await worker.request('cr.getScopePreview')
  await assert.rejects(worker.request('cr.runReview', { ...request, expectedRevision: confirmed.revision, expectedScopeToken: 'stale' }), /REVIEW_SCOPE_CHANGED/)
  const res = await worker.request('cr.runReview', { ...request, expectedRevision: confirmed.revision, expectedScopeToken: preview.scopeToken })
  assert.equal(res.allowPassAtMaxRoundsWithoutMediumOrHigh, false)
  await new Promise(resolve => setTimeout(resolve, 150))
  const settled = (await worker.request('cr.getRunStatus', request))!
  assert.equal(settled.launched[0].status, 'accepted')
  assert.equal(settled.launched[0].stage, 'promptDelivered')
  const secondKey = randomUUID()
  const reused = await worker.request('cr.runReview', { clientRequestId: secondKey, expectedRevision: confirmed.revision })
  assert.equal(reused.runId, res.runId)
  assert.equal((await worker.request('cr.getRunStatus', { clientRequestId: secondKey }))!.runId, res.runId)
  assert.equal((await worker.request('cr.getLatestRun'))!.runId, res.runId)
  const cmdOut = String(await worker.command('reviewdock.runReview'))
  assert.match(cmdOut, new RegExp(res.runId))
  assert.match(cmdOut, /^Started /)
  assert.equal(cmdOut.includes('Copy /cr'), false)
  assert.match(String(await worker.command('reviewdock.refreshCatalog')), /Refreshed model catalogs/)
  process.env.REVIEWDOCK_UI_LOCALE = 'zh'
  assert.match(String(await worker.command('reviewdock.refreshCatalog')), /已刷新模型目录/)
  await worker.deactivate()
}))

test('all 8 agents frozen requests, official CLI arg arrays, receipts, and parallel dispatch', async () => isolated(async dir => {
  const config = createDefaultConfig()
  config.reviewers = [...DEFAULT_AGENT_ORDER]
  config.agents.codex = { model: 'gpt-6.2-astra', effort: 'high', serviceTier: 'priority', fast: true }
  config.agents.claude = { model: 'claude-opus-5-5', effort: 'high', fast: true }
  config.agents.devin = { vendor: 'Claude', family: 'Claude Fable 5.2', model: 'swe-high-lightning', fast: false }
  config.agents.cursor = { model: 'cursor-fast', effort: 'high' }
  config.agents['mimo-code'] = { model: 'mimo-ultraspeed', fast: true }
  config.agents.pi = { model: 'provider/m', effort: 'high' }
  config.agents.antigravity = { model: 'no-effort', effort: 'high' }
  const catalog = discoverCatalog(true)
  catalog.agents.antigravity = [{ id: 'no-effort', label: 'No effort', efforts: [] }]
  const calls: { bin: string; args: string[]; cwd: string }[] = []
  let release!: () => void
  const gate = new Promise<void>(ok => { release = ok })
  const run = runMultiAgentReview({ config, catalog, workspace: workspace(dir), clientRequestId: randomUUID(), dispatchMode: 'direct',
    execute: async (bin,args,cwd) => { calls.push({ bin,args,cwd }); await gate; return { stdout: reply(), stderr: '' } } })
  assert.deepEqual(run.launched.map(x => x.status), Array(8).fill('pending'))
  await tick()
  assert.equal(calls.length, 8)
  const argsByAgent: Record<string, string[]> = {
    codex: ['--model', 'gpt-6.2-astra', '--effort', 'high'],
    devin: [],
    claude: ['--model', 'claude-opus-5-5', '--effort', 'high'], antigravity: ['--model', 'no-effort'],
    pi: ['--model', 'provider/m', '--effort', 'high'], cursor: ['--model', 'cursor-fast'], 'mimo-code': [], opencode: [] }
  for (const { args,cwd } of calls) {
    assert.equal(cwd, fs.realpathSync(dir))
    const agent = args[args.indexOf('--agent') + 1]
    assert.deepEqual(args, ['agent', 'launch', '--environment', 'local', '--worktree', 'folder:fixture', '--agent', agent, ...argsByAgent[agent], '--prompt', '[CR] 中文项目 — Read and execute the read-only review spec file at ' + path.join(run.reportDir, 'spec-' + agent + '.md'), '--json'])
  }
  release(); await tick()
  const done = reconcileRunStatus(run.clientRequestId)!
  for (const item of done.launched) {
    assert.deepEqual(item.requested, config.agents[item.agent])
    assert.equal(item.effective.fast, undefined)
    if (item.agent === 'codex') {
      assert.equal(item.effective.serviceTier, 'priority')
      assert.equal(item.effective.speed, 'fast')
    } else {
      assert.equal(item.effective.serviceTier, undefined)
    }
    assert.equal(item.status, 'accepted')
    assert.equal(item.stage, 'promptDelivered')
    assert.equal(item.launchRef, 'orca_session_id:fixture')
    assert.equal(item.operationId, 'operation-1')
    if (item.agent === 'devin') {
      assert.equal(item.effective.model, 'swe-high-lightning')
      assert.equal(item.effective.speed, 'ultrafast')
      continue
    }
    const params = argsByAgent[item.agent]
    assert.equal(item.effective.model, params.includes('--model') ? params[1] : undefined)
    assert.equal(item.effective.effort, params.includes('--effort') ? params[3] : undefined)
  }
  assert.deepEqual(done.failed, []); assert.equal(done.actual.length, 8); assert.equal(done.reportsComplete, false)
  assert.equal(parseLaunchReceipt(reply('handed-to-terminal')).status, 'accepted')
  assert.equal(parseLaunchReceipt(reply('not-delivered')).status, 'unknown')
  assert.equal(parseLaunchReceipt('invalid').status, 'unknown')
  const terminal = parseLaunchReceipt('{"ok":true,"result":{"terminal":{"handle":"term_1"}}}', 'terminal')
  assert.equal(terminal.stage, 'terminalCreated'); assert.equal(terminal.launchRef, 'term_1'); assert.equal(terminal.status, 'unknown')
}))

test('same-second collisions, idempotency, cancellation, partial failures, timeouts, and report write protection', async () => isolated(async dir => {
  const config = createDefaultConfig(), catalog = discoverCatalog(true)
  config.reviewers = ['devin', 'claude']
  let submissions = 0
  const options = { config, catalog, workspace: workspace(dir), clientRequestId: randomUUID(), now: new Date(0), dispatchMode: 'direct' as const,
    execute: async (_bin: string, args: string[]) => { submissions++
      const agentIdx = args.indexOf('--agent')
      const targetAgent = agentIdx >= 0 ? args[agentIdx + 1] : ''
      if (targetAgent === 'devin') throw Object.assign(Error('permission denied'), { code: 1, stderr: '{"ok":false,"error":{"code":"permission_denied","message":"Devin session unavailable"}}' })
      throw Object.assign(Error('timeout'), { killed: true, stdout: '{"ok":false,"error":{"details":{"operationId":"orig","recoveryCommand":"query orig"}}}' })
    } }
  const one = runMultiAgentReview({ ...options, uuid: () => 'collision' })
  assert.equal(runMultiAgentReview(options).runId, one.runId)
  const cancelled = new AbortController()
  let count = 0
  const two = runMultiAgentReview({ ...options, clientRequestId: randomUUID(), uuid: () => ++count === 1 ? 'collision' : 'unique', signal: cancelled.signal })
  cancelled.abort()
  assert.notEqual(one.reportDir, two.reportDir)
  await tick()
  assert.equal(submissions, 2)
  assert.equal(runMultiAgentReview(options).runId, one.runId)
  const prior = reconcileRunStatus(one.clientRequestId)!
  assert.equal(prior.launched[0].status, 'failed')
  assert.match(prior.launched[0].error!, /permission_denied/)
  assert.equal(prior.launched[1].status, 'unknown'); assert.equal(prior.launched[1].operationId, 'orig')
  assert.equal(prior.launched[1].recovery, 'query orig')
  assert.deepEqual(reconcileRunStatus(two.clientRequestId)!.launched.map(x => x.status), ['cancelled','cancelled'])
  for (const project of ['.', '..', '../x', 'a/b', 'a\\b']) assert.throws(() => runMultiAgentReview({ ...options, clientRequestId: randomUUID(), workspace: { ...options.workspace, project } }))
  const afterSubmit = new AbortController()
  let finish!: () => void
  const wait = new Promise<void>(ok => { finish = ok })
  const third = runMultiAgentReview({ ...options, clientRequestId: randomUUID(), signal: afterSubmit.signal,
    execute: async () => { await wait; return { stdout: reply('not-delivered'), stderr: '' } } })
  await tick(); afterSubmit.abort()
  const existingReportBody = '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nexisting report'
  fs.writeFileSync(third.launched[0].reportPath, existingReportBody)
  finish(); await tick()
  const thirdStatus = reconcileRunStatus(third.clientRequestId)!
  assert.equal(thirdStatus.launched[0].stage, 'reportReady')
  assert.equal(fs.readFileSync(third.launched[0].reportPath, 'utf8'), existingReportBody)
  const stale = JSON.parse(fs.readFileSync(path.join(two.reportDir, 'run-meta.json'),'utf8'))
  Object.assign(stale, { ownerPid: 2147483646, dispatchSettled: false })
  Object.assign(stale.launched[0], { status: 'pending', stage: 'queued' })
  Object.assign(stale.launched[1], { status: 'unknown', stage: 'submitting' })
  fs.writeFileSync(path.join(two.reportDir, 'run-meta.json'),JSON.stringify(stale))
  const restarted = reconcileRunStatus(two.clientRequestId)!
  assert.deepEqual(restarted.launched.map(x => x.status), ['cancelled','unknown'])
  assert.equal(submissions,2)
  assert.equal(thirdStatus.launched[1].status, 'unknown'); assert.equal(thirdStatus.launched[1].launchRef, 'orca_session_id:fixture')
  fs.writeFileSync(third.launched[1].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nfull report')
  assert.equal(reconcileRunStatus(third.clientRequestId)!.launched[1].stage, 'reportReady')
  const other = path.join(dir,'另一个项目')
  fs.mkdirSync(other)
  const isolatedRun = runMultiAgentReview({ ...options, workspace: workspace(other), clientRequestId: randomUUID(), signal: cancelled.signal })
  await tick()
  assert.notEqual(path.dirname(one.reportDir),path.dirname(isolatedRun.reportDir))
  const bucket = path.dirname(two.reportDir)
  fs.renameSync(bucket, bucket + '-old')
  fs.symlinkSync(bucket + '-old', bucket)
  assert.throws(() => runMultiAgentReview({ ...options, clientRequestId: randomUUID() }))
}))

test('corrupted config fail-closed, permissions, lock contention, and custom preset round-trip', async () => isolated(async dir => {
  const file = process.env.CR_MODEL_SWITCHER_CONFIG_PATH!
  const config = createDefaultConfig()
  assert.equal(config.presets.fast.label, 'Fast')
  assert.equal(config.presets.balanced.label, 'Balanced')
  assert.equal(config.presets.deep.label, 'Deep')
  config.presets['另一套预设'] = structuredClone(config.presets.fast)
  config.presets['另一套预设'].agents.pi = { model: 'special/pi' }
  config.presets.deep.label = '自定义深度'
  config.presets.deep.agents.codex = { model: '未收录模型' }
  config.reviewPolicy = { maxRounds: 1, allowPassAtMaxRoundsWithoutMediumOrHigh: false }
  fs.writeFileSync(file, JSON.stringify(config))
  const worker = await mountWorker(main, { host: mockHost() })
  await worker.request('cr.setReviewPolicy', { maxRounds: 5 })
  const applied = (await worker.request('cr.applyPreset', { preset: 'deep' })).snapshot
  assert.equal(applied.config.agents.codex.model, '未收录模型'); assert.equal(applied.config.agents.codex.effort, undefined)
  assert.equal(applied.config.reviewPolicy.allowPassAtMaxRoundsWithoutMediumOrHigh, false)
  assert.equal(readConfigFile().config.presets.deep.label, '自定义深度')
  assert.equal((await worker.request('cr.applyPreset', { preset: '另一套预设' })).snapshot.config.agents.pi.model, 'special/pi')
  const before = readConfigFile()
  fs.writeFileSync(file + '.lock', '')
  await assert.rejects(worker.request('cr.setReviewPolicy', { maxRounds: 9 }))
  fs.unlinkSync(file + '.lock'); assert.equal(readConfigFile().etag, before.etag)
  if (process.getuid?.() !== 0) {
    fs.chmodSync(file,0)
    try { assert.throws(() => readConfigFile()) } finally { fs.chmodSync(file,0o600) }
  }
  fs.appendFileSync(file, ' ')
  assert.throws(() => writeConfig(config, before.etag))
  await assert.rejects(worker.request('cr.setReviewPolicy', { maxRounds: 7 }))
  fs.writeFileSync(file, JSON.stringify({ reviewers: ['missing-agent'] }))
  assert.throws(() => readConfigFile())
  fs.writeFileSync(file, '{invalid')
  await assert.rejects(worker.request('cr.getState'))
  await assert.rejects(worker.request('cr.setReviewPolicy', { maxRounds: 7 }))
  assert.equal(fs.readFileSync(file, 'utf8'), '{invalid')
  await worker.deactivate()
  const broken = await mountWorker(main, { host: mockHost() })
  await assert.rejects(broken.request('cr.getState'))
  await broken.deactivate()
  fs.unlinkSync(file)
  fs.symlinkSync(path.join(dir, 'missing'), file)
  assert.throws(() => readConfigFile())
  fs.unlinkSync(file); fs.mkdirSync(file)
  assert.throws(() => readConfigFile())
}))

test('applyPreset per-agent results: skips model missing from non-builtin catalog, applies special values', async () => isolated(async dir => {
  const prevCacheHome = process.env.CR_MODEL_SWITCHER_CACHE_HOME
  const prevSkip = process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY
  process.env.CR_MODEL_SWITCHER_CACHE_HOME = dir
  delete process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY
  try {
    fs.mkdirSync(path.join(dir, 'orca'))
    execFileSync('sqlite3', [path.join(dir, 'orca', 'agent-model-catalog.db'),
      `CREATE TABLE rows(seq INTEGER,value TEXT); INSERT INTO rows VALUES(1,'{"agent":"mimo-code","discovered":{"models":[{"id":"xiaomi/local-only","efforts":[]}]}}');`])
    const worker = await mountWorker(main, { host: mockHost() })
    const applied = await worker.request('cr.applyPreset', { preset: 'fast' })
    assert.equal(applied.result.preset, 'fast')
    assert.equal(applied.result.skipped, 1)
    assert.equal(applied.result.changed, 4)
    assert.equal(applied.result.unchanged, 3)
    assert.equal(applied.result.agents.length, 8)
    const byAgent = Object.fromEntries(applied.result.agents.map((a: { agent: string }) => [a.agent, a]))
    assert.equal(byAgent['mimo-code'].status, 'skipped')
    assert.equal(byAgent.codex.status, 'changed'); assert.equal(byAgent.codex.from, 'gpt-6.3-astra'); assert.equal(byAgent.codex.to, 'gpt-6.2-sol')
    assert.equal(byAgent.pi.status, 'unchanged')
    // Skipped agent keeps its current live-resolved selection; builtin-sourced agents still apply.
    assert.equal(applied.snapshot.config.agents['mimo-code'].model, 'xiaomi/local-only')
    assert.equal(applied.snapshot.config.agents.codex.model, 'gpt-6.2-sol')
    assert.equal(applied.snapshot.config.activePreset, 'fast')
    await worker.deactivate()

    // Fully builtin catalog: nothing skipped.
    process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY = '1'
    const worker2 = await mountWorker(main, { host: mockHost() })
    const applied2 = await worker2.request('cr.applyPreset', { preset: 'deep' })
    assert.equal(applied2.result.skipped, 0)
    assert.equal(applied2.result.changed + applied2.result.unchanged, 8)
    assert.equal(applied2.snapshot.config.agents['mimo-code'].model, 'xiaomi/mimo-v2.6-pro')
    await worker2.deactivate()
  } finally {
    if (prevCacheHome === undefined) delete process.env.CR_MODEL_SWITCHER_CACHE_HOME
    else process.env.CR_MODEL_SWITCHER_CACHE_HOME = prevCacheHome
    if (prevSkip === undefined) delete process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY
    else process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY = prevSkip
  }
}))

test('Git multi-commit, working tree, non-Git scope, locale-aware report language, and round gate', async () => isolated(async dir => {
  const project = path.join(dir, '项目'); fs.mkdirSync(project)
  const git = (...args: string[]) => execFileSync('git', ['-C', project, ...args], { encoding: 'utf8' }).trim()
  const config = createDefaultConfig()
  config.reviewPolicy = { maxRounds: 1, allowPassAtMaxRoundsWithoutMediumOrHigh: false }
  const options = { config, catalog: discoverCatalog(true), workspace: workspace(project), focus: 'focus does not replace baseline', execute: async () => ({ stdout: reply(), stderr: '' }) }
  const spec = (run: CrReviewLaunchResult) => fs.readFileSync(path.join(run.reportDir, 'spec-codex.md'), 'utf8')
  const launch = (uiLocale?: 'en' | 'zh' | 'ja') => runMultiAgentReview({ ...options, uiLocale, clientRequestId: randomUUID() })
  const nonGitSpec = spec(launch())
  assert.match(nonGitSpec, /Active Conversation Proposal & Design Context|active conversation|non-git/i)
  assert.match(nonGitSpec, /Write the report in English/)
  assert.match(spec(launch('zh')), /Write the report in Simplified Chinese \(简体中文\)/)
  assert.match(spec(launch('ja')), /Write the report in Japanese \(日本語\)/)
  git('init', '-b', 'main')
  const commit = (msg: string) => { git('-c','user.name=Test','-c','user.email=test@example.invalid','-c','commit.gpgsign=false','commit','--allow-empty','-m',msg) }
  commit('base'); const base = git('rev-parse','HEAD'); git('switch','-qc','feature'); commit('one'); commit('two')
  const head = git('rev-parse','HEAD')
  assert.ok(spec(launch()).includes(base + '..' + head))
  fs.writeFileSync(path.join(project,'dirty.txt'), 'change')
  const md = spec(launch())
  for (const s of ['?? dirty.txt','## Baseline Review Scope','## Additional Focus Notes','focus does not replace baseline','explicitly confirmed by the user']) assert.ok(md.includes(s))
  await tick()
  for (const allow of [false,true]) for (const round of [1,2,3]) for (const maxRounds of [1,2]) {
    const p = { maxRounds, allowPassAtMaxRoundsWithoutMediumOrHigh: allow }
    // O6 (D1 default): Low/Info findings are advisory-only — never BLOCKED; when allow=false, Low requires sign-off on every round.
    assert.equal(roundGate(p, round, 0, 1, true), !allow ? 'needsSignOff' : 'passWithNotes')
    assert.equal(roundGate(p, round, 1, 0, true, true), 'blocked')
    assert.equal(roundGate(p, round, 0, 0, false), 'blocked')
    assert.equal(roundGate(p, round, 0, 0, true), 'pass')
  }
}))

test('catalog fault tolerance, source tags, and read budget ceiling', async () => isolated(async dir => {
  delete process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY
  const orca = path.join(dir, 'orca'); const devin = path.join(dir, 'Devin/User/acp-messages')
  fs.mkdirSync(orca); fs.mkdirSync(devin, { recursive: true })
  const sql = (db: string, query: string) => execFileSync('sqlite3', [db,query])
  sql(path.join(orca,'agent-model-catalog.db'), `CREATE TABLE rows(seq INTEGER,value TEXT); INSERT INTO rows VALUES(1,'invalid'),(2,'{"agent":"pi","discovered":{"models":[{"id":"provider/custom","efforts":[]}]}}');`)
  const good = path.join(devin,'good.db'), bad = path.join(devin,'bad.db')
  sql(good,`CREATE TABLE meta(key TEXT,value TEXT); INSERT INTO meta VALUES('info','{"configOptions":[{"id":"model","options":[{"name":"GPT Custom","options":[{"value":"custom"}]}]}]}');`)
  sql(bad,"CREATE TABLE meta(key TEXT,value TEXT); INSERT INTO meta VALUES('info','invalid');")
  fs.utimesSync(bad, new Date(), new Date(Date.now()+1000))
  const cat = discoverCatalog(false,dir)
  assert.equal(cat.sources.pi, 'orca-cache'); assert.equal(cat.sources.codex, 'builtin')
  assert.deepEqual(cat.agents.pi[0].efforts, []); assert.equal(cat.devinSource, 'devin-cache')
  assert.equal(discoverCatalog(false,dir,0).sources.pi, 'builtin')
}))

test('11 Orca UI locales alignment, profile-state.db detection, and legacy vendor normalization', async () => isolated(async dir => {
  assert.deepEqual([...SUPPORTED_UI_LOCALES], ['en', 'zh', 'zh-Hant', 'ko', 'ja', 'es', 'fr', 'pt', 'ru', 'tr', 'de'])
  assert.equal(normalizeUiLocale('zh-TW'), 'zh-Hant')
  assert.equal(normalizeUiLocale('zh-HK'), 'zh-Hant')
  assert.equal(normalizeUiLocale('zh-CN'), 'zh')
  assert.equal(normalizeUiLocale('zh_SG.UTF-8'), 'zh')
  assert.equal(normalizeUiLocale('plugin:community.pack/ja'), 'ja')
  assert.equal(normalizeUiLocale('de-DE'), 'de')
  assert.equal(normalizeUiLocale('system', 'ko-KR'), 'ko')
  assert.equal(normalizeUiLocale('unknown-xx', 'C'), 'en')

  const prevOverride = process.env.REVIEWDOCK_UI_LOCALE
  delete process.env.REVIEWDOCK_UI_LOCALE
  try {
    const profileDir = path.join(dir, 'orca', 'profiles', 'local-default')
    fs.mkdirSync(profileDir, { recursive: true })
    const dbPath = path.join(profileDir, 'profile-state.db')
    const sql = (query: string) => execFileSync('sqlite3', [dbPath, query])
    sql(`CREATE TABLE profile_state_documents(domain TEXT PRIMARY KEY, payload TEXT); INSERT INTO profile_state_documents VALUES('settings','{"uiLanguage":"zh"}');`)
    assert.equal(detectOrcaUiLocale(dir), 'zh')
    sql(`UPDATE profile_state_documents SET payload = '{"uiLanguage":"zh-TW"}' WHERE domain = 'settings';`)
    assert.equal(detectOrcaUiLocale(dir), 'zh-Hant')
    sql(`UPDATE profile_state_documents SET payload = '{"uiLanguage":"ja"}' WHERE domain = 'settings';`)
    assert.equal(detectOrcaUiLocale(dir), 'ja')

    // Optional #3: json_extract(payload, '$.uiLanguage') extracts only uiLanguage even when settings contains >9 MiB of unrelated fields (exceeding querySqliteJson 8 MiB maxBuffer)
    sql(`UPDATE profile_state_documents SET payload = json_object('uiLanguage', 'fr', 'hugeUnrelated', replace(hex(zeroblob(9000000)), '00', 'A')) WHERE domain = 'settings';`)
    assert.equal(detectOrcaUiLocale(dir, 1500), 'fr', 'detectOrcaUiLocale must read $.uiLanguage via json_extract without loading full settings payload')

    // Optional #3: Missing uiLanguage (SQL NULL), explicit null, and non-string values fall back cleanly to next profile or system locale
    sql(`UPDATE profile_state_documents SET payload = '{"theme":"dark","unrelated":"keep-private"}' WHERE domain = 'settings';`)
    assert.equal(detectOrcaUiLocale(dir), normalizeUiLocale('system'))
    sql(`UPDATE profile_state_documents SET payload = '{"uiLanguage":null}' WHERE domain = 'settings';`)
    assert.equal(detectOrcaUiLocale(dir), normalizeUiLocale('system'))
    sql(`UPDATE profile_state_documents SET payload = '{"uiLanguage":123}' WHERE domain = 'settings';`)
    assert.equal(detectOrcaUiLocale(dir), normalizeUiLocale('system'))

    // Secondary profile fallback when local-default has NULL uiLanguage
    const secondProfileDir = path.join(dir, 'orca', 'profiles', 'secondary-profile')
    fs.mkdirSync(secondProfileDir, { recursive: true })
    execFileSync('sqlite3', [
      path.join(secondProfileDir, 'profile-state.db'),
      `CREATE TABLE profile_state_documents(domain TEXT PRIMARY KEY, payload TEXT); INSERT INTO profile_state_documents VALUES('settings','{"uiLanguage":"de"}');`
    ])
    assert.equal(detectOrcaUiLocale(dir), 'de')
  } finally {
    if (prevOverride === undefined) delete process.env.REVIEWDOCK_UI_LOCALE
    else process.env.REVIEWDOCK_UI_LOCALE = prevOverride
  }

  // Legacy '其他' Devin vendor on disk normalizes cleanly to 'Other' and renders per locale
  const cfg = createDefaultConfig()
  cfg.agents.devin.vendor = '其他'
  fs.writeFileSync(process.env.CR_MODEL_SWITCHER_CONFIG_PATH!, JSON.stringify(cfg, null, 2))
  const loaded = readConfigFile().config
  assert.equal(loaded.agents.devin.vendor, 'Other')
  assert.ok(formatStatusSummary(loaded, 'en').tooltip.includes('Devin: Other /'))
  assert.ok(formatStatusSummary(loaded, 'zh').tooltip.includes('Devin: 其他 /'))
  assert.ok(formatStatusSummary(loaded, 'ja').tooltip.includes('Devin: その他 /'))

  // Explicit empty reviewers ([]) persists across reload & renders localized empty status bar, while legacy missing key still defaults to [defaultAgent]
  const emptyCfg = { ...cfg, reviewers: [] }
  fs.writeFileSync(process.env.CR_MODEL_SWITCHER_CONFIG_PATH!, JSON.stringify(emptyCfg, null, 2))
  const loadedEmpty = readConfigFile().config
  assert.deepEqual(loadedEmpty.reviewers, [])
  assert.equal(formatStatusSummary(loadedEmpty, 'en').text, 'ReviewDock · None')
  assert.ok(formatStatusSummary(loadedEmpty, 'en').tooltip.includes('No reviewers selected'))
  assert.equal(formatStatusSummary(loadedEmpty, 'zh').text, 'ReviewDock · 未选')
  assert.ok(formatStatusSummary(loadedEmpty, 'zh').tooltip.includes('当前未选中任何评审代理'))
  assert.ok(formatStatusSummary(loadedEmpty, 'zh').tooltip.includes('最大评审轮数'))
  assert.ok(formatStatusSummary(loadedEmpty, 'zh-Hant').tooltip.includes('最大評審輪數'))
  assert.equal(formatStatusSummary(loadedEmpty, 'ja').text, 'ReviewDock · 未選択')
  assert.ok(formatStatusSummary(loadedEmpty, 'ja').tooltip.includes('レビュー担当が選択されていません'))
  const legacyCfg: Record<string, unknown> = { ...cfg }
  delete legacyCfg.reviewers
  fs.writeFileSync(process.env.CR_MODEL_SWITCHER_CONFIG_PATH!, JSON.stringify(legacyCfg, null, 2))
  assert.deepEqual(readConfigFile().config.reviewers, ['codex'])
}))

test('bundled English /cr skill gate parity and verifiable Git merge/squash/rebase evidence', async () => isolated(async dir => {
  const bundledSkill = fs.readFileSync(path.resolve(process.cwd(), 'skills', 'cr', 'SKILL.md'), 'utf8')
  assert.equal(/[\u4e00-\u9fff]/.test(bundledSkill), false, 'bundled SKILL.md should stay pure English as default baseline')
  assert.match(bundledSkill, /reviewPolicy\.reviewScope[\s\S]*full-repo/)
  assert.match(bundledSkill, /Default baseline.*English/i)
  assert.match(bundledSkill, /Follow the active Orca client language/i)
  assert.match(bundledSkill, /first pass counts as round 1/i)
  assert.match(bundledSkill, /Missing reports keep the run incomplete/i)
  assert.match(bundledSkill, /unresolved Medium \/ High finding always blocks/i)
  assert.match(bundledSkill, /round-independent Low sign-off/i)
  assert.match(bundledSkill, /allowPassAtMaxRoundsWithoutMediumOrHigh[\s\S]*`true`[\s\S]*Low \/ Info[\s\S]*`false`[\s\S]*explicitly confirmed by the user/i)
  assert.match(bundledSkill, /`expected`[\s\S]*`actual`[\s\S]*`failed`[\s\S]*preserve completed reports[\s\S]*explicit user authorization/i)
  // Phase 1 (O1-O9 + O12-R9) SKILL contract checks
  assert.match(bundledSkill, /\bunparsedReport\b/)
  assert.match(bundledSkill, /\breviewdock-coverage\b[\s\S]*\bincompleteCoverage\b/)
  assert.match(bundledSkill, /reviewdock-run-summary[\s\S]*reconciledCoordinatorUpdatedAt/)
  assert.match(bundledSkill, /\bauthorRejectedFindings\b[\s\S]*\buserSignedOff\b/)
  assert.match(bundledSkill, /not strictly decreasing[\s\S]*oscillation[\s\S]*non-converging/i)
  assert.equal(/or recurs on previously patched files/i.test(bundledSkill), false, 'SKILL.md must match convergence.ts (file overlap classifies oscillation, does not independently halt)')
  assert.match(bundledSkill, /sibling reviewers' `\*?-review\.md`/i)
  assert.match(bundledSkill, /not independently re-verified/i)
  // Wave 2 / v1.3.0 SKILL contract checks: canonical verdicts (no stale NEEDS_FIX), workspaceProfiles, split fix policy, role-named patches, --keep-open
  assert.equal(/\bNEEDS_FIX\b/.test(bundledSkill), false, 'bundled SKILL.md must not contain stale NEEDS_FIX verdict')
  assert.match(bundledSkill, /\bworkspaceProfiles\b/)
  assert.match(bundledSkill, /\bautoFixAndReReview\b[\s\S]*\bfixWithReviewer\b/)
  assert.match(bundledSkill, /\bfixPlan\b/)
  assert.match(bundledSkill, /fix-origin\.patch[\s\S]*fix-reviewer-/)
  assert.match(bundledSkill, /--keep-open/)
  assert.match(bundledSkill, /\bNEEDS_SIGN_OFF\b[\s\S]*\bSTOPPED\b/)
  assert.match(bundledSkill, /codex archive/i)
  assert.match(bundledSkill, /rm --force/)
  assert.match(bundledSkill, /Explicit-trigger only[\s\S]*Never[\s\S]*self-initiate an independent CR/i)
  const git = (...args: string[]) => execFileSync('git',['-C',dir,'-c','user.name=Test','-c','user.email=test@example.invalid','-c','commit.gpgsign=false',...args],
    { encoding:'utf8',stdio:['ignore','pipe','pipe'],env:{...process.env,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:os.devNull,GIT_EDITOR:'true',GIT_SEQUENCE_EDITOR:'true'} }).trim()
  const write = (p:string,value:string) => fs.writeFileSync(path.join(dir,p),value+'\n')
  git('init','-b','main');write('内容','基线');git('add','.');git('commit','-m','base')
  const base=git('rev-parse','HEAD')
  git('switch','-c','feature');write('内容','功能一');git('commit','-am','first');write('第二项','功能二');git('add','.');git('commit','-m','second')
  const source=git('rev-parse','HEAD'), reviewedTree=git('rev-parse','HEAD^{tree}')
  const patch=(a:string,b:string)=>git('diff','--full-index','--binary',a,b)
  const reviewed=patch(base,source)
  git('switch','main');git('merge','--squash','feature');git('commit','-m','squash merge')
  const target=git('rev-parse','HEAD')
  assert.throws(()=>git('merge-base','--is-ancestor',source,target))
  assert.equal(git('rev-parse','HEAD^{tree}'),reviewedTree)
  assert.equal(patch(base,target),reviewed)
  git('switch','-c','rebased',base);write('旁支','上游');git('add','.');git('commit','-m','upstream')
  const updated=git('rev-parse','HEAD')
  for (const commit of git('rev-list','--reverse',base+'..'+source).split('\n')) git('cherry-pick',commit)
  assert.throws(()=>git('merge-base','--is-ancestor',source,'HEAD'))
  assert.equal(patch(updated,'HEAD'),reviewed)
  git('switch','feature');write('遗留','新增');git('add','.');git('commit','-m','post-merge')
  assert.notEqual(git('rev-parse','HEAD'),source)
  git('switch','-c','conflict-base',base);write('内容','主线新内容');git('commit','-am','mainline update')
  const conflictBase=git('rev-parse','HEAD')
  git('switch','-c','recheck',source)
  assert.throws(()=>git('rebase',conflictBase))
  write('内容','解决冲突后的新内容');git('add','内容');git('-c','core.editor=true','rebase','--continue')
  assert.notEqual(git('rev-parse','HEAD^{tree}'),reviewedTree)
  assert.notEqual(patch(conflictBase,'HEAD'),reviewed)
  git('switch','conflict-base');git('merge','--ff-only','recheck');git('merge-base','--is-ancestor','recheck','HEAD')
}))

test('explicit reviewers, authorized substitutes, unauthorized replacement rejection, and missing reports', async () => isolated(async dir => {
  const emptyConfig = createDefaultConfig()
  emptyConfig.reviewers = []
  const options = { workspace: workspace(dir), config: createDefaultConfig(), catalog: discoverCatalog(true), dispatchMode: 'direct' as const,
    execute: async (_bin: string, args: string[]) => {
      if (args.includes('codex')) throw Object.assign(Error('unavailable'), { code: 'ENOENT' })
      return { stdout: reply(), stderr: '' }
    } }
  assert.throws(
    () => runMultiAgentReview({ ...options, config: emptyConfig, clientRequestId: randomUUID() }),
    /Select at least 1 reviewer/
  )
  const explicit = runMultiAgentReview({ ...options, config: emptyConfig, clientRequestId: randomUUID(), selection: { reviewers: ['codex','pi'] } })
  await tick()
  const incomplete = reconcileRunStatus(explicit.clientRequestId)!
  assert.equal(incomplete.selectionSource,'explicit')
  assert.deepEqual(incomplete.expected,['codex','pi']);assert.deepEqual(incomplete.actual,['pi']);assert.deepEqual(incomplete.failed,['codex'])
  const existingSubReport = '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nexisting report'
  fs.writeFileSync(incomplete.launched[1].reportPath, existingSubReport)
  assert.equal(reconcileRunStatus(explicit.clientRequestId)!.reportsComplete,false)
  const substitute = { expected: 'codex' as const, actual: 'pi' as const, authorization: 'Explicitly authorized Pi as substitute' }
  const next = runMultiAgentReview({ ...options, clientRequestId: randomUUID(), selection: { authorizedSubstitutes:[substitute] } })
  await tick()
  const r=reconcileRunStatus(next.clientRequestId)!
  assert.equal(r.selectionSource,'authorizedSubstitute');assert.deepEqual(r.expected,['codex']);assert.deepEqual(r.actual,['pi'])
  assert.deepEqual(r.authorizedSubstitutes,[substitute])
  assert.throws(()=>runMultiAgentReview({ ...options,clientRequestId:randomUUID(),selection:{authorizedSubstitutes:[{...substitute,authorization:''}]} }))
  assert.equal(fs.readFileSync(incomplete.launched[1].reportPath,'utf8'), existingSubReport)
  fs.writeFileSync(r.launched[0].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nsubstitute report')
  assert.equal(reconcileRunStatus(next.clientRequestId)!.reportsComplete,true)
  fs.unlinkSync(r.launched[0].reportPath)
  assert.equal(reconcileRunStatus(next.clientRequestId)!.reportsComplete,false)
}))

test('report findings parser, multi-round progression, live agent state hydration, and workspace run clear', async () => isolated(async dir => {
  // 1. Machine-readable comment
  const fromComment = parseReviewReportSummary('<!-- reviewdock-summary {"round":2,"verdict":"BLOCKED","high":1,"medium":3,"low":2,"info":1} -->\n# Report')
  assert.equal(fromComment.parsed, true)
  assert.equal(fromComment.verdict, 'blocked')
  assert.equal(fromComment.round, 2)
  assert.equal(fromComment.high, 1)
  assert.equal(fromComment.medium, 3)
  assert.equal(fromComment.low, 2)
  assert.equal(fromComment.info, 1)
  assert.equal(fromComment.blocking, 4)
  assert.equal(fromComment.total, 7)

  // 2. Real Codex Chinese prose summary
  const fromCodexZh = parseReviewReportSummary('# 独立评审\n\n**结论：阻断（BLOCKED）。** Codex 发现 2 项高危和 4 项中危。\n')
  assert.equal(fromCodexZh.parsed, true)
  assert.equal(fromCodexZh.verdict, 'blocked')
  assert.equal(fromCodexZh.high, 2)
  assert.equal(fromCodexZh.medium, 4)
  assert.equal(fromCodexZh.total, 6)

  // 3. Real Antigravity inline stat summary (combined Low / Info not double counted)
  const fromAg = parseReviewReportSummary('# Antigravity 评审报告\n- **评审结论（Verdict）**：**BLOCK（不通过）**\n- **问题统计**：0 High · **2 Medium（阻塞）** · 3 Low / Info\n')
  assert.equal(fromAg.parsed, true)
  assert.equal(fromAg.verdict, 'blocked')
  assert.equal(fromAg.high, 0)
  assert.equal(fromAg.medium, 2)
  assert.equal(fromAg.low, 3)
  assert.equal(fromAg.info, 0)
  assert.equal(fromAg.total, 5)

  // 4. Markdown summary table
  const fromTable = parseReviewReportSummary('# Review\n**门禁 NEEDS_FIX**\n| 高危 High | 中危 Medium | 低优 Low | 阻断项合计 |\n| ---: | ---: | ---: | ---: |\n| 4 | 12 | 5 | 16 |\n')
  assert.equal(fromTable.parsed, true)
  assert.equal(fromTable.verdict, 'blocked')
  assert.equal(fromTable.high, 4)
  assert.equal(fromTable.medium, 12)
  assert.equal(fromTable.low, 5)
  assert.equal(fromTable.blocking, 16)

  // 5. Headings fallback
  const fromHeadings = parseReviewReportSummary('# Audit\n## High\n### H1 · Crash\n## Medium\n### M1 · Race\n### M2 · Leak\n')
  assert.equal(fromHeadings.parsed, true)
  assert.equal(fromHeadings.high, 1)
  assert.equal(fromHeadings.medium, 2)
  assert.equal(fromHeadings.verdict, 'blocked')

  // 6. Clean pass & unparsed honesty
  const fromPass = parseReviewReportSummary('# Audit\nVerdict: PASS — 0 issues found.\n')
  assert.equal(fromPass.parsed, true)
  assert.equal(fromPass.verdict, 'pass')
  assert.equal(fromPass.total, 0)

  const unparsed = parseReviewReportSummary('Full report without severity markers')
  assert.equal(unparsed.parsed, false)

  // 7. Round progression: Round 1 blocked -> Round 2 -> Round 2 pass -> Round 1 reset; plus clearWorkspaceRun
  const config = createDefaultConfig()
  config.reviewers = ['codex']
  const ws = workspace(dir)
  const catalog = discoverCatalog(true)
  const prompts: string[] = []
  const execOk = async (_bin: string, args: string[]) => {
    prompts.push(args[args.indexOf('--prompt') + 1] || '')
    return { stdout: reply(), stderr: '' }
  }
  const r1 = runMultiAgentReview({ workspace: ws, config, catalog, clientRequestId: randomUUID(), dispatchMode: 'direct', execute: execOk })
  assert.equal(r1.round, 1)
  await tick()
  fs.writeFileSync(r1.launched[0].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":2,"low":0,"info":0} -->\n')
  const r1Done = reconcileRunStatus(r1.clientRequestId)!
  assert.equal(r1Done.launched[0].stage, 'reportReady')
  assert.equal(r1Done.launched[0].findings?.high, 1)
  assert.equal(r1Done.launched[0].findings?.medium, 2)
  assert.equal(r1Done.launched[0].findings?.blocking, 3)

  const r2 = runMultiAgentReview({ workspace: ws, config, catalog, clientRequestId: randomUUID(), dispatchMode: 'direct', execute: execOk })
  assert.equal(r2.round, 2)
  await tick()
  assert.ok(prompts[1].startsWith('[CR R2] '))
  fs.writeFileSync(r2.launched[0].reportPath, '<!-- reviewdock-summary {"round":2,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\n')
  const r2Done = reconcileRunStatus(r2.clientRequestId)!
  assert.equal(r2Done.launched[0].findings?.verdict, 'pass')
  assert.equal(r2Done.launched[0].findings?.total, 0)

  // After clean pass, next review automatically starts back at Round 1
  const r3 = runMultiAgentReview({ workspace: ws, config, catalog, clientRequestId: randomUUID(), dispatchMode: 'direct', execute: execOk })
  assert.equal(r3.round, 1)
  await tick()
  assert.equal(clearWorkspaceRun(ws), true)
  assert.equal(fs.existsSync(r3.reportDir), true)

  // 8. Live state hydration via `orca agent show` without extra host capabilities or refusals
  fs.writeFileSync(process.env.CR_MODEL_SWITCHER_ORCA_BIN!, `#!/usr/bin/env python3
import json,sys
args=sys.argv[1:]
if args[:2]==['agent','show']:
  print(json.dumps({'ok':True,'result':{'places':[{'state':'working','updatedAt':1796065760000}]}}))
else:
  print(json.dumps({'ok':False}))
`, { mode: 0o700 })
  const host = mockHost()
  host.respond('workspace.readContext', { workspaceId: ws.workspaceId, displayName: ws.displayName, branch: ws.branch, terminals: [] })
  host.respond('workspace.list', { workspaces: [{ id: ws.workspaceId, name: ws.displayName, kind: 'folder', branch: ws.branch, path: dir, hostId: 'local' }], truncated: false })
  const worker = await mountWorker(main, { host })
  const hydrated = await worker.request('cr.getRunStatus', { clientRequestId: r3.clientRequestId })
  assert.equal(hydrated?.launched[0].liveState, 'working')
  assert.equal(hydrated?.launched[0].liveUpdatedAt, 1796065760000)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
}))

test('auto-discovers external Round 2+ /cr runs without run-meta.json, honors clear watermark, and stops active agents with defect-summary prompt', async () => isolated(async dir => {
  const config = createDefaultConfig()
  config.reviewers = ['codex', 'antigravity']
  config.reviewPolicy.maxRounds = 5
  const ws = workspace(dir)
  const catalog = discoverCatalog(true)

  // 1. Start Round 1 via panel (writes run-meta.json & .workspaces pointer)
  const r1Time = new Date('2026-12-01T02:00:00.000Z')
  const r1 = runMultiAgentReview({
    workspace: ws,
    config,
    catalog,
    clientRequestId: randomUUID(),
    now: r1Time,
    execute: async () => ({ stdout: reply(), stderr: '' })
  })
  await tick()
  fs.writeFileSync(r1.launched[0].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n')
  fs.writeFileSync(r1.launched[1].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":0,"medium":1,"low":0,"info":0} -->\n')
  assert.equal(reconcileRunStatus(r1.clientRequestId)?.reportsComplete, true)

  // 2. Simulate chat /cr launching Round 2 in the SAME project bucket WITHOUT run-meta.json or updating .workspaces pointer
  const bucketDir = path.dirname(r1.reportDir)
  const r2Dir = path.join(bucketDir, '20261201T030000000Z-round2-external')
  fs.mkdirSync(r2Dir, { mode: 0o700 })
  fs.writeFileSync(
    path.join(r2Dir, 'spec-codex.md'),
    `# codex Independent Read-Only Code Review (Round 2 / 5)\n\nProject directory: ${dir}\n\nExpected reviewers: codex, antigravity\nRound: 2 of 5\n`
  )
  fs.writeFileSync(
    path.join(r2Dir, 'spec-antigravity.md'),
    `# antigravity Independent Read-Only Code Review (Round 2 / 5)\n\nProject directory: ${dir}\n\nExpected reviewers: codex, antigravity\nRound: 2 of 5\n`
  )
  // L11: Bind explicit session handles via dispatch-*.out receipts (never guess sessions by title heuristics).
  fs.writeFileSync(
    path.join(r2Dir, 'dispatch-codex.out'),
    JSON.stringify({ ok: true, result: { orcaSessionId: 'aaaaaaaa-1111-2222-3333-444444444444', mode: 'structured' } })
  )
  fs.writeFileSync(
    path.join(r2Dir, 'dispatch-antigravity.out'),
    JSON.stringify({ ok: true, result: { orcaSessionId: 'bbbbbbbb-1111-2222-3333-444444444444', mode: 'structured' } })
  )
  // Touch Round 1 status check again (bumping Round 1 directory mtime via .status.lock) — Round 2 MUST still win!
  assert.ok(reconcileRunStatus(r1.clientRequestId))

  // While Round 2 has no reports yet, latestWorkspaceRun should already return Round 2 as active!
  const r2Active = latestWorkspaceRun(ws, 5)!
  assert.equal(r2Active.runId, '20261201T030000000Z-round2-external')
  assert.equal(r2Active.round, 2)
  assert.equal(r2Active.maxRounds, 5)
  assert.deepEqual(r2Active.expected, ['codex', 'antigravity'])
  assert.equal(r2Active.reportsComplete, false)
  assert.equal(r2Active.launched[0].stage, 'promptDelivered')

  // 3. Configure mock Orca CLI to return one active CR Codex session, one active CR Antigravity session,
  //    and one unrelated user coding Antigravity chat (must NEVER be matched or messaged!).
  const sentLogPath = path.join(dir, 'sent-calls.jsonl')
  fs.writeFileSync(process.env.CR_MODEL_SWITCHER_ORCA_BIN!, `#!/usr/bin/env python3
import json, os, sys
args = sys.argv[1:]
log_path = ${JSON.stringify(sentLogPath)}
if args[:2] == ['agent', 'list']:
  print(json.dumps({
    'ok': True,
    'result': {
      'agents': [
        {
          'orcaSessionId': 'aaaaaaaa-1111-2222-3333-444444444444',
          'kind': 'chat',
          'agent': 'codex',
          'state': 'working',
          'worktreeId': 'folder:fixture',
          'hostId': 'local',
          'title': '[CR] 中文项目 · Round 2 复审',
          'updatedAt': 1796094100000
        },
        {
          'orcaSessionId': 'bbbbbbbb-1111-2222-3333-444444444444',
          'kind': 'chat',
          'agent': 'antigravity',
          'state': 'working',
          'worktreeId': 'folder:fixture',
          'hostId': 'local',
          'title': 'Read and execute the read-only review spec file…',
          'updatedAt': 1796094105000
        },
        {
          'orcaSessionId': 'cccccccc-9999-9999-9999-999999999999',
          'kind': 'chat',
          'agent': 'antigravity',
          'state': 'working',
          'worktreeId': 'folder:fixture',
          'hostId': 'local',
          'title': 'Normal coding chat fixing bugs',
          'updatedAt': 1796094199000
        }
      ]
    }
  }))
elif args[:2] == ['agent', 'show']:
  print(json.dumps({'ok': True, 'result': {'places': [{'state': 'working', 'updatedAt': 1796094110000}]}}))
elif args[:2] == ['orchestration', 'send']:
  body = ''
  if '--body-file' in args:
    with open(args[args.index('--body-file') + 1], 'r', encoding='utf-8') as f:
      body = f.read()
  with open(log_path, 'a', encoding='utf-8') as f:
    f.write(json.dumps({'args': args, 'body': body}) + '\\n')
  print(json.dumps({'ok': True, 'result': {'delivered': True}}))
else:
  print(json.dumps({'ok': False, 'error': {'message': 'unexpected command'}}))
`, { mode: 0o700 })

  // Probe live states discovers CR sessions and ignores normal coding chat
  const r2Probed = (await probeRunLiveStates(r2Active))!
  assert.equal(r2Probed.launched[0].launchRef, 'orca_session_id:aaaaaaaa-1111-2222-3333-444444444444')
  assert.equal(r2Probed.launched[0].liveState, 'working')
  assert.equal(r2Probed.launched[1].launchRef, 'orca_session_id:bbbbbbbb-1111-2222-3333-444444444444')
  assert.equal(r2Probed.launched[1].liveState, 'working')

  // 4. Write Codex report first -> Codex becomes reportReady (4H/3M), Antigravity stays active!
  fs.writeFileSync(
    path.join(r2Dir, 'codex-review.md'),
    '# 复审\n\n**Codex 第 2 / 5 轮结论为 BLOCKED。发现 4 项 High、3 项 Medium。**\n'
  )
  const r2Partial = latestWorkspaceRun(ws, 5)!
  assert.equal(r2Partial.launched[0].stage, 'reportReady')
  assert.equal(r2Partial.launched[0].findings?.high, 4)
  assert.equal(r2Partial.launched[0].findings?.medium, 3)
  assert.equal(r2Partial.launched[1].stage, 'promptDelivered')

  // 5. Call cr.stopReview via worker -> only active agent (antigravity CR session) is messaged;
  //    completed codex and unrelated normal coding chat are NOT messaged!
  const host = mockHost()
  host.respond('workspace.readContext', { workspaceId: ws.workspaceId, displayName: ws.displayName, branch: ws.branch, terminals: [] })
  host.respond('workspace.list', { workspaces: [{ id: ws.workspaceId, name: ws.displayName, kind: 'folder', branch: ws.branch, path: dir, hostId: 'local' }], truncated: false })
  const worker = await mountWorker(main, { host })
  const stopRes = await worker.request('cr.stopReview', { clientRequestId: r2Partial.clientRequestId })
  assert.deepEqual(stopRes.notified, ['antigravity'])
  assert.deepEqual(stopRes.failed, [])
  assert.ok(typeof stopRes.run.stopRequestedAt === 'number' && stopRes.run.stopRequestedAt > 0)
  assert.deepEqual(stopRes.run.stopNotifiedAgents, ['antigravity'])
  assert.equal(fs.existsSync(path.join(r2Dir, 'stop-requested.json')), true)
  const sentLines = fs.readFileSync(sentLogPath, 'utf8').trim().split('\n').map(l => JSON.parse(l) as { args: string[]; body: string })
  assert.equal(sentLines.length, 1)
  assert.ok(sentLines[0].args.includes('orca_session_id:bbbbbbbb-1111-2222-3333-444444444444'))
  assert.equal(sentLines[0].args.includes('orca_session_id:cccccccc-9999-9999-9999-999999999999'), false)
  assert.ok(sentLines[0].body.includes('all defects found so far'))
  assert.ok(sentLines[0].body.includes('reviewdock-summary'))
  assert.ok(sentLines[0].body.includes(path.join(r2Dir, 'antigravity-review.md')))
  assert.deepEqual(worker.refusals, [])

  // 6. When Antigravity publishes its summarized report, Round 2 settles with combined 10 findings
  fs.writeFileSync(
    path.join(r2Dir, 'antigravity-review.md'),
    '# Antigravity 独立只读代码评审报告（Round 2 / 5）\n- **评审结论（Verdict）**：**BLOCKED**\n- **本轮问题统计**：**1 High（阻断）** · **1 Medium（阻断）** · 1 Low（非阻断）\n'
  )
  const r2Done = await worker.request('cr.getLatestRun')
  assert.equal(r2Done?.round, 2)
  assert.equal(r2Done?.reportsComplete, true)
  assert.equal(r2Done?.launched[1].findings?.high, 1)
  assert.equal(r2Done?.launched[1].findings?.medium, 1)
  assert.equal(r2Done?.launched[1].findings?.low, 1)
  assert.ok(r2Done?.stopRequestedAt)

  // 7. Terminal fallback test in stopActiveReview: if orchestration send fails on term_ handle, falls back to terminal send --interrupt --enter
  const termCalls: string[][] = []
  const termRun: CrReviewLaunchResult = {
    ...r2Partial,
    launched: [{ ...r2Partial.launched[1], launchRef: 'term_abc123', stage: 'promptDelivered', status: 'accepted' }]
  }
  const termStop = await stopActiveReview({
    run: termRun,
    uiLocale: 'zh',
    execute: async (_bin, args) => {
      termCalls.push(args)
      if (args[0] === 'orchestration') throw Error('not an orchestration session')
      return { stdout: JSON.stringify({ ok: true }), stderr: '' }
    }
  })
  assert.deepEqual(termStop.notified, ['antigravity'])
  assert.equal(termCalls.length, 2)
  assert.equal(termCalls[1][0], 'terminal')
  assert.ok(termCalls[1].includes('--interrupt') && termCalls[1].includes('--enter'))

  // 8. clearWorkspaceRun hides Round 1 & Round 2 via watermark, while a newer Round 3 is still discovered!
  assert.equal(clearWorkspaceRun(ws), true)
  assert.equal(latestWorkspaceRun(ws, 5), null)
  assert.equal(clearWorkspaceRun(ws), false)
  const r3Dir = path.join(bucketDir, '20261201T040000000Z-round3-external')
  fs.mkdirSync(r3Dir, { mode: 0o700 })
  const futureSec = (Date.now() + 5000) / 1000
  const r3Spec = path.join(r3Dir, 'spec-codex.md')
  fs.writeFileSync(r3Spec, `# codex Review (Round 3 / 5)\nProject directory: ${dir}\nExpected reviewers: codex\n`)
  fs.utimesSync(r3Spec, futureSec, futureSec)
  const r3Found = latestWorkspaceRun(ws, 5)!
  assert.equal(r3Found.round, 3)
  assert.equal(r3Found.runId, '20261201T040000000Z-round3-external')
  await worker.deactivate()
}))

test('direct fix & cross-review mode: single-agent direct fix, multi-agent sequential fixer -> peer cross-review hand-back, and stop during fix', async () => isolated(async dir => {
  const catalog = discoverCatalog(true)
  const repoDir = path.join(dir, 'direct-fix-repo')
  fs.mkdirSync(repoDir, { recursive: true })
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: repoDir, stdio: 'ignore' })
  fs.writeFileSync(path.join(repoDir, 'a.ts'), 'export const a = 1\n')
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['-c', 'commit.gpgsign=false', 'commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' })
  const ws = workspace(repoDir)
  assert.equal(createDefaultConfig().reviewPolicy.autoFixAndReReview, true)
  assert.equal(createDefaultConfig().reviewPolicy.fixWithReviewer, false)
  assert.equal(createDefaultConfig().reviewPolicy.allowDirectFixAndReReview, true)

  // 1. Single reviewer slot + fixWithReviewer=true: allow direct self-fix (single-reviewer-direct, hasIndependentReReview=false)
  const singleCfg = createDefaultConfig()
  singleCfg.reviewers = ['codex']
  singleCfg.reviewPolicy.autoFixAndReReview = true
  singleCfg.reviewPolicy.fixWithReviewer = true
  singleCfg.reviewPolicy.allowDirectFixAndReReview = true
  const singleCalls: string[][] = []
  const s1 = runMultiAgentReview({
    workspace: ws,
    config: singleCfg,
    catalog,
    clientRequestId: randomUUID(),
    dispatchMode: 'direct',
    now: new Date(Date.now() - 10 * 60 * 1000),
    execute: async (_bin, args) => {
      singleCalls.push(args)
      return { stdout: reply(), stderr: '' }
    }
  })
  await tick()
  const singleSpec = fs.readFileSync(path.join(s1.reportDir, 'spec-codex.md'), 'utf8')
  assert.equal(singleSpec.includes('Direct Fix & Verification Mode'), true)
  assert.equal(s1.fixPlan?.executor, 'reviewer')
  assert.equal(s1.fixPlan?.agent, 'codex')
  assert.equal(s1.fixPlan?.reviewerFixMode, 'single-self-fix')
  assert.equal(s1.fixPlan?.reason, 'single-reviewer-direct')
  assert.equal(s1.fixPlan?.hasIndependentReReview, false)
  assert.ok(singleCalls[0].join(' ').includes('code review & direct-fix spec'))
  fs.writeFileSync(s1.launched[0].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\n')
  const s1Done = reconcileRunStatus(s1.clientRequestId)!
  assert.equal(s1Done.reportsComplete, true)
  assert.equal(s1Done.fixHandoff, undefined)
  assert.equal(clearWorkspaceRun(ws), true)

  // 2. Multi-agent orchestrated reviewer-fix & cross-review loop (fixWithReviewer=true):
  //    Round 1 reviewers stay strictly read-only -> designated reviewer (`codex`) fixes -> Round 2 cross-review (`antigravity`)
  const multiCfg = createDefaultConfig()
  multiCfg.reviewers = ['codex', 'antigravity']
  multiCfg.reviewPolicy.maxRounds = 3
  multiCfg.reviewPolicy.autoFixAndReReview = true
  multiCfg.reviewPolicy.fixWithReviewer = true
  multiCfg.reviewPolicy.allowDirectFixAndReReview = true
  const launchedCalls: { bin: string; args: string[] }[] = []
  let sessionSeq = 0
  const execMock = async (bin: string, args: string[]) => {
    launchedCalls.push({ bin, args })
    if (args[0] === 'terminal' && args[1] === 'list') {
      return { stdout: JSON.stringify({ ok: true, result: { terminals: [], visualLayouts: [] } }), stderr: '' }
    }
    if (args[0] === 'agent' && args[1] === 'list') {
      return { stdout: JSON.stringify({ ok: true, result: { agents: [] } }), stderr: '' }
    }
    if (args[0] === 'agent' && args[1] === 'send') {
      return { stdout: JSON.stringify({ ok: true, result: { status: 'accepted', receipt: { requestId: 'req-stop', orcaSessionId: args[args.indexOf('--id') + 1] } } }), stderr: '' }
    }
    if (args[0] === 'orchestration' && (args[1] === 'send' || args[1] === 'worker-release' || args[1] === 'worker-stop')) {
      return { stdout: JSON.stringify({ ok: true, result: { delivered: true, released: true } }), stderr: '' }
    }
    if (args[0] === 'terminal' && args[1] === 'close') {
      return { stdout: JSON.stringify({ ok: true, result: { closed: true } }), stderr: '' }
    }
    const id = `orca_session_id:loop-${++sessionSeq}`
    return {
      stdout: JSON.stringify({
        ok: true,
        result: {
          outcome: { kind: 'structured', handle: id },
          prompt: { outcome: 'journaled' },
          operationId: `op-${sessionSeq}`,
          dispatchId: `dispatch-${sessionSeq}`
        }
      }),
      stderr: ''
    }
  }

  const recentStart = new Date(Date.now() - 5 * 60 * 1000)
  const r1 = runMultiAgentReview({
    workspace: ws,
    config: multiCfg,
    catalog,
    clientRequestId: randomUUID(),
    dispatchMode: 'orchestrated',
    now: recentStart,
    execute: execMock
  })
  await tick()
  const r1CodexSpec = fs.readFileSync(path.join(r1.reportDir, 'spec-codex.md'), 'utf8')
  const r1AgSpec = fs.readFileSync(path.join(r1.reportDir, 'spec-antigravity.md'), 'utf8')
  assert.ok(r1CodexSpec.includes('Do not modify project files') && r1CodexSpec.includes('Reviewer-fix mode is ENABLED') && r1CodexSpec.includes('Unified Review Rubric'))
  assert.ok(r1AgSpec.includes('Do not modify project files'))

  // Parse fix summary helper
  assert.deepEqual(parseFixSummaryMarkdown('<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":3,"testsPassed":true} -->\nDone'), {
    status: 'fixed', filesChanged: 3, testsPassed: true
  })
  assert.equal(parseFixSummaryMarkdown('Status: blocked — cannot fix without schema migration').status, 'blocked')

  // Both Codex AND Antigravity find blocking defects -> proposer-owned sequential queue [codex, antigravity]
  fs.writeFileSync(r1.launched[0].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":2,"medium":1,"low":0,"info":0} -->\n')
  fs.writeFileSync(r1.launched[1].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":0,"medium":1,"low":1,"info":0} -->\n')
  fs.writeFileSync(path.join(r1.reportDir, 'codex-cross-review.md'), '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":2,"medium":1,"low":0,"info":0} -->\n```reviewdock-cross-review\n{"round":1,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n')
  fs.writeFileSync(path.join(r1.reportDir, 'antigravity-cross-review.md'), '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":0,"medium":1,"low":1,"info":0} -->\n```reviewdock-cross-review\n{"round":1,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n')
  const fixing0 = reconcileRunStatus(r1.clientRequestId)!
  assert.equal(fixing0.fixHandoff?.phase, 'fixing')
  assert.equal(fixing0.fixHandoff?.fixerRole, 'reviewer')
  assert.equal(fixing0.fixHandoff?.fixer, 'codex')
  assert.deepEqual(fixing0.fixHandoff?.queue.map(s => [s.agent, s.phase]), [['codex', 'fixing'], ['antigravity', 'queued']])
  assert.deepEqual(fixing0.fixHandoff?.reReviewers, ['codex', 'antigravity'])

  // Fixer #1 (codex) writes fix-summary-codex.md -> strictly promotes Fixer #2 (antigravity) to 'fixing'
  fs.writeFileSync(fixing0.fixHandoff!.reportPath, '<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":2,"changedFiles":["src/a.ts"],"testsPassed":true} -->\nCodex fixed its findings.\n')
  const fixing1 = reconcileRunStatus(r1.clientRequestId)!
  assert.equal(fixing1.fixHandoff?.phase, 'fixing')
  assert.equal(fixing1.fixHandoff?.fixer, 'antigravity')
  assert.deepEqual(fixing1.fixHandoff?.queue.map(s => [s.agent, s.phase]), [['codex', 'fixed'], ['antigravity', 'fixing']])

  // Fixer #2 (antigravity) writes fix-summary-antigravity.md -> advances to fixApplied, then external Round 2 directory links cleanly
  fs.writeFileSync(fixing1.fixHandoff!.reportPath, '<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":1,"changedFiles":["src/b.ts"],"testsPassed":true} -->\nAntigravity fixed its finding.\n')
  const fixApplied = reconcileRunStatus(r1.clientRequestId)!
  assert.equal(fixApplied.fixHandoff?.phase, 'fixApplied')
  assert.equal(fixApplied.fixHandoff?.filesChanged, 3)
  assert.equal(fixApplied.fixHandoff?.testsPassed, true)

  const r2Stamp = new Date(Date.now() - 2 * 60 * 1000).toISOString().replace(/[-:.]/g, '').replace(/\d{3}Z$/, 'Z')
  const extR2Id = `${r2Stamp}-r2`
  const extR2Dir = path.join(path.dirname(r1.reportDir), extR2Id)
  fs.mkdirSync(extR2Dir, { mode: 0o700 })
  fs.writeFileSync(path.join(extR2Dir, 'spec-antigravity.md'), `# antigravity Cross-Review (Round 2 / 3)\nProject directory: ${repoDir}\nExpected reviewers: antigravity\nPrevious run: ${r1.runId}\n`)
  const linkedR1 = reconcileRunStatus(r1.clientRequestId)!
  assert.equal(linkedR1.fixHandoff?.phase, 'reReviewTriggered')
  assert.equal(linkedR1.fixHandoff?.nextRunId, extR2Id)
  assert.equal(latestWorkspaceRun(ws, 3)?.runId, extR2Id)

  // Round 2 passes cleanly -> writes Round 2 summary doc and settles cleanly
  fs.writeFileSync(path.join(extR2Dir, 'antigravity-review.md'), '<!-- reviewdock-summary {"round":2,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nAll clear.\n')
  const r2Settled = (await finalizeRunLifecycle({ run: latestWorkspaceRun(ws, 3)!, uiLocale: 'en', execute: execMock }))!
  assert.equal(r2Settled.reportsComplete, true)
  assert.equal(r2Settled.fixHandoff, undefined)
  assert.ok(r2Settled.summaryDocPath && fs.existsSync(r2Settled.summaryDocPath))
  assert.ok(r2Settled.historyDocPath && fs.existsSync(r2Settled.historyDocPath))

  // 3. Stop during active fix phase notifies coordinator and settles fixHandoff to 'stopped'
  const rStop = runMultiAgentReview({
    workspace: ws,
    config: multiCfg,
    catalog,
    clientRequestId: randomUUID(),
    dispatchMode: 'orchestrated',
    resetRound: true,
    now: new Date(Date.now() - 60 * 1000),
    execute: execMock
  })
  await tick()
  fs.writeFileSync(rStop.launched[0].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n')
  fs.writeFileSync(rStop.launched[1].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":0,"medium":1,"low":0,"info":0} -->\n')
  fs.writeFileSync(path.join(rStop.reportDir, 'codex-cross-review.md'), '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n```reviewdock-cross-review\n{"round":1,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n')
  fs.writeFileSync(path.join(rStop.reportDir, 'antigravity-cross-review.md'), '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":0,"medium":1,"low":0,"info":0} -->\n```reviewdock-cross-review\n{"round":1,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n')
  const rStopFixing = reconcileRunStatus(rStop.clientRequestId)!
  assert.equal(rStopFixing.fixHandoff?.phase, 'fixing')
  const stoppedFix = await stopActiveReview({ run: rStopFixing, uiLocale: 'zh', execute: execMock })
  assert.equal(stoppedFix.coordinatorNotified, true)
  assert.equal(stoppedFix.run.fixHandoff?.phase, 'stopped')
  assert.ok(stoppedFix.run.stopRequestedAt)
}))

test('post-review concise summary docs, idempotent HISTORY ledger, and safe terminal/chat session auto-close', async () => isolated(async dir => {
  const catalog = discoverCatalog(true)
  const proj = path.join(dir, 'proj')
  fs.mkdirSync(proj)
  const ws = workspace(proj)
  assert.equal(createDefaultConfig().reviewPolicy.autoCloseCompletedSessions, true)

  // 1. Default autoCloseCompletedSessions: true -> respects user Chat/CLI surface preference (L12: no forced --surface terminal), writes review-summary.md + LATEST-SUMMARY.md + HISTORY.md BEFORE closing term_* tabs!
  const cfg = createDefaultConfig()
  cfg.reviewers = ['codex', 'antigravity']
  const events: string[] = []
  let termSeq = 0
  const execMock = async (_bin: string, args: string[]) => {
    if (args[0] === 'agent' && args[1] === 'launch') {
      assert.equal(args.includes('--surface'), false, 'L12: autoCloseCompletedSessions must not force --surface terminal on direct launch')
      const handle = `term_review_${++termSeq}`
      events.push(`launch:${handle}`)
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            outcome: { kind: 'terminal', handle },
            prompt: { outcome: 'handed-to-terminal' },
            operationId: `op-${termSeq}`
          }
        }),
        stderr: ''
      }
    }
    if (args[0] === 'terminal' && args[1] === 'close') {
      const target = args[args.indexOf('--terminal') + 1]
      assert.ok(args.includes('--tab'))
      // Summary doc MUST already exist on disk before any tab is closed!
      assert.ok(fs.existsSync(path.join(run1.reportDir, 'review-summary.md')), 'review-summary.md must be saved before closing tabs')
      events.push(`close:${target}`)
      return { stdout: JSON.stringify({ ok: true, result: { closed: true } }), stderr: '' }
    }
    return { stdout: JSON.stringify({ ok: true }), stderr: '' }
  }

  const run1 = runMultiAgentReview({
    workspace: ws,
    config: cfg,
    catalog,
    clientRequestId: randomUUID(),
    dispatchMode: 'direct',
    uiLocale: 'zh',
    now: new Date('2026-12-01T12:00:00.000Z'),
    execute: execMock
  })
  await tick()
  assert.equal(needsPostReviewFinalization(reconcileRunStatus(run1.clientRequestId)), false)
  assert.equal(events.filter(e => e.startsWith('close:')).length, 0)

  fs.writeFileSync(
    run1.launched[0].reportPath,
    '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":1,"low":0,"info":0} -->\n\n- **[High]** `src/auth.ts:42` Missing signature check on callback\n- **[Medium]** `src/cache.ts:18` Unbounded map growth under burst\n'
  )
  fs.writeFileSync(
    run1.launched[1].reportPath,
    '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":1,"info":0} -->\n\n- **[Low]** `src/ui.ts:10` Minor copy typo\n'
  )
  assert.equal(needsPostReviewFinalization(reconcileRunStatus(run1.clientRequestId)), true)

  const settled = (await finalizeRunLifecycle({ run: run1, uiLocale: 'zh', execute: execMock }))!
  assert.equal(settled.sessionsClosedCount, 2)
  assert.ok(settled.sessionsClosedAt)
  assert.deepEqual(settled.launched.map(x => x.sessionCloseStatus), ['closed', 'closed'])
  assert.deepEqual(events.filter(e => e.startsWith('close:')).sort(), ['close:term_review_1', 'close:term_review_2'])
  assert.equal(needsPostReviewFinalization(settled), false)

  // Verify concise persistent docs exist & contain key findings + report links without dirtying project dir
  const summaryPath = settled.summaryDocPath!
  const historyPath = settled.historyDocPath!
  const latestSummaryPath = path.join(path.dirname(settled.reportDir), 'LATEST-SUMMARY.md')
  assert.ok(fs.existsSync(summaryPath) && fs.existsSync(historyPath) && fs.existsSync(latestSummaryPath))
  const summaryMd = fs.readFileSync(summaryPath, 'utf8')
  assert.ok(summaryMd.includes('reviewdock-run-summary') && summaryMd.includes('src/auth.ts:42') && summaryMd.includes('codex-review.md') && summaryMd.includes('2 / 2'))
  const historyMd = fs.readFileSync(historyPath, 'utf8')
  assert.equal((historyMd.match(new RegExp(`reviewdock-run:${run1.runId}`, 'g')) || []).length, 2) // start + end marker once
  assert.ok(historyMd.includes('src/auth.ts:42'))
  assert.deepEqual(fs.readdirSync(proj), [], 'Target workspace directory must stay 100% clean')

  // T6: summary + HISTORY carry a per-reviewer elapsed line built only from fixed startedAt/completedAt timestamps
  assert.ok(settled.launched.every(x => typeof x.startedAt === 'number' && typeof x.completedAt === 'number'), 'finalized run must carry reviewer timestamps')
  const elapsedDur = '\\d+(?:h \\d+m|m|s)'
  assert.match(summaryMd, new RegExp(`\\| 耗时 \\| [^\\n]*codex ${elapsedDur}[^\\n]*·[^\\n]*antigravity ${elapsedDur}`), 'summary must include per-reviewer elapsed line')
  assert.match(historyMd, new RegExp(`耗时[^\\n]*codex ${elapsedDur}[^\\n]*antigravity ${elapsedDur}`), 'HISTORY entry must include per-reviewer elapsed line')
  const deterministicA = buildRunSummaryMarkdown(settled, 'zh', { summaryUpdatedAt: 1000 })
  assert.equal(buildRunSummaryMarkdown(settled, 'zh', { summaryUpdatedAt: 1000 }), deterministicA, 'summary regeneration must be deterministic')
  const noTs = structuredClone(settled) as typeof settled
  for (const x of noTs.launched) { delete x.startedAt; delete x.completedAt }
  assert.doesNotMatch(buildRunSummaryMarkdown(noTs, 'zh', { summaryUpdatedAt: 1000 }), /耗时/, 'run without reviewer timestamps must omit the elapsed line')
  const partialTs = structuredClone(settled) as typeof settled
  const partialKept = partialTs.launched[1].agent
  delete partialTs.launched[0].startedAt
  const partialMd = buildRunSummaryMarkdown(partialTs, 'zh', { summaryUpdatedAt: 1000 })
  assert.match(partialMd, new RegExp(`\\| 耗时 \\| ${partialKept} ${elapsedDur} \\|`), 'reviewer missing a timestamp is omitted while others remain')
  const extRun = structuredClone(settled) as typeof settled
  extRun.clientRequestId = 'external-fixture'
  assert.doesNotMatch(buildRunSummaryMarkdown(extRun, 'zh', { summaryUpdatedAt: 1000 }), /耗时/, 'external runs must omit the elapsed line')

  // Idempotent second call closes nothing and does not duplicate HISTORY.md
  const again = (await finalizeRunLifecycle({ run: settled, uiLocale: 'zh', execute: execMock }))!
  assert.equal(events.filter(e => e.startsWith('close:')).length, 2)
  assert.equal((fs.readFileSync(historyPath, 'utf8').match(new RegExp(`reviewdock-run:${run1.runId}`, 'g')) || []).length, 2)
  assert.equal(again.sessionsClosedCount, 2)

  // 2. Opt-out autoCloseCompletedSessions: false omits --surface terminal and keeps tabs open while still writing review-summary.md
  const keepCfg = createDefaultConfig()
  keepCfg.reviewers = ['codex']
  keepCfg.reviewPolicy.autoCloseCompletedSessions = false
  const keepCalls: string[][] = []
  const run2 = runMultiAgentReview({
    workspace: ws,
    config: keepCfg,
    catalog,
    clientRequestId: randomUUID(),
    dispatchMode: 'direct',
    now: new Date('2026-12-01T12:10:00.000Z'),
    execute: async (_bin, args) => {
      keepCalls.push(args)
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            outcome: { kind: 'structured', handle: 'structured-agent-session-keep1234' },
            prompt: { outcome: 'journaled' },
            operationId: 'op-keep'
          }
        }),
        stderr: ''
      }
    }
  })
  await tick()
  assert.equal(keepCalls[0].includes('--surface'), false)
  fs.writeFileSync(run2.launched[0].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nLGTM\n')
  const settledKeep = (await finalizeRunLifecycle({
    run: run2,
    uiLocale: 'en',
    execute: async (_bin, args) => {
      keepCalls.push(args)
      return { stdout: JSON.stringify({ ok: true }), stderr: '' }
    }
  }))!
  assert.equal(keepCalls.length, 1, 'Must not invoke terminal close when autoCloseCompletedSessions is false')
  assert.ok(settledKeep.summaryDocPath && fs.existsSync(settledKeep.summaryDocPath))
  assert.equal(settledKeep.sessionsClosedCount, 0)

  // 3. Multi-agent chat-only legacy handles with autoCloseCompletedSessions: true mark unsupportedChatSurface honestly without calling terminal close
  const chatCalls: string[][] = []
  const chatCfg = createDefaultConfig()
  chatCfg.reviewers = ['codex', 'antigravity']
  const run3 = runMultiAgentReview({
    workspace: ws,
    config: chatCfg,
    catalog,
    clientRequestId: randomUUID(),
    dispatchMode: 'direct',
    now: new Date('2026-12-01T12:20:00.000Z'),
    execute: async (_bin, args) => {
      chatCalls.push(args)
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            outcome: { kind: 'structured', handle: `structured-agent-session-legacy-${chatCalls.length}` },
            prompt: { outcome: 'journaled' },
            operationId: `op-chat-${chatCalls.length}`
          }
        }),
        stderr: ''
      }
    }
  })
  await tick()
  fs.writeFileSync(run3.launched[0].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nOK\n')
  fs.writeFileSync(run3.launched[1].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nOK\n')
  const settledChat = (await finalizeRunLifecycle({
    run: run3,
    uiLocale: 'en',
    execute: async (_bin, args) => {
      chatCalls.push(args)
      return { stdout: JSON.stringify({ ok: true }), stderr: '' }
    }
  }))!
  assert.equal(chatCalls.length, 2, 'Never call terminal close on an unsupervised structured chat handle')
  assert.deepEqual(settledChat.launched.map(x => x.sessionCloseStatus), ['unsupportedChatSurface', 'unsupportedChatSurface'])
  assert.equal(settledChat.sessionsClosedCount, 0)
}))

test('v1.1.0 unified managed-terminal launch (incl. Devin), cross-agent dedup, per-fixer patch undo, and editor file jump', async () => isolated(async dir => {
  const proj = path.join(dir, 'repo')
  fs.mkdirSync(path.join(proj, 'src'), { recursive: true })
  const git = (...args: string[]) => execFileSync('git', ['-C', proj, ...args], { encoding: 'utf8' }).trim()
  git('init', '-b', 'main')
  const commit = (msg: string) => {
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', msg)
  }
  fs.writeFileSync(path.join(proj, 'src', 'auth.ts'), 'export function check(tok: string) {\n  return Boolean(tok)\n}\n')
  fs.writeFileSync(path.join(proj, 'src', 'db.ts'), 'export const limit = 0\n')
  git('add', '.')
  commit('init')
  // Pre-existing unrelated dirty file in working tree (must stay untouched by patch snapshot & undo!)
  fs.writeFileSync(path.join(proj, 'notes.txt'), 'keep me dirty\n')
  const ws = { workspaceId: 'id:repo::' + proj, path: proj, displayName: 'demo', project: 'demo', branch: 'main', kind: 'worktree' as const, hostId: 'local' }

  // 1. Structured findings + Markdown fallback (both [Tag] and **Tag**) + cross-agent dedup
  const fromMd = extractStructuredFindings('- **High** `src/auth.ts:10` — Race condition on refresh\n- [Low] `src/db.ts:4`: Unused constant\n', 'codex', proj)
  assert.equal(fromMd.length, 2)
  assert.equal(fromMd[0].severity, 'high')
  assert.equal(fromMd[0].file, 'src/auth.ts')
  assert.equal(fromMd[0].line, 10)
  const mergedUnit = deduplicateFindings([
    ...fromMd,
    { id: 'x', severity: 'medium', file: 'src/auth.ts', line: 12, title: 'Race condition on refresh', sources: ['devin'] }
  ])
  assert.equal(mergedUnit.length, 2)
  assert.deepEqual(mergedUnit[0].sources, ['codex', 'devin'])
  assert.equal(mergedUnit[0].severity, 'high', 'Merging high + medium must escalate/keep high')

  // 2. Direct launch for Codex + Devin -> honors user surface preference (L12), dedup findings, and auto-close returned terminal tabs
  const cfg = createDefaultConfig()
  cfg.reviewers = ['codex', 'devin']
  cfg.reviewPolicy.allowDirectFixAndReReview = true
  cfg.reviewPolicy.fixWithReviewer = true
  cfg.reviewPolicy.autoCloseCompletedSessions = true
  const catalog = discoverCatalog(true)
  const recordedCalls: string[][] = []
  let handleSeq = 0
  const mockExec = async (_bin: string, args: string[]) => {
    recordedCalls.push(args)
    if (args[0] === 'terminal' && args[1] === 'list') {
      return { stdout: JSON.stringify({ ok: true, result: { terminals: [], visualLayouts: [] } }), stderr: '' }
    }
    if (args[0] === 'agent' && args[1] === 'list') {
      return { stdout: JSON.stringify({ ok: true, result: { agents: [] } }), stderr: '' }
    }
    if (args[0] === 'agent' && args[1] === 'launch') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            outcome: { kind: 'terminal', handle: `term_unified_${++handleSeq}` },
            prompt: { outcome: 'handed-to-terminal' },
            operationId: `op-${handleSeq}`
          }
        }),
        stderr: ''
      }
    }
    return { stdout: JSON.stringify({ ok: true }), stderr: '' }
  }

  const run = runMultiAgentReview({ workspace: ws, config: cfg, catalog, clientRequestId: randomUUID(), dispatchMode: 'direct', execute: mockExec })
  await tick()
  assert.equal(recordedCalls.length, 2)
  for (const args of recordedCalls) {
    assert.equal(args[0], 'agent')
    assert.equal(args[1], 'launch')
    assert.equal(args.includes('--surface'), false, 'L12: direct launch must not inject --surface terminal')
  }
  const devinCall = recordedCalls.find(a => a.includes('devin'))!
  assert.equal(devinCall.includes('--model'), false, 'Devin model is injected via DEVIN_MODEL hook, not --model flag')

  // Simulate both reviewers writing reports with overlapping src/auth.ts findings
  fs.writeFileSync(
    run.launched[0].reportPath,
    '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n# Codex Audit\n```reviewdock-findings\n[{"severity":"high","file":"src/auth.ts","line":2,"title":"Missing token expiry verification"}]\n```\n'
  )
  fs.writeFileSync(
    run.launched[1].reportPath,
    '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\n# Devin Audit\n```reviewdock-findings\n[{"severity":"medium","file":"src/auth.ts","line":3,"title":"Missing token expiry verification"},{"severity":"low","file":"src/db.ts","line":1,"title":"Unbounded query limit"}]\n```\n'
  )
  const settled = (await finalizeRunLifecycle({ run: reconcileRunStatus(run.clientRequestId)!, uiLocale: 'en', execute: mockExec }))!
  assert.equal(settled.reportsComplete, true)
  assert.equal(settled.sessionsClosedCount, 2, 'Both Codex and Devin managed terminal tabs must auto-close')
  assert.equal(settled.dedupedFindings?.length, 2)
  assert.equal(settled.dedupedFindings?.[0].file, 'src/auth.ts')
  assert.equal(settled.dedupedFindings?.[0].severity, 'high')
  assert.deepEqual(settled.dedupedFindings?.[0].sources, ['codex', 'devin'])
  const summaryMd = fs.readFileSync(settled.summaryDocPath!, 'utf8')
  assert.ok(summaryMd.includes('Deduplicated Findings') && summaryMd.includes('src/auth.ts:2') && summaryMd.includes('codex, devin'))

  // 3. Orchestrated single-author fix step -> captures fix-codex.patch via throwaway GIT_INDEX_FILE, Undo reverses cleanly, conflict fails closed
  const orchRun = await new Promise<CrReviewLaunchResult>(resolve =>
    runMultiAgentReview({
      workspace: ws,
      config: cfg,
      catalog,
      clientRequestId: randomUUID(),
      dispatchMode: 'orchestrated',
      resetRound: true,
      onSettled: resolve,
      execute: mockExec
    })
  )
  fs.writeFileSync(
    orchRun.launched[0].reportPath,
    '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n# Codex Audit\n'
  )
  fs.writeFileSync(
    orchRun.launched[1].reportPath,
    '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\n# Devin Audit\n'
  )
  fs.writeFileSync(path.join(orchRun.reportDir, 'codex-cross-review.md'), '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n```reviewdock-cross-review\n{"round":1,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n')
  fs.writeFileSync(path.join(orchRun.reportDir, 'devin-cross-review.md'), '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\n```reviewdock-cross-review\n{"round":1,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n')
  const fixingRun = reconcileRunStatus(orchRun.clientRequestId)!
  assert.equal(fixingRun.fixHandoff?.fixer, 'codex')
  assert.equal(fixingRun.fixHandoff?.phase, 'fixing')
  // Simulate coordinator editing src/auth.ts and writing fix-summary-codex.md with declared changedFiles (M7 fail-closed guard)
  fs.writeFileSync(path.join(proj, 'src', 'auth.ts'), 'export function check(tok: string, exp: number) {\n  return Boolean(tok) && exp > Date.now()\n}\n')
  fs.writeFileSync(fixingRun.fixHandoff!.reportPath, '<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":1,"changedFiles":["src/auth.ts"],"testsPassed":true} -->\nFixed expiry check.\n')
  const afterFix = reconcileRunStatus(orchRun.clientRequestId)!
  const codexStep = afterFix.fixHandoff?.queue?.find(s => s.agent === 'codex')!
  assert.equal(codexStep.phase, 'fixed')
  assert.ok(codexStep.patchPath && fs.existsSync(codexStep.patchPath), 'Per-fixer patch file must be written on coordinator fix completion')
  assert.ok((codexStep.patchLines ?? 0) > 0)
  assert.equal(git('diff', '--cached', '--name-only'), '', 'Temporary GIT_INDEX_FILE must never mutate real .git/index')
  assert.equal(fs.readFileSync(path.join(proj, 'notes.txt'), 'utf8'), 'keep me dirty\n')

  // One-click Undo patch cleanly reverses Codex edits while preserving unrelated dirty notes.txt
  const undoRes = revertFixerPatch({ clientRequestId: orchRun.clientRequestId, agent: 'codex', uiLocale: 'en' })
  assert.equal(undoRes.reverted, true)
  assert.ok(undoRes.run.fixHandoff?.queue?.find(s => s.agent === 'codex')?.revertedAt)
  assert.equal(fs.readFileSync(path.join(proj, 'src', 'auth.ts'), 'utf8'), 'export function check(tok: string) {\n  return Boolean(tok)\n}\n')
  assert.equal(fs.readFileSync(path.join(proj, 'notes.txt'), 'utf8'), 'keep me dirty\n')

  // Conflict fail-closed: reversing a patch that no longer applies cleanly refuses without corrupting files
  const conflictRun = reconcileRunStatus(orchRun.clientRequestId)!
  delete conflictRun.fixHandoff!.queue![0].revertedAt
  fs.writeFileSync(path.join(conflictRun.reportDir, 'run-meta.json'), JSON.stringify(conflictRun, null, 2))
  const conflictRes = revertFixerPatch({ clientRequestId: orchRun.clientRequestId, agent: 'codex', uiLocale: 'en' })
  assert.equal(conflictRes.reverted, false)
  assert.ok(conflictRes.error)

  // 4. cr.openFindingFile path containment + host editor.open fallback + Devin [CR] hook injection even when devinLaunchHook is off
  const host = mockHost()
  host.respond('workspace.readContext', { workspaceId: ws.workspaceId, displayName: ws.displayName, branch: ws.branch, terminals: [] })
  host.respond('workspace.list', { workspaces: [{ id: ws.workspaceId, name: ws.displayName, kind: 'worktree', branch: ws.branch, path: proj, hostId: 'local' }], truncated: false })
  host.respond('editor.open', { opened: true })
  const worker = await mountWorker(main, { host })
  await worker.request('cr.setDevinLaunchHook', { enabled: false })
  const normalDevin = await worker.hooks.fire('agent.launch.before', {
    agent: 'devin', workspaceId: ws.workspaceId, workspaceKind: 'worktree', command: 'devin', env: {}
  })
  assert.deepEqual(normalDevin.event.env, {}, 'Normal Devin terminal stays untouched when devinLaunchHook is false')
  const crDevin = await worker.hooks.fire('agent.launch.before', {
    agent: 'devin', workspaceId: ws.workspaceId, workspaceKind: 'worktree',
    command: 'devin -- "[CR] demo — Read and execute the read-only review spec file at /tmp/spec-devin.md"', env: {}
  })
  assert.ok(crDevin.event.env.DEVIN_MODEL, 'ReviewDock [CR] Devin terminal launch always receives DEVIN_MODEL')
  const bad1 = await worker.request('cr.openFindingFile', { file: '../outside.txt', line: 1 })
  assert.equal(bad1.opened, false)
  const bad2 = await worker.request('cr.openFindingFile', { file: '/etc/passwd', line: 1 })
  assert.equal(bad2.opened, false)
  const bad3 = await worker.request('cr.openFindingFile', { file: 'src/does-not-exist.ts', line: 5 })
  assert.equal(bad3.opened, false)
  const good = await worker.request('cr.openFindingFile', { file: 'src/auth.ts', line: 2 })
  assert.equal(good.opened, true, good.error || 'expected opened=true')
  assert.equal(good.path, 'src/auth.ts')
  assert.equal(host.callsOf('editor.open').length, 1)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
}))

test('focused conversation reuse, native Orca Orchestration dispatch, incremental patch undo, and Devin active-run hook', async () => isolated(async dir => {
  const proj = path.join(dir, 'orch-repo')
  fs.mkdirSync(path.join(proj, 'src'), { recursive: true })
  const git = (...args: string[]) => execFileSync('git', args, { cwd: proj, encoding: 'utf8' }).trim()
  git('init', '-b', 'main')
  git('config', 'user.name', 'tester')
  git('config', 'user.email', 'tester@example.com')
  fs.writeFileSync(path.join(proj, 'src', 'a.ts'), 'export const a = 1\n')
  fs.writeFileSync(path.join(proj, 'src', 'b.ts'), 'export const b = 2\n')
  git('add', '.')
  git('commit', '-m', 'init')
  fs.writeFileSync(path.join(proj, 'dirty.txt'), 'user dirty file\n')

  const ws = { workspaceId: 'id:orch::' + proj, path: proj, displayName: 'orch-repo', project: 'orch-repo', branch: 'main', kind: 'worktree' as const, hostId: 'local' }
  const catalog = discoverCatalog(true)
  const cfg = createDefaultConfig()
  cfg.reviewers = ['codex', 'devin']
  cfg.agents.codex = { model: 'gpt-6.2-astra', effort: 'high' }
  cfg.agents.devin = { vendor: 'Claude', family: 'Claude Opus 5.5', model: 'claude-opus-5-5-xhigh', fast: false }
  cfg.reviewPolicy.allowDirectFixAndReReview = true
  cfg.reviewPolicy.autoCloseCompletedSessions = true

  // 1. Focused running agent terminal -> reuses focused conversation (0 `agent launch` calls!), sends coordinator-spec.md via `terminal send`
  const calls1: string[][] = []
  const execFocused = async (_bin: string, args: string[]) => {
    calls1.push(args)
    if (args[0] === 'terminal' && args[1] === 'list') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            terminals: [
              { handle: 'term_shell_bg', ptyId: 'p0', title: '~', connected: true, writable: true, orphaned: false },
              { handle: 'term_focused_claude', ptyId: 'p1', title: 'Claude', connected: true, writable: true, orphaned: false }
            ],
            visualLayouts: [{
              worktreeId: ws.workspaceId,
              root: {
                type: 'group',
                activeTabId: 'tab2',
                tabs: [
                  { tabId: 'tab1', activeLeafId: 'l1', panes: { type: 'terminal', handle: 'term_shell_bg', tabId: 'tab1', leafId: 'l1', active: false } },
                  { tabId: 'tab2', activeLeafId: 'l2', panes: { type: 'terminal', handle: 'term_focused_claude', tabId: 'tab2', leafId: 'l2', active: true } }
                ]
              }
            }]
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
            agents: [{ kind: 'terminal', agent: 'claude', state: 'done', terminalHandle: 'term_focused_claude', paneKey: 'p1' }]
          }
        }),
        stderr: ''
      }
    }
    if (args[0] === 'terminal' && args[1] === 'send') {
      return { stdout: JSON.stringify({ ok: true, result: { send: { accepted: true } } }), stderr: '' }
    }
    if (args[0] === 'orchestration' && args[1] === 'worker-release') {
      return { stdout: JSON.stringify({ ok: true, result: { state: 'already_released' } }), stderr: '' }
    }
    if (args[0] === 'orchestration' && args[1] === 'worker-stop') {
      return { stdout: JSON.stringify({ ok: true, result: { stopped: true } }), stderr: '' }
    }
    return { stdout: JSON.stringify({ ok: true }), stderr: '' }
  }

  const run1 = runMultiAgentReview({ workspace: ws, config: cfg, catalog, clientRequestId: randomUUID(), uiLocale: 'zh', execute: execFocused })
  await tick()
  const status1 = reconcileRunStatus(run1.clientRequestId)!
  assert.equal(status1.dispatchMode, 'orchestrated')
  assert.equal(status1.coordinator?.strategy, 'focused-terminal')
  assert.equal(status1.coordinator?.reusedExisting, true)
  assert.equal(status1.coordinator?.handle, 'term_focused_claude')
  assert.equal(status1.coordinator?.agent, 'claude')
  assert.equal(calls1.filter(a => a[0] === 'agent' && a[1] === 'launch').length, 0, 'Must open ZERO new tabs when reusing focused agent terminal')
  const sendCalls = calls1.filter(a => a[0] === 'terminal' && a[1] === 'send')
  assert.equal(sendCalls.length, 1)
  assert.equal(sendCalls[0][sendCalls[0].indexOf('--terminal') + 1], 'term_focused_claude')
  assert.ok(sendCalls[0][sendCalls[0].indexOf('--text') + 1].includes('coordinator-spec.md'))

  // Coordinator spec contains native Orca Orchestration commands for every frozen reviewer
  // and enforces Single-Author Convergence Rules (original conversation agent `claude` is the sole author across ALL rounds)
  const coordSpec = fs.readFileSync(status1.coordinator!.specPath, 'utf8')
  assert.ok(coordSpec.includes('orchestration run-create'))
  assert.ok(coordSpec.includes("orchestration worker-start --environment local --worktree current --agent codex --model 'gpt-6.2-astra' --effort 'high'"))
  assert.ok(coordSpec.includes('orchestration worker-start --environment local --worktree current --agent devin --spec-file'))
  assert.ok(!coordSpec.includes('--agent devin --model'), 'Devin orchestration launch omits --model flag and relies on agent.launch.before hook')
  assert.ok(coordSpec.includes('Single-Author Convergence Rules'))
  assert.ok(coordSpec.includes('original conversation agent `claude`'))
  assert.ok(coordSpec.includes('High/Medium-Only Gate'))
  assert.ok(coordSpec.includes('Oscillation & Conflict Circuit Breaker'))
  assert.ok(coordSpec.includes('Round 2+ Convergence Lock'))

  // Devin active-run hook fires even when worker-start command is bare `devin` (without spec-devin.md in argv)
  assert.equal(hasActiveReviewForAgent(ws.workspaceId, 'devin'), true)
  const host = mockHost()
  host.respond('workspace.readContext', { workspaceId: ws.workspaceId, displayName: ws.displayName, branch: ws.branch, terminals: [] })
  host.respond('workspace.list', { workspaces: [{ id: ws.workspaceId, name: ws.displayName, kind: 'worktree', branch: ws.branch, path: proj, hostId: 'local' }], truncated: false })
  const worker = await mountWorker(main, { host })
  await worker.request('cr.setDevinLaunchHook', { enabled: false })
  const hookedDevin = await worker.hooks.fire('agent.launch.before', {
    agent: 'devin', workspaceId: ws.workspaceId, workspaceKind: 'worktree', command: 'devin', env: {}
  })
  assert.ok(hookedDevin.event.env.DEVIN_MODEL, 'Active ReviewDock run in workspace must auto-inject DEVIN_MODEL for orchestrated Devin worker')
  await worker.deactivate()

  // Simulate coordinator writing orchestration-run.json & dispatch-<agent>.out receipts -> sidebar reconciles dispatchId & workerMode
  fs.writeFileSync(path.join(status1.reportDir, 'orchestration-run.json'), JSON.stringify({ ok: true, result: { runId: 'run_orch_999' } }))
  fs.writeFileSync(path.join(status1.reportDir, 'dispatch-codex.out'), JSON.stringify({ ok: true, result: { dispatchId: 'ctx_codex_1', runId: 'run_orch_999', terminal: 'structworker_aaa', mode: 'structured' } }))
  fs.writeFileSync(path.join(status1.reportDir, 'dispatch-devin.out'), JSON.stringify({ ok: true, result: { dispatchId: 'ctx_devin_2', runId: 'run_orch_999', terminal: 'term_devin_bbb', mode: 'terminal' } }))
  const synced1 = reconcileRunStatus(run1.clientRequestId)!
  assert.equal(synced1.coordinator?.orchestrationRunId, 'run_orch_999')
  assert.equal(synced1.launched[0].dispatchId, 'ctx_codex_1')
  assert.equal(synced1.launched[0].workerMode, 'structured')
  assert.equal(synced1.launched[1].dispatchId, 'ctx_devin_2')
  assert.equal(synced1.launched[1].workerMode, 'terminal')

  // Simulate both Round 1 audit reports landing -> baseline cursor saved -> Round 1 fix is assigned to original session agent (`claude`)
  fs.writeFileSync(synced1.launched[0].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n```reviewdock-findings\n[{"severity":"high","file":"src/a.ts","line":1,"title":"Bad value in a.ts"}]\n```\n')
  fs.writeFileSync(synced1.launched[1].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":0,"medium":1,"low":0,"info":0} -->\n```reviewdock-findings\n[{"severity":"medium","file":"src/b.ts","line":1,"title":"Bad value in b.ts"}]\n```\n')
  fs.writeFileSync(path.join(synced1.reportDir, 'codex-cross-review.md'), '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n```reviewdock-cross-review\n{"round":1,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n')
  fs.writeFileSync(path.join(synced1.reportDir, 'devin-cross-review.md'), '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":0,"medium":1,"low":0,"info":0} -->\n```reviewdock-cross-review\n{"round":1,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n')
  fs.writeFileSync(path.join(synced1.reportDir, 'fix-plan.md'), '<!-- reviewdock-fix-plan {"round":1,"attempt":1,"fixer":"claude","targetIssueIds":["RD-001","RD-002"],"confirmers":["codex","devin"]} -->\nPlan.\n')
  fs.writeFileSync(path.join(synced1.reportDir, 'fix-plan-approval-codex.md'), '```reviewdock-fix-plan-approval\n{"round":1,"attempt":1,"reviewerSlotId":"codex","decision":"approved","summary":"OK"}\n```\n')
  fs.writeFileSync(path.join(synced1.reportDir, 'fix-plan-approval-devin.md'), '```reviewdock-fix-plan-approval\n{"round":1,"attempt":1,"reviewerSlotId":"devin","decision":"approved","summary":"OK"}\n```\n')
  const audited1 = reconcileRunStatus(run1.clientRequestId)!
  assert.equal(audited1.reportsComplete, true)
  assert.ok(fs.existsSync(path.join(audited1.reportDir, '.fix-tree-cursor.txt')))
  assert.equal(audited1.fixHandoff?.owner, 'originalSession')
  assert.equal(audited1.fixHandoff?.fixer, 'claude')
  assert.deepEqual(audited1.fixHandoff?.queue?.map(s => s.agent), ['claude'])
  assert.deepEqual(audited1.fixHandoff?.reReviewers, ['codex', 'devin'])

  // Original session agent (`claude`) fixes Round 1 issues -> fix-claude.patch captured and undoable
  fs.writeFileSync(path.join(proj, 'src', 'a.ts'), 'export const a = 42\n')
  fs.writeFileSync(path.join(audited1.reportDir, 'fix-summary-claude.md'), '<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":1,"changedFiles":["src/a.ts"],"testsPassed":true} -->\nFixed a.ts in original session\n')
  const afterOrigFix = reconcileRunStatus(run1.clientRequestId)!
  const origStep = afterOrigFix.fixHandoff?.queue?.find(s => s.agent === 'claude')!
  assert.equal(origStep.phase, 'fixed')
  assert.ok(origStep.patchPath && fs.existsSync(origStep.patchPath))
  assert.equal(afterOrigFix.fixHandoff?.phase, 'fixApplied')

  // Undoing original session's Round 1 patch reverts src/a.ts cleanly while keeping user's dirty.txt intact!
  const undoOrig = revertFixerPatch({ clientRequestId: run1.clientRequestId, agent: 'claude', uiLocale: 'zh' })
  assert.equal(undoOrig.reverted, true)
  assert.equal(fs.readFileSync(path.join(proj, 'src', 'a.ts'), 'utf8'), 'export const a = 1\n')
  assert.equal(fs.readFileSync(path.join(proj, 'dirty.txt'), 'utf8'), 'user dirty file\n')

  // Finalization releases supervised Round 1 workers and MUST NEVER close the user's reused focused conversation!
  const closed1 = (await finalizeRunLifecycle({ run: undoOrig.run, uiLocale: 'zh', execute: execFocused }))!
  assert.equal(calls1.filter(a => a[0] === 'terminal' && a[1] === 'close').length, 0, 'Must NEVER close reused user conversation')
  assert.equal(calls1.filter(a => a[0] === 'orchestration' && a[1] === 'worker-release').length, 2)
  assert.equal(closed1.sessionsClosedCount, 2)
  const summary1 = fs.readFileSync(closed1.summaryDocPath!, 'utf8')
  assert.ok(summary1.includes('复用当前对话') && summary1.includes('run_orch_999'))

  // 2a. Plain empty shell (`~`) + open active native Chat -> NEVER injects into empty shell; reuses the active native Chat via `orca agent send` (0 new tabs!)
  const calls2a: string[][] = []
  const execActiveChat = async (_bin: string, args: string[]) => {
    calls2a.push(args)
    if (args[0] === 'terminal' && args[1] === 'list') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            terminals: [{ handle: 'term_plain_zsh', ptyId: 'pz', title: '~', connected: true, writable: true, orphaned: false }],
            visualLayouts: [{ worktreeId: ws.workspaceId, root: { type: 'terminal', handle: 'term_plain_zsh', active: true } }]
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
              { kind: 'chat', agent: 'antigravity', state: 'done', orcaSessionId: 'chat-older', title: 'Old thread', updatedAt: 1000 },
              { kind: 'chat', agent: 'antigravity', state: 'done', orcaSessionId: 'chat-123', title: 'Current feature chat', updatedAt: 5000 },
              { kind: 'chat', agent: 'devin', state: 'working', orcaSessionId: 'chat-subworker', title: '[CR R1] repo (devin)', updatedAt: 9000 },
              { kind: 'chat', agent: 'codex', state: 'done', orcaSessionId: 'chat-old-coord', title: '协调项目代码审查', updatedAt: 8000 }
            ]
          }
        }),
        stderr: ''
      }
    }
    if (args[0] === 'worktree' && args[1] === 'ps') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            worktrees: [{
              worktreeId: ws.workspaceId,
              path: proj,
              agents: [
                { orcaSessionId: 'chat-older', parentPaneKey: null, agentType: 'antigravity', conversationName: 'Old thread', updatedAt: 1000, activity: { listed: false, sortAt: 1000 } },
                { orcaSessionId: 'chat-123', parentPaneKey: null, agentType: 'antigravity', conversationName: 'Current feature chat', updatedAt: 5000, activity: { listed: true, sortAt: 5000 } },
                { orcaSessionId: 'chat-subworker', parentPaneKey: 'structured-agent-session-chat-old-coord:1', agentType: 'devin', taskTitle: '[CR R1] repo (devin)', updatedAt: 9000, activity: { listed: true, childOf: 'structured-agent-session-chat-old-coord:1', sortAt: 9000 } },
                { orcaSessionId: 'chat-old-coord', parentPaneKey: null, agentType: 'codex', conversationName: '协调项目代码审查', updatedAt: 8000, activity: { listed: false, sortAt: 8000 } }
              ]
            }]
          }
        }),
        stderr: ''
      }
    }
    if (args[0] === 'agent' && args[1] === 'send') {
      return {
        stdout: JSON.stringify({ ok: true, result: { status: 'accepted', receipt: { orcaSessionId: 'chat-123', requestId: 'req-chat-1', delivery: 'handed_to_agent' } } }),
        stderr: ''
      }
    }
    return { stdout: JSON.stringify({ ok: true }), stderr: '' }
  }
  const run2a = runMultiAgentReview({ workspace: ws, config: cfg, catalog, clientRequestId: randomUUID(), resetRound: true, execute: execActiveChat })
  await tick()
  const status2a = reconcileRunStatus(run2a.clientRequestId)!
  assert.equal(calls2a.filter(a => a[0] === 'terminal' && a[1] === 'send').length, 0, 'Must NEVER send prompt into a plain empty shell')
  assert.equal(calls2a.filter(a => a[0] === 'agent' && a[1] === 'launch').length, 0, 'Must open ZERO new tabs when active native Chat is reused')
  const chatSends = calls2a.filter(a => a[0] === 'agent' && a[1] === 'send')
  assert.equal(chatSends.length, 1, '只向唯一可确认的顶层聊天投递')
  assert.equal(chatSends[0][chatSends[0].indexOf('--id') + 1], 'orca_session_id:chat-123')
  assert.equal(status2a.coordinator?.strategy, 'focused-chat')
  assert.equal(status2a.coordinator?.reusedExisting, true)
  assert.equal(status2a.coordinator?.launchSurface, 'chat')
  assert.equal(status2a.coordinator?.agent, 'antigravity')
  assert.equal(status2a.coordinator?.handle, 'orca_session_id:chat-123')

  // 2b. Older Orca without `agent send` (refuses/errors) -> NEVER touches empty shell; gracefully falls back to ONE coordinator session
  const calls2: string[][] = []
  const execChatFallback = async (_bin: string, args: string[]) => {
    calls2.push(args)
    if (args[0] === 'terminal' && args[1] === 'list') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            terminals: [{ handle: 'term_plain_zsh', ptyId: 'pz', title: '~', connected: true, writable: true, orphaned: false }],
            visualLayouts: [{ worktreeId: ws.workspaceId, root: { type: 'terminal', handle: 'term_plain_zsh', active: true } }]
          }
        }),
        stderr: ''
      }
    }
    if (args[0] === 'agent' && args[1] === 'list') {
      return {
        stdout: JSON.stringify({ ok: true, result: { agents: [{ kind: 'chat', agent: 'antigravity', state: 'done', orcaSessionId: 'chat-123' }] } }),
        stderr: ''
      }
    }
    if (args[0] === 'worktree' && args[1] === 'ps') {
      return { stdout: JSON.stringify({ ok: true, result: { worktrees: [{ worktreeId: ws.workspaceId, agents: [{ orcaSessionId: 'chat-123', activity: { listed: true } }] }] } }), stderr: '' }
    }
    if (args[0] === 'agent' && args[1] === 'send') {
      return {
        stdout: JSON.stringify({ ok: false, error: { code: 'incompatible_runtime', message: 'Host does not support agent send' } }),
        stderr: ''
      }
    }
    if (args[0] === 'agent' && args[1] === 'launch') {
      return { stdout: JSON.stringify({ ok: true, result: { outcome: { kind: 'structured', handle: 'orca_session_id:coord-chat-1' }, prompt: { outcome: 'journaled' }, operationId: 'op-coord' } }), stderr: '' }
    }
    if (args[0] === 'orchestration' && args[1] === 'worker-stop') {
      return { stdout: JSON.stringify({ ok: true, result: { stopped: true } }), stderr: '' }
    }
    return { stdout: JSON.stringify({ ok: true }), stderr: '' }
  }
  const run2 = runMultiAgentReview({ workspace: ws, config: cfg, catalog, clientRequestId: randomUUID(), resetRound: true, execute: execChatFallback })
  await tick()
  const status2 = reconcileRunStatus(run2.clientRequestId)!
  assert.equal(calls2.filter(a => a[0] === 'agent' && a[1] === 'send').length, 1)
  assert.equal(calls2.filter(a => a[0] === 'terminal' && a[1] === 'send').length, 0, 'Must NEVER send prompt into a plain empty shell')
  const launches2 = calls2.filter(a => a[0] === 'agent' && a[1] === 'launch')
  assert.equal(launches2.length, 1, 'Fallback opens exactly ONE coordinator session when agent send is unsupported')
  assert.equal(launches2[0].includes('--surface'), false, 'Coordinator launch respects user Chat/CLI preference without forcing --surface terminal')
  assert.equal(status2.coordinator?.strategy, 'launched-session')
  assert.equal(status2.coordinator?.reusedExisting, false)
  assert.equal(status2.coordinator?.note, 'native-chat-fallback')

  // 3. Stopping an orchestrated run with bound dispatchIds calls `orca orchestration worker-stop` cleanly
  fs.writeFileSync(path.join(status2.reportDir, 'dispatch-codex.out'), JSON.stringify({ ok: true, result: { dispatchId: 'ctx_stop_1', terminal: 'structworker_s1', mode: 'structured' } }))
  fs.writeFileSync(path.join(status2.reportDir, 'dispatch-devin.out'), JSON.stringify({ ok: true, result: { dispatchId: 'ctx_stop_2', terminal: 'term_s2', mode: 'terminal' } }))
  const readyToStop = reconcileRunStatus(run2.clientRequestId)!
  const stopRes = await stopActiveReview({ run: readyToStop, uiLocale: 'en', execute: execChatFallback })
  assert.deepEqual(stopRes.aborted.sort(), ['codex', 'devin'])
  const workerStopCalls = calls2.filter(a => a[0] === 'orchestration' && a[1] === 'worker-stop')
  assert.equal(workerStopCalls.length, 2)
  assert.ok(buildCoordinatorSpecMarkdown(status2, cfg, catalog, 'en').includes('worker-start'))
}))

test('orchestrated direct-fix lifecycle guards, follow-up convergence, stop paths, CJK dedup, and docs parity', async () => isolated(async dir => {
  const proj = path.join(dir, 'orch-guard-proj')
  fs.mkdirSync(path.join(proj, 'src'), { recursive: true })
  fs.writeFileSync(path.join(proj, 'src', 'x.ts'), 'export const x = 1\n')
  fs.writeFileSync(path.join(proj, 'src', 'y.ts'), 'export const y = 2\n')
  execFileSync('git', ['init', '-b', 'main'], { cwd: proj, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: proj, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: proj, stdio: 'ignore' })
  execFileSync('git', ['add', '.'], { cwd: proj, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: proj, stdio: 'ignore' })

  const ws = { workspaceId: 'wt-guard', path: proj, displayName: 'GuardProj', project: 'GuardProj', branch: 'main', kind: 'worktree' as const, hostId: 'local' }
  const catalog = discoverCatalog(true)
  const cfg = createDefaultConfig()
  cfg.reviewers = ['codex', 'devin', 'claude']
  cfg.defaultAgent = 'codex'
  cfg.reviewPolicy.maxRounds = 3
  cfg.reviewPolicy.allowDirectFixAndReReview = true
  cfg.reviewPolicy.fixWithReviewer = true
  cfg.reviewPolicy.autoCloseCompletedSessions = true

  const calls: string[][] = []
  const execFallbackTermCoord = async (_bin: string, args: string[]) => {
    calls.push(args)
    if (args[0] === 'terminal' && args[1] === 'list') {
      return { stdout: JSON.stringify({ ok: true, result: { terminals: [], visualLayouts: [] } }), stderr: '' }
    }
    if (args[0] === 'agent' && args[1] === 'list') {
      return { stdout: JSON.stringify({ ok: true, result: { agents: [] } }), stderr: '' }
    }
    if (args[0] === 'agent' && args[1] === 'launch') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: { outcome: { kind: 'terminal', handle: 'term_coord_fallback' }, prompt: { outcome: 'delivered' }, operationId: 'op-c1' }
        }),
        stderr: ''
      }
    }
    return { stdout: JSON.stringify({ ok: true }), stderr: '' }
  }

  // Medium 4: Baseline cursor is captured immediately at run creation before any polling race
  const run = runMultiAgentReview({ workspace: ws, config: cfg, catalog, clientRequestId: randomUUID(), uiLocale: 'zh', execute: execFallbackTermCoord })
  assert.ok(fs.existsSync(path.join(run.reportDir, '.fix-tree-cursor.txt')), 'Baseline tree cursor must exist immediately on orchestrated direct-fix start')
  await tick()

  // Spec checks: Coordinator brief enforces Single-Author High/Medium-only gate, Convergence Lock, & Round R+1 report-dir convention
  const specMd = buildCoordinatorSpecMarkdown(reconcileRunStatus(run.clientRequestId)!, cfg, catalog, 'en')
  assert.ok(specMd.includes('High/Medium-Only Gate'), 'Coordinator spec must enforce High/Medium-only fix gate')
  assert.ok(specMd.includes('Round 2+ Convergence Lock'), 'Coordinator spec must require Round 2+ Convergence Lock')
  assert.ok(specMd.includes('<UTC-compact-timestamp>-r2'), 'Coordinator spec must document deterministic Round R+1 bucket directory convention')

  fs.writeFileSync(path.join(run.reportDir, 'dispatch-codex.out'), JSON.stringify({ ok: true, result: { dispatchId: 'ctx_g_codex', terminal: 'structworker_1', mode: 'structured' } }))
  fs.writeFileSync(path.join(run.reportDir, 'dispatch-devin.out'), JSON.stringify({ ok: true, result: { dispatchId: 'ctx_g_devin', terminal: 'term_g_devin', mode: 'terminal' } }))
  fs.writeFileSync(path.join(run.reportDir, 'dispatch-claude.out'), JSON.stringify({ ok: true, result: { dispatchId: 'ctx_g_claude', terminal: 'structworker_3', mode: 'structured' } }))

  // Round 1 reports land: codex (High), devin (Low -> advisory only, NEVER triggers fix!), claude (PASS)
  // Also simulate coordinator (`codex`) modifying src/x.ts BEFORE the first getRunStatus poll to prove pre-captured cursor catches the diff!
  fs.writeFileSync(run.launched[0].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n')
  fs.writeFileSync(run.launched[1].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"PASS_WITH_NOTES","high":0,"medium":0,"low":1,"info":0} -->\n')
  fs.writeFileSync(run.launched[2].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\n')
  for (const s of ['codex', 'devin', 'claude']) {
    fs.writeFileSync(path.join(run.reportDir, `${s}-cross-review.md`), '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\n```reviewdock-cross-review\n{"round":1,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n')
  }
  fs.writeFileSync(path.join(proj, 'src', 'x.ts'), 'export const x = 100\n')

  // High 1: Mid-run finalization right after R1 reports land pre-inits reviewer-fixer fixHandoff (`codex`), releases read-only peer audit workers, and keeps fallback coordinator open!
  const midSettled = (await finalizeRunLifecycle({ run, uiLocale: 'zh', execute: execFallbackTermCoord }))!
  assert.equal(midSettled.fixHandoff?.phase, 'fixing')
  assert.equal(midSettled.fixHandoff?.fixerRole, 'reviewer')
  assert.equal(midSettled.fixHandoff?.fixer, 'codex')
  assert.deepEqual(midSettled.fixHandoff?.queue?.map(s => `${s.agent}:${s.phase}`), ['codex:fixing'])
  const releasedAtAudit = calls.filter(a => a[0] === 'orchestration' && a[1] === 'worker-release').map(a => a[a.indexOf('--dispatch') + 1]).sort()
  assert.deepEqual(releasedAtAudit, ['ctx_g_claude', 'ctx_g_devin'], 'Peer audit workers release cleanly while designated reviewer-fixer stays pending/active')
  assert.equal(calls.filter(a => a[0] === 'terminal' && a[1] === 'close').length, 0, 'Fallback coordinator MUST NOT close while single-author fix is pending/active')

  // Single author (`codex`) finishes minimal fix -> patch captured despite pre-poll edit -> phase becomes fixApplied while awaiting R2 verification
  fs.writeFileSync(path.join(run.reportDir, 'fix-summary-codex.md'), '<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":1,"changedFiles":["src/x.ts"],"testsPassed":true} -->\nFixed x.ts\n')
  const afterBothFixed = (await finalizeRunLifecycle({ run, uiLocale: 'zh', execute: execFallbackTermCoord }))!
  const codexStep = afterBothFixed.fixHandoff?.queue?.find(s => s.agent === 'codex')!
  assert.ok(codexStep.patchPath && fs.existsSync(codexStep.patchPath), 'Pre-captured cursor must preserve single-author patch even under pre-poll edits')
  assert.equal(afterBothFixed.fixHandoff?.phase, 'fixApplied')
  const midQueueSnapshot = structuredClone(midSettled)
  assert.equal(calls.filter(a => a[0] === 'terminal' && a[1] === 'close').length, 0, 'Fallback coordinator MUST stay open during fixApplied handoff to R2')

  // High 2: Coordinator creates Round 2 cross-review directory in bucket -> Round 1 transitions to reReviewTriggered and isRunActive converges to false!
  const r2Dir = path.join(path.dirname(run.reportDir), '20990101T000000Z-r2')
  fs.mkdirSync(r2Dir, { recursive: true })
  fs.writeFileSync(
    path.join(r2Dir, 'spec-claude.md'),
    `# claude Cross-Review (Round 2 / 3)\n\nProject directory: ${proj}\nExpected reviewers: claude\n`
  )
  const r1AfterR2Start = (await finalizeRunLifecycle({ run, uiLocale: 'zh', execute: execFallbackTermCoord }))!
  assert.equal(r1AfterR2Start.fixHandoff?.phase, 'reReviewTriggered')
  assert.equal(r1AfterR2Start.fixHandoff?.nextRunId, '20990101T000000Z-r2')
  assert.equal(isRunActive(r1AfterR2Start), false, 'Round 1 must converge to inactive once Round 2 directory exists')
  assert.equal(calls.filter(a => a[0] === 'terminal' && a[1] === 'close').length, 0, 'Fallback coordinator stays open while Round 2 is still running')

  // Round 2 cross-review report lands clean PASS -> Fallback coordinator stays open to display final results!
  fs.writeFileSync(path.join(r2Dir, 'claude-review.md'), '<!-- reviewdock-summary {"round":2,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nClean!\n')
  const r1Final = (await finalizeRunLifecycle({ run, uiLocale: 'zh', execute: execFallbackTermCoord }))!
  assert.ok(r1Final.coordinator, 'Coordinator info must be preserved')
  assert.equal(calls.some(a => a[0] === 'terminal' && a[1] === 'close' && a.includes('term_coord_fallback')), false)
  fs.rmSync(r2Dir, { recursive: true, force: true })

  // Medium 3 (part A): Stopping during an active queued fixer resolves its dispatchId from launched and calls worker-stop
  const queuedDevinStopRun = structuredClone(midQueueSnapshot)
  queuedDevinStopRun.fixHandoff = {
    mode: 'multiAgentCrossReview',
    fixerRole: 'reviewer',
    fixer: 'devin',
    reReviewers: ['codex', 'claude'],
    phase: 'fixing',
    startedAt: Date.now(),
    reportPath: path.join(run.reportDir, 'fix-summary-devin.md'),
    queue: [
      { agent: 'codex', role: 'reviewer', phase: 'fixed', reportPath: path.join(run.reportDir, 'fix-summary-codex.md') },
      { agent: 'devin', role: 'reviewer', phase: 'fixing', reportPath: path.join(run.reportDir, 'fix-summary-devin.md') }
    ]
  }
  const stopProbeCalls: string[][] = []
  const stopProbeRes = await stopActiveReview({
    run: queuedDevinStopRun,
    uiLocale: 'zh',
    execute: async (_b, args) => { stopProbeCalls.push(args); return { stdout: JSON.stringify({ ok: true }), stderr: '' } }
  })
  assert.ok(stopProbeRes.aborted.includes('devin'), 'Stopping mid-queue self-fix must worker-stop active queued fixer')
  assert.equal(stopProbeCalls.some(a => a[0] === 'orchestration' && a[1] === 'worker-stop' && a.includes('ctx_g_devin')), true)

  // Legacy compat: a single-fixer orchestrated run stored pre-gate (reviewer fix, no peer slots)
  // still converges straight to 'completed' (never stuck at fixApplied). New runs resolve to
  // reviewer-fix-needs-peer instead, so seed the old-style fixPlan.
  const singleCfg = structuredClone(cfg)
  singleCfg.reviewers = ['codex']
  const singleRun = runMultiAgentReview({
    workspace: ws,
    dispatchMode: 'orchestrated',
    config: singleCfg,
    catalog,
    clientRequestId: randomUUID(),
    resetRound: true,
    execute: execFallbackTermCoord
  })
  await tick()
  mutateRunMeta(singleRun.reportDir, (disk) => {
    disk.fixPlan = {
      executor: 'reviewer',
      agent: 'codex',
      reason: 'ok',
      autoFixRequested: true,
      fixWithReviewerRequested: true,
      hasIndependentReReview: false
    }
    return true
  })
  fs.writeFileSync(singleRun.launched[0].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n')
  fs.writeFileSync(path.join(singleRun.reportDir, 'fix-summary-codex.md'), '<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":1,"testsPassed":true} -->\nDone\n')
  const singleSettled = reconcileRunStatus(singleRun.clientRequestId)!
  assert.equal(singleSettled.fixHandoff?.phase, 'completed')
  assert.equal(isRunActive(singleSettled), false)

  // Medium 3 (part B): Structured chat coordinator (`orca_session_id:...`) receives `orchestration send` on Stop, and records failures if rejected
  const chatStopCalls: string[][] = []
  const chatCoordRun = structuredClone(singleSettled)
  chatCoordRun.launched[0].stage = 'promptDelivered'
  chatCoordRun.launched[0].status = 'accepted'
  delete chatCoordRun.launched[0].dispatchId
  delete chatCoordRun.launched[0].launchRef
  delete chatCoordRun.fixHandoff
  chatCoordRun.coordinator = {
    strategy: 'launched-session',
    reusedExisting: false,
    agent: 'codex',
    handle: 'orca_session_id:coord-structured-77',
    launchSurface: 'chat',
    specPath: path.join(singleRun.reportDir, 'coordinator-spec.md')
  }
  const chatStopOk = await stopActiveReview({
    run: chatCoordRun,
    uiLocale: 'zh',
    execute: async (_b, args) => { chatStopCalls.push(args); return { stdout: JSON.stringify({ ok: true, result: { status: 'accepted' } }), stderr: '' } }
  })
  assert.deepEqual(chatStopOk.notified, ['codex'])
  assert.equal(
    chatStopCalls.some(a => a[0] === 'agent' && a[1] === 'send' && a.includes('--now') && a.includes('orca_session_id:coord-structured-77')),
    true,
    'Stopping a chat coordinator must prefer `orca agent send --now`'
  )

  const chatStopFallbackCalls: string[][] = []
  const chatStopFallback = await stopActiveReview({
    run: chatCoordRun,
    uiLocale: 'zh',
    execute: async (_b, args) => {
      chatStopFallbackCalls.push(args)
      if (args[0] === 'agent' && args[1] === 'send') {
        return { stdout: JSON.stringify({ ok: false, error: { code: 'incompatible_runtime', message: 'older host' } }), stderr: '' }
      }
      return { stdout: JSON.stringify({ ok: true }), stderr: '' }
    }
  })
  assert.deepEqual(chatStopFallback.notified, ['codex'])
  assert.equal(
    chatStopFallbackCalls.some(a => a[0] === 'orchestration' && a[1] === 'send' && a.includes('orca_session_id:coord-structured-77')),
    true,
    'Older Orca without `agent send` must fall back cleanly to `orchestration send`'
  )

  const chatStopFail = await stopActiveReview({
    run: chatCoordRun,
    uiLocale: 'zh',
    execute: async (_b, args) => {
      if (args[0] === 'agent' && args[1] === 'list') return { stdout: JSON.stringify({ ok: true, result: { agents: [] } }), stderr: '' }
      return { stdout: JSON.stringify({ ok: false, error: { message: 'session offline' } }), stderr: '' }
    }
  })
  assert.equal(chatStopFail.failed.length, 1)
  assert.equal(chatStopFail.failed[0].agent, 'codex')

  // Low 6: CJK title tokenization & cross-agent fuzzy deduplication without spaces
  const cjkA = extractStructuredFindings(
    '```reviewdock-findings\n[{"severity":"high","file":"src/review-runner.ts","line":10,"title":"自动关闭会话（auto-close）：过早释放待自修子代理会话"}]\n```',
    'antigravity',
    proj
  )
  const cjkB = extractStructuredFindings(
    '```reviewdock-findings\n[{"severity":"medium","file":"src/review-runner.ts","line":88,"title":"自动关闭会话机制提前释放待自修子代理会话"},{"severity":"low","file":"src/review-runner.ts","line":200,"title":"增量补丁回滚路径缺少目录边界校验"}]\n```',
    'devin',
    proj
  )
  const cjkMerged = deduplicateFindings([...cjkA, ...cjkB])
  assert.equal(cjkMerged.length, 2, 'Semantically matching CJK titles on non-adjacent lines must merge while unrelated CJK findings stay distinct')
  assert.deepEqual(cjkMerged[0].sources.sort(), ['antigravity', 'devin'])
  assert.equal(cjkMerged[0].severity, 'high')

  // Low 7 + Wave 2: Root README & all 10 localized READMEs stay in sync on 5-tier scope (Full repo), workspaceProfiles, split fix/patch undo, strict cleanup, & DEVIN_MODEL hook
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const docsDir = path.join(repoRoot, 'docs')
  const docFiles = fs.readdirSync(docsDir).filter(f => /^README\..+\.md$/.test(f))
  assert.equal(docFiles.length, 10)
  const allReadmeTargets = [
    { label: 'README.md', fullPath: path.join(repoRoot, 'README.md') },
    ...docFiles.map(f => ({ label: `docs/${f}`, fullPath: path.join(docsDir, f) }))
  ]
  const stale4TierRe = /\b4-Tier\b|4\s*档|4\s*檔|4\s*段階|4단계|4-stufiger|4\s*niveles|4\s*niveaux|4\s*níveis|4\s*режима|4\s*Kademeli/i
  const manifestJson = JSON.parse(fs.readFileSync(path.join(repoRoot, 'orca-plugin.json'), 'utf8')) as {
    version?: string
    capabilities?: Array<{ kind?: string }>
  }
  const expectedSkillTag = `v${manifestJson.version ?? ''}`
  assert.match(expectedSkillTag, /^v\d+\.\d+\.\d+/, 'orca-plugin.json must have a valid semver version')
  const declaredCaps = new Set((manifestJson.capabilities ?? []).map(c => c.kind).filter((k): k is string => typeof k === 'string'))
  for (const requiredCap of ['workspace:read', 'workspace:write', 'agent:read', 'agent:launch', 'terminal:send']) {
    assert.equal(declaredCaps.has(requiredCap), true, `orca-plugin.json must declare capability ${requiredCap}`)
  }

  for (const target of allReadmeTargets) {
    const content = fs.readFileSync(target.fullPath, 'utf8')
    assert.equal(content.includes('devin -p'), false, `${target.label} must not contain stale devin -p CLI description`)
    assert.equal(stale4TierRe.test(content), false, `${target.label} must not contain stale 4-tier review scope wording`)
    assert.ok(content.includes('agent.launch.before') && content.includes('DEVIN_MODEL'), `${target.label} must document automatic DEVIN_MODEL hook`)
    assert.ok(content.includes('-c service_tier=priority'), `${target.label} must document Codex -c service_tier=priority terminal hook`)
    assert.ok(content.includes('Full repo'), `${target.label} must document Full repo scope`)
    assert.ok(content.includes('workspaceProfiles'), `${target.label} must document per-worktree workspaceProfiles`)
    assert.ok(content.includes('fix-origin.patch') && content.includes('fix-reviewer-'), `${target.label} must document role-named patch snapshots`)
    assert.ok(content.includes('rm --force') && content.includes('codex archive') && content.includes('--keep-open') && content.includes('STOPPED'), `${target.label} must document strict native cleanup, --keep-open, and STOPPED verdict`)
    for (const cap of ['workspace:read', 'workspace:write', 'agent:read', 'agent:launch', 'terminal:send']) {
      assert.ok(content.includes(cap), `${target.label} must document capability ${cap}`)
    }
    assert.ok(content.includes('sessions.db') && content.includes('~/.codex/sessions'), `${target.label} must disclose local sessions.db and ~/.codex/sessions reads`)
    assert.ok(
      content.includes('agent-model-catalog.db') &&
      content.includes('profile-state.db') &&
      content.includes('acp-messages') &&
      content.includes('devin models list'),
      `${target.label} must disclose local read-only caches and state files`
    )
    assert.ok(content.includes('devin acp') && content.includes('--model'), `${target.label} must accurately disclose devin acp DEVIN_MODEL hook behavior`)
    assert.ok(
      content.includes(`https://raw.githubusercontent.com/etheranl/reviewdock/${expectedSkillTag}/skills/cr/SKILL.md`),
      `${target.label} must pin /cr skill curl URL to ${expectedSkillTag}`
    )
    assert.equal(
      content.includes('https://raw.githubusercontent.com/etheranl/reviewdock/main/skills/cr/SKILL.md'),
      false,
      `${target.label} must not use unpinned main branch /cr skill curl URL`
    )
  }
}))

test('devin round-1 self-fix hardening: stale claim recovery, focused-shell rejection, lightweight devin probe, declared-file undo guard, trailing dispatch output, and dedup adjacency gate', async () => isolated(async dir => {
  const proj = path.join(dir, 'harden-repo')
  fs.mkdirSync(path.join(proj, 'src'), { recursive: true })
  const git = (...args: string[]) => execFileSync('git', args, { cwd: proj, encoding: 'utf8' }).trim()
  git('init', '-b', 'main')
  git('config', 'user.name', 'tester')
  git('config', 'user.email', 'tester@example.com')
  fs.writeFileSync(path.join(proj, 'src', 'a.ts'), 'export const a = 1\n')
  fs.writeFileSync(path.join(proj, 'src', 'b.ts'), 'export const b = 2\n')
  git('add', '.')
  git('commit', '-m', 'init')

  const ws = { workspaceId: 'id:harden::' + proj, path: proj, displayName: 'harden-repo', project: 'harden-repo', branch: 'main', kind: 'worktree' as const, hostId: 'local' }
  const catalog = discoverCatalog(true)

  // ── M2: a focused PLAIN SHELL whose title happens to contain an agent token must never
  //        be treated as an agent session or injected with the coordinator prompt ──
  const launchStub = (handle: string) => JSON.stringify({ ok: true, result: { outcome: { kind: 'structured', handle }, prompt: { outcome: 'journaled' }, operationId: 'op' } })
  for (const title of ['~/pi', 'cursor', 'claude']) {
    const calls: string[][] = []
    const termHandle = 'term_shell_' + title.replace(/[^a-z]/g, '')
    const execShell = async (_bin: string, args: string[]) => {
      calls.push(args)
      if (args[0] === 'terminal' && args[1] === 'list') {
        return { stdout: JSON.stringify({ ok: true, result: {
          terminals: [{ handle: termHandle, ptyId: 'ps', title, connected: true, writable: true, orphaned: false }],
          visualLayouts: [{ worktreeId: ws.workspaceId, root: { type: 'terminal', handle: termHandle, active: true } }]
        } }), stderr: '' }
      }
      if (args[0] === 'agent' && args[1] === 'list') {
        return { stdout: JSON.stringify({ ok: true, result: { agents: [] } }), stderr: '' }
      }
      if (args[0] === 'agent' && args[1] === 'launch') {
        return { stdout: launchStub('orca_session_id:coord-' + termHandle), stderr: '' }
      }
      return { stdout: JSON.stringify({ ok: true }), stderr: '' }
    }
    const cfg = createDefaultConfig()
    cfg.reviewers = ['codex', 'devin']
    const run = runMultiAgentReview({ workspace: ws, config: cfg, catalog, clientRequestId: randomUUID(), execute: execShell })
    await tick()
    const st = reconcileRunStatus(run.clientRequestId)!
    assert.equal(calls.filter(a => a[0] === 'terminal' && a[1] === 'send').length, 0, `plain shell titled '${title}' must NEVER receive a coordinator prompt`)
    assert.equal(calls.filter(a => a[0] === 'agent' && a[1] === 'launch').length, 1, `shell titled '${title}' must fall back to one coordinator launch`)
    assert.equal(st.coordinator?.strategy, 'launched-session')
  }

  // M2b: a single terminal-agent entry that does NOT corroborate the sole shell terminal
  //      (stale/dead handle) must not let the shell be guessed as the agent either.
  let orchRunForL3: string | undefined
  {
    const calls: string[][] = []
    const execStale = async (_bin: string, args: string[]) => {
      calls.push(args)
      if (args[0] === 'terminal' && args[1] === 'list') {
        return { stdout: JSON.stringify({ ok: true, result: {
          terminals: [{ handle: 'term_user_shell', ptyId: 'pz', title: '~/work', connected: true, writable: true, orphaned: false }],
          visualLayouts: [{ worktreeId: ws.workspaceId, root: { type: 'terminal', handle: 'term_user_shell', active: true } }]
        } }), stderr: '' }
      }
      if (args[0] === 'agent' && args[1] === 'list') {
        return { stdout: JSON.stringify({ ok: true, result: { agents: [{ kind: 'terminal', agent: 'claude', state: 'running', terminalHandle: 'term_dead_agent' }] } }), stderr: '' }
      }
      if (args[0] === 'agent' && args[1] === 'launch') {
        return { stdout: launchStub('orca_session_id:coord-stale'), stderr: '' }
      }
      return { stdout: JSON.stringify({ ok: true }), stderr: '' }
    }
    const cfg = createDefaultConfig()
    cfg.reviewers = ['codex', 'devin']
    const run = runMultiAgentReview({ workspace: ws, config: cfg, catalog, clientRequestId: randomUUID(), execute: execStale })
    await tick()
    assert.equal(calls.filter(a => a[0] === 'terminal' && a[1] === 'send').length, 0, 'uncorroborated agent entry must not let a shell be reused')
    assert.equal(calls.filter(a => a[0] === 'agent' && a[1] === 'launch').length, 1)
    orchRunForL3 = run.clientRequestId
  }

  // M2c (regression guard): a corroborated terminal agent (paneKey -> ptyId) is still reused.
  {
    const calls: string[][] = []
    const execOk = async (_bin: string, args: string[]) => {
      calls.push(args)
      if (args[0] === 'terminal' && args[1] === 'list') {
        return { stdout: JSON.stringify({ ok: true, result: {
          terminals: [{ handle: 'term_real_agent', ptyId: 'pty999', title: 'agent', connected: true, writable: true, orphaned: false }],
          visualLayouts: [{ worktreeId: ws.workspaceId, root: { type: 'terminal', handle: 'term_real_agent', active: true } }]
        } }), stderr: '' }
      }
      if (args[0] === 'agent' && args[1] === 'list') {
        return { stdout: JSON.stringify({ ok: true, result: { agents: [{ kind: 'terminal', agent: 'claude', state: 'idle', paneKey: 'pane-pty999-leaf' }] } }), stderr: '' }
      }
      if (args[0] === 'terminal' && args[1] === 'send') {
        return { stdout: JSON.stringify({ ok: true, result: { send: { accepted: true } } }), stderr: '' }
      }
      return { stdout: JSON.stringify({ ok: true }), stderr: '' }
    }
    const cfg = createDefaultConfig()
    cfg.reviewers = ['codex', 'devin']
    runMultiAgentReview({ workspace: ws, config: cfg, catalog, clientRequestId: randomUUID(), execute: execOk })
    await tick()
    const sendCalls = calls.filter(a => a[0] === 'terminal' && a[1] === 'send')
    assert.equal(sendCalls.length, 1, 'corroborated agent terminal is still reused')
    assert.equal(calls.filter(a => a[0] === 'agent' && a[1] === 'launch').length, 0)
  }

  // ── Direct multi-agent run for M1 / M3 / M4 / L3 ──
  const multiCfg = createDefaultConfig()
  multiCfg.reviewers = ['codex', 'devin']
  multiCfg.reviewPolicy.allowDirectFixAndReReview = true
  multiCfg.reviewPolicy.fixWithReviewer = true
  multiCfg.reviewPolicy.maxRounds = 10
  const calls: string[][] = []
  let seq = 0
  const execMock = async (_bin: string, args: string[]) => {
    calls.push(args)
    if (args[0] === 'orchestration') {
      return { stdout: JSON.stringify({ ok: true, result: { delivered: true, released: true, stopped: true } }), stderr: '' }
    }
    if (args[0] === 'terminal' && args[1] === 'close') {
      return { stdout: JSON.stringify({ ok: true, result: { closed: true } }), stderr: '' }
    }
    const id = `orca_session_id:hr-${++seq}`
    return { stdout: JSON.stringify({ ok: true, result: { outcome: { kind: 'structured', handle: id }, prompt: { outcome: 'journaled' }, operationId: `op-${seq}`, dispatchId: `dispatch-${seq}` } }), stderr: '' }
  }

  const r1 = runMultiAgentReview({ workspace: ws, config: multiCfg, catalog, clientRequestId: randomUUID(), dispatchMode: 'direct', execute: execMock })
  await tick()
  const launches = () => calls.filter(a => a[0] === 'agent' && a[1] === 'launch')
  assert.equal(launches().length, 2)

  // M3: lightweight workspace-activity probe stays correct without full reconciliation
  assert.equal(hasActiveReviewForAgent(ws.workspaceId, 'devin'), true)
  fs.writeFileSync(r1.launched[0].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n')
  fs.writeFileSync(r1.launched[1].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":0,"medium":1,"low":0,"info":0} -->\n')
  assert.equal(hasActiveReviewForAgent(ws.workspaceId, 'devin'), false, 'devin item must be inactive once its report exists on disk')
  assert.equal(hasActiveReviewForAgent(ws.workspaceId, 'codex'), false)

  // M4/M7 fail-closed Undo in orchestrated production path:
  // (a) summary WITHOUT changedFiles refuses Undo; (b) patch touching undeclared files refuses Undo.
  const orchFixRun = await new Promise<CrReviewLaunchResult>(resolve =>
    runMultiAgentReview({
      workspace: ws,
      config: multiCfg,
      catalog,
      clientRequestId: randomUUID(),
      dispatchMode: 'orchestrated',
      resetRound: true,
      onSettled: resolve,
      execute: async (_bin, args) => {
        if (args[0] === 'terminal' && args[1] === 'list') return { stdout: JSON.stringify({ ok: true, result: { terminals: [], visualLayouts: [] } }), stderr: '' }
        if (args[0] === 'agent' && args[1] === 'list') return { stdout: JSON.stringify({ ok: true, result: { agents: [] } }), stderr: '' }
        return execMock(_bin, args)
      }
    })
  )
  fs.writeFileSync(orchFixRun.launched[0].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n')
  fs.writeFileSync(orchFixRun.launched[1].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":0,"medium":1,"low":0,"info":0} -->\n')
  fs.writeFileSync(path.join(orchFixRun.reportDir, 'codex-cross-review.md'), '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n```reviewdock-cross-review\n{"round":1,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n')
  fs.writeFileSync(path.join(orchFixRun.reportDir, 'devin-cross-review.md'), '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":0,"medium":1,"low":0,"info":0} -->\n```reviewdock-cross-review\n{"round":1,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n')
  const orchFixing = reconcileRunStatus(orchFixRun.clientRequestId)!
  assert.equal(orchFixing.fixHandoff?.phase, 'fixing')

  // Codex fixes src/a.ts WITHOUT declaring changedFiles -> M7 fail-closed refuses Undo
  fs.writeFileSync(path.join(proj, 'src', 'a.ts'), 'export const a = 42\n')
  fs.writeFileSync(path.join(orchFixRun.reportDir, 'fix-summary-codex.md'), '<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":1,"testsPassed":true} -->\nDone.\n')
  const afterCodexFix = reconcileRunStatus(orchFixRun.clientRequestId)!
  const cStep = afterCodexFix.fixHandoff!.queue!.find(s => s.agent === 'codex')!
  assert.ok(cStep.patchPath && Array.isArray(cStep.patchFiles) && cStep.patchFiles.includes('src/a.ts'))
  const undoCodex = revertFixerPatch({ clientRequestId: orchFixRun.clientRequestId, agent: 'codex' })
  assert.equal(undoCodex.reverted, false)
  assert.match(undoCodex.error || '', /changedFiles|fail-closed/i)
  assert.equal(fs.readFileSync(path.join(proj, 'src', 'a.ts'), 'utf8'), 'export const a = 42\n')

  // Devin declares only src/b.ts while user-edit.txt also changed -> M4 refuses Undo naming user-edit.txt
  fs.writeFileSync(path.join(proj, 'src', 'b.ts'), 'export const b = 99\n')
  fs.writeFileSync(path.join(proj, 'user-edit.txt'), 'unrelated user edit\n')
  fs.writeFileSync(path.join(orchFixRun.reportDir, 'fix-summary-devin.md'), '<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":1,"changedFiles":["src/b.ts"],"testsPassed":true} -->\nDone.\n')
  const applied = reconcileRunStatus(orchFixRun.clientRequestId)!
  const dStep = applied.fixHandoff!.queue!.find(s => s.agent === 'devin')!
  assert.equal(dStep.phase, 'fixed')
  assert.deepEqual(dStep.changedFiles, ['src/b.ts'])
  assert.ok(dStep.patchPath && fs.existsSync(dStep.patchPath))
  assert.ok(dStep.patchFiles!.includes('src/b.ts') && dStep.patchFiles!.includes('user-edit.txt'))
  const undoDevin = revertFixerPatch({ clientRequestId: orchFixRun.clientRequestId, agent: 'devin' })
  assert.equal(undoDevin.reverted, false)
  assert.ok((undoDevin.error || '').includes('user-edit.txt'), 'refusal must name the undeclared file')
  assert.equal(fs.readFileSync(path.join(proj, 'user-edit.txt'), 'utf8'), 'unrelated user edit\n', 'unrelated edit must NOT be reverted')

  // L3: dispatch-<agent>.out containing trailing log output still reconciles dispatchId.
  const orchSt = reconcileRunStatus(orchRunForL3!)!
  fs.writeFileSync(path.join(orchSt.reportDir, 'dispatch-codex.out'), JSON.stringify({ ok: true, result: { dispatchId: 'ctx_trail_1', runId: 'run_trail', terminal: 'term_x1', mode: 'terminal' } }) + '\nwarning: worker-start emitted a deprecation notice\n')
  const synced = reconcileRunStatus(orchRunForL3!)!
  assert.equal(synced.launched.find(x => x.agent === 'codex')?.dispatchId, 'ctx_trail_1', 'dispatch receipt must parse despite trailing output')

  // L1: coordinator spec extracts RUN_ID from orchestration-run.json and binds every worker-start to it.
  const coordSpec = buildCoordinatorSpecMarkdown(synced, multiCfg, catalog, 'en')
  assert.ok(coordSpec.includes('"runId"') && coordSpec.includes('sed -En'), 'spec must extract RUN_ID from orchestration-run.json')
  const runFlagExpr = '${RUN_ID:+--run} ${RUN_ID:+"$RUN_ID"}'
  assert.ok(coordSpec.includes(runFlagExpr), 'every worker-start must bind to the created Orchestration Run')
  assert.ok(!coordSpec.includes('${RUN_ID:+--run "$RUN_ID"}'), 'must not emit single-word zsh-incompatible RUN_ID expansion')

  // Real shell execution regression check: verify the emitted RUN_ID expansion splits into two args in sh and zsh.
  const workerStartLines = coordSpec.split('\n').filter(line => line.includes('orchestration worker-start'))
  assert.ok(workerStartLines.length >= 2, 'coordinator spec must emit a worker-start line for every reviewer')
  const extractedSnippets = workerStartLines.map(line => {
    const m = line.match(/--json\s+(.+?)\s+>'/)
    assert.ok(m && m[1], `coordinator spec worker-start line missing RUN_ID expansion: ${line}`)
    return m[1].trim()
  })
  for (const snippet of extractedSnippets) {
    assert.equal(snippet, runFlagExpr, 'every worker-start line must use zsh-safe RUN_ID expansion')
  }
  const zshBin = fs.existsSync('/bin/zsh')
    ? '/bin/zsh'
    : (() => {
        try {
          return execFileSync('sh', ['-c', 'command -v zsh'], { encoding: 'utf8' }).trim() || null
        } catch {
          return null
        }
      })()
  if (process.platform === 'darwin') {
    assert.ok(zshBin, 'macOS must resolve zsh to verify default zsh word-splitting behavior')
  }
  const expansionShells: Array<{ name: string; bin: string; flags: string[] }> = [
    { name: 'sh', bin: 'sh', flags: ['-c'] },
    ...(zshBin ? [{ name: 'zsh', bin: zshBin, flags: ['-f', '-c'] }] : [])
  ]
  const evalRunFlagArgs = (shell: { bin: string; flags: string[] }, snippet: string, runId: string | undefined): string[] => {
    const script = runId === undefined
      ? `emit() { for a in "$@"; do printf '%s\\0' "$a"; done; }; unset RUN_ID; emit ${snippet}`
      : `emit() { for a in "$@"; do printf '%s\\0' "$a"; done; }; RUN_ID="$1"; emit ${snippet}`
    const argv = runId === undefined ? [...shell.flags, script] : [...shell.flags, script, 'verify-run-flag', runId]
    const raw = execFileSync(shell.bin, argv, { encoding: 'utf8' })
    if (raw === '') return []
    assert.ok(raw.endsWith('\0'), 'NUL-delimited shell argv probe output must end with NUL')
    return raw.slice(0, -1).split('\0')
  }
  for (const shell of expansionShells) {
    assert.deepEqual(
      evalRunFlagArgs(shell, extractedSnippets[0], 'run_5085753cd2c7'),
      ['--run', 'run_5085753cd2c7'],
      `${shell.name} must expand RUN_ID into two separate args instead of one merged "--run <id>" arg`
    )
    assert.deepEqual(
      evalRunFlagArgs(shell, extractedSnippets[0], ''),
      [],
      `${shell.name} must omit RUN_ID args when RUN_ID is empty`
    )
    assert.deepEqual(
      evalRunFlagArgs(shell, extractedSnippets[0], undefined),
      [],
      `${shell.name} must omit RUN_ID args when RUN_ID is unset`
    )
  }

  // L2: same-file adjacent-line findings only merge when titles share some overlap.
  const mkFinding = (file: string, line: number, title: string, src: 'codex' | 'devin') => ({
    id: 'f', severity: 'medium' as const, file, line, title, sources: [src], status: 'open' as const
  })
  const distinct = deduplicateFindings([
    mkFinding('src/a.ts', 10, 'Missing null check in parser', 'codex'),
    mkFinding('src/a.ts', 12, 'Off-by-one error in tokenizer loop', 'devin')
  ])
  assert.equal(distinct.length, 2, 'distinct defects at adjacent lines must NOT merge')
  const sameDefect = deduplicateFindings([
    mkFinding('src/a.ts', 10, 'Missing null check in parser', 'codex'),
    mkFinding('src/a.ts', 12, 'Missing null check in parser entry', 'devin')
  ])
  assert.equal(sameDefect.length, 1, 'reworded report of the same defect at adjacent lines still merges')

  // Optional polish: extensionless top-level files resolve only when they exist on disk.
  fs.writeFileSync(path.join(proj, 'Makefile'), 'all:\n\ttrue\n')
  const ext = extractStructuredFindings('```reviewdock-findings\n[{"severity":"low","file":"Makefile","line":1,"title":"Missing phony declaration"}]\n```', 'codex', proj)
  assert.equal(ext[0]?.file, 'Makefile', 'existing extensionless file must be accepted')
  const ghost = extractStructuredFindings('```reviewdock-findings\n[{"severity":"low","file":"nonexistentfile","line":1,"title":"Bogus path token"}]\n```', 'codex', proj)
  assert.equal(ghost[0]?.file, undefined, 'nonexistent extensionless token must still be rejected')
}))

test('antigravity round-2 self-fix: orchestrated Round 2+ external lifecycle/summary/dedup/coordinator close, non-ASCII & deleted-Makefile undo guards, and pre-reconcile/R2 devin hook', async () => isolated(async dir => {
  const proj = path.join(dir, 'r2-repo')
  fs.mkdirSync(path.join(proj, 'src'), { recursive: true })
  fs.mkdirSync(path.join(proj, '文档'), { recursive: true })
  const git = (...args: string[]) => execFileSync('git', args, { cwd: proj, encoding: 'utf8' }).trim()
  git('init', '-b', 'main')
  git('config', 'user.name', 'tester')
  git('config', 'user.email', 'tester@example.com')
  fs.writeFileSync(path.join(proj, 'src', 'a.ts'), 'export const a = 1\n')
  fs.writeFileSync(path.join(proj, 'Makefile'), 'build:\n\techo ok\n')
  git('add', '.')
  git('commit', '-m', 'init')

  const ws = { workspaceId: 'id:r2::' + proj, path: proj, displayName: 'r2-repo', project: 'r2-repo', branch: 'main', kind: 'worktree' as const, hostId: 'local' }
  const catalog = discoverCatalog(true)

  // Mock Orca CLI binary for full worker-mounted end-to-end verification (cr.getLatestRun / cr.stopReview / agent.launch.before)
  const cliLogPath = path.join(dir, 'r2-cli-calls.jsonl')
  fs.writeFileSync(process.env.CR_MODEL_SWITCHER_ORCA_BIN!, `#!/usr/bin/env python3
import json, sys
args = sys.argv[1:]
with open(${JSON.stringify(cliLogPath)}, 'a', encoding='utf-8') as f:
  f.write(json.dumps(args) + '\\n')
if args[:2] == ['terminal', 'list']:
  print(json.dumps({'ok': True, 'result': {'terminals': [], 'visualLayouts': []}}))
elif args[:2] == ['agent', 'list']:
  print(json.dumps({'ok': True, 'result': {'agents': []}}))
elif args[:2] == ['agent', 'launch']:
  print(json.dumps({'ok': True, 'result': {'outcome': {'kind': 'terminal', 'handle': 'term_coord_r2e2e'}, 'prompt': {'outcome': 'handed-to-terminal'}, 'operationId': 'op-r2-coord'}}))
elif args[:2] == ['orchestration', 'worker-show']:
  print(json.dumps({'ok': True, 'result': {'state': 'running', 'liveness': 'live'}}))
elif args[:2] == ['orchestration', 'worker-release']:
  print(json.dumps({'ok': True, 'result': {'released': True}}))
elif args[:2] == ['orchestration', 'worker-stop']:
  print(json.dumps({'ok': True, 'result': {'stopped': True}}))
elif args[:2] == ['terminal', 'close']:
  print(json.dumps({'ok': True, 'result': {'closed': True}}))
elif args[:2] == ['terminal', 'send'] or args[:2] == ['orchestration', 'send']:
  print(json.dumps({'ok': True, 'result': {'delivered': True, 'send': {'accepted': True}}}))
else:
  print(json.dumps({'ok': True, 'result': {}}))
`, { mode: 0o700 })
  const readCliCalls = (): string[][] =>
    fs.existsSync(cliLogPath)
      ? fs.readFileSync(cliLogPath, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l))
      : []

  const initialFile = readConfigFile()
  const cfg = initialFile.config
  cfg.reviewers = ['codex', 'devin']
  cfg.devinLaunchHook = false
  cfg.reviewPolicy.allowDirectFixAndReReview = true
  cfg.reviewPolicy.fixWithReviewer = true
  cfg.reviewPolicy.autoCloseCompletedSessions = true
  cfg.reviewPolicy.maxRounds = 4
  writeConfig(cfg, initialFile.etag)

  const r1StartMs = Date.now() - 120_000
  const r2RunId = new Date(r1StartMs + 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z').replace(/[-:]/g, '') + '-r2'

  let resolveDispatch!: () => void
  const dispatched = new Promise<void>(r => { resolveDispatch = r })
  const r1 = runMultiAgentReview({
    workspace: ws,
    dispatchMode: 'orchestrated',
    config: cfg,
    catalog,
    clientRequestId: randomUUID(),
    uiLocale: 'zh',
    now: new Date(r1StartMs),
    onSettled: () => resolveDispatch()
  })
  await dispatched
  fs.writeFileSync(path.join(r1.reportDir, 'dispatch-codex.out'), JSON.stringify({ ok: true, result: { dispatchId: 'ctx_r1_codex', terminal: 'structworker_r1_c', mode: 'structured' } }))
  fs.writeFileSync(path.join(r1.reportDir, 'dispatch-devin.out'), JSON.stringify({ ok: true, result: { dispatchId: 'ctx_r1_devin', terminal: 'structworker_r1_d', mode: 'structured' } }))

  // Low 3 (part A): Under Single-Author mode, Devin background reviewer stays strictly read-only after audit (no pre-reconcile Devin self-fix hook)
  fs.writeFileSync(r1.launched[0].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n')
  fs.writeFileSync(r1.launched[1].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":0,"medium":1,"low":0,"info":0} -->\n')
  assert.equal(hasActiveReviewForAgent(ws.workspaceId, 'devin'), false, 'Under Single-Author mode, read-only Devin reviewer does not run self-fix')
  fs.writeFileSync(path.join(proj, 'src', 'a.ts'), 'export const a = 10\n')
  fs.writeFileSync(path.join(proj, '文档', '中文说明.md'), '用户并发编辑的中文笔记\n')
  fs.writeFileSync(
    path.join(r1.reportDir, 'fix-summary-codex.md'),
    '<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":1,"changedFiles":["src/a.ts"],"testsPassed":true} -->\nFixed a.ts\n'
  )
  assert.equal(hasActiveReviewForAgent(ws.workspaceId, 'devin'), false, 'Devin remains inactive until Round 2 verification spec-devin.md is created')

  // Reconcile after codex fix -> verify non-ASCII path was captured in patchFiles AND blocks Undo!
  const afterCodex = reconcileRunStatus(r1.clientRequestId)!
  const codexStep = afterCodex.fixHandoff!.queue!.find(s => s.agent === 'codex')!
  assert.ok(codexStep.patchFiles?.includes('文档/中文说明.md'), 'patchFiles must include non-ASCII UTF-8 paths')

  // Low 2 (part A): Even if patchFiles cache is absent (legacy patch fallback), parsePatchTouchedFiles unquotes "a/\\346..." and blocks Undo!
  const rawCodexPatch = fs.readFileSync(codexStep.patchPath!, 'utf8')
  assert.ok(rawCodexPatch.includes('"a/\\'), 'git diff quotes non-ASCII UTF-8 path in patch header')
  delete codexStep.patchFiles
  const rawMeta = JSON.parse(fs.readFileSync(path.join(r1.reportDir, 'run-meta.json'), 'utf8'))
  delete rawMeta.fixHandoff.queue[0].patchFiles
  fs.writeFileSync(path.join(r1.reportDir, 'run-meta.json'), JSON.stringify(rawMeta, null, 2))

  const blockedNonAsciiUndo = revertFixerPatch({ clientRequestId: r1.clientRequestId, agent: 'codex' })
  assert.equal(blockedNonAsciiUndo.reverted, false, 'Must refuse to revert undeclared non-ASCII user file')
  assert.ok((blockedNonAsciiUndo.error || '').includes('文档/中文说明.md'), 'Error must name the unquoted non-ASCII path')
  assert.equal(fs.readFileSync(path.join(proj, '文档', '中文说明.md'), 'utf8'), '用户并发编辑的中文笔记\n')
  // Clean up unrelated user note before Devin's legitimate Makefile deletion fix
  fs.rmSync(path.join(proj, '文档', '中文说明.md'))
  // Update cursor to clean baseline before Devin's fix
  execFileSync('git', ['add', 'src/a.ts'], { cwd: proj })
  const cleanCursor = execFileSync('git', ['write-tree'], { cwd: proj, encoding: 'utf8' }).trim()
  execFileSync('git', ['reset'], { cwd: proj })
  fs.writeFileSync(path.join(r1.reportDir, '.fix-tree-cursor.txt'), cleanCursor + '\n')

  // Low 2 (part B): Devin legitimately deletes top-level extensionless Makefile and declares ["Makefile"] -> Undo restores Makefile!
  fs.rmSync(path.join(proj, 'Makefile'))
  fs.writeFileSync(
    path.join(r1.reportDir, 'fix-summary-devin.md'),
    '<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":1,"changedFiles":["Makefile"],"testsPassed":true} -->\nRemoved obsolete Makefile\n'
  )
  const afterDevin = reconcileRunStatus(r1.clientRequestId)!
  assert.equal(afterDevin.fixHandoff?.phase, 'fixApplied')
  assert.equal(fs.existsSync(path.join(proj, 'Makefile')), false)
  const undoMakefile = revertFixerPatch({ clientRequestId: r1.clientRequestId, agent: 'devin' })
  assert.equal(undoMakefile.reverted, true, `Legitimate deletion of declared Makefile must Undo cleanly, got: ${undoMakefile.error}`)
  assert.equal(fs.readFileSync(path.join(proj, 'Makefile'), 'utf8'), 'build:\n\techo ok\n')

  // Medium 1 & Low 3 (part B): Coordinator creates Round 2 directory `<bucket>/<ts>-r2` WITHOUT run-meta.json!
  const host = mockHost()
  host.respond('workspace.readContext', { workspaceId: ws.workspaceId, displayName: ws.displayName, branch: ws.branch, terminals: [] })
  host.respond('workspace.list', { workspaces: [{ id: ws.workspaceId, name: ws.displayName, kind: 'worktree', branch: ws.branch, path: proj, hostId: 'local' }], truncated: false })
  const worker = await mountWorker(main, { host })

  const r2Dir = path.join(path.dirname(r1.reportDir), r2RunId)
  fs.mkdirSync(r2Dir, { mode: 0o700 })
  fs.writeFileSync(
    path.join(r2Dir, 'spec-codex.md'),
    `# codex Independent Cross-Review (Round 2 / 4)\n\nProject directory: ${proj}\nExpected reviewers: codex, devin\n`
  )
  fs.writeFileSync(
    path.join(r2Dir, 'spec-devin.md'),
    `# devin Independent Cross-Review (Round 2 / 4)\n\nProject directory: ${proj}\nExpected reviewers: codex, devin\n`
  )
  fs.writeFileSync(
    path.join(r2Dir, 'dispatch-codex.out'),
    JSON.stringify({ ok: true, result: { dispatchId: 'ctx_r2_codex', runId: 'run_r2', terminal: 'structworker_r2_c', mode: 'structured' } })
  )
  fs.writeFileSync(
    path.join(r2Dir, 'dispatch-devin.out'),
    JSON.stringify({ ok: true, result: { dispatchId: 'ctx_r2_devin', runId: 'run_r2', terminal: 'structworker_r2_d', mode: 'structured' } })
  )

  // Low 3 (part B): With devinLaunchHook=false, Round 2 external dir still injects DEVIN_MODEL while devin-review.md is pending!
  assert.equal(hasActiveReviewForAgent(ws.workspaceId, 'devin'), true, 'Round 2 cross-review subdir must mark devin active')
  const hookedR2 = await worker.hooks.fire('agent.launch.before', {
    agent: 'devin', workspaceId: ws.workspaceId, workspaceKind: 'worktree', command: 'devin', env: {}
  })
  assert.equal(hookedR2.event.env.DEVIN_MODEL, cfg.agents.devin.model, 'Round 2 orchestrated Devin worker must receive DEVIN_MODEL even when devinLaunchHook=false')

  // Poll cr.getLatestRun while Round 2 is in progress -> returns external- Round 2 hydrated with dispatchId & coordinator, while keeping R1 coordinator open!
  const r2Mid = (await worker.request('cr.getLatestRun'))!
  assert.equal(r2Mid.runId, r2RunId)
  assert.ok(r2Mid.clientRequestId.startsWith('external-'))
  assert.equal(r2Mid.dispatchMode, 'orchestrated')
  assert.equal(r2Mid.fixedBy, 'codex')
  assert.equal(r2Mid.launched.find(x => x.agent === 'devin')?.dispatchId, 'ctx_r2_devin')
  assert.equal(r2Mid.launched.find(x => x.agent === 'devin')?.liveState, 'working')
  assert.equal(
    readCliCalls().some(a => a[0] === 'terminal' && a[1] === 'close' && a.includes('term_coord_r2e2e')),
    false,
    'Round 1 fallback coordinator MUST remain open while Round 2 cross-review is still running'
  )

  // Round 2 reports land clean (PASS + 1 Info finding to verify dedupedFindings on external- runs)
  fs.writeFileSync(
    path.join(r2Dir, 'codex-review.md'),
    '<!-- reviewdock-summary {"round":2,"verdict":"PASS_WITH_NOTES","high":0,"medium":0,"low":0,"info":1} -->\n```reviewdock-findings\n[{"severity":"info","file":"src/a.ts","line":1,"title":"Consider adding JSDoc comment"}]\n```\n'
  )
  fs.writeFileSync(
    path.join(r2Dir, 'devin-review.md'),
    '<!-- reviewdock-summary {"round":2,"verdict":"PASS_WITH_NOTES","high":0,"medium":0,"low":0,"info":1} -->\n```reviewdock-findings\n[{"severity":"info","file":"src/a.ts","line":1,"title":"Consider adding JSDoc comment on export"}]\n```\n'
  )
  fs.writeFileSync(path.join(r2Dir, 'codex-cross-review.md'), '<!-- reviewdock-summary {"round":2,"verdict":"PASS_WITH_NOTES","high":0,"medium":0,"low":0,"info":1} -->\n```reviewdock-cross-review\n{"round":2,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n')
  fs.writeFileSync(path.join(r2Dir, 'devin-cross-review.md'), '<!-- reviewdock-summary {"round":2,"verdict":"PASS_WITH_NOTES","high":0,"medium":0,"low":0,"info":1} -->\n```reviewdock-cross-review\n{"round":2,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n')
  assert.equal(hasActiveReviewForAgent(ws.workspaceId, 'devin'), false, 'Once Round 2 devin-review.md and cross-review land, devin must become inactive')

  const r2Settled = (await worker.request('cr.getLatestRun'))!
  assert.equal(r2Settled.reportsComplete, true)
  assert.equal(r2Settled.dedupedFindings?.length, 1, 'External Round 2 must compute deduplicated findings')
  assert.deepEqual(r2Settled.dedupedFindings?.[0].sources.sort(), ['codex', 'devin'])
  assert.ok(r2Settled.summaryDocPath && fs.existsSync(r2Settled.summaryDocPath), 'Round 2 review-summary.md must be persisted')

  const allCallsAfterSettle = readCliCalls()
  assert.equal(
    allCallsAfterSettle.filter(a => a[0] === 'terminal' && a[1] === 'close' && a.includes('term_coord_r2e2e')).length,
    0,
    'Round 1 coordinator conversation must stay open to display final results even after Round 2 settles!'
  )
  const releasedDispatches = allCallsAfterSettle
    .filter(a => a[0] === 'orchestration' && a[1] === 'worker-release')
    .map(a => a[a.indexOf('--dispatch') + 1])
  assert.ok(releasedDispatches.includes('ctx_r2_codex') && releasedDispatches.includes('ctx_r2_devin'), 'Settled Round 2 workers must be released')

  const latestSummaryMd = fs.readFileSync(path.join(path.dirname(r1.reportDir), 'LATEST-SUMMARY.md'), 'utf8')
  assert.ok(latestSummaryMd.includes(r2RunId) && latestSummaryMd.includes('PASS_WITH_NOTES'), 'LATEST-SUMMARY.md must advance to Round 2 instead of staying stuck on Round 1 BLOCKED')
  const historyMd = fs.readFileSync(path.join(path.dirname(r1.reportDir), 'HISTORY.md'), 'utf8')
  const idxR2 = historyMd.indexOf(r2RunId)
  const idxR1 = historyMd.indexOf(r1.runId)
  assert.ok(idxR2 >= 0 && idxR1 > idxR2, 'HISTORY.md must record Round 2 above Round 1')

  // Subsequent poll must be strictly idempotent (no duplicate closes or releases)
  const callCountBefore = readCliCalls().length
  await worker.request('cr.getLatestRun')
  const extraCloses = readCliCalls()
    .slice(callCountBefore)
    .filter(a => (a[0] === 'terminal' && a[1] === 'close') || (a[0] === 'orchestration' && a[1] === 'worker-release'))
  assert.equal(extraCloses.length, 0, 'Finalized external Round 2 must not re-close or re-release on later polls')

  await worker.deactivate()
}))

test('devin round-2 self-fix: stop during fixApplied/reReviewTriggered settles stopped, stale convergence bounds, and safe patch-cursor ordering', async () => isolated(async dir => {
  const proj = path.join(dir, 'stale-conv-proj')
  fs.mkdirSync(path.join(proj, 'src'), { recursive: true })
  fs.writeFileSync(path.join(proj, 'src', 'x.ts'), 'export const x = 1\n')
  execFileSync('git', ['init', '-b', 'main'], { cwd: proj, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: proj, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: proj, stdio: 'ignore' })
  execFileSync('git', ['add', '.'], { cwd: proj, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: proj, stdio: 'ignore' })

  const ws = { workspaceId: 'wt-stale', path: proj, displayName: 'StaleProj', project: 'StaleProj', branch: 'main', kind: 'worktree' as const, hostId: 'local' }
  const catalog = discoverCatalog(true)
  const cfg = createDefaultConfig()
  cfg.reviewers = ['codex', 'devin']
  cfg.defaultAgent = 'codex'
  cfg.reviewPolicy.maxRounds = 3
  cfg.reviewPolicy.allowDirectFixAndReReview = true
  cfg.reviewPolicy.fixWithReviewer = true

  const stubExec = async (_bin: string, args: string[]) => {
    if (args[0] === 'terminal' && args[1] === 'list') {
      return { stdout: JSON.stringify({ ok: true, result: { terminals: [], visualLayouts: [] } }), stderr: '' }
    }
    if (args[0] === 'agent' && args[1] === 'list') {
      return { stdout: JSON.stringify({ ok: true, result: { agents: [] } }), stderr: '' }
    }
    if (args[0] === 'agent' && args[1] === 'launch') {
      if (args.includes('wt-direct-stale')) {
        return { stdout: reply(), stderr: '' }
      }
      return {
        stdout: JSON.stringify({
          ok: true,
          result: { outcome: { kind: 'terminal', handle: 'term_stale_coord' }, prompt: { outcome: 'delivered' }, operationId: 'op-s1' }
        }),
        stderr: ''
      }
    }
    return { stdout: JSON.stringify({ ok: true }), stderr: '' }
  }

  const run = runMultiAgentReview({ workspace: ws, config: cfg, catalog, clientRequestId: randomUUID(), uiLocale: 'en', execute: stubExec })
  await tick()
  fs.writeFileSync(path.join(run.reportDir, 'dispatch-codex.out'), JSON.stringify({ ok: true, result: { dispatchId: 'ctx_s_codex', terminal: 'term_s_codex', mode: 'terminal' } }))
  fs.writeFileSync(path.join(run.reportDir, 'dispatch-devin.out'), JSON.stringify({ ok: true, result: { dispatchId: 'ctx_s_devin', terminal: 'term_s_devin', mode: 'terminal' } }))
  fs.writeFileSync(run.launched[0].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":0,"medium":1,"low":0,"info":0} -->\n')
  fs.writeFileSync(run.launched[1].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\n')
  fs.writeFileSync(path.join(run.reportDir, 'codex-cross-review.md'), '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":0,"medium":1,"low":0,"info":0} -->\n```reviewdock-cross-review\n{"round":1,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n')
  fs.writeFileSync(path.join(run.reportDir, 'devin-cross-review.md'), '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\n```reviewdock-cross-review\n{"round":1,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n')

  const audit = (await finalizeRunLifecycle({ run, uiLocale: 'en', execute: stubExec }))!
  assert.equal(audit.fixHandoff?.phase, 'fixing')
  assert.equal(audit.fixHandoff?.fixer, 'codex')

  // Cursor-ordering regression: a baseline cursor pointing at a nonexistent tree object makes
  // `git diff` fail — the cursor must be preserved (pre-fix it was advanced before the diff ran,
  // which would silently roll this fixer's changes into the next fixer's baseline).
  const cursorFile = path.join(run.reportDir, '.fix-tree-cursor.txt')
  assert.ok(fs.existsSync(cursorFile))
  const fakeTree = 'a'.repeat(40)
  fs.writeFileSync(cursorFile, fakeTree + '\n')
  fs.writeFileSync(path.join(proj, 'src', 'x.ts'), 'export const x = 100\n')
  fs.writeFileSync(path.join(run.reportDir, 'fix-summary-codex.md'), '<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":1,"testsPassed":true} -->\nDone\n')
  const applied = (await finalizeRunLifecycle({ run, uiLocale: 'en', execute: stubExec }))!
  assert.equal(applied.fixHandoff?.queue?.[0].phase, 'fixed')
  assert.equal(applied.fixHandoff?.phase, 'fixApplied')
  assert.equal(fs.readFileSync(cursorFile, 'utf8').trim(), fakeTree, 'Failed git diff must not advance the baseline cursor')
  assert.equal(applied.fixHandoff?.queue?.[0].patchPath, undefined, 'Failed diff must not record a phantom patch')
  assert.equal(isRunActive(applied), true, 'Fresh fixApplied wait still counts as active')

  // Staleness bound: a fixApplied wait older than the convergence bound is abandoned, not active.
  const staleApplied = structuredClone(applied)
  staleApplied.fixHandoff!.completedAt = Date.now() - 60 * 60 * 1000
  assert.equal(isRunActive(staleApplied), false, 'Stale fixApplied wait must not hold isRunActive')

  // Stop during fixApplied -> phase settles 'stopped' with completedAt, and the run is inactive.
  const stopAppliedRes = await stopActiveReview({ run: applied, uiLocale: 'en', execute: stubExec })
  assert.equal(stopAppliedRes.run.fixHandoff?.phase, 'stopped')
  assert.ok(stopAppliedRes.run.fixHandoff?.completedAt, 'Stopped fixHandoff must record completedAt')
  assert.equal(isRunActive(stopAppliedRes.run), false, 'stopRequestedAt runs are never active')
  const reloadedAfterStop = reconcileRunStatus(applied.clientRequestId)!
  assert.equal(reloadedAfterStop.fixHandoff?.phase, 'stopped', 'getRunStatus stopInfo path must also settle fixApplied -> stopped')
  assert.equal(isRunActive(reloadedAfterStop), false)

  // Stop during reReviewTriggered -> same terminal settlement.
  const reReviewRun = structuredClone(applied)
  reReviewRun.fixHandoff!.phase = 'reReviewTriggered'
  delete reReviewRun.stopRequestedAt
  const stopReReviewRes = await stopActiveReview({ run: reReviewRun, uiLocale: 'en', execute: stubExec })
  assert.equal(stopReReviewRes.run.fixHandoff?.phase, 'stopped')
  assert.equal(isRunActive(stopReReviewRes.run), false)
}))

test('cr.readReport reads summary, detailed agent reports, fix summaries & history in-Orca and blocks symlink escapes', async () => isolated(async dir => {
  const proj = path.join(dir, 'read-report-proj')
  fs.mkdirSync(proj)
  const ws = workspace(proj)
  const catalog = discoverCatalog(true)
  const cfg = createDefaultConfig()
  cfg.reviewers = ['codex', 'devin']

  const stubExec = async (_bin: string, args: string[]) => {
    if (args[0] === 'agent' && args[1] === 'launch') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: { outcome: { kind: 'terminal', handle: 'term_read_1' }, prompt: { outcome: 'handed-to-terminal' } }
        }),
        stderr: ''
      }
    }
    return { stdout: JSON.stringify({ ok: true }), stderr: '' }
  }
  const run = runMultiAgentReview({ workspace: ws, config: cfg, catalog, clientRequestId: randomUUID(), dispatchMode: 'direct', execute: stubExec })
  await tick()

  fs.writeFileSync(run.launched[0].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\n# Codex Audit\nAll clean.\n')
  fs.writeFileSync(run.launched[1].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\n# Devin Audit\nLooks solid.\n')
  const settled = (await finalizeRunLifecycle({ run: reconcileRunStatus(run.clientRequestId)!, uiLocale: 'zh', execute: stubExec }))!
  const fixPath = path.join(settled.reportDir, 'fix-summary-codex.md')
  fs.writeFileSync(fixPath, '<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":1,"testsPassed":true} -->\n# Codex Fix\nDone.\n')

  const host = mockHost()
  host.respond('workspace.readContext', { workspaceId: ws.workspaceId, displayName: ws.displayName, branch: ws.branch, terminals: [] })
  host.respond('workspace.list', { workspaces: [{ id: ws.workspaceId, name: ws.displayName, kind: 'folder', branch: '', path: proj, hostId: 'local' }], truncated: false })
  const worker = await mountWorker(main, { host })

  const sumRes = await worker.request('cr.readReport', { kind: 'summary', clientRequestId: run.clientRequestId })
  assert.equal(sumRes.ok, true)
  assert.equal(sumRes.activeId, 'summary')
  assert.equal(sumRes.fileName, 'review-summary.md')
  assert.ok(sumRes.content?.includes('代码评审纪要'))
  assert.deepEqual(sumRes.docs?.map(d => d.id), ['summary', 'agent:codex', 'agent:devin', 'fix:codex', 'history'])

  const reportRes = await worker.request('cr.readReport', { kind: 'report', clientRequestId: run.clientRequestId })
  assert.equal(reportRes.ok, true)
  assert.equal(reportRes.activeId, 'agent:codex')
  assert.ok(reportRes.content?.includes('Codex Audit'))

  const devinRes = await worker.request('cr.readReport', { kind: 'agent', agent: 'devin', clientRequestId: run.clientRequestId })
  assert.equal(devinRes.ok, true)
  assert.equal(devinRes.activeId, 'agent:devin')
  assert.ok(devinRes.content?.includes('Devin Audit'))

  const fixRes = await worker.request('cr.readReport', { kind: 'fix', agent: 'codex', clientRequestId: run.clientRequestId })
  assert.equal(fixRes.ok, true)
  assert.equal(fixRes.activeId, 'fix:codex')
  assert.ok(fixRes.content?.includes('Codex Fix'))

  const histRes = await worker.request('cr.readReport', { kind: 'history', clientRequestId: run.clientRequestId })
  assert.equal(histRes.ok, true)
  assert.equal(histRes.activeId, 'history')
  assert.ok(histRes.content?.includes('ReviewDock'))

  // Oversized report is safely bounded (truncated: true) instead of overflowing IPC payload limits
  fs.writeFileSync(run.launched[0].reportPath, 'A'.repeat(220 * 1024))
  const bigRes = await worker.request('cr.readReport', { kind: 'agent', agent: 'codex', clientRequestId: run.clientRequestId })
  assert.equal(bigRes.ok, true)
  assert.equal(bigRes.truncated, true)
  assert.ok((bigRes.content?.length ?? 0) <= 180 * 1024)

  // Symlink escape inside reportDir must be excluded from docs and strictly refused
  const outsideSecret = path.join(dir, 'outside-secret.txt')
  fs.writeFileSync(outsideSecret, 'TOP SECRET\n')
  fs.unlinkSync(run.launched[1].reportPath)
  fs.symlinkSync(outsideSecret, run.launched[1].reportPath)
  const symlinkRes = await worker.request('cr.readReport', { kind: 'agent', agent: 'devin', clientRequestId: run.clientRequestId })
  assert.equal(symlinkRes.ok, false)
  assert.equal(symlinkRes.content, undefined)
  const recheckSum = await worker.request('cr.readReport', { kind: 'summary', clientRequestId: run.clientRequestId })
  assert.equal(recheckSum.docs?.some(d => d.id === 'agent:devin'), false)

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
}))

test('4-tier review scope (auto/uncommitted/branch/last-commit), single-reviewer active Chat reuse, and worker cr.getScopePreview', async () => isolated(async dir => {
  // 1. Non-Git folder -> auto falls back to conversation scope
  const nonGit = path.join(dir, 'plain-folder')
  fs.mkdirSync(nonGit)
  const nonGitScope = previewWorkspaceScope(nonGit, 'auto')
  assert.equal(nonGitScope.isGit, false)
  assert.equal(nonGitScope.effectiveMode, 'conversation')

  // 2. Git repo with initial single commit on main (clean working tree) -> auto falls back to conversation; explicit last-commit resolves initial commit
  const repo = path.join(dir, 'scope-repo')
  fs.mkdirSync(repo)
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim()
  git('init', '-b', 'main')
  git('config', 'user.name', 'tester')
  git('config', 'user.email', 'tester@example.com')
  fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 1\n')
  git('add', '.')
  git('commit', '-m', 'feat: initial commit')
  const c1 = git('rev-parse', 'HEAD')

  const initialAuto = resolveGitScope(repo, 'auto')
  assert.equal(initialAuto.preview.effectiveMode, 'conversation')
  const initialLastCommit = resolveGitScope(repo, 'last-commit')
  assert.equal(initialLastCommit.preview.effectiveMode, 'last-commit')
  assert.equal(initialLastCommit.preview.headShort, c1.slice(0, 7))
  assert.ok(initialLastCommit.promptText.includes('initial commit'))

  // 3. Second commit on main, clean working tree -> auto falls back to conversation; explicit last-commit resolves HEAD~1..HEAD
  fs.writeFileSync(path.join(repo, 'b.ts'), 'export const b = 2\n')
  git('add', '.')
  git('commit', '-m', 'feat: add b.ts')
  const c2 = git('rev-parse', 'HEAD')
  const cleanMainAuto = resolveGitScope(repo, 'auto')
  assert.equal(cleanMainAuto.preview.effectiveMode, 'conversation')
  const cleanLastCommit = resolveGitScope(repo, 'last-commit')
  assert.equal(cleanLastCommit.preview.effectiveMode, 'last-commit')
  assert.equal(cleanLastCommit.preview.range, `${c1.slice(0, 7)}..${c2.slice(0, 7)}`)
  assert.ok(cleanLastCommit.promptText.includes(`${c1}..${c2}`), 'explicit last-commit must pass exact HEAD~1..HEAD range to all reviewers')

  // Explicit uncommitted on clean main reports 0 uncommitted paths
  const cleanUncommitted = resolveGitScope(repo, 'uncommitted')
  assert.equal(cleanUncommitted.preview.effectiveMode, 'uncommitted')
  assert.equal(cleanUncommitted.preview.uncommittedCount, 0)

  // 4. Dirty file on main -> auto resolves to uncommitted working tree
  fs.writeFileSync(path.join(repo, 'b.ts'), 'export const b = 3\n')
  const dirtyMainAuto = resolveGitScope(repo, 'auto')
  assert.equal(dirtyMainAuto.preview.effectiveMode, 'uncommitted')
  assert.equal(dirtyMainAuto.preview.uncommittedCount, 1)
  assert.ok(dirtyMainAuto.promptText.includes('auto → uncommitted'))

  // Explicit last-commit while dirty still audits c1..c2
  const explicitLastCommit = resolveGitScope(repo, 'last-commit')
  assert.equal(explicitLastCommit.preview.effectiveMode, 'last-commit')
  assert.equal(explicitLastCommit.preview.range, `${c1.slice(0, 7)}..${c2.slice(0, 7)}`)

  // 5. Feature branch ahead of main + uncommitted file -> auto resolves to branch (commitCount + uncommittedCount)
  git('checkout', '-b', 'feat/scope-test')
  git('add', '.')
  git('commit', '-m', 'feat: update b')
  fs.writeFileSync(path.join(repo, 'c.ts'), 'export const c = 4\n')
  const featAuto = resolveGitScope(repo, 'auto')
  assert.equal(featAuto.preview.effectiveMode, 'branch')
  assert.equal(featAuto.preview.branch, 'feat/scope-test')
  assert.equal(featAuto.preview.commitCount, 1)
  assert.equal(featAuto.preview.uncommittedCount, 1)
  assert.ok(featAuto.promptText.includes(`${c2}..`))

  assert.notEqual(cleanMainAuto.preview.scopeToken, dirtyMainAuto.preview.scopeToken)
  assert.notEqual(previewWorkspaceScope(repo, 'auto', 'workspace-a').scopeToken, previewWorkspaceScope(repo, 'auto', 'workspace-b').scopeToken)

  // 6. Worker cr.getScopePreview + cr.setReviewPolicy({ reviewScope }) persistence
  const ws = { workspaceId: 'id:scope::' + repo, path: repo, displayName: 'feat/scope-test', project: 'scope-repo', branch: 'feat/scope-test', kind: 'worktree' as const, hostId: 'local' }
  const host = mockHost()
  host.respond('workspace.readContext', { workspaceId: ws.workspaceId, displayName: ws.displayName, branch: ws.branch, terminals: [] })
  host.respond('workspace.list', { workspaces: [{ id: ws.workspaceId, name: ws.displayName, kind: 'worktree', branch: ws.branch, path: repo, hostId: 'local' }], truncated: false })
  const worker = await mountWorker(main, { host })

  const pAuto = await worker.request('cr.getScopePreview', {})
  assert.equal(pAuto.requestedMode, 'auto')
  assert.equal(pAuto.effectiveMode, 'branch')
  assert.equal(pAuto.commitCount, 1)

  const updated = await worker.request('cr.setReviewPolicy', { reviewScope: 'last-commit' })
  assert.equal(updated.config.reviewPolicy.reviewScope, 'last-commit')
  const pLast = await worker.request('cr.getScopePreview', {})
  assert.equal(pLast.requestedMode, 'last-commit')
  assert.equal(pLast.effectiveMode, 'last-commit')

  // 7. Single-reviewer run with open active native Chat reuses it (0 new tabs), persists scope in specs/summary, and NEVER closes the reused Chat
  const catalog = discoverCatalog(true)
  const cfg = createDefaultConfig()
  cfg.reviewers = ['devin']
  cfg.reviewPolicy.reviewScope = 'last-commit'
  const calls: string[][] = []
  const execSingleChat = async (_bin: string, args: string[]) => {
    calls.push(args)
    if (args[0] === 'terminal' && args[1] === 'list') return { stdout: JSON.stringify({ ok: true, result: { terminals: [] } }), stderr: '' }
    if (args[0] === 'agent' && args[1] === 'list') {
      return { stdout: JSON.stringify({ ok: true, result: { agents: [{ kind: 'chat', agent: 'antigravity', state: 'done', orcaSessionId: 'active-chat-single', title: 'My feature work', updatedAt: 9999 }] } }), stderr: '' }
    }
    if (args[0] === 'worktree' && args[1] === 'ps') {
      return { stdout: JSON.stringify({ ok: true, result: { worktrees: [{ worktreeId: ws.workspaceId, path: repo, agents: [{ orcaSessionId: 'active-chat-single', parentPaneKey: null, agentType: 'antigravity', conversationName: 'My feature work', updatedAt: 9999, activity: { listed: true } }] }] } }), stderr: '' }
    }
    if (args[0] === 'agent' && args[1] === 'send') {
      return { stdout: JSON.stringify({ ok: true, result: { status: 'accepted', receipt: { orcaSessionId: 'active-chat-single', requestId: 'req-single-1', delivery: 'handed_to_agent' } } }), stderr: '' }
    }
    return { stdout: JSON.stringify({ ok: true }), stderr: '' }
  }
  const singleChatRun = runMultiAgentReview({ workspace: ws, config: cfg, catalog, clientRequestId: randomUUID(), uiLocale: 'zh', execute: execSingleChat })
  await tick()
  const st = reconcileRunStatus(singleChatRun.clientRequestId)!
  assert.equal(st.reviewScope, 'last-commit')
  assert.ok(st.resolvedScopeSummary?.startsWith('last-commit '))
  assert.equal(st.coordinator?.strategy, 'focused-chat')
  assert.equal(st.coordinator?.reusedExisting, true)
  assert.equal(st.coordinator?.handle, 'orca_session_id:active-chat-single')
  assert.equal(calls.filter(a => a[0] === 'agent' && a[1] === 'launch').length, 0, 'Single-reviewer mode must also open 0 tabs when an active native Chat is present')
  assert.ok(fs.readFileSync(st.coordinator!.specPath, 'utf8').includes('Review scope: last-commit '))
  assert.ok(fs.readFileSync(path.join(st.reportDir, 'spec-devin.md'), 'utf8').includes('Scope mode: last-commit'))

  fs.writeFileSync(st.launched[0].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nAll clear.\n')
  const finalized = (await finalizeRunLifecycle({ run: reconcileRunStatus(singleChatRun.clientRequestId)!, uiLocale: 'zh', execute: execSingleChat }))!
  assert.equal(calls.filter(a => a[0] === 'terminal' && a[1] === 'close').length, 0, 'Must never close reused native Chat')
  assert.ok(fs.readFileSync(finalized.summaryDocPath!, 'utf8').includes('审阅范围'))

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
}))


test('聊天投递结果未知时保留运行，只有明确回执才能确认或回退', async () => isolated(async dir => {
  const ws = workspace(dir)
  const config = createDefaultConfig()
  const catalog = discoverCatalog(true)
  const output = (result: unknown) => ({ stdout: JSON.stringify({ ok: true, result }), stderr: '' })
  async function exercise(response: (args: string[]) => { stdout: string; stderr: string }, reviewers: typeof config.reviewers, listed = [true]) {
    const calls: string[][] = []
    const chats = listed.map((visible, i) => ({
      kind: 'chat', agent: 'codex', title: '项目讨论', state: 'working', orcaSessionId: 'chat-' + i,
      updatedAt: i + 1, activity: { listed: visible }
    }))
    const run = await new Promise<CrReviewLaunchResult>(resolve => runMultiAgentReview({
      workspace: ws, config: { ...config, reviewers }, catalog, clientRequestId: randomUUID(), resetRound: true,
      onSettled: resolve,
      execute: async (_bin, args) => {
        calls.push(args)
        const command = args.slice(0, 2).join(' ')
        if (command === 'terminal list') return output({ terminals: [] })
        if (command === 'agent list') return output({ agents: chats })
        if (command === 'worktree ps') return output({ worktrees: [{ worktreeId: ws.workspaceId, agents: chats }] })
        if (command === 'agent send') return response(args)
        if (command === 'agent launch') return { stdout: reply(), stderr: '' }
        throw Error(command)
      }
    }))
    return { run, calls }
  }
  const queued = () => output({ status: 'accepted', receipt: { requestId: 'req-123', orcaSessionId: 'chat-0', delivery: 'queued' } })
  for (const count of [1, 2]) {
    const reviewers = config.agentOrder.slice(0, count)
    for (const response of [
      () => { throw Object.assign(Error('发送回执超时'), { code: 'ETIMEDOUT' }) },
      () => ({ stdout: '', stderr: '' }),
      () => output({ status: 'accepted', receipt: { requestId: 'other', orcaSessionId: 'another-chat' } })
    ]) {
      const { run, calls } = await exercise(response, reviewers)
      assert.equal(run.launched.every(item => item.status === 'unknown'), true)
      assert.equal(calls.some(args => args[1] === 'launch'), false)
    }
  }
  const recovered = await exercise(args => args.includes('--retry-request') ? queued() :
    { stdout: JSON.stringify({ ok: false, error: { code: 'timeout', details: { requestId: 'req-123' } } }), stderr: '' }, ['codex'])
  assert.equal(recovered.calls.filter(args => args[1] === 'send').length, 2)
  assert.equal(recovered.calls.at(-1)?.at(-1), 'req-123')
  assert.equal(recovered.run.coordinator?.sendRequestId, 'req-123')
  assert.equal(recovered.run.coordinator?.sendDelivery, 'queued')
  assert.equal(recovered.run.launched[0].stage, 'queued')
  const uncertain = await exercise(() => ({ stdout: 'truncated', stderr: '' }), ['codex'])
  fs.writeFileSync(path.join(uncertain.run.reportDir, 'dispatch-codex.out'), JSON.stringify({ ok: true, result: { dispatchId: 'ctx_late' } }))
  const reconciled = reconcileRunStatus(uncertain.run.clientRequestId)!
  assert.equal(reconciled.launched[0].dispatchId, 'ctx_late')
  assert.equal(reconciled.launched[0].status, 'accepted')
  for (const listed of [[true, true], [false]]) {
    const { calls } = await exercise(queued, ['codex', 'devin'], listed)
    assert.equal(calls.some(args => args[1] === 'send'), false)
    assert.equal(calls.filter(args => args[1] === 'launch').length, 1)
  }
  const stopCalls: string[][] = []
  const stopped = await stopActiveReview({
    run: recovered.run,
    execute: async (_bin, args) => {
      stopCalls.push(args)
      return output({ status: 'accepted', receipt: { requestId: 'stop-req-1', orcaSessionId: 'chat-0', delivery: 'immediate' } })
    }
  })
  // M9: Stopping a reused native Chat coordinator actively sends an immediate `--now` stop instruction referencing stop-requested.json.
  assert.equal(stopCalls.length, 1)
  assert.equal(stopCalls[0][0], 'agent')
  assert.equal(stopCalls[0][1], 'send')
  assert.ok(stopCalls[0].includes('--now'))
  assert.ok(stopCalls[0].some(arg => arg.includes('stop-requested.json')))
  assert.equal(stopped.coordinatorNotified, true)
  assert.equal(stopped.coordinatorDelivery, 'delivered')
  assert.ok(stopped.run.stopRequestedAt)
  assert.deepEqual(stopped.failed, [])
  assert.equal(stopped.run.launched[0].status, 'cancelled')
  const brief = fs.readFileSync(recovered.run.coordinator!.specPath, 'utf8')
  const shell = /```sh\n([\s\S]*?)\n```/.exec(brief)![1]
  const unexpected = path.join(dir, 'unexpected-launch')
  const cli = path.join(dir, 'stop-check-cli')
  fs.writeFileSync(cli, '#!/bin/sh\ntouch "$UNEXPECTED_LAUNCH"\n', { mode: 0o700 })
  execFileSync('sh', ['-c', shell], { env: { ...process.env, ORCA_CLI_COMMAND: cli, UNEXPECTED_LAUNCH: unexpected } })
  assert.equal(fs.existsSync(unexpected), false, '已排队的简报在停止后不得再调用 Orca')
}))

test('工作区状态、缺失历史与首轮范围不会改变用户指定的评审对象', async () => isolated(async dir => {
  const repo = path.join(dir, 'repo')
  fs.mkdirSync(repo)
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim()
  git('init', '-b', 'trunk')
  git('config', 'user.name', 'test')
  git('config', 'user.email', 'test@example.invalid')
  const draft = path.join(repo, 'draft.ts')
  fs.writeFileSync(draft, 'one\n')
  const unborn = resolveGitScope(repo, 'last-commit')
  assert.equal(unborn.preview.effectiveMode, 'empty')
  assert.equal(unborn.promptText.includes('draft.ts'), false)
  const baseRun = { workspace: workspace(repo), catalog: discoverCatalog(true), config: createDefaultConfig(), clientRequestId: randomUUID() }
  assert.throws(() => runMultiAgentReview({ ...baseRun, scope: 'last-commit' }), /no commit/)
  git('config', 'status.showUntrackedFiles', 'no')
  assert.equal(resolveGitScope(repo, 'uncommitted').preview.uncommittedCount, 1)
  git('add', '.')
  git('commit', '-qm', '首次提交')
  fs.writeFileSync(draft, 'two\n')
  git('commit', '-qam', '第二次提交')
  const branch = resolveGitScope(repo, 'branch')
  assert.equal(branch.preview.baseline, undefined)
  assert.equal(branch.preview.commitCount, 2)
  assert.match(branch.promptText, /all reachable commits/)

  const shallow = path.join(dir, 'shallow')
  git('clone', '-q', '--depth', '1', pathToFileURL(repo).href, shallow)
  assert.throws(() => resolveGitScope(shallow, 'last-commit'), /parent.*unavailable/i)
  const disconnected = git('commit-tree', 'HEAD^{tree}', '-m', '独立历史')
  git('update-ref', 'refs/remotes/origin/main', disconnected)
  assert.throws(() => resolveGitScope(repo, 'branch'), /no common ancestor/)
  // L2: auto mode gracefully falls back to conversation (or uncommitted when dirty) with clear reason instead of throwing
  const autoFallback = resolveGitScope(repo, 'auto')
  assert.equal(autoFallback.preview.effectiveMode, 'conversation')
  assert.match(autoFallback.preview.summary || '', /no common ancestor/i)
  assert.equal(resolveGitScope(repo, 'last-commit').preview.commitCount, 1)

  const fixReport = path.join(dir, 'fix-summary-devin.md')
  const patch = path.join(dir, 'fix-devin.patch')
  fs.writeFileSync(patch, '补丁样例')
  const run = { expected: ['codex'], originReviewers: ['codex', 'devin'], round: 2, maxRounds: 5, workspacePath: repo } as CrReviewLaunchResult
  const spec = buildReviewSpecMarkdown('codex', run, resolveGitScope(repo, 'last-commit').promptText, 'out.md', 'zh', {
    fixedBy: 'devin', fixReportPath: fixReport, previousRunId: 'r1', previousReports: [], originReviewers: ['codex', 'devin'], nextRound: 2
  })
  assert.ok(spec.includes(patch))
  assert.equal(spec.includes('MUST audit this exact commit range'), false)
  fs.writeFileSync(path.join(repo, '.git', 'index'), '临时测试索引')
  assert.throws(() => resolveGitScope(repo, 'uncommitted'))
}))

test('Option A convergence guardrails: single-author fixes across ALL rounds, High/Medium-only gate, Round 2+ convergence lock, and oscillation circuit breaker', async () => isolated(async dir => {
  const proj = path.join(dir, 'single-author-conv-repo')
  fs.mkdirSync(path.join(proj, 'src'), { recursive: true })
  const git = (...args: string[]) => execFileSync('git', args, { cwd: proj, encoding: 'utf8' }).trim()
  git('init', '-b', 'main')
  git('config', 'user.name', 'tester')
  git('config', 'user.email', 'tester@example.com')
  fs.writeFileSync(path.join(proj, 'src', 'a.ts'), 'export const a = 1\n')
  fs.writeFileSync(path.join(proj, 'src', 'b.ts'), 'export const b = 2\n')
  git('add', '.')
  git('commit', '-m', 'init')
  fs.writeFileSync(path.join(proj, 'dirty.txt'), 'user dirty\n')

  const ws = { workspaceId: 'id:convfix::' + proj, path: proj, displayName: 'main', project: 'single-author-conv-repo', branch: 'main', kind: 'worktree' as const, hostId: 'local' }
  const catalog = discoverCatalog(true)

  const execActiveAntigravity = async (_bin: string, args: string[]) => {
    if (args[0] === 'terminal' && args[1] === 'list') return { stdout: JSON.stringify({ ok: true, result: { terminals: [] } }), stderr: '' }
    if (args[0] === 'agent' && args[1] === 'list') {
      return { stdout: JSON.stringify({ ok: true, result: { agents: [{ kind: 'chat', agent: 'antigravity', state: 'done', orcaSessionId: 'orig-agy-1', title: 'Implementing wallet fix', updatedAt: 5000 }] } }), stderr: '' }
    }
    if (args[0] === 'worktree' && args[1] === 'ps') {
      return { stdout: JSON.stringify({ ok: true, result: { worktrees: [{ worktreeId: ws.workspaceId, path: proj, agents: [{ orcaSessionId: 'orig-agy-1', parentPaneKey: null, agentType: 'antigravity', conversationName: 'Implementing wallet fix', updatedAt: 5000, activity: { listed: true, sortAt: 5000 } }] }] } }), stderr: '' }
    }
    if (args[0] === 'agent' && args[1] === 'send') {
      return { stdout: JSON.stringify({ ok: true, result: { status: 'accepted', receipt: { orcaSessionId: 'orig-agy-1', requestId: 'req-orig-1', delivery: 'handed_to_agent' } } }), stderr: '' }
    }
    return { stdout: JSON.stringify({ ok: true }), stderr: '' }
  }

  // 1. Round 1: Single-reviewer (`devin`) + reused original Antigravity chat -> Devin stays strictly read-only with Objective Severity Rubric; Antigravity fixes Round 1
  const singleCfg = createDefaultConfig()
  singleCfg.reviewers = ['devin']
  singleCfg.reviewPolicy.maxRounds = 4
  singleCfg.reviewPolicy.allowDirectFixAndReReview = true
  const singleR1 = runMultiAgentReview({ workspace: ws, config: singleCfg, catalog, clientRequestId: randomUUID(), uiLocale: 'zh', execute: execActiveAntigravity })
  await tick()
  const singleSt = reconcileRunStatus(singleR1.clientRequestId)!
  assert.equal(singleSt.coordinator?.strategy, 'focused-chat')
  assert.equal(singleSt.coordinator?.agent, 'antigravity')
  const devinSpecR1 = fs.readFileSync(path.join(singleSt.reportDir, 'spec-devin.md'), 'utf8')
  assert.ok(devinSpecR1.includes('Independent Read-Only Code Review'), 'Background reviewer must stay strictly read-only across all rounds')
  assert.ok(devinSpecR1.includes('Unified Review Rubric'), 'Review spec must include unified severity rubric')
  assert.equal(devinSpecR1.includes('Direct Fix & Verification Mode'), false)
  const singleCoordSpec = fs.readFileSync(singleSt.coordinator!.specPath, 'utf8')
  assert.ok(singleCoordSpec.includes('Single-Author Minimal Fix, Convergence Lock & Circuit Breaker'))
  assert.ok(singleCoordSpec.includes('fix-summary-antigravity.md'))

  // Low/Info-only findings MUST NEVER trigger auto-fix or another round
  fs.writeFileSync(singleSt.launched[0].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"PASS_WITH_NOTES","high":0,"medium":0,"low":2,"info":1} -->\n```reviewdock-findings\n[{"severity":"low","file":"src/a.ts","line":1,"title":"Minor naming nit"}]\n```\n')
  const lowOnlyStatus = reconcileRunStatus(singleR1.clientRequestId)!
  assert.equal(lowOnlyStatus.fixHandoff, undefined, 'Low/Info-only findings must never trigger auto-fix')

  // Now simulate 2 blocking High/Medium findings in Round 1 -> Single-author (`antigravity`) confirms plan with Devin, then owns fix & queues Devin for Round 2 verification
  fs.writeFileSync(singleSt.launched[0].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":1,"low":0,"info":0} -->\n```reviewdock-findings\n[{"severity":"high","file":"src/a.ts","line":1,"title":"Bug in a.ts"},{"severity":"medium","file":"src/b.ts","line":1,"title":"Bug in b.ts"}]\n```\n')
  fs.writeFileSync(path.join(singleSt.reportDir, 'fix-plan.md'), '<!-- reviewdock-fix-plan {"round":1,"attempt":1,"fixer":"antigravity","targetIssueIds":["RD-001","RD-002"],"confirmers":["devin"]} -->\nPlan.\n')
  fs.writeFileSync(path.join(singleSt.reportDir, 'fix-plan-approval-devin.md'), '```reviewdock-fix-plan-approval\n{"round":1,"attempt":1,"reviewerSlotId":"devin","decision":"approved","summary":"OK"}\n```\n')
  const afterSingleAudit = reconcileRunStatus(singleR1.clientRequestId)!
  assert.equal(afterSingleAudit.fixHandoff?.owner, 'originalSession')
  assert.equal(afterSingleAudit.fixHandoff?.fixer, 'antigravity')
  assert.deepEqual(afterSingleAudit.fixHandoff?.reReviewers, ['devin'])
  assert.equal(hasActiveReviewForAgent(ws.workspaceId, 'devin'), false)

  // Antigravity fixes src/a.ts -> readable via cr.readReport and capturable as undoable patch
  fs.writeFileSync(path.join(proj, 'src', 'a.ts'), 'export const a = 10\n')
  fs.writeFileSync(path.join(singleSt.reportDir, 'fix-summary-antigravity.md'), '<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":1,"changedFiles":["src/a.ts"],"testsPassed":true} -->\nFixed a.ts\n')
  const afterAgyFix = reconcileRunStatus(singleR1.clientRequestId)!
  assert.equal(afterAgyFix.fixHandoff?.phase, 'fixApplied')
  assert.ok(afterAgyFix.fixHandoff?.queue?.[0]?.patchPath)

  const host = mockHost()
  host.respond('workspace.readContext', { workspaceId: ws.workspaceId, displayName: ws.displayName, branch: ws.branch, terminals: [] })
  host.respond('workspace.list', { workspaces: [{ id: ws.workspaceId, name: ws.displayName, kind: 'worktree', branch: ws.branch, path: proj, hostId: 'local' }], truncated: false })
  const worker = await mountWorker(main, { host })
  const agyFixDoc = await worker.request('cr.readReport', { kind: 'fix', agent: 'antigravity', clientRequestId: singleR1.clientRequestId })
  assert.equal(agyFixDoc.ok, true)
  assert.equal(agyFixDoc.activeId, 'fix:antigravity')
  await worker.deactivate()

  // 2. Round 2 with multi-reviewers (`codex` + `devin`) via regression handoffContext -> STILL single-author (`antigravity`) + Round 2+ Strict Convergence Lock!
  const multiCfg = createDefaultConfig()
  multiCfg.reviewers = ['codex', 'devin']
  multiCfg.reviewPolicy.maxRounds = 4
  multiCfg.reviewPolicy.allowDirectFixAndReReview = true
  const r2Run = runMultiAgentReview({
    workspace: ws,
    config: multiCfg,
    catalog,
    clientRequestId: randomUUID(),
    uiLocale: 'zh',
    handoffContext: {
      nextRound: 2,
      previousRunId: singleR1.runId,
      fixedBy: 'antigravity',
      fixedByAgents: ['antigravity'],
      fixReportPath: path.join(singleR1.reportDir, 'fix-summary-antigravity.md'),
      fixReportPaths: [path.join(singleR1.reportDir, 'fix-summary-antigravity.md')],
      previousReports: [singleR1.launched[0].reportPath],
      originReviewers: ['codex']
    },
    execute: execActiveAntigravity
  })
  await tick()
  const r2St = reconcileRunStatus(r2Run.clientRequestId)!
  assert.equal(r2St.round, 2)
  const r2CodexSpec = fs.readFileSync(path.join(r2St.reportDir, 'spec-codex.md'), 'utf8')
  assert.ok(r2CodexSpec.includes('Round 2+ Convergence Lock (Strict Regression-Only Verification)'), 'Round 2+ spec must enforce strict regression-only convergence lock')
  const r2CoordSpec = fs.readFileSync(r2St.coordinator!.specPath, 'utf8')
  assert.ok(r2CoordSpec.includes('Single-Author Minimal Fix, Convergence Lock & Circuit Breaker'), 'Round 2+ must keep Single-Author coordinator fix across ALL rounds')

  // Round 2 drops blocking from 2 -> 1 (converging!) -> NO convergence halt, and Antigravity (NOT codex/devin) owns Round 2 fix!
  const r1BlockingIds = (afterSingleAudit.findingsLedger?.entries ?? [])
    .filter(e => e.severity === 'high' || e.severity === 'medium')
    .map(e => e.issueId)
  const r2VerCodex = JSON.stringify(r1BlockingIds.map((id, i) => ({ issueId: id, result: i === 0 ? 'fixed' : 'not_fixed' })))
  const r2VerDevin = JSON.stringify(r1BlockingIds.map((id) => ({ issueId: id, result: 'fixed' })))
  fs.writeFileSync(r2St.launched[0].reportPath, `<!-- reviewdock-summary {"round":2,"verdict":"BLOCKED","high":0,"medium":1,"low":0,"info":0} -->\n\`\`\`reviewdock-findings\n[{"issueId":"${r1BlockingIds[1]}","severity":"medium","file":"src/b.ts","line":1,"title":"Remaining bug in b.ts"}]\n\`\`\`\n\`\`\`reviewdock-verification\n${r2VerCodex}\n\`\`\`\n`)
  fs.writeFileSync(r2St.launched[1].reportPath, `<!-- reviewdock-summary {"round":2,"verdict":"PASS","high":0,"medium":0,"low":1,"info":0} -->\n\`\`\`reviewdock-findings\n[{"severity":"low","file":"src/b.ts","line":1,"title":"Style nit"}]\n\`\`\`\n\`\`\`reviewdock-verification\n${r2VerDevin}\n\`\`\`\n`)
  fs.writeFileSync(path.join(r2St.reportDir, 'codex-cross-review.md'), '<!-- reviewdock-summary {"round":2,"verdict":"BLOCKED","high":0,"medium":1,"low":0,"info":0} -->\n```reviewdock-cross-review\n{"round":2,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n')
  fs.writeFileSync(path.join(r2St.reportDir, 'devin-cross-review.md'), '<!-- reviewdock-summary {"round":2,"verdict":"PASS","high":0,"medium":0,"low":1,"info":0} -->\n```reviewdock-cross-review\n{"round":2,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n')
  const r2PlanPending = reconcileRunStatus(r2Run.clientRequestId)!
  assert.equal(r2PlanPending.convergenceHalted, undefined, 'Strictly fewer blocking findings (2 -> 1) must NOT trip convergence breaker')
  assert.equal(r2PlanPending.fixPlanConfirmation?.phase, 'pending')
  const r2Confirmers = r2PlanPending.fixPlanConfirmation!.confirmers
  fs.writeFileSync(path.join(r2St.reportDir, 'fix-plan.md'), `<!-- reviewdock-fix-plan {"round":2,"attempt":1,"fixer":"antigravity","targetIssueIds":["${r1BlockingIds[1]}"],"confirmers":${JSON.stringify(r2Confirmers)}} -->\nPlan for b.ts.\n`)
  for (const cSlot of r2Confirmers) {
    fs.writeFileSync(path.join(r2St.reportDir, `fix-plan-approval-${cSlot}.md`), `\`\`\`reviewdock-fix-plan-approval\n{"round":2,"attempt":1,"reviewerSlotId":"${cSlot}","decision":"approved","summary":"Approved"}\n\`\`\`\n`)
  }
  const r2Converging = reconcileRunStatus(r2Run.clientRequestId)!
  assert.equal(r2Converging.convergenceHalted, undefined, 'Strictly fewer blocking findings (2 -> 1) must NOT trip convergence breaker')
  assert.equal(r2Converging.fixHandoff?.owner, 'originalSession')
  assert.equal(r2Converging.fixHandoff?.fixer, 'antigravity')
  assert.deepEqual(r2Converging.fixHandoff?.queue?.map(s => s.agent), ['antigravity'])

  // Antigravity fixes src/b.ts in Round 2 -> Undo restores src/b.ts while preserving Round 1 src/a.ts and dirty.txt
  fs.writeFileSync(path.join(proj, 'src', 'b.ts'), 'export const b = 99\n')
  fs.writeFileSync(path.join(r2St.reportDir, 'fix-summary-antigravity.md'), '<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":1,"changedFiles":["src/b.ts"],"testsPassed":true} -->\nFixed b.ts\n')
  const afterR2Agy = reconcileRunStatus(r2Run.clientRequestId)!
  assert.equal(afterR2Agy.fixHandoff?.phase, 'fixApplied')

  // 3. Round 3: Oscillation & Non-Convergence Circuit Breaker!
  const r3Run = runMultiAgentReview({
    workspace: ws,
    config: multiCfg,
    catalog,
    clientRequestId: randomUUID(),
    uiLocale: 'zh',
    handoffContext: {
      nextRound: 3,
      previousRunId: r2Run.runId,
      fixedBy: 'antigravity',
      fixedByAgents: ['antigravity'],
      fixReportPath: path.join(r2St.reportDir, 'fix-summary-antigravity.md'),
      fixReportPaths: [path.join(r2St.reportDir, 'fix-summary-antigravity.md')],
      previousReports: r2St.launched.map(x => x.reportPath),
      originReviewers: ['codex', 'devin']
    },
    execute: execActiveAntigravity
  })
  await tick()
  const r3St = reconcileRunStatus(r3Run.clientRequestId)!
  assert.equal(r3St.round, 3)

  // Case A — Oscillation: blocking stays 1 (not < R2's 1) on `src/b.ts`, which was just patched in Round 2!
  const r2UnresolvedIds = (afterR2Agy.findingsLedger?.entries ?? [])
    .filter(e => (e.severity === 'high' || e.severity === 'medium') && e.verification !== 'passed')
    .map(e => e.issueId)
  const r3VerCodex = JSON.stringify(r2UnresolvedIds.map((id, i) => ({ issueId: id, result: i === 0 ? 'regressed' : 'fixed' })))
  const r3VerDevin = JSON.stringify(r2UnresolvedIds.map((id) => ({ issueId: id, result: 'fixed' })))
  fs.writeFileSync(r3St.launched[0].reportPath, `<!-- reviewdock-summary {"round":3,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n\`\`\`reviewdock-findings\n[{"issueId":"${r2UnresolvedIds[0]}","severity":"high","file":"src/b.ts","line":1,"title":"Re-flagged b.ts after R2 patch"}]\n\`\`\`\n\`\`\`reviewdock-verification\n${r3VerCodex}\n\`\`\`\n`)
  fs.writeFileSync(r3St.launched[1].reportPath, `<!-- reviewdock-summary {"round":3,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\n\`\`\`reviewdock-verification\n${r3VerDevin}\n\`\`\`\n`)
  fs.writeFileSync(path.join(r3St.reportDir, 'codex-cross-review.md'), '<!-- reviewdock-summary {"round":3,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n```reviewdock-cross-review\n{"round":3,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n')
  fs.writeFileSync(path.join(r3St.reportDir, 'devin-cross-review.md'), '<!-- reviewdock-summary {"round":3,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\n```reviewdock-cross-review\n{"round":3,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n')
  const r3Osc = reconcileRunStatus(r3Run.clientRequestId)!
  assert.equal(r3Osc.convergenceHalted?.reason, 'oscillation')
  assert.equal(r3Osc.convergenceHalted?.previousRound, 2)
  assert.equal(r3Osc.convergenceHalted?.previousBlocking, 1)
  assert.equal(r3Osc.convergenceHalted?.currentBlocking, 1)
  assert.deepEqual(r3Osc.convergenceHalted?.files, ['src/b.ts'])
  assert.equal(r3Osc.fixHandoff, undefined, 'Circuit breaker MUST halt auto-fix creation')
  assert.equal(isRunActive(r3Osc), false)
  await finalizeRunLifecycle({ run: r3Osc, uiLocale: 'zh', execute: execActiveAntigravity })
  const r3Summary = fs.readFileSync(path.join(r3St.reportDir, 'review-summary.md'), 'utf8')
  assert.ok(r3Summary.includes('收敛熔断') || r3Summary.includes('Convergence Halt'), 'Summary doc must explain convergence halt')

  // Case B — Non-converging: blocking stays 1 on a DIFFERENT unpatched file (`src/a.ts`) -> reason: 'non-converging'
  const nonConvProbe = structuredClone(r3Osc)
  nonConvProbe.dedupedFindings = [{ id: 'nc1', severity: 'medium', file: 'src/a.ts', line: 1, title: 'Unrelated medium on a.ts', sources: ['codex'] }]
  if (nonConvProbe.findingsLedger) {
    for (const entry of nonConvProbe.findingsLedger.entries) {
      if ((entry.severity === 'high' || entry.severity === 'medium') && entry.verification !== 'passed') {
        entry.file = 'src/a.ts'
      }
    }
  }
  const nonConvResult = evaluateConvergenceHalt(nonConvProbe)
  assert.equal(nonConvResult?.reason, 'non-converging')
  assert.equal(nonConvResult?.previousBlocking, 1)
  assert.equal(nonConvResult?.currentBlocking, 1)

  // Verify Round 2 Antigravity patch still undoes cleanly without touching Round 1 src/a.ts or dirty.txt
  const undoR2Agy = revertFixerPatch({ clientRequestId: r2Run.clientRequestId, agent: 'antigravity', uiLocale: 'zh' })
  assert.equal(undoR2Agy.reverted, true)
  assert.equal(fs.readFileSync(path.join(proj, 'src', 'a.ts'), 'utf8'), 'export const a = 10\n')
  assert.equal(fs.readFileSync(path.join(proj, 'src', 'b.ts'), 'utf8'), 'export const b = 2\n')
  assert.equal(fs.readFileSync(path.join(proj, 'dirty.txt'), 'utf8'), 'user dirty\n')

  // 4. Explicit refusal on single-reviewer agent send falls back to direct dispatch with single-reviewer self-fix spec
  //    (1 reviewer slot + fixWithReviewer -> single-reviewer-direct, hasIndependentReReview: false)
  const refusedExec = async (_bin: string, args: string[]) => {
    if (args[0] === 'agent' && args[1] === 'send') {
      return { stdout: JSON.stringify({ ok: false, error: { code: 'incompatible_runtime', message: 'unsupported' } }), stderr: '' }
    }
    if (args[0] === 'agent' && args[1] === 'launch') {
      return { stdout: JSON.stringify({ ok: true, result: { outcome: { kind: 'terminal', handle: 'term_fb_devin' }, prompt: { outcome: 'handed-to-terminal' } } }), stderr: '' }
    }
    return execActiveAntigravity(_bin, args)
  }
  const directFallbackCfg = structuredClone(singleCfg)
  directFallbackCfg.reviewPolicy.fixWithReviewer = true
  const fbRun = runMultiAgentReview({ workspace: ws, config: directFallbackCfg, catalog, clientRequestId: randomUUID(), resetRound: true, uiLocale: 'zh', execute: refusedExec })
  await tick()
  await tick()
  const fbSpec = fs.readFileSync(path.join(fbRun.reportDir, 'spec-devin.md'), 'utf8')
  assert.ok(fbSpec.includes('Code Review & Direct Fix'), 'Fallback direct dispatch enables single-reviewer direct self-fix spec')
  assert.equal(fbRun.fixPlan?.executor, 'reviewer')
  assert.equal(fbRun.fixPlan?.reviewerFixMode, 'single-self-fix')
  assert.equal(fbRun.fixPlan?.reason, 'single-reviewer-direct')
  assert.equal(fbRun.fixPlan?.hasIndependentReReview, false)
}))

test('antigravity 首轮自修：终端回执重放与取消信号、工作区标识与 CR 会话过滤、跨轮范围继承及预览路径守卫', async () => isolated(async dir => {
  const catalog = discoverCatalog(true)
  const output = (result: unknown) => ({ stdout: JSON.stringify({ ok: true, result }), stderr: '' })

  // 1. 聚焦终端投递超时/输出截断/句柄不符时保持 unknown 绝不二次启动；携带 requestId 时幂等重放，晚到回执可恢复，明确拒绝时安全回退
  const proj = path.join(dir, 'term-guard-repo')
  fs.mkdirSync(proj)
  const ws = { workspaceId: 'raw-wt-id::' + proj, path: proj, displayName: 'term-repo', project: 'term-repo', branch: 'main', kind: 'worktree' as const, hostId: 'local' }

  async function exerciseTerminal(
    termReply: (args: string[]) => { stdout: string; stderr: string },
    reviewers: Array<'codex' | 'devin'> = ['codex', 'devin'],
    signal?: AbortSignal
  ) {
    const calls: string[][] = []
    const run = await new Promise<CrReviewLaunchResult>(resolve => runMultiAgentReview({
      workspace: ws,
      config: { ...createDefaultConfig(), reviewers },
      catalog,
      clientRequestId: randomUUID(),
      resetRound: true,
      signal,
      onSettled: resolve,
      execute: async (_bin, args) => {
        calls.push(args)
        const cmd = args.slice(0, 2).join(' ')
        if (cmd === 'terminal list') {
          return output({
            terminals: [{ handle: 'term_agent_1', ptyId: 'pty_ag_1', connected: true, writable: true, orphaned: false }],
            visualLayouts: [
              { worktreeId: 'other-wt', root: { type: 'terminal', handle: 'term_other_ws', active: true } },
              { worktreeId: 'id:' + ws.workspaceId, root: { type: 'terminal', handle: 'term_agent_1', active: true } }
            ]
          })
        }
        if (cmd === 'agent list') {
          return output({ agents: [{ kind: 'terminal', agent: 'claude', state: 'done', terminalHandle: 'term_agent_1' }] })
        }
        if (cmd === 'terminal send') return termReply(args)
        if (cmd === 'agent launch') return { stdout: reply(), stderr: '' }
        throw Error('Unexpected command: ' + cmd)
      }
    }))
    return { run, calls }
  }

  for (const count of [1, 2]) {
    const lineup = (['codex', 'devin'] as const).slice(0, count) as Array<'codex' | 'devin'>
    for (const badReply of [
      () => { throw Object.assign(Error('终端发送超时'), { code: 'ETIMEDOUT' }) },
      () => ({ stdout: 'non-json-truncated', stderr: '' }),
      () => output({ send: { accepted: true, terminal: 'term_wrong' } })
    ]) {
      const { run, calls } = await exerciseTerminal(badReply, lineup)
      assert.equal(run.coordinator?.strategy, 'focused-terminal')
      assert.equal(run.launched.every(x => x.status === 'unknown'), true)
      assert.equal(calls.some(a => a[0] === 'agent' && a[1] === 'launch'), false, '终端投递结果未知时严禁回退启动新会话')
      // 验证 terminal list 与 agent list 均通过 toWorktreeSelector 规范化传入 id: 前缀
      const termListCall = calls.find(a => a[0] === 'terminal' && a[1] === 'list')!
      assert.equal(termListCall[termListCall.indexOf('--worktree') + 1], 'id:' + ws.workspaceId)
    }
  }

  const termRecovered = await exerciseTerminal(args =>
    args.includes('--retry-request')
      ? output({ send: { accepted: true, requestId: 'treq-77', delivery: 'queued' } })
      : { stdout: JSON.stringify({ ok: false, error: { code: 'timeout', details: { requestId: 'treq-77' } } }), stderr: '' },
    ['codex']
  )
  assert.equal(termRecovered.calls.filter(a => a[0] === 'terminal' && a[1] === 'send').length, 2)
  assert.equal(termRecovered.calls.at(-1)?.at(-1), 'treq-77')
  assert.equal(termRecovered.run.coordinator?.sendRequestId, 'treq-77')
  assert.equal(termRecovered.run.launched[0].stage, 'queued')

  const termUncertain = await exerciseTerminal(() => ({ stdout: '', stderr: '' }), ['codex'])
  fs.writeFileSync(path.join(termUncertain.run.reportDir, 'dispatch-codex.out'), JSON.stringify({ ok: true, result: { dispatchId: 'ctx_term_late' } }))
  assert.equal(reconcileRunStatus(termUncertain.run.clientRequestId)!.launched[0].status, 'accepted')

  const termRefused = await exerciseTerminal(() => ({ stdout: JSON.stringify({ ok: false, error: { code: 'terminal_not_found' } }), stderr: '' }), ['codex', 'devin'])
  assert.equal(termRefused.calls.filter(a => a[0] === 'agent' && a[1] === 'launch').length, 1, '终端明确不存在时回退启动单协调会话')

  // AbortSignal 在探测期间取消时不得发送任何消息或启动新会话
  const abortCtl = new AbortController()
  const abortedCalls: string[][] = []
  const abortedRun = await new Promise<CrReviewLaunchResult>(resolve => runMultiAgentReview({
    workspace: ws,
    config: { ...createDefaultConfig(), reviewers: ['codex', 'devin'] },
    catalog,
    clientRequestId: randomUUID(),
    resetRound: true,
    signal: abortCtl.signal,
    onSettled: resolve,
    execute: async (_bin, args) => {
      abortedCalls.push(args)
      abortCtl.abort()
      return output({ terminals: [], agents: [] })
    }
  }))
  assert.equal(abortedRun.launched.every(x => x.status === 'cancelled'), true)
  assert.equal(abortedCalls.some(a => a[1] === 'send' || a[1] === 'launch'), false)

  // 2. 遗留 CR 协调对话与编排子 worker 不会阻碍唯一活跃用户对话（structuredHostOwned: true）复用，且仅剩遗留 CR 对话时绝不误复用
  const identityWs = { ...ws, workspaceId: 'identity:wt2:local:demo-instance' }
  const chatCalls: string[][] = []
  const reusedWithLegacyCr = await new Promise<CrReviewLaunchResult>(resolve => runMultiAgentReview({
    workspace: identityWs,
    config: { ...createDefaultConfig(), reviewers: ['codex', 'devin'] },
    catalog,
    clientRequestId: randomUUID(),
    resetRound: true,
    onSettled: resolve,
    execute: async (_bin, args) => {
      chatCalls.push(args)
      const cmd = args.slice(0, 2).join(' ')
      if (cmd === 'terminal list') return output({ terminals: [] })
      if (cmd === 'agent list') {
        return output({
          agents: [
            { kind: 'chat', agent: 'antigravity', state: 'done', orcaSessionId: 'user-dev-chat', title: '重构登录逻辑' },
            { kind: 'chat', agent: 'codex', state: 'done', orcaSessionId: 'legacy-cr-coord', title: '执行项目 ReviewDock 协调简报' },
            { kind: 'chat', agent: 'claude', state: 'done', orcaSessionId: 'sub-worker-by-pane', title: '调度任务' },
            { kind: 'chat', agent: 'devin', state: 'done', orcaSessionId: 'sub-worker-by-childof', title: '子任务' }
          ]
        })
      }
      if (cmd === 'worktree ps') {
        // 模拟旧宿主未返回 address.worktree，验证本地 realpath 兜底匹配工作区
        return output({
          worktrees: [{
            worktreeId: 'repo-uuid::' + proj,
            hostId: 'local',
            path: proj,
            agents: [
              { orcaSessionId: 'user-dev-chat', parentPaneKey: null, structuredHostOwned: true, conversationName: '重构登录逻辑', activity: { listed: true } },
              { orcaSessionId: 'legacy-cr-coord', parentPaneKey: null, structuredHostOwned: true, conversationName: '执行项目 ReviewDock 协调简报', activity: { listed: true } },
              { orcaSessionId: 'sub-worker-by-pane', parentPaneKey: 'pane:user-dev-chat', structuredHostOwned: true, conversationName: '调度任务', activity: { listed: true } },
              { orcaSessionId: 'sub-worker-by-childof', parentPaneKey: null, structuredHostOwned: true, conversationName: '子任务', activity: { listed: true, childOf: 'user-dev-chat' } }
            ]
          }]
        })
      }
      if (cmd === 'agent send') {
        return output({ status: 'accepted', receipt: { requestId: 'req-u1', orcaSessionId: 'user-dev-chat', delivery: 'handed_to_agent' } })
      }
      throw Error('Unexpected command: ' + cmd)
    }
  }))
  assert.equal(reusedWithLegacyCr.coordinator?.strategy, 'focused-chat')
  assert.equal(reusedWithLegacyCr.coordinator?.reusedExisting, true)
  assert.equal(reusedWithLegacyCr.coordinator?.handle, 'orca_session_id:user-dev-chat')

  const onlyLegacyCrCalls: string[][] = []
  await new Promise<CrReviewLaunchResult>(resolve => runMultiAgentReview({
    workspace: identityWs,
    config: { ...createDefaultConfig(), reviewers: ['codex'] },
    catalog,
    clientRequestId: randomUUID(),
    resetRound: true,
    onSettled: resolve,
    execute: async (_bin, args) => {
      onlyLegacyCrCalls.push(args)
      const cmd = args.slice(0, 2).join(' ')
      if (cmd === 'terminal list') return output({ terminals: [] })
      if (cmd === 'agent list') return output({ agents: [{ kind: 'chat', agent: 'codex', state: 'done', orcaSessionId: 'legacy-cr-only', title: '[CR R1] 历史评审' }] })
      if (cmd === 'worktree ps') return output({ worktrees: [{ worktreeId: identityWs.workspaceId, agents: [{ orcaSessionId: 'legacy-cr-only', conversationName: '[CR R1] 历史评审', activity: { listed: true } }] }] })
      if (cmd === 'agent launch') return { stdout: reply(), stderr: '' }
      throw Error('Unexpected command: ' + cmd)
    }
  }))
  assert.equal(onlyLegacyCrCalls.some(a => a[1] === 'send'), false, '仅剩历史 CR 会话时不得将其当成用户对话复用')
  assert.equal(onlyLegacyCrCalls.filter(a => a[1] === 'launch').length, 1)

  // 3. 跨轮复审保留首轮 reviewScope 与基准参考、外部第 2 轮继承范围、干净分支提示与无 git 降级
  const gitRepo = path.join(dir, 'cross-scope-repo')
  fs.mkdirSync(gitRepo)
  const git = (...args: string[]) => execFileSync('git', ['-C', gitRepo, ...args], { encoding: 'utf8' }).trim()
  git('init', '-b', 'main')
  git('config', 'user.name', 'test')
  git('config', 'user.email', 'test@example.invalid')
  fs.writeFileSync(path.join(gitRepo, 'x.ts'), 'export const x = 1\n')
  git('add', '.')
  git('commit', '-qm', 'init')
  fs.writeFileSync(path.join(gitRepo, 'x.ts'), 'export const x = 2\n')
  git('commit', '-qam', 'second')

  const cleanBranchScope = await resolveGitScopeAsync(gitRepo, 'branch', 'ws-git')
  assert.ok(cleanBranchScope.promptText.includes('working tree is clean (0 uncommitted changes)'))

  // 无 git 可执行文件时，普通非 Git 文件夹安全降级为 non-git，而真实 .git 仓库保持抛错
  const plainDir = path.join(dir, 'no-git-plain')
  fs.mkdirSync(plainDir)
  const prevPath = process.env.PATH
  process.env.PATH = dir
  try {
    const fallbackNonGit = await previewWorkspaceScopeAsync(plainDir, 'auto', 'ws-plain')
    assert.equal(fallbackNonGit.effectiveMode, 'conversation')
    await assert.rejects(previewWorkspaceScopeAsync(gitRepo, 'auto', 'ws-git'))
  } finally {
    process.env.PATH = prevPath
  }

  // Orchestrated 外部第 2 轮自动继承 pointerRun 的 reviewScope 与 resolvedScopeSummary
  const gitWs = { workspaceId: 'id:git::' + gitRepo, path: gitRepo, displayName: 'cross-scope', project: 'cross-scope', branch: 'main', kind: 'worktree' as const, hostId: 'local' }
  const dfCfg = createDefaultConfig()
  dfCfg.reviewers = ['codex', 'devin']
  dfCfg.reviewPolicy.reviewScope = 'last-commit'
  dfCfg.reviewPolicy.allowDirectFixAndReReview = true
  dfCfg.reviewPolicy.fixWithReviewer = true
  const orchR1 = await new Promise<CrReviewLaunchResult>(resolve => runMultiAgentReview({
    workspace: gitWs,
    dispatchMode: 'orchestrated',
    config: dfCfg,
    catalog,
    clientRequestId: randomUUID(),
    resetRound: true,
    onSettled: resolve,
    execute: async () => ({ stdout: reply(), stderr: '' })
  }))
  fs.writeFileSync(orchR1.launched[0].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\nIssue\n')
  fs.writeFileSync(orchR1.launched[1].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nClean\n')
  fs.writeFileSync(path.join(orchR1.reportDir, 'fix-summary-codex.md'), '<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":1,"changedFiles":["x.ts"],"testsPassed":true} -->\nFixed\n')
  reconcileRunStatus(orchR1.clientRequestId)
  const extR2Dir = path.join(path.dirname(orchR1.reportDir), '20990101T000000Z-r2')
  fs.mkdirSync(extR2Dir)
  fs.writeFileSync(path.join(extR2Dir, 'spec-devin.md'), `# devin Cross-Review (Round 2 / 3)\nProject directory: ${gitRepo}\nExpected reviewers: devin\n`)
  const extDiscovered = latestWorkspaceRun(gitWs, 3)!
  assert.equal(extDiscovered.round, 2)
  assert.equal(extDiscovered.reviewScope, 'last-commit')
  assert.ok(extDiscovered.resolvedScopeSummary?.includes('Peer fixes in the working tree'))

  // 4. cr.getScopePreview 拒绝受保护路径（如临时目录），且命令入口无 expectedScopeToken 时新提交不会误复用旧活跃运行
  const host = mockHost()
  let activeWs = { id: gitWs.workspaceId, name: gitWs.displayName, kind: 'worktree' as const, branch: 'main', path: os.tmpdir(), hostId: 'local' }
  host.respond('workspace.readContext', () => ({ workspaceId: activeWs.id, displayName: activeWs.name, branch: activeWs.branch, terminals: [] }))
  host.respond('workspace.list', () => ({ workspaces: [activeWs], truncated: false }))
  const worker = await mountWorker(main, { host })
  await assert.rejects(worker.request('cr.getScopePreview', {}), /Project validation failed/)

  activeWs = { id: gitWs.workspaceId, name: gitWs.displayName, kind: 'worktree' as const, branch: 'main', path: gitRepo, hostId: 'local' }
  fs.writeFileSync(process.env.CR_MODEL_SWITCHER_ORCA_BIN!, `#!/usr/bin/env python3
import json, sys
args = sys.argv[1:]
if args[:2] == ['worktree', 'show']:
  print(json.dumps({'ok': True, 'result': {'worktree': {'id': ${JSON.stringify(gitWs.workspaceId.replace(/^id:/, ''))}, 'hostId': 'local', 'path': ${JSON.stringify(fs.realpathSync(gitRepo))}}}}))
elif args[:2] == ['worktree', 'ps']:
  print(json.dumps({'ok': True, 'result': {'truncated': False, 'worktrees': [{'worktreeId': ${JSON.stringify(gitWs.workspaceId.replace(/^id:/, ''))}, 'hostId': 'local', 'workspaceKind': 'git', 'path': ${JSON.stringify(fs.realpathSync(gitRepo))}, 'agents': []}]}}))
elif args[:2] == ['terminal', 'list']:
  print(json.dumps({'ok': True, 'result': {'terminals': []}}))
elif args[:2] == ['agent', 'list']:
  print(json.dumps({'ok': True, 'result': {'agents': []}}))
else:
  print(${JSON.stringify(reply())})
`, { mode: 0o700 })

  const stateSnap = await worker.request('cr.setReviewPolicy', { reviewScope: 'last-commit', allowDirectFixAndReReview: false })
  const cmdRun1 = await worker.request('cr.runReview', { clientRequestId: randomUUID(), expectedRevision: stateSnap.revision })
  // 新提交产生后，即使未传 expectedScopeToken（模拟命令面板入口），也不得复用旧提交的活跃运行
  fs.writeFileSync(path.join(gitRepo, 'x.ts'), 'export const x = 3\n')
  git('add', '.')
  git('commit', '-qm', 'third commit')
  const cmdRun2 = await worker.request('cr.runReview', { clientRequestId: randomUUID(), expectedRevision: stateSnap.revision })
  assert.notEqual(cmdRun2.runId, cmdRun1.runId, '新提交产生后未传 expectedScopeToken 的入口必须启动新评审而非复用旧范围运行')
  await worker.deactivate()
}))

test('wrapped dispatch-codex.out parsing, dispatch_inactive worker-release retry, and keeping 1 coordinator session open', async () => isolated(async dir => {
  const proj = path.join(dir, 'close-policy-repo')
  fs.mkdirSync(proj, { recursive: true })
  const ws = workspace(proj)
  const catalog = discoverCatalog(true)
  const cfg = createDefaultConfig()
  cfg.reviewers = ['codex', 'antigravity']
  cfg.reviewPolicy.allowDirectFixAndReReview = false
  cfg.reviewPolicy.autoCloseCompletedSessions = true

  const calls: string[][] = []
  let agyAttempts = 0
  const execMock = async (_bin: string, args: string[]) => {
    calls.push(args)
    if (args[0] === 'terminal' && args[1] === 'list') {
      return { stdout: JSON.stringify({ ok: true, result: { terminals: [], visualLayouts: [] } }), stderr: '' }
    }
    if (args[0] === 'agent' && args[1] === 'list') {
      return { stdout: JSON.stringify({ ok: true, result: { agents: [] } }), stderr: '' }
    }
    if (args[0] === 'agent' && args[1] === 'launch') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: { outcome: { kind: 'terminal', handle: 'term_coord_keep_regression' }, prompt: { outcome: 'delivered' }, operationId: 'op-keep-coord' }
        }),
        stderr: ''
      }
    }
    if (args[0] === 'orchestration' && args[1] === 'worker-release') {
      const dispatch = args[args.indexOf('--dispatch') + 1]
      if (dispatch === 'ctx_agy_reg_ready') {
        agyAttempts++
        if (agyAttempts === 1) {
          throw Object.assign(new Error('dispatch_inactive'), {
            stderr: 'error: dispatch_inactive: Dispatch ctx_agy_reg_ready is ready; only a settled worker can release.'
          })
        }
      }
      return { stdout: JSON.stringify({ ok: true, result: { released: true } }), stderr: '' }
    }
    return { stdout: JSON.stringify({ ok: true }), stderr: '' }
  }

  const run = runMultiAgentReview({ workspace: ws, config: cfg, catalog, clientRequestId: randomUUID(), uiLocale: 'zh', execute: execMock })
  await tick()

  // Wrapper JSON format (top-level dispatchId & terminal) for codex + native format for antigravity
  fs.writeFileSync(path.join(run.reportDir, 'dispatch-codex.out'), JSON.stringify({
    ok: true,
    policyVersion: 2,
    dispatchId: 'ctx_codex_reg_wrapped',
    runId: 'run_reg_1',
    terminal: 'structworker_codex_reg',
    orcaSessionId: '6fe44f91-e624-4cb4-8fb5-33f8e88c442f'
  }, null, 2))
  fs.writeFileSync(path.join(run.reportDir, 'dispatch-antigravity.out'), JSON.stringify({
    ok: true,
    result: { dispatchId: 'ctx_agy_reg_ready', runId: 'run_reg_1', terminal: 'structworker_agy_reg', mode: 'structured' }
  }))
  fs.writeFileSync(run.launched[0].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nOK\n')
  fs.writeFileSync(run.launched[1].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nOK\n')
  for (const s of ['codex', 'antigravity']) {
    fs.writeFileSync(path.join(run.reportDir, `${s}-cross-review.md`), '```reviewdock-cross-review\n{"round":1,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n')
  }

  const t0 = 1_800_000_000_000
  const pass1 = (await finalizeRunLifecycle({ run, uiLocale: 'zh', execute: execMock, now: t0, retryBackoffMs: 2_500 }))!
  assert.equal(pass1.launched[0].dispatchId, 'ctx_codex_reg_wrapped')
  assert.equal(pass1.launched[0].sessionCloseStatus, 'closed')
  assert.equal(pass1.launched[1].sessionCloseStatus, undefined)
  assert.equal(needsPostReviewFinalization(pass1), true)

  const pass2 = (await finalizeRunLifecycle({ run: pass1, uiLocale: 'zh', execute: execMock, now: t0 + 4_000, retryBackoffMs: 2_500 }))!
  assert.equal(pass2.launched[1].sessionCloseStatus, 'closed')
  assert.equal(pass2.sessionsClosedCount, 2)
  assert.equal(calls.some(a => a[0] === 'terminal' && a[1] === 'close' && a.includes('term_coord_keep_regression')), false)
  assert.equal(needsPostReviewFinalization(pass2), false)
}))

test('full-repo review scope works across clean/dirty/unborn/shallow/disconnected Git repos and non-Git folders, with stable scopeToken, full-repo specs, and Round 2+ convergence lock', async () => isolated(async dir => {
  const catalog = discoverCatalog(true)

  // 1. Non-Git directory -> effectiveMode: 'full-repo', isGit: false, stable non-empty scopeToken
  const nonGitA = path.join(dir, 'plain-full-a')
  const nonGitB = path.join(dir, 'plain-full-b')
  fs.mkdirSync(nonGitA)
  fs.mkdirSync(nonGitB)
  fs.writeFileSync(path.join(nonGitA, 'index.ts'), 'export const ok = true\n')

  const pNonGit1 = await previewWorkspaceScopeAsync(nonGitA, 'full-repo', 'ws-non-git')
  const pNonGit2 = await previewWorkspaceScopeAsync(nonGitA, 'full-repo', 'ws-non-git')
  const pNonGitOtherDir = await previewWorkspaceScopeAsync(nonGitB, 'full-repo', 'ws-non-git')
  const pNonGitOtherWs = await previewWorkspaceScopeAsync(nonGitA, 'full-repo', 'ws-non-git-2')
  assert.equal(pNonGit1.requestedMode, 'full-repo')
  assert.equal(pNonGit1.effectiveMode, 'full-repo')
  assert.equal(pNonGit1.isGit, false)
  assert.ok(pNonGit1.scopeToken && pNonGit1.scopeToken.length >= 16)
  assert.equal(pNonGit1.scopeToken, pNonGit2.scopeToken, 'non-Git full-repo scopeToken must be deterministic')
  assert.notEqual(pNonGit1.scopeToken, pNonGitOtherDir.scopeToken, 'distinct directories must yield distinct scopeTokens')
  assert.notEqual(pNonGit1.scopeToken, pNonGitOtherWs.scopeToken, 'distinct workspaceIds must yield distinct scopeTokens')

  // 2. Unborn Git repo (0 commits) -> full-repo succeeds with valid scopeToken (never empty/error)
  const repo = path.join(dir, 'full-scope-repo')
  fs.mkdirSync(repo)
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim()
  git('init', '-b', 'main')
  git('config', 'user.name', 'tester')
  git('config', 'user.email', 'tester@example.invalid')
  const unbornFull = await resolveGitScopeAsync(repo, 'full-repo', 'ws-full')
  assert.equal(unbornFull.preview.requestedMode, 'full-repo')
  assert.equal(unbornFull.preview.effectiveMode, 'full-repo')
  assert.equal(unbornFull.preview.isGit, true)
  assert.ok(unbornFull.preview.scopeToken)
  assert.ok(unbornFull.promptText.includes('entire repository source code'))
  assert.ok(unbornFull.promptText.includes('.gitignore'))
  assert.ok(unbornFull.promptText.includes('node_modules/'))
  assert.ok(unbornFull.promptText.includes('.venv/'))
  assert.ok(unbornFull.promptText.includes('dist/'))

  // 3. Clean Git repo -> dirty -> new commit -> scopeToken reflects HEAD & working tree digest
  fs.writeFileSync(path.join(repo, 'app.ts'), 'export const v = 1\n')
  git('add', '.')
  git('commit', '-qm', 'initial')
  const cleanFull1 = await previewWorkspaceScopeAsync(repo, 'full-repo', 'ws-full')
  const cleanFull2 = await previewWorkspaceScopeAsync(repo, 'full-repo', 'ws-full')
  assert.equal(cleanFull1.effectiveMode, 'full-repo')
  assert.equal(cleanFull1.uncommittedCount, 0)
  assert.equal(cleanFull1.scopeToken, cleanFull2.scopeToken)
  assert.notEqual(cleanFull1.scopeToken, unbornFull.preview.scopeToken)

  fs.writeFileSync(path.join(repo, 'extra.ts'), 'export const e = 2\n')
  const dirtyFull = await previewWorkspaceScopeAsync(repo, 'full-repo', 'ws-full')
  assert.equal(dirtyFull.effectiveMode, 'full-repo')
  assert.equal(dirtyFull.uncommittedCount, 1)
  assert.notEqual(dirtyFull.scopeToken, cleanFull1.scopeToken)

  git('add', '.')
  git('commit', '-qm', 'second')
  const afterCommitFull = await previewWorkspaceScopeAsync(repo, 'full-repo', 'ws-full')
  assert.notEqual(afterCommitFull.scopeToken, dirtyFull.scopeToken)
  assert.notEqual(afterCommitFull.scopeToken, cleanFull1.scopeToken)

  // 4. Shallow clone (missing parent commit) & disconnected origin/main -> full-repo STILL succeeds
  const shallow = path.join(dir, 'shallow-full')
  git('clone', '-q', '--depth', '1', pathToFileURL(repo).href, shallow)
  const shallowFull = await previewWorkspaceScopeAsync(shallow, 'full-repo', 'ws-shallow')
  assert.equal(shallowFull.effectiveMode, 'full-repo')
  assert.ok(shallowFull.scopeToken)

  const disconnected = git('commit-tree', 'HEAD^{tree}', '-m', 'orphan')
  git('update-ref', 'refs/remotes/origin/main', disconnected)
  const disconnectedFull = await previewWorkspaceScopeAsync(repo, 'full-repo', 'ws-full')
  assert.equal(disconnectedFull.effectiveMode, 'full-repo')
  assert.ok(disconnectedFull.scopeToken)

  // 5. Missing git binary in PATH -> full-repo still works cleanly for both plain folder and git repo
  const prevPath = process.env.PATH
  process.env.PATH = dir
  try {
    const noGitPlain = await previewWorkspaceScopeAsync(nonGitA, 'full-repo', 'ws-non-git')
    assert.equal(noGitPlain.effectiveMode, 'full-repo')
    assert.ok(noGitPlain.scopeToken)
    const noGitRepo = await previewWorkspaceScopeAsync(repo, 'full-repo', 'ws-full')
    assert.equal(noGitRepo.effectiveMode, 'full-repo')
    assert.ok(noGitRepo.scopeToken)
  } finally {
    process.env.PATH = prevPath
  }

  // 6. Worker cr.setReviewScope + cr.getScopePreview + cr.runReview with expectedScopeToken + spec content validation
  const ws = { workspaceId: 'id:fullrepo::' + repo, path: repo, displayName: 'main', project: 'full-scope-repo', branch: 'main', kind: 'worktree' as const, hostId: 'local' }
  const host = mockHost()
  host.respond('workspace.readContext', { workspaceId: ws.workspaceId, displayName: ws.displayName, branch: ws.branch, terminals: [] })
  host.respond('workspace.list', { workspaces: [{ id: ws.workspaceId, name: ws.displayName, kind: 'worktree', branch: ws.branch, path: repo, hostId: 'local' }], truncated: false })
  fs.writeFileSync(process.env.CR_MODEL_SWITCHER_ORCA_BIN!, `#!/usr/bin/env python3
import json, sys
args = sys.argv[1:]
if args[:2] == ['worktree', 'show']:
  print(json.dumps({'ok': True, 'result': {'worktree': {'id': ${JSON.stringify(ws.workspaceId.replace(/^id:/, ''))}, 'hostId': 'local', 'path': ${JSON.stringify(fs.realpathSync(repo))}}}}))
elif args[:2] == ['worktree', 'ps']:
  print(json.dumps({'ok': True, 'result': {'truncated': False, 'worktrees': [{'worktreeId': ${JSON.stringify(ws.workspaceId.replace(/^id:/, ''))}, 'hostId': 'local', 'workspaceKind': 'git', 'path': ${JSON.stringify(fs.realpathSync(repo))}, 'agents': []}]}}))
elif args[:2] == ['terminal', 'list']:
  print(json.dumps({'ok': True, 'result': {'terminals': []}}))
elif args[:2] == ['agent', 'list']:
  print(json.dumps({'ok': True, 'result': {'agents': []}}))
else:
  print(${JSON.stringify(reply())})
`, { mode: 0o700 })

  const worker = await mountWorker(main, { host })
  const snapFull = await worker.request('cr.setReviewScope', { reviewScope: 'full-repo' })
  assert.equal(snapFull.config.reviewPolicy.reviewScope, 'full-repo')
  const preview = await worker.request('cr.getScopePreview', {})
  assert.equal(preview.requestedMode, 'full-repo')
  assert.equal(preview.effectiveMode, 'full-repo')
  assert.ok(preview.scopeToken)

  // Stale expectedScopeToken is rejected with REVIEW_SCOPE_CHANGED
  await assert.rejects(
    worker.request('cr.runReview', { clientRequestId: randomUUID(), expectedRevision: snapFull.revision, scope: 'full-repo', expectedScopeToken: 'stale-token' }),
    /REVIEW_SCOPE_CHANGED/
  )

  const snapAutoFix = await worker.request('cr.setReviewPolicy', { allowDirectFixAndReReview: true, maxRounds: 4, expectedRevision: snapFull.revision })
  const launched = await worker.request('cr.runReview', {
    clientRequestId: randomUUID(),
    expectedRevision: snapAutoFix.revision,
    focus: 'Focus on auth & payment modules',
    scope: 'full-repo',
    expectedScopeToken: preview.scopeToken
  })
  assert.equal(launched.reviewScope, 'full-repo')
  assert.equal(launched.scopeToken, preview.scopeToken)
  assert.ok(launched.resolvedScopeSummary?.startsWith('full-repo'))

  const reviewerSpec = fs.readFileSync(path.join(launched.reportDir, 'spec-codex.md'), 'utf8')
  assert.ok(reviewerSpec.includes('Scope mode: full-repo'))
  assert.ok(reviewerSpec.includes('entire repository source code'))
  assert.ok(reviewerSpec.includes('.gitignore'))
  assert.ok(reviewerSpec.includes('node_modules/'))
  assert.ok(reviewerSpec.includes('vendor/'))
  assert.ok(reviewerSpec.includes('.venv/'))
  assert.ok(reviewerSpec.includes('dist/'))
  assert.ok(reviewerSpec.includes('.next/'))
  assert.ok(reviewerSpec.includes('.cache/'))
  assert.ok(reviewerSpec.includes('binary/media files'))
  assert.ok(reviewerSpec.includes('Focus on auth & payment modules'))
  assert.ok(reviewerSpec.includes('Focus layering rule'))

  const originFixPlan = {
    executor: 'origin' as const,
    agent: 'antigravity' as const,
    reason: 'ok' as const,
    autoFixRequested: true,
    fixWithReviewerRequested: false,
    hasIndependentReReview: true
  }
  const coordSpec = buildCoordinatorSpecMarkdown(launched, snapAutoFix.config, catalog, 'zh', { reusedExisting: true, agent: 'antigravity', fixPlan: originFixPlan })
  assert.ok(coordSpec.includes('## Full-Repository Review Scope'))
  assert.ok(coordSpec.includes('entire repository source code'))
  assert.ok(coordSpec.includes('node_modules/'))
  assert.ok(coordSpec.includes('Additional review focus: Focus on auth & payment modules'))
  assert.ok(coordSpec.includes('forbid re-scanning the entire repository'))

  // 7. Round 2+ auto-fix verification keeps Round 2+ Convergence Lock and never re-scans the entire repository
  const round2Run = { ...launched, round: 2, fixedBy: 'antigravity' as const, fixPlan: originFixPlan }
  const round2Spec = buildReviewSpecMarkdown('codex', round2Run, 'should-not-rescan', path.join(launched.reportDir, 'codex-r2.md'), 'zh', {
    fixedBy: 'antigravity',
    fixReportPath: path.join(launched.reportDir, 'fix-summary-antigravity.md'),
    previousRunId: launched.runId,
    previousReports: [launched.launched[0].reportPath],
    originReviewers: ['codex'],
    nextRound: 2,
    baselineScopeSummary: launched.resolvedScopeSummary
  })
  assert.ok(round2Spec.includes('Round 2+ Convergence Lock'))
  assert.ok(round2Spec.includes('re-scan the entire repository'))
  assert.equal(round2Spec.includes('Scope mode: full-repo'), false, 'Round 2+ peer spec must audit only fixes/regressions, not re-scan full repo')
  const round2CoordSpec = buildCoordinatorSpecMarkdown(round2Run, snapAutoFix.config, catalog, 'zh', { reusedExisting: true, agent: 'antigravity' })
  assert.ok(round2CoordSpec.includes('Round 2+ Full-Repository Convergence Lock'))
  assert.equal(round2CoordSpec.includes('## Full-Repository Review Scope'), false)

  await worker.deactivate()
}))

test('M1: resolveNextRound keeps round on incomplete/failed/stopped, resets on scope change, caps at maxRounds, and gates Convergence Lock', async () => isolated(async dir => {
  const proj = path.join(dir, 'm1-proj')
  fs.mkdirSync(proj)
  const git = (...args: string[]) => execFileSync('git', ['-C', proj, ...args], { encoding: 'utf8' }).trim()
  git('init', '-b', 'main')
  const commit = (msg: string) =>
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', msg)
  fs.writeFileSync(path.join(proj, 'app.ts'), 'export const v = 1\n')
  git('add', '.')
  commit('init')
  git('switch', '-qc', 'feat/m1')
  fs.writeFileSync(path.join(proj, 'app.ts'), 'export const v = 2\n')
  git('add', '.')
  commit('feat change')

  const ws = workspace(proj)
  const catalog = discoverCatalog(true)
  const cfg = createDefaultConfig()
  cfg.reviewers = ['codex']
  cfg.reviewPolicy.maxRounds = 3

  // 1. Direct unit checks on resolveNextRound
  const now = Date.now()
  const baseRun = (over: Partial<CrReviewLaunchResult>): CrReviewLaunchResult => ({
    runId: 'run-m1-base',
    revision: 1,
    clientRequestId: 'req-m1-base',
    round: 1,
    startedAt: now - 5000,
    reportDir: path.join(dir, '报告', 'bucket', 'run-m1-base'),
    project: 'm1',
    workspaceId: ws.workspaceId,
    workspacePath: proj,
    hostId: 'local',
    kind: 'folder',
    branch: ws.branch,
    focus: '',
    maxRounds: 3,
    allowPassAtMaxRoundsWithoutMediumOrHigh: true,
    reviewScope: 'auto',
    scopeToken: 'tok-A',
    selectionSource: 'configured',
    authorizedSubstitutes: [],
    expected: ['codex'],
    actual: ['codex'],
    failed: [],
    reportsComplete: true,
    launched: [
      {
        agent: 'codex',
        requested: { model: 'gpt-5.4' },
        effective: { model: 'gpt-5.4' },
        stage: 'reportReady',
        status: 'accepted',
        reportPath: path.join(dir, '报告', 'bucket', 'run-m1-base', 'codex-review.md'),
        findings: { parsed: true, verdict: 'blocked', high: 1, medium: 0, low: 0, info: 0, blocking: 1, total: 1 }
      }
    ],
    ...over
  })

  // Incomplete / failed / stopped must NEVER jump to Round 2
  assert.equal(resolveNextRound(baseRun({ reportsComplete: false }), ws, now, false, { scopeToken: 'tok-A', reviewScope: 'auto', maxRounds: 3 }), 1)
  assert.equal(resolveNextRound(baseRun({ failed: ['codex'] }), ws, now, false, { scopeToken: 'tok-A', reviewScope: 'auto', maxRounds: 3 }), 1)
  assert.equal(resolveNextRound(baseRun({ round: 2, stopRequestedAt: now - 1000 }), ws, now, false, { scopeToken: 'tok-A', reviewScope: 'auto', maxRounds: 3 }), 2)

  // ScopeToken or reviewScope change resets to Round 1
  assert.equal(resolveNextRound(baseRun({ round: 2 }), ws, now, false, { scopeToken: 'tok-B', reviewScope: 'auto', maxRounds: 3 }), 1)
  assert.equal(resolveNextRound(baseRun({ round: 2 }), ws, now, false, { scopeToken: 'tok-A', reviewScope: 'full-repo', maxRounds: 3 }), 1)

  // Same scope with blocking findings increments round and caps strictly at maxRounds (never Round 4 / 3)
  assert.equal(resolveNextRound(baseRun({ round: 1 }), ws, now, false, { scopeToken: 'tok-A', reviewScope: 'auto', maxRounds: 3 }), 2)
  assert.equal(resolveNextRound(baseRun({ round: 3 }), ws, now, false, { scopeToken: 'tok-A', reviewScope: 'auto', maxRounds: 3 }), 3)

  // 2. End-to-end: failed Round 1 retry stays Round 1 and omits Convergence Lock; confirmed same-scope Round 2 includes Previous Round Context + Convergence Lock
  const execOk = async () => ({ stdout: reply(), stderr: '' })
  const r1Fail = runMultiAgentReview({ workspace: ws, config: cfg, catalog, clientRequestId: randomUUID(), dispatchMode: 'direct', execute: async () => { throw Error('agent offline') } })
  await tick()
  const r1Retry = runMultiAgentReview({ workspace: ws, config: cfg, catalog, clientRequestId: randomUUID(), dispatchMode: 'direct', execute: execOk })
  await tick()
  assert.equal(r1Retry.round, 1, 'Retry after failed Round 1 must remain Round 1')
  const retrySpec = fs.readFileSync(path.join(r1Retry.reportDir, 'spec-codex.md'), 'utf8')
  assert.equal(retrySpec.includes('Round 2+ Convergence Lock'), false, 'Retry without prior context must NOT inject Convergence Lock')

  // Manual buildReviewSpecMarkdown for round=2 WITHOUT handoffContext or previousReports must NOT inject Convergence Lock
  const noCtxSpec = buildReviewSpecMarkdown('codex', { ...r1Retry, round: 2 }, 'scope', path.join(r1Retry.reportDir, 'codex-review.md'), 'en')
  assert.equal(noCtxSpec.includes('Round 2+ Convergence Lock'), false, 'Round 2 without handoffContext or prior report refs must NOT inject Convergence Lock')

  // Complete Round 1 with High finding -> same-scope Round 2 injects Previous Round Context + Convergence Lock
  fs.writeFileSync(r1Retry.launched[0].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\nBug\n')
  const r1Done = reconcileRunStatus(r1Retry.clientRequestId)!
  assert.equal(r1Done.reportsComplete, true)
  const r2SameScope = runMultiAgentReview({ workspace: ws, config: cfg, catalog, clientRequestId: randomUUID(), dispatchMode: 'direct', execute: execOk })
  await tick()
  assert.equal(r2SameScope.round, 2)
  const r2Spec = fs.readFileSync(path.join(r2SameScope.reportDir, 'spec-codex.md'), 'utf8')
  assert.ok(r2Spec.includes('## Previous Round Context'))
  assert.ok(r2Spec.includes(r1Retry.launched[0].reportPath))
  assert.ok(r2Spec.includes('Round 2+ Convergence Lock'))

  // New user commit changes scopeToken -> resets to Round 1 without Convergence Lock
  fs.writeFileSync(r2SameScope.launched[0].reportPath, '<!-- reviewdock-summary {"round":2,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\nBug\n')
  reconcileRunStatus(r2SameScope.clientRequestId)
  fs.writeFileSync(path.join(proj, 'app.ts'), 'export const v = 3\n')
  git('add', '.')
  commit('new unrelated work')
  const rNewWork = runMultiAgentReview({ workspace: ws, config: cfg, catalog, clientRequestId: randomUUID(), dispatchMode: 'direct', execute: execOk })
  await tick()
  assert.equal(rNewWork.round, 1, 'New commit changing scopeToken must reset to Round 1')
  const newWorkSpec = fs.readFileSync(path.join(rNewWork.reportDir, 'spec-codex.md'), 'utf8')
  assert.equal(newWorkSpec.includes('Round 2+ Convergence Lock'), false)
  assert.equal(r1Fail.round, 1)
}))

test('M2: evaluateGate unifies roundGate, summary docs, HISTORY, and cycle continuation without blocking on Low/Info', async () => isolated(async dir => {
  const proj = path.join(dir, 'm2-proj')
  fs.mkdirSync(proj)
  const ws = workspace(proj)
  const catalog = discoverCatalog(true)
  const execOk = async () => ({ stdout: reply(), stderr: '' })

  // Case 1: Round 1 with ONLY Low findings (maxRounds=3, allowPass=false) -> NEEDS_SIGN_OFF on every round (O6 D1), NEVER BLOCKED, NEVER Round 2
  const cfgLow = createDefaultConfig()
  cfgLow.reviewers = ['codex']
  cfgLow.reviewPolicy = { maxRounds: 3, allowPassAtMaxRoundsWithoutMediumOrHigh: false, allowDirectFixAndReReview: false, autoCloseCompletedSessions: false }
  const runLow = runMultiAgentReview({ workspace: ws, config: cfgLow, catalog, clientRequestId: randomUUID(), dispatchMode: 'direct', execute: execOk })
  await tick()
  fs.writeFileSync(runLow.launched[0].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"PASS_WITH_NOTES","high":0,"medium":0,"low":2,"info":0} -->\nMinor naming suggestions.\n')
  const settledLow = (await finalizeRunLifecycle({ run: reconcileRunStatus(runLow.clientRequestId)!, uiLocale: 'en', execute: execOk }))!
  assert.equal(settledLow.gate?.verdict, 'NEEDS_SIGN_OFF')
  assert.equal(settledLow.gate?.needsNextRound, false)
  assert.equal(evaluateGate(settledLow).verdict, 'NEEDS_SIGN_OFF')
  assert.equal(roundGate(cfgLow.reviewPolicy, 1, 0, 2, true), 'needsSignOff')
  const lowSummary = fs.readFileSync(settledLow.summaryDocPath!, 'utf8')
  const lowHistory = fs.readFileSync(settledLow.historyDocPath!, 'utf8')
  const latestSummary = fs.readFileSync(path.join(path.dirname(settledLow.reportDir), 'LATEST-SUMMARY.md'), 'utf8')
  assert.ok(lowSummary.includes('NEEDS_SIGN_OFF') && !lowSummary.includes('BLOCKED'), 'Low-only summary must NEVER say BLOCKED')
  assert.ok(latestSummary.includes('NEEDS_SIGN_OFF') && !latestSummary.includes('BLOCKED'))
  assert.ok(lowHistory.includes('NEEDS_SIGN_OFF') && !lowHistory.includes('BLOCKED'))
  assert.equal(resolveNextRound(settledLow, ws, Date.now(), false, { scopeToken: settledLow.scopeToken, reviewScope: settledLow.reviewScope, maxRounds: 3 }), 1)

  // Case 2: At maxRounds with Low > 0 and allowPass=false -> NEEDS_SIGN_OFF (still NOT BLOCKED)
  const gateSignOff = evaluateGate({ ...settledLow, round: 3, maxRounds: 3, allowPassAtMaxRoundsWithoutMediumOrHigh: false })
  assert.equal(gateSignOff.verdict, 'NEEDS_SIGN_OFF')
  assert.equal(gateSignOff.needsNextRound, false)
  assert.equal(roundGate({ maxRounds: 3, allowPassAtMaxRoundsWithoutMediumOrHigh: false }, 3, 0, 2, true), 'needsSignOff')

  // Case 3: Info-only findings -> PASS_WITH_NOTES even at maxRounds with allowPass=false
  const runInfo = runMultiAgentReview({ workspace: ws, config: cfgLow, catalog, clientRequestId: randomUUID(), dispatchMode: 'direct', execute: execOk })
  await tick()
  fs.writeFileSync(runInfo.launched[0].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":3} -->\nFYI notes.\n')
  const stInfo = reconcileRunStatus(runInfo.clientRequestId)!
  assert.equal(stInfo.gate?.verdict, 'PASS_WITH_NOTES')
  assert.equal(stInfo.gate?.needsNextRound, false)
  assert.equal(evaluateGate({ ...stInfo, round: 3, maxRounds: 3, allowPassAtMaxRoundsWithoutMediumOrHigh: false }).verdict, 'PASS_WITH_NOTES')
  assert.equal(resolveNextRound(stInfo, ws, Date.now(), false, { scopeToken: stInfo.scopeToken, reviewScope: stInfo.reviewScope, maxRounds: 3 }), 1)

  // Case 4: All-zero -> PASS; High/Medium > 0 -> BLOCKED; stopped -> STOPPED; incomplete -> INCOMPLETE
  assert.equal(evaluateGate({ ...stInfo, launched: [{ ...stInfo.launched[0], findings: { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0 } }] }).verdict, 'PASS')
  assert.equal(evaluateGate({ ...stInfo, launched: [{ ...stInfo.launched[0], findings: { parsed: true, verdict: 'blocked', high: 0, medium: 1, low: 0, info: 0, blocking: 1, total: 1 } }] }).verdict, 'BLOCKED')
  assert.equal(evaluateGate({ ...stInfo, stopRequestedAt: Date.now(), launched: [{ ...stInfo.launched[0], stage: 'promptDelivered', status: 'cancelled' }] }).verdict, 'STOPPED')
  assert.equal(evaluateGate({ ...stInfo, reportsComplete: false, launched: [{ ...stInfo.launched[0], status: 'failed', stage: 'cliExited' }] }).verdict, 'INCOMPLETE')
}))

test('M3: coordinator skipped/halted decision files, fixing idle watchdog, and mechanical convergence-halt stop enforcement', async () => isolated(async dir => {
  const proj = path.join(dir, 'm3-proj')
  fs.mkdirSync(proj)
  const git = (...args: string[]) => execFileSync('git', ['-C', proj, ...args], { encoding: 'utf8' }).trim()
  git('init', '-b', 'main')
  fs.writeFileSync(path.join(proj, 'src.ts'), 'export const x = 1\n')
  git('add', '.')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', 'init')

  const ws = workspace(proj)
  const catalog = discoverCatalog(true)
  const cfg = createDefaultConfig()
  cfg.reviewers = ['codex', 'devin']
  cfg.reviewPolicy.allowDirectFixAndReReview = true
  cfg.reviewPolicy.maxRounds = 3

  const sentToChat: string[][] = []
  const execChat = async (_bin: string, args: string[]) => {
    const cmd = args.slice(0, 2).join(' ')
    if (cmd === 'terminal list') return { stdout: JSON.stringify({ ok: true, result: { terminals: [], visualLayouts: [] } }), stderr: '' }
    if (cmd === 'agent list') {
      return { stdout: JSON.stringify({ ok: true, result: { agents: [{ kind: 'chat', agent: 'antigravity', state: 'idle', orcaSessionId: 'm3-chat-1', title: 'Main Chat' }] } }), stderr: '' }
    }
    if (cmd === 'worktree ps') {
      return { stdout: JSON.stringify({ ok: true, result: { worktrees: [{ worktreeId: ws.workspaceId, path: proj, hostId: 'local', agents: [{ orcaSessionId: 'm3-chat-1', activity: { listed: true } }] }] } }), stderr: '' }
    }
    if (cmd === 'agent send') {
      sentToChat.push(args)
      return { stdout: JSON.stringify({ ok: true, result: { status: 'accepted', receipt: { requestId: 'r-chat', orcaSessionId: 'm3-chat-1', delivery: 'immediate' } } }), stderr: '' }
    }
    if (cmd === 'agent show') {
      return { stdout: JSON.stringify({ ok: true, result: { state: 'idle', places: [{ state: 'idle' }] } }), stderr: '' }
    }
    return { stdout: JSON.stringify({ ok: true }), stderr: '' }
  }

  // 1. Coordinator writes fix-summary with status: "skipped" -> fixHandoff converges immediately
  const rSkip = runMultiAgentReview({ workspace: ws, config: cfg, catalog, clientRequestId: randomUUID(), uiLocale: 'en', execute: execChat })
  await tick()
  const rSkipMeta = reconcileRunStatus(rSkip.clientRequestId)!
  const coordSpecText = fs.readFileSync(rSkipMeta.coordinator!.specPath, 'utf8')
  assert.ok(coordSpecText.includes('coordinator-decision.json'), 'Coordinator spec must document mandatory skipped/halted persistence')
  fs.writeFileSync(rSkip.launched[0].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\nFalse positive\n')
  fs.writeFileSync(rSkip.launched[1].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nClean\n')
  fs.writeFileSync(path.join(rSkip.reportDir, 'codex-cross-review.md'), '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n```reviewdock-cross-review\n{"round":1,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n')
  fs.writeFileSync(path.join(rSkip.reportDir, 'devin-cross-review.md'), '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\n```reviewdock-cross-review\n{"round":1,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n')
  const fixingSkip = reconcileRunStatus(rSkip.clientRequestId)!
  assert.equal(fixingSkip.fixPlanConfirmation?.phase, 'pending')
  fs.writeFileSync(
    path.join(rSkip.reportDir, 'fix-summary-antigravity.md'),
    '<!-- reviewdock-fix-summary {"status":"skipped","reason":"All reported items were false positives","filesChanged":0} -->\nVerified safe.\n'
  )
  const settledSkip = reconcileRunStatus(rSkip.clientRequestId)!
  assert.equal(settledSkip.fixPlanConfirmation?.phase, 'skipped')
  assert.equal(settledSkip.fixHandoff?.phase, 'skipped')
  assert.equal(settledSkip.fixHandoff?.reason, 'All reported items were false positives')
  assert.ok(settledSkip.fixHandoff?.completedAt)
  assert.equal(isRunActive(settledSkip), false)

  // 2. Coordinator writes coordinator-decision.json with decision: "halted"
  const rDec = runMultiAgentReview({ workspace: ws, config: cfg, catalog, clientRequestId: randomUUID(), resetRound: true, uiLocale: 'en', execute: execChat })
  await tick()
  fs.writeFileSync(rDec.launched[0].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\nConflict A\n')
  fs.writeFileSync(rDec.launched[1].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\nConflict B\n')
  fs.writeFileSync(path.join(rDec.reportDir, 'codex-cross-review.md'), '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n```reviewdock-cross-review\n{"round":1,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n')
  fs.writeFileSync(path.join(rDec.reportDir, 'devin-cross-review.md'), '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n```reviewdock-cross-review\n{"round":1,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n')
  fs.writeFileSync(path.join(rDec.reportDir, 'fix-plan.md'), '<!-- reviewdock-fix-plan {"round":1,"attempt":1,"fixer":"antigravity","confirmers":["codex","devin"]} -->\nPlan.\n')
  fs.writeFileSync(path.join(rDec.reportDir, 'fix-plan-approval-codex.md'), '```reviewdock-fix-plan-approval\n{"round":1,"attempt":1,"reviewerSlotId":"codex","decision":"approved","summary":"OK"}\n```\n')
  fs.writeFileSync(path.join(rDec.reportDir, 'fix-plan-approval-devin.md'), '```reviewdock-fix-plan-approval\n{"round":1,"attempt":1,"reviewerSlotId":"devin","decision":"approved","summary":"OK"}\n```\n')
  assert.equal(reconcileRunStatus(rDec.clientRequestId)!.fixHandoff?.phase, 'fixing')
  fs.writeFileSync(
    path.join(rDec.reportDir, 'coordinator-decision.json'),
    JSON.stringify({ decision: 'halted', reason: 'Reviewers gave conflicting design instructions', round: 1 })
  )
  const settledDec = reconcileRunStatus(rDec.clientRequestId)!
  assert.equal(settledDec.fixHandoff?.phase, 'halted')
  assert.equal(settledDec.fixHandoff?.reason, 'Reviewers gave conflicting design instructions')
  assert.equal(isRunActive(settledDec), false)

  // 3. Fixing idle watchdog auto-downgrades silent idle coordinator to 'halted'
  const prevGrace = process.env.CR_MODEL_SWITCHER_FIX_IDLE_GRACE_MS
  process.env.CR_MODEL_SWITCHER_FIX_IDLE_GRACE_MS = '15'
  try {
    const rIdle = runMultiAgentReview({ workspace: ws, config: cfg, catalog, clientRequestId: randomUUID(), resetRound: true, uiLocale: 'en', execute: execChat })
    await tick()
    fs.writeFileSync(rIdle.launched[0].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\nBug\n')
    fs.writeFileSync(rIdle.launched[1].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nClean\n')
    fs.writeFileSync(path.join(rIdle.reportDir, 'codex-cross-review.md'), '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n```reviewdock-cross-review\n{"round":1,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n')
    fs.writeFileSync(path.join(rIdle.reportDir, 'devin-cross-review.md'), '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\n```reviewdock-cross-review\n{"round":1,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n')
    fs.writeFileSync(path.join(rIdle.reportDir, 'fix-plan.md'), '<!-- reviewdock-fix-plan {"round":1,"attempt":1,"fixer":"antigravity","confirmers":["codex"]} -->\nPlan.\n')
    fs.writeFileSync(path.join(rIdle.reportDir, 'fix-plan-approval-codex.md'), '```reviewdock-fix-plan-approval\n{"round":1,"attempt":1,"reviewerSlotId":"codex","decision":"approved","summary":"Approved"}\n```\n')
    const stIdle1 = reconcileRunStatus(rIdle.clientRequestId)!
    assert.equal(stIdle1.fixHandoff?.phase, 'fixing')
    const probed1 = (await probeRunLiveStates(stIdle1, execChat))!
    assert.ok(probed1.fixHandoff?.idleSince, 'First idle probe must stamp idleSince')
    await new Promise(r => setTimeout(r, 30))
    const probed2 = (await probeRunLiveStates(probed1, execChat))!
    assert.equal(probed2.fixHandoff?.phase, 'halted', 'Idle watchdog must auto-downgrade silent fixing phase to halted')
    assert.equal(isRunActive(probed2), false)
  } finally {
    if (prevGrace === undefined) delete process.env.CR_MODEL_SWITCHER_FIX_IDLE_GRACE_MS
    else process.env.CR_MODEL_SWITCHER_FIX_IDLE_GRACE_MS = prevGrace
  }

  // 4. Mechanical convergence-halt enforcement: writes stop-requested.json AND notifies coordinator
  const rPrev = runMultiAgentReview({ workspace: ws, config: cfg, catalog, clientRequestId: randomUUID(), resetRound: true, uiLocale: 'en', execute: execChat })
  await tick()
  fs.writeFileSync(rPrev.launched[0].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n```reviewdock-findings\n[{"severity":"high","file":"src.ts","line":1,"title":"Bug 1"}]\n```\n')
  fs.writeFileSync(rPrev.launched[1].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nClean\n')
  reconcileRunStatus(rPrev.clientRequestId)
  fs.writeFileSync(path.join(proj, 'src.ts'), 'export const x = 2\n')
  fs.writeFileSync(path.join(rPrev.reportDir, 'fix-summary-antigravity.md'), '<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":1,"changedFiles":["src.ts"]} -->\nFixed\n')
  reconcileRunStatus(rPrev.clientRequestId)

  sentToChat.length = 0
  const rOsc = runMultiAgentReview({
    workspace: ws,
    config: cfg,
    catalog,
    clientRequestId: randomUUID(),
    uiLocale: 'en',
    handoffContext: {
      nextRound: 2,
      previousRunId: rPrev.runId,
      fixedBy: 'antigravity',
      fixedByAgents: ['antigravity'],
      fixReportPath: path.join(rPrev.reportDir, 'fix-summary-antigravity.md'),
      fixReportPaths: [path.join(rPrev.reportDir, 'fix-summary-antigravity.md')],
      previousReports: rPrev.launched.map(x => x.reportPath),
      originReviewers: ['codex', 'devin']
    },
    execute: execChat
  })
  await tick()
  sentToChat.length = 0
  fs.writeFileSync(rOsc.launched[0].reportPath, '<!-- reviewdock-summary {"round":2,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n```reviewdock-findings\n[{"issueId":"RD-001","severity":"high","file":"src.ts","line":1,"title":"Oscillating bug"}]\n```\n```reviewdock-verification\n[{"issueId":"RD-001","result":"regressed"}]\n```\n')
  fs.writeFileSync(rOsc.launched[1].reportPath, '<!-- reviewdock-summary {"round":2,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nClean\n```reviewdock-verification\n[{"issueId":"RD-001","result":"fixed"}]\n```\n')
  fs.writeFileSync(path.join(rOsc.reportDir, 'codex-cross-review.md'), '<!-- reviewdock-summary {"round":2,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n```reviewdock-cross-review\n{"round":2,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n')
  fs.writeFileSync(path.join(rOsc.reportDir, 'devin-cross-review.md'), '<!-- reviewdock-summary {"round":2,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\n```reviewdock-cross-review\n{"round":2,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n')
  const haltedRun = reconcileRunStatus(rOsc.clientRequestId)!
  assert.equal(haltedRun.convergenceHalted?.reason, 'oscillation')
  assert.equal(haltedRun.stopReason, 'convergence_halted')
  const stopJsonPath = path.join(rOsc.reportDir, 'stop-requested.json')
  assert.ok(fs.existsSync(stopJsonPath), 'Convergence halt must mechanically write stop-requested.json')
  const stopMarker = JSON.parse(fs.readFileSync(stopJsonPath, 'utf8'))
  assert.equal(stopMarker.reason, 'convergence_halted')

  const finalizedHalt = (await finalizeRunLifecycle({ run: haltedRun, uiLocale: 'en', execute: execChat }))!
  assert.ok(finalizedHalt.convergenceHalted?.notifiedAt, 'finalizeRunLifecycle must notify coordinator about convergence halt')
  assert.ok(sentToChat.some(args => args.includes('--now') && args.some(t => t.includes('stop-requested.json'))))
}))

test('M4: saveRun CAS rejects stale revisions and finalizeRunLifecycle merges post-await outcomes without clobbering concurrent mutations', async () => isolated(async dir => {
  const proj = path.join(dir, 'm4-proj')
  fs.mkdirSync(proj)
  const ws = workspace(proj)
  const catalog = discoverCatalog(true)
  const cfg = createDefaultConfig()
  cfg.reviewers = ['codex', 'devin']
  cfg.reviewPolicy.autoCloseCompletedSessions = true

  let seq = 0
  const execLaunch = async () => ({
    stdout: JSON.stringify({
      ok: true,
      result: { outcome: { kind: 'terminal', handle: `term_m4_${++seq}` }, prompt: { outcome: 'delivered' }, operationId: `op-${seq}` }
    }),
    stderr: ''
  })
  const run = runMultiAgentReview({ workspace: ws, config: cfg, catalog, clientRequestId: randomUUID(), dispatchMode: 'direct', execute: execLaunch })
  await tick()
  fs.writeFileSync(run.launched[0].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\nIssue 1\n')
  fs.writeFileSync(run.launched[1].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nClean\n')
  const fresh = reconcileRunStatus(run.clientRequestId)!

  // 1. Direct CAS check: saveRun rejects stale expectedRevision
  const staleRev = fresh.revision - 1
  assert.throws(
    () => saveRun({ ...fresh, revision: fresh.revision + 1 }, staleRev),
    (err: unknown) => err instanceof RunRevisionConflictError
  )

  // 2. Concurrent mutation during finalizeRunLifecycle's await window is preserved (never clobbered)
  let injectedConcurrentMutation = false
  const finalized = (await finalizeRunLifecycle({
    run: fresh,
    uiLocale: 'en',
    execute: async (_bin, args) => {
      if (!injectedConcurrentMutation && args[0] === 'terminal' && args[1] === 'close') {
        injectedConcurrentMutation = true
        // Simulate concurrent reconciliation / Undo / stop writing non-derivable fields while close CLI is awaiting
        mutateRunMeta(fresh.reportDir, (disk) => {
          disk.stopRequestedAt = 1770000123456
          disk.fixHandoff = {
            mode: 'multiAgentCrossReview',
            fixer: 'codex',
            reReviewers: ['devin'],
            phase: 'completed',
            startedAt: 1770000100000,
            completedAt: 1770000120000,
            reportPath: path.join(fresh.reportDir, 'fix-summary-codex.md'),
            queue: [
              {
                agent: 'codex',
                phase: 'fixed',
                reportPath: path.join(fresh.reportDir, 'fix-summary-codex.md'),
                patchPath: path.join(fresh.reportDir, 'fix-codex.patch'),
                changedFiles: ['src/app.ts'],
                revertedAt: 1770000122222
              }
            ]
          }
          return true
        })
      }
      return { stdout: JSON.stringify({ ok: true, result: { closed: true } }), stderr: '' }
    }
  }))!

  assert.equal(injectedConcurrentMutation, true)
  const onDisk = JSON.parse(fs.readFileSync(path.join(fresh.reportDir, 'run-meta.json'), 'utf8')) as CrReviewLaunchResult
  assert.equal(finalized.sessionsClosedCount, 2)
  assert.equal(onDisk.sessionsClosedCount, 2)
  assert.equal(onDisk.stopRequestedAt, 1770000123456, 'Concurrent stopRequestedAt must survive finalizeRunLifecycle')
  assert.equal(onDisk.fixHandoff?.queue?.[0]?.patchPath, path.join(fresh.reportDir, 'fix-codex.patch'), 'Concurrent patchPath must survive finalizeRunLifecycle')
  assert.equal(onDisk.fixHandoff?.queue?.[0]?.revertedAt, 1770000122222, 'Concurrent revertedAt must survive finalizeRunLifecycle')
}))

test('M5: stale-recoverable exclusive locks (.status.lock, .finalize.lock, cr-models.json.lock) and worker.deactivate() lock cleanup', async () => isolated(async dir => {
  assert.equal(isProcessAlive(process.pid), true)
  assert.equal(isProcessAlive(99999999), false)

  // 1. Direct lock protocol tests: live lock blocks; expired / dead-PID / corrupt JSON locks are reclaimed
  const lockFile = path.join(dir, 'test.lock')
  const held = tryAcquireExclusiveLock(lockFile, 60_000)
  assert.ok(held)
  assert.equal(tryAcquireExclusiveLock(lockFile, 60_000), null, 'Live unexpired lock must refuse concurrent acquisition')
  const meta = JSON.parse(fs.readFileSync(lockFile, 'utf8'))
  assert.equal(meta.pid, process.pid)
  assert.ok(typeof meta.token === 'string' && meta.expiresAt > meta.createdAt)
  held.release()
  assert.equal(fs.existsSync(lockFile), false)

  // Expired TTL lock is preempted
  fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, token: 'old', createdAt: Date.now() - 20000, expiresAt: Date.now() - 1000 }))
  const afterExpired = tryAcquireExclusiveLock(lockFile, 60_000)
  assert.ok(afterExpired, 'Expired TTL lock must be reclaimed')
  afterExpired.release()

  // Dead PID (ESRCH) lock is preempted even if expiresAt is in the future
  fs.writeFileSync(lockFile, JSON.stringify({ pid: 99999999, token: 'dead', createdAt: Date.now(), expiresAt: Date.now() + 60_000 }))
  const afterDead = tryAcquireExclusiveLock(lockFile, 60_000)
  assert.ok(afterDead, 'Dead PID lock must be reclaimed immediately')
  afterDead.release()

  // L-5: Fresh non-JSON external lockfile is NOT immediately preempted (protects plain-text PID locks);
  // once its mtime exceeds fallback TTL it is reclaimed safely.
  fs.writeFileSync(lockFile, '{corrupt-lock-json')
  assert.equal(tryAcquireExclusiveLock(lockFile, 60_000), null, 'Fresh non-JSON lock must respect TTL before reclamation')
  const staleSec = (Date.now() - 120_000) / 1000
  fs.utimesSync(lockFile, staleSec, staleSec)
  const afterCorrupt = tryAcquireExclusiveLock(lockFile, 60_000)
  assert.ok(afterCorrupt, 'Expired non-JSON lock past TTL must be reclaimed')
  afterCorrupt.release()

  // 2. Config lock (`cr-models.json.lock`), `.status.lock`, and `.finalize.lock` all recover from stale/dead locks
  const cfgPath = process.env.CR_MODEL_SWITCHER_CONFIG_PATH!
  const cfg = createDefaultConfig()
  fs.writeFileSync(cfgPath, JSON.stringify(cfg))
  const beforeCfg = readConfigFile()
  fs.writeFileSync(cfgPath + '.lock', JSON.stringify({ pid: 99999999, token: 'stale-cfg', createdAt: Date.now(), expiresAt: Date.now() + 60_000 }))
  const savedCfg = writeConfig({ ...cfg, reviewPolicy: { ...cfg.reviewPolicy, maxRounds: 4 } }, beforeCfg.etag)
  assert.equal(savedCfg.config.reviewPolicy.maxRounds, 4, 'writeConfig must recover stale cr-models.json.lock')
  assert.equal(fs.existsSync(cfgPath + '.lock'), false)

  const proj = path.join(dir, 'm5-proj')
  fs.mkdirSync(proj)
  const ws = workspace(proj)
  const catalog = discoverCatalog(true)
  const run = runMultiAgentReview({ workspace: ws, config: cfg, catalog, clientRequestId: randomUUID(), dispatchMode: 'direct', execute: async () => ({ stdout: reply(), stderr: '' }) })
  await tick()
  fs.writeFileSync(run.launched[0].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nClean\n')
  // Plant stale dead-PID `.status.lock` and expired `.finalize.lock`
  fs.writeFileSync(path.join(run.reportDir, '.status.lock'), JSON.stringify({ pid: 99999999, token: 'dead-st', createdAt: Date.now(), expiresAt: Date.now() + 60_000 }))
  fs.writeFileSync(path.join(run.reportDir, '.finalize.lock'), JSON.stringify({ pid: process.pid, token: 'exp-fin', createdAt: Date.now() - 120_000, expiresAt: Date.now() - 1000 }))
  const st = reconcileRunStatus(run.clientRequestId)!
  assert.equal(st.reportsComplete, true, 'getRunStatus must recover stale .status.lock')
  const fin = (await finalizeRunLifecycle({ run: st, uiLocale: 'en', execute: async () => ({ stdout: JSON.stringify({ ok: true }), stderr: '' }) }))!
  assert.ok(fin.summaryDocPath && fs.existsSync(fin.summaryDocPath), 'finalizeRunLifecycle must recover stale .finalize.lock')

  // 3. worker.deactivate() releases any active process locks
  const worker = await mountWorker(main, { host: mockHost() })
  const leakedLockPath = path.join(dir, 'worker-held.lock')
  const leakedLock = tryAcquireExclusiveLock(leakedLockPath, 60_000)
  assert.ok(leakedLock)
  assert.ok(getActiveProcessLockCount() >= 1)
  await worker.deactivate()
  assert.equal(getActiveProcessLockCount(), 0, 'worker.deactivate() must release all process-held exclusive locks')
  assert.equal(fs.existsSync(leakedLockPath), false)
}))

test('M6: terminal reuse strictly requires idle or done state across Priority 1 and Priority 3, falling back on busy/unknown states', async () => isolated(async dir => {
  const proj = path.join(dir, 'm6-proj')
  fs.mkdirSync(proj)
  const ws = workspace(proj)
  const catalog = discoverCatalog(true)
  const cfg = createDefaultConfig()
  cfg.reviewers = ['codex', 'devin']

  for (const stateVal of ['working', 'waiting', 'permission', 'running', undefined] as const) {
    // Test both Priority 1 (active focused terminal) and Priority 3 (single non-focused terminal)
    for (const focused of [true, false]) {
      const calls: string[][] = []
      const execBusy = async (_bin: string, args: string[]) => {
        calls.push(args)
        const cmd = args.slice(0, 2).join(' ')
        if (cmd === 'terminal list') {
          return {
            stdout: JSON.stringify({
              ok: true,
              result: {
                terminals: [{ handle: 'term_busy_1', ptyId: 'pty_busy_1', title: 'codex', connected: true, writable: true, orphaned: false }],
                visualLayouts: focused
                  ? [{ worktreeId: ws.workspaceId, root: { type: 'terminal', handle: 'term_busy_1', active: true } }]
                  : []
              }
            }),
            stderr: ''
          }
        }
        if (cmd === 'agent list') {
          const agentEntry: Record<string, unknown> = { kind: 'terminal', agent: 'claude', terminalHandle: 'term_busy_1' }
          if (stateVal !== undefined) agentEntry.state = stateVal
          return { stdout: JSON.stringify({ ok: true, result: { agents: [agentEntry] } }), stderr: '' }
        }
        if (cmd === 'agent launch') return { stdout: reply(), stderr: '' }
        return { stdout: JSON.stringify({ ok: true }), stderr: '' }
      }
      const run = runMultiAgentReview({ workspace: ws, config: cfg, catalog, clientRequestId: randomUUID(), execute: execBusy })
      await tick()
      const st = reconcileRunStatus(run.clientRequestId)!
      assert.equal(calls.some(a => a[0] === 'terminal' && a[1] === 'send'), false, `state=${String(stateVal)} focused=${focused} must NEVER inject into busy/unknown terminal`)
      assert.equal(st.coordinator?.strategy, 'launched-session', `state=${String(stateVal)} focused=${focused} must fall back to launching a new coordinator session`)
    }
  }

  // Explicitly 'done' and 'idle' terminals ARE safely reused
  for (const okState of ['done', 'idle'] as const) {
    const calls: string[][] = []
    const execReady = async (_bin: string, args: string[]) => {
      calls.push(args)
      const cmd = args.slice(0, 2).join(' ')
      if (cmd === 'terminal list') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: {
              terminals: [{ handle: 'term_ready_1', ptyId: 'pty_ready_1', title: 'codex', connected: true, writable: true, orphaned: false }],
              visualLayouts: [{ worktreeId: ws.workspaceId, root: { type: 'terminal', handle: 'term_ready_1', active: true } }]
            }
          }),
          stderr: ''
        }
      }
      if (cmd === 'agent list') {
        return { stdout: JSON.stringify({ ok: true, result: { agents: [{ kind: 'terminal', agent: 'claude', state: okState, terminalHandle: 'term_ready_1' }] } }), stderr: '' }
      }
      if (cmd === 'terminal send') {
        return { stdout: JSON.stringify({ ok: true, result: { send: { accepted: true, terminal: 'term_ready_1', requestId: 'req-ok' } } }), stderr: '' }
      }
      return { stdout: JSON.stringify({ ok: true }), stderr: '' }
    }
    const run = runMultiAgentReview({ workspace: ws, config: cfg, catalog, clientRequestId: randomUUID(), execute: execReady })
    await tick()
    const st = reconcileRunStatus(run.clientRequestId)!
    assert.equal(st.coordinator?.strategy, 'focused-terminal', `state=${okState} must reuse terminal`)
    assert.equal(calls.filter(a => a[0] === 'terminal' && a[1] === 'send').length, 1)
  }
}))

test('M7: fail-closed Undo without changedFiles, pre-fix baseline re-snapshot excluding audit-window edits, and Reapply patch round-trip', async () => isolated(async dir => {
  const proj = path.join(dir, 'm7-proj')
  fs.mkdirSync(path.join(proj, 'src'), { recursive: true })
  const git = (...args: string[]) => execFileSync('git', ['-C', proj, ...args], { encoding: 'utf8' }).trim()
  git('init', '-b', 'main')
  fs.writeFileSync(path.join(proj, 'src', 'fixme.ts'), 'export const bug = true\n')
  fs.writeFileSync(path.join(proj, 'src', 'user.ts'), 'export const user = 1\n')
  git('add', '.')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', 'init')

  const ws = workspace(proj)
  const catalog = discoverCatalog(true)
  const cfg = createDefaultConfig()
  cfg.reviewers = ['codex', 'devin']
  cfg.reviewPolicy.allowDirectFixAndReReview = true
  cfg.reviewPolicy.autoCloseCompletedSessions = false

  const execChat = async (_bin: string, args: string[]) => {
    const cmd = args.slice(0, 2).join(' ')
    if (cmd === 'terminal list') return { stdout: JSON.stringify({ ok: true, result: { terminals: [], visualLayouts: [] } }), stderr: '' }
    if (cmd === 'agent list') return { stdout: JSON.stringify({ ok: true, result: { agents: [{ kind: 'chat', agent: 'antigravity', state: 'idle', orcaSessionId: 'm7-chat', title: 'Main' }] } }), stderr: '' }
    if (cmd === 'worktree ps') return { stdout: JSON.stringify({ ok: true, result: { worktrees: [{ worktreeId: ws.workspaceId, path: proj, hostId: 'local', agents: [{ orcaSessionId: 'm7-chat', activity: { listed: true } }] }] } }), stderr: '' }
    if (cmd === 'agent send') return { stdout: JSON.stringify({ ok: true, result: { status: 'accepted', receipt: { requestId: 'm7-r', orcaSessionId: 'm7-chat', delivery: 'immediate' } } }), stderr: '' }
    return { stdout: JSON.stringify({ ok: true }), stderr: '' }
  }

  // 1. Pre-fix baseline re-snapshot excludes user edits made during the audit window!
  const run = runMultiAgentReview({ workspace: ws, config: cfg, catalog, clientRequestId: randomUUID(), uiLocale: 'en', execute: execChat })
  await tick()
  // User edits src/user.ts while reviewers are still auditing (before reports land)
  fs.writeFileSync(path.join(proj, 'src', 'user.ts'), 'export const user = 2 // edited during audit window\n')
  // Both audit reports land -> first getRunStatus initializes fixing phase and re-snapshots pre-fix baseline!
  fs.writeFileSync(run.launched[0].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\nFix src/fixme.ts\n')
  fs.writeFileSync(run.launched[1].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nClean\n')
  fs.writeFileSync(path.join(run.reportDir, 'codex-cross-review.md'), '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n```reviewdock-cross-review\n{"round":1,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n')
  fs.writeFileSync(path.join(run.reportDir, 'devin-cross-review.md'), '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\n```reviewdock-cross-review\n{"round":1,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n')
  fs.writeFileSync(path.join(run.reportDir, 'fix-plan.md'), '<!-- reviewdock-fix-plan {"round":1,"attempt":1,"fixer":"antigravity","confirmers":["codex"]} -->\nPlan.\n')
  fs.writeFileSync(path.join(run.reportDir, 'fix-plan-approval-codex.md'), '```reviewdock-fix-plan-approval\n{"round":1,"attempt":1,"reviewerSlotId":"codex","decision":"approved","summary":"OK"}\n```\n')
  const fixing = reconcileRunStatus(run.clientRequestId)!
  assert.equal(fixing.fixHandoff?.phase, 'fixing')
  assert.ok(fs.existsSync(path.join(run.reportDir, '.fix-tree-pre-fix.marker')), 'Pre-fix baseline must be re-snapshotted when audit completes')

  // Coordinator fixes ONLY src/fixme.ts
  fs.writeFileSync(path.join(proj, 'src', 'fixme.ts'), 'export const bug = false\n')
  fs.writeFileSync(path.join(run.reportDir, 'fix-summary-antigravity.md'), '<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":1,"changedFiles":["src/fixme.ts"]} -->\nFixed bug\n')
  const fixed = reconcileRunStatus(run.clientRequestId)!
  const step = fixed.fixHandoff!.queue![0]
  assert.deepEqual(step.patchFiles, ['src/fixme.ts'], 'Audit-window user edit src/user.ts MUST NOT pollute fixer patch')

  // Undo cleanly reverts src/fixme.ts while preserving user's audit-window edit to src/user.ts
  const host = mockHost()
  host.respond('workspace.readContext', { workspaceId: ws.workspaceId, displayName: ws.displayName, branch: ws.branch, terminals: [] })
  host.respond('workspace.list', { workspaces: [{ id: ws.workspaceId, name: ws.displayName, kind: 'folder', branch: ws.branch, path: proj, hostId: 'local' }], truncated: false })
  const worker = await mountWorker(main, { host })
  const undoRes = await worker.request('cr.revertFixPatch', { clientRequestId: run.clientRequestId, agent: 'antigravity' })
  assert.equal(undoRes.reverted, true)
  assert.equal(fs.readFileSync(path.join(proj, 'src', 'fixme.ts'), 'utf8'), 'export const bug = true\n')
  assert.equal(fs.readFileSync(path.join(proj, 'src', 'user.ts'), 'utf8'), 'export const user = 2 // edited during audit window\n')

  // Reapply via worker RPC restores the reverted patch and clears revertedAt
  const reapplyRes = await worker.request('cr.reapplyFixPatch', { clientRequestId: run.clientRequestId, agent: 'antigravity' })
  assert.equal(reapplyRes.reapplied, true)
  assert.equal(reapplyRes.run.fixHandoff?.queue?.[0]?.revertedAt, undefined)
  assert.equal(fs.readFileSync(path.join(proj, 'src', 'fixme.ts'), 'utf8'), 'export const bug = false\n')

  // Conflict check on Reapply: undo again, make a conflicting edit to src/fixme.ts -> Reapply refuses fail-closed
  const undoAgain = revertFixerPatch({ clientRequestId: run.clientRequestId, agent: 'antigravity' })
  assert.equal(undoAgain.reverted, true)
  fs.writeFileSync(path.join(proj, 'src', 'fixme.ts'), 'export const bug = "manual-override"\n')
  const conflictReapply = reapplyFixerPatch({ clientRequestId: run.clientRequestId, agent: 'antigravity' })
  assert.equal(conflictReapply.reapplied, false)
  assert.ok(conflictReapply.error)
  assert.equal(fs.readFileSync(path.join(proj, 'src', 'fixme.ts'), 'utf8'), 'export const bug = "manual-override"\n')

  // 2. Empty changedFiles array also fails closed on Undo
  mutateRunMeta(run.reportDir, (disk) => {
    delete disk.fixHandoff!.queue![0].revertedAt
    disk.fixHandoff!.queue![0].changedFiles = []
    return true
  })
  const emptyDeclUndo = revertFixerPatch({ clientRequestId: run.clientRequestId, agent: 'antigravity' })
  assert.equal(emptyDeclUndo.reverted, false)
  assert.match(emptyDeclUndo.error || '', /changedFiles|fail-closed/i)
  await worker.deactivate()
}))

test('M8: cycle-level cross-round fixHistory Undo/Reapply, external Round 2+ fix patches, and single-reviewer direct-fix patch snapshots', async () => isolated(async dir => {
  const proj = path.join(dir, 'm8-proj')
  fs.mkdirSync(path.join(proj, 'src'), { recursive: true })
  const git = (...args: string[]) => execFileSync('git', ['-C', proj, ...args], { encoding: 'utf8' }).trim()
  git('init', '-b', 'main')
  fs.writeFileSync(path.join(proj, 'src', 'r1.ts'), 'export const r1 = 0\n')
  fs.writeFileSync(path.join(proj, 'src', 'r2.ts'), 'export const r2 = 0\n')
  fs.writeFileSync(path.join(proj, 'src', 'single.ts'), 'export const s = 0\n')
  git('add', '.')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', 'init')

  const ws = workspace(proj)
  const catalog = discoverCatalog(true)

  // Part A: Legacy single-reviewer direct-dispatch direct-fix run-meta still captures a guarded patch
  // snapshot supporting Undo & Reapply (new runs never emit this plan; seed the old-style fixPlan).
  const singleCfg = createDefaultConfig()
  singleCfg.reviewers = ['codex']
  singleCfg.reviewPolicy.allowDirectFixAndReReview = true
  singleCfg.reviewPolicy.fixWithReviewer = true
  singleCfg.reviewPolicy.autoCloseCompletedSessions = false
  const singleRun = runMultiAgentReview({ workspace: ws, config: singleCfg, catalog, clientRequestId: randomUUID(), dispatchMode: 'direct', execute: async () => ({ stdout: reply(), stderr: '' }) })
  await tick()
  mutateRunMeta(singleRun.reportDir, (disk) => {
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
  fs.writeFileSync(path.join(proj, 'src', 'single.ts'), 'export const s = 42\n')
  fs.writeFileSync(
    singleRun.launched[0].reportPath,
    '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0,"changedFiles":["src/single.ts"]} -->\nFixed single.ts directly.\n'
  )
  const singleDone = reconcileRunStatus(singleRun.clientRequestId)!
  const singleStep = singleDone.fixHandoff?.queue?.find(s => s.agent === 'codex')
  assert.ok(singleStep?.patchPath && fs.existsSync(singleStep.patchPath), 'Single-reviewer direct fix must capture patch snapshot')
  assert.deepEqual(singleStep?.changedFiles, ['src/single.ts'])
  const undoSingle = revertFixerPatch({ clientRequestId: singleRun.clientRequestId, agent: 'codex' })
  assert.equal(undoSingle.reverted, true)
  assert.equal(fs.readFileSync(path.join(proj, 'src', 'single.ts'), 'utf8'), 'export const s = 0\n')
  const reapplySingle = reapplyFixerPatch({ clientRequestId: singleRun.clientRequestId, agent: 'codex' })
  assert.equal(reapplySingle.reapplied, true)
  assert.equal(fs.readFileSync(path.join(proj, 'src', 'single.ts'), 'utf8'), 'export const s = 42\n')

  // Part B: Cycle-level fixHistory survives Round 1 -> external Round 2, supports cross-round Undo/Reapply & readReport
  const multiCfg = createDefaultConfig()
  multiCfg.reviewers = ['codex', 'devin']
  multiCfg.reviewPolicy.allowDirectFixAndReReview = true
  multiCfg.reviewPolicy.maxRounds = 3
  multiCfg.reviewPolicy.autoCloseCompletedSessions = false
  const execChat = async (_bin: string, args: string[]) => {
    const cmd = args.slice(0, 2).join(' ')
    if (cmd === 'terminal list') return { stdout: JSON.stringify({ ok: true, result: { terminals: [], visualLayouts: [] } }), stderr: '' }
    if (cmd === 'agent list') return { stdout: JSON.stringify({ ok: true, result: { agents: [{ kind: 'chat', agent: 'antigravity', state: 'idle', orcaSessionId: 'm8-chat', title: 'Main' }] } }), stderr: '' }
    if (cmd === 'worktree ps') return { stdout: JSON.stringify({ ok: true, result: { worktrees: [{ worktreeId: ws.workspaceId, path: proj, hostId: 'local', agents: [{ orcaSessionId: 'm8-chat', activity: { listed: true } }] }] } }), stderr: '' }
    if (cmd === 'agent send') return { stdout: JSON.stringify({ ok: true, result: { status: 'accepted', receipt: { requestId: 'm8-r', orcaSessionId: 'm8-chat', delivery: 'immediate' } } }), stderr: '' }
    return { stdout: JSON.stringify({ ok: true }), stderr: '' }
  }
  const r1 = runMultiAgentReview({ workspace: ws, config: multiCfg, catalog, clientRequestId: randomUUID(), uiLocale: 'en', execute: execChat })
  await tick()
  fs.writeFileSync(r1.launched[0].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\nFix r1.ts\n')
  fs.writeFileSync(r1.launched[1].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nClean\n')
  reconcileRunStatus(r1.clientRequestId)
  fs.writeFileSync(path.join(proj, 'src', 'r1.ts'), 'export const r1 = 100\n')
  fs.writeFileSync(path.join(r1.reportDir, 'fix-summary-antigravity.md'), '<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":1,"changedFiles":["src/r1.ts"]} -->\nRound 1 fix\n')
  const r1Fixed = reconcileRunStatus(r1.clientRequestId)!
  assert.equal(r1Fixed.fixHistory?.length, 1)

  // Coordinator creates external Round 2 directory referencing r1.runId, audits r2.ts, and writes Round 2 fix-summary-antigravity.md
  const bucketDir = path.dirname(r1.reportDir)
  const extR2Stamp = new Date(Date.now() + 60_000).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
  const extR2Dir = path.join(bucketDir, `${extR2Stamp}-r2`)
  fs.mkdirSync(extR2Dir, { mode: 0o700 })
  fs.writeFileSync(
    path.join(extR2Dir, 'spec-codex.md'),
    `# Review Spec\n- Round: 2 / 3\n- Previous run: ${r1.runId}\n- Workspace path: ${proj}\n`
  )
  fs.writeFileSync(path.join(extR2Dir, 'codex-review.md'), '<!-- reviewdock-summary {"round":2,"verdict":"BLOCKED","high":0,"medium":1,"low":0,"info":0} -->\nFix r2.ts\n')
  fs.writeFileSync(path.join(extR2Dir, 'devin-review.md'), '<!-- reviewdock-summary {"round":2,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nClean\n')
  // First discover external R2 (captures pre-fix baseline for R2)
  const extR2BeforeFix = reconcileExternalRunState(latestWorkspaceRun(ws, 3)!)
  assert.equal(extR2BeforeFix.round, 2)
  assert.ok(extR2BeforeFix.fixHistory?.some(h => h.runId === r1.runId && h.round === 1 && Boolean(h.patchPath)), 'Round 2 must carry forward Round 1 fixHistory')

  // Coordinator fixes r2.ts in external Round 2
  fs.writeFileSync(path.join(proj, 'src', 'r2.ts'), 'export const r2 = 200\n')
  fs.writeFileSync(path.join(extR2Dir, 'fix-summary-antigravity.md'), '<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":1,"changedFiles":["src/r2.ts"]} -->\nRound 2 fix\n')
  const extR2AfterFix = reconcileExternalRunState(latestWorkspaceRun(ws, 3)!)
  assert.ok(extR2AfterFix.fixHistory && extR2AfterFix.fixHistory.length >= 2, 'fixHistory must include both R1 and external R2 patches')
  assert.ok(extR2AfterFix.fixHistory.some(h => h.runId === extR2AfterFix.runId && h.round === 2 && Boolean(h.patchPath)))

  // Read historical Round 1 fix summary while viewing Round 2
  const r1FixDoc = readRunReportDocument(extR2AfterFix, { kind: 'fix', agent: 'antigravity', targetRunId: r1.runId, targetReportDir: r1.reportDir })
  assert.equal(r1FixDoc.ok, true)
  assert.ok(r1FixDoc.content?.includes('Round 1 fix'))

  // Undo Round 1 patch from Round 2 via targetRunId/targetReportDir -> reverts src/r1.ts while leaving src/r2.ts intact!
  const undoR1FromR2 = revertFixerPatch({
    clientRequestId: extR2AfterFix.clientRequestId,
    agent: 'antigravity',
    targetRunId: r1.runId,
    targetReportDir: r1.reportDir,
    fallbackRun: extR2AfterFix
  })
  assert.equal(undoR1FromR2.reverted, true)
  assert.equal(fs.readFileSync(path.join(proj, 'src', 'r1.ts'), 'utf8'), 'export const r1 = 0\n')
  assert.equal(fs.readFileSync(path.join(proj, 'src', 'r2.ts'), 'utf8'), 'export const r2 = 200\n')

  // Reapply Round 1 patch from Round 2
  const reapplyR1FromR2 = reapplyFixerPatch({
    clientRequestId: extR2AfterFix.clientRequestId,
    agent: 'antigravity',
    targetRunId: r1.runId,
    targetReportDir: r1.reportDir,
    fallbackRun: extR2AfterFix
  })
  assert.equal(reapplyR1FromR2.reapplied, true)
  assert.equal(fs.readFileSync(path.join(proj, 'src', 'r1.ts'), 'utf8'), 'export const r1 = 100\n')
}))

test('M9 & M11: sharedChat stop sends agent send --now (or honestly reports checkpointOnly) and external follow-up discovery enforces timestamp + lineage bounds', async () => isolated(async dir => {
  const proj = path.join(dir, 'm9-m11-proj')
  fs.mkdirSync(proj, { recursive: true })
  execFileSync('git', ['init', '-b', 'main'], { cwd: proj, stdio: 'ignore' })
  fs.writeFileSync(path.join(proj, 'index.ts'), 'export const x = 1\n')
  execFileSync('git', ['add', '.'], { cwd: proj, stdio: 'ignore' })
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', 'init'], { cwd: proj, stdio: 'ignore' })
  const ws = workspace(proj)
  const catalog = discoverCatalog(true)
  const cfg = createDefaultConfig()
  cfg.reviewers = ['codex', 'devin']
  cfg.reviewPolicy.allowDirectFixAndReReview = true
  cfg.reviewPolicy.maxRounds = 3

  const execChat = async (_bin: string, args: string[]) => {
    const cmd = args.slice(0, 2).join(' ')
    if (cmd === 'terminal list') return { stdout: JSON.stringify({ ok: true, result: { terminals: [], visualLayouts: [] } }), stderr: '' }
    if (cmd === 'agent list') return { stdout: JSON.stringify({ ok: true, result: { agents: [{ kind: 'chat', agent: 'antigravity', state: 'idle', orcaSessionId: 'm9-chat-1', title: 'Main' }] } }), stderr: '' }
    if (cmd === 'worktree ps') return { stdout: JSON.stringify({ ok: true, result: { worktrees: [{ worktreeId: ws.workspaceId, path: proj, hostId: 'local', agents: [{ orcaSessionId: 'm9-chat-1', activity: { listed: true } }] }] } }), stderr: '' }
    if (cmd === 'agent send') return { stdout: JSON.stringify({ ok: true, result: { status: 'accepted', receipt: { requestId: 'm9-req', orcaSessionId: 'm9-chat-1', delivery: 'immediate' } } }), stderr: '' }
    return { stdout: JSON.stringify({ ok: true }), stderr: '' }
  }

  // M9 Part 1: Failed agent send --now on sharedChat reports checkpointOnly honestly and does NOT fabricate cancelled status
  const runStopFail = runMultiAgentReview({ workspace: ws, config: cfg, catalog, clientRequestId: randomUUID(), uiLocale: 'en', execute: execChat })
  await tick()
  const stopFailCalls: string[][] = []
  const stopFailRes = await stopActiveReview({
    run: reconcileRunStatus(runStopFail.clientRequestId)!,
    uiLocale: 'en',
    execute: async (_bin, args) => {
      stopFailCalls.push(args)
      return { stdout: JSON.stringify({ ok: false, error: { code: 'incompatible_runtime', message: 'not supported' } }), stderr: '' }
    }
  })
  assert.ok(stopFailCalls.length >= 1)
  assert.ok(stopFailCalls[0].includes('--now'))
  assert.equal(stopFailRes.coordinatorNotified, false)
  assert.equal(stopFailRes.coordinatorDelivery, 'checkpointOnly')
  assert.equal(stopFailRes.run.stopCoordinatorDelivery, 'checkpointOnly')
  assert.ok(fs.existsSync(path.join(runStopFail.reportDir, 'stop-requested.json')))
  const afterStopFail = reconcileRunStatus(runStopFail.clientRequestId)!
  assert.equal(afterStopFail.launched.every(x => x.status !== 'cancelled'), true, 'checkpointOnly stop must NOT fabricate cancelled status before coordinator confirms')

  // M11: Historical external -r2 directory predating current.startedAt AND foreign-lineage external -r2 must BOTH be rejected
  const toCompactUtc = (ms: number) => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
  const baseMs = Date.now() - 10 * 60_000
  const runNew = runMultiAgentReview({
    workspace: ws,
    config: cfg,
    catalog,
    clientRequestId: randomUUID(),
    now: new Date(baseMs),
    uiLocale: 'en',
    execute: execChat
  })
  await tick()
  const bucketDir = path.dirname(runNew.reportDir)
  // 1. Stale historical -r2 directory from an earlier cycle (timestamp before current.startedAt)
  const oldMs = baseMs - 24 * 60 * 60_000
  const oldExtR2 = path.join(bucketDir, `${toCompactUtc(oldMs)}-r2`)
  fs.mkdirSync(oldExtR2, { mode: 0o700 })
  fs.writeFileSync(path.join(oldExtR2, 'spec-codex.md'), `# Spec\n- Round: 2 / 3\n- Workspace path: ${proj}\n`)
  fs.writeFileSync(path.join(oldExtR2, 'codex-review.md'), '<!-- reviewdock-summary {"round":2,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nOld R2\n')
  const oldTime = new Date(oldMs)
  fs.utimesSync(oldExtR2, oldTime, oldTime)
  fs.utimesSync(path.join(oldExtR2, 'codex-review.md'), oldTime, oldTime)

  // 2. Newer -r2 directory belonging to a DIFFERENT prior runId (lineage mismatch)
  const foreignExtR2 = path.join(bucketDir, `${toCompactUtc(baseMs + 5 * 60_000)}-r2`)
  fs.mkdirSync(foreignExtR2, { mode: 0o700 })
  fs.writeFileSync(path.join(foreignExtR2, 'spec-codex.md'), `# Spec\n- Round: 2 / 3\n- Previous run: 20261201T000000Z-other-run\n- Workspace path: ${proj}\n`)
  fs.writeFileSync(path.join(foreignExtR2, 'codex-review.md'), '<!-- reviewdock-summary {"round":2,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nForeign R2\n')

  // Complete Round 1 + apply fix -> reconcile must NOT match either oldExtR2 or foreignExtR2!
  fs.writeFileSync(runNew.launched[0].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\nBug\n')
  fs.writeFileSync(runNew.launched[1].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nClean\n')
  reconcileRunStatus(runNew.clientRequestId)
  fs.writeFileSync(path.join(runNew.reportDir, 'fix-summary-antigravity.md'), '<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":0} -->\nDone\n')
  const stAfterFix = reconcileRunStatus(runNew.clientRequestId)!
  assert.equal(stAfterFix.fixHandoff?.phase, 'fixApplied', 'Must stay fixApplied and NOT match stale/foreign external -r2 directories')
  assert.equal(stAfterFix.fixHandoff?.nextRunId, undefined)

  // 3. Matching external -r2 directory with timestamp >= current.startedAt AND matching Previous run IS accepted
  const validExtR2Name = `${toCompactUtc(baseMs + 8 * 60_000)}-r2`
  const validExtR2 = path.join(bucketDir, validExtR2Name)
  fs.mkdirSync(validExtR2, { mode: 0o700 })
  fs.writeFileSync(path.join(validExtR2, 'spec-codex.md'), `# Spec\n- Round: 2 / 3\n- Previous run: ${runNew.runId}\n- Workspace path: ${proj}\n`)
  fs.writeFileSync(path.join(validExtR2, 'codex-review.md'), '<!-- reviewdock-summary {"round":2,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nValid R2\n')
  const stMatched = reconcileRunStatus(runNew.clientRequestId)!
  assert.equal(stMatched.fixHandoff?.phase, 'reReviewTriggered')
  assert.equal(stMatched.fixHandoff?.nextRunId, validExtR2Name)
}))

test('validateProjectReviewPath allows Orca-managed project worktrees while enforcing exact container and categorized descendant guards', async () => isolated(async dir => {
  const fakeHome = path.join(dir, 'fake-home')
  const wsRoot = path.join(fakeHome, 'orca', 'workspaces')
  const projectWt = path.join(wsRoot, 'demo-wallet', 'dev')
  const projectSub = path.join(projectWt, 'packages', 'core')
  const preparingDir = path.join(wsRoot, '.orca-preparing')
  const preparingChild = path.join(preparingDir, 'wt-init-1')
  const preparingSibling = path.join(wsRoot, '.orca-preparing-demo', 'main')
  const botsDir = path.join(fakeHome, '.orca', 'bots')
  const botChild = path.join(botsDir, 'assistant-1')
  const codexDir = path.join(fakeHome, '.codex')
  const codexChild = path.join(codexDir, 'sessions')
  const customBotHome = path.join(dir, 'custom-bot-home')
  const customBotSub = path.join(customBotHome, 'workspace')
  for (const p of [projectSub, preparingChild, preparingSibling, botChild, codexChild, customBotSub]) {
    fs.mkdirSync(p, { recursive: true })
  }
  const wsRootAlias = path.join(dir, 'ws-root-alias')
  fs.symlinkSync(wsRoot, wsRootAlias)
  const tmpSub = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-path-guard-'))

  const prevHome = process.env.HOME
  const prevUserProfile = process.env.USERPROFILE
  process.env.HOME = fakeHome
  process.env.USERPROFILE = fakeHome
  try {
    // Allow Orca-managed project worktrees and their subdirectories
    const okWt = validateProjectReviewPath(projectWt)
    assert.equal(okWt.ok, true)
    if (okWt.ok) assert.equal(okWt.resolved, fs.realpathSync(projectWt))

    const okSub = validateProjectReviewPath(projectSub)
    assert.equal(okSub.ok, true)
    if (okSub.ok) assert.equal(okSub.resolved, fs.realpathSync(projectSub))

    // Sibling with similar prefix to .orca-preparing must not be false-positived
    assert.equal(validateProjectReviewPath(preparingSibling).ok, true)

    // Exact-only container guards: root, home, and ~/orca/workspaces container itself (incl. symlink)
    for (const container of ['/', fakeHome, wsRoot, wsRootAlias]) {
      const res = validateProjectReviewPath(container)
      assert.equal(res.ok, false, `expected container to be rejected: ${container}`)
      if (!res.ok) assert.match(res.reason, /Select a specific project directory/)
    }
    assert.equal(validateProjectReviewPath('~').ok, false)

    // Internal directory guards: .orca-preparing and ~/.codex
    for (const internal of [preparingDir, preparingChild, codexDir, codexChild]) {
      const res = validateProjectReviewPath(internal)
      assert.equal(res.ok, false, `expected internal dir to be rejected: ${internal}`)
      if (!res.ok) assert.match(res.reason, /internal directory/)
    }

    // Bot Home guards: ~/.orca/bots and explicit botHomes argument
    for (const botPath of [botsDir, botChild]) {
      const res = validateProjectReviewPath(botPath)
      assert.equal(res.ok, false, `expected Bot Home to be rejected: ${botPath}`)
      if (!res.ok) assert.match(res.reason, /Bot Home/)
    }
    const customBotRes = validateProjectReviewPath(customBotSub, [customBotHome])
    assert.equal(customBotRes.ok, false)
    if (!customBotRes.ok) assert.match(customBotRes.reason, /Bot Home/)

    // Temporary directory guards
    for (const tmpPath of ['/tmp', os.tmpdir(), tmpSub]) {
      const res = validateProjectReviewPath(tmpPath)
      assert.equal(res.ok, false, `expected temp dir to be rejected: ${tmpPath}`)
      if (!res.ok) assert.match(res.reason, /temporary directory/)
    }
  } finally {
    if (prevHome === undefined) delete process.env.HOME
    else process.env.HOME = prevHome
    if (prevUserProfile === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = prevUserProfile
    fs.rmSync(tmpSub, { recursive: true, force: true })
  }
}))

test('verifyWorkspace allows bot-created git project worktrees and rejects true Bot Homes', async () => isolated(async dir => {
  const fakeHome = path.join(dir, 'fake-home')
  const botGitWt = path.join(fakeHome, 'orca', 'workspaces', 'demo-repo', 'feat-bot-created')
  const peerBotGitWt = path.join(fakeHome, 'orca', 'workspaces', 'demo-repo', 'feat-peer-bot')
  const realBotFolder = path.join(dir, 'bots-folder-home')
  const insideRealBotFolder = path.join(realBotFolder, 'sub-project')
  for (const p of [botGitWt, peerBotGitWt, insideRealBotFolder]) fs.mkdirSync(p, { recursive: true })

  const showPath = path.join(dir, 'show.json')
  const psPath = path.join(dir, 'ps.json')
  fs.writeFileSync(process.env.CR_MODEL_SWITCHER_ORCA_BIN!, `#!/usr/bin/env python3
import sys
args = sys.argv[1:]
print(open(${JSON.stringify(showPath)} if args[1] == 'show' else ${JSON.stringify(psPath)}).read())
`, { mode: 0o700 })

  const setMock = (showWt: object, psRows: object[]) => {
    fs.writeFileSync(showPath, JSON.stringify({ ok: true, result: { worktree: showWt } }))
    fs.writeFileSync(psPath, JSON.stringify({ ok: true, result: { truncated: false, worktrees: psRows } }))
  }

  const prevHome = process.env.HOME
  const prevUserProfile = process.env.USERPROFILE
  process.env.HOME = fakeHome
  process.env.USERPROFILE = fakeHome
  try {
    // 1. Bot-created normal git worktree (`workspaceKind: 'git'` + `bot: 'cr 配置'`) MUST be allowed
    //    and peer bot-created git worktrees MUST NOT be added to botHomes.
    setMock(
      { id: 'wt-bot-git', hostId: 'local', path: botGitWt },
      [
        { worktreeId: 'wt-bot-git', workspaceKind: 'git', bot: 'cr 配置', path: botGitWt, hostId: 'local' },
        { worktreeId: 'wt-peer-bot', workspaceKind: 'git', bot: 'other-bot', path: peerBotGitWt, hostId: 'local' },
        { worktreeId: 'folder:real-bot', workspaceKind: 'folder-workspace', repo: 'Bots', bot: 'cr 配置', path: realBotFolder, hostId: 'local' }
      ]
    )
    const verified = await verifyWorkspace({
      workspaceId: 'id:wt-bot-git',
      hostId: 'local',
      kind: 'worktree',
      path: botGitWt,
      displayName: 'feat-bot-created',
      project: 'demo-repo',
      branch: 'feat/bot-created'
    })
    assert.equal(verified.path, fs.realpathSync(botGitWt))

    // 2. Explicit botHome: true MUST be rejected even on workspaceKind: 'git'
    setMock(
      { id: 'wt-bot-home-flag', hostId: 'local', path: botGitWt },
      [{ worktreeId: 'wt-bot-home-flag', workspaceKind: 'git', botHome: true, path: botGitWt, hostId: 'local' }]
    )
    await assert.rejects(
      verifyWorkspace({
        workspaceId: 'id:wt-bot-home-flag',
        hostId: 'local',
        kind: 'worktree',
        path: botGitWt,
        displayName: 'bot-home',
        project: 'demo-repo',
        branch: 'main'
      }),
      /Bot Home/
    )

    // 3. folder-workspace with repo: 'Bots' MUST be rejected
    setMock(
      { id: 'folder:bots-repo', hostId: 'local', path: realBotFolder },
      [{ worktreeId: 'folder:bots-repo', workspaceKind: 'folder-workspace', repo: 'Bots', path: realBotFolder, hostId: 'local' }]
    )
    await assert.rejects(
      verifyWorkspace({
        workspaceId: 'folder:bots-repo',
        hostId: 'local',
        kind: 'folder',
        path: realBotFolder,
        displayName: 'Bots',
        project: 'Bots',
        branch: ''
      }),
      /Bot Home/
    )

    // 4. folder-workspace with bot field (even without repo: 'Bots') MUST be rejected and added to botHomes
    setMock(
      { id: 'folder:bot-named', hostId: 'local', path: realBotFolder },
      [{ worktreeId: 'folder:bot-named', workspaceKind: 'folder-workspace', repo: 'Custom', bot: 'helper-bot', path: realBotFolder, hostId: 'local' }]
    )
    await assert.rejects(
      verifyWorkspace({
        workspaceId: 'folder:bot-named',
        hostId: 'local',
        kind: 'folder',
        path: realBotFolder,
        displayName: 'helper-bot',
        project: 'Custom',
        branch: ''
      }),
      /Bot Home/
    )

    // 5. A normal git worktree located inside a real Bot Home directory MUST still be rejected via botHomes
    setMock(
      { id: 'wt-inside-bot', hostId: 'local', path: insideRealBotFolder },
      [
        { worktreeId: 'wt-inside-bot', workspaceKind: 'git', path: insideRealBotFolder, hostId: 'local' },
        { worktreeId: 'folder:bot-named', workspaceKind: 'folder-workspace', bot: 'helper-bot', path: realBotFolder, hostId: 'local' }
      ]
    )
    await assert.rejects(
      verifyWorkspace({
        workspaceId: 'id:wt-inside-bot',
        hostId: 'local',
        kind: 'worktree',
        path: insideRealBotFolder,
        displayName: 'sub-project',
        project: 'sub-project',
        branch: 'main'
      }),
      /Bot Home/
    )
  } finally {
    if (prevHome === undefined) delete process.env.HOME
    else process.env.HOME = prevHome
    if (prevUserProfile === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = prevUserProfile
  }
}))

test('previewWorkspaceScopeAsync falls back from --untracked-files=all to --untracked-files=normal on maxBuffer and timeout', async () => isolated(async dir => {
  const repo = path.join(dir, 'large-untracked-repo')
  fs.mkdirSync(repo)
  const runRealGit = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  runRealGit('init', '-b', 'main')
  runRealGit('config', 'user.name', 'Test Bot')
  runRealGit('config', 'user.email', 'test-bot@users.noreply.github.com')
  fs.writeFileSync(path.join(repo, 'app.ts'), 'export const a = 1\n')
  runRealGit('add', '.')
  runRealGit('commit', '-m', 'init')
  fs.mkdirSync(path.join(repo, 'untracked-dir'))
  fs.writeFileSync(path.join(repo, 'untracked-dir', 'new.ts'), 'export const b = 2\n')

  const realGitBin = execFileSync(process.platform === 'win32' ? 'where' : 'which', ['git'], { encoding: 'utf8' }).trim().split(/\r?\n/)[0]
  const fakeBinDir = path.join(dir, 'fake-git-bin')
  fs.mkdirSync(fakeBinDir)
  const logFile = path.join(dir, 'git-calls.jsonl')
  fs.writeFileSync(path.join(fakeBinDir, 'git'), `#!/usr/bin/env python3
import json, os, subprocess, sys, time
args = sys.argv[1:]
with open(${JSON.stringify(logFile)}, 'a') as f:
  f.write(json.dumps(args) + '\\n')
mode = os.environ.get('FAKE_GIT_MODE', '')
is_all = '--untracked-files=all' in args
is_normal = '--untracked-files=normal' in args
if mode == 'maxbuffer' and is_all:
  chunk = ('?? ' + ('x' * 1020) + '\\n') * 17000
  sys.stdout.write(chunk)
  sys.stdout.flush()
  sys.exit(0)
if mode == 'both_maxbuffer' and (is_all or is_normal):
  chunk = ('?? ' + ('x' * 1020) + '\\n') * 17000
  sys.stdout.write(chunk)
  sys.stdout.flush()
  sys.exit(0)
if mode == 'timeout' and is_all:
  time.sleep(2.0)
  sys.exit(0)
if mode == 'fatal' and is_all:
  sys.stderr.write('fatal: index file corrupt\\n')
  sys.exit(128)
proc = subprocess.run([${JSON.stringify(realGitBin)}, *args])
sys.exit(proc.returncode)
`, { mode: 0o755 })

  const readCalls = () => fs.existsSync(logFile)
    ? fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l) as string[])
    : []
  const clearCalls = () => { if (fs.existsSync(logFile)) fs.unlinkSync(logFile) }

  const prevPath = process.env.PATH
  const prevMode = process.env.FAKE_GIT_MODE
  const prevTimeout = process.env.CR_MODEL_SWITCHER_GIT_SCOPE_TIMEOUT_MS
  process.env.PATH = fakeBinDir + path.delimiter + (prevPath || '')
  try {
    // 1. maxBuffer overflow on --untracked-files=all falls back to --untracked-files=normal across modes
    process.env.FAKE_GIT_MODE = 'maxbuffer'
    for (const scopeMode of ['auto', 'uncommitted', 'branch', 'last-commit'] as const) {
      clearCalls()
      const preview = await previewWorkspaceScopeAsync(repo, scopeMode, `ws-${scopeMode}`)
      assert.equal(preview.isGit, true)
      assert.ok(preview.uncommittedCount >= 1, `expected untracked entry after fallback in ${scopeMode}`)
      const calls = readCalls()
      assert.ok(calls.some(a => a.includes('--untracked-files=all')), `should try --untracked-files=all first in ${scopeMode}`)
      assert.ok(calls.some(a => a.includes('--untracked-files=normal')), `should retry with --untracked-files=normal in ${scopeMode}`)
    }

    // Synchronous previewWorkspaceScope also falls back cleanly
    clearCalls()
    const syncPreview = previewWorkspaceScope(repo, 'uncommitted', 'ws-sync-maxbuf')
    assert.equal(syncPreview.isGit, true)
    assert.ok(syncPreview.uncommittedCount >= 1)
    assert.ok(readCalls().some(a => a.includes('--untracked-files=normal')))

    // 2. Timeout (killed) on --untracked-files=all falls back to --untracked-files=normal
    clearCalls()
    process.env.FAKE_GIT_MODE = 'timeout'
    process.env.CR_MODEL_SWITCHER_GIT_SCOPE_TIMEOUT_MS = '200'
    const timeoutPreview = await previewWorkspaceScopeAsync(repo, 'uncommitted', 'ws-timeout')
    assert.equal(timeoutPreview.isGit, true)
    assert.ok(timeoutPreview.uncommittedCount >= 1)
    const timeoutCalls = readCalls()
    assert.ok(timeoutCalls.some(a => a.includes('--untracked-files=all')))
    assert.ok(timeoutCalls.some(a => a.includes('--untracked-files=normal')))

    // 3. When fallback also exceeds limits, throw a readable error
    clearCalls()
    process.env.FAKE_GIT_MODE = 'both_maxbuffer'
    delete process.env.CR_MODEL_SWITCHER_GIT_SCOPE_TIMEOUT_MS
    await assert.rejects(
      previewWorkspaceScopeAsync(repo, 'uncommitted', 'ws-both-fail'),
      /git status failed after fallback \(--untracked-files=normal\)/
    )

    // 4. Non-limit git errors propagate directly without masking via fallback
    clearCalls()
    process.env.FAKE_GIT_MODE = 'fatal'
    await assert.rejects(previewWorkspaceScopeAsync(repo, 'uncommitted', 'ws-fatal'))
    assert.equal(readCalls().some(a => a.includes('--untracked-files=normal')), false)
  } finally {
    if (prevPath === undefined) delete process.env.PATH
    else process.env.PATH = prevPath
    if (prevMode === undefined) delete process.env.FAKE_GIT_MODE
    else process.env.FAKE_GIT_MODE = prevMode
    if (prevTimeout === undefined) delete process.env.CR_MODEL_SWITCHER_GIT_SCOPE_TIMEOUT_MS
    else process.env.CR_MODEL_SWITCHER_GIT_SCOPE_TIMEOUT_MS = prevTimeout
  }
}))

test('v1.4.1 active native Chat reuse (structuredHostOwned: true), second-round coordinator prompt reuse, and untitled temporary CR exclusion', async () => isolated(async dir => {
  const repo = path.join(dir, 'active-chat-reuse-repo')
  fs.mkdirSync(repo)
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull }
  }).trim()
  git('init', '-b', 'main')
  fs.writeFileSync(path.join(repo, 'firmware.ts'), 'export const version = "1.0.0"\n')
  git('add', '.')
  git('commit', '-m', 'init')
  fs.writeFileSync(path.join(repo, 'firmware.ts'), 'export const version = "1.0.1"\n')

  const ws = {
    workspaceId: 'repo-fw::' + repo,
    path: repo,
    displayName: 'firmware-demo',
    project: 'firmware-demo',
    branch: 'main',
    kind: 'worktree' as const,
    hostId: 'local'
  }
  const catalog = discoverCatalog(true)
  const cfg = createDefaultConfig()
  cfg.reviewers = ['antigravity', 'devin']
  cfg.agents.antigravity = { model: 'gemini-4-carbon', effort: 'high' }
  cfg.reviewPolicy.autoFixAndReReview = true
  cfg.reviewPolicy.allowDirectFixAndReReview = true
  cfg.reviewPolicy.fixWithReviewer = false
  cfg.reviewPolicy.autoCloseCompletedSessions = true

  const output = (result: unknown) => ({ stdout: JSON.stringify({ ok: true, result }), stderr: '' })
  const neonUuid = '11111111-2222-4333-8444-555555555551'
  const sub1Uuid = '11111111-2222-4333-8444-555555555552'
  const sub2Uuid = '11111111-2222-4333-8444-555555555553'
  const tempCoordUuid = '11111111-2222-4333-8444-555555555554'

  // 1. Active native top-level Chat with structuredHostOwned: true + 2 old sub-workers -> must reuse Neon with origin auto-fix
  const firstCalls: string[][] = []
  const firstRun = await new Promise<CrReviewLaunchResult>(resolve => runMultiAgentReview({
    workspace: ws,
    config: cfg,
    catalog,
    clientRequestId: randomUUID(),
    resetRound: true,
    onSettled: resolve,
    execute: async (_bin, args) => {
      firstCalls.push(args)
      const cmd = args.slice(0, 2).join(' ')
      if (cmd === 'terminal list') return output({ terminals: [] })
      if (cmd === 'agent list') {
        return output({
          agents: [
            { kind: 'chat', agent: 'antigravity', state: 'idle', orcaSessionId: neonUuid, title: '看下现在固件是不是最新版本' },
            { kind: 'chat', agent: 'antigravity', state: 'done', orcaSessionId: sub1Uuid, title: 'Review worker 1' },
            { kind: 'chat', agent: 'devin', state: 'done', orcaSessionId: sub2Uuid, title: 'Review worker 2' }
          ]
        })
      }
      if (cmd === 'worktree ps') {
        return output({
          worktrees: [{
            worktreeId: ws.workspaceId,
            hostId: 'local',
            path: repo,
            agents: [
              {
                orcaSessionId: neonUuid,
                parentPaneKey: null,
                structuredHostOwned: true,
                conversationName: '看下现在固件是不是最新版本',
                prompt: '看下现在固件是不是最新版本',
                activity: { listed: true }
              },
              {
                orcaSessionId: sub1Uuid,
                parentPaneKey: 'pane:' + neonUuid,
                structuredHostOwned: true,
                conversationName: 'Review worker 1',
                activity: { listed: true }
              },
              {
                orcaSessionId: sub2Uuid,
                parentPaneKey: null,
                structuredHostOwned: true,
                conversationName: 'Review worker 2',
                activity: { listed: true, childOf: neonUuid }
              }
            ]
          }]
        })
      }
      if (cmd === 'agent send') {
        return output({ status: 'accepted', receipt: { requestId: 'req-first-reuse', orcaSessionId: neonUuid, delivery: 'handed_to_agent' } })
      }
      throw Error('Unexpected command: ' + cmd)
    }
  }))
  assert.equal(firstRun.coordinator?.strategy, 'focused-chat')
  assert.equal(firstRun.coordinator?.reusedExisting, true)
  assert.equal(firstRun.coordinator?.handle, 'orca_session_id:' + neonUuid)
  assert.equal(firstRun.coordinator?.agent, 'antigravity')
  assert.equal(firstRun.fixPlan?.executor, 'origin')
  assert.equal(firstRun.fixPlan?.reason, 'ok')
  assert.equal(firstCalls.some(a => a[0] === 'agent' && a[1] === 'send'), true)
  assert.equal(firstCalls.some(a => a[0] === 'agent' && a[1] === 'launch'), false, 'must never spawn a new Carbon coordinator window')

  // Verify finalizeRunLifecycle protects the reused original Chat while releasing sub-reviewers
  fs.writeFileSync(firstRun.launched[0].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nClean\n')
  fs.writeFileSync(firstRun.launched[1].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nClean\n')
  for (const s of ['antigravity', 'devin']) {
    fs.writeFileSync(path.join(firstRun.reportDir, `${s}-cross-review.md`), '```reviewdock-cross-review\n{"round":1,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n')
  }
  fs.writeFileSync(path.join(firstRun.reportDir, 'dispatch-antigravity.out'), JSON.stringify({ ok: true, result: { dispatchId: 'ctx_sub_ag', handle: 'orca_session_id:' + sub1Uuid, mode: 'structured' } }))
  fs.writeFileSync(path.join(firstRun.reportDir, 'dispatch-devin.out'), JSON.stringify({ ok: true, result: { dispatchId: 'ctx_sub_dv', handle: 'orca_session_id:' + sub2Uuid, mode: 'structured' } }))
  const reconciledFirst = reconcileRunStatus(firstRun.clientRequestId)!
  const finalizeCalls: string[][] = []
  await finalizeRunLifecycle({
    run: reconciledFirst,
    execute: async (_bin, args) => {
      finalizeCalls.push(args)
      return output({ releaseState: 'released' })
    }
  })
  assert.equal(finalizeCalls.some(a => a.includes(neonUuid)), false, 'finalizeRunLifecycle must never touch or close the reused original Chat')
  assert.equal(finalizeCalls.filter(a => a[1] === 'worker-release').length, 2)

  // 2. Second reuse: same titled user Chat now has ReviewDock coordinator brief as its last ps.prompt,
  //    alongside a brand-new untitled temporary coordinator chat whose prompt also contains coordinator-spec.md
  const secondCalls: string[][] = []
  const secondRun = await new Promise<CrReviewLaunchResult>(resolve => runMultiAgentReview({
    workspace: ws,
    config: cfg,
    catalog,
    clientRequestId: randomUUID(),
    resetRound: true,
    onSettled: resolve,
    execute: async (_bin, args) => {
      secondCalls.push(args)
      const cmd = args.slice(0, 2).join(' ')
      if (cmd === 'terminal list') return output({ terminals: [] })
      if (cmd === 'agent list') {
        return output({
          agents: [
            { kind: 'chat', agent: 'antigravity', state: 'idle', orcaSessionId: neonUuid, title: '看下现在固件是不是最新版本' },
            { kind: 'chat', agent: 'antigravity', state: 'idle', orcaSessionId: tempCoordUuid, title: '' }
          ]
        })
      }
      if (cmd === 'worktree ps') {
        return output({
          worktrees: [{
            worktreeId: ws.workspaceId,
            hostId: 'local',
            path: repo,
            agents: [
              {
                orcaSessionId: neonUuid,
                parentPaneKey: null,
                structuredHostOwned: true,
                conversationName: '看下现在固件是不是最新版本',
                prompt: '[CR] firmware-demo (main) — Read and execute the ReviewDock orchestration coordinator brief at /tmp/demo-reports/coordinator-spec.md',
                activity: { listed: true }
              },
              {
                orcaSessionId: tempCoordUuid,
                parentPaneKey: null,
                structuredHostOwned: true,
                taskTitle: null,
                conversationName: null,
                prompt: 'Read and execute the ReviewDock orchestration coordinator brief at /tmp/demo-reports/coordinator-spec.md',
                activity: { listed: true, title: null }
              }
            ]
          }]
        })
      }
      if (cmd === 'agent send') {
        return output({ status: 'accepted', receipt: { requestId: 'req-second-reuse', orcaSessionId: neonUuid, delivery: 'handed_to_agent' } })
      }
      throw Error('Unexpected command: ' + cmd)
    }
  }))
  assert.equal(secondRun.coordinator?.strategy, 'focused-chat')
  assert.equal(secondRun.coordinator?.reusedExisting, true)
  assert.equal(secondRun.coordinator?.handle, 'orca_session_id:' + neonUuid)
  assert.equal(secondRun.fixPlan?.executor, 'origin')
  assert.equal(secondCalls.some(a => a[0] === 'agent' && a[1] === 'launch'), false)

  // 3. Brand-new untitled temporary coordinator chat alone (all title fields empty, prompt has coordinator-spec.md) must stay excluded
  const untitledOnlyCalls: string[][] = []
  const untitledOnlyRun = await new Promise<CrReviewLaunchResult>(resolve => runMultiAgentReview({
    workspace: ws,
    config: cfg,
    catalog,
    clientRequestId: randomUUID(),
    resetRound: true,
    onSettled: resolve,
    execute: async (_bin, args) => {
      untitledOnlyCalls.push(args)
      const cmd = args.slice(0, 2).join(' ')
      if (cmd === 'terminal list') return output({ terminals: [] })
      if (cmd === 'agent list') {
        return output({
          agents: [
            { kind: 'chat', agent: 'antigravity', state: 'idle', orcaSessionId: tempCoordUuid, title: '' }
          ]
        })
      }
      if (cmd === 'worktree ps') {
        return output({
          worktrees: [{
            worktreeId: ws.workspaceId,
            hostId: 'local',
            path: repo,
            agents: [
              {
                orcaSessionId: tempCoordUuid,
                parentPaneKey: null,
                structuredHostOwned: true,
                taskTitle: '',
                conversationName: null,
                prompt: 'Read and execute the ReviewDock orchestration coordinator brief at /tmp/demo-reports/coordinator-spec.md',
                activity: { listed: true, title: '' }
              }
            ]
          }]
        })
      }
      if (cmd === 'agent launch') return { stdout: reply(), stderr: '' }
      throw Error('Unexpected command: ' + cmd)
    }
  }))
  assert.equal(untitledOnlyCalls.some(a => a[0] === 'agent' && a[1] === 'send'), false)
  assert.equal(untitledOnlyRun.coordinator?.strategy, 'launched-session')
  assert.equal(untitledOnlyRun.coordinator?.reusedExisting, false)
  assert.equal(untitledOnlyRun.fixPlan?.executor, 'none')
  assert.equal(untitledOnlyRun.fixPlan?.reason, 'no-origin-session')
}))

test('v1.4.1 multi-chat workspace focus disambiguation via profile-state.db (tabGroups, activeTabIdByWorktree, closed WAL DB, fail-closed)', async () => isolated(async dir => {
  const repo = path.join(dir, 'multi-chat-repo')
  fs.mkdirSync(repo)
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull }
  }).trim()
  git('init', '-b', 'main')
  fs.writeFileSync(path.join(repo, 'index.ts'), 'export const v = 1\n')
  git('add', '.')
  git('commit', '-m', 'init')
  fs.writeFileSync(path.join(repo, 'index.ts'), 'export const v = 2\n')

  const cacheHome = path.join(dir, 'orca-cache-home')
  const profileDir = path.join(cacheHome, 'orca', 'profiles', 'local-default')
  fs.mkdirSync(profileDir, { recursive: true })
  const dbPath = path.join(profileDir, 'profile-state.db')
  const sqlQuote = (s: string) => `'${s.replace(/'/g, "''")}'`
  const writeWorkspaceSession = (doc: Record<string, unknown>, walMode = false) => {
    for (const suffix of ['', '-shm', '-wal']) {
      fs.rmSync(dbPath + suffix, { force: true })
    }
    const payload = JSON.stringify(doc)
    const pragma = walMode ? 'PRAGMA journal_mode=WAL;' : ''
    execFileSync('sqlite3', [
      dbPath,
      `${pragma} CREATE TABLE profile_state_documents(domain TEXT PRIMARY KEY, payload TEXT); INSERT INTO profile_state_documents(domain, payload) VALUES('workspaceSession', ${sqlQuote(payload)});`
    ], { stdio: 'ignore' })
    if (walMode) {
      fs.rmSync(dbPath + '-shm', { force: true })
      fs.rmSync(dbPath + '-wal', { force: true })
    }
  }

  const wsKey = 'repo-multi::' + repo
  const identityWs = {
    workspaceId: 'identity:wt2:local:multi-chat-instance',
    path: repo,
    displayName: 'multi-chat-repo',
    project: 'multi-chat-repo',
    branch: 'main',
    kind: 'worktree' as const,
    hostId: 'local'
  }
  const neonUuid = 'aaaaaaaa-1111-4222-8333-444444444441'
  const codexUuid = 'bbbbbbbb-1111-4222-8333-444444444442'
  const crUuid = 'cccccccc-1111-4222-8333-444444444443'
  const termTabUuid = 'dddddddd-1111-4222-8333-444444444444'

  const catalog = discoverCatalog(true)
  const cfg = createDefaultConfig()
  cfg.reviewers = ['antigravity', 'devin']
  cfg.agents.antigravity = { model: 'gemini-4-carbon', effort: 'high' }
  cfg.reviewPolicy.autoFixAndReReview = true
  cfg.reviewPolicy.allowDirectFixAndReReview = true
  cfg.reviewPolicy.fixWithReviewer = false

  const output = (result: unknown) => ({ stdout: JSON.stringify({ ok: true, result }), stderr: '' })
  const runWithTwoChats = async () => {
    const calls: string[][] = []
    const run = await new Promise<CrReviewLaunchResult>(resolve => runMultiAgentReview({
      workspace: identityWs,
      config: cfg,
      catalog,
      clientRequestId: randomUUID(),
      resetRound: true,
      onSettled: resolve,
      execute: async (_bin, args) => {
        calls.push(args)
        const cmd = args.slice(0, 2).join(' ')
        if (cmd === 'terminal list') return output({ terminals: [] })
        if (cmd === 'agent list') {
          return output({
            agents: [
              { kind: 'chat', agent: 'antigravity', state: 'idle', orcaSessionId: neonUuid, title: '主开发对话' },
              { kind: 'chat', agent: 'codex', state: 'idle', orcaSessionId: codexUuid, title: '日志排查对话' },
              { kind: 'chat', agent: 'antigravity', state: 'done', orcaSessionId: crUuid, title: '[CR] multi-chat-repo (main)' }
            ]
          })
        }
        if (cmd === 'worktree ps') {
          return output({
            worktrees: [{
              worktreeId: wsKey,
              hostId: 'local',
              path: repo,
              agents: [
                { orcaSessionId: neonUuid, parentPaneKey: null, structuredHostOwned: true, conversationName: '主开发对话', activity: { listed: true } },
                { orcaSessionId: codexUuid, parentPaneKey: null, structuredHostOwned: true, conversationName: '日志排查对话', activity: { listed: true } },
                { orcaSessionId: crUuid, parentPaneKey: null, structuredHostOwned: true, conversationName: '[CR] multi-chat-repo (main)', activity: { listed: true } }
              ]
            }]
          })
        }
        if (cmd === 'agent send') {
          const targetIdx = args.indexOf('--id')
          const rawTarget = targetIdx >= 0 ? args[targetIdx + 1] : ''
          const sessionId = rawTarget.replace(/^orca_session_id:/, '')
          return output({ status: 'accepted', receipt: { requestId: 'req-' + sessionId.slice(0, 8), orcaSessionId: sessionId, delivery: 'handed_to_agent' } })
        }
        if (cmd === 'agent launch') return { stdout: reply(), stderr: '' }
        throw Error('Unexpected command: ' + cmd)
      }
    }))
    return { run, calls }
  }

  // 1. Closed WAL DB + tabGroups + activeGroupIdByWorktree (multi-group split) + identity path suffix matching
  writeWorkspaceSession({
    activeWorktreeId: wsKey,
    activeTabId: null,
    activeGroupIdByWorktree: { [wsKey]: 'group-right' },
    tabGroups: {
      [wsKey]: [
        { id: 'group-left', worktreeId: wsKey, activeTabId: 'structured-agent-session-' + codexUuid },
        { id: 'group-right', worktreeId: wsKey, activeTabId: 'structured-agent-session-' + neonUuid }
      ]
    },
    activeTabIdByWorktree: { [wsKey]: null }
  }, true)

  // Verify closed WAL DB header (bytes 18..19 === 2) and no -shm/-wal files before read
  const header = fs.readFileSync(dbPath).subarray(0, 24)
  assert.equal(header[18], 2)
  assert.equal(header[19], 2)
  assert.equal(fs.existsSync(dbPath + '-shm'), false)
  assert.equal(fs.existsSync(dbPath + '-wal'), false)

  // Test isolation: CR_MODEL_SWITCHER_SKIP_DISCOVERY === '1' skips implicit lookup unless explicit cacheHome is passed
  const prevCacheHome = process.env.CR_MODEL_SWITCHER_CACHE_HOME
  const prevSkip = process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY
  try {
    process.env.CR_MODEL_SWITCHER_CACHE_HOME = cacheHome
    process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY = '1'
    assert.equal(detectActiveChatSessionIdForWorkspace([identityWs.workspaceId], repo), undefined)
    assert.equal(detectActiveChatSessionIdForWorkspace([identityWs.workspaceId], repo, cacheHome), neonUuid)

    // Enable live profile lookup against temp CR_MODEL_SWITCHER_CACHE_HOME
    delete process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY
    const tabGroupHit = await runWithTwoChats()
    assert.equal(tabGroupHit.run.coordinator?.strategy, 'focused-chat')
    assert.equal(tabGroupHit.run.coordinator?.reusedExisting, true)
    assert.equal(tabGroupHit.run.coordinator?.handle, 'orca_session_id:' + neonUuid)
    assert.equal(tabGroupHit.run.coordinator?.agent, 'antigravity')
    assert.equal(tabGroupHit.run.fixPlan?.executor, 'origin')
    assert.equal(tabGroupHit.calls.some(a => a[0] === 'agent' && a[1] === 'launch'), false)
    // Reading closed WAL DB via immutable=1 must not leave -shm/-wal sidecars behind
    assert.equal(fs.existsSync(dbPath + '-shm'), false)
    assert.equal(fs.existsSync(dbPath + '-wal'), false)

    // 2. activeTabIdByWorktree fallback (orca_session_id:<uuid> format) -> selects Codex chat
    writeWorkspaceSession({
      activeTabIdByWorktree: { [wsKey]: 'orca_session_id:' + codexUuid }
    })
    const activeTabMapHit = await runWithTwoChats()
    assert.equal(activeTabMapHit.run.coordinator?.strategy, 'focused-chat')
    assert.equal(activeTabMapHit.run.coordinator?.reusedExisting, true)
    assert.equal(activeTabMapHit.run.coordinator?.handle, 'orca_session_id:' + codexUuid)
    assert.equal(activeTabMapHit.run.coordinator?.agent, 'codex')
    assert.equal(activeTabMapHit.run.fixPlan?.executor, 'origin')

    // 3. Top-level activeWorktreeId + bare UUID activeTabId fallback
    writeWorkspaceSession({
      activeWorktreeId: wsKey,
      activeTabId: neonUuid.toUpperCase()
    })
    assert.equal(detectActiveChatSessionIdForWorkspace([identityWs.workspaceId], repo), neonUuid)
    const topLevelHit = await runWithTwoChats()
    assert.equal(topLevelHit.run.coordinator?.strategy, 'focused-chat')
    assert.equal(topLevelHit.run.coordinator?.handle, 'orca_session_id:' + neonUuid)

    // 4. Fail-closed when activeTabId points to a terminal tab (even if stale activeTabIdByWorktree points to a chat)
    writeWorkspaceSession({
      activeGroupIdByWorktree: { [wsKey]: 'group-main' },
      tabGroups: {
        [wsKey]: [{ id: 'group-main', worktreeId: wsKey, activeTabId: termTabUuid }]
      },
      unifiedTabs: {
        [wsKey]: [{ id: termTabUuid, entityId: termTabUuid, contentType: 'terminal' }]
      },
      activeTabIdByWorktree: { [wsKey]: 'structured-agent-session-' + neonUuid }
    })
    assert.equal(detectActiveChatSessionIdForWorkspace([identityWs.workspaceId, wsKey], repo), undefined)
    const terminalFocused = await runWithTwoChats()
    assert.equal(terminalFocused.calls.some(a => a[0] === 'agent' && a[1] === 'send'), false)
    assert.equal(terminalFocused.run.coordinator?.strategy, 'launched-session')
    assert.equal(terminalFocused.run.coordinator?.reusedExisting, false)
    assert.equal(terminalFocused.run.fixPlan?.executor, 'none')
    assert.equal(terminalFocused.run.fixPlan?.reason, 'no-origin-session')

    // 5. Fail-closed when activeTabId points to an excluded [CR] session tab
    writeWorkspaceSession({
      activeGroupIdByWorktree: { [wsKey]: 'group-main' },
      tabGroups: {
        [wsKey]: [{ id: 'group-main', worktreeId: wsKey, activeTabId: 'structured-agent-session-' + crUuid }]
      }
    })
    const crTabFocused = await runWithTwoChats()
    assert.equal(crTabFocused.calls.some(a => a[0] === 'agent' && a[1] === 'send'), false)
    assert.equal(crTabFocused.run.coordinator?.strategy, 'launched-session')
    assert.equal(crTabFocused.run.fixPlan?.executor, 'none')

    // 6. Fail-closed when activeTabId is missing / workspace absent from profile-state.db
    writeWorkspaceSession({ tabGroups: {}, activeTabIdByWorktree: {} })
    const missingTab = await runWithTwoChats()
    assert.equal(missingTab.calls.some(a => a[0] === 'agent' && a[1] === 'send'), false)
    assert.equal(missingTab.run.coordinator?.strategy, 'launched-session')
    assert.equal(missingTab.run.fixPlan?.executor, 'none')

    // 7. Optional #3: json_object/json_extract extracts only active-tab routing fields even when workspaceSession contains >9 MiB scrollback/history
    for (const suffix of ['', '-shm', '-wal']) {
      fs.rmSync(dbPath + suffix, { force: true })
    }
    const baseSessionJson = JSON.stringify({
      activeWorktreeId: wsKey,
      activeGroupIdByWorktree: { [wsKey]: 'group-right' },
      tabGroups: {
        [wsKey]: [
          { id: 'group-left', worktreeId: wsKey, activeTabId: 'structured-agent-session-' + codexUuid },
          { id: 'group-right', worktreeId: wsKey, activeTabId: 'structured-agent-session-' + neonUuid }
        ]
      }
    })
    execFileSync('sqlite3', [
      dbPath,
      `CREATE TABLE profile_state_documents(domain TEXT PRIMARY KEY, payload TEXT); INSERT INTO profile_state_documents(domain, payload) VALUES('workspaceSession', json_set(${sqlQuote(baseSessionJson)}, '$.scrollback', replace(hex(zeroblob(9000000)), '00', 'S'), '$.chatHistory', json_array('private-entry')));`
    ], { stdio: 'ignore' })
    assert.equal(
      detectActiveChatSessionIdForWorkspace([identityWs.workspaceId], repo, cacheHome, 1500),
      neonUuid,
      'detectActiveChatSessionIdForWorkspace must extract active-tab fields via json_object/json_extract without loading >8 MiB scrollback/history'
    )
  } finally {
    if (prevCacheHome === undefined) delete process.env.CR_MODEL_SWITCHER_CACHE_HOME
    else process.env.CR_MODEL_SWITCHER_CACHE_HOME = prevCacheHome
    if (prevSkip === undefined) delete process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY
    else process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY = prevSkip
  }
}))

test('Orca 1.4.301+ sharded profile_state_document_parts active-window resolution: chat vs terminal precedence, split panes, aliases, folder workspaces, and closed WAL safety', async () => isolated(async dir => {
  const repo = path.join(dir, 'sharded-focus-repo')
  fs.mkdirSync(repo)
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull }
  }).trim()
  git('init', '-b', 'main')
  fs.writeFileSync(path.join(repo, 'app.ts'), 'export const step = 1\n')
  git('add', '.')
  git('commit', '-m', 'init')
  fs.writeFileSync(path.join(repo, 'app.ts'), 'export const step = 2\n')

  const cacheHome = path.join(dir, 'orca-cache-sharded')
  const profileDir = path.join(cacheHome, 'orca', 'profiles', 'local-default')
  fs.mkdirSync(profileDir, { recursive: true })
  const dbPath = path.join(profileDir, 'profile-state.db')
  const sqlQuote = (s: string) => `'${s.replace(/'/g, "''")}'`

  const wsKey = 'repo-sharded-1111::' + repo
  const folderId = 'folder:99999999-1111-4222-8333-444444444449'
  const identityToken = 'wt2:local:77777777-1111-4222-8333-444444444447'
  const identityWs = {
    workspaceId: 'identity:' + identityToken,
    path: repo,
    displayName: 'sharded-focus-repo',
    project: 'sharded-focus-repo',
    branch: 'main',
    kind: 'worktree' as const,
    hostId: 'local'
  }

  const chatAUuid = '1a0b5098-1111-4222-8333-000000000001'
  const chatBUuid = '4a8dd25d-1111-4222-8333-000000000002'
  const chatStaleUuid = 'ea5b03b5-1111-4222-8333-000000000003'
  const folderChatUuid = '1de096ad-1111-4222-8333-000000000004'
  const termTabUuid = '2bbf63b9-1111-4222-8333-000000000005'
  const leafZshUuid = '00863e1d-1111-4222-8333-000000000006'
  const leafDevinUuid = '00863e1d-1111-4222-8333-000000000007'
  const ptyZsh = `${wsKey}@@11111111`
  const ptyDevin = `${wsKey}@@33727b91`

  type ShardedDbSeed = {
    partsRevision?: number
    legacyRevision?: number
    docsRevision?: number
    legacyDoc?: Record<string, unknown>
    parts?: Array<{ domain?: string; partKey: string[]; payload: unknown; rawSqlPayload?: string }>
    walMode?: boolean
    omitPartsTables?: boolean
  }

  const writeShardedDb = (seed: ShardedDbSeed) => {
    for (const suffix of ['', '-shm', '-wal']) {
      fs.rmSync(dbPath + suffix, { force: true })
    }
    const statements: string[] = []
    if (seed.walMode) statements.push('PRAGMA journal_mode=WAL;')
    statements.push(
      'CREATE TABLE profile_state_documents(domain TEXT PRIMARY KEY NOT NULL, payload TEXT NOT NULL, domain_version INTEGER NOT NULL DEFAULT 1, revision INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL DEFAULT 1, content_hash TEXT NOT NULL DEFAULT "");'
    )
    if (seed.legacyDoc) {
      const rev = seed.docsRevision ?? 29346
      statements.push(
        `INSERT INTO profile_state_documents(domain, payload, domain_version, revision, updated_at, content_hash) VALUES('workspaceSession', ${sqlQuote(JSON.stringify(seed.legacyDoc))}, 1, ${rev}, ${rev * 1000}, 'h-legacy');`
      )
    }
    if (!seed.omitPartsTables) {
      statements.push(
        'CREATE TABLE profile_state_document_parts_meta(domain TEXT PRIMARY KEY NOT NULL, domain_version INTEGER NOT NULL, revision INTEGER NOT NULL, updated_at INTEGER NOT NULL, content_hash TEXT NOT NULL, legacy_revision INTEGER);',
        'CREATE TABLE profile_state_document_parts(domain TEXT NOT NULL, part_key TEXT NOT NULL, ordinal INTEGER NOT NULL, payload TEXT NOT NULL, content_hash TEXT NOT NULL, PRIMARY KEY (domain, part_key));'
      )
      if (seed.partsRevision !== undefined) {
        const legRev = seed.legacyRevision ?? seed.docsRevision ?? 29346
        statements.push(
          `INSERT INTO profile_state_document_parts_meta(domain, domain_version, revision, updated_at, content_hash, legacy_revision) VALUES('workspaceSession', 1, ${seed.partsRevision}, ${seed.partsRevision * 1000}, 'h-parts', ${legRev});`
        )
      }
      let ord = 0
      for (const p of seed.parts ?? []) {
        const domain = p.domain ?? 'workspaceSession'
        const payloadExpr = p.rawSqlPayload ?? sqlQuote(JSON.stringify(p.payload))
        statements.push(
          `INSERT INTO profile_state_document_parts(domain, part_key, ordinal, payload, content_hash) VALUES(${sqlQuote(domain)}, ${sqlQuote(JSON.stringify(p.partKey))}, ${ord++}, ${payloadExpr}, 'h-${ord}');`
        )
      }
    }
    execFileSync('sqlite3', [dbPath, statements.join(' ')], { stdio: 'ignore' })
    if (seed.walMode) {
      fs.rmSync(dbPath + '-shm', { force: true })
      fs.rmSync(dbPath + '-wal', { force: true })
    }
  }

  const catalog = discoverCatalog(true)
  const makeCfg = (reviewers: CrReviewLaunchResult['expected']) => {
    const c = createDefaultConfig()
    c.reviewers = [...reviewers]
    c.reviewPolicy.autoFixAndReReview = true
    c.reviewPolicy.allowDirectFixAndReReview = true
    c.reviewPolicy.fixWithReviewer = false
    return c
  }
  const output = (result: unknown) => ({ stdout: JSON.stringify({ ok: true, result }), stderr: '' })

  const prevCacheHome = process.env.CR_MODEL_SWITCHER_CACHE_HOME
  const prevSkip = process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY
  try {
    process.env.CR_MODEL_SWITCHER_CACHE_HOME = cacheHome
    delete process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY

    // 1. Live Orca 1.4.301 reproduction: frozen profile_state_documents (rev 29346 -> chatStaleUuid)
    //    superseded by live profile_state_document_parts (rev 29778 -> chatBUuid), with null activeTabIdByWorktree,
    //    closed WAL mode (zero -shm/-wal created), AND >9 MiB unrelated scrollback part ignored.
    writeShardedDb({
      walMode: true,
      docsRevision: 29346,
      partsRevision: 29778,
      legacyRevision: 29346,
      legacyDoc: {
        activeWorktreeId: wsKey,
        activeGroupIdByWorktree: { [wsKey]: 'group-main' },
        activeTabIdByWorktree: { [wsKey]: 'structured-agent-session-' + chatStaleUuid },
        tabGroups: {
          [wsKey]: [{ id: 'group-main', worktreeId: wsKey, activeTabId: 'structured-agent-session-' + chatStaleUuid }]
        }
      },
      parts: [
        { partKey: ['activeGroupIdByWorktree', wsKey], payload: 'group-main' },
        { partKey: ['activeTabIdByWorktree', wsKey], payload: null },
        { partKey: ['activeTabTypeByWorktree', wsKey], payload: 'agent-session' },
        {
          partKey: ['tabGroups', wsKey],
          payload: [{ id: 'group-main', worktreeId: wsKey, activeTabId: 'structured-agent-session-' + chatBUuid }]
        },
        {
          partKey: ['unifiedTabs', wsKey],
          payload: [
            { id: 'structured-agent-session-' + chatAUuid, entityId: chatAUuid, contentType: 'agent-session' },
            { id: 'structured-agent-session-' + chatBUuid, entityId: chatBUuid, contentType: 'agent-session' },
            { id: 'structured-agent-session-' + chatStaleUuid, entityId: chatStaleUuid, contentType: 'agent-session' }
          ]
        },
        {
          partKey: ['localOnlyScrollbackByTabId', 'huge-tab'],
          payload: '',
          rawSqlPayload: `json_quote(replace(hex(zeroblob(9000000)), '00', 'S'))`
        },
        {
          domain: 'worktreeIdentityAliases',
          partKey: ['local|' + wsKey],
          payload: [identityToken]
        }
      ]
    })

    const walHeader = fs.readFileSync(dbPath).subarray(0, 24)
    assert.equal(walHeader[18], 2)
    assert.equal(walHeader[19], 2)
    assert.equal(fs.existsSync(dbPath + '-shm'), false)
    assert.equal(fs.existsSync(dbPath + '-wal'), false)

    // Alias-only lookup (even with empty workspacePath!) resolves identity:wt2:local:... -> chatBUuid
    const aliasOnlyTab = detectActiveWorkspaceTabForWorkspace([identityWs.workspaceId], '', cacheHome, 1500)
    assert.equal(aliasOnlyTab.matchedWorkspace, true)
    assert.equal(aliasOnlyTab.matchedWorkspace && aliasOnlyTab.kind, 'chat')
    assert.equal(aliasOnlyTab.matchedWorkspace && aliasOnlyTab.kind === 'chat' ? aliasOnlyTab.sessionId : undefined, chatBUuid)
    assert.equal(fs.existsSync(dbPath + '-shm'), false, 'closed WAL sharded read must not create -shm sidecar')
    assert.equal(fs.existsSync(dbPath + '-wal'), false, 'closed WAL sharded read must not create -wal sidecar')

    const runThreeChats = async (reviewers: CrReviewLaunchResult['expected']) => {
      const calls: string[][] = []
      const run = await new Promise<CrReviewLaunchResult>(resolve => runMultiAgentReview({
        workspace: identityWs,
        config: makeCfg(reviewers),
        catalog,
        clientRequestId: randomUUID(),
        resetRound: true,
        onSettled: resolve,
        execute: async (_bin, args) => {
          calls.push(args)
          const cmd = args.slice(0, 2).join(' ')
          if (cmd === 'terminal list') return output({ terminals: [], visualLayouts: [] })
          if (cmd === 'agent list') {
            return output({
              agents: [
                { kind: 'chat', agent: 'antigravity', state: 'done', orcaSessionId: chatAUuid, title: 'Chat A' },
                { kind: 'chat', agent: 'claude', state: 'done', orcaSessionId: chatBUuid, title: 'Chat B' },
                { kind: 'chat', agent: 'antigravity', state: 'done', orcaSessionId: chatStaleUuid, title: 'Old Chat' }
              ]
            })
          }
          if (cmd === 'worktree ps') {
            return output({
              worktrees: [{
                worktreeId: wsKey,
                hostId: 'local',
                path: repo,
                agents: [
                  { orcaSessionId: chatAUuid, parentPaneKey: null, structuredHostOwned: true, conversationName: 'Chat A', activity: { listed: true } },
                  { orcaSessionId: chatBUuid, parentPaneKey: null, structuredHostOwned: true, conversationName: 'Chat B', activity: { listed: true } },
                  { orcaSessionId: chatStaleUuid, parentPaneKey: null, structuredHostOwned: true, conversationName: 'Old Chat', activity: { listed: true } }
                ]
              }]
            })
          }
          if (cmd === 'agent send') {
            const targetIdx = args.indexOf('--id')
            const target = (targetIdx >= 0 ? args[targetIdx + 1] : '').replace(/^orca_session_id:/, '')
            return output({ status: 'accepted', receipt: { requestId: 'req-' + target.slice(0, 8), orcaSessionId: target, delivery: 'handed_to_agent' } })
          }
          if (cmd === 'agent launch') return { stdout: reply(), stderr: '' }
          throw Error('Unexpected command: ' + cmd)
        }
      }))
      return { run, calls }
    }

    // Both multi-reviewer AND single-reviewer (with non-Antigravity focused chat `claude`) reuse exact focused chatBUuid
    const multiSharded = await runThreeChats(['codex', 'devin'])
    assert.equal(multiSharded.run.coordinator?.strategy, 'focused-chat')
    assert.equal(multiSharded.run.coordinator?.handle, 'orca_session_id:' + chatBUuid)
    assert.equal(multiSharded.run.coordinator?.agent, 'claude')
    assert.equal(multiSharded.run.fixPlan?.executor, 'origin')

    const singleSharded = await runThreeChats(['devin'])
    assert.equal(singleSharded.run.coordinator?.strategy, 'focused-chat')
    assert.equal(singleSharded.run.coordinator?.handle, 'orca_session_id:' + chatBUuid)
    assert.equal(singleSharded.run.coordinator?.agent, 'claude')
    assert.equal(singleSharded.calls.some(a => a[0] === 'agent' && a[1] === 'launch'), false)

    // 2. Mixed terminal + native Chat workspace:
    //    (a) Focused native Chat beats background idle Devin terminal EVEN WHEN terminal-only visualLayouts
    //        falsely reports `active: true` AND `activeTabIdByWorktree` still holds the stale terminal tab UUID!
    writeShardedDb({
      docsRevision: 29346,
      partsRevision: 29800,
      parts: [
        { partKey: ['activeGroupIdByWorktree', wsKey], payload: 'group-main' },
        { partKey: ['activeTabIdByWorktree', wsKey], payload: termTabUuid },
        { partKey: ['activeTabTypeByWorktree', wsKey], payload: 'agent-session' },
        {
          partKey: ['tabGroups', wsKey],
          payload: [{ id: 'group-main', worktreeId: wsKey, activeTabId: 'structured-agent-session-' + chatBUuid }]
        },
        {
          partKey: ['unifiedTabs', wsKey],
          payload: [
            { id: termTabUuid, entityId: termTabUuid, contentType: 'terminal' },
            { id: 'structured-agent-session-' + chatBUuid, entityId: chatBUuid, contentType: 'agent-session' }
          ]
        },
        {
          partKey: ['tabsByWorktree', wsKey],
          payload: [{ id: termTabUuid, ptyId: ptyDevin, worktreeId: wsKey }]
        },
        {
          partKey: ['terminalLayoutsByTabId', termTabUuid],
          payload: { activeLeafId: leafDevinUuid, ptyIdsByLeafId: { [leafZshUuid]: ptyZsh, [leafDevinUuid]: ptyDevin } }
        }
      ]
    })

    const runMixedWorkspace = async () => {
      const calls: string[][] = []
      const run = await new Promise<CrReviewLaunchResult>(resolve => runMultiAgentReview({
        workspace: identityWs,
        config: makeCfg(['codex', 'devin']),
        catalog,
        clientRequestId: randomUUID(),
        resetRound: true,
        onSettled: resolve,
        execute: async (_bin, args) => {
          calls.push(args)
          const cmd = args.slice(0, 2).join(' ')
          if (cmd === 'terminal list') {
            return output({
              terminals: [
                { handle: 'term_zsh_leaf', ptyId: ptyZsh, worktreeId: wsKey, tabId: termTabUuid, leafId: leafZshUuid, title: 'zsh', connected: true, writable: true, orphaned: false },
                { handle: 'term_devin_leaf', ptyId: ptyDevin, worktreeId: wsKey, tabId: termTabUuid, leafId: leafDevinUuid, title: 'Devin ready', connected: true, writable: true, orphaned: false }
              ],
              visualLayouts: [{
                worktreeId: wsKey,
                worktreePath: repo,
                root: {
                  type: 'group',
                  activeTabId: termTabUuid,
                  tabs: [{
                    tabId: termTabUuid,
                    activeLeafId: leafDevinUuid,
                    panes: { type: 'terminal', handle: 'term_devin_leaf', tabId: termTabUuid, leafId: leafDevinUuid, active: true }
                  }]
                }
              }]
            })
          }
          if (cmd === 'agent list') {
            return output({
              agents: [
                // Orca 1.4.301 terminal agent format: no terminalHandle/handle, paneKey is `<tabId>:<leafId>`
                { kind: 'terminal', agent: 'devin', state: 'done', worktreeId: wsKey, paneKey: `${termTabUuid}:${leafDevinUuid}`, title: 'Devin CLI session' },
                { kind: 'chat', agent: 'antigravity', state: 'working', worktreeId: wsKey, orcaSessionId: chatBUuid, title: 'Main Chat' }
              ]
            })
          }
          if (cmd === 'worktree ps') {
            return output({
              worktrees: [{
                worktreeId: wsKey,
                hostId: 'local',
                path: repo,
                agents: [
                  { orcaSessionId: chatBUuid, parentPaneKey: null, structuredHostOwned: true, conversationName: 'Main Chat', activity: { listed: true } }
                ]
              }]
            })
          }
          if (cmd === 'agent send') {
            return output({ status: 'accepted', receipt: { requestId: 'req-chat-mixed', orcaSessionId: chatBUuid, delivery: 'queued' } })
          }
          if (cmd === 'terminal send') {
            return output({ send: { accepted: true, terminal: 'term_devin_leaf', requestId: 'req-term-mixed', delivery: 'sent' } })
          }
          if (cmd === 'agent launch') return { stdout: reply(), stderr: '' }
          throw Error('Unexpected command: ' + cmd)
        }
      }))
      return { run, calls }
    }

    const chatBeatsBgTerm = await runMixedWorkspace()
    assert.equal(chatBeatsBgTerm.run.coordinator?.strategy, 'focused-chat')
    assert.equal(chatBeatsBgTerm.run.coordinator?.handle, 'orca_session_id:' + chatBUuid)
    assert.equal(chatBeatsBgTerm.calls.some(a => a[0] === 'terminal' && a[1] === 'send'), false, 'background terminal must NOT override focused native chat')

    //    (b) Focused agent terminal (resolved via terminalLayoutsByTabId.activeLeafId -> ptyIdsByLeafId
    //        and Orca 1.4.301 `<tabId>:<leafId>` paneKey) beats background native chat!
    writeShardedDb({
      docsRevision: 29346,
      partsRevision: 29805,
      parts: [
        { partKey: ['activeGroupIdByWorktree', wsKey], payload: 'group-main' },
        { partKey: ['activeTabTypeByWorktree', wsKey], payload: 'terminal' },
        {
          partKey: ['tabGroups', wsKey],
          payload: [{ id: 'group-main', worktreeId: wsKey, activeTabId: termTabUuid }]
        },
        {
          partKey: ['unifiedTabs', wsKey],
          payload: [
            { id: termTabUuid, entityId: termTabUuid, contentType: 'terminal' },
            { id: 'structured-agent-session-' + chatBUuid, entityId: chatBUuid, contentType: 'agent-session' }
          ]
        },
        {
          partKey: ['terminalLayoutsByTabId', termTabUuid],
          payload: { activeLeafId: leafDevinUuid, ptyIdsByLeafId: { [leafZshUuid]: ptyZsh, [leafDevinUuid]: ptyDevin } }
        }
      ]
    })
    const termTabInfo = detectActiveWorkspaceTabForWorkspace([identityWs.workspaceId], repo, cacheHome)
    assert.equal(termTabInfo.matchedWorkspace && termTabInfo.kind, 'terminal')
    assert.equal(termTabInfo.matchedWorkspace && termTabInfo.kind === 'terminal' ? termTabInfo.leafId : undefined, leafDevinUuid)
    assert.equal(termTabInfo.matchedWorkspace && termTabInfo.kind === 'terminal' ? termTabInfo.ptyId : undefined, ptyDevin)

    const termBeatsBgChat = await runMixedWorkspace()
    assert.equal(termBeatsBgChat.run.coordinator?.strategy, 'focused-terminal')
    assert.equal(termBeatsBgChat.run.coordinator?.handle, 'term_devin_leaf')
    assert.equal(termBeatsBgChat.run.coordinator?.agent, 'devin')
    assert.equal(termBeatsBgChat.calls.some(a => a[0] === 'agent' && a[1] === 'send'), false, 'background chat must NOT override focused agent terminal')

    //    (c) Focused empty-shell leaf in split terminal tab fails closed (never hijacks sibling Devin leaf or background chat)
    writeShardedDb({
      docsRevision: 29346,
      partsRevision: 29806,
      parts: [
        { partKey: ['activeGroupIdByWorktree', wsKey], payload: 'group-main' },
        { partKey: ['activeTabTypeByWorktree', wsKey], payload: 'terminal' },
        { partKey: ['tabGroups', wsKey], payload: [{ id: 'group-main', worktreeId: wsKey, activeTabId: termTabUuid }] },
        { partKey: ['terminalLayoutsByTabId', termTabUuid], payload: { activeLeafId: leafZshUuid, ptyIdsByLeafId: { [leafZshUuid]: ptyZsh, [leafDevinUuid]: ptyDevin } } }
      ]
    })
    const emptyShellFocused = await runMixedWorkspace()
    assert.equal(emptyShellFocused.run.coordinator?.strategy, 'launched-session')
    assert.equal(emptyShellFocused.calls.some(a => a[0] === 'agent' && a[1] === 'send'), false)
    assert.equal(emptyShellFocused.calls.some(a => a[0] === 'terminal' && a[1] === 'send'), false)

    //    (d) Focused non-agent file editor tab fails closed (never hijacks background chat or terminal)
    writeShardedDb({
      docsRevision: 29346,
      partsRevision: 29807,
      parts: [
        { partKey: ['activeGroupIdByWorktree', wsKey], payload: 'group-main' },
        { partKey: ['tabGroups', wsKey], payload: [{ id: 'group-main', worktreeId: wsKey, activeTabId: 'file-tab-1' }] },
        {
          partKey: ['unifiedTabs', wsKey],
          payload: [
            { id: 'file-tab-1', entityId: 'app.ts', contentType: 'file' },
            { id: 'structured-agent-session-' + chatBUuid, entityId: chatBUuid, contentType: 'agent-session' }
          ]
        }
      ]
    })
    const fileTabFocused = await runMixedWorkspace()
    assert.equal(fileTabFocused.run.coordinator?.strategy, 'launched-session')
    assert.equal(fileTabFocused.calls.some(a => a[0] === 'agent' && a[1] === 'send'), false)
    assert.equal(fileTabFocused.calls.some(a => a[0] === 'terminal' && a[1] === 'send'), false)

    // 3. Multi-group split panes + folder workspace (`folder:<uuid>`) + null activeTabIdByWorktree
    writeShardedDb({
      partsRevision: 29810,
      parts: [
        { partKey: ['activeGroupIdByWorktree', wsKey], payload: 'group-left' },
        {
          partKey: ['tabGroups', wsKey],
          payload: [
            { id: 'group-left', worktreeId: wsKey, activeTabId: 'structured-agent-session-' + chatAUuid },
            { id: 'group-right', worktreeId: wsKey, activeTabId: 'structured-agent-session-' + chatBUuid }
          ]
        },
        { partKey: ['activeTabIdByWorktree', folderId], payload: null },
        { partKey: ['tabGroups', folderId], payload: [{ id: 'folder-g1', worktreeId: folderId, activeTabId: 'structured-agent-session-' + folderChatUuid }] }
      ]
    })
    assert.equal(detectActiveChatSessionIdForWorkspace([wsKey], repo, cacheHome), chatAUuid)
    assert.equal(detectActiveChatSessionIdForWorkspace([folderId], '', cacheHome), folderChatUuid)

    // Ambiguous multi-group split without activeGroupIdByWorktree fails closed
    writeShardedDb({
      partsRevision: 29811,
      parts: [
        {
          partKey: ['tabGroups', wsKey],
          payload: [
            { id: 'group-left', worktreeId: wsKey, activeTabId: 'structured-agent-session-' + chatAUuid },
            { id: 'group-right', worktreeId: wsKey, activeTabId: 'structured-agent-session-' + chatBUuid }
          ]
        }
      ]
    })
    const ambigTab = detectActiveWorkspaceTabForWorkspace([wsKey], repo, cacheHome)
    assert.equal(ambigTab.matchedWorkspace && ambigTab.kind, 'ambiguous')
    const ambigRun = await runThreeChats(['codex', 'devin'])
    assert.equal(ambigRun.run.coordinator?.strategy, 'launched-session')
    assert.equal(ambigRun.calls.some(a => a[0] === 'agent' && a[1] === 'send'), false)

    // 4. Legacy Orca DB without profile_state_document_parts tables cleanly falls back to profile_state_documents
    writeShardedDb({
      omitPartsTables: true,
      docsRevision: 100,
      legacyDoc: {
        activeGroupIdByWorktree: { [wsKey]: 'g1' },
        tabGroups: { [wsKey]: [{ id: 'g1', worktreeId: wsKey, activeTabId: termTabUuid }] },
        tabsByWorktree: { [wsKey]: [{ id: termTabUuid, ptyId: ptyDevin, worktreeId: wsKey }] }
      }
    })
    const legacyTerm = detectActiveWorkspaceTabForWorkspace([identityWs.workspaceId], repo, cacheHome)
    assert.equal(legacyTerm.matchedWorkspace && legacyTerm.kind, 'terminal')
    assert.equal(legacyTerm.matchedWorkspace && legacyTerm.kind === 'terminal' ? legacyTerm.ptyId : undefined, ptyDevin)
  } finally {
    if (prevCacheHome === undefined) delete process.env.CR_MODEL_SWITCHER_CACHE_HOME
    else process.env.CR_MODEL_SWITCHER_CACHE_HOME = prevCacheHome
    if (prevSkip === undefined) delete process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY
    else process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY = prevSkip
  }
}))

test('Architecture review mode: writable/read-only fixPlan, clean & dirty scope handling, architecture rubric & proposal-brief.md, line:0 findings, and summary/HISTORY labeling', async () => isolated(async (dir) => {
  const catalog = discoverCatalog(true)

  // 1. resolveFixPlan honors autoFix & fixWithReviewer in Architecture mode (and pauses read-only when autoFix=false)
  const storedPolicy = {
    maxRounds: 5,
    allowPassAtMaxRoundsWithoutMediumOrHigh: true,
    autoFixAndReReview: false,
    fixWithReviewer: true,
    allowDirectFixAndReReview: false,
    autoCloseCompletedSessions: true,
    reviewScope: 'auto' as const
  }
  const archReadOnlyPlan = resolveFixPlan({
    policy: storedPolicy,
    isGitWorkspace: true,
    dispatchMode: 'orchestrated',
    coordinatorStrategy: 'focused-chat',
    coordinatorAgent: 'claude',
    reviewers: ['codex', 'antigravity'],
    reviewMode: 'architecture'
  })
  assert.deepEqual(archReadOnlyPlan, {
    executor: 'none',
    reason: 'policy-off',
    autoFixRequested: false,
    fixWithReviewerRequested: true,
    hasIndependentReReview: false
  })
  const archWritablePlan = resolveFixPlan({
    policy: { ...storedPolicy, autoFixAndReReview: true, allowDirectFixAndReReview: true },
    isGitWorkspace: true,
    dispatchMode: 'orchestrated',
    coordinatorStrategy: 'focused-chat',
    coordinatorAgent: 'claude',
    reviewers: ['codex', 'antigravity'],
    reviewMode: 'architecture'
  })
  assert.equal(archWritablePlan.executor, 'reviewer')
  assert.equal(archWritablePlan.reviewerFixMode, 'proposer-sequential')
  assert.equal(archWritablePlan.reason, 'ok')
  assert.equal(storedPolicy.autoFixAndReReview, false)
  assert.equal(storedPolicy.fixWithReviewer, true)
  assert.equal(storedPolicy.maxRounds, 5)

  // 2. Scope resolution across clean Git repo (unborn & committed), dirty Git repo with RFC doc, and non-Git folder
  const runGit = (cwd: string, ...args: string[]) => execFileSync(
    'git',
    ['-C', cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args],
    { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull }, stdio: ['ignore', 'pipe', 'pipe'] }
  ).trim()

  const nonGitDir = path.join(dir, 'plain-arch-dir')
  fs.mkdirSync(nonGitDir, { recursive: true })
  fs.writeFileSync(path.join(nonGitDir, 'design.md'), '# Design\n')
  const nonGitArchAuto = await resolveGitScopeAsync(nonGitDir, 'auto', 'ws-plain', 'architecture')
  assert.equal(nonGitArchAuto.preview.effectiveMode, 'non-git')
  assert.equal(nonGitArchAuto.preview.reviewMode, 'architecture')
  assert.ok(nonGitArchAuto.promptText.includes('proposal-brief.md'))
  const nonGitArchFull = await resolveGitScopeAsync(nonGitDir, 'full-repo', 'ws-plain', 'architecture')
  assert.equal(nonGitArchFull.preview.effectiveMode, 'full-repo')
  assert.equal(nonGitArchFull.preview.reviewMode, 'architecture')

  const repo = path.join(dir, 'arch-git-repo')
  fs.mkdirSync(repo, { recursive: true })
  runGit(repo, 'init', '-b', 'main')

  // Unborn repo (0 commits, clean) must NOT fail or return 'empty' in architecture mode
  for (const sc of ['auto', 'uncommitted', 'branch', 'last-commit'] as const) {
    const unbornArch = await resolveGitScopeAsync(repo, sc, 'ws-arch', 'architecture')
    assert.equal(unbornArch.preview.effectiveMode, 'architecture-baseline', `unborn repo ${sc} in architecture mode should fall back to architecture-baseline`)
    assert.equal(unbornArch.preview.reviewMode, 'architecture')
    assert.ok(unbornArch.preview.scopeToken)
  }

  // Clean committed main repo must NOT block or fall back to empty
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true })
  fs.writeFileSync(path.join(repo, 'src', 'core.ts'), 'export const core = 1\n')
  runGit(repo, 'add', '.')
  runGit(repo, 'commit', '-m', 'initial architecture')

  const cleanAutoArch = await resolveGitScopeAsync(repo, 'auto', 'ws-arch', 'architecture')
  const cleanAutoCode = await resolveGitScopeAsync(repo, 'auto', 'ws-arch', 'code')
  assert.equal(cleanAutoArch.preview.effectiveMode, 'architecture-baseline')
  assert.equal(cleanAutoArch.preview.reviewMode, 'architecture')
  assert.notEqual(cleanAutoArch.preview.scopeToken, cleanAutoCode.preview.scopeToken, 'scopeToken must distinguish code vs architecture mode')
  assert.equal((await resolveGitScopeAsync(repo, 'uncommitted', 'ws-arch', 'architecture')).preview.effectiveMode, 'architecture-baseline')
  assert.equal((await resolveGitScopeAsync(repo, 'branch', 'ws-arch', 'architecture')).preview.effectiveMode, 'architecture-baseline')
  assert.equal((await resolveGitScopeAsync(repo, 'full-repo', 'ws-arch', 'architecture')).preview.effectiveMode, 'full-repo')

  // Worker cr.getScopePreview aligns with architecture mode on clean repo
  const host = mockHost()
  host.respond('workspace.readContext', () => ({ workspaceId: 'ws-arch', displayName: 'arch-git-repo', branch: 'main', terminals: [] }))
  host.respond('workspace.list', () => ({
    workspaces: [{ id: 'ws-arch', name: 'arch-git-repo', path: repo, kind: 'worktree', hostId: 'local', project: 'arch-git-repo', branch: 'main' }],
    truncated: false
  }))
  const worker = await mountWorker(main, { host })
  const archPreviewClean = await worker.request('cr.getScopePreview', { scope: 'auto', mode: 'architecture' })
  assert.equal(archPreviewClean.reviewMode, 'architecture')
  assert.equal(archPreviewClean.effectiveMode, 'architecture-baseline')
  assert.ok(archPreviewClean.fixPlanPreview)

  // Dirty repo with RFC doc: includes uncommitted RFC as primary proposal artifact
  fs.mkdirSync(path.join(repo, 'docs'), { recursive: true })
  fs.writeFileSync(path.join(repo, 'docs', 'rfc-sync.md'), '# RFC: Distributed Sync\n\nProposed lock-free replication.\n')
  const dirtyAutoArch = await resolveGitScopeAsync(repo, 'auto', 'ws-arch', 'architecture')
  assert.equal(dirtyAutoArch.preview.effectiveMode, 'uncommitted')
  assert.equal(dirtyAutoArch.preview.uncommittedCount, 1)
  assert.ok(dirtyAutoArch.promptText.includes('docs/rfc-sync.md'))
  assert.ok(dirtyAutoArch.promptText.includes('proposal-brief.md'))
  const archPreviewDirty = await worker.request('cr.getScopePreview', { scope: 'auto', mode: 'architecture' })
  assert.equal(archPreviewDirty.effectiveMode, 'uncommitted')
  assert.equal(archPreviewDirty.uncommittedCount, 1)
  assert.ok(archPreviewDirty.fixPlanPreview)
  main.deactivate()

  // Clean up dirty file to verify launching an architecture run on a CLEAN repo works end-to-end
  fs.rmSync(path.join(repo, 'docs', 'rfc-sync.md'))
  const cfg = createDefaultConfig()
  cfg.reviewMode = 'architecture'
  cfg.reviewers = ['codex', 'antigravity']
  cfg.reviewPolicy = { ...storedPolicy }
  const wsInfo = {
    workspaceId: 'ws-arch',
    path: repo,
    displayName: 'arch-git-repo',
    project: 'arch-git-repo',
    branch: 'main',
    kind: 'worktree' as const,
    hostId: 'local'
  }
  const executedCommands: string[][] = []
  const launchedRun = runMultiAgentReview({
    config: cfg,
    workspace: wsInfo,
    catalog,
    clientRequestId: 'req-arch-clean-1',
    uiLocale: 'en',
    focus: 'Evaluate migrating state store to CRDT replication',
    dispatchMode: 'orchestrated',
    execute: async (_bin, args) => {
      executedCommands.push(args)
      if (args[0] === 'terminal' && args[1] === 'list') {
        return { stdout: JSON.stringify({ ok: true, result: { terminals: [], visualLayouts: [] } }), stderr: '' }
      }
      if (args[0] === 'agent' && args[1] === 'list') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: { agents: [{ kind: 'chat', agent: 'claude', orcaSessionId: 'sess-arch-1', title: 'Architecture brainstorm' }] }
          }),
          stderr: ''
        }
      }
      if (args[0] === 'worktree' && args[1] === 'ps') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: {
              worktrees: [{
                worktreeId: 'ws-arch',
                hostId: 'local',
                path: repo,
                agents: [{ orcaSessionId: 'sess-arch-1', activity: { listed: true, title: 'Architecture brainstorm' } }]
              }]
            }
          }),
          stderr: ''
        }
      }
      if (args[0] === 'agent' && args[1] === 'send') {
        return {
          stdout: JSON.stringify({ ok: true, result: { status: 'accepted', receipt: { orcaSessionId: 'orca_session_id:sess-arch-1', requestId: 'req-send-1', delivery: 'delivered' } } }),
          stderr: ''
        }
      }
      return { stdout: JSON.stringify({ ok: true, result: {} }), stderr: '' }
    }
  })

  // Wait for async dispatch to settle
  for (let i = 0; i < 40; i++) {
    await tick()
    const cur = getRunStatus('req-arch-clean-1')
    if (cur?.dispatchSettled) break
  }
  const settledArch = getRunStatus('req-arch-clean-1')!
  assert.equal(settledArch.reviewMode, 'architecture')
  assert.equal(settledArch.round, 1)
  assert.equal(settledArch.maxRounds, 5, 'multi-reviewer architecture run respects configured reviewPolicy.maxRounds')
  assert.equal(settledArch.autoFixAndReReview, false)
  assert.equal(settledArch.fixWithReviewer, true)
  assert.equal(settledArch.allowDirectFixAndReReview, false)
  assert.equal(settledArch.fixPlan?.executor, 'none')
  assert.equal(settledArch.fixPlan?.reason, 'policy-off')
  assert.equal(resolveEffectiveFixPlan(settledArch).reason, 'policy-off')
  assert.equal(resolveNextRound(settledArch, wsInfo, Date.now(), false, { reviewMode: 'architecture', maxRounds: 5 }), 1)
  assert.equal(fs.existsSync(path.join(settledArch.reportDir, '.fix-tree-start.txt')), false, 'read-only architecture run must never capture git fix baseline tree')

  // 3. Verify generated reviewer spec & coordinator spec content
  const reviewerSpec = buildReviewSpecMarkdown(
    'codex',
    settledArch,
    cleanAutoArch.promptText,
    path.join(settledArch.reportDir, 'codex-review.md'),
    'en'
  )
  assert.ok(reviewerSpec.includes('## Architecture & Technical Design Severity Rubric'))
  assert.equal(reviewerSpec.includes('Objective Severity Rubric (Anti-Ping-Pong Policy)'), false, 'code-only rubric must be replaced')
  assert.equal(reviewerSpec.includes('Assigned architecture lens'), false, 'per-slot lens division must be removed')
  assert.ok(reviewerSpec.includes('proposal-brief.md'), 'sub-reviewer spec must instruct reading proposal-brief.md')
  assert.ok(reviewerSpec.includes('Blocking Design Flaws & Risks'))
  assert.ok(reviewerSpec.includes('Hidden Assumptions & Failure Modes'))
  assert.ok(reviewerSpec.includes('Trade-offs, Simpler Alternatives & Overturn Conditions'))
  assert.ok(reviewerSpec.includes('Open Questions for Decision'))
  assert.ok(reviewerSpec.includes('STRICTLY READ-ONLY'))
  assert.ok(reviewerSpec.includes('"line": 0'))

  const coordSpec = buildCoordinatorSpecMarkdown(
    settledArch,
    cfg,
    catalog,
    'en',
    { reusedExisting: true, agent: 'claude', fixPlan: archReadOnlyPlan }
  )
  assert.ok(coordSpec.includes('Step 0 — Distill Conversation Proposal Into `proposal-brief.md`'))
  assert.ok(coordSpec.includes('proposal-brief.md'))
  assert.ok(coordSpec.includes('Step 2.2 — Sub-phase 1.2 Intra-Round Peer Cross-Review'))
  assert.ok(coordSpec.includes('Final Architecture Optimization Recommendation'))
  assert.ok(coordSpec.includes('Hard Read-Only Mode'))
  assert.equal(coordSpec.includes('"phase": "fixing"'), false, 'read-only architecture coordinator must never enter fixing phase')

  // 4. line: 0 findings parsing, deduplication, and summary / HISTORY.md Architecture labeling
  const r1Md = [
    '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":1,"low":0,"info":0} -->',
    '## Blocking Design Flaws & Risks',
    '```reviewdock-findings',
    JSON.stringify([
      { severity: 'high', file: 'docs/rfc-sync.md', line: 0, title: 'Split-brain consistency under network partition', detail: 'Dual-writer replication lacks quorum fencing' },
      { severity: 'medium', file: 'src/runner/', line: 0, title: 'Missing idempotency contract for retry queue', detail: 'Duplicate delivery replays side effects' }
    ]),
    '```'
  ].join('\n')
  const r2Md = [
    '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":1,"info":0} -->',
    '## Blocking Design Flaws & Risks',
    '```reviewdock-findings',
    JSON.stringify([
      { severity: 'high', file: 'docs/rfc-sync.md', line: 0, title: 'Split-brain consistency under network partition', detail: 'No epoch token to fence stale leader' },
      { severity: 'low', title: 'Clarify rollout metrics dashboard', detail: 'Add latency SLO target' }
    ]),
    '```'
  ].join('\n')

  const f1 = extractStructuredFindings(r1Md, 'codex', repo)
  const f2 = extractStructuredFindings(r2Md, 'antigravity', repo)
  assert.equal(f1[0].file, 'docs/rfc-sync.md')
  assert.equal(f1[0].line, 0, 'M-05: explicit line: 0 must be preserved as document-level marker')
  assert.equal(f1[1].file, 'src/runner', 'trailing slash normalized on module path')
  assert.equal(f1[1].isDirectory, true, 'M-06: trailing-slash module path is flagged as directory')
  const deduped = deduplicateFindings([...f1, ...f2])
  assert.equal(deduped.length, 3)
  assert.equal(deduped[0].sources.length, 2, 'identical line:0 findings across 2 reviewers must deduplicate into 2x consensus')
  assert.equal(deduped[0].line, 0, 'deduped document-level finding retains line: 0')

  fs.writeFileSync(path.join(settledArch.reportDir, 'codex-review.md'), r1Md)
  fs.writeFileSync(path.join(settledArch.reportDir, 'antigravity-review.md'), r2Md)
  const reconciled = reconcileRunStatus('req-arch-clean-1')!
  assert.equal(reconciled.reportsComplete, true)
  assert.equal(reconciled.architectureCrossReview?.phase, 'awaitingCrossReview')
  assert.equal(reconciled.architectureCrossReview?.intraRound, true)
  assert.equal(needsMoreCycles(reconciled), false, 'read-only architecture run finishes cross-review inside Round 1 and pauses without auto-advancing to Round 2')

  const sumEn = buildRunSummaryMarkdown(reconciled, 'en')
  assert.ok(sumEn.includes('# Architecture Review Summary ·'))
  assert.ok(sumEn.includes('Architecture & design review · independent + peer cross-review (read-only)'))
  assert.ok(sumEn.includes('### 1. Multi-Reviewer Consensus Risks'), 'M-01: fallback summary includes 3-section consensus heading')
  assert.ok(sumEn.includes('### 2. Divergent Trade-offs & Route Disagreements'))
  assert.ok(sumEn.includes('### 3. Open Decisions Needed From You'))
  assert.equal(sumEn.includes('docs/rfc-sync.md:0'), false, 'summary must never render :0')
  assert.ok(sumEn.includes('`docs/rfc-sync.md`'))

  const sumZh = buildRunSummaryMarkdown(reconciled, 'zh')
  assert.ok(sumZh.includes('# 架构方案评审纪要 ·'))
  assert.ok(sumZh.includes('架构方案评审 · 独立评审 + 多轮同行交叉评审（严格只读）'))

  const written = writeRunSummaryArtifacts(reconciled, 'en')
  const histContent = fs.readFileSync(written.historyDocPath, 'utf8')
  assert.ok(histContent.includes('[Architecture]'), 'HISTORY.md must label Architecture runs clearly')
  assert.equal(histContent.includes(':0`'), false, 'HISTORY.md must never render :0')
}))

test('H-01 & M-08: external Architecture run stays strictly read-only with zero git writes, and Code specs quoting Review mode: architecture stay Code', async () => isolated(async dir => {
  const repo = path.join(dir, 'ext-arch-repo')
  fs.mkdirSync(repo, { recursive: true })
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' })
  git('init', '-b', 'main')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'Test User')
  fs.writeFileSync(path.join(repo, 'README.md'), '# Ext Arch Repo\n')
  git('add', '.')
  git('commit', '-m', 'init')
  // Create an untracked file so any accidental `git add -A && git write-tree` would create new Git objects
  fs.writeFileSync(path.join(repo, 'UNTRACKED_PROPOSAL.md'), '# Uncommitted draft ' + randomUUID() + '\n')

  const countGitObjects = (): number => {
    const objDir = path.join(repo, '.git', 'objects')
    let count = 0
    for (const entry of fs.readdirSync(objDir)) {
      if (!/^[0-9a-f]{2}$/.test(entry)) continue
      count += fs.readdirSync(path.join(objDir, entry)).length
    }
    return count
  }

  const w = {
    workspaceId: 'worktree:ext-arch',
    path: repo,
    displayName: 'ext-arch-repo',
    project: 'ext-arch-repo',
    branch: 'main',
    kind: 'worktree' as const,
    hostId: 'local'
  }
  const realRepo = fs.realpathSync(repo)
  const bucketDir = path.join(process.env.CR_MODEL_SWITCHER_REPORTS_DIR!, 'ext-arch-repo')
  const extArchDir = path.join(bucketDir, '20261212T120000Z-extarch')
  fs.mkdirSync(extArchDir, { recursive: true })

  fs.writeFileSync(
    path.join(extArchDir, 'spec-codex.md'),
    [
      '# codex Independent Read-Only Architecture & Design Review (Round 1 / 1)',
      'Review mode: architecture (strictly read-only, single-round)',
      `Project directory: ${realRepo}`,
      'Expected reviewers: codex, antigravity',
      '## Baseline Review Scope',
      'Scope mode: architecture-baseline'
    ].join('\n\n')
  )
  // Even if coordinator-state.json or a rogue fix-summary exists, external Architecture runs must ignore them
  fs.writeFileSync(
    path.join(extArchDir, 'coordinator-state.json'),
    JSON.stringify({
      schemaVersion: 1,
      runId: '20261212T120000Z-extarch',
      round: 2,
      maxRounds: 4,
      projectDir: realRepo,
      previousRunId: '20261212T110000Z-prev',
      phase: 'fixing',
      decision: 'fixed',
      expectedReviewers: ['codex', 'antigravity'],
      updatedAt: Date.now()
    })
  )
  fs.writeFileSync(
    path.join(extArchDir, 'codex-review.md'),
    '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n## Blocking Design Flaws & Risks\n- High risk\n'
  )
  fs.writeFileSync(
    path.join(extArchDir, 'antigravity-review.md'),
    '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\n## Blocking Design Flaws & Risks\n- None\n'
  )

  const objectsBefore = countGitObjects()
  const synth = latestWorkspaceRun(w, { maxRounds: 5, autoFixAndReReview: true, fixWithReviewer: true, allowDirectFixAndReReview: true })
  assert.ok(synth, 'external architecture run must be discovered')
  assert.equal(synth!.reviewMode, 'architecture')
  assert.equal(synth!.round, 2, 'H-01: external multi-reviewer architecture preserves peer cross-review round')
  assert.equal(synth!.maxRounds, 4, 'H-01: external multi-reviewer architecture preserves declared maxRounds')
  assert.equal(synth!.fixPlan?.executor, 'none')
  assert.equal(synth!.fixPlan?.reason, 'architecture-mode')
  assert.equal(synth!.allowDirectFixAndReReview, false)
  assert.equal(synth!.autoFixAndReReview, false)
  assert.equal(synth!.fixWithReviewer, false)
  assert.equal(synth!.fixHandoff, undefined, 'H-01: external architecture run must never project fixHandoff even if coordinator-state has rogue phase=fixing')
  assert.equal(synth!.previousRunId, '20261212T110000Z-prev', 'external multi-reviewer architecture retains cross-review lineage')

  // Repeated reconcile + finalize + poll cycles must NEVER touch git objects or create .fix-tree-cursor.txt
  const rec1 = reconcileExternalRunState(synth!)
  assert.equal(rec1.fixHandoff, undefined)
  const fin = await finalizeRunLifecycle({
    run: rec1,
    uiLocale: 'en',
    execute: async () => ({ stdout: '{}', stderr: '' })
  })
  assert.ok(fin)
  const rec2 = reconcileExternalRunState(fin!)
  const polled = latestWorkspaceRun(w)
  assert.ok(polled)
  assert.equal(rec2.fixHandoff, undefined)
  assert.equal(polled!.fixHandoff, undefined)
  assert.equal(fs.existsSync(path.join(extArchDir, '.fix-tree-cursor.txt')), false, 'H-01: zero .fix-tree-cursor.txt on external architecture run')
  assert.equal(fs.existsSync(path.join(extArchDir, '.fix-tree-start.txt')), false)
  assert.equal(countGitObjects(), objectsBefore, 'H-01: zero new Git objects written to target repo during external architecture run')

  // M-08: Code specs referencing `Review mode: architecture` inside Focus Notes, fenced code blocks, or blockquotes must NEVER be misclassified
  const legacyCodeSpecWithQuotedArch = [
    '# codex Independent Read-Only Code Review (Round 2 / 3)',
    '> Review mode: architecture',
    '```markdown',
    'Review mode: architecture',
    '```',
    `Project directory: ${realRepo}`,
    'Expected reviewers: codex',
    '## Additional Focus Notes',
    'Verify how the parser handles this line:',
    'Review mode: architecture',
    '## Baseline Review Scope',
    'Scope mode: branch'
  ].join('\n')
  const parsedLegacy = parseSpecMetadata(legacyCodeSpecWithQuotedArch)
  assert.equal(parsedLegacy.reviewMode, undefined, 'M-08: legacy Code spec quoting Review mode: architecture must remain undefined (code)')
  assert.equal(parsedLegacy.round, 2)
  assert.equal(parsedLegacy.maxRounds, 3)

  const explicitCodeSpec = [
    '# codex Independent Read-Only Code Review (Round 2 / 3)',
    'Review mode: code',
    `Project directory: ${realRepo}`,
    'Expected reviewers: codex',
    '## Additional Focus Notes',
    'Review mode: architecture'
  ].join('\n')
  const parsedExplicitCode = parseSpecMetadata(explicitCodeSpec)
  assert.equal(parsedExplicitCode.reviewMode, 'code')
  assert.equal(parsedExplicitCode.round, 2)
  assert.equal(parsedExplicitCode.maxRounds, 3)

  const extCodeDir = path.join(bucketDir, '20261212T120500Z-extcode-r2')
  fs.mkdirSync(extCodeDir, { recursive: true })
  fs.writeFileSync(path.join(extCodeDir, 'spec-codex.md'), legacyCodeSpecWithQuotedArch)
  fs.writeFileSync(
    path.join(extCodeDir, 'codex-review.md'),
    '<!-- reviewdock-summary {"round":2,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nPASS\n'
  )
  const latestCode = latestWorkspaceRun(w)
  assert.ok(latestCode)
  assert.equal(latestCode!.reviewMode ?? 'code', 'code', 'M-08: external Code spec quoting Review mode: architecture must stay Code mode')
  assert.equal(latestCode!.round, 2)
  assert.equal(latestCode!.maxRounds, 3, 'M-08: no 2 / 1 contradiction on Code external run')
}))

test('H-02 & M-07: legacy Code scopeToken compatibility, dirty unborn/shallow last-commit Architecture fallback, and sync/async scope parity', async () => isolated(async dir => {
  // 1. Legacy Code scopeToken compatibility (pre-v1.5.0 hash omits reviewMode)
  const repo = path.join(dir, 'legacy-token-repo')
  fs.mkdirSync(repo, { recursive: true })
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' })
  git(repo, 'init', '-b', 'main')
  git(repo, 'config', 'user.email', 'test@example.com')
  git(repo, 'config', 'user.name', 'Test User')
  fs.writeFileSync(path.join(repo, 'app.ts'), 'export const v = 1\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-m', 'init')
  git(repo, 'checkout', '-b', 'feat/demo')
  fs.writeFileSync(path.join(repo, 'app.ts'), 'export const v = 2\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-m', 'feat change')

  const codeSync = resolveGitScope(repo, 'auto', 'ws:legacy', 'code')
  const codeAsync = await resolveGitScopeAsync(repo, 'auto', 'ws:legacy', 'code')
  assert.equal(codeSync.preview.reviewMode, 'code')
  assert.equal(codeSync.preview.scopeToken, codeAsync.preview.scopeToken)
  const { reviewMode: _omitMode, scopeToken: _omitTok, ...legacyPreview } = codeSync.preview
  const expectedLegacyToken = createHash('sha256')
    .update(JSON.stringify(['ws:legacy', fs.realpathSync(repo), legacyPreview, codeSync.promptText, codeSync.statusDigest]))
    .digest('hex')
  assert.equal(codeSync.preview.scopeToken, expectedLegacyToken, 'H-02: Code scopeToken must remain 100% identical to pre-v1.5.0 hash')

  const archSync = resolveGitScope(repo, 'auto', 'ws:legacy', 'architecture')
  const archAsync = await resolveGitScopeAsync(repo, 'auto', 'ws:legacy', 'architecture')
  assert.equal(archSync.preview.reviewMode, 'architecture')
  assert.equal(archSync.preview.effectiveMode, 'branch')
  assert.equal(archSync.preview.scopeToken, archAsync.preview.scopeToken)
  assert.notEqual(archSync.preview.scopeToken, codeSync.preview.scopeToken, 'H-02: Architecture scopeToken must remain distinct from Code scopeToken')

  // Architecture last-commit with parent commit (sync & async parity)
  const archLastSync = resolveGitScope(repo, 'last-commit', 'ws:legacy', 'architecture')
  const archLastAsync = await resolveGitScopeAsync(repo, 'last-commit', 'ws:legacy', 'architecture')
  assert.equal(archLastSync.preview.effectiveMode, 'last-commit')
  assert.equal(archLastSync.preview.scopeToken, archLastAsync.preview.scopeToken)

  // resolveNextRound with legacy pre-v1.5.0 Code run (no reviewMode field, legacy scopeToken) continues to R2
  const w = { workspaceId: 'ws:legacy', path: repo, displayName: 'legacy', project: 'legacy', branch: 'feat/demo', kind: 'worktree' as const, hostId: 'local' }
  const now = Date.now()
  const legacyBlockedR1: CrReviewLaunchResult = {
    runId: '20261212T100000Z-legacy-r1',
    revision: 2,
    clientRequestId: 'req-legacy-r1',
    round: 1,
    maxRounds: 3,
    startedAt: now - 5_000,
    completedAt: now - 1_000,
    project: 'legacy',
    workspacePath: repo,
    dispatchSettled: true,
    ownerPid: process.pid,
    workspaceId: 'ws:legacy',
    hostId: 'local',
    kind: 'worktree',
    branch: 'feat/demo',
    reportDir: path.join(dir, 'r1'),
    focus: '',
    reviewScope: 'auto',
    scopeToken: expectedLegacyToken,
    allowPassAtMaxRoundsWithoutMediumOrHigh: true,
    selectionSource: 'configured',
    authorizedSubstitutes: [],
    expected: ['codex'],
    actual: ['codex'],
    failed: [],
    reportsComplete: true,
    launched: [{
      agent: 'codex',
      status: 'accepted',
      stage: 'reportReady',
      requested: {},
      effective: {},
      reportPath: path.join(dir, 'r1', 'codex-review.md'),
      findings: { parsed: true, verdict: 'blocked', high: 1, medium: 0, low: 0, info: 0, blocking: 1, total: 1, round: 1 }
    }]
  }
  assert.equal(
    resolveNextRound(legacyBlockedR1, w, now, false, { scopeToken: codeSync.preview.scopeToken, reviewScope: 'auto', reviewMode: 'code', maxRounds: 3 }),
    2,
    'H-02: legacy pre-v1.5.0 Code run must carry over to Round 2 after upgrade'
  )
  assert.equal(
    resolveNextRound(legacyBlockedR1, w, now, false, { scopeToken: archSync.preview.scopeToken, reviewScope: 'auto', reviewMode: 'architecture', maxRounds: 1 }),
    1,
    'Switching to Architecture mode always starts at Round 1'
  )
  const archBlockedPrev: CrReviewLaunchResult = { ...legacyBlockedR1, reviewMode: 'architecture', maxRounds: 1, scopeToken: archSync.preview.scopeToken }
  assert.equal(
    resolveNextRound(archBlockedPrev, w, now, false, { scopeToken: codeSync.preview.scopeToken, reviewScope: 'auto', reviewMode: 'code', maxRounds: 3 }),
    1,
    'Switching back to Code after an Architecture run starts fresh at Round 1'
  )

  // 2. M-07: Dirty unborn repo with last-commit Architecture must preserve uncommittedCount > 0 (not claim clean)
  const unbornDirty = path.join(dir, 'unborn-dirty')
  fs.mkdirSync(unbornDirty, { recursive: true })
  git(unbornDirty, 'init', '-b', 'main')
  fs.writeFileSync(path.join(unbornDirty, 'RFC.md'), '# Uncommitted RFC\n')
  const unbornSync = resolveGitScope(unbornDirty, 'last-commit', 'ws:unborn', 'architecture')
  const unbornAsync = await resolveGitScopeAsync(unbornDirty, 'last-commit', 'ws:unborn', 'architecture')
  assert.equal(unbornSync.preview.effectiveMode, 'uncommitted')
  assert.equal(unbornSync.preview.uncommittedCount, 1)
  assert.equal(unbornSync.preview.scopeToken, unbornAsync.preview.scopeToken)
  assert.ok(unbornSync.promptText.includes('RFC.md') && !unbornSync.promptText.includes('working tree and target diff are clean'))

  // 3. M-07: Dirty shallow clone with missing parent history + last-commit Architecture must preserve uncommittedCount > 0
  const shallowClone = path.join(dir, 'shallow-clone')
  execFileSync('git', ['clone', '--depth', '1', pathToFileURL(repo).href, shallowClone], { encoding: 'utf8' })
  // Clean shallow clone falls back to architecture-baseline
  const cleanShallowSync = resolveGitScope(shallowClone, 'last-commit', 'ws:shallow', 'architecture')
  const cleanShallowAsync = await resolveGitScopeAsync(shallowClone, 'last-commit', 'ws:shallow', 'architecture')
  assert.equal(cleanShallowSync.preview.effectiveMode, 'architecture-baseline')
  assert.equal(cleanShallowSync.preview.uncommittedCount, 0)
  assert.equal(cleanShallowSync.preview.scopeToken, cleanShallowAsync.preview.scopeToken)
  // Dirty shallow clone delegates to uncommitted with real uncommittedCount
  fs.writeFileSync(path.join(shallowClone, 'DESIGN.md'), '# Draft design\n')
  const dirtyShallowSync = resolveGitScope(shallowClone, 'last-commit', 'ws:shallow', 'architecture')
  const dirtyShallowAsync = await resolveGitScopeAsync(shallowClone, 'last-commit', 'ws:shallow', 'architecture')
  assert.equal(dirtyShallowSync.preview.effectiveMode, 'uncommitted')
  assert.equal(dirtyShallowSync.preview.uncommittedCount, 1)
  assert.equal(dirtyShallowSync.preview.scopeToken, dirtyShallowAsync.preview.scopeToken)
  assert.ok(dirtyShallowSync.promptText.includes('DESIGN.md') && !dirtyShallowSync.promptText.includes('working tree and target diff are clean'))
}))

test('M-01, M-05, M-06 & direct dispatch: single-reviewer Architecture direct dispatch, persistent architecture-brief.md across session-close rewrites, proposal-brief reader tabs, and top-level module dirs vs extensionless files', async () => isolated(async dir => {
  const repo = path.join(dir, 'arch-direct-repo')
  fs.mkdirSync(path.join(repo, 'backend'), { recursive: true })
  fs.mkdirSync(path.join(repo, 'frontend'), { recursive: true })
  fs.mkdirSync(path.join(repo, 'docs'), { recursive: true })
  fs.mkdirSync(path.join(repo, 'scripts'), { recursive: true })
  fs.writeFileSync(path.join(repo, 'docs', 'rfc.md'), '# RFC\n')
  fs.writeFileSync(path.join(repo, 'CODEOWNERS'), '* @team\n')
  fs.writeFileSync(path.join(repo, 'scripts', 'deploy'), '#!/bin/sh\necho deploy\n')
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' })
  git('init', '-b', 'main')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'Test User')
  git('add', '.')
  git('commit', '-m', 'init')

  // 1. M-05 + M-06: Top-level module dirs stay separate (no false 2x merge), extensionless files stay clickable, line:0 upgrades to positive line on merge
  const m1 = [
    '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":3,"low":0,"info":0} -->',
    '```reviewdock-findings',
    JSON.stringify([
      { severity: 'high', file: 'docs/rfc.md', line: 0, title: 'Split-brain leader election under partition' },
      { severity: 'medium', file: 'backend/', line: 0, title: 'Missing idempotency contract for retry queue' },
      { severity: 'medium', file: 'scripts/deploy', line: 0, title: 'Deployment script lacks rollback guard' },
      { severity: 'medium', file: 'CODEOWNERS', line: 0, title: 'Missing security team review rule' }
    ]),
    '```'
  ].join('\n')
  const m2 = [
    '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":1,"low":0,"info":0} -->',
    '```reviewdock-findings',
    JSON.stringify([
      { severity: 'high', file: 'docs/rfc.md', line: 42, title: 'Split-brain leader election under partition' },
      { severity: 'medium', file: 'frontend/', line: 0, title: 'Missing idempotency contract for retry queue' }
    ]),
    '```'
  ].join('\n')
  const p1 = extractStructuredFindings(m1, 'codex', repo)
  const p2 = extractStructuredFindings(m2, 'antigravity', repo)
  assert.equal(p1.find(x => x.file === 'backend')?.isDirectory, true)
  assert.equal(p2.find(x => x.file === 'frontend')?.isDirectory, true)
  assert.equal(p1.find(x => x.file === 'scripts/deploy')?.isDirectory, false)
  assert.equal(p1.find(x => x.file === 'CODEOWNERS')?.isDirectory, false)
  const merged = deduplicateFindings([...p1, ...p2])
  const rfcMerged = merged.find(x => x.file === 'docs/rfc.md')!
  assert.equal(rfcMerged.sources.length, 2, 'same file line:0 + line:42 merge into 2x consensus')
  assert.equal(rfcMerged.line, 42, 'M-05: dedupe prefers concrete positive line > 0 over line: 0')
  const backendFinding = merged.find(x => x.file === 'backend')
  const frontendFinding = merged.find(x => x.file === 'frontend')
  assert.ok(backendFinding && frontendFinding, 'M-06: top-level backend/ and frontend/ must both survive normalization')
  assert.equal(backendFinding!.sources.length, 1, 'M-06: backend/ and frontend/ must NOT falsely merge into 2x consensus')
  assert.equal(frontendFinding!.sources.length, 1)

  // 2. Single-reviewer direct dispatch in Architecture mode (read-only with autoFix=false)
  const cfg = createDefaultConfig()
  cfg.reviewMode = 'architecture'
  cfg.reviewers = ['codex']
  cfg.defaultAgent = 'codex'
  cfg.reviewPolicy = {
    maxRounds: 5,
    allowPassAtMaxRoundsWithoutMediumOrHigh: false,
    autoFixAndReReview: false,
    fixWithReviewer: false,
    allowDirectFixAndReReview: false,
    autoCloseCompletedSessions: true,
    reviewScope: 'auto'
  }
  const catalog = discoverCatalog()
  const w = { workspaceId: 'worktree:arch-direct', path: repo, displayName: 'arch-direct', project: 'arch-direct', branch: 'main', kind: 'worktree' as const, hostId: 'local' }
  const directRun = runMultiAgentReview({
    workspace: w,
    config: cfg,
    catalog,
    clientRequestId: 'req-arch-direct-1',
    mode: 'architecture',
    scope: 'auto',
    dispatchMode: 'direct',
    uiLocale: 'en',
    execute: async () => ({ stdout: reply('journaled'), stderr: '' })
  })
  // Wait for async dispatch settlement
  for (let i = 0; i < 60 && !getRunStatus('req-arch-direct-1')?.dispatchSettled; i++) {
    await new Promise(r => setTimeout(r, 15))
  }
  const directSettled = getRunStatus('req-arch-direct-1')!
  assert.equal(directSettled.dispatchMode, 'direct')
  assert.equal(directSettled.reviewMode, 'architecture')
  assert.equal(directSettled.maxRounds, 5)
  assert.equal(directSettled.autoFixAndReReview, false)
  assert.equal(directSettled.fixWithReviewer, false)
  assert.equal(directSettled.fixPlan?.executor, 'none')
  assert.equal(directSettled.fixPlan?.reason, 'policy-off')
  const directSpec = fs.readFileSync(path.join(directSettled.reportDir, 'spec-codex.md'), 'utf8')
  assert.ok(directSpec.includes('Review mode: architecture'))
  assert.ok(directSpec.includes('Architecture & Technical Design Severity Rubric'))
  assert.equal(directSpec.includes('Direct Fix'), false, 'Architecture direct dispatch must never include Direct Fix instructions')
  assert.equal(directSpec.includes('Step 0'), false)
  assert.equal(fs.existsSync(path.join(directSettled.reportDir, '.fix-tree-start.txt')), false)

  // Write single-reviewer report and verify single-reviewer summary fallback (never fakes multi-reviewer consensus)
  fs.writeFileSync(path.join(directSettled.reportDir, 'codex-review.md'), m1)
  const directRec = reconcileRunStatus('req-arch-direct-1')!
  assert.equal(directRec.fixHandoff, undefined)
  assert.equal(needsMoreCycles(directRec), false)
  const directFin = await finalizeRunLifecycle({
    run: directRec,
    uiLocale: 'en',
    execute: async () => ({ stdout: '{}', stderr: '' })
  })
  assert.ok(directFin?.summaryDocPath)
  const directSummary = fs.readFileSync(directFin!.summaryDocPath!, 'utf8')
  assert.ok(directSummary.includes('Single-reviewer architecture audit'), 'single-reviewer summary must explicitly note single-reviewer audit')
  assert.equal(directSummary.includes('**HIGH · 2x**'), false, 'single-reviewer summary must never fabricate 2x consensus')

  // 3. M-01: Multi-reviewer Architecture run with coordinator-authored architecture-brief.md + proposal-brief.md
  // survives post-session-close rewrite of review-summary.md + LATEST-SUMMARY.md, and exposes tabs in readRunReportDocument
  const multiCfg = createDefaultConfig()
  multiCfg.reviewMode = 'architecture'
  multiCfg.reviewers = ['codex', 'antigravity']
  multiCfg.reviewPolicy = {
    ...cfg.reviewPolicy,
    maxRounds: 1,
    reviewScope: 'full-repo',
    allowPassAtMaxRoundsWithoutMediumOrHigh: false
  }
  const multiRunInit = runMultiAgentReview({
    workspace: w,
    config: multiCfg,
    catalog,
    clientRequestId: 'req-arch-multi-brief',
    mode: 'architecture',
    scope: 'full-repo',
    dispatchMode: 'orchestrated',
    uiLocale: 'en',
    execute: async (_bin, args) => {
      if (args[0] === 'terminal' && args[1] === 'list') {
        return { stdout: JSON.stringify({ ok: true, result: { terminals: [], visualLayouts: [] } }), stderr: '' }
      }
      if (args[0] === 'agent' && args[1] === 'list') {
        return { stdout: JSON.stringify({ ok: true, result: { agents: [{ kind: 'chat', agent: 'claude', orcaSessionId: 'arch-coord', title: 'Arch coord' }] } }), stderr: '' }
      }
      if (args[0] === 'worktree' && args[1] === 'ps') {
        return { stdout: JSON.stringify({ ok: true, result: { worktrees: [{ worktreeId: w.workspaceId, path: repo, agents: [{ kind: 'chat', agent: 'claude', orcaSessionId: 'arch-coord' }] }] } }), stderr: '' }
      }
      return { stdout: reply('journaled'), stderr: '' }
    }
  })
  for (let i = 0; i < 60 && !getRunStatus('req-arch-multi-brief')?.dispatchSettled; i++) {
    await new Promise(r => setTimeout(r, 15))
  }
  const multiRun = getRunStatus('req-arch-multi-brief') ?? multiRunInit
  const coordSpec = buildCoordinatorSpecMarkdown(multiRun, multiCfg, catalog, 'en', { reusedExisting: true, agent: 'claude', fixPlan: multiRun.fixPlan })
  assert.ok(coordSpec.includes('architecture-brief.md'), 'M-01: coordinator brief instructs writing architecture-brief.md')
  assert.ok(coordSpec.includes('do **NOT** edit') && coordSpec.includes('review-summary.md'), 'M-01: coordinator brief forbids editing review-summary.md')
  assert.ok(coordSpec.includes('Data minimization & privacy') && coordSpec.includes('PII'), 'Step 0 includes data minimization & privacy guardrail')
  assert.ok(coordSpec.includes('Entire repository architecture'), 'full-repo Architecture coordinator uses architecture wording')
  assert.ok(coordSpec.includes('require explicit user decision or sign-off'), 'Architecture gate wording says user decision, not require fixes')
  assert.equal(coordSpec.includes('still require fixes'), false)

  // Verify Code spec explicitly emits `Review mode: code`
  const codeSpec = buildReviewSpecMarkdown('codex', { ...multiRun, reviewMode: 'code', maxRounds: 3 }, 'Scope mode: branch', path.join(multiRun.reportDir, 'codex-review.md'), 'en')
  assert.ok(codeSpec.includes('\nReview mode: code\n'), 'M-08: Code spec emits explicit top-level Review mode: code')

  // Populate reports, proposal-brief.md, and architecture-brief.md, then run finalizeRunLifecycle including session-close rewrite
  fs.writeFileSync(path.join(multiRun.reportDir, 'proposal-brief.md'), '# Distilled Proposal\n\n- Workspace-relative RFC: `docs/rfc.md`\n')
  fs.writeFileSync(path.join(multiRun.reportDir, 'codex-review.md'), m1)
  fs.writeFileSync(path.join(multiRun.reportDir, 'antigravity-review.md'), m2)
  fs.writeFileSync(path.join(multiRun.reportDir, 'codex-cross-review.md'), m1 + '\n```reviewdock-cross-review\n{"round":1,"converged":true,"agreements":["Quorum fencing required"],"disagreements":[],"additions":[]}\n```\n')
  fs.writeFileSync(path.join(multiRun.reportDir, 'antigravity-cross-review.md'), m2 + '\n```reviewdock-cross-review\n{"round":1,"converged":true,"agreements":["Quorum fencing required"],"disagreements":[],"additions":[]}\n```\n')
  const archBriefContent = [
    '# Architecture Decision Brief',
    '',
    '### 1. Multi-Reviewer Consensus Risks',
    '- **Quorum fencing required** in `docs/rfc.md` (flagged by both codex & antigravity).',
    '',
    '### 2. Divergent Trade-offs & Route Disagreements',
    '- Raft lease vs Redis Redlock for lock coordination.',
    '',
    '### 3. Open Decisions Needed From You',
    '- [ ] Choose Raft lease or SQL advisory locks before coding.'
  ].join('\n')
  fs.writeFileSync(path.join(multiRun.reportDir, 'architecture-brief.md'), archBriefContent)

  // Set closable worker dispatchIds so finalizeRunLifecycle runs the post-session-close rewrite path!
  const multiRec = mutateRunMeta(multiRun.reportDir, (disk) => {
    disk.launched[0].dispatchId = 'disp-arch-1'
    disk.launched[1].dispatchId = 'disp-arch-2'
    return true
  })
  const multiRecReady = reconcileRunStatus('req-arch-multi-brief')!
  const finalizedMulti = await finalizeRunLifecycle({
    run: multiRecReady,
    uiLocale: 'en',
    settleGraceMs: 0,
    now: Date.now() + 60_000,
    execute: async () => ({ stdout: JSON.stringify({ ok: true }), stderr: '' })
  })
  assert.ok(finalizedMulti?.summaryDocPath)
  assert.equal(finalizedMulti!.sessionsClosedCount, 2, 'post-session-close rewrite path exercised')
  const persistedSummary = fs.readFileSync(finalizedMulti!.summaryDocPath!, 'utf8')
  const latestSummary = fs.readFileSync(path.join(path.dirname(finalizedMulti!.reportDir), 'LATEST-SUMMARY.md'), 'utf8')
  assert.ok(persistedSummary.includes('Quorum fencing required'), 'M-01: embedded architecture-brief.md survives post-session-close rewrite in review-summary.md')
  assert.ok(persistedSummary.includes('Raft lease vs Redis Redlock'))
  assert.ok(persistedSummary.includes('Choose Raft lease or SQL advisory locks'))
  assert.ok(persistedSummary.includes('[`architecture-brief.md`](./architecture-brief.md)'))
  assert.ok(persistedSummary.includes('[`proposal-brief.md`](./proposal-brief.md)'))
  assert.equal(latestSummary, persistedSummary, 'M-01: LATEST-SUMMARY.md matches review-summary.md')

  // Verify readRunReportDocument exposes summary, brief, proposal, agent reports, and history
  const summaryRead = readRunReportDocument(finalizedMulti!, { kind: 'summary' })
  assert.equal(summaryRead.ok, true)
  const docKinds = (summaryRead.docs ?? []).map(d => d.kind)
  assert.ok(docKinds.includes('brief') && docKinds.includes('proposal'), 'readRunReportDocument must expose brief and proposal tabs')
  const briefRead = readRunReportDocument(finalizedMulti!, { kind: 'brief' })
  assert.equal(briefRead.ok, true)
  assert.equal(briefRead.activeId, 'brief')
  assert.ok(briefRead.content?.includes('Quorum fencing required'))
  const proposalRead = readRunReportDocument(finalizedMulti!, { kind: 'proposal' })
  assert.equal(proposalRead.ok, true)
  assert.equal(proposalRead.activeId, 'proposal')
  assert.ok(proposalRead.content?.includes('Distilled Proposal'))

  // Symlink escape on architecture-brief.md must be ignored safely
  const outsideSecret = path.join(dir, 'outside-secret.md')
  fs.writeFileSync(outsideSecret, 'TOP SECRET')
  fs.rmSync(path.join(multiRun.reportDir, 'architecture-brief.md'))
  fs.symlinkSync(outsideSecret, path.join(multiRun.reportDir, 'architecture-brief.md'))
  const safeSumAfterSymlink = buildRunSummaryMarkdown(finalizedMulti!, 'en')
  assert.equal(safeSumAfterSymlink.includes('TOP SECRET'), false, 'symlinked architecture-brief.md outside reportDir must never be read')
  const safeBriefRead = readRunReportDocument(finalizedMulti!, { kind: 'brief' })
  assert.equal(safeBriefRead.ok, false, 'symlinked architecture-brief.md must be rejected by reader')
}))

test('Bots area: validateProjectReviewPath boundaries, bot-home-readonly mode, and Bot-chat coordinator targeting a project workspace', async () => isolated(async dir => {
  const fakeHome = path.join(dir, 'fake-home')
  const botsRoot = path.join(fakeHome, '.orca', 'bots')
  const tradeBotDir = path.join(botsRoot, 'trade')
  const tradeBotNested = path.join(tradeBotDir, 'subdir')
  const codexDir = path.join(fakeHome, '.codex')
  const workspacesRoot = path.join(fakeHome, 'orca', 'workspaces')
  const preparingDir = path.join(workspacesRoot, '.orca-preparing')
  const projectDir = path.join(workspacesRoot, 'trade-contract', 'main')
  for (const d of [tradeBotNested, codexDir, preparingDir, projectDir]) {
    fs.mkdirSync(d, { recursive: true })
  }
  fs.writeFileSync(path.join(tradeBotDir, 'SOUL.md'), '# Trade Bot\n')
  fs.writeFileSync(path.join(tradeBotDir, 'MEMORY.md'), '# Memory\n')
  fs.writeFileSync(path.join(tradeBotDir, 'bot.json'), '{"name":"trade"}\n')

  // Create a symlink inside ~/.orca/bots escaping outside to a valid project dir
  const escapeLink = path.join(botsRoot, 'escape-link')
  fs.symlinkSync(projectDir, escapeLink)

  // Initialize projectDir as a real Git repo
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } })
  git(projectDir, 'init', '-b', 'main')
  git(projectDir, 'config', 'user.email', 'test@example.com')
  git(projectDir, 'config', 'user.name', 'Test')
  fs.writeFileSync(path.join(projectDir, 'contract.ts'), 'export const fee = 1\n')
  git(projectDir, 'add', '.')
  git(projectDir, 'commit', '-m', 'init')

  const prevHome = process.env.HOME
  const prevUserProfile = process.env.USERPROFILE
  const prevCacheHome = process.env.CR_MODEL_SWITCHER_CACHE_HOME
  process.env.HOME = fakeHome
  process.env.USERPROFILE = fakeHome

  try {
    // 1. validateProjectReviewPath strict security boundaries
    assert.equal(validateProjectReviewPath(botsRoot).ok, false, 'default blocks ~/.orca/bots')
    assert.equal(validateProjectReviewPath(tradeBotDir).ok, false, 'default blocks ~/.orca/bots/trade')
    assert.equal(validateProjectReviewPath(projectDir).ok, true, 'default allows valid project worktree')

    const allowedBot = validateProjectReviewPath(tradeBotDir, { allowBotWorkspace: true })
    assert.equal(allowedBot.ok, true, 'allowBotWorkspace allows concrete ~/.orca/bots/<bot>')
    assert.equal(validateProjectReviewPath(botsRoot, { allowBotWorkspace: true }).ok, false, 'allowBotWorkspace STILL blocks ~/.orca/bots container')
    assert.equal(validateProjectReviewPath(tradeBotNested, { allowBotWorkspace: true }).ok, false, 'allowBotWorkspace STILL blocks nested ~/.orca/bots/<bot>/sub')
    assert.equal(validateProjectReviewPath(escapeLink, { allowBotWorkspace: true }).ok, false, 'allowBotWorkspace STILL blocks symlink escape')
    assert.equal(validateProjectReviewPath(escapeLink + path.sep, { allowBotWorkspace: true }).ok, false, 'allowBotWorkspace STILL blocks trailing-slash symlink escape')
    assert.equal(validateProjectReviewPath(codexDir, { allowBotWorkspace: true }).ok, false, 'allowBotWorkspace STILL blocks ~/.codex')
    assert.equal(validateProjectReviewPath(fakeHome, { allowBotWorkspace: true }).ok, false, 'allowBotWorkspace STILL blocks ~')
    assert.equal(validateProjectReviewPath(path.parse(fakeHome).root, { allowBotWorkspace: true }).ok, false, 'allowBotWorkspace STILL blocks /')
    assert.equal(validateProjectReviewPath(workspacesRoot, { allowBotWorkspace: true }).ok, false, 'allowBotWorkspace STILL blocks ~/orca/workspaces container')
    assert.equal(validateProjectReviewPath(preparingDir, { allowBotWorkspace: true }).ok, false, 'allowBotWorkspace STILL blocks .orca-preparing')
    assert.equal(validateProjectReviewPath(os.tmpdir(), { allowBotWorkspace: true }).ok, false, 'allowBotWorkspace STILL blocks tmpdir')

    // 2. resolveFixPlan + bot-home-readonly mode (both Code and Architecture modes)
    const cfg = createDefaultConfig()
    cfg.reviewers = ['codex', 'antigravity']
    cfg.reviewPolicy.autoFixAndReReview = true
    cfg.reviewPolicy.fixWithReviewer = true
    cfg.reviewPolicy.maxRounds = 5

    const codeBotPlan = resolveFixPlan({
      policy: cfg.reviewPolicy,
      isGitWorkspace: false,
      dispatchMode: 'orchestrated',
      coordinatorStrategy: 'focused-chat',
      coordinatorAgent: 'claude',
      reviewers: cfg.reviewers,
      reviewMode: 'code',
      isBotHomeOnly: true
    })
    assert.equal(codeBotPlan.executor, 'none')
    assert.equal(codeBotPlan.reason, 'bot-home-readonly')
    assert.equal(codeBotPlan.hasIndependentReReview, false)
    assert.equal(codeBotPlan.autoFixRequested, true, 'preserves stored autoFixRequested')
    assert.equal(codeBotPlan.fixWithReviewerRequested, true, 'preserves stored fixWithReviewerRequested')

    const archBotPlan = resolveFixPlan({
      policy: cfg.reviewPolicy,
      isGitWorkspace: false,
      dispatchMode: 'orchestrated',
      reviewers: cfg.reviewers,
      reviewMode: 'architecture',
      isBotHomeOnly: true
    })
    assert.equal(archBotPlan.executor, 'none')
    assert.equal(archBotPlan.reason, 'bot-home-readonly')

    // Scope resolution for bot-home-only never treats Bot Home as a Git repo (even inside parent repo)
    const botScopeCode = resolveGitScope(tradeBotDir, 'auto', 'folder:bot-trade-1', 'code', { isBotHomeOnly: true })
    assert.equal(botScopeCode.preview.isGit, false)
    assert.equal(botScopeCode.preview.effectiveMode, 'non-git')
    assert.ok(botScopeCode.promptText.includes('SOUL.md') && botScopeCode.promptText.includes('MEMORY.md') && botScopeCode.promptText.includes('bot.json'))

    const botScopeArch = await resolveGitScopeAsync(tradeBotDir, 'last-commit', 'folder:bot-trade-1', 'architecture', { isBotHomeOnly: true })
    assert.equal(botScopeArch.preview.isGit, false)
    assert.equal(botScopeArch.preview.effectiveMode, 'non-git')
    assert.ok(botScopeArch.preview.summary.includes('architecture'))

    // Launch a bot-home-only run in Code mode and verify zero git baselines, maxRounds=1, bot-home-readonly specs
    const botOnlyWs = {
      workspaceId: 'folder:bot-trade-1',
      path: tradeBotDir,
      displayName: 'trade',
      project: 'trade',
      branch: '',
      kind: 'folder' as const,
      hostId: 'local',
      isBotWorkspace: true,
      isBotHomeOnly: true
    }
    const catalog = discoverCatalog(true)
    const botOnlyRun = await new Promise<CrReviewLaunchResult>(resolve => runMultiAgentReview({
      workspace: botOnlyWs,
      config: cfg,
      catalog,
      clientRequestId: 'req-bot-home-readonly-1',
      mode: 'code',
      dispatchMode: 'direct',
      onSettled: resolve,
      execute: async () => ({ stdout: reply('journaled'), stderr: '' })
    }))
    assert.equal(botOnlyRun.isBotHomeOnly, true)
    assert.equal(botOnlyRun.maxRounds, 1)
    assert.equal(botOnlyRun.round, 1)
    assert.equal(botOnlyRun.fixPlan?.executor, 'none')
    assert.equal(botOnlyRun.fixPlan?.reason, 'bot-home-readonly')
    assert.equal(botOnlyRun.allowDirectFixAndReReview, false)
    assert.equal(fs.existsSync(path.join(botOnlyRun.reportDir, '.fix-tree-start.txt')), false, 'bot-home-readonly must never capture git fix baselines')
    assert.equal(needsMoreCycles(botOnlyRun), false)
    assert.equal(reconcileExternalRoundFixArtifacts(botOnlyRun, botOnlyRun.reportDir), false)
    const botSpecText = fs.readFileSync(path.join(botOnlyRun.reportDir, 'spec-codex.md'), 'utf8')
    assert.ok(botSpecText.includes('SOUL.md') && botSpecText.includes('MEMORY.md') && botSpecText.includes('bot.json'), 'bot-home-readonly spec must explicitly forbid editing SOUL.md/MEMORY.md/bot.json')

    // Also verify Architecture mode in bot-home-readonly
    const botArchRun = await new Promise<CrReviewLaunchResult>(resolve => runMultiAgentReview({
      workspace: botOnlyWs,
      config: cfg,
      catalog,
      clientRequestId: 'req-bot-home-readonly-arch-1',
      mode: 'architecture',
      dispatchMode: 'direct',
      onSettled: resolve,
      execute: async () => ({ stdout: reply('journaled'), stderr: '' })
    }))
    assert.equal(botArchRun.reviewMode, 'architecture')
    assert.equal(botArchRun.fixPlan?.reason, 'bot-home-readonly')
    const botArchSpec = fs.readFileSync(path.join(botArchRun.reportDir, 'spec-codex.md'), 'utf8')
    assert.ok(botArchSpec.includes('SOUL.md') && botArchSpec.includes('MEMORY.md') && botArchSpec.includes('bot.json'))

    // 3. Bot-targeted project mode: reuse active Bot chat (`folder:<uuid>` in profile-state.db + orca agent list)
    //    as coordinator while dispatching sub-reviewers into trade-contract (`--worktree id:wt-trade-contract`)
    const cacheHome = path.join(dir, 'orca-cache')
    const profileDir = path.join(cacheHome, 'orca', 'profiles', 'local-default')
    fs.mkdirSync(profileDir, { recursive: true })
    const dbPath = path.join(profileDir, 'profile-state.db')
    const botWsId = 'folder:bot-trade-uuid-1'
    const botChatUuid = 'bot-chat-session-99'
    execFileSync('sqlite3', [
      dbPath,
      `CREATE TABLE profile_state_documents(domain TEXT PRIMARY KEY, payload TEXT, revision INTEGER);
       INSERT INTO profile_state_documents VALUES(
         'workspaceLayouts',
         '${JSON.stringify({
           activeWorktreeId: botWsId,
           activeGroupIdByWorktree: { [botWsId]: 'g-bot' },
           activeTabIdByWorktree: { [botWsId]: 'structured-agent-session-' + botChatUuid },
           activeTabTypeByWorktree: { [botWsId]: 'agent-session' },
           tabGroups: { [botWsId]: [{ id: 'g-bot', worktreeId: botWsId, activeTabId: 'structured-agent-session-' + botChatUuid }] },
           unifiedTabs: { [botWsId]: [{ id: 'structured-agent-session-' + botChatUuid, entityId: botChatUuid, contentType: 'agent-session' }] }
         })}',
         10
       );`
    ])
    process.env.CR_MODEL_SWITCHER_CACHE_HOME = cacheHome

    const targetProjectWs = {
      workspaceId: 'wt-trade-contract',
      path: projectDir,
      displayName: 'main',
      project: 'trade-contract',
      branch: 'main',
      kind: 'worktree' as const,
      hostId: 'local',
      coordinatorWorkspaceId: botWsId,
      coordinatorWorkspacePath: tradeBotDir
    }
    const cliCalls: string[][] = []
    const targetedRun = await new Promise<CrReviewLaunchResult>(resolve => runMultiAgentReview({
      workspace: targetProjectWs,
      config: cfg,
      catalog,
      clientRequestId: 'req-bot-targeted-project-1',
      mode: 'architecture',
      dispatchMode: 'orchestrated',
      onSettled: resolve,
      execute: async (_bin, args) => {
        cliCalls.push(args)
        const cmd = args.slice(0, 2).join(' ')
        if (cmd === 'terminal list') {
          return { stdout: JSON.stringify({ ok: true, result: { terminals: [], visualLayouts: [] } }), stderr: '' }
        }
        if (cmd === 'agent list') {
          return {
            stdout: JSON.stringify({
              ok: true,
              result: {
                agents: [{ kind: 'chat', agent: 'claude', state: 'done', orcaSessionId: botChatUuid, worktreeId: botWsId, title: 'Trade Bot Chat' }]
              }
            }),
            stderr: ''
          }
        }
        if (cmd === 'worktree ps') {
          return {
            stdout: JSON.stringify({
              ok: true,
              result: {
                worktrees: [{
                  worktreeId: botWsId,
                  hostId: 'local',
                  path: tradeBotDir,
                  agents: [{ orcaSessionId: botChatUuid, activity: { listed: true, title: 'Trade Bot Chat' } }]
                }]
              }
            }),
            stderr: ''
          }
        }
        if (cmd === 'agent send') {
          return {
            stdout: JSON.stringify({
              ok: true,
              result: { status: 'accepted', receipt: { requestId: 'req-send-bot-1', orcaSessionId: botChatUuid, delivery: 'delivered' } }
            }),
            stderr: ''
          }
        }
        return { stdout: reply('journaled'), stderr: '' }
      }
    }))

    assert.equal(targetedRun.workspaceId, 'wt-trade-contract')
    assert.equal(targetedRun.coordinatorWorkspaceId, botWsId)
    assert.equal(targetedRun.coordinator?.strategy, 'focused-chat', 'must reuse active Bot chat as coordinator')
    assert.equal(targetedRun.coordinator?.handle, `orca_session_id:${botChatUuid}`)
    assert.ok(
      cliCalls.some(a => a[0] === 'agent' && a[1] === 'list' && a.includes('--worktree') && a.includes(botWsId)),
      'detectFocusedConversation must query agent list against the Bot folder selector'
    )
    assert.ok(
      cliCalls.some(a => a[0] === 'agent' && a[1] === 'send' && a.includes(`orca_session_id:${botChatUuid}`)),
      'coordinator brief must be sent into the active Bot conversation'
    )
    const coordSpec = fs.readFileSync(path.join(targetedRun.reportDir, 'coordinator-spec.md'), 'utf8')
    assert.ok(coordSpec.includes("--worktree 'id:wt-trade-contract'"), 'coordinator-spec must dispatch sub-reviewers into trade-contract via --worktree selector')
    assert.equal(coordSpec.includes('--worktree current'), false, 'cross-workspace Bot coordinator must NEVER dispatch sub-reviewers to --worktree current')
    assert.ok(coordSpec.includes('SOUL.md') && coordSpec.includes('MEMORY.md') && coordSpec.includes('bot.json'), 'coordinator-spec must protect Bot Home files')
    assert.ok(coordSpec.includes('proposal-brief.md'), 'Architecture mode from reused Bot chat includes Step 0 proposal distillation')
  } finally {
    if (prevHome === undefined) delete process.env.HOME
    else process.env.HOME = prevHome
    if (prevUserProfile === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = prevUserProfile
    if (prevCacheHome === undefined) delete process.env.CR_MODEL_SWITCHER_CACHE_HOME
    else process.env.CR_MODEL_SWITCHER_CACHE_HOME = prevCacheHome
  }
}))

test('R2 runner regression: B-M02 Bot-chat Code Step 0 distillation, B-M07 Architecture fallback blocking gate across 11 locales, B-M08 Bot-only external lifecycle, L-2 follow-up coordinator inheritance, L-3 read-only patch rejection, L-4 watchdog coordinator lookup', async () => isolated(async (dir) => {
  const prevHome = process.env.HOME
  const prevUserProfile = process.env.USERPROFILE
  const prevCacheHome = process.env.CR_MODEL_SWITCHER_CACHE_HOME
  try {
    const fakeHome = path.join(dir, 'home')
    const botDir = path.join(fakeHome, '.orca', 'bots', 'coach')
    fs.mkdirSync(botDir, { recursive: true })
    fs.writeFileSync(path.join(botDir, 'SOUL.md'), '# Coach Bot\n')
    fs.writeFileSync(path.join(botDir, 'MEMORY.md'), '# Private Memory\n')
    fs.writeFileSync(path.join(botDir, 'bot.json'), '{"name":"coach"}\n')
    process.env.HOME = fakeHome
    process.env.USERPROFILE = fakeHome

    const catalog = discoverCatalog(true)
    const cfg = createDefaultConfig()
    cfg.reviewers = ['codex', 'claude']
    cfg.reviewPolicy.maxRounds = 5
    cfg.reviewPolicy.autoFixAndReReview = true
    cfg.reviewPolicy.fixWithReviewer = true

    const botWsId = 'folder:bot-coach-1'
    const botChatUuid = 'coach-chat-77'
    const cacheHome = path.join(dir, 'orca-cache')
    const profileDir = path.join(cacheHome, 'orca', 'profiles', 'local-default')
    fs.mkdirSync(profileDir, { recursive: true })
    const dbPath = path.join(profileDir, 'profile-state.db')
    execFileSync('sqlite3', [
      dbPath,
      `CREATE TABLE profile_state_documents(domain TEXT PRIMARY KEY, payload TEXT, revision INTEGER);
       INSERT INTO profile_state_documents VALUES(
         'workspaceLayouts',
         '${JSON.stringify({
           activeWorktreeId: botWsId,
           activeGroupIdByWorktree: { [botWsId]: 'g-coach' },
           activeTabIdByWorktree: { [botWsId]: 'structured-agent-session-' + botChatUuid },
           activeTabTypeByWorktree: { [botWsId]: 'agent-session' },
           tabGroups: { [botWsId]: [{ id: 'g-coach', worktreeId: botWsId, activeTabId: 'structured-agent-session-' + botChatUuid }] },
           unifiedTabs: { [botWsId]: [{ id: 'structured-agent-session-' + botChatUuid, entityId: botChatUuid, contentType: 'agent-session' }] }
         })}',
         10
       );`
    ])
    process.env.CR_MODEL_SWITCHER_CACHE_HOME = cacheHome

    const botOnlyWs = {
      workspaceId: botWsId,
      path: fs.realpathSync(botDir),
      displayName: 'coach',
      project: 'coach',
      branch: '',
      kind: 'folder' as const,
      hostId: 'local',
      isBotWorkspace: true,
      isBotHomeOnly: true
    }

    // 1. B-M02: __bot_chat__ + Code mode orchestrated dispatch with reused Bot chat MUST emit Step 0 proposal-brief.md distillation with data-minimization & zero Bot Home writes!
    const botCodeRun = await new Promise<CrReviewLaunchResult>(resolve => runMultiAgentReview({
      workspace: botOnlyWs,
      config: cfg,
      catalog,
      clientRequestId: 'req-bm02-bot-code-orch-1',
      mode: 'code',
      dispatchMode: 'orchestrated',
      onSettled: resolve,
      execute: async (_bin, args) => {
        const cmd = args.slice(0, 2).join(' ')
        if (cmd === 'terminal list') return { stdout: JSON.stringify({ ok: true, result: { terminals: [], visualLayouts: [] } }), stderr: '' }
        if (cmd === 'agent list') return { stdout: JSON.stringify({ ok: true, result: { agents: [{ kind: 'chat', agent: 'claude', state: 'done', orcaSessionId: botChatUuid, worktreeId: botWsId, title: 'Coach Chat' }] } }), stderr: '' }
        if (cmd === 'worktree ps') return { stdout: JSON.stringify({ ok: true, result: { worktrees: [{ worktreeId: botWsId, hostId: 'local', path: botOnlyWs.path, agents: [{ orcaSessionId: botChatUuid, activity: { listed: true, title: 'Coach Chat' } }] }] } }), stderr: '' }
        if (cmd === 'agent send') return { stdout: JSON.stringify({ ok: true, result: { status: 'accepted', receipt: { requestId: 'req-send-coach', orcaSessionId: botChatUuid, delivery: 'delivered' } } }), stderr: '' }
        return { stdout: reply('journaled'), stderr: '' }
      }
    }))
    const botCodeCoordSpec = fs.readFileSync(path.join(botCodeRun.reportDir, 'coordinator-spec.md'), 'utf8')
    assert.ok(botCodeCoordSpec.includes('Step 0 — Distill Bot Conversation Review Brief Into `proposal-brief.md`'), 'B-M02: Code mode __bot_chat__ orchestrated run must emit Step 0 context distillation')
    assert.ok(botCodeCoordSpec.includes('Data minimization & privacy') && botCodeCoordSpec.includes('SOUL.md') && botCodeCoordSpec.includes('MEMORY.md'), 'B-M02: Step 0 must enforce data-minimization and Bot Home protection')
    const botCodeSubSpec = fs.readFileSync(path.join(botCodeRun.reportDir, 'spec-codex.md'), 'utf8')
    assert.ok(botCodeSubSpec.includes('proposal-brief.md') && botCodeSubSpec.includes('distilled from the active Bot conversation'), 'B-M02: sub-reviewer spec references distilled proposal-brief.md when coordinator is reused')

    // Direct non-reused __bot_chat__ dispatch MUST explicitly state no conversation transcript was distilled!
    const singleCfg = structuredClone(cfg)
    singleCfg.reviewers = ['codex']
    const botDirectRun = await new Promise<CrReviewLaunchResult>(resolve => runMultiAgentReview({
      workspace: botOnlyWs,
      config: singleCfg,
      catalog,
      clientRequestId: 'req-bm02-bot-code-direct-1',
      mode: 'code',
      dispatchMode: 'direct',
      onSettled: resolve,
      execute: async () => ({ stdout: reply('journaled'), stderr: '' })
    }))
    const botDirectSpec = fs.readFileSync(path.join(botDirectRun.reportDir, 'spec-codex.md'), 'utf8')
    assert.ok(botDirectSpec.includes('No conversation transcript was distilled'), 'B-M02: direct non-reused Bot-chat spec must clearly state no transcript was distilled')

    // 2. B-M07: Architecture fallback summary with stats.blocking > 0 and 0 structured findings MUST NEVER claim clean across all 11 locales!
    const extBucket = path.dirname(botDirectRun.reportDir)
    const archDir = path.join(extBucket, '20990101-110000-archbm07')
    fs.mkdirSync(archDir, { recursive: true })
    const unparsedReportPath = path.join(archDir, 'codex-review.md')
    fs.writeFileSync(
      unparsedReportPath,
      '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":1,"low":0,"info":0} -->\n\n# Architecture Audit\n\nBlocking design flaw in split-brain replication protocol.\n'
    )
    const archFallbackRun: CrReviewLaunchResult = {
      ...botDirectRun,
      runId: 'run-arch-bm07',
      reviewMode: 'architecture',
      reportDir: archDir,
      expected: ['codex'],
      actual: ['codex'],
      failed: [],
      reportsComplete: true,
      dedupedFindings: [],
      launched: [{
        agent: 'codex',
        status: 'accepted',
        stage: 'reportReady',
        requested: { model: 'gpt-6.2-astra', effort: 'high' },
        effective: { model: 'gpt-6.2-astra', effort: 'high' },
        reportPath: unparsedReportPath,
        findings: { parsed: true, verdict: 'blocked', high: 1, medium: 1, low: 0, info: 0, blocking: 2, total: 2, round: 1 }
      }]
    }
    const allLocales = ['en', 'zh', 'zh-Hant', 'ja', 'ko', 'es', 'fr', 'pt', 'ru', 'tr', 'de'] as const
    for (const loc of allLocales) {
      const md = buildRunSummaryMarkdown(archFallbackRun, loc)
      assert.equal(md.includes('No blocking High/Medium architectural risks'), false, `B-M07 (${loc}): must never emit English clean claim`)
      assert.equal(md.includes('未检出阻断级高/中危架构风险'), false, `B-M07 (${loc}): must never emit zh clean claim`)
      assert.ok(md.includes('2'), `B-M07 (${loc}): fallback brief must surface blocking count 2`)
    }

    // 3. B-M08 + Fable I-4: Bot-chat-only EXTERNAL run full synthesis -> reconcile -> finalize lifecycle (zero Git writes, zero fixHandoff, zero fixHistory!)
    const extRunDir = path.join(extBucket, '20990101-120000-extbot')
    fs.mkdirSync(extRunDir, { recursive: true })
    fs.writeFileSync(
      path.join(extRunDir, 'spec-codex.md'),
      '# codex Independent Read-Only Code Review (Round 1 / 1)\n\nReview mode: code (bot-home-readonly: strictly read-only, single-round)\n\nProject directory: ' + botOnlyWs.path + '\n\nExpected reviewers: codex\n'
    )
    fs.writeFileSync(
      path.join(extRunDir, 'codex-review.md'),
      '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n\n```reviewdock-findings\n[{"severity":"high","file":"notes.md","line":1,"title":"Missing guard"}]\n```\n'
    )
    // Drop a decoy fix summary & patch to prove bot-home-readonly completely ignores them!
    fs.writeFileSync(path.join(extRunDir, 'fix-summary-codex.md'), '<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":1,"changedFiles":["SOUL.md"],"testsPassed":true} -->\n')
    fs.writeFileSync(path.join(extRunDir, 'fix-codex.patch'), 'diff --git a/SOUL.md b/SOUL.md\n')

    const extLatest = latestWorkspaceRun(botOnlyWs, cfg.reviewPolicy)
    assert.ok(extLatest && extLatest.clientRequestId.startsWith('external-'), 'B-M08: external Bot-chat-only run must be synthesized')
    assert.equal(extLatest!.isBotHomeOnly, true)
    assert.equal(extLatest!.maxRounds, 1)
    assert.equal(extLatest!.fixPlan?.reason, 'bot-home-readonly')
    assert.equal(extLatest!.fixHandoff, undefined, 'B-M08: Bot-chat-only external run must have zero fixHandoff')
    assert.equal(extLatest!.fixHistory, undefined, 'Fable I-4: Bot-chat-only external run must have zero fixHistory')
    const extReconciled = reconcileExternalRunState(extLatest!)
    assert.equal(extReconciled.fixHandoff, undefined)
    const extFinalized = await finalizeRunLifecycle({ run: extReconciled, uiLocale: 'en' })
    assert.ok(extFinalized?.summaryDocPath && fs.existsSync(extFinalized.summaryDocPath), 'B-M08: Bot-chat-only external run finalizes summary cleanly')
    assert.equal(fs.readFileSync(path.join(botDir, 'SOUL.md'), 'utf8'), '# Coach Bot\n', 'SOUL.md untouched')

    // 4. Fable L-3: Server-side hard rejection of revertFixerPatch & reapplyFixerPatch on read-only Architecture and Bot-chat-only runs!
    const botPatchRev = revertFixerPatch({ clientRequestId: extLatest!.clientRequestId, agent: 'codex', fallbackRun: extLatest })
    assert.equal(botPatchRev.reverted, false, 'Fable L-3: revertFixerPatch must reject bot-home-readonly run')
    assert.match(botPatchRev.error || '', /read-only|Bot chat/i)
    const botPatchReapp = reapplyFixerPatch({ clientRequestId: extLatest!.clientRequestId, agent: 'codex', fallbackRun: extLatest })
    assert.equal(botPatchReapp.reapplied, false, 'Fable L-3: reapplyFixerPatch must reject bot-home-readonly run')
    assert.match(botPatchReapp.error || '', /read-only|Bot chat/i)

    const archPatchRev = revertFixerPatch({ clientRequestId: 'external-arch-ro', agent: 'codex', fallbackRun: archFallbackRun })
    assert.equal(archPatchRev.reverted, false, 'Fable L-3: revertFixerPatch must reject architecture run')
    assert.match(archPatchRev.error || '', /read-only|architecture/i)
    const archPatchReapp = reapplyFixerPatch({ clientRequestId: 'external-arch-ro', agent: 'codex', fallbackRun: archFallbackRun })
    assert.equal(archPatchReapp.reapplied, false, 'Fable L-3: reapplyFixerPatch must reject architecture run')
    assert.match(archPatchReapp.error || '', /read-only|architecture/i)

    // 5. Fable L-2: External Round 2+ follow-up run inherits coordinatorWorkspaceId & coordinatorWorkspacePath from Round 1 pointerRun, NOT the viewer!
    const projRepo = path.join(dir, 'proj-followup')
    fs.mkdirSync(projRepo, { recursive: true })
    execFileSync('git', ['-C', projRepo, 'init', '-b', 'main'], { encoding: 'utf8' })
    execFileSync('git', ['-C', projRepo, 'config', 'user.email', 'test@example.com'], { encoding: 'utf8' })
    execFileSync('git', ['-C', projRepo, 'config', 'user.name', 'Test'], { encoding: 'utf8' })
    fs.writeFileSync(path.join(projRepo, 'app.ts'), 'export const a = 1\n')
    execFileSync('git', ['-C', projRepo, 'add', '.'], { encoding: 'utf8' })
    execFileSync('git', ['-C', projRepo, 'commit', '-m', 'init'], { encoding: 'utf8' })
    const r1BotWs = {
      workspaceId: 'wt-proj-followup',
      path: fs.realpathSync(projRepo),
      displayName: 'main',
      project: 'proj-followup',
      branch: 'main',
      kind: 'worktree' as const,
      hostId: 'local',
      coordinatorWorkspaceId: 'folder:bot-origin-a',
      coordinatorWorkspacePath: botOnlyWs.path
    }
    const r1Run = await new Promise<CrReviewLaunchResult>(resolve => runMultiAgentReview({
      workspace: r1BotWs,
      config: cfg,
      catalog,
      clientRequestId: 'req-fl2-r1-bot-a',
      mode: 'code',
      dispatchMode: 'orchestrated',
      onSettled: resolve,
      execute: async () => ({ stdout: reply('journaled'), stderr: '' })
    }))
    const r2Dir = path.join(path.dirname(r1Run.reportDir), '20990102-120000-r2follow')
    fs.mkdirSync(r2Dir, { recursive: true })
    fs.writeFileSync(
      path.join(r2Dir, 'coordinator-state.json'),
      JSON.stringify({
        schemaVersion: 1,
        runId: '20990102-120000-r2follow',
        round: 2,
        maxRounds: 5,
        projectDir: r1BotWs.path,
        previousRunId: r1Run.runId,
        phase: 'collecting',
        expectedReviewers: ['codex', 'claude'],
        updatedAt: Date.now()
      })
    )
    fs.writeFileSync(
      path.join(r2Dir, 'spec-codex.md'),
      `# codex Independent Cross-Review After Fix (Round 2 / 5)\n\nReview mode: code\n\nProject directory: ${r1BotWs.path}\n\nExpected reviewers: codex, claude\n\nPrevious run: ${r1Run.runId}\n`
    )
    // Query latestWorkspaceRun as a viewer from Bot B (or direct project P) — must inherit Bot A's coordinatorWorkspaceId!
    const viewerAsBotB = {
      ...r1BotWs,
      coordinatorWorkspaceId: 'folder:bot-viewer-b',
      coordinatorWorkspacePath: path.join(fakeHome, '.orca', 'bots', 'other')
    }
    const r2Synthesized = latestWorkspaceRun(viewerAsBotB, cfg.reviewPolicy)
    assert.ok(r2Synthesized && r2Synthesized.round === 2, 'Fable L-2: Round 2 external follow-up synthesized')
    assert.equal(r2Synthesized!.coordinatorWorkspaceId, 'folder:bot-origin-a', 'Fable L-2: Round 2 follow-up must inherit coordinatorWorkspaceId from Round 1 pointerRun, not viewer Bot B')
    assert.equal(r2Synthesized!.coordinatorWorkspacePath, botOnlyWs.path, 'Fable L-2: Round 2 follow-up must inherit coordinatorWorkspacePath from Round 1 pointerRun')

    // 6. Fable L-4: Watchdog probeRunLiveStates queries coordinatorWorkspaceId when probing a reused coordinator terminal in a Bot workspace!
    const probeCalls: string[][] = []
    const fixingRun = mutateRunMeta(r1Run.reportDir, (disk) => {
      disk.dispatchMode = 'orchestrated'
      disk.coordinatorWorkspaceId = 'folder:bot-origin-a'
      disk.coordinatorWorkspacePath = botOnlyWs.path
      disk.coordinator = {
        strategy: 'focused-terminal',
        reusedExisting: true,
        agent: 'codex',
        handle: 'term_bot_coord_99',
        launchSurface: 'terminal',
        specPath: path.join(r1Run.reportDir, 'coordinator-spec.md')
      }
      disk.fixHandoff = {
        mode: 'multiAgentCrossReview',
        owner: 'originalSession',
        fixerRole: 'origin',
        fixer: 'codex',
        reReviewers: ['codex', 'claude'],
        phase: 'fixing',
        startedAt: Date.now() - 1000,
        reportPath: path.join(r1Run.reportDir, 'fix-summary-codex.md')
      }
      return true
    })
    const probedFix = await probeRunLiveStates(fixingRun, async (_bin, args) => {
      probeCalls.push(args)
      if (args[0] === 'agent' && args[1] === 'list' && args.includes('folder:bot-origin-a')) {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: {
              agents: [{ agent: 'codex', terminalHandle: 'term_bot_coord_99', state: 'working', updatedAt: Date.now() }]
            }
          }),
          stderr: ''
        }
      }
      return { stdout: JSON.stringify({ ok: true, result: { agents: [] } }), stderr: '' }
    })
    assert.ok(
      probeCalls.some(a => a[0] === 'agent' && a[1] === 'list' && a.includes('folder:bot-origin-a')),
      'Fable L-4: watchdog must query agent list against coordinatorWorkspaceId for reused Bot coordinator terminal'
    )
    assert.equal(probedFix?.fixHandoff?.liveState, 'working', 'Fable L-4: watchdog observes coordinator terminal liveState from Bot workspace')
  } finally {
    if (prevHome === undefined) delete process.env.HOME
    else process.env.HOME = prevHome
    if (prevUserProfile === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = prevUserProfile
    if (prevCacheHome === undefined) delete process.env.CR_MODEL_SWITCHER_CACHE_HOME
    else process.env.CR_MODEL_SWITCHER_CACHE_HOME = prevCacheHome
  }
}))
