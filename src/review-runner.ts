import { execFile, execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { promisify } from 'node:util'
import { DEFAULT_AGENT_ORDER, inferSpeedFromModelId } from './config'
import type {
  AgentId,
  CrCatalog,
  CrConfig,
  CrReviewAgentLaunchResult as AgentResult,
  CrReviewLaunchResult as Run,
  CrReviewPolicy,
  LaunchCapability,
  LaunchSettings,
  ReviewerSelection,
  SupportedUiLocale
} from './protocol'

const exec = promisify(execFile)

export const REPORT_LANGUAGE_NAMES: Record<SupportedUiLocale, string> = {
  en: 'English',
  zh: 'Simplified Chinese (简体中文)',
  'zh-Hant': 'Traditional Chinese (繁體中文)',
  ko: 'Korean (한국어)',
  ja: 'Japanese (日本語)',
  es: 'Spanish (Español)',
  fr: 'French (Français)',
  pt: 'Portuguese (Português)',
  ru: 'Russian (Русский)',
  tr: 'Turkish (Türkçe)',
  de: 'German (Deutsch)'
}

export type FocusedWorkspaceInfo = {
  workspaceId: string; path: string; displayName: string; project: string; branch: string
  kind: 'folder' | 'worktree'; hostId: string
}
const orcaAgent = (effort: boolean): LaunchCapability => ({ route: 'agent', model: true, effort, variant: true, fast: false, serviceTier: false })
export const launchCapabilities: Record<AgentId, LaunchCapability> = {
  codex: { route: 'chat', model: true, effort: true, variant: false, fast: false, serviceTier: false },
  devin: { route: 'cli', model: true, effort: false, variant: true, fast: false, serviceTier: false },
  claude: orcaAgent(true), antigravity: orcaAgent(true), pi: orcaAgent(true),
  cursor: orcaAgent(false), opencode: orcaAgent(false),
  'mimo-code': { route: 'agent', model: false, effort: false, variant: false, fast: false, serviceTier: false }
}

export function resolveOrcaCliBin() {
  return process.env.CR_MODEL_SWITCHER_ORCA_BIN || process.env.ORCA_CLI_COMMAND ||
    (fs.existsSync('/Applications/Orca.app/Contents/Resources/bin/orca') ? '/Applications/Orca.app/Contents/Resources/bin/orca' : 'orca')
}

function sameFile(a: fs.Stats, b: fs.Stats) { return a.dev === b.dev && a.ino === b.ino }

export function validateProjectReviewPath(raw: string, botHomes: string[] = []): { ok: true; resolved: string } | { ok: false; reason: string } {
  try {
    if (!path.isAbsolute(raw)) throw Error('Target path must be an absolute directory')
    const resolved = fs.realpathSync(raw)
    const target = fs.statSync(resolved)
    if (!target.isDirectory()) throw Error('Target path must be a directory')
    const home = os.homedir()
    if (sameFile(target, fs.statSync(home)) || resolved === path.parse(resolved).root) throw Error('Select a specific project directory')
    const blocked = ['/tmp', '/var/tmp', '/var/folders', path.join(home, '.orca/bots'), path.join(home, '.codex'), path.join(home, 'orca/workspaces'), ...botHomes]
    const roots = blocked.map(p => fs.statSync(p, { throwIfNoEntry: false })).filter((s): s is fs.Stats => !!s)
    for (let p = resolved; p !== path.dirname(p); p = path.dirname(p)) {
      const parent = fs.statSync(p)
      if (roots.some(root => sameFile(root, parent))) throw Error('Target lies inside a temporary directory, internal workspace, or Bot Home')
    }
    return { ok: true, resolved }
  } catch (err) { return { ok: false, reason: String(err) } }
}

type WorkspaceRow = { id: string; name: string; path: string; kind: 'folder' | 'worktree'; hostId: string | null; project?: string | null; branch: string | null }
export function selectWorkspace(ctx: { workspaceId?: string; displayName: string; branch: string }, list: { workspaces: WorkspaceRow[]; truncated: boolean }): FocusedWorkspaceInfo {
  const matches = list.workspaces.filter(w => ctx.workspaceId ? w.id === ctx.workspaceId :
    ctx.displayName && w.name === ctx.displayName && (w.branch || '') === ctx.branch)
  if (list.truncated || matches.length !== 1) throw Error('Could not uniquely identify the focused workspace. Please select a project again.')
  const w = matches[0]
  if (!w.id || !w.path || (w.hostId !== 'local' && !(w.hostId === null && w.kind === 'folder'))) throw Error('Please select a local project workspace')
  return { workspaceId: w.id, hostId: 'local', kind: w.kind, path: w.path, displayName: w.name, project: w.project || w.name, branch: w.branch || '' }
}

type MetaRow = { worktreeId: string; workspaceKind: string; path: string; hostId: string; repo?: string; botHome?: boolean; bot?: string; address?: { worktree?: string } }
export async function verifyWorkspace(w: FocusedWorkspaceInfo): Promise<FocusedWorkspaceInfo> {
  const cli = resolveOrcaCliBin()
  const query = async (args: string[]) => {
    const out = await exec(cli, ['worktree', ...args, '--environment', 'local', '--json'], { timeout: 8000, maxBuffer: 16 * 1024 * 1024 })
    const reply = JSON.parse(out.stdout)
    if (reply.ok !== true) throw Error('Orca could not verify the target workspace')
    return reply.result
  }
  const [show, list] = await Promise.all([query(['show', '--worktree', w.workspaceId]), query(['ps', '--limit', '1000'])])
  const actual = show.worktree
  if (list.truncated || !Array.isArray(list.worktrees) || !actual?.id || actual.hostId !== 'local') throw Error('Workspace metadata is incomplete or host does not match')
  const rows: MetaRow[] = list.worktrees
  const match = rows.filter(r => r.worktreeId === actual.id && r.hostId === w.hostId)
  const identityMatches = w.workspaceId.startsWith('identity:') ? match[0]?.address?.worktree === w.workspaceId :
    actual.id === w.workspaceId.replace(/^id:/, '')
  if (!identityMatches) throw Error('Host returned a different workspace identity')
  const bot = (r: MetaRow) => r.botHome === true || !!r.bot || r.workspaceKind === 'folder-workspace' && r.repo === 'Bots'
  if (match.length !== 1 || match[0].workspaceKind !== (w.kind === 'folder' ? 'folder-workspace' : 'git') || bot(match[0])) throw Error('Workspace identity changed or points to a Bot Home')
  const valid = validateProjectReviewPath(w.path, rows.filter(r => r.hostId === 'local' && bot(r)).map(r => r.path))
  if (!valid.ok) throw Error(valid.reason)
  for (const candidate of [actual.path, match[0].path]) {
    if (!path.isAbsolute(candidate) || !sameFile(fs.statSync(valid.resolved), fs.statSync(candidate))) throw Error('Workspace directory changed during verification')
  }
  return { ...w, path: valid.resolved }
}

export function roundGate(policy: CrReviewPolicy, round: number, mediumOrHigh: number, low: number, complete: boolean, ownerApproved = false) {
  if (!complete || mediumOrHigh > 0) return 'blocked'
  if (!low) return 'pass'
  if (round >= policy.maxRounds && (policy.allowPassAtMaxRoundsWithoutMediumOrHigh || ownerApproved)) return 'passWithNotes'
  return 'pending'
}

function gitScope(dir: string) {
  const git = (...args: string[]) => execFileSync('git', ['--no-optional-locks', '-C', dir, ...args], { encoding: 'utf8', timeout: 3000, env: { ...process.env, LC_ALL: 'C' }, stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  try { git('rev-parse', '--git-dir') } catch (err) {
    if (!String((err as { stderr?: string }).stderr).includes('not a git repository')) throw err
    return `Review project source code, configuration, and tests inside ${dir}. Skip generated artifacts, dependency caches, and symlinks pointing outside the directory.`
  }
  const ref = (...args: string[]) => { try { return git(...args) } catch { return '' } }
  const head = ref('rev-parse', '--verify', 'HEAD')
  const refs = [ref('symbolic-ref', '--short', 'refs/remotes/origin/HEAD'), 'origin/main', 'main', 'origin/master', 'master']
  const baseline = head && refs.find(name => name && ref('rev-parse', '--verify', name + '^{commit}'))
  const base = baseline ? git('merge-base', head, baseline) : ''
  return [
    `Current HEAD: ${head || 'no commits yet'}`,
    base
      ? `Baseline: ${baseline} (merge-base ${base}). Review all commits and the net diff in ${base}..${head}.`
      : 'No mainline baseline detected; review all reachable commits on the current branch.',
    'Include staged, unstaged, and untracked project files.',
    git('status', '--short')
  ].join('\n')
}

export function buildReviewSpecMarkdown(agent: AgentId, run: Run, scope: string, report: string, uiLocale: SupportedUiLocale = 'en') {
  const reportLang = REPORT_LANGUAGE_NAMES[uiLocale] ?? REPORT_LANGUAGE_NAMES.en
  return [
    `# ${agent} Independent Read-Only Code Review`,
    `Project directory: ${run.workspacePath}`,
    `Expected reviewers: ${run.expected.join(', ')}`,
    '## Baseline Review Scope',
    scope,
    '## Additional Focus Notes',
    run.focus || 'None',
    `Do not modify project files, commit, push, or switch branches. Write the report in ${reportLang} (matching the active Orca client language). Include verdict, severity, file/line locations, and verification steps.`,
    'Any unresolved Medium / High finding blocks every round. Keep the run incomplete if any expected report is missing; substituting a reviewer requires explicit user authorization.',
    `Max rounds: ${run.maxRounds}. ` + (
      roundGate(run, run.maxRounds, 0, 1, true) === 'passWithNotes'
        ? 'At or above the round limit with no unresolved Medium / High findings, pass without blocking and list remaining Low / Info items.'
        : 'At or above the round limit, remaining items must still be resolved or explicitly confirmed by the user.'
    ),
    agent === 'devin'
      ? 'Write the complete report to stdout. The parent process saves the report file.'
      : `Write to a temporary file in the same directory first, then publish atomically via exclusive hard link to ${report}. Preserve any existing target file.`,
    ''
  ].join('\n\n')
}

function segment(value: string) {
  if (!value.trim() || value === '.' || value === '..' || /[/\\\x00-\x1f]/.test(value)) throw Error('Invalid path segment')
  return value
}
const digest = (v: string) => createHash('sha256').update(v).digest('hex')
const reportsRoot = () => path.resolve(process.env.CR_MODEL_SWITCHER_REPORTS_DIR || path.join(os.homedir(), '.orca/cr-reports'))
function safeDir(parent: string, name: string, create: boolean) {
  const dir = path.join(parent, segment(name))
  if (create) {
    try { fs.mkdirSync(dir, { mode: 0o700, recursive: false }) } catch (err) { if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err }
  }
  if (!fs.lstatSync(dir).isDirectory() || fs.realpathSync(dir) !== dir) throw Error('Report directory contains a symlink or is invalid')
  return dir
}
function rootDir(create: boolean) {
  const base = reportsRoot()
  if (create) fs.mkdirSync(base, { recursive: true, mode: 0o700 })
  if (!fs.lstatSync(base).isDirectory()) throw Error('Report root directory cannot be a symlink')
  return fs.realpathSync(base)
}
function workspaceKey(w: FocusedWorkspaceInfo) {
  return digest(JSON.stringify([w.hostId, w.kind, w.workspaceId, fs.realpathSync(w.path)]))
}

export function latestWorkspaceRun(w: FocusedWorkspaceInfo): Run | null {
  let pointer
  try {
    pointer = readJson(path.join(safeDir(rootDir(false), '.workspaces', false), workspaceKey(w) + '.json'))
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
  return getRunStatus(pointer.clientRequestId)
}

function requestKey(id: string) {
  if (!/^[a-zA-Z0-9_-]{12,100}$/.test(id)) throw Error('Invalid request identifier format')
  return digest(id) + '.json'
}
function readJson(file: string) {
  if (!fs.lstatSync(file).isFile()) throw Error('Run record is not a regular file')
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}
function summarize(run: Run) {
  run.actual = run.launched.filter(x => x.status === 'accepted').map(x => x.agent)
  run.failed = run.launched.filter(x => x.status === 'failed' || x.status === 'cancelled').map(x => x.agent)
  run.reportsComplete = run.launched.every(x => x.stage === 'reportReady')
  return run
}
export function getRunStatus(clientRequestId: string): Run | null {
  const key = requestKey(clientRequestId)
  let index
  try { index = readJson(path.join(safeDir(rootDir(false), '.requests', false), key)) }
  catch (err) { if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null; throw err }
  const dir = safeDir(safeDir(rootDir(false), index.projectKey, false), index.runId, false)
  const run: Run = readJson(path.join(dir, 'run-meta.json'))
  if (run.clientRequestId !== index.clientRequestId || run.reportDir !== dir || run.runId !== index.runId) throw Error('Run record verification failed')
  let stopped = false
  if (!run.dispatchSettled) {
    try { process.kill(run.ownerPid, 0) } catch (err) { stopped = (err as NodeJS.ErrnoException).code === 'ESRCH' }
    if (!stopped) return run
  }
  // Dispatcher has finished writing; subsequent queries only reconcile existing evidence without re-launching agents.
  const lock = path.join(dir, '.status.lock')
  let fd: number
  try { fd = fs.openSync(lock, 'wx', 0o600) } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return run
    throw err
  }
  try {
    const current: Run = readJson(path.join(dir, 'run-meta.json'))
    let changed = !current.dispatchSettled
    for (const item of current.launched) {
      if (stopped && item.status === 'pending') {
        item.status = 'cancelled'
        item.error = 'Plugin worker exited before submitting this reviewer'
        changed = true
      }
      if (stopped && item.status === 'unknown') {
        const receipt = path.join(dir, 'receipt-' + item.agent + '.json')
        if (fs.lstatSync(receipt, { throwIfNoEntry: false })?.isFile()) {
          const evidence = readJson(receipt)
          if (item.agent !== 'devin') Object.assign(item, parseLaunchReceipt(evidence.stdout || evidence.stderr))
          else if (evidence.exitCode === 0 && evidence.stdout?.trim() &&
            fs.lstatSync(item.reportPath, { throwIfNoEntry: false })?.isFile() && fs.readFileSync(item.reportPath, 'utf8') === evidence.stdout) {
            Object.assign(item, { status: 'accepted', stage: 'reportReady', exitCode: 0 })
          }
        }
      }
      if (item.agent === 'codex' && item.chatLaunch && (item.stage === 'sessionRequired' || item.stage === 'submitting')) {
        const file = path.join(dir, 'codex-chat-receipt.json')
        if (fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) {
          const receipt = readJson(file)
          const frozen = item.chatLaunch.settings
          const verified = receipt.ok === true && receipt.policyVersion === 2 && receipt.selector === current.workspaceId &&
            receipt.cwd === current.workspacePath && receipt.model === (frozen.model ?? null) && receipt.effort === (frozen.effort ?? null) &&
            typeof receipt.dispatchId === 'string' && !!receipt.dispatchId && !!receipt.codexThreadId && !!receipt.titleVerification
          Object.assign(item, { status: verified ? 'accepted' : 'unknown', stage: verified ? 'promptDelivered' : 'submitting',
            effective: { ...(receipt.model ? { model: receipt.model } : {}), ...(receipt.effort ? { effort: receipt.effort } : {}) },
            dispatchId: receipt.dispatchId, launchRef: receipt.codexThreadId,
            error: verified ? undefined : 'Chat receipt does not match frozen settings or workspace. Check the original dispatch.' })
          changed = true
          if (!verified) continue
        } else if (item.status === 'failed' && fs.lstatSync(path.join(dir, 'codex-chat.claim'), { throwIfNoEntry: false })) {
          Object.assign(item, { status: 'unknown', stage: 'submitting', error: 'Coordinator session claimed this run. Check the original dispatch.' })
          changed = true
        } else continue
      }
      if (!['accepted', 'unknown'].includes(item.status)) continue
      const info = fs.lstatSync(item.reportPath, { throwIfNoEntry: false })
      const available = info?.isFile() && info.size > 0
      if (item.stage === 'reportReady' && !available) {
        item.stage = item.agent === 'devin' ? 'cliExited' : 'promptDelivered'
        changed = true
      } else if (item.stage !== 'reportReady' && available && (item.agent !== 'devin' || item.exitCode === 0)) {
        item.status = 'accepted'
        item.stage = 'reportReady'
        changed = true
      }
    }
    if (changed) {
      current.dispatchSettled = true
      saveRun(current)
    }
    return current
  } finally { fs.closeSync(fd); fs.unlinkSync(lock) }
}

export function reuseRunRequest(clientRequestId: string, previous: Run) {
  const index = safeDir(rootDir(false), '.requests', false)
  try { fs.linkSync(path.join(index, requestKey(previous.clientRequestId)), path.join(index, requestKey(clientRequestId))) }
  catch (err) { if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err }
  const registered = getRunStatus(clientRequestId)
  if (!registered) throw Error('Registered request not found')
  return registered
}

function saveRun(run: Run) {
  if (fs.realpathSync(run.reportDir) !== run.reportDir) throw Error('Report directory identity changed')
  summarize(run)
  run.revision++
  const meta = path.join(run.reportDir, 'run-meta.json')
  const tmp = meta + '.' + randomUUID()
  fs.writeFileSync(tmp, JSON.stringify(run, null, 2), { flag: 'wx', mode: 0o600 })
  fs.renameSync(tmp, meta)
}

function launchSettings(agent: AgentId, config: CrConfig, catalog: CrCatalog): LaunchSettings {
  const choice = config.agents[agent]
  if (!launchCapabilities[agent].model || choice.model === 'default') return {}
  const effective: LaunchSettings = { model: choice.model }
  const model = agent !== 'devin' && catalog.agents[agent].find(m => m.id === choice.model || m.speeds?.some(s => s.modelId === choice.model))
  if (launchCapabilities[agent].effort && 'effort' in choice && choice.effort && (!model || model.efforts.includes(choice.effort))) effective.effort = choice.effort
  const variant = launchCapabilities[agent].variant && inferSpeedFromModelId(choice.model)
  if (variant) effective.speed = variant
  return effective
}

export function parseLaunchReceipt(raw: string, route: 'agent' | 'terminal' = 'agent'): Partial<AgentResult> {
  let data
  try { data = JSON.parse(raw) } catch { return { status: 'unknown', error: 'Launch receipt is not valid JSON' } }
  const res = data?.result
  const details = data?.error?.details || data?.error?.data || {}
  const launchRef = route === 'terminal' ? res?.terminal?.handle : res?.outcome?.handle
  const delivered = ['journaled', 'handed-to-terminal'].includes(res?.prompt?.outcome)
  const accepted = data?.ok === true && typeof launchRef === 'string' && !!launchRef && route === 'agent' && delivered
  return {
    status: accepted ? 'accepted' : 'unknown',
    stage: accepted ? 'promptDelivered' : !launchRef ? 'submitting' : res?.outcome?.kind === 'structured' ? 'sessionCreated' : 'terminalCreated',
    ...(typeof launchRef === 'string' ? { launchRef } : {}),
    operationId: res?.operationId || details.operationId, dispatchId: res?.dispatchId || details.dispatchId,
    recovery: details.recoveryCommand || (accepted ? undefined : 'Inspect the original workspace, run record, and report. Do not re-dispatch.'),
    ...(accepted ? {} : { error: data?.error?.message || 'Prompt delivery was not confirmed' })
  }
}

type Execute = (bin: string, args: string[], cwd: string) => Promise<{ stdout: string; stderr: string }>
const execute: Execute = (bin, args, cwd) => exec(bin, args, { cwd, timeout: bin === 'devin' ? 1800000 : 120000, maxBuffer: 8 * 1024 * 1024 })
type StartOptions = {
  workspace: FocusedWorkspaceInfo; config: CrConfig; catalog: CrCatalog; clientRequestId: string
  uiLocale?: SupportedUiLocale
  selection?: ReviewerSelection
  focus?: string; signal?: AbortSignal; notify?: (run: Run) => void
  execute?: Execute; now?: Date; uuid?: () => string
}

async function dispatch(item: AgentResult, run: Run, settings: LaunchSettings, invoke: Execute) {
  const spec = path.join(run.reportDir, 'spec-' + item.agent + '.md')
  const devin = item.agent === 'devin'
  const args = devin ? ['-p', '--permission-mode', 'auto'] : ['agent', 'launch', '--environment', 'local', '--worktree', run.workspaceId, '--agent', item.agent]
  if (settings.model) args.push('--model', settings.model)
  if (settings.effort) args.push('--effort', settings.effort)
  if (devin) args.push('--prompt-file', spec)
  else args.push('--prompt', 'Read and execute the read-only review spec file at ' + spec, '--json')
  const bin = devin ? 'devin' : resolveOrcaCliBin()
  type ProcessFailure = Error & { code?: number | string; killed?: boolean; signal?: string; stdout?: string; stderr?: string }
  let stdout = '', stderr = '', failure: ProcessFailure | undefined
  try { ({ stdout, stderr } = await invoke(bin, args, run.workspacePath)) }
  catch (err) { failure = err as ProcessFailure; stdout = failure?.stdout || ''; stderr = failure?.stderr || '' }
  const code = failure ? (typeof failure.code === 'number' ? failure.code : undefined) : 0
  const evidence = path.join(run.reportDir, 'receipt-' + item.agent + '.json')
  fs.writeFileSync(evidence, JSON.stringify({ bin, args, cwd: run.workspacePath, stdout, stderr, exitCode: code, error: failure?.message }), { flag: 'wx', mode: 0o600 })
  const receipt = parseLaunchReceipt(stdout || stderr)
  if (failure) {
    const timedOut = failure.killed || failure.signal || failure.code === 'ETIMEDOUT' || failure.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
    const knownFailure = failure.code === 'ENOENT' || devin && !timedOut && code !== undefined ||
      !timedOut && /"code"\s*:\s*"(invalid_params|invalid_argument|incompatible_runtime|permission_denied)"/.test(stdout + stderr) && !receipt.operationId && !receipt.launchRef
    return { ...receipt, exitCode: code, status: knownFailure ? 'failed' : 'unknown', stage: devin && code !== undefined ? 'cliExited' : receipt.stage,
      error: devin && /not logged in|unauthenticated|authentication required/i.test(stdout + stderr) ? 'Run `devin auth login` in your terminal' : (stderr || failure.message).slice(0, 1000),
      recovery: receipt.recovery || evidence } as Partial<AgentResult>
  }
  if (!devin) return { ...receipt, exitCode: 0 }
  if (!stdout.trim()) return { status: 'failed' as const, stage: 'cliExited' as const, exitCode: 0, error: 'Devin returned an empty report' }
  try { fs.writeFileSync(item.reportPath, stdout, { flag: 'wx', mode: 0o600 }) }
  catch (err) { return { status: 'failed' as const, stage: 'cliExited' as const, exitCode: 0, error: 'Failed to write report: ' + String(err), recovery: evidence } }
  return { status: 'accepted' as const, stage: 'reportReady' as const, exitCode: 0 }
}

export function runMultiAgentReview(options: StartOptions): Run {
  const { workspace: w, clientRequestId, signal } = options
  const uiLocale: SupportedUiLocale = options.uiLocale ?? 'en'
  const config = structuredClone(options.config)
  const existing = getRunStatus(clientRequestId)
  if (existing) return existing
  const valid = validateProjectReviewPath(w.path)
  if (!valid.ok || w.hostId !== 'local') throw Error('Project validation failed: ' + (valid.ok ? 'unsupported host' : valid.reason))
  const expected = options.selection?.reviewers ?? config.reviewers
  const authorizedSubstitutes = options.selection?.authorizedSubstitutes ?? []
  if (!Array.isArray(expected)) throw Error('Invalid reviewer lineup')
  if (expected.length === 0) throw Error('Select at least 1 reviewer before starting a review')
  if (expected.some(id => !DEFAULT_AGENT_ORDER.includes(id)) ||
      new Set(expected).size !== expected.length) throw Error('Invalid reviewer lineup')
  const replacements = new Map<AgentId, AgentId>()
  for (const sub of authorizedSubstitutes) {
    if (!expected.includes(sub.expected) || !DEFAULT_AGENT_ORDER.includes(sub.actual) || typeof sub.authorization !== 'string' ||
        !sub.authorization.trim() || sub.actual === sub.expected || replacements.has(sub.expected)) throw Error('Substitutes require explicit agents and user authorization')
    replacements.set(sub.expected, sub.actual)
  }
  const selected = expected.map(agent => replacements.get(agent) ?? agent)
  if (new Set(selected).size !== selected.length) throw Error('Substitutes cannot duplicate another selected reviewer')
  const name = segment(w.project)
  const hash = workspaceKey(w).slice(0, 16)
  const projectKey = name.normalize('NFC').replace(/[^\p{L}\p{N}._-]+/gu, '-').slice(0, 40) + '-' + hash
  const scope = gitScope(valid.resolved)
  const root = rootDir(true)
  const index = safeDir(root, '.requests', true)
  const pointers = safeDir(root, '.workspaces', true)
  const bucket = safeDir(root, projectKey, true)
  const stamp = (options.now || new Date()).toISOString().replace(/[-:.]/g, '')
  let runId: string, dir: string
  for (;;) {
    runId = stamp + '-' + segment((options.uuid || randomUUID)())
    dir = path.join(bucket, runId)
    try { fs.mkdirSync(dir, { recursive: false, mode: 0o700 }); break }
    catch (err) { if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err }
  }
  safeDir(bucket, runId, false)
  const launched: AgentResult[] = selected.map(agent => {
    const item: AgentResult = { agent, requested: { ...config.agents[agent] }, effective: {},
      stage: 'queued', status: 'pending', reportPath: path.join(dir, agent + '-review.md') }
    if (agent === 'codex') {
      const settings = launchSettings(agent, config, options.catalog)
      const args = ['start', '--project-dir', valid.resolved, '--worktree', w.workspaceId, '--project', name,
        '--target', w.branch || w.displayName, '--change', options.focus?.trim() || name + ' source and configuration changes',
        '--spec-file', path.join(dir, 'spec-codex.md'), '--model', settings.model || 'default', '--effort', settings.effort || '', '--json']
      item.chatLaunch = { args, settings }
    }
    return item
  })
  const run: Run = { runId, revision: 1, clientRequestId, reportDir: dir, project: name, workspaceId: w.workspaceId,
    workspacePath: valid.resolved, dispatchSettled: false, ownerPid: process.pid, hostId: w.hostId, kind: w.kind, branch: w.branch, focus: options.focus?.trim() || '',
    ...config.reviewPolicy, selectionSource: replacements.size ? 'authorizedSubstitute' : options.selection?.reviewers ? 'explicit' : 'configured', authorizedSubstitutes, expected: [...expected], actual: [], failed: [], reportsComplete: false, launched }
  const meta = path.join(dir, 'run-meta.json')
  const writeNew = (file: string, data: string) => fs.writeFileSync(file, data, { flag: 'wx', mode: 0o600 })
  for (const item of launched) writeNew(path.join(dir, 'spec-' + item.agent + '.md'), buildReviewSpecMarkdown(item.agent, run, scope, item.reportPath, uiLocale))
  writeNew(meta, JSON.stringify(run, null, 2))
  const locator = path.join(dir, 'request.json')
  writeNew(locator, JSON.stringify({ projectKey, runId, clientRequestId }))
  try { fs.linkSync(locator, path.join(index, requestKey(clientRequestId))) }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
    fs.rmSync(dir, { recursive: true })
    const winner = getRunStatus(clientRequestId)
    if (!winner) throw Error('Failed to verify concurrent request registration')
    return winner
  }
  const pointer = path.join(pointers, workspaceKey(w) + '.json')
  const pointerTemp = pointer + '.' + randomUUID()
  try {
    writeNew(pointerTemp, JSON.stringify({ clientRequestId }))
    fs.renameSync(pointerTemp, pointer)
  } catch (err) {
    fs.rmSync(pointerTemp, { force: true })
    for (const item of launched) {
      item.status = 'cancelled'
      item.error = 'Failed to update workspace run pointer; dispatch aborted. ' + String(err)
    }
    run.dispatchSettled = true
    saveRun(run)
    return run
  }
  let remaining = launched.length
  const save = () => {
    saveRun(run)
    options.notify?.(structuredClone(run))
  }
  for (const item of launched) {
    setImmediate(async () => {
      try {
        if (signal?.aborted) item.status = 'cancelled'
        else if (item.agent === 'codex') {
          Object.assign(item, { status: 'failed', stage: 'sessionRequired', error: 'Paste the copied /cr command in the focused workspace chat to launch Codex.' })
        } else {
          item.effective = launchSettings(item.agent, config, options.catalog)
          item.status = 'unknown'
          item.stage = 'submitting'
          item.recovery = path.join(dir, 'receipt-' + item.agent + '.json')
          save()
          Object.assign(item, await dispatch(item, run, item.effective, options.execute || execute))
        }
      } catch (err) {
        item.error = String(err)
        item.status = 'unknown'
      } finally {
        run.dispatchSettled = --remaining === 0
        try { save() } catch (saveError) { console.error('Failed to persist run state', run.runId, saveError) }
      }
    })
  }
  return structuredClone(run)
}
