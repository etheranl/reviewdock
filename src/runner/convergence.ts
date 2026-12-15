import * as fs from 'node:fs'
import * as path from 'node:path'
import { baseAgentOf, isExtraSlotId, isValidReviewerSlotId, slotKeyOf } from '../config'
import { deduplicateFindings, extractStructuredFindings, normalizeWorkspaceRelativePath } from '../findings'
import type { CrConvergenceHalt, CrStructuredFinding, ReviewerSlotId } from '../protocol'
import { readCoordinatorState, resolveCoordinatorNextRoundDir } from './coordinator-state'
import { collectUnparsedReportSlots, needsMoreCycles, orchestratedWaitStale } from './gate'
import { isBlockingEntryResolved, isBlockingSeverity, readFindingsLedger } from './ledger'
import {
  assertReportDirInsideRoot,
  inspectRunDirSortTimestamp,
  MAX_REPORT_PARSE_BYTES,
  parseRunIdTimestamp,
  readJson,
  readStopRequested,
  readTextPrefix,
  resolveMaxBucketScanDirs,
  sameLocalWorkspacePath,
  selectRecentBucketEntries,
  writeStopRequested
} from './paths'
import { parsePatchTouchedFiles } from './patch'
import {
  parseFixSummaryMarkdown,
  parseReviewReportSummary,
  parseSpecMetadata,
  readReportFindings,
  recomputeRunDedupedFindings
} from './report-parse'
import { collectCycleRunIds } from './run-store'
import type { AgentResult, Run } from './types'

function countBlockingFromFindingsOrReports(run: Run): number {
  if (run.findingsLedger && Array.isArray(run.findingsLedger.entries) && run.findingsLedger.entries.length > 0) {
    return run.findingsLedger.entries.filter(e => isBlockingSeverity(e.severity) && !isBlockingEntryResolved(e)).length
  }
  const deduped = Array.isArray(run.dedupedFindings) && run.dedupedFindings.length > 0
    ? run.dedupedFindings
    : recomputeRunDedupedFindings(run)
  if (deduped.length > 0) {
    return deduped.filter(f => f.severity === 'high' || f.severity === 'medium').length
  }
  let total = 0
  for (const item of run.launched) {
    if (item.findings?.parsed) total += item.findings.blocking
    else if (item.findings?.verdict === 'blocked') total += 1
  }
  return total
}

function readSiblingRoundMetrics(
  dir: string,
  workspacePath: string
): { round: number; blocking: number; fixedFiles: Set<string>; mtimeMs: number } | null {
  const fixedFiles = new Set<string>()
  let entries: string[]
  try { entries = fs.readdirSync(dir) } catch { return null }

  for (const f of entries) {
    if (/^fix-summary-[a-z0-9_-]+\.md$/i.test(f)) {
      const parsed = parseFixSummaryMarkdown(readTextPrefix(path.join(dir, f), MAX_REPORT_PARSE_BYTES))
      for (const cf of parsed.changedFiles || []) {
        const norm = normalizeWorkspaceRelativePath(cf, workspacePath)
        if (norm) fixedFiles.add(norm)
      }
    } else if (/^fix-(?:origin|reviewer-[a-z0-9_-]+|[a-z0-9_-]+)\.patch$/i.test(f)) {
      const rawPatch = readTextPrefix(path.join(dir, f), MAX_REPORT_PARSE_BYTES)
      for (const pf of parsePatchTouchedFiles(rawPatch)) {
        const norm = normalizeWorkspaceRelativePath(pf, workspacePath)
        if (norm) fixedFiles.add(norm)
      }
    }
  }

  const metaPath = path.join(dir, 'run-meta.json')
  try {
    const st = fs.lstatSync(metaPath, { throwIfNoEntry: false })
    if (st?.isFile() && st.size > 0) {
      const prev = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as Run
      if (typeof prev.round === 'number' && prev.round >= 1) {
        if (Array.isArray(prev.fixHandoff?.queue)) {
          for (const step of prev.fixHandoff.queue) {
            for (const f of [...(step.changedFiles || []), ...(step.patchFiles || [])]) {
              const norm = normalizeWorkspaceRelativePath(f, workspacePath)
              if (norm) fixedFiles.add(norm)
            }
          }
        }
        let blocking = 0
        const prevLedger = readFindingsLedger(dir)
        if (prevLedger && prevLedger.entries.length > 0) {
          blocking = prevLedger.entries.filter(e => isBlockingSeverity(e.severity) && !isBlockingEntryResolved(e)).length
        } else if (Array.isArray(prev.dedupedFindings) && prev.dedupedFindings.length > 0) {
          blocking = prev.dedupedFindings.filter(f => f.severity === 'high' || f.severity === 'medium').length
        } else if (Array.isArray(prev.launched)) {
          const collected: CrStructuredFinding[] = []
          for (const item of prev.launched) {
            if (item.reportPath && fs.lstatSync(item.reportPath, { throwIfNoEntry: false })?.isFile()) {
              const raw = readTextPrefix(item.reportPath, MAX_REPORT_PARSE_BYTES)
              collected.push(...extractStructuredFindings(raw, slotKeyOf(item), workspacePath))
            }
          }
          if (collected.length > 0) {
            blocking = deduplicateFindings(collected).filter(f => f.severity === 'high' || f.severity === 'medium').length
          } else {
            for (const item of prev.launched) {
              const fin = item.findings ?? (item.reportPath ? readReportFindings(item.reportPath) : undefined)
              if (fin?.parsed) blocking += fin.blocking
              else if (fin?.verdict === 'blocked') blocking += 1
            }
          }
        }
        return { round: prev.round, blocking, fixedFiles, mtimeMs: Math.floor(st.mtimeMs) }
      }
    }
  } catch { /* fall through to external report scan */ }

  // External round directory without run-meta.json
  const coordState = readCoordinatorState(dir)
  const reports = entries.filter(f => {
    const m = f.match(/^([a-z0-9_-]+)-review\.md$/i)
    return Boolean(m && isValidReviewerSlotId(m[1]))
  })
  if (reports.length === 0) return null
  let round = coordState?.round ?? 0
  let newestMs = coordState?.updatedAt ?? 0
  let sumBlocking = 0
  const collected: CrStructuredFinding[] = []
  for (const rf of reports) {
    const full = path.join(dir, rf)
    const st = fs.lstatSync(full, { throwIfNoEntry: false })
    if (!st?.isFile() || st.size === 0) continue
    newestMs = Math.max(newestMs, Math.floor(st.mtimeMs))
    const slotId = rf.replace(/-review\.md$/i, '')
    const raw = readTextPrefix(full, MAX_REPORT_PARSE_BYTES)
    const fin = parseReviewReportSummary(raw)
    if (!round && fin.round && fin.round > round) round = fin.round
    if (fin.parsed) sumBlocking += fin.blocking
    else if (fin.verdict === 'blocked') sumBlocking += 1
    collected.push(...extractStructuredFindings(raw, slotId, workspacePath))
  }
  if (!round) {
    const m = path.basename(dir).match(/-r(\d+)$/i)
    round = m ? Number(m[1]) : 1
  }
  const blocking = collected.length > 0
    ? deduplicateFindings(collected).filter(f => f.severity === 'high' || f.severity === 'medium').length
    : sumBlocking
  return { round, blocking, fixedFiles, mtimeMs: newestMs }
}

export function evaluateConvergenceHalt(run: Run): CrConvergenceHalt | undefined {
  const fixEnabled = run.fixPlan ? run.fixPlan.executor !== 'none' : Boolean(run.allowDirectFixAndReReview)
  if (!fixEnabled) return undefined
  if (run.stopRequestedAt && run.stopReason !== 'convergence_halted') return undefined
  if (!Number.isSafeInteger(run.round) || run.round < 2) return undefined
  const allReady = run.launched.length > 0 && run.launched.every(x => x.stage === 'reportReady')
  if (!allReady) return undefined
  if (collectUnparsedReportSlots(run.launched).length > 0) return undefined
  if (run.findingsLedger?.missingVerificationSlots && run.findingsLedger.missingVerificationSlots.length > 0) {
    return undefined
  }

  const currentBlocking = countBlockingFromFindingsOrReports(run)
  if (currentBlocking <= 0) return undefined

  let bucketDir: string
  try {
    bucketDir = path.dirname(assertReportDirInsideRoot(run.reportDir))
  } catch {
    return undefined
  }
  const targetPrevRound = run.round - 1
  let prevMetrics: { round: number; blocking: number; fixedFiles: Set<string>; mtimeMs: number } | null = null

  if (run.previousRunId) {
    const candidate = path.join(bucketDir, path.basename(run.previousRunId))
    if (candidate !== run.reportDir) {
      const m = readSiblingRoundMetrics(candidate, run.workspacePath)
      if (m && m.round === targetPrevRound) prevMetrics = m
    }
  }

  if (!prevMetrics) {
    let siblings: string[]
    try { siblings = fs.readdirSync(bucketDir) } catch { siblings = [] }
    for (const name of siblings) {
      if (!name || name.startsWith('.') || name === run.runId) continue
      const full = path.join(bucketDir, name)
      try {
        if (!fs.lstatSync(full).isDirectory()) continue
      } catch {
        continue
      }
      const m = readSiblingRoundMetrics(full, run.workspacePath)
      if (m && m.round === targetPrevRound && (!prevMetrics || m.mtimeMs > prevMetrics.mtimeMs)) {
        prevMetrics = m
      }
    }
  }

  if (!prevMetrics || prevMetrics.blocking <= 0) return undefined
  if (currentBlocking < prevMetrics.blocking) return undefined

  const deduped = Array.isArray(run.dedupedFindings) && run.dedupedFindings.length > 0
    ? run.dedupedFindings
    : recomputeRunDedupedFindings(run)
  const blockingFiles = new Set<string>()
  for (const f of deduped) {
    if ((f.severity === 'high' || f.severity === 'medium') && f.file) {
      const norm = normalizeWorkspaceRelativePath(f.file, run.workspacePath)
      if (norm) blockingFiles.add(norm)
    }
  }
  const oscillatingFiles = Array.from(blockingFiles).filter(f => prevMetrics!.fixedFiles.has(f))

  return {
    reason: oscillatingFiles.length > 0 ? 'oscillation' : 'non-converging',
    previousRound: prevMetrics.round,
    previousBlocking: prevMetrics.blocking,
    currentBlocking,
    ...(oscillatingFiles.length > 0 ? { files: oscillatingFiles.slice(0, 10) } : {})
  }
}

export function applyMechanicalConvergenceHalt(current: Run, dir: string, haltCheck: CrConvergenceHalt): boolean {
  let changed = false
  const now = Date.now()
  const mergedHalt: CrConvergenceHalt = {
    ...haltCheck,
    ...(current.convergenceHalted?.stopFileWrittenAt ? { stopFileWrittenAt: current.convergenceHalted.stopFileWrittenAt } : {}),
    ...(current.convergenceHalted?.notifiedAt ? { notifiedAt: current.convergenceHalted.notifiedAt } : {}),
    ...(current.convergenceHalted?.notifyError ? { notifyError: current.convergenceHalted.notifyError } : {})
  }
  const existingStop = readStopRequested(dir)
  if (!existingStop) {
    writeStopRequested(dir, now, current.stopNotifiedAgents || [], [], {
      reason: 'convergence_halted',
      convergenceHalted: mergedHalt
    })
    mergedHalt.stopFileWrittenAt = now
    current.stopRequestedAt = current.stopRequestedAt ?? now
    current.stopReason = 'convergence_halted'
    changed = true
  } else {
    if (!mergedHalt.stopFileWrittenAt) {
      mergedHalt.stopFileWrittenAt = existingStop.requestedAt
      changed = true
    }
    if (existingStop.reason === 'convergence_halted' && current.stopReason !== 'convergence_halted') {
      current.stopReason = 'convergence_halted'
      changed = true
    }
    if (!current.stopRequestedAt) {
      current.stopRequestedAt = existingStop.requestedAt
      changed = true
    }
  }
  if (JSON.stringify(current.convergenceHalted || null) !== JSON.stringify(mergedHalt)) {
    current.convergenceHalted = mergedHalt
    changed = true
  }
  if (current.fixHandoff && (current.fixHandoff.phase === 'fixing' || current.fixHandoff.phase === 'fixApplied')) {
    const haltReason = mergedHalt.reason === 'oscillation'
      ? `Oscillation detected on ${(mergedHalt.files || []).slice(0, 3).join(', ') || 'patched files'} (R${mergedHalt.previousRound}: ${mergedHalt.previousBlocking} -> R${current.round}: ${mergedHalt.currentBlocking})`
      : `Blocking count did not decrease (R${mergedHalt.previousRound}: ${mergedHalt.previousBlocking} -> R${current.round}: ${mergedHalt.currentBlocking})`
    current.fixHandoff.phase = 'halted'
    current.fixHandoff.haltSource = 'convergence'
    current.fixHandoff.reason = haltReason
    current.fixHandoff.completedAt = current.fixHandoff.completedAt ?? now
    if (Array.isArray(current.fixHandoff.queue)) {
      for (const step of current.fixHandoff.queue) {
        if (step.phase === 'fixing' || step.phase === 'queued') {
          step.phase = 'halted'
          step.haltSource = 'convergence'
          step.reason = haltReason
          step.completedAt = step.completedAt ?? now
        }
      }
    }
    changed = true
  }
  return changed
}

export function findFollowUpRunInBucket(
  current: Run,
  dir: string
): { nextRunId: string; latestRunId: string; allSettled: boolean } | null {
  const bucketDir = path.dirname(dir)
  const now = Date.now()
  const recentEntries = selectRecentBucketEntries(bucketDir, resolveMaxBucketScanDirs())

  // Consume explicit coordinator-state.json nextRoundDir pointer first if present.
  const currentCoordState = readCoordinatorState(dir)
  const explicitNext = resolveCoordinatorNextRoundDir(dir, currentCoordState?.nextRoundDir)
  const entryMap = new Map<string, { dir: string; runId: string; estTs: number; isExplicitPointer?: boolean }>()
  if (explicitNext && explicitNext.runId !== current.runId) {
    entryMap.set(explicitNext.runId, {
      dir: explicitNext.dir,
      runId: explicitNext.runId,
      estTs: currentCoordState?.updatedAt ?? now,
      isExplicitPointer: true
    })
  }
  for (const entry of recentEntries) {
    if (!entryMap.has(entry.runId)) {
      entryMap.set(entry.runId, entry)
    }
  }
  if (entryMap.size === 0) return null

  const minAfterTs = Math.max(
    current.startedAt || 0,
    current.launched.reduce((acc, x) => Math.max(acc, x.completedAt || x.reportMtimeMs || 0), 0)
  )
  const cycleRunIds = collectCycleRunIds(current)
  const followUps: Array<{ runId: string; round: number; sortTs: number; settled: boolean }> = []

  for (const entry of entryMap.values()) {
    const subId = entry.runId
    if (!subId || subId.startsWith('.') || subId === current.runId) continue
    const full = entry.dir
    const info = inspectRunDirSortTimestamp(full, subId)
    if (!info.valid && !entry.isExplicitPointer) continue

    if (info.hasMeta) {
      try {
        const meta = readJson(path.join(full, 'run-meta.json')) as Partial<Run>
        if (meta.workspacePath && current.workspacePath) {
          try {
            if (!sameLocalWorkspacePath(meta.workspacePath, current.workspacePath)) continue
          } catch {
            continue
          }
        }
        const mRound = typeof meta.round === 'number' && Number.isSafeInteger(meta.round) ? meta.round : 0
        const isFollowUp =
          entry.isExplicitPointer ||
          meta.previousRunId === current.runId ||
          (mRound > current.round && (meta.startedAt || info.sortTs) >= (current.startedAt || 0))
        if (!isFollowUp) continue

        const launched = Array.isArray(meta.launched) ? meta.launched : []
        const stopRequested = Boolean(meta.stopRequestedAt || readStopRequested(full))
        let allTerminal = launched.length > 0
        let activityTs = meta.startedAt || 0
        const metaSt = fs.lstatSync(path.join(full, 'run-meta.json'), { throwIfNoEntry: false })
        if (metaSt?.isFile()) activityTs = Math.max(activityTs, Math.floor(metaSt.mtimeMs))
        const evalLaunched: AgentResult[] = launched.map((item) => {
          const repPath = item.reportPath || path.join(full, `${slotKeyOf(item)}-review.md`)
          const repSt = fs.lstatSync(repPath, { throwIfNoEntry: false })
          const hasRep = Boolean(repSt?.isFile() && repSt.size > 0)
          if (!hasRep && item.status !== 'failed' && item.status !== 'cancelled') {
            allTerminal = false
          } else if (hasRep) {
            activityTs = Math.max(activityTs, Math.floor(repSt!.mtimeMs))
          }
          const f = hasRep ? readReportFindings(repPath) : item.findings
          return {
            ...item,
            stage: hasRep ? 'reportReady' : item.stage,
            status: hasRep ? 'accepted' : item.status,
            ...(f ? { findings: f } : {})
          }
        })
        const effRound = mRound || current.round + 1
        const effMaxRounds = typeof meta.maxRounds === 'number' ? meta.maxRounds : current.maxRounds
        const moreCycles = needsMoreCycles({
          round: effRound,
          maxRounds: effMaxRounds,
          allowDirectFixAndReReview: Boolean(meta.allowDirectFixAndReReview ?? current.allowDirectFixAndReReview),
          ...(meta.fixPlan ? { fixPlan: meta.fixPlan } : current.fixPlan ? { fixPlan: current.fixPlan } : {}),
          allowPassAtMaxRoundsWithoutMediumOrHigh:
            meta.allowPassAtMaxRoundsWithoutMediumOrHigh ?? current.allowPassAtMaxRoundsWithoutMediumOrHigh,
          dispatchSettled: true,
          ...(stopRequested ? { stopRequestedAt: meta.stopRequestedAt || now } : {}),
          ...(meta.stopReason ? { stopReason: meta.stopReason } : {}),
          ...(meta.convergenceHalted ? { convergenceHalted: meta.convergenceHalted } : {}),
          ...(meta.fixHandoff ? { fixHandoff: meta.fixHandoff } : {}),
          launched: evalLaunched
        })
        const settled = stopRequested || (allTerminal && !moreCycles) || orchestratedWaitStale(activityTs, now)
        followUps.push({ runId: subId, round: effRound, sortTs: meta.startedAt || info.sortTs, settled })
      } catch {
        continue
      }
      continue
    }

    // Coordinator-created cross-review directory without run-meta.json:
    // Read structured coordinator-state.json first, falling back to spec metadata regexes + M11 bounds.
    const candCoordState = readCoordinatorState(full)
    let entries: string[] = []
    try { entries = fs.readdirSync(full) } catch { continue }
    const specAgents = new Set<ReviewerSlotId>()
    const reportAgents = new Set<ReviewerSlotId>()
    let parsedRound: number | undefined = candCoordState?.round
    let parsedMaxRounds: number | undefined = candCoordState?.maxRounds
    let parsedExpected: ReviewerSlotId[] | undefined = candCoordState?.expectedSlots ?? candCoordState?.expectedReviewers
    let parsedWorkspacePath: string | undefined = candCoordState?.projectDir
    const specPreviousRunIds = new Set<string>()
    if (candCoordState?.previousRunId) {
      specPreviousRunIds.add(candCoordState.previousRunId)
    }
    let activityTs = candCoordState?.updatedAt || 0
    for (const name of entries) {
      const entrySt = fs.lstatSync(path.join(full, name), { throwIfNoEntry: false })
      if (entrySt?.isFile()) activityTs = Math.max(activityTs, Math.floor(entrySt.mtimeMs))
      const sm = name.match(/^spec-([a-z0-9_-]+)\.md$/)
      if (sm && isValidReviewerSlotId(sm[1])) {
        const slot = sm[1]
        specAgents.add(slot)
        const specMeta = parseSpecMetadata(readTextPrefix(path.join(full, name)), bucketDir)
        if (!parsedRound && specMeta.round) parsedRound = specMeta.round
        if (!parsedMaxRounds && specMeta.maxRounds) parsedMaxRounds = specMeta.maxRounds
        if (!parsedExpected && specMeta.expected) parsedExpected = specMeta.expected
        if (!parsedWorkspacePath && specMeta.workspacePath) parsedWorkspacePath = specMeta.workspacePath
        if (!candCoordState?.previousRunId && specMeta.previousRunIds) {
          for (const pid of specMeta.previousRunIds) specPreviousRunIds.add(pid)
        }
        continue
      }
      const rm = name.match(/^([a-z0-9_-]+)-review\.md$/)
      if (rm && isValidReviewerSlotId(rm[1])) {
        const repFile = path.join(full, name)
        if (entrySt?.isFile() && entrySt.size > 0) {
          reportAgents.add(rm[1])
          if (!parsedRound) {
            const rf = readReportFindings(repFile)
            if (rf?.round) parsedRound = rf.round
          }
        }
      }
    }
    if (specAgents.size === 0 && reportAgents.size === 0 && !candCoordState && !entry.isExplicitPointer) continue

    // M11: Enforce workspace match & time lower bound (unless linked by explicit current coordinator-state nextRoundDir).
    if (parsedWorkspacePath && current.workspacePath && !sameLocalWorkspacePath(parsedWorkspacePath, current.workspacePath)) {
      continue
    }
    const candTs = info.sortTs || activityTs
    const explicitPrevMatch = Boolean(candCoordState?.previousRunId && cycleRunIds.has(candCoordState.previousRunId))
    if (current.startedAt && candTs < current.startedAt && !entry.isExplicitPointer && !explicitPrevMatch) continue

    // M11: If the external state or spec explicitly references sibling runId(s), verify lineage belongs to current cycle.
    if (specPreviousRunIds.size > 0 && !entry.isExplicitPointer) {
      const matchesCurrentCycle = Array.from(specPreviousRunIds).some((refId) => {
        if (cycleRunIds.has(refId)) return true
        const refTs = parseRunIdTimestamp(refId)
        return Boolean(refTs && current.startedAt && refTs >= current.startedAt)
      })
      if (!matchesCurrentCycle) continue
    }

    if (!parsedRound) {
      const dirRoundMatch = subId.match(/(?:^|[-_])r(\d+)(?:$|[-_])/i)
      if (dirRoundMatch) parsedRound = Number(dirRoundMatch[1])
    }
    const isFollowUp =
      entry.isExplicitPointer ||
      explicitPrevMatch ||
      (typeof parsedRound === 'number' && parsedRound > current.round && (!current.startedAt || candTs >= current.startedAt)) ||
      (!parsedRound && minAfterTs > 0 && candTs > minAfterTs)
    if (!isFollowUp) continue

    const effRound = parsedRound ?? current.round + 1
    const effMaxRounds = parsedMaxRounds ?? current.maxRounds
    const expectedList = parsedExpected && parsedExpected.length > 0
      ? parsedExpected
      : Array.from(new Set([...specAgents, ...reportAgents]))
    const stopRequested = Boolean(readStopRequested(full))
    const allReportsHere = expectedList.length > 0 && expectedList.every(a => reportAgents.has(a))
    const evalLaunched: AgentResult[] = expectedList.map((slotId) => {
      const baseAgent = baseAgentOf(slotId)
      const repPath = path.join(full, `${slotId}-review.md`)
      const hasRep = reportAgents.has(slotId)
      const f = hasRep ? readReportFindings(repPath) : undefined
      return {
        agent: baseAgent,
        ...(isExtraSlotId(slotId) ? { slotId } : {}),
        status: 'accepted',
        stage: hasRep ? 'reportReady' : 'promptDelivered',
        requested: {},
        effective: {},
        reportPath: repPath,
        ...(f ? { findings: f } : {})
      }
    })
    const moreCycles = needsMoreCycles({
      round: effRound,
      maxRounds: effMaxRounds,
      allowDirectFixAndReReview: Boolean(current.allowDirectFixAndReReview),
      ...(current.fixPlan ? { fixPlan: current.fixPlan } : {}),
      allowPassAtMaxRoundsWithoutMediumOrHigh: current.allowPassAtMaxRoundsWithoutMediumOrHigh,
      dispatchSettled: true,
      ...(stopRequested ? { stopRequestedAt: now } : {}),
      launched: evalLaunched
    })
    const coordSettledTerminal = Boolean(
      candCoordState && (candCoordState.phase === 'completed' || candCoordState.phase === 'halted' || candCoordState.phase === 'skipped')
    )
    const settled = stopRequested || (allReportsHere && (!moreCycles || coordSettledTerminal)) || orchestratedWaitStale(activityTs, now)
    followUps.push({ runId: subId, round: effRound, sortTs: candTs, settled })
  }

  if (followUps.length === 0) return null
  followUps.sort((a, b) => a.round - b.round || a.sortTs - b.sortTs || a.runId.localeCompare(b.runId))
  const first = followUps[0]
  const latest = followUps[followUps.length - 1]
  return {
    nextRunId: first.runId,
    latestRunId: latest.runId,
    allSettled: latest.settled
  }
}
