import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import {
  baseAgentOf,
  createDefaultConfig,
  DEFAULT_AGENT_ORDER,
  isExtraSlotId,
  isValidReviewerSlotId,
  readConfigFile,
  resolveEffectiveConfigForWorkspace,
  slotKeyOf
} from '../config'
import { isOwnerInstanceAlive, tryAcquireExclusiveLock } from '../lock'
import type {
  AgentId,
  ArchitectureLensId,
  CrFixHandoffState,
  CrFixHistoryEntry,
  CrFixStep,
  CrReviewLaunchResult,
  CrReviewPolicy,
  FixerRole,
  ReviewerSlotId
} from '../protocol'
import { readCoordinatorState, resolveCoordinatorFixSummaryPath } from './coordinator-state'
import { isRunActive, resolveEffectiveFixPlan, resolveEffectiveMaxRounds, resolveReReviewersForFixPlan, summarize } from './gate'
import { readFindingsLedger } from './ledger'
import { isPairedRemoteHostId, normalizeRemoteWorkspacePath, sameRemoteWorkspacePath } from './remote-host'
import {
  assertReportDirInsideRoot,
  digest,
  inspectRunDirSortTimestamp,
  isConcreteBotWorkspacePath,
  isSameRealPath,
  listCandidateBucketDirs,
  MAX_REPORT_PARSE_BYTES,
  parseRunIdTimestamp,
  readExternalRunSidecar,
  readJson,
  readStopRequested,
  readTextPrefix,
  renameSyncWithRetry,
  requestKey,
  resolveActiveRunStartedAt,
  resolveDispatchMaxAgeMs,
  resolveMaxBucketScanDirs,
  resolveMaxRunsPerProject,
  resolveStopConvergenceTimeoutMs,
  rootDir,
  runActivityTimestamp,
  runStartTimestamp,
  safeDir,
  segment,
  selectRecentBucketEntries,
  STATUS_LOCK_TTL_MS,
  workspaceKey
} from './paths'
import {
  assessReportFileReadiness,
  countRunBlockingFindings,
  parseFixSummaryMarkdown,
  parseOrchestrationDispatchOut,
  parseSpecMetadata,
  readRunDirBlockingCount,
  recomputeRunDedupedFindings
} from './report-parse'
import type { AgentResult, FocusedWorkspaceInfo, Run } from './types'

export class RunRevisionConflictError extends Error {
  readonly expectedRevision: number
  readonly actualRevision: number
  constructor(expectedRevision: number, actualRevision: number) {
    super(`RUN_REVISION_CONFLICT: expected revision ${expectedRevision}, found ${actualRevision}`)
    this.name = 'RunRevisionConflictError'
    this.expectedRevision = expectedRevision
    this.actualRevision = actualRevision
  }
}

export function saveRun(run: Run, expectedRevision?: number): void {
  if (!isSameRealPath(fs.realpathSync(run.reportDir), run.reportDir)) throw Error('Report directory identity changed')
  summarize(run)
  const meta = path.join(run.reportDir, 'run-meta.json')
  const expected = expectedRevision ?? run.revision
  const existingStat = fs.lstatSync(meta, { throwIfNoEntry: false })
  if (existingStat?.isFile()) {
    const disk = readJson(meta) as { revision?: unknown }
    if (typeof disk?.revision === 'number' && Number.isSafeInteger(disk.revision) && disk.revision !== expected) {
      throw new RunRevisionConflictError(expected, disk.revision)
    }
  }
  run.revision = expected + 1
  const persisted = run.availableRounds !== undefined ? { ...run, availableRounds: undefined } : run
  const tmp = meta + '.' + randomUUID()
  fs.writeFileSync(tmp, JSON.stringify(persisted, null, 2), { flag: 'wx', mode: 0o600 })
  renameSyncWithRetry(tmp, meta)
}

const LOCK_RETRY_SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4))

function syncSleepMs(ms: number): void {
  const safeMs = Math.max(1, Math.trunc(ms))
  try {
    Atomics.wait(LOCK_RETRY_SLEEP_BUF, 0, 0, safeMs)
  } catch {
    const deadline = Date.now() + safeMs
    while (Date.now() < deadline) { /* bounded fallback wait */ }
  }
}

export function mutateRunMeta(
  reportDir: string,
  mutator: (disk: Run) => Run | boolean | void,
  options?: { maxAttempts?: number; maxWaitMs?: number }
): Run {
  const dir = assertReportDirInsideRoot(reportDir)
  const lockPath = path.join(dir, '.status.lock')
  // L-6: Bounded short retry on transient `.status.lock` contention (default <= 250ms total).
  const maxAttempts = Math.max(1, Math.trunc(options?.maxAttempts ?? 6))
  const maxWaitMs = Math.max(0, Math.trunc(options?.maxWaitMs ?? 250))
  const startedAt = Date.now()
  let lock = tryAcquireExclusiveLock(lockPath, STATUS_LOCK_TTL_MS)
  for (let attempt = 1; !lock && attempt < maxAttempts; attempt++) {
    const elapsed = Date.now() - startedAt
    if (elapsed >= maxWaitMs) break
    const waitMs = Math.min(20 * attempt, maxWaitMs - elapsed)
    if (waitMs > 0) syncSleepMs(waitMs)
    lock = tryAcquireExclusiveLock(lockPath, STATUS_LOCK_TTL_MS)
  }
  if (!lock) {
    throw Error('Could not acquire run status lock for metadata mutation')
  }
  try {
    const metaPath = path.join(dir, 'run-meta.json')
    const disk = readJson(metaPath) as Run
    const baseRevision = disk.revision
    const result = mutator(disk)
    if (result === false) {
      summarize(disk)
      return disk
    }
    const next = result && typeof result === 'object' ? result : disk
    saveRun(next, baseRevision)
    return next
  } finally {
    lock.release()
  }
}

/**
 * Pure read-only snapshot reader for a managed run.
 * Never acquires `.status.lock`, never writes `run-meta.json`, never invokes git or mutates disk state.
 * Call `reconcileRunStatus(clientRequestId)` explicitly to advance state from disk artifacts.
 */
export function getRunStatus(clientRequestId: string): Run | null {
  const key = requestKey(clientRequestId)
  let index: { clientRequestId?: unknown; projectKey?: unknown; runId?: unknown }
  try {
    index = readJson(path.join(safeDir(rootDir(false), '.requests', false), key)) as {
      clientRequestId?: unknown
      projectKey?: unknown
      runId?: unknown
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
  if (typeof index?.projectKey !== 'string' || typeof index?.runId !== 'string') {
    throw Error('Run record verification failed')
  }
  const dir = safeDir(safeDir(rootDir(false), index.projectKey, false), index.runId, false)
  const run = readJson(path.join(dir, 'run-meta.json')) as Run
  if (run.clientRequestId !== index.clientRequestId || !isSameRealPath(run.reportDir, dir) || run.runId !== index.runId) {
    throw Error('Run record verification failed')
  }
  const diskLedger = readFindingsLedger(dir)
  if (diskLedger) run.findingsLedger = diskLedger
  return summarize(run)
}

export function reuseRunRequest(clientRequestId: string, previous: Run): Run {
  const index = safeDir(rootDir(false), '.requests', false)
  const prevIdx = path.join(index, requestKey(previous.clientRequestId))
  const nextIdx = path.join(index, requestKey(clientRequestId))
  try {
    try {
      fs.linkSync(prevIdx, nextIdx)
    } catch (linkErr) {
      const code = (linkErr as NodeJS.ErrnoException).code
      if (code === 'EPERM' || code === 'ENOTSUP' || code === 'EXDEV') {
        fs.writeFileSync(nextIdx, fs.readFileSync(prevIdx, 'utf8'), { flag: 'wx', mode: 0o600 })
      } else {
        throw linkErr
      }
    }
  }
  catch (err) { if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err }
  const registered = getRunStatus(clientRequestId)
  if (!registered) throw Error('Registered request not found')
  return registered
}

export function fixStepsToHistoryEntries(
  run: Pick<Run, 'runId' | 'clientRequestId' | 'round' | 'reportDir' | 'fixHandoff'>
): CrFixHistoryEntry[] {
  const fx = run.fixHandoff
  if (!fx) return []
  const round = Number.isSafeInteger(run.round) && run.round >= 1 ? run.round : 1
  const steps: CrFixStep[] = Array.isArray(fx.queue) && fx.queue.length > 0
    ? fx.queue
    : [{
        agent: fx.fixer,
        ...(fx.fixerSlotId ? { slotId: fx.fixerSlotId } : {}),
        phase: fx.phase === 'fixApplied' || fx.phase === 'reReviewTriggered' || fx.phase === 'completed'
          ? 'fixed'
          : fx.phase === 'skipped'
            ? 'skipped'
            : fx.phase === 'halted'
              ? 'halted'
              : fx.phase === 'failed'
                ? 'failed'
                : fx.phase === 'stopped'
                  ? 'stopped'
                  : 'fixing',
        reportPath: fx.reportPath,
        startedAt: fx.startedAt,
        completedAt: fx.completedAt,
        filesChanged: fx.filesChanged,
        testsPassed: fx.testsPassed,
        reason: fx.reason,
        error: fx.error
      }]
  return steps.map(step => {
    const stepDir = step.patchPath
      ? path.dirname(step.patchPath)
      : step.reportPath
        ? path.dirname(step.reportPath)
        : run.reportDir
    return {
      round,
      agent: step.agent,
      ...(step.slotId ? { slotId: step.slotId } : {}),
      ...(step.role ? { role: step.role } : fx.fixerRole ? { role: fx.fixerRole } : {}),
      ...(Array.isArray(step.ownedIssueIds) && step.ownedIssueIds.length > 0 ? { ownedIssueIds: [...step.ownedIssueIds] } : {}),
      runId: run.runId,
      ...(run.clientRequestId ? { clientRequestId: run.clientRequestId } : {}),
      reportDir: stepDir || run.reportDir,
      phase: step.phase,
      reportPath: step.reportPath,
      ...(step.patchPath ? { patchPath: step.patchPath } : {}),
      ...(step.patchLines !== undefined ? { patchLines: step.patchLines } : {}),
      ...(Array.isArray(step.patchFiles) ? { patchFiles: [...step.patchFiles] } : {}),
      ...(Array.isArray(step.changedFiles) ? { declaredFiles: [...step.changedFiles] } : {}),
      ...(Array.isArray(step.nonDesignFilesModified) && step.nonDesignFilesModified.length > 0
        ? { nonDesignFilesModified: [...step.nonDesignFilesModified] }
        : {}),
      ...(step.filesChanged !== undefined ? { filesChanged: step.filesChanged } : {}),
      ...(step.testsPassed !== undefined ? { testsPassed: step.testsPassed } : {}),
      ...(step.reason ? { reason: step.reason } : {}),
      ...(step.completedAt !== undefined ? { completedAt: step.completedAt } : {}),
      ...(step.revertedAt !== undefined ? { revertedAt: step.revertedAt } : {})
    }
  })
}

export function readHistoricalRunFixInfo(
  dir: string
): Pick<Run, 'runId' | 'clientRequestId' | 'round' | 'reportDir' | 'previousRunId' | 'fixHandoff' | 'fixHistory'> | null {
  try {
    const resolvedDir = assertReportDirInsideRoot(dir)
    const metaPath = path.join(resolvedDir, 'run-meta.json')
    const metaStat = fs.lstatSync(metaPath, { throwIfNoEntry: false })
    if (metaStat?.isFile() && metaStat.size > 0) {
      const meta = readJson(metaPath) as Run
      if (meta && typeof meta.runId === 'string') return meta
    }
    const coordState = readCoordinatorState(resolvedDir)
    const sidecar = readExternalRunSidecar(resolvedDir)
    if (sidecar?.fixHandoff) {
      const runId = path.basename(resolvedDir)
      const roundMatch = runId.match(/(?:^|[-_])r(\d+)(?:$|[-_])/i)
      const round = coordState?.round ?? (roundMatch ? Math.max(1, Number(roundMatch[1])) : 1)
      return {
        runId,
        clientRequestId: 'external-' + digest(resolvedDir).slice(0, 24),
        round,
        reportDir: resolvedDir,
        ...(coordState?.previousRunId ? { previousRunId: coordState.previousRunId } : {}),
        fixHandoff: sidecar.fixHandoff
      }
    }
    if (coordState?.previousRunId) {
      const runId = path.basename(resolvedDir)
      return {
        runId,
        clientRequestId: 'external-' + digest(resolvedDir).slice(0, 24),
        round: coordState.round,
        reportDir: resolvedDir,
        previousRunId: coordState.previousRunId
      }
    }
  } catch {
    // Ignore unreadable ancestor directories
  }
  return null
}

export function collectCycleFixHistory(run: Run, extraAncestors: Array<Run | null | undefined> = []): CrFixHistoryEntry[] {
  const byKey = new Map<string, CrFixHistoryEntry>()
  const upsert = (entry: CrFixHistoryEntry) => {
    const key = `${entry.runId}::r${entry.round}::${slotKeyOf(entry)}`
    byKey.set(key, entry)
  }

  // Seed with any previously persisted history entries (will be refreshed from disk below when available)
  if (Array.isArray(run.fixHistory)) {
    for (const entry of run.fixHistory) {
      if (entry && entry.runId && entry.agent && entry.reportDir) {
        upsert(entry)
      }
    }
  }

  let bucketDir = ''
  try {
    bucketDir = path.dirname(assertReportDirInsideRoot(run.reportDir))
  } catch {
    bucketDir = ''
  }

  // Walk ancestor chain via previousRunId + extraAncestors (e.g. pointerRun)
  const visited = new Set<string>([run.runId])
  const queue: Array<Pick<Run, 'runId' | 'clientRequestId' | 'round' | 'reportDir' | 'previousRunId' | 'fixHandoff' | 'fixHistory'>> = []
  for (const anc of extraAncestors) {
    if (anc && anc.runId && !visited.has(anc.runId)) {
      visited.add(anc.runId)
      queue.push(anc)
    }
  }
  const enqueueRunId = (prevId?: string) => {
    if (!prevId || !bucketDir || visited.has(prevId)) return
    const safeName = path.basename(prevId)
    if (!safeName || safeName === '.' || safeName === '..' || safeName !== prevId) return
    visited.add(prevId)
    const previousDir = path.join(bucketDir, safeName)
    const loaded = readHistoricalRunFixInfo(previousDir)
    if (loaded?.runId === prevId && loaded.reportDir === previousDir) queue.push(loaded)
  }
  enqueueRunId(run.previousRunId)

  let hops = 0
  const maxHops = Math.max(20, run.maxRounds || 3)
  while (queue.length > 0 && hops < maxHops) {
    hops++
    const anc = queue.shift()!
    // Refresh from disk so revertedAt / patchPath changes on ancestor runs are always reflected live!
    const refreshed = anc.reportDir ? readHistoricalRunFixInfo(anc.reportDir) : null
    const source = refreshed ?? anc
    for (const entry of fixStepsToHistoryEntries(source)) {
      upsert(entry)
    }
    if (Array.isArray(source.fixHistory)) {
      for (const h of source.fixHistory) {
        if (h && h.runId && h.agent) {
          const diskAnc = h.reportDir ? readHistoricalRunFixInfo(h.reportDir) : null
          if (diskAnc) {
            for (const de of fixStepsToHistoryEntries(diskAnc)) upsert(de)
          } else {
            upsert(h)
          }
        }
      }
    }
    enqueueRunId(source.previousRunId)
  }

  // Also refresh any seeded history entries from their own on-disk metadata
  for (const [key, entry] of Array.from(byKey.entries())) {
    if (entry.runId === run.runId) continue
    const diskRec = entry.reportDir ? readHistoricalRunFixInfo(entry.reportDir) : null
    if (diskRec) {
      const fresh = fixStepsToHistoryEntries(diskRec).find(e => slotKeyOf(e) === slotKeyOf(entry))
      if (fresh) byKey.set(key, fresh)
    }
  }

  // Current run's own fix steps always take precedence
  for (const entry of fixStepsToHistoryEntries(run)) {
    upsert(entry)
  }

  return Array.from(byKey.values()).sort(
    (a, b) => a.round - b.round || (a.completedAt || 0) - (b.completedAt || 0) || a.agent.localeCompare(b.agent)
  )
}

export function collectCycleRunIds(run: Run): Set<string> {
  const ids = new Set<string>([run.runId])
  if (run.retryOfRunId) ids.add(run.retryOfRunId)
  let bucketDir = ''
  try {
    bucketDir = path.dirname(assertReportDirInsideRoot(run.reportDir))
  } catch {
    return ids
  }
  let curPrev = run.previousRunId
  let hops = 0
  while (curPrev && hops < 20 && !ids.has(curPrev)) {
    hops++
    ids.add(curPrev)
    const safeName = path.basename(curPrev)
    if (!safeName || safeName !== curPrev) break
    const loaded = readHistoricalRunFixInfo(path.join(bucketDir, safeName))
    curPrev = loaded?.previousRunId
  }
  return ids
}

function resolveWorkspaceDefaultPolicy(
  w: FocusedWorkspaceInfo,
  defaultPolicyOrMaxRounds?: number | Partial<CrReviewPolicy>
): CrReviewPolicy {
  let base: CrReviewPolicy
  try {
    const { config } = readConfigFile()
    base = resolveEffectiveConfigForWorkspace(config, {
      workspaceId: w.workspaceId,
      path: w.path,
      displayName: w.displayName,
      skipRepoInheritance: w.isBotHomeOnly || (w.kind === 'folder' && isConcreteBotWorkspacePath(w.path))
    }).config.reviewPolicy
  } catch {
    base = createDefaultConfig().reviewPolicy
  }
  if (typeof defaultPolicyOrMaxRounds === 'number' && Number.isFinite(defaultPolicyOrMaxRounds) && defaultPolicyOrMaxRounds >= 1) {
    return { ...base, maxRounds: Math.trunc(defaultPolicyOrMaxRounds) }
  }
  if (defaultPolicyOrMaxRounds && typeof defaultPolicyOrMaxRounds === 'object') {
    return { ...base, ...defaultPolicyOrMaxRounds }
  }
  return base
}

const MAX_LINEAGE_HOPS = 20

function readExternalDeclaredParent(dir: string, expectedRunId: string, realWorkspace: string): string | null {
  const coordState = readCoordinatorState(dir)
  const declaredParents = new Set<string | null>()
  let parsedWorkspacePath: string | undefined = coordState?.projectDir
  if (coordState) {
    if (coordState.runId !== expectedRunId) return null
    if (coordState.previousRunId) declaredParents.add(coordState.previousRunId)
  }

  let entries: string[]
  try { entries = fs.readdirSync(dir) } catch { return null }
  for (const name of entries) {
    const specMatch = name.match(/^spec-([a-z0-9_-]+)\.md$/)
    if (!specMatch || !isValidReviewerSlotId(specMatch[1])) continue
    const full = path.join(dir, name)
    const st = fs.lstatSync(full, { throwIfNoEntry: false })
    if (!st?.isFile()) continue
    const meta = parseSpecMetadata(readTextPrefix(full))
    if (!coordState?.previousRunId) {
      for (const id of meta.declaredPreviousRunIds ?? []) declaredParents.add(id)
    }
    if (!parsedWorkspacePath && meta.workspacePath) parsedWorkspacePath = meta.workspacePath
  }

  if (parsedWorkspacePath) {
    if (isPairedRemoteHostId(realWorkspace)) {
      return null
    }
    try {
      if (!isSameRealPath(fs.realpathSync(parsedWorkspacePath), realWorkspace)) return null
    } catch {
      return null
    }
  }
  return declaredParents.size === 1 ? [...declaredParents][0] ?? null : null
}

function readDeclaredPreviousRun(dir: string, currentRunId: string, id: string, w: FocusedWorkspaceInfo, realWorkspace: string): Run | null {
  try {
    const bucketDir = path.dirname(assertReportDirInsideRoot(dir))
    const visited = new Set<string>([currentRunId])
    let curId: string | null = id
    for (let hop = 0; hop < MAX_LINEAGE_HOPS && curId; hop++) {
      if (visited.has(curId)) return null
      visited.add(curId)
      const previousDir = safeDir(bucketDir, curId, false)
      const metaPath = path.join(previousDir, 'run-meta.json')
      if (fs.lstatSync(metaPath, { throwIfNoEntry: false })) {
        const previous = readJson(metaPath) as Run
        if (
          previous.runId !== curId || previous.reportDir !== previousDir || previous.workspacePath !== realWorkspace ||
          previous.workspaceId !== w.workspaceId || previous.kind !== w.kind || previous.hostId !== w.hostId ||
          typeof previous.clientRequestId !== 'string' || !Array.isArray(previous.expected)
        ) return null
        return previous
      }
      curId = readExternalDeclaredParent(previousDir, curId, realWorkspace)
    }
    return null
  } catch {
    return null
  }
}

/**
 * Pure read-only synthesis of an external (coordinator-created) run directory without `run-meta.json`.
 * Consumes `coordinator-state.json` first and falls back to `spec-*.md` / `dispatch-*.out`.
 * Performs zero disk writes and zero git commands.
 */
export function synthesizeExternalRun(
  dir: string,
  runId: string,
  w: FocusedWorkspaceInfo,
  realWorkspace: string,
  requireWorkspaceMatch: boolean,
  fallbackRound = 1,
  defaultPolicyOrMaxRounds?: number | Partial<CrReviewPolicy>,
  workspacePointer?: Run | null
): Run | null {
  const effectivePolicy = resolveWorkspaceDefaultPolicy(w, defaultPolicyOrMaxRounds)
  const nowMs = Date.now()
  let entries: string[]
  try { entries = fs.readdirSync(dir) } catch { return null }

  const coordState = readCoordinatorState(dir)
  const specAgents = new Map<ReviewerSlotId, { file: string; mtimeMs: number }>()
  const reportAgents = new Map<ReviewerSlotId, { file: string; stat: fs.Stats; mtimeMs: number; size: number }>()
  for (const name of entries) {
    const specMatch = name.match(/^spec-([a-z0-9_-]+)\.md$/)
    if (specMatch && isValidReviewerSlotId(specMatch[1])) {
      const full = path.join(dir, name)
      const st = fs.lstatSync(full, { throwIfNoEntry: false })
      if (st?.isFile()) specAgents.set(specMatch[1], { file: full, mtimeMs: Math.floor(st.mtimeMs) })
      continue
    }
    const repMatch = name.match(/^([a-z0-9_-]+)-review\.md$/)
    if (repMatch && isValidReviewerSlotId(repMatch[1])) {
      const full = path.join(dir, name)
      const st = fs.lstatSync(full, { throwIfNoEntry: false })
      if (st?.isFile()) reportAgents.set(repMatch[1], { file: full, stat: st, mtimeMs: Math.floor(st.mtimeMs), size: st.size })
    }
  }
  if (specAgents.size === 0 && reportAgents.size === 0 && !coordState) return null

  let parsedWorkspacePath: string | undefined = coordState?.projectDir
  let parsedExpected: ReviewerSlotId[] | undefined = coordState?.expectedSlots ?? coordState?.expectedReviewers
  let round: number | undefined = coordState?.round
  let maxRounds: number | undefined = coordState?.maxRounds
  let focus = ''
  let parsedReviewMode: 'code' | 'architecture' | undefined = coordState?.reviewMode
  let specExplicitlyLegacyReadOnlyArch = false
  let parsedAllowPass: boolean | undefined
  const parsedSpecLenses = new Map<ReviewerSlotId, ArchitectureLensId>()
  const declaredParents = new Set<string | null>()
  if (coordState?.previousRunId) declaredParents.add(coordState.previousRunId)

  for (const [slotId, info] of specAgents) {
    const specText = readTextPrefix(info.file)
    if (/^Review mode:\s*architecture\b[^\n]*strictly read-only/im.test(specText)) {
      specExplicitlyLegacyReadOnlyArch = true
    }
    const meta = parseSpecMetadata(specText)
    if (!coordState?.previousRunId) {
      for (const id of meta.declaredPreviousRunIds ?? []) declaredParents.add(id)
    }
    if (!parsedWorkspacePath && meta.workspacePath) parsedWorkspacePath = meta.workspacePath
    if (!parsedExpected && meta.expected) parsedExpected = meta.expected
    if (!round && meta.round) round = meta.round
    if (!maxRounds && meta.maxRounds) maxRounds = meta.maxRounds
    if (!focus && meta.focus) focus = meta.focus
    if (!parsedReviewMode && meta.reviewMode) parsedReviewMode = meta.reviewMode
    if (meta.architectureLens) parsedSpecLenses.set(slotId, meta.architectureLens)
    if (meta.allowPassAtMaxRoundsWithoutMediumOrHigh !== undefined) {
      parsedAllowPass = meta.allowPassAtMaxRoundsWithoutMediumOrHigh
    }
  }

  // M02: Fallback to explicit trailing -rN / _rN suffix in runId (1..20) when neither coordinator-state
  // nor spec metadata supplied round. Strictly anchor to the end so middle tokens like `-r1-fix` do not shadow
  // a trailing `-r2` or a report's findings.round.
  if (!round) {
    const runIdRoundMatch = runId.match(/(?:^|[-_])r(\d+)$/i)
    if (runIdRoundMatch) {
      const parsedRunIdRound = Number(runIdRoundMatch[1])
      if (Number.isSafeInteger(parsedRunIdRound) && parsedRunIdRound >= 1 && parsedRunIdRound <= 20) {
        round = parsedRunIdRound
      }
    }
  }

  if (requireWorkspaceMatch) {
    if (!parsedWorkspacePath) return null
    if (isPairedRemoteHostId(w.hostId)) {
      if (!sameRemoteWorkspacePath(parsedWorkspacePath, w.path, w.hostPlatform)) return null
    } else {
      try {
        if (!isSameRealPath(fs.realpathSync(parsedWorkspacePath), realWorkspace)) return null
      } catch {
        return null
      }
    }
  }

  const orderedAgents: ReviewerSlotId[] = []
  const pushSlot = (s: ReviewerSlotId) => { if (!orderedAgents.includes(s)) orderedAgents.push(s) }
  for (const s of parsedExpected || []) pushSlot(s)
  for (const a of DEFAULT_AGENT_ORDER) {
    if (specAgents.has(a) || reportAgents.has(a)) pushSlot(a)
  }
  const extraDiscovered = Array.from(new Set([...specAgents.keys(), ...reportAgents.keys()])).filter(s => !orderedAgents.includes(s)).sort()
  for (const s of extraDiscovered) pushSlot(s)
  if (orderedAgents.length === 0) return null

  const idTs = parseRunIdTimestamp(runId)
  let minContentTs = Number.POSITIVE_INFINITY
  let maxContentTs = coordState?.updatedAt || 0
  for (const info of specAgents.values()) {
    minContentTs = Math.min(minContentTs, info.mtimeMs)
    maxContentTs = Math.max(maxContentTs, info.mtimeMs)
  }
  for (const info of reportAgents.values()) {
    minContentTs = Math.min(minContentTs, info.mtimeMs)
    maxContentTs = Math.max(maxContentTs, info.mtimeMs)
  }
  const startedAt = idTs ?? (Number.isFinite(minContentTs) ? minContentTs : coordState?.updatedAt ?? nowMs)

  let orchestrationRunId: string | undefined
  const dispatchesBySlot = new Map(
    (coordState?.dispatches ?? []).map(entry => [slotKeyOf(entry), entry] as const)
  )
  for (const entry of dispatchesBySlot.values()) {
    if (!orchestrationRunId && entry.orchestrationRunId) {
      orchestrationRunId = entry.orchestrationRunId
    }
  }
  if (!orchestrationRunId) {
    const orchRunFile = path.join(dir, 'orchestration-run.json')
    const orchRunStat = fs.lstatSync(orchRunFile, { throwIfNoEntry: false })
    if (orchRunStat?.isFile() && orchRunStat.size > 0) {
      try {
        const parsed = JSON.parse(readTextPrefix(orchRunFile, 64 * 1024)) as { result?: { runId?: string; id?: string; run?: { id?: string } } }
        const oid = parsed?.result?.runId || parsed?.result?.id || parsed?.result?.run?.id
        if (typeof oid === 'string' && oid.trim()) orchestrationRunId = oid.trim()
      } catch { /* ignore partial file */ }
    }
  }

  const sidecar = readExternalRunSidecar(dir)

  const launched: AgentResult[] = orderedAgents.map((slotId) => {
    const baseAgent = baseAgentOf(slotId)
    const hasSameBase = orderedAgents.filter(s => baseAgentOf(s) === baseAgent).length > 1
    const includeSlotField = isExtraSlotId(slotId) || hasSameBase
    const specInfo = specAgents.get(slotId)
    const repInfo = reportAgents.get(slotId)
    const reportPath = path.join(dir, slotId + '-review.md')
    const closure = sidecar?.itemClosures?.[slotId] ?? (!isExtraSlotId(slotId) ? sidecar?.itemClosures?.[baseAgent] : undefined)
    const stateDispatch = dispatchesBySlot.get(slotId)
    // L8: Reuse assessReportFileReadiness so streaming/non-atomic external reports wait for the quiet window.
    const readiness = repInfo && repInfo.size > 0
      ? assessReportFileReadiness(
          reportPath,
          repInfo.stat,
          {
            ...(stateDispatch?.status === 'completed' ? { liveState: 'done' as const } : {}),
            ...(closure?.sessionCloseStatus ? { sessionCloseStatus: closure.sessionCloseStatus } : {})
          },
          nowMs
        )
      : { ready: false, activelyStreaming: false }

    const item: AgentResult = readiness.ready && repInfo
      ? (() => {
          const findings = readiness.findings
          if (!round && findings?.round) round = findings.round
          return {
            agent: baseAgent,
            ...(includeSlotField ? { slotId } : {}),
            status: 'accepted',
            stage: 'reportReady',
            requested: {},
            effective: readiness.reportedModel
              ? { model: readiness.reportedModel, ...(readiness.reportedEffort ? { effort: readiness.reportedEffort } : {}) }
              : {},
            ...(readiness.reportedModel ? { effectiveVerified: true } : {}),
            reportPath,
            startedAt: specInfo?.mtimeMs ?? startedAt,
            completedAt: repInfo.mtimeMs,
            reportMtimeMs: repInfo.mtimeMs,
            reportSize: repInfo.size,
            ...(findings ? { findings } : {}),
            ...(readiness.coverage ? { coverage: readiness.coverage } : {}),
            ...(readiness.verification ? { verification: readiness.verification } : {}),
            ...(readiness.crossReview ? { crossReview: readiness.crossReview } : {}),
            ...(parsedSpecLenses.get(slotId) ? { architectureLens: parsedSpecLenses.get(slotId) } : {}),
            ...(readiness.architectureLensReport ? { architectureLensReport: readiness.architectureLensReport } : {})
          }
        })()
      : {
          agent: baseAgent,
          ...(includeSlotField ? { slotId } : {}),
          status: 'accepted',
          stage: 'promptDelivered',
          requested: {},
          effective: {},
          reportPath,
          startedAt: specInfo?.mtimeMs ?? startedAt,
          ...(parsedSpecLenses.get(slotId) ? { architectureLens: parsedSpecLenses.get(slotId) } : {})
        }

    // Consume structured coordinator-state.json dispatch entry first.
    if (stateDispatch) {
      if (stateDispatch.dispatchId) item.dispatchId = stateDispatch.dispatchId
      if (stateDispatch.taskId) item.taskId = stateDispatch.taskId
      if (stateDispatch.handle) item.launchRef = stateDispatch.handle
      if (stateDispatch.workerMode) {
        item.workerMode = stateDispatch.workerMode
        item.launchSurface = stateDispatch.workerMode === 'structured' ? 'chat' : 'terminal'
      }
      if (stateDispatch.status === 'failed' && item.stage !== 'reportReady') {
        item.status = 'failed'
        item.error = (stateDispatch.error || 'Orca orchestration worker-start failed').slice(0, 600)
      }
    }

    // Fall back to dispatch-<slotId>.out for any missing dispatch fields.
    const outFile = path.join(dir, `dispatch-${slotId}.out`)
    const outStat = fs.lstatSync(outFile, { throwIfNoEntry: false })
    if (outStat?.isFile() && outStat.size > 0) {
      const parsedOut = parseOrchestrationDispatchOut(readTextPrefix(outFile, 256 * 1024))
      if (parsedOut) {
        if (parsedOut.runId && !orchestrationRunId) orchestrationRunId = parsedOut.runId
        if (!item.dispatchId && parsedOut.dispatchId) item.dispatchId = parsedOut.dispatchId
        if (!item.taskId && parsedOut.taskId) item.taskId = parsedOut.taskId
        if (!item.launchRef && parsedOut.handle) item.launchRef = parsedOut.handle
        if (!item.workerMode && parsedOut.workerMode) {
          item.workerMode = parsedOut.workerMode
          item.launchSurface = parsedOut.workerMode === 'structured' ? 'chat' : 'terminal'
        }
        if (!stateDispatch?.status && parsedOut.ok === false && item.stage !== 'reportReady') {
          item.status = 'failed'
          item.error = (parsedOut.error || 'Orca orchestration worker-start failed').slice(0, 600)
        }
      }
    }

    if (closure) {
      if (closure.sessionClosedAt !== undefined) item.sessionClosedAt = closure.sessionClosedAt
      if (closure.sessionCloseStatus) item.sessionCloseStatus = closure.sessionCloseStatus
      if (closure.sessionCloseError) item.sessionCloseError = closure.sessionCloseError
      if (closure.sessionCloseDeferredAt !== undefined) item.sessionCloseDeferredAt = closure.sessionCloseDeferredAt
      if (closure.sessionCloseLastAttemptAt !== undefined) item.sessionCloseLastAttemptAt = closure.sessionCloseLastAttemptAt
      if (closure.sessionCloseAttempts !== undefined) item.sessionCloseAttempts = closure.sessionCloseAttempts
      if (closure.nativeSessionCleanStatus) item.nativeSessionCleanStatus = closure.nativeSessionCleanStatus
      if (closure.nativeSessionCleanedAt !== undefined) item.nativeSessionCleanedAt = closure.nativeSessionCleanedAt
      if (closure.nativeSessionCleanAttempts !== undefined) item.nativeSessionCleanAttempts = closure.nativeSessionCleanAttempts
      if (Array.isArray(closure.nativeSessionIds)) item.nativeSessionIds = [...closure.nativeSessionIds]
      if (closure.nativeSessionCleanError) item.nativeSessionCleanError = closure.nativeSessionCleanError
    }
    return item
  })

  // A shared project pointer is only a fallback when no parent was declared.
  const hasDeclaredParent = declaredParents.size > 0
  const previousRunId = declaredParents.size === 1 ? [...declaredParents][0] ?? undefined : undefined
  const declaredAncestorRun = previousRunId
    ? readDeclaredPreviousRun(dir, runId, previousRunId, w, realWorkspace)
    : null
  const pointerRun = hasDeclaredParent ? declaredAncestorRun : workspacePointer
  const isBotReadOnlyExternal = Boolean(w.isBotHomeOnly || pointerRun?.isBotHomeOnly || pointerRun?.fixPlan?.reason === 'bot-home-readonly')
  const isArchExternal = parsedReviewMode === 'architecture' || (!parsedReviewMode && pointerRun?.reviewMode === 'architecture')
  const pointerIsLegacyArch = Boolean(
    specExplicitlyLegacyReadOnlyArch ||
    (pointerRun?.reviewMode === 'architecture' && pointerRun?.fixPlan?.reason === 'architecture-mode')
  )
  const effectiveRound = isBotReadOnlyExternal ? 1 : (round ?? Math.max(1, fallbackRound))
  const pointerFixEnabled = Boolean(
    pointerRun &&
    !pointerRun.isBotHomeOnly &&
    pointerRun.fixPlan?.reason !== 'bot-home-readonly' &&
    !pointerIsLegacyArch &&
    (pointerRun.fixPlan ? pointerRun.fixPlan.executor !== 'none' : pointerRun.allowDirectFixAndReReview)
  )
  const isWritableArchFollowUp = Boolean(isArchExternal && !isBotReadOnlyExternal && pointerFixEnabled)
  const isReadOnlyLockedExternal = isBotReadOnlyExternal || (isArchExternal && !isWritableArchFollowUp)
  const isOrchestratedFollowUp = Boolean(
    !isReadOnlyLockedExternal &&
    pointerRun &&
    !pointerRun.isBotHomeOnly &&
    pointerRun.fixPlan?.reason !== 'bot-home-readonly' &&
    path.dirname(pointerRun.reportDir) === path.dirname(dir) &&
    pointerRun.dispatchMode === 'orchestrated' &&
    pointerFixEnabled &&
    pointerRun.fixHandoff &&
    (previousRunId
      ? Boolean(declaredAncestorRun)
      : effectiveRound > pointerRun.round && startedAt >= (pointerRun.startedAt || 0))
  )
  const isArchFollowUp = Boolean(
    !isBotReadOnlyExternal &&
    isArchExternal &&
    !isOrchestratedFollowUp &&
    pointerRun &&
    pointerRun.reviewMode === 'architecture' &&
    !pointerRun.isBotHomeOnly &&
    pointerRun.fixPlan?.reason !== 'bot-home-readonly' &&
    path.dirname(pointerRun.reportDir) === path.dirname(dir) &&
    pointerRun.dispatchMode === 'orchestrated' &&
    (previousRunId
      ? Boolean(declaredAncestorRun)
      : effectiveRound > pointerRun.round && startedAt >= (pointerRun.startedAt || 0))
  )
  const isAnyFollowUp = isOrchestratedFollowUp || isArchFollowUp

  const stopInfo = readStopRequested(dir)
  if (stopInfo) {
    maxContentTs = Math.max(maxContentTs, stopInfo.requestedAt)
    if (stopInfo.reason !== 'convergence_halted') {
      const abortedSet = new Set<ReviewerSlotId>(stopInfo.abortedAgents ?? [])
      const coordHalted = Boolean(
        coordState &&
        (coordState.phase === 'halted' || coordState.phase === 'stopped' || coordState.decision === 'halted')
      )
      const activeCoordDispatchSlots = new Set<ReviewerSlotId>(
        (coordState?.dispatches ?? [])
          .filter(d => d.status === 'dispatched')
          .map(d => slotKeyOf(d))
      )
      // M-1: Use deterministic stop deadline timestamp for convergence timeout so repeated
      // external synthesis produces stable completedAt/revision and clearWorkspaceRun sticks.
      const stopDeadlineTs = stopInfo.requestedAt + resolveStopConvergenceTimeoutMs()
      const stopTimedOut = nowMs >= stopDeadlineTs
      for (const item of launched) {
        if (item.stage === 'reportReady' || item.status === 'failed' || item.status === 'cancelled') continue
        const sKey = slotKeyOf(item)
        const abortedOrHalted = abortedSet.has(sKey) || (coordHalted && !activeCoordDispatchSlots.has(sKey))
        if (abortedOrHalted || stopTimedOut) {
          item.status = 'cancelled'
          item.completedAt = item.completedAt ?? (abortedOrHalted ? stopInfo.requestedAt : stopDeadlineTs)
        }
      }
    }
  }
  const readyCount = launched.filter(x => x.stage === 'reportReady').length
  const terminalCount = launched.filter(x => x.stage === 'reportReady' || x.status === 'failed' || x.status === 'cancelled').length
  const completedAt = terminalCount === launched.length
    ? launched.reduce((acc, x) => Math.max(acc, x.completedAt || 0), 0) || startedAt
    : undefined
  const baseTs = Math.max(startedAt, maxContentTs, completedAt || 0, sidecar?.summaryUpdatedAt || 0, sidecar?.sessionsClosedAt || 0)
  const revision = Math.max(1, Math.floor(baseTs) * 10 + readyCount + (stopInfo ? 1 : 0))

  const fixedAgents: ReviewerSlotId[] = isOrchestratedFollowUp && pointerRun?.fixHandoff
    ? (Array.isArray(pointerRun.fixHandoff.queue) && pointerRun.fixHandoff.queue.some(s => s.phase === 'fixed')
        ? pointerRun.fixHandoff.queue.filter(s => s.phase === 'fixed').map(s => slotKeyOf(s))
        : [pointerRun.fixHandoff.fixerSlotId ?? pointerRun.fixHandoff.fixer])
    : []

  // Project read-only in-memory fixHandoff from coordinator-state.json when sidecar has not been persisted yet.
  // H-01: Never project fixHandoff on Architecture mode or Bot-chat-only external runs.
  let projectedFixHandoff: CrFixHandoffState | undefined = !isReadOnlyLockedExternal && sidecar?.fixHandoff ? structuredClone(sidecar.fixHandoff) : undefined
  if (!isReadOnlyLockedExternal && !projectedFixHandoff && coordState && (coordState.decision || coordState.phase === 'skipped' || coordState.phase === 'halted' || coordState.phase === 'fixing')) {
    const inheritedPlan = isOrchestratedFollowUp && pointerRun ? resolveEffectiveFixPlan(pointerRun) : undefined
    const fixerRole: FixerRole = inheritedPlan?.executor === 'reviewer' ? 'reviewer' : 'origin'
    const fixerSlot: ReviewerSlotId =
      coordState.activeFixSlot ||
      coordState.fixQueue?.[0] ||
      (fixerRole === 'reviewer' ? (inheritedPlan?.slotId || inheritedPlan?.agent) : pointerRun?.coordinator?.agent) ||
      orderedAgents[0]
    const fixerAgent: AgentId = baseAgentOf(fixerSlot)
    const explicitFixPath = resolveCoordinatorFixSummaryPath(dir, coordState.fixSummaryPath)
    const candidateFixPaths = [
      ...(explicitFixPath ? [explicitFixPath] : []),
      path.join(dir, `fix-summary-${fixerSlot}.md`),
      ...orderedAgents.filter(a => a !== fixerSlot).map(a => path.join(dir, `fix-summary-${a}.md`))
    ]
    let resolvedFixPath = explicitFixPath || path.join(dir, `fix-summary-${fixerSlot}.md`)
    let parsedFix: ReturnType<typeof parseFixSummaryMarkdown> | undefined
    for (const candidate of candidateFixPaths) {
      const st = fs.lstatSync(candidate, { throwIfNoEntry: false })
      if (st?.isFile() && st.size > 0) {
        resolvedFixPath = candidate
        // R2-M1: Hydrate declared changedFiles/filesChanged/testsPassed from fix-summary-<agent>.md on disk
        // so Undo/Reapply never fail closed on external rounds projected from coordinator-state.json.
        parsedFix = parseFixSummaryMarkdown(readTextPrefix(candidate, MAX_REPORT_PARSE_BYTES))
        break
      }
    }
    const effectiveMaxRounds = maxRounds ?? (isOrchestratedFollowUp ? pointerRun!.maxRounds : effectivePolicy.maxRounds)
    const phaseMap: Record<string, CrFixHandoffState['phase']> = {
      fixed: effectiveRound < effectiveMaxRounds ? 'fixApplied' : 'completed',
      skipped: 'skipped',
      halted: 'halted',
      blocked: 'failed'
    }
    const stepPhaseMap: Record<string, CrFixStep['phase']> = {
      fixed: 'fixed',
      skipped: 'skipped',
      halted: 'halted',
      blocked: 'failed'
    }
    const handoffPhase: CrFixHandoffState['phase'] =
      coordState.decision
        ? phaseMap[coordState.decision]
        : coordState.phase === 'skipped'
          ? 'skipped'
          : coordState.phase === 'halted'
            ? 'halted'
            : 'fixing'
    const stepPhase: CrFixStep['phase'] =
      coordState.decision
        ? stepPhaseMap[coordState.decision]
        : coordState.phase === 'skipped'
          ? 'skipped'
          : coordState.phase === 'halted'
            ? 'halted'
            : 'fixing'
    const effReason = coordState.reason || parsedFix?.reason
    const reReviewers = inheritedPlan && pointerRun
      ? resolveReReviewersForFixPlan(pointerRun, [fixerSlot])
      : orderedAgents.filter(a => a !== fixerSlot)
    projectedFixHandoff = {
      mode: orderedAgents.length > 1 ? 'multiAgentCrossReview' : 'singleDirectFix',
      ...(fixerRole === 'origin' ? { owner: 'originalSession' as const } : {}),
      fixerRole,
      fixer: fixerAgent,
      ...(isExtraSlotId(fixerSlot) ? { fixerSlotId: fixerSlot } : {}),
      queue: [{
        agent: fixerAgent,
        ...(isExtraSlotId(fixerSlot) ? { slotId: fixerSlot } : {}),
        role: fixerRole,
        phase: stepPhase,
        reportPath: resolvedFixPath,
        startedAt: coordState.updatedAt,
        ...(stepPhase !== 'fixing' ? { completedAt: coordState.updatedAt } : {}),
        ...(stepPhase === 'halted' ? { haltSource: 'coordinator' as const } : {}),
        ...(parsedFix?.filesChanged !== undefined ? { filesChanged: parsedFix.filesChanged } : {}),
        ...(parsedFix?.testsPassed !== undefined ? { testsPassed: parsedFix.testsPassed } : {}),
        ...(parsedFix?.changedFiles !== undefined ? { changedFiles: parsedFix.changedFiles } : {}),
        ...(effReason ? { reason: effReason } : {})
      }],
      reReviewers,
      phase: handoffPhase,
      startedAt: coordState.updatedAt,
      ...(handoffPhase !== 'fixing' ? { completedAt: coordState.updatedAt } : {}),
      ...(handoffPhase === 'halted' ? { haltSource: 'coordinator' as const } : {}),
      reportPath: resolvedFixPath,
      ...(parsedFix?.filesChanged !== undefined ? { filesChanged: parsedFix.filesChanged } : {}),
      ...(parsedFix?.testsPassed !== undefined ? { testsPassed: parsedFix.testsPassed } : {}),
      ...(effReason ? { reason: effReason } : {})
    }
  }

  const effectivePreviousRunId = isBotReadOnlyExternal ? undefined : (previousRunId ?? (isAnyFollowUp ? pointerRun!.runId : undefined))
  const rawExternalMaxRounds = maxRounds ?? (isAnyFollowUp ? pointerRun!.maxRounds : effectivePolicy.maxRounds)
  const resolvedExternalMaxRounds = resolveEffectiveMaxRounds({
    reviewMode: isArchExternal ? 'architecture' : 'code',
    isBotHomeOnly: isBotReadOnlyExternal,
    reviewerCount: orderedAgents.length,
    configuredMaxRounds: rawExternalMaxRounds
  })
  const externalConvergenceLocked = !isBotReadOnlyExternal && !pointerIsLegacyArch && (
    sidecar?.convergenceLocked !== undefined
      ? Boolean(sidecar.convergenceLocked)
      : (!isReadOnlyLockedExternal && (isOrchestratedFollowUp || (effectiveRound >= 2 && Boolean(effectivePreviousRunId))))
  )
  let externalPreviousBlockingCount: number | undefined =
    typeof sidecar?.previousBlockingCount === 'number' &&
    Number.isSafeInteger(sidecar.previousBlockingCount) &&
    sidecar.previousBlockingCount >= 0
      ? sidecar.previousBlockingCount
      : undefined
  if (externalConvergenceLocked && externalPreviousBlockingCount === undefined) {
    if (isOrchestratedFollowUp && pointerRun && (!effectivePreviousRunId || pointerRun.runId === effectivePreviousRunId)) {
      externalPreviousBlockingCount = countRunBlockingFindings(pointerRun)
    }
    if (
      externalPreviousBlockingCount === undefined &&
      effectivePreviousRunId &&
      path.basename(effectivePreviousRunId) === effectivePreviousRunId
    ) {
      externalPreviousBlockingCount = readRunDirBlockingCount(path.join(path.dirname(dir), effectivePreviousRunId), realWorkspace)
    }
  }
  const frozenLockedFixPlan = isReadOnlyLockedExternal
    ? {
        executor: 'none' as const,
        reason: isBotReadOnlyExternal
          ? ('bot-home-readonly' as const)
          : pointerIsLegacyArch
            ? ('architecture-mode' as const)
            : ('policy-off' as const),
        autoFixRequested: false,
        fixWithReviewerRequested: false,
        hasIndependentReReview: false
      }
    : undefined

  const projectedArchCrossReview = !isBotReadOnlyExternal
    ? (sidecar?.architectureCrossReview
        ? structuredClone(sidecar.architectureCrossReview)
        : coordState?.phase === 'cross-reviewing'
          ? {
              phase: 'crossReviewing' as const,
              round: effectiveRound,
              maxRounds: resolvedExternalMaxRounds,
              ...(coordState.nextRoundDir ? { nextRunId: path.basename(coordState.nextRoundDir) } : {}),
              updatedAt: coordState.updatedAt
            }
          : undefined)
    : undefined

  const coordinatorOrigin = hasDeclaredParent || isAnyFollowUp ? pointerRun : w
  const run: Run = {
    runId,
    revision,
    clientRequestId: 'external-' + digest(dir).slice(0, 24),
    round: effectiveRound,
    startedAt,
    ...(completedAt ? { completedAt } : {}),
    ...(stopInfo
      ? {
          stopRequestedAt: stopInfo.requestedAt,
          stopNotifiedAgents: stopInfo.notifiedAgents,
          ...(stopInfo.reason ? { stopReason: stopInfo.reason } : {}),
          ...(stopInfo.coordinatorDelivery ? { stopCoordinatorDelivery: stopInfo.coordinatorDelivery } : {}),
          ...(stopInfo.coordinatorError ? { stopCoordinatorError: stopInfo.coordinatorError } : {})
        }
      : {}),
    project: segment(w.project),
    workspacePath: realWorkspace,
    dispatchSettled: true,
    ownerPid: process.pid,
    workspaceId: w.workspaceId,
    ...(coordinatorOrigin?.coordinatorWorkspaceId ? { coordinatorWorkspaceId: coordinatorOrigin.coordinatorWorkspaceId } : {}),
    ...(coordinatorOrigin?.coordinatorWorkspacePath ? { coordinatorWorkspacePath: coordinatorOrigin.coordinatorWorkspacePath } : {}),
    ...(isBotReadOnlyExternal ? { isBotHomeOnly: true } : {}),
    hostId: w.hostId,
    kind: w.kind,
    branch: w.branch,
    reportDir: dir,
    focus: focus || (isAnyFollowUp ? pointerRun!.focus : ''),
    ...(parsedReviewMode ? { reviewMode: parsedReviewMode } : isAnyFollowUp && pointerRun!.reviewMode ? { reviewMode: pointerRun!.reviewMode } : {}),
    ...(parsedSpecLenses.size > 0
      ? { architectureLenses: Object.fromEntries(parsedSpecLenses.entries()) as Partial<Record<ReviewerSlotId, ArchitectureLensId>> }
      : {}),
    maxRounds: resolvedExternalMaxRounds,
    // M5: Inherit allowPassAtMaxRoundsWithoutMediumOrHigh and autoCloseCompletedSessions from workspace effective config.
    allowPassAtMaxRoundsWithoutMediumOrHigh:
      parsedAllowPass ??
      (isAnyFollowUp
        ? pointerRun!.allowPassAtMaxRoundsWithoutMediumOrHigh
        : effectivePolicy.allowPassAtMaxRoundsWithoutMediumOrHigh),
    autoCloseCompletedSessions: isAnyFollowUp
      ? (pointerRun!.autoCloseCompletedSessions ?? effectivePolicy.autoCloseCompletedSessions)
      : effectivePolicy.autoCloseCompletedSessions,
    ...(isReadOnlyLockedExternal
      ? {
          allowDirectFixAndReReview: false,
          autoFixAndReReview: false,
          fixWithReviewer: false,
          fixPlan: frozenLockedFixPlan
        }
      : {}),
    ...(effectivePreviousRunId ? { previousRunId: effectivePreviousRunId } : {}),
    ...(externalConvergenceLocked ? { convergenceLocked: true } : {}),
    ...(externalPreviousBlockingCount !== undefined ? { previousBlockingCount: externalPreviousBlockingCount } : {}),
    ...(isOrchestratedFollowUp
      ? {
          dispatchMode: 'orchestrated' as const,
          allowDirectFixAndReReview: pointerRun!.allowDirectFixAndReReview,
          ...(pointerRun!.autoFixAndReReview !== undefined ? { autoFixAndReReview: pointerRun!.autoFixAndReReview } : {}),
          ...(pointerRun!.fixWithReviewer !== undefined ? { fixWithReviewer: pointerRun!.fixWithReviewer } : {}),
          ...(pointerRun!.fixPlan ? { fixPlan: structuredClone(pointerRun!.fixPlan) } : {}),
          ...(pointerRun!.reviewScope ? { reviewScope: pointerRun!.reviewScope } : {}),
          resolvedScopeSummary: pointerRun!.resolvedScopeSummary
            ? `${pointerRun!.resolvedScopeSummary} → Peer fixes in the working tree`
            : 'Peer fixes in the working tree',
          originReviewers: pointerRun!.originReviewers ? [...pointerRun!.originReviewers] : [...pointerRun!.expected],
          ...(fixedAgents.length > 0 ? { fixedBy: fixedAgents[0], fixedByAgents: fixedAgents } : {}),
          ...(pointerRun!.coordinator
            ? {
                coordinator: {
                  ...pointerRun!.coordinator,
                  ...(orchestrationRunId ? { orchestrationRunId } : {})
                }
              }
            : {})
        }
      : isArchFollowUp
        ? {
            dispatchMode: 'orchestrated' as const,
            ...(pointerRun!.reviewScope ? { reviewScope: pointerRun!.reviewScope } : {}),
            ...(pointerRun!.resolvedScopeSummary ? { resolvedScopeSummary: pointerRun!.resolvedScopeSummary } : {}),
            originReviewers: pointerRun!.originReviewers ? [...pointerRun!.originReviewers] : [...pointerRun!.expected],
            ...(pointerRun!.coordinator
              ? {
                  coordinator: {
                    ...pointerRun!.coordinator,
                    ...(orchestrationRunId ? { orchestrationRunId } : {})
                  }
                }
              : {})
          }
        : {}),
    ...(projectedArchCrossReview ? { architectureCrossReview: projectedArchCrossReview } : {}),
    ...(!isReadOnlyLockedExternal && projectedFixHandoff ? { fixHandoff: projectedFixHandoff } : {}),
    ...(!isReadOnlyLockedExternal && sidecar?.convergenceHalted ? { convergenceHalted: structuredClone(sidecar.convergenceHalted) } : {}),
    ...(sidecar?.userSignOff && sidecar.userSignOff.runId === runId && sidecar.userSignOff.round === effectiveRound
      ? { userSignOff: structuredClone(sidecar.userSignOff) }
      : {}),
    ...(sidecar?.summaryDocPath ? { summaryDocPath: sidecar.summaryDocPath } : {}),
    ...(sidecar?.historyDocPath ? { historyDocPath: sidecar.historyDocPath } : {}),
    ...(sidecar?.summaryUpdatedAt !== undefined ? { summaryUpdatedAt: sidecar.summaryUpdatedAt } : {}),
    ...(sidecar?.summaryFingerprint ? { summaryFingerprint: sidecar.summaryFingerprint } : {}),
    ...(Math.max(sidecar?.reconciledCoordinatorUpdatedAt ?? 0, coordState?.updatedAt ?? 0) > 0
      ? { reconciledCoordinatorUpdatedAt: Math.max(sidecar?.reconciledCoordinatorUpdatedAt ?? 0, coordState?.updatedAt ?? 0) }
      : {}),
    ...(sidecar?.sessionsClosedCount !== undefined ? { sessionsClosedCount: sidecar.sessionsClosedCount } : {}),
    ...(sidecar?.sessionsClosedAt !== undefined ? { sessionsClosedAt: sidecar.sessionsClosedAt } : {}),
    selectionSource: 'configured',
    authorizedSubstitutes: [],
    expected: [...orderedAgents],
    actual: [],
    failed: [],
    reportsComplete: false,
    launched
  }
  if (!isReadOnlyLockedExternal) {
    const history = collectCycleFixHistory(run, isOrchestratedFollowUp ? [pointerRun] : [])
    if (history.length > 0) run.fixHistory = history
  }
  const extLedger = readFindingsLedger(dir)
  if (extLedger) run.findingsLedger = extLedger
  summarize(run)
  if (run.launched.some(x => x.stage === 'reportReady')) {
    recomputeRunDedupedFindings(run)
  }
  return run
}

function scanLatestBucketRun(
  w: FocusedWorkspaceInfo,
  defaultPolicyOrMaxRounds?: number | Partial<CrReviewPolicy>,
  pointerRun?: Run | null
): Run | null {
  let root: string
  try { root = rootDir(false) } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
  let realWorkspace: string
  const isPairedRemote = isPairedRemoteHostId(w.hostId)
  if (isPairedRemote) {
    const norm = normalizeRemoteWorkspacePath(
      w.path,
      w.hostPlatform ?? (w.targetRuntime?.kind === 'paired-remote' ? w.targetRuntime.hostPlatform : 'unknown')
    )
    if (!norm.ok) return null
    realWorkspace = norm.normalized
  } else {
    try { realWorkspace = fs.realpathSync(w.path) } catch { return null }
  }
  const buckets = listCandidateBucketDirs(root, w)
  const maxScan = resolveMaxBucketScanDirs()
  let best: { run: Run; sortTs: number; hasMeta: boolean } | null = null

  for (const bucket of buckets) {
    const recentDirs = selectRecentBucketEntries(bucket.dir, maxScan)
    if (recentDirs.length === 0) continue
    const candidates: Array<{ dir: string; runId: string; sortTs: number; hasMeta: boolean }> = []
    for (const entry of recentDirs) {
      const info = inspectRunDirSortTimestamp(entry.dir, entry.runId)
      if (!info.valid) continue
      candidates.push({ dir: entry.dir, runId: entry.runId, sortTs: info.sortTs, hasMeta: info.hasMeta })
    }
    if (candidates.length === 0) continue
    candidates.sort((a, b) => b.sortTs - a.sortTs || b.runId.localeCompare(a.runId))
    for (const cand of candidates) {
      if (best && cand.sortTs < best.sortTs) break
      let run: Run | null = null
      if (cand.hasMeta) {
        try {
          const meta = readJson(path.join(cand.dir, 'run-meta.json')) as { clientRequestId?: unknown; workspacePath?: unknown; hostId?: unknown }
          if (bucket.unhashed && typeof meta?.workspacePath === 'string') {
            if (isPairedRemote) {
              if (meta.hostId !== w.hostId || !sameRemoteWorkspacePath(meta.workspacePath, realWorkspace, w.hostPlatform)) continue
            } else {
              try { if (!isSameRealPath(fs.realpathSync(meta.workspacePath), realWorkspace)) continue } catch { continue }
            }
          }
          if (typeof meta?.clientRequestId === 'string') run = getRunStatus(meta.clientRequestId)
        } catch {
          run = null
        }
      } else {
        // L10: Fallback round MUST be 1 (never candidates.length).
        run = synthesizeExternalRun(cand.dir, cand.runId, w, realWorkspace, bucket.unhashed, 1, defaultPolicyOrMaxRounds, pointerRun)
      }
      if (!run) continue
      const candidateSortTs = runStartTimestamp(run)
      if (!best || candidateSortTs > best.sortTs || (candidateSortTs === best.sortTs && run.round > best.run.round)) {
        best = { run, sortTs: candidateSortTs, hasMeta: cand.hasMeta }
      }
      break
    }
  }
  return best?.run ?? null
}

export function workspacePointerRun(w: FocusedWorkspaceInfo): Run | null {
  try {
    const pointer = readJson(path.join(safeDir(rootDir(false), '.workspaces', false), workspaceKey(w) + '.json')) as {
      clientRequestId?: unknown
      clearedAt?: unknown
    }
    if (typeof pointer?.clientRequestId !== 'string') return null
    const run = getRunStatus(pointer.clientRequestId)
    if (!run) return null
    if (typeof pointer?.clearedAt === 'number' && Number.isFinite(pointer.clearedAt) && runActivityTimestamp(run) <= pointer.clearedAt) {
      return null
    }
    return run
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    return null
  }
}

export function latestWorkspaceRun(
  w: FocusedWorkspaceInfo,
  defaultPolicyOrMaxRounds?: number | Partial<CrReviewPolicy>
): Run | null {
  let clearedAt = 0
  let pointerRun: Run | null = null
  try {
    const pointer = readJson(path.join(safeDir(rootDir(false), '.workspaces', false), workspaceKey(w) + '.json')) as {
      clientRequestId?: unknown
      clearedAt?: unknown
    }
    if (typeof pointer?.clearedAt === 'number' && Number.isFinite(pointer.clearedAt)) {
      clearedAt = pointer.clearedAt
    }
    if (typeof pointer?.clientRequestId === 'string') {
      pointerRun = getRunStatus(pointer.clientRequestId)
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }
  const bucketRun = scanLatestBucketRun(w, defaultPolicyOrMaxRounds, pointerRun)
  const candidates = [pointerRun, bucketRun].filter((r): r is Run => !!r)
  const visible = clearedAt > 0
    ? candidates.filter(r => runActivityTimestamp(r) > clearedAt)
    : candidates
  if (visible.length === 0) return null
  if (visible.length === 1) return visible[0]
  if (visible[0].reportDir === visible[1].reportDir) return visible[0]
  visible.sort((a, b) =>
    runStartTimestamp(b) - runStartTimestamp(a) ||
    b.round - a.round ||
    runActivityTimestamp(b) - runActivityTimestamp(a)
  )
  return visible[0]
}

/**
 * L1: Gentle retention pruning for settled plugin-managed run directories in a project bucket.
 * Triggered only when creating a new run; strictly skips active runs, pointer-referenced runs,
 * history/previousRunId ancestors of kept runs, non-plugin directories, and symlinks.
 */
export function pruneOldRunsInBucket(
  bucketDirRaw: string,
  options?: { keepMax?: number; protectedRunIds?: Iterable<string> }
): number {
  const keepMax = options?.keepMax !== undefined ? Math.max(0, Math.trunc(options.keepMax)) : resolveMaxRunsPerProject()
  if (keepMax <= 0) return 0
  let bucketDir: string
  let root: string
  try {
    root = rootDir(false)
    bucketDir = assertReportDirInsideRoot(bucketDirRaw)
  } catch {
    return 0
  }
  let subNames: string[]
  try { subNames = fs.readdirSync(bucketDir) } catch { return 0 }

  // Identify only plugin-managed run directories (regular dir, non-symlink, containing regular run-meta.json).
  const managed: Array<{ runId: string; dir: string; sortTs: number; metaPath: string }> = []
  for (const runId of subNames) {
    if (!runId || runId.startsWith('.')) continue
    const full = path.join(bucketDir, runId)
    try {
      const st = fs.lstatSync(full)
      if (!st.isDirectory() || st.isSymbolicLink() || !isSameRealPath(fs.realpathSync(full), full)) continue
      const metaPath = path.join(full, 'run-meta.json')
      const metaSt = fs.lstatSync(metaPath, { throwIfNoEntry: false })
      if (!metaSt?.isFile() || metaSt.isSymbolicLink()) continue
      const sortTs = parseRunIdTimestamp(runId) ?? Math.floor(metaSt.mtimeMs)
      managed.push({ runId, dir: full, sortTs, metaPath })
    } catch {
      continue
    }
  }
  if (managed.length <= keepMax) return 0

  managed.sort((a, b) => b.sortTs - a.sortTs || b.runId.localeCompare(a.runId))

  const protectedIds = new Set<string>(options?.protectedRunIds || [])
  // Protect any run referenced by .workspaces pointer files.
  try {
    const pointersDir = path.join(root, '.workspaces')
    const reqDir = path.join(root, '.requests')
    if (fs.lstatSync(pointersDir, { throwIfNoEntry: false })?.isDirectory()) {
      for (const file of fs.readdirSync(pointersDir)) {
        if (!file.endsWith('.json')) continue
        try {
          const ptr = readJson(path.join(pointersDir, file)) as { clientRequestId?: unknown }
          if (typeof ptr?.clientRequestId !== 'string') continue
          const idx = readJson(path.join(reqDir, requestKey(ptr.clientRequestId))) as { runId?: unknown }
          if (typeof idx?.runId === 'string') protectedIds.add(idx.runId)
        } catch { /* ignore stale pointer */ }
      }
    }
  } catch { /* ignore */ }

  // Protect ancestors referenced via previousRunId or fixHistory by any run within the retention window.
  for (const entry of managed.slice(0, keepMax)) {
    protectedIds.add(entry.runId)
    try {
      const meta = readJson(entry.metaPath) as Partial<CrReviewLaunchResult>
      if (typeof meta.previousRunId === 'string' && meta.previousRunId) {
        protectedIds.add(meta.previousRunId)
      }
      if (typeof meta.retryOfRunId === 'string' && meta.retryOfRunId) {
        protectedIds.add(meta.retryOfRunId)
      }
      if (Array.isArray(meta.carriedForwardSlots)) {
        for (const cf of meta.carriedForwardSlots) {
          if (typeof cf?.sourceRunId === 'string' && cf.sourceRunId) protectedIds.add(cf.sourceRunId)
        }
      }
      if (Array.isArray(meta.fixHistory)) {
        for (const h of meta.fixHistory) {
          if (typeof h?.runId === 'string' && h.runId) protectedIds.add(h.runId)
        }
      }
    } catch { /* ignore unreadable meta */ }
  }

  let pruned = 0
  const reqDir = path.join(root, '.requests')
  for (const entry of managed.slice(keepMax)) {
    if (protectedIds.has(entry.runId)) continue
    let meta: Run
    try {
      meta = readJson(entry.metaPath) as Run
    } catch {
      continue
    }
    if (!meta || meta.runId !== entry.runId) continue
    // Never prune active runs or runs whose dispatcher is still alive.
    if (isRunActive(meta)) continue
    if (!meta.dispatchSettled) {
      const alive = isOwnerInstanceAlive({
        pid: meta.ownerPid,
        instanceId: meta.ownerInstanceId,
        ownerStartedAt: meta.ownerStartedAt
      })
      const activeStartedAt = resolveActiveRunStartedAt(meta)
      const expired = Boolean(activeStartedAt && Date.now() - activeStartedAt > resolveDispatchMaxAgeMs())
      if (alive && !expired) continue
    }
    // Remove matching request index hard-link if it points to this runId.
    try {
      if (typeof meta.clientRequestId === 'string') {
        const reqPath = path.join(reqDir, requestKey(meta.clientRequestId))
        const reqInfo = fs.lstatSync(reqPath, { throwIfNoEntry: false })
        if (reqInfo?.isFile()) {
          const idx = readJson(reqPath) as { runId?: unknown }
          if (idx?.runId === entry.runId) {
            try { fs.unlinkSync(reqPath) } catch { /* ignore */ }
          }
        }
      }
    } catch { /* ignore */ }
    try {
      fs.rmSync(entry.dir, { recursive: true, force: true })
      pruned++
    } catch { /* ignore */ }
  }
  return pruned
}

export function clearWorkspaceRun(w: FocusedWorkspaceInfo): boolean {
  const existing = latestWorkspaceRun(w)
  let root: string
  try { root = rootDir(false) } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw err
  }
  const pointerDir = safeDir(root, '.workspaces', true)
  const file = path.join(pointerDir, workspaceKey(w) + '.json')
  let hadPointer = false
  try {
    const raw = readJson(file) as { clientRequestId?: unknown }
    if (typeof raw?.clientRequestId === 'string') hadPointer = true
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }
  if (!existing && !hadPointer) return false
  const clearedAt = Math.max(Date.now(), existing ? runActivityTimestamp(existing) : 0)
  const tmp = file + '.' + randomUUID()
  fs.writeFileSync(tmp, JSON.stringify({ clearedAt }), { flag: 'wx', mode: 0o600 })
  renameSyncWithRetry(tmp, file)
  return true
}
