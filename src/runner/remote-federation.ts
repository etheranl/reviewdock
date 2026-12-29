import * as fs from 'node:fs'
import * as path from 'node:path'
import { baseAgentOf, isValidReviewerSlotId, slotKeyOf } from '../config'
import type {
  CrArchitectureCrossReviewState,
  CrFindingsLedger,
  CrLeadConfirmationState,
  CrStructuredFinding,
  FindingSeverity,
  LedgerFindingEntry,
  LiveAgentState,
  ReportFindingsSummary,
  ReviewerSlotId,
  ReviewState,
  ReviewVerdict,
  SupportedUiLocale
} from '../protocol'
import { summarize } from './gate'
import { FINDINGS_LEDGER_FILENAME, readFindingsLedger, syncRunFindingsLedger, writeFindingsLedger } from './ledger'
import { atomicWriteFile, assertReportDirInsideRoot } from './paths'
import { validateRemoteRelativePath } from './remote-host'
import { writeRunSummaryArtifacts } from './summary'
import type { Run } from './types'

export const REMOTE_PROGRESS_PREFIX = 'REVIEWDOCK_PROGRESS:'
export const REMOTE_BUNDLE_FILENAME = 'federated-bundle.md'
const MAX_REMOTE_SECTION_BYTES = 256 * 1024
const MAX_REMOTE_SECTIONS = 24
const MAX_PROGRESS_FINDINGS = 40

export type RemoteProgressSlotUpdate = {
  slotId: ReviewerSlotId
  stage?: 'queued' | 'submitting' | 'promptDelivered' | 'reportReady'
  status?: ReviewState
  liveState?: LiveAgentState
  high?: number
  medium?: number
  low?: number
  info?: number
  verdict?: ReviewVerdict
  error?: string
}

export type RemoteProgressPayload = {
  stage?: 'scope' | 'dispatching' | 'reviewing' | 'cross-reviewing' | 'lead-confirming' | 'revising' | 'finalizing'
  round?: number
  resolvedScopeSummary?: string
  remoteReportDir?: string
  slots?: RemoteProgressSlotUpdate[]
  findingsPreview?: Array<{
    severity: FindingSeverity
    file?: string
    line?: number
    title: string
    sources?: ReviewerSlotId[]
  }>
}

export type RemoteBundleSlotResult = {
  slotId: ReviewerSlotId
  status?: ReviewState
  parsed?: boolean
  verdict?: ReviewVerdict
  high?: number
  medium?: number
  low?: number
  info?: number
  blocking?: number
  total?: number
  error?: string
}

export type RemoteBundleFixSummary = {
  status?: 'fixed' | 'skipped' | 'halted' | 'blocked'
  fixer?: ReviewerSlotId
  role?: 'origin' | 'reviewer'
  filesChanged?: number
  testsPassed?: boolean
  changedFiles?: string[]
  reason?: string
}

export type ParsedRemoteFederatedBundle = {
  schemaVersion: 1
  verdict: string
  reason?: string
  round: number
  maxRounds?: number
  resolvedScopeSummary?: string
  remoteReportDir?: string
  slotResults: RemoteBundleSlotResult[]
  dedupedFindings?: CrStructuredFinding[]
  findingsLedger?: Partial<CrFindingsLedger>
  leadConfirmation?: Partial<CrLeadConfirmationState>
  architectureCrossReview?: Partial<CrArchitectureCrossReviewState>
  fixSummary?: RemoteBundleFixSummary
  warnings?: string[]
  sections: Record<string, string>
}

export type ParseRemoteFederatedBundleResult =
  | { ok: true; bundle: ParsedRemoteFederatedBundle }
  | { ok: false; error: string }

function normalizeSeverity(raw: unknown): FindingSeverity | null {
  if (typeof raw !== 'string') return null
  const s = raw.trim().toLowerCase()
  if (s === 'high' || s === 'critical' || s === 'p0' || s === 'blocker') return 'high'
  if (s === 'medium' || s === 'major' || s === 'p1') return 'medium'
  if (s === 'low' || s === 'minor' || s === 'nit' || s === 'p2' || s === 'p3') return 'low'
  if (s === 'info' || s === 'note' || s === 'suggestion') return 'info'
  return null
}

function normalizeVerdict(raw: unknown): ReviewVerdict {
  if (typeof raw !== 'string') return 'unknown'
  const s = raw.trim().toLowerCase()
  if (s === 'pass' || s === 'clean') return 'pass'
  if (s === 'passwithnotes' || s === 'pass_with_notes' || s === 'pass-with-notes') return 'passWithNotes'
  if (s === 'blocked' || s === 'fail' || s === 'failed') return 'blocked'
  if (s === 'incomplete' || s === 'unparsed') return 'incomplete'
  return 'unknown'
}

function safeCount(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return 0
  return Math.max(0, Math.trunc(raw))
}

function sanitizeLine(raw: unknown, maxLen: number): string | undefined {
  if (typeof raw !== 'string') return undefined
  const clean = raw.replace(/[\r\n\t]+/g, ' ').replace(/[\x00-\x1f\x7f]/g, '').trim()
  return clean ? clean.slice(0, maxLen) : undefined
}

function sanitizeRemoteFileRef(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const clean = raw.trim().replace(/:\d+(?::\d+)?$/, '')
  const res = validateRemoteRelativePath(clean)
  return res.ok ? res.relPath : undefined
}

/**
 * Parse a `REVIEWDOCK_PROGRESS:<json>` line from a remote coordinator task note or status message.
 */
export function parseRemoteProgressNote(rawNote: unknown): RemoteProgressPayload | null {
  if (typeof rawNote !== 'string') return null
  const idx = rawNote.indexOf(REMOTE_PROGRESS_PREFIX)
  if (idx < 0) return null
  const jsonText = rawNote.slice(idx + REMOTE_PROGRESS_PREFIX.length).trim()
  if (!jsonText.startsWith('{')) return null
  let obj: unknown
  try {
    obj = JSON.parse(jsonText)
  } catch {
    return null
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null
  const rec = obj as Record<string, unknown>

  const validStages = new Set(['scope', 'dispatching', 'reviewing', 'cross-reviewing', 'lead-confirming', 'revising', 'finalizing'])
  const stage = typeof rec.stage === 'string' && validStages.has(rec.stage)
    ? (rec.stage as RemoteProgressPayload['stage'])
    : undefined
  const round = typeof rec.round === 'number' && Number.isSafeInteger(rec.round) && rec.round >= 1 && rec.round <= 20
    ? rec.round
    : undefined
  const resolvedScopeSummary = sanitizeLine(rec.resolvedScopeSummary, 240)
  const remoteReportDir = sanitizeLine(rec.remoteReportDir, 400)

  const slots: RemoteProgressSlotUpdate[] = []
  const rawSlotEntries: Array<Record<string, unknown>> = []
  if (Array.isArray(rec.slots)) {
    for (const s of rec.slots) {
      if (s && typeof s === 'object' && !Array.isArray(s)) rawSlotEntries.push(s as Record<string, unknown>)
    }
  } else if (rec.slots && typeof rec.slots === 'object') {
    for (const [k, v] of Object.entries(rec.slots as Record<string, unknown>)) {
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        rawSlotEntries.push({ slotId: k, ...(v as Record<string, unknown>) })
      }
    }
  }
  for (const sr of rawSlotEntries) {
      const slotId = typeof sr.slotId === 'string' && isValidReviewerSlotId(sr.slotId) ? sr.slotId : undefined
      if (!slotId) continue
      const sStage =
        sr.stage === 'queued' || sr.stage === 'submitting' || sr.stage === 'promptDelivered' || sr.stage === 'reportReady'
          ? sr.stage
          : undefined
      const sStatus =
        sr.status === 'pending' || sr.status === 'accepted' || sr.status === 'unknown' || sr.status === 'failed' || sr.status === 'cancelled'
          ? sr.status
          : undefined
      const liveState =
        sr.liveState === 'working' || sr.liveState === 'waiting' || sr.liveState === 'blocked' || sr.liveState === 'done'
          ? sr.liveState
          : undefined
      const errText = sanitizeLine(sr.error, 400)
      slots.push({
        slotId,
        ...(sStage ? { stage: sStage } : {}),
        ...(sStatus ? { status: sStatus } : {}),
        ...(liveState ? { liveState } : {}),
        ...(typeof sr.high === 'number' ? { high: safeCount(sr.high) } : {}),
        ...(typeof sr.medium === 'number' ? { medium: safeCount(sr.medium) } : {}),
        ...(typeof sr.low === 'number' ? { low: safeCount(sr.low) } : {}),
        ...(typeof sr.info === 'number' ? { info: safeCount(sr.info) } : {}),
        ...(sr.verdict !== undefined ? { verdict: normalizeVerdict(sr.verdict) } : {}),
        ...(errText ? { error: errText } : {})
      })
  }

  const findingsPreview: NonNullable<RemoteProgressPayload['findingsPreview']> = []
  if (Array.isArray(rec.findingsPreview)) {
    for (const f of rec.findingsPreview.slice(0, MAX_PROGRESS_FINDINGS)) {
      if (!f || typeof f !== 'object' || Array.isArray(f)) continue
      const fr = f as Record<string, unknown>
      const severity = normalizeSeverity(fr.severity)
      const title = sanitizeLine(fr.title, 180)
      if (!severity || !title) continue
      const file = sanitizeRemoteFileRef(fr.file)
      const line = typeof fr.line === 'number' && Number.isSafeInteger(fr.line) && fr.line >= 0 ? fr.line : undefined
      const sources = Array.isArray(fr.sources)
        ? fr.sources.filter((x): x is ReviewerSlotId => isValidReviewerSlotId(x))
        : undefined
      findingsPreview.push({
        severity,
        ...(file ? { file } : {}),
        ...(line !== undefined ? { line } : {}),
        title,
        ...(sources && sources.length > 0 ? { sources } : {})
      })
    }
  }

  return {
    ...(stage ? { stage } : {}),
    ...(round !== undefined ? { round } : {}),
    ...(resolvedScopeSummary ? { resolvedScopeSummary } : {}),
    ...(remoteReportDir ? { remoteReportDir } : {}),
    ...(slots.length > 0 ? { slots } : {}),
    ...(findingsPreview.length > 0 ? { findingsPreview } : {})
  }
}

export function applyRemoteProgressToRun(
  run: Run,
  progress: RemoteProgressPayload,
  nowMs = Date.now()
): boolean {
  let changed = false
  if (progress.resolvedScopeSummary && run.resolvedScopeSummary !== progress.resolvedScopeSummary) {
    run.resolvedScopeSummary = progress.resolvedScopeSummary
    changed = true
  }
  if (progress.remoteReportDir && run.remoteReportDir !== progress.remoteReportDir) {
    run.remoteReportDir = progress.remoteReportDir
    changed = true
  }
  if (progress.slots && progress.slots.length > 0) {
    for (const upd of progress.slots) {
      const item = run.launched.find(x => slotKeyOf(x) === upd.slotId)
      if (!item) continue
      if (upd.status && item.status !== upd.status) {
        item.status = upd.status
        changed = true
      }
      if (upd.stage && item.stage !== 'reportReady' && item.stage !== upd.stage) {
        item.stage = upd.stage
        changed = true
      }
      if (upd.liveState && item.liveState !== upd.liveState) {
        item.liveState = upd.liveState
        item.liveUpdatedAt = nowMs
        item.liveCheckedAt = nowMs
        changed = true
      }
      if (upd.error && item.error !== upd.error) {
        item.error = upd.error
        changed = true
      }
      if (
        upd.high !== undefined ||
        upd.medium !== undefined ||
        upd.low !== undefined ||
        upd.info !== undefined ||
        upd.verdict !== undefined
      ) {
        const high = upd.high ?? item.findings?.high ?? 0
        const medium = upd.medium ?? item.findings?.medium ?? 0
        const low = upd.low ?? item.findings?.low ?? 0
        const info = upd.info ?? item.findings?.info ?? 0
        const blocking = high + medium
        const total = blocking + low + info
        const verdict = upd.verdict ?? (blocking > 0 ? 'blocked' : total > 0 ? 'passWithNotes' : 'pass')
        const nextFindings: ReportFindingsSummary = {
          parsed: true,
          verdict,
          high,
          medium,
          low,
          info,
          blocking,
          total,
          round: progress.round ?? run.round
        }
        if (JSON.stringify(item.findings) !== JSON.stringify(nextFindings)) {
          item.findings = nextFindings
          changed = true
        }
      }
    }
  }
  if (progress.findingsPreview && progress.findingsPreview.length > 0 && (!run.dedupedFindings || run.dedupedFindings.length === 0)) {
    run.dedupedFindings = progress.findingsPreview.map((f, idx) => ({
      id: `remote-preview-${idx + 1}`,
      severity: f.severity,
      ...(f.file ? { file: f.file } : {}),
      ...(f.line !== undefined ? { line: f.line } : {}),
      title: f.title,
      sources: f.sources && f.sources.length > 0 ? f.sources : [run.expected[0] ?? 'codex'],
      status: 'open' as const
    }))
    changed = true
  }
  if (changed) {
    summarize(run)
  }
  return changed
}

/**
 * Whitelist of safe local mirror filenames allowed inside `<!-- REVIEWDOCK_SECTION:<name> -->`.
 * Rejects any path separator, traversal, or unexpected filename.
 */
export function isAllowedRemoteSectionFilename(rawName: string): boolean {
  const name = rawName.trim()
  if (!name || name.includes('/') || name.includes('\\') || name.includes('..') || /[\x00-\x1f]/.test(name)) {
    return false
  }
  if (
    name === 'review-summary.md' ||
    name === 'lead-confirmation.md' ||
    name === 'revised-proposal.md' ||
    name === 'proposal-brief.md' ||
    name === 'fix-plan.md'
  ) {
    return true
  }
  const slotMatch = name.match(/^([a-z0-9_-]+)-(?:review|cross-review)\.md$/i)
  if (slotMatch && isValidReviewerSlotId(slotMatch[1])) return true
  const fixMatch = name.match(/^fix-summary-([a-z0-9_-]+)\.md$/i)
  if (fixMatch && isValidReviewerSlotId(fixMatch[1])) return true
  return false
}

/**
 * Strictly fail-closed parser for the remote coordinator's `federated-bundle.md` delivered via
 * `orca orchestration send --type worker_done --body-file <remoteReportDir>/federated-bundle.md`.
 */
export function parseRemoteFederatedBundle(markdown: unknown): ParseRemoteFederatedBundleResult {
  if (typeof markdown !== 'string' || !markdown.trim()) {
    return { ok: false, error: 'Remote federated bundle is empty' }
  }
  const blockMatch = markdown.match(/```reviewdock-remote-bundle[ \t]*\r?\n([\s\S]*?)```/i)
  if (!blockMatch?.[1]) {
    return { ok: false, error: 'Missing required ```reviewdock-remote-bundle JSON block' }
  }
  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(blockMatch[1].trim())
  } catch (err) {
    return { ok: false, error: `Invalid reviewdock-remote-bundle JSON: ${(err as Error).message}` }
  }
  if (!parsedJson || typeof parsedJson !== 'object' || Array.isArray(parsedJson)) {
    return { ok: false, error: 'reviewdock-remote-bundle payload must be a JSON object' }
  }
  const rec = parsedJson as Record<string, unknown>
  if (rec.schemaVersion !== 1) {
    return { ok: false, error: `Unsupported reviewdock-remote-bundle schemaVersion: ${String(rec.schemaVersion)}` }
  }
  if (!Array.isArray(rec.slotResults) || rec.slotResults.length === 0) {
    return { ok: false, error: 'reviewdock-remote-bundle is missing non-empty slotResults' }
  }

  const slotResults: RemoteBundleSlotResult[] = []
  const seenSlots = new Set<string>()
  for (const rawSlot of rec.slotResults) {
    if (!rawSlot || typeof rawSlot !== 'object' || Array.isArray(rawSlot)) continue
    const sr = rawSlot as Record<string, unknown>
    const slotId = typeof sr.slotId === 'string' && isValidReviewerSlotId(sr.slotId) ? sr.slotId : undefined
    if (!slotId || seenSlots.has(slotId)) continue
    seenSlots.add(slotId)
    const high = safeCount(sr.high)
    const medium = safeCount(sr.medium)
    const low = safeCount(sr.low)
    const info = safeCount(sr.info)
    const blocking = typeof sr.blocking === 'number' ? safeCount(sr.blocking) : high + medium
    const total = typeof sr.total === 'number' ? safeCount(sr.total) : blocking + low + info
    const parsedFlag = typeof sr.parsed === 'boolean' ? sr.parsed : sr.status !== 'failed'
    const status: ReviewState =
      sr.status === 'failed' || sr.status === 'cancelled' || sr.status === 'pending' || sr.status === 'unknown'
        ? sr.status
        : 'accepted'
    const verdict = sr.verdict !== undefined
      ? normalizeVerdict(sr.verdict)
      : (!parsedFlag ? 'incomplete' : blocking > 0 ? 'blocked' : total > 0 ? 'passWithNotes' : 'pass')
    const error = sanitizeLine(sr.error, 400)
    slotResults.push({
      slotId,
      status,
      parsed: parsedFlag,
      verdict,
      high,
      medium,
      low,
      info,
      blocking,
      total,
      ...(error ? { error } : {})
    })
  }
  if (slotResults.length === 0) {
    return { ok: false, error: 'reviewdock-remote-bundle contains no valid reviewer slotResults' }
  }

  const dedupedFindings: CrStructuredFinding[] = []
  if (Array.isArray(rec.dedupedFindings)) {
    for (let i = 0; i < rec.dedupedFindings.length && dedupedFindings.length < 200; i++) {
      const f = rec.dedupedFindings[i]
      if (!f || typeof f !== 'object' || Array.isArray(f)) continue
      const fr = f as Record<string, unknown>
      const severity = normalizeSeverity(fr.severity)
      const title = sanitizeLine(fr.title, 200)
      if (!severity || !title) continue
      const file = sanitizeRemoteFileRef(fr.file)
      const line = typeof fr.line === 'number' && Number.isSafeInteger(fr.line) && fr.line >= 0 ? fr.line : undefined
      const detail = sanitizeLine(fr.detail, 400)
      const evidence = sanitizeLine(fr.evidence, 500)
      const issueId = typeof fr.issueId === 'string' && /^[A-Z]{2,10}-\d{1,6}$/i.test(fr.issueId.trim())
        ? fr.issueId.trim().toUpperCase()
        : undefined
      const sources = Array.isArray(fr.sources)
        ? fr.sources.filter((x): x is ReviewerSlotId => isValidReviewerSlotId(x))
        : []
      const status = fr.status === 'fixed' || fr.status === 'resolved' ? fr.status : 'open'
      dedupedFindings.push({
        id: (typeof fr.id === 'string' && fr.id.trim()) || issueId || `remote-f-${i + 1}`,
        ...(issueId ? { issueId } : {}),
        severity,
        ...(file ? { file } : {}),
        ...(line !== undefined ? { line } : {}),
        title,
        ...(detail ? { detail } : {}),
        ...(evidence ? { evidence } : {}),
        sources: sources.length > 0 ? sources : [slotResults[0].slotId],
        status
      })
    }
  }

  const warnings = Array.isArray(rec.warnings)
    ? rec.warnings.map(w => sanitizeLine(w, 300)).filter((w): w is string => Boolean(w)).slice(0, 20)
    : undefined

  // Parse delimited markdown sections: <!-- REVIEWDOCK_SECTION:<filename> -->
  const sections: Record<string, string> = {}
  const markerRe = /<!--\s*REVIEWDOCK_SECTION:([^>\s]+)\s*-->/gi
  const markers: Array<{ name: string; contentStart: number; markerStart: number }> = []
  let m: RegExpExecArray | null
  while ((m = markerRe.exec(markdown)) !== null && markers.length < MAX_REMOTE_SECTIONS) {
    markers.push({
      name: m[1].trim(),
      markerStart: m.index,
      contentStart: m.index + m[0].length
    })
  }
  for (let i = 0; i < markers.length; i++) {
    const cur = markers[i]
    if (!isAllowedRemoteSectionFilename(cur.name)) continue
    const end = i + 1 < markers.length ? markers[i + 1].markerStart : markdown.length
    let body = markdown.slice(cur.contentStart, end).trim()
    if (!body) continue
    if (Buffer.byteLength(body, 'utf8') > MAX_REMOTE_SECTION_BYTES) {
      body = Buffer.from(body, 'utf8').subarray(0, MAX_REMOTE_SECTION_BYTES).toString('utf8') + '\n\n<!-- truncated -->\n'
    }
    sections[cur.name] = body + '\n'
  }

  const round =
    typeof rec.round === 'number' && Number.isSafeInteger(rec.round) && rec.round >= 1 && rec.round <= 20
      ? rec.round
      : 1
  const maxRounds =
    typeof rec.maxRounds === 'number' && Number.isSafeInteger(rec.maxRounds) && rec.maxRounds >= 1 && rec.maxRounds <= 20
      ? rec.maxRounds
      : undefined
  const resolvedScopeSummary = sanitizeLine(rec.resolvedScopeSummary, 240)
  const remoteReportDir = sanitizeLine(rec.remoteReportDir, 400)
  const reason = sanitizeLine(rec.reason, 120)
  const verdict = sanitizeLine(rec.verdict, 60) || 'unknown'

  const findingsLedger =
    rec.findingsLedger && typeof rec.findingsLedger === 'object' && !Array.isArray(rec.findingsLedger)
      ? (rec.findingsLedger as Partial<CrFindingsLedger>)
      : undefined
  const leadConfirmation =
    rec.leadConfirmation && typeof rec.leadConfirmation === 'object' && !Array.isArray(rec.leadConfirmation)
      ? (rec.leadConfirmation as Partial<CrLeadConfirmationState>)
      : undefined
  const architectureCrossReview =
    rec.architectureCrossReview && typeof rec.architectureCrossReview === 'object' && !Array.isArray(rec.architectureCrossReview)
      ? (rec.architectureCrossReview as Partial<CrArchitectureCrossReviewState>)
      : undefined
  const fixSummary =
    rec.fixSummary && typeof rec.fixSummary === 'object' && !Array.isArray(rec.fixSummary)
      ? (rec.fixSummary as RemoteBundleFixSummary)
      : undefined

  return {
    ok: true,
    bundle: {
      schemaVersion: 1,
      verdict,
      ...(reason ? { reason } : {}),
      round,
      ...(maxRounds !== undefined ? { maxRounds } : {}),
      ...(resolvedScopeSummary ? { resolvedScopeSummary } : {}),
      ...(remoteReportDir ? { remoteReportDir } : {}),
      slotResults,
      ...(dedupedFindings.length > 0 ? { dedupedFindings } : {}),
      ...(findingsLedger ? { findingsLedger } : {}),
      ...(leadConfirmation ? { leadConfirmation } : {}),
      ...(architectureCrossReview ? { architectureCrossReview } : {}),
      ...(fixSummary ? { fixSummary } : {}),
      ...(warnings && warnings.length > 0 ? { warnings } : {}),
      sections
    }
  }
}

function buildSynthesizedSlotReportMarkdown(
  slot: RemoteBundleSlotResult,
  findings: readonly CrStructuredFinding[],
  round: number
): string {
  const high = slot.high ?? 0
  const medium = slot.medium ?? 0
  const low = slot.low ?? 0
  const info = slot.info ?? 0
  const verdict = slot.verdict ?? (high + medium > 0 ? 'blocked' : low + info > 0 ? 'passWithNotes' : 'pass')
  const header = `<!-- reviewdock-summary ${JSON.stringify({ verdict, high, medium, low, info, round })} -->`
  const slotFindings = findings.filter(f => f.sources.includes(slot.slotId))
  const lines = [
    header,
    `# Remote Review Mirror — ${slot.slotId} (Round ${round})`,
    '',
    slot.error ? `> Error: ${slot.error}` : `Verdict: **${verdict}** (${high}H / ${medium}M / ${low}L / ${info}I)`,
    ''
  ]
  if (slotFindings.length > 0) {
    lines.push('```reviewdock-findings')
    lines.push(JSON.stringify(slotFindings.map(f => ({
      ...(f.issueId ? { issueId: f.issueId } : {}),
      severity: f.severity,
      ...(f.file ? { file: f.file } : {}),
      ...(f.line !== undefined ? { line: f.line } : {}),
      title: f.title,
      ...(f.detail ? { detail: f.detail } : {}),
      ...(f.evidence ? { evidence: f.evidence } : {})
    })), null, 2))
    lines.push('```')
  }
  return lines.join('\n') + '\n'
}

/**
 * Atomically materialize a parsed remote federated bundle into the local Mac `run.reportDir`
 * so ReviewDock's Report Reader, Findings list, Triage Ledger, and Gate work identically to local runs.
 * Strictly fail-closed: missing or malformed bundles settle as INCOMPLETE, never PASS.
 */
export function materializeRemoteFederatedBundle(
  run: Run,
  dir: string,
  bundleMarkdown: string,
  uiLocale: SupportedUiLocale = 'en',
  nowMs = Date.now()
): { ok: true } | { ok: false; error: string } {
  const safeReportDir = assertReportDirInsideRoot(dir)
  // Always persist raw incoming bundle for debugging/auditability.
  try {
    atomicWriteFile(path.join(safeReportDir, REMOTE_BUNDLE_FILENAME), bundleMarkdown)
  } catch { /* non-fatal */ }

  const parsed = parseRemoteFederatedBundle(bundleMarkdown)
  if (!parsed.ok) {
    for (const item of run.launched) {
      if (item.stage !== 'reportReady') {
        item.status = 'failed'
        item.stage = 'cliExited'
        item.liveState = 'done'
        item.completedAt = item.completedAt ?? nowMs
        item.error = parsed.error
      }
    }
    run.remoteWarnings = [...(run.remoteWarnings ?? []), `Remote bundle parse failed: ${parsed.error}`]
    run.dispatchSettled = true
    run.completedAt = nowMs
    summarize(run)
    const docs = writeRunSummaryArtifacts(run, uiLocale)
    run.summaryDocPath = docs.summaryDocPath
    run.historyDocPath = docs.historyDocPath
    run.summaryUpdatedAt = nowMs
    run.summaryFingerprint = docs.summaryFingerprint
    return { ok: false, error: parsed.error }
  }

  const { bundle } = parsed
  if (bundle.resolvedScopeSummary) run.resolvedScopeSummary = bundle.resolvedScopeSummary
  if (bundle.remoteReportDir) run.remoteReportDir = bundle.remoteReportDir
  if (bundle.warnings && bundle.warnings.length > 0) {
    run.remoteWarnings = Array.from(new Set([...(run.remoteWarnings ?? []), ...bundle.warnings]))
  }

  // 1. Write whitelisted markdown sections into local reportDir.
  for (const [fileName, content] of Object.entries(bundle.sections)) {
    if (!isAllowedRemoteSectionFilename(fileName)) continue
    // Preserve our own generated review-summary.md unless remote provided one cleanly.
    const targetPath = path.join(safeReportDir, fileName)
    atomicWriteFile(targetPath, content)
  }

  // 2. Hydrate every expected reviewer slot (fail-closed if any expected slot is absent from slotResults!).
  const slotById = new Map(bundle.slotResults.map(s => [s.slotId, s] as const))
  const bundleFindings = bundle.dedupedFindings ?? []
  for (const item of run.launched) {
    const sKey = slotKeyOf(item)
    const res = slotById.get(sKey)
    if (!res) {
      item.status = 'failed'
      item.stage = 'cliExited'
      item.liveState = 'done'
      item.completedAt = item.completedAt ?? nowMs
      item.error = `Remote federated bundle omitted slot "${sKey}"`
      continue
    }
    const reportFileName = `${sKey}-review.md`
    const localReportPath = path.join(safeReportDir, reportFileName)
    item.reportPath = localReportPath
    if (res.status === 'failed' || res.status === 'cancelled') {
      item.status = res.status
      item.stage = 'cliExited'
      item.liveState = 'done'
      item.completedAt = item.completedAt ?? nowMs
      if (res.error) item.error = res.error
      continue
    }
    if (!fs.lstatSync(localReportPath, { throwIfNoEntry: false })?.isFile()) {
      atomicWriteFile(localReportPath, buildSynthesizedSlotReportMarkdown(res, bundleFindings, run.round))
    }
    const st = fs.lstatSync(localReportPath, { throwIfNoEntry: false })
    item.status = 'accepted'
    item.stage = 'reportReady'
    item.liveState = 'done'
    item.completedAt = item.completedAt ?? nowMs
    item.reportMtimeMs = st ? Math.floor(st.mtimeMs) : nowMs
    item.reportSize = st ? st.size : 0
    const high = res.high ?? 0
    const medium = res.medium ?? 0
    const low = res.low ?? 0
    const info = res.info ?? 0
    const blocking = res.blocking ?? (high + medium)
    const total = res.total ?? (blocking + low + info)
    item.findings = {
      parsed: res.parsed !== false,
      verdict: res.verdict ?? (res.parsed === false ? 'incomplete' : blocking > 0 ? 'blocked' : total > 0 ? 'passWithNotes' : 'pass'),
      high,
      medium,
      low,
      info,
      blocking,
      total,
      round: run.round
    }
    if (res.error) item.error = res.error
    else delete item.error

    const crossFile = path.join(safeReportDir, `${sKey}-cross-review.md`)
    const crossSt = fs.lstatSync(crossFile, { throwIfNoEntry: false })
    if (crossSt?.isFile() && crossSt.size > 0) {
      item.crossReviewReportPath = crossFile
      item.crossReviewReady = true
      item.crossReviewMtimeMs = Math.floor(crossSt.mtimeMs)
      item.crossReviewSize = crossSt.size
    }
  }

  // 3. Hydrate Lead Confirmation & Architecture Cross-Review states if present.
  if (run.leadReviewer && bundle.leadConfirmation) {
    const leadSlot = run.leadReviewer
    const leadReportPath = path.join(safeReportDir, 'lead-confirmation.md')
    const phase = bundle.leadConfirmation.phase ?? 'confirmed'
    run.leadConfirmation = {
      slotId: leadSlot,
      agent: baseAgentOf(leadSlot),
      phase,
      reportPath: leadReportPath,
      completedAt: nowMs,
      ...(typeof bundle.leadConfirmation.confirmedCount === 'number' ? { confirmedCount: bundle.leadConfirmation.confirmedCount } : {}),
      ...(typeof bundle.leadConfirmation.upgradedCount === 'number' ? { upgradedCount: bundle.leadConfirmation.upgradedCount } : {}),
      ...(typeof bundle.leadConfirmation.mergedCount === 'number' ? { mergedCount: bundle.leadConfirmation.mergedCount } : {}),
      ...(typeof bundle.leadConfirmation.rejectedCount === 'number' ? { rejectedCount: bundle.leadConfirmation.rejectedCount } : {}),
      ...(typeof bundle.leadConfirmation.prunedUnreasonableCount === 'number' ? { prunedUnreasonableCount: bundle.leadConfirmation.prunedUnreasonableCount } : {}),
      ...(typeof bundle.leadConfirmation.downgradedCount === 'number' ? { downgradedCount: bundle.leadConfirmation.downgradedCount } : {}),
      ...(typeof bundle.leadConfirmation.addedCount === 'number' ? { addedCount: bundle.leadConfirmation.addedCount } : {}),
      ...(bundle.leadConfirmation.summary ? { summary: bundle.leadConfirmation.summary } : {}),
      ...(bundle.leadConfirmation.error ? { error: bundle.leadConfirmation.error } : {})
    }
  }
  if (bundle.architectureCrossReview && bundle.architectureCrossReview.phase) {
    run.architectureCrossReview = {
      phase: bundle.architectureCrossReview.phase,
      round: run.round,
      maxRounds: run.maxRounds,
      intraRound: true,
      ...(Array.isArray(bundle.architectureCrossReview.readySlots) ? { readySlots: bundle.architectureCrossReview.readySlots } : {}),
      ...(Array.isArray(bundle.architectureCrossReview.convergedSlots) ? { convergedSlots: bundle.architectureCrossReview.convergedSlots } : {}),
      ...(Array.isArray(bundle.architectureCrossReview.unconvergedSlots) ? { unconvergedSlots: bundle.architectureCrossReview.unconvergedSlots } : {}),
      ...(Array.isArray(bundle.architectureCrossReview.openDisagreementTopics) ? { openDisagreementTopics: bundle.architectureCrossReview.openDisagreementTopics } : {}),
      ...(bundle.architectureCrossReview.reason ? { reason: bundle.architectureCrossReview.reason } : {}),
      updatedAt: nowMs
    }
  } else if (run.architectureCrossReview) {
    run.architectureCrossReview = {
      ...run.architectureCrossReview,
      phase: 'completed',
      updatedAt: nowMs
    }
  }

  // 4. Hydrate dedupedFindings & findings-ledger.json (preserving any existing local user triage decisions).
  if (bundleFindings.length > 0) {
    run.dedupedFindings = bundleFindings
  }
  const existingLocalLedger = readFindingsLedger(safeReportDir)
  if (bundle.findingsLedger && Array.isArray(bundle.findingsLedger.entries)) {
    const userByIssueId = new Map<string, LedgerFindingEntry>()
    for (const e of existingLocalLedger?.entries ?? []) {
      if (e.validityActor === 'user' || e.dispositionActor === 'user') {
        userByIssueId.set(e.issueId, e)
      }
    }
    const mergedEntries: LedgerFindingEntry[] = bundle.findingsLedger.entries
      .filter((e): e is LedgerFindingEntry => Boolean(e && typeof e === 'object' && typeof e.issueId === 'string' && typeof e.title === 'string'))
      .map(e => {
        const prevUser = userByIssueId.get(e.issueId)
        const cleanFile = e.file ? sanitizeRemoteFileRef(e.file) : undefined
        const base: LedgerFindingEntry = {
          ...e,
          ...(cleanFile ? { file: cleanFile } : {}),
          sources: Array.isArray(e.sources) ? e.sources.filter(isValidReviewerSlotId) : [run.expected[0] ?? 'codex'],
          observations: Array.isArray(e.observations) ? e.observations : [],
          history: Array.isArray(e.history) ? e.history : []
        }
        if (prevUser) {
          if (prevUser.validityActor === 'user') {
            base.validity = prevUser.validity
            base.validityActor = 'user'
            base.validityReason = prevUser.validityReason
            base.validityUpdatedAt = prevUser.validityUpdatedAt
          }
          if (prevUser.dispositionActor === 'user') {
            base.disposition = prevUser.disposition
            base.dispositionActor = 'user'
            base.dispositionReason = prevUser.dispositionReason
            base.dispositionUpdatedAt = prevUser.dispositionUpdatedAt
          }
        }
        return base
      })
    const ledgerToSave: CrFindingsLedger = {
      schemaVersion: 1,
      runId: run.runId,
      round: run.round,
      ...(run.previousRunId ? { previousRunId: run.previousRunId } : {}),
      updatedAt: new Date(nowMs).toISOString(),
      ...(run.leadReviewer ? { leadReviewer: run.leadReviewer } : {}),
      ...(bundle.findingsLedger.leadConfirmationStatus ? { leadConfirmationStatus: bundle.findingsLedger.leadConfirmationStatus } : {}),
      ...(bundle.findingsLedger.leadConfirmationSummary ? { leadConfirmationSummary: bundle.findingsLedger.leadConfirmationSummary } : {}),
      ...(Array.isArray(bundle.findingsLedger.leadPriorityOrder) ? { leadPriorityOrder: bundle.findingsLedger.leadPriorityOrder } : {}),
      entries: mergedEntries
    }
    writeFindingsLedger(safeReportDir, ledgerToSave)
    run.findingsLedger = ledgerToSave
  } else if (bundleFindings.length > 0 || fs.lstatSync(path.join(safeReportDir, FINDINGS_LEDGER_FILENAME), { throwIfNoEntry: false })?.isFile()) {
    syncRunFindingsLedger(run, safeReportDir)
  }

  // 5. Settle run & materialize summary/history artifacts.
  run.dispatchSettled = true
  run.completedAt = nowMs
  summarize(run)
  const docs = writeRunSummaryArtifacts(run, uiLocale)
  // If the remote coordinator supplied a richer review-summary.md section, preserve it cleanly while keeping LATEST-SUMMARY & HISTORY synced.
  if (bundle.sections['review-summary.md']) {
    try {
      atomicWriteFile(path.join(safeReportDir, 'review-summary.md'), bundle.sections['review-summary.md'])
    } catch { /* ignore */ }
  }
  run.summaryDocPath = docs.summaryDocPath
  run.historyDocPath = docs.historyDocPath
  run.summaryUpdatedAt = nowMs
  run.summaryFingerprint = docs.summaryFingerprint
  return { ok: true }
}
