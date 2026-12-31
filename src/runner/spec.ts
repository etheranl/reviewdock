import * as fs from 'node:fs'
import * as path from 'node:path'
import {
  baseAgentOf,
  formatSlotDisplayLabel,
  getSlotChoice,
  inferSpeedFromModelId,
  isExtraSlotId,
  isFastSpeedValue,
  resolveEffectiveSlotChoice,
  slotKeyOf
} from '../config'
import type {
  AgentId,
  AgentModelChoice,
  AgentModelSelection,
  CatalogSpeedOption,
  CrCatalog,
  CrConfig,
  CrFindingsLedger,
  CrFixPlan,
  LaunchCapability,
  LaunchSettings,
  ReviewerSlotId,
  SupportedUiLocale
} from '../protocol'
import { reviewDocStrings } from '../review-i18n'
import { COORDINATOR_STATE_FILENAME } from './coordinator-state'
import {
  isDesignProposalRun,
  isExplicitDesignProposalRun,
  isIntraRoundArchCrossReviewEnabled,
  isLeadConfirmationEnabled,
  isProposerSequentialFixPlan,
  resolveEffectiveFixPlan,
  resolveEffectiveMaxRounds,
  resolveFixPatchFileName,
  resolveFixPlanConfirmers,
  resolveReReviewersForFixPlan,
  roundGate
} from './gate'
import {
  computeProposerFixQueue,
  FINDINGS_LEDGER_FILENAME,
  isBlockingEntryResolved,
  isBlockingSeverity,
  isEntryAuthorRejectedOrDisputed,
  sortLedgerEntriesByPriority
} from './ledger'
import { readTextPrefix, REPORT_LANGUAGE_NAMES, sameLocalWorkspacePath, toWorktreeSelector } from './paths'
import {
  buildFullRepoDirectives,
  formatFencedRepoMetadata,
  FULL_REPO_SKIP_PATTERNS,
  sanitizeInlineRepoValue,
  wrapUntrustedRepoData
} from './scope'
import { FIX_PLAN_FILENAME, LEAD_CONFIRMATION_FILENAME, MAX_FIX_PLAN_ATTEMPTS, resolveFixPlanApprovalFileName } from './report-parse'
import { PREPARE_TRIAGE_SCRIPT_FILENAME } from './triage-script'
import type { CrossReviewHandoffContext, Run } from './types'

const orcaAgent = (effort: boolean): LaunchCapability => ({
  route: 'agent',
  model: true,
  effort,
  variant: true,
  fast: false,
  serviceTier: false
})

export const SAFE_SERVICE_TIER_RE = /^[a-zA-Z0-9_-]{1,64}$/

export const launchCapabilities: Record<AgentId, LaunchCapability> = {
  codex: { route: 'agent', model: true, effort: true, variant: false, fast: false, serviceTier: true },
  devin: { route: 'agent', model: true, effort: false, variant: true, fast: false, serviceTier: false },
  claude: orcaAgent(true),
  antigravity: orcaAgent(true),
  pi: orcaAgent(true),
  cursor: orcaAgent(false),
  opencode: orcaAgent(false),
  'mimo-code': { route: 'agent', model: false, effort: false, variant: false, fast: false, serviceTier: false }
}

export function resolveEffectiveServiceTier(
  base: AgentId,
  choice: AgentModelSelection | LaunchSettings | undefined,
  catalog: CrCatalog | undefined
): { serviceTier: string; speed?: string } | undefined {
  if (!choice || !launchCapabilities[base].serviceTier || base === 'devin') return undefined
  const stdChoice = choice as Partial<AgentModelChoice>
  const rawModel = typeof stdChoice.model === 'string' ? stdChoice.model.trim() : ''
  if (!rawModel || rawModel === 'default') return undefined
  const catalogModels = catalog?.agents?.[base] ?? []
  const model = catalogModels.find(
    m => m.id === rawModel || m.speeds?.some(s => s.modelId === rawModel)
  )
  const tiers = (model?.speeds ?? []).filter(
    (s): s is CatalogSpeedOption & { serviceTier: string } =>
      s.kind === 'serviceTier' &&
      typeof s.serviceTier === 'string' &&
      s.serviceTier.trim().length > 0 &&
      s.serviceTier.trim().toLowerCase() !== 'default' &&
      SAFE_SERVICE_TIER_RE.test(s.serviceTier.trim())
  )
  if (tiers.length === 0) return undefined

  const explicitTier = typeof stdChoice.serviceTier === 'string' ? stdChoice.serviceTier.trim() : ''
  if (explicitTier && explicitTier.toLowerCase() !== 'default') {
    const matched = tiers.find(t => t.serviceTier.trim().toLowerCase() === explicitTier.toLowerCase())
    if (matched) return { serviceTier: matched.serviceTier.trim(), speed: matched.value }
    return undefined
  }

  const rawSpeed = typeof stdChoice.speed === 'string' ? stdChoice.speed.trim().toLowerCase() : ''
  if (rawSpeed && rawSpeed !== 'standard' && rawSpeed !== 'default') {
    const matched =
      tiers.find(t => t.value.toLowerCase() === rawSpeed) ??
      (isFastSpeedValue(rawSpeed) ? tiers.find(t => isFastSpeedValue(t.value)) : undefined)
    if (matched) return { serviceTier: matched.serviceTier.trim(), speed: matched.value }
    return undefined
  }

  if (stdChoice.fast === true) {
    const matched = tiers.find(t => isFastSpeedValue(t.value)) ?? tiers[0]
    if (matched) return { serviceTier: matched.serviceTier.trim(), speed: matched.value }
  }
  return undefined
}

export function launchSettings(slotId: ReviewerSlotId, config: CrConfig, catalog: CrCatalog): LaunchSettings {
  const base = baseAgentOf(slotId)
  const choice = resolveEffectiveSlotChoice(slotId, config, catalog)
  if (!launchCapabilities[base].model || choice.model === 'default') return {}
  const effective: LaunchSettings = { model: choice.model }
  const model = base !== 'devin' && catalog.agents[base].find(m => m.id === choice.model || m.speeds?.some(s => s.modelId === choice.model))
  if (launchCapabilities[base].effort && 'effort' in choice && choice.effort && (!model || model.efforts.includes(choice.effort))) effective.effort = choice.effort
  const variant = launchCapabilities[base].variant && inferSpeedFromModelId(choice.model)
  if (variant) effective.speed = variant
  const resolvedTier = resolveEffectiveServiceTier(base, choice, catalog)
  if (resolvedTier) {
    effective.serviceTier = resolvedTier.serviceTier
    if (resolvedTier.speed && !effective.speed) effective.speed = resolvedTier.speed
  }
  return effective
}

const ANTIGRAVITY_STATIC_EFFORTS = new Set(['low', 'medium', 'high'])
const ANTIGRAVITY_EXTENDED_EFFORTS = new Set(['none', 'minimal', 'xhigh', 'max'])
const ANTIGRAVITY_LEVEL_SUFFIX_RE = /^(.+)([-:])(none|minimal|low|medium|high|xhigh|max)$/i

export interface OrcaCliModelEffortArgs {
  model?: string
  effort?: string
}

/**
 * Resolve Orca CLI (`orca orchestration worker-start` / `orca agent launch`)
 * `--model` and `--effort` arguments for a reviewer agent or extra slot.
 *
 * Orca's static Antigravity launch validator only allows `--effort` in
 * `['low', 'medium', 'high']` and rejects extended efforts (`xhigh`, `max`,
 * `minimal`, `none`), while natively accepting leveled model IDs such as
 * `--model gemini-4-neon-xhigh` without `--effort` across both Chat and
 * Terminal surfaces without injecting a default `high` effort.
 */
export function resolveOrchestrationModelEffortArgs(
  agent: ReviewerSlotId,
  model?: string,
  effort?: string
): OrcaCliModelEffortArgs {
  const baseAgent = baseAgentOf(agent)
  if (baseAgent === 'devin' || !launchCapabilities[baseAgent].model) return {}
  const trimmedModel = typeof model === 'string' ? model.trim() : ''
  if (!trimmedModel || trimmedModel.toLowerCase() === 'default') return {}
  if (!launchCapabilities[baseAgent].effort) return { model: trimmedModel }
  const trimmedEffort = typeof effort === 'string' ? effort.trim() : ''
  if (!trimmedEffort) return { model: trimmedModel }

  if (baseAgent === 'antigravity') {
    const normalizedEffort = trimmedEffort.toLowerCase()
    if (ANTIGRAVITY_EXTENDED_EFFORTS.has(normalizedEffort)) {
      const match = ANTIGRAVITY_LEVEL_SUFFIX_RE.exec(trimmedModel)
      if (match) {
        const [, family, separator] = match
        return { model: `${family}${separator}${normalizedEffort}` }
      }
      return { model: `${trimmedModel}-${normalizedEffort}` }
    }
    if (ANTIGRAVITY_STATIC_EFFORTS.has(normalizedEffort)) {
      return { model: trimmedModel, effort: normalizedEffort }
    }
  }

  return { model: trimmedModel, effort: trimmedEffort }
}

export function shellSingleQuote(value: string): string {
  return `'${String(value).replace(/'/g, `'\\''`)}'`
}

export function powershellSingleQuote(value: string): string {
  return `'${String(value).replace(/'/g, `''`)}'`
}

export function isSingleAuthorCoordinatorFix(
  run: Pick<
    Run,
    | 'reviewMode'
    | 'fixPlan'
    | 'allowDirectFixAndReReview'
    | 'autoFixAndReReview'
    | 'fixWithReviewer'
    | 'coordinator'
    | 'dispatchMode'
    | 'originReviewers'
    | 'expected'
  >,
  coordCtx?: { reusedExisting?: boolean; agent?: AgentId; fixPlan?: CrFixPlan }
): boolean {
  const plan = coordCtx?.fixPlan ?? resolveEffectiveFixPlan(run)
  return plan.executor === 'origin'
}

function formatAttachedDesignDocsLines(run: Pick<Run, 'designDocs'>): string[] {
  const docs = Array.isArray(run.designDocs) ? run.designDocs : []
  if (docs.length === 0) return []
  return docs.map((d, idx) => {
    const num = idx + 1
    if (!d.isExternal && d.relPath) {
      return `${num}. \`${d.relPath}\` (${d.lineCount} lines, in-repo design doc; immutable Round snapshot: \`${d.snapshotPath}\`)`
    }
    return `${num}. \`${d.snapshotPath}\` (external doc \`${d.name}\`, ${d.lineCount} lines — read snapshot; original external file is read-only)`
  })
}

function buildDesignOnlyRevisionGuardrail(run: Pick<Run, 'designDocs' | 'workspacePath' | 'fixPlan'>, artifactDir: string): string {
  const inRepoDocs = (run.designDocs ?? []).filter(d => !d.isExternal && d.relPath)
  const revisedPath = path.join(artifactDir, 'revised-proposal.md')
  const briefPath = path.join(artifactDir, 'proposal-brief.md')
  const allowInRepoWrite = inRepoDocs.length > 0 && run.fixPlan?.reason !== 'non-git'
  const lines = [
    '- **DESIGN-ONLY REVISION GUARDRAIL (HARD PROHIBITION AGAINST IMPLEMENTATION)**:',
    '  - **NEVER** modify, create, or delete production source code, tests, manifests, or build configurations, and **NEVER** start coding the implementation! This is a pre-implementation design/plan review.',
    '  - **NEVER** run `git commit`, `git push`, `git reset --hard`, or switch branches.'
  ]
  if (allowInRepoWrite) {
    const allowedList = inRepoDocs.map(d => `\`${d.relPath}\``).join(', ')
    lines.push(
      `  - **Allowed Write Target (In-Repo Design Docs ONLY)**: Revise ONLY the attached in-repo design document(s) in place: ${allowedList}. Also write a concise revision changelog to \`${revisedPath}\`.`,
      '  - Skip code build/typecheck/test runs (no code files were edited). Declare every modified in-repo design doc path in `changedFiles` inside `fix-summary-*.md` so ReviewDock captures an undoable patch and verifies the design-only file whitelist.'
    )
  } else {
    lines.push(
      `  - **Allowed Write Target (Report Directory ONLY — Zero Workspace / External Edits)**: Do **NOT** modify ANY file inside \`${run.workspacePath}\` and do **NOT** modify any external original design document!`,
      `  - Write all revisions strictly inside \`${artifactDir}\`: update \`${briefPath}\` and write the complete revised design document to \`${revisedPath}\`.`,
      '  - Skip code build/typecheck/test runs. In `fix-summary-*.md`, set `"status":"fixed","filesChanged":0,"changedFiles":[]` (ReviewDock automatically versions `proposal-v<round>.md` and generates `proposal-r<round>.diff`).'
    )
  }
  return lines.join('\n')
}

export function buildReviewSpecMarkdown(
  agent: ReviewerSlotId,
  run: Run,
  scope: string,
  report: string,
  uiLocale: SupportedUiLocale = 'en',
  handoffContext?: CrossReviewHandoffContext,
  specOptions?: {
    readOnlyOverride?: boolean
    previousReports?: string[]
    previousRunId?: string
    previousLedger?: CrFindingsLedger | null
    sameScopeConfirmed?: boolean
    fixPlanOverride?: CrFixPlan
    coordinatorReused?: boolean
    ownerNotesPath?: string
    platform?: NodeJS.Platform
  }
): string {
  const isWin = (specOptions?.platform ?? process.platform) === 'win32'
  const reportLang = REPORT_LANGUAGE_NAMES[uiLocale] ?? REPORT_LANGUAGE_NAMES.en
  const isArchitecture = run.reviewMode === 'architecture'
  const plan = specOptions?.fixPlanOverride ?? resolveEffectiveFixPlan(run)
  const isBotHomeOnly = Boolean(run.isBotHomeOnly || plan.reason === 'bot-home-readonly')
  const isReadOnlyLocked = isBotHomeOnly
  const hasDistilledChatContext = specOptions?.coordinatorReused ?? Boolean(run.coordinator?.reusedExisting)
  const launchedList = Array.isArray(run.launched) ? run.launched : []
  const archLineup =
    run.expected.length > 0
      ? run.expected
      : launchedList.length > 0
        ? launchedList.map(x => slotKeyOf(x))
        : [agent]
  const effectiveMaxRounds = resolveEffectiveMaxRounds({
    reviewMode: run.reviewMode,
    isBotHomeOnly,
    configuredMaxRounds: run.maxRounds,
    reviewerCount: archLineup.length
  })
  const round = isBotHomeOnly
    ? 1
    : (Number.isSafeInteger(run.round) && run.round >= 1 ? Math.min(effectiveMaxRounds, run.round) : 1)
  const isArchCrossReviewRound = Boolean(isArchitecture && !isBotHomeOnly && plan.reason === 'architecture-mode' && round >= 2)
  const baseAgent = baseAgentOf(agent)
  const launchedItem = launchedList.find(x => slotKeyOf(x) === agent)
  const hasSameBaseSiblings = launchedList.filter(x => x.agent === baseAgent).length > 1
  const headingSubject =
    (isExtraSlotId(agent) || hasSameBaseSiblings) && launchedItem?.displayLabel
      ? `${launchedItem.displayLabel} (${agent})`
      : agent
  const isSingleDirectFix = Boolean(
    !isReadOnlyLocked &&
    !specOptions?.readOnlyOverride &&
    plan.executor === 'reviewer' &&
    plan.reason === 'single-reviewer-direct' &&
    !run.fixedBy
  )
  const isOriginFixMode = Boolean(!isReadOnlyLocked && plan.executor === 'origin' && !run.fixedBy)
  const isReviewerFixOrchestrated = Boolean(
    !isReadOnlyLocked &&
    plan.executor === 'reviewer' &&
    !isSingleDirectFix &&
    !run.fixedBy
  )
  const title = isArchitecture
    ? isArchCrossReviewRound
      ? `# ${headingSubject} Peer Architecture Cross-Review (Round ${round} / ${effectiveMaxRounds})`
      : `# ${headingSubject} Independent Read-Only Architecture & Design Review (Round ${round} / ${effectiveMaxRounds})`
    : isSingleDirectFix
      ? `# ${headingSubject} Code Review & Direct Fix (Round ${round} / ${effectiveMaxRounds})`
      : run.fixedBy
        ? `# ${headingSubject} Independent Cross-Review After Fix (Round ${round} / ${effectiveMaxRounds})`
        : `# ${headingSubject} Independent Read-Only Code Review (Round ${round} / ${effectiveMaxRounds})`

  const previousReports = Array.isArray(specOptions?.previousReports)
    ? specOptions!.previousReports.filter(p => typeof p === 'string' && p.trim().length > 0)
    : []
  const hasPreviousReportContext = Boolean(!isReadOnlyLocked && specOptions?.sameScopeConfirmed && previousReports.length > 0)
  const shouldApplyConvergenceLock = !isReadOnlyLocked && (
    Boolean(handoffContext) ||
    (round >= 2 && (hasPreviousReportContext || Boolean(specOptions?.previousLedger)))
  )

  const isFullRepo = run.reviewScope === 'full-repo'
  const isDesignRun = !isArchitecture && !isBotHomeOnly && (
    isDesignProposalRun(run) ||
    scope.includes('Scope mode: conversation') ||
    scope.includes('Scope mode: auto → conversation')
  )
  const isExplicitDesignRun = !isArchitecture && !isBotHomeOnly && isExplicitDesignProposalRun(run)
  const attachedDesignDocs = Array.isArray(run.designDocs) ? run.designDocs : []
  const hasDesignDocs = attachedDesignDocs.length > 0
  const baselineScopeText = handoffContext && !isArchitecture
    ? (isDesignRun
        ? (handoffContext.baselineScopeSummary
            ? `Verify the revised design/plan changes listed below (initial design scope reference: ${handoffContext.baselineScopeSummary}).`
            : 'Verify the revised design/plan changes listed below.')
        : handoffContext.baselineScopeSummary
          ? `Review the peer fixes listed below in the working tree (initial baseline scope reference: ${handoffContext.baselineScopeSummary}).`
          : 'Review the peer fixes listed below in the working tree.')
    : !isArchitecture && isFullRepo && !shouldApplyConvergenceLock && !scope.includes('Scope mode: full-repo')
      ? [buildFullRepoDirectives(run.workspacePath, Boolean(run.focus)), scope].filter(Boolean).join('\n')
      : scope
  const focusNotesText = run.focus
    ? (isFullRepo && !shouldApplyConvergenceLock
        ? `${run.focus}\n\nFocus layering rule: apply these notes on top of the full-repository baseline — prioritize the listed directories, modules, or concerns without dropping repository-wide awareness.`
        : run.focus)
    : 'None'

  const resolvedPrevRunId = isArchCrossReviewRound
    ? (specOptions?.previousRunId ?? run.previousRunId)
    : !isReadOnlyLocked
      ? (handoffContext?.previousRunId ?? specOptions?.previousRunId)
      : undefined
  const sections: string[] = [
    title,
    isArchitecture
      ? isBotHomeOnly
        ? 'Review mode: architecture (bot-home-readonly: strictly read-only, single-round)'
        : isArchCrossReviewRound
          ? 'Review mode: architecture (strictly read-only, peer cross-review)'
          : plan.executor !== 'none'
            ? `Review mode: architecture (1 round = independent + peer cross-review + Lead; auto-fix enabled, max ${effectiveMaxRounds} rounds)`
            : archLineup.length >= 2
              ? 'Review mode: architecture (1 round = independent + peer cross-review + Lead; read-only pause)'
              : 'Review mode: architecture (read-only pause)'
      : isBotHomeOnly
        ? 'Review mode: code (bot-home-readonly: strictly read-only, single-round)'
        : 'Review mode: code',
    `Project directory: ${run.workspacePath}`,
    `Expected reviewers: ${run.expected.join(', ')}`,
    ...(resolvedPrevRunId ? [`Previous run: ${resolvedPrevRunId}`] : []),
    `Before starting, check ${path.join(path.dirname(report), 'stop-requested.json')}. If it exists, end this task without starting a review or applying changes.`,
    ...(specOptions?.ownerNotesPath
      ? [
          '## Owner Supplementary Notes (Authoritative Guidance)',
          `Read \`${specOptions.ownerNotesPath}\` from disk thoroughly BEFORE auditing — it contains the owner's supplementary instructions, constraints, answers to prior open questions, or summary of manual edits made while paused.`
        ]
      : []),
    '## Baseline Review Scope',
    baselineScopeText,
    '## Additional Focus Notes',
    focusNotesText
  ]

  const archWholeRepoCoverage = Boolean(
    isArchitecture &&
    !isBotHomeOnly &&
    !shouldApplyConvergenceLock &&
    (isFullRepo ||
      scope.includes('Scope mode: architecture-baseline') ||
      scope.includes('Scope mode: architecture · full-repo'))
  )
  const coverageBlockInstruction =
    'Because this audit covers the full repository (not a narrow Git diff), ALSO include a compact fenced `reviewdock-coverage` JSON block declaring what you actually reviewed and any paths you skipped (with concise reasons):\n' +
    '```reviewdock-coverage\n' +
    '{"complete":true,"reviewed":["src","tests"],"skipped":[]}\n' +
    '```\n' +
    'If you did not inspect the entire repository, set `"complete": false` and list every skipped directory/file in `"skipped"` with a `"reason"` (e.g. `{"path":"panel","reason":"context limit"}`).'

  const currentReportDir = path.dirname(report)
  const siblingIsolationInstruction =
    `**Independent Review Isolation**: Do NOT read, inspect, or reference sibling reviewers' \`*-review.md\` or \`spec-*.md\` files inside the current round directory (\`${currentReportDir}\`) — form your findings independently so parallel reviewers never anchor on each other. You MAY read files explicitly referenced in this spec (such as \`proposal-brief.md\`, previous-round reports from earlier directories, and peer fix summaries/patches).`

  const buildConvergenceLockSections = (): string[] => {
    const out: string[] = []
    if (!handoffContext && round >= 2 && hasPreviousReportContext) {
      out.push(
        '## Previous Round Context',
        [
          ...(specOptions?.previousRunId ? [`Previous run ID: ${specOptions.previousRunId}`] : []),
          'Previous round review reports (same confirmed review scope):',
          ...previousReports.map(p => `- ${p}`),
          `Verify whether the High/Medium findings reported in Round ${Math.max(1, round - 1)} are resolved without introducing regressions.`
        ].join('\n')
      )
    }
    out.push(
      [
        '## Round 2+ Convergence Lock (Strict Regression-Only Verification)',
        isDesignRun
          ? '1. **Verify ONLY two things**: (a) whether the previous round’s confirmed High/Medium design flaws are actually resolved in the revised design document / `revised-proposal.md` (and adjudicate any author-rejected findings listed below), and (b) whether the design revisions introduced any **new, objectively demonstrable High/Medium design conflict or contradiction**.'
          : '1. **Verify ONLY two things**: (a) whether the previous round’s confirmed High/Medium findings are actually resolved (and adjudicate any author-rejected findings listed below), and (b) whether the fix patch or manual edits introduced any **new, objectively demonstrable High/Medium regression**.',
        isFullRepo
          ? '2. **Do NOT expand scope or re-scan the entire repository**: never re-scan the full repository or re-audit untouched code from earlier rounds to hunt for fresh issues.'
          : isDesignRun
            ? '2. **Do NOT expand scope**: never re-litigate already-accepted design decisions or hunt for unrelated speculative issues outside the revised sections.'
            : '2. **Do NOT expand scope**: never re-audit untouched code from earlier rounds to hunt for fresh issues.',
        isDesignRun
          ? '3. **Never block on phrasing or alternative styles**: if the design revision cleanly resolves the flaw, satisfies system invariants, and aligns with the real codebase — even if you would phrase or structure it differently — rate `PASS` or `PASS_WITH_NOTES` and place alternative suggestions under `Info` (NEVER `Medium` or `High`).'
          : '3. **Never block on style or alternative designs**: if the fix is correct, safe, and tests pass — even if you would implement it differently — rate `PASS` or `PASS_WITH_NOTES` and place alternative suggestions under `Info` (NEVER `Medium` or `High`).'
      ].join('\n')
    )

    const prevLedger = specOptions?.previousLedger
    const trackedBlockers = prevLedger
      ? prevLedger.entries.filter(e => isBlockingSeverity(e.severity) && !isBlockingEntryResolved(e))
      : []
    const userTriagedItems = prevLedger
      ? prevLedger.entries.filter(e => e.validityActor === 'user' || e.dispositionActor === 'user')
      : []
    const fixItems = trackedBlockers.filter(e => !isEntryAuthorRejectedOrDisputed(e))
    const disputedItems = trackedBlockers.filter(e => isEntryAuthorRejectedOrDisputed(e))

    const verificationLines: string[] = [
      '## Required Per-Issue Verification (`reviewdock-verification`)',
      'Report the verification status of EVERY tracked `issueId` from the previous round in a dedicated fenced `reviewdock-verification` JSON block (strictly separate from `reviewdock-findings`). Omitting the `reviewdock-verification` block or omitting any required `issueId` causes the round gate to settle as `INCOMPLETE` (`missingVerification`):'
    ]
    if (fixItems.length > 0) {
      verificationLines.push('### Items To Verify Fix (`fixed` | `not_fixed` | `regressed`)')
      for (const e of fixItems) {
        const loc = e.file ? ` \`${e.file}${e.line && e.line > 0 ? ':' + e.line : ''}\`` : ''
        const note = e.dispositionReason ? ` — note: ${e.dispositionReason}` : ''
        verificationLines.push(`- **${e.issueId}** [${e.severity.toUpperCase()}]${loc}: ${e.title}${note}`)
      }
    }
    if (disputedItems.length > 0) {
      verificationLines.push(
        '### Author-Rejected / Disputed Items To Adjudicate (`upheld` | `withdrawn`)',
        'Independently inspect the code and the author’s counter-evidence below. Vote `"upheld"` if the defect still stands, or `"withdrawn"` **ONLY with concrete verified `"evidence"`** (a `"withdrawn"` vote without verified `"evidence"` is conservatively treated as `"upheld"` / `disputed`):'
      )
      for (const e of disputedItems) {
        const loc = e.file ? ` \`${e.file}${e.line && e.line > 0 ? ':' + e.line : ''}\`` : ''
        const reasonPart = e.validityReason ? ` | Author reason: ${e.validityReason}` : ''
        const counterPart = e.counterEvidence ? ` | Author counter-evidence: ${e.counterEvidence}` : ''
        verificationLines.push(`- **${e.issueId}** [${e.severity.toUpperCase()}]${loc}: ${e.title}${reasonPart}${counterPart}`)
      }
    }
    if (userTriagedItems.length > 0) {
      verificationLines.push('### Persisted User Triage Decisions (Honor These Decisions)')
      for (const e of userTriagedItems) {
        const decisionDesc =
          e.validity === 'rejected' && e.validityActor === 'user'
            ? 'user-rejected'
            : e.disposition === 'accepted_risk'
              ? 'user-accepted-risk'
              : e.disposition === 'to_fix'
                ? 'user-selected-to-fix'
                : `${e.validity}/${e.disposition}`
        const reasonPart = e.dispositionReason || e.validityReason ? ` (${e.dispositionReason || e.validityReason})` : ''
        verificationLines.push(`- **${e.issueId}** [${e.severity.toUpperCase()}]: ${decisionDesc}${reasonPart}`)
      }
    }
    verificationLines.push(
      '```reviewdock-verification',
      '[{"issueId":"RD-001","result":"fixed","note":"Verified guard added"},{"issueId":"RD-002","result":"upheld","note":"Still reachable on empty input","evidence":"src/example.ts:42 has no null guard"}]',
      '```',
      '- Report ONLY **new** regressions introduced by the fix patch or manual edits in `reviewdock-findings` (do not duplicate prior `issueId`s as new findings).'
    )
    out.push(verificationLines.join('\n'))
    return out
  }

  if (isArchitecture) {
    const proposalBriefPath = path.join(path.dirname(report), 'proposal-brief.md')
    if (isArchCrossReviewRound) {
      const ownReportName = `${agent}-review.md`.toLowerCase()
      const peerPrevReports = previousReports.filter(p => path.basename(p).toLowerCase() !== ownReportName)
      const ownPrevReport = previousReports.find(p => path.basename(p).toLowerCase() === ownReportName)
      const peerListLines = peerPrevReports.length > 0
        ? peerPrevReports.map(p => `- ${p}`)
        : previousReports.map(p => `- ${p}`)
      const crossReviewBlockInstruction =
        'At the end of your report, include a compact fenced `reviewdock-cross-review` JSON object (strictly separate from `reviewdock-findings`; missing or malformed JSON is isolated and never invalidates report parsing) reporting your convergence status, adopted peer points, remaining material disagreements, and synthesized alternatives:\n' +
        '```reviewdock-cross-review\n' +
        `{"round":${round},"converged":true,"agreements":["Short summary of adopted peer recommendation"],"disagreements":[],"additions":["Synthesized cleaner option or newly surfaced gap"],"simplerAlternative":"Concrete simpler or phased alternative (or why none is viable)","falsificationCondition":"Concrete evidence, scale threshold, or constraint change that would overturn your conclusion"}\n` +
        '```\n' +
        '- Set `"converged": true` ONLY when you have no remaining material unresolved architectural disagreements with peers requiring another round (keep `"disagreements": []` or mark minor notes `"material": false`).\n' +
        '- If substantive technical disagreements remain that require another round of peer rebuttal, set `"converged": false` and list each open item in `"disagreements"` as `{"topic":"...","peer":"<slotId>","stance":"...","tradeOff":"...","material":true}`.'
      sections.push(
        `## Peer Reports From Round ${round - 1} To Cross-Review`,
        [
          ...(peerListLines.length > 0
            ? [
                `Read **every** peer reviewer’s Round ${round - 1} report thoroughly before writing your Round ${round} cross-review evaluation:`,
                ...peerListLines
              ]
            : [`Read all peer reviewers’ Round ${round - 1} \`*-review.md\` reports from the previous round directory before writing your Round ${round} evaluation.`]),
          ...(ownPrevReport ? [`Your own Round ${round - 1} report (for self-reference): ${ownPrevReport}`] : []),
          `Also check \`${proposalBriefPath}\` if present for the distilled technical proposal and constraints.`,
          `**STRICTLY READ-ONLY**: Do NOT modify, create, or delete any project files, do NOT apply patches, and do NOT run \`git commit\`, \`git push\`, \`git checkout\`, or \`git reset\`. Write the report in ${reportLang} (matching the active Orca client language).`
        ].join('\n'),
        [
          '## Peer Cross-Review Instructions',
          '1. **Critically evaluate peers — never rubber-stamp**: compare each peer’s risks, assumptions, and proposed alternatives against your own Round ' + (round - 1) + ' findings and the actual codebase/proposal.',
          '2. **State explicit agreements & adoptions**: call out concrete peer recommendations you now adopt and explain why.',
          '3. **State explicit disagreements & rebuttals**: where you disagree with a peer, provide concrete technical trade-offs, failure scenarios, or codebase evidence rather than opinion.',
          '4. **Surface newly discovered gaps or cleaner syntheses**: note any blind spots exposed by comparing reports or a simpler combined alternative.',
          '5. **Declare convergence honestly**: if all material disagreements are resolved (or narrowed to pure owner preference), set `"converged": true`; never fake consensus if a real architectural disagreement remains.'
        ].join('\n'),
        [
          '## Architecture & Technical Design Severity Rubric',
          '- **High (Blocking Design Flaw)**: broken security or trust boundary, unrecoverable data loss/corruption or split-brain consistency flaw, fatal scaling/concurrency/deadlock bottleneck, incompatible protocol/migration path with no safe rollback, or violation of a core requirement.',
          '- **Medium (Key Trade-off / Architectural Risk)**: unclear module ownership or tight coupling causing major maintenance/evolution cost, missing failure-mode/retry/idempotency/observability design, under-specified API/state contracts, or material over-engineering where a significantly simpler design exists — MUST cite concrete failure scenarios or trade-offs.',
          '- **Low / Info (Advisory / Alternative Option)**: minor documentation polish, optional future-proofing, or alternative approaches worth considering.'
        ].join('\n'),
        [
          '## Required Cross-Review Report Structure',
          `Structure your ${reportLang} Markdown report into these four clear sections:`,
          '1. **Agreements & Adopted Peer Recommendations**',
          '2. **Disagreements, Challenges & Rebuttals** (concrete trade-offs and evidence)',
          '3. **Newly Surfaced Gaps & Synthesized Cleaner Alternatives**',
          '4. **Updated Overall Recommendation & Open Questions** (including overturn/invalidation conditions)'
        ].join('\n'),
        `At the very first line of your report, include this machine-readable summary comment with your updated issue counts after cross-review (keep it valid single-line JSON):\n<!-- reviewdock-summary {"round":${round},"verdict":"PASS|PASS_WITH_NOTES|BLOCKED","high":0,"medium":0,"low":0,"info":0} -->`,
        'Include a compact fenced JSON array (`reviewdock-findings`) reflecting your updated open architectural risks after peer cross-review. For every **High / Medium** blocking finding, include `"evidence"` citing the concrete failure scenario, contract violation, or reproduction condition:\n```reviewdock-findings\n[{"severity":"high","file":"docs/rfc.md","line":0,"title":"Short architectural risk summary","detail":"Concrete failure scenario, trade-off, or recommended design change","evidence":"Concrete trigger condition or invariant broken in docs/rfc.md"}]\n```',
        crossReviewBlockInstruction,
        siblingIsolationInstruction,
        `Round: ${round} / ${effectiveMaxRounds}. Max rounds: ${effectiveMaxRounds}. Architecture peer cross-review is strictly read-only — keep the run incomplete if any expected report is missing; substituting a reviewer requires explicit user authorization.`,
        `Write to a temporary file in the same directory first, then publish atomically via exclusive hard link to ${report}. Preserve any existing target file.`,
        isWin
          ? `If you were launched as a supervised Orca orchestration worker (your prompt includes Task and Dispatch IDs), immediately report completion after publishing the report using \`orca\` (or the executable in \`ORCA_CLI_COMMAND\` if set): \`orca orchestration send --environment local --type worker_done --outcome succeeded --report-path "${report}" --subject "[CR R${round}] ${agent} cross-review ready" --body "Cross-review report written to ${report}"\` and end your turn.`
          : `If you were launched as a supervised Orca orchestration worker (your prompt includes Task and Dispatch IDs), immediately report completion after publishing the report via \`"\${ORCA_CLI_COMMAND:-orca}" orchestration send --environment local --type worker_done --outcome succeeded --report-path "${report}" --subject "[CR R${round}] ${agent} cross-review ready" --body "Cross-review report written to ${report}"\` and end your turn.`,
        ''
      )
      return sections.join('\n\n')
    }

    const isIntraArchCross = !isBotHomeOnly && archLineup.length >= 2
    sections.push(
      '## Proposal & Design Context',
      [
        isBotHomeOnly && !hasDistilledChatContext
          ? `1. **No conversation transcript was distilled** for this run (launched without reusing the active Bot conversation; \`${proposalBriefPath}\` was not generated by a reused coordinator). Audit Additional Focus Notes and any explicitly referenced workspace notes/files.`
          : `1. Check \`${proposalBriefPath}\` first. If it exists, read it thoroughly — it contains the technical proposal, goals, constraints, and referenced RFC/design docs distilled from the user's conversation.`,
        isBotHomeOnly
          ? '2. Combine `proposal-brief.md` (if present), Additional Focus Notes, and any explicitly referenced design notes or workspace files to ground every risk and trade-off in real system facts (do not audit unrelated personal memory files).'
          : '2. Combine `proposal-brief.md` (if present), Additional Focus Notes, any changed or referenced RFC/design docs, and relevant repository architecture/code inside the project directory to ground every risk and trade-off in real system facts.',
        isBotHomeOnly
          ? `3. **STRICTLY READ-ONLY (BOT HOME PROTECTED)**: NEVER modify, create, or delete \`SOUL.md\`, \`MEMORY.md\`, \`bot.json\`, or ANY file in the Bot Home directory (\`${run.workspacePath}\`). Do NOT apply patches and do NOT run \`git commit\`, \`git push\`, \`git checkout\`, or \`git reset\`. This is a single-round read-only audit (never trigger fixes or follow-up rounds). Write the report in ${reportLang} (matching the active Orca client language).`
          : isIntraArchCross
            ? `3. **STRICTLY READ-ONLY DURING AUDIT (Sub-phase ${round}.1)**: Do NOT modify, create, or delete any project files, do NOT apply patches, and do NOT run \`git commit\`, \`git push\`, \`git checkout\`, or \`git reset\` during this independent review pass. After all Round ${round} independent reports settle, peers will cross-review each other’s Round ${round} reports inside the same Round ${round} (Sub-phase ${round}.2). Write the report in ${reportLang} (matching the active Orca client language).`
            : isSingleDirectFix
              ? `3. **AUDIT FIRST, THEN TARGET-AWARE DIRECT REVISION**: Complete your independent architecture evaluation first, then apply approved minimal revisions (code/docs in workspace or proposal revisions) without running \`git commit\`, \`git push\`, \`git checkout\`, or \`git reset\`. Write the report in ${reportLang} (matching the active Orca client language).`
              : `3. **STRICTLY READ-ONLY**: Do NOT modify, create, or delete any project files, do NOT apply patches, and do NOT run \`git commit\`, \`git push\`, \`git checkout\`, or \`git reset\`. Write the report in ${reportLang} (matching the active Orca client language).`
      ].join('\n'),
      [
        '## Unified Full Architecture & Design Review Rubric (Complete Balanced Audit)',
        'Every reviewer independently performs a **complete, balanced architecture & technical design review** using this exact same rubric (there is NO per-slot lens division). Evaluate ALL six dimensions independently:',
        '1. **Goals, Invariants & Core Design Fit**: Does the proposal satisfy its stated goals, system invariants, and declared constraints?',
        '2. **Failure Modes, State & Consistency**: Audit partial failures, crash boundaries, concurrency races, retries/idempotency, blast radius containment, and migration/rollback safety.',
        '3. **Security, Trust Boundaries & Data Integrity**: Map untrusted inputs, authentication/authorization, isolation boundaries, fail-closed error handling, and secrets/PII flows.',
        '4. **Simplicity, Cost & Simpler Alternatives**: Challenge speculative abstractions, over-engineering, hidden coupling, and maintenance cost; propose concrete simpler or phased alternatives where warranted.',
        '5. **Evolvability, Contracts & Operability**: Audit public API/schema/config compatibility, observability, test/verification boundaries, and long-term evolution cost.',
        '6. **Overturn / Invalidation Conditions**: State concrete evidence, scale/latency thresholds, or constraint changes that would reverse your conclusion.'
      ].join('\n'),
      [
        '## Architecture & Technical Design Severity Rubric',
        '- **High (Blocking Design Flaw)**: broken security or trust boundary, unrecoverable data loss/corruption or split-brain consistency flaw, fatal scaling/concurrency/deadlock bottleneck, incompatible protocol/migration path with no safe rollback, or violation of a core requirement.',
        '- **Medium (Key Trade-off / Architectural Risk)**: unclear module ownership or tight coupling causing major maintenance/evolution cost, missing failure-mode/retry/idempotency/observability design, under-specified API/state contracts, or material over-engineering where a significantly simpler design exists — MUST cite concrete failure scenarios or trade-offs.',
        '- **Low / Info (Advisory / Alternative Option)**: minor documentation polish, optional future-proofing, or alternative approaches worth considering.'
      ].join('\n'),
      [
        '## Required Report Structure',
        `Structure your ${reportLang} Markdown report into these four clear sections (covering the full architecture rubric above):`,
        '1. **Blocking Design Flaws & Risks**',
        '2. **Hidden Assumptions & Failure Modes** (scale, concurrency, security, migration/rollback)',
        '3. **Trade-offs, Simpler Alternatives & Overturn Conditions**',
        '4. **Open Questions for Decision**'
      ].join('\n'),
      ...(shouldApplyConvergenceLock ? buildConvergenceLockSections() : []),
      `At the very first line of your report, include this machine-readable summary comment with your exact issue counts (keep it valid single-line JSON):\n<!-- reviewdock-summary {"round":${round},"verdict":"PASS|PASS_WITH_NOTES|BLOCKED","high":0,"medium":0,"low":0,"info":0} -->`,
      'When you report any findings, also include a compact fenced JSON array (`reviewdock-findings`) for deterministic cross-agent deduplication and editor jump links. For every **High / Medium** blocking finding, include `"evidence"` citing the concrete failure scenario, contract violation, or reproduction condition (omitting `"evidence"` flags the finding as "No evidence" without changing severity). Use workspace-relative doc/module/file paths when applicable; set `"line": 0` (or omit `line`/`file`) for system-level or document-level findings, and use concrete `"line": <n>` (`n > 0`) whenever citing a specific line in code or an RFC:\n```reviewdock-findings\n[{"severity":"high","file":"docs/rfc.md","line":0,"title":"Short architectural risk summary","detail":"Concrete failure scenario, trade-off, or recommended design change","evidence":"Concrete trigger condition or invariant broken in docs/rfc.md"}]\n```',
      ...(archWholeRepoCoverage ? [coverageBlockInstruction] : []),
      siblingIsolationInstruction,
      isIntraArchCross
        ? `Round: ${round} / ${effectiveMaxRounds}. Max rounds: ${effectiveMaxRounds}. Sub-phase ${round}.1 independent review is strictly read-only — keep the run incomplete if any expected report is missing; substituting a reviewer requires explicit user authorization. After all Round ${round} independent reports settle, peers will cross-review each other’s Round ${round} reports inside the same Round ${round} (Sub-phase ${round}.2).`
        : `Round: ${round} / ${effectiveMaxRounds}. Max rounds: ${effectiveMaxRounds}. Keep the run incomplete if any expected report is missing; substituting a reviewer requires explicit user authorization.`,
      `Write to a temporary file in the same directory first, then publish atomically via exclusive hard link to ${report}. Preserve any existing target file.`,
      isWin
        ? `If you were launched as a supervised Orca orchestration worker (your prompt includes Task and Dispatch IDs), immediately report completion after publishing the report using \`orca\` (or the executable in \`ORCA_CLI_COMMAND\` if set): \`orca orchestration send --environment local --type worker_done --outcome succeeded --report-path "${report}" --subject "[CR R${round}] ${agent} report ready" --body "Report written to ${report}"\` and end your turn.`
        : `If you were launched as a supervised Orca orchestration worker (your prompt includes Task and Dispatch IDs), immediately report completion after publishing the report via \`"\${ORCA_CLI_COMMAND:-orca}" orchestration send --environment local --type worker_done --outcome succeeded --report-path "${report}" --subject "[CR R${round}] ${agent} report ready" --body "Report written to ${report}"\` and end your turn.`,
      ''
    )
    return sections.join('\n\n')
  }

  if (handoffContext) {
    const allFixers = handoffContext.fixedByAgents && handoffContext.fixedByAgents.length > 0
      ? handoffContext.fixedByAgents
      : [handoffContext.fixedBy]
    const peerFixers = allFixers.filter(a => a !== agent)
    const targetFixers = peerFixers.length > 0 ? peerFixers : allFixers
    const fixLines = targetFixers.map((fixerId) => {
      const fixRep = handoffContext.fixReportsByAgent?.[fixerId] || handoffContext.fixReportPath
      const revRep = handoffContext.previousReportsByAgent?.[fixerId]
      const fixDir = path.dirname(fixRep)
      const patchCandidates = [
        path.join(fixDir, 'fix-origin.patch'),
        path.join(fixDir, `fix-reviewer-${fixerId}.patch`),
        path.join(fixDir, 'fix-reviewer.patch'),
        path.join(fixDir, `fix-${fixerId}.patch`)
      ]
      const patchFile = patchCandidates.find(p => fs.lstatSync(p, { throwIfNoEntry: false })?.isFile())
      const patch = patchFile ? ` · peer patch ${patchFile}` : ''
      return `- ${fixerId}: fix summary ${fixRep}${revRep ? ` (from ${revRep})` : ''}${patch}`
    })
    const inlinePeerSummaries: string[] = []
    for (const fixerId of targetFixers) {
      const fixRep = handoffContext.fixReportsByAgent?.[fixerId] || handoffContext.fixReportPath
      const excerpt = fixRep ? readTextPrefix(fixRep, 6 * 1024).trim() : ''
      if (excerpt) {
        inlinePeerSummaries.push(`### Fix Summary From ${fixerId}\n${excerpt}`)
      }
    }
    sections.push(
      '## Cross-Review Handoff Context',
      [
        `Peer fixes to cross-review (applied by other reviewers): ${targetFixers.join(', ')}`,
        'Fix summaries from peer reviewers:',
        ...fixLines,
        'Previous round review reports:',
        ...(Array.isArray(handoffContext.previousReports) ? handoffContext.previousReports : []).map(p => `- ${p}`),
        `Independently verify that every finding fixed by ${targetFixers.join(', ')} after Round ${Math.max(1, round - 1)} was properly resolved without introducing regressions in the working tree.`,
        ...(inlinePeerSummaries.length > 0 ? ['', ...inlinePeerSummaries] : [])
      ].join('\n')
    )
  } else if (round >= 2 && hasPreviousReportContext) {
    sections.push(
      '## Previous Round Context',
      [
        ...(specOptions?.previousRunId ? [`Previous run ID: ${specOptions.previousRunId}`] : []),
        'Previous round review reports (same confirmed review scope):',
        ...previousReports.map(p => `- ${p}`),
        `Verify whether the High/Medium findings reported in Round ${Math.max(1, round - 1)} are resolved without introducing regressions.`
      ].join('\n')
    )
  }

  if (isSingleDirectFix) {
    if (isExplicitDesignRun) {
      sections.push(
        [
          '## Direct Design Revision Mode (Single Reviewer — Design-Only)',
          '1. First audit the proposal/design thoroughly using the Pre-Implementation Design Review Rubric below (grounded read-only against the real repository codebase) and include your findings in `reviewdock-findings`.',
          '2. Directly revise ONLY confirmed objective blocking design flaws (**High / Medium**) following the Design-Only Revision Guardrail below (leave Low/Info items as advisory notes).',
          buildDesignOnlyRevisionGuardrail(run, path.dirname(report)),
          '3. Re-read your revised design to verify no contradictions were introduced, and note clearly that this revision was not independently re-verified (single-reviewer mode).',
          `4. Write the report in ${reportLang} (matching the active Orca client language). Include sections for Applied Design Revisions, Codebase Grounding Notes, and Remaining Issues. The summary counts on line 1 must reflect ONLY unresolved issues remaining AFTER your revisions.`,
          '5. Include a single-line machine-readable fix comment (either right below line 1 or in `fix-summary-' + agent + '.md` in the same directory) listing any modified workspace-relative design doc(s) in `changedFiles` (or `[]` when only report-directory proposal files were revised):\n<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":0,"changedFiles":[],"testsPassed":true} -->'
        ].join('\n')
      )
    } else {
      sections.push(
        [
          '## Direct Fix & Verification Mode (Single Reviewer)',
          '1. First audit all changes in the baseline review scope using the Objective Severity Rubric below and include your findings in `reviewdock-findings`.',
          '2. Directly fix ONLY confirmed objective blocking issues (**High / Medium**) inside the project workspace with the **minimal surgical patch** needed (never perform opportunistic refactors; leave Low/Info items as advisory notes). Run relevant typechecks, builds, and tests to verify.',
          '3. HARD GUARDRAIL: Never run `git commit`, `git push`, `git reset --hard`, or switch branches. Leave all edits cleanly in the working tree so the owner can review the `git diff`.',
          '4. Re-review your own net diff for regressions before writing the final report, and note clearly that this fix was not independently re-verified (single-reviewer fix mode).',
          `5. Write the report in ${reportLang} (matching the active Orca client language). Include sections for Applied Fixes (files/lines), Verification Results, and Remaining Issues. The summary counts on line 1 must reflect ONLY unresolved issues remaining AFTER your fixes.`,
          '6. Whenever you modified any workspace files, ALSO include a single-line machine-readable fix comment (either right below line 1 or in `fix-summary-' + agent + '.md` in the same directory) listing every modified workspace-relative file in `changedFiles` so ReviewDock can capture a guarded patch for Undo/Reapply:\n<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":0,"changedFiles":["<workspace-relative path>"],"testsPassed":true} -->'
        ].join('\n')
      )
    }
  } else if (isBotHomeOnly) {
    const proposalBriefPath = path.join(path.dirname(report), 'proposal-brief.md')
    sections.push(
      [
        '## Strictly Read-Only Bot Chat Review (Bot Home Protected)',
        hasDistilledChatContext
          ? `- Check \`${proposalBriefPath}\` first (distilled from the active Bot conversation), together with Additional Focus Notes and any explicitly referenced files.`
          : `- **No conversation transcript was distilled** for this run (launched without reusing the active Bot conversation). Audit Additional Focus Notes and any explicitly referenced workspace notes/files — do not fabricate missing chat context or audit unrelated personal memory files.`,
        `- **HARD GUARDRAIL**: NEVER modify, create, or delete \`SOUL.md\`, \`MEMORY.md\`, \`bot.json\`, or ANY file in the Bot Home directory (\`${run.workspacePath}\`).`,
        `- Do NOT apply patches, do NOT run \`git commit\`, \`git push\`, \`git checkout\`, or \`git reset\`, and do NOT trigger fixes or follow-up rounds (single-round \`1 / 1\`).`,
        `- Write the report in ${reportLang} (matching the active Orca client language). Include verdict, severity, file/line locations (when applicable), and verification steps.`
      ].join('\n')
    )
  } else {
    sections.push(
      `Do not modify project files, commit, push, or switch branches. Write the report in ${reportLang} (matching the active Orca client language). Include verdict, severity, file/line locations, and verification steps.`
    )
  }
  if (isOriginFixMode) {
    sections.push(
      `Direct-fix & cross-review mode is ENABLED (Single-Author mode): stay strictly read-only across EVERY round — only the coordinator / original conversation agent edits code so reviewers never fight over edits. Once all audit reports land, the single author triages and applies minimal patches ONLY for confirmed High/Medium findings, then dispatches Round ${Math.min(round + 1, run.maxRounds)} regression verification.`
    )
  } else if (isReviewerFixOrchestrated) {
    if (isProposerSequentialFixPlan(plan)) {
      sections.push(
        `Reviewer-fix mode is ENABLED (Proposer-Owned Sequential Self-Fix): during this audit phase, stay strictly read-only and do NOT edit project files. Once all audit reports land and \`${FINDINGS_LEDGER_FILENAME}\` is generated, each reviewer slot that proposed actionable High/Medium blocking findings will be dispatched strictly sequentially (in configured slot order; consensus findings owned only by the first proposer) to fix ONLY its own findings, followed by Round ${Math.min(round + 1, run.maxRounds)} regression verification.`
      )
    } else if (!plan.hasIndependentReReview) {
      const soloFixer = plan.slotId || plan.agent || run.expected[0]
      sections.push(
        `Reviewer-fix mode is ENABLED (Single-Reviewer Self-Fix): during this audit phase, stay strictly read-only and do NOT edit project files. Once your audit report lands and \`${FINDINGS_LEDGER_FILENAME}\` is generated, \`${soloFixer}\` will be dispatched to fix its own confirmed High/Medium blocking findings and self-verify (no independent peer re-review).`
      )
    } else {
      const designated = plan.slotId || plan.agent || run.expected[0]
      sections.push(
        `Reviewer-fix mode is ENABLED: during this audit phase, stay strictly read-only and do NOT edit project files. Once all audit reports land, only the designated fixer (\`${designated}\`) may apply minimal patches for confirmed High/Medium findings, followed by Round ${Math.min(round + 1, run.maxRounds)} peer regression verification.`
      )
    }
  }

  if (isDesignRun) {
    const proposalBriefPath = path.join(path.dirname(report), 'proposal-brief.md')
    const designDocLines = formatAttachedDesignDocsLines(run)
    const contextBullets: string[] = []
    if (hasDesignDocs && hasDistilledChatContext) {
      contextBullets.push(
        '### Attached Design Document(s) (Authoritative Primary Specification)',
        ...designDocLines,
        '',
        `### Conversation Delta & Decisions (\`${proposalBriefPath}\`)`,
        `- Also read \`${proposalBriefPath}\` — it contains **Conversation Delta & Decisions** (oral overrides, extra constraints, or non-goals distilled from the active conversation). If a latest chat decision conflicts with earlier text in the design document(s), **the latest chat decision takes precedence**.`
      )
    } else if (hasDesignDocs && !hasDistilledChatContext) {
      contextBullets.push(
        '### Attached Design Document(s) (Sole Authoritative Specification)',
        ...designDocLines,
        '',
        '- **No distilled chat context** (`proposal-brief.md` was not generated because this run did not reuse a focused conversation). Audit the attached design document(s) and Additional Focus Notes directly — do NOT fabricate missing chat context.'
      )
    } else if (hasDistilledChatContext) {
      contextBullets.push(
        `1. Read \`${proposalBriefPath}\` thoroughly — it contains the technical proposal, design plan, goals, constraints, and any referenced RFC/design doc paths distilled from the active conversation.`,
        '2. Combine `proposal-brief.md` with Additional Focus Notes and any referenced docs inside the workspace.'
      )
    } else {
      contextBullets.push(
        '- **No distilled chat context** (`proposal-brief.md` was not generated because this run did not reuse a focused conversation). Audit Additional Focus Notes and any explicitly referenced workspace docs directly — do NOT fabricate missing chat context.'
      )
    }
    sections.push(
      '## Pre-Implementation Design & Proposal Context',
      contextBullets.join('\n'),
      [
        '## Unified Review Rubric — Pre-Implementation Design & Plan Review (Mandatory Read-Only Codebase Grounding)',
        '**CRITICAL — Mandatory Read-Only Codebase Grounding**: You MUST inspect the real repository source code (strictly read-only) to verify every file path, symbol, interface/signature, config schema, data flow, invariant, and permission boundary assumed by the design. Any mismatch between the design and the actual repository codebase is a real **High / Medium** finding!',
        '**CRITICAL — Do NOT report "not yet implemented" as a defect**: This is a pre-implementation review before code is written. Audit the soundness of the proposed design, NOT the absence of implementation code.',
        'Evaluate ALL six dimensions:',
        '1. **Requirements & System Invariants**: Does the design satisfy stated goals, backward-compatibility guarantees, and existing system invariants without breaking current callers?',
        '2. **Interface / Data Contracts & State-Machine Completeness**: Audit API/protocol schemas, edge cases, idempotency, concurrency/races, error recovery, and backward compatibility.',
        '3. **Security & Trust Boundaries**: Map untrusted inputs, path/permission boundaries, fail-closed handling, secret/PII isolation, and privilege escalation risks.',
        '4. **Failure Modes, Migration & Rollback Path**: Audit partial failures, crash recovery, irreversible migrations, and safe rollback/undo semantics.',
        '5. **Simplicity & Over-Engineering**: Challenge speculative abstractions, hidden coupling, or unnecessary complexity; propose concrete, materially simpler alternatives where warranted.',
        '6. **Testability & Falsification Conditions**: Identify key verification/test boundaries and concrete assumptions or thresholds that would invalidate the design.',
        '',
        '### Severity Rubric (Anti-Ping-Pong Policy)',
        '- **High**: broken security/trust boundary, unrecoverable data corruption or consistency flaw, fatal architectural/concurrency deadlock, direct contradiction with existing codebase contracts/invariants with no safe migration, or violation of a core requirement.',
        '- **Medium**: under-specified contract or state transition, missing failure/retry/rollback path, concrete codebase assumption mismatch, or material over-engineering where a significantly simpler design exists — MUST cite concrete trigger scenario, code evidence, or trade-off.',
        '- **Low / Info**: wording polish, minor doc organization, optional future-proofing, or alternative ideas — **advisory only**; NEVER blocks and NEVER triggers automated revisions or another review round.'
      ].join('\n')
    )
  } else {
    sections.push(
      [
        '## Unified Review Rubric — Implementation Correctness & Architectural Design (Anti-Ping-Pong Policy)',
        'Inspect **BOTH concrete implementation correctness** (bugs, edge cases, state/concurrency races, security/trust boundaries, error handling, resource leaks) **AND architectural/design quality** (module boundaries, data flow, contract clarity, failure-mode resilience, unnecessary complexity or simpler alternatives):',
        '- **High**: reproducible crash/hang, data loss or corruption, security or trust-boundary vulnerability, deterministic core logic failure, or fatal architectural/consistency flaw with no safe rollback.',
        '- **Medium**: concrete functional, state, edge-case, or architectural/coupling defect on a real execution path or design boundary — you MUST cite a specific trigger path, failure scenario, or concrete trade-off. Never rate pure style preferences, formatting taste, or speculative refactors as `Medium`.',
        '- **Low / Info**: naming, style, minor cleanup, optional future-proofing, or alternative ideas — **advisory only**; NEVER blocks and NEVER triggers automated fixes or another review round.'
      ].join('\n')
    )
  }

  if (shouldApplyConvergenceLock) {
    const convSections = buildConvergenceLockSections()
    // Avoid duplicating '## Previous Round Context' when already appended above for Code mode.
    const alreadyHasPrevCtx = !handoffContext && round >= 2 && hasPreviousReportContext
    sections.push(...(alreadyHasPrevCtx ? convSections.slice(2) : convSections))
  }

  const findingsBlockInstruction = isDesignRun
    ? 'When you report any findings, also include a compact fenced JSON array (`reviewdock-findings`) for deterministic cross-agent deduplication and jump links. For every **High / Medium** blocking finding, include `"evidence"` citing the concrete design contradiction, codebase symbol mismatch, or failure scenario (omitting `"evidence"` flags the finding as "No evidence" without changing severity). Set `"file"` to an in-repo design doc (with heading `"line"`), a real repository file contradicting the design, or omit `"file"` / set `"line": 0` for system-level design flaws:\n```reviewdock-findings\n[{"severity":"high","file":"docs/design.md","line":24,"title":"Short design flaw summary","detail":"Concrete contract gap, codebase mismatch, or recommended design revision","evidence":"Design assumes foo(x) is sync, but src/service.ts:88 is async and throws on timeout"}]\n```'
    : 'When you report any findings, also include a compact fenced JSON array (`reviewdock-findings`) for deterministic cross-agent deduplication and editor jump links (use workspace-relative file paths). For every **High / Medium** blocking finding, include `"evidence"` describing the concrete trigger path or reproduction condition (omitting `"evidence"` flags the finding as "No evidence" without changing its severity):\n```reviewdock-findings\n[{"severity":"high","file":"src/example.ts","line":42,"title":"Short defect summary","detail":"Root cause and suggested fix","evidence":"Calling parse(null) at src/example.ts:42 throws TypeError"}]\n```'

  sections.push(
    `At the very first line of your report, include this machine-readable summary comment with your exact issue counts (keep it valid single-line JSON):\n<!-- reviewdock-summary {"round":${round},"verdict":"PASS|PASS_WITH_NOTES|BLOCKED","high":0,"medium":0,"low":0,"info":0} -->`,
    findingsBlockInstruction,
    ...(!isReadOnlyLocked && isFullRepo && !shouldApplyConvergenceLock ? [coverageBlockInstruction] : []),
    siblingIsolationInstruction,
    'Only objective unresolved **High / Medium** findings block and trigger fixes or follow-up rounds (Low / Info items are advisory only). Keep the run incomplete if any expected report is missing; substituting a reviewer requires explicit user authorization.',
    `Round: ${round} / ${effectiveMaxRounds}. Max rounds: ${effectiveMaxRounds}. ` + (
      roundGate(run, effectiveMaxRounds, 0, 1, true) === 'passWithNotes'
        ? 'When no unresolved Medium / High findings remain, pass without blocking on any round and list remaining Low / Info items.'
        : 'When only Low findings remain (no Medium / High), remaining items must be explicitly confirmed by the user on every round.'
    ),
    `Write to a temporary file in the same directory first, then publish atomically via exclusive hard link to ${report}. Preserve any existing target file.`,
    isWin
      ? `If you were launched as a supervised Orca orchestration worker (your prompt includes Task and Dispatch IDs), immediately report completion after publishing the report using \`orca\` (or the executable in \`ORCA_CLI_COMMAND\` if set): \`orca orchestration send --environment local --type worker_done --outcome succeeded --report-path "${report}" --subject "[CR R${round}] ${agent} report ready" --body "Report written to ${report}"\` and end your turn.`
      : `If you were launched as a supervised Orca orchestration worker (your prompt includes Task and Dispatch IDs), immediately report completion after publishing the report via \`"\${ORCA_CLI_COMMAND:-orca}" orchestration send --environment local --type worker_done --outcome succeeded --report-path "${report}" --subject "[CR R${round}] ${agent} report ready" --body "Report written to ${report}"\` and end your turn.`,
    ''
  )

  return sections.join('\n\n')
}

export function buildCoordinatorSpecMarkdown(
  run: Run,
  config: CrConfig,
  catalog: CrCatalog,
  uiLocale: SupportedUiLocale = 'en',
  coordCtx?: { reusedExisting: boolean; agent?: AgentId; fixPlan?: CrFixPlan; platform?: NodeJS.Platform }
): string {
  const isWin = (coordCtx?.platform ?? process.platform) === 'win32'
  const quoteArg = isWin ? powershellSingleQuote : shellSingleQuote
  const reportLang = REPORT_LANGUAGE_NAMES[uiLocale] ?? REPORT_LANGUAGE_NAMES.en
  const isArchitecture = run.reviewMode === 'architecture'
  const docStr = reviewDocStrings(uiLocale)
  const originLineup = run.originReviewers && run.originReviewers.length > 0 ? run.originReviewers : run.expected
  const plan = coordCtx?.fixPlan ?? resolveEffectiveFixPlan(run)
  const isBotHomeOnly = Boolean(run.isBotHomeOnly || plan.reason === 'bot-home-readonly')
  const isReadOnlyLocked = isBotHomeOnly
  const effectiveMaxRounds = resolveEffectiveMaxRounds({
    reviewMode: run.reviewMode,
    isBotHomeOnly,
    configuredMaxRounds: run.maxRounds,
    reviewerCount: originLineup.length
  })
  const round = isBotHomeOnly ? 1 : (Number.isSafeInteger(run.round) && run.round >= 1 ? Math.min(effectiveMaxRounds, run.round) : 1)
  const leadEnabled = isLeadConfirmationEnabled(run)
  const leadSlot: ReviewerSlotId | undefined = leadEnabled ? run.leadReviewer : undefined
  const isIntraArchCross = isIntraRoundArchCrossReviewEnabled({
    ...run,
    dispatchMode: 'orchestrated',
    expected: originLineup,
    leadReviewer: leadSlot
  })
  const isConversationScope = isDesignProposalRun(run)
  const isExplicitDesignScope = isExplicitDesignProposalRun(run)
  const hasDesignDocs = Array.isArray(run.designDocs) && run.designDocs.length > 0
  const requiresPreFixPlan = Boolean(!isExplicitDesignScope)
  const hasAutoFix = !isReadOnlyLocked && plan.executor !== 'none'
  const isReusedCoordinator = coordCtx ? Boolean(coordCtx.reusedExisting) : Boolean(run.coordinator?.reusedExisting)
  const hasSeparateCoordinatorWorkspace = Boolean(
    isReusedCoordinator && (
      (run.coordinatorWorkspaceId && run.coordinatorWorkspaceId !== run.workspaceId) ||
      (run.coordinatorWorkspacePath && !sameLocalWorkspacePath(run.coordinatorWorkspacePath, run.workspacePath))
    )
  )
  const targetWorktreeSelector = toWorktreeSelector(run.workspaceId)
  const workerWorktreeArg = hasSeparateCoordinatorWorkspace ? quoteArg(targetWorktreeSelector) : 'current'
  const effectiveVerifyReviewers = hasAutoFix ? resolveReReviewersForFixPlan({ ...run, fixPlan: plan }) : []
  const keepSubReviewersOpen = run.autoCloseCompletedSessions === false
  const runMetaFile = path.join(run.reportDir, 'orchestration-run.json')
  const stopFile = path.join(run.reportDir, 'stop-requested.json')
  const stateFile = path.join(run.reportDir, COORDINATOR_STATE_FILENAME)
  const proposalBriefFile = path.join(run.reportDir, 'proposal-brief.md')
  const archBriefFile = path.join(run.reportDir, 'architecture-brief.md')
  const objective = `[CR R${round}] ${sanitizeInlineRepoValue(run.project)}`
  const coordRepoMeta = formatFencedRepoMetadata([
    ['Project', run.project],
    ['Branch', run.branch || 'detached'],
    ['Review scope', run.resolvedScopeSummary]
  ])

  const carriedItems = run.launched.filter(x => x.carriedForward === true)
  const rerunItems = run.launched.filter(x => x.carriedForward !== true)
  const hasCarriedForward = carriedItems.length > 0

  const carriedReviewerRows: string[] = []
  const reviewerRows: string[] = []
  const parallelLaunchCmds: string[] = []
  const sequentialDevinLaunchCmds: string[] = []
  const winLaunchCmds: string[] = []
  const waitVars: string[] = []

  const devinItems = rerunItems.filter(x => x.agent === 'devin')
  const distinctDevinModels = new Set(
    devinItems.map(x => launchSettings(slotKeyOf(x), config, catalog).model || x.requested.model || 'default')
  )
  const staggerDevinLaunches = devinItems.length >= 2 && distinctDevinModels.size >= 2
  const codexItems = rerunItems.filter(x => x.agent === 'codex')
  const staggerCodexLaunches = (() => {
    if (codexItems.length < 2) return false
    const tiersByModelEffort = new Map<string, Set<string>>()
    for (const item of codexItems) {
      const eff = launchSettings(slotKeyOf(item), config, catalog)
      const key = `${eff.model || ''}\0${eff.effort || ''}`
      let set = tiersByModelEffort.get(key)
      if (!set) {
        set = new Set<string>()
        tiersByModelEffort.set(key, set)
      }
      set.add(eff.serviceTier || '')
      if (set.size >= 2) return true
    }
    return false
  })()
  const hasMultiSlotSameBase = run.launched.some(
    item => isExtraSlotId(slotKeyOf(item)) || run.launched.filter(x => x.agent === item.agent).length > 1
  )

  for (const item of carriedItems) {
    const slotId = slotKeyOf(item)
    const eff = item.effective?.model ? item.effective : launchSettings(slotId, config, catalog)
    const customLabel = isExtraSlotId(slotId) ? config.extraSlots?.[slotId]?.label : undefined
    const sameBaseCount = run.launched.filter(x => x.agent === item.agent).length
    const canSpecifyModel = launchCapabilities[item.agent].model
    const labelChoice = canSpecifyModel || (item.effectiveVerified && item.effective?.model)
      ? (item.effectiveVerified && item.effective?.model ? item.effective : item.requested)
      : undefined
    const displayLabel =
      item.displayLabel ||
      (sameBaseCount > 1
        ? formatSlotDisplayLabel(slotId, labelChoice, catalog, run.expected, customLabel)
        : slotId)
    const modelNote = eff.model
      ? `${eff.model}${eff.effort ? ' · ' + eff.effort : ''}`
      : 'default'
    const slotHeader = sameBaseCount > 1 || isExtraSlotId(slotId)
      ? `\`${slotId}\` (agent=\`${item.agent}\`, label=\`${displayLabel}\`)`
      : `\`${item.agent}\``
    const leadTag = leadSlot === slotId ? ' · **Lead Reviewer**' : ''
    const fromRunNote = item.carriedForwardFromRunId || run.retryOfRunId
    carriedReviewerRows.push(
      `- ${slotHeader}${leadTag}: model=\`${modelNote}\`, status=\`carried-forward-ready\`${fromRunNote ? ` (from \`${fromRunNote}\`)` : ''}, report=\`${item.reportPath}\` (**DO NOT re-dispatch**)`
    )
  }

  rerunItems.forEach((item, idx) => {
    const slotId = slotKeyOf(item)
    const eff = launchSettings(slotId, config, catalog)
    const specPath = path.join(run.reportDir, `spec-${slotId}.md`)
    const outPath = path.join(run.reportDir, `dispatch-${slotId}.out`)
    const errPath = path.join(run.reportDir, `dispatch-${slotId}.err`)
    const customLabel = isExtraSlotId(slotId) ? config.extraSlots?.[slotId]?.label : undefined
    const sameBaseCount = run.launched.filter(x => x.agent === item.agent).length
    const canSpecifyModel = launchCapabilities[item.agent].model
    const labelChoice = canSpecifyModel || (item.effectiveVerified && item.effective?.model)
      ? (item.effectiveVerified && item.effective?.model ? item.effective : item.requested)
      : undefined
    const displayLabel =
      item.displayLabel ||
      (sameBaseCount > 1
        ? formatSlotDisplayLabel(slotId, labelChoice, catalog, run.expected, customLabel)
        : slotId)
    const modelNote = eff.model
      ? (item.agent === 'devin'
          ? `${eff.model} (injected via ReviewDock agent.launch.before hook)`
          : `${eff.model}${eff.effort ? ' · ' + eff.effort : ''}${item.agent === 'codex' && eff.serviceTier ? ` · service_tier=${eff.serviceTier} (terminal hook)` : ''}`)
      : 'default'
    const slotHeader = sameBaseCount > 1 || isExtraSlotId(slotId)
      ? `\`${slotId}\` (agent=\`${item.agent}\`, label=\`${displayLabel}\`)`
      : `\`${item.agent}\``
    const leadTag = leadSlot === slotId ? ' · **Lead Reviewer**' : ''
    reviewerRows.push(`- ${slotHeader}${leadTag}: model=\`${modelNote}\`, spec=\`${specPath}\`, report=\`${item.reportPath}\``)

    const taskTitle = `[CR R${round}] ${run.project} (${sameBaseCount > 1 ? displayLabel : item.agent})`
    const cliModelArgs = resolveOrchestrationModelEffortArgs(slotId, eff.model, eff.effort)
    if (isWin) {
      const psArgs: string[] = [
        `'orchestration'`, `'worker-start'`,
        `'--environment'`, `'local'`,
        `'--worktree'`, hasSeparateCoordinatorWorkspace ? powershellSingleQuote(targetWorktreeSelector) : `'current'`,
        `'--agent'`, powershellSingleQuote(item.agent)
      ]
      if (cliModelArgs.model) {
        psArgs.push(`'--model'`, powershellSingleQuote(cliModelArgs.model))
        if (cliModelArgs.effort) psArgs.push(`'--effort'`, powershellSingleQuote(cliModelArgs.effort))
      }
      psArgs.push(
        `'--spec-file'`, powershellSingleQuote(specPath),
        `'--task-title'`, powershellSingleQuote(taskTitle)
      )
      if (keepSubReviewersOpen) {
        psArgs.push(`'--keep-open'`)
      }
      psArgs.push(`'--json'`)
      winLaunchCmds.push(
        `if (-not (Test-Path -LiteralPath ${powershellSingleQuote(stopFile)})) { [void](Invoke-OrcaCapture (@(${psArgs.join(', ')}) + $runArgs) ${powershellSingleQuote(outPath)} ${powershellSingleQuote(errPath)}) }`
      )
    } else {
      const parts = [
        `"$ORCA"`, 'orchestration', 'worker-start',
        '--environment', 'local',
        '--worktree', workerWorktreeArg,
        '--agent', item.agent
      ]
      if (cliModelArgs.model) {
        parts.push('--model', shellSingleQuote(cliModelArgs.model))
        if (cliModelArgs.effort) parts.push('--effort', shellSingleQuote(cliModelArgs.effort))
      }
      parts.push(
        '--spec-file', shellSingleQuote(specPath),
        '--task-title', shellSingleQuote(taskTitle)
      )
      // L9: Preserve sub-reviewer conversations when autoCloseCompletedSessions is explicitly false.
      if (keepSubReviewersOpen) {
        parts.push('--keep-open')
      }
      parts.push(
        '--json',
        '${RUN_ID:+--run} ${RUN_ID:+"$RUN_ID"}'
      )
      if ((staggerDevinLaunches && item.agent === 'devin') || (staggerCodexLaunches && item.agent === 'codex')) {
        sequentialDevinLaunchCmds.push(
          `[ ! -e ${shellSingleQuote(stopFile)} ] && ${parts.join(' ')} >${shellSingleQuote(outPath)} 2>${shellSingleQuote(errPath)}`
        )
      } else {
        const pVar = `p${idx + 1}`
        waitVars.push(`"$${pVar}"`)
        parallelLaunchCmds.push(`[ ! -e ${shellSingleQuote(stopFile)} ] && ${parts.join(' ')} >${shellSingleQuote(outPath)} 2>${shellSingleQuote(errPath)} & ${pVar}=$!`)
      }
    }
  })

  const launchScriptLines = [
    ...parallelLaunchCmds,
    ...sequentialDevinLaunchCmds,
    ...(waitVars.length > 0 ? [`wait ${waitVars.join(' ')}`] : [])
  ]

  const isFullRepo = run.reviewScope === 'full-repo'
  const isRegressionRound = Boolean(run.fixedBy || run.previousRunId)
  const fullRepoCoordSections: string[] = isFullRepo
    ? isArchitecture
      ? [
          '## Full-Repository Architecture Scope',
          [
            '- **Entire repository architecture**: reviewers audit the technical proposal grounded against the entire repository architecture, module boundaries, design docs/RFCs, and source — do NOT limit the review to any Git diff, branch range, or latest commit.',
            `- **Automatic exclusions**: skip ${FULL_REPO_SKIP_PATTERNS}.`,
            run.focus
              ? '- **Layered focus notes**: prioritize the Additional review focus notes above on top of the full-repository architectural baseline without losing repository-wide context.'
              : '- **Layered focus notes**: if Additional review focus notes are given, layer those directories, modules, or concerns on top of the full-repository architectural baseline.'
          ].join('\n')
        ]
      : (!isRegressionRound && round < 2
          ? [
              '## Full-Repository Review Scope',
              [
                '- **Entire repository source**: reviewers audit the entire repository source code, configuration, and tests — do NOT limit the review to any Git diff, branch range, or latest commit.',
                `- **Automatic exclusions**: skip ${FULL_REPO_SKIP_PATTERNS}.`,
                run.focus
                  ? '- **Layered focus notes**: prioritize the Additional review focus notes above on top of the full-repository baseline without losing repository-wide context.'
                  : '- **Layered focus notes**: if Additional review focus notes are given, layer those directories, modules, or concerns on top of the full-repository baseline.'
              ].join('\n')
            ]
          : isRegressionRound
            ? [
                '## Round 2+ Full-Repository Convergence Lock',
                '- Do **NOT** re-scan the entire repository from Round 2 onward: verify only that prior confirmed High/Medium findings are fixed and that the fix patch introduced no new objective High/Medium regressions.'
              ]
            : [
                '## Full-Repository Review Scope',
                [
                  '- **Entire repository source**: reviewers audit the entire repository source code, configuration, and tests — do NOT limit the review to any Git diff, branch range, or latest commit.',
                  `- **Automatic exclusions**: skip ${FULL_REPO_SKIP_PATTERNS}.`
                ].join('\n')
              ])
    : []

  const stateSchemaExample = JSON.stringify({
    schemaVersion: 1,
    runId: run.runId,
    round,
    maxRounds: effectiveMaxRounds,
    projectDir: run.workspacePath,
    ...(run.previousRunId ? { previousRunId: run.previousRunId } : {}),
    ...(isArchitecture ? { reviewMode: 'architecture' } : {}),
    phase: 'collecting',
    expectedReviewers: run.expected,
    ...(hasMultiSlotSameBase ? { expectedSlots: run.expected } : {}),
    ...(leadSlot ? { leadReviewer: leadSlot } : {}),
    dispatches: rerunItems.map(item => {
      const slotId = slotKeyOf(item)
      return {
        agent: item.agent,
        ...(hasMultiSlotSameBase ? { slotId } : {}),
        dispatchId: '<dispatchId>',
        handle: '<session-or-terminal-handle>',
        workerMode: 'structured',
        orchestrationRunId: '<RUN_ID>',
        status: 'dispatched'
      }
    }),
    updatedAt: Date.now()
  })

  // M4: Hard read-only constraints when fixPlan.executor === 'none'; strictly conditionalize fix/next-round directives.
  const stopCheckDirective = hasAutoFix
    ? `Before starting reviewers, running peer cross-review, applying fixes, or opening a follow-up round, check ${stopFile}. If it exists, stop this review immediately. Apply this check again after every wake-up.`
    : isIntraArchCross
      ? `Before starting reviewers, running intra-round peer cross-review, or running Lead curation, check ${stopFile}. If it exists, stop this review immediately. Apply this check again after every wake-up.`
      : `Before starting reviewers, check ${stopFile}. If it exists, stop this review immediately. Apply this check again after every wake-up.`

  const readOnlyGuardSections: string[] = !hasAutoFix
    ? [
        '## Hard Read-Only Mode (Zero Code Edits)',
        [
          isBotHomeOnly
            ? `- **STRICTLY READ-ONLY (BOT HOME PROTECTED)**: NEVER modify, create, or delete \`SOUL.md\`, \`MEMORY.md\`, \`bot.json\`, or ANY file in the Bot Home directory (\`${run.workspacePath}\`). Do **NOT** apply any patches, do **NOT** run \`git commit\`, \`git push\`, \`git checkout\`, or \`git reset\`, and do **NOT** open follow-up review rounds automatically.`
            : '- **STRICTLY READ-ONLY**: Do **NOT** modify, create, or delete any project files in the workspace, do **NOT** apply any patches, do **NOT** enter `phase: "fixing"`, do **NOT** run `git commit`, `git push`, `git checkout`, or `git reset`, and do **NOT** open follow-up review rounds automatically.',
          ...(isBotHomeOnly
            ? ['- **Reason**: Bot chat review mode (`bot-home-readonly`) is strictly read-only and single-round (`1 / 1`) to protect Bot Home files — zero edits, zero patches, zero Git writes, and zero Round 2 auto-triggers.']
            : isIntraArchCross
              ? [`- **Reason**: Auto-fix is OFF (\`autoFix = false\`). Run ONE complete read-only ${isArchitecture ? 'Architecture' : isConversationScope ? 'Design / Plan' : 'review'} round (**${round}.1 independent review → ${round}.2 intra-round peer cross-review → final synthesis**), then **PAUSE & STOP** so the owner can inspect results, optionally add notes or make manual edits, and click "Continue to Round ${round + 1}" if desired.`]
              : plan.reason === 'no-origin-session'
                ? ['- **Reason**: Auto-fix is downgraded to read-only because no reusable original user conversation was detected and fix-with-reviewer is disabled.']
                : plan.reason === 'non-git'
                  ? ['- **Reason**: Auto-fix is downgraded to read-only because this workspace is not a Git repository (patch rollback protection unavailable).']
                  : [`- **Reason**: Auto-fix is OFF (\`autoFix = false\`). Complete Round ${round} read-only${leadSlot ? ` (including mandatory Step 2.5 Lead curation & final synthesis by \`${leadSlot}\`, even when 0 blocking or only Low findings are reported)` : ''}, then **PAUSE & STOP** so the owner can inspect results and optionally continue to Round ${round + 1} with notes.`]),
          isArchitecture
            ? '- After this round settles, write one actionable **Architecture Recommendation & Open Decisions** summary in `architecture-brief.md` and pause cleanly.'
            : isConversationScope && leadSlot
              ? `- **Mandatory Lead Synthesis In Read-Only Mode**: Lead Reviewer \`${leadSlot}\` MUST still run Step 2.5 (even when read-only or when 0 blocking / only Low findings remain) to produce ONE authoritative consolidated design review synthesis in \`${LEAD_CONFIRMATION_FILENAME}\`, then pause cleanly.`
              : leadSlot
                ? `- **Mandatory Lead Confirmation In Read-Only Mode**: Lead Reviewer \`${leadSlot}\` MUST still run Step 2.5 (even when read-only or when 0 blocking / only Low findings remain) to curate all peer reports into \`${LEAD_CONFIRMATION_FILENAME}\`, then pause cleanly.`
                : '- Collect all reviewer reports and present the consolidated findings directly to the user, then pause cleanly.'
        ].join('\n')
      ]
    : []

  const proposalBriefAlreadyCarried = Boolean(
    hasCarriedForward &&
    fs.lstatSync(proposalBriefFile, { throwIfNoEntry: false })?.isFile() &&
    (fs.lstatSync(proposalBriefFile, { throwIfNoEntry: false })?.size ?? 0) > 0
  )
  const proposalDistillationSections: string[] = isReusedCoordinator && (isArchitecture || isConversationScope || isBotHomeOnly)
    ? proposalBriefAlreadyCarried
      ? [
          '## Step 0 — Reuse Carried-Forward `proposal-brief.md`',
          `- \`${proposalBriefFile}\` was already carried forward from the previous attempt in this round so rerun reviewer(s) audit the exact same distilled proposal brief. Keep it as-is without overwriting it.`
        ]
      : (isArchitecture || isConversationScope)
      ? hasDesignDocs
        ? [
            '## Step 0 — Distill Conversation Delta & Decisions Into `proposal-brief.md` (BEFORE Dispatching Reviewers)',
            [
              'Attached design document(s) have already been snapshotted by ReviewDock for all reviewers to read directly:',
              ...formatAttachedDesignDocsLines(run),
              '',
              `Before running Step 1 to dispatch sub-reviewers, write ONLY **Conversation Delta & Decisions** into \`${proposalBriefFile}\`:`,
              '- **DO NOT rewrite, summarize, or copy the full design document text** into `proposal-brief.md` — reviewers read the attached design document(s) directly.',
              '- Capture ONLY oral overrides, extra constraints, scope boundaries, non-goals, or open trade-offs discussed in this conversation, and state explicitly that latest conversation decisions take precedence if they conflict with earlier text in the design document(s).',
              hasSeparateCoordinatorWorkspace || isBotHomeOnly
                ? `- Write atomically strictly inside the report directory (temp file + rename to \`${proposalBriefFile}\`); **NEVER** create or modify any file inside the Bot Home directory (\`${run.coordinatorWorkspacePath || run.workspacePath}\`, including \`SOUL.md\`, \`MEMORY.md\`, \`bot.json\`) or the project workspace (\`${run.workspacePath}\`).`
                : `- Write atomically inside the report directory (temp file + rename to \`${proposalBriefFile}\`); **NEVER** create or modify any file inside the project workspace (\`${run.workspacePath}\`).`,
              '- **Data minimization & privacy**: include ONLY technical decisions relevant to this design review; strictly exclude secrets, API keys, tokens, credentials, unrelated personal information, or PII.',
              '- If this conversation contains no extra overrides beyond the attached design document(s), write a brief 2-line note stating there are no additional chat overrides and reviewers should audit the attached design document(s) directly.'
            ].join('\n')
          ]
        : [
            '## Step 0 — Distill Conversation Proposal Into `proposal-brief.md` (BEFORE Dispatching Reviewers)',
            [
              `Before running Step 1 to dispatch sub-reviewers, distill any technical proposal, architecture/design plan, goals, non-goals, constraints, open trade-offs, and referenced RFC/design doc paths from this conversation into \`${proposalBriefFile}\`:`,
              hasSeparateCoordinatorWorkspace || isBotHomeOnly
                ? `- Write atomically strictly inside the report directory (temp file + rename to \`${proposalBriefFile}\`); **NEVER** create or modify any file inside the Bot Home directory (\`${run.coordinatorWorkspacePath || run.workspacePath}\`, including \`SOUL.md\`, \`MEMORY.md\`, \`bot.json\`) or the project workspace (\`${run.workspacePath}\`).`
                : `- Write atomically inside the report directory (temp file + rename to \`${proposalBriefFile}\`); **NEVER** create or modify any file inside the project workspace (\`${run.workspacePath}\`).`,
              '- **Data minimization & privacy**: distill ONLY technical facts relevant to this review using workspace-relative paths; strictly exclude secrets, API keys, tokens, credentials, unrelated personal information, or PII (this brief is shared with sub-reviewers).',
              '- Every sub-reviewer spec instructs workers to read `proposal-brief.md` alongside Additional Focus Notes, changed/referenced design docs, and repository code.',
              '- If no separate proposal was discussed in this conversation, write a short 2–3 line note in `proposal-brief.md` stating that no separate chat proposal was provided and pointing reviewers to Additional Focus Notes and the workspace.'
            ].join('\n')
          ]
      : [
          '## Step 0 — Distill Bot Conversation Review Brief Into `proposal-brief.md` (BEFORE Dispatching Reviewers)',
          [
            `Before running Step 1 to dispatch sub-reviewers, distill the code snippets, technical topics, implementation questions, constraints, and explicitly referenced file paths from this Bot conversation into \`${proposalBriefFile}\`:`,
            `- Write atomically strictly inside the report directory (temp file + rename to \`${proposalBriefFile}\`); **NEVER** create or modify any file inside the Bot Home directory (\`${run.coordinatorWorkspacePath || run.workspacePath}\`, including \`SOUL.md\`, \`MEMORY.md\`, \`bot.json\`).`,
            '- **Data minimization & privacy**: distill ONLY technical code and review facts relevant to this request; strictly exclude secrets, API keys, tokens, credentials, unrelated personal memory, or PII (this brief is shared with sub-reviewers).',
            '- Every sub-reviewer spec instructs workers to read `proposal-brief.md` alongside Additional Focus Notes and any explicitly referenced workspace notes/files.',
            '- If no specific code or technical topic was discussed in this conversation, write a short 2–3 line note in `proposal-brief.md` stating that no separate chat context was provided and pointing reviewers to Additional Focus Notes.'
          ].join('\n')
        ]
    : []

  const stateCheckpointBullets: string[] = [
    `Maintain an explicit structured state file at \`${stateFile}\` (write to a temp file in the same directory and rename atomically) at each key lifecycle transition so ReviewDock consumes deterministic state without guessing from logs:`,
    `- **After Step 1 dispatch**: write \`phase: "collecting"\`, \`expectedReviewers\`, and \`dispatches\` (with each worker's \`dispatchId\`, \`handle\`, \`workerMode\`, \`orchestrationRunId\`, \`status\`).`
  ]
  if (isIntraArchCross) {
    stateCheckpointBullets.push(
      `- **During Sub-phase ${round}.2 Intra-Round Peer Cross-Review**: update \`phase: "cross-reviewing"\`${isArchitecture ? ', `reviewMode: "architecture"`' : ''}, and \`crossReviewDispatches\` BEFORE settlement or fixes (peer cross-review runs automatically inside Round ${round} whenever ≥2 reviewers run without a Lead Reviewer, writing \`<slotId>-cross-review.md\`).`
    )
  }
  if (leadSlot) {
    stateCheckpointBullets.push(
      `- **During ${isIntraArchCross ? `Sub-phase ${round}.3 ` : ''}Lead Reviewer Curation & Confirmation**: update \`phase: "lead-confirming"\`, \`leadReviewer: "${leadSlot}"\`, \`leadConfirmationPath: "${LEAD_CONFIRMATION_FILENAME}"\`, and \`leadDispatch\` (if relaunched or reused) BEFORE entering fixes or final settlement.`
    )
  }
  if (hasAutoFix) {
    if (plan.executor === 'origin' && requiresPreFixPlan) {
      stateCheckpointBullets.push(
        `- **During Step 2.8 Pre-Fix Plan Negotiation & Confirmation (Non-Reviewer Fixer)**: before editing ANY code/docs when blocking High/Medium findings remain, update \`phase: "plan-confirming"\`, \`fixPlanPath: "${FIX_PLAN_FILENAME}"\`, \`fixPlanAttempt: 1\` (or \`2\` on revision), and \`fixPlanDispatches\` BEFORE entering \`phase: "fixing"\`.`
      )
    }
    stateCheckpointBullets.push(
      `- **After Step 3 triage / modification decision**: update \`phase\` (\`"fixing" | "skipped" | "halted" | "completed"\`), \`decision\` (\`"fixed" | "skipped" | "halted" | "blocked"\`), \`reason\`, and \`fixSummaryPath\`.`
    )
    if (effectiveVerifyReviewers.length > 0 && round < effectiveMaxRounds) {
      stateCheckpointBullets.push(
        `- **When opening Round ${Math.min(effectiveMaxRounds, round + 1)}+**: update the current round's \`coordinator-state.json\` with \`phase: "verifying"\` and \`nextRoundDir: "<next-round-dir-name>"\`, AND write a fresh \`coordinator-state.json\` inside the new round directory with \`previousRunId: "${run.runId}"\`, \`round: ${Math.min(effectiveMaxRounds, round + 1)}\`, \`maxRounds: ${effectiveMaxRounds}\`, ${isArchitecture ? '`reviewMode: "architecture"`, ' : ''}\`projectDir: "${run.workspacePath}"\`, \`expectedReviewers\`, \`phase: "collecting"\`, and its \`dispatches\`.`
      )
    }
  } else {
    stateCheckpointBullets.push(
      '- **After this read-only round settles**: update `phase: "completed"` once all expected reports (and intra-round cross-review / Lead confirmation if enabled) have landed, then pause cleanly.'
    )
  }
  stateCheckpointBullets.push('```json', stateSchemaExample, '```')

  const crossWorkspaceNoteSections: string[] = hasSeparateCoordinatorWorkspace
    ? [
        '## Cross-Workspace Coordinator Context (Bot Chat → Target Project)',
        [
          `- You are orchestrating this review from the user's Bot chat (\`${run.coordinatorWorkspacePath || run.coordinatorWorkspaceId}\`) while auditing the target project workspace \`${run.workspacePath}\`.`,
          `- Dispatch EVERY sub-reviewer (and any follow-up verification or reviewer-fixer worker) explicitly into the target project workspace via \`--worktree ${targetWorktreeSelector}\` (do not target the Bot workspace).`,
          `- **Bot Home Protection**: NEVER write, edit, or delete files inside the Bot Home directory (\`${run.coordinatorWorkspacePath || run.coordinatorWorkspaceId}\`, including \`SOUL.md\`, \`MEMORY.md\`, or \`bot.json\`). Write \`proposal-brief.md\`, \`architecture-brief.md\`, \`coordinator-state.json\`, and all review artifacts strictly inside \`${run.reportDir}\`.`
        ].join('\n')
      ]
    : []

  const archDisciplineSections: string[] = isArchitecture
    ? [
        '## Unified Single-Round Architecture Protocol (1 Round = Independent + Peer Cross-Review + Lead)',
        [
          'Every reviewer independently performs the **same complete, balanced architecture & technical design review** (there is **NO** per-slot lens division):',
          `- **Sub-phase ${round}.1 — Parallel Independent Review (Strict O8 Isolation)**: All reviewers audit the proposal and/or codebase in parallel under the unified full rubric without reading each other’s \`*-review.md\` or \`spec-*.md\` files.`,
          ...(isIntraArchCross
            ? [
                `- **Sub-phase ${round}.2 — Parallel Intra-Round Peer Cross-Review (Inside Round ${round} — Does NOT Consume Round ${round + 1})**: Each reviewer reads **all peers’ ${round}.1 \`*-review.md\` reports** (while keeping strict O8 isolation — NEVER reading peers’ in-progress \`*-cross-review.md\` or \`spec-cross-*.md\` files) and writes \`<slotId>-cross-review.md\` with agreements, disagreements/rebuttals, newly surfaced gaps, and a \`reviewdock-cross-review\` JSON block.`,
                leadSlot
                  ? `- **Sub-phase ${round}.3 — Lead Reviewer Curation & Decision (\`${leadSlot}\`)**: Reads all ${round}.1 reports + all ${round}.2 cross-review reports + merged \`findings-ledger.json\`, executes all 5 Lead curation duties, adjudicates disagreements, and writes \`${LEAD_CONFIRMATION_FILENAME}\`.`
                  : `- **Sub-phase ${round}.3 — Coordinator Synthesis**: Synthesizes all ${round}.1 independent reviews + ${round}.2 peer cross-reviews + \`findings-ledger.json\` into prioritized round decisions.`
              ]
            : [
                '- **Single Reviewer**: Skips Sub-phases `r.2` (peer cross-review) and `r.3` (Lead curation) cleanly.'
              ]),
          hasAutoFix
            ? `- **Post-Round Action (\`autoFix = true\` — Target-Aware Modification)**: Apply approved changes (code repo: modify workspace files + capture undoable \`fix-*.patch\`; conversation proposal only: update \`proposal-brief.md\` + \`revised-proposal.md\`), then automatically start Round ${round + 1} (full \`independent + cross-review + Lead\`) up to \`maxRounds = ${effectiveMaxRounds}\` until converged or halted.`
            : '- **Post-Round Action (`autoFix = false` — Read-Only Pause)**: Write `architecture-brief.md` summarizing prioritized optimizations, resolved/open disagreements, and simpler alternatives, then **PAUSE & STOP** without editing workspace files so the owner can inspect and optionally continue to the next round with supplementary notes.'
        ].join('\n')
      ]
    : []

  const sections: string[] = [
    isArchitecture
      ? `# ReviewDock Architecture & Technical Design Coordinator Brief — Round ${round} / ${effectiveMaxRounds}`
      : `# ReviewDock Orchestration Coordinator Brief — Round ${round} / ${effectiveMaxRounds}`,
    isArchitecture
      ? isBotHomeOnly
        ? 'Review mode: architecture (bot-home-readonly: strictly read-only, single-round)'
        : hasAutoFix
          ? `Review mode: architecture (1 round = independent + peer cross-review + Lead; target-aware auto-fix enabled, max ${effectiveMaxRounds} rounds)`
          : isIntraArchCross
            ? 'Review mode: architecture (1 round = independent + peer cross-review + Lead; read-only pause)'
            : 'Review mode: architecture (read-only pause)'
      : isBotHomeOnly
        ? 'Review mode: code (bot-home-readonly: strictly read-only, single-round)'
        : 'Review mode: code',
    ...(coordRepoMeta ? [coordRepoMeta] : []),
    `Workspace: ${run.workspacePath}`,
    ...(hasSeparateCoordinatorWorkspace ? [`Coordinator workspace: ${run.coordinatorWorkspacePath || run.coordinatorWorkspaceId}`] : []),
    `Report directory: ${run.reportDir}`,
    `Report language: ${reportLang}`,
    ...(run.focus ? [`Additional review focus: ${run.focus}`] : []),
    stopCheckDirective,
    ...crossWorkspaceNoteSections,
    ...readOnlyGuardSections,
    ...fullRepoCoordSections,
    '## Frozen Reviewer Lineup (Do NOT Substitute Silently)',
    hasCarriedForward
      ? [
          `This is a **partial retry** of Round ${round}${run.retryOfRunId ? ` (retrying \`${run.retryOfRunId}\`)` : ''}. Valid reports from completed reviewer(s) have already been copied into \`${run.reportDir}\`.`,
          '',
          '### Carried-Forward Valid Reports (Already Ready On Disk — DO NOT Re-Dispatch)',
          ...carriedReviewerRows,
          '',
          '### Missing / To-Rerun Reviewers (Dispatch & Wait ONLY For These)',
          ...reviewerRows
        ].join('\n')
      : reviewerRows.join('\n'),
    ...archDisciplineSections,
    '## Structured State Checkpoints (`coordinator-state.json`)',
    stateCheckpointBullets.join('\n'),
    ...proposalDistillationSections,
    hasCarriedForward
      ? '## Step 1 — Dispatch ONLY Missing / To-Rerun Reviewers Via Orca Orchestration'
      : '## Step 1 — Dispatch All Reviewers In Parallel Via Orca Orchestration',
    [
      hasCarriedForward
        ? 'Run the command below to create an Orca Orchestration Run and dispatch **ONLY the missing / to-rerun reviewer(s)** listed above. **NEVER re-dispatch carried-forward reviewer(s)** whose valid reports are already ready on disk:'
        : 'Run the single parallel command below to create an Orca Orchestration Run and dispatch every frozen reviewer natively through Orca:',
      keepSubReviewersOpen
        ? '- Orca runs each reviewer using the user’s Orca Chat/CLI preference with `--keep-open` so finished sub-reviewer conversations remain open for inspection.'
        : '- Orca automatically runs each reviewer using the user’s Orca Chat/CLI preference (background structured chat or managed terminal) and automatically releases finished workers when done (zero leftover tabs).',
      '- Saving each receipt to `dispatch-<slotId>.out` AND updating `coordinator-state.json` lets the ReviewDock sidebar display live progress, deduplicated findings, clickable `file:line` jumps, and one-click `Stop` / `Undo`.',
      ...(staggerDevinLaunches
        ? ['- **Staggered Devin launch guard**: multiple Devin slots with distinct models are present; launch each Devin slot sequentially (wait for the previous Devin `worker-start` receipt before starting the next Devin slot) so `DEVIN_MODEL` hook injection never races across Devin instances, while all other agents dispatch in parallel.']
        : []),
      '- After starting all workers, **end your turn immediately** and wait for Orca to wake you with each `worker_done` report (never poll or sleep).',
      ...(isWin
        ? [
            '- On Windows, run the PowerShell block below (it writes UTF-8 without BOM receipts and avoids POSIX-only shell syntax; if you are in Git Bash or cmd, run the same `orca orchestration` subcommands directly).',
            '```powershell',
            `$orca = if ($env:ORCA_CLI_COMMAND) { $env:ORCA_CLI_COMMAND } else { 'orca' }`,
            '$utf8 = [System.Text.UTF8Encoding]::new($false)',
            'function Invoke-OrcaCapture([string[]]$CmdArgs, [string]$OutFile, [string]$ErrFile) {',
            '  $errLines = @(); $outLines = @()',
            '  & $orca @CmdArgs 2>&1 | ForEach-Object { if ($_ -is [System.Management.Automation.ErrorRecord]) { $errLines += $_.ToString() } else { $outLines += $_.ToString() } }',
            '  $outText = ($outLines -join "`n")',
            '  [System.IO.File]::WriteAllText($OutFile, $outText, $utf8)',
            '  if ($ErrFile) { [System.IO.File]::WriteAllText($ErrFile, ($errLines -join "`n"), $utf8) }',
            '  return $outText',
            '}',
            `if (Test-Path -LiteralPath ${powershellSingleQuote(stopFile)}) { return }`,
            `$runJson = Invoke-OrcaCapture @('orchestration', 'run-create', '--environment', 'local', '--objective', ${powershellSingleQuote(objective)}, '--json') ${powershellSingleQuote(runMetaFile)} ''`,
            '$runMeta = try { $runJson | ConvertFrom-Json } catch { $null }',
            '$runId = if ($runMeta -and $runMeta.result -and $runMeta.result.runId) { $runMeta.result.runId } elseif ($runMeta -and $runMeta.result -and $runMeta.result.id) { $runMeta.result.id } elseif ($runMeta -and $runMeta.runId) { $runMeta.runId } elseif ($runMeta -and $runMeta.id) { $runMeta.id } else { "" }',
            '$runArgs = if ($runId) { @(\'--run\', "$runId") } else { @() }',
            ...winLaunchCmds,
            '```'
          ]
        : [
            '```sh',
            'ORCA="${ORCA_CLI_COMMAND:-orca}"',
            `[ ! -e ${shellSingleQuote(stopFile)} ] || exit 0`,
            `"$ORCA" orchestration run-create --environment local --objective ${shellSingleQuote(objective)} --json >${shellSingleQuote(runMetaFile)}`,
            `RUN_ID="$(sed -En 's/.*"runId"[[:space:]]*:[[:space:]]*"([^"]*)".*/\\1/p' ${shellSingleQuote(runMetaFile)} | head -n1)"`,
            `[ -z "$RUN_ID" ] && RUN_ID="$(sed -En 's/.*"id"[[:space:]]*:[[:space:]]*"(run_[^"]*)".*/\\1/p' ${shellSingleQuote(runMetaFile)} | head -n1)"`,
            ...launchScriptLines,
            '```'
          ])
    ].join('\n')
  ]
  const prepareTriagePath = path.join(run.reportDir, PREPARE_TRIAGE_SCRIPT_FILENAME)
  const ledgerPath = path.join(run.reportDir, FINDINGS_LEDGER_FILENAME)
  const prepareTriageCmd = isWin
    ? `node ${powershellSingleQuote(prepareTriagePath)}`
    : `node ${shellSingleQuote(prepareTriagePath)}`

  sections.push(
    '## Step 2 — Collect All Reports, Generate Deterministic Ledger & Verify Completeness',
    [
      hasCarriedForward
        ? `1. Wait until every dispatched rerun reviewer (${rerunItems.map(x => `\`${slotKeyOf(x)}\``).join(', ')}) has sent \`worker_done\` (or escalated) and verify that **ALL** expected \`<slotId>-review.md\` report files (both carried-forward and newly generated: ${run.expected.map(s => `\`${s}\``).join(', ')}) exist on disk and are non-empty.`
        : '1. Wait until every reviewer has sent `worker_done` (or escalated) and verify that every expected `<agent>-review.md` report file exists and is non-empty.',
      '2. Never fabricate a missing report or silently replace an unavailable reviewer with another agent; if any reviewer fails, report its exact error and keep the run incomplete.',
      hasCarriedForward
        ? `3. **Synchronous Pre-Triage Ledger (\`${FINDINGS_LEDGER_FILENAME}\`)**: Once all expected reports (carried-forward + newly generated) are on disk — BEFORE writing \`fix-summary\` or opening Round 2 — synchronously run \`${prepareTriageCmd}\`. This zero-dependency script deterministically merges all carried-forward and newly generated reports into \`${ledgerPath}\` and prints every stable \`issueId\` (\`RD-001\`, \`RD-002\`, …) to stdout immediately with zero polling wait, while preserving any user triage decisions (\`actor === "user"\`, e.g. \`to_fix\`, \`rejected\`, \`accepted_risk\`) carried over or saved from the ReviewDock panel. Honor all persisted user decisions during triage and fixes.`
        : `3. **Synchronous Pre-Triage Ledger (\`${FINDINGS_LEDGER_FILENAME}\`)**: Once all expected reports are on disk — BEFORE writing \`fix-summary\` or opening Round 2 — synchronously run \`${prepareTriageCmd}\`. This zero-dependency script deterministically writes \`${ledgerPath}\` and prints every stable \`issueId\` (\`RD-001\`, \`RD-002\`, …) to stdout immediately with zero polling wait, while preserving any user triage decisions (\`actor === "user"\`, e.g. \`to_fix\`, \`rejected\`, \`accepted_risk\`) already saved from the ReviewDock panel. Honor all persisted user decisions during triage and fixes.`,
      '4. Authoritative plugin gate: ReviewDock computes the canonical round gate verdict (unresolved High/Medium findings block every round; ' + (
        roundGate(run, effectiveMaxRounds, 0, 1, true) === 'passWithNotes'
          ? 'when zero unresolved Medium/High findings remain, remaining Low/Info items pass without blocking on any round).'
          : isArchitecture
            ? 'when only Low items remain, remaining items require explicit user decision or sign-off before implementation).'
            : 'when only Low items remain, explicit user confirmation is required on every round).'
      ) + ' Submit your triage disposition and rationale rather than self-declaring a final gate verdict.',
      keepSubReviewersOpen
        ? '5. Sub-reviewer retention: `autoCloseCompletedSessions` is disabled, so every sub-reviewer is launched with `--keep-open`; do NOT call `worker-release` on finished sub-reviewers.'
        : (hasAutoFix && plan.executor === 'origin' && requiresPreFixPlan)
          ? (leadSlot
              ? (isWin
                  ? `5. Reviewer session reuse & cleanup (Lead + Pre-Fix Plan Confirmation): do **NOT** call \`worker-release\` on Lead Reviewer \`${leadSlot}\` after initial review or after Lead Confirmation — keep \`${leadSlot}\` alive to confirm your Step 2.8 fix plan via \`& $orca orchestration send --to dispatch:<leadDispatchId>\` whenever High/Medium blockers remain. Release non-Lead sub-reviewers once their reports land, and release \`${leadSlot}\` AFTER Step 2.8 fix-plan confirmation settles (or immediately if zero blocking findings remain or \`stop-requested.json\` appears).`
                  : `5. Reviewer session reuse & cleanup (Lead + Pre-Fix Plan Confirmation): do **NOT** call \`worker-release\` on Lead Reviewer \`${leadSlot}\` after initial review or after Lead Confirmation — keep \`${leadSlot}\` alive to confirm your Step 2.8 fix plan via \`"$ORCA" orchestration send --to dispatch:<leadDispatchId>\` whenever High/Medium blockers remain. Release non-Lead sub-reviewers once their reports land, and release \`${leadSlot}\` AFTER Step 2.8 fix-plan confirmation settles (or immediately if zero blocking findings remain or \`stop-requested.json\` appears).`)
              : isIntraArchCross
                ? (isWin
                    ? `5. Reviewer session reuse & cleanup (Peer Cross-Review + Pre-Fix Plan Confirmation): do **NOT** call \`worker-release\` after Sub-phase ${round}.1 (keep live worker sessions available for Sub-phase ${round}.2 intra-round peer cross-review) and keep blocking-finding proposer reviewer(s) alive through Step 2.8 pre-fix plan confirmation via \`& $orca orchestration send --to dispatch:<dispatchId>\`. Release non-blocking reviewers after cross-review, and release plan-confirmer reviewer(s) AFTER Step 2.8 settles (or immediately if zero blocking findings remain or \`stop-requested.json\` appears).`
                    : `5. Reviewer session reuse & cleanup (Peer Cross-Review + Pre-Fix Plan Confirmation): do **NOT** call \`worker-release\` after Sub-phase ${round}.1 (keep live worker sessions available for Sub-phase ${round}.2 intra-round peer cross-review) and keep blocking-finding proposer reviewer(s) alive through Step 2.8 pre-fix plan confirmation via \`"$ORCA" orchestration send --to dispatch:<dispatchId>\`. Release non-blocking reviewers after cross-review, and release plan-confirmer reviewer(s) AFTER Step 2.8 settles (or immediately if zero blocking findings remain or \`stop-requested.json\` appears).`)
                : (isWin
                    ? '5. Reviewer session reuse & cleanup (Pre-Fix Plan Confirmation): never pass `--keep-open`; keep any reviewer that raised High/Medium blocking findings alive until Step 2.8 pre-fix plan confirmation settles (reuse via `& $orca orchestration send --to dispatch:<dispatchId>`), then release it promptly via `& $orca orchestration worker-release --environment local --dispatch <dispatchId> --json` (or immediately if zero blocking findings remain or `stop-requested.json` appears).'
                    : '5. Reviewer session reuse & cleanup (Pre-Fix Plan Confirmation): never pass `--keep-open`; keep any reviewer that raised High/Medium blocking findings alive until Step 2.8 pre-fix plan confirmation settles (reuse via `"$ORCA" orchestration send --to dispatch:<dispatchId>`), then release it promptly via `"$ORCA" orchestration worker-release --environment local --dispatch <dispatchId> --json` (or immediately if zero blocking findings remain or `stop-requested.json` appears).'))
        : isIntraArchCross
          ? (isWin
              ? `5. Sub-reviewer session reuse & cleanup: do **NOT** call \`worker-release\` after Sub-phase ${round}.1 (keep live worker sessions available for Sub-phase ${round}.2 intra-round peer cross-review via \`& $orca orchestration send --to dispatch:<dispatchId>\`). Release settled sub-reviewers AFTER this round's cross-review completes via \`& $orca orchestration worker-release --environment local --dispatch <dispatchId> --json\` (or immediately if \`stop-requested.json\` appears), keeping this coordinator conversation open.`
              : `5. Sub-reviewer session reuse & cleanup: do **NOT** call \`worker-release\` after Sub-phase ${round}.1 (keep live worker sessions available for Sub-phase ${round}.2 intra-round peer cross-review via \`"$ORCA" orchestration send --to dispatch:<dispatchId>\`). Release settled sub-reviewers AFTER this round's cross-review completes via \`"$ORCA" orchestration worker-release --environment local --dispatch <dispatchId> --json\` (or immediately if \`stop-requested.json\` appears), keeping this coordinator conversation open.`)
          : leadSlot
            ? (isWin
                ? `5. Lead Reviewer session reuse & cleanup: do **NOT** call \`worker-release\` on Lead Reviewer \`${leadSlot}\` after initial review (keep its live session available for Lead Confirmation via \`& $orca orchestration send --to dispatch:<leadDispatchId>\`). Release other settled sub-reviewers once their reports land, and release \`${leadSlot}\` AFTER Lead Confirmation finishes (or immediately if \`stop-requested.json\` appears).`
                : `5. Lead Reviewer session reuse & cleanup: do **NOT** call \`worker-release\` on Lead Reviewer \`${leadSlot}\` after initial review (keep its live session available for Lead Confirmation via \`"$ORCA" orchestration send --to dispatch:<leadDispatchId>\`). Release other settled sub-reviewers once their reports land, and release \`${leadSlot}\` AFTER Lead Confirmation finishes (or immediately if \`stop-requested.json\` appears).`)
            : isWin
              ? '5. Sub-reviewer cleanup: never pass `--keep-open` for sub-reviewers; once each sub-reviewer has sent `worker_done` (settled), release it promptly via `& $orca orchestration worker-release --environment local --dispatch <dispatchId> --json` (using `orca` or `$env:ORCA_CLI_COMMAND`, and keep this coordinator conversation open to present the final summary).'
              : '5. Sub-reviewer cleanup: never pass `--keep-open` for sub-reviewers; once each sub-reviewer has sent `worker_done` (settled), release it promptly via `"$ORCA" orchestration worker-release --environment local --dispatch <dispatchId> --json` (and keep this coordinator conversation open to present the final summary).'
    ].join('\n')
  )

  // Sub-phase r.2 — Intra-Round Peer Cross-Review (Architecture Mode, >= 2 reviewers, BEFORE Lead r.3)
  if (isIntraArchCross) {
    const fallbackCrossLaunchLines = originLineup.map((slotId) => {
      const baseAgent = baseAgentOf(slotId)
      const eff = launchSettings(slotId, config, catalog)
      const sameBaseCount = originLineup.filter(s => baseAgentOf(s) === baseAgent).length
      const customLabel = isExtraSlotId(slotId) ? config.extraSlots?.[slotId]?.label : undefined
      const launchedItem = run.launched.find(x => slotKeyOf(x) === slotId)
      const displayLabel =
        launchedItem?.displayLabel ||
        (sameBaseCount > 1
          ? formatSlotDisplayLabel(slotId, eff.model ? eff : undefined, catalog, originLineup, customLabel)
          : slotId)
      const hookNote = baseAgent === 'devin'
        ? ` (Devin \`DEVIN_MODEL\` bound via ReviewDock \`agent.launch.before\` hook on \`spec-cross-${slotId}.md\`)`
        : baseAgent === 'codex' && eff.serviceTier
          ? ` (Codex \`service_tier=${eff.serviceTier}\` bound via ReviewDock \`agent.launch.before\` hook on \`spec-cross-${slotId}.md\`)`
          : ''
      const crossSpecPath = path.join(run.reportDir, `spec-cross-${slotId}.md`)
      const crossOutPath = path.join(run.reportDir, `dispatch-cross-${slotId}.out`)
      const crossErrPath = path.join(run.reportDir, `dispatch-cross-${slotId}.err`)
      const crossTaskTitle = `[CR R${round}.2] ${run.project} (${sameBaseCount > 1 ? displayLabel : baseAgent})`
      const cliModelArgs = resolveOrchestrationModelEffortArgs(slotId, eff.model, eff.effort)
      if (isWin) {
        const psArgs: string[] = [
          `'orchestration'`, `'worker-start'`,
          `'--environment'`, `'local'`,
          `'--worktree'`, hasSeparateCoordinatorWorkspace ? powershellSingleQuote(targetWorktreeSelector) : `'current'`,
          `'--agent'`, powershellSingleQuote(baseAgent)
        ]
        if (cliModelArgs.model) {
          psArgs.push(`'--model'`, powershellSingleQuote(cliModelArgs.model))
          if (cliModelArgs.effort) psArgs.push(`'--effort'`, powershellSingleQuote(cliModelArgs.effort))
        }
        psArgs.push(
          `'--spec-file'`, powershellSingleQuote(crossSpecPath),
          `'--task-title'`, powershellSingleQuote(crossTaskTitle)
        )
        if (keepSubReviewersOpen) psArgs.push(`'--keep-open'`)
        psArgs.push(`'--json'`)
        return `- \`${slotId}\` (${displayLabel})${hookNote}: fallback \`Invoke-OrcaCapture (@(${psArgs.join(', ')}) + $runArgs) ${powershellSingleQuote(crossOutPath)} ${powershellSingleQuote(crossErrPath)}\``
      }
      const shParts = [
        `"$ORCA"`, 'orchestration', 'worker-start',
        '--environment', 'local',
        '--worktree', workerWorktreeArg,
        '--agent', baseAgent
      ]
      if (cliModelArgs.model) {
        shParts.push('--model', shellSingleQuote(cliModelArgs.model))
        if (cliModelArgs.effort) shParts.push('--effort', shellSingleQuote(cliModelArgs.effort))
      }
      shParts.push(
        '--spec-file', shellSingleQuote(crossSpecPath),
        '--task-title', shellSingleQuote(crossTaskTitle)
      )
      if (keepSubReviewersOpen) shParts.push('--keep-open')
      shParts.push('--json', '${RUN_ID:+--run} ${RUN_ID:+"$RUN_ID"}')
      return `- \`${slotId}\` (${displayLabel})${hookNote}: fallback \`${shParts.join(' ')} >${shellSingleQuote(crossOutPath)} 2>${shellSingleQuote(crossErrPath)}\``
    })

    const intraCrossReuseSnippet = isWin
      ? [
          '```powershell',
          `if (Test-Path -LiteralPath ${powershellSingleQuote(stopFile)}) { return }`,
          '# Prefer reusing each reviewer\'s live Sub-phase r.1 session inside the SAME round directory:',
          `$crossSpec = Join-Path ${powershellSingleQuote(run.reportDir)} "spec-cross-$slotId.md"`,
          `$crossOut = Join-Path ${powershellSingleQuote(run.reportDir)} "dispatch-cross-$slotId.out"`,
          `$crossErr = Join-Path ${powershellSingleQuote(run.reportDir)} "dispatch-cross-$slotId.err"`,
          '$sendOut = Invoke-OrcaCapture @(\'orchestration\', \'send\', \'--environment\', \'local\', \'--to\', "dispatch:$r1DispatchId", \'--from\', \'reviewdock\', \'--type\', \'handoff\', \'--subject\', ' + powershellSingleQuote(`[CR R${round}.2] Peer Cross-Review`) + ', \'--body-file\', $crossSpec, \'--json\') $crossOut $crossErr',
          '```'
        ].join('\n')
      : [
          '```sh',
          `[ ! -e ${shellSingleQuote(stopFile)} ] || exit 0`,
          '# Prefer reusing each reviewer\'s live Sub-phase r.1 session inside the SAME round directory:',
          `"$ORCA" orchestration send --environment local --to "dispatch:$R1_DISPATCH_ID" --from reviewdock --type handoff --subject ${shellSingleQuote(`[CR R${round}.2] Peer Cross-Review`)} --body-file "${run.reportDir}/spec-cross-$SLOT_ID.md" --json >"${run.reportDir}/dispatch-cross-$SLOT_ID.out" 2>"${run.reportDir}/dispatch-cross-$SLOT_ID.err"`,
          '```'
        ].join('\n')

    sections.push(
      `## Step 2.2 — Sub-phase ${round}.2 Intra-Round Peer Cross-Review (Inside Round ${round} — Does NOT Consume Round ${round + 1})`,
      [
        `Peer cross-review runs **inside Round ${round}** right after all Sub-phase ${round}.1 independent reports land (when \`prepare-triage.mjs\` returns \`architectureCrossReview.action === "run-intra-round-cross-review"\`) and **BEFORE** Lead curation or any modification:`,
        `1. Check \`${stopFile}\` first. Atomically update \`${stateFile}\` with \`phase: "cross-reviewing"\`${isArchitecture ? ', `reviewMode: "architecture"`' : ''}, and \`crossReviewDispatches\`.`,
        `2. Write strictly read-only \`${run.reportDir}/spec-cross-<slotId>.md\` for EVERY reviewer in \`${originLineup.join(', ')}\` containing:`,
        `   - All **peers’** Sub-phase ${round}.1 report paths (\`${run.reportDir}/<peerSlot>-review.md\`), the shared \`${ledgerPath}\` (for exact \`RD-NNN\` IDs), plus \`proposal-brief.md\`${hasDesignDocs ? ' and attached design doc(s)' : ''} if present;`,
        `   - **Strict O8 Intra-Round Isolation (Sub-phase ${round}.2)**: reviewers MUST read all peers' \`*-review.md\` (${round}.1) reports and verify every peer claim against real repository source code (strictly read-only), and MUST **NEVER** read any sibling reviewer's in-progress \`*-cross-review.md\` or \`spec-cross-*.md\` (${round}.2) file inside \`${run.reportDir}\`;`,
        `   - Required 4 cross-review sections in ${reportLang}: (1) Agreements & Adopted Peer Recommendations, (2) Disagreements, Challenges & Rebuttals (with concrete codebase evidence & technical trade-offs), (3) Newly Surfaced Gaps & Synthesized Cleaner Alternatives, (4) Updated Overall ${isConversationScope ? 'Design Recommendation & Final Converged Conclusion' : 'Recommendation & Open Questions'} (with overturn/invalidation conditions);`,
        `   - Output path: atomically write \`${run.reportDir}/<slotId>-cross-review.md\` containing a fenced \`reviewdock-cross-review\` JSON block with \`{"round":${round},"converged":true|false,"agreements":[...],"disagreements":[...],"additions":[...],"issueResolutions":[{"issueId":"RD-001","stance":"confirm|downgrade|withdraw|dispute","severity":"low","evidence":"<concrete file:line or doc evidence>","reason":"<rationale>"}],"simplerAlternative":"...","falsificationCondition":"..."}\` plus any newly surfaced \`reviewdock-findings\`. Conservative resolution rules: emit \`"withdraw"\` ONLY with concrete non-empty \`"evidence"\` proving the finding is invalid; emit \`"downgrade"\` with lower \`"severity"\` and concrete evidence/reason; emit \`"dispute"\` for unresolved disagreements (fail-closed — never silently drop real blockers).`,
        `3. **Dispatch Sub-phase ${round}.2 In Parallel (Prefer Live Session Reuse, Clean Fallback to \`worker-start\`)**:`,
        intraCrossReuseSnippet,
        ...fallbackCrossLaunchLines,
        `4. Wait for all \`worker_done\` reports (never poll/sleep), verify every \`${run.reportDir}/<slotId>-cross-review.md\` exists and is non-empty, then synchronously re-run \`${prepareTriageCmd}\` to merge Sub-phase ${round}.2 cross-review findings & convergence signals into \`${ledgerPath}\` before proceeding to ${leadSlot ? `Step 2.5 (Sub-phase ${round}.3 Lead Curation)` : hasAutoFix ? 'Step 3 (Target-Aware Modification)' : 'Final Read-Only Pause & Synthesis'}.`
      ].join('\n')
    )
  }

  if (leadSlot) {
    const leadBase = baseAgentOf(leadSlot)
    const leadEff = launchSettings(leadSlot, config, catalog)
    const leadSpecPath = path.join(run.reportDir, `spec-lead-${leadSlot}.md`)
    const leadReportPath = path.join(run.reportDir, LEAD_CONFIRMATION_FILENAME)
    const leadDispatchOut = path.join(run.reportDir, `dispatch-lead-${leadSlot}.out`)
    const leadDispatchErr = path.join(run.reportDir, `dispatch-lead-${leadSlot}.err`)
    const leadTaskTitle = isArchitecture
      ? `[CR Lead Arch R${round}] ${run.project} (${leadSlot})`
      : isConversationScope
        ? `[CR Lead Design R${round}] ${run.project} (${leadSlot})`
        : `[CR Lead R${round}] ${run.project} (${leadSlot})`
    const leadReuseCmd = isWin
      ? [
          '```powershell',
          `if (Test-Path -LiteralPath ${powershellSingleQuote(stopFile)}) { return }`,
          '# Prefer reusing Lead Reviewer\'s live session to preserve full review context:',
          `$leadSend = Invoke-OrcaCapture @('orchestration', 'send', '--environment', 'local', '--to', "dispatch:$leadDispatchId", '--from', 'reviewdock', '--type', 'handoff', '--subject', ${powershellSingleQuote(leadTaskTitle)}, '--body-file', ${powershellSingleQuote(leadSpecPath)}, '--json') ${powershellSingleQuote(leadDispatchOut)} ${powershellSingleQuote(leadDispatchErr)}`,
          '# Fallback if Lead session exited or send failed (preserves exact frozen model/effort/hooks):',
          (() => {
            const leadCliModelArgs = resolveOrchestrationModelEffortArgs(leadSlot, leadEff.model, leadEff.effort)
            const psArgs: string[] = [
              `'orchestration'`, `'worker-start'`,
              `'--environment'`, `'local'`,
              `'--worktree'`, hasSeparateCoordinatorWorkspace ? powershellSingleQuote(targetWorktreeSelector) : `'current'`,
              `'--agent'`, powershellSingleQuote(leadBase)
            ]
            if (leadCliModelArgs.model) {
              psArgs.push(`'--model'`, powershellSingleQuote(leadCliModelArgs.model))
              if (leadCliModelArgs.effort) psArgs.push(`'--effort'`, powershellSingleQuote(leadCliModelArgs.effort))
            }
            psArgs.push(
              `'--spec-file'`, powershellSingleQuote(leadSpecPath),
              `'--task-title'`, powershellSingleQuote(leadTaskTitle)
            )
            if (keepSubReviewersOpen) psArgs.push(`'--keep-open'`)
            psArgs.push(`'--json'`)
            return `Invoke-OrcaCapture (@(${psArgs.join(', ')}) + $runArgs) ${powershellSingleQuote(leadDispatchOut)} ${powershellSingleQuote(leadDispatchErr)}`
          })(),
          '```'
        ].join('\n')
      : [
          '```sh',
          `[ ! -e ${shellSingleQuote(stopFile)} ] || exit 0`,
          '# Prefer reusing Lead Reviewer\'s live session to preserve full review context:',
          `"$ORCA" orchestration send --environment local --to "dispatch:$LEAD_DISPATCH_ID" --from reviewdock --type handoff --subject ${shellSingleQuote(leadTaskTitle)} --body-file ${shellSingleQuote(leadSpecPath)} --json >${shellSingleQuote(leadDispatchOut)} 2>${shellSingleQuote(leadDispatchErr)}`,
          '# Fallback if Lead session exited or send failed (preserves exact frozen model/effort/hooks):',
          (() => {
            const leadCliModelArgs = resolveOrchestrationModelEffortArgs(leadSlot, leadEff.model, leadEff.effort)
            const shParts = [
              `"$ORCA"`, 'orchestration', 'worker-start',
              '--environment', 'local',
              '--worktree', workerWorktreeArg,
              '--agent', leadBase
            ]
            if (leadCliModelArgs.model) {
              shParts.push('--model', shellSingleQuote(leadCliModelArgs.model))
              if (leadCliModelArgs.effort) shParts.push('--effort', shellSingleQuote(leadCliModelArgs.effort))
            }
            shParts.push(
              '--spec-file', shellSingleQuote(leadSpecPath),
              '--task-title', shellSingleQuote(leadTaskTitle)
            )
            if (keepSubReviewersOpen) shParts.push('--keep-open')
            shParts.push('--json', '${RUN_ID:+--run} ${RUN_ID:+"$RUN_ID"}')
            return `${shParts.join(' ')} >${shellSingleQuote(leadDispatchOut)} 2>${shellSingleQuote(leadDispatchErr)}`
          })(),
          '```'
        ].join('\n')

    const applyLeadCmd = isWin
      ? `node ${powershellSingleQuote(prepareTriagePath)} --apply-lead`
      : `node ${shellSingleQuote(prepareTriagePath)} --apply-lead`
    const leadHookNote = leadBase === 'devin'
      ? ` (Devin model bound via ReviewDock \`agent.launch.before\` hook on \`spec-lead-${leadSlot}.md\`)`
      : leadBase === 'codex' && leadEff.serviceTier
        ? ` (Codex \`service_tier=${leadEff.serviceTier}\` bound via ReviewDock \`agent.launch.before\` hook on \`spec-lead-${leadSlot}.md\`)`
        : ''

    if (isArchitecture || isConversationScope) {
      const isDesignOnlyUnified = !isArchitecture && isConversationScope
      sections.push(
        isDesignOnlyUnified
          ? `## Step 2.5 — Lead Reviewer Final Design Curation & Consolidated Synthesis (\`${leadSlot}\` — Strictly Read-Only Curation Gate)`
          : `## Step 2.5 — Sub-phase ${round}.3 Lead Reviewer Architecture Curation & Decision (\`${leadSlot}\` — Strictly Read-Only Curation Gate)`,
        [
          isDesignOnlyUnified
            ? `Lead Reviewer \`${leadSlot}\`${leadHookNote} participates in Round ${round} independent design review (strict O8 isolation; peer cross-review is skipped when Lead is selected). Once ALL Round ${round} independent \`*-review.md\` reports settle and \`prepare-triage.mjs\` finishes, you MUST run this **strictly read-only Lead Curation & Final Consolidated Design Synthesis pass** — EVEN in read-only mode (\`autoFix = false\`) or when \`0 blocking\` / Low-only findings are reported — BEFORE ${hasAutoFix ? 'applying any design-only revisions in Step 3' : 'settling and presenting the final summary'}:`
            : `Lead Reviewer \`${leadSlot}\`${leadHookNote} participates in Sub-phase ${round}.1 independent review (strict O8 isolation)${isIntraArchCross ? ` and Sub-phase ${round}.2 intra-round peer cross-review` : ''}. Once ${isIntraArchCross ? `all Sub-phase ${round}.2 \`*-cross-review.md\` reports settle and \`prepare-triage.mjs\` finishes` : `Sub-phase ${round}.1 independent reports settle`}, run the **strictly read-only Lead Curation & Decision pass** BEFORE ${hasAutoFix ? 'applying any target-aware revisions in Step 3' : 'pausing read-only and writing `architecture-brief.md`'}:`,
          `1. Check \`${stopFile}\` first. Update \`${stateFile}\` to \`phase: "lead-confirming"\`, \`leadReviewer: "${leadSlot}"\`, \`leadConfirmationPath: "${LEAD_CONFIRMATION_FILENAME}"\`.`,
          `2. Write \`${leadSpecPath}\` instructing \`${leadSlot}\` to stay **STRICTLY READ-ONLY** (${isBotHomeOnly ? 'NEVER edit ANY file in the Bot Home directory' : isDesignOnlyUnified ? 'NEVER edit ANY production code or design file, and NEVER run git write commands' : 'NEVER edit ANY project file or run git write commands'}), read ALL Round ${round} \`*-review.md\` reports${isIntraArchCross ? ` + ALL Sub-phase ${round}.2 \`*-cross-review.md\` reports` : ''}${hasDesignDocs ? ' + attached design doc(s)' : ''} + \`proposal-brief.md\` (if present) + merged \`${ledgerPath}\`${round >= 2 && hasAutoFix ? (isDesignOnlyUnified ? ' + `revised-proposal.md` / `proposal-r<n>.diff` / updated design docs (auditing whether applied design revisions introduced regressions or over-engineering)' : ' + current workspace `git diff` / prior `fix-*.patch` / `revised-proposal.md` (auditing whether applied revisions introduced unreasonable changes or regressions)') : ''}, and perform all 5 Lead curation duties plus **ONE authoritative Final Consolidated Design Review Synthesis**:`,
          '   - **Audit & Verify**: check every received finding and architectural/design claim against real repository source code & design docs.',
          '   - **Re-merge / Consolidate**: collapse overlapping or symptom-vs-root-cause entries (`decision: "merged"`, `mergedInto: "<canonical RD-NNN>"`) and optionally refine canonical entries with `revisedTitle` / `revisedSummary` / `recommendedFix` (target MUST exist in ledger or `addedFindings`; never self-merge or create cycles).',
          '   - **Re-rate Severity**: recalibrate severity (`High` / `Medium` / `Low` / `Info`), supporting both `upgraded` (raising underestimated risks) and `downgraded` (lowering exaggerated noise).',
          '   - **Re-rank by Impact**: assign authoritative execution/priority order (`rank: 1, 2, ...` and/or `priorityOrder: ["RD-001", ...]`).',
          '   - **Prune Unreasonable Proposals**: reject false positives and over-engineered, unreasonable, or out-of-scope proposals (`decision: "rejected"` + `rejectionCategory`: `"false-positive" | "unreasonable-change" | "over-engineering" | "out-of-scope" | "duplicate"` + `reason`), AND include an explicit **Pruned / Rejected Proposals** section (`rejectedProposals`) explaining why each dropped proposal was pruned.',
          `   - **Single Owner-Ready Consolidated Synthesis Output**: Atomically write \`${leadReportPath}\` in ${reportLang} containing BOTH: (a) ONE complete, self-contained **Final Consolidated Design Review Synthesis** in clear Markdown sections (**Final Verdict & Core Design Recommendations**, **Adjudicated Disagreements**, **Rejected Over-Engineering / Noise**, **Simpler Alternatives**, **Falsification / Rollback Conditions**, **Remaining Open Owner Decisions**), AND (b) a mandatory fenced \`reviewdock-lead-confirmation\` JSON block with \`summary\`, \`priorityOrder\`, \`decisions\`, \`addedFindings\`, and \`architectureRecommendation\`:`,
          '```json',
          JSON.stringify({
            round,
            leadSlotId: leadSlot,
            summary: '<concise authoritative final design synthesis verdict>',
            priorityOrder: ['RD-001', 'RD-004'],
            decisions: [
              { issueId: 'RD-001', decision: 'confirmed', severity: 'high', rank: 1, revisedTitle: '<consolidated root-cause title>', revisedSummary: '<authoritative synthesis>', recommendedFix: '<minimal design revision>', reason: '<verified rationale>' },
              { issueId: 'RD-002', decision: 'merged', mergedInto: 'RD-001', reason: '<duplicate/symptom of RD-001>' },
              { issueId: 'RD-003', decision: 'rejected', rejectionCategory: 'over-engineering', reason: '<unnecessary complexity; simpler boundary suffices>' },
              { issueId: 'RD-004', decision: 'upgraded', severity: 'medium', rank: 2, reason: '<real consistency risk underestimated by peer>' },
              { issueId: 'RD-005', decision: 'downgraded', severity: 'low', reason: '<advisory polish only>' }
            ],
            addedFindings: [],
            architectureRecommendation: {
              confirmedOptimizations: ['#1 <highest-impact consolidated design recommendation>', '#2 <next design recommendation>'],
              adjudicatedDisagreements: [{ topic: '<topic>', resolution: '<Lead decision>', rationale: '<why>' }],
              rejectedProposals: [{ proposal: '<pruned over-engineered/unreasonable proposal>', category: 'over-engineering', reason: '<why pruned>' }],
              remainingTradeOffs: ['<owner-level strategic trade-off>'],
              simplerAlternative: '<simpler alternative>',
              falsificationCondition: '<overturn / rollback / invalidation condition>'
            }
          }, null, 2),
          '```',
          '3. Dispatch Lead Curation & Synthesis (prefer live session reuse, clean fallback to `worker-start`):',
          leadReuseCmd,
          `4. Wait for \`worker_done\`, then run \`${applyLeadCmd}\`. **Fail-Closed Rule**: if \`${LEAD_CONFIRMATION_FILENAME}\` is missing or \`leadConfirmationStatus === "unparsed"\` (including invalid/cyclic \`mergedInto\` targets), NEVER proceed to revisions/fixes or declare \`PASS\` — halt and surface the unverified Lead confirmation state.`,
          isDesignOnlyUnified
            ? (hasAutoFix
                ? `5. **Approved Design Revision Gate (Design-Only Guardrail)**: ONLY Lead-confirmed / Lead-upgraded blocking (\`High\` / \`Medium\`) canonical items trigger Step 3 design-only revisions (NEVER edit production code; follow Lead's authoritative \`#1, #2, ...\` order). If zero blocking items remain after Lead synthesis, skip Step 3, update \`${stateFile}\` to \`phase: "completed"\`, and present the consolidated synthesis quoting ReviewDock's canonical verdict from \`review-summary.md\`. Repeat this exact Lead Design Synthesis pass on every Round 2+ design verification round auditing \`revised-proposal.md\` / \`proposal-r<n>.diff\` / updated design docs.`
                : `5. **Single Authoritative Final Design Synthesis**: Once \`${applyLeadCmd}\` succeeds, update \`${stateFile}\` to \`phase: "completed"\` and present Lead's consolidated design synthesis (embedded in \`review-summary.md\` and \`${LEAD_CONFIRMATION_FILENAME}\`) quoting ReviewDock's canonical verdict verbatim, then pause cleanly.`)
            : (hasAutoFix
                ? `5. **Approved Change Gate**: ONLY Lead-confirmed / Lead-upgraded blocking (\`High\` / \`Medium\`) canonical items trigger Step 3 target-aware modifications (in Lead's authoritative \`#1, #2, ...\` order). If zero blocking items remain after Lead curation, skip Step 3, write \`architecture-brief.md\`, and settle cleanly!`
                : `5. Use the Lead-curated, priority-ranked recommendation (including the explicit Pruned / Rejected Proposals section) as the authoritative content in \`architecture-brief.md\`, preserve ReviewDock's O3 verdict header from \`review-summary.md\`, and pause cleanly.`)
        ].join('\n')
      )
    } else {
      const round2FixDiffAuditBullets = round >= 2
        ? [
            `   - **Round ${round} Fix-Diff & Unreasonable-Edit Audit (MANDATORY)**: ALSO inspect the current workspace diff (\`git diff\`) AND the previous round's \`fix-*.patch\` / \`fix-summary-*.md\` changes to audit whether fixes introduced ANY **unreasonable, over-broad, scope-creeping, or regression-inducing edits**. If an unreasonable or unintended edit was introduced during fixing, emit a blocking finding in \`addedFindings\` (or confirm a peer's regression finding) instructing to revert/tighten it; otherwise explicitly sign off in \`summary\` that the applied edits are clean and minimal.`
          ]
        : [
            '   - **Round 2+ Fix-Diff Audit Rule**: on every subsequent Round `r >= 2` regression round, ALSO inspect the workspace diff (`git diff`) and previous round\'s `fix-*.patch` / `fix-summary-*.md` to catch any **unreasonable, over-broad, scope-creeping, or regression-inducing edits** introduced during fixing — emitting a blocking finding in `addedFindings` (or confirming a peer\'s regression finding) to revert/tighten unreasonable edits, or signing off in `summary` that applied edits are clean and minimal.'
          ]
      sections.push(
        `## Step 2.5 — Lead Reviewer Final Confirmation (\`${leadSlot}\` — Strictly Read-Only Curation Gate, Before Fix or Settlement)`,
        [
          `Lead Reviewer \`${leadSlot}\`${leadHookNote} runs in Round ${round} independent review under strict O8 isolation alongside all peers. After ALL Round ${round} reviewers finish and \`prepare-triage.mjs\` materializes \`${FINDINGS_LEDGER_FILENAME}\`, you MUST run a **strictly read-only Lead Curation & Confirmation pass** BEFORE applying any fix or settling the round:`,
          `1. Check \`${stopFile}\` first. Atomically update \`${stateFile}\` with \`phase: "lead-confirming"\`, \`leadReviewer: "${leadSlot}"\`, and \`leadConfirmationPath: "${LEAD_CONFIRMATION_FILENAME}"\`.`,
          `2. Write \`${leadSpecPath}\` instructing \`${leadSlot}\` to execute all **5 Lead Curation Duties**:`,
          isBotHomeOnly
            ? `   - Stay **STRICTLY READ-ONLY**: NEVER edit, create, or delete \`SOUL.md\`, \`MEMORY.md\`, \`bot.json\`, or ANY file in the Bot Home directory (\`${run.workspacePath}\`).`
            : `   - Stay **STRICTLY READ-ONLY**: NEVER edit any repository file or run git write commands during confirmation (fixes remain owned by the configured fix executor in Step 3).`,
          `   - Read ALL Round ${round} peer reports, its own Round ${round} report, and \`${ledgerPath}\`.`,
          '   - **(1) Audit & Verify**: verify every `RD-NNN` finding against real source code / diff (plus add any genuinely missed defects in `addedFindings`).',
          ...round2FixDiffAuditBullets,
          '   - **(2) Re-merge / Consolidate**: merge duplicate or symptom-vs-root-cause findings (`decision: "merged"`, `mergedInto: "<canonical RD-NNN>"`) so the canonical root-cause entry absorbs proposing `sources` and merged duplicates are excluded from blocking counts and fix queues. Optionally refine kept canonical entries with `revisedTitle`, `revisedSummary`, and `recommendedFix`. Canonical targets MUST exist in the ledger (or `addedFindings`); never self-merge or form cycles.',
          '   - **(3) Re-rate Severity (Upgrades & Downgrades)**: assign authoritative verified severity (`High` / `Medium` / `Low` / `Info`). Use `decision: "upgraded"` (or higher `severity` on `confirmed`) to elevate underestimated blockers into the fix queue, and `decision: "downgraded"` to lower exaggerated non-blockers out of auto-fix.',
          '   - **(4) Re-rank Execution Priority**: rank all kept findings (`rank: 1, 2, ...` and/or top-level `priorityOrder: ["RD-001", ...]`) by root-cause dependency and real impact so downstream fixes address root causes and top blockers first.',
          '   - **(5) Prune False Positives & Unreasonable Changes**: reject false positives AND unreasonable, over-engineered, risky, or out-of-scope suggested changes (`decision: "rejected"`, structured `rejectionCategory`: `"false-positive" | "unreasonable-change" | "over-engineering" | "out-of-scope" | "duplicate"`, plus concise `reason`).',
          `   - Atomically write \`${leadReportPath}\` in ${reportLang} containing concise Markdown rationale AND a mandatory fenced \`reviewdock-lead-confirmation\` JSON block:`,
          '```json',
          JSON.stringify({
            round,
            leadSlotId: leadSlot,
            summary: '<concise Lead curation summary>',
            priorityOrder: ['RD-001', 'RD-004'],
            decisions: [
              { issueId: 'RD-001', decision: 'confirmed', severity: 'high', rank: 1, revisedTitle: '<optional consolidated root-cause title>', revisedSummary: '<optional consolidated summary>', recommendedFix: '<optional minimal fix guidance>', reason: '<verified in real code>' },
              { issueId: 'RD-002', decision: 'merged', mergedInto: 'RD-001', reason: '<duplicate/symptom of RD-001>' },
              { issueId: 'RD-003', decision: 'rejected', rejectionCategory: 'unreasonable-change', reason: '<unnecessary risky churn / over-engineering>' },
              { issueId: 'RD-004', decision: 'upgraded', severity: 'medium', rank: 2, reason: '<underestimated real defect>' },
              { issueId: 'RD-005', decision: 'downgraded', severity: 'low', reason: '<non-blocking impact>' }
            ],
            addedFindings: []
          }, null, 2),
          '```',
          '3. Dispatch Lead Curation & Confirmation (prefer live session reuse to keep full context, clean fallback to `worker-start`):',
          leadReuseCmd,
          `4. Wait for \`worker_done\` (never poll/sleep), then synchronously run \`${applyLeadCmd}\` to apply Lead's merges, re-ranking, severity recalibrations, and pruning into \`${ledgerPath}\` and recompute priority-ordered \`proposerFixQueue\`.`,
          '5. **Fix Gate, Priority Order & Fail-Closed Authority**:',
          '   - **ONLY Lead-confirmed / Lead-upgraded blocking (`High` / `Medium`) canonical findings** (and any user-overridden `to_fix` entries) may trigger Step 3 fixes (both single-author fix and proposer-owned sequential `fixWithReviewer`), executed in **Lead\'s authoritative `#1, #2, ...` priority order** (`priorityOrder` / `leadRank`).',
          '   - Findings merged into a canonical issue, rejected/pruned as false positives or unreasonable changes, or downgraded to `Low`/`Info` are excluded from auto-fix while remaining transparently recorded in the ledger & summary.',
          '   - If Lead rejected/downgraded ALL blocking findings (zero actionable High/Medium remain), skip Step 3 completely, update `coordinator-state.json` to `phase: "completed"`, and present the summary quoting ReviewDock\'s canonical verdict.',
          '   - **Fail-Closed Rule**: if `lead-confirmation.md` is missing or `prepare-triage.mjs --apply-lead` reports `leadConfirmationStatus: "unparsed"` (including malformed JSON, self-merges, merge cycles, or unknown `mergedInto` targets), NEVER proceed to fixes or declare `PASS`; halt and surface the unverified Lead confirmation error.',
          `   - Repeat this exact Lead Curation pass (including the Round 2+ Fix-Diff Audit of \`git diff\` and prior \`fix-*.patch\`) on every Round 2+ regression round that runs with 2+ reviewers including \`${leadSlot}\`.`
        ].join('\n')
      )
    }
  }

  // Target-aware modification directive for writable Architecture Mode (`hasAutoFix === true && isArchitecture`)
  // OR mandatory Design-Only Revision Guardrail for pre-implementation Design / Plan runs (`isConversationScope`).
  const archTargetAwareDirective = isConversationScope
    ? buildDesignOnlyRevisionGuardrail({ ...run, fixPlan: plan }, run.reportDir)
    : isArchitecture
      ? [
          '- **Target-Aware Architecture Modification Rule**:',
          '  - **Code repository target**: modify the corresponding code and/or design docs directly in the workspace per Lead\'s (or synthesized) decisions; ReviewDock captures isolated undoable `fix-*.patch` snapshots with full LIFO undo & O6 baseline integrity.',
          `  - **Conversation design proposal target** (clean repo with extracted \`proposal-brief.md\` only, no workspace code targets): revise/update \`proposal-brief.md\` cleanly AND write \`${path.join(run.reportDir, 'revised-proposal.md')}\` recording the applied architectural revisions, then record \`status: "fixed"\` in \`fix-summary-*.md\`.`,
          `  - **Next Round Full Cycle**: when advancing to Round \`r + 1 <= ${effectiveMaxRounds}\` after applying Round \`r\` revisions, execute the FULL Architecture round (\`r+1.1 independent review → ${isIntraArchCross ? 'r+1.2 intra-round peer cross-review → ' : ''}${leadSlot ? 'r+1.3 Lead curation' : 'synthesis'}\`) verifying the revisions and checking for regressions or remaining flaws!`
        ].join('\n')
      : ''

  if (hasAutoFix && plan.executor === 'origin') {
    const bucketDir = path.dirname(run.reportDir)
    const nextRound = Math.min(run.maxRounds, round + 1)
    const authorAgent: AgentId = coordCtx?.agent || run.coordinator?.agent || plan.agent || baseAgentOf(originLineup[0])
    const authorFixSummaryPath = path.join(run.reportDir, `fix-summary-${authorAgent}.md`)
    const decisionFilePath = path.join(run.reportDir, 'coordinator-decision.json')
    const authorPatchPath = path.join(run.reportDir, resolveFixPatchFileName('origin', authorAgent))
    const fixPlanPath = path.join(run.reportDir, FIX_PLAN_FILENAME)
    const checkFixPlanCmd = isWin
      ? `node ${powershellSingleQuote(prepareTriagePath)} --check-fix-plan`
      : `node ${shellSingleQuote(prepareTriagePath)} --check-fix-plan`
    const keepOpenFlag = keepSubReviewersOpen ? ' --keep-open' : ''
    const planConfirmerCandidates = leadSlot ? [leadSlot] : originLineup
    const planFallbackLines = planConfirmerCandidates.map((slotId) => {
      const baseAgent = baseAgentOf(slotId)
      const eff = launchSettings(slotId, config, catalog)
      const sameBaseCount = originLineup.filter(s => baseAgentOf(s) === baseAgent).length
      const customLabel = isExtraSlotId(slotId) ? config.extraSlots?.[slotId]?.label : undefined
      const launchedItem = run.launched.find(x => slotKeyOf(x) === slotId)
      const displayLabel =
        launchedItem?.displayLabel ||
        (sameBaseCount > 1
          ? formatSlotDisplayLabel(slotId, eff.model ? eff : undefined, catalog, originLineup, customLabel)
          : slotId)
      const hookNote = baseAgent === 'devin'
        ? ` (Devin \`DEVIN_MODEL\` bound via active-run hook on \`spec-plan-${slotId}.md\`)`
        : baseAgent === 'codex' && eff.serviceTier
          ? ` (Codex \`service_tier=${eff.serviceTier}\` bound via active-run hook on \`spec-plan-${slotId}.md\`)`
          : ''
      const planSpecPath = path.join(run.reportDir, `spec-plan-${slotId}.md`)
      const planOutPath = path.join(run.reportDir, `dispatch-plan-${slotId}.out`)
      const planErrPath = path.join(run.reportDir, `dispatch-plan-${slotId}.err`)
      const planTaskTitle = `[CR Plan R${round}] ${run.project} (${sameBaseCount > 1 ? displayLabel : baseAgent})`
      const cliModelArgs = resolveOrchestrationModelEffortArgs(slotId, eff.model, eff.effort)
      if (isWin) {
        const psArgs: string[] = [
          `'orchestration'`, `'worker-start'`,
          `'--environment'`, `'local'`,
          `'--worktree'`, hasSeparateCoordinatorWorkspace ? powershellSingleQuote(targetWorktreeSelector) : `'current'`,
          `'--agent'`, powershellSingleQuote(baseAgent)
        ]
        if (cliModelArgs.model) {
          psArgs.push(`'--model'`, powershellSingleQuote(cliModelArgs.model))
          if (cliModelArgs.effort) psArgs.push(`'--effort'`, powershellSingleQuote(cliModelArgs.effort))
        }
        psArgs.push(
          `'--spec-file'`, powershellSingleQuote(planSpecPath),
          `'--task-title'`, powershellSingleQuote(planTaskTitle)
        )
        if (keepSubReviewersOpen) psArgs.push(`'--keep-open'`)
        psArgs.push(`'--json'`)
        return `- \`${slotId}\` (${displayLabel})${hookNote}: fallback \`Invoke-OrcaCapture (@(${psArgs.join(', ')}) + $runArgs) ${powershellSingleQuote(planOutPath)} ${powershellSingleQuote(planErrPath)}\``
      }
      const shParts = [
        `"$ORCA"`, 'orchestration', 'worker-start',
        '--environment', 'local',
        '--worktree', workerWorktreeArg,
        '--agent', baseAgent
      ]
      if (cliModelArgs.model) {
        shParts.push('--model', shellSingleQuote(cliModelArgs.model))
        if (cliModelArgs.effort) shParts.push('--effort', shellSingleQuote(cliModelArgs.effort))
      }
      shParts.push(
        '--spec-file', shellSingleQuote(planSpecPath),
        '--task-title', shellSingleQuote(planTaskTitle)
      )
      if (keepSubReviewersOpen) shParts.push('--keep-open')
      shParts.push('--json', '${RUN_ID:+--run} ${RUN_ID:+"$RUN_ID"}')
      return `- \`${slotId}\` (${displayLabel})${hookNote}: fallback \`${shParts.join(' ')} >${shellSingleQuote(planOutPath)} 2>${shellSingleQuote(planErrPath)}\``
    })
    const planReuseSnippet = isWin
      ? [
          '```powershell',
          `if (Test-Path -LiteralPath ${powershellSingleQuote(stopFile)}) { return }`,
          '# Prefer reusing each confirmer\'s live session to preserve full review context:',
          `$planSpec = Join-Path ${powershellSingleQuote(run.reportDir)} "spec-plan-$slotId.md"`,
          `$planOut = Join-Path ${powershellSingleQuote(run.reportDir)} "dispatch-plan-$slotId.out"`,
          `$planErr = Join-Path ${powershellSingleQuote(run.reportDir)} "dispatch-plan-$slotId.err"`,
          `$sendOut = Invoke-OrcaCapture @('orchestration', 'send', '--environment', 'local', '--to', "dispatch:$r1DispatchId", '--from', 'reviewdock', '--type', 'handoff', '--subject', ${powershellSingleQuote(`[CR Plan R${round}] Pre-Fix Plan Confirmation`)}, '--body-file', $planSpec, '--json') $planOut $planErr`,
          '```'
        ].join('\n')
      : [
          '```sh',
          `[ ! -e ${shellSingleQuote(stopFile)} ] || exit 0`,
          '# Prefer reusing each confirmer\'s live session to preserve full review context:',
          `"$ORCA" orchestration send --environment local --to "dispatch:$R1_DISPATCH_ID" --from reviewdock --type handoff --subject ${shellSingleQuote(`[CR Plan R${round}] Pre-Fix Plan Confirmation`)} --body-file "${run.reportDir}/spec-plan-$SLOT_ID.md" --json >"${run.reportDir}/dispatch-plan-$SLOT_ID.out" 2>"${run.reportDir}/dispatch-plan-$SLOT_ID.err"`,
          '```'
        ].join('\n')
    const confirmerRuleLine = leadSlot
      ? `- **Required confirmer**: Lead Reviewer \`${leadSlot}\` ONLY (already curated all findings).`
      : '- **Required confirmer(s)**: EVERY active reviewer slot that raised at least 1 actionable High/Medium blocking finding (skip reviewers with 0 blocking findings).'

    if (requiresPreFixPlan) {
      sections.push(
        '## Step 2.8 — Pre-Fix Plan Negotiation & Reviewer Confirmation (MANDATORY Before Editing Code — Non-Reviewer Fixer)',
        [
          `Because YOU (\`${authorAgent}\`) are the **original session fixer** and NOT an independent reviewer, you MUST communicate your fix plan to the reviewer(s) and receive explicit structured confirmation **BEFORE editing any code or docs** (skip Step 2.8 ONLY if ZERO actionable High/Medium blockers remain, if \`round >= ${run.maxRounds}\`, or if you assess ALL blockers as false positives and submit \`skipped\` with zero code edits):`,
          confirmerRuleLine,
          `1. Check \`${stopFile}\` first. Atomically update \`${stateFile}\` with \`phase: "plan-confirming"\`, \`fixPlanPath: "${FIX_PLAN_FILENAME}"\`, \`fixPlanAttempt: 1\`, and \`fixPlanDispatches\`.`,
          `2. Atomically write \`${fixPlanPath}\` in ${reportLang} with line 1:`,
          `   \`<!-- reviewdock-fix-plan {"round":${round},"attempt":1,"fixer":"${authorAgent}","targetIssueIds":["RD-001"],"confirmers":[${leadSlot ? `"${leadSlot}"` : '"<proposerSlot>"'}]} -->\``,
          '   Include for EVERY blocking `RD-NNN` finding: root cause understanding, exact files & symbols to change, intended behavioral change & explicit non-goals/boundaries, verification tests to run, and (for any partial rejection) your counter-evidence.',
          `3. Write strictly **READ-ONLY** \`${run.reportDir}/spec-plan-<slotId>.md\` for each required confirmer instructing it to inspect \`${fixPlanPath}\`, \`${ledgerPath}\`, and relevant code (NEVER modify workspace files), and atomically write \`${run.reportDir}/${resolveFixPlanApprovalFileName('<slotId>')}\` containing a mandatory fenced \`reviewdock-fix-plan-approval\` JSON block:`,
          '```json',
          JSON.stringify({
            round,
            attempt: 1,
            reviewerSlotId: leadSlot ?? '<slotId>',
            decision: 'approved',
            summary: '<concise verdict on fix approach>',
            items: [
              { issueId: 'RD-001', decision: 'approved', note: '<optional specific guidance or required adjustment>' }
            ]
          }, null, 2),
          '```',
          '   Valid `decision` values: `"approved"` | `"revise"` | `"rejected"`. Any item-level `"rejected"` overrides overall to `"rejected"`; any item-level `"revise"` overrides `"approved"` to `"revise"`.',
          '4. Dispatch to required confirmer(s) (prefer live session reuse via `orchestration send`, clean fallback to `worker-start` preserving frozen Devin/Codex hooks; if 2+ Devin/Codex confirmers fall back to `worker-start` with distinct models/tiers, launch them serially):',
          planReuseSnippet,
          ...planFallbackLines,
          `5. Wait for \`worker_done\` (never poll/sleep), then synchronously verify confirmation via \`${checkFixPlanCmd}\`:`,
          `   - **\`status === "approved"\`**: ${keepSubReviewersOpen ? 'keep confirmer sessions open (`autoCloseCompletedSessions: false`)' : 'release settled confirmer worker(s) promptly via `orca orchestration worker-release --environment local --dispatch <dispatchId> --json`'}, then proceed to Step 3 code edits!`,
          `   - **\`status === "revise"\` and \`canRevise === true\` (\`attempt === 1\` of max \`${MAX_FIX_PLAN_ATTEMPTS}\`)**: revise \`${fixPlanPath}\` incorporating the reviewer feedback with \`"attempt":2\`, update \`${stateFile}\` (\`fixPlanAttempt: 2\`), re-send to the \`reviseSlots\` confirmer(s) via \`orchestration send\`, wait for \`worker_done\`, and re-run \`${checkFixPlanCmd}\`.`,
          `   - **\`status === "rejected"\`, \`status === "unparsed"\`, or still not \`approved\` at \`attempt >= ${MAX_FIX_PLAN_ATTEMPTS}\` (STRICT FAIL-CLOSED HALT)**: do **NOT** edit ANY project file! Release confirmer worker(s), atomically update \`${stateFile}\` with \`{"phase":"halted","decision":"halted","reason":"<exact rejection/unparsed reason>"}\`, and present both \`${fixPlanPath}\` and \`fix-plan-approval-*.md\` to the user for human decision.`
        ].join('\n')
      )
    }

    sections.push(
      isConversationScope
        ? '## Step 3 — Single-Author Design Revision, Convergence Lock & Circuit Breaker (Design-Only — Enabled)'
        : '## Step 3 — Single-Author Minimal Fix, Convergence Lock & Circuit Breaker (Enabled)',
      [
        isConversationScope
          ? `Design-only auto-revision mode is ENABLED under **Single-Author Convergence Rules** (original conversation agent \`${authorAgent}\` is the SOLE design author across ALL rounds; all reviewer workers stay strictly read-only in EVERY round; pre-fix meta-plan \`plan-confirming\` is skipped for design revisions):`
          : `Direct-fix & verification mode is ENABLED under **Single-Author Convergence Rules** (original conversation agent \`${authorAgent}\` is the SOLE code author across ALL rounds; all reviewer workers stay strictly read-only in EVERY round to prevent A↔B edit ping-pong; **NEVER edit workspace files until Step 2.8 returns \`status === "approved"\`**):`,
        ...(archTargetAwareDirective ? [archTargetAwareDirective] : []),
        '1. **High/Medium-Only Gate & Mandatory Decision Signal (Low/Info NEVER trigger fixes or another round)**:',
        '   - Triage all reports strictly against the Objective Severity Rubric. Discard false positives, style/refactoring preferences, and Low/Info nits (list Low/Info notes in your final summary without editing code).',
        `   - If reviewers flagged High/Medium findings but your triage determines ALL of them are false positives (so NO code edits are needed), you MUST STILL atomically update \`${stateFile}\` with \`{"phase":"skipped","decision":"skipped","reason":"<concise triage reason>"}\` (and/or write \`${authorFixSummaryPath}\` with line 1 \`<!-- reviewdock-fix-summary {"status":"skipped","filesChanged":0,"changedFiles":[],"reason":"<concise triage reason>"} -->\` OR \`${decisionFilePath}\` with \`{"decision":"skipped","reason":"<concise triage reason>","round":${round}}\`) — then STOP without opening another round, explain clearly ("I assessed these N blocking finding(s) as false positives because <rationale>; the final verdict awaits your confirmation"), NEVER self-declare a pass verdict, and quote the settled canonical verdict (\`NEEDS_SIGN_OFF\`) from ReviewDock's summary header.`,
        `   - If ZERO objective **High / Medium** blocking defects were reported at all, do NOT edit code or start another round for Low/Info items; update \`${stateFile}\` with \`phase: "completed"\` and quote the settled canonical verdict from ReviewDock's summary header.`,
        '2. **Oscillation & Conflict Circuit Breaker (Hard Stop + Mandatory Halted Signal for Human Decision)**:',
        `   - If reviewers directly contradict each other on how to fix the same file/design, OR if in Round \`R >= 2\` the count of blocking (**High + Medium**) findings did **not decrease** compared to Round \`R - 1\`, **HALT the auto-fix loop immediately**. Do NOT keep editing; atomically update \`${stateFile}\` with \`{"phase":"halted","decision":"halted","reason":"<conflict or non-convergence reason>"}\` (and/or write \`${authorFixSummaryPath}\` with line 1 \`<!-- reviewdock-fix-summary {"status":"halted","filesChanged":0,"changedFiles":[],"reason":"<conflict or non-convergence reason>"} -->\` OR \`${decisionFilePath}\` with \`{"decision":"halted","reason":"<conflict or non-convergence reason>","round":${round}}\`) and present the exact conflict or non-converging blockers to the user for human decision.`,
        `3. **Single-Author Minimal Surgical Fix (YOU — \`${authorAgent}\` — across ALL rounds)**:`,
        `   - Only when Round < ${run.maxRounds} and confirmed objective **High / Medium** findings remain (and the circuit breaker did not trip): fix them directly in the working tree yourself using the **minimal surgical patch** needed (no opportunistic refactoring of untouched code)${leadSlot ? ', strictly following Lead\'s prioritized `#1, #2, ...` `leadRank` / `priorityOrder` order (fixing root causes first, honoring `recommendedFix`, and skipping Lead-merged duplicates and Lead-pruned items)' : ''}. Never delegate code edits to background reviewer workers.`,
        '   - Run relevant build/typecheck/tests and never run `git commit`, `git push`, `git reset --hard`, or switch branches.',
        `   - Atomically write \`${authorFixSummaryPath}\` with line 1 \`<!-- reviewdock-fix-summary {"status":"fixed|skipped|halted|blocked","filesChanged":0,"changedFiles":["<workspace-relative path>"],"testsPassed":true,"reason":"<optional reason>"} -->\` AND a fenced \`reviewdock-dispositions\` JSON array (or inline \`dispositions\` field) giving an explicit per-item disposition for **every** blocking \`issueId\` from \`${FINDINGS_LEDGER_FILENAME}\`: \`[{"issueId":"RD-001","action":"accepted","reason":"Fixed guard"},{"issueId":"RD-002","action":"rejected","reason":"Guarded upstream","counterEvidence":"src/middleware.ts:15"}]\` (any omitted blocking \`issueId\` remains \`pending\` and is never silently dropped; honor any persisted \`actor === "user"\` decisions). Update \`${stateFile}\` with \`decision\`, \`phase\`, and \`fixSummaryPath\`.`,
        `4. **Round ${nextRound}+ Strict Regression-Only Verification, Partial-Rejection Dispute Adjudication (O12) & Per-Round Fix Summaries**:`,
        `   - Once \`${authorFixSummaryPath}\` is written and Round < ${run.maxRounds} (and ${stopFile} does not exist), create a new Round ${nextRound} report directory under \`${bucketDir}/<UTC-compact-timestamp>-r${nextRound}\` (e.g. \`${isWin ? `(Get-Date).ToUniversalTime().ToString('yyyyMMddTHHmmssZ')` : `$(date -u +%Y%m%dT%H%M%SZ)`}-r${nextRound}\`), update \`${stateFile}\` with \`phase: "verifying"\` and \`nextRoundDir\`, write \`<roundDir>/${COORDINATOR_STATE_FILENAME}\` with \`previousRunId: "${run.runId}"\`, write strictly read-only \`spec-<peer>.md\` for \`${effectiveVerifyReviewers.join(', ')}\` (including \`(Round ${nextRound} / ${run.maxRounds})\`, \`Project directory: ${run.workspacePath}\`, \`Expected reviewers: ${effectiveVerifyReviewers.join(', ')}\`, \`Previous run: ${run.runId}\`, referencing \`${authorFixSummaryPath}\`, \`${authorPatchPath}\`, and \`${ledgerPath}\`, listing EVERY fixed \`issueId\` for \`fixed|not_fixed|regressed\` verification AND — if you accepted/fixed some blockers while rejecting others — listing every author-rejected \`issueId\` with your reason and \`counterEvidence\` for independent \`upheld|withdrawn\` adjudication requiring verified \`evidence\` to withdraw, requiring a fenced \`reviewdock-verification\` JSON block so omitting it marks \`INCOMPLETE (missingVerification)\`, setting \`Baseline Review Scope\` to the uncommitted working-tree fixes${run.resolvedScopeSummary ? ` with initial baseline reference \`${run.resolvedScopeSummary}\`` : ''}, and explicitly including the **Round 2+ Convergence Lock**: verify ONLY whether prior High/Medium issues were fixed + adjudicate author-rejected disputes + check whether the patch introduced new objective High/Medium regressions; ${isFullRepo ? 'forbid re-scanning the entire repository, scope expansion, and style/design-preference blocking' : 'forbid scope expansion and style/design-preference blocking'}; Low/Info advisory only), then dispatch them in parallel via \`orca orchestration worker-start --worktree ${workerWorktreeArg}${keepOpenFlag}\` until clean, halted by the circuit breaker, or Round ${run.maxRounds}. After Round ${nextRound} reports arrive, synchronously run \`${prepareTriageCmd} --dir <roundDir> --prev ${quoteArg(run.reportDir)}\` to materialize Round ${nextRound}'s \`${FINDINGS_LEDGER_FILENAME}\`.`,
        `   - For Round 2 and every subsequent round \`<roundDir>\` (where \`R < ${run.maxRounds}\`): whenever you apply another fix or make a skip/halt triage decision after that round's reports land, you MUST ALSO atomically write \`<roundDir>/fix-summary-${authorAgent}.md\` (with \`changedFiles\` declared), \`<roundDir>/coordinator-decision.json\`, and \`<roundDir>/${COORDINATOR_STATE_FILENAME}\` inside that round's own directory so ReviewDock captures a dedicated per-round patch \`<roundDir>/fix-origin.patch\` for cross-round Undo / Reapply.`,
        ...(isIntraArchCross && !leadSlot
          ? [
              `   - **Round ${nextRound}.2 Intra-Round Peer Cross-Review (No Lead Selected)**: In Round ${nextRound} (and every subsequent Round \`R >= 2\` running with ≥2 reviewers and no Lead), AFTER all Round \`R.1\` \`*-review.md\` reports land and \`prepare-triage.mjs\` runs, update \`<roundDir>/${COORDINATOR_STATE_FILENAME}\` to \`phase: "cross-reviewing"\` with \`crossReviewDispatches\`, write strictly read-only \`<roundDir>/spec-cross-<slotId>.md\` referencing peers' Round \`R.1\` reports + \`<roundDir>/${FINDINGS_LEDGER_FILENAME}\` (enforcing O8 isolation and Round 2+ convergence lock, requiring \`reviewdock-cross-review\` with \`issueResolutions\`), dispatch in parallel via \`orchestration send\` (preferring live Round \`R.1\` session reuse; fallback \`worker-start\`), collect every \`<roundDir>/<slotId>-cross-review.md\`, and synchronously re-run \`${prepareTriageCmd} --dir <roundDir> --prev ${quoteArg(run.reportDir)}\` BEFORE settling or applying further revisions.`
            ]
          : [])
      ].join('\n')
    )
  } else if (hasAutoFix && plan.executor === 'reviewer') {
    const bucketDir = path.dirname(run.reportDir)
    const nextRound = Math.min(run.maxRounds, round + 1)
    const decisionFilePath = path.join(run.reportDir, 'coordinator-decision.json')
    const isReusedOrig = coordCtx ? Boolean(coordCtx.reusedExisting) : Boolean(run.coordinator?.reusedExisting)
    const keepOpenFlag = keepSubReviewersOpen ? ' --keep-open' : ''
    const isProposerSeq = isProposerSequentialFixPlan(plan)

    const buildFixerDispatchCmd = (slotId: ReviewerSlotId): {
      slotId: ReviewerSlotId
      baseAgent: AgentId
      displayLabel: string
      fixSpecPath: string
      fixSummaryPath: string
      fixDispatchOut: string
      fixPatchPath: string
      dispatchCmd: string
      capturePatchCmd: string
    } => {
      const baseAgent = baseAgentOf(slotId)
      const settings = launchSettings(slotId, config, catalog)
      const launchedItem = run.launched.find(x => slotKeyOf(x) === slotId)
      const sameBaseCount = originLineup.filter(s => baseAgentOf(s) === baseAgent).length
      const customLabel = isExtraSlotId(slotId) ? config.extraSlots?.[slotId]?.label : undefined
      const displayLabel =
        launchedItem?.displayLabel ||
        (sameBaseCount > 1
          ? formatSlotDisplayLabel(slotId, settings.model ? settings : undefined, catalog, originLineup, customLabel)
          : slotId)
      const fixSpecPath = path.join(run.reportDir, `spec-fix-${slotId}.md`)
      const fixSummaryPath = path.join(run.reportDir, `fix-summary-${slotId}.md`)
      const fixDispatchOut = path.join(run.reportDir, `dispatch-fix-${slotId}.out`)
      const fixPatchPath = path.join(run.reportDir, resolveFixPatchFileName('reviewer', slotId))
      const fixTaskTitle = `[CR Fix R${round}] ${run.project} (${sameBaseCount > 1 ? displayLabel : baseAgent})`
      const cliModelArgs = resolveOrchestrationModelEffortArgs(slotId, settings.model, settings.effort)
      let dispatchCmd: string
      if (isWin) {
        const psArgs: string[] = [
          `'orchestration'`, `'worker-start'`,
          `'--environment'`, `'local'`,
          `'--worktree'`, hasSeparateCoordinatorWorkspace ? powershellSingleQuote(targetWorktreeSelector) : `'current'`,
          `'--agent'`, powershellSingleQuote(baseAgent)
        ]
        if (cliModelArgs.model) {
          psArgs.push(`'--model'`, powershellSingleQuote(cliModelArgs.model))
          if (cliModelArgs.effort) psArgs.push(`'--effort'`, powershellSingleQuote(cliModelArgs.effort))
        }
        psArgs.push(
          `'--spec-file'`, powershellSingleQuote(fixSpecPath),
          `'--task-title'`, powershellSingleQuote(fixTaskTitle)
        )
        if (keepSubReviewersOpen) psArgs.push(`'--keep-open'`)
        psArgs.push(`'--json'`)
        dispatchCmd = `Invoke-OrcaCapture (@(${psArgs.join(', ')}) + $runArgs) ${powershellSingleQuote(fixDispatchOut)} ''`
      } else {
        const shParts = [
          `"$ORCA"`, 'orchestration', 'worker-start',
          '--environment', 'local',
          '--worktree', workerWorktreeArg,
          '--agent', baseAgent
        ]
        if (cliModelArgs.model) {
          shParts.push('--model', shellSingleQuote(cliModelArgs.model))
          if (cliModelArgs.effort) shParts.push('--effort', shellSingleQuote(cliModelArgs.effort))
        }
        shParts.push(
          '--spec-file', shellSingleQuote(fixSpecPath),
          '--task-title', shellSingleQuote(fixTaskTitle)
        )
        if (keepSubReviewersOpen) shParts.push('--keep-open')
        shParts.push('--json', '${RUN_ID:+--run} ${RUN_ID:+"$RUN_ID"}')
        dispatchCmd = `${shParts.join(' ')} >${shellSingleQuote(fixDispatchOut)}`
      }
      const capturePatchCmd = isWin
        ? `node ${powershellSingleQuote(prepareTriagePath)} --capture-patch ${powershellSingleQuote(slotId)}`
        : `node ${shellSingleQuote(prepareTriagePath)} --capture-patch ${shellSingleQuote(slotId)}`
      return {
        slotId,
        baseAgent,
        displayLabel,
        fixSpecPath,
        fixSummaryPath,
        fixDispatchOut,
        fixPatchPath,
        dispatchCmd,
        capturePatchCmd
      }
    }

    if (isProposerSeq) {
      const slotFixCommands = originLineup.map(slotId => buildFixerDispatchCmd(slotId))
      const slotTableLines = slotFixCommands.map(entry => {
        const devinNote = entry.baseAgent === 'devin' ? ' (Devin model bound via `agent.launch.before` hook on `spec-fix-' + entry.slotId + '.md`)' : ''
        return `- \`${entry.slotId}\` (${entry.displayLabel})${devinNote}: spec=\`${entry.fixSpecPath}\`, summary=\`${entry.fixSummaryPath}\`, patch=\`${entry.fixPatchPath}\`\n  - Launch: \`${entry.dispatchCmd}\`\n  - Capture isolated patch right after \`worker_done\`: \`${entry.capturePatchCmd}\``
      })
      const coordinatorGuard = isReusedOrig
        ? `**Coordinator Guardrail (Original Conversation Read-Only)**: Because \`fixWithReviewer\` is enabled, YOU (the original conversation) act **strictly as orchestrator** — do **NOT** edit project workspace files directly yourself! Dispatch ONLY reviewer slots that own actionable blocking findings in \`proposerFixQueue\`, strictly **one slot at a time (sequentially)**.`
        : `**Proposer-Owned Sequential Self-Fix**: Never lock slot #1 unconditionally and NEVER allow multiple reviewers to edit the worktree concurrently. Dispatch ONLY reviewer slots that own actionable blocking findings in \`proposerFixQueue\`, strictly **one slot at a time (sequentially)**.`
      const releaseFixerLine = keepSubReviewersOpen
        ? '   - Because `autoCloseCompletedSessions` is disabled, keep finished fixer sessions open (do NOT call `worker-release`).'
        : isWin
          ? '   - Once each fixer has settled (`worker_done`), release it promptly via `& $orca orchestration worker-release --environment local --dispatch <fixDispatchId> --json`.'
          : '   - Once each fixer has settled (`worker_done`), release it promptly via `"$ORCA" orchestration worker-release --environment local --dispatch <fixDispatchId> --json`.'
      sections.push(
        `## Step 3 — Proposer-Owned Sequential Self-Fix, Convergence Lock & Circuit Breaker (Enabled)`,
        [
          coordinatorGuard,
          ...(archTargetAwareDirective ? [archTargetAwareDirective] : []),
          '1. **Proposer Ownership Queue (`proposerFixQueue`) & High/Medium-Only Gate (Low/Info NEVER trigger fixes)**:',
          `   - Read \`proposerFixQueue\` directly from the JSON output of \`${prepareTriageCmd}\` (also persisted in \`${ledgerPath}\`).`,
          `   - Ownership rules (computed deterministically over configured slot order \`${originLineup.join(', ')}\`):`,
          '     - Only actionable unresolved **High / Medium** blocking findings enter the queue (Low/Info, already-resolved, deferred, and user-rejected / accepted-risk findings are excluded; always honor persisted `actor === "user"` panel triage decisions).',
          '     - Each eligible blocking finding is owned by ONLY its **first proposing reviewer slot** in configured slot order — consensus / shared findings reported by multiple reviewers are owned ONLY by the first proposer so no finding is fixed twice.',
          '     - Reviewer slots with **0 owned blocking findings** MUST NOT execute a fix step (skip them completely).',
          `   - If \`proposerFixQueue\` is empty (zero actionable High/Medium blockers), do NOT launch any fixer or open another round; update \`${stateFile}\` with \`phase: "completed"\` and quote the settled canonical verdict from ReviewDock's summary header.`,
          '2. **Oscillation & Conflict Circuit Breaker**:',
          `   - If reviewers directly contradict each other on the same file/design OR in Round \`R >= 2\` blocking findings did not decrease vs Round \`R - 1\`, **HALT immediately**, atomically write \`{"phase":"halted","decision":"halted","reason":"<reason>"}\` to \`${stateFile}\` / \`${decisionFilePath}\`, and escalate to the user.`,
          '3. **Strict Sequential Execution (One Fixing Reviewer Slot At A Time — NEVER Concurrent)**:',
          `   - Only when Round < ${run.maxRounds} and \`proposerFixQueue\` is non-empty: iterate through \`proposerFixQueue\` strictly **in order, one slot at a time**. NEVER launch fixer \`i + 1\` until fixer \`i\` has sent \`worker_done\`, written \`fix-summary-<slotId>.md\`, and had its incremental patch captured!`,
          `   - Before launching EACH fixing slot \`<slotId>\`: check \`${stopFile}\` (if it exists, stop immediately without launching remaining fixers), update \`${stateFile}\` with \`{"phase":"fixing","activeFixSlot":"<slotId>","fixQueue":[...],"fixDispatches":[...]}\`, and atomically write a scoped fix spec to \`<reportDir>/spec-fix-<slotId>.md\` instructing \`<slotId>\` to:`,
          '     - Fix **ONLY** its own listed `RD-NNN` blocking findings in the exact ordered sequence from `proposerFixQueue` (Lead\'s prioritized `#1, #2, ...` `leadRank` order when Lead curation ran; include each owned finding’s `issueId`, `leadRank`, severity, file, line, title, detail, `leadRecommendedFix`, and evidence);',
          '     - **Inspect the current workspace state first** (an earlier fixer in this round may have already modified files);',
          '     - Apply minimal surgical fixes ONLY for its owned `RD-NNN` findings without reverting valid edits made by earlier fixers in this round;',
          '     - Run relevant checks/tests; NEVER run `git commit`, `git push`, `git reset --hard`, or switch branches;',
          '     - Atomically write `<reportDir>/fix-summary-<slotId>.md` with line 1 `<!-- reviewdock-fix-summary {"status":"fixed|skipped|halted|blocked","filesChanged":0,"changedFiles":["<workspace-relative path>"],"testsPassed":true,"reason":"<optional reason>"} -->` plus fenced `reviewdock-dispositions` covering ONLY its owned `RD-NNN` issueIds (`accepted` or `rejected` with `reason` & `counterEvidence`), honestly reporting fixed vs skipped/disputed items; then send `worker_done`.',
          '   - Immediately after fixer `<slotId>` finishes and writes `fix-summary-<slotId>.md`, synchronously run its `--capture-patch <slotId>` command below so ReviewDock captures an isolated per-slot incremental patch (`fix-reviewer-<slotId>.patch`) before the next fixer edits the worktree.',
          releaseFixerLine,
          '   - If a fixer reports `status: "halted"` or `status: "blocked"`, stop the remaining fix queue, record the decision in `coordinator-state.json`, and escalate to the user. If ALL fixers in the queue report `status: "skipped"` (false positives, zero code edits), stop without opening Round 2 and let ReviewDock settle `NEEDS_SIGN_OFF`.',
          '   - **Per-Slot Fixer Commands (Frozen Models & Isolated Specs/Patches)**:',
          ...slotTableLines,
          `4. **Round ${nextRound}+ Strict Regression-Only Verification & Dispute Adjudication**:`,
          `   - Once the sequential fix queue finishes with at least one fixer applying fixes (\`status: "fixed"\`) and Round < ${run.maxRounds} (and \`${stopFile}\` does not exist):`,
          `     - Choose Round ${nextRound} verification reviewer(s) from \`${originLineup.join(', ')}\`: if one or more reviewer slots did **not** apply fixes in this round, dispatch those independent non-fixing peer reviewer(s); if all slots applied fixes, dispatch the full reviewer roster (\`${originLineup.join(', ')}\`) for mutual cross-review.`,
          `     - Create \`${bucketDir}/<UTC-compact-timestamp>-r${nextRound}\`, update \`${stateFile}\` with \`phase: "verifying"\` and \`nextRoundDir\`, write \`<roundDir>/${COORDINATOR_STATE_FILENAME}\` with \`previousRunId: "${run.runId}"\`, write strictly read-only verification specs referencing ALL completed \`fix-summary-<slotId>.md\`, ALL captured \`fix-reviewer-<slotId>.patch\`, and \`${ledgerPath}\` (listing EVERY fixed \`issueId\` and any rejected \`issueId\` with reason & \`counterEvidence\` and requiring a fenced \`reviewdock-verification\` JSON block under the **Round 2+ Convergence Lock**), and dispatch them in parallel via \`orca orchestration worker-start --worktree ${workerWorktreeArg}${keepOpenFlag}\`. After Round ${nextRound} reports land, run \`${prepareTriageCmd} --dir <roundDir> --prev ${quoteArg(run.reportDir)}\`.`,
          ...(isIntraArchCross && !leadSlot
            ? [
                `     - **Round ${nextRound}.2 Intra-Round Peer Cross-Review (No Lead Selected)**: When Round ${nextRound} runs with ≥2 verification reviewers and no Lead, after Round ${nextRound}.1 reports land and \`prepare-triage.mjs\` finishes, update \`<roundDir>/${COORDINATOR_STATE_FILENAME}\` to \`phase: "cross-reviewing"\` with \`crossReviewDispatches\`, write strictly read-only \`<roundDir>/spec-cross-<slotId>.md\` referencing peers' Round ${nextRound}.1 reports + \`<roundDir>/${FINDINGS_LEDGER_FILENAME}\` (enforcing O8 isolation and Round 2+ convergence lock, requiring \`reviewdock-cross-review\` with \`issueResolutions\`), dispatch in parallel via \`orchestration send\` (preferring live Round ${nextRound}.1 session reuse; fallback \`worker-start\`), collect every \`<roundDir>/<slotId>-cross-review.md\`, and re-run \`${prepareTriageCmd} --dir <roundDir> --prev ${quoteArg(run.reportDir)}\` before settling.`
              ]
            : [])
        ].join('\n')
      )
    } else {
      const fixerSlot: ReviewerSlotId = plan.slotId || plan.agent || originLineup[0]
      const cmdInfo = buildFixerDispatchCmd(fixerSlot)
      const coordinatorGuard = isReusedOrig
        ? `**Coordinator Guardrail (Original Conversation Read-Only)**: Because \`fixWithReviewer\` is enabled, YOU (the original conversation) act **strictly as orchestrator** — do **NOT** edit project workspace files directly yourself! Delegate confirmed High/Medium fixes exclusively to reviewer slot \`${fixerSlot}\` via \`${cmdInfo.dispatchCmd}\`.`
        : `**Reviewer Fixer**: \`${fixerSlot}\` owns fixing confirmed High/Medium findings; never allow concurrent edits to the worktree.`
      const verifyClause =
        effectiveVerifyReviewers.length > 0
          ? [
              `4. **Round ${nextRound}+ Strict Peer Regression Verification & Dispute Adjudication (Excluding Fixer \`${fixerSlot}\`)**:`,
              `   - Once \`${cmdInfo.fixSummaryPath}\` is written and Round < ${run.maxRounds} (and ${stopFile} does not exist), create a new Round ${nextRound} report directory under \`${bucketDir}/<UTC-compact-timestamp>-r${nextRound}\`, update \`${stateFile}\` with \`phase: "verifying"\` and \`nextRoundDir\`, write \`<roundDir>/${COORDINATOR_STATE_FILENAME}\` with \`previousRunId: "${run.runId}"\`, and dispatch strictly read-only regression verification ONLY to peer reviewer(s) \`${effectiveVerifyReviewers.join(', ')}\` (never letting \`${fixerSlot}\` verify its own patch), referencing \`${cmdInfo.fixSummaryPath}\`, \`${cmdInfo.fixPatchPath}\`, and \`${ledgerPath}\`, listing EVERY fixed \`issueId\` and any rejected \`issueId\` (with reason & \`counterEvidence\`) and requiring a fenced \`reviewdock-verification\` JSON block (\`fixed|not_fixed|regressed\` and \`upheld|withdrawn\` with verified \`evidence\`), with the **Round 2+ Convergence Lock** until clean, halted by the circuit breaker, or Round ${run.maxRounds}. After Round ${nextRound} reports land, run \`${prepareTriageCmd} --dir <roundDir> --prev ${quoteArg(run.reportDir)}\`.`
            ]
          : [
              `4. **Single-Reviewer Self-Fix Closure (No Independent Peer Re-Review)**:`,
              `   - There are no other independent peer reviewers in this lineup (\`hasIndependentReReview: false\`). Once \`${fixerSlot}\` applies minimal surgical fixes for its own blocking findings, runs tests, self-checks its net diff, writes \`${cmdInfo.fixSummaryPath}\`, and you capture its isolated patch via \`${cmdInfo.capturePatchCmd}\`, update \`${stateFile}\` with \`phase: "completed"\` and report the final result without spawning another review round — explicitly stating: **Fix was not independently re-verified (single-reviewer fix mode).**`
            ]
      sections.push(
        `## Step 3 — ${plan.hasIndependentReReview ? `Dedicated Reviewer Fix (\`${fixerSlot}\`)` : `Single-Reviewer Self-Fix (\`${fixerSlot}\`)`}, Convergence Lock & Circuit Breaker (Enabled)`,
        [
          coordinatorGuard,
          ...(archTargetAwareDirective ? [archTargetAwareDirective] : []),
          '1. **High/Medium-Only Gate & Mandatory Decision Signal (Low/Info NEVER trigger fixes or another round)**:',
          '   - Triage all reports strictly against the Objective Severity Rubric. Discard false positives, style/refactoring preferences, and Low/Info nits.',
          `   - If all flagged High/Medium items are false positives, atomically update \`${stateFile}\` with \`{"phase":"skipped","decision":"skipped","reason":"<concise triage reason>"}\` (and/or \`${cmdInfo.fixSummaryPath}\` / \`${decisionFilePath}\`), STOP without opening another round, explain clearly ("Assessed these N blocking finding(s) as false positives because <rationale>; the final verdict awaits your confirmation"), NEVER self-declare a pass verdict, and quote the settled canonical verdict (\`NEEDS_SIGN_OFF\`) from ReviewDock's summary header.`,
          `   - If ZERO objective **High / Medium** blocking defects were reported, do NOT edit code or open another round; update \`${stateFile}\` with \`phase: "completed"\` and quote the settled canonical verdict from ReviewDock's summary header.`,
          '2. **Oscillation & Conflict Circuit Breaker**:',
          `   - If reviewers contradict each other OR in Round \`R >= 2\` blocking findings did not decrease vs Round \`R - 1\`, **HALT immediately**, write \`halted\` to \`${stateFile}\` / \`${decisionFilePath}\`, and escalate to the user.`,
          `3. **Reviewer Minimal Surgical Fix (\`${fixerSlot}\`)**:`,
          `   - Only when ${plan.hasIndependentReReview ? `Round < ${run.maxRounds} and ` : ''}confirmed objective **High / Medium** findings remain (honoring any persisted \`actor === "user"\` decisions in \`${FINDINGS_LEDGER_FILENAME}\`): write \`${cmdInfo.fixSpecPath}\` listing the blocking \`RD-NNN\` findings, dispatch \`${fixerSlot}\` via \`${cmdInfo.dispatchCmd}\`, have it apply minimal surgical patches, run relevant tests, never run \`git commit\` / \`git push\` / \`git reset --hard\`, and atomically write \`${cmdInfo.fixSummaryPath}\` with line 1 \`<!-- reviewdock-fix-summary {"status":"fixed|skipped|halted|blocked","filesChanged":0,"changedFiles":["<workspace-relative path>"],"testsPassed":true,"reason":"<optional reason>"} -->\` plus per-item \`reviewdock-dispositions\` covering every blocking \`issueId\` (\`accepted\` or \`rejected\` with \`reason\` & \`counterEvidence\`), then capture \`${cmdInfo.fixPatchPath}\` via \`${cmdInfo.capturePatchCmd}\`.`,
          ...verifyClause
        ].join('\n')
      )
    }
  }

  const summaryDocFile = path.join(run.reportDir, 'review-summary.md')
  const multiRoundPossible = hasAutoFix && round < effectiveMaxRounds
  sections.push(
    '## Single Source of Truth For Final Verdict (`review-summary.md`)',
    [
      multiRoundPossible
        ? `- Do **NOT** invent or self-declare a final gate verdict. Submit your findings/disposition/rationale, then read line 1 of the **final round's** \`review-summary.md\` (\`<!-- reviewdock-run-summary {...} -->\`) — i.e., \`${summaryDocFile}\` if the run finishes in Round ${round}, or \`<finalRoundDir>/review-summary.md\` if you opened a follow-up Round 2+ directory — and quote its \`verdict\` verbatim.`
        : `- Do **NOT** invent or self-declare a final gate verdict. Submit your findings/disposition/rationale, then read line 1 of \`${summaryDocFile}\` (\`<!-- reviewdock-run-summary {...} -->\`) and quote its \`verdict\` verbatim.`,
      multiRoundPossible
        ? `- Verify \`runId\`, \`round\`, and \`final === true\` match that **final round** (\`runId === "${run.runId}"\` and \`round === ${round}\` if staying in Round ${round}, or \`runId === "<finalRoundDirName>"\` and \`round === <finalRound>\` when a follow-up round ran — never quote Round ${round}'s superseded summary after Round 2+ completes). If you just wrote \`coordinator-state.json\`, \`coordinator-decision.json\`, or a fix summary in that final round directory at timestamp \`T\`, also verify \`reconciledCoordinatorUpdatedAt >= T\` (or that \`handoffPhase\` matches your submitted decision) so you never quote a stale pre-triage verdict.`
        : `- Verify \`runId === "${run.runId}"\`, \`round === ${round}\`, and \`final === true\`. If you just wrote \`coordinator-state.json\`, \`coordinator-decision.json\`, or a fix summary at timestamp \`T\`, also verify \`reconciledCoordinatorUpdatedAt >= T\` (or that \`handoffPhase\` matches your submitted decision) so you never quote a stale pre-triage verdict.`,
      '- If the summary file is missing, `runId`/`round` does not match, `final` is `false`, or `reconciledCoordinatorUpdatedAt` has not yet caught up: re-read up to 12 times (5 seconds apart). If still unsettled after retries, report that ReviewDock has not finalized yet and defer to the ReviewDock panel — never report a self-declared pass verdict.',
      ...(!isArchitecture && (hasAutoFix || round >= 2)
        ? ['- When reporting a convergence-locked re-review pass (Round 2+), explicitly state what was verified: when a findings ledger is present, report `"Verified n / N blocking findings; full scope was not re-reviewed"` (otherwise `"Regression check passed: verified N blocking finding(s) from the previous round; full scope was not re-reviewed"`) rather than presenting it as a fresh full-scope pass.']
        : [])
    ].join('\n'),
    docStr.coordFinalHeading,
    isArchitecture
      ? docStr.coordArchFinalBody(
          multiRoundPossible ? `<finalRoundDir>/architecture-brief.md` : archBriefFile,
          multiRoundPossible ? `<finalRoundDir>/review-summary.md` : summaryDocFile
        )
      : docStr.coordFinalBody(hasAutoFix, summaryDocFile)
  )

  return sections.join('\n\n') + '\n'
}

/**
 * Coordinator brief for manual read-only next-round continuation (`cr.continueNextRound`)
 * across BOTH Code Mode and Architecture Mode (non-Bot-Home — including read-only re-review
 * of manual user edits after a writable `autoFix = true` run settled/halted).
 *
 * Security: `ownerNotesPath` is referenced strictly as a file path on disk — raw owner note
 * text is NEVER interpolated into shell command strings or CLI arguments.
 */
export function buildReadOnlyContinuationCoordinatorSpecMarkdown(
  run: Run,
  config: CrConfig,
  catalog: CrCatalog,
  uiLocale: SupportedUiLocale = 'en',
  options: {
    fromRound: number
    fromMaxRounds: number
    nextRound: number
    newMaxRounds: number
    roundDir: string
    previousLedgerPath: string
    previousReportPaths: readonly string[]
    ownerNotesPath?: string
    resolvedScopeSummary?: string
    regressionLock?: boolean
    reusedExisting: boolean
    coordinatorAgent?: AgentId
    platform?: NodeJS.Platform
  }
): string {
  const isWin = (options.platform ?? process.platform) === 'win32'
  const reportLang = REPORT_LANGUAGE_NAMES[uiLocale] ?? REPORT_LANGUAGE_NAMES.en
  const docStr = reviewDocStrings(uiLocale)
  const isArchitecture = run.reviewMode === 'architecture'
  const isDesignRun = isDesignProposalRun(run)
  const nextRound = options.nextRound
  const newMaxRounds = options.newMaxRounds
  const roundDir = options.roundDir
  const stopFile = path.join(run.reportDir, 'stop-requested.json')
  const stateFile = path.join(run.reportDir, COORDINATOR_STATE_FILENAME)
  const ledgerPath = path.join(run.reportDir, FINDINGS_LEDGER_FILENAME)
  const prepareTriagePath = path.join(run.reportDir, PREPARE_TRIAGE_SCRIPT_FILENAME)
  const runMetaFile = path.join(roundDir, 'orchestration-run.json')
  const summaryDocFile = path.join(run.reportDir, 'review-summary.md')
  const archBriefFile = path.join(roundDir, 'architecture-brief.md')
  const keepSubReviewersOpen = run.autoCloseCompletedSessions === false
  const hasSeparateCoordinatorWorkspace = Boolean(
    run.coordinatorWorkspaceId &&
    run.coordinatorWorkspacePath &&
    !sameLocalWorkspacePath(run.coordinatorWorkspacePath, run.workspacePath)
  )
  const targetWorktreeSelector = toWorktreeSelector(run.workspaceId)
  const workerWorktreeArg = hasSeparateCoordinatorWorkspace ? shellSingleQuote(targetWorktreeSelector) : 'current'
  const originLineup = run.originReviewers && run.originReviewers.length > 0 ? run.originReviewers : run.expected
  const leadSlot = isLeadConfirmationEnabled(run) ? run.leadReviewer : undefined
  const isIntraArchCross = isIntraRoundArchCrossReviewEnabled({
    ...run,
    dispatchMode: 'orchestrated',
    expected: originLineup,
    leadReviewer: leadSlot
  })
  const sameBaseCounts = new Map<AgentId, number>()
  for (const item of run.launched) sameBaseCounts.set(item.agent, (sameBaseCounts.get(item.agent) ?? 0) + 1)

  const resolveSlotSettings = (slotId: ReviewerSlotId): LaunchSettings => {
    const item = run.launched.find(x => slotKeyOf(x) === slotId)
    if (item && item.effective && Object.keys(item.effective).length > 0) return item.effective
    return launchSettings(slotId, config, catalog)
  }

  const resolveSlotDisplay = (slotId: ReviewerSlotId): string => {
    const item = run.launched.find(x => slotKeyOf(x) === slotId)
    if (item?.displayLabel) return item.displayLabel
    const baseAgent = baseAgentOf(slotId)
    const sameBase = (sameBaseCounts.get(baseAgent) ?? 1) > 1
    const eff = resolveSlotSettings(slotId)
    return sameBase ? formatSlotDisplayLabel(slotId, eff.model ? eff : undefined, catalog, originLineup) : slotId
  }

  const buildWorkerDispatchLine = (opts: {
    slotId: ReviewerSlotId
    specPath: string
    outPath: string
    errPath: string
    taskTitle: string
    parallelVar?: string
  }): string => {
    const baseAgent = baseAgentOf(opts.slotId)
    const eff = resolveSlotSettings(opts.slotId)
    const cliModelArgs = resolveOrchestrationModelEffortArgs(opts.slotId, eff.model, eff.effort)
    if (isWin) {
      const psArgs: string[] = [
        `'orchestration'`, `'worker-start'`,
        `'--environment'`, `'local'`,
        `'--worktree'`, hasSeparateCoordinatorWorkspace ? powershellSingleQuote(targetWorktreeSelector) : `'current'`,
        `'--agent'`, powershellSingleQuote(baseAgent)
      ]
      if (cliModelArgs.model) {
        psArgs.push(`'--model'`, powershellSingleQuote(cliModelArgs.model))
        if (cliModelArgs.effort) psArgs.push(`'--effort'`, powershellSingleQuote(cliModelArgs.effort))
      }
      psArgs.push(
        `'--spec-file'`, powershellSingleQuote(opts.specPath),
        `'--task-title'`, powershellSingleQuote(opts.taskTitle)
      )
      if (keepSubReviewersOpen) psArgs.push(`'--keep-open'`)
      psArgs.push(`'--json'`)
      return `if (-not (Test-Path -LiteralPath ${powershellSingleQuote(stopFile)})) { Invoke-OrcaCapture (@(${psArgs.join(', ')}) + $runArgs) ${powershellSingleQuote(opts.outPath)} ${powershellSingleQuote(opts.errPath)} | Out-Null }`
    }
    const shParts = [
      `"$ORCA"`, 'orchestration', 'worker-start',
      '--environment', 'local',
      '--worktree', workerWorktreeArg,
      '--agent', baseAgent
    ]
    if (cliModelArgs.model) {
      shParts.push('--model', shellSingleQuote(cliModelArgs.model))
      if (cliModelArgs.effort) shParts.push('--effort', shellSingleQuote(cliModelArgs.effort))
    }
    shParts.push(
      '--spec-file', shellSingleQuote(opts.specPath),
      '--task-title', shellSingleQuote(opts.taskTitle)
    )
    if (keepSubReviewersOpen) shParts.push('--keep-open')
    shParts.push('--json', '${RUN_ID:+--run} ${RUN_ID:+"$RUN_ID"}')
    const baseCmd = `[ ! -e ${shellSingleQuote(stopFile)} ] && ${shParts.join(' ')} >${shellSingleQuote(opts.outPath)} 2>${shellSingleQuote(opts.errPath)}`
    return opts.parallelVar ? `${baseCmd} & ${opts.parallelVar}=$!` : baseCmd
  }

  const devinDistinctModels = new Set(
    run.launched
      .filter(i => i.agent === 'devin')
      .map(i => (resolveSlotSettings(slotKeyOf(i)).model || '__default__'))
  )
  const staggerDevinLaunches = devinDistinctModels.size >= 2
  const codexDistinctTiers = new Set(
    run.launched
      .filter(i => i.agent === 'codex')
      .map(i => resolveSlotSettings(slotKeyOf(i)).serviceTier || '__default__')
  )
  const staggerCodexLaunches = codexDistinctTiers.size >= 2

  const parallelReviewCmds: string[] = []
  const sequentialReviewCmds: string[] = []
  const waitVars: string[] = []
  const winReviewCmds: string[] = []
  const reviewerRows: string[] = []

  run.launched.forEach((item, idx) => {
    const slotId = slotKeyOf(item)
    const displayLabel = resolveSlotDisplay(slotId)
    const eff = resolveSlotSettings(slotId)
    const specPath = path.join(roundDir, `spec-${slotId}.md`)
    const reportPath = path.join(roundDir, `${slotId}-review.md`)
    const outPath = path.join(roundDir, `dispatch-${slotId}.out`)
    const errPath = path.join(roundDir, `dispatch-${slotId}.err`)
    const sameBase = (sameBaseCounts.get(item.agent) ?? 1) > 1
    const taskTitle = `[CR R${nextRound}] ${sanitizeInlineRepoValue(run.project, 80) || 'project'} (${sameBase ? displayLabel : item.agent})`
    const modelNote = eff.model
      ? `model=\`${eff.model}\`${eff.effort ? `, effort=\`${eff.effort}\`` : ''}${eff.serviceTier ? `, service_tier=\`${eff.serviceTier}\`` : ''}`
      : 'client default'
    const hookNote = item.agent === 'devin'
      ? ' · Devin `DEVIN_MODEL` bound via active-run hook'
      : item.agent === 'codex' && eff.serviceTier
        ? ` · Codex \`service_tier=${eff.serviceTier}\` bound via active-run hook`
        : ''
    reviewerRows.push(`- \`${slotId}\` (${displayLabel}): ${modelNote}${hookNote} → spec=\`${specPath}\`, report=\`${reportPath}\``)

    if (isWin) {
      winReviewCmds.push(buildWorkerDispatchLine({ slotId, specPath, outPath, errPath, taskTitle }))
    } else if ((staggerDevinLaunches && item.agent === 'devin') || (staggerCodexLaunches && item.agent === 'codex')) {
      sequentialReviewCmds.push(buildWorkerDispatchLine({ slotId, specPath, outPath, errPath, taskTitle }))
    } else {
      const pVar = `p${idx + 1}`
      waitVars.push(`"$${pVar}"`)
      parallelReviewCmds.push(buildWorkerDispatchLine({ slotId, specPath, outPath, errPath, taskTitle, parallelVar: pVar }))
    }
  })

  const objective = `[CR R${nextRound}/${newMaxRounds}] ${sanitizeInlineRepoValue(run.project, 80) || 'project'}`
  const prepareTriageMergeCmd = isWin
    ? `node ${powershellSingleQuote(prepareTriagePath)} --dir ${powershellSingleQuote(run.reportDir)} --round-dir ${powershellSingleQuote(roundDir)} --prev ${powershellSingleQuote(options.previousLedgerPath)}`
    : `node ${shellSingleQuote(prepareTriagePath)} --dir ${shellSingleQuote(run.reportDir)} --round-dir ${shellSingleQuote(roundDir)} --prev ${shellSingleQuote(options.previousLedgerPath)}`
  const applyLeadCmd = isWin
    ? `node ${powershellSingleQuote(prepareTriagePath)} --dir ${powershellSingleQuote(run.reportDir)} --round-dir ${powershellSingleQuote(roundDir)} --apply-lead`
    : `node ${shellSingleQuote(prepareTriagePath)} --dir ${shellSingleQuote(run.reportDir)} --round-dir ${shellSingleQuote(roundDir)} --apply-lead`

  const prevReportListLines = options.previousReportPaths.length > 0
    ? options.previousReportPaths.map(p => `- \`${p}\``)
    : [`- Previous round reports in \`${run.reportDir}\``]

  const sections: string[] = [
    `# ReviewDock Read-Only Continuation Brief — Round ${nextRound} / ${newMaxRounds}`,
    isArchitecture
      ? `Review mode: architecture (read-only manual continuation — ${isIntraArchCross ? `Round ${nextRound}.1 independent → ${nextRound}.2 peer cross-review` : 'independent'}${leadSlot ? ` → ${nextRound}.3 Lead curation` : ''}, then pause)`
      : `Review mode: code (read-only manual continuation — Round ${nextRound} independent${leadSlot ? ' → Lead curation' : ''}, then pause)`,
    `Project directory: ${run.workspacePath}`,
    `Run directory (shared in-place): ${run.reportDir}`,
    `Continuation round artifact directory: ${roundDir}`,
    `Authoritative shared findings ledger: ${ledgerPath}`,
    ...(options.ownerNotesPath ? [`Owner supplementary notes file (authoritative): ${options.ownerNotesPath}`] : []),
    ...(options.resolvedScopeSummary ? [`Refreshed workspace scope snapshot: ${options.resolvedScopeSummary}`] : []),
    `Report language: ${reportLang}`,
    `Before starting reviewers${isIntraArchCross ? ', peer cross-review,' : ''} or Lead confirmation, check \`${stopFile}\`. If it exists, stop immediately.`,
    '## Hard Read-Only & Continuity Rules',
    [
      '- **STRICTLY READ-ONLY (NO FIX PHASE)**: Do **NOT** modify, create, or delete any project files in the workspace, do **NOT** apply patches, do **NOT** enter `phase: "fixing"`, and do **NOT** run `git commit`, `git push`, `git checkout`, or `git reset`. Honor the owner\'s manual edits cleanly.',
      `- **PAUSE AFTER ROUND ${nextRound} / ${newMaxRounds}**: Complete strictly ONE read-only Round ${nextRound}, then **PAUSE & STOP** so the owner can inspect results and optionally continue again!`,
      `- **Shared Ledger & Prior History**: Keep all stable \`RD-NNN\` IDs, user per-finding triage decisions (\`actor === "user"\`), and prior rounds' reports & \`fix-*.patch\` snapshots intact. Previous ledger snapshot: \`${options.previousLedgerPath}\`.`,
      ...(options.regressionLock
        ? [
            `- **Round 2+ Regression Convergence Lock**: Reviewers verify ONLY (a) whether remaining High/Medium blocking findings from Round ${options.fromRound} are resolved by the owner's manual edits (reporting per-issue status in \`reviewdock-verification\`), and (b) whether the manual edits introduced any new objective High/Medium regressions — **NO full baseline rescan**!`
          ]
        : []),
      ...(options.ownerNotesPath
        ? [`- **Owner Supplementary Notes**: Read \`${options.ownerNotesPath}\` from disk (also referenced inside every reviewer spec) and treat the owner's constraints, answers, or manual-change notes as authoritative guidance for Round ${nextRound}.`]
        : ['- **Refreshed Workspace State**: Inspect the current workspace diff/files cleanly so any manual edits the owner made while paused are reflected in Round ' + nextRound + '.'])
    ].join('\n'),
    '## Prior Round Reports (Context)',
    prevReportListLines.join('\n'),
    `## Step 1 — Dispatch Round ${nextRound} Independent Reviewers In Parallel`,
    [
      `Specs are already prepared inside \`${roundDir}\` (strictly read-only, referencing refreshed workspace scope${options.ownerNotesPath ? ` and \`${options.ownerNotesPath}\`` : ''}, with strict O8 intra-round isolation).`,
      'Frozen Reviewer Roster (Do NOT Substitute):',
      ...reviewerRows,
      `Update \`${stateFile}\` with \`phase: "collecting"\`, \`round: ${nextRound}\`, \`maxRounds: ${newMaxRounds}\`, \`dispatches\`, and dispatch in parallel:`,
      ...(isWin
        ? [
            '```powershell',
            `$orca = if ($env:ORCA_CLI_COMMAND) { $env:ORCA_CLI_COMMAND } else { 'orca' }`,
            '$utf8 = [System.Text.UTF8Encoding]::new($false)',
            'function Invoke-OrcaCapture([string[]]$CmdArgs, [string]$OutFile, [string]$ErrFile) {',
            '  $errLines = @(); $outLines = @()',
            '  & $orca @CmdArgs 2>&1 | ForEach-Object { if ($_ -is [System.Management.Automation.ErrorRecord]) { $errLines += $_.ToString() } else { $outLines += $_.ToString() } }',
            '  $outText = ($outLines -join "`n")',
            '  [System.IO.File]::WriteAllText($OutFile, $outText, $utf8)',
            '  if ($ErrFile) { [System.IO.File]::WriteAllText($ErrFile, ($errLines -join "`n"), $utf8) }',
            '  return $outText',
            '}',
            `if (Test-Path -LiteralPath ${powershellSingleQuote(stopFile)}) { return }`,
            `$runJson = Invoke-OrcaCapture @('orchestration', 'run-create', '--environment', 'local', '--objective', ${powershellSingleQuote(objective)}, '--json') ${powershellSingleQuote(runMetaFile)} ''`,
            '$runMeta = try { $runJson | ConvertFrom-Json } catch { $null }',
            '$runId = if ($runMeta -and $runMeta.result -and $runMeta.result.runId) { $runMeta.result.runId } elseif ($runMeta -and $runMeta.result -and $runMeta.result.id) { $runMeta.result.id } elseif ($runMeta -and $runMeta.runId) { $runMeta.runId } elseif ($runMeta -and $runMeta.id) { $runMeta.id } else { "" }',
            '$runArgs = if ($runId) { @(\'--run\', "$runId") } else { @() }',
            ...winReviewCmds,
            '```'
          ]
        : [
            '```sh',
            'ORCA="${ORCA_CLI_COMMAND:-orca}"',
            `[ ! -e ${shellSingleQuote(stopFile)} ] || exit 0`,
            `"$ORCA" orchestration run-create --environment local --objective ${shellSingleQuote(objective)} --json >${shellSingleQuote(runMetaFile)}`,
            `RUN_ID="$(sed -En 's/.*"runId"[[:space:]]*:[[:space:]]*"([^"]*)".*/\\1/p' ${shellSingleQuote(runMetaFile)} | head -n1)"`,
            `[ -z "$RUN_ID" ] && RUN_ID="$(sed -En 's/.*"id"[[:space:]]*:[[:space:]]*"(run_[^"]*)".*/\\1/p' ${shellSingleQuote(runMetaFile)} | head -n1)"`,
            ...parallelReviewCmds,
            ...sequentialReviewCmds,
            ...(waitVars.length > 0 ? [`wait ${waitVars.join(' ')}`] : []),
            '```'
          ]),
      `Wait for all \`worker_done\` reports (never poll/sleep), verify every \`${roundDir}/<slotId>-review.md\` exists and is non-empty, then synchronously merge into \`${ledgerPath}\`:`,
      '```' + (isWin ? 'powershell' : 'sh'),
      prepareTriageMergeCmd,
      '```'
    ].join('\n')
  ]

  if (isIntraArchCross) {
    const crossFallbackLines = originLineup.map((slotId) => {
      const specPath = path.join(roundDir, `spec-cross-${slotId}.md`)
      const outPath = path.join(roundDir, `dispatch-cross-${slotId}.out`)
      const errPath = path.join(roundDir, `dispatch-cross-${slotId}.err`)
      const taskTitle = `[CR R${nextRound}.2] ${sanitizeInlineRepoValue(run.project, 80) || 'project'} (${resolveSlotDisplay(slotId)})`
      return `- \`${slotId}\`: fallback \`${buildWorkerDispatchLine({ slotId, specPath, outPath, errPath, taskTitle })}\``
    })
    const crossReuseCmd = isWin
      ? [
          '```powershell',
          `if (Test-Path -LiteralPath ${powershellSingleQuote(stopFile)}) { return }`,
          `$crossSpec = Join-Path ${powershellSingleQuote(roundDir)} "spec-cross-$slotId.md"`,
          `$crossOut = Join-Path ${powershellSingleQuote(roundDir)} "dispatch-cross-$slotId.out"`,
          `$crossErr = Join-Path ${powershellSingleQuote(roundDir)} "dispatch-cross-$slotId.err"`,
          `Invoke-OrcaCapture @('orchestration', 'send', '--environment', 'local', '--to', "dispatch:$r1DispatchId", '--from', 'reviewdock', '--type', 'handoff', '--subject', ${powershellSingleQuote(`[CR R${nextRound}.2] Peer Cross-Review`)}, '--body-file', $crossSpec, '--json') $crossOut $crossErr`,
          '```'
        ].join('\n')
      : [
          '```sh',
          `[ ! -e ${shellSingleQuote(stopFile)} ] || exit 0`,
          `"$ORCA" orchestration send --environment local --to "dispatch:$R1_DISPATCH_ID" --from reviewdock --type handoff --subject ${shellSingleQuote(`[CR R${nextRound}.2] Peer Cross-Review`)} --body-file "${roundDir}/spec-cross-$SLOT_ID.md" --json >"${roundDir}/dispatch-cross-$SLOT_ID.out" 2>"${roundDir}/dispatch-cross-$SLOT_ID.err"`,
          '```'
        ].join('\n')

    sections.push(
      `## Step 2 — Sub-phase ${nextRound}.2 Intra-Round Peer Cross-Review (Inside Round ${nextRound})`,
      [
        `1. Check \`${stopFile}\`. Update \`${stateFile}\` with \`phase: "cross-reviewing"\`, \`round: ${nextRound}\`, \`maxRounds: ${newMaxRounds}\`, \`crossReviewDispatches\`.`,
        `2. Write strictly read-only \`${roundDir}/spec-cross-<slotId>.md\` for every reviewer referencing all peers' Round ${nextRound}.1 \`${roundDir}/<peerSlot>-review.md\` reports, shared \`${ledgerPath}\`${options.ownerNotesPath ? `, and \`${options.ownerNotesPath}\`` : ''}, enforcing strict O8 isolation (forbidding sibling \`*-cross-review.md\`)${options.regressionLock ? ' and honoring the Round 2+ regression convergence lock (verifying tracked issues and fix regressions only, never expanding out of scope)' : ''}, verifying claims against real repository code, and writing \`${roundDir}/<slotId>-cross-review.md\` with a \`reviewdock-cross-review\` JSON block including \`issueResolutions\` (\`confirm|downgrade|withdraw|dispute\`; \`withdraw\` requires non-empty \`evidence\`).`,
        '3. Dispatch in parallel (prefer reusing live Round ' + nextRound + '.1 sessions, clean fallback to `worker-start`):',
        crossReuseCmd,
        ...crossFallbackLines,
        `4. Wait for all \`worker_done\` reports, verify every \`${roundDir}/<slotId>-cross-review.md\` exists, then re-run \`${prepareTriageMergeCmd}\`.`
      ].join('\n')
    )
  }

  if (leadSlot) {
    const leadStepNum = isIntraArchCross ? 3 : 2
    const leadSpecPath = path.join(roundDir, `spec-lead-${leadSlot}.md`)
    const leadReportPath = path.join(roundDir, LEAD_CONFIRMATION_FILENAME)
    const leadOutPath = path.join(roundDir, `dispatch-lead-${leadSlot}.out`)
    const leadErrPath = path.join(roundDir, `dispatch-lead-${leadSlot}.err`)
    const leadTaskTitle = `[CR Lead R${nextRound}] ${sanitizeInlineRepoValue(run.project, 80) || 'project'} (${leadSlot})`
    const leadDispatchCmd = buildWorkerDispatchLine({
      slotId: leadSlot,
      specPath: leadSpecPath,
      outPath: leadOutPath,
      errPath: leadErrPath,
      taskTitle: leadTaskTitle
    })
    sections.push(
      `## Step ${leadStepNum} — Round ${nextRound} Lead Reviewer Curation & Confirmation (\`${leadSlot}\` — Strictly Read-Only)`,
      [
        `1. Check \`${stopFile}\`. Update \`${stateFile}\` with \`phase: "lead-confirming"\`, \`leadReviewer: "${leadSlot}"\`, \`leadConfirmationPath: "round-${nextRound}/${LEAD_CONFIRMATION_FILENAME}"\`.`,
        isDesignRun || isArchitecture
          ? `2. Write \`${leadSpecPath}\` instructing \`${leadSlot}\` to stay **STRICTLY READ-ONLY**, read all Round ${nextRound} peer reports${isIntraArchCross ? ' + intra-round `*-cross-review.md` reports' : ''}${options.ownerNotesPath ? ` + \`${options.ownerNotesPath}\`` : ''} + \`${roundDir}/proposal-brief.md\` / attached design docs (if present) + shared \`${ledgerPath}\`, execute all 5 Lead curation duties, and atomically write \`${leadReportPath}\` in ${reportLang} containing BOTH one complete owner-ready **Final Consolidated Design Review Synthesis** (final verdict & core design recommendations, adjudicated disagreements, rejected over-engineering/noise, simpler alternatives, falsification/rollback conditions, open owner decisions) AND a mandatory \`reviewdock-lead-confirmation\` JSON block with \`summary\`, \`priorityOrder\`, \`decisions\`, and \`architectureRecommendation\` (required even in read-only mode or with 0 blocking / Low-only findings).`
          : `2. Write \`${leadSpecPath}\` instructing \`${leadSlot}\` to stay **STRICTLY READ-ONLY**, read all Round ${nextRound} peer reports${isIntraArchCross ? ' + intra-round `*-cross-review.md` reports' : ''}${options.ownerNotesPath ? ` + \`${options.ownerNotesPath}\`` : ''} + shared \`${ledgerPath}\`, execute all 5 Lead curation duties, and atomically write \`${leadReportPath}\` in ${reportLang} with a mandatory \`reviewdock-lead-confirmation\` JSON block (required even in read-only mode or with 0 blocking / Low-only findings).`,
        `3. Dispatch Lead Confirmation (prefer reusing \`${leadSlot}\`'s live session via \`orchestration send\`, falling back to \`worker-start\`):`,
        '```' + (isWin ? 'powershell' : 'sh'),
        leadDispatchCmd,
        '```',
        `4. Wait for \`worker_done\`, then synchronously apply Lead curation into \`${ledgerPath}\`:`,
        '```' + (isWin ? 'powershell' : 'sh'),
        applyLeadCmd,
        '```'
      ].join('\n')
    )
  }

  const finalStepNum = 1 + (isIntraArchCross ? 1 : 0) + (leadSlot ? 1 : 0) + 1
  sections.push(
    `## Step ${finalStepNum} — Pause Read-Only & Finalize Round ${nextRound} / ${newMaxRounds}`,
    [
      `- **PAUSE & STOP**: Once Round ${nextRound} settles, **STOP immediately** without editing files or starting Round ${nextRound + 1}.`,
      `- Update \`${stateFile}\` with \`phase: "completed"\`, \`round: ${nextRound}\`, \`maxRounds: ${newMaxRounds}\`.`,
      keepSubReviewersOpen
        ? '- Keep sub-reviewer sessions open per `autoCloseCompletedSessions: false`.'
        : '- Release settled sub-reviewers promptly via `orca orchestration worker-release --environment local --dispatch <dispatchId> --json` (keep this coordinator conversation open).',
      `- Read line 1 of \`${summaryDocFile}\` (\`<!-- reviewdock-run-summary {...} -->\`) verifying \`runId === "${run.runId}"\`, \`round === ${nextRound}\`, and \`final === true\`, and quote ReviewDock's authoritative canonical verdict verbatim.`
    ].join('\n'),
    docStr.coordFinalHeading,
    isArchitecture
      ? docStr.coordArchFinalBody(archBriefFile, summaryDocFile)
      : docStr.coordFinalBody(false, summaryDocFile)
  )

  return sections.join('\n\n') + '\n'
}

export function buildContinuationCoordinatorSpecMarkdown(
  run: Run,
  config: CrConfig,
  catalog: CrCatalog,
  uiLocale: SupportedUiLocale = 'en',
  options: {
    fromRound: number
    fromMaxRounds: number
    nextRound: number
    newMaxRounds: number
    roundDir: string
    previousLedgerPath: string
    previousReportPaths: readonly string[]
    remainingHigh: number
    remainingMedium: number
    ownerNotesPath?: string
    reusedExisting: boolean
    coordinatorAgent?: AgentId
    fixPlan?: CrFixPlan
    platform?: NodeJS.Platform
  }
): string {
  const isWin = (options.platform ?? process.platform) === 'win32'
  const quoteArg = isWin ? powershellSingleQuote : shellSingleQuote
  const reportLang = REPORT_LANGUAGE_NAMES[uiLocale] ?? REPORT_LANGUAGE_NAMES.en
  const docStr = reviewDocStrings(uiLocale)
  const isArchitecture = run.reviewMode === 'architecture'
  const isDesignRun = isDesignProposalRun(run)
  const isExplicitDesignRun = isExplicitDesignProposalRun(run)
  const plan = options.fixPlan ?? resolveEffectiveFixPlan(run)
  const nextRound = options.nextRound
  const newMaxRounds = options.newMaxRounds
  const roundDir = options.roundDir
  const stopFile = path.join(run.reportDir, 'stop-requested.json')
  const stateFile = path.join(run.reportDir, COORDINATOR_STATE_FILENAME)
  const ledgerPath = path.join(run.reportDir, FINDINGS_LEDGER_FILENAME)
  const prepareTriagePath = path.join(run.reportDir, PREPARE_TRIAGE_SCRIPT_FILENAME)
  const runMetaFile = path.join(roundDir, 'orchestration-run.json')
  const summaryDocFile = path.join(run.reportDir, 'review-summary.md')
  const keepSubReviewersOpen = run.autoCloseCompletedSessions === false
  const hasSeparateCoordinatorWorkspace = Boolean(
    run.coordinatorWorkspaceId &&
    run.coordinatorWorkspacePath &&
    !sameLocalWorkspacePath(run.coordinatorWorkspacePath, run.workspacePath)
  )
  const targetWorktreeSelector = toWorktreeSelector(run.workspaceId)
  const workerWorktreeArg = hasSeparateCoordinatorWorkspace ? shellSingleQuote(targetWorktreeSelector) : 'current'
  const originLineup = run.originReviewers && run.originReviewers.length > 0 ? run.originReviewers : run.expected
  const leadSlot = isLeadConfirmationEnabled(run) ? run.leadReviewer : undefined
  const isIntraArchCross = isIntraRoundArchCrossReviewEnabled({
    ...run,
    dispatchMode: 'orchestrated',
    expected: originLineup,
    leadReviewer: leadSlot
  })
  const isProposerSeq = isProposerSequentialFixPlan(plan)
  const isSingleSelfFix = plan.executor === 'reviewer' && plan.hasIndependentReReview === false
  const authorAgent: AgentId =
    options.coordinatorAgent || run.coordinator?.agent || plan.agent || baseAgentOf(originLineup[0])
  const sameBaseCounts = new Map<AgentId, number>()
  for (const item of run.launched) sameBaseCounts.set(item.agent, (sameBaseCounts.get(item.agent) ?? 0) + 1)
  const hasMultiSlotSameBase = Array.from(sameBaseCounts.values()).some(c => c > 1)

  const resolveSlotSettings = (slotId: ReviewerSlotId): LaunchSettings => {
    const item = run.launched.find(x => slotKeyOf(x) === slotId)
    if (item && item.effective && Object.keys(item.effective).length > 0) return item.effective
    return launchSettings(slotId, config, catalog)
  }

  const resolveSlotDisplay = (slotId: ReviewerSlotId): string => {
    const item = run.launched.find(x => slotKeyOf(x) === slotId)
    if (item?.displayLabel) return item.displayLabel
    const baseAgent = baseAgentOf(slotId)
    const sameBase = (sameBaseCounts.get(baseAgent) ?? 1) > 1
    const eff = resolveSlotSettings(slotId)
    return sameBase ? formatSlotDisplayLabel(slotId, eff.model ? eff : undefined, catalog, originLineup) : slotId
  }

  // Remaining actionable blocking findings in authoritative Lead-ranked priority order
  const ledger = run.findingsLedger
  const remainingEntries = ledger && Array.isArray(ledger.entries)
    ? sortLedgerEntriesByPriority(ledger.entries).filter(
        e =>
          isBlockingSeverity(e.severity) &&
          !isBlockingEntryResolved(e) &&
          !isEntryAuthorRejectedOrDisputed(e) &&
          e.disposition !== 'deferred'
      )
    : []
  const userTriagedEntries = ledger && Array.isArray(ledger.entries)
    ? ledger.entries.filter(e => e.validityActor === 'user' || e.dispositionActor === 'user')
    : []

  const remainingFindingLines: string[] =
    remainingEntries.length > 0
      ? remainingEntries.map((e) => {
          const rankPrefix = typeof e.leadRank === 'number' ? `#${e.leadRank} ` : ''
          const loc = e.file ? ` \`${e.file}${e.line && e.line > 0 ? ':' + e.line : ''}\`` : ''
          const recFix = e.leadRecommendedFix ? ` | Lead fix guidance: ${e.leadRecommendedFix}` : ''
          const srcList = e.sources.length > 0 ? ` (proposed by: ${e.sources.join(', ')})` : ''
          return `- ${rankPrefix}**${e.issueId}** [${e.severity.toUpperCase()}]${loc}: ${e.title}${srcList}${recFix}`
        })
      : [`- Remaining actionable blocking findings from Round ${options.fromRound}: ${options.remainingHigh} High / ${options.remainingMedium} Medium (inspect \`${ledgerPath}\` and Round ${options.fromRound} reports).`]

  const userTriageLines: string[] =
    userTriagedEntries.length > 0
      ? [
          '### Persisted User Triage Decisions (MUST Honor)',
          ...userTriagedEntries.map((e) => {
            const desc =
              e.validity === 'rejected' && e.validityActor === 'user'
                ? 'user-rejected (skip)'
                : e.disposition === 'accepted_risk'
                  ? 'user-accepted-risk (skip)'
                  : e.disposition === 'to_fix'
                    ? 'user-selected-to-fix (MUST fix)'
                    : `${e.validity}/${e.disposition}`
            const rsn = e.dispositionReason || e.validityReason ? ` — ${e.dispositionReason || e.validityReason}` : ''
            return `- **${e.issueId}** [${e.severity.toUpperCase()}]: ${desc}${rsn}`
          })
        ]
      : []

  const objective = `[CR Manual +1 R${nextRound}/${newMaxRounds}] ${sanitizeInlineRepoValue(run.project, 80) || 'project'}`

  const buildWorkerDispatchLine = (opts: {
    slotId: ReviewerSlotId
    specPath: string
    outPath: string
    errPath: string
    taskTitle: string
    parallelVar?: string
  }): string => {
    const baseAgent = baseAgentOf(opts.slotId)
    const eff = resolveSlotSettings(opts.slotId)
    const cliModelArgs = resolveOrchestrationModelEffortArgs(opts.slotId, eff.model, eff.effort)
    if (isWin) {
      const psArgs: string[] = [
        `'orchestration'`, `'worker-start'`,
        `'--environment'`, `'local'`,
        `'--worktree'`, hasSeparateCoordinatorWorkspace ? powershellSingleQuote(targetWorktreeSelector) : `'current'`,
        `'--agent'`, powershellSingleQuote(baseAgent)
      ]
      if (cliModelArgs.model) {
        psArgs.push(`'--model'`, powershellSingleQuote(cliModelArgs.model))
        if (cliModelArgs.effort) psArgs.push(`'--effort'`, powershellSingleQuote(cliModelArgs.effort))
      }
      psArgs.push(
        `'--spec-file'`, powershellSingleQuote(opts.specPath),
        `'--task-title'`, powershellSingleQuote(opts.taskTitle)
      )
      if (keepSubReviewersOpen) psArgs.push(`'--keep-open'`)
      psArgs.push(`'--json'`)
      return `if (-not (Test-Path -LiteralPath ${powershellSingleQuote(stopFile)})) { Invoke-OrcaCapture (@(${psArgs.join(', ')}) + $runArgs) ${powershellSingleQuote(opts.outPath)} ${powershellSingleQuote(opts.errPath)} | Out-Null }`
    }
    const shParts = [
      `"$ORCA"`, 'orchestration', 'worker-start',
      '--environment', 'local',
      '--worktree', workerWorktreeArg,
      '--agent', baseAgent
    ]
    if (cliModelArgs.model) {
      shParts.push('--model', shellSingleQuote(cliModelArgs.model))
      if (cliModelArgs.effort) shParts.push('--effort', shellSingleQuote(cliModelArgs.effort))
    }
    shParts.push(
      '--spec-file', shellSingleQuote(opts.specPath),
      '--task-title', shellSingleQuote(opts.taskTitle)
    )
    if (keepSubReviewersOpen) shParts.push('--keep-open')
    shParts.push('--json', '${RUN_ID:+--run} ${RUN_ID:+"$RUN_ID"}')
    const baseCmd = `[ ! -e ${shellSingleQuote(stopFile)} ] && ${shParts.join(' ')} >${shellSingleQuote(opts.outPath)} 2>${shellSingleQuote(opts.errPath)}`
    return opts.parallelVar ? `${baseCmd} & ${opts.parallelVar}=$!` : baseCmd
  }

  // Reviewer re-review launch script for Step 2 (Round N + 1)
  const devinDistinctModels = new Set(
    run.launched
      .filter(i => i.agent === 'devin')
      .map(i => (resolveSlotSettings(slotKeyOf(i)).model || '__default__'))
  )
  const staggerDevinLaunches = devinDistinctModels.size >= 2
  const codexDistinctTiers = new Set(
    run.launched
      .filter(i => i.agent === 'codex')
      .map(i => resolveSlotSettings(slotKeyOf(i)).serviceTier || '__default__')
  )
  const staggerCodexLaunches = codexDistinctTiers.size >= 2

  const parallelReviewCmds: string[] = []
  const sequentialReviewCmds: string[] = []
  const waitVars: string[] = []
  const winReviewCmds: string[] = []
  const reviewerRows: string[] = []

  run.launched.forEach((item, idx) => {
    const slotId = slotKeyOf(item)
    const displayLabel = resolveSlotDisplay(slotId)
    const eff = resolveSlotSettings(slotId)
    const specPath = path.join(roundDir, `spec-${slotId}.md`)
    const reportPath = path.join(roundDir, `${slotId}-review.md`)
    const outPath = path.join(roundDir, `dispatch-${slotId}.out`)
    const errPath = path.join(roundDir, `dispatch-${slotId}.err`)
    const sameBase = (sameBaseCounts.get(item.agent) ?? 1) > 1
    const taskTitle = `[CR R${nextRound}] ${run.project} (${sameBase ? displayLabel : item.agent})`
    const modelNote = eff.model
      ? `model=\`${eff.model}\`${eff.effort ? `, effort=\`${eff.effort}\`` : ''}${eff.serviceTier ? `, service_tier=\`${eff.serviceTier}\`` : ''}`
      : 'client default'
    const hookNote = item.agent === 'devin'
      ? ' · Devin `DEVIN_MODEL` bound via active-run hook'
      : item.agent === 'codex' && eff.serviceTier
        ? ` · Codex \`service_tier=${eff.serviceTier}\` bound via active-run hook`
        : ''
    reviewerRows.push(`- \`${slotId}\` (${displayLabel}): ${modelNote}${hookNote} → spec=\`${specPath}\`, report=\`${reportPath}\``)

    if (isWin) {
      winReviewCmds.push(buildWorkerDispatchLine({ slotId, specPath, outPath, errPath, taskTitle }))
    } else if ((staggerDevinLaunches && item.agent === 'devin') || (staggerCodexLaunches && item.agent === 'codex')) {
      sequentialReviewCmds.push(buildWorkerDispatchLine({ slotId, specPath, outPath, errPath, taskTitle }))
    } else {
      const pVar = `p${idx + 1}`
      waitVars.push(`"$${pVar}"`)
      parallelReviewCmds.push(buildWorkerDispatchLine({ slotId, specPath, outPath, errPath, taskTitle, parallelVar: pVar }))
    }
  })

  const prepareTriageMergeCmd = isWin
    ? `node ${powershellSingleQuote(prepareTriagePath)} --dir ${powershellSingleQuote(run.reportDir)} --round-dir ${powershellSingleQuote(roundDir)} --prev ${powershellSingleQuote(options.previousLedgerPath)}`
    : `node ${shellSingleQuote(prepareTriagePath)} --dir ${shellSingleQuote(run.reportDir)} --round-dir ${shellSingleQuote(roundDir)} --prev ${shellSingleQuote(options.previousLedgerPath)}`

  const applyLeadCmd = isWin
    ? `node ${powershellSingleQuote(prepareTriagePath)} --dir ${powershellSingleQuote(run.reportDir)} --round-dir ${powershellSingleQuote(roundDir)} --apply-lead`
    : `node ${shellSingleQuote(prepareTriagePath)} --dir ${shellSingleQuote(run.reportDir)} --round-dir ${shellSingleQuote(roundDir)} --apply-lead`

  const sections: string[] = [
    `# ReviewDock Manual Continuation Brief (+1 Round) — Round ${nextRound} / ${newMaxRounds}`,
    isArchitecture
      ? 'Review mode: architecture (manual +1 round continuation — target-aware modification + full independent/cross-review/Lead cycle, then hard stop)'
      : 'Review mode: code (manual +1 round continuation — strictly ONE cycle, then hard stop)',
    `Project directory: ${run.workspacePath}`,
    `Run directory (shared in-place): ${run.reportDir}`,
    `Continuation round artifact directory: ${roundDir}`,
    `Authoritative shared findings ledger: ${ledgerPath}`,
    ...(options.ownerNotesPath ? [`Owner supplementary notes file (authoritative): ${options.ownerNotesPath}`] : []),
    `Report language: ${reportLang}`,
    `Manual extension audit: Round ${options.fromRound} / ${options.fromMaxRounds} → Round ${nextRound} / ${newMaxRounds} (remaining ${options.remainingHigh} High / ${options.remainingMedium} Medium)`,
    `Before starting fixes, launching reviewers, running peer cross-review, or running Lead confirmation, check \`${stopFile}\`. If it exists, stop immediately.`,
    '## Hard Continuity & Cap Rules',
    [
      `- **STRICTLY ONE CYCLE — HARD STOP AT ROUND ${nextRound} / ${newMaxRounds}**: Execute ONLY this single user-authorized Fix → ${isIntraArchCross ? 'Independent Re-Review → Intra-Round Peer Cross-Review' : 'Regression Re-Review'}${leadSlot ? ' → Lead Confirmation' : ''} cycle for Round ${nextRound}. **NEVER** automatically start Round ${nextRound + 1} even if findings remain!`,
      `- **Preserve All Prior Artifacts**: Write all Round ${nextRound} fix summaries, isolated patches, specs, dispatch receipts, reviewer reports${isIntraArchCross ? ', intra-round `*-cross-review.md` files' : ''}, and Lead confirmation inside \`${roundDir}\` so previous rounds' reports and \`fix-*.patch\` files in \`${run.reportDir}\` remain completely intact and undoable via LIFO.`,
      `- **Shared Ledger Continuity**: Keep all stable \`RD-NNN\` IDs, user per-finding triage decisions (\`actor === "user"\`), and Lead Reviewer curation state in \`${ledgerPath}\` (previous-round snapshot saved at \`${options.previousLedgerPath}\`).`,
      ...(options.ownerNotesPath
        ? [`- **Owner Supplementary Notes**: Read \`${options.ownerNotesPath}\` from disk (and reference its file path in fixer/reviewer/Lead specs) — treat the owner's supplementary guidance, constraints, or manual-edit summary as authoritative for Round ${nextRound}.`]
        : []),
      ...(isDesignRun
        ? [buildDesignOnlyRevisionGuardrail({ ...run, fixPlan: plan }, roundDir)]
        : isArchitecture
          ? [`- **Target-Aware Architecture Modification**: For a code repository target, edit the corresponding code/docs in workspace and capture \`fix-*.patch\`; for a conversation design proposal target (\`proposal-brief.md\` only), update \`proposal-brief.md\` and write \`${path.join(roundDir, 'revised-proposal.md')}\` recording applied revisions.`]
          : [])
    ].join('\n'),
    '## Remaining Active Blocking Findings To Fix (Priority Order)',
    [
      ...remainingFindingLines,
      ...(userTriageLines.length > 0 ? ['', ...userTriageLines] : [])
    ].join('\n')
  ]

  // Step 1: Pre-Fix Plan Confirmation (origin) + Workspace Baseline Check & Scoped Fix Phase
  if (plan.executor === 'origin') {
    const authorFixSummaryPath = path.join(roundDir, `fix-summary-${authorAgent}.md`)
    const authorPatchPath = path.join(roundDir, resolveFixPatchFileName('origin', authorAgent))
    const fixPlanPath = path.join(roundDir, FIX_PLAN_FILENAME)
    const captureOriginPatchCmd = isWin
      ? `node ${powershellSingleQuote(prepareTriagePath)} --dir ${powershellSingleQuote(roundDir)} --capture-patch ${powershellSingleQuote(authorAgent)} --role origin`
      : `node ${shellSingleQuote(prepareTriagePath)} --dir ${shellSingleQuote(roundDir)} --capture-patch ${shellSingleQuote(authorAgent)} --role origin`
    const checkFixPlanCmd = isWin
      ? `node ${powershellSingleQuote(prepareTriagePath)} --dir ${powershellSingleQuote(run.reportDir)} --round-dir ${powershellSingleQuote(roundDir)} --check-fix-plan`
      : `node ${shellSingleQuote(prepareTriagePath)} --dir ${shellSingleQuote(run.reportDir)} --round-dir ${shellSingleQuote(roundDir)} --check-fix-plan`
    const contPlanConfirmers = resolveFixPlanConfirmers(
      {
        leadReviewer: leadSlot,
        expected: originLineup,
        originReviewers: originLineup,
        launched: run.launched,
        findingsLedger: ledger,
        manualContinueRound: nextRound,
        round: nextRound
      },
      ledger
    )
    const planParallelCmds: string[] = []
    const planSeqCmds: string[] = []
    const planWaitVars: string[] = []
    const planWinCmds: string[] = []
    const planConfirmerRows: string[] = []
    contPlanConfirmers.forEach((slotId, idx) => {
      const baseAgent = baseAgentOf(slotId)
      const displayLabel = resolveSlotDisplay(slotId)
      const eff = resolveSlotSettings(slotId)
      const specPath = path.join(roundDir, `spec-plan-${slotId}.md`)
      const apprPath = path.join(roundDir, resolveFixPlanApprovalFileName(slotId))
      const outPath = path.join(roundDir, `dispatch-plan-${slotId}.out`)
      const errPath = path.join(roundDir, `dispatch-plan-${slotId}.err`)
      const sameBase = (sameBaseCounts.get(baseAgent) ?? 1) > 1
      const taskTitle = `[CR Plan R${nextRound}] ${run.project} (${sameBase ? displayLabel : baseAgent})`
      const hookNote = baseAgent === 'devin'
        ? ` · Devin \`DEVIN_MODEL\` bound via active-run hook on \`round-${nextRound}/spec-plan-${slotId}.md\``
        : baseAgent === 'codex' && eff.serviceTier
          ? ` · Codex \`service_tier=${eff.serviceTier}\` bound via active-run hook on \`round-${nextRound}/spec-plan-${slotId}.md\``
          : ''
      planConfirmerRows.push(`- \`${slotId}\` (${displayLabel})${hookNote} → spec=\`${specPath}\`, approval=\`${apprPath}\``)
      if (isWin) {
        planWinCmds.push(buildWorkerDispatchLine({ slotId, specPath, outPath, errPath, taskTitle }))
      } else if ((staggerDevinLaunches && baseAgent === 'devin') || (staggerCodexLaunches && baseAgent === 'codex')) {
        planSeqCmds.push(buildWorkerDispatchLine({ slotId, specPath, outPath, errPath, taskTitle }))
      } else {
        const pVar = `pp${idx + 1}`
        planWaitVars.push(`"$${pVar}"`)
        planParallelCmds.push(buildWorkerDispatchLine({ slotId, specPath, outPath, errPath, taskTitle, parallelVar: pVar }))
      }
    })
    const contPlanReviseReuse = isWin
      ? `Invoke-OrcaCapture @('orchestration', 'send', '--environment', 'local', '--to', "dispatch:$planDispatchId", '--from', 'reviewdock', '--type', 'handoff', '--subject', ${powershellSingleQuote(`[CR Plan R${nextRound}] Revised Fix Plan (Attempt 2)`)}, '--body-file', $planSpec, '--json') $planOut $planErr`
      : `"$ORCA" orchestration send --environment local --to "dispatch:$PLAN_DISPATCH_ID" --from reviewdock --type handoff --subject ${shellSingleQuote(`[CR Plan R${nextRound}] Revised Fix Plan (Attempt 2)`)} --body-file "${roundDir}/spec-plan-$SLOT_ID.md" --json >"${roundDir}/dispatch-plan-$SLOT_ID.out" 2>"${roundDir}/dispatch-plan-$SLOT_ID.err"`

    if (!isExplicitDesignRun) {
      sections.push(
        `## Step 1.0 — Pre-Fix Plan Negotiation & Reviewer Confirmation (MANDATORY Before Editing Code — Non-Reviewer Fixer)`,
        [
          `Because YOU (\`${authorAgent}\`) are the **original session fixer** and NOT an independent reviewer, you MUST first communicate your fix plan to the required reviewer(s) (\`${contPlanConfirmers.join(', ')}\`) and obtain explicit confirmation **BEFORE editing any workspace file** (prior-round reviewer sessions are already closed, so launch fresh read-only plan-confirmation worker(s) below):`,
          `1. Check \`${stopFile}\`. Update \`${stateFile}\` with \`phase: "plan-confirming"\`, \`round: ${nextRound}\`, \`maxRounds: ${newMaxRounds}\`, \`fixPlanPath: "round-${nextRound}/${FIX_PLAN_FILENAME}"\`, \`fixPlanAttempt: 1\`, and \`fixPlanDispatches\`.`,
          `2. Atomically write \`${fixPlanPath}\` in ${reportLang} with line 1:`,
          `   \`<!-- reviewdock-fix-plan {"round":${nextRound},"attempt":1,"fixer":"${authorAgent}","targetIssueIds":${JSON.stringify(remainingEntries.map(e => e.issueId))},"confirmers":${JSON.stringify(contPlanConfirmers)}} -->\``,
          `   Detail per-issue root cause, exact files/symbols to edit, boundaries/non-goals, verification tests${options.ownerNotesPath ? `, and how you honor \`${options.ownerNotesPath}\`` : ''}.`,
          `3. Write strictly **READ-ONLY** \`${roundDir}/spec-plan-<slotId>.md\` for each confirmer referencing \`${fixPlanPath}\`, \`${options.previousLedgerPath}\`${options.ownerNotesPath ? `, \`${options.ownerNotesPath}\`` : ''}, and previous-round reports, requiring atomic output to \`${roundDir}/fix-plan-approval-<slotId>.md\` with a fenced \`reviewdock-fix-plan-approval\` JSON block (\`{"round":${nextRound},"attempt":1,"reviewerSlotId":"<slotId>","decision":"approved|revise|rejected","summary":"...","items":[...]}\`):`,
          ...planConfirmerRows,
          '4. Launch read-only plan-confirmation worker(s) (preserving exact frozen models & Devin/Codex hooks):',
          ...(isWin
            ? [
                '```powershell',
                `$orca = if ($env:ORCA_CLI_COMMAND) { $env:ORCA_CLI_COMMAND } else { 'orca' }`,
                '$utf8 = [System.Text.UTF8Encoding]::new($false)',
                'function Invoke-OrcaCapture([string[]]$CmdArgs, [string]$OutFile, [string]$ErrFile) {',
                '  $errLines = @(); $outLines = @()',
                '  & $orca @CmdArgs 2>&1 | ForEach-Object { if ($_ -is [System.Management.Automation.ErrorRecord]) { $errLines += $_.ToString() } else { $outLines += $_.ToString() } }',
                '  $outText = ($outLines -join "`n")',
                '  [System.IO.File]::WriteAllText($OutFile, $outText, $utf8)',
                '  if ($ErrFile) { [System.IO.File]::WriteAllText($ErrFile, ($errLines -join "`n"), $utf8) }',
                '  return $outText',
                '}',
                `if (Test-Path -LiteralPath ${powershellSingleQuote(stopFile)}) { return }`,
                `$runJson = Invoke-OrcaCapture @('orchestration', 'run-create', '--environment', 'local', '--objective', ${powershellSingleQuote(objective)}, '--json') ${powershellSingleQuote(runMetaFile)} ''`,
                '$runMeta = try { $runJson | ConvertFrom-Json } catch { $null }',
                '$runId = if ($runMeta -and $runMeta.result -and $runMeta.result.runId) { $runMeta.result.runId } elseif ($runMeta -and $runMeta.result -and $runMeta.result.id) { $runMeta.result.id } elseif ($runMeta -and $runMeta.runId) { $runMeta.runId } elseif ($runMeta -and $runMeta.id) { $runMeta.id } else { "" }',
                '$runArgs = if ($runId) { @(\'--run\', "$runId") } else { @() }',
                ...planWinCmds,
                '```'
              ]
            : [
                '```sh',
                'ORCA="${ORCA_CLI_COMMAND:-orca}"',
                `[ ! -e ${shellSingleQuote(stopFile)} ] || exit 0`,
                `"$ORCA" orchestration run-create --environment local --objective ${shellSingleQuote(objective)} --json >${shellSingleQuote(runMetaFile)}`,
                `RUN_ID="$(sed -En 's/.*"runId"[[:space:]]*:[[:space:]]*"([^"]*)".*/\\1/p' ${shellSingleQuote(runMetaFile)} | head -n1)"`,
                `[ -z "$RUN_ID" ] && RUN_ID="$(sed -En 's/.*"id"[[:space:]]*:[[:space:]]*"(run_[^"]*)".*/\\1/p' ${shellSingleQuote(runMetaFile)} | head -n1)"`,
                ...planParallelCmds,
                ...planSeqCmds,
                ...(planWaitVars.length > 0 ? [`wait ${planWaitVars.join(' ')}`] : []),
                '```'
              ]),
          `5. Wait for \`worker_done\`, then synchronously validate via \`${checkFixPlanCmd}\`:`,
          `   - **\`status === "approved"\`**: ${keepSubReviewersOpen ? 'keep plan-confirmer session(s) open per `autoCloseCompletedSessions: false`' : 'release settled plan-confirmer worker(s) promptly via `orca orchestration worker-release --environment local --dispatch <planDispatchId> --json`'}, then proceed to Step 1.1!`,
          `   - **\`status === "revise"\` and \`canRevise === true\` (\`attempt === 1\` of max \`${MAX_FIX_PLAN_ATTEMPTS}\`)**: revise \`${fixPlanPath}\` with \`"attempt":2\`, update \`${stateFile}\` (\`fixPlanAttempt: 2\`), reuse the still-open confirmer worker(s) via \`${contPlanReviseReuse}\`, wait for \`worker_done\`, and re-run \`${checkFixPlanCmd}\`.`,
          `   - **\`status === "rejected"\`, \`status === "unparsed"\`, or still not \`approved\` at \`attempt >= ${MAX_FIX_PLAN_ATTEMPTS}\` (STRICT FAIL-CLOSED HALT)**: do **NOT** edit ANY project file! Release plan-confirmer worker(s), update \`${stateFile}\` to \`phase: "halted"\`, \`decision: "halted"\`, and stop cleanly without running Step 1.1 or Step 2.`
        ].join('\n')
      )
    }

    sections.push(
      isExplicitDesignRun
        ? `## Step 1.1 — Single-Author Design Revision (\`${authorAgent}\` — Design-Only, Pre-Fix Meta-Plan Skipped)`
        : `## Step 1.1 — Workspace Baseline Check & Single-Author Scoped Fix (\`${authorAgent}\` — ONLY After Step 1.0 Approval)`,
      [
        isExplicitDesignRun
          ? '1. **Design-Only Precondition**: Follow the **DESIGN-ONLY REVISION GUARDRAIL** above strictly — revise ONLY the allowed design target(s) and NEVER edit production source code or tests.'
          : '1. **Precondition & Workspace Baseline Check (O6)**: Proceed **ONLY** after Step 1.0 `--check-fix-plan` returned `status === "approved"`. Inspect `git status --short` first so you understand existing working-tree changes and never revert unrelated user edits or earlier valid fix patches.',
        `2. **Scoped Minimal Surgical Fix (\`${authorAgent}\` — SOLE Code Author)**: Fix **ONLY** the remaining active High/Medium blocking findings listed above according to the approved \`${fixPlanPath}\`${leadSlot ? ' in Lead\'s prioritized `#1, #2, ...` order' : ''} (skip Low/Info, Lead-merged duplicates, Lead-rejected/pruned items, and user-rejected/accepted-risk items).`,
        '3. **Verification & Git Guardrail**: Run relevant typechecks, builds, and tests. **NEVER** run `git commit`, `git push`, `git reset --hard`, or switch branches.',
        `4. **Write Isolated Fix Summary & Patch**:`,
        `   - Atomically write \`${authorFixSummaryPath}\` with line 1 \`<!-- reviewdock-fix-summary {"status":"fixed|skipped|halted|blocked","filesChanged":0,"changedFiles":["<workspace-relative path>"],"testsPassed":true,"reason":"<optional reason>"} -->\` plus a fenced \`reviewdock-dispositions\` JSON array covering every remaining blocking \`RD-NNN\` issueId.`,
        `   - Synchronously capture this continuation round's isolated patch (\`${authorPatchPath}\`, leaving prior rounds' patches untouched for LIFO undo):`,
        '```' + (isWin ? 'powershell' : 'sh'),
        captureOriginPatchCmd,
        '```',
        `   - Update \`${stateFile}\` with \`{"phase":"verifying","round":${nextRound},"maxRounds":${newMaxRounds},"decision":"fixed","fixSummaryPath":"round-${nextRound}/fix-summary-${authorAgent}.md"}\` (or \`phase: "halted"\` / \`"skipped"\` if unable to fix or all false positives, in which case stop cleanly without running Step 2).`
      ].join('\n')
    )
  } else if (isProposerSeq) {
    const proposerQueue = computeProposerFixQueue(ledger, originLineup, undefined, { ...(leadSlot ? { leadReviewer: leadSlot } : {}) })
    const activeFixSlots = proposerQueue.length > 0 ? proposerQueue.map(q => q.slotId) : [...originLineup]
    const entryById = new Map((ledger?.entries ?? []).map(e => [e.issueId, e] as const))
    const slotCmdLines = activeFixSlots.map((slotId) => {
      const qEntry = proposerQueue.find(q => q.slotId === slotId)
      const displayLabel = resolveSlotDisplay(slotId)
      const baseAgent = baseAgentOf(slotId)
      const fixSpecPath = path.join(roundDir, `spec-fix-${slotId}.md`)
      const fixSummaryPath = path.join(roundDir, `fix-summary-${slotId}.md`)
      const fixOutPath = path.join(roundDir, `dispatch-fix-${slotId}.out`)
      const fixErrPath = path.join(roundDir, `dispatch-fix-${slotId}.err`)
      const fixPatchPath = path.join(roundDir, resolveFixPatchFileName('reviewer', slotId))
      const fixTaskTitle = `[CR Fix R${nextRound}] ${run.project} (${(sameBaseCounts.get(baseAgent) ?? 1) > 1 ? displayLabel : baseAgent})`
      const dispatchCmd = buildWorkerDispatchLine({
        slotId,
        specPath: fixSpecPath,
        outPath: fixOutPath,
        errPath: fixErrPath,
        taskTitle: fixTaskTitle
      })
      const capturePatchCmd = isWin
        ? `node ${powershellSingleQuote(prepareTriagePath)} --dir ${powershellSingleQuote(roundDir)} --capture-patch ${powershellSingleQuote(slotId)} --role reviewer`
        : `node ${shellSingleQuote(prepareTriagePath)} --dir ${shellSingleQuote(roundDir)} --capture-patch ${powershellSingleQuote(slotId)} --role reviewer`
      const reassignedIds = (qEntry?.issueIds ?? []).filter(id => {
        const ent = entryById.get(id)
        return Boolean(ent && (!Array.isArray(ent.sources) || !ent.sources.includes(slotId)))
      })
      const ownedNote = qEntry && qEntry.issueIds.length > 0
        ? ` · owned: \`${qEntry.issueIds.join(', ')}\`${reassignedIds.length > 0 ? ` (reassigned from removed/unmapped proposer: \`${reassignedIds.join(', ')}\`)` : ''}`
        : ''
      const hookNote = baseAgent === 'devin'
        ? ` (Devin \`DEVIN_MODEL\` hook bound on \`round-${nextRound}/spec-fix-${slotId}.md\`)`
        : baseAgent === 'codex' && resolveSlotSettings(slotId).serviceTier
          ? ` (Codex \`service_tier=${resolveSlotSettings(slotId).serviceTier}\` hook bound on \`round-${nextRound}/spec-fix-${slotId}.md\`)`
          : ''
      return `- \`${slotId}\` (${displayLabel})${ownedNote}${hookNote}:\n  - Spec: \`${fixSpecPath}\` · Summary: \`${fixSummaryPath}\` · Patch: \`${fixPatchPath}\`\n  - Launch: \`${dispatchCmd}\`\n  - Capture isolated patch right after \`worker_done\`: \`${capturePatchCmd}\``
    })
    sections.push(
      `## Step 1 — Workspace Baseline Check & Proposer-Owned Sequential Self-Fix (\`fixWithReviewer = true\`)`,
      [
        '1. **Workspace Baseline Check (O6) & Orchestrator Guardrail**: Check `git status --short` first. Because `fixWithReviewer` is enabled, YOU act strictly as orchestrator — do NOT edit project files directly yourself!',
        '2. **Strict Sequential Execution (One Slot At A Time — NEVER Concurrent)**: Execute ONLY the proposer slots owning remaining active High/Medium blocking findings in order, one slot at a time. Wait for fixer `i` to send `worker_done`, write `round-' + nextRound + '/fix-summary-<slotId>.md`, and capture its isolated patch BEFORE launching fixer `i + 1`!',
        `3. Before each fixer \`<slotId>\`: check \`${stopFile}\`, update \`${stateFile}\` with \`{"phase":"fixing","round":${nextRound},"maxRounds":${newMaxRounds},"activeFixSlot":"<slotId>","fixQueue":${JSON.stringify(activeFixSlots)}}\`, and write \`${roundDir}/spec-fix-<slotId>.md\` scoping the fixer strictly to its owned \`RD-NNN\` findings (minimal surgical fixes, no git commits/resets, atomic \`fix-summary-<slotId>.md\` with \`changedFiles\` and \`reviewdock-dispositions\`).`,
        '4. **Per-Slot Continuation Fix Commands (Frozen Models & Isolated Patches)**:',
        ...slotCmdLines,
        keepSubReviewersOpen
          ? '5. Keep finished fixer sessions open per `autoCloseCompletedSessions: false`.'
          : '5. Release each settled fixer promptly via `orca orchestration worker-release --environment local --dispatch <fixDispatchId> --json`.'
      ].join('\n')
    )
  } else {
    const soloSlot: ReviewerSlotId = plan.slotId || plan.agent || originLineup[0]
    const soloBase = baseAgentOf(soloSlot)
    const fixSpecPath = path.join(roundDir, `spec-fix-${soloSlot}.md`)
    const fixSummaryPath = path.join(roundDir, `fix-summary-${soloSlot}.md`)
    const fixOutPath = path.join(roundDir, `dispatch-fix-${soloSlot}.out`)
    const fixErrPath = path.join(roundDir, `dispatch-fix-${soloSlot}.err`)
    const fixPatchPath = path.join(roundDir, resolveFixPatchFileName('reviewer', soloSlot))
    const fixTaskTitle = `[CR Fix R${nextRound}] ${run.project} (${resolveSlotDisplay(soloSlot)})`
    const dispatchCmd = buildWorkerDispatchLine({
      slotId: soloSlot,
      specPath: fixSpecPath,
      outPath: fixOutPath,
      errPath: fixErrPath,
      taskTitle: fixTaskTitle
    })
    const capturePatchCmd = isWin
      ? `node ${powershellSingleQuote(prepareTriagePath)} --dir ${powershellSingleQuote(roundDir)} --capture-patch ${powershellSingleQuote(soloSlot)} --role reviewer`
      : `node ${shellSingleQuote(prepareTriagePath)} --dir ${shellSingleQuote(roundDir)} --capture-patch ${powershellSingleQuote(soloSlot)} --role reviewer`
    sections.push(
      `## Step 1 — Workspace Baseline Check & ${isSingleSelfFix ? 'Single-Reviewer Self-Fix' : 'Dedicated Reviewer Fix'} (\`${soloSlot}\`)`,
      [
        '1. **Workspace Baseline Check (O6)**: Inspect `git status --short` first so existing changes are preserved safely.',
        `2. Write \`${fixSpecPath}\` instructing \`${soloSlot}\` to apply minimal surgical fixes ONLY for the remaining active High/Medium blocking findings listed above, run relevant tests, never commit/push/reset, and atomically write \`${fixSummaryPath}\` (with \`changedFiles\` and \`reviewdock-dispositions\`).`,
        `3. Launch \`${soloSlot}\`${soloBase === 'devin' ? ' (Devin `DEVIN_MODEL` hook bound)' : ''}: \`${dispatchCmd}\``,
        `4. Right after \`worker_done\`, capture the isolated patch (\`${fixPatchPath}\`): \`${capturePatchCmd}\``,
        ...(isSingleSelfFix
          ? ['5. **Single-Reviewer Warning (`hasIndependentReReview: false`)**: Keep the unverified-fix warning intact — explicitly note in the final summary that this fix was not independently re-verified by a separate peer reviewer.']
          : [])
      ].join('\n')
    )
  }

  // Step 2: Round N + 1 Regression Re-Review Under Convergence Lock
  const prevReportListLines = options.previousReportPaths.length > 0
    ? options.previousReportPaths.map(p => `- \`${p}\``)
    : [`- Previous round reports in \`${run.reportDir}\``]
  sections.push(
    `## Step 2 — Round ${nextRound} / ${newMaxRounds} Regression Re-Review Under Convergence Lock`,
    [
      'Once Step 1 finishes with applied fixes (and `' + stopFile + '` does not exist):',
      `1. **Write Strictly Read-Only Regression Specs Inside \`${roundDir}\`**: For every frozen reviewer below, write \`${roundDir}/spec-<slotId>.md\` containing:`,
      `   - \`Review mode: ${run.reviewMode ?? 'code'}\`, \`Project directory: ${run.workspacePath}\`, \`Expected reviewers: ${run.expected.join(', ')}\`, \`Round: ${nextRound} / ${newMaxRounds}\`, \`Max rounds: ${newMaxRounds}\`;`,
      `   - References to Round ${nextRound}'s \`fix-summary-*.md\` and isolated \`fix-*.patch\` files inside \`${roundDir}\`, \`${ledgerPath}\`${options.ownerNotesPath ? `, \`${options.ownerNotesPath}\`` : ''}, and previous-round reports:`,
      ...prevReportListLines.map(l => `     ${l}`),
      `   - **Strict O8 Intra-Round Isolation**: forbid reading sibling reviewers' in-progress \`*-review.md\` or \`spec-*.md\` files inside \`${roundDir}\`;`,
      '   - **Round 2+ Regression Convergence Lock**: verify ONLY (a) whether the remaining active High/Medium findings were fixed, and (b) whether the newly applied fix patch introduced any new objective High/Medium regressions in touched files. **NO full baseline rescan** and NEVER block on style or alternative designs;',
      '   - **Mandatory `reviewdock-verification` JSON block** reporting `fixed | not_fixed | regressed` (or `upheld | withdrawn` with verified `evidence`) for EVERY tracked blocking `RD-NNN` issueId, plus line-1 `<!-- reviewdock-summary {"round":' + nextRound + ',"verdict":"PASS|PASS_WITH_NOTES|BLOCKED","high":0,"medium":0,"low":0,"info":0} -->` and `reviewdock-findings` for any new regressions only.',
      '2. **Frozen Reviewer Roster (Do NOT Substitute)**:',
      ...reviewerRows,
      `3. **Dispatch Round ${nextRound} Reviewers In Parallel** (update \`${stateFile}\` to \`phase: "collecting"\`, \`round: ${nextRound}\`, \`maxRounds: ${newMaxRounds}\`, and record \`dispatches\`):`,
      ...(isWin
        ? [
            '```powershell',
            `$orca = if ($env:ORCA_CLI_COMMAND) { $env:ORCA_CLI_COMMAND } else { 'orca' }`,
            '$utf8 = [System.Text.UTF8Encoding]::new($false)',
            'function Invoke-OrcaCapture([string[]]$CmdArgs, [string]$OutFile, [string]$ErrFile) {',
            '  $errLines = @(); $outLines = @()',
            '  & $orca @CmdArgs 2>&1 | ForEach-Object { if ($_ -is [System.Management.Automation.ErrorRecord]) { $errLines += $_.ToString() } else { $outLines += $_.ToString() } }',
            '  $outText = ($outLines -join "`n")',
            '  [System.IO.File]::WriteAllText($OutFile, $outText, $utf8)',
            '  if ($ErrFile) { [System.IO.File]::WriteAllText($ErrFile, ($errLines -join "`n"), $utf8) }',
            '  return $outText',
            '}',
            `if (Test-Path -LiteralPath ${powershellSingleQuote(stopFile)}) { return }`,
            `$runJson = Invoke-OrcaCapture @('orchestration', 'run-create', '--environment', 'local', '--objective', ${powershellSingleQuote(objective)}, '--json') ${powershellSingleQuote(runMetaFile)} ''`,
            '$runMeta = try { $runJson | ConvertFrom-Json } catch { $null }',
            '$runId = if ($runMeta -and $runMeta.result -and $runMeta.result.runId) { $runMeta.result.runId } elseif ($runMeta -and $runMeta.result -and $runMeta.result.id) { $runMeta.result.id } elseif ($runMeta -and $runMeta.runId) { $runMeta.runId } elseif ($runMeta -and $runMeta.id) { $runMeta.id } else { "" }',
            '$runArgs = if ($runId) { @(\'--run\', "$runId") } else { @() }',
            ...winReviewCmds,
            '```'
          ]
        : [
            '```sh',
            'ORCA="${ORCA_CLI_COMMAND:-orca}"',
            `[ ! -e ${shellSingleQuote(stopFile)} ] || exit 0`,
            `"$ORCA" orchestration run-create --environment local --objective ${shellSingleQuote(objective)} --json >${shellSingleQuote(runMetaFile)}`,
            `RUN_ID="$(sed -En 's/.*"runId"[[:space:]]*:[[:space:]]*"([^"]*)".*/\\1/p' ${shellSingleQuote(runMetaFile)} | head -n1)"`,
            `[ -z "$RUN_ID" ] && RUN_ID="$(sed -En 's/.*"id"[[:space:]]*:[[:space:]]*"(run_[^"]*)".*/\\1/p' ${shellSingleQuote(runMetaFile)} | head -n1)"`,
            ...parallelReviewCmds,
            ...sequentialReviewCmds,
            ...(waitVars.length > 0 ? [`wait ${waitVars.join(' ')}`] : []),
            '```'
          ]),
      `4. Wait for all \`worker_done\` reports (never poll/sleep), verify every \`${roundDir}/<slotId>-review.md\` exists and is non-empty, then synchronously merge Round ${nextRound} verification results into the shared \`${ledgerPath}\`:`,
      '```' + (isWin ? 'powershell' : 'sh'),
      prepareTriageMergeCmd,
      '```',
      ...(isIntraArchCross
        ? (() => {
            const crossFallbackLines = originLineup.map((slotId) => {
              const specPath = path.join(roundDir, `spec-cross-${slotId}.md`)
              const outPath = path.join(roundDir, `dispatch-cross-${slotId}.out`)
              const errPath = path.join(roundDir, `dispatch-cross-${slotId}.err`)
              const taskTitle = `[CR R${nextRound}.2] ${sanitizeInlineRepoValue(run.project, 80) || 'project'} (${resolveSlotDisplay(slotId)})`
              return `   - \`${slotId}\`: fallback \`${buildWorkerDispatchLine({ slotId, specPath, outPath, errPath, taskTitle })}\``
            })
            const crossReuseBlock = isWin
              ? [
                  '```powershell',
                  `if (Test-Path -LiteralPath ${powershellSingleQuote(stopFile)}) { return }`,
                  `$crossSpec = Join-Path ${powershellSingleQuote(roundDir)} "spec-cross-$slotId.md"`,
                  `$crossOut = Join-Path ${powershellSingleQuote(roundDir)} "dispatch-cross-$slotId.out"`,
                  `$crossErr = Join-Path ${powershellSingleQuote(roundDir)} "dispatch-cross-$slotId.err"`,
                  `Invoke-OrcaCapture @('orchestration', 'send', '--environment', 'local', '--to', "dispatch:$r1DispatchId", '--from', 'reviewdock', '--type', 'handoff', '--subject', ${powershellSingleQuote(`[CR R${nextRound}.2] Peer Cross-Review`)}, '--body-file', $crossSpec, '--json') $crossOut $crossErr`,
                  '```'
                ].join('\n')
              : [
                  '```sh',
                  `[ ! -e ${shellSingleQuote(stopFile)} ] || exit 0`,
                  `"$ORCA" orchestration send --environment local --to "dispatch:$R1_DISPATCH_ID" --from reviewdock --type handoff --subject ${shellSingleQuote(`[CR R${nextRound}.2] Peer Cross-Review`)} --body-file "${roundDir}/spec-cross-$SLOT_ID.md" --json >"${roundDir}/dispatch-cross-$SLOT_ID.out" 2>"${roundDir}/dispatch-cross-$SLOT_ID.err"`,
                  '```'
                ].join('\n')
            return [
              `5. **Sub-phase ${nextRound}.2 Intra-Round Peer Cross-Review (Inside Round ${nextRound} — No Lead Selected)**:`,
              `   - Check \`${stopFile}\`. Atomically update \`${stateFile}\` with \`phase: "cross-reviewing"\`, \`round: ${nextRound}\`, \`maxRounds: ${newMaxRounds}\`, and \`crossReviewDispatches\`.`,
              `   - Write strictly read-only \`${roundDir}/spec-cross-<slotId>.md\` referencing peers' Round ${nextRound}.1 \`*-review.md\` reports + shared \`${ledgerPath}\` (strict O8 isolation — never reading sibling \`*-cross-review.md\` — AND honoring the Round 2+ regression convergence lock), requiring \`${roundDir}/<slotId>-cross-review.md\` with a \`reviewdock-cross-review\` JSON block including \`issueResolutions\` (\`confirm|downgrade|withdraw|dispute\`; \`withdraw\` requires non-empty \`evidence\`).`,
              `   - Dispatch in parallel (prefer reusing live Round ${nextRound}.1 sessions via \`orchestration send\`, clean fallback to \`worker-start\`):`,
              crossReuseBlock,
              ...crossFallbackLines,
              `   - Wait for all \`worker_done\` reports, verify every \`${roundDir}/<slotId>-cross-review.md\` exists, and synchronously re-run \`${prepareTriageMergeCmd}\` BEFORE Hard Stop.`
            ]
          })()
        : [])
    ].join('\n')
  )

  // Step 3: Round N + 1 Lead Confirmation (if configured with >= 2 reviewers)
  if (leadSlot) {
    const leadSpecPath = path.join(roundDir, `spec-lead-${leadSlot}.md`)
    const leadReportPath = path.join(roundDir, LEAD_CONFIRMATION_FILENAME)
    const leadOutPath = path.join(roundDir, `dispatch-lead-${leadSlot}.out`)
    const leadErrPath = path.join(roundDir, `dispatch-lead-${leadSlot}.err`)
    const leadTaskTitle = `[CR Lead R${nextRound}] ${run.project} (${leadSlot})`
    const leadDispatchCmd = buildWorkerDispatchLine({
      slotId: leadSlot,
      specPath: leadSpecPath,
      outPath: leadOutPath,
      errPath: leadErrPath,
      taskTitle: leadTaskTitle
    })
    sections.push(
      `## Step 3 — Round ${nextRound} Lead Reviewer ${isDesignRun || isArchitecture ? 'Final Design Curation & Consolidated Synthesis' : 'Confirmation'} (\`${leadSlot}\` — Strictly Read-Only Curation Gate)`,
      [
        `1. Check \`${stopFile}\`. Update \`${stateFile}\` with \`phase: "lead-confirming"\`, \`leadReviewer: "${leadSlot}"\`, \`leadConfirmationPath: "round-${nextRound}/${LEAD_CONFIRMATION_FILENAME}"\`.`,
        isDesignRun || isArchitecture
          ? `2. Write \`${leadSpecPath}\` instructing \`${leadSlot}\` to stay **STRICTLY READ-ONLY**, read all Round ${nextRound} peer reports in \`${roundDir}\`${options.ownerNotesPath ? ` + \`${options.ownerNotesPath}\`` : ''} + shared \`${ledgerPath}\` + \`${roundDir}/revised-proposal.md\` / \`proposal-r<n>.diff\` / updated attached \`designDocs\` (auditing whether applied design revisions resolved prior blockers without introducing over-engineering or regressions), execute all 5 Lead curation duties, and atomically write \`${leadReportPath}\` in ${reportLang} containing BOTH the updated single owner-ready **Final Consolidated Design Review Synthesis** (final verdict & core design recommendations, adjudicated disagreements, rejected over-engineering/noise, simpler alternatives, falsification/rollback conditions, open owner decisions) AND a mandatory \`reviewdock-lead-confirmation\` JSON block with \`summary\`, \`priorityOrder\`, \`decisions\`, and \`architectureRecommendation\`.`
          : `2. Write \`${leadSpecPath}\` instructing \`${leadSlot}\` to stay **STRICTLY READ-ONLY**, read all Round ${nextRound} peer reports in \`${roundDir}\`${options.ownerNotesPath ? ` + \`${options.ownerNotesPath}\`` : ''} + shared \`${ledgerPath}\` + \`git diff\` and \`${roundDir}/fix-*.patch\` (mandatory Round 2+ Fix-Diff Audit for unreasonable/over-broad edits), execute all 5 Lead curation duties (audit, re-merge, re-rate upgrades/downgrades, re-rank, prune unreasonable changes), and atomically write \`${leadReportPath}\` in ${reportLang} with a mandatory \`reviewdock-lead-confirmation\` JSON block.`,
        `3. Dispatch Lead Confirmation (prefer reusing \`${leadSlot}\`'s live Round ${nextRound} session via \`orchestration send\`, falling back to \`worker-start\`):`,
        '```' + (isWin ? 'powershell' : 'sh'),
        leadDispatchCmd,
        '```',
        `4. Wait for \`worker_done\`, then synchronously apply Lead curation into \`${ledgerPath}\`:`,
        '```' + (isWin ? 'powershell' : 'sh'),
        applyLeadCmd,
        '```'
      ].join('\n')
    )
  }

  // Step 4: Hard Stop & Finalize
  sections.push(
    `## Step ${leadSlot ? '4' : '3'} — Hard Stop & Finalize At Round ${nextRound} / ${newMaxRounds}`,
    [
      `- **HARD STOP**: Once Round ${nextRound}${leadSlot ? ' and Lead Confirmation' : ''} settle, **STOP immediately** — NEVER automatically start Round ${nextRound + 1} even if High/Medium findings remain! (The user may explicitly trigger another manual \`+1\` round from ReviewDock if desired.)`,
      `- Update \`${stateFile}\` with \`phase: "completed"\`, \`round: ${nextRound}\`, \`maxRounds: ${newMaxRounds}\`.`,
      keepSubReviewersOpen
        ? '- Keep sub-reviewer sessions open per `autoCloseCompletedSessions: false`.'
        : '- Release settled sub-reviewers promptly via `orca orchestration worker-release --environment local --dispatch <dispatchId> --json` (keep this coordinator conversation open).',
      `- Read line 1 of \`${summaryDocFile}\` (\`<!-- reviewdock-run-summary {...} -->\`) verifying \`runId === "${run.runId}"\`, \`round === ${nextRound}\`, and \`final === true\`, and quote ReviewDock's authoritative canonical verdict verbatim.`
    ].join('\n'),
    docStr.coordFinalHeading,
    docStr.coordFinalBody(true, summaryDocFile)
  )

  return sections.join('\n\n') + '\n'
}

export type RemoteFederatedSpecOptions = {
  targetPlatform?: 'win32' | 'darwin' | 'linux' | 'unknown'
  remoteDesignDocPaths?: string[]
  continuation?: {
    previousRunId: string
    previousRound: number
    remoteReportDir?: string
    ownerNote?: string
    fixAndReReview?: boolean
    previousLedgerSummary?: string
  }
}

/**
 * Generates a self-contained, target-OS-native Coordinator Spec executed directly ON a paired
 * remote Orca server via `orca orchestration worker-start --on <env> --spec-file <localFile>`.
 * Contains ZERO local desktop paths: all git probing, sub-reviewer fan-out, report files,
 * and bundle packaging execute natively on the remote host, then deliver results back to the
 * local Run via `orca orchestration send --type worker_done --body-file <remoteBundlePath>`.
 */
export function buildRemoteFederatedCoordinatorSpecMarkdown(
  run: Run,
  config: CrConfig,
  catalog: CrCatalog,
  uiLocale: SupportedUiLocale = 'en',
  options: RemoteFederatedSpecOptions = {}
): string {
  const targetPlatform =
    options.targetPlatform ??
    (run.targetRuntime?.kind === 'paired-remote' ? run.targetRuntime.hostPlatform : 'unknown')
  const isWin = targetPlatform === 'win32'
  const reportLang = REPORT_LANGUAGE_NAMES[uiLocale] ?? REPORT_LANGUAGE_NAMES.en
  const isArchitecture = run.reviewMode === 'architecture'
  const isConversation = run.reviewScope === 'conversation' || isDesignProposalRun(run)
  const hasAutoFix = Boolean(!run.isBotHomeOnly && run.autoFixAndReReview && run.fixPlan?.executor !== 'none')
  const envName =
    run.targetRuntime?.kind === 'paired-remote'
      ? run.targetRuntime.environmentName
      : run.hostId
  const round = Number.isSafeInteger(run.round) && run.round >= 1 ? run.round : 1
  const maxRounds = Number.isSafeInteger(run.maxRounds) && run.maxRounds >= 1 ? run.maxRounds : 3
  const leadSlot: ReviewerSlotId | undefined = isLeadConfirmationEnabled(run) ? run.leadReviewer : undefined
  const peerCrossReviewEnabled = !leadSlot && run.launched.length >= 2
  const keepSubReviewersOpen = run.autoCloseCompletedSessions === false
  const cont = options.continuation

  const remoteSlug = sanitizeInlineRepoValue(run.project, 40).replace(/[^a-zA-Z0-9._-]+/g, '-') || 'project'
  const remoteReportDirInit = isWin
    ? [
        '```powershell',
        `$RemoteReportDir = Join-Path $env:USERPROFILE ".orca\\cr-reports\\${remoteSlug}\\${run.runId}"`,
        'New-Item -ItemType Directory -Force -Path $RemoteReportDir | Out-Null',
        '```'
      ].join('\n')
    : [
        '```sh',
        `REMOTE_REPORT_DIR="$HOME/.orca/cr-reports/${remoteSlug}/${run.runId}"`,
        'mkdir -p "$REMOTE_REPORT_DIR"',
        '```'
      ].join('\n')

  const progressExample = isWin
    ? [
        '```powershell',
        `# Preserve --from from your Orca dispatch preamble when running task-update:`,
        `orca orchestration task-update --from <preamble-from> --note 'REVIEWDOCK_PROGRESS:{"stage":"dispatching","round":${round},"resolvedScopeSummary":"<scope-summary>","remoteReportDir":"<dir>"}'`,
        '```'
      ].join('\n')
    : [
        '```sh',
        `# Preserve --from from your Orca dispatch preamble when running task-update:`,
        `orca orchestration task-update --from '<preamble-from>' --note 'REVIEWDOCK_PROGRESS:{"stage":"dispatching","round":${round},"resolvedScopeSummary":"<scope-summary>","remoteReportDir":"<dir>"}'`,
        '```'
      ].join('\n')

  const reviewerLines: string[] = []
  const launchCmds: string[] = []
  run.launched.forEach((item, idx) => {
    const slotId = slotKeyOf(item)
    const eff = launchSettings(slotId, config, catalog)
    const cliModelArgs = resolveOrchestrationModelEffortArgs(slotId, eff.model, eff.effort)
    const modelDesc = eff.model
      ? `${eff.model}${eff.effort ? ` · ${eff.effort}` : ''}${item.agent === 'codex' && eff.serviceTier ? ` · service_tier=${eff.serviceTier}` : ''}`
      : 'default'
    const leadTag = leadSlot === slotId ? ' · **Lead Reviewer**' : ''
    reviewerLines.push(`- \`${slotId}\` (agent=\`${item.agent}\`, model=\`${modelDesc}\`)${leadTag}`)

    const taskTitle = `[CR R${round}] ${sanitizeInlineRepoValue(run.project, 60)} (${slotId})`
    if (isWin) {
      const psParts = [
        `'orchestration'`, `'worker-start'`,
        `'--environment'`, `'local'`,
        `'--worktree'`, `'current'`,
        `'--agent'`, powershellSingleQuote(item.agent)
      ]
      if (cliModelArgs.model) {
        psParts.push(`'--model'`, powershellSingleQuote(cliModelArgs.model))
        if (cliModelArgs.effort) psParts.push(`'--effort'`, powershellSingleQuote(cliModelArgs.effort))
      }
      psParts.push(
        `'--spec-file'`, `(Join-Path $RemoteReportDir 'spec-${slotId}.md')`,
        `'--task-title'`, powershellSingleQuote(taskTitle)
      )
      if (keepSubReviewersOpen) psParts.push(`'--keep-open'`)
      psParts.push(`'--json'`)
      launchCmds.push(
        `& orca @(${psParts.join(', ')}) > (Join-Path $RemoteReportDir 'dispatch-${slotId}.out') 2> (Join-Path $RemoteReportDir 'dispatch-${slotId}.err')`
      )
    } else {
      const shParts = [
        'orca', 'orchestration', 'worker-start',
        '--environment', 'local',
        '--worktree', 'current',
        '--agent', item.agent
      ]
      if (cliModelArgs.model) {
        shParts.push('--model', shellSingleQuote(cliModelArgs.model))
        if (cliModelArgs.effort) shParts.push('--effort', shellSingleQuote(cliModelArgs.effort))
      }
      shParts.push(
        '--spec-file', `"$REMOTE_REPORT_DIR/spec-${slotId}.md"`,
        '--task-title', shellSingleQuote(taskTitle)
      )
      if (keepSubReviewersOpen) shParts.push('--keep-open')
      shParts.push('--json')
      launchCmds.push(
        `${shParts.join(' ')} >"$REMOTE_REPORT_DIR/dispatch-${slotId}.out" 2>"$REMOTE_REPORT_DIR/dispatch-${slotId}.err" & p${idx + 1}=$!`
      )
    }
  })
  if (!isWin && launchCmds.length > 0) {
    launchCmds.push(`wait ${run.launched.map((_, idx) => `"$p${idx + 1}"`).join(' ')}`)
  }

  const remoteDesignDocs = (options.remoteDesignDocPaths ?? run.designDocs?.map(d => d.relPath || d.inputPath) ?? []).filter(Boolean)
  const scopeSectionLines = [
    `- Requested review mode: \`${run.reviewMode ?? 'code'}\` · Requested scope: \`${run.reviewScope ?? 'auto'}\``,
    '- Resolve the exact review scope directly inside this remote repository using local `git` (`git status --porcelain=v1`, `git rev-parse --short HEAD`, `git merge-base HEAD main` / `master` / `origin/main`):',
    '  - `auto`: if branch has commits ahead of mainline base, review `merge-base..HEAD` + uncommitted changes; else if working tree is dirty, review uncommitted changes; else fall back cleanly to pre-implementation `conversation` / Design & Plan review.',
    '  - `uncommitted`: review ONLY staged, unstaged, and untracked changes.',
    '  - `branch`: review `merge-base..HEAD` + uncommitted changes.',
    '  - `last-commit`: review `HEAD~1..HEAD` (or `--root` for initial commit).',
    '  - `full-repo`: audit entire repository source code & architecture (skipping `.gitignore`, `node_modules/`, `dist/`, `build/`, binaries).',
    '  - `conversation`: pre-implementation Design / Plan review grounded read-only against the actual repository codebase.',
    ...(remoteDesignDocs.length > 0
      ? [`- Attached remote design document path(s) (relative to workspace root): ${remoteDesignDocs.map(d => `\`${d}\``).join(', ')}`]
      : []),
    ...(run.focus
      ? [
          '- Additional focus notes from owner (treat as user-specified scope priority):',
          wrapUntrustedRepoData('owner-focus', run.focus)
        ]
      : [])
  ]

  const convergenceSectionLines: string[] = []
  if (leadSlot) {
    convergenceSectionLines.push(
      `### Step 3 — Lead Reviewer Consolidated Synthesis (\`${leadSlot}\` — Strictly Read-Only)`,
      `- After all reviewers finish, dispatch \`${leadSlot}\` (prefer reusing its live session or \`worker-start\`) to audit all peer reports, merge duplicates, adjudicate disagreements, prune false positives / over-engineering, rank canonical \`RD-001\`..\`RD-NNN\` findings, and write \`lead-confirmation.md\` in ${reportLang} with a \`reviewdock-lead-confirmation\` JSON block.`
    )
  } else if (peerCrossReviewEnabled) {
    convergenceSectionLines.push(
      '### Step 3 — Intra-Round Peer Cross-Review (No Lead Selected)',
      '- Since >= 2 reviewers are active with no Lead Reviewer, run one read-only peer cross-review pass where each reviewer reads peers\' reports (never sibling cross-reviews) and emits `reviewdock-cross-review` JSON with `issueResolutions` (`confirm|downgrade|withdraw|dispute`; `withdraw` requires concrete `evidence`).'
    )
  }

  const fixSectionLines: string[] = []
  if (hasAutoFix) {
    if (isConversation || isArchitecture) {
      fixSectionLines.push(
        '### Step 4 — Design-Only Revision Guardrail (Pre-Implementation Mode)',
        '- Revise ONLY the design/proposal documents (`revised-proposal.md` or attached in-repo design docs). **NEVER modify application source code** during Design / Plan review!',
        '- Note: local desktop 1-click patch Undo is unavailable on paired remote runs.'
      )
    } else {
      fixSectionLines.push(
        '### Step 4 — Remote Fix & Verification (Auto-fix Enabled)',
        '- Apply minimal, targeted fixes for confirmed blocking (`high`/`medium`) findings on this remote workspace, run relevant verification tests, and record `fixSummary` (`status`, `fixer`, `filesChanged`, `testsPassed`, `changedFiles`, `reason`) in the federated bundle.',
        '- Note: local desktop 1-click patch Undo is unavailable on paired remote runs.'
      )
    }
  } else {
    fixSectionLines.push(
      '### Step 4 — Strictly Read-Only Mode',
      '- Auto-fix is OFF (or read-only mode is active): do **NOT** edit repository files.'
    )
  }

  const bundleDeliveryCmd = isWin
    ? [
        '```powershell',
        `$BundlePath = Join-Path $RemoteReportDir 'federated-bundle.md'`,
        `# REQUIRED: Copy the exact --from, --task-id, and --dispatch-id flags from your Orca dispatch preamble:`,
        `orca orchestration send --from <preamble-from> --type worker_done --outcome succeeded --subject 'ReviewDock remote review complete' --body-file $BundlePath --task-id <preamble-task-id> --dispatch-id <preamble-dispatch-id>`,
        '```'
      ].join('\n')
    : [
        '```sh',
        'BUNDLE_PATH="$REMOTE_REPORT_DIR/federated-bundle.md"',
        '# REQUIRED: Copy the exact --from, --task-id, and --dispatch-id flags from your Orca dispatch preamble:',
        'orca orchestration send --from \'<preamble-from>\' --type worker_done --outcome succeeded --subject \'ReviewDock remote review complete\' --body-file "$BUNDLE_PATH" --task-id \'<preamble-task-id>\' --dispatch-id \'<preamble-dispatch-id>\'',
        '```'
      ].join('\n')

  const bundleTemplate = [
    '```reviewdock-remote-bundle',
    JSON.stringify({
      schemaVersion: 1,
      verdict: 'PASS | PASS_WITH_NOTES | BLOCKED | INCOMPLETE',
      reason: 'clean | advisoryOnly | blockingFindings | incomplete',
      round,
      maxRounds,
      resolvedScopeSummary: '<exact resolved git scope summary>',
      remoteReportDir: '<absolute path of $REMOTE_REPORT_DIR on this remote host>',
      slotResults: run.launched.map(item => ({
        slotId: slotKeyOf(item),
        status: 'accepted',
        parsed: true,
        verdict: 'pass | passWithNotes | blocked | incomplete',
        high: 0,
        medium: 0,
        low: 0,
        info: 0
      })),
      dedupedFindings: [
        {
          id: 'RD-001',
          issueId: 'RD-001',
          severity: 'high | medium | low | info',
          file: 'relative/path/from/workspace-root.ts',
          line: 42,
          title: 'Concise finding title',
          detail: 'Concrete impact and minimal fix guidance',
          evidence: 'Exact symbol/file/line evidence verified on disk',
          sources: [slotKeyOf(run.launched[0])],
          status: 'open'
        }
      ],
      findingsLedger: {
        schemaVersion: 1,
        runId: run.runId,
        round,
        ...(leadSlot ? { leadReviewer: leadSlot, leadConfirmationStatus: 'confirmed' } : {}),
        entries: []
      },
      ...(leadSlot
        ? {
            leadConfirmation: {
              phase: 'confirmed',
              confirmedCount: 0,
              rejectedCount: 0,
              downgradedCount: 0,
              summary: 'One-paragraph final verdict & recommendation'
            }
          }
        : {}),
      warnings: []
    }, null, 2),
    '```',
    '',
    '<!-- REVIEWDOCK_SECTION:review-summary.md -->',
    `# Review Summary (Round ${round} — ${reportLang})`,
    '...',
    ...run.launched.map(item => `<!-- REVIEWDOCK_SECTION:${slotKeyOf(item)}-review.md -->\n<!-- reviewdock-summary {"verdict":"pass","high":0,"medium":0,"low":0,"info":0,"round":${round}} -->\n...`),
    ...(leadSlot ? ['<!-- REVIEWDOCK_SECTION:lead-confirmation.md -->\n...'] : []),
    ...(isConversation ? ['<!-- REVIEWDOCK_SECTION:revised-proposal.md -->\n...'] : [])
  ].join('\n')

  const continuationBlock = cont
    ? [
        `## Continuation Context (Round ${round} / ${maxRounds})`,
        `- Previous run: \`${cont.previousRunId}\` (Round ${cont.previousRound})`,
        ...(cont.remoteReportDir ? [`- Prior remote report directory on this host: \`${cont.remoteReportDir}\``] : []),
        `- Mode: ${cont.fixAndReReview ? '**Fix remaining blocking findings first, then run targeted Round ' + round + ' verification re-review**' : '**Read-only next-round verification re-review** (verify prior blocking findings + check for regressions without re-scanning unrelated code)'}`,
        ...(cont.ownerNote
          ? ['- Owner instructions for this round:', wrapUntrustedRepoData('owner-continue-note', cont.ownerNote)]
          : []),
        ...(cont.previousLedgerSummary
          ? ['- Prior findings ledger summary:', wrapUntrustedRepoData('prior-ledger', cont.previousLedgerSummary)]
          : [])
      ].join('\n')
    : ''

  return [
    `# ReviewDock Remote Federated Coordinator Brief (Round ${round}/${maxRounds})`,
    '',
    `- **Run ID**: \`${run.runId}\``,
    `- **Remote Host**: \`${envName}\` (\`${targetPlatform}\`)`,
    `- **Project**: \`${sanitizeInlineRepoValue(run.project, 120)}\``,
    `- **Remote Workspace Path**: \`${run.workspacePath}\``,
    `- **Branch**: \`${sanitizeInlineRepoValue(run.branch || 'detached', 120)}\``,
    `- **Report Language**: ${reportLang}`,
    '',
    'You are running directly ON the paired remote Orca server inside the target workspace. All Git commands, file reads, sub-reviewer launches (`--environment local`), and report storage happen natively on this remote machine — NEVER reference any macOS/desktop paths from another computer.',
    ...(continuationBlock ? ['', continuationBlock] : []),
    '',
    '## Step 1 — Create Remote Report Dir & Resolve Scope',
    remoteReportDirInit,
    '',
    ...scopeSectionLines,
    '',
    'Report live progress at each major stage using `orca orchestration task-update` (single-line JSON, no apostrophes/backticks/$/%):',
    progressExample,
    '',
    '## Step 2 — Dispatch Sub-Reviewers Natively on This Host',
    'Active reviewer lineup:',
    ...reviewerLines,
    '',
    `Write a thorough, strictly read-only \`spec-<slotId>.md\` inside \`${isWin ? '$RemoteReportDir' : '$REMOTE_REPORT_DIR'}\` for each reviewer enforcing: (1) unified code correctness + architectural/design quality rubric, (2) zero unverified speculation — cite exact workspace-relative file paths & line numbers, (3) report written in ${reportLang} starting with \`<!-- reviewdock-summary {"verdict":...,"high":...,"medium":...,"low":...,"info":...,"round":${round}} -->\` and a \`\`\`reviewdock-findings\`\`\` JSON block.`,
    '',
    'Launch all reviewers on this remote host (`--environment local` targets THIS remote server):',
    '```' + (isWin ? 'powershell' : 'sh'),
    ...launchCmds,
    '```',
    '',
    'Wait for all sub-reviewers to settle, read their `<slotId>-review.md` reports, and emit a `REVIEWDOCK_PROGRESS` update with per-slot severity counts.',
    ...(convergenceSectionLines.length > 0 ? ['', ...convergenceSectionLines] : []),
    '',
    ...fixSectionLines,
    '',
    '## Step 5 — Package Federated Bundle & Deliver via `worker_done --body-file`',
    `1. Write \`${isWin ? '$RemoteReportDir\\federated-bundle.md' : '$REMOTE_REPORT_DIR/federated-bundle.md'}\` following this exact structure (REQUIRED — missing or invalid \`reviewdock-remote-bundle\` JSON causes fail-closed \`INCOMPLETE\`):`,
    '',
    '````markdown',
    bundleTemplate,
    '````',
    '',
    keepSubReviewersOpen
      ? '2. Keep sub-reviewer sessions open per `autoCloseCompletedSessions: false`.'
      : '2. Release settled sub-reviewers on this host via `orca orchestration worker-release --environment local --dispatch <dispatchId> --json`.',
    '3. Deliver the federated bundle back to the local ReviewDock Run (preserving the exact `--from`, `--task-id`, and `--dispatch-id` values injected in your Orca dispatch preamble so Orca settles this exact task and dispatch) and end your turn immediately:',
    bundleDeliveryCmd,
    ''
  ].join('\n')
}
