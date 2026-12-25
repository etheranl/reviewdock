import * as fs from 'node:fs'
import * as path from 'node:path'
import { baseAgentOf, DEFAULT_AGENT_ORDER, isExtraSlotId, isValidReviewerSlotId, slotKeyOf } from '../config'
import { clusterStructuredFindings, extractStructuredFindings, normalizeIssueId } from '../findings'
import type {
  AgentId,
  CrArchitectureCrossReviewState,
  CrFindingsLedger,
  CrFixHandoffState,
  CrFixHistoryEntry,
  CrFixPlan,
  CrFixPlanConfirmationState,
  CrFixStep,
  CrGateVerdict,
  CrGetRoundSnapshotResult,
  CrLeadConfirmationState,
  CrManualContinuationEntry,
  CrManualExtensionEntry,
  CrReviewAgentLaunchResult,
  CrRoundIndexEntry,
  CrRoundSnapshot,
  CrRoundSnapshotFinding,
  CrRoundSnapshotFixPlan,
  CrRoundSnapshotFixProcess,
  CrRoundSnapshotFixStep,
  CrRoundSnapshotLead,
  CrRoundSnapshotSlot,
  CrRoundStorageKind,
  CrRunGate,
  FixerRole,
  FixStepPhase,
  LedgerFindingEntry,
  ReviewMode,
  ReviewScopeMode,
  ReviewVerificationResult,
  ReviewerSlotId
} from '../protocol'
import { readCoordinatorState } from './coordinator-state'
import { computeLedgerOpenCounts, evaluateGate, resolveFixPatchFileName } from './gate'
import { isEntryExcludedByLead, isLedgerEntryClosed, readFindingsLedger, readFindingsLedgerFromFile, sortLedgerEntriesByPriority } from './ledger'
import {
  assertReportDirInsideRoot,
  atomicWriteFile,
  MAX_REPORT_PARSE_BYTES,
  parseRunIdTimestamp,
  readBoundedUtf8,
  readExternalRunSidecar,
  readJson,
  readTextPrefix,
  resolveRegularFileInsideDir
} from './paths'
import {
  LEAD_CONFIRMATION_FILENAME,
  parseFixSummaryMarkdown,
  parseReviewCoverageBlock,
  parseReviewReportSummary,
  parseSpecMetadata,
  readLeadConfirmationReport
} from './report-parse'
import type { Run } from './types'

export const ROUND_SNAPSHOTS_DIR = 'round-snapshots'

const MAX_LINEAGE_HOPS = 20
const MAX_SNAPSHOT_BYTES = 60 * 1024
const MAX_PATCH_SCAN_BYTES = 512 * 1024
const ROUND_INDEX_CACHE_TTL_MS = 15_000
const ROUND_INDEX_CACHE_MAX_ENTRIES = 64

export type FrozenRoundSnapshotFile = {
  schemaVersion: 1
  runId: string
  round: number
  maxRounds: number
  artifactRelDir: string
  frozenAt: number
  reviewMode: ReviewMode
  reviewScope?: ReviewScopeMode
  resolvedScopeSummary?: string
  startedAt?: number
  completedAt?: number
  gate?: CrRunGate
  expected?: ReviewerSlotId[]
  fixPlan?: CrFixPlan
  launched: CrReviewAgentLaunchResult[]
  leadReviewer?: ReviewerSlotId
  leadConfirmation?: CrLeadConfirmationState
  fixPlanConfirmation?: CrFixPlanConfirmationState
  fixHandoff?: CrFixHandoffState
  architectureCrossReview?: CrArchitectureCrossReviewState
  manualExtensions?: CrManualExtensionEntry[]
  manualContinuations?: CrManualContinuationEntry[]
}

export type ResolvedRoundNode = {
  round: number
  runId: string
  storageKind: CrRoundStorageKind
  parentRunDir: string
  artifactDir: string
  artifactRelDir: string
}

type RoundIndexCacheEntry = {
  expiresAt: number
  rounds?: CrRoundIndexEntry[]
}

const roundIndexCache = new Map<string, RoundIndexCacheEntry>()

export function clearRoundIndexCache(): void {
  roundIndexCache.clear()
}

function truncateText(text: string, maxLen: number): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (clean.length <= maxLen) return clean
  return clean.slice(0, Math.max(1, maxLen - 1)).trimEnd() + '…'
}

function extractConciseHighlights(markdown: string, maxItems = 5, lineMaxChars = 160): string[] {
  const stripped = markdown.replace(/^<!--\s*reviewdock-(?:fix-)?summary[\s\S]*?-->\s*/i, '')
  const lines = stripped.split(/\r?\n/)
  const priority: string[] = []
  const fallback: string[] = []
  const seen = new Set<string>()
  let inFence = false

  const signalRe = /\b(high|medium|low|critical|blocker|p0|p1|p2|bug|defect|regression|fix|fixed|changed|tests?|verified|RD-\d+)\b|高危|中危|低危|严重|阻塞|缺陷|问题|修复|改动|验证|测试/i
  const filePathRe = /(?:^|[\s(`])[\w./-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|swift|rb|c|cc|cpp|h|hpp|cs|php|html|css|scss|json|yaml|yml|toml|sql|sh|md)(?::\d+)?/i

  const pushUnique = (bucket: string[], raw: string) => {
    const cleaned = truncateText(
      raw
        .replace(/^#{1,6}\s+/, '')
        .replace(/^[-*+]\s+/, '')
        .replace(/^\d+[.)]\s+/, '')
        .replace(/^\[[ xX]\]\s+/, ''),
      lineMaxChars
    )
    if (!cleaned || cleaned.length < 4) return
    if (/^[-|:=\s]+$/.test(cleaned)) return
    const key = cleaned.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    bucket.push(cleaned)
  }

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (trimmed.startsWith('```')) {
      inFence = !inFence
      continue
    }
    if (inFence || !trimmed || /^---+$/.test(trimmed) || /^\|?[\s:-]+\|/.test(trimmed)) continue
    const isBulletOrHeading = /^(?:#{2,4}\s+|[-*+]\s+|\d+[.)]\s+)/.test(trimmed)
    if (isBulletOrHeading && (signalRe.test(trimmed) || filePathRe.test(trimmed))) {
      pushUnique(priority, trimmed)
      if (priority.length >= maxItems) break
    } else if (!trimmed.startsWith('#') && !trimmed.startsWith('|') && fallback.length < 3) {
      pushUnique(fallback, trimmed)
    }
  }
  return (priority.length > 0 ? priority : fallback).slice(0, maxItems)
}

function isSafePathSegment(id: string | undefined): id is string {
  if (typeof id !== 'string') return false
  const trimmed = id.trim()
  if (!trimmed || trimmed === '.' || trimmed === '..') return false
  return path.basename(trimmed) === trimmed && !trimmed.includes('/') && !trimmed.includes('\\')
}

export function frozenRoundSnapshotPath(parentRunDir: string, round: number): string {
  return path.join(parentRunDir, ROUND_SNAPSHOTS_DIR, `round-${round}.json`)
}

export function frozenReviewSummaryPath(parentRunDir: string, round: number): string {
  return path.join(parentRunDir, ROUND_SNAPSHOTS_DIR, `review-summary-r${round}.md`)
}

export function readFrozenRoundSnapshot(parentRunDir: string, round: number): FrozenRoundSnapshotFile | null {
  try {
    const safeDir = assertReportDirInsideRoot(parentRunDir)
    const fp = frozenRoundSnapshotPath(safeDir, round)
    const info = resolveRegularFileInsideDir(safeDir, fp)
    if (!info || info.size === 0 || info.size > 4 * 1024 * 1024) return null
    const parsed = JSON.parse(fs.readFileSync(info.path, 'utf8')) as Partial<FrozenRoundSnapshotFile>
    if (!parsed || parsed.schemaVersion !== 1 || parsed.round !== round || !Array.isArray(parsed.launched)) {
      return null
    }
    return parsed as FrozenRoundSnapshotFile
  } catch {
    return null
  }
}

/**
 * Freeze the settling/completed round's metadata and review-summary.md before an in-place
 * continuation (`continueFixAndReReview` / `continueNextRound`) overwrites root `run-meta.json`,
 * `coordinator-state.json`, and `review-summary.md`.
 */
export function freezePriorRoundSnapshot(run: Run, reportDirRaw: string, fromRound: number, nowMs = Date.now()): void {
  const reportDir = assertReportDirInsideRoot(reportDirRaw)
  const snapDir = path.join(reportDir, ROUND_SNAPSHOTS_DIR)
  fs.mkdirSync(snapDir, { recursive: true, mode: 0o700 })

  const isSubdirRound = Boolean(
    typeof run.manualContinueRound === 'number' &&
    run.manualContinueRound === fromRound &&
    fs.lstatSync(path.join(reportDir, `round-${fromRound}`), { throwIfNoEntry: false })?.isDirectory()
  )
  const artifactRelDir = isSubdirRound ? `round-${fromRound}` : ''
  const gate = evaluateGate(run)

  const frozen: FrozenRoundSnapshotFile = {
    schemaVersion: 1,
    runId: run.runId,
    round: fromRound,
    maxRounds: Number.isSafeInteger(run.maxRounds) && run.maxRounds >= 1 ? run.maxRounds : fromRound,
    artifactRelDir,
    frozenAt: nowMs,
    reviewMode: run.reviewMode ?? 'code',
    ...(run.reviewScope ? { reviewScope: run.reviewScope } : {}),
    ...(run.resolvedScopeSummary ? { resolvedScopeSummary: run.resolvedScopeSummary } : {}),
    ...(run.activeRoundStartedAt ?? run.startedAt ? { startedAt: run.activeRoundStartedAt ?? run.startedAt } : {}),
    ...(run.completedAt ? { completedAt: run.completedAt } : {}),
    gate: structuredClone(gate),
    ...(Array.isArray(run.expected) && run.expected.length > 0 ? { expected: [...run.expected] } : {}),
    ...(run.fixPlan ? { fixPlan: structuredClone(run.fixPlan) } : {}),
    launched: structuredClone(run.launched),
    ...(run.leadReviewer ? { leadReviewer: run.leadReviewer } : {}),
    ...(run.leadConfirmation ? { leadConfirmation: structuredClone(run.leadConfirmation) } : {}),
    ...(run.fixPlanConfirmation ? { fixPlanConfirmation: structuredClone(run.fixPlanConfirmation) } : {}),
    ...(run.fixHandoff ? { fixHandoff: structuredClone(run.fixHandoff) } : {}),
    ...(run.architectureCrossReview ? { architectureCrossReview: structuredClone(run.architectureCrossReview) } : {}),
    ...(Array.isArray(run.manualExtensions) && run.manualExtensions.length > 0
      ? { manualExtensions: structuredClone(run.manualExtensions) }
      : {}),
    ...(Array.isArray(run.manualContinuations) && run.manualContinuations.length > 0
      ? { manualContinuations: structuredClone(run.manualContinuations) }
      : {})
  }
  atomicWriteFile(frozenRoundSnapshotPath(reportDir, fromRound), JSON.stringify(frozen, null, 2) + '\n')

  // Backup root review-summary.md for fromRound if not already archived.
  const archiveSummary = frozenReviewSummaryPath(reportDir, fromRound)
  if (!fs.lstatSync(archiveSummary, { throwIfNoEntry: false })?.isFile()) {
    const rootSummary = resolveRegularFileInsideDir(reportDir, path.join(reportDir, 'review-summary.md'))
    if (rootSummary && rootSummary.size > 0) {
      const { content } = readBoundedUtf8(rootSummary.path, 512 * 1024)
      if (content.trim()) {
        atomicWriteFile(archiveSummary, content)
      }
    }
  }
}

function readDirMetaSummary(dir: string): {
  runMeta: Run | null
  previousRunId?: string
  roundHint?: number
  subdirRounds: number[]
} {
  let runMeta: Run | null = null
  const metaPath = path.join(dir, 'run-meta.json')
  try {
    const st = fs.lstatSync(metaPath, { throwIfNoEntry: false })
    if (st?.isFile() && st.size > 0) {
      const parsed = readJson(metaPath) as Run
      if (parsed && typeof parsed.runId === 'string') runMeta = parsed
    }
  } catch {
    runMeta = null
  }

  let previousRunId: string | undefined = isSafePathSegment(runMeta?.previousRunId) ? runMeta.previousRunId : undefined
  let roundHint: number | undefined =
    typeof runMeta?.round === 'number' && Number.isSafeInteger(runMeta.round) && runMeta.round >= 1
      ? runMeta.round
      : undefined

  const coordState = readCoordinatorState(dir)
  if (!previousRunId && isSafePathSegment(coordState?.previousRunId)) {
    previousRunId = coordState.previousRunId
  }
  if (!roundHint && typeof coordState?.round === 'number' && Number.isSafeInteger(coordState.round) && coordState.round >= 1) {
    roundHint = coordState.round
  }

  const subdirRounds: number[] = []
  let entries: string[] = []
  try {
    entries = fs.readdirSync(dir)
  } catch {
    entries = []
  }

  const specParents = new Set<string>()
  for (const name of entries) {
    const roundMatch = name.match(/^round-(\d+)$/i)
    if (roundMatch) {
      const r = Number(roundMatch[1])
      if (Number.isSafeInteger(r) && r >= 1 && r <= 50) {
        const full = path.join(dir, name)
        const st = fs.lstatSync(full, { throwIfNoEntry: false })
        if (st?.isDirectory() && !st.isSymbolicLink()) {
          subdirRounds.push(r)
        }
      }
      continue
    }
    if (!previousRunId || !roundHint) {
      const specMatch = name.match(/^spec-([a-z0-9_-]+)\.md$/)
      if (specMatch && isValidReviewerSlotId(specMatch[1])) {
        const full = path.join(dir, name)
        const st = fs.lstatSync(full, { throwIfNoEntry: false })
        if (st?.isFile()) {
          const parsedSpec = parseSpecMetadata(readTextPrefix(full))
          if (!previousRunId) {
            for (const id of parsedSpec.declaredPreviousRunIds ?? []) {
              if (isSafePathSegment(id)) specParents.add(id)
            }
          }
          if (!roundHint && parsedSpec.round) {
            roundHint = parsedSpec.round
          }
        }
      }
    }
  }
  subdirRounds.sort((a, b) => a - b)

  if (!previousRunId && specParents.size === 1) {
    previousRunId = [...specParents][0]
  }
  if (!roundHint) {
    const dirName = path.basename(dir)
    const m = dirName.match(/(?:^|[-_])r(\d+)$/i)
    if (m) {
      const n = Number(m[1])
      if (Number.isSafeInteger(n) && n >= 1 && n <= 20) roundHint = n
    }
  }
  if (!roundHint) {
    const ledger = readFindingsLedger(dir)
    if (ledger?.round) roundHint = ledger.round
  }
  return { runMeta, previousRunId, roundHint, subdirRounds }
}

function resolveDirBaseRound(
  dir: string,
  meta: Run | null,
  roundHint: number | undefined,
  subdirRounds: number[],
  prevEmittedRound: number
): number {
  // 1. Check frozen root snapshot (artifactRelDir === '')
  const snapDir = path.join(dir, ROUND_SNAPSHOTS_DIR)
  try {
    if (fs.lstatSync(snapDir, { throwIfNoEntry: false })?.isDirectory()) {
      for (const name of fs.readdirSync(snapDir)) {
        const m = name.match(/^round-(\d+)\.json$/i)
        if (!m) continue
        const r = Number(m[1])
        const frozen = readFrozenRoundSnapshot(dir, r)
        if (frozen && frozen.artifactRelDir === '') {
          return frozen.round
        }
      }
    }
  } catch {
    // ignore
  }

  // 2. If in-place subdirs exist, infer earliest base round from manualExtensions / manualContinuations or subdirRounds[0] - 1
  if (subdirRounds.length > 0) {
    const fromCandidates: number[] = []
    if (Array.isArray(meta?.manualExtensions)) {
      for (const e of meta.manualExtensions) {
        if (typeof e?.fromRound === 'number' && Number.isSafeInteger(e.fromRound) && e.fromRound >= 1) {
          fromCandidates.push(e.fromRound)
        }
      }
    }
    if (Array.isArray(meta?.manualContinuations)) {
      for (const c of meta.manualContinuations) {
        if (typeof c?.fromRound === 'number' && Number.isSafeInteger(c.fromRound) && c.fromRound >= 1) {
          fromCandidates.push(c.fromRound)
        }
      }
    }
    const minSubdir = subdirRounds[0]
    const inferredFromSubdir = Math.max(1, minSubdir - 1)
    if (fromCandidates.length > 0) {
      const minFrom = Math.min(...fromCandidates)
      if (minFrom < minSubdir) return minFrom
    }
    return inferredFromSubdir
  }

  // 3. Plain sibling directory without in-place subdirs
  if (roundHint && roundHint >= 1) return roundHint
  return prevEmittedRound + 1
}

/**
 * Unified linear Round Lineage Resolver supporting:
 * - Mechanism A: `previousRunId` chained sibling directories (managed & external)
 * - Mechanism B: in-place `round-<k>/` continuation subdirectories inside the same `reportDir`
 * - Mixed cycles: e.g. R1 (dir A) -> R2 (dir B sibling) -> R3 (dir B/round-3/ in-place)
 */
export function resolveRunRoundLineage(latestRun: Run): ResolvedRoundNode[] {
  let reportDir: string
  let bucketDir: string
  try {
    reportDir = assertReportDirInsideRoot(latestRun.reportDir)
    bucketDir = assertReportDirInsideRoot(path.dirname(reportDir))
  } catch {
    return []
  }

  // Walk sibling directories backwards via previousRunId
  const siblingChainReversed: Array<{
    dir: string
    runId: string
    info: ReturnType<typeof readDirMetaSummary>
  }> = []
  const visitedDirs = new Set<string>()

  let curDir: string | null = reportDir
  let curRunId = latestRun.runId
  let hops = 0
  while (curDir && hops <= MAX_LINEAGE_HOPS) {
    hops++
    if (visitedDirs.has(curDir)) break
    visitedDirs.add(curDir)
    const info = readDirMetaSummary(curDir)
    siblingChainReversed.push({ dir: curDir, runId: curRunId, info })

    const nextPrevId =
      curDir === reportDir && isSafePathSegment(latestRun.previousRunId)
        ? latestRun.previousRunId
        : info.previousRunId
    if (!nextPrevId || !isSafePathSegment(nextPrevId)) break
    const candidateDir = path.join(bucketDir, nextPrevId)
    try {
      const safePrevDir = assertReportDirInsideRoot(candidateDir)
      if (path.dirname(safePrevDir) !== bucketDir) break
      const st = fs.lstatSync(safePrevDir, { throwIfNoEntry: false })
      if (!st?.isDirectory() || st.isSymbolicLink()) break
      curDir = safePrevDir
      curRunId = nextPrevId
    } catch {
      break
    }
  }

  const siblingChain = siblingChainReversed.reverse()
  const byRound = new Map<number, ResolvedRoundNode>()
  let lastRound = 0

  for (const seg of siblingChain) {
    const metaForDir = seg.dir === reportDir ? latestRun : seg.info.runMeta
    const effectiveHint = seg.dir === reportDir ? latestRun.round : seg.info.roundHint
    const baseRound = resolveDirBaseRound(seg.dir, metaForDir, effectiveHint, seg.info.subdirRounds, lastRound)
    const hasSubdirs = seg.info.subdirRounds.length > 0
    const rootStorage: CrRoundStorageKind = hasSubdirs ? 'inplace-root' : 'sibling'

    byRound.set(baseRound, {
      round: baseRound,
      runId: seg.runId,
      storageKind: rootStorage,
      parentRunDir: seg.dir,
      artifactDir: seg.dir,
      artifactRelDir: ''
    })
    lastRound = Math.max(lastRound, baseRound)

    for (const subR of seg.info.subdirRounds) {
      const subDir = path.join(seg.dir, `round-${subR}`)
      byRound.set(subR, {
        round: subR,
        runId: seg.runId,
        storageKind: 'inplace-subdir',
        parentRunDir: seg.dir,
        artifactDir: subDir,
        artifactRelDir: `round-${subR}`
      })
      lastRound = Math.max(lastRound, subR)
    }
  }

  // Ensure the active latestRun.round is always represented cleanly
  const currentRound = Number.isSafeInteger(latestRun.round) && latestRun.round >= 1 ? latestRun.round : 1
  if (!byRound.has(currentRound)) {
    const subCandidate = path.join(reportDir, `round-${currentRound}`)
    const hasSub = Boolean(fs.lstatSync(subCandidate, { throwIfNoEntry: false })?.isDirectory())
    byRound.set(currentRound, {
      round: currentRound,
      runId: latestRun.runId,
      storageKind: hasSub ? 'inplace-subdir' : 'sibling',
      parentRunDir: reportDir,
      artifactDir: hasSub ? subCandidate : reportDir,
      artifactRelDir: hasSub ? `round-${currentRound}` : ''
    })
  }

  return Array.from(byRound.values()).sort((a, b) => a.round - b.round)
}

function readReviewSummaryRoundHeader(filePath: string): { round?: number; verdict?: CrGateVerdict; high?: number; medium?: number; low?: number } | null {
  try {
    const text = readTextPrefix(filePath, 2048)
    const m = text.match(/<!--\s*reviewdock-run-summary\s+(\{[\s\S]*?\})\s*-->/i)
    if (!m?.[1]) return null
    const parsed = JSON.parse(m[1]) as Record<string, unknown>
    const round = typeof parsed.round === 'number' && Number.isSafeInteger(parsed.round) ? parsed.round : undefined
    const verdict = typeof parsed.verdict === 'string' ? (parsed.verdict as CrGateVerdict) : undefined
    const high = typeof parsed.high === 'number' && Number.isFinite(parsed.high) ? parsed.high : undefined
    const medium = typeof parsed.medium === 'number' && Number.isFinite(parsed.medium) ? parsed.medium : undefined
    const low = typeof parsed.low === 'number' && Number.isFinite(parsed.low) ? parsed.low : undefined
    return { round, verdict, high, medium, low }
  } catch {
    return null
  }
}

function hasAnyFixArtifactsInDir(dir: string): boolean {
  try {
    for (const name of fs.readdirSync(dir)) {
      if (/^fix-summary-[a-z0-9_-]+\.md$/i.test(name) || /^fix-[a-z0-9_-]+\.patch$/i.test(name)) {
        const st = fs.lstatSync(path.join(dir, name), { throwIfNoEntry: false })
        if (st?.isFile() && st.size > 0) return true
      }
    }
  } catch {
    // ignore
  }
  return false
}

function readRoundLedgerForNode(
  node: ResolvedRoundNode,
  latestRun: Run,
  isLatest: boolean
): CrFindingsLedger | null {
  if (isLatest) {
    return latestRun.findingsLedger ?? readFindingsLedger(node.parentRunDir)
  }
  const nextPrevLedger = readFindingsLedgerFromFile(
    path.join(node.parentRunDir, `round-${node.round + 1}`, 'previous-ledger.json'),
    node.parentRunDir
  )
  if (nextPrevLedger && nextPrevLedger.round === node.round) {
    return nextPrevLedger
  }
  if (node.storageKind === 'sibling') {
    const siblingLedger = readFindingsLedger(node.artifactDir)
    if (siblingLedger && siblingLedger.round === node.round) {
      return siblingLedger
    }
  }
  return null
}

function reconcileGateCountsWithRoundLedger(
  gate: CrRunGate,
  ledger: CrFindingsLedger | null,
  launched: readonly CrReviewAgentLaunchResult[],
  round: number
): CrRunGate {
  if (!ledger || !Array.isArray(ledger.entries)) return gate
  const hasReady = launched.some(x => x.stage === 'reportReady')
  if (ledger.leadConfirmationStatus !== 'confirmed' && !(ledger.entries.length > 0 && hasReady)) {
    return gate
  }
  const recomputed = computeLedgerOpenCounts(ledger, launched, round, {
    high: gate.high,
    medium: gate.medium,
    low: gate.low,
    info: gate.info
  })
  const blocking = recomputed.high + recomputed.medium
  const advisory = recomputed.low + recomputed.info
  const total = blocking + advisory
  if (
    gate.high === recomputed.high &&
    gate.medium === recomputed.medium &&
    gate.low === recomputed.low &&
    gate.info === recomputed.info &&
    gate.blocking === blocking &&
    gate.advisory === advisory &&
    gate.total === total
  ) {
    return gate
  }
  return {
    ...gate,
    high: recomputed.high,
    medium: recomputed.medium,
    low: recomputed.low,
    info: recomputed.info,
    blocking,
    advisory,
    total
  }
}

function summarizeNodeForIndex(node: ResolvedRoundNode, latestRun: Run): CrRoundIndexEntry {
  const isCurrent = node.round === latestRun.round && node.runId === latestRun.runId
  const roundLedger = readRoundLedgerForNode(node, latestRun, isCurrent)
  const nextOwnerNotes = resolveRegularFileInsideDir(
    node.parentRunDir,
    path.join(node.parentRunDir, `round-${node.round + 1}`, 'owner-notes.md')
  )
  const selfOwnerNotes =
    node.artifactRelDir
      ? resolveRegularFileInsideDir(node.parentRunDir, path.join(node.artifactDir, 'owner-notes.md'))
      : null
  const hasOwnerNotes = Boolean(nextOwnerNotes || selfOwnerNotes)

  if (isCurrent) {
    const rawGate = latestRun.gate ?? evaluateGate(latestRun)
    const g = reconcileGateCountsWithRoundLedger(rawGate, roundLedger, latestRun.launched, node.round)
    return {
      round: node.round,
      runId: node.runId,
      storageKind: node.storageKind,
      verdict: g.verdict,
      high: g.high,
      medium: g.medium,
      low: g.low,
      ...(Boolean(latestRun.fixHandoff) || hasAnyFixArtifactsInDir(node.artifactDir) ? { hasFix: true } : {}),
      ...(hasOwnerNotes ? { hasOwnerNotes: true } : {}),
      ...(latestRun.completedAt ? { completedAt: latestRun.completedAt } : {})
    }
  }

  // 1. Frozen snapshot
  const frozen = readFrozenRoundSnapshot(node.parentRunDir, node.round)
  if (frozen) {
    const g = frozen.gate
      ? reconcileGateCountsWithRoundLedger(frozen.gate, roundLedger, frozen.launched, node.round)
      : undefined
    return {
      round: node.round,
      runId: node.runId,
      storageKind: node.storageKind,
      ...(g?.verdict ? { verdict: g.verdict } : {}),
      ...(g ? { high: g.high, medium: g.medium, low: g.low } : {}),
      ...(Boolean(frozen.fixHandoff) || hasAnyFixArtifactsInDir(node.artifactDir) ? { hasFix: true } : {}),
      ...(hasOwnerNotes ? { hasOwnerNotes: true } : {}),
      ...(frozen.completedAt ? { completedAt: frozen.completedAt } : {})
    }
  }

  // 2. Sibling run-meta.json (only when not overwritten by a later in-place round)
  if (node.storageKind === 'sibling') {
    const metaInfo = resolveRegularFileInsideDir(node.artifactDir, path.join(node.artifactDir, 'run-meta.json'))
    if (metaInfo) {
      try {
        const meta = readJson(metaInfo.path) as Run
        if (meta && meta.round === node.round) {
          const rawGate = meta.gate ?? evaluateGate(meta)
          const g = reconcileGateCountsWithRoundLedger(rawGate, roundLedger, meta.launched, node.round)
          return {
            round: node.round,
            runId: node.runId,
            storageKind: node.storageKind,
            verdict: g.verdict,
            high: g.high,
            medium: g.medium,
            low: g.low,
            ...(Boolean(meta.fixHandoff) || hasAnyFixArtifactsInDir(node.artifactDir) ? { hasFix: true } : {}),
            ...(hasOwnerNotes ? { hasOwnerNotes: true } : {}),
            ...(meta.completedAt ? { completedAt: meta.completedAt } : {})
          }
        }
      } catch {
        // fall through
      }
    }
  }

  // 3. Archived or root review-summary.md header comment (fast single read)
  const summaryCandidates = [
    frozenReviewSummaryPath(node.parentRunDir, node.round),
    ...(node.storageKind === 'sibling' ? [path.join(node.artifactDir, 'review-summary.md')] : [])
  ]
  let verdict: CrGateVerdict | undefined
  let high: number | undefined
  let medium: number | undefined
  let low: number | undefined
  let completedAt: number | undefined
  for (const cand of summaryCandidates) {
    const info = resolveRegularFileInsideDir(node.parentRunDir, cand)
    if (!info) continue
    const hdr = readReviewSummaryRoundHeader(info.path)
    if (hdr && (!hdr.round || hdr.round === node.round)) {
      verdict = hdr.verdict
      high = hdr.high
      medium = hdr.medium
      low = hdr.low
      completedAt = info.mtimeMs
      break
    }
  }

  // 4. Lightweight fallback (or open-count correction) from round-k ledger
  if (roundLedger) {
    const active = roundLedger.entries.filter(e => !isLedgerEntryClosed(e))
    const openHigh = active.filter(e => e.severity === 'high').length
    const openMedium = active.filter(e => e.severity === 'medium').length
    const openLow = active.filter(e => e.severity === 'low' || e.severity === 'info').length
    if (verdict === undefined) {
      high = openHigh
      medium = openMedium
      low = openLow
      verdict = openHigh + openMedium > 0 ? 'BLOCKED' : openLow > 0 ? 'PASS_WITH_NOTES' : 'PASS'
    } else if (roundLedger.leadConfirmationStatus === 'confirmed' || roundLedger.entries.length > 0) {
      high = openHigh
      medium = openMedium
      low = openLow
    }
  }

  const hasFixInHistory = Array.isArray(latestRun.fixHistory) && latestRun.fixHistory.some(h => h.round === node.round)
  return {
    round: node.round,
    runId: node.runId,
    storageKind: node.storageKind,
    ...(verdict ? { verdict } : {}),
    ...(high !== undefined ? { high } : {}),
    ...(medium !== undefined ? { medium } : {}),
    ...(low !== undefined ? { low } : {}),
    ...(hasFixInHistory || hasAnyFixArtifactsInDir(node.artifactDir) ? { hasFix: true } : {}),
    ...(hasOwnerNotes ? { hasOwnerNotes: true } : {}),
    ...(completedAt ? { completedAt } : {})
  }
}

export function buildAvailableRoundsIndex(run: Run): CrRoundIndexEntry[] | undefined {
  if (!run?.reportDir) return undefined
  const extCount = Array.isArray(run.manualExtensions) ? run.manualExtensions.length : 0
  const contCount = Array.isArray(run.manualContinuations) ? run.manualContinuations.length : 0
  const cacheKey = `${run.reportDir}|${run.runId}|${run.revision}|${run.round}|${run.previousRunId || ''}|${extCount}|${contCount}`
  const now = Date.now()
  const cached = roundIndexCache.get(cacheKey)
  if (cached && cached.expiresAt > now) {
    return cached.rounds ? structuredClone(cached.rounds) : undefined
  }

  // Fast skip for definite single-round runs with no previousRunId and no manual continuations/extensions
  // Still verify quickly if round > 1 or any round-* subdirs exist in reportDir.
  const lineage = resolveRunRoundLineage(run)
  const result = lineage.length >= 2 ? lineage.map(node => summarizeNodeForIndex(node, run)) : undefined

  if (roundIndexCache.size >= ROUND_INDEX_CACHE_MAX_ENTRIES) {
    const oldestKey = roundIndexCache.keys().next().value
    if (oldestKey !== undefined) roundIndexCache.delete(oldestKey)
  }
  roundIndexCache.set(cacheKey, { expiresAt: now + ROUND_INDEX_CACHE_TTL_MS, rounds: result })
  return result ? structuredClone(result) : undefined
}

export function attachAvailableRounds<T extends Run | null>(run: T): T {
  if (!run) return run
  try {
    const rounds = buildAvailableRoundsIndex(run)
    if (rounds && rounds.length >= 2) {
      run.availableRounds = rounds
    } else {
      delete run.availableRounds
    }
  } catch {
    delete run.availableRounds
  }
  return run
}

function resolvePatchInfoForStep(
  artifactDir: string,
  slotId: ReviewerSlotId,
  role: FixerRole | undefined,
  explicitPatchPath?: string,
  existingLines?: number,
  existingFiles?: string[]
): { patchPath?: string; patchLines?: number; patchFiles?: string[] } {
  const candidates: string[] = []
  if (explicitPatchPath) candidates.push(explicitPatchPath)
  const preferred = resolveFixPatchFileName(role, slotId)
  candidates.push(path.join(artifactDir, preferred))
  if (role === 'origin') {
    candidates.push(path.join(artifactDir, 'fix-origin.patch'), path.join(artifactDir, `fix-${slotId}.patch`))
  } else {
    candidates.push(
      path.join(artifactDir, `fix-reviewer-${slotId}.patch`),
      path.join(artifactDir, `fix-${slotId}.patch`),
      path.join(artifactDir, 'fix-origin.patch')
    )
  }

  for (const cand of candidates) {
    const info = resolveRegularFileInsideDir(artifactDir, cand)
    if (!info || info.size === 0) continue
    let patchLines = existingLines
    let patchFiles = Array.isArray(existingFiles) && existingFiles.length > 0 ? existingFiles.slice(0, 8) : undefined
    if (patchLines === undefined || !patchFiles) {
      const { content } = readBoundedUtf8(info.path, MAX_PATCH_SCAN_BYTES)
      const lines = content.split(/\r?\n/)
      if (patchLines === undefined) patchLines = lines.length
      if (!patchFiles) {
        const files: string[] = []
        const seen = new Set<string>()
        for (const l of lines) {
          const m = l.match(/^\+\+\+\s+b\/(.+)$/)
          if (m?.[1] && !seen.has(m[1])) {
            seen.add(m[1])
            files.push(m[1])
            if (files.length >= 8) break
          }
        }
        if (files.length > 0) patchFiles = files
      }
    }
    return {
      patchPath: info.path,
      ...(patchLines !== undefined ? { patchLines } : {}),
      ...(patchFiles && patchFiles.length > 0 ? { patchFiles } : {})
    }
  }
  return {}
}

function extractIssueIdsFromFixSummary(markdown: string): string[] {
  const ids: string[] = []
  const seen = new Set<string>()
  const parsed = parseFixSummaryMarkdown(markdown)
  if (Array.isArray(parsed.dispositions)) {
    for (const d of parsed.dispositions) {
      const norm = normalizeIssueId(d.issueId)
      if (norm && !seen.has(norm)) {
        seen.add(norm)
        ids.push(norm)
      }
    }
  }
  const re = /\bRD-\d{3,4}\b/gi
  let m: RegExpExecArray | null
  while ((m = re.exec(markdown)) !== null) {
    const norm = normalizeIssueId(m[0])
    if (norm && !seen.has(norm)) {
      seen.add(norm)
      ids.push(norm)
      if (ids.length >= 16) break
    }
  }
  return ids
}

function toCompactSlot(item: CrReviewAgentLaunchResult, artifactDir: string): CrRoundSnapshotSlot {
  const sKey = slotKeyOf(item)
  const reportCand = item.reportPath || path.join(artifactDir, `${sKey}-review.md`)
  const hasReport = Boolean(resolveRegularFileInsideDir(artifactDir, reportCand))
  const crossCand = item.crossReviewReportPath || path.join(artifactDir, `${sKey}-cross-review.md`)
  const hasCrossReview = Boolean(resolveRegularFileInsideDir(artifactDir, crossCand))
  return {
    agent: item.agent,
    ...(item.slotId ? { slotId: item.slotId } : {}),
    ...(item.displayLabel ? { displayLabel: item.displayLabel } : {}),
    status: item.status,
    stage: item.stage,
    ...(item.effective && Object.keys(item.effective).length > 0 ? { effective: { ...item.effective } } : {}),
    ...(item.requested && Object.keys(item.requested).length > 0 ? { requested: { ...item.requested } } : {}),
    ...(item.findings ? { findings: { ...item.findings } } : {}),
    ...(item.coverage ? { coverage: structuredClone(item.coverage) } : {}),
    ...(item.carriedForward ? { carriedForward: true } : {}),
    ...(item.carriedForwardFromRunId ? { carriedForwardFromRunId: item.carriedForwardFromRunId } : {}),
    ...(item.startedAt ? { startedAt: item.startedAt } : {}),
    ...(item.completedAt ? { completedAt: item.completedAt } : {}),
    hasReport,
    ...(hasCrossReview ? { hasCrossReview: true } : {}),
    ...(item.error ? { error: truncateText(item.error, 260) } : {})
  }
}

function toCompactLead(lc: CrLeadConfirmationState, artifactDir: string): CrRoundSnapshotLead {
  const reportCand = lc.reportPath || path.join(artifactDir, LEAD_CONFIRMATION_FILENAME)
  const hasReport = Boolean(
    resolveRegularFileInsideDir(artifactDir, reportCand) ||
    resolveRegularFileInsideDir(artifactDir, path.join(artifactDir, LEAD_CONFIRMATION_FILENAME))
  )
  return {
    slotId: lc.slotId,
    agent: lc.agent,
    phase: lc.phase,
    ...(lc.confirmedCount !== undefined ? { confirmedCount: lc.confirmedCount } : {}),
    ...(lc.upgradedCount !== undefined ? { upgradedCount: lc.upgradedCount } : {}),
    ...(lc.mergedCount !== undefined ? { mergedCount: lc.mergedCount } : {}),
    ...(lc.rejectedCount !== undefined ? { rejectedCount: lc.rejectedCount } : {}),
    ...(lc.prunedUnreasonableCount !== undefined ? { prunedUnreasonableCount: lc.prunedUnreasonableCount } : {}),
    ...(lc.downgradedCount !== undefined ? { downgradedCount: lc.downgradedCount } : {}),
    ...(lc.addedCount !== undefined ? { addedCount: lc.addedCount } : {}),
    ...(lc.summary ? { summary: truncateText(lc.summary, 420) } : {}),
    ...(lc.error ? { error: truncateText(lc.error, 260) } : {}),
    hasReport
  }
}

function toCompactFinding(entry: LedgerFindingEntry, targetRound: number): CrRoundSnapshotFinding {
  const roundVotes = Array.isArray(entry.verifications)
    ? entry.verifications.filter(v => v.round === targetRound)
    : []
  let roundVerification: CrRoundSnapshotFinding['roundVerification']
  if (roundVotes.length > 0) {
    const priorityOrder: ReviewVerificationResult[] = ['regressed', 'not_fixed', 'upheld', 'withdrawn', 'fixed']
    const chosenResult =
      priorityOrder.find(r => roundVotes.some(v => v.result === r)) ?? roundVotes[0].result
    const voters = Array.from(new Set(roundVotes.map(v => v.slotId)))
    const note = roundVotes.map(v => v.note).filter(Boolean).join(' · ')
    roundVerification = {
      result: chosenResult,
      voters,
      ...(note ? { note: truncateText(note, 220) } : {})
    }
  }
  return {
    issueId: entry.issueId,
    severity: entry.severity,
    ...(entry.originalSeverity ? { originalSeverity: entry.originalSeverity } : {}),
    ...(entry.file ? { file: entry.file } : {}),
    ...(entry.line !== undefined ? { line: entry.line } : {}),
    ...(entry.isDirectory !== undefined ? { isDirectory: entry.isDirectory } : {}),
    title: truncateText(entry.title, 180),
    sources: [...entry.sources],
    firstSeenRound: entry.firstSeenRound,
    lastSeenRound: entry.lastSeenRound,
    ...(entry.leadDecision ? { leadDecision: entry.leadDecision } : {}),
    ...(entry.leadRank !== undefined ? { leadRank: entry.leadRank } : {}),
    ...(entry.mergedInto ? { mergedInto: entry.mergedInto } : {}),
    ...(Array.isArray(entry.mergedFrom) && entry.mergedFrom.length > 0 ? { mergedFrom: [...entry.mergedFrom] } : {}),
    ...(entry.leadRejectionCategory ? { leadRejectionCategory: entry.leadRejectionCategory } : {}),
    ...(entry.leadReason ? { leadReason: truncateText(entry.leadReason, 220) } : {}),
    validity: entry.validity,
    ...(entry.validityActor ? { validityActor: entry.validityActor } : {}),
    ...(entry.validityReason ? { validityReason: truncateText(entry.validityReason, 220) } : {}),
    ...(entry.withdrawnWithEvidence ? { withdrawnWithEvidence: true } : {}),
    disposition: entry.disposition,
    ...(entry.dispositionActor ? { dispositionActor: entry.dispositionActor } : {}),
    ...(entry.dispositionReason ? { dispositionReason: truncateText(entry.dispositionReason, 220) } : {}),
    verification: entry.verification,
    ...(entry.verificationReason ? { verificationReason: truncateText(entry.verificationReason, 220) } : {}),
    ...(entry.requiresVerification ? { requiresVerification: true } : {}),
    ...(entry.missingEvidence ? { missingEvidence: true } : {}),
    ...(roundVerification ? { roundVerification } : {})
  }
}

function reconstructLegacySlotsAndLead(
  node: ResolvedRoundNode,
  latestRun: Run
): {
  launched: CrReviewAgentLaunchResult[]
  leadConfirmation?: CrLeadConfirmationState
  leadReviewer?: ReviewerSlotId
  fixHandoff?: CrFixHandoffState
  startedAt?: number
  completedAt?: number
  reviewMode: ReviewMode
  resolvedScopeSummary?: string
} {
  const dir = node.artifactDir
  let entries: string[] = []
  try {
    entries = fs.readdirSync(dir)
  } catch {
    entries = []
  }

  const sidecar = node.storageKind !== 'inplace-subdir' ? readExternalRunSidecar(dir) : null
  const coordState = readCoordinatorState(dir)
  const matchingCoord = coordState && coordState.round === node.round ? coordState : null

  const specSlots = new Map<ReviewerSlotId, { file: string; mtimeMs: number }>()
  const reportSlots = new Map<ReviewerSlotId, { file: string; mtimeMs: number; size: number }>()
  for (const name of entries) {
    const sm = name.match(/^spec-([a-z0-9_-]+)\.md$/)
    if (sm && isValidReviewerSlotId(sm[1])) {
      const full = path.join(dir, name)
      const st = fs.lstatSync(full, { throwIfNoEntry: false })
      if (st?.isFile()) specSlots.set(sm[1], { file: full, mtimeMs: Math.floor(st.mtimeMs) })
      continue
    }
    const rm = name.match(/^([a-z0-9_-]+)-review\.md$/)
    if (rm && isValidReviewerSlotId(rm[1])) {
      const full = path.join(dir, name)
      const st = fs.lstatSync(full, { throwIfNoEntry: false })
      if (st?.isFile() && st.size > 0) reportSlots.set(rm[1], { file: full, mtimeMs: Math.floor(st.mtimeMs), size: st.size })
    }
  }

  const orderedSlots: ReviewerSlotId[] = []
  const pushSlot = (s: ReviewerSlotId) => { if (!orderedSlots.includes(s)) orderedSlots.push(s) }
  for (const s of matchingCoord?.expectedSlots ?? matchingCoord?.expectedReviewers ?? []) pushSlot(s)
  for (const s of latestRun.expected ?? []) {
    if (specSlots.has(s) || reportSlots.has(s)) pushSlot(s)
  }
  for (const a of DEFAULT_AGENT_ORDER) {
    if (specSlots.has(a) || reportSlots.has(a)) pushSlot(a)
  }
  for (const s of Array.from(new Set([...specSlots.keys(), ...reportSlots.keys()])).sort()) pushSlot(s)

  let minTs = Number.POSITIVE_INFINITY
  let maxTs = 0
  let reviewMode: ReviewMode = matchingCoord?.reviewMode ?? latestRun.reviewMode ?? 'code'
  for (const info of specSlots.values()) {
    minTs = Math.min(minTs, info.mtimeMs)
    const specMeta = parseSpecMetadata(readTextPrefix(info.file, 8192))
    if (specMeta.reviewMode) reviewMode = specMeta.reviewMode
  }

  const launched: CrReviewAgentLaunchResult[] = orderedSlots.map(slotId => {
    const baseAgent = baseAgentOf(slotId)
    const rep = reportSlots.get(slotId)
    const spec = specSlots.get(slotId)
    const matchingLatest = latestRun.launched.find(x => slotKeyOf(x) === slotId)
    const reportPath = path.join(dir, `${slotId}-review.md`)
    if (rep) {
      maxTs = Math.max(maxTs, rep.mtimeMs)
      const raw = readTextPrefix(rep.file, MAX_REPORT_PARSE_BYTES)
      const findings = parseReviewReportSummary(raw)
      const coverage = parseReviewCoverageBlock(raw)
      return {
        agent: baseAgent,
        ...(isExtraSlotId(slotId) || orderedSlots.filter(s => baseAgentOf(s) === baseAgent).length > 1 ? { slotId } : {}),
        ...(matchingLatest?.displayLabel ? { displayLabel: matchingLatest.displayLabel } : {}),
        status: 'accepted',
        stage: 'reportReady',
        requested: {},
        effective: matchingLatest?.effective ? structuredClone(matchingLatest.effective) : {},
        reportPath,
        startedAt: spec?.mtimeMs ?? rep.mtimeMs,
        completedAt: rep.mtimeMs,
        reportMtimeMs: rep.mtimeMs,
        reportSize: rep.size,
        findings,
        ...(coverage.status !== 'undeclared' ? { coverage } : {})
      }
    }
    return {
      agent: baseAgent,
      ...(isExtraSlotId(slotId) ? { slotId } : {}),
      ...(matchingLatest?.displayLabel ? { displayLabel: matchingLatest.displayLabel } : {}),
      status: 'unknown',
      stage: 'promptDelivered',
      requested: {},
      effective: matchingLatest?.effective ? structuredClone(matchingLatest.effective) : {},
      reportPath,
      ...(spec?.mtimeMs ? { startedAt: spec.mtimeMs } : {})
    }
  })

  let leadConfirmation: CrLeadConfirmationState | undefined = sidecar?.leadConfirmation
    ? structuredClone(sidecar.leadConfirmation)
    : undefined
  const leadReviewer: ReviewerSlotId | undefined =
    sidecar?.leadReviewer ?? matchingCoord?.leadReviewer ?? latestRun.leadReviewer

  const leadFileInfo = resolveRegularFileInsideDir(dir, path.join(dir, LEAD_CONFIRMATION_FILENAME))
  if (leadFileInfo && leadFileInfo.size > 0) {
    maxTs = Math.max(maxTs, leadFileInfo.mtimeMs)
    const parsedLead = readLeadConfirmationReport(leadFileInfo.path, latestRun.workspacePath)
    if (parsedLead?.parsed) {
      const slot = parsedLead.leadSlotId ?? leadReviewer ?? orderedSlots[0] ?? 'codex'
      leadConfirmation = {
        slotId: slot,
        agent: baseAgentOf(slot),
        phase: 'confirmed',
        reportPath: leadFileInfo.path,
        completedAt: leadFileInfo.mtimeMs,
        confirmedCount: parsedLead.items.filter(i => i.decision === 'confirmed').length,
        upgradedCount: parsedLead.items.filter(i => i.decision === 'upgraded').length || undefined,
        mergedCount: parsedLead.items.filter(i => i.decision === 'merged').length || undefined,
        rejectedCount: parsedLead.items.filter(i => i.decision === 'rejected').length,
        downgradedCount: parsedLead.items.filter(i => i.decision === 'downgraded').length,
        addedCount: parsedLead.addedFindings?.length ?? 0,
        ...(parsedLead.summary ? { summary: parsedLead.summary } : {})
      }
    }
  }

  const startedAt = parseRunIdTimestamp(node.runId) ?? (Number.isFinite(minTs) ? minTs : undefined)
  const completedAt = maxTs > 0 ? maxTs : undefined

  return {
    launched,
    ...(leadConfirmation ? { leadConfirmation } : {}),
    ...(leadReviewer ? { leadReviewer } : {}),
    ...(sidecar?.fixHandoff ? { fixHandoff: structuredClone(sidecar.fixHandoff) } : {}),
    ...(startedAt ? { startedAt } : {}),
    ...(completedAt ? { completedAt } : {}),
    reviewMode
  }
}

function buildFixProcessForNode(
  node: ResolvedRoundNode,
  latestRun: Run,
  sourceFixHandoff: CrFixHandoffState | undefined,
  parentMeta: Run | null,
  slotLabelLookup: Map<ReviewerSlotId, string>
): CrRoundSnapshotFixProcess | undefined {
  const dir = node.artifactDir
  const stepMap = new Map<ReviewerSlotId, CrRoundSnapshotFixStep>()

  const upsertStep = (raw: {
    agent: AgentId
    slotId?: ReviewerSlotId
    role?: FixerRole
    ownedIssueIds?: string[]
    phase: FixStepPhase
    reportPath?: string
    patchPath?: string
    patchLines?: number
    patchFiles?: string[]
    filesChanged?: number
    testsPassed?: boolean
    revertedAt?: number
    reason?: string
    error?: string
    completedAt?: number
  }) => {
    const slotId = raw.slotId ?? raw.agent
    const fixCand = raw.reportPath || path.join(dir, `fix-summary-${slotId}.md`)
    const fixInfo = resolveRegularFileInsideDir(dir, fixCand)
    let summaryExcerpt: string[] | undefined
    let filesChanged = raw.filesChanged
    let testsPassed = raw.testsPassed
    let reason = raw.reason
    let ownedIssueIds = Array.isArray(raw.ownedIssueIds) && raw.ownedIssueIds.length > 0 ? [...raw.ownedIssueIds] : undefined

    if (fixInfo && fixInfo.size > 0) {
      const rawMd = readTextPrefix(fixInfo.path, MAX_REPORT_PARSE_BYTES)
      const parsedFix = parseFixSummaryMarkdown(rawMd)
      if (filesChanged === undefined && parsedFix.filesChanged !== undefined) filesChanged = parsedFix.filesChanged
      if (testsPassed === undefined && parsedFix.testsPassed !== undefined) testsPassed = parsedFix.testsPassed
      if (!reason && parsedFix.reason) reason = parsedFix.reason
      if (!ownedIssueIds) {
        const extracted = extractIssueIdsFromFixSummary(rawMd)
        if (extracted.length > 0) ownedIssueIds = extracted
      }
      const bullets = extractConciseHighlights(rawMd, 5, 160)
      if (bullets.length > 0) summaryExcerpt = bullets
    }

    const patchRes = resolvePatchInfoForStep(dir, slotId, raw.role, raw.patchPath, raw.patchLines, raw.patchFiles)
    const displayLabel = slotLabelLookup.get(slotId)
    stepMap.set(slotId, {
      agent: raw.agent,
      ...(isExtraSlotId(slotId) ? { slotId } : {}),
      ...(displayLabel ? { displayLabel } : {}),
      ...(raw.role ? { role: raw.role } : {}),
      ...(ownedIssueIds && ownedIssueIds.length > 0 ? { ownedIssueIds } : {}),
      phase: raw.phase,
      ...(filesChanged !== undefined ? { filesChanged } : {}),
      ...(testsPassed !== undefined ? { testsPassed } : {}),
      ...(raw.revertedAt !== undefined ? { revertedAt: raw.revertedAt } : {}),
      ...(reason ? { reason: truncateText(reason, 260) } : {}),
      ...(raw.error ? { error: truncateText(raw.error, 260) } : {}),
      ...(summaryExcerpt && summaryExcerpt.length > 0 ? { summaryExcerpt } : {}),
      hasFixSummary: Boolean(fixInfo && fixInfo.size > 0),
      hasPatch: Boolean(patchRes.patchPath),
      ...(patchRes.patchLines !== undefined ? { patchLines: patchRes.patchLines } : {}),
      ...(patchRes.patchFiles && patchRes.patchFiles.length > 0 ? { patchFiles: patchRes.patchFiles } : {}),
      ...(raw.completedAt !== undefined ? { completedAt: raw.completedAt } : {})
    })
  }

  // 1. Seed from sourceFixHandoff (frozen snapshot / sibling run-meta / .external-state)
  if (sourceFixHandoff) {
    const steps: CrFixStep[] =
      Array.isArray(sourceFixHandoff.queue) && sourceFixHandoff.queue.length > 0
        ? sourceFixHandoff.queue
        : [{
            agent: sourceFixHandoff.fixer,
            ...(sourceFixHandoff.fixerSlotId ? { slotId: sourceFixHandoff.fixerSlotId } : {}),
            ...(sourceFixHandoff.fixerRole ? { role: sourceFixHandoff.fixerRole } : {}),
            phase:
              sourceFixHandoff.phase === 'fixApplied' ||
              sourceFixHandoff.phase === 'reReviewTriggered' ||
              sourceFixHandoff.phase === 'completed'
                ? 'fixed'
                : sourceFixHandoff.phase === 'skipped'
                  ? 'skipped'
                  : sourceFixHandoff.phase === 'halted'
                    ? 'halted'
                    : sourceFixHandoff.phase === 'failed'
                      ? 'failed'
                      : sourceFixHandoff.phase === 'stopped'
                        ? 'stopped'
                        : 'fixing',
            reportPath: sourceFixHandoff.reportPath,
            filesChanged: sourceFixHandoff.filesChanged,
            testsPassed: sourceFixHandoff.testsPassed,
            reason: sourceFixHandoff.reason,
            error: sourceFixHandoff.error,
            completedAt: sourceFixHandoff.completedAt
          }]
    for (const s of steps) {
      upsertStep({
        agent: s.agent,
        slotId: s.slotId,
        role: s.role ?? sourceFixHandoff.fixerRole,
        ownedIssueIds: s.ownedIssueIds,
        phase: s.phase,
        reportPath: s.reportPath,
        patchPath: s.patchPath,
        patchLines: s.patchLines,
        patchFiles: s.patchFiles,
        filesChanged: s.filesChanged,
        testsPassed: s.testsPassed,
        revertedAt: s.revertedAt,
        reason: s.reason ?? sourceFixHandoff.reason,
        error: s.error ?? sourceFixHandoff.error,
        completedAt: s.completedAt ?? sourceFixHandoff.completedAt
      })
    }
  }

  // 2. Supplement from latestRun.fixHistory matching this round
  if (Array.isArray(latestRun.fixHistory)) {
    for (const h of latestRun.fixHistory as CrFixHistoryEntry[]) {
      if (h.round !== node.round) continue
      const hSlot = slotKeyOf(h)
      if (stepMap.has(hSlot)) {
        const cur = stepMap.get(hSlot)!
        // Authoritatively sync revertedAt from latestRun.fixHistory (handles undo -> continue -> reapply cleanly).
        if (h.revertedAt !== undefined) cur.revertedAt = h.revertedAt
        else delete cur.revertedAt
        if (!cur.ownedIssueIds && Array.isArray(h.ownedIssueIds) && h.ownedIssueIds.length > 0) {
          cur.ownedIssueIds = [...h.ownedIssueIds]
        }
        continue
      }
      upsertStep({
        agent: h.agent,
        slotId: h.slotId,
        role: h.role,
        ownedIssueIds: h.ownedIssueIds,
        phase: h.phase,
        reportPath: h.reportPath,
        patchPath: h.patchPath,
        patchLines: h.patchLines,
        patchFiles: h.patchFiles,
        filesChanged: h.filesChanged,
        testsPassed: h.testsPassed,
        revertedAt: h.revertedAt,
        reason: h.reason,
        completedAt: h.completedAt
      })
    }
  }

  // 3. Direct disk scan of fix-summary-<slot>.md and fix-*.patch for legacy external rounds (e.g. 20261202)
  let dirEntries: string[] = []
  try {
    dirEntries = fs.readdirSync(dir)
  } catch {
    dirEntries = []
  }
  for (const name of dirEntries) {
    const m = name.match(/^fix-summary-([a-z0-9_-]+)\.md$/i)
    if (!m || !isValidReviewerSlotId(m[1])) continue
    const slotId = m[1]
    if (stepMap.has(slotId)) continue
    const full = path.join(dir, name)
    const st = fs.lstatSync(full, { throwIfNoEntry: false })
    if (!st?.isFile() || st.size === 0) continue
    const parsedFix = parseFixSummaryMarkdown(readTextPrefix(full, MAX_REPORT_PARSE_BYTES))
    const phase: FixStepPhase =
      parsedFix.status === 'fixed'
        ? 'fixed'
        : parsedFix.status === 'skipped'
          ? 'skipped'
          : parsedFix.status === 'halted'
            ? 'halted'
            : 'failed'
    const role: FixerRole | undefined = resolveRegularFileInsideDir(dir, path.join(dir, 'fix-origin.patch'))
      ? 'origin'
      : 'reviewer'
    upsertStep({
      agent: baseAgentOf(slotId),
      ...(isExtraSlotId(slotId) ? { slotId } : {}),
      role,
      phase,
      reportPath: full,
      filesChanged: parsedFix.filesChanged,
      testsPassed: parsedFix.testsPassed,
      reason: parsedFix.reason,
      completedAt: Math.floor(st.mtimeMs)
    })
  }

  if (stepMap.size === 0) return undefined

  // Determine post-review vs pre-rereview timing
  let timing: 'post-review' | 'pre-rereview' = 'post-review'
  if (node.storageKind === 'inplace-subdir') {
    const exts = parentMeta?.manualExtensions ?? latestRun.manualExtensions ?? []
    if (exts.some(e => e.fromRound + 1 === node.round)) {
      timing = 'pre-rereview'
    } else {
      let earliestFixMs = Number.POSITIVE_INFINITY
      let earliestReviewMs = Number.POSITIVE_INFINITY
      for (const name of dirEntries) {
        const st = fs.lstatSync(path.join(dir, name), { throwIfNoEntry: false })
        if (!st?.isFile()) continue
        if (/^fix-summary-[a-z0-9_-]+\.md$/i.test(name)) earliestFixMs = Math.min(earliestFixMs, st.mtimeMs)
        else if (/^[a-z0-9_-]+-review\.md$/i.test(name)) earliestReviewMs = Math.min(earliestReviewMs, st.mtimeMs)
      }
      if (Number.isFinite(earliestFixMs) && Number.isFinite(earliestReviewMs) && earliestFixMs <= earliestReviewMs) {
        timing = 'pre-rereview'
      }
    }
  }

  return {
    timing,
    steps: Array.from(stepMap.values())
  }
}

function readOutgoingOwnerNote(node: ResolvedRoundNode): CrRoundSnapshot['outgoingOwnerNote'] {
  const nextRound = node.round + 1
  const cand = path.join(node.parentRunDir, `round-${nextRound}`, 'owner-notes.md')
  const info = resolveRegularFileInsideDir(node.parentRunDir, cand)
  if (!info || info.size === 0) return undefined
  const { content } = readBoundedUtf8(info.path, 8 * 1024)
  const lines = content
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l && !/^#\s*Owner Supplementary Notes/i.test(l) && !/^Authoritative guidance,/i.test(l))
  const excerpt = truncateText(lines.join(' '), 420)
  return {
    toRound: nextRound,
    excerpt,
    hasOwnerNotes: true
  }
}

function checkHasReviewSummaryDoc(node: ResolvedRoundNode): boolean {
  const archived = resolveRegularFileInsideDir(node.parentRunDir, frozenReviewSummaryPath(node.parentRunDir, node.round))
  if (archived && archived.size > 0) return true
  const rootSummary = resolveRegularFileInsideDir(node.parentRunDir, path.join(node.parentRunDir, 'review-summary.md'))
  if (!rootSummary || rootSummary.size === 0) return false
  if (node.storageKind === 'sibling') {
    const hdr = readReviewSummaryRoundHeader(rootSummary.path)
    return !hdr?.round || hdr.round === node.round
  }
  const hdr = readReviewSummaryRoundHeader(rootSummary.path)
  return Boolean(hdr?.round === node.round)
}

function enforceSnapshotByteBudget(snapshot: CrRoundSnapshot): CrRoundSnapshot {
  const byteSize = () => Buffer.byteLength(JSON.stringify(snapshot), 'utf8')
  if (byteSize() <= MAX_SNAPSHOT_BYTES) return snapshot

  // Phase 1: trim optional verbose text fields
  if (snapshot.leadConfirmation?.summary) {
    snapshot.leadConfirmation.summary = truncateText(snapshot.leadConfirmation.summary, 200)
  }
  if (snapshot.outgoingOwnerNote?.excerpt) {
    snapshot.outgoingOwnerNote.excerpt = truncateText(snapshot.outgoingOwnerNote.excerpt, 200)
  }
  if (snapshot.fixProcess) {
    for (const s of snapshot.fixProcess.steps) {
      if (s.summaryExcerpt) s.summaryExcerpt = s.summaryExcerpt.slice(0, 3).map(b => truncateText(b, 100))
      if (s.reason) s.reason = truncateText(s.reason, 120)
      if (s.patchFiles) s.patchFiles = s.patchFiles.slice(0, 5)
    }
  }
  for (const f of snapshot.findings) {
    if (f.leadReason) f.leadReason = truncateText(f.leadReason, 100)
    if (f.validityReason) f.validityReason = truncateText(f.validityReason, 100)
    if (f.dispositionReason) f.dispositionReason = truncateText(f.dispositionReason, 100)
    if (f.verificationReason) f.verificationReason = truncateText(f.verificationReason, 100)
    if (f.roundVerification?.note) f.roundVerification.note = truncateText(f.roundVerification.note, 100)
  }
  if (byteSize() <= MAX_SNAPSHOT_BYTES) return snapshot

  // Phase 2: truncate findings tail while keeping highest-priority findings
  while (snapshot.findings.length > 8 && byteSize() > MAX_SNAPSHOT_BYTES) {
    const drop = Math.max(1, Math.floor(snapshot.findings.length / 4))
    snapshot.findings = snapshot.findings.slice(0, snapshot.findings.length - drop)
    snapshot.findingsTruncated = true
  }
  while (snapshot.findings.length > 0 && byteSize() > MAX_SNAPSHOT_BYTES) {
    snapshot.findings.pop()
    snapshot.findingsTruncated = true
  }
  return snapshot
}

/**
 * Strictly whitelisted read-only builder for `cr.getRoundSnapshot({ clientRequestId, runId, round })`.
 * Never accesses any directory outside the trusted lineage of `latestRun` in the same project bucket.
 */
export function buildRoundSnapshot(
  latestRun: Run,
  target: { runId: string; round: number }
): CrGetRoundSnapshotResult {
  if (!Number.isSafeInteger(target.round) || target.round < 1 || target.round > 50) {
    return { ok: false, error: 'Invalid target round' }
  }
  if (!isSafePathSegment(target.runId)) {
    return { ok: false, error: 'Invalid target runId' }
  }

  const lineage = resolveRunRoundLineage(latestRun)
  if (lineage.length === 0) {
    return { ok: false, error: 'Could not resolve round lineage for this review run' }
  }

  const node = lineage.find(n => n.round === target.round)
  if (!node) {
    return { ok: false, error: `Round ${target.round} is not part of this review lineage` }
  }
  // Whitelist runId: must match either the latestRun's runId (caller passing root/active runId)
  // or the exact resolved lineage node's runId.
  if (target.runId !== latestRun.runId && target.runId !== node.runId) {
    return { ok: false, error: 'Requested runId does not belong to this review lineage' }
  }

  const totalRounds = lineage.length
  const isLatest = node.round === latestRun.round && node.runId === latestRun.runId
  const isHistorical = !isLatest

  // Read parentRunDir's run-meta.json (if any) for manualExtensions/displayLabel lookup
  let parentMeta: Run | null = node.parentRunDir === latestRun.reportDir ? latestRun : null
  if (!parentMeta) {
    const metaInfo = resolveRegularFileInsideDir(node.parentRunDir, path.join(node.parentRunDir, 'run-meta.json'))
    if (metaInfo) {
      try {
        parentMeta = readJson(metaInfo.path) as Run
      } catch {
        parentMeta = null
      }
    }
  }

  const slotLabelLookup = new Map<ReviewerSlotId, string>()
  for (const item of latestRun.launched) {
    if (item.displayLabel) slotLabelLookup.set(slotKeyOf(item), item.displayLabel)
  }

  // Resolve source metadata (priority: current latestRun -> frozen snapshot -> matching sibling run-meta -> legacy disk reconstruction)
  let rawLaunched: CrReviewAgentLaunchResult[]
  let rawLead: CrLeadConfirmationState | undefined
  let rawFixPlanConfirmation: CrFixPlanConfirmationState | undefined
  let leadReviewer: ReviewerSlotId | undefined
  let rawFixHandoff: CrFixHandoffState | undefined
  let gate: CrRunGate
  let reviewMode: ReviewMode
  let reviewScope: ReviewScopeMode | undefined
  let resolvedScopeSummary: string | undefined
  let startedAt: number | undefined
  let completedAt: number | undefined
  let maxRounds: number

  if (isLatest) {
    rawLaunched = latestRun.launched
    rawLead = latestRun.leadConfirmation
    rawFixPlanConfirmation = latestRun.fixPlanConfirmation
    leadReviewer = latestRun.leadReviewer
    rawFixHandoff = latestRun.fixHandoff
    gate = latestRun.gate ?? evaluateGate(latestRun)
    reviewMode = latestRun.reviewMode ?? 'code'
    reviewScope = latestRun.reviewScope
    resolvedScopeSummary = latestRun.resolvedScopeSummary
    startedAt = latestRun.activeRoundStartedAt ?? latestRun.startedAt
    completedAt = latestRun.completedAt
    maxRounds = latestRun.maxRounds
  } else {
    const frozen = readFrozenRoundSnapshot(node.parentRunDir, node.round)
    const siblingMeta =
      !frozen && node.storageKind === 'sibling' && parentMeta && parentMeta.round === node.round
        ? parentMeta
        : null

    if (frozen) {
      rawLaunched = frozen.launched
      rawLead = frozen.leadConfirmation
      rawFixPlanConfirmation = frozen.fixPlanConfirmation
      leadReviewer = frozen.leadReviewer
      rawFixHandoff = frozen.fixHandoff
      reviewMode = frozen.reviewMode
      reviewScope = frozen.reviewScope
      resolvedScopeSummary = frozen.resolvedScopeSummary
      startedAt = frozen.startedAt
      completedAt = frozen.completedAt
      maxRounds = frozen.maxRounds
      gate =
        frozen.gate ??
        evaluateGate({
          ...latestRun,
          runId: node.runId,
          round: node.round,
          maxRounds,
          ...(frozen.expected ? { expected: frozen.expected, originReviewers: frozen.expected } : {}),
          ...(frozen.fixPlan ? { fixPlan: frozen.fixPlan } : {}),
          launched: rawLaunched,
          leadReviewer,
          leadConfirmation: rawLead,
          fixHandoff: rawFixHandoff,
          findingsLedger: undefined
        })
    } else if (siblingMeta) {
      rawLaunched = siblingMeta.launched
      rawLead = siblingMeta.leadConfirmation
      rawFixPlanConfirmation = siblingMeta.fixPlanConfirmation
      leadReviewer = siblingMeta.leadReviewer
      rawFixHandoff = siblingMeta.fixHandoff
      reviewMode = siblingMeta.reviewMode ?? latestRun.reviewMode ?? 'code'
      reviewScope = siblingMeta.reviewScope ?? latestRun.reviewScope
      resolvedScopeSummary = siblingMeta.resolvedScopeSummary
      startedAt = siblingMeta.activeRoundStartedAt ?? siblingMeta.startedAt
      completedAt = siblingMeta.completedAt
      maxRounds = siblingMeta.maxRounds
      gate = siblingMeta.gate ?? evaluateGate(siblingMeta)
    } else {
      const legacy = reconstructLegacySlotsAndLead(node, latestRun)
      rawLaunched = legacy.launched
      rawLead = legacy.leadConfirmation
      leadReviewer = legacy.leadReviewer
      rawFixHandoff = legacy.fixHandoff
      reviewMode = legacy.reviewMode
      reviewScope = latestRun.reviewScope
      resolvedScopeSummary = legacy.resolvedScopeSummary
      startedAt = legacy.startedAt
      completedAt = legacy.completedAt
      maxRounds = latestRun.maxRounds
      gate = evaluateGate({
        ...latestRun,
        runId: node.runId,
        round: node.round,
        maxRounds,
        reviewMode,
        launched: rawLaunched,
        leadReviewer,
        leadConfirmation: rawLead,
        fixHandoff: rawFixHandoff,
        findingsLedger: undefined,
        stopRequestedAt: undefined,
        stalledAt: undefined,
        userSignOff: undefined
      })
    }
  }

  for (const item of rawLaunched) {
    if (item.displayLabel) slotLabelLookup.set(slotKeyOf(item), item.displayLabel)
  }

  // Resolve round-k findings ledger (preferring exact round-k snapshot)
  const ledger = readRoundLedgerForNode(node, latestRun, isLatest)

  // Recompute gate accurately against round-k ledger when legacy reconstruction lacked it,
  // and normalize pre-fix frozen/cached gate open counts strictly from the round-k ledger (read-only).
  if (!isLatest && ledger && !readFrozenRoundSnapshot(node.parentRunDir, node.round) && !(node.storageKind === 'sibling' && parentMeta?.round === node.round)) {
    gate = evaluateGate({
      ...latestRun,
      runId: node.runId,
      round: node.round,
      maxRounds,
      reviewMode,
      launched: rawLaunched,
      leadReviewer,
      leadConfirmation: rawLead,
      fixHandoff: rawFixHandoff,
      findingsLedger: ledger,
      stopRequestedAt: undefined,
      stalledAt: undefined,
      userSignOff: undefined
    })
  } else if (ledger) {
    gate = reconcileGateCountsWithRoundLedger(gate, ledger, rawLaunched, node.round)
  }

  let findings: CrRoundSnapshotFinding[] = []
  let newInRoundCount = 0
  let verifiedInRoundCount = 0

  if (ledger && Array.isArray(ledger.entries) && ledger.entries.length > 0) {
    const sorted = sortLedgerEntriesByPriority(ledger.entries)
    findings = sorted.map(e => toCompactFinding(e, node.round))
    newInRoundCount = findings.filter(
      f => f.firstSeenRound === node.round && !(f.leadDecision === 'merged' && f.validityActor !== 'user' && f.dispositionActor !== 'user')
    ).length
    verifiedInRoundCount = findings.filter(
      f => Boolean(f.roundVerification) || (node.round > 1 && f.verification === 'passed')
    ).length
  } else {
    // Legacy pre-ledger fallback: extract & cluster directly from <slot>-review.md in node.artifactDir
    const rawStructured = []
    for (const item of rawLaunched) {
      const sKey = slotKeyOf(item)
      const repInfo = resolveRegularFileInsideDir(node.artifactDir, item.reportPath || path.join(node.artifactDir, `${sKey}-review.md`))
      if (!repInfo || repInfo.size === 0) continue
      const extracted = extractStructuredFindings(readTextPrefix(repInfo.path, MAX_REPORT_PARSE_BYTES), sKey, latestRun.workspacePath)
      rawStructured.push(...extracted)
    }
    const clustered = clusterStructuredFindings(rawStructured)
    findings = clustered.map((c, idx) => ({
      issueId: `RD-${String(idx + 1).padStart(3, '0')}`,
      severity: c.representative.severity,
      ...(c.representative.file ? { file: c.representative.file } : {}),
      ...(c.representative.line !== undefined ? { line: c.representative.line } : {}),
      ...(c.representative.isDirectory !== undefined ? { isDirectory: c.representative.isDirectory } : {}),
      title: truncateText(c.representative.title, 180),
      sources: [...c.representative.sources],
      firstSeenRound: node.round,
      lastSeenRound: node.round,
      validity: 'pending',
      disposition: 'none',
      verification: 'unverified'
    }))
    newInRoundCount = findings.length
  }

  const launched = rawLaunched.map(item => toCompactSlot(item, node.artifactDir))
  const leadConfirmation = rawLead && rawLead.phase !== 'skipped' ? toCompactLead(rawLead, node.artifactDir) : undefined
  const fixPlanConfirmation: CrRoundSnapshotFixPlan | undefined =
    rawFixPlanConfirmation && rawFixPlanConfirmation.phase !== 'skipped'
      ? {
          phase: rawFixPlanConfirmation.phase,
          attempt: rawFixPlanConfirmation.attempt || 1,
          maxAttempts: rawFixPlanConfirmation.maxAttempts || 2,
          confirmers: [...(rawFixPlanConfirmation.confirmers || [])],
          hasFixPlan: Boolean(
            resolveRegularFileInsideDir(
              node.artifactDir,
              rawFixPlanConfirmation.planPath || path.join(node.artifactDir, 'fix-plan.md')
            )
          ),
          ...(rawFixPlanConfirmation.summary ? { summary: truncateText(rawFixPlanConfirmation.summary, 240) } : {}),
          ...(rawFixPlanConfirmation.error ? { error: truncateText(rawFixPlanConfirmation.error, 240) } : {})
        }
      : undefined
  const fixProcess = buildFixProcessForNode(node, latestRun, rawFixHandoff, parentMeta, slotLabelLookup)
  const outgoingOwnerNote = readOutgoingOwnerNote(node)
  const hasReviewSummaryDoc = checkHasReviewSummaryDoc(node)

  const snapshot: CrRoundSnapshot = {
    runId: node.runId,
    rootRunId: latestRun.runId,
    round: node.round,
    maxRounds,
    totalRounds,
    storageKind: node.storageKind,
    isHistorical,
    reviewMode,
    ...(reviewScope ? { reviewScope } : {}),
    ...(resolvedScopeSummary ? { resolvedScopeSummary: truncateText(resolvedScopeSummary, 240) } : {}),
    ...(startedAt ? { startedAt } : {}),
    ...(completedAt ? { completedAt } : {}),
    gate,
    hasReviewSummaryDoc,
    launched,
    ...(leadReviewer ? { leadReviewer } : {}),
    ...(leadConfirmation ? { leadConfirmation } : {}),
    ...(fixPlanConfirmation ? { fixPlanConfirmation } : {}),
    findings,
    newInRoundCount,
    verifiedInRoundCount,
    ...(fixProcess ? { fixProcess } : {}),
    ...(outgoingOwnerNote ? { outgoingOwnerNote } : {})
  }

  return { ok: true, snapshot: enforceSnapshotByteBudget(snapshot) }
}

/**
 * Whitelist-resolve a target round node for `cr.readReport` so any historical round's
 * summary / lead / agent / crossReview / notes / fix / patch document can be read safely.
 */
export function resolveLineageNodeForReport(
  latestRun: Run,
  options: { targetRound?: number; targetRunId?: string }
): ResolvedRoundNode | null {
  if (options.targetRound === undefined) return null
  if (!Number.isSafeInteger(options.targetRound) || options.targetRound < 1 || options.targetRound > 50) {
    return null
  }
  const lineage = resolveRunRoundLineage(latestRun)
  const node = lineage.find(n => n.round === options.targetRound)
  if (!node) return null
  if (options.targetRunId !== undefined) {
    if (!isSafePathSegment(options.targetRunId)) return null
    if (options.targetRunId !== latestRun.runId && options.targetRunId !== node.runId) return null
  }
  return node
}
