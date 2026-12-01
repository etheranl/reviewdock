import * as fs from 'node:fs'
import * as path from 'node:path'
import * as os from 'node:os'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { createDefaultConfig, DEFAULT_AGENT_ORDER, formatStatusSummary, readConfigFile, writeConfig } from './config'
import { detectOrcaUiLocale, discoverCatalog, normalizeUiLocale, SUPPORTED_UI_LOCALES } from './catalog'
import { advanceAutoFixLoop, buildCoordinatorSpecMarkdown, clearWorkspaceRun, finalizeRunLifecycle, getRunStatus, hasActiveReviewForAgent, latestWorkspaceRun, needsPostReviewFinalization, parseFixSummaryMarkdown, parseLaunchReceipt, parseReviewReportSummary, probeRunLiveStates, revertFixerPatch, roundGate, runMultiAgentReview, selectWorkspace, shouldTriggerMultiAgentFixHandoff, stopActiveReview, validateProjectReviewPath, verifyWorkspace } from './review-runner'
import { deduplicateFindings, extractStructuredFindings } from './findings'
import type { CrReviewLaunchResult } from './protocol'
import * as main from './worker'

async function isolated(job: (dir: string) => Promise<void>) {
  const dir = fs.mkdtempSync(path.join(process.cwd(), '.cr-fixture-'))
  const vars = { CR_MODEL_SWITCHER_CONFIG_PATH: path.join(dir, 'config.json'), CR_MODEL_SWITCHER_REPORTS_DIR: path.join(dir, '报告'),
    CR_MODEL_SWITCHER_SKIP_DISCOVERY: '1', CR_MODEL_SWITCHER_ORCA_BIN: path.join(dir, 'orca'), GIT_CEILING_DIRECTORIES: process.cwd(),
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
  const res = await worker.request('cr.runReview', { ...request, expectedRevision: confirmed.revision })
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
  assert.match(String(await worker.command('reviewdock.cyclePreset')), /ReviewDock switched to "Deep"/)
  assert.match(String(await worker.command('reviewdock.refreshCatalog')), /Refreshed model catalogs/)
  process.env.REVIEWDOCK_UI_LOCALE = 'zh'
  assert.match(String(await worker.command('reviewdock.cyclePreset')), /ReviewDock 已切换为「快速 CR」/)
  assert.match(String(await worker.command('reviewdock.refreshCatalog')), /已刷新模型目录/)
  await worker.deactivate()
}))

test('all 8 agents frozen requests, official CLI arg arrays, receipts, and parallel dispatch', async () => isolated(async dir => {
  const config = createDefaultConfig()
  config.reviewers = [...DEFAULT_AGENT_ORDER]
  config.agents.codex = { model: 'chosen', effort: 'high', serviceTier: 'priority', fast: true }
  config.agents.claude = { model: 'claude-opus-5-5', effort: 'high', fast: true }
  config.agents.devin.model = 'swe-high-lightning'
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
    codex: ['--model', 'chosen', '--effort', 'high'],
    devin: [],
    claude: ['--model', 'claude-opus-5-5', '--effort', 'high'], antigravity: ['--model', 'no-effort'],
    pi: ['--model', 'provider/m', '--effort', 'high'], cursor: ['--model', 'cursor-fast'], 'mimo-code': [], opencode: [] }
  for (const { args,cwd } of calls) {
    assert.equal(cwd, fs.realpathSync(dir))
    const agent = args[args.indexOf('--agent') + 1]
    assert.deepEqual(args, ['agent', 'launch', '--environment', 'local', '--worktree', 'folder:fixture', '--agent', agent, ...argsByAgent[agent], '--surface', 'terminal', '--prompt', '[CR] 中文项目 — Read and execute the read-only review spec file at ' + path.join(run.reportDir, 'spec-' + agent + '.md'), '--json'])
  }
  release(); await tick()
  const done = getRunStatus(run.clientRequestId)!
  for (const item of done.launched) {
    assert.deepEqual(item.requested, config.agents[item.agent])
    assert.equal(item.effective.fast, undefined)
    assert.equal(item.effective.serviceTier, undefined)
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
  const prior = getRunStatus(one.clientRequestId)!
  assert.equal(prior.launched[0].status, 'failed')
  assert.match(prior.launched[0].error!, /permission_denied/)
  assert.equal(prior.launched[1].status, 'unknown'); assert.equal(prior.launched[1].operationId, 'orig')
  assert.equal(prior.launched[1].recovery, 'query orig')
  assert.deepEqual(getRunStatus(two.clientRequestId)!.launched.map(x => x.status), ['cancelled','cancelled'])
  for (const project of ['.', '..', '../x', 'a/b', 'a\\b']) assert.throws(() => runMultiAgentReview({ ...options, clientRequestId: randomUUID(), workspace: { ...options.workspace, project } }))
  const afterSubmit = new AbortController()
  let finish!: () => void
  const wait = new Promise<void>(ok => { finish = ok })
  const third = runMultiAgentReview({ ...options, clientRequestId: randomUUID(), signal: afterSubmit.signal,
    execute: async () => { await wait; return { stdout: reply('not-delivered'), stderr: '' } } })
  await tick(); afterSubmit.abort()
  fs.writeFileSync(third.launched[0].reportPath, 'existing report')
  finish(); await tick()
  const thirdStatus = getRunStatus(third.clientRequestId)!
  assert.equal(thirdStatus.launched[0].stage, 'reportReady')
  assert.equal(fs.readFileSync(third.launched[0].reportPath, 'utf8'), 'existing report')
  const stale = JSON.parse(fs.readFileSync(path.join(two.reportDir, 'run-meta.json'),'utf8'))
  Object.assign(stale, { ownerPid: 2147483646, dispatchSettled: false })
  Object.assign(stale.launched[0], { status: 'pending', stage: 'queued' })
  Object.assign(stale.launched[1], { status: 'unknown', stage: 'submitting' })
  fs.writeFileSync(path.join(two.reportDir, 'run-meta.json'),JSON.stringify(stale))
  const restarted = getRunStatus(two.clientRequestId)!
  assert.deepEqual(restarted.launched.map(x => x.status), ['cancelled','unknown'])
  assert.equal(submissions,2)
  assert.equal(thirdStatus.launched[1].status, 'unknown'); assert.equal(thirdStatus.launched[1].launchRef, 'orca_session_id:fixture')
  fs.writeFileSync(third.launched[1].reportPath, 'full report')
  assert.equal(getRunStatus(third.clientRequestId)!.launched[1].stage, 'reportReady')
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
  const applied = await worker.request('cr.applyPreset', { preset: 'deep' })
  assert.equal(applied.config.agents.codex.model, '未收录模型'); assert.equal(applied.config.agents.codex.effort, undefined)
  assert.equal(applied.config.reviewPolicy.allowPassAtMaxRoundsWithoutMediumOrHigh, false)
  assert.equal(readConfigFile().config.presets.deep.label, '自定义深度')
  assert.equal((await worker.request('cr.applyPreset', { preset: '另一套预设' })).config.agents.pi.model, 'special/pi')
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

test('Git multi-commit, working tree, non-Git scope, locale-aware report language, and round gate', async () => isolated(async dir => {
  const project = path.join(dir, '项目'); fs.mkdirSync(project)
  const git = (...args: string[]) => execFileSync('git', ['-C', project, ...args], { encoding: 'utf8' }).trim()
  const config = createDefaultConfig()
  config.reviewPolicy = { maxRounds: 1, allowPassAtMaxRoundsWithoutMediumOrHigh: false }
  const options = { config, catalog: discoverCatalog(true), workspace: workspace(project), focus: 'focus does not replace baseline', execute: async () => ({ stdout: reply(), stderr: '' }) }
  const spec = (run: CrReviewLaunchResult) => fs.readFileSync(path.join(run.reportDir, 'spec-codex.md'), 'utf8')
  const launch = (uiLocale?: 'en' | 'zh' | 'ja') => runMultiAgentReview({ ...options, uiLocale, clientRequestId: randomUUID() })
  const nonGitSpec = spec(launch())
  assert.match(nonGitSpec, /Review project source code, configuration, and tests/)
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
    assert.equal(roundGate(p, round, 0, 1, true), allow && round >= maxRounds ? 'passWithNotes' : 'pending')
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
  assert.match(bundledSkill, /Default baseline.*English/i)
  assert.match(bundledSkill, /Follow the active Orca client language/i)
  assert.match(bundledSkill, /first pass counts as round 1/i)
  assert.match(bundledSkill, /Missing reports keep the run incomplete/i)
  assert.match(bundledSkill, /unresolved Medium \/ High finding always blocks/i)
  assert.match(bundledSkill, /reaching or exceeding `maxRounds`/i)
  assert.match(bundledSkill, /allowPassAtMaxRoundsWithoutMediumOrHigh[\s\S]*`true`[\s\S]*Low \/ Info[\s\S]*`false`[\s\S]*explicitly confirmed by the user/i)
  assert.match(bundledSkill, /`expected`[\s\S]*`actual`[\s\S]*`failed`[\s\S]*preserve completed reports[\s\S]*explicit user authorization/i)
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
  const incomplete = getRunStatus(explicit.clientRequestId)!
  assert.equal(incomplete.selectionSource,'explicit')
  assert.deepEqual(incomplete.expected,['codex','pi']);assert.deepEqual(incomplete.actual,['pi']);assert.deepEqual(incomplete.failed,['codex'])
  fs.writeFileSync(incomplete.launched[1].reportPath,'existing report')
  assert.equal(getRunStatus(explicit.clientRequestId)!.reportsComplete,false)
  const substitute = { expected: 'codex' as const, actual: 'pi' as const, authorization: 'Explicitly authorized Pi as substitute' }
  const next = runMultiAgentReview({ ...options, clientRequestId: randomUUID(), selection: { authorizedSubstitutes:[substitute] } })
  await tick()
  const r=getRunStatus(next.clientRequestId)!
  assert.equal(r.selectionSource,'authorizedSubstitute');assert.deepEqual(r.expected,['codex']);assert.deepEqual(r.actual,['pi'])
  assert.deepEqual(r.authorizedSubstitutes,[substitute])
  assert.throws(()=>runMultiAgentReview({ ...options,clientRequestId:randomUUID(),selection:{authorizedSubstitutes:[{...substitute,authorization:''}]} }))
  assert.equal(fs.readFileSync(incomplete.launched[1].reportPath,'utf8'),'existing report')
  fs.writeFileSync(r.launched[0].reportPath,'substitute report')
  assert.equal(getRunStatus(next.clientRequestId)!.reportsComplete,true)
  fs.unlinkSync(r.launched[0].reportPath)
  assert.equal(getRunStatus(next.clientRequestId)!.reportsComplete,false)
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
  const r1Done = getRunStatus(r1.clientRequestId)!
  assert.equal(r1Done.launched[0].stage, 'reportReady')
  assert.equal(r1Done.launched[0].findings?.high, 1)
  assert.equal(r1Done.launched[0].findings?.medium, 2)
  assert.equal(r1Done.launched[0].findings?.blocking, 3)

  const r2 = runMultiAgentReview({ workspace: ws, config, catalog, clientRequestId: randomUUID(), dispatchMode: 'direct', execute: execOk })
  assert.equal(r2.round, 2)
  await tick()
  assert.ok(prompts[1].startsWith('[CR R2] '))
  fs.writeFileSync(r2.launched[0].reportPath, '<!-- reviewdock-summary {"round":2,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\n')
  const r2Done = getRunStatus(r2.clientRequestId)!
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
  assert.equal(getRunStatus(r1.clientRequestId)?.reportsComplete, true)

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
  // Touch Round 1 status check again (bumping Round 1 directory mtime via .status.lock) — Round 2 MUST still win!
  assert.ok(getRunStatus(r1.clientRequestId))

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
  const ws = workspace(dir)
  assert.equal(createDefaultConfig().reviewPolicy.allowDirectFixAndReReview, false)

  // 1. Single-agent direct-fix mode: spec allows working-tree fixes, strictly forbids commit/push, never triggers multi-agent fixer
  const singleCfg = createDefaultConfig()
  singleCfg.reviewers = ['codex']
  singleCfg.reviewPolicy.allowDirectFixAndReReview = true
  const singleCalls: string[][] = []
  const s1 = runMultiAgentReview({
    workspace: ws,
    config: singleCfg,
    catalog,
    clientRequestId: randomUUID(),
    dispatchMode: 'direct',
    now: new Date('2026-12-01T09:00:00.000Z'),
    execute: async (_bin, args) => {
      singleCalls.push(args)
      return { stdout: reply(), stderr: '' }
    }
  })
  await tick()
  const singleSpec = fs.readFileSync(path.join(s1.reportDir, 'spec-codex.md'), 'utf8')
  assert.ok(singleSpec.includes('Direct Fix & Verification Mode (Single Reviewer)'))
  assert.ok(singleSpec.includes('Never run `git commit`, `git push`'))
  assert.ok(singleCalls[0].join(' ').includes('code review & direct-fix spec'))
  fs.writeFileSync(s1.launched[0].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n')
  const s1Done = getRunStatus(s1.clientRequestId)!
  assert.equal(shouldTriggerMultiAgentFixHandoff(s1Done), null)
  assert.equal(clearWorkspaceRun(ws), true)

  // 2. Multi-agent direct fix & cross-review loop:
  //    Round 1 (codex + antigravity) stays strictly read-only -> sequential fixer (codex) -> automatic Round 2 cross-review (antigravity)
  const multiCfg = createDefaultConfig()
  multiCfg.reviewers = ['codex', 'antigravity']
  multiCfg.reviewPolicy.maxRounds = 3
  multiCfg.reviewPolicy.allowDirectFixAndReReview = true
  const launchedCalls: { bin: string; args: string[] }[] = []
  const agentLaunches = () => launchedCalls.filter(c => c.args[0] === 'agent' && c.args[1] === 'launch')
  const closeCalls = () => launchedCalls.filter(c => (c.args[0] === 'terminal' && c.args[1] === 'close') || (c.args[0] === 'orchestration' && c.args[1] === 'worker-release'))
  let sessionSeq = 0
  const execMock = async (bin: string, args: string[]) => {
    launchedCalls.push({ bin, args })
    if (args[0] === 'orchestration' && (args[1] === 'send' || args[1] === 'worker-release')) {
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

  const r1 = runMultiAgentReview({
    workspace: ws,
    config: multiCfg,
    catalog,
    clientRequestId: randomUUID(),
    dispatchMode: 'direct',
    now: new Date('2026-12-01T10:00:00.000Z'),
    execute: execMock
  })
  await tick()
  const r1CodexSpec = fs.readFileSync(path.join(r1.reportDir, 'spec-codex.md'), 'utf8')
  const r1AgSpec = fs.readFileSync(path.join(r1.reportDir, 'spec-antigravity.md'), 'utf8')
  assert.ok(r1CodexSpec.includes('Do not modify project files') && r1CodexSpec.includes('fix its own findings sequentially'))
  assert.ok(r1AgSpec.includes('Do not modify project files'))
  assert.equal(agentLaunches().length, 2)

  // Both Codex AND Antigravity find blocking defects -> queue = ['codex', 'antigravity']
  fs.writeFileSync(r1.launched[0].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":2,"medium":1,"low":0,"info":0} -->\n')
  fs.writeFileSync(r1.launched[1].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":0,"medium":1,"low":1,"info":0} -->\n')

  // Step 0: Advance loop -> persists summary doc, closes Round 1 audit sessions, builds queue ['codex', 'antigravity'], and launches codex FIRST
  const fixing0 = (await advanceAutoFixLoop({ run: r1, workspace: ws, config: multiCfg, catalog, uiLocale: 'zh', execute: execMock }))!
  assert.equal(fixing0.fixHandoff?.phase, 'fixing')
  assert.equal(fixing0.fixHandoff?.fixer, 'codex')
  assert.deepEqual(fixing0.fixHandoff?.queue?.map(s => [s.agent, s.phase]), [['codex', 'fixing'], ['antigravity', 'queued']])
  assert.deepEqual(fixing0.fixHandoff?.reReviewers, ['codex', 'antigravity'])
  assert.equal(fixing0.fixHandoff?.launchRef, 'orca_session_id:loop-3')
  assert.equal(agentLaunches().length, 3)
  assert.equal(closeCalls().length, 2)
  assert.ok(agentLaunches()[2].args.includes('codex') && agentLaunches()[2].args.join(' ').includes('[CR Fix R1]'))
  const codexFixSpec = fs.readFileSync(path.join(r1.reportDir, 'spec-fix-codex.md'), 'utf8')
  assert.ok(codexFixSpec.includes(r1.launched[0].reportPath) && !codexFixSpec.includes(r1.launched[1].reportPath))
  assert.ok(codexFixSpec.includes('Never run `git commit`, `git push`'))

  // Re-running advanceAutoFixLoop while codex is still fixing is idempotent (no double dispatch)
  const stillFixing0 = (await advanceAutoFixLoop({ run: fixing0, workspace: ws, config: multiCfg, catalog, uiLocale: 'zh', execute: execMock }))!
  assert.equal(stillFixing0.fixHandoff?.phase, 'fixing')
  assert.equal(agentLaunches().length, 3)

  // Parse fix summary helper
  assert.deepEqual(parseFixSummaryMarkdown('<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":3,"testsPassed":true} -->\nDone'), {
    status: 'fixed', filesChanged: 3, testsPassed: true
  })
  assert.equal(parseFixSummaryMarkdown('Status: blocked — cannot fix without schema migration').status, 'blocked')

  // Codex publishes fix-summary-codex.md -> closes codex fix tab and launches step 1 (antigravity fixes ONLY antigravity's own findings, with codex's fix summary as context!)
  fs.writeFileSync(fixing0.fixHandoff!.queue![0].reportPath, '<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":2,"testsPassed":true} -->\nCodex fixed its own findings.\n')
  const fixing1 = (await advanceAutoFixLoop({ run: fixing0, workspace: ws, config: multiCfg, catalog, uiLocale: 'zh', execute: execMock }))!
  assert.equal(fixing1.fixHandoff?.phase, 'fixing')
  assert.equal(fixing1.fixHandoff?.fixer, 'antigravity')
  assert.deepEqual(fixing1.fixHandoff?.queue?.map(s => [s.agent, s.phase]), [['codex', 'fixed'], ['antigravity', 'fixing']])
  assert.equal(agentLaunches().length, 4)
  assert.equal(closeCalls().length, 3)
  assert.ok(agentLaunches()[3].args.includes('antigravity') && agentLaunches()[3].args.join(' ').includes('[CR Fix R1]'))
  const agFixSpec = fs.readFileSync(path.join(r1.reportDir, 'spec-fix-antigravity.md'), 'utf8')
  assert.ok(agFixSpec.includes(r1.launched[1].reportPath) && agFixSpec.includes('Earlier Fixes Already Applied') && agFixSpec.includes('fix-summary-codex.md'))

  // Antigravity publishes fix-summary-antigravity.md -> closes antigravity fix tab & launches Round 2 mutual cross-review!
  fs.writeFileSync(fixing1.fixHandoff!.queue![1].reportPath, '<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":1,"testsPassed":true} -->\nAntigravity fixed its own findings.\n')
  const r2 = (await advanceAutoFixLoop({
    run: fixing1,
    workspace: ws,
    config: multiCfg,
    catalog,
    uiLocale: 'en',
    now: new Date('2026-12-01T10:15:00.000Z'),
    execute: execMock
  }))!
  await tick()
  assert.equal(r2.round, 2)
  assert.equal(r2.fixedBy, 'codex')
  assert.deepEqual(r2.fixedByAgents, ['codex', 'antigravity'])
  assert.equal(r2.previousRunId, r1.runId)
  assert.deepEqual(r2.expected, ['codex', 'antigravity'])
  assert.deepEqual(r2.originReviewers, ['codex', 'antigravity'])
  assert.equal(agentLaunches().length, 6)
  assert.equal(closeCalls().length, 4)
  // Codex cross-reviews Antigravity's fix; Antigravity cross-reviews Codex's fix!
  const r2CodexSpec = fs.readFileSync(path.join(r2.reportDir, 'spec-codex.md'), 'utf8')
  const r2AgSpec = fs.readFileSync(path.join(r2.reportDir, 'spec-antigravity.md'), 'utf8')
  assert.ok(r2CodexSpec.includes('Peer fixes to cross-review (applied by other reviewers): antigravity') && r2CodexSpec.includes('fix-summary-antigravity.md') && r2CodexSpec.includes('Do not modify project files'))
  assert.ok(r2AgSpec.includes('Peer fixes to cross-review (applied by other reviewers): codex') && r2AgSpec.includes('fix-summary-codex.md') && r2AgSpec.includes('Do not modify project files'))
  assert.equal(getRunStatus(r1.clientRequestId)?.fixHandoff?.phase, 'reReviewTriggered')
  assert.equal(latestWorkspaceRun(ws, 3)?.runId, r2.runId)

  // Round 2 passes cleanly -> writes Round 2 summary doc, closes Round 2 tabs, and terminates with zero additional fixers
  fs.writeFileSync(r2.launched[0].reportPath, '<!-- reviewdock-summary {"round":2,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nAll clear.\n')
  fs.writeFileSync(r2.launched[1].reportPath, '<!-- reviewdock-summary {"round":2,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nAll clear.\n')
  const r2Settled = (await advanceAutoFixLoop({ run: r2, workspace: ws, config: multiCfg, catalog, execute: execMock }))!
  assert.equal(r2Settled.reportsComplete, true)
  assert.equal(r2Settled.fixHandoff, undefined)
  assert.equal(agentLaunches().length, 6)
  assert.equal(closeCalls().length, 6)
  assert.ok(r2Settled.summaryDocPath && fs.existsSync(r2Settled.summaryDocPath))
  assert.ok(r2Settled.historyDocPath && fs.existsSync(r2Settled.historyDocPath))

  // 3. Asymmetric case: ONLY the second reviewer (antigravity) finds issues while codex passes ->
  //    ONLY antigravity self-fixes, then ONLY codex cross-reviews in Round 2!
  const rAsym = runMultiAgentReview({
    workspace: ws,
    config: multiCfg,
    catalog,
    clientRequestId: randomUUID(),
    dispatchMode: 'direct',
    resetRound: true,
    now: new Date('2026-12-01T10:30:00.000Z'),
    execute: execMock
  })
  await tick()
  fs.writeFileSync(rAsym.launched[0].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nClean.\n')
  fs.writeFileSync(rAsym.launched[1].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\nBug.\n')
  const asymFix = (await advanceAutoFixLoop({ run: rAsym, workspace: ws, config: multiCfg, catalog, uiLocale: 'en', execute: execMock }))!
  assert.equal(asymFix.fixHandoff?.fixer, 'antigravity')
  assert.deepEqual(asymFix.fixHandoff?.queue?.map(s => s.agent), ['antigravity'])
  assert.deepEqual(asymFix.fixHandoff?.reReviewers, ['codex'])
  fs.writeFileSync(asymFix.fixHandoff!.reportPath, '<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":1,"testsPassed":true} -->\nFixed.\n')
  const asymR2 = (await advanceAutoFixLoop({
    run: asymFix,
    workspace: ws,
    config: multiCfg,
    catalog,
    uiLocale: 'en',
    now: new Date('2026-12-01T10:40:00.000Z'),
    execute: execMock
  }))!
  await tick()
  assert.equal(asymR2.round, 2)
  assert.deepEqual(asymR2.expected, ['codex'])
  assert.deepEqual(asymR2.fixedByAgents, ['antigravity'])

  // 4. Stop during active fix phase messages active fixer and cancels remaining queued fixers (never triggers Round 2)
  const rStop = runMultiAgentReview({
    workspace: ws,
    config: multiCfg,
    catalog,
    clientRequestId: randomUUID(),
    dispatchMode: 'direct',
    resetRound: true,
    now: new Date('2026-12-01T11:00:00.000Z'),
    execute: execMock
  })
  await tick()
  fs.writeFileSync(rStop.launched[0].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n')
  fs.writeFileSync(rStop.launched[1].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":0,"medium":1,"low":0,"info":0} -->\n')
  const rStopFixing = (await advanceAutoFixLoop({ run: rStop, workspace: ws, config: multiCfg, catalog, uiLocale: 'zh', execute: execMock }))!
  assert.equal(rStopFixing.fixHandoff?.phase, 'fixing')
  const stoppedFix = await stopActiveReview({ run: rStopFixing, uiLocale: 'zh', execute: execMock })
  assert.deepEqual(stoppedFix.notified, ['codex'])
  assert.equal(stoppedFix.run.fixHandoff?.phase, 'stopped')
  assert.deepEqual(stoppedFix.run.fixHandoff?.queue?.map(s => s.phase), ['stopped', 'stopped'])
  assert.ok(stoppedFix.run.stopRequestedAt)
}))

test('post-review concise summary docs, idempotent HISTORY ledger, and safe terminal/chat session auto-close', async () => isolated(async dir => {
  const catalog = discoverCatalog(true)
  const proj = path.join(dir, 'proj')
  fs.mkdirSync(proj)
  const ws = workspace(proj)
  assert.equal(createDefaultConfig().reviewPolicy.autoCloseCompletedSessions, true)

  // 1. Default autoCloseCompletedSessions: true -> launches with --surface terminal, writes review-summary.md + LATEST-SUMMARY.md + HISTORY.md BEFORE closing term_* tabs!
  const cfg = createDefaultConfig()
  cfg.reviewers = ['codex', 'antigravity']
  const events: string[] = []
  let termSeq = 0
  const execMock = async (_bin: string, args: string[]) => {
    if (args[0] === 'agent' && args[1] === 'launch') {
      assert.ok(args.includes('--surface') && args[args.indexOf('--surface') + 1] === 'terminal')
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
  assert.equal(needsPostReviewFinalization(getRunStatus(run1.clientRequestId)), false)
  assert.equal(events.filter(e => e.startsWith('close:')).length, 0)

  fs.writeFileSync(
    run1.launched[0].reportPath,
    '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":1,"low":0,"info":0} -->\n\n- **[High]** `src/auth.ts:42` Missing signature check on callback\n- **[Medium]** `src/cache.ts:18` Unbounded map growth under burst\n'
  )
  fs.writeFileSync(
    run1.launched[1].reportPath,
    '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":1,"info":0} -->\n\n- **[Low]** `src/ui.ts:10` Minor copy typo\n'
  )
  assert.equal(needsPostReviewFinalization(getRunStatus(run1.clientRequestId)), true)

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

  // 3. Chat-only legacy handle with autoCloseCompletedSessions: true marks unsupportedChatSurface honestly without calling terminal close
  const chatCalls: string[][] = []
  const chatCfg = createDefaultConfig()
  chatCfg.reviewers = ['codex']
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
            outcome: { kind: 'structured', handle: 'structured-agent-session-legacy99' },
            prompt: { outcome: 'journaled' },
            operationId: 'op-chat'
          }
        }),
        stderr: ''
      }
    }
  })
  await tick()
  fs.writeFileSync(run3.launched[0].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nOK\n')
  const settledChat = (await finalizeRunLifecycle({
    run: run3,
    uiLocale: 'en',
    execute: async (_bin, args) => {
      chatCalls.push(args)
      return { stdout: JSON.stringify({ ok: true }), stderr: '' }
    }
  }))!
  assert.equal(chatCalls.length, 1, 'Never call terminal close on an unsupervised structured chat handle')
  assert.equal(settledChat.launched[0].sessionCloseStatus, 'unsupportedChatSurface')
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

  // 2. Unified Orca managed terminal launch for Codex + Devin -> both open --surface terminal, dedup findings, and auto-close tabs
  const cfg = createDefaultConfig()
  cfg.reviewers = ['codex', 'devin']
  cfg.reviewPolicy.allowDirectFixAndReReview = true
  cfg.reviewPolicy.autoCloseCompletedSessions = true
  const catalog = discoverCatalog(true)
  const recordedCalls: string[][] = []
  let handleSeq = 0
  const mockExec = async (_bin: string, args: string[]) => {
    recordedCalls.push(args)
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
    assert.ok(args.includes('--surface') && args[args.indexOf('--surface') + 1] === 'terminal')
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
  const settled = (await finalizeRunLifecycle({ run: getRunStatus(run.clientRequestId)!, uiLocale: 'en', execute: mockExec }))!
  assert.equal(settled.reportsComplete, true)
  assert.equal(settled.sessionsClosedCount, 2, 'Both Codex and Devin managed terminal tabs must auto-close')
  assert.equal(settled.dedupedFindings?.length, 2)
  assert.equal(settled.dedupedFindings?.[0].file, 'src/auth.ts')
  assert.equal(settled.dedupedFindings?.[0].severity, 'high')
  assert.deepEqual(settled.dedupedFindings?.[0].sources, ['codex', 'devin'])
  const summaryMd = fs.readFileSync(settled.summaryDocPath!, 'utf8')
  assert.ok(summaryMd.includes('Deduplicated Findings') && summaryMd.includes('src/auth.ts:2') && summaryMd.includes('codex, devin'))

  // 3. Managed-terminal self-fix step -> captures fix-codex.patch via throwaway GIT_INDEX_FILE, Undo reverses cleanly, conflict fails closed
  const fixingRun = (await advanceAutoFixLoop({ run: settled, workspace: ws, config: cfg, catalog, uiLocale: 'en', execute: mockExec }))!
  assert.equal(fixingRun.fixHandoff?.fixer, 'codex')
  assert.equal(fixingRun.fixHandoff?.phase, 'fixing')
  // Simulate Codex terminal editing src/auth.ts and writing fix-summary-codex.md
  fs.writeFileSync(path.join(proj, 'src', 'auth.ts'), 'export function check(tok: string, exp: number) {\n  return Boolean(tok) && exp > Date.now()\n}\n')
  fs.writeFileSync(fixingRun.fixHandoff!.reportPath, '<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":1,"testsPassed":true} -->\nFixed expiry check.\n')
  const afterFix = getRunStatus(run.clientRequestId)!
  const codexStep = afterFix.fixHandoff?.queue?.find(s => s.agent === 'codex')!
  assert.equal(codexStep.phase, 'fixed')
  assert.ok(codexStep.patchPath && fs.existsSync(codexStep.patchPath), 'Per-fixer patch file must be written on managed-terminal fix completion')
  assert.ok((codexStep.patchLines ?? 0) > 0)
  assert.equal(git('diff', '--cached', '--name-only'), '', 'Temporary GIT_INDEX_FILE must never mutate real .git/index')
  assert.equal(fs.readFileSync(path.join(proj, 'notes.txt'), 'utf8'), 'keep me dirty\n')

  // One-click Undo patch cleanly reverses Codex edits while preserving unrelated dirty notes.txt
  const undoRes = revertFixerPatch({ clientRequestId: run.clientRequestId, agent: 'codex', uiLocale: 'en' })
  assert.equal(undoRes.reverted, true)
  assert.ok(undoRes.run.fixHandoff?.queue?.find(s => s.agent === 'codex')?.revertedAt)
  assert.equal(fs.readFileSync(path.join(proj, 'src', 'auth.ts'), 'utf8'), 'export function check(tok: string) {\n  return Boolean(tok)\n}\n')
  assert.equal(fs.readFileSync(path.join(proj, 'notes.txt'), 'utf8'), 'keep me dirty\n')

  // Conflict fail-closed: reversing a patch that no longer applies cleanly refuses without corrupting files
  const conflictRun = getRunStatus(run.clientRequestId)!
  delete conflictRun.fixHandoff!.queue![0].revertedAt
  fs.writeFileSync(path.join(conflictRun.reportDir, 'run-meta.json'), JSON.stringify(conflictRun, null, 2))
  const conflictRes = revertFixerPatch({ clientRequestId: run.clientRequestId, agent: 'codex', uiLocale: 'en' })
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
  const status1 = getRunStatus(run1.clientRequestId)!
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
  const coordSpec = fs.readFileSync(status1.coordinator!.specPath, 'utf8')
  assert.ok(coordSpec.includes('orchestration run-create'))
  assert.ok(coordSpec.includes("orchestration worker-start --environment local --worktree current --agent codex --model 'gpt-6.2-astra' --effort 'high'"))
  assert.ok(coordSpec.includes('orchestration worker-start --environment local --worktree current --agent devin --spec-file'))
  assert.ok(!coordSpec.includes('--agent devin --model'), 'Devin orchestration launch omits --model flag and relies on agent.launch.before hook')
  assert.ok(coordSpec.includes('orca orchestration send --environment local --to dispatch:<dispatchId>'))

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
  const synced1 = getRunStatus(run1.clientRequestId)!
  assert.equal(synced1.coordinator?.orchestrationRunId, 'run_orch_999')
  assert.equal(synced1.launched[0].dispatchId, 'ctx_codex_1')
  assert.equal(synced1.launched[0].workerMode, 'structured')
  assert.equal(synced1.launched[1].dispatchId, 'ctx_devin_2')
  assert.equal(synced1.launched[1].workerMode, 'terminal')

  // Simulate both audit reports landing -> baseline cursor saved -> sequential self-fix summaries produce isolated patches
  fs.writeFileSync(synced1.launched[0].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n```reviewdock-findings\n[{"severity":"high","file":"src/a.ts","line":1,"title":"Bad value in a.ts"}]\n```\n')
  fs.writeFileSync(synced1.launched[1].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":0,"medium":1,"low":0,"info":0} -->\n```reviewdock-findings\n[{"severity":"medium","file":"src/b.ts","line":1,"title":"Bad value in b.ts"}]\n```\n')
  const audited1 = getRunStatus(run1.clientRequestId)!
  assert.equal(audited1.reportsComplete, true)
  assert.ok(fs.existsSync(path.join(audited1.reportDir, '.fix-tree-cursor.txt')))

  // Codex fixes src/a.ts -> incremental fix-codex.patch captured
  fs.writeFileSync(path.join(proj, 'src', 'a.ts'), 'export const a = 42\n')
  fs.writeFileSync(path.join(audited1.reportDir, 'fix-summary-codex.md'), '<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":1,"testsPassed":true} -->\nFixed a.ts\n')
  const afterCodexFix = getRunStatus(run1.clientRequestId)!
  const cStep = afterCodexFix.fixHandoff?.queue?.find(s => s.agent === 'codex')!
  assert.equal(cStep.phase, 'fixed')
  assert.ok(cStep.patchPath && fs.existsSync(cStep.patchPath))

  // Devin fixes src/b.ts -> independent incremental fix-devin.patch captured
  fs.writeFileSync(path.join(proj, 'src', 'b.ts'), 'export const b = 99\n')
  fs.writeFileSync(path.join(audited1.reportDir, 'fix-summary-devin.md'), '<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":1,"testsPassed":true} -->\nFixed b.ts\n')
  const afterDevinFix = getRunStatus(run1.clientRequestId)!
  const dStep = afterDevinFix.fixHandoff?.queue?.find(s => s.agent === 'devin')!
  assert.equal(dStep.phase, 'fixed')
  assert.ok(dStep.patchPath && fs.existsSync(dStep.patchPath))
  assert.equal(afterDevinFix.fixHandoff?.phase, 'fixApplied')

  // Undoing ONLY Codex reverts src/a.ts while keeping Devin's src/b.ts and user's dirty.txt intact!
  const undoCodex = revertFixerPatch({ clientRequestId: run1.clientRequestId, agent: 'codex', uiLocale: 'zh' })
  assert.equal(undoCodex.reverted, true)
  assert.equal(fs.readFileSync(path.join(proj, 'src', 'a.ts'), 'utf8'), 'export const a = 1\n')
  assert.equal(fs.readFileSync(path.join(proj, 'src', 'b.ts'), 'utf8'), 'export const b = 99\n')
  assert.equal(fs.readFileSync(path.join(proj, 'dirty.txt'), 'utf8'), 'user dirty file\n')

  // Finalization releases supervised workers and MUST NEVER close the user's reused focused terminal!
  const closed1 = (await finalizeRunLifecycle({ run: undoCodex.run, uiLocale: 'zh', execute: execFocused }))!
  assert.equal(calls1.filter(a => a[0] === 'terminal' && a[1] === 'close').length, 0, 'Must NEVER close reused user conversation')
  assert.equal(calls1.filter(a => a[0] === 'orchestration' && a[1] === 'worker-release').length, 2)
  assert.equal(closed1.sessionsClosedCount, 2)
  const summary1 = fs.readFileSync(closed1.summaryDocPath!, 'utf8')
  assert.ok(summary1.includes('复用当前对话') && summary1.includes('run_orch_999'))

  // 2. Plain empty shell (`~`) + native Chat open -> NEVER injects into empty shell; falls back to ONE Orca coordinator session honoring Chat/CLI preference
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
  const status2 = getRunStatus(run2.clientRequestId)!
  assert.equal(calls2.filter(a => a[0] === 'terminal' && a[1] === 'send').length, 0, 'Must NEVER send prompt into a plain empty shell')
  const launches2 = calls2.filter(a => a[0] === 'agent' && a[1] === 'launch')
  assert.equal(launches2.length, 1, 'Multi-agent fallback opens exactly ONE coordinator session')
  assert.equal(launches2[0].includes('--surface'), false, 'Coordinator launch respects user Chat/CLI preference without forcing --surface terminal')
  assert.equal(status2.coordinator?.strategy, 'launched-session')
  assert.equal(status2.coordinator?.reusedExisting, false)
  assert.equal(status2.coordinator?.note, 'native-chat-fallback')

  // 3. Stopping an orchestrated run with bound dispatchIds calls `orca orchestration worker-stop` cleanly
  fs.writeFileSync(path.join(status2.reportDir, 'dispatch-codex.out'), JSON.stringify({ ok: true, result: { dispatchId: 'ctx_stop_1', terminal: 'structworker_s1', mode: 'structured' } }))
  fs.writeFileSync(path.join(status2.reportDir, 'dispatch-devin.out'), JSON.stringify({ ok: true, result: { dispatchId: 'ctx_stop_2', terminal: 'term_s2', mode: 'terminal' } }))
  const readyToStop = getRunStatus(run2.clientRequestId)!
  const stopRes = await stopActiveReview({ run: readyToStop, uiLocale: 'en', execute: execChatFallback })
  assert.deepEqual(stopRes.aborted.sort(), ['codex', 'devin'])
  const workerStopCalls = calls2.filter(a => a[0] === 'orchestration' && a[1] === 'worker-stop')
  assert.equal(workerStopCalls.length, 2)
  assert.ok(buildCoordinatorSpecMarkdown(status2, cfg, catalog, 'en').includes('worker-start'))
}))
