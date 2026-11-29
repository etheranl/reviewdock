import * as fs from 'node:fs'
import * as path from 'node:path'
import * as os from 'node:os'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { createDefaultConfig, DEFAULT_AGENT_ORDER, formatStatusSummary, readConfigFile, writeConfig } from './config'
import { detectOrcaUiLocale, discoverCatalog, normalizeUiLocale, SUPPORTED_UI_LOCALES } from './catalog'
import { getRunStatus, parseLaunchReceipt, roundGate, runMultiAgentReview, selectWorkspace, validateProjectReviewPath, verifyWorkspace } from './review-runner'
import type { CrReviewLaunchResult } from './protocol'
import * as main from './worker'

async function isolated(job: (dir: string) => Promise<void>) {
  const dir = fs.mkdtempSync(path.join(process.cwd(), '.cr-fixture-'))
  const vars = { CR_MODEL_SWITCHER_CONFIG_PATH: path.join(dir, 'config.json'), CR_MODEL_SWITCHER_REPORTS_DIR: path.join(dir, '报告'),
    CR_MODEL_SWITCHER_SKIP_DISCOVERY: '1', CR_MODEL_SWITCHER_ORCA_BIN: path.join(dir, 'orca'), GIT_CEILING_DIRECTORIES: process.cwd() }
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

test('精确焦点、同名同分支、远端、截断与身份消失', async () => isolated(async dir => {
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
  await tick()
  assert.equal((await worker.request('cr.getRunStatus', request))!.launched[0].stage, 'sessionRequired')
  const secondKey = randomUUID()
  const reused = await worker.request('cr.runReview', { clientRequestId: secondKey, expectedRevision: confirmed.revision })
  assert.equal(reused.runId, res.runId)
  assert.equal((await worker.request('cr.getRunStatus', { clientRequestId: secondKey }))!.runId, res.runId)
  assert.equal((await worker.request('cr.getLatestRun'))!.runId, res.runId)
  assert.match(String(await worker.command('reviewdock.runReview')), new RegExp(res.runId))
  await worker.deactivate()
}))

test('全部八个代理的冻结请求、官方参数数组、回执与并发派发', async () => isolated(async dir => {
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
  catalog.agents.antigravity = [{ id: 'no-effort', label: '无档位', efforts: [] }]
  const calls: { bin: string; args: string[]; cwd: string }[] = []
  let release!: () => void
  const gate = new Promise<void>(ok => { release = ok })
  const run = runMultiAgentReview({ config, catalog, workspace: workspace(dir), clientRequestId: randomUUID(),
    execute: async (bin,args,cwd) => { calls.push({ bin,args,cwd }); await gate; return { stdout: bin === 'devin' ? '完整报告' : reply(), stderr: '' } } })
  assert.deepEqual(run.launched.map(x => x.status), Array(8).fill('pending'))
  await tick()
  assert.equal(calls.length, 7)
  const argsByAgent: Record<string, string[]> = {
    claude: ['--model', 'claude-opus-5-5', '--effort', 'high'], antigravity: ['--model', 'no-effort'],
    pi: ['--model', 'provider/m', '--effort', 'high'], cursor: ['--model', 'cursor-fast'], 'mimo-code': [], opencode: [] }
  for (const { bin,args,cwd } of calls) {
    assert.equal(cwd, fs.realpathSync(dir))
    if (bin === 'devin') assert.deepEqual(args, ['-p', '--permission-mode', 'auto', '--model', 'swe-high-lightning', '--prompt-file', path.join(run.reportDir, 'spec-devin.md')])
    else {
      const agent = args[args.indexOf('--agent') + 1]
      assert.deepEqual(args, ['agent', 'launch', '--environment', 'local', '--worktree', 'folder:fixture', '--agent', agent, ...argsByAgent[agent], '--prompt', '请读取并执行只读评审说明文件 ' + path.join(run.reportDir, 'spec-' + agent + '.md'), '--json'])
    }
  }
  release(); await tick()
  const done = getRunStatus(run.clientRequestId)!
  for (const item of done.launched) {
    assert.deepEqual(item.requested, config.agents[item.agent])
    assert.equal(item.effective.fast, undefined)
    assert.equal(item.effective.serviceTier, undefined)
    if (item.agent === 'codex') { assert.equal(item.stage, 'sessionRequired'); assert.deepEqual(item.effective, {}); continue }
    assert.equal(item.status, 'accepted')
    if (item.agent === 'devin') { assert.equal(item.stage, 'reportReady'); assert.equal(item.effective.speed, 'ultrafast'); continue }
    const params = argsByAgent[item.agent]
    assert.equal(item.effective.model, params.includes('--model') ? params[1] : undefined)
    assert.equal(item.effective.effort, params.includes('--effort') ? params[3] : undefined)
    assert.equal(item.launchRef, 'orca_session_id:fixture')
    assert.equal(item.operationId, 'operation-1')
  }
  assert.deepEqual(done.failed, ['codex']); assert.equal(done.actual.length, 7); assert.equal(done.reportsComplete, false)
  assert.equal(parseLaunchReceipt(reply('handed-to-terminal')).status, 'accepted')
  assert.equal(parseLaunchReceipt(reply('not-delivered')).status, 'unknown')
  assert.equal(parseLaunchReceipt('invalid').status, 'unknown')
  const codex = done.launched.find(x => x.agent === 'codex')!
  assert.deepEqual(codex.chatLaunch!.args, ['start','--project-dir',fs.realpathSync(dir),'--worktree','folder:fixture','--project','中文项目',
    '--target','项目','--change','中文项目 项目源码与配置变更','--spec-file',path.join(run.reportDir,'spec-codex.md'),'--model','chosen','--effort','high','--json'])
  const session = { ok: true, policyVersion: 2, cwd: fs.realpathSync(dir), selector: 'folder:fixture', model: 'changed', effort: 'high',
    dispatchId: 'ctx_fixture', codexThreadId: 'thread_fixture', titleVerification: { ok: true } }
  const file = path.join(run.reportDir,'codex-chat-receipt.json')
  fs.writeFileSync(file,JSON.stringify(session))
  assert.equal(getRunStatus(run.clientRequestId)!.launched.find(x=>x.agent==='codex')!.status, 'unknown')
  fs.writeFileSync(file,JSON.stringify({ ...session, model: 'chosen' }))
  const resumed = getRunStatus(run.clientRequestId)!.launched.find(x=>x.agent==='codex')!
  assert.equal(resumed.dispatchId, 'ctx_fixture');assert.equal(resumed.status, 'accepted')
  assert.deepEqual(resumed.effective, { model: 'chosen', effort: 'high' })
  const terminal = parseLaunchReceipt('{"ok":true,"result":{"terminal":{"handle":"term_1"}}}', 'terminal')
  assert.equal(terminal.stage, 'terminalCreated'); assert.equal(terminal.launchRef, 'term_1'); assert.equal(terminal.status, 'unknown')
}))

test('同秒碰撞、幂等、取消、部分失败、超时和报告写入失败', async () => isolated(async dir => {
  const config = createDefaultConfig(), catalog = discoverCatalog(true)
  config.reviewers = ['devin', 'claude']
  let submissions = 0
  const options = { config, catalog, workspace: workspace(dir), clientRequestId: randomUUID(), now: new Date(0),
    execute: async (bin: string) => { submissions++
      if (bin === 'devin') throw Object.assign(Error('登录失败'), { code: 1, stderr: 'Not logged in' })
      throw Object.assign(Error('超时'), { killed: true, stdout: '{"ok":false,"error":{"details":{"operationId":"orig","recoveryCommand":"query orig"}}}' })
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
  assert.match(prior.launched[0].error!, /devin auth login/)
  assert.equal(prior.launched[1].status, 'unknown'); assert.equal(prior.launched[1].operationId, 'orig')
  assert.equal(prior.launched[1].recovery, 'query orig')
  assert.deepEqual(getRunStatus(two.clientRequestId)!.launched.map(x => x.status), ['cancelled','cancelled'])
  for (const project of ['.', '..', '../x', 'a/b', 'a\\b']) assert.throws(() => runMultiAgentReview({ ...options, clientRequestId: randomUUID(), workspace: { ...options.workspace, project } }))
  const afterSubmit = new AbortController()
  let finish!: () => void
  const wait = new Promise<void>(ok => { finish = ok })
  const third = runMultiAgentReview({ ...options, clientRequestId: randomUUID(), signal: afterSubmit.signal,
    execute: async bin => { await wait; return { stdout: bin === 'devin' ? '新报告' : reply('not-delivered'), stderr: '' } } })
  await tick(); afterSubmit.abort()
  fs.writeFileSync(third.launched[0].reportPath, '原报告')
  finish(); await tick()
  const thirdStatus = getRunStatus(third.clientRequestId)!
  assert.match(thirdStatus.launched[0].error!, /报告写入失败/)
  assert.equal(fs.readFileSync(third.launched[0].reportPath, 'utf8'), '原报告')
  const stale = JSON.parse(fs.readFileSync(path.join(two.reportDir, 'run-meta.json'),'utf8'))
  Object.assign(stale, { ownerPid: 2147483646, dispatchSettled: false })
  Object.assign(stale.launched[0], { status: 'pending', stage: 'queued' })
  Object.assign(stale.launched[1], { status: 'unknown', stage: 'submitting' })
  fs.writeFileSync(path.join(two.reportDir, 'run-meta.json'),JSON.stringify(stale))
  const restarted = getRunStatus(two.clientRequestId)!
  assert.deepEqual(restarted.launched.map(x => x.status), ['cancelled','unknown'])
  assert.equal(submissions,2)
  assert.equal(thirdStatus.launched[1].status, 'unknown'); assert.equal(thirdStatus.launched[1].launchRef, 'orca_session_id:fixture')
  fs.writeFileSync(third.launched[1].reportPath, '完整报告')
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

test('配置损坏、权限、锁冲突和自定义预设往返', async () => isolated(async dir => {
  const file = process.env.CR_MODEL_SWITCHER_CONFIG_PATH!
  const config = createDefaultConfig()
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

test('Git 多提交、工作树、非 Git 基础范围及门禁情景', async () => isolated(async dir => {
  const project = path.join(dir, '项目'); fs.mkdirSync(project)
  const git = (...args: string[]) => execFileSync('git', ['-C', project, ...args], { encoding: 'utf8' }).trim()
  const config = createDefaultConfig()
  config.reviewPolicy = { maxRounds: 1, allowPassAtMaxRoundsWithoutMediumOrHigh: false }
  const options = { config, catalog: discoverCatalog(true), workspace: workspace(project), focus: '重点不覆盖范围' }
  const spec = (run: CrReviewLaunchResult) => fs.readFileSync(path.join(run.reportDir, 'spec-codex.md'), 'utf8')
  const launch = () => runMultiAgentReview({ ...options, clientRequestId: randomUUID() })
  assert.match(spec(launch()), /项目源码、配置和测试/)
  git('init', '-b', 'main')
  const commit = (msg: string) => { git('-c','user.name=测试','-c','user.email=test@example.invalid','-c','commit.gpgsign=false','commit','--allow-empty','-m',msg) }
  commit('基线'); const base = git('rev-parse','HEAD'); git('switch','-qc','feature'); commit('一'); commit('二')
  const head = git('rev-parse','HEAD')
  assert.ok(spec(launch()).includes(base + '..' + head))
  fs.writeFileSync(path.join(project,'dirty.txt'), '变更')
  const md = spec(launch())
  for (const s of ['?? dirty.txt','基础评审范围','补充审阅重点','重点不覆盖范围','明确确认']) assert.ok(md.includes(s))
  await tick()
  for (const allow of [false,true]) for (const round of [1,2,3]) for (const maxRounds of [1,2]) {
    const p = { maxRounds, allowPassAtMaxRoundsWithoutMediumOrHigh: allow }
    assert.equal(roundGate(p, round, 0, 1, true), allow && round >= maxRounds ? 'passWithNotes' : 'pending')
    assert.equal(roundGate(p, round, 1, 0, true, true), 'blocked')
    assert.equal(roundGate(p, round, 0, 0, false), 'blocked')
    assert.equal(roundGate(p, round, 0, 0, true), 'pass')
  }
}))

test('目录逐条容错、来源和总读取上限', async () => isolated(async dir => {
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

test('语言列表与 Orca 11 种界面语言对齐，默认读取 Orca profile-state.db 且兼容旧中文配置', async () => isolated(async dir => {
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
}))

test('内置 /cr 技能门禁一致，主线对齐、压缩和变基合入保留可核对证据', async () => isolated(async dir => {
  const bundledSkill = fs.readFileSync(path.resolve(process.cwd(), 'skills', 'cr', 'SKILL.md'), 'utf8')
  assert.match(bundledSkill, /首轮计为第 1 轮/)
  assert.match(bundledSkill, /缺报告时保持未完成/)
  assert.match(bundledSkill, /未决 Medium \/ High.*阻断/)
  assert.match(bundledSkill, /达到或超过.*`maxRounds`/)
  assert.match(bundledSkill, /allowPassAtMaxRoundsWithoutMediumOrHigh.*`true`[\s\S]*列出低优项[\s\S]*`false`[\s\S]*清零或由用户明确确认/)
  assert.match(bundledSkill, /`expected`[\s\S]*`actual`[\s\S]*`failed`[\s\S]*保留其他已完成代理的报告[\s\S]*明确授权/)
  const git = (...args: string[]) => execFileSync('git',['-C',dir,'-c','user.name=测试','-c','user.email=test@example.invalid','-c','commit.gpgsign=false',...args],
    { encoding:'utf8',stdio:['ignore','pipe','pipe'],env:{...process.env,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:os.devNull,GIT_EDITOR:'true',GIT_SEQUENCE_EDITOR:'true'} }).trim()
  const write = (p:string,value:string) => fs.writeFileSync(path.join(dir,p),value+'\n')
  git('init','-b','main');write('内容','基线');git('add','.');git('commit','-m','基线')
  const base=git('rev-parse','HEAD')
  git('switch','-c','feature');write('内容','功能一');git('commit','-am','第一项');write('第二项','功能二');git('add','.');git('commit','-m','第二项')
  const source=git('rev-parse','HEAD'), reviewedTree=git('rev-parse','HEAD^{tree}')
  const patch=(a:string,b:string)=>git('diff','--full-index','--binary',a,b)
  const reviewed=patch(base,source)
  git('switch','main');git('merge','--squash','feature');git('commit','-m','压缩合入')
  const target=git('rev-parse','HEAD')
  assert.throws(()=>git('merge-base','--is-ancestor',source,target))
  assert.equal(git('rev-parse','HEAD^{tree}'),reviewedTree)
  assert.equal(patch(base,target),reviewed)
  git('switch','-c','rebased',base);write('旁支','上游');git('add','.');git('commit','-m','上游')
  const updated=git('rev-parse','HEAD')
  for (const commit of git('rev-list','--reverse',base+'..'+source).split('\n')) git('cherry-pick',commit)
  assert.throws(()=>git('merge-base','--is-ancestor',source,'HEAD'))
  assert.equal(patch(updated,'HEAD'),reviewed)
  git('switch','feature');write('遗留','新增');git('add','.');git('commit','-m','合入后新增')
  assert.notEqual(git('rev-parse','HEAD'),source)
  git('switch','-c','冲突基线',base);write('内容','主线新内容');git('commit','-am','主线更新')
  const conflictBase=git('rev-parse','HEAD')
  git('switch','-c','复核',source)
  assert.throws(()=>git('rebase',conflictBase))
  write('内容','解决冲突后的新内容');git('add','内容');git('-c','core.editor=true','rebase','--continue')
  assert.notEqual(git('rev-parse','HEAD^{tree}'),reviewedTree)
  assert.notEqual(patch(conflictBase,'HEAD'),reviewed)
  git('switch','冲突基线');git('merge','--ff-only','复核');git('merge-base','--is-ancestor','复核','HEAD')
}))

test('点名代理、已授权替补、未获授权和缺报告', async () => isolated(async dir => {
  const options = { workspace: workspace(dir), config: createDefaultConfig(), catalog: discoverCatalog(true),
    execute: async () => ({ stdout: reply(), stderr: '' }) }
  const explicit = runMultiAgentReview({ ...options, clientRequestId: randomUUID(), selection: { reviewers: ['codex','pi'] } })
  await tick()
  const incomplete = getRunStatus(explicit.clientRequestId)!
  assert.equal(incomplete.selectionSource,'explicit')
  assert.deepEqual(incomplete.expected,['codex','pi']);assert.deepEqual(incomplete.actual,['pi']);assert.deepEqual(incomplete.failed,['codex'])
  fs.writeFileSync(incomplete.launched[1].reportPath,'保留原报告')
  assert.equal(getRunStatus(explicit.clientRequestId)!.reportsComplete,false)
  const substitute = { expected: 'codex' as const, actual: 'pi' as const, authorization: '本次明确指定 Pi 为替补' }
  const next = runMultiAgentReview({ ...options, clientRequestId: randomUUID(), selection: { authorizedSubstitutes:[substitute] } })
  await tick()
  const r=getRunStatus(next.clientRequestId)!
  assert.equal(r.selectionSource,'authorizedSubstitute');assert.deepEqual(r.expected,['codex']);assert.deepEqual(r.actual,['pi'])
  assert.deepEqual(r.authorizedSubstitutes,[substitute])
  assert.throws(()=>runMultiAgentReview({ ...options,clientRequestId:randomUUID(),selection:{authorizedSubstitutes:[{...substitute,authorization:''}]} }))
  assert.equal(fs.readFileSync(incomplete.launched[1].reportPath,'utf8'),'保留原报告')
  fs.writeFileSync(r.launched[0].reportPath,'替补报告')
  assert.equal(getRunStatus(next.clientRequestId)!.reportsComplete,true)
  fs.unlinkSync(r.launched[0].reportPath)
  assert.equal(getRunStatus(next.clientRequestId)!.reportsComplete,false)
}))
