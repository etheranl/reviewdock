import type { ArchitectureLensId, CrContinueFixEligibilityReason, CrContinueNextRoundEligibilityReason, LeadRejectionCategory, SessionCloseStatus, SupportedUiLocale } from './protocol'

export type ReviewDocStrings = {
  closeStatus: Record<'closed' | 'alreadyClosed' | 'unsupportedChatSurface' | 'failed' | 'open', string>
  modes: {
    crossReview: string
    singleAuthorFix: string
    multiFix: string
    singleDirectFix: string
    readOnly: string
    architecture: string
    architectureCrossReview: string
    architectureAutoFix: string
  }
  summaryTitle: (project: string, round: number, maxRounds: number) => string
  architectureSummaryTitle: (project: string, round: number, maxRounds: number) => string
  overviewHeading: string
  fieldHeader: string
  valueHeader: string
  verdictField: string
  branchWorkspaceField: string
  modeField: string
  roundRunIdField: string
  lineupField: string
  sessionCleanupField: string
  noneNeeded: string
  orchestrationField: string
  reusedCoordinator: (agent: string, surface: string) => string
  singleCoordinator: (agent: string) => string
  reviewScopeField: string
  focusField: string
  stoppedField: string
  elapsedField: string
  carriedForwardField: string
  carriedForwardTag: string
  carriedForwardFrom: (runId: string) => string
  convergenceHaltField: string
  convergenceHaltText: (oscillation: boolean, prevRound: number, prevBlocking: number, round: number, curBlocking: number, filesNote: string) => string
  unparsedReportField: string
  unparsedReportNotice: (slots: string) => string
  missingVerificationField: string
  missingVerificationNotice: (slots: string, issues: string) => string
  noEvidenceTag: string
  reviewerContribField: string
  historyReviewerContribLabel: string
  reviewerContribEntry: (label: string, reported: number, uniqueConfirmed: number) => string
  ledgerFindingsHeading: string
  ledgerTableHeader: string
  ledgerStateLabels: {
    pending: string
    confirmed: string
    rejected: string
    disputed: string
    toFix: string
    fixed: string
    deferred: string
    acceptedRisk: string
    unverified: string
    passed: string
    failed: string
    userRejected: string
    reviewerWithdrawn: string
    authorRejected: string
    leadConfirmed: string
    leadUpgraded: string
    leadRejected: string
    leadDowngraded: string
    leadMergedInto: (targetId: string) => string
    leadMergedFrom: (ids: string) => string
    leadRejectionCategories: Record<LeadRejectionCategory, string>
  }
  leadReviewerField: string
  leadConfirmationHeading: string
  leadConfirmationReportLabel: string
  leadConfirmingTag: string
  fixPlanField: string
  fixPlanDocLabel: string
  fixPlanStatusText: (phase: string, confirmers: string, attempt: number, maxAttempts: number) => string
  leadConfirmedSummary: (
    lead: string,
    confirmed: number,
    rejected: number,
    downgraded: number,
    added: number,
    upgraded?: number,
    merged?: number,
    prunedUnreasonable?: number
  ) => string
  leadPrunedSummaryLabel: string
  leadMergedSummaryLabel: string
  leadUnparsedNotice: (lead: string, error?: string) => string
  leadArchRecommendationHeading: string
  leadArchConfirmedOptHeading: string
  leadArchAdjudicatedHeading: string
  leadArchRejectedHeading: string
  leadArchTradeOffsHeading: string
  historyLeadConfirmationLabel: string
  coverageField: string
  coverageComplete: string
  coveragePartial: string
  coverageUndeclared: string
  coverageIncompleteNote: (details: string) => string
  coverageIncompleteTip: string
  rejectedFindingsField: string
  rejectedFindingsNotice: (reason?: string) => string
  userSignOffField: string
  userSignOffSummary: (iso: string, reason?: string) => string
  historyUserSignOffLabel: string
  regressionNoticeField: string
  regressionVerifiedWithCount: (count: number) => string
  regressionVerifiedProgress: (verified: number, total: number) => string
  regressionVerifiedGeneric: string
  historyRegressionNoteLabel: string
  unverifiedFixField: string
  unverifiedFixNotice: string
  historyUnverifiedFixLabel: string
  reviewerResultsHeading: string
  reviewerTableHeader: string
  dedupedFindingsHeading: string
  dedupedTableHeader: string
  keyDigestHeading: string
  noteLabel: string
  noBlockingIssues: string
  reportNotAvailable: string
  selfFixHeading: string
  sessionLabel: string
  noFixSummaryYet: string
  nextCrossReviewLabel: (runId: string) => string
  artifactsHeading: string
  runMetadataLabel: string
  projectHistoryLabel: string
  architectureBriefLabel: string
  proposalBriefLabel: string
  archSynthesisHeading: string
  archConsensusHeading: string
  archDivergentHeading: string
  archOpenDecisionsHeading: string
  archSingleReviewerNote: string
  archNoConsensusItems: string
  archDivergentFallback: string
  archSingleDivergentFallback: string
  archOpenDecisionsClean: string
  archOpenDecisionsUnparsedBlocking: (count: number) => string
  archLensesField: string
  historyArchLensesLabel: string
  archLensNames: Record<ArchitectureLensId, string>
  archAlternativesHeading: string
  archSimplerAltLabel: string
  archFalsificationLabel: string
  archCrossReviewField: string
  historyArchOutcomeLabel: string
  archOutcomeConverged: (round: number, maxRounds: number) => string
  archOutcomeMaxRounds: (round: number, maxRounds: number) => string
  archOutcomeDeadlock: (round: number, maxRounds: number) => string
  archOutcomeAwaiting: (nextRound: number, maxRounds: number) => string
  archOutcomeCrossReviewing: (round: number, maxRounds: number) => string
  archOutcomeSingleRound: string
  archCrossReviewHighlightsHeading: string
  archAgreementsLabel: string
  archDisagreementsLabel: string
  archAdditionsLabel: string
  archNextCrossReviewLabel: (runId: string) => string
  historyHeader: (project: string) => string
  historyArchitectureTag: string
  historyRoundLabel: (round: number, maxRounds: number) => string
  historyBranchLabel: string
  historyReviewersLabel: string
  historyClosedLabel: string
  historySummaryLinkLabel: string
  historyOrchestrationLabel: string
  historyScopeLabel: string
  historyFocusLabel: string
  historyElapsedLabel: string
  historyCarriedForwardLabel: string
  historySelfFixLabel: string
  stopReviewHeading: (round: number, maxRounds: number) => string
  stopReviewBody: (reportLang: string, round: number, reportPath: string) => string[]
  stopSingleLine: (round: number, maxRounds: number, reportPath: string) => string
  stopFixHeading: (round: number, maxRounds: number) => string
  stopFixBody: (reportLang: string, reportPath: string) => string[]
  coordStopNotice: (round: number, maxRounds: number, stopFilePath: string) => string
  convergenceHaltNotice: (round: number, maxRounds: number, oscillation: boolean, prevRound: number, prevBlocking: number, curBlocking: number, filesNote: string, stopFilePath: string) => string
  coordFinalHeading: string
  coordFinalBody: (hasFix: boolean, summaryPath: string) => string
  coordArchFinalBody: (briefPath: string, summaryPath: string) => string
  manualExtensionsField: string
  historyManualExtensionsLabel: string
  manualExtensionSummary: (count: number, chain: string, lastHigh: number, lastMedium: number) => string
  continueFixIneligibleError: (reason: CrContinueFixEligibilityReason) => string
  manualContinuationsField: string
  historyManualContinuationsLabel: string
  manualContinuationSummary: (count: number, chain: string, withNotesCount: number) => string
  continueNextRoundIneligibleError: (reason: CrContinueNextRoundEligibilityReason) => string
  ownerNotesLabel: string
  missingTerminalCliError: (agent: string) => string
}

export const REVIEW_DOC_I18N: Record<SupportedUiLocale, ReviewDocStrings> = {
  en: {
    closeStatus: {
      closed: 'Closed',
      alreadyClosed: 'Already closed',
      unsupportedChatSurface: 'Chat tab (manual)',
      failed: 'Close failed',
      open: 'Open'
    },
    modes: {
      crossReview: 'Peer cross-review',
      singleAuthorFix: 'Single-author minimal fix → regression-only verification',
      multiFix: 'Parallel audit → sequential proposer self-fix → regression verification',
      singleDirectFix: 'Single-reviewer self-fix & self-check',
      readOnly: 'Read-only audit',
      architecture: 'Architecture & design review (read-only)',
      architectureCrossReview: 'Architecture & design review · independent + peer cross-review (read-only)',
      architectureAutoFix: 'Architecture & design review · independent + peer cross-review + auto-fix'
    },
    summaryTitle: (p, r, m) => `# Code Review Summary · ${p} (Round ${r} / ${m})`,
    architectureSummaryTitle: (p, r, m) => `# Architecture Review Summary · ${p} (Round ${r} / ${m})`,
    overviewHeading: '## Overview',
    fieldHeader: 'Field',
    valueHeader: 'Value',
    verdictField: 'Verdict',
    branchWorkspaceField: 'Branch / Workspace',
    modeField: 'Mode',
    roundRunIdField: 'Round / Run ID',
    lineupField: 'Lineup',
    sessionCleanupField: 'Session Cleanup',
    noneNeeded: 'None needed',
    orchestrationField: 'Orchestration',
    reusedCoordinator: (agent, surface) => `Reused active ${surface} (${agent}) → Orca Orchestration`,
    singleCoordinator: (agent) => `Single coordinator (${agent}) → Orca Orchestration`,
    reviewScopeField: 'Review Scope',
    focusField: 'Focus',
    stoppedField: 'Stopped',
    elapsedField: 'Elapsed',
    carriedForwardField: 'Carried Forward',
    carriedForwardTag: 'Carried',
    carriedForwardFrom: (id) => `from \`${id}\``,
    convergenceHaltField: 'Convergence Halt',
    unparsedReportField: 'Unparsed Report',
    unparsedReportNotice: (slots) => `Unable to parse report(s) from ${slots}; re-run the affected reviewer(s)`,
    coverageField: 'Coverage',
    coverageComplete: 'Complete',
    coveragePartial: 'Partial',
    coverageUndeclared: 'Undeclared',
    coverageIncompleteNote: (details) => `Full-repo coverage incomplete: ${details}`,
    coverageIncompleteTip: 'Tip: For large or skipped files, use diff or module-scoped reviews; splitting oversized core files by responsibility can also improve review depth.',
    rejectedFindingsField: 'Dismissed Blockers',
    userSignOffField: 'User Sign-Off',
    userSignOffSummary: (iso, reason) => (reason ? `Signed off by user at ${iso} (${reason})` : `Signed off by user at ${iso}`),
    historyUserSignOffLabel: 'Signed off',
    regressionNoticeField: 'Verification Scope',
    regressionVerifiedWithCount: count =>
      `Regression check passed: verified ${count} blocking finding${count === 1 ? '' : 's'} from the previous round; full scope was not re-reviewed.`,
    regressionVerifiedProgress: (verified, total) =>
      `Verified ${verified} / ${total} blocking finding${total === 1 ? '' : 's'}; full scope was not re-reviewed.`,
    missingVerificationField: 'Missing Verification',
    missingVerificationNotice: (slots, issues) =>
      `Missing reviewdock-verification from ${slots} for ${issues}; re-run verification`,
    noEvidenceTag: 'No evidence',
    reviewerContribField: 'Reviewer Findings',
    historyReviewerContribLabel: 'Reviewer findings',
    reviewerContribEntry: (label, reported, uniqueConfirmed) =>
      `${label} ${reported} (${uniqueConfirmed} unique confirmed)`,
    ledgerFindingsHeading: '## Findings Ledger',
    ledgerTableHeader: '| ID | Severity | Location | Issue | State | Flagged By |',
    ledgerStateLabels: {
      pending: 'Pending',
      confirmed: 'Confirmed',
      rejected: 'Rejected',
      disputed: 'Disputed',
      toFix: 'To fix',
      fixed: 'Fixed',
      deferred: 'Deferred',
      acceptedRisk: 'Accepted risk',
      unverified: 'Unverified',
      passed: 'Verified',
      failed: 'Verify failed',
      userRejected: 'User rejected',
      reviewerWithdrawn: 'Withdrawn (evidenced)',
      authorRejected: 'Author rejected',
      leadConfirmed: 'Confirmed by Lead',
      leadUpgraded: 'Upgraded by Lead',
      leadRejected: 'Rejected by Lead',
      leadDowngraded: 'Downgraded by Lead',
      leadMergedInto: (targetId) => `Merged → ${targetId}`,
      leadMergedFrom: (ids) => `merged from ${ids}`,
      leadRejectionCategories: {
        'false-positive': 'False positive',
        'unreasonable-change': 'Pruned · Unreasonable change',
        'over-engineering': 'Pruned · Over-engineering',
        'out-of-scope': 'Pruned · Out of scope',
        duplicate: 'Pruned · Duplicate'
      }
    },
    leadReviewerField: 'Lead Reviewer',
    leadConfirmationHeading: '## Lead Reviewer Final Confirmation',
    leadConfirmationReportLabel: 'Lead confirmation report',
    leadConfirmingTag: 'Lead confirming…',
    fixPlanField: 'Fix plan confirmation',
    fixPlanDocLabel: 'Fix plan',
    fixPlanStatusText: (phase, confirmers, attempt, maxAttempts) =>
      phase === 'approved'
        ? `Approved by ${confirmers} (attempt ${attempt}/${maxAttempts})`
        : phase === 'rejected'
          ? `**Rejected / halted** (${confirmers}, attempt ${attempt}/${maxAttempts})`
          : phase === 'unparsed' || phase === 'failed'
            ? `**Unverified / failed** (${confirmers}, attempt ${attempt}/${maxAttempts})`
            : phase === 'revising'
              ? `Revising plan (${confirmers}, attempt ${attempt}/${maxAttempts})`
              : `Confirming fix plan (${confirmers}, attempt ${attempt}/${maxAttempts})`,
    leadConfirmedSummary: (lead, c, r, d, a, u = 0, m = 0, pu = 0) =>
      `Confirmed by \`${lead}\` (${c} confirmed${u > 0 ? ` · ${u} upgraded` : ''}${m > 0 ? ` · ${m} merged` : ''} · ${r} rejected${pu > 0 ? ` (${pu} unreasonable)` : ''} · ${d} downgraded${a > 0 ? ` · +${a} added` : ''})`,
    leadPrunedSummaryLabel: 'Pruned / Rejected',
    leadMergedSummaryLabel: 'Collapsed duplicates',
    leadUnparsedNotice: (lead, err) =>
      `Lead confirmation by \`${lead}\` failed or unparsed (fail-closed — verdict held as INCOMPLETE)${err ? `: ${err}` : ''}`,
    leadArchRecommendationHeading: '## Lead-Confirmed Final Architecture Optimization Recommendation',
    leadArchConfirmedOptHeading: '### Confirmed Consensus Optimizations',
    leadArchAdjudicatedHeading: '### Adjudicated Disagreements',
    leadArchRejectedHeading: '### Rejected / Pruned Proposals',
    leadArchTradeOffsHeading: '### Remaining Owner-Level Trade-offs',
    historyLeadConfirmationLabel: 'Lead confirmation',
    regressionVerifiedGeneric:
      'Regression check passed: verified fixes from the previous round; full scope was not re-reviewed.',
    historyRegressionNoteLabel: 'Regression check',
    unverifiedFixField: 'Independent Re-Review',
    unverifiedFixNotice: 'Fix was not independently re-verified (single-reviewer fix mode).',
    historyUnverifiedFixLabel: 'Verification warning',
    rejectedFindingsNotice: (reason) =>
      reason
        ? `Blocking finding(s) dismissed as false positives — awaiting user confirmation (${reason})`
        : 'Blocking finding(s) dismissed as false positives — awaiting user confirmation',
    convergenceHaltText: (osc, pr, pb, r, cb, fn) =>
      `${osc ? 'Oscillation detected' : 'Blocking count did not decrease'} (R${pr}: ${pb} → R${r}: ${cb}${fn}); auto-fix paused for human decision`,
    reviewerResultsHeading: '## Reviewer Results',
    reviewerTableHeader: '| Reviewer | Model / Effort | Verdict | H / M / L / I | Session | Full Report |',
    dedupedFindingsHeading: '## Deduplicated Findings',
    dedupedTableHeader: '| Severity | Location | Issue | Flagged By |',
    keyDigestHeading: '## Key Findings Digest',
    noteLabel: 'Note',
    noBlockingIssues: '- No blocking issues noted (see full report).',
    reportNotAvailable: '- Report not available.',
    selfFixHeading: '## Self-Fix & Cross-Review Handoff',
    sessionLabel: 'session',
    noFixSummaryYet: '- No fix summary recorded yet.',
    nextCrossReviewLabel: (id) => `- **Next Cross-Review Round**: [\`${id}\`](../${id}/review-summary.md)`,
    artifactsHeading: '## Artifacts',
    runMetadataLabel: 'Run metadata',
    projectHistoryLabel: 'Project review history',
    architectureBriefLabel: 'Architecture decision brief',
    proposalBriefLabel: 'Distilled proposal brief',
    archSynthesisHeading: '## Architecture Decision Synthesis',
    archConsensusHeading: '### 1. Multi-Reviewer Consensus Risks',
    archDivergentHeading: '### 2. Divergent Trade-offs & Route Disagreements',
    archOpenDecisionsHeading: '### 3. Open Decisions Needed From You',
    archSingleReviewerNote: 'Single-reviewer architecture audit — multi-reviewer cross-consensus does not apply.',
    archNoConsensusItems: '- No findings were independently flagged by 2+ reviewers in this round.',
    archDivergentFallback: '- Compare individual reviewer reports for alternative architectural trade-offs and route comparisons.',
    archSingleDivergentFallback: '- Single-reviewer perspective only; inspect the full report’s Trade-offs & Alternative Approaches section.',
    archOpenDecisionsClean: '- No blocking High/Medium architectural risks; review any advisory notes and Open Questions before implementation.',
    archOpenDecisionsUnparsedBlocking: (n) =>
      n > 0
        ? `- ${n} blocking High/Medium architectural risk(s) reported by the summary gate could not be extracted into structured findings; inspect the individual reviewer reports above before proceeding.`
        : '- Blocking architectural risk(s) were reported by the summary gate without structured findings; inspect the individual reviewer reports above before proceeding.',
    archLensesField: 'Review Lenses',
    historyArchLensesLabel: 'Lenses',
    archLensNames: {
      'failure-consistency': 'Failure & Consistency',
      'security-trust': 'Security & Trust',
      'simplicity-alternatives': 'Simplicity & Alternatives',
      'evolution-operability': 'Evolvability & Operability',
      'balanced-synthesis': 'Balanced Synthesis'
    },
    archAlternativesHeading: '### Simpler Alternatives & Falsification Conditions',
    archSimplerAltLabel: 'Simpler alternative',
    archFalsificationLabel: 'Reversal condition',
    archCrossReviewField: 'Cross-Review Convergence',
    historyArchOutcomeLabel: 'Cross-review',
    archOutcomeConverged: (r, m) => `Converged after Round ${r}/${m} peer cross-review`,
    archOutcomeMaxRounds: (r, m) => `Reached maxRounds (${r}/${m}) with open trade-offs`,
    archOutcomeDeadlock: (r, m) => `Halted at Round ${r}/${m} (disagreements did not converge — escalated to owner)`,
    archOutcomeAwaiting: (nr, m) => `Independent round settled; awaiting Round ${nr}/${m} peer cross-review`,
    archOutcomeCrossReviewing: (r, m) => `Peer cross-review in progress (Round ${r}/${m})`,
    archOutcomeSingleRound: 'Single-round independent architecture review',
    archCrossReviewHighlightsHeading: '### Peer Cross-Review Highlights',
    archAgreementsLabel: 'Adopted / Agreed',
    archDisagreementsLabel: 'Open Disagreements',
    archAdditionsLabel: 'Newly Surfaced',
    archNextCrossReviewLabel: (id) => `- **Next Peer Cross-Review Round**: [\`${id}\`](../${id}/review-summary.md)`,
    historyHeader: (p) => `# ReviewDock History · ${p}\n\n> Concise rolling ledger of review rounds, key findings, self-fix outcomes, and report links so closing review tabs never loses context.\n\n`,
    historyArchitectureTag: 'Architecture',
    historyRoundLabel: (r, m) => `Round ${r}/${m}`,
    historyBranchLabel: 'Branch',
    historyReviewersLabel: 'Reviewers',
    historyClosedLabel: 'Closed',
    historySummaryLinkLabel: 'Summary',
    historyOrchestrationLabel: 'Orchestration',
    historyScopeLabel: 'Scope',
    historyFocusLabel: 'Focus',
    historyElapsedLabel: 'Elapsed',
    historyCarriedForwardLabel: 'Carried forward',
    historySelfFixLabel: 'Self-fix',
    stopReviewHeading: (r, m) => `[ReviewDock Stop Review Directive — Round ${r} / ${m}]`,
    stopReviewBody: (lang, r, rp) => [
      'The user has manually stopped this code review round. **Stop immediately** — do not inspect additional files, run more commands, or expand the review.',
      'Conclude right here and immediately list **all defects found so far**:',
      '- Group every defect by severity (High / Medium / Low / Info) with exact file paths, line numbers, root cause, and suggested fix;',
      '- If no defects have been found so far, explicitly state what you checked and report 0 findings;',
      '- Remain strictly read-only and do not modify any project files.',
      `Write the report in ${lang} and include this single-line machine-readable summary comment on line 1:`,
      `<!-- reviewdock-summary {"round":${r},"verdict":"PASS|PASS_WITH_NOTES|BLOCKED","high":0,"medium":0,"low":0,"info":0} -->`,
      `Publish this final summary report immediately to: ${rp} (and also list all defects found so far in this reply).`
    ],
    stopSingleLine: (r, m, rp) =>
      `[ReviewDock Stop Review — Round ${r}/${m}] Stop inspecting additional files immediately. Conclude right here, list all defects found so far grouped by High/Medium/Low/Info with file paths and line numbers, include <!-- reviewdock-summary {"round":${r},"verdict":"PASS|PASS_WITH_NOTES|BLOCKED","high":0,"medium":0,"low":0,"info":0} --> on line 1, and write the report to ${rp}`,
    stopFixHeading: (r, m) => `[ReviewDock Stop Fix Directive — Round ${r} / ${m}]`,
    stopFixBody: (lang, rp) => [
      'The user has manually stopped the automatic fix & re-review loop. **Stop editing immediately** — do not make additional changes, commit, or push.',
      `Write a brief summary in ${lang} listing files already modified, verification status, and all remaining defects with this line-1 header:`,
      '<!-- reviewdock-fix-summary {"status":"blocked","filesChanged":0,"testsPassed":false} -->',
      `Publish immediately to: ${rp} (and also list remaining defects in this reply).`
    ],
    coordStopNotice: (r, m, sf) =>
      `[ReviewDock Stop Review — Round ${r}/${m}] Written ${sf}. Stop immediately: do NOT modify any project files, stop dispatching workers or follow-up rounds, and summarize only the findings collected so far.`,
    convergenceHaltNotice: (r, m, osc, pr, pb, cb, fn, sf) =>
      `[ReviewDock Convergence Halt — Round ${r}/${m}] ${osc ? 'Oscillation detected' : 'Blocking count did not decrease'} (R${pr}: ${pb} -> R${r}: ${cb}${fn}). Written ${sf}. Stop auto-fixing immediately, do NOT modify any project files, and escalate the remaining blockers/conflict to the user for human decision.`,
    coordFinalHeading: '## Final Report To User',
    coordFinalBody: (hasFix, sp) =>
      hasFix
        ? `Once all reviews (and any fix / verification rounds) finish, read line 1 of the final round's \`review-summary.md\` (\`<finalRoundDir>/review-summary.md\` if you opened a follow-up round, otherwise \`${sp}\`) (\`<!-- reviewdock-run-summary {...} -->\`), confirm that final round's \`runId\`, \`round\`, \`final: true\`, and that your latest disposition is reconciled, then quote its \`verdict\` verbatim in this conversation alongside deduplicated findings (with file:line), fixes/dispositions & rationale, and any items needing human decision. If the plugin has not settled yet after retries, defer to the ReviewDock panel instead of declaring a verdict yourself. Never run \`git commit\` or \`git push\`.`
        : `Once all reviews finish, read line 1 of \`${sp}\` (\`<!-- reviewdock-run-summary {...} -->\`), confirm \`runId\`, \`round\`, and \`final: true\`, then quote its \`verdict\` verbatim in this conversation alongside per-reviewer results and deduplicated findings (with file:line). If the plugin has not settled yet after retries, defer to the ReviewDock panel instead of declaring a verdict yourself. Remain strictly read-only: do NOT modify project files, apply patches, or run \`git commit\` / \`git push\`.`,
    coordArchFinalBody: (bp, sp) =>
      `Once all architecture rounds settle (Round 1 independent reviews plus any Round 2..maxRounds peer cross-review rounds), synthesize ONE unified, actionable read-only **Final Architecture Optimization Recommendation** structured into:\n1. **Round Progression & Convergence Outcome** — independent Round 1 → peer cross-review Round 2..k → whether peers converged early, reached \`maxRounds\`, or halted on deadlock;\n2. **Prioritized Consensus Architecture Optimization Recommendations** — ranked concrete improvements adopted across reviewers;\n3. **Resolved Disagreements & Revisions** — positions revised or adopted after peer challenge and the technical rationale;\n4. **Unresolved Trade-offs & Open Decisions** — any remaining material disagreements requiring owner decision (never manufacture fake consensus);\n5. **Simpler Alternatives & Overturn Conditions** — simpler designs and concrete conditions that would invalidate the recommendation.\nAtomically write this final synthesis inside the final round's report directory (temp file + rename) to \`${bp}\` (do **NOT** edit \`${sp}\` directly — ReviewDock auto-generates it and embeds \`architecture-brief.md\` automatically), then present the same Final Architecture Optimization Recommendation directly in this conversation and point to \`${sp}\`. Remain strictly read-only: NEVER modify project files, apply patches, run \`git commit\` / \`git push\`, or exceed \`maxRounds\`.`,
    manualExtensionsField: 'Manual Extensions',
    historyManualExtensionsLabel: 'Manual extension',
    manualExtensionSummary: (count, chain, h, m) =>
      count === 1
        ? `+1 round (${chain}; remaining ${h}H / ${m}M)`
        : `${count}x (+1 each: ${chain}; last remaining ${h}H / ${m}M)`,
    continueFixIneligibleError: (reason) => {
      switch (reason) {
        case 'architecture-mode': return 'Architecture review mode is strictly read-only and cannot continue with code fixes.'
        case 'bot-home-readonly': return 'Bot Home review mode is strictly read-only and cannot continue with code fixes.'
        case 'fix-disabled': return 'Auto-fix is disabled for this review run (read-only).'
        case 'non-git': return 'Auto-fix requires a Git repository for safe patch rollback.'
        case 'no-origin-session': return 'No reusable active chat or idle terminal session found. Focus your session first or switch fixer to Reviewers.'
        case 'run-active': return 'A review run is currently active. Wait for it to settle before continuing.'
        case 'incomplete-run': return 'This round is incomplete or unparsed. Use Retry instead of continuing +1 round.'
        case 'no-blocking-findings': return 'No remaining actionable High or Medium findings require another fix round.'
        case 'not-settled-at-cap': return 'This run has not reached maxRounds or halted yet.'
        default: return 'Cannot continue fix & re-review for this run.'
      }
    },
    manualContinuationsField: 'Manual Continuations',
    historyManualContinuationsLabel: 'Manual continuation',
    manualContinuationSummary: (count, chain, withNotes) =>
      `${count}x (${chain}${withNotes > 0 ? `; ${withNotes} with owner notes` : ''})`,
    continueNextRoundIneligibleError: (reason) => {
      switch (reason) {
        case 'bot-home-readonly': return 'Bot Home review mode is strictly single-round read-only and cannot continue.'
        case 'auto-fix-enabled': return 'Auto-fix is enabled for this run; use Fix & re-review (+1 round) instead.'
        case 'run-active': return 'A review run is currently active. Wait for it to settle before continuing.'
        case 'incomplete-run': return 'This round is incomplete or unparsed. Use Retry instead.'
        default: return 'Cannot continue to the next round for this run.'
      }
    },
    ownerNotesLabel: 'Owner Notes',
    missingTerminalCliError: (agent) =>
      `Orca launched ${agent} in terminal CLI mode, but the '${agent}' executable was not found in PATH. Switch ${agent} to native Chat in Orca, install its CLI into your terminal PATH, or move an available agent first.`
  },

  zh: {
    closeStatus: {
      closed: '已自动关闭',
      alreadyClosed: '已关闭',
      unsupportedChatSurface: 'Chat 标签 (需手动关)',
      failed: '关闭失败',
      open: '保持打开'
    },
    modes: {
      crossReview: '交叉复审',
      singleAuthorFix: '原对话单点修复 → 严格回归复核',
      multiFix: '并行只读评审 → 发现者依次自修 → 回归复核',
      singleDirectFix: '单评审自修并自检',
      readOnly: '严格只读评审',
      architecture: '架构方案评审（严格只读）',
      architectureCrossReview: '架构方案评审 · 独立评审 + 多轮同行交叉评审（严格只读）',
      architectureAutoFix: '架构方案评审 · 独立评审 + 同行互审 + 自动修复'
    },
    summaryTitle: (p, r, m) => `# 代码评审纪要 · ${p}（第 ${r} / ${m} 轮）`,
    architectureSummaryTitle: (p, r, m) => `# 架构方案评审纪要 · ${p}（第 ${r} / ${m} 轮）`,
    overviewHeading: '## 概要',
    fieldHeader: '项目',
    valueHeader: '内容',
    verdictField: '结论',
    branchWorkspaceField: '分支 / 工作区',
    modeField: '模式',
    roundRunIdField: '轮次 / 运行 ID',
    lineupField: '代理核算',
    sessionCleanupField: '对话清理',
    noneNeeded: '无需关闭',
    orchestrationField: '调度方式',
    reusedCoordinator: (agent) => `复用当前对话 (${agent}) → Orca Orchestration`,
    singleCoordinator: (agent) => `单主控会话 (${agent}) → Orca Orchestration`,
    reviewScopeField: '审阅范围',
    focusField: '补充重点',
    stoppedField: '手动停止',
    elapsedField: '耗时',
    carriedForwardField: '结转复用',
    carriedForwardTag: '沿用',
    carriedForwardFrom: (id) => `来自 \`${id}\``,
    convergenceHaltField: '收敛熔断',
    unparsedReportField: '报告解析失败',
    unparsedReportNotice: (slots) => `${slots} 的报告无法解析，请重跑对应评审者`,
    coverageField: '覆盖声明',
    coverageComplete: '完整覆盖',
    coveragePartial: '部分覆盖',
    coverageUndeclared: '未声明',
    coverageIncompleteNote: (details) => `全仓覆盖不完整：${details}`,
    coverageIncompleteTip: '提示：对跳过或抽查的大文件，可改用变更范围或按模块定向深审；长期也可按职责拆分超大核心文件以提升审阅深度。',
    rejectedFindingsField: '误报驳回待确认',
    userSignOffField: '用户签收',
    userSignOffSummary: (iso, reason) => (reason ? `经用户确认通过（${iso} · ${reason}）` : `经用户确认通过（${iso}）`),
    historyUserSignOffLabel: '用户签收',
    regressionNoticeField: '复核范围',
    regressionVerifiedWithCount: count =>
      `回归复核通过：已验证上轮 ${count} 项阻塞问题，未重新全量审阅。`,
    regressionVerifiedProgress: (verified, total) =>
      `已验证 ${verified} / ${total} 条阻断级发现；本轮没有重新审阅全部范围。`,
    missingVerificationField: '缺失复核回报',
    missingVerificationNotice: (slots, issues) =>
      `${slots} 缺失对 ${issues} 的 reviewdock-verification 复核回报，请重跑对应复审`,
    noEvidenceTag: '无证据',
    reviewerContribField: '评审发现统计',
    historyReviewerContribLabel: '评审发现',
    reviewerContribEntry: (label, reported, uniqueConfirmed) =>
      `${label} ${reported}（独有确认 ${uniqueConfirmed}）`,
    ledgerFindingsHeading: '## 逐条发现台账',
    ledgerTableHeader: '| 编号 | 级别 | 位置 | 问题 | 状态 | 检出代理 |',
    ledgerStateLabels: {
      pending: '待定',
      confirmed: '已确认',
      rejected: '已驳回',
      disputed: '有争议',
      toFix: '待修复',
      fixed: '已修复',
      deferred: '已延期',
      acceptedRisk: '已接受风险',
      unverified: '未验证',
      passed: '已验证',
      failed: '验证未通过',
      userRejected: '用户已驳回',
      reviewerWithdrawn: '复审已撤回（有反证）',
      authorRejected: '作者驳回待确认',
      leadConfirmed: 'Lead 已确认',
      leadUpgraded: 'Lead 已升级',
      leadRejected: 'Lead 驳回误报',
      leadDowngraded: 'Lead 已降级',
      leadMergedInto: (targetId) => `已合并 → ${targetId}`,
      leadMergedFrom: (ids) => `合并了 ${ids}`,
      leadRejectionCategories: {
        'false-positive': '误报',
        'unreasonable-change': '已裁剪 · 不合理改动',
        'over-engineering': '已裁剪 · 过度设计',
        'out-of-scope': '已裁剪 · 超出范围',
        duplicate: '已裁剪 · 重复'
      }
    },
    leadReviewerField: 'Lead Reviewer',
    leadConfirmationHeading: '## Lead Reviewer 最终确认',
    leadConfirmationReportLabel: 'Lead 最终确认报告',
    leadConfirmingTag: 'Lead 最终确认中…',
    fixPlanField: '修复思路确认',
    fixPlanDocLabel: '修复思路',
    fixPlanStatusText: (phase, confirmers, attempt, maxAttempts) =>
      phase === 'approved'
        ? `已由 ${confirmers} 确认（第 ${attempt}/${maxAttempts} 次）`
        : phase === 'rejected'
          ? `**已拒绝 / 停机**（${confirmers}，第 ${attempt}/${maxAttempts} 次）`
          : phase === 'unparsed' || phase === 'failed'
            ? `**未通过解析 / 失败**（${confirmers}，第 ${attempt}/${maxAttempts} 次）`
            : phase === 'revising'
              ? `修订修复思路中（${confirmers}，第 ${attempt}/${maxAttempts} 次）`
              : `确认修复思路中（${confirmers}，第 ${attempt}/${maxAttempts} 次）`,
    leadConfirmedSummary: (lead, c, r, d, a, u = 0, m = 0, pu = 0) =>
      `已由 \`${lead}\` 最终确认（确认 ${c}${u > 0 ? ` · 升级 ${u}` : ''}${m > 0 ? ` · 合并 ${m}` : ''} · 驳回 ${r}${pu > 0 ? `（含不合理改动 ${pu}）` : ''} · 降级 ${d}${a > 0 ? ` · 新增 ${a}` : ''}）`,
    leadPrunedSummaryLabel: '已驳回 / 裁剪',
    leadMergedSummaryLabel: '已合并重复项',
    leadUnparsedNotice: (lead, err) =>
      `\`${lead}\` 的 Lead 最终确认缺失或解析失败（Fail-Closed — 结论保持 INCOMPLETE）${err ? `：${err}` : ''}`,
    leadArchRecommendationHeading: '## Lead 最终确认的架构优化建议',
    leadArchConfirmedOptHeading: '### 已确认的共识优化项',
    leadArchAdjudicatedHeading: '### 已裁决的分歧项',
    leadArchRejectedHeading: '### 已驳回 / 裁剪的方案',
    leadArchTradeOffsHeading: '### 待负责人决断的战略权衡',
    historyLeadConfirmationLabel: 'Lead 最终确认',
    regressionVerifiedGeneric:
      '回归复核通过：已验证上轮修复内容，未重新全量审阅。',
    historyRegressionNoteLabel: '回归复核',
    unverifiedFixField: '独立复核',
    unverifiedFixNotice: '该修复未经独立复审验证（单评审者直接修复模式）。',
    historyUnverifiedFixLabel: '复核提示',
    rejectedFindingsNotice: (reason) =>
      reason
        ? `阻断级发现被判为误报，待用户确认（理由：${reason}）`
        : '阻断级发现被判为误报，待用户确认',
    convergenceHaltText: (osc, pr, pb, r, cb, fn) =>
      `${osc ? '同文件震荡' : '连续两轮中高危未下降'}（R${pr}: ${pb} → R${r}: ${cb}${fn}），已停止自动修复并交由人工裁决`,
    reviewerResultsHeading: '## 各代理评审结果',
    reviewerTableHeader: '| 代理 | 模型 / 强度 | 结论 | H / M / L / I | 对话状态 | 详细报告 |',
    dedupedFindingsHeading: '## 去重缺陷清单',
    dedupedTableHeader: '| 级别 | 位置 | 问题 | 检出代理 |',
    keyDigestHeading: '## 关键缺陷与结论摘录',
    noteLabel: '失败/备注',
    noBlockingIssues: '- 无阻塞问题（详见完整报告）。',
    reportNotAvailable: '- 报告未落盘。',
    selfFixHeading: '## 自修记录与复审衔接',
    sessionLabel: '对话',
    noFixSummaryYet: '- 暂无修复摘录。',
    nextCrossReviewLabel: (id) => `- **下一轮交叉复审**：[\`${id}\`](../${id}/review-summary.md)`,
    artifactsHeading: '## 归档索引',
    runMetadataLabel: '运行元数据',
    projectHistoryLabel: '项目评审历史',
    architectureBriefLabel: '架构决策简报',
    proposalBriefLabel: '提炼方案摘要',
    archSynthesisHeading: '## 架构决策综合',
    archConsensusHeading: '### 1. 多评审共识风险（Multi-Reviewer Consensus Risks）',
    archDivergentHeading: '### 2. 分歧权衡与路线争议（Divergent Trade-offs & Route Disagreements）',
    archOpenDecisionsHeading: '### 3. 待你拍板的开放决策（Open Decisions Needed From You）',
    archSingleReviewerNote: '单评审架构方案审计——仅有一位评审参与，不适用多评审交叉共识。',
    archNoConsensusItems: '- 本轮未出现 2 位及以上评审共同指出的共识风险。',
    archDivergentFallback: '- 请结合各评审完整报告中的「权衡与替代方案」章节比较不同路线取舍。',
    archSingleDivergentFallback: '- 本轮为单评审视角；请查阅完整报告中的「权衡与替代方案」章节。',
    archOpenDecisionsClean: '- 未检出阻断级高/中危架构风险；编码实施前请确认其余建议项与开放问题。',
    archOpenDecisionsUnparsedBlocking: (n) =>
      n > 0
        ? `- 摘要门禁共报告 ${n} 项阻断级高/中危架构风险，但未能解析为结构化缺陷条目；请在实施前逐一核查上方各评审完整报告。`
        : '- 摘要门禁已报告阻断级架构风险，但未能解析为结构化缺陷条目；请在实施前逐一核查上方各评审完整报告。',
    archLensesField: '评审视角',
    historyArchLensesLabel: '视角',
    archLensNames: {
      'failure-consistency': '失败与一致性',
      'security-trust': '安全与信任边界',
      'simplicity-alternatives': '简洁性与替代方案',
      'evolution-operability': '可演进与可运维',
      'balanced-synthesis': '综合视角'
    },
    archAlternativesHeading: '### 替代方案与推翻条件',
    archSimplerAltLabel: '更简替代方案',
    archFalsificationLabel: '推翻条件',
    archCrossReviewField: '交叉评审收敛',
    historyArchOutcomeLabel: '交叉评审',
    archOutcomeConverged: (r, m) => `第 ${r}/${m} 轮同行交叉评审后已达成收敛`,
    archOutcomeMaxRounds: (r, m) => `已达最大轮次（${r}/${m}），保留待拍板权衡`,
    archOutcomeDeadlock: (r, m) => `第 ${r}/${m} 轮分歧未收敛已止损，交由负责人决策`,
    archOutcomeAwaiting: (nr, m) => `独立评审已完成，等待进入第 ${nr}/${m} 轮同行交叉评审`,
    archOutcomeCrossReviewing: (r, m) => `同行交叉评审进行中（第 ${r}/${m} 轮）`,
    archOutcomeSingleRound: '单轮独立架构方案评审',
    archCrossReviewHighlightsHeading: '### 同行交叉评审要点',
    archAgreementsLabel: '采纳 / 共识',
    archDisagreementsLabel: '保留分歧',
    archAdditionsLabel: '新增发现',
    archNextCrossReviewLabel: (id) => `- **下一轮同行交叉评审**: [\`${id}\`](../${id}/review-summary.md)`,
    historyHeader: (p) => `# ReviewDock 评审记录 · ${p}\n\n> 审阅完成后自动汇总各轮关键发现、修复结果与报告索引；审阅对话关闭后仍可在此完整回溯上下文。\n\n`,
    historyArchitectureTag: '架构方案',
    historyRoundLabel: (r, m) => `第 ${r}/${m} 轮`,
    historyBranchLabel: '分支',
    historyReviewersLabel: '代理',
    historyClosedLabel: '对话关闭',
    historySummaryLinkLabel: '完整纪要',
    historyOrchestrationLabel: '调度',
    historyScopeLabel: '范围',
    historyFocusLabel: '重点',
    historyElapsedLabel: '耗时',
    historyCarriedForwardLabel: '结转复用',
    historySelfFixLabel: '自修',
    stopReviewHeading: (r, m) => `[ReviewDock 停止评审指令 — 第 ${r} / ${m} 轮]`,
    stopReviewBody: (lang, r, rp) => [
      '用户已手动停止本轮代码评审。请**立即停止**继续阅读更多文件、执行命令或扩展分析。',
      '请到此为止，把你**目前为止已经发现的所有缺陷**立即完整列出并汇总：',
      '- 按严重度（High / Medium / Low / Info）分组，写明每项缺陷的精确文件路径、行号、问题描述与修复建议；',
      '- 如目前尚未发现明确缺陷，也请明确说明已检查范围及当前 0 项发现；',
      '- 保持只读，不要修改任何项目文件。',
      `请使用 ${lang} 输出，并在报告第一行附上单行机器可读汇总注释：`,
      `<!-- reviewdock-summary {"round":${r},"verdict":"PASS|PASS_WITH_NOTES|BLOCKED","high":0,"medium":0,"low":0,"info":0} -->`,
      `请立即将这份收尾报告原子发布到：${rp}（并在当前对话中也完整列出全部已发现缺陷）。`
    ],
    stopSingleLine: (r, m, rp) =>
      `[ReviewDock 停止评审 — 第 ${r}/${m} 轮] 请立即停止继续分析，到此为止，按 High/Medium/Low/Info 列出目前发现的全部缺陷（含文件路径与行号），在第一行附上 <!-- reviewdock-summary {"round":${r},"verdict":"PASS|PASS_WITH_NOTES|BLOCKED","high":0,"medium":0,"low":0,"info":0} --> 并发布到 ${rp}`,
    stopFixHeading: (r, m) => `[ReviewDock 停止修复指令 — 第 ${r} / ${m} 轮]`,
    stopFixBody: (lang, rp) => [
      '用户已手动停止自动修复闭环。请**立即停止**继续编辑文件或扩大改动，保持工作区当前改动不被提交（禁止 `git commit` / `git push`）。',
      `请使用 ${lang} 立即汇总目前已修改的文件、已验证情况以及尚未修复的剩余缺陷，第一行附：`,
      '<!-- reviewdock-fix-summary {"status":"blocked","filesChanged":0,"testsPassed":false} -->',
      `并立即写入：${rp}（同时在当前对话中列出所有剩余缺陷）。`
    ],
    coordStopNotice: (r, m, sf) =>
      `[ReviewDock 停止评审 — 第 ${r}/${m} 轮] 已写入 ${sf}。请立即停手：不要再修改任何项目文件，停止继续调度评审员或后续轮次，仅汇总目前已完成的结果。`,
    convergenceHaltNotice: (r, m, osc, pr, pb, cb, fn, sf) =>
      `[ReviewDock 收敛熔断 — 第 ${r}/${m} 轮] 已检测到${osc ? '同文件震荡' : '连续两轮中高危缺陷未下降'}（R${pr}: ${pb} → R${r}: ${cb}${fn}），并已原子写入 ${sf}。请立即停止自动修复、严禁继续修改项目文件，并将当前未决阻断项与冲突交由用户人工裁决。`,
    coordFinalHeading: '## 结案汇报',
    coordFinalBody: (hasFix, sp) =>
      hasFix
        ? `全部评审（及修复复核）完成后，先读取最终轮次目录的 \`review-summary.md\`（若开启了后续复审轮次则读 \`<finalRoundDir>/review-summary.md\`，否则读 \`${sp}\`）第 1 行（\`<!-- reviewdock-run-summary {...} -->\`），核对该最终轮次的 \`runId\`、\`round\`、\`final: true\` 且已对账你最新提交的处置，再原样引用其中的 \`verdict\` 向用户汇报（附去重缺陷与文件行号、处置/修复与验证结果，以及需人工确认事项）；若重试后仍未结算，请说明“插件尚未结算，以 ReviewDock 面板为准”，严禁自行宣布通过。严禁自动执行 \`git commit\` 或 \`git push\`。`
        : `全部评审完成后，先读取 \`${sp}\` 第 1 行（\`<!-- reviewdock-run-summary {...} -->\`），核对 \`runId\`、\`round\` 与 \`final: true\`，再原样引用其中的 \`verdict\` 向用户汇报只读总结（各评审结果与去重缺陷/文件行号）；若重试后仍未结算，请说明“插件尚未结算，以 ReviewDock 面板为准”，严禁自行宣布通过。全程保持严格只读：严禁修改任何项目文件、应用补丁或执行 \`git commit\` / \`git push\`。`,
    coordArchFinalBody: (bp, sp) =>
      `全部架构评审轮次（第 1 轮独立评审及第 2..maxRounds 轮同行交叉评审）完成后，请综合所有轮次产出一份统一、可落地的只读**最终架构优化建议**，结构包含：\n1. **轮次演进与收敛结果**——说明第 1 轮独立评审 → 第 2..k 轮同行交叉评审的过程，以及最终是提前收敛、达到 \`maxRounds\` 还是分歧止损；\n2. **高优先级共识架构优化建议**——按优先级列出多方评审共识/互相采纳的具体优化方案；\n3. **已解决分歧与立场修正**——说明经同行质疑后修正或采纳的设计变化及技术依据；\n4. **未决权衡与待你拍板的决策**——如仍存在实质分歧，诚实呈现各方案权衡交由你决策（严禁伪造共识）；\n5. **更简替代方案与推翻/失效条件**——给出更简洁的替代设计与会推翻当前建议的具体条件。\n请先在最终轮次的报告目录内以临时文件 + 原子重命名写入 \`${bp}\`（**严禁**直接编辑 \`${sp}\`，该文件由 ReviewDock 自动生成并自动嵌入 \`architecture-brief.md\`），随后在当前对话直接呈现该最终架构优化建议并附上纪要路径 \`${sp}\`。全程保持严格只读：严禁修改任何项目文件、应用补丁、执行 \`git commit\` / \`git push\` 或超出 \`maxRounds\`。`,
    manualExtensionsField: '手动续轮',
    historyManualExtensionsLabel: '手动续轮',
    manualExtensionSummary: (count, chain, h, m) =>
      count === 1
        ? `+1 轮（${chain}；续轮前剩余 ${h} 高 / ${m} 中）`
        : `共 ${count} 次（每次 +1 轮：${chain}；最近一次剩余 ${h} 高 / ${m} 中）`,
    continueFixIneligibleError: (reason) => {
      switch (reason) {
        case 'architecture-mode': return '架构评审模式为严格只读，无法执行代码修复续轮。'
        case 'bot-home-readonly': return 'Bot 主目录评审为严格只读，无法执行代码修复续轮。'
        case 'fix-disabled': return '本次评审未开启自动修复（只读模式），无法继续修复并复审。'
        case 'non-git': return '自动修复需要 Git 仓库以支持补丁回滚，当前非 Git 目录无法继续修复。'
        case 'no-origin-session': return '未检测到可复用的当前会话或空闲终端，请先聚焦目标会话或将修复方式切换为“评审代理”。'
        case 'run-active': return '当前工作区已有正在执行的评审，请等待本轮结束后再试。'
        case 'incomplete-run': return '本轮报告未完整或无法解析，请使用“重试”而非“续审 +1 轮”。'
        case 'no-blocking-findings': return '当前没有剩余可执行的高危或中危阻塞问题，无需继续修复。'
        case 'not-settled-at-cap': return '当前评审尚未达到最大轮次或暂停状态。'
        default: return '当前评审状态不满足继续修复并复审的条件。'
      }
    },
    manualContinuationsField: '手动续轮',
    historyManualContinuationsLabel: '手动续轮',
    manualContinuationSummary: (count, chain, withNotes) =>
      `${count} 次（${chain}${withNotes > 0 ? `；含 ${withNotes} 次补充说明` : ''}）`,
    continueNextRoundIneligibleError: (reason) => {
      switch (reason) {
        case 'bot-home-readonly': return 'Bot Home 审阅模式固定为单轮只读，不能继续下一轮。'
        case 'auto-fix-enabled': return '当前运行已开启自动修复，请使用“修复并复审 +1 轮”。'
        case 'run-active': return '当前有评审运行正在执行，请等待其结束后再继续。'
        case 'incomplete-run': return '当前轮次未完整结束或报告无法解析，请使用重试。'
        default: return '当前运行无法继续下一轮。'
      }
    },
    ownerNotesLabel: '补充说明',
    missingTerminalCliError: (agent) =>
      `Orca 以终端 CLI 方式启动了 ${agent}，但本机 PATH 中未找到 '${agent}' 可执行文件。请在 Orca 中将 ${agent} 切换为原生 Chat、安装其 CLI 并加入终端 PATH，或调整首位评审代理。`
  },

  'zh-Hant': {
    closeStatus: {
      closed: '已自動關閉',
      alreadyClosed: '已關閉',
      unsupportedChatSurface: 'Chat 分頁（需手動關閉）',
      failed: '關閉失敗',
      open: '保持開啟'
    },
    modes: {
      crossReview: '交叉複審',
      singleAuthorFix: '原對話單點修復 → 嚴格回歸複核',
      multiFix: '並行唯讀評審 → 發現者依序自修 → 回歸覆核',
      singleDirectFix: '單評審自修並自檢',
      readOnly: '嚴格唯讀評審',
      architecture: '架構方案評審（嚴格唯讀）',
      architectureCrossReview: '架構方案評審 · 獨立評審 + 多輪同儕交叉評審（嚴格唯讀）',
      architectureAutoFix: '架構方案評審 · 獨立評審 + 同儕互審 + 自動修復'
    },
    summaryTitle: (p, r, m) => `# 程式碼評審紀要 · ${p}（第 ${r} / ${m} 輪）`,
    architectureSummaryTitle: (p, r, m) => `# 架構方案評審紀要 · ${p}（第 ${r} / ${m} 輪）`,
    overviewHeading: '## 概要',
    fieldHeader: '項目',
    valueHeader: '內容',
    verdictField: '結論',
    branchWorkspaceField: '分支 / 工作區',
    modeField: '模式',
    roundRunIdField: '輪次 / 執行 ID',
    lineupField: '代理核算',
    sessionCleanupField: '對話清理',
    noneNeeded: '無需關閉',
    orchestrationField: '排程方式',
    reusedCoordinator: (agent) => `複用目前對話 (${agent}) → Orca Orchestration`,
    singleCoordinator: (agent) => `單主控工作階段 (${agent}) → Orca Orchestration`,
    reviewScopeField: '審閱範圍',
    focusField: '補充重點',
    stoppedField: '手動停止',
    elapsedField: '耗時',
    carriedForwardField: '結轉沿用',
    carriedForwardTag: '沿用',
    carriedForwardFrom: (id) => `來自 \`${id}\``,
    convergenceHaltField: '收斂熔斷',
    unparsedReportField: '報告解析失敗',
    unparsedReportNotice: (slots) => `${slots} 的報告無法解析，請重跑對應評審者`,
    coverageField: '覆蓋聲明',
    coverageComplete: '完整覆蓋',
    coveragePartial: '部分覆蓋',
    coverageUndeclared: '未聲明',
    coverageIncompleteNote: (details) => `全倉覆蓋不完整：${details}`,
    coverageIncompleteTip: '提示：對跳過或抽查的大檔案，可改用變更範圍或依模組定向深審；長期亦可依職責拆分超大核心檔案，以提升審閱深度。',
    rejectedFindingsField: '誤報駁回待確認',
    userSignOffField: '使用者簽收',
    userSignOffSummary: (iso, reason) => (reason ? `經使用者確認通過（${iso} · ${reason}）` : `經使用者確認通過（${iso}）`),
    historyUserSignOffLabel: '使用者簽收',
    regressionNoticeField: '覆核範圍',
    regressionVerifiedWithCount: count =>
      `回歸覆核通過：已驗證上輪 ${count} 項阻塞問題，未重新全量審閱。`,
    regressionVerifiedProgress: (verified, total) =>
      `已驗證 ${verified} / ${total} 條阻斷級發現；本輪沒有重新審閱全部範圍。`,
    missingVerificationField: '缺失覆核回報',
    missingVerificationNotice: (slots, issues) =>
      `${slots} 缺失對 ${issues} 的 reviewdock-verification 覆核回報，請重跑對應複審`,
    noEvidenceTag: '無證據',
    reviewerContribField: '評審發現統計',
    historyReviewerContribLabel: '評審發現',
    reviewerContribEntry: (label, reported, uniqueConfirmed) =>
      `${label} ${reported}（獨有確認 ${uniqueConfirmed}）`,
    ledgerFindingsHeading: '## 逐條發現台帳',
    ledgerTableHeader: '| 編號 | 級別 | 位置 | 問題 | 狀態 | 檢出代理 |',
    ledgerStateLabels: {
      pending: '待定',
      confirmed: '已確認',
      rejected: '已駁回',
      disputed: '有爭議',
      toFix: '待修復',
      fixed: '已修復',
      deferred: '已延期',
      acceptedRisk: '已接受風險',
      unverified: '未驗證',
      passed: '已驗證',
      failed: '驗證未通過',
      userRejected: '使用者已駁回',
      reviewerWithdrawn: '複審已撤回（有反證）',
      authorRejected: '作者駁回待確認',
      leadConfirmed: 'Lead 已確認',
      leadUpgraded: 'Lead 已升級',
      leadRejected: 'Lead 駁回誤報',
      leadDowngraded: 'Lead 已降級',
      leadMergedInto: (targetId) => `已合併 → ${targetId}`,
      leadMergedFrom: (ids) => `合併了 ${ids}`,
      leadRejectionCategories: {
        'false-positive': '誤報',
        'unreasonable-change': '已裁剪 · 不合理改動',
        'over-engineering': '已裁剪 · 過度設計',
        'out-of-scope': '已裁剪 · 超出範圍',
        duplicate: '已裁剪 · 重複'
      }
    },
    leadReviewerField: 'Lead Reviewer',
    leadConfirmationHeading: '## Lead Reviewer 最終確認',
    leadConfirmationReportLabel: 'Lead 最終確認報告',
    leadConfirmingTag: 'Lead 最終確認中…',
    fixPlanField: '修復思路確認',
    fixPlanDocLabel: '修復思路',
    fixPlanStatusText: (phase, confirmers, attempt, maxAttempts) =>
      phase === 'approved'
        ? `已由 ${confirmers} 確認（第 ${attempt}/${maxAttempts} 次）`
        : phase === 'rejected'
          ? `**已拒絕 / 停機**（${confirmers}，第 ${attempt}/${maxAttempts} 次）`
          : phase === 'unparsed' || phase === 'failed'
            ? `**未通過解析 / 失敗**（${confirmers}，第 ${attempt}/${maxAttempts} 次）`
            : phase === 'revising'
              ? `修訂修復思路中（${confirmers}，第 ${attempt}/${maxAttempts} 次）`
              : `確認修復思路中（${confirmers}，第 ${attempt}/${maxAttempts} 次）`,
    leadConfirmedSummary: (lead, c, r, d, a, u = 0, m = 0, pu = 0) =>
      `已由 \`${lead}\` 最終確認（確認 ${c}${u > 0 ? ` · 升級 ${u}` : ''}${m > 0 ? ` · 合併 ${m}` : ''} · 駁回 ${r}${pu > 0 ? `（含不合理改動 ${pu}）` : ''} · 降級 ${d}${a > 0 ? ` · 新增 ${a}` : ''}）`,
    leadPrunedSummaryLabel: '已駁回 / 裁剪',
    leadMergedSummaryLabel: '已合併重複項',
    leadUnparsedNotice: (lead, err) =>
      `\`${lead}\` 的 Lead 最終確認缺失或解析失敗（Fail-Closed — 結論維持 INCOMPLETE）${err ? `：${err}` : ''}`,
    leadArchRecommendationHeading: '## Lead 最終確認的架構優化建議',
    leadArchConfirmedOptHeading: '### 已確認的共識優化項',
    leadArchAdjudicatedHeading: '### 已裁決的分歧項',
    leadArchRejectedHeading: '### 已駁回 / 裁剪的方案',
    leadArchTradeOffsHeading: '### 待負責人決斷的戰略權衡',
    historyLeadConfirmationLabel: 'Lead 最終確認',
    regressionVerifiedGeneric:
      '回歸覆核通過：已驗證上輪修復內容，未重新全量審閱。',
    historyRegressionNoteLabel: '回歸覆核',
    unverifiedFixField: '獨立覆核',
    unverifiedFixNotice: '該修復未經獨立覆審驗證（單一評審者直接修復模式）。',
    historyUnverifiedFixLabel: '覆核提示',
    rejectedFindingsNotice: (reason) =>
      reason
        ? `阻斷級發現被判為誤報，待使用者確認（理由：${reason}）`
        : '阻斷級發現被判為誤報，待使用者確認',
    convergenceHaltText: (osc, pr, pb, r, cb, fn) =>
      `${osc ? '同檔案震盪' : '連續兩輪中高危未下降'}（R${pr}: ${pb} → R${r}: ${cb}${fn}），已停止自動修復並交由人工裁決`,
    reviewerResultsHeading: '## 各代理評審結果',
    reviewerTableHeader: '| 代理 | 模型 / 強度 | 結論 | H / M / L / I | 對話狀態 | 詳細報告 |',
    dedupedFindingsHeading: '## 去重缺陷清單',
    dedupedTableHeader: '| 級別 | 位置 | 問題 | 檢出代理 |',
    keyDigestHeading: '## 關鍵缺陷與結論摘錄',
    noteLabel: '失敗/備註',
    noBlockingIssues: '- 無阻塞問題（詳見完整報告）。',
    reportNotAvailable: '- 報告尚未寫入。',
    selfFixHeading: '## 自修紀錄與複審銜接',
    sessionLabel: '對話',
    noFixSummaryYet: '- 暫無修復摘錄。',
    nextCrossReviewLabel: (id) => `- **下一輪交叉複審**：[\`${id}\`](../${id}/review-summary.md)`,
    artifactsHeading: '## 歸檔索引',
    runMetadataLabel: '執行中繼資料',
    projectHistoryLabel: '專案評審歷史',
    architectureBriefLabel: '架構決策簡報',
    proposalBriefLabel: '提煉方案摘要',
    archSynthesisHeading: '## 架構決策綜合',
    archConsensusHeading: '### 1. 多評審共識風險（Multi-Reviewer Consensus Risks）',
    archDivergentHeading: '### 2. 分歧權衡與路線爭議（Divergent Trade-offs & Route Disagreements）',
    archOpenDecisionsHeading: '### 3. 待您拍板的開放決策（Open Decisions Needed From You）',
    archSingleReviewerNote: '單評審架構方案稽核——僅有一位評審參與，不適用多評審交叉共識。',
    archNoConsensusItems: '- 本輪未出現 2 位以上評審共同指出的共識風險。',
    archDivergentFallback: '- 請對照各評審完整報告中的權衡與替代方案章節比較路線取捨。',
    archSingleDivergentFallback: '- 本輪為單評審視角；請檢視完整報告中的權衡與替代方案章節。',
    archOpenDecisionsClean: '- 未檢出阻斷級高/中危架構風險；實作前請確認其餘建議與開放問題。',
    archOpenDecisionsUnparsedBlocking: (n) =>
      n > 0
        ? `- 摘要門禁共回報 ${n} 項阻斷級高/中危架構風險，但未能解析為結構化缺陷條目；請於實作前檢視上方各評審完整報告。`
        : '- 摘要門禁已回報阻斷級架構風險，但未能解析為結構化缺陷條目；請於實作前檢視上方各評審完整報告。',
    archLensesField: '評審視角',
    historyArchLensesLabel: '視角',
    archLensNames: {
      'failure-consistency': '失敗與一致性',
      'security-trust': '安全與信任邊界',
      'simplicity-alternatives': '簡潔性與替代方案',
      'evolution-operability': '可演進與可維運',
      'balanced-synthesis': '綜合視角'
    },
    archAlternativesHeading: '### 替代方案與推翻條件',
    archSimplerAltLabel: '更簡替代方案',
    archFalsificationLabel: '推翻條件',
    archCrossReviewField: '交叉評審收斂',
    historyArchOutcomeLabel: '交叉評審',
    archOutcomeConverged: (r, m) => `第 ${r}/${m} 輪同儕交叉評審後已達成收斂`,
    archOutcomeMaxRounds: (r, m) => `已達最大輪次（${r}/${m}），保留待拍板權衡`,
    archOutcomeDeadlock: (r, m) => `第 ${r}/${m} 輪分歧未收斂已止損，交由負責人決策`,
    archOutcomeAwaiting: (nr, m) => `獨立評審已完成，等待進入第 ${nr}/${m} 輪同儕交叉評審`,
    archOutcomeCrossReviewing: (r, m) => `同儕交叉評審進行中（第 ${r}/${m} 輪）`,
    archOutcomeSingleRound: '單輪獨立架構方案評審',
    archCrossReviewHighlightsHeading: '### 同儕交叉評審要點',
    archAgreementsLabel: '採納 / 共識',
    archDisagreementsLabel: '保留分歧',
    archAdditionsLabel: '新增發現',
    archNextCrossReviewLabel: (id) => `- **下一輪同儕交叉評審**: [\`${id}\`](../${id}/review-summary.md)`,
    historyHeader: (p) => `# ReviewDock 評審紀錄 · ${p}\n\n> 審閱完成後自動彙整各輪關鍵發現、修復結果與報告索引；評審對話關閉後仍可在此完整回溯上下文。\n\n`,
    historyArchitectureTag: '架構方案',
    historyRoundLabel: (r, m) => `第 ${r}/${m} 輪`,
    historyBranchLabel: '分支',
    historyReviewersLabel: '代理',
    historyClosedLabel: '對話關閉',
    historySummaryLinkLabel: '完整紀要',
    historyOrchestrationLabel: '排程',
    historyScopeLabel: '範圍',
    historyFocusLabel: '重點',
    historyElapsedLabel: '耗時',
    historyCarriedForwardLabel: '結轉沿用',
    historySelfFixLabel: '自修',
    stopReviewHeading: (r, m) => `[ReviewDock 停止評審指令 — 第 ${r} / ${m} 輪]`,
    stopReviewBody: (lang, r, rp) => [
      '使用者已手動停止本輪程式碼評審。請**立即停止**繼續閱讀更多檔案、執行指令或擴大分析。',
      '請到此為止，將你**目前為止已發現的所有缺陷**立即完整列出並彙整：',
      '- 按嚴重度（High / Medium / Low / Info）分組，寫明每項缺陷的精確檔案路徑、行號、問題描述與修復建議；',
      '- 如目前尚未發現明確缺陷，也請明確說明已檢查範圍及目前 0 項發現；',
      '- 保持唯讀，切勿修改任何專案檔案。',
      `請使用 ${lang} 輸出，並在報告第一行附上單行機器可讀彙整註解：`,
      `<!-- reviewdock-summary {"round":${r},"verdict":"PASS|PASS_WITH_NOTES|BLOCKED","high":0,"medium":0,"low":0,"info":0} -->`,
      `請立即將這份收尾報告原子發佈至：${rp}（並在目前對話中也完整列出全部已發現缺陷）。`
    ],
    stopSingleLine: (r, m, rp) =>
      `[ReviewDock 停止評審 — 第 ${r}/${m} 輪] 請立即停止繼續分析，到此為止，按 High/Medium/Low/Info 列出目前發現的全部缺陷（含檔案路徑與行號），在第一行附上 <!-- reviewdock-summary {"round":${r},"verdict":"PASS|PASS_WITH_NOTES|BLOCKED","high":0,"medium":0,"low":0,"info":0} --> 並發佈至 ${rp}`,
    stopFixHeading: (r, m) => `[ReviewDock 停止修復指令 — 第 ${r} / ${m} 輪]`,
    stopFixBody: (lang, rp) => [
      '使用者已手動停止自動修復閉環。請**立即停止**繼續編輯檔案或擴大改動，保持工作區目前改動不被提交（禁止 `git commit` / `git push`）。',
      `請使用 ${lang} 立即彙整目前已修改的檔案、已驗證情況以及尚未修復的剩餘缺陷，第一行附：`,
      '<!-- reviewdock-fix-summary {"status":"blocked","filesChanged":0,"testsPassed":false} -->',
      `並立即寫入：${rp}（同時在目前對話中列出所有剩餘缺陷）。`
    ],
    coordStopNotice: (r, m, sf) =>
      `[ReviewDock 停止評審 — 第 ${r}/${m} 輪] 已寫入 ${sf}。請立即停手：切勿再修改任何專案檔案，停止繼續排程評審員或後續輪次，僅彙整目前已完成之結果。`,
    convergenceHaltNotice: (r, m, osc, pr, pb, cb, fn, sf) =>
      `[ReviewDock 收斂熔斷 — 第 ${r}/${m} 輪] 已偵測到${osc ? '同檔案震盪' : '連續兩輪中高危缺陷未下降'}（R${pr}: ${pb} → R${r}: ${cb}${fn}），並已原子寫入 ${sf}。請立即停止自動修復、嚴禁繼續修改專案檔案，並將目前未決阻斷項與衝突交由使用者人工裁決。`,
    coordFinalHeading: '## 結案彙報',
    coordFinalBody: (hasFix, sp) =>
      hasFix
        ? `全部評審（及修復複核）完成後，先讀取最終輪次目錄的 \`review-summary.md\`（若開啟了後續複審輪次則讀 \`<finalRoundDir>/review-summary.md\`，否則讀 \`${sp}\`）第 1 行（\`<!-- reviewdock-run-summary {...} -->\`），核對該最終輪次的 \`runId\`、\`round\`、\`final: true\` 且已對帳最新處置，再原樣引用其中的 \`verdict\` 向使用者彙報（附去重缺陷與檔案行號、處置/修復與驗證結果，以及需人工確認事項）；若重試後仍未結算，請說明「外掛尚未結算，以 ReviewDock 面板為準」，嚴禁自行宣告通過。嚴禁自動執行 \`git commit\` 或 \`git push\`。`
        : `全部評審完成後，先讀取 \`${sp}\` 第 1 行（\`<!-- reviewdock-run-summary {...} -->\`），核對 \`runId\`、\`round\` 與 \`final: true\`，再原樣引用其中的 \`verdict\` 向使用者彙報唯讀總結（各評審結果與去重缺陷/檔案行號）；若重試後仍未結算，請說明「外掛尚未結算，以 ReviewDock 面板為準」，嚴禁自行宣告通過。全程保持嚴格唯讀：嚴禁修改任何專案檔案、套用修補或執行 \`git commit\` / \`git push\`。`,
    coordArchFinalBody: (bp, sp) =>
      `全部架構評審輪次（第 1 輪獨立評審及第 2..maxRounds 輪同儕交叉評審）完成後，請綜合所有輪次產出一份統一、可落地的唯讀**最終架構優化建議**，結構包含：\n1. **輪次演進與收斂結果**——說明第 1 輪獨立評審 → 第 2..k 輪同儕交叉評審歷程，以及最終為提前收斂、達到 \`maxRounds\` 或分歧止損；\n2. **高優先共識架構優化建議**——依優先級列出多方評審共識／互相採納的具體優化方案；\n3. **已解決分歧與立場修正**——說明經同儕質疑後修正或採納的設計變化與技術依據；\n4. **未決權衡與待您拍板的決策**——若仍存在實質分歧，誠實呈現各方案權衡交由您決策（嚴禁偽造共識）；\n5. **更簡替代方案與推翻／失效條件**——提供更簡潔的替代設計與會推翻目前建議的具體條件。\n請先於最終輪次報告目錄內以暫存檔＋原子重新命名寫入 \`${bp}\`（**切勿**直接編輯 \`${sp}\`，該檔由 ReviewDock 自動產生並嵌入 \`architecture-brief.md\`），再於目前對話直接呈現並附上紀要路徑 \`${sp}\`。全程嚴格唯讀：嚴禁修改專案檔案、套用修補、執行 \`git commit\` / \`git push\` 或超出 \`maxRounds\`。`,
    manualExtensionsField: '手動續輪',
    historyManualExtensionsLabel: '手動續輪',
    manualExtensionSummary: (count, chain, h, m) =>
      count === 1
        ? `+1 輪（${chain}；續輪前剩餘 ${h} 高 / ${m} 中）`
        : `共 ${count} 次（每次 +1 輪：${chain}；最近一次剩餘 ${h} 高 / ${m} 中）`,
    continueFixIneligibleError: (reason) => {
      switch (reason) {
        case 'architecture-mode': return '架構評審模式為嚴格唯讀，無法執行程式碼修復續輪。'
        case 'bot-home-readonly': return 'Bot 主目錄評審為嚴格唯讀，無法執行程式碼修復續輪。'
        case 'fix-disabled': return '本次評審未開啟自動修復（唯讀模式），無法繼續修復並複審。'
        case 'non-git': return '自動修復需要 Git 儲存庫以支援補丁回滾，目前非 Git 目錄無法繼續修復。'
        case 'no-origin-session': return '未偵測到可複用的目前對話或閒置終端，請先聚焦目標對話或將修復方式切換為「評審代理」。'
        case 'run-active': return '目前工作區已有正在執行的評審，請等待本輪結束後再試。'
        case 'incomplete-run': return '本輪報告未完整或無法解析，請使用「重試」而非「續審 +1 輪」。'
        case 'no-blocking-findings': return '目前沒有剩餘可執行的高危或中危阻塞問題，無需繼續修復。'
        case 'not-settled-at-cap': return '目前評審尚未達到最大輪次或暫停狀態。'
        default: return '目前評審狀態不符合繼續修復並複審的條件。'
      }
    },
    manualContinuationsField: '手動續輪',
    historyManualContinuationsLabel: '手動續輪',
    manualContinuationSummary: (count, chain, withNotes) =>
      `${count} 次（${chain}${withNotes > 0 ? `；含 ${withNotes} 次補充說明` : ''}）`,
    continueNextRoundIneligibleError: (reason) => {
      switch (reason) {
        case 'bot-home-readonly': return 'Bot Home 審閱模式固定為單輪唯讀，無法繼續下一輪。'
        case 'auto-fix-enabled': return '目前執行已開啟自動修復，請使用「修復並複審 +1 輪」。'
        case 'run-active': return '目前有評審執行正在進行，請等待其結束後再繼續。'
        case 'incomplete-run': return '目前輪次未完整結束或報告無法解析，請使用重試。'
        default: return '目前執行無法繼續下一輪。'
      }
    },
    ownerNotesLabel: '補充說明',
    missingTerminalCliError: (agent) =>
      `Orca 以終端 CLI 模式啟動了 ${agent}，但本機 PATH 中找不到 '${agent}' 執行檔。請在 Orca 中將 ${agent} 切換為原生 Chat、安裝其 CLI 並加入終端 PATH，或調整首位評審代理。`
  },

  ja: {
    closeStatus: {
      closed: '自動終了',
      alreadyClosed: '終了済み',
      unsupportedChatSurface: 'チャットタブ（手動）',
      failed: '終了失敗',
      open: '継続中'
    },
    modes: {
      crossReview: '相互クロスレビュー',
      singleAuthorFix: '単一修正 → 回帰限定検証',
      multiFix: '並列読み取り専用監査 → 指摘者の順次自己修正 → 回帰検証',
      singleDirectFix: '単一レビュアー自己修正・自己検証',
      readOnly: '読み取り専用監査',
      architecture: '設計・構成レビュー（読み取り専用）',
      architectureCrossReview: '設計・構成レビュー · 独立レビュー＋相互クロスレビュー（読み取り専用）',
      architectureAutoFix: '設計・構成レビュー · 独立レビュー＋相互レビュー＋自動修正'
    },
    summaryTitle: (p, r, m) => `# コードレビュー要約 · ${p}（ラウンド ${r} / ${m}）`,
    architectureSummaryTitle: (p, r, m) => `# 設計・構成レビュー要約 · ${p}（ラウンド ${r} / ${m}）`,
    overviewHeading: '## 概要',
    fieldHeader: '項目',
    valueHeader: '内容',
    verdictField: '判定',
    branchWorkspaceField: 'ブランチ / ワークスペース',
    modeField: 'モード',
    roundRunIdField: 'ラウンド / 実行 ID',
    lineupField: 'レビュアー構成',
    sessionCleanupField: 'セッション整理',
    noneNeeded: '不要',
    orchestrationField: 'オーケストレーション',
    reusedCoordinator: (agent, surface) => `既存 ${surface} 再利用 (${agent}) → Orca Orchestration`,
    singleCoordinator: (agent) => `単一コーディネーター (${agent}) → Orca Orchestration`,
    reviewScopeField: 'レビュー範囲',
    focusField: '重点項目',
    stoppedField: '手動停止',
    elapsedField: '所要時間',
    carriedForwardField: '引き継ぎ',
    carriedForwardTag: '引き継ぎ',
    carriedForwardFrom: (id) => `\`${id}\` より`,
    convergenceHaltField: '収束サーキットブレーカー',
    unparsedReportField: '解析不能レポート',
    unparsedReportNotice: (slots) => `${slots} のレポートを解析できませんでした。該当レビュアーを再実行してください`,
    coverageField: 'カバレッジ宣言',
    coverageComplete: '完全カバー',
    coveragePartial: '部分カバー',
    coverageUndeclared: '未宣言',
    coverageIncompleteNote: (details) => `全リポジトリのカバレッジが不完全です: ${details}`,
    coverageIncompleteTip: 'ヒント：スキップまたは抜粋された大きなファイルには、差分レビューやモジュール単位のレビューが有効です。肥大化したコアファイルを責務ごとに分割すると、レビューの深度も高まります。',
    rejectedFindingsField: '誤検知却下（確認待ち）',
    userSignOffField: 'ユーザー承認',
    userSignOffSummary: (iso, reason) => (reason ? `ユーザー確認により通過（${iso}・${reason}）` : `ユーザー確認により通過（${iso}）`),
    historyUserSignOffLabel: 'ユーザー承認',
    regressionNoticeField: '再確認範囲',
    regressionVerifiedWithCount: count =>
      `回帰チェック通過：前回ラウンドのブロッキング指摘 ${count} 件を検証しました（全範囲の再レビューは未実施）。`,
    regressionVerifiedProgress: (verified, total) =>
      `ブロッキング指摘 ${verified} / ${total} 件を検証しました（全範囲の再レビューは未実施）。`,
    missingVerificationField: '検証結果欠落',
    missingVerificationNotice: (slots, issues) =>
      `${slots} が ${issues} の reviewdock-verification を出力していません。対象レビュアーを再実行してください`,
    noEvidenceTag: '根拠なし',
    reviewerContribField: 'レビュアー検出統計',
    historyReviewerContribLabel: '検出統計',
    reviewerContribEntry: (label, reported, uniqueConfirmed) =>
      `${label} ${reported}（単独確認 ${uniqueConfirmed}）`,
    ledgerFindingsHeading: '## 指摘台帳',
    ledgerTableHeader: '| ID | 重要度 | 場所 | 指摘内容 | 状態 | 検出元 |',
    ledgerStateLabels: {
      pending: '未判定',
      confirmed: '確認済み',
      rejected: '却下',
      disputed: '係争中',
      toFix: '修正予定',
      fixed: '修正済み',
      deferred: '先送り',
      acceptedRisk: 'リスク受容',
      unverified: '未検証',
      passed: '検証済み',
      failed: '検証失敗',
      userRejected: 'ユーザー却下',
      reviewerWithdrawn: '反証付き撤回',
      authorRejected: '作成者却下',
      leadConfirmed: 'Lead 確認済み',
      leadUpgraded: 'Lead 格上げ',
      leadRejected: 'Lead 却下（誤検知）',
      leadDowngraded: 'Lead 格下げ',
      leadMergedInto: (targetId) => `統合 → ${targetId}`,
      leadMergedFrom: (ids) => `${ids} を統合`,
      leadRejectionCategories: {
        'false-positive': '誤検知',
        'unreasonable-change': '除外 · 不合理な変更',
        'over-engineering': '除外 · 過剰設計',
        'out-of-scope': '除外 · 範囲外',
        duplicate: '除外 · 重複'
      }
    },
    leadReviewerField: 'Lead Reviewer',
    leadConfirmationHeading: '## Lead Reviewer 最終確認',
    leadConfirmationReportLabel: 'Lead 最終確認レポート',
    leadConfirmingTag: 'Lead 確認中…',
    fixPlanField: '修正方針の確認',
    fixPlanDocLabel: '修正方針',
    fixPlanStatusText: (phase, confirmers, attempt, maxAttempts) =>
      phase === 'approved'
        ? `${confirmers} が承認（${attempt}/${maxAttempts} 回目）`
        : phase === 'rejected'
          ? `**却下 / 停止**（${confirmers}、${attempt}/${maxAttempts} 回目）`
          : phase === 'unparsed' || phase === 'failed'
            ? `**未解析 / 失敗**（${confirmers}、${attempt}/${maxAttempts} 回目）`
            : phase === 'revising'
              ? `修正方針を改訂中（${confirmers}、${attempt}/${maxAttempts} 回目）`
              : `修正方針を確認中（${confirmers}、${attempt}/${maxAttempts} 回目）`,
    leadConfirmedSummary: (lead, c, r, d, a, u = 0, m = 0, pu = 0) =>
      `\`${lead}\` が最終確認（確認 ${c}${u > 0 ? ` · 格上げ ${u}` : ''}${m > 0 ? ` · 統合 ${m}` : ''} · 却下 ${r}${pu > 0 ? `（不合理 ${pu}）` : ''} · 格下げ ${d}${a > 0 ? ` · 追加 ${a}` : ''}）`,
    leadPrunedSummaryLabel: '却下 / 除外',
    leadMergedSummaryLabel: '統合された重複',
    leadUnparsedNotice: (lead, err) =>
      `\`${lead}\` の Lead 最終確認が欠落または解析失敗（フェイルクローズ — INCOMPLETE 維持）${err ? `: ${err}` : ''}`,
    leadArchRecommendationHeading: '## Lead 最終確認済みアーキテクチャ最適化提案',
    leadArchConfirmedOptHeading: '### 確認済み合意最適化',
    leadArchAdjudicatedHeading: '### 裁定済みの意見相違',
    leadArchRejectedHeading: '### 却下・削除された提案',
    leadArchTradeOffsHeading: '### オーナー判断が必要なトレードオフ',
    historyLeadConfirmationLabel: 'Lead 確認',
    regressionVerifiedGeneric:
      '回帰チェック通過：前回ラウンドの修正を検証しました（全範囲の再レビューは未実施）。',
    historyRegressionNoteLabel: '回帰チェック',
    unverifiedFixField: '独立再レビュー',
    unverifiedFixNotice: '修正は独立した再レビューで検証されていません（単一レビュアー修正モード）。',
    historyUnverifiedFixLabel: '検証警告',
    rejectedFindingsNotice: (reason) =>
      reason
        ? `ブロッキング指摘が誤検知として却下されました。ユーザー確認待ち（理由: ${reason}）`
        : 'ブロッキング指摘が誤検知として却下されました。ユーザー確認待ち',
    convergenceHaltText: (osc, pr, pb, r, cb, fn) =>
      `${osc ? '同一ファイルの振動を検出' : 'ブロッキング件数が減少せず'}（R${pr}: ${pb} → R${r}: ${cb}${fn}）。自動修正を停止し人間の判断へ引き継ぎました`,
    reviewerResultsHeading: '## レビュアー別結果',
    reviewerTableHeader: '| レビュアー | モデル / 強度 | 判定 | H / M / L / I | セッション | 詳細レポート |',
    dedupedFindingsHeading: '## 重複排除済み指摘一覧',
    dedupedTableHeader: '| 重要度 | 場所 | 指摘内容 | 検出元 |',
    keyDigestHeading: '## 主な指摘・結論ダイジェスト',
    noteLabel: '備考',
    noBlockingIssues: '- ブロッキング問題はありません（詳細レポート参照）。',
    reportNotAvailable: '- レポート未出力。',
    selfFixHeading: '## 自動修正およびクロスレビュー引き継ぎ',
    sessionLabel: 'セッション',
    noFixSummaryYet: '- 修正要約はまだ記録されていません。',
    nextCrossReviewLabel: (id) => `- **次のクロスレビュー**: [\`${id}\`](../${id}/review-summary.md)`,
    artifactsHeading: '## アーカイブ索引',
    runMetadataLabel: '実行メタデータ',
    projectHistoryLabel: 'プロジェクトレビュー履歴',
    architectureBriefLabel: '設計判断ブリーフ',
    proposalBriefLabel: '抽出提案ブリーフ',
    archSynthesisHeading: '## 設計・構成の意思決定統合',
    archConsensusHeading: '### 1. Multi-Reviewer Consensus Risks（複数レビュアー合意リスク）',
    archDivergentHeading: '### 2. Divergent Trade-offs & Route Disagreements（方針の相違とトレードオフ）',
    archOpenDecisionsHeading: '### 3. Open Decisions Needed From You（実装前の確認・判断事項）',
    archSingleReviewerNote: '単一レビュアーによる設計監査のため、複数レビュアー合意は該当しません。',
    archNoConsensusItems: '- このラウンドで 2 名以上が共通して指摘したリスクはありません。',
    archDivergentFallback: '- 各レビュアーの詳細レポートで代替案やトレードオフを比較してください。',
    archSingleDivergentFallback: '- 単一レビュアー視点のみです。詳細レポートのトレードオフ・代替案セクションを参照してください。',
    archOpenDecisionsClean: '- ブロッキングの High/Medium 設計リスクはありません。実装前に参考項目と未決事項を確認してください。',
    archOpenDecisionsUnparsedBlocking: (n) =>
      n > 0
        ? `- サマリーゲートで ${n} 件のブロッキング High/Medium 設計リスクが報告されましたが、構造化指摘として抽出できませんでした。実装前に上記の各レビュアー詳細レポートを確認してください。`
        : '- サマリーゲートでブロッキング設計リスクが報告されましたが、構造化指摘として抽出できませんでした。実装前に上記の各レビュアー詳細レポートを確認してください。',
    archLensesField: 'レビュー視点',
    historyArchLensesLabel: '視点',
    archLensNames: {
      'failure-consistency': '障害・整合性',
      'security-trust': 'セキュリティ・信頼境界',
      'simplicity-alternatives': '簡潔性・代替案',
      'evolution-operability': '拡張性・運用性',
      'balanced-synthesis': '総合視点'
    },
    archAlternativesHeading: '### より単純な代替案と覆し条件',
    archSimplerAltLabel: '単純な代替案',
    archFalsificationLabel: '覆し条件',
    archCrossReviewField: '相互レビュー収束',
    historyArchOutcomeLabel: '相互レビュー',
    archOutcomeConverged: (r, m) => `ラウンド ${r}/${m} の相互クロスレビューで収束`,
    archOutcomeMaxRounds: (r, m) => `最大ラウンド（${r}/${m}）に到達・未解決のトレードオフあり`,
    archOutcomeDeadlock: (r, m) => `ラウンド ${r}/${m} で膠着停止（未解決の相違をオーナーへエスカレート）`,
    archOutcomeAwaiting: (nr, m) => `独立レビュー完了・ラウンド ${nr}/${m} 相互レビュー待機中`,
    archOutcomeCrossReviewing: (r, m) => `相互クロスレビュー進行中（ラウンド ${r}/${m}）`,
    archOutcomeSingleRound: '単一ラウンド独立設計レビュー',
    archCrossReviewHighlightsHeading: '### 相互クロスレビューの要点',
    archAgreementsLabel: '合意・採用',
    archDisagreementsLabel: '未解決の相違',
    archAdditionsLabel: '追加指摘',
    archNextCrossReviewLabel: (id) => `- **次の相互クロスレビューラウンド**: [\`${id}\`](../${id}/review-summary.md)`,
    historyHeader: (p) => `# ReviewDock 履歴 · ${p}\n\n> 各ラウンドの主要指摘・修正結果・レポート索引を自動記録します。レビュータブを閉じても文脈を保持します。\n\n`,
    historyArchitectureTag: '設計・構成',
    historyRoundLabel: (r, m) => `ラウンド ${r}/${m}`,
    historyBranchLabel: 'ブランチ',
    historyReviewersLabel: 'レビュアー',
    historyClosedLabel: '終了済み',
    historySummaryLinkLabel: '要約',
    historyOrchestrationLabel: '実行方式',
    historyScopeLabel: '範囲',
    historyFocusLabel: '重点',
    historyElapsedLabel: '所要時間',
    historyCarriedForwardLabel: '引き継ぎ',
    historySelfFixLabel: '自動修正',
    stopReviewHeading: (r, m) => `[ReviewDock レビュー停止指示 — ラウンド ${r} / ${m}]`,
    stopReviewBody: (lang, r, rp) => [
      'ユーザーがこのコードレビューを手動停止しました。**直ちに停止**し、追加のファイル調査やコマンド実行を行わないでください。',
      'ここで終了し、**現時点で発見したすべての指摘**を直ちにまとめて出力してください：',
      '- 重要度（High / Medium / Low / Info）別に、ファイルパス・行番号・原因・修正案を記載してください；',
      '- まだ問題が見つかっていない場合は、確認範囲と 0 件である旨を明記してください；',
      '- 読み取り専用を維持し、プロジェクトファイルは変更しないでください。',
      `${lang} で作成し、1 行目に機械可読サマリーコメントを含めてください：`,
      `<!-- reviewdock-summary {"round":${r},"verdict":"PASS|PASS_WITH_NOTES|BLOCKED","high":0,"medium":0,"low":0,"info":0} -->`,
      `この最終レポートを直ちに ${rp} へ出力してください（この返信内にも全指摘を記載）。`
    ],
    stopSingleLine: (r, m, rp) =>
      `[ReviewDock レビュー停止 — ラウンド ${r}/${m}] 追加調査を直ちに中止し、これまでの全指摘を High/Medium/Low/Info 別（ファイル・行番号付き）でまとめ、1行目に <!-- reviewdock-summary {"round":${r},"verdict":"PASS|PASS_WITH_NOTES|BLOCKED","high":0,"medium":0,"low":0,"info":0} --> を付けて ${rp} に出力してください`,
    stopFixHeading: (r, m) => `[ReviewDock 修正停止指示 — ラウンド ${r} / ${m}]`,
    stopFixBody: (lang, rp) => [
      'ユーザーが自動修正ループを手動停止しました。**直ちに編集を停止**し、`git commit` / `git push` を行わないでください。',
      `${lang} で変更済みファイル・検証状況・残存課題を簡潔にまとめ、1 行目に次を記載してください：`,
      '<!-- reviewdock-fix-summary {"status":"blocked","filesChanged":0,"testsPassed":false} -->',
      `直ちに ${rp} へ出力してください。`
    ],
    coordStopNotice: (r, m, sf) =>
      `[ReviewDock レビュー停止 — ラウンド ${r}/${m}] ${sf} を書き込みました。直ちに停止し、ファイル変更や後続ラウンド起動を行わず、収集済みの結果のみ要約してください。`,
    convergenceHaltNotice: (r, m, osc, pr, pb, cb, fn, sf) =>
      `[ReviewDock 収束停止 — ラウンド ${r}/${m}] ${osc ? '同一ファイルの振動を検出' : 'ブロッキング件数が減少せず'}（R${pr}: ${pb} -> R${r}: ${cb}${fn}）。${sf} を書き込みました。自動修正を直ちに停止し、人間の判断へエスカレーションしてください。`,
    coordFinalHeading: '## 最終報告',
    coordFinalBody: (hasFix, sp) =>
      hasFix
        ? `すべてのレビュー（および修正・再検証）が完了したら、最終ラウンドの \`review-summary.md\`（後続ラウンドを開いた場合は \`<finalRoundDir>/review-summary.md\`、そうでなければ \`${sp}\`）の 1 行目（\`<!-- reviewdock-run-summary {...} -->\`）でその最終ラウンドの \`runId\`・\`round\`・\`final: true\` と最新処置の反映を確認し、その \`verdict\` をそのまま引用して重複排除済み指摘（file:line 付き）・処置/修正結果・確認事項を報告してください。未確定のままなら独自に合格と宣言せず ReviewDock パネルを案内してください。\`git commit\` や \`git push\` は絶対に実行しないでください。`
        : `すべてのレビューが完了したら、\`${sp}\` の 1 行目（\`<!-- reviewdock-run-summary {...} -->\`）で \`runId\`・\`round\`・\`final: true\` を確認し、その \`verdict\` をそのまま引用して読み取り専用の要約（各結果と重複排除済み指摘・file:line）を報告してください。未確定なら独自に合格と宣言せず ReviewDock パネルを案内してください。読み取り専用を厳守し、ファイル変更や \`git commit\` / \`git push\` は絶対に実行しないでください。`,
    coordArchFinalBody: (bp, sp) =>
      `すべての設計レビューラウンド（ラウンド1独立レビューおよびラウンド2..maxRounds相互クロスレビュー）が完了したら、全ラウンドを統合した読み取り専用の**最終アーキテクチャ最適化提案**を1つにまとめてください：\n1. **ラウンド推移と収束結果** — ラウンド1独立レビュー→ラウンド2..k相互クロスレビューの推移と、早期収束／\`maxRounds\` 到達／膠着停止のいずれか；\n2. **優先度付き合意アーキテクチャ最適化提案** — 複数レビュアーが合意・採用した具体的な改善案；\n3. **解決済みの相違と見直し内容** — 相互指摘を受けて修正・採用された設計判断とその技術的根拠；\n4. **未解決のトレードオフと判断事項** — 依然として残る実質的な相違（見かけの合意は作らずオーナー判断へ提示）；\n5. **より単純な代替案と覆し／無効化条件** — より簡潔な代替案と提案を覆す具体条件。\n最終ラウンドのレポートディレクトリ内で一時ファイル作成→リネームにより \`${bp}\` へ原子書き込みしてください（\`${sp}\` は ReviewDock が自動生成し \`architecture-brief.md\` を組み込むため**直接編集しないでください**）。そのうえでこの会話に同じ最終提案を報告し、要約ファイル \`${sp}\` を案内してください。読み取り専用を厳守し、ファイル変更・パッチ適用・\`git commit\`/\`git push\`・\`maxRounds\` 超過は禁止です。`,
    manualExtensionsField: '手動延長',
    historyManualExtensionsLabel: '手動延長',
    manualExtensionSummary: (count, chain, h, m) =>
      count === 1
        ? `+1 ラウンド（${chain}；残存 高 ${h} / 中 ${m}）`
        : `${count} 回（各 +1 ラウンド：${chain}；直近の残存 高 ${h} / 中 ${m}）`,
    continueFixIneligibleError: (reason) => {
      switch (reason) {
        case 'architecture-mode': return 'アーキテクチャレビューは厳格な読み取り専用のため、コード修正を続行できません。'
        case 'bot-home-readonly': return 'Bot ホームレビューは厳格な読み取り専用のため、コード修正を続行できません。'
        case 'fix-disabled': return 'このレビューでは自動修正が無効（読み取り専用）のため続行できません。'
        case 'non-git': return '自動修正にはパッチのロールバック用に Git リポジトリが必要です。'
        case 'no-origin-session': return '再利用可能なアクティブ会話または待機中ターミナルが見つかりません。対象会話にフォーカスするか「レビュアー」修正に切り替えてください。'
        case 'run-active': return '現在レビューが実行中です。完了を待ってから続行してください。'
        case 'incomplete-run': return 'このラウンドは未完了または解析不可です。+1 延長ではなく再試行を使用してください。'
        case 'no-blocking-findings': return '対応が必要な高・中レベルのブロッキング指摘が残っていません。'
        case 'not-settled-at-cap': return 'まだ最大ラウンド到達または一時停止状態ではありません。'
        default: return 'このレビューでは修正・再レビューの +1 ラウンド続行ができません。'
      }
    },
    manualContinuationsField: '手動続行',
    historyManualContinuationsLabel: '手動続行',
    manualContinuationSummary: (count, chain, withNotes) =>
      `${count}回（${chain}${withNotes > 0 ? `・補足メモ ${withNotes}件` : ''}）`,
    continueNextRoundIneligibleError: (reason) => {
      switch (reason) {
        case 'bot-home-readonly': return 'Bot Home レビューモードは1ラウンド読み取り専用のため続行できません。'
        case 'auto-fix-enabled': return '自動修正が有効な実行です。「修正して再レビュー (+1)」を使用してください。'
        case 'run-active': return '現在アクティブなレビュー実行があります。完了を待ってから続行してください。'
        case 'incomplete-run': return 'このラウンドは未完了または解析不能です。再試行を使用してください。'
        default: return '次のラウンドへ続行できません。'
      }
    },
    ownerNotesLabel: '補足メモ',
    missingTerminalCliError: (agent) =>
      `Orca は ${agent} をターミナル CLI モードで起動しましたが、PATH に '${agent}' 実行ファイルが見つかりません。Orca で ${agent} をネイティブ Chat に切り替えるか、CLI をターミナルの PATH に追加するか、利用可能なエージェントを先頭に移動してください。`
  },

  ko: {
    closeStatus: {
      closed: '자동 종료됨',
      alreadyClosed: '이미 종료됨',
      unsupportedChatSurface: '채팅 탭(수동)',
      failed: '종료 실패',
      open: '열림'
    },
    modes: {
      crossReview: '교차 재검토',
      singleAuthorFix: '단일 작성자 최소 수정 → 회귀 전용 검증',
      multiFix: '병렬 읽기 전용 리뷰 → 제기자 순차 자체 수정 → 회귀 검증',
      singleDirectFix: '단일 리뷰어 자체 수정 및 자체 검증',
      readOnly: '읽기 전용 리뷰',
      architecture: '아키텍처·설계 리뷰 (읽기 전용)',
      architectureCrossReview: '아키텍처·설계 리뷰 · 독립 리뷰 + 다중 라운드 교차 리뷰 (읽기 전용)',
      architectureAutoFix: '아키텍처·설계 리뷰 · 독립 리뷰 + 상호 교차 리뷰 + 자동 수정'
    },
    summaryTitle: (p, r, m) => `# 코드 리뷰 요약 · ${p} (라운드 ${r} / ${m})`,
    architectureSummaryTitle: (p, r, m) => `# 아키텍처 리뷰 요약 · ${p} (라운드 ${r} / ${m})`,
    overviewHeading: '## 개요',
    fieldHeader: '항목',
    valueHeader: '내용',
    verdictField: '판정',
    branchWorkspaceField: '브랜치 / 워크스페이스',
    modeField: '모드',
    roundRunIdField: '라운드 / 실행 ID',
    lineupField: '리뷰어 구성',
    sessionCleanupField: '세션 정리',
    noneNeeded: '필요 없음',
    orchestrationField: '오케스트레이션',
    reusedCoordinator: (agent, surface) => `활성 ${surface} 재사용 (${agent}) → Orca Orchestration`,
    singleCoordinator: (agent) => `단일 코디네이터 (${agent}) → Orca Orchestration`,
    reviewScopeField: '리뷰 범위',
    focusField: '추가 중점',
    stoppedField: '수동 중지',
    elapsedField: '소요 시간',
    carriedForwardField: '유지된 보고서',
    carriedForwardTag: '유지',
    carriedForwardFrom: (id) => `\`${id}\`에서`,
    convergenceHaltField: '수렴 차단기',
    unparsedReportField: '파싱 불가 리포트',
    unparsedReportNotice: (slots) => `${slots} 리포트를 파싱할 수 없습니다. 해당 리뷰어를 다시 실행하세요`,
    coverageField: '커버리지 선언',
    coverageComplete: '전체 커버',
    coveragePartial: '부분 커버',
    coverageUndeclared: '미선언',
    coverageIncompleteNote: (details) => `전체 저장소 커버리지 불완전: ${details}`,
    coverageIncompleteTip: '팁: 건너뛰거나 샘플링된 큰 파일에는 변경 범위(diff) 또는 모듈 단위 리뷰를 활용해 보세요. 비대한 핵심 파일을 역할별로 분리하면 리뷰 깊이도 높아집니다.',
    rejectedFindingsField: '오탐 기각(승인 대기)',
    userSignOffField: '사용자 승인',
    userSignOffSummary: (iso, reason) => (reason ? `사용자 확인으로 통과 (${iso} · ${reason})` : `사용자 확인으로 통과 (${iso})`),
    historyUserSignOffLabel: '사용자 승인',
    regressionNoticeField: '재검토 범위',
    regressionVerifiedWithCount: count =>
      `회귀 검증 통과: 이전 라운드 차단 결함 ${count}건을 확인했으며 전체 범위는 다시 검토하지 않았습니다.`,
    regressionVerifiedProgress: (verified, total) =>
      `차단 결함 ${verified} / ${total}건을 검증했습니다. 전체 범위는 다시 검토하지 않았습니다.`,
    missingVerificationField: '검증 보고 누락',
    missingVerificationNotice: (slots, issues) =>
      `${slots}에서 ${issues}에 대한 reviewdock-verification이 누락되었습니다. 해당 리뷰어를 다시 실행하세요`,
    noEvidenceTag: '근거 없음',
    reviewerContribField: '리뷰어 발견 통계',
    historyReviewerContribLabel: '발견 통계',
    reviewerContribEntry: (label, reported, uniqueConfirmed) =>
      `${label} ${reported}(단독 확인 ${uniqueConfirmed})`,
    ledgerFindingsHeading: '## 항목별 발견 대장',
    ledgerTableHeader: '| ID | 심각도 | 위치 | 내용 | 상태 | 검출 리뷰어 |',
    ledgerStateLabels: {
      pending: '대기',
      confirmed: '확인됨',
      rejected: '기각됨',
      disputed: '이의 제기',
      toFix: '수정 예정',
      fixed: '수정됨',
      deferred: '보류',
      acceptedRisk: '위험 수용',
      unverified: '미검증',
      passed: '검증 통과',
      failed: '검증 실패',
      userRejected: '사용자 기각',
      reviewerWithdrawn: '근거 철회',
      authorRejected: '작성자 기각',
      leadConfirmed: 'Lead 확인됨',
      leadUpgraded: 'Lead 상향 조정',
      leadRejected: 'Lead 기각 (오탐)',
      leadDowngraded: 'Lead 하향 조정',
      leadMergedInto: (targetId) => `병합 → ${targetId}`,
      leadMergedFrom: (ids) => `${ids} 병합됨`,
      leadRejectionCategories: {
        'false-positive': '오탐',
        'unreasonable-change': '제외 · 부적절한 변경',
        'over-engineering': '제외 · 과잉 설계',
        'out-of-scope': '제외 · 범위 외',
        duplicate: '제외 · 중복'
      }
    },
    leadReviewerField: 'Lead Reviewer',
    leadConfirmationHeading: '## Lead Reviewer 최종 확인',
    leadConfirmationReportLabel: 'Lead 최종 확인 보고서',
    leadConfirmingTag: 'Lead 확인 중…',
    fixPlanField: '수정 계획 확인',
    fixPlanDocLabel: '수정 계획',
    fixPlanStatusText: (phase, confirmers, attempt, maxAttempts) =>
      phase === 'approved'
        ? `${confirmers} 승인 완료 (${attempt}/${maxAttempts}차)`
        : phase === 'rejected'
          ? `**거절 / 중단** (${confirmers}, ${attempt}/${maxAttempts}차)`
          : phase === 'unparsed' || phase === 'failed'
            ? `**미검증 / 실패** (${confirmers}, ${attempt}/${maxAttempts}차)`
            : phase === 'revising'
              ? `수정 계획 보완 중 (${confirmers}, ${attempt}/${maxAttempts}차)`
              : `수정 계획 확인 중 (${confirmers}, ${attempt}/${maxAttempts}차)`,
    leadConfirmedSummary: (lead, c, r, d, a, u = 0, m = 0, pu = 0) =>
      `\`${lead}\` 최종 확인 완료 (확인 ${c}${u > 0 ? ` · 상향 ${u}` : ''}${m > 0 ? ` · 병합 ${m}` : ''} · 기각 ${r}${pu > 0 ? ` (부적절 ${pu})` : ''} · 하향 ${d}${a > 0 ? ` · 추가 ${a}` : ''})`,
    leadPrunedSummaryLabel: '기각 / 제외',
    leadMergedSummaryLabel: '병합된 중복',
    leadUnparsedNotice: (lead, err) =>
      `\`${lead}\` Lead 최종 확인 누락 또는 파싱 실패 (Fail-Closed — INCOMPLETE 유지)${err ? `: ${err}` : ''}`,
    leadArchRecommendationHeading: '## Lead 최종 확인 아키텍처 최적화 권고안',
    leadArchConfirmedOptHeading: '### 확인된 합의 최적화',
    leadArchAdjudicatedHeading: '### 중재된 이견',
    leadArchRejectedHeading: '### 기각 / 제외된 제안',
    leadArchTradeOffsHeading: '### 의사결정이 필요한 전략적 트레이드오프',
    historyLeadConfirmationLabel: 'Lead 확인',
    regressionVerifiedGeneric:
      '회귀 검증 통과: 이전 라운드 수정 사항을 확인했으며 전체 범위는 다시 검토하지 않았습니다.',
    historyRegressionNoteLabel: '회귀 검증',
    unverifiedFixField: '독립 재검토',
    unverifiedFixNotice: '수정 사항은 독립 재검토로 검증되지 않았습니다(단일 리뷰어 수정 모드).',
    historyUnverifiedFixLabel: '검증 경고',
    rejectedFindingsNotice: (reason) =>
      reason
        ? `차단 결함이 오탐으로 기각되어 사용자 확인 대기 중입니다(사유: ${reason})`
        : '차단 결함이 오탐으로 기각되어 사용자 확인 대기 중입니다',
    convergenceHaltText: (osc, pr, pb, r, cb, fn) =>
      `${osc ? '동일 파일 진동 감지' : '차단 결함 수 미감소'} (R${pr}: ${pb} → R${r}: ${cb}${fn}); 자동 수정을 중지하고 사용자 결정을 요청합니다`,
    reviewerResultsHeading: '## 리뷰어별 결과',
    reviewerTableHeader: '| 리뷰어 | 모델 / 강도 | 판정 | H / M / L / I | 세션 | 상세 리포트 |',
    dedupedFindingsHeading: '## 중복 제거 결함 목록',
    dedupedTableHeader: '| 심각도 | 위치 | 내용 | 검출 리뷰어 |',
    keyDigestHeading: '## 주요 결함 및 결론 요약',
    noteLabel: '참고',
    noBlockingIssues: '- 차단 결함 없음(상세 리포트 참조).',
    reportNotAvailable: '- 리포트가 아직 생성되지 않았습니다.',
    selfFixHeading: '## 자동 수정 및 교차 검증 기록',
    sessionLabel: '세션',
    noFixSummaryYet: '- 기록된 수정 요약이 아직 없습니다.',
    nextCrossReviewLabel: (id) => `- **다음 교차 리뷰 라운드**: [\`${id}\`](../${id}/review-summary.md)`,
    artifactsHeading: '## 아카이브 인덱스',
    runMetadataLabel: '실행 메타데이터',
    projectHistoryLabel: '프로젝트 리뷰 이력',
    architectureBriefLabel: '아키텍처 의사결정 브리핑',
    proposalBriefLabel: '요약된 제안 브리핑',
    archSynthesisHeading: '## 아키텍처 의사결정 종합',
    archConsensusHeading: '### 1. Multi-Reviewer Consensus Risks (다중 리뷰어 합의 리스크)',
    archDivergentHeading: '### 2. Divergent Trade-offs & Route Disagreements (설계 방향 이견 및 트레이드오프)',
    archOpenDecisionsHeading: '### 3. Open Decisions Needed From You (구현 전 결정 필요 항목)',
    archSingleReviewerNote: '단일 리뷰어 아키텍처 감사이므로 다중 리뷰어 교차 합의는 적용되지 않습니다.',
    archNoConsensusItems: '- 이번 라운드에서 2명 이상이 공통 지적한 리스크가 없습니다.',
    archDivergentFallback: '- 개별 리뷰어 리포트에서 대안 설계와 트레이드오프를 비교하세요.',
    archSingleDivergentFallback: '- 단일 리뷰어 관점입니다. 전체 리포트의 트레이드오프 및 대안 섹션을 확인하세요.',
    archOpenDecisionsClean: '- 차단 수준의 High/Medium 아키텍처 리스크가 없습니다. 구현 전 참고 항목과 미결 질문을 확인하세요.',
    archOpenDecisionsUnparsedBlocking: (n) =>
      n > 0
        ? `- 요약 게이트에서 차단 수준의 High/Medium 아키텍처 리스크 ${n}건이 보고되었으나 구조화된 결함 항목으로 추출되지 않았습니다. 진행 전에 위 개별 리뷰어 리포트를 확인하세요.`
        : '- 요약 게이트에서 차단 수준의 아키텍처 리스크가 보고되었으나 구조화된 결함 항목으로 추출되지 않았습니다. 진행 전에 위 개별 리뷰어 리포트를 확인하세요.',
    archLensesField: '리뷰 관점',
    historyArchLensesLabel: '관점',
    archLensNames: {
      'failure-consistency': '장애·일관성',
      'security-trust': '보안·신뢰 경계',
      'simplicity-alternatives': '단순성·대안',
      'evolution-operability': '확장성·운영성',
      'balanced-synthesis': '종합 관점'
    },
    archAlternativesHeading: '### 더 단순한 대안 및 번복 조건',
    archSimplerAltLabel: '단순 대안',
    archFalsificationLabel: '번복 조건',
    archCrossReviewField: '교차 리뷰 수렴',
    historyArchOutcomeLabel: '교차 리뷰',
    archOutcomeConverged: (r, m) => `라운드 ${r}/${m} 교차 리뷰 후 수렴 완료`,
    archOutcomeMaxRounds: (r, m) => `최대 라운드(${r}/${m}) 도달 · 미결 트레이드오프 포함`,
    archOutcomeDeadlock: (r, m) => `라운드 ${r}/${m} 교착 중단(미결 이견을 소유자에게 에스컬레이션)`,
    archOutcomeAwaiting: (nr, m) => `독립 리뷰 완료 · 라운드 ${nr}/${m} 교차 리뷰 대기 중`,
    archOutcomeCrossReviewing: (r, m) => `동료 교차 리뷰 진행 중(라운드 ${r}/${m})`,
    archOutcomeSingleRound: '단일 라운드 독립 아키텍처 리뷰',
    archCrossReviewHighlightsHeading: '### 동료 교차 리뷰 핵심 요약',
    archAgreementsLabel: '합의 / 채택',
    archDisagreementsLabel: '미결 이견',
    archAdditionsLabel: '신규 발견',
    archNextCrossReviewLabel: (id) => `- **다음 교차 리뷰 라운드**: [\`${id}\`](../${id}/review-summary.md)`,
    historyHeader: (p) => `# ReviewDock 이력 · ${p}\n\n> 각 라운드의 핵심 발견, 수정 결과, 리포트 링크를 자동 기록합니다.\n\n`,
    historyArchitectureTag: '아키텍처',
    historyRoundLabel: (r, m) => `라운드 ${r}/${m}`,
    historyBranchLabel: '브랜치',
    historyReviewersLabel: '리뷰어',
    historyClosedLabel: '종료됨',
    historySummaryLinkLabel: '요약',
    historyOrchestrationLabel: '조율',
    historyScopeLabel: '범위',
    historyFocusLabel: '중점',
    historyElapsedLabel: '소요 시간',
    historyCarriedForwardLabel: '유지됨',
    historySelfFixLabel: '자동 수정',
    stopReviewHeading: (r, m) => `[ReviewDock 리뷰 중지 지시 — 라운드 ${r} / ${m}]`,
    stopReviewBody: (lang, r, rp) => [
      '사용자가 이번 코드 리뷰 라운드를 수동으로 중지했습니다. **즉시 중지**하고 추가 파일 탐색이나 명령 실행을 멈추세요.',
      '여기서 마무리하고 **지금까지 발견한 모든 결함**을 즉시 정리해 보고하세요:',
      '- 심각도(High / Medium / Low / Info)별로 파일 경로, 줄 번호, 원인, 수정 제안을 명시하세요;',
      '- 발견된 결함이 없다면 점검 범위와 0건임을 명확히 기재하세요;',
      '- 읽기 전용을 유지하고 프로젝트 파일을 수정하지 마세요.',
      `${lang}로 작성하고 첫 줄에 기계 판독용 요약 주석을 포함하세요:`,
      `<!-- reviewdock-summary {"round":${r},"verdict":"PASS|PASS_WITH_NOTES|BLOCKED","high":0,"medium":0,"low":0,"info":0} -->`,
      `이 최종 요약 리포트를 즉시 ${rp}에 저장하세요.`
    ],
    stopSingleLine: (r, m, rp) =>
      `[ReviewDock 리뷰 중지 — 라운드 ${r}/${m}] 추가 분석을 즉시 중단하고 현재까지 발견한 모든 결함을 High/Medium/Low/Info(파일·줄 번호 포함)로 정리하여 첫 줄에 <!-- reviewdock-summary {"round":${r},"verdict":"PASS|PASS_WITH_NOTES|BLOCKED","high":0,"medium":0,"low":0,"info":0} -->를 포함해 ${rp}에 작성하세요`,
    stopFixHeading: (r, m) => `[ReviewDock 수정 중지 지시 — 라운드 ${r} / ${m}]`,
    stopFixBody: (lang, rp) => [
      '사용자가 자동 수정 루프를 수동으로 중지했습니다. **즉시 편집을 중지**하고 커밋/푸시하지 마세요.',
      `${lang}로 수정된 파일, 검증 상태, 남은 결함을 요약하고 첫 줄에 다음 헤더를 넣으세요:`,
      '<!-- reviewdock-fix-summary {"status":"blocked","filesChanged":0,"testsPassed":false} -->',
      `즉시 ${rp}에 저장하세요.`
    ],
    coordStopNotice: (r, m, sf) =>
      `[ReviewDock 리뷰 중지 — 라운드 ${r}/${m}] ${sf} 기록됨. 즉시 중단하고 파일 수정이나 후속 라운드 배치를 멈춘 뒤 현재 결과만 요약하세요.`,
    convergenceHaltNotice: (r, m, osc, pr, pb, cb, fn, sf) =>
      `[ReviewDock 수렴 중단 — 라운드 ${r}/${m}] ${osc ? '동일 파일 진동 감지' : '차단 결함 미감소'} (R${pr}: ${pb} -> R${r}: ${cb}${fn}). ${sf} 기록됨. 자동 수정을 즉시 중단하고 사용자 판단을 요청하세요.`,
    coordFinalHeading: '## 최종 보고',
    coordFinalBody: (hasFix, sp) =>
      hasFix
        ? `모든 리뷰(및 수정·회귀 검증)가 끝나면 최종 라운드의 \`review-summary.md\`(후속 라운드를 열었다면 \`<finalRoundDir>/review-summary.md\`, 아니면 \`${sp}\`) 첫 줄(\`<!-- reviewdock-run-summary {...} -->\`)에서 해당 최종 라운드의 \`runId\`·\`round\`·\`final: true\`와 최신 조치 반영을 확인한 뒤 해당 \`verdict\`를 그대로 인용해 중복 제거 결함(file:line), 조치/수정 결과 및 확인 필요 항목을 보고하세요. 정산 전이면 임의로 통과를 선언하지 말고 ReviewDock 패널을 안내하세요. \`git commit\`이나 \`git push\`는 실행하지 마세요.`
        : `모든 리뷰가 끝나면 \`${sp}\` 첫 줄(\`<!-- reviewdock-run-summary {...} -->\`)에서 \`runId\`·\`round\`·\`final: true\`를 확인한 뒤 해당 \`verdict\`를 그대로 인용해 읽기 전용 요약(리뷰어 결과 및 중복 제거 결함 file:line)을 보고하세요. 정산 전이면 임의로 통과를 선언하지 말고 ReviewDock 패널을 안내하세요. 엄격한 읽기 전용을 유지하며 파일 수정이나 \`git commit\`/\`git push\`는 실행하지 마세요.`,
    coordArchFinalBody: (bp, sp) =>
      `모든 아키텍처 리뷰 라운드(라운드 1 독립 리뷰 및 라운드 2..maxRounds 동료 교차 리뷰)가 완료되면 전체 라운드를 통합한 하나의 읽기 전용 **최종 아키텍처 최적화 권고안**을 작성하세요:\n1. **라운드 진행 및 수렴 결과** — 라운드 1 독립 리뷰 → 라운드 2..k 교차 리뷰 흐름과 조기 수렴 / \`maxRounds\` 도달 / 교착 중단 여부;\n2. **우선순위별 합의 아키텍처 최적화 권고** — 리뷰어 간 합의·채택된 구체적 개선안;\n3. **해결된 이견 및 입장 수정** — 동료 반론 후 수정되거나 채택된 설계 변경과 기술적 근거;\n4. **미결 트레이드오프 및 의사결정 항목** — 종료 시점에도 남은 실질적 이견(억지 합의 금지, 소유자 결정 요청);\n5. **더 단순한 대안 및 번복·무효화 조건** — 더 단순한 대안과 권고안을 무효화할 구체적 조건.\n최종 라운드 리포트 디렉터리 내부에 임시 파일 후 이름 변경으로 \`${bp}\`에 원자적으로 기록하고(\`${sp}\`는 ReviewDock이 자동 생성하여 \`architecture-brief.md\`를 병합하므로 **직접 수정하지 마세요**), 이 대화에도 동일한 최종 권고안을 보고하며 요약 문서 \`${sp}\` 경로를 안내하세요. 엄격한 읽기 전용을 유지하고 파일 수정, 패치 적용, \`git commit\`/\`git push\`, \`maxRounds\` 초과를 금지합니다.`,
    manualExtensionsField: '수동 연장',
    historyManualExtensionsLabel: '수동 연장',
    manualExtensionSummary: (count, chain, h, m) =>
      count === 1
        ? `+1 라운드 (${chain}; 잔여 높음 ${h} / 중간 ${m})`
        : `${count}회 (각 +1 라운드: ${chain}; 최근 잔여 높음 ${h} / 중간 ${m})`,
    continueFixIneligibleError: (reason) => {
      switch (reason) {
        case 'architecture-mode': return '아키텍처 리뷰 모드는 엄격한 읽기 전용이므로 코드 수정을 이어갈 수 없습니다.'
        case 'bot-home-readonly': return 'Bot 홈 리뷰 모드는 엄격한 읽기 전용이므로 코드 수정을 이어갈 수 없습니다.'
        case 'fix-disabled': return '이 리뷰에서는 자동 수정이 비활성화(읽기 전용)되어 있습니다.'
        case 'non-git': return '자동 수정은 안전한 패치 롤백을 위해 Git 저장소가 필요합니다.'
        case 'no-origin-session': return '재사용할 수 있는 활성 대화 또는 유휴 터미널을 찾지 못했습니다. 먼저 대화에 포커스하거나 수정 주체를 “리뷰어”로 전환하세요.'
        case 'run-active': return '현재 실행 중인 리뷰가 있습니다. 완료된 후 다시 시도하세요.'
        case 'incomplete-run': return '이 라운드가 미완료이거나 파싱에 실패했습니다. +1 연장 대신 재시도를 사용하세요.'
        case 'no-blocking-findings': return '처리할 높음 또는 중간 수준의 블로킹 이슈가 남아 있지 않습니다.'
        case 'not-settled-at-cap': return '아직 최대 라운드 도달 또는 중단 상태가 아닙니다.'
        default: return '이 리뷰에서는 수정 및 재검토 +1 라운드를 계속할 수 없습니다.'
      }
    },
    manualContinuationsField: '수동 계속',
    historyManualContinuationsLabel: '수동 계속',
    manualContinuationSummary: (count, chain, withNotes) =>
      `${count}회 (${chain}${withNotes > 0 ? `; 메모 ${withNotes}건 포함` : ''})`,
    continueNextRoundIneligibleError: (reason) => {
      switch (reason) {
        case 'bot-home-readonly': return 'Bot Home 리뷰 모드는 1라운드 읽기 전용이므로 계속할 수 없습니다.'
        case 'auto-fix-enabled': return '자동 수정이 켜져 있습니다. "수정 및 재검토 +1"을 사용하세요.'
        case 'run-active': return '현재 실행 중인 리뷰가 있습니다. 완료될 때까지 기다려 주세요.'
        case 'incomplete-run': return '현재 라운드가 미완료이거나 파싱할 수 없습니다. 재시도를 사용하세요.'
        default: return '다음 라운드로 계속할 수 없습니다.'
      }
    },
    ownerNotesLabel: '추가 메모',
    missingTerminalCliError: (agent) =>
      `Orca가 ${agent}을(를) 터미널 CLI 모드로 시작했지만 PATH에서 '${agent}' 실행 파일을 찾지 못했습니다. Orca에서 ${agent}을(를) 네이티브 Chat으로 전환하거나 CLI를 터미널 PATH에 설치하거나 사용 가능한 에이전트를 맨 앞으로 이동하세요.`
  },

  es: {
    closeStatus: {
      closed: 'Cerrada',
      alreadyClosed: 'Ya cerrada',
      unsupportedChatSurface: 'Pestaña de chat (manual)',
      failed: 'Error al cerrar',
      open: 'Abierta'
    },
    modes: {
      crossReview: 'Revisión cruzada entre pares',
      singleAuthorFix: 'Corrección mínima de autor único → verificación de regresión',
      multiFix: 'Auditoría paralela → autocorrección secuencial por autor del hallazgo → verificación de regresión',
      singleDirectFix: 'Autocorrección y autoverificación de un revisor',
      readOnly: 'Auditoría de solo lectura',
      architecture: 'Revisión de arquitectura y diseño (solo lectura)',
      architectureCrossReview: 'Revisión de arquitectura y diseño · revisión independiente + cruzada entre pares (solo lectura)',
      architectureAutoFix: 'Revisión de arquitectura y diseño · independiente + cruzada + corrección automática'
    },
    summaryTitle: (p, r, m) => `# Resumen de Revisión de Código · ${p} (Ronda ${r} / ${m})`,
    architectureSummaryTitle: (p, r, m) => `# Resumen de Revisión de Arquitectura · ${p} (Ronda ${r} / ${m})`,
    overviewHeading: '## Resumen General',
    fieldHeader: 'Campo',
    valueHeader: 'Valor',
    verdictField: 'Veredicto',
    branchWorkspaceField: 'Rama / Espacio de trabajo',
    modeField: 'Modo',
    roundRunIdField: 'Ronda / ID de ejecución',
    lineupField: 'Revisores',
    sessionCleanupField: 'Limpieza de sesiones',
    noneNeeded: 'No requerida',
    orchestrationField: 'Orquestación',
    reusedCoordinator: (agent, surface) => `${surface} activo reutilizado (${agent}) → Orca Orchestration`,
    singleCoordinator: (agent) => `Coordinador único (${agent}) → Orca Orchestration`,
    reviewScopeField: 'Alcance de revisión',
    focusField: 'Enfoque',
    stoppedField: 'Detenido manualmente',
    elapsedField: 'Duración',
    carriedForwardField: 'Reutilizados',
    carriedForwardTag: 'Reutilizado',
    carriedForwardFrom: (id) => `de \`${id}\``,
    convergenceHaltField: 'Corte por convergencia',
    unparsedReportField: 'Informe no analizable',
    unparsedReportNotice: (slots) => `No se pudo analizar el informe de ${slots}; vuelve a ejecutar ese revisor`,
    coverageField: 'Cobertura',
    coverageComplete: 'Completa',
    coveragePartial: 'Parcial',
    coverageUndeclared: 'No declarada',
    coverageIncompleteNote: (details) => `Cobertura del repositorio incompleta: ${details}`,
    coverageIncompleteTip: 'Consejo: Para archivos grandes u omitidos, usa revisiones por diff o por módulo; dividir los archivos principales demasiado extensos por responsabilidad también mejora la profundidad de la revisión.',
    rejectedFindingsField: 'Bloqueadores descartados',
    userSignOffField: 'Visto bueno del usuario',
    userSignOffSummary: (iso, reason) => (reason ? `Aprobado por el usuario el ${iso} (${reason})` : `Aprobado por el usuario el ${iso}`),
    historyUserSignOffLabel: 'Aprobado',
    regressionNoticeField: 'Alcance de verificación',
    regressionVerifiedWithCount: count =>
      `Verificación de regresión aprobada: se verificaron ${count} hallazgo${count === 1 ? '' : 's'} bloqueante${count === 1 ? '' : 's'} de la ronda anterior; no se revisó nuevamente todo el alcance.`,
    regressionVerifiedProgress: (verified, total) =>
      `Se verificaron ${verified} / ${total} hallazgo${total === 1 ? '' : 's'} bloqueante${total === 1 ? '' : 's'}; no se revisó nuevamente todo el alcance.`,
    missingVerificationField: 'Verificación faltante',
    missingVerificationNotice: (slots, issues) =>
      `Falta reviewdock-verification de ${slots} para ${issues}; vuelve a ejecutar la verificación`,
    noEvidenceTag: 'Sin evidencia',
    reviewerContribField: 'Hallazgos por revisor',
    historyReviewerContribLabel: 'Hallazgos',
    reviewerContribEntry: (label, reported, uniqueConfirmed) =>
      `${label} ${reported} (${uniqueConfirmed} únicos confirmados)`,
    ledgerFindingsHeading: '## Registro de hallazgos',
    ledgerTableHeader: '| ID | Severidad | Ubicación | Problema | Estado | Detectado por |',
    ledgerStateLabels: {
      pending: 'Pendiente',
      confirmed: 'Confirmado',
      rejected: 'Rechazado',
      disputed: 'En disputa',
      toFix: 'Por corregir',
      fixed: 'Corregido',
      deferred: 'Diferido',
      acceptedRisk: 'Riesgo aceptado',
      unverified: 'Sin verificar',
      passed: 'Verificado',
      failed: 'Verificación fallida',
      userRejected: 'Rechazado por usuario',
      reviewerWithdrawn: 'Retirado con evidencia',
      authorRejected: 'Rechazado por autor',
      leadConfirmed: 'Confirmado por Lead',
      leadUpgraded: 'Elevado por Lead',
      leadRejected: 'Rechazado por Lead',
      leadDowngraded: 'Rebajado por Lead',
      leadMergedInto: (targetId) => `Fusionado → ${targetId}`,
      leadMergedFrom: (ids) => `fusionado de ${ids}`,
      leadRejectionCategories: {
        'false-positive': 'Falso positivo',
        'unreasonable-change': 'Descartado · Cambio irrazonable',
        'over-engineering': 'Descartado · Sobreingeniería',
        'out-of-scope': 'Descartado · Fuera de alcance',
        duplicate: 'Descartado · Duplicado'
      }
    },
    leadReviewerField: 'Lead Reviewer',
    leadConfirmationHeading: '## Confirmación final del Lead Reviewer',
    leadConfirmationReportLabel: 'Informe de confirmación del Lead',
    leadConfirmingTag: 'Lead confirmando…',
    fixPlanField: 'Confirmación del plan de corrección',
    fixPlanDocLabel: 'Plan de corrección',
    fixPlanStatusText: (phase, confirmers, attempt, maxAttempts) =>
      phase === 'approved'
        ? `Aprobado por ${confirmers} (intento ${attempt}/${maxAttempts})`
        : phase === 'rejected'
          ? `**Rechazado / detenido** (${confirmers}, intento ${attempt}/${maxAttempts})`
          : phase === 'unparsed' || phase === 'failed'
            ? `**Sin verificar / error** (${confirmers}, intento ${attempt}/${maxAttempts})`
            : phase === 'revising'
              ? `Revisando plan (${confirmers}, intento ${attempt}/${maxAttempts})`
              : `Confirmando plan (${confirmers}, intento ${attempt}/${maxAttempts})`,
    leadConfirmedSummary: (lead, c, r, d, a, u = 0, m = 0, pu = 0) =>
      `Confirmado por \`${lead}\` (${c} confirmados${u > 0 ? ` · ${u} elevados` : ''}${m > 0 ? ` · ${m} fusionados` : ''} · ${r} rechazados${pu > 0 ? ` (${pu} irrazonables)` : ''} · ${d} rebajados${a > 0 ? ` · +${a} añadidos` : ''})`,
    leadPrunedSummaryLabel: 'Rechazados / Descartados',
    leadMergedSummaryLabel: 'Duplicados fusionados',
    leadUnparsedNotice: (lead, err) =>
      `Confirmación del Lead \`${lead}\` ausente o inválida (fail-closed — INCOMPLETE)${err ? `: ${err}` : ''}`,
    leadArchRecommendationHeading: '## Recomendación final de arquitectura confirmada por el Lead',
    leadArchConfirmedOptHeading: '### Optimizaciones consensuadas confirmadas',
    leadArchAdjudicatedHeading: '### Desacuerdos resueltos',
    leadArchRejectedHeading: '### Propuestas rechazadas / descartadas',
    leadArchTradeOffsHeading: '### Compromisos estratégicos pendientes',
    historyLeadConfirmationLabel: 'Confirmación del Lead',
    regressionVerifiedGeneric:
      'Verificación de regresión aprobada: se verificaron las correcciones de la ronda anterior; no se revisó nuevamente todo el alcance.',
    historyRegressionNoteLabel: 'Verificación de regresión',
    unverifiedFixField: 'Revisión independiente',
    unverifiedFixNotice: 'La corrección no fue re-verificada de forma independiente (modo de corrección con un solo revisor).',
    historyUnverifiedFixLabel: 'Aviso de verificación',
    rejectedFindingsNotice: (reason) =>
      reason
        ? `Hallazgos bloqueantes descartados como falsos positivos; pendiente de confirmación (${reason})`
        : 'Hallazgos bloqueantes descartados como falsos positivos; pendiente de confirmación',
    convergenceHaltText: (osc, pr, pb, r, cb, fn) =>
      `${osc ? 'Oscilación detectada' : 'Los bloqueos no disminuyeron'} (R${pr}: ${pb} → R${r}: ${cb}${fn}); corrección automática pausada para decisión humana`,
    reviewerResultsHeading: '## Resultados por Revisor',
    reviewerTableHeader: '| Revisor | Modelo / Esfuerzo | Veredicto | H / M / L / I | Sesión | Informe Completo |',
    dedupedFindingsHeading: '## Hallazgos Deduplicados',
    dedupedTableHeader: '| Severidad | Ubicación | Problema | Detectado por |',
    keyDigestHeading: '## Resumen de Hallazgos Clave',
    noteLabel: 'Nota',
    noBlockingIssues: '- Sin problemas bloqueantes (ver informe completo).',
    reportNotAvailable: '- Informe no disponible.',
    selfFixHeading: '## Correcciones Automáticas y Re-revisión',
    sessionLabel: 'sesión',
    noFixSummaryYet: '- Aún no hay resumen de corrección.',
    nextCrossReviewLabel: (id) => `- **Siguiente ronda de revisión cruzada**: [\`${id}\`](../${id}/review-summary.md)`,
    artifactsHeading: '## Artefactos',
    runMetadataLabel: 'Metadatos de ejecución',
    projectHistoryLabel: 'Historial de revisiones del proyecto',
    architectureBriefLabel: 'Resumen de decisiones de arquitectura',
    proposalBriefLabel: 'Resumen de propuesta',
    archSynthesisHeading: '## Síntesis de Decisiones de Arquitectura',
    archConsensusHeading: '### 1. Multi-Reviewer Consensus Risks',
    archDivergentHeading: '### 2. Divergent Trade-offs & Route Disagreements',
    archOpenDecisionsHeading: '### 3. Open Decisions Needed From You',
    archSingleReviewerNote: 'Auditoría de arquitectura de un solo revisor — no aplica consenso entre múltiples revisores.',
    archNoConsensusItems: '- No se señalaron hallazgos por 2 o más revisores en esta ronda.',
    archDivergentFallback: '- Compara los informes individuales para evaluar compromisos y alternativas arquitectónicas.',
    archSingleDivergentFallback: '- Perspectiva de un solo revisor; consulta la sección de compromisos y alternativas del informe.',
    archOpenDecisionsClean: '- Sin riesgos bloqueantes High/Medium; revisa las notas y preguntas abiertas antes de implementar.',
    archOpenDecisionsUnparsedBlocking: (n) =>
      n > 0
        ? `- La puerta de resumen reportó ${n} riesgo(s) arquitectónico(s) bloqueante(s) High/Medium sin hallazgos estructurados extraíbles; inspecciona los informes individuales de los revisores antes de continuar.`
        : '- La puerta de resumen reportó riesgo(s) arquitectónico(s) bloqueante(s) sin hallazgos estructurados; inspecciona los informes individuales de los revisores antes de continuar.',
    archLensesField: 'Enfoques de revisión',
    historyArchLensesLabel: 'Enfoques',
    archLensNames: {
      'failure-consistency': 'Fallos y consistencia',
      'security-trust': 'Seguridad y confianza',
      'simplicity-alternatives': 'Simplicidad y alternativas',
      'evolution-operability': 'Evolución y operabilidad',
      'balanced-synthesis': 'Enfoque integral'
    },
    archAlternativesHeading: '### Alternativas más simples y condiciones de revocación',
    archSimplerAltLabel: 'Alternativa más simple',
    archFalsificationLabel: 'Condición de revocación',
    archCrossReviewField: 'Convergencia de revisión cruzada',
    historyArchOutcomeLabel: 'Revisión cruzada',
    archOutcomeConverged: (r, m) => `Convergió tras la revisión cruzada de la ronda ${r}/${m}`,
    archOutcomeMaxRounds: (r, m) => `Alcanzó maxRounds (${r}/${m}) con compensaciones abiertas`,
    archOutcomeDeadlock: (r, m) => `Detenido en la ronda ${r}/${m} (sin convergencia; escalado al propietario)`,
    archOutcomeAwaiting: (nr, m) => `Ronda independiente completada; esperando revisión cruzada ronda ${nr}/${m}`,
    archOutcomeCrossReviewing: (r, m) => `Revisión cruzada entre pares en curso (ronda ${r}/${m})`,
    archOutcomeSingleRound: 'Revisión de arquitectura independiente de una ronda',
    archCrossReviewHighlightsHeading: '### Puntos clave de la revisión cruzada',
    archAgreementsLabel: 'Adoptado / Acordado',
    archDisagreementsLabel: 'Desacuerdos abiertos',
    archAdditionsLabel: 'Nuevos hallazgos',
    archNextCrossReviewLabel: (id) => `- **Siguiente ronda de revisión cruzada**: [\`${id}\`](../${id}/review-summary.md)`,
    historyHeader: (p) => `# Historial de ReviewDock · ${p}\n\n> Registro conciso de rondas, hallazgos clave, correcciones y enlaces a informes.\n\n`,
    historyArchitectureTag: 'Arquitectura',
    historyRoundLabel: (r, m) => `Ronda ${r}/${m}`,
    historyBranchLabel: 'Rama',
    historyReviewersLabel: 'Revisores',
    historyClosedLabel: 'Cerradas',
    historySummaryLinkLabel: 'Resumen',
    historyOrchestrationLabel: 'Orquestación',
    historyScopeLabel: 'Alcance',
    historyFocusLabel: 'Enfoque',
    historyElapsedLabel: 'Duración',
    historyCarriedForwardLabel: 'Reutilizados',
    historySelfFixLabel: 'Corrección',
    stopReviewHeading: (r, m) => `[ReviewDock Directiva de Detención — Ronda ${r} / ${m}]`,
    stopReviewBody: (lang, r, rp) => [
      'El usuario ha detenido manualmente esta ronda de revisión. **Detente inmediatamente** — no inspecciones más archivos ni ejecutes más comandos.',
      'Concluye aquí y enumera inmediatamente **todos los defectos encontrados hasta ahora**:',
      '- Agrupa cada defecto por severidad (High / Medium / Low / Info) con archivo, línea, causa y solución sugerida;',
      '- Si no encontraste defectos, indica el alcance revisado y reporta 0 hallazgos;',
      '- Mantente estrictamente en solo lectura sin modificar archivos.',
      `Redacta el informe en ${lang} e incluye este comentario JSON en la línea 1:`,
      `<!-- reviewdock-summary {"round":${r},"verdict":"PASS|PASS_WITH_NOTES|BLOCKED","high":0,"medium":0,"low":0,"info":0} -->`,
      `Publica este informe final inmediatamente en: ${rp}.`
    ],
    stopSingleLine: (r, m, rp) =>
      `[ReviewDock Detener Revisión — Ronda ${r}/${m}] Detén el análisis inmediatamente, lista los defectos encontrados por High/Medium/Low/Info con archivo y línea, incluye <!-- reviewdock-summary {"round":${r},"verdict":"PASS|PASS_WITH_NOTES|BLOCKED","high":0,"medium":0,"low":0,"info":0} --> en la línea 1 y escribe en ${rp}`,
    stopFixHeading: (r, m) => `[ReviewDock Directiva de Detención de Corrección — Ronda ${r} / ${m}]`,
    stopFixBody: (lang, rp) => [
      'El usuario ha detenido manualmente el ciclo de corrección automática. **Detén las ediciones inmediatamente** y no hagas commit ni push.',
      `Redacta un breve resumen en ${lang} con archivos modificados, verificación y defectos restantes con esta línea 1:`,
      '<!-- reviewdock-fix-summary {"status":"blocked","filesChanged":0,"testsPassed":false} -->',
      `Publica inmediatamente en: ${rp}.`
    ],
    coordStopNotice: (r, m, sf) =>
      `[ReviewDock Detener Revisión — Ronda ${r}/${m}] Se escribió ${sf}. Detente de inmediato: no modifiques archivos ni lances nuevas rondas, y resume solo lo recopilado hasta ahora.`,
    convergenceHaltNotice: (r, m, osc, pr, pb, cb, fn, sf) =>
      `[ReviewDock Corte de Convergencia — Ronda ${r}/${m}] ${osc ? 'Oscilación detectada' : 'Bloqueos sin reducción'} (R${pr}: ${pb} -> R${r}: ${cb}${fn}). Se escribió ${sf}. Detén las correcciones automáticas y escala al usuario.`,
    coordFinalHeading: '## Informe Final al Usuario',
    coordFinalBody: (hasFix, sp) =>
      hasFix
        ? `Una vez terminadas todas las revisiones (y rondas de corrección/verificación), lee la línea 1 del \`review-summary.md\` de la ronda final (\`<finalRoundDir>/review-summary.md\` si abriste una ronda posterior, o \`${sp}\` en caso contrario) (\`<!-- reviewdock-run-summary {...} -->\`), verifica \`runId\`, \`round\`, \`final: true\` de esa ronda final y la conciliación de tu última decisión, y cita literalmente su \`verdict\` junto con los hallazgos deduplicados (file:line), correcciones y puntos pendientes de decisión humana. Si el complemento aún no ha cerrado el resultado, remite al panel de ReviewDock sin declarar un aprobado propio. Nunca ejecutes \`git commit\` ni \`git push\`.`
        : `Una vez terminadas todas las revisiones, lee la línea 1 de \`${sp}\` (\`<!-- reviewdock-run-summary {...} -->\`), verifica \`runId\`, \`round\` y \`final: true\`, y cita literalmente su \`verdict\` en un resumen de solo lectura (resultados y hallazgos deduplicados con file:line). Si el complemento aún no ha cerrado el resultado, remite al panel de ReviewDock sin declarar un aprobado propio. No modifiques ningún archivo ni ejecutes \`git commit\` ni \`git push\`.`,
    coordArchFinalBody: (bp, sp) =>
      `Una vez terminadas todas las rondas de arquitectura (ronda 1 independiente más rondas 2..maxRounds de revisión cruzada entre pares), sintetiza UNA **Recomendación Final de Optimización de Arquitectura** unificada, accionable y de solo lectura estructurada en:\n1. **Progresión de rondas y convergencia** — ronda 1 independiente → rondas 2..k cruzadas → si convergió antes, alcanzó \`maxRounds\` o se detuvo por estancamiento;\n2. **Recomendaciones priorizadas de consenso** — mejoras concretas adoptadas entre revisores;\n3. **Desacuerdos resueltos y revisiones** — posturas revisadas tras las observaciones de pares y su base técnica;\n4. **Compensaciones sin resolver y decisiones abiertas** — desacuerdos materiales pendientes para el propietario (nunca fabriques falso consenso);\n5. **Alternativas más simples y condiciones de invalidación** — diseños más simples y condiciones concretas que revocarían la recomendación.\nEscribe esta síntesis de forma atómica en el directorio de la ronda final (archivo temporal + renombrado) en \`${bp}\` (**NO** edites \`${sp}\` directamente; ReviewDock lo genera e incrusta \`architecture-brief.md\` automáticamente), y luego compártela aquí enlazando \`${sp}\`. Mantente estrictamente en solo lectura: no modifiques archivos del proyecto, no apliques parches, no ejecutes \`git commit\`/\`git push\` ni superes \`maxRounds\`.`,
    manualExtensionsField: 'Extensiones manuales',
    historyManualExtensionsLabel: 'Extensión manual',
    manualExtensionSummary: (count, chain, h, m) =>
      count === 1
        ? `+1 ronda (${chain}; pendientes ${h}A / ${m}M)`
        : `${count}x (+1 c/u: ${chain}; últimos pendientes ${h}A / ${m}M)`,
    continueFixIneligibleError: (reason) => {
      switch (reason) {
        case 'architecture-mode': return 'El modo de arquitectura es estrictamente de solo lectura y no permite continuar con correcciones.'
        case 'bot-home-readonly': return 'El modo Bot Home es estrictamente de solo lectura y no permite continuar con correcciones.'
        case 'fix-disabled': return 'La corrección automática está desactivada en esta ejecución (solo lectura).'
        case 'non-git': return 'La corrección automática requiere un repositorio Git para poder revertir parches de forma segura.'
        case 'no-origin-session': return 'No se encontró un chat activo ni un terminal inactivo reutilizable. Enfoca tu sesión o cambia el modo de corrección a Revisores.'
        case 'run-active': return 'Ya hay una revisión activa. Espera a que finalice antes de continuar.'
        case 'incomplete-run': return 'Esta ronda está incompleta o sin analizar. Usa Reintentar en lugar de continuar +1 ronda.'
        case 'no-blocking-findings': return 'No quedan hallazgos accionables de prioridad Alta o Media.'
        case 'not-settled-at-cap': return 'La ejecución aún no alcanzó el límite de rondas ni se detuvo.'
        default: return 'No se puede continuar con corregir y revisar +1 ronda en esta ejecución.'
      }
    },
    manualContinuationsField: 'Continuaciones manuales',
    historyManualContinuationsLabel: 'Continuación manual',
    manualContinuationSummary: (count, chain, withNotes) =>
      `${count}x (${chain}${withNotes > 0 ? `; ${withNotes} con notas` : ''})`,
    continueNextRoundIneligibleError: (reason) => {
      switch (reason) {
        case 'bot-home-readonly': return 'El modo Bot Home es de 1 ronda en solo lectura y no puede continuar.'
        case 'auto-fix-enabled': return 'La corrección automática está activa; usa Corregir y re-revisar (+1).'
        case 'run-active': return 'Hay una revisión activa. Espera a que termine antes de continuar.'
        case 'incomplete-run': return 'Esta ronda está incompleta o sin analizar. Usa Reintentar.'
        default: return 'No se puede continuar a la siguiente ronda.'
      }
    },
    ownerNotesLabel: 'Notas del propietario',
    missingTerminalCliError: (agent) =>
      `Orca inició ${agent} en modo terminal CLI, pero no se encontró el ejecutable '${agent}' en PATH. Cambia ${agent} a Chat nativo en Orca, instala su CLI en el PATH del terminal o coloca primero un agente disponible.`
  },

  fr: {
    closeStatus: {
      closed: 'Fermée',
      alreadyClosed: 'Déjà fermée',
      unsupportedChatSurface: 'Onglet chat (manuel)',
      failed: 'Échec fermeture',
      open: 'Ouverte'
    },
    modes: {
      crossReview: 'Revue croisée entre pairs',
      singleAuthorFix: 'Correctif minimal auteur unique → vérification de régression',
      multiFix: 'Audit parallèle → autocorrection séquentielle par auteur du constat → vérification de régression',
      singleDirectFix: 'Autocorrection et auto-vérification mono-réviseur',
      readOnly: 'Audit en lecture seule',
      architecture: 'Revue d’architecture et de conception (lecture seule)',
      architectureCrossReview: 'Revue d’architecture et de conception · indépendante + revue croisée entre pairs (lecture seule)',
      architectureAutoFix: 'Revue d’architecture et de conception · indépendante + croisée + correction auto'
    },
    summaryTitle: (p, r, m) => `# Résumé de Revue de Code · ${p} (Tour ${r} / ${m})`,
    architectureSummaryTitle: (p, r, m) => `# Résumé de Revue d’Architecture · ${p} (Tour ${r} / ${m})`,
    overviewHeading: '## Aperçu',
    fieldHeader: 'Champ',
    valueHeader: 'Valeur',
    verdictField: 'Verdict',
    branchWorkspaceField: 'Branche / Espace de travail',
    modeField: 'Mode',
    roundRunIdField: 'Tour / ID d’exécution',
    lineupField: 'Relecteurs',
    sessionCleanupField: 'Nettoyage des sessions',
    noneNeeded: 'Aucun requis',
    orchestrationField: 'Orchestration',
    reusedCoordinator: (agent, surface) => `${surface} actif réutilisé (${agent}) → Orca Orchestration`,
    singleCoordinator: (agent) => `Coordinateur unique (${agent}) → Orca Orchestration`,
    reviewScopeField: 'Périmètre',
    focusField: 'Focus',
    stoppedField: 'Arrêté manuellement',
    elapsedField: 'Durée',
    carriedForwardField: 'Repris',
    carriedForwardTag: 'Repris',
    carriedForwardFrom: (id) => `depuis \`${id}\``,
    convergenceHaltField: 'Arrêt de convergence',
    unparsedReportField: 'Rapport non analysable',
    unparsedReportNotice: (slots) => `Impossible d’analyser le rapport de ${slots} ; relancez ce réviseur`,
    coverageField: 'Couverture',
    coverageComplete: 'Complète',
    coveragePartial: 'Partielle',
    coverageUndeclared: 'Non déclarée',
    coverageIncompleteNote: (details) => `Couverture complète du dépôt incomplète : ${details}`,
    coverageIncompleteTip: 'Conseil : Pour les fichiers volumineux ou ignorés, privilégiez une revue par diff ou par module ; découper les fichiers principaux trop longs par responsabilité améliore aussi la profondeur de la revue.',
    rejectedFindingsField: 'Bloquants écartés',
    userSignOffField: 'Validation utilisateur',
    userSignOffSummary: (iso, reason) => (reason ? `Validé par l’utilisateur le ${iso} (${reason})` : `Validé par l’utilisateur le ${iso}`),
    historyUserSignOffLabel: 'Validé',
    regressionNoticeField: 'Périmètre vérifié',
    regressionVerifiedWithCount: count =>
      `Vérification de régression validée : ${count} anomalie${count === 1 ? '' : 's'} bloquante${count === 1 ? '' : 's'} du tour précédent vérifiée${count === 1 ? '' : 's'} ; le périmètre complet n’a pas été réexaminé.`,
    regressionVerifiedProgress: (verified, total) =>
      `${verified} / ${total} anomalie${total === 1 ? '' : 's'} bloquante${total === 1 ? '' : 's'} vérifiée${total === 1 ? '' : 's'} ; le périmètre complet n’a pas été réexaminé.`,
    missingVerificationField: 'Vérification manquante',
    missingVerificationNotice: (slots, issues) =>
      `Bloc reviewdock-verification manquant de ${slots} pour ${issues} ; relancez la vérification`,
    noEvidenceTag: 'Sans preuve',
    reviewerContribField: 'Anomalies par réviseur',
    historyReviewerContribLabel: 'Anomalies',
    reviewerContribEntry: (label, reported, uniqueConfirmed) =>
      `${label} ${reported} (${uniqueConfirmed} uniques confirmées)`,
    ledgerFindingsHeading: '## Registre des anomalies',
    ledgerTableHeader: '| ID | Sévérité | Emplacement | Problème | État | Signalé par |',
    ledgerStateLabels: {
      pending: 'En attente',
      confirmed: 'Confirmé',
      rejected: 'Rejeté',
      disputed: 'Contesté',
      toFix: 'À corriger',
      fixed: 'Corrigé',
      deferred: 'Reporté',
      acceptedRisk: 'Risque accepté',
      unverified: 'Non vérifié',
      passed: 'Vérifié',
      failed: 'Échec vérif.',
      userRejected: 'Rejeté par utilisateur',
      reviewerWithdrawn: 'Retiré avec preuve',
      authorRejected: 'Rejeté par auteur',
      leadConfirmed: 'Confirmé par Lead',
      leadUpgraded: 'Rehaussé par Lead',
      leadRejected: 'Rejeté par Lead',
      leadDowngraded: 'Rétrogradé par Lead',
      leadMergedInto: (targetId) => `Fusionné → ${targetId}`,
      leadMergedFrom: (ids) => `fusionné depuis ${ids}`,
      leadRejectionCategories: {
        'false-positive': 'Faux positif',
        'unreasonable-change': 'Écarté · Changement déraisonnable',
        'over-engineering': 'Écarté · Sur-ingénierie',
        'out-of-scope': 'Écarté · Hors périmètre',
        duplicate: 'Écarté · Doublon'
      }
    },
    leadReviewerField: 'Lead Reviewer',
    leadConfirmationHeading: '## Confirmation finale du Lead Reviewer',
    leadConfirmationReportLabel: 'Rapport de confirmation du Lead',
    leadConfirmingTag: 'Confirmation Lead…',
    fixPlanField: 'Confirmation du plan de correction',
    fixPlanDocLabel: 'Plan de correction',
    fixPlanStatusText: (phase, confirmers, attempt, maxAttempts) =>
      phase === 'approved'
        ? `Approuvé par ${confirmers} (essai ${attempt}/${maxAttempts})`
        : phase === 'rejected'
          ? `**Rejeté / arrêté** (${confirmers}, essai ${attempt}/${maxAttempts})`
          : phase === 'unparsed' || phase === 'failed'
            ? `**Non vérifié / échec** (${confirmers}, essai ${attempt}/${maxAttempts})`
            : phase === 'revising'
              ? `Révision du plan (${confirmers}, essai ${attempt}/${maxAttempts})`
              : `Confirmation du plan (${confirmers}, essai ${attempt}/${maxAttempts})`,
    leadConfirmedSummary: (lead, c, r, d, a, u = 0, m = 0, pu = 0) =>
      `Confirmé par \`${lead}\` (${c} confirmés${u > 0 ? ` · ${u} rehaussés` : ''}${m > 0 ? ` · ${m} fusionnés` : ''} · ${r} rejetés${pu > 0 ? ` (${pu} déraisonnables)` : ''} · ${d} rétrogradés${a > 0 ? ` · +${a} ajoutés` : ''})`,
    leadPrunedSummaryLabel: 'Rejetés / Écartés',
    leadMergedSummaryLabel: 'Doublons fusionnés',
    leadUnparsedNotice: (lead, err) =>
      `Confirmation du Lead \`${lead}\` absente ou invalide (fail-closed — INCOMPLETE)${err ? ` : ${err}` : ''}`,
    leadArchRecommendationHeading: '## Recommandation finale d’architecture confirmée par le Lead',
    leadArchConfirmedOptHeading: '### Optimisations consensuelles confirmées',
    leadArchAdjudicatedHeading: '### Désaccords tranchés',
    leadArchRejectedHeading: '### Propositions rejetées / écartées',
    leadArchTradeOffsHeading: '### Compromis stratégiques restants',
    historyLeadConfirmationLabel: 'Confirmation Lead',
    regressionVerifiedGeneric:
      'Vérification de régression validée : les correctifs du tour précédent ont été vérifiés ; le périmètre complet n’a pas été réexaminé.',
    historyRegressionNoteLabel: 'Vérification de régression',
    unverifiedFixField: 'Revue indépendante',
    unverifiedFixNotice: 'Le correctif n’a pas été revérifié de manière indépendante (mode correctif à un seul réviseur).',
    historyUnverifiedFixLabel: 'Avertissement de vérification',
    rejectedFindingsNotice: (reason) =>
      reason
        ? `Constats bloquants jugés faux positifs — en attente de validation (${reason})`
        : 'Constats bloquants jugés faux positifs — en attente de validation',
    convergenceHaltText: (osc, pr, pb, r, cb, fn) =>
      `${osc ? 'Oscillation détectée' : 'Le nombre de blocages n’a pas diminué'} (R${pr}: ${pb} → R${r}: ${cb}${fn}) ; correction auto suspendue pour décision humaine`,
    reviewerResultsHeading: '## Résultats par Relecteur',
    reviewerTableHeader: '| Relecteur | Modèle / Effort | Verdict | H / M / L / I | Session | Rapport Complet |',
    dedupedFindingsHeading: '## Anomalies Dédupliquées',
    dedupedTableHeader: '| Sévérité | Emplacement | Problème | Signalé par |',
    keyDigestHeading: '## Synthèse des Points Clés',
    noteLabel: 'Note',
    noBlockingIssues: '- Aucun problème bloquant (voir le rapport complet).',
    reportNotAvailable: '- Rapport non disponible.',
    selfFixHeading: '## Correctifs Automatiques et Revue Croisée',
    sessionLabel: 'session',
    noFixSummaryYet: '- Aucun résumé de correctif enregistré.',
    nextCrossReviewLabel: (id) => `- **Tour de revue croisée suivant** : [\`${id}\`](../${id}/review-summary.md)`,
    artifactsHeading: '## Artefacts',
    runMetadataLabel: 'Métadonnées d’exécution',
    projectHistoryLabel: 'Historique des revues du projet',
    architectureBriefLabel: 'Note de décision d’architecture',
    proposalBriefLabel: 'Synthèse de proposition',
    archSynthesisHeading: '## Synthèse des Décisions d’Architecture',
    archConsensusHeading: '### 1. Multi-Reviewer Consensus Risks',
    archDivergentHeading: '### 2. Divergent Trade-offs & Route Disagreements',
    archOpenDecisionsHeading: '### 3. Open Decisions Needed From You',
    archSingleReviewerNote: 'Audit d’architecture par un seul relecteur — aucun consensus multi-relecteurs applicable.',
    archNoConsensusItems: '- Aucun risque signalé par 2 relecteurs ou plus lors de ce tour.',
    archDivergentFallback: '- Comparez les rapports individuels pour examiner les compromis et approches alternatives.',
    archSingleDivergentFallback: '- Perspective mono-relecteur ; consultez la section compromis et alternatives du rapport complet.',
    archOpenDecisionsClean: '- Aucun risque bloquant High/Medium ; vérifiez les notes et questions ouvertes avant l’implémentation.',
    archOpenDecisionsUnparsedBlocking: (n) =>
      n > 0
        ? `- La porte de synthèse signale ${n} risque(s) architectural(aux) bloquant(s) High/Medium sans constat structuré exploitable ; consultez les rapports individuels des relecteurs ci-dessus avant de poursuivre.`
        : '- La porte de synthèse signale un ou plusieurs risques architecturaux bloquants sans constat structuré ; consultez les rapports individuels des relecteurs ci-dessus avant de poursuivre.',
    archLensesField: 'Angles de revue',
    historyArchLensesLabel: 'Angles',
    archLensNames: {
      'failure-consistency': 'Pannes et cohérence',
      'security-trust': 'Sécurité et confiance',
      'simplicity-alternatives': 'Simplicité et alternatives',
      'evolution-operability': 'Évolution et exploitation',
      'balanced-synthesis': 'Synthèse équilibrée'
    },
    archAlternativesHeading: '### Alternatives plus simples et conditions de remise en cause',
    archSimplerAltLabel: 'Alternative plus simple',
    archFalsificationLabel: 'Condition de révision',
    archCrossReviewField: 'Convergence de revue croisée',
    historyArchOutcomeLabel: 'Revue croisée',
    archOutcomeConverged: (r, m) => `Convergence atteinte après le tour croisé ${r}/${m}`,
    archOutcomeMaxRounds: (r, m) => `Limite maxRounds atteinte (${r}/${m}) avec arbitrages ouverts`,
    archOutcomeDeadlock: (r, m) => `Arrêt au tour ${r}/${m} (blocage sans convergence — remonté au propriétaire)`,
    archOutcomeAwaiting: (nr, m) => `Tour indépendant terminé ; en attente de la revue croisée tour ${nr}/${m}`,
    archOutcomeCrossReviewing: (r, m) => `Revue croisée entre pairs en cours (tour ${r}/${m})`,
    archOutcomeSingleRound: 'Revue d’architecture indépendante en un tour',
    archCrossReviewHighlightsHeading: '### Points clés de la revue croisée',
    archAgreementsLabel: 'Adopté / Accord',
    archDisagreementsLabel: 'Désaccords ouverts',
    archAdditionsLabel: 'Nouveaux points',
    archNextCrossReviewLabel: (id) => `- **Tour de revue croisée suivant** : [\`${id}\`](../${id}/review-summary.md)`,
    historyHeader: (p) => `# Historique ReviewDock · ${p}\n\n> Journal concis des tours de revue, constats clés, correctifs et liens vers les rapports.\n\n`,
    historyArchitectureTag: 'Architecture',
    historyRoundLabel: (r, m) => `Tour ${r}/${m}`,
    historyBranchLabel: 'Branche',
    historyReviewersLabel: 'Relecteurs',
    historyClosedLabel: 'Fermées',
    historySummaryLinkLabel: 'Résumé',
    historyOrchestrationLabel: 'Orchestration',
    historyScopeLabel: 'Périmètre',
    historyFocusLabel: 'Focus',
    historyElapsedLabel: 'Durée',
    historyCarriedForwardLabel: 'Repris',
    historySelfFixLabel: 'Correctif',
    stopReviewHeading: (r, m) => `[ReviewDock Directive d’Arrêt — Tour ${r} / ${m}]`,
    stopReviewBody: (lang, r, rp) => [
      'L’utilisateur a arrêté manuellement ce tour de revue. **Arrêtez immédiatement** — n’inspectez plus de fichiers et n’exécutez plus de commandes.',
      'Concluez ici et listez immédiatement **tous les défauts trouvés jusqu’ici** :',
      '- Regroupez par sévérité (High / Medium / Low / Info) avec chemin, ligne, cause et correction proposée ;',
      '- Si aucun défaut n’a été trouvé, indiquez ce qui a été vérifié et 0 constat ;',
      '- Restez strictement en lecture seule.',
      `Rédigez le rapport en ${lang} avec ce commentaire JSON en ligne 1 :`,
      `<!-- reviewdock-summary {"round":${r},"verdict":"PASS|PASS_WITH_NOTES|BLOCKED","high":0,"medium":0,"low":0,"info":0} -->`,
      `Publiez immédiatement dans : ${rp}.`
    ],
    stopSingleLine: (r, m, rp) =>
      `[ReviewDock Arrêt Revue — Tour ${r}/${m}] Arrêtez immédiatement l’analyse, listez tous les défauts trouvés par High/Medium/Low/Info avec fichier et ligne, ajoutez <!-- reviewdock-summary {"round":${r},"verdict":"PASS|PASS_WITH_NOTES|BLOCKED","high":0,"medium":0,"low":0,"info":0} --> en ligne 1 et écrivez dans ${rp}`,
    stopFixHeading: (r, m) => `[ReviewDock Arrêt Correctif — Tour ${r} / ${m}]`,
    stopFixBody: (lang, rp) => [
      'L’utilisateur a arrêté la boucle de correction automatique. **Arrêtez toute modification immédiatement** sans commit ni push.',
      `Rédigez un bref résumé en ${lang} (fichiers modifiés, tests, défauts restants) avec en ligne 1 :`,
      '<!-- reviewdock-fix-summary {"status":"blocked","filesChanged":0,"testsPassed":false} -->',
      `Publiez immédiatement dans : ${rp}.`
    ],
    coordStopNotice: (r, m, sf) =>
      `[ReviewDock Arrêt Revue — Tour ${r}/${m}] ${sf} écrit. Arrêtez immédiatement : ne modifiez aucun fichier, ne lancez plus de tours et résumez uniquement les résultats déjà collectés.`,
    convergenceHaltNotice: (r, m, osc, pr, pb, cb, fn, sf) =>
      `[ReviewDock Arrêt Convergence — Tour ${r}/${m}] ${osc ? 'Oscillation détectée' : 'Blocages non réduits'} (R${pr}: ${pb} -> R${r}: ${cb}${fn}). ${sf} écrit. Arrêtez la correction auto et demandez une décision humaine.`,
    coordFinalHeading: '## Rapport Final Utilisateur',
    coordFinalBody: (hasFix, sp) =>
      hasFix
        ? `Une fois toutes les revues (et tours de correction/vérification) terminées, lisez la ligne 1 du \`review-summary.md\` du tour final (\`<finalRoundDir>/review-summary.md\` si vous avez ouvert un tour suivant, sinon \`${sp}\`) (\`<!-- reviewdock-run-summary {...} -->\`), vérifiez \`runId\`, \`round\`, \`final: true\` de ce tour final et la prise en compte de votre dernière décision, puis citez exactement son \`verdict\` avec les constats dédupliqués (file:line), correctifs et arbitrages humains requis. Si le plugin n’a pas encore tranché, renvoyez au panneau ReviewDock sans déclarer vous-même une validation. N’exécutez jamais \`git commit\` ni \`git push\`.`
        : `Une fois toutes les revues terminées, lisez la ligne 1 de \`${sp}\` (\`<!-- reviewdock-run-summary {...} -->\`), vérifiez \`runId\`, \`round\` et \`final: true\`, puis citez exactement son \`verdict\` dans une synthèse en lecture seule (résultats et constats dédupliqués avec file:line). Si le plugin n’a pas encore tranché, renvoyez au panneau ReviewDock sans déclarer vous-même une validation. Ne modifiez aucun fichier et n’exécutez jamais \`git commit\` ni \`git push\`.`,
    coordArchFinalBody: (bp, sp) =>
      `Une fois tous les tours d’architecture terminés (tour 1 indépendant puis tours 2..maxRounds de revue croisée entre pairs), rédigez UNE **Recommandation Finale d’Optimisation d’Architecture** unifiée, actionnable et en lecture seule :\n1. **Progression des tours et convergence** — tour 1 indépendant → tours croisés 2..k → convergence anticipée, limite \`maxRounds\` atteinte ou arrêt sur blocage ;\n2. **Recommandations consensuelles priorisées** — améliorations concrètes adoptées par les relecteurs ;\n3. **Désaccords résolus et révisions** — positions ajustées après critique entre pairs et justification technique ;\n4. **Arbitrages non résolus et décisions ouvertes** — désaccords matériels restants soumis au propriétaire (ne fabriquez jamais de faux consensus) ;\n5. **Alternatives plus simples et conditions d’invalidation** — conceptions plus simples et conditions concrètes qui invalideraient la recommandation.\nÉcrivez cette synthèse de manière atomique dans le répertoire du tour final (fichier temporaire + renommage) vers \`${bp}\` (ne modifiez **PAS** \`${sp}\` directement — ReviewDock le génère et y intègre \`architecture-brief.md\` automatiquement), puis présentez-la ici en pointant vers \`${sp}\`. Restez strictement en lecture seule : ne modifiez aucun fichier du projet, n’appliquez aucun patch, n’exécutez ni \`git commit\` ni \`git push\` et ne dépassez jamais \`maxRounds\`.`,
    manualExtensionsField: 'Prolongations manuelles',
    historyManualExtensionsLabel: 'Prolongation manuelle',
    manualExtensionSummary: (count, chain, h, m) =>
      count === 1
        ? `+1 tour (${chain} ; restants ${h}H / ${m}M)`
        : `${count}x (+1 chacun : ${chain} ; derniers restants ${h}H / ${m}M)`,
    continueFixIneligibleError: (reason) => {
      switch (reason) {
        case 'architecture-mode': return 'Le mode architecture est strictement en lecture seule et ne permet pas de corriger le code.'
        case 'bot-home-readonly': return 'Le mode Bot Home est strictement en lecture seule et ne permet pas de corriger le code.'
        case 'fix-disabled': return 'La correction automatique est désactivée pour cette exécution (lecture seule).'
        case 'non-git': return 'La correction automatique nécessite un dépôt Git pour annuler les correctifs en toute sécurité.'
        case 'no-origin-session': return 'Aucune discussion active ni aucun terminal inactif réutilisable détecté. Activez votre session ou passez la correction sur Réviseurs.'
        case 'run-active': return 'Une revue est déjà en cours. Attendez sa fin avant de continuer.'
        case 'incomplete-run': return 'Ce tour est incomplet ou non analysable. Utilisez Relancer plutôt que +1 tour.'
        case 'no-blocking-findings': return 'Aucun problème bloquant Élevé ou Moyen actionnable ne subsiste.'
        case 'not-settled-at-cap': return 'Cette exécution n’a pas encore atteint le plafond de tours ni été mise en pause.'
        default: return 'Impossible de lancer un tour supplémentaire de correction et contre-revue.'
      }
    },
    manualContinuationsField: 'Poursuites manuelles',
    historyManualContinuationsLabel: 'Poursuite manuelle',
    manualContinuationSummary: (count, chain, withNotes) =>
      `${count}x (${chain}${withNotes > 0 ? ` ; ${withNotes} avec notes` : ''})`,
    continueNextRoundIneligibleError: (reason) => {
      switch (reason) {
        case 'bot-home-readonly': return 'Le mode Bot Home est strictement en lecture seule (1 tour) et ne peut pas continuer.'
        case 'auto-fix-enabled': return 'La correction auto est activée ; utilisez Corriger et revérifier (+1).'
        case 'run-active': return 'Une revue est déjà en cours. Attendez la fin avant de continuer.'
        case 'incomplete-run': return 'Ce tour est incomplet ou non analysé. Utilisez Réessayer.'
        default: return 'Impossible de passer au tour suivant pour cette exécution.'
      }
    },
    ownerNotesLabel: 'Notes du propriétaire',
    missingTerminalCliError: (agent) =>
      `Orca a lancé ${agent} en mode terminal CLI, mais l'exécutable '${agent}' est introuvable dans le PATH. Passez ${agent} en Chat natif dans Orca, installez son CLI dans le PATH du terminal ou placez un agent disponible en premier.`
  },

  pt: {
    closeStatus: {
      closed: 'Fechada',
      alreadyClosed: 'Já fechada',
      unsupportedChatSurface: 'Aba de chat (manual)',
      failed: 'Falha ao fechar',
      open: 'Aberta'
    },
    modes: {
      crossReview: 'Revisão cruzada entre pares',
      singleAuthorFix: 'Correção mínima de autor único → verificação de regressão',
      multiFix: 'Auditoria paralela → autocorreção sequencial por autor do achado → verificação de regressão',
      singleDirectFix: 'Autocorreção e autoverificação de revisor único',
      readOnly: 'Auditoria somente leitura',
      architecture: 'Revisão de arquitetura e design (somente leitura)',
      architectureCrossReview: 'Revisão de arquitetura e design · independente + revisão cruzada entre pares (somente leitura)',
      architectureAutoFix: 'Revisão de arquitetura e design · independente + cruzada + correção automática'
    },
    summaryTitle: (p, r, m) => `# Resumo da Revisão de Código · ${p} (Rodada ${r} / ${m})`,
    architectureSummaryTitle: (p, r, m) => `# Resumo da Revisão de Arquitetura · ${p} (Rodada ${r} / ${m})`,
    overviewHeading: '## Visão Geral',
    fieldHeader: 'Campo',
    valueHeader: 'Valor',
    verdictField: 'Veredito',
    branchWorkspaceField: 'Branch / Workspace',
    modeField: 'Modo',
    roundRunIdField: 'Rodada / ID de execução',
    lineupField: 'Revisores',
    sessionCleanupField: 'Limpeza de sessões',
    noneNeeded: 'Nenhuma necessária',
    orchestrationField: 'Orquestração',
    reusedCoordinator: (agent, surface) => `${surface} ativo reutilizado (${agent}) → Orca Orchestration`,
    singleCoordinator: (agent) => `Coordenador único (${agent}) → Orca Orchestration`,
    reviewScopeField: 'Escopo da revisão',
    focusField: 'Foco',
    stoppedField: 'Parado manualmente',
    elapsedField: 'Duração',
    carriedForwardField: 'Reaproveitados',
    carriedForwardTag: 'Reaproveitado',
    carriedForwardFrom: (id) => `de \`${id}\``,
    convergenceHaltField: 'Interrupção por convergência',
    unparsedReportField: 'Relatório não analisável',
    unparsedReportNotice: (slots) => `Não foi possível analisar o relatório de ${slots}; execute novamente esse revisor`,
    coverageField: 'Cobertura',
    coverageComplete: 'Completa',
    coveragePartial: 'Parcial',
    coverageUndeclared: 'Não declarada',
    coverageIncompleteNote: (details) => `Cobertura do repositório incompleta: ${details}`,
    coverageIncompleteTip: 'Dica: Para arquivos grandes ou ignorados, use revisões por diff ou por módulo; dividir arquivos centrais muito extensos por responsabilidade também melhora a profundidade da revisão.',
    rejectedFindingsField: 'Bloqueadores descartados',
    userSignOffField: 'Aprovação do usuário',
    userSignOffSummary: (iso, reason) => (reason ? `Aprovado pelo usuário em ${iso} (${reason})` : `Aprovado pelo usuário em ${iso}`),
    historyUserSignOffLabel: 'Aprovado',
    regressionNoticeField: 'Escopo verificado',
    regressionVerifiedWithCount: count =>
      `Verificação de regressão aprovada: ${count} problema${count === 1 ? '' : 's'} bloqueante${count === 1 ? '' : 's'} da rodada anterior verificado${count === 1 ? '' : 's'}; o escopo completo não foi revisado novamente.`,
    regressionVerifiedProgress: (verified, total) =>
      `Verificados ${verified} / ${total} problema${total === 1 ? '' : 's'} bloqueante${total === 1 ? '' : 's'}; o escopo completo não foi revisado novamente.`,
    missingVerificationField: 'Verificação ausente',
    missingVerificationNotice: (slots, issues) =>
      `Falta reviewdock-verification de ${slots} para ${issues}; execute a verificação novamente`,
    noEvidenceTag: 'Sem evidência',
    reviewerContribField: 'Achados por revisor',
    historyReviewerContribLabel: 'Achados',
    reviewerContribEntry: (label, reported, uniqueConfirmed) =>
      `${label} ${reported} (${uniqueConfirmed} exclusivos confirmados)`,
    ledgerFindingsHeading: '## Registro de achados',
    ledgerTableHeader: '| ID | Severidade | Local | Problema | Estado | Detectado por |',
    ledgerStateLabels: {
      pending: 'Pendente',
      confirmed: 'Confirmado',
      rejected: 'Rejeitado',
      disputed: 'Em disputa',
      toFix: 'A corrigir',
      fixed: 'Corrigido',
      deferred: 'Adiado',
      acceptedRisk: 'Risco aceito',
      unverified: 'Não verificado',
      passed: 'Verificado',
      failed: 'Falha na verif.',
      userRejected: 'Rejeitado pelo usuário',
      reviewerWithdrawn: 'Retirado com evidência',
      authorRejected: 'Rejeitado pelo autor',
      leadConfirmed: 'Confirmado pelo Lead',
      leadUpgraded: 'Elevado pelo Lead',
      leadRejected: 'Rejeitado pelo Lead',
      leadDowngraded: 'Rebaixado pelo Lead',
      leadMergedInto: (targetId) => `Mesclado → ${targetId}`,
      leadMergedFrom: (ids) => `mesclado de ${ids}`,
      leadRejectionCategories: {
        'false-positive': 'Falso positivo',
        'unreasonable-change': 'Descartado · Mudança irracional',
        'over-engineering': 'Descartado · Superengenharia',
        'out-of-scope': 'Descartado · Fora do escopo',
        duplicate: 'Descartado · Duplicado'
      }
    },
    leadReviewerField: 'Lead Reviewer',
    leadConfirmationHeading: '## Confirmação final do Lead Reviewer',
    leadConfirmationReportLabel: 'Relatório de confirmação do Lead',
    leadConfirmingTag: 'Lead confirmando…',
    fixPlanField: 'Confirmação do plano de correção',
    fixPlanDocLabel: 'Plano de correção',
    fixPlanStatusText: (phase, confirmers, attempt, maxAttempts) =>
      phase === 'approved'
        ? `Aprovado por ${confirmers} (tentativa ${attempt}/${maxAttempts})`
        : phase === 'rejected'
          ? `**Rejeitado / interrompido** (${confirmers}, tentativa ${attempt}/${maxAttempts})`
          : phase === 'unparsed' || phase === 'failed'
            ? `**Não verificado / falha** (${confirmers}, tentativa ${attempt}/${maxAttempts})`
            : phase === 'revising'
              ? `Revisando plano (${confirmers}, tentativa ${attempt}/${maxAttempts})`
              : `Confirmando plano (${confirmers}, tentativa ${attempt}/${maxAttempts})`,
    leadConfirmedSummary: (lead, c, r, d, a, u = 0, m = 0, pu = 0) =>
      `Confirmado por \`${lead}\` (${c} confirmados${u > 0 ? ` · ${u} elevados` : ''}${m > 0 ? ` · ${m} mesclados` : ''} · ${r} rejeitados${pu > 0 ? ` (${pu} irracionais)` : ''} · ${d} rebaixados${a > 0 ? ` · +${a} adicionados` : ''})`,
    leadPrunedSummaryLabel: 'Rejeitados / Descartados',
    leadMergedSummaryLabel: 'Duplicados mesclados',
    leadUnparsedNotice: (lead, err) =>
      `Confirmação do Lead \`${lead}\` ausente ou inválida (fail-closed — INCOMPLETE)${err ? `: ${err}` : ''}`,
    leadArchRecommendationHeading: '## Recomendação final de arquitetura confirmada pelo Lead',
    leadArchConfirmedOptHeading: '### Otimizações consensuais confirmadas',
    leadArchAdjudicatedHeading: '### Divergências decididas',
    leadArchRejectedHeading: '### Propostas rejeitadas / descartadas',
    leadArchTradeOffsHeading: '### Trade-offs estratégicos pendentes',
    historyLeadConfirmationLabel: 'Confirmação do Lead',
    regressionVerifiedGeneric:
      'Verificação de regressão aprovada: as correções da rodada anterior foram verificadas; o escopo completo não foi revisado novamente.',
    historyRegressionNoteLabel: 'Verificação de regressão',
    unverifiedFixField: 'Revisão independente',
    unverifiedFixNotice: 'A correção não foi reverificada de forma independente (modo de correção com um único revisor).',
    historyUnverifiedFixLabel: 'Aviso de verificação',
    rejectedFindingsNotice: (reason) =>
      reason
        ? `Achados bloqueantes descartados como falsos positivos; aguardando confirmação (${reason})`
        : 'Achados bloqueantes descartados como falsos positivos; aguardando confirmação',
    convergenceHaltText: (osc, pr, pb, r, cb, fn) =>
      `${osc ? 'Oscilação detectada' : 'Bloqueios não diminuíram'} (R${pr}: ${pb} → R${r}: ${cb}${fn}); correção automática pausada para decisão humana`,
    reviewerResultsHeading: '## Resultados por Revisor',
    reviewerTableHeader: '| Revisor | Modelo / Esforço | Veredito | H / M / L / I | Sessão | Relatório Completo |',
    dedupedFindingsHeading: '## Achados Deduplicados',
    dedupedTableHeader: '| Severidade | Local | Problema | Detectado por |',
    keyDigestHeading: '## Resumo de Achados Principais',
    noteLabel: 'Nota',
    noBlockingIssues: '- Sem problemas bloqueantes (veja o relatório completo).',
    reportNotAvailable: '- Relatório indisponível.',
    selfFixHeading: '## Correções Automáticas e Revisão Cruzada',
    sessionLabel: 'sessão',
    noFixSummaryYet: '- Nenhum resumo de correção registrado ainda.',
    nextCrossReviewLabel: (id) => `- **Próxima rodada de revisão cruzada**: [\`${id}\`](../${id}/review-summary.md)`,
    artifactsHeading: '## Artefatos',
    runMetadataLabel: 'Metadados da execução',
    projectHistoryLabel: 'Histórico de revisões do projeto',
    architectureBriefLabel: 'Resumo de decisões de arquitetura',
    proposalBriefLabel: 'Resumo da proposta',
    archSynthesisHeading: '## Síntese de Decisões de Arquitetura',
    archConsensusHeading: '### 1. Multi-Reviewer Consensus Risks',
    archDivergentHeading: '### 2. Divergent Trade-offs & Route Disagreements',
    archOpenDecisionsHeading: '### 3. Open Decisions Needed From You',
    archSingleReviewerNote: 'Auditoria de arquitetura com revisor único — consenso entre múltiplos revisores não se aplica.',
    archNoConsensusItems: '- Nenhum risco foi apontado por 2 ou mais revisores nesta rodada.',
    archDivergentFallback: '- Compare os relatórios individuais para avaliar trade-offs e alternativas arquiteturais.',
    archSingleDivergentFallback: '- Perspectiva de revisor único; consulte a seção de trade-offs e alternativas do relatório.',
    archOpenDecisionsClean: '- Sem riscos bloqueantes High/Medium; revise notas consultivas e perguntas abertas antes da implementação.',
    archOpenDecisionsUnparsedBlocking: (n) =>
      n > 0
        ? `- O gate de resumo reportou ${n} risco(s) arquitetural(is) bloqueante(s) High/Medium que não puderam ser extraídos em achados estruturados; inspecione os relatórios individuais acima antes de prosseguir.`
        : '- O gate de resumo reportou risco(s) arquitetural(is) bloqueante(s) sem achados estruturados; inspecione os relatórios individuais acima antes de prosseguir.',
    archLensesField: 'Perspectivas de revisão',
    historyArchLensesLabel: 'Perspectivas',
    archLensNames: {
      'failure-consistency': 'Falhas e consistência',
      'security-trust': 'Segurança e confiança',
      'simplicity-alternatives': 'Simplicidade e alternativas',
      'evolution-operability': 'Evolução e operabilidade',
      'balanced-synthesis': 'Visão equilibrada'
    },
    archAlternativesHeading: '### Alternativas mais simples e condições de reversão',
    archSimplerAltLabel: 'Alternativa mais simples',
    archFalsificationLabel: 'Condição de reversão',
    archCrossReviewField: 'Convergência da revisão cruzada',
    historyArchOutcomeLabel: 'Revisão cruzada',
    archOutcomeConverged: (r, m) => `Convergiu após revisão cruzada da rodada ${r}/${m}`,
    archOutcomeMaxRounds: (r, m) => `Atingiu maxRounds (${r}/${m}) com trade-offs abertos`,
    archOutcomeDeadlock: (r, m) => `Interrompido na rodada ${r}/${m} (sem convergência — escalado ao responsável)`,
    archOutcomeAwaiting: (nr, m) => `Rodada independente concluída; aguardando revisão cruzada rodada ${nr}/${m}`,
    archOutcomeCrossReviewing: (r, m) => `Revisão cruzada entre pares em andamento (rodada ${r}/${m})`,
    archOutcomeSingleRound: 'Revisão independente de arquitetura em rodada única',
    archCrossReviewHighlightsHeading: '### Destaques da revisão cruzada',
    archAgreementsLabel: 'Adotado / Acordado',
    archDisagreementsLabel: 'Divergências abertas',
    archAdditionsLabel: 'Novos pontos',
    archNextCrossReviewLabel: (id) => `- **Próxima rodada de revisão cruzada**: [\`${id}\`](../${id}/review-summary.md)`,
    historyHeader: (p) => `# Histórico ReviewDock · ${p}\n\n> Registro contínuo das rodadas de revisão, achados principais, correções e links de relatórios.\n\n`,
    historyArchitectureTag: 'Arquitetura',
    historyRoundLabel: (r, m) => `Rodada ${r}/${m}`,
    historyBranchLabel: 'Branch',
    historyReviewersLabel: 'Revisores',
    historyClosedLabel: 'Fechadas',
    historySummaryLinkLabel: 'Resumo',
    historyOrchestrationLabel: 'Orquestração',
    historyScopeLabel: 'Escopo',
    historyFocusLabel: 'Foco',
    historyElapsedLabel: 'Duração',
    historyCarriedForwardLabel: 'Reaproveitados',
    historySelfFixLabel: 'Correção',
    stopReviewHeading: (r, m) => `[ReviewDock Diretiva de Parada — Rodada ${r} / ${m}]`,
    stopReviewBody: (lang, r, rp) => [
      'O usuário interrompeu manualmente esta rodada de revisão. **Pare imediatamente** — não inspecione mais arquivos nem execute comandos.',
      'Conclua agora e liste imediatamente **todos os defeitos encontrados até o momento**:',
      '- Agrupe por severidade (High / Medium / Low / Info) com arquivo, linha, causa e correção sugerida;',
      '- Se nenhum defeito foi encontrado, informe o que foi checado e reporte 0 achados;',
      '- Permaneça somente leitura sem modificar arquivos.',
      `Escreva em ${lang} e inclua este comentário JSON na linha 1:`,
      `<!-- reviewdock-summary {"round":${r},"verdict":"PASS|PASS_WITH_NOTES|BLOCKED","high":0,"medium":0,"low":0,"info":0} -->`,
      `Publique imediatamente em: ${rp}.`
    ],
    stopSingleLine: (r, m, rp) =>
      `[ReviewDock Parar Revisão — Rodada ${r}/${m}] Pare a análise imediatamente, liste os defeitos encontrados por High/Medium/Low/Info com arquivo e linha, inclua <!-- reviewdock-summary {"round":${r},"verdict":"PASS|PASS_WITH_NOTES|BLOCKED","high":0,"medium":0,"low":0,"info":0} --> na linha 1 e salve em ${rp}`,
    stopFixHeading: (r, m) => `[ReviewDock Diretiva de Parada de Correção — Rodada ${r} / ${m}]`,
    stopFixBody: (lang, rp) => [
      'O usuário interrompeu o loop automático de correção. **Pare de editar imediatamente** e não faça commit nem push.',
      `Escreva um breve resumo em ${lang} listando arquivos modificados, testes e defeitos restantes com linha 1:`,
      '<!-- reviewdock-fix-summary {"status":"blocked","filesChanged":0,"testsPassed":false} -->',
      `Publique imediatamente em: ${rp}.`
    ],
    coordStopNotice: (r, m, sf) =>
      `[ReviewDock Parar Revisão — Rodada ${r}/${m}] ${sf} gravado. Pare imediatamente: não altere arquivos nem inicie novas rodadas, apenas resuma o coletado até agora.`,
    convergenceHaltNotice: (r, m, osc, pr, pb, cb, fn, sf) =>
      `[ReviewDock Interrupção de Convergência — Rodada ${r}/${m}] ${osc ? 'Oscilação detectada' : 'Bloqueios não diminuíram'} (R${pr}: ${pb} -> R${r}: ${cb}${fn}). ${sf} gravado. Pare a correção automática e escale ao usuário.`,
    coordFinalHeading: '## Relatório Final ao Usuário',
    coordFinalBody: (hasFix, sp) =>
      hasFix
        ? `Quando todas as revisões (e rodadas de correção/verificação) terminarem, leia a linha 1 do \`review-summary.md\` da rodada final (\`<finalRoundDir>/review-summary.md\` se você abriu uma rodada seguinte, caso contrário \`${sp}\`) (\`<!-- reviewdock-run-summary {...} -->\`), confirme \`runId\`, \`round\`, \`final: true\` dessa rodada final e a reconciliação da sua última decisão, e cite exatamente o \`verdict\` junto aos achados deduplicados (file:line), correções e decisões humanas pendentes. Se o plugin ainda não tiver concluído, indique o painel do ReviewDock sem declarar aprovação por conta própria. Nunca execute \`git commit\` ou \`git push\`.`
        : `Quando todas as revisões terminarem, leia a linha 1 de \`${sp}\` (\`<!-- reviewdock-run-summary {...} -->\`), confirme \`runId\`, \`round\` e \`final: true\`, e cite exatamente o \`verdict\` em um resumo somente leitura (resultados e achados deduplicados com file:line). Se o plugin ainda não tiver concluído, indique o painel do ReviewDock sem declarar aprovação por conta própria. Não modifique nenhum arquivo nem execute \`git commit\` ou \`git push\`.`,
    coordArchFinalBody: (bp, sp) =>
      `Quando todas as rodadas de arquitetura terminarem (rodada 1 independente mais rodadas 2..maxRounds de revisão cruzada entre pares), sintetize UMA **Recomendação Final de Otimização de Arquitetura** unificada, acionável e somente leitura estruturada em:\n1. **Progressão das rodadas e convergência** — rodada 1 independente → rodadas cruzadas 2..k → se convergiu antes, atingiu \`maxRounds\` ou parou por impasse;\n2. **Recomendações consensuais priorizadas** — melhorias concretas adotadas entre revisores;\n3. **Divergências resolvidas e revisões** — posições revisadas após questionamento entre pares e justificativa técnica;\n4. **Trade-offs em aberto e decisões pendentes** — divergências materiais restantes para decisão do responsável (nunca fabrique falso consenso);\n5. **Alternativas mais simples e condições de invalidação** — desenhos mais simples e condições concretas que reverteriam a recomendação.\nEscreva esta síntese atomicamente no diretório da rodada final (arquivo temporário + renomear) em \`${bp}\` (**NÃO** edite \`${sp}\` diretamente — o ReviewDock gera e incorpora \`architecture-brief.md\` automaticamente), depois apresente-a aqui indicando \`${sp}\`. Permaneça estritamente somente leitura: não modifique arquivos do projeto, não aplique patches, não execute \`git commit\`/\`git push\` nem exceda \`maxRounds\`.`,
    manualExtensionsField: 'Extensões manuais',
    historyManualExtensionsLabel: 'Extensão manual',
    manualExtensionSummary: (count, chain, h, m) =>
      count === 1
        ? `+1 rodada (${chain}; restantes ${h}A / ${m}M)`
        : `${count}x (+1 cada: ${chain}; últimos restantes ${h}A / ${m}M)`,
    continueFixIneligibleError: (reason) => {
      switch (reason) {
        case 'architecture-mode': return 'O modo de arquitetura é estritamente somente leitura e não permite correções de código.'
        case 'bot-home-readonly': return 'O modo Bot Home é estritamente somente leitura e não permite correções de código.'
        case 'fix-disabled': return 'A correção automática está desativada nesta execução (somente leitura).'
        case 'non-git': return 'A correção automática exige um repositório Git para reverter patches com segurança.'
        case 'no-origin-session': return 'Nenhuma conversa ativa ou terminal ocioso reutilizável encontrado. Foque na sua sessão ou mude a correção para Revisores.'
        case 'run-active': return 'Já existe uma revisão ativa. Aguarde a conclusão antes de continuar.'
        case 'incomplete-run': return 'Esta rodada está incompleta ou sem análise. Use Tentar novamente em vez de +1 rodada.'
        case 'no-blocking-findings': return 'Não restam achados acionáveis de severidade Alta ou Média.'
        case 'not-settled-at-cap': return 'Esta execução ainda não atingiu o limite de rodadas nem foi pausada.'
        default: return 'Não é possível continuar corrigindo e revisando +1 rodada nesta execução.'
      }
    },
    manualContinuationsField: 'Continuações manuais',
    historyManualContinuationsLabel: 'Continuação manual',
    manualContinuationSummary: (count, chain, withNotes) =>
      `${count}x (${chain}${withNotes > 0 ? `; ${withNotes} com notas` : ''})`,
    continueNextRoundIneligibleError: (reason) => {
      switch (reason) {
        case 'bot-home-readonly': return 'O modo Bot Home é somente leitura (1 rodada) e não pode continuar.'
        case 'auto-fix-enabled': return 'A correção automática está ativa; use Corrigir e revisar (+1).'
        case 'run-active': return 'Há uma revisão ativa. Aguarde terminar antes de continuar.'
        case 'incomplete-run': return 'Esta rodada está incompleta ou não analisada. Use Tentar novamente.'
        default: return 'Não é possível continuar para a próxima rodada.'
      }
    },
    ownerNotesLabel: 'Notas do proprietário',
    missingTerminalCliError: (agent) =>
      `O Orca iniciou ${agent} em modo terminal CLI, mas o executável '${agent}' não foi encontrado no PATH. Altere ${agent} para Chat nativo no Orca, instale a CLI no PATH do terminal ou mova um agente disponível para primeiro.`
  },

  ru: {
    closeStatus: {
      closed: 'Закрыта',
      alreadyClosed: 'Уже закрыта',
      unsupportedChatSurface: 'Вкладка чата (вручную)',
      failed: 'Ошибка закрытия',
      open: 'Открыта'
    },
    modes: {
      crossReview: 'Перекрёстная проверка',
      singleAuthorFix: 'Минимальное исправление одним автором → регрессионная проверка',
      multiFix: 'Параллельный аудит → последовательное самоисправление авторами замечаний → регрессионная проверка',
      singleDirectFix: 'Самоисправление и самопроверка одним ревьюером',
      readOnly: 'Аудит только для чтения',
      architecture: 'Ревью архитектуры и дизайна (только чтение)',
      architectureCrossReview: 'Ревью архитектуры и дизайна · независимый + перекрёстный обзор (только чтение)',
      architectureAutoFix: 'Ревью архитектуры и дизайна · независимый + перекрёстный + автоисправление'
    },
    summaryTitle: (p, r, m) => `# Сводка код-ревью · ${p} (Раунд ${r} / ${m})`,
    architectureSummaryTitle: (p, r, m) => `# Сводка архитектурного ревью · ${p} (Раунд ${r} / ${m})`,
    overviewHeading: '## Обзор',
    fieldHeader: 'Поле',
    valueHeader: 'Значение',
    verdictField: 'Вердикт',
    branchWorkspaceField: 'Ветка / Рабочая область',
    modeField: 'Режим',
    roundRunIdField: 'Раунд / ID запуска',
    lineupField: 'Состав ревьюеров',
    sessionCleanupField: 'Очистка сессий',
    noneNeeded: 'Не требуется',
    orchestrationField: 'Оркестрация',
    reusedCoordinator: (agent, surface) => `Повторное использование ${surface} (${agent}) → Orca Orchestration`,
    singleCoordinator: (agent) => `Единый координатор (${agent}) → Orca Orchestration`,
    reviewScopeField: 'Область проверки',
    focusField: 'Фокус',
    stoppedField: 'Остановлено вручную',
    elapsedField: 'Длительность',
    carriedForwardField: 'Перенесено',
    carriedForwardTag: 'Перенесён',
    carriedForwardFrom: (id) => `из \`${id}\``,
    convergenceHaltField: 'Остановка по сходимости',
    unparsedReportField: 'Неразобранный отчёт',
    unparsedReportNotice: (slots) => `Не удалось разобрать отчёт от ${slots}; перезапустите этого ревьюера`,
    coverageField: 'Покрытие',
    coverageComplete: 'Полное',
    coveragePartial: 'Частичное',
    coverageUndeclared: 'Не заявлено',
    coverageIncompleteNote: (details) => `Неполное покрытие репозитория: ${details}`,
    coverageIncompleteTip: 'Совет: для крупных или пропущенных файлов используйте проверку по diff или по отдельным модулям; разделение слишком объёмных ключевых файлов по зонам ответственности также повысит глубину ревью.',
    rejectedFindingsField: 'Отклонённые блокеры',
    userSignOffField: 'Подтверждение пользователя',
    userSignOffSummary: (iso, reason) => (reason ? `Подтверждено пользователем ${iso} (${reason})` : `Подтверждено пользователем ${iso}`),
    historyUserSignOffLabel: 'Подтверждено',
    regressionNoticeField: 'Область проверки',
    regressionVerifiedWithCount: count =>
      `Регрессионная проверка пройдена: проверено блокирующих замечаний прошлого раунда — ${count}; полный объём повторно не проверялся.`,
    regressionVerifiedProgress: (verified, total) =>
      `Проверено ${verified} / ${total} блокирующих замечаний; полный объём повторно не проверялся.`,
    missingVerificationField: 'Нет подтверждения',
    missingVerificationNotice: (slots, issues) =>
      `У ${slots} отсутствует блок reviewdock-verification для ${issues}; перезапустите проверку`,
    noEvidenceTag: 'Нет доказательств',
    reviewerContribField: 'Статистика по ревьюерам',
    historyReviewerContribLabel: 'Замечания',
    reviewerContribEntry: (label, reported, uniqueConfirmed) =>
      `${label} ${reported} (уник. подтв.: ${uniqueConfirmed})`,
    ledgerFindingsHeading: '## Реестр замечаний',
    ledgerTableHeader: '| ID | Важность | Расположение | Проблема | Статус | Обнаружил |',
    ledgerStateLabels: {
      pending: 'Ожидает',
      confirmed: 'Подтверждено',
      rejected: 'Отклонено',
      disputed: 'Спорно',
      toFix: 'Исправить',
      fixed: 'Исправлено',
      deferred: 'Отложено',
      acceptedRisk: 'Риск принят',
      unverified: 'Не проверено',
      passed: 'Проверено',
      failed: 'Не исправлено',
      userRejected: 'Отклонено пользователем',
      reviewerWithdrawn: 'Отозвано с доказат.',
      authorRejected: 'Отклонено автором',
      leadConfirmed: 'Подтверждено Lead',
      leadUpgraded: 'Повышено Lead',
      leadRejected: 'Отклонено Lead',
      leadDowngraded: 'Понижено Lead',
      leadMergedInto: (targetId) => `Объединено → ${targetId}`,
      leadMergedFrom: (ids) => `объединено с ${ids}`,
      leadRejectionCategories: {
        'false-positive': 'Ложное срабатывание',
        'unreasonable-change': 'Отсеяно · Неразумное изменение',
        'over-engineering': 'Отсеяно · Избыточная сложность',
        'out-of-scope': 'Отсеяно · Вне области',
        duplicate: 'Отсеяно · Дубликат'
      }
    },
    leadReviewerField: 'Lead Reviewer',
    leadConfirmationHeading: '## Финальное подтверждение Lead Reviewer',
    leadConfirmationReportLabel: 'Отчёт подтверждения Lead',
    leadConfirmingTag: 'Подтверждение Lead…',
    fixPlanField: 'Согласование плана правок',
    fixPlanDocLabel: 'План правок',
    fixPlanStatusText: (phase, confirmers, attempt, maxAttempts) =>
      phase === 'approved'
        ? `Одобрен ${confirmers} (попытка ${attempt}/${maxAttempts})`
        : phase === 'rejected'
          ? `**Отклонён / остановка** (${confirmers}, попытка ${attempt}/${maxAttempts})`
          : phase === 'unparsed' || phase === 'failed'
            ? `**Не проверен / ошибка** (${confirmers}, попытка ${attempt}/${maxAttempts})`
            : phase === 'revising'
              ? `Доработка плана (${confirmers}, попытка ${attempt}/${maxAttempts})`
              : `Согласование плана (${confirmers}, попытка ${attempt}/${maxAttempts})`,
    leadConfirmedSummary: (lead, c, r, d, a, u = 0, m = 0, pu = 0) =>
      `Подтверждено \`${lead}\` (подтверждено: ${c}${u > 0 ? ` · повышено: ${u}` : ''}${m > 0 ? ` · объединено: ${m}` : ''} · отклонено: ${r}${pu > 0 ? ` (неразумных: ${pu})` : ''} · понижено: ${d}${a > 0 ? ` · добавлено: ${a}` : ''})`,
    leadPrunedSummaryLabel: 'Отклонено / Отсеяно',
    leadMergedSummaryLabel: 'Объединённые дубликаты',
    leadUnparsedNotice: (lead, err) =>
      `Подтверждение Lead \`${lead}\` отсутствует или повреждено (fail-closed — INCOMPLETE)${err ? `: ${err}` : ''}`,
    leadArchRecommendationHeading: '## Финальная архитектурная рекомендация, подтверждённая Lead',
    leadArchConfirmedOptHeading: '### Подтверждённые консенсусные оптимизации',
    leadArchAdjudicatedHeading: '### Разрешённые разногласия',
    leadArchRejectedHeading: '### Отклонённые предложения',
    leadArchTradeOffsHeading: '### Оставшиеся стратегические компромиссы',
    historyLeadConfirmationLabel: 'Подтверждение Lead',
    regressionVerifiedGeneric:
      'Регрессионная проверка пройдена: исправления прошлого раунда проверены; полный объём повторно не проверялся.',
    historyRegressionNoteLabel: 'Регрессионная проверка',
    unverifiedFixField: 'Независимая проверка',
    unverifiedFixNotice: 'Исправление не прошло независимую повторную проверку (режим исправления одним ревьюером).',
    historyUnverifiedFixLabel: 'Предупреждение проверки',
    rejectedFindingsNotice: (reason) =>
      reason
        ? `Блокирующие замечания отклонены как ложные — ожидается подтверждение (${reason})`
        : 'Блокирующие замечания отклонены как ложные — ожидается подтверждение',
    convergenceHaltText: (osc, pr, pb, r, cb, fn) =>
      `${osc ? 'Обнаружены колебания по файлам' : 'Число блокирующих дефектов не снизилось'} (R${pr}: ${pb} → R${r}: ${cb}${fn}); автоисправление остановлено для решения пользователя`,
    reviewerResultsHeading: '## Результаты по ревьюерам',
    reviewerTableHeader: '| Ревьюер | Модель / Усилие | Вердикт | H / M / L / I | Сессия | Полный отчёт |',
    dedupedFindingsHeading: '## Дедуплицированные замечания',
    dedupedTableHeader: '| Важность | Расположение | Проблема | Обнаружил |',
    keyDigestHeading: '## Ключевые замечания',
    noteLabel: 'Примечание',
    noBlockingIssues: '- Блокирующих проблем не отмечено (см. полный отчёт).',
    reportNotAvailable: '- Отчёт недоступен.',
    selfFixHeading: '## Автоисправления и перекрёстная проверка',
    sessionLabel: 'сессия',
    noFixSummaryYet: '- Сводка исправлений ещё не записана.',
    nextCrossReviewLabel: (id) => `- **Следующий раунд перекрёстной проверки**: [\`${id}\`](../${id}/review-summary.md)`,
    artifactsHeading: '## Артефакты',
    runMetadataLabel: 'Метаданные запуска',
    projectHistoryLabel: 'История ревью проекта',
    architectureBriefLabel: 'Бриф архитектурных решений',
    proposalBriefLabel: 'Выжимка предложения',
    archSynthesisHeading: '## Синтез архитектурных решений',
    archConsensusHeading: '### 1. Multi-Reviewer Consensus Risks',
    archDivergentHeading: '### 2. Divergent Trade-offs & Route Disagreements',
    archOpenDecisionsHeading: '### 3. Open Decisions Needed From You',
    archSingleReviewerNote: 'Архитектурный аудит с одним ревьюером — консенсус нескольких ревьюеров не применяется.',
    archNoConsensusItems: '- В этом раунде нет замечаний, отмеченных 2 и более ревьюерами.',
    archDivergentFallback: '- Сравните индивидуальные отчёты ревьюеров для оценки компромиссов и альтернативных подходов.',
    archSingleDivergentFallback: '- Оценка одного ревьюера; см. раздел компромиссов и альтернатив в полном отчёте.',
    archOpenDecisionsClean: '- Блокирующих рисков High/Medium не выявлено; проверьте рекомендации и открытые вопросы перед реализацией.',
    archOpenDecisionsUnparsedBlocking: (n) =>
      n > 0
        ? `- Сводный гейт сообщил о ${n} блокирующем(их) архитектурном(ых) риске(ах) High/Medium, которые не удалось извлечь в структурированный список; изучите отдельные отчёты ревьюеров выше перед продолжением.`
        : '- Сводный гейт сообщил о блокирующих архитектурных рисках без структурированных записей; изучите отдельные отчёты ревьюеров выше перед продолжением.',
    archLensesField: 'Фокусы ревью',
    historyArchLensesLabel: 'Фокусы',
    archLensNames: {
      'failure-consistency': 'Отказы и согласованность',
      'security-trust': 'Безопасность и границы доверия',
      'simplicity-alternatives': 'Простота и альтернативы',
      'evolution-operability': 'Эволюция и эксплуатация',
      'balanced-synthesis': 'Сбалансированный обзор'
    },
    archAlternativesHeading: '### Более простые альтернативы и условия пересмотра',
    archSimplerAltLabel: 'Проще альтернатива',
    archFalsificationLabel: 'Условие пересмотра',
    archCrossReviewField: 'Сходимость перекрёстного ревью',
    historyArchOutcomeLabel: 'Перекрёстное ревью',
    archOutcomeConverged: (r, m) => `Сходимость достигнута после перекрёстного раунда ${r}/${m}`,
    archOutcomeMaxRounds: (r, m) => `Достигнут лимит maxRounds (${r}/${m}) с открытыми компромиссами`,
    archOutcomeDeadlock: (r, m) => `Остановлено на раунде ${r}/${m} (расхождения не сошлись — передано владельцу)`,
    archOutcomeAwaiting: (nr, m) => `Независимый раунд завершён; ожидание перекрёстного раунда ${nr}/${m}`,
    archOutcomeCrossReviewing: (r, m) => `Идёт перекрёстное ревью (раунд ${r}/${m})`,
    archOutcomeSingleRound: 'Однораундовое независимое ревью архитектуры',
    archCrossReviewHighlightsHeading: '### Итоги перекрёстного ревью',
    archAgreementsLabel: 'Принято / Согласовано',
    archDisagreementsLabel: 'Открытые разногласия',
    archAdditionsLabel: 'Новые замечания',
    archNextCrossReviewLabel: (id) => `- **Следующий раунд перекрёстного ревью**: [\`${id}\`](../${id}/review-summary.md)`,
    historyHeader: (p) => `# История ReviewDock · ${p}\n\n> Краткий журнал раундов ревью, ключевых замечаний, исправлений и ссылок на отчёты.\n\n`,
    historyArchitectureTag: 'Архитектура',
    historyRoundLabel: (r, m) => `Раунд ${r}/${m}`,
    historyBranchLabel: 'Ветка',
    historyReviewersLabel: 'Ревьюеры',
    historyClosedLabel: 'Закрыто',
    historySummaryLinkLabel: 'Сводка',
    historyOrchestrationLabel: 'Оркестрация',
    historyScopeLabel: 'Область',
    historyFocusLabel: 'Фокус',
    historyElapsedLabel: 'Длительность',
    historyCarriedForwardLabel: 'Перенесено',
    historySelfFixLabel: 'Автоисправление',
    stopReviewHeading: (r, m) => `[ReviewDock Команда остановки ревью — Раунд ${r} / ${m}]`,
    stopReviewBody: (lang, r, rp) => [
      'Пользователь вручную остановил текущий раунд ревью. **Немедленно остановитесь** — не читайте дополнительные файлы и не запускайте команды.',
      'Завершите проверку здесь и перечислите **все дефекты, найденные на данный момент**:',
      '- Сгруппируйте по серьёзности (High / Medium / Low / Info) с путями, строками, причиной и исправлением;',
      '- Если дефектов нет, укажите проверенную область и 0 замечаний;',
      '- Оставайтесь строго в режиме чтения без изменения файлов.',
      `Напишите отчёт на языке ${lang} и добавьте в 1-й строке JSON-комментарий:`,
      `<!-- reviewdock-summary {"round":${r},"verdict":"PASS|PASS_WITH_NOTES|BLOCKED","high":0,"medium":0,"low":0,"info":0} -->`,
      `Немедленно запишите итоговый отчёт в: ${rp}.`
    ],
    stopSingleLine: (r, m, rp) =>
      `[ReviewDock Остановка ревью — Раунд ${r}/${m}] Немедленно прекратите анализ, перечислите найденные дефекты по High/Medium/Low/Info с файлом и строкой, добавьте <!-- reviewdock-summary {"round":${r},"verdict":"PASS|PASS_WITH_NOTES|BLOCKED","high":0,"medium":0,"low":0,"info":0} --> в первую строку и сохраните в ${rp}`,
    stopFixHeading: (r, m) => `[ReviewDock Команда остановки исправлений — Раунд ${r} / ${m}]`,
    stopFixBody: (lang, rp) => [
      'Пользователь остановил цикл автоисправлений. **Немедленно прекратите редактирование** и не делайте commit/push.',
      `Напишите краткую сводку на ${lang} (изменённые файлы, статус тестов, оставшиеся дефекты) со строкой 1:`,
      '<!-- reviewdock-fix-summary {"status":"blocked","filesChanged":0,"testsPassed":false} -->',
      `Немедленно запишите в: ${rp}.`
    ],
    coordStopNotice: (r, m, sf) =>
      `[ReviewDock Остановка ревью — Раунд ${r}/${m}] Записан ${sf}. Немедленно остановитесь: не изменяйте файлы, не запускайте новые раунды и подведите итог только по собранным данным.`,
    convergenceHaltNotice: (r, m, osc, pr, pb, cb, fn, sf) =>
      `[ReviewDock Остановка сходимости — Раунд ${r}/${m}] ${osc ? 'Обнаружены колебания' : 'Блокеры не снизились'} (R${pr}: ${pb} -> R${r}: ${cb}${fn}). Записан ${sf}. Немедленно остановите автоисправление и передайте решение пользователю.`,
    coordFinalHeading: '## Итоговый отчёт пользователю',
    coordFinalBody: (hasFix, sp) =>
      hasFix
        ? `После завершения всех проверок (и раундов исправления/регрессии) прочитайте строку 1 файла \`review-summary.md\` финального раунда (\`<finalRoundDir>/review-summary.md\`, если открывался следующий раунд, иначе \`${sp}\`) (\`<!-- reviewdock-run-summary {...} -->\`), проверьте \`runId\`, \`round\`, \`final: true\` этого финального раунда и учёт последнего решения, затем дословно процитируйте его \`verdict\` вместе с дедуплицированными дефектами (file:line), исправлениями и вопросами для человека. Если плагин ещё не завершил расчёт, сошлитесь на панель ReviewDock и не объявляйте прохождение самостоятельно. Никогда не выполняйте \`git commit\` или \`git push\`.`
        : `После завершения всех проверок прочитайте строку 1 файла \`${sp}\` (\`<!-- reviewdock-run-summary {...} -->\`), проверьте \`runId\`, \`round\` и \`final: true\`, затем дословно процитируйте его \`verdict\` в кратком итоге только для чтения (результаты и дедуплицированные дефекты с file:line). Если плагин ещё не завершил расчёт, сошлитесь на панель ReviewDock и не объявляйте прохождение самостоятельно. Не изменяйте файлы проекта и не выполняйте \`git commit\` или \`git push\`.`,
    coordArchFinalBody: (bp, sp) =>
      `После завершения всех раундов архитектурного ревью (независимый раунд 1 и перекрёстные раунды 2..maxRounds) подготовьте ЕДИНУЮ практическую **Итоговую рекомендацию по оптимизации архитектуры** в режиме только чтения:\n1. **Динамика раундов и сходимость** — независимый раунд 1 → перекрёстные раунды 2..k → ранняя сходимость, достижение \`maxRounds\` или остановка по тупику;\n2. **Приоритетные согласованные рекомендации** — конкретные улучшения, поддержанные ревьюерами;\n3. **Разрешённые разногласия и пересмотры** — позиции, скорректированные после взаимной критики, и техническое обоснование;\n4. **Нерешённые компромиссы и открытые решения** — оставшиеся существенные разногласия для решения владельца (не имитируйте ложный консенсус);\n5. **Более простые альтернативы и условия пересмотра** — более простые варианты и конкретные условия отмены рекомендации.\nАтомарно запишите итог в каталог финального раунда (временный файл + переименование) по пути \`${bp}\` (**НЕ** редактируйте \`${sp}\` напрямую — ReviewDock формирует его сам и автоматически встраивает \`architecture-brief.md\`), затем представьте его в этом чате со ссылкой на \`${sp}\`. Оставайтесь строго в режиме чтения: не изменяйте файлы проекта, не применяйте патчи, не выполняйте \`git commit\`/\`git push\` и не превышайте \`maxRounds\`.`,
    manualExtensionsField: 'Ручные продления',
    historyManualExtensionsLabel: 'Ручное продление',
    manualExtensionSummary: (count, chain, h, m) =>
      count === 1
        ? `+1 раунд (${chain}; оставалось ${h}H / ${m}M)`
        : `${count}x (по +1: ${chain}; в последний раз оставалось ${h}H / ${m}M)`,
    continueFixIneligibleError: (reason) => {
      switch (reason) {
        case 'architecture-mode': return 'Режим архитектурного ревью строго только для чтения и не поддерживает исправления кода.'
        case 'bot-home-readonly': return 'Режим Bot Home строго только для чтения и не поддерживает исправления кода.'
        case 'fix-disabled': return 'Автоисправление отключено для этого запуска (только чтение).'
        case 'non-git': return 'Для безопасного отката патчей при автоисправлении требуется Git-репозиторий.'
        case 'no-origin-session': return 'Не найдена активная беседа или свободный терминал. Переключитесь на свою сессию или выберите исправление «Ревьюеры».'
        case 'run-active': return 'Сейчас уже выполняется ревью. Дождитесь его завершения перед продолжением.'
        case 'incomplete-run': return 'Этот раунд не завершён или отчёт не разобран. Используйте Повторить вместо +1 раунда.'
        case 'no-blocking-findings': return 'Не осталось актуальных блокирующих проблем High или Medium.'
        case 'not-settled-at-cap': return 'Запуск ещё не достиг лимита раундов и не приостановлен.'
        default: return 'Невозможно запустить дополнительный раунд исправления и перепроверки.'
      }
    },
    manualContinuationsField: 'Ручные продолжения',
    historyManualContinuationsLabel: 'Ручное продолжение',
    manualContinuationSummary: (count, chain, withNotes) =>
      `${count}× (${chain}${withNotes > 0 ? `; ${withNotes} с заметками` : ''})`,
    continueNextRoundIneligibleError: (reason) => {
      switch (reason) {
        case 'bot-home-readonly': return 'Режим Bot Home — строго 1 раунд только для чтения, продолжение недоступно.'
        case 'auto-fix-enabled': return 'Автоисправление включено; используйте «Исправить и проверить +1».'
        case 'run-active': return 'Ревью сейчас активно. Дождитесь завершения перед продолжением.'
        case 'incomplete-run': return 'Этот раунд не завершён или не разобран. Используйте «Повторить».'
        default: return 'Невозможно продолжить к следующему раунду.'
      }
    },
    ownerNotesLabel: 'Заметки владельца',
    missingTerminalCliError: (agent) =>
      `Orca запустил ${agent} в режиме терминального CLI, но исполняемый файл '${agent}' не найден в PATH. Переключите ${agent} на встроенный Chat в Orca, добавьте его CLI в PATH терминала или поставьте первым доступного агента.`
  },

  tr: {
    closeStatus: {
      closed: 'Kapatıldı',
      alreadyClosed: 'Zaten kapalı',
      unsupportedChatSurface: 'Sohbet sekmesi (manuel)',
      failed: 'Kapatma başarısız',
      open: 'Açık'
    },
    modes: {
      crossReview: 'Eşler arası çapraz inceleme',
      singleAuthorFix: 'Tek yazar minimal düzeltme → regresyon doğrulaması',
      multiFix: 'Paralel denetim → bulgu sahiplerinin sıralı öz düzeltmesi → regresyon doğrulaması',
      singleDirectFix: 'Tek inceleyici öz düzeltme ve öz kontrol',
      readOnly: 'Salt okunur denetim',
      architecture: 'Mimari ve tasarım incelemesi (salt okunur)',
      architectureCrossReview: 'Mimari ve tasarım incelemesi · bağımsız + eşler arası çapraz inceleme (salt okunur)',
      architectureAutoFix: 'Mimari ve tasarım incelemesi · bağımsız + çapraz inceleme + oto-düzeltme'
    },
    summaryTitle: (p, r, m) => `# Kod İnceleme Özeti · ${p} (Tur ${r} / ${m})`,
    architectureSummaryTitle: (p, r, m) => `# Mimari İnceleme Özeti · ${p} (Tur ${r} / ${m})`,
    overviewHeading: '## Genel Bakış',
    fieldHeader: 'Alan',
    valueHeader: 'Değer',
    verdictField: 'Karar',
    branchWorkspaceField: 'Dal / Çalışma Alanı',
    modeField: 'Mod',
    roundRunIdField: 'Tur / Çalıştırma ID',
    lineupField: 'İnceleyiciler',
    sessionCleanupField: 'Oturum Temizliği',
    noneNeeded: 'Gerekli değil',
    orchestrationField: 'Orkestrasyon',
    reusedCoordinator: (agent, surface) => `Etkin ${surface} yeniden kullanıldı (${agent}) → Orca Orchestration`,
    singleCoordinator: (agent) => `Tek koordinatör (${agent}) → Orca Orchestration`,
    reviewScopeField: 'İnceleme Kapsamı',
    focusField: 'Odak',
    stoppedField: 'Manuel durduruldu',
    elapsedField: 'Süre',
    carriedForwardField: 'Korunan',
    carriedForwardTag: 'Korundu',
    carriedForwardFrom: (id) => `\`${id}\` çalıştırmasından`,
    convergenceHaltField: 'Yakınsama Kesici',
    unparsedReportField: 'Ayrıştırılamayan Rapor',
    unparsedReportNotice: (slots) => `${slots} raporu ayrıştırılamadı; ilgili inceleyiciyi yeniden çalıştırın`,
    coverageField: 'Kapsam',
    coverageComplete: 'Tam',
    coveragePartial: 'Kısmi',
    coverageUndeclared: 'Beyan edilmedi',
    coverageIncompleteNote: (details) => `Tam depo kapsamı eksik: ${details}`,
    coverageIncompleteTip: 'İpucu: Büyük veya atlanan dosyalar için diff ya da modül kapsamlı incelemeler kullanın; aşırı büyümüş çekirdek dosyaları sorumluluklarına göre bölmek de inceleme derinliğini artırabilir.',
    rejectedFindingsField: 'Reddedilen Engelleyiciler',
    userSignOffField: 'Kullanıcı Onayı',
    userSignOffSummary: (iso, reason) => (reason ? `Kullanıcı tarafından onaylandı (${iso} · ${reason})` : `Kullanıcı tarafından onaylandı (${iso})`),
    historyUserSignOffLabel: 'Onaylandı',
    regressionNoticeField: 'Doğrulama Kapsamı',
    regressionVerifiedWithCount: count =>
      `Regresyon kontrolü geçti: önceki turdaki ${count} engelleyici bulgu doğrulandı; tüm kapsam yeniden incelenmedi.`,
    regressionVerifiedProgress: (verified, total) =>
      `${verified} / ${total} engelleyici bulgu doğrulandı; tüm kapsam yeniden incelenmedi.`,
    missingVerificationField: 'Eksik Doğrulama',
    missingVerificationNotice: (slots, issues) =>
      `${slots} inceleyici(leri) ${issues} için reviewdock-verification bloğu eksik; doğrulamayı yeniden çalıştırın`,
    noEvidenceTag: 'Kanıt yok',
    reviewerContribField: 'İnceleyici Bulguları',
    historyReviewerContribLabel: 'Bulgular',
    reviewerContribEntry: (label, reported, uniqueConfirmed) =>
      `${label} ${reported} (${uniqueConfirmed} benzersiz doğrulanan)`,
    ledgerFindingsHeading: '## Bulgu Defteri',
    ledgerTableHeader: '| ID | Önem | Konum | Sorun | Durum | Bildiren |',
    ledgerStateLabels: {
      pending: 'Bekliyor',
      confirmed: 'Doğrulandı',
      rejected: 'Reddedildi',
      disputed: 'Tartışmalı',
      toFix: 'Düzeltilecek',
      fixed: 'Düzeltildi',
      deferred: 'Ertelendi',
      acceptedRisk: 'Risk kabul',
      unverified: 'Doğrulanmadı',
      passed: 'Doğrulandı',
      failed: 'Doğrulama başarısız',
      userRejected: 'Kullanıcı reddetti',
      reviewerWithdrawn: 'Kanıtlı geri çekildi',
      authorRejected: 'Yazar reddetti',
      leadConfirmed: 'Lead onayladı',
      leadUpgraded: 'Lead yükseltti',
      leadRejected: 'Lead reddetti',
      leadDowngraded: 'Lead düşürdü',
      leadMergedInto: (targetId) => `Birleştirildi → ${targetId}`,
      leadMergedFrom: (ids) => `${ids} birleştirildi`,
      leadRejectionCategories: {
        'false-positive': 'Yanlış pozitif',
        'unreasonable-change': 'Elendi · Makul olmayan değişiklik',
        'over-engineering': 'Elendi · Aşırı mühendislik',
        'out-of-scope': 'Elendi · Kapsam dışı',
        duplicate: 'Elendi · Yinelenen'
      }
    },
    leadReviewerField: 'Lead Reviewer',
    leadConfirmationHeading: '## Lead Reviewer Nihai Onayı',
    leadConfirmationReportLabel: 'Lead onay raporu',
    leadConfirmingTag: 'Lead onaylıyor…',
    fixPlanField: 'Düzeltme planı onayı',
    fixPlanDocLabel: 'Düzeltme planı',
    fixPlanStatusText: (phase, confirmers, attempt, maxAttempts) =>
      phase === 'approved'
        ? `${confirmers} onayladı (deneme ${attempt}/${maxAttempts})`
        : phase === 'rejected'
          ? `**Reddedildi / durduruldu** (${confirmers}, deneme ${attempt}/${maxAttempts})`
          : phase === 'unparsed' || phase === 'failed'
            ? `**Doğrulanamadı / hata** (${confirmers}, deneme ${attempt}/${maxAttempts})`
            : phase === 'revising'
              ? `Plan revize ediliyor (${confirmers}, deneme ${attempt}/${maxAttempts})`
              : `Plan onaylanıyor (${confirmers}, deneme ${attempt}/${maxAttempts})`,
    leadConfirmedSummary: (lead, c, r, d, a, u = 0, m = 0, pu = 0) =>
      `\`${lead}\` tarafından onaylandı (${c} onay${u > 0 ? ` · ${u} yükseltme` : ''}${m > 0 ? ` · ${m} birleştirme` : ''} · ${r} ret${pu > 0 ? ` (${pu} makul değil)` : ''} · ${d} düşürme${a > 0 ? ` · +${a} ek` : ''})`,
    leadPrunedSummaryLabel: 'Reddedilen / Elenen',
    leadMergedSummaryLabel: 'Birleştirilen yinelenenler',
    leadUnparsedNotice: (lead, err) =>
      `\`${lead}\` Lead onayı eksik veya ayrıştırılamadı (fail-closed — INCOMPLETE)${err ? `: ${err}` : ''}`,
    leadArchRecommendationHeading: '## Lead Onaylı Nihai Mimari İyileştirme Önerisi',
    leadArchConfirmedOptHeading: '### Onaylanan Uzlaşı İyileştirmeleri',
    leadArchAdjudicatedHeading: '### Karara Bağlanan Görüş Ayrılıkları',
    leadArchRejectedHeading: '### Reddedilen / Elenen Öneriler',
    leadArchTradeOffsHeading: '### Sahip Kararı Gerektiren Denge Noktaları',
    historyLeadConfirmationLabel: 'Lead onayı',
    regressionVerifiedGeneric:
      'Regresyon kontrolü geçti: önceki turdaki düzeltmeler doğrulandı; tüm kapsam yeniden incelenmedi.',
    historyRegressionNoteLabel: 'Regresyon kontrolü',
    unverifiedFixField: 'Bağımsız Yeniden İnceleme',
    unverifiedFixNotice: 'Düzeltme bağımsız olarak yeniden doğrulanmadı (tek inceleyici düzeltme modu).',
    historyUnverifiedFixLabel: 'Doğrulama uyarısı',
    rejectedFindingsNotice: (reason) =>
      reason
        ? `Engelleyici bulgular yanlış pozitif olarak reddedildi; kullanıcı onayı bekleniyor (${reason})`
        : 'Engelleyici bulgular yanlış pozitif olarak reddedildi; kullanıcı onayı bekleniyor',
    convergenceHaltText: (osc, pr, pb, r, cb, fn) =>
      `${osc ? 'Dosya salınımı algılandı' : 'Engelleyici sayısı azalmadı'} (R${pr}: ${pb} → R${r}: ${cb}${fn}); otomatik düzeltme insan kararı için duraklatıldı`,
    reviewerResultsHeading: '## İnceleyici Sonuçları',
    reviewerTableHeader: '| İnceleyici | Model / Efor | Karar | H / M / L / I | Oturum | Tam Rapor |',
    dedupedFindingsHeading: '## Tekilleştirilmiş Bulgular',
    dedupedTableHeader: '| Önem | Konum | Sorun | Bildiren |',
    keyDigestHeading: '## Temel Bulgular Özeti',
    noteLabel: 'Not',
    noBlockingIssues: '- Engelleyici sorun bildirilmedi (tam rapora bakın).',
    reportNotAvailable: '- Rapor henüz hazır değil.',
    selfFixHeading: '## Otomatik Düzeltme ve Çapraz İnceleme',
    sessionLabel: 'oturum',
    noFixSummaryYet: '- Henüz düzeltme özeti kaydedilmedi.',
    nextCrossReviewLabel: (id) => `- **Sonraki Çapraz İnceleme Turu**: [\`${id}\`](../${id}/review-summary.md)`,
    artifactsHeading: '## Arşiv',
    runMetadataLabel: 'Çalıştırma üst verileri',
    projectHistoryLabel: 'Proje inceleme geçmişi',
    architectureBriefLabel: 'Mimari karar özeti',
    proposalBriefLabel: 'Özetlenmiş öneri belgesi',
    archSynthesisHeading: '## Mimari Karar Sentezi',
    archConsensusHeading: '### 1. Multi-Reviewer Consensus Risks',
    archDivergentHeading: '### 2. Divergent Trade-offs & Route Disagreements',
    archOpenDecisionsHeading: '### 3. Open Decisions Needed From You',
    archSingleReviewerNote: 'Tek inceleyicili mimari denetim — çoklu inceleyici uzlaşısı uygulanmaz.',
    archNoConsensusItems: '- Bu turda 2 veya daha fazla inceleyici tarafından ortak işaretlenen bulgu yok.',
    archDivergentFallback: '- Alternatif mimari yaklaşımlar ve ödünleşimler için bireysel raporları karşılaştırın.',
    archSingleDivergentFallback: '- Tek inceleyici bakış açısı; tam rapordaki ödünleşimler ve alternatifler bölümüne bakın.',
    archOpenDecisionsClean: '- Engelleyici High/Medium mimari risk yok; uygulama öncesi önerileri ve açık soruları gözden geçirin.',
    archOpenDecisionsUnparsedBlocking: (n) =>
      n > 0
        ? `- Özet kapısı yapısal bulgu olarak çıkarılamayan ${n} engelleyici High/Medium mimari risk bildirdi; devam etmeden önce yukarıdaki bireysel inceleyici raporlarını inceleyin.`
        : '- Özet kapısı yapısal bulgu olmadan engelleyici mimari risk(ler) bildirdi; devam etmeden önce yukarıdaki bireysel inceleyici raporlarını inceleyin.',
    archLensesField: 'İnceleme Odakları',
    historyArchLensesLabel: 'Odaklar',
    archLensNames: {
      'failure-consistency': 'Hata ve Tutarlılık',
      'security-trust': 'Güvenlik ve Güven Sınırı',
      'simplicity-alternatives': 'Sadelik ve Alternatifler',
      'evolution-operability': 'Evrim ve İşletilebilirlik',
      'balanced-synthesis': 'Dengeli Özet'
    },
    archAlternativesHeading: '### Daha Basit Alternatifler ve Tersine Çevirme Koşulları',
    archSimplerAltLabel: 'Daha basit alternatif',
    archFalsificationLabel: 'Tersine çevirme koşulu',
    archCrossReviewField: 'Çapraz inceleme yakınsaması',
    historyArchOutcomeLabel: 'Çapraz inceleme',
    archOutcomeConverged: (r, m) => `Tur ${r}/${m} çapraz incelemesi sonunda yakınsadı`,
    archOutcomeMaxRounds: (r, m) => `maxRounds (${r}/${m}) sınırına ulaşıldı; açık dengeler var`,
    archOutcomeDeadlock: (r, m) => `Tur ${r}/${m} kilitlenmeyle durduruldu (sahibe yükseltildi)`,
    archOutcomeAwaiting: (nr, m) => `Bağımsız tur tamamlandı; tur ${nr}/${m} çapraz inceleme bekleniyor`,
    archOutcomeCrossReviewing: (r, m) => `Eşler arası çapraz inceleme sürüyor (Tur ${r}/${m})`,
    archOutcomeSingleRound: 'Tek turlu bağımsız mimari inceleme',
    archCrossReviewHighlightsHeading: '### Çapraz İnceleme Öne Çıkanları',
    archAgreementsLabel: 'Benimsenen / Uzlaşılan',
    archDisagreementsLabel: 'Açık Görüş Ayrılıkları',
    archAdditionsLabel: 'Yeni Bulgular',
    archNextCrossReviewLabel: (id) => `- **Sonraki Çapraz İnceleme Turu**: [\`${id}\`](../${id}/review-summary.md)`,
    historyHeader: (p) => `# ReviewDock Geçmişi · ${p}\n\n> İnceleme turları, temel bulgular, düzeltmeler ve rapor bağlantılarının özlü kaydı.\n\n`,
    historyArchitectureTag: 'Mimari',
    historyRoundLabel: (r, m) => `Tur ${r}/${m}`,
    historyBranchLabel: 'Dal',
    historyReviewersLabel: 'İnceleyiciler',
    historyClosedLabel: 'Kapatılan',
    historySummaryLinkLabel: 'Özet',
    historyOrchestrationLabel: 'Orkestrasyon',
    historyScopeLabel: 'Kapsam',
    historyFocusLabel: 'Odak',
    historyElapsedLabel: 'Süre',
    historyCarriedForwardLabel: 'Korunan',
    historySelfFixLabel: 'Düzeltme',
    stopReviewHeading: (r, m) => `[ReviewDock İnceleme Durdurma Talimatı — Tur ${r} / ${m}]`,
    stopReviewBody: (lang, r, rp) => [
      'Kullanıcı bu kod inceleme turunu manuel olarak durdurdu. **Hemen durun** — ek dosya okumayın veya komut çalıştırmayın.',
      'Burada sonlandırın ve **şimdiye kadar bulunan tüm kusurları** hemen listeleyin:',
      '- Önem derecesine göre (High / Medium / Low / Info) dosya yolu, satır, kök neden ve çözüm önerisiyle gruplayın;',
      '- Kusur bulunmadıysa kontrol edilen kapsamı ve 0 bulgu olduğunu belirtin;',
      '- Salt okunur kalın ve hiçbir proje dosyasını değiştirmeyin.',
      `Raporu ${lang} dilinde yazın ve 1. satıra bu JSON özet yorumunu ekleyin:`,
      `<!-- reviewdock-summary {"round":${r},"verdict":"PASS|PASS_WITH_NOTES|BLOCKED","high":0,"medium":0,"low":0,"info":0} -->`,
      `Bu son raporu hemen şuraya yazın: ${rp}.`
    ],
    stopSingleLine: (r, m, rp) =>
      `[ReviewDock İncelemeyi Durdur — Tur ${r}/${m}] Analizi hemen durdurun, şimdiye kadar bulunan kusurları High/Medium/Low/Info (dosya ve satır ile) listeleyin, 1. satıra <!-- reviewdock-summary {"round":${r},"verdict":"PASS|PASS_WITH_NOTES|BLOCKED","high":0,"medium":0,"low":0,"info":0} --> ekleyin ve ${rp} konumuna yazın`,
    stopFixHeading: (r, m) => `[ReviewDock Düzeltme Durdurma Talimatı — Tur ${r} / ${m}]`,
    stopFixBody: (lang, rp) => [
      'Kullanıcı otomatik düzeltme döngüsünü durdurdu. **Düzenlemeyi hemen bırakın**, commit veya push yapmayın.',
      `${lang} dilinde değiştirilen dosyaları, test durumunu ve kalan kusurları 1. satır başlığıyla özetleyin:`,
      '<!-- reviewdock-fix-summary {"status":"blocked","filesChanged":0,"testsPassed":false} -->',
      `Hemen şuraya yazın: ${rp}.`
    ],
    coordStopNotice: (r, m, sf) =>
      `[ReviewDock İncelemeyi Durdur — Tur ${r}/${m}] ${sf} yazıldı. Hemen durun: dosya değiştirmeyin, yeni tur başlatmayın ve yalnızca toplanan sonuçları özetleyin.`,
    convergenceHaltNotice: (r, m, osc, pr, pb, cb, fn, sf) =>
      `[ReviewDock Yakınsama Durdurma — Tur ${r}/${m}] ${osc ? 'Salınım algılandı' : 'Engelleyiciler azalmadı'} (R${pr}: ${pb} -> R${r}: ${cb}${fn}). ${sf} yazıldı. Otomatik düzeltmeyi hemen durdurun ve kullanıcı kararına sunun.`,
    coordFinalHeading: '## Kullanıcıya Son Rapor',
    coordFinalBody: (hasFix, sp) =>
      hasFix
        ? `Tüm incelemeler (ve düzeltme/doğrulama turları) tamamlandığında son turun \`review-summary.md\` dosyasının (sonraki tur açtıysanız \`<finalRoundDir>/review-summary.md\`, aksi halde \`${sp}\`) 1. satırını (\`<!-- reviewdock-run-summary {...} -->\`) okuyun; o son turun \`runId\`, \`round\`, \`final: true\` değerlerini ve son kararınızın uzlaştırıldığını doğrulayıp \`verdict\` değerini aynen alıntılayın (file:line ile tekilleştirilmiş bulgular, düzeltmeler ve insan kararı gerekenler ile). Eklenti henüz kesinleştirmediyse kendi başınıza geçti ilan etmeyip ReviewDock panelini işaret edin. Asla \`git commit\` veya \`git push\` çalıştırmayın.`
        : `Tüm incelemeler tamamlandığında \`${sp}\` dosyasının 1. satırını (\`<!-- reviewdock-run-summary {...} -->\`) okuyun; \`runId\`, \`round\` ve \`final: true\` değerlerini doğrulayıp \`verdict\` sonucunu salt okunur özetle (sonuçlar ve file:line ile tekilleştirilmiş bulgular) aynen alıntılayın. Eklenti henüz kesinleştirmediyse kendi başınıza geçti ilan etmeyip ReviewDock panelini işaret edin. Hiçbir proje dosyasını değiştirmeyin ve asla \`git commit\` veya \`git push\` çalıştırmayın.`,
    coordArchFinalBody: (bp, sp) =>
      `Tüm mimari turları tamamlandığında (bağımsız Tur 1 ve eşler arası çapraz inceleme Tur 2..maxRounds), tek bir eyleme dönüştürülebilir salt okunur **Nihai Mimari Optimizasyon Önerisi** sentezleyin:\n1. **Tur İlerlemesi ve Yakınsama Sonucu** — bağımsız Tur 1 → çapraz inceleme Tur 2..k → erken yakınsama, \`maxRounds\` sınırına ulaşma veya kilitlenme durdurması;\n2. **Öncelikli Uzlaşı Mimari Optimizasyon Önerileri** — inceleyicilerce benimsenen somut iyileştirmeler;\n3. **Çözülen Görüş Ayrılıkları ve Revizyonlar** — eş değerlendirmesi sonrası değişen tutumlar ve teknik gerekçeleri;\n4. **Çözülmemiş Dengeler ve Açık Kararlar** — kalan önemli görüş ayrılıkları (sahte uzlaşı üretmeden sahibe sunun);\n5. **Daha Basit Alternatifler ve Geçersiz Kılma Koşulları** — daha basit tasarımlar ve öneriyi tersine çevirecek somut koşullar.\nBu nihai sentezi son turun rapor dizini içinde atomik olarak (geçici dosya + yeniden adlandırma) \`${bp}\` konumuna yazın (\`${sp}\` dosyasını doğrudan **düzenlemeyin** — ReviewDock bunu otomatik üretir ve \`architecture-brief.md\` içeriğini gömer), ardından burada paylaşın ve \`${sp}\` yolunu gösterin. Kesinlikle salt okunur kalın: proje dosyalarını değiştirmeyin, yama uygulamayın, \`git commit\`/\`git push\` çalıştırmayın ve \`maxRounds\` sınırını aşmayın.`,
    manualExtensionsField: 'Manuel Uzatmalar',
    historyManualExtensionsLabel: 'Manuel uzatma',
    manualExtensionSummary: (count, chain, h, m) =>
      count === 1
        ? `+1 tur (${chain}; kalan ${h}Y / ${m}O)`
        : `${count}x (her biri +1: ${chain}; son kalan ${h}Y / ${m}O)`,
    continueFixIneligibleError: (reason) => {
      switch (reason) {
        case 'architecture-mode': return 'Mimari inceleme modu salt okunurdur ve kod düzeltmesiyle devam edemez.'
        case 'bot-home-readonly': return 'Bot Home inceleme modu salt okunurdur ve kod düzeltmesiyle devam edemez.'
        case 'fix-disabled': return 'Bu incelemede otomatik düzeltme kapalı (salt okunur).'
        case 'non-git': return 'Güvenli yama geri alımı için otomatik düzeltme bir Git deposu gerektirir.'
        case 'no-origin-session': return 'Yeniden kullanılabilir etkin sohbet veya boşta terminal bulunamadı. Önce oturumunuza odaklanın veya düzelticiyi İnceleyiciler olarak değiştirin.'
        case 'run-active': return 'Şu anda aktif bir inceleme çalışıyor. Devam etmeden önce bitmesini bekleyin.'
        case 'incomplete-run': return 'Bu tur tamamlanmadı veya ayrıştırılamadı. +1 tur yerine Yeniden Dene kullanın.'
        case 'no-blocking-findings': return 'Düzeltme gerektiren Yüksek veya Orta seviye engelleyici bulgu kalmadı.'
        case 'not-settled-at-cap': return 'Bu çalışma henüz tur sınırına ulaşmadı veya durdurulmadı.'
        default: return 'Bu çalışma için düzeltme ve yeniden inceleme (+1 tur) başlatılamıyor.'
      }
    },
    manualContinuationsField: 'Manuel Devamlar',
    historyManualContinuationsLabel: 'Manuel devam',
    manualContinuationSummary: (count, chain, withNotes) =>
      `${count}x (${chain}${withNotes > 0 ? `; ${withNotes} notlu` : ''})`,
    continueNextRoundIneligibleError: (reason) => {
      switch (reason) {
        case 'bot-home-readonly': return 'Bot Home inceleme modu yalnızca 1 tur salt okunurdur ve devam ettirilemez.'
        case 'auto-fix-enabled': return 'Otomatik düzeltme etkin; bunun yerine Düzelt ve tekrar incele (+1) kullanın.'
        case 'run-active': return 'Aktif bir inceleme çalışması var. Devam etmeden önce bitmesini bekleyin.'
        case 'incomplete-run': return 'Bu tur tamamlanmadı veya ayrıştırılamadı. Yeniden dene kullanın.'
        default: return 'Sonraki tura devam edilemiyor.'
      }
    },
    ownerNotesLabel: 'Sahip Notları',
    missingTerminalCliError: (agent) =>
      `Orca, ${agent} ajanını terminal CLI modunda başlattı ancak '${agent}' yürütülebilir dosyası PATH içinde bulunamadı. Orca'da ${agent} için yerel Chat moduna geçin, CLI'yı terminal PATH'ine ekleyin veya kullanılabilir bir ajanı ilk sıraya alın.`
  },

  de: {
    closeStatus: {
      closed: 'Geschlossen',
      alreadyClosed: 'Bereits geschlossen',
      unsupportedChatSurface: 'Chat-Tab (manuell)',
      failed: 'Schließen fehlgeschlagen',
      open: 'Offen'
    },
    modes: {
      crossReview: 'Gegenseitiges Cross-Review',
      singleAuthorFix: 'Minimaler Fix durch Einzelautor → Regressionsprüfung',
      multiFix: 'Paralleles Audit → sequenzieller Selbst-Fix durch Melder → Regressionsprüfung',
      singleDirectFix: 'Einzelprüfer-Selbst-Fix & Selbstprüfung',
      readOnly: 'Nur-Lese-Audit',
      architecture: 'Architektur- & Design-Review (schreibgeschützt)',
      architectureCrossReview: 'Architektur- & Design-Review · unabhängig + Peer-Cross-Review (schreibgeschützt)',
      architectureAutoFix: 'Architektur- & Design-Review · unabhängig + Peer-Cross-Review + Auto-Fix'
    },
    summaryTitle: (p, r, m) => `# Code-Review-Zusammenfassung · ${p} (Runde ${r} / ${m})`,
    architectureSummaryTitle: (p, r, m) => `# Architektur-Review-Zusammenfassung · ${p} (Runde ${r} / ${m})`,
    overviewHeading: '## Übersicht',
    fieldHeader: 'Feld',
    valueHeader: 'Wert',
    verdictField: 'Urteil',
    branchWorkspaceField: 'Branch / Arbeitsbereich',
    modeField: 'Modus',
    roundRunIdField: 'Runde / Lauf-ID',
    lineupField: 'Prüfer',
    sessionCleanupField: 'Sitzungsbereinigung',
    noneNeeded: 'Nicht erforderlich',
    orchestrationField: 'Orchestrierung',
    reusedCoordinator: (agent, surface) => `Aktive ${surface} wiederverwendet (${agent}) → Orca Orchestration`,
    singleCoordinator: (agent) => `Einzelkoordinator (${agent}) → Orca Orchestration`,
    reviewScopeField: 'Prüfumfang',
    focusField: 'Fokus',
    stoppedField: 'Manuell gestoppt',
    elapsedField: 'Dauer',
    carriedForwardField: 'Übernommen',
    carriedForwardTag: 'Übernommen',
    carriedForwardFrom: (id) => `aus \`${id}\``,
    convergenceHaltField: 'Konvergenz-Stopp',
    unparsedReportField: 'Nicht parsbare Berichte',
    unparsedReportNotice: (slots) => `Bericht von ${slots} konnte nicht geparst werden; bitte diesen Prüfer erneut ausführen`,
    coverageField: 'Abdeckung',
    coverageComplete: 'Vollständig',
    coveragePartial: 'Teilweise',
    coverageUndeclared: 'Nicht angegeben',
    coverageIncompleteNote: (details) => `Unvollständige Gesamt-Repo-Abdeckung: ${details}`,
    coverageIncompleteTip: 'Tipp: Nutze bei großen oder übersprungenen Dateien Diff- oder modulbezogene Reviews; das Aufteilen sehr großer Kerndateien nach Verantwortlichkeit verbessert ebenfalls die Prüftiefe.',
    rejectedFindingsField: 'Verworfene Blocker',
    userSignOffField: 'Benutzerfreigabe',
    userSignOffSummary: (iso, reason) => (reason ? `Vom Benutzer freigegeben am ${iso} (${reason})` : `Vom Benutzer freigegeben am ${iso}`),
    historyUserSignOffLabel: 'Freigegeben',
    regressionNoticeField: 'Prüfumfang',
    regressionVerifiedWithCount: count =>
      `Regressionsprüfung bestanden: ${count} blockierende Befund${count === 1 ? '' : 'e'} aus der Vorrunde verifiziert; der Gesamtumfang wurde nicht erneut geprüft.`,
    regressionVerifiedProgress: (verified, total) =>
      `${verified} / ${total} blockierende Befund${total === 1 ? '' : 'e'} verifiziert; der Gesamtumfang wurde nicht erneut geprüft.`,
    missingVerificationField: 'Fehlende Verifizierung',
    missingVerificationNotice: (slots, issues) =>
      `Fehlender reviewdock-verification-Block von ${slots} für ${issues}; Prüfung erneut ausführen`,
    noEvidenceTag: 'Kein Nachweis',
    reviewerContribField: 'Befunde je Prüfer',
    historyReviewerContribLabel: 'Befunde',
    reviewerContribEntry: (label, reported, uniqueConfirmed) =>
      `${label} ${reported} (${uniqueConfirmed} eindeutig bestätigt)`,
    ledgerFindingsHeading: '## Befund-Register',
    ledgerTableHeader: '| ID | Schweregrad | Ort | Problem | Status | Gemeldet von |',
    ledgerStateLabels: {
      pending: 'Offen',
      confirmed: 'Bestätigt',
      rejected: 'Abgelehnt',
      disputed: 'Strittig',
      toFix: 'Beheben',
      fixed: 'Behoben',
      deferred: 'Zurückgestellt',
      acceptedRisk: 'Risiko akzeptiert',
      unverified: 'Ungeprüft',
      passed: 'Verifiziert',
      failed: 'Prüfung fehlgeschl.',
      userRejected: 'Vom Nutzer abgelehnt',
      reviewerWithdrawn: 'Mit Nachweis zurückgez.',
      authorRejected: 'Vom Autor abgelehnt',
      leadConfirmed: 'Vom Lead bestätigt',
      leadUpgraded: 'Vom Lead hochgestuft',
      leadRejected: 'Vom Lead abgelehnt',
      leadDowngraded: 'Vom Lead herabgestuft',
      leadMergedInto: (targetId) => `Zusammengeführt → ${targetId}`,
      leadMergedFrom: (ids) => `aus ${ids} zusammengeführt`,
      leadRejectionCategories: {
        'false-positive': 'Fehlalarm',
        'unreasonable-change': 'Verworfen · Unangemessene Änderung',
        'over-engineering': 'Verworfen · Over-Engineering',
        'out-of-scope': 'Verworfen · Außerhalb des Umfangs',
        duplicate: 'Verworfen · Duplikat'
      }
    },
    leadReviewerField: 'Lead Reviewer',
    leadConfirmationHeading: '## Abschließende Lead-Reviewer-Bestätigung',
    leadConfirmationReportLabel: 'Lead-Bestätigungsbericht',
    leadConfirmingTag: 'Lead bestätigt…',
    fixPlanField: 'Korrekturplan-Bestätigung',
    fixPlanDocLabel: 'Korrekturplan',
    fixPlanStatusText: (phase, confirmers, attempt, maxAttempts) =>
      phase === 'approved'
        ? `Genehmigt von ${confirmers} (Versuch ${attempt}/${maxAttempts})`
        : phase === 'rejected'
          ? `**Abgelehnt / angehalten** (${confirmers}, Versuch ${attempt}/${maxAttempts})`
          : phase === 'unparsed' || phase === 'failed'
            ? `**Ungeprüft / Fehler** (${confirmers}, Versuch ${attempt}/${maxAttempts})`
            : phase === 'revising'
              ? `Plan wird überarbeitet (${confirmers}, Versuch ${attempt}/${maxAttempts})`
              : `Korrekturplan wird bestätigt (${confirmers}, Versuch ${attempt}/${maxAttempts})`,
    leadConfirmedSummary: (lead, c, r, d, a, u = 0, m = 0, pu = 0) =>
      `Bestätigt von \`${lead}\` (${c} bestätigt${u > 0 ? ` · ${u} hochgestuft` : ''}${m > 0 ? ` · ${m} zusammengeführt` : ''} · ${r} abgelehnt${pu > 0 ? ` (${pu} unangemessen)` : ''} · ${d} herabgestuft${a > 0 ? ` · +${a} ergänzt` : ''})`,
    leadPrunedSummaryLabel: 'Abgelehnt / Verworfen',
    leadMergedSummaryLabel: 'Zusammengeführte Duplikate',
    leadUnparsedNotice: (lead, err) =>
      `Lead-Bestätigung von \`${lead}\` fehlt oder ungültig (Fail-Closed — INCOMPLETE)${err ? `: ${err}` : ''}`,
    leadArchRecommendationHeading: '## Vom Lead bestätigte finale Architektur-Optimierungsempfehlung',
    leadArchConfirmedOptHeading: '### Bestätigte Konsens-Optimierungen',
    leadArchAdjudicatedHeading: '### Entschiedene Meinungsverschiedenheiten',
    leadArchRejectedHeading: '### Abgelehnte / verworfene Vorschläge',
    leadArchTradeOffsHeading: '### Verbleibende strategische Abwägungen',
    historyLeadConfirmationLabel: 'Lead-Bestätigung',
    regressionVerifiedGeneric:
      'Regressionsprüfung bestanden: Korrekturen aus der Vorrunde verifiziert; der Gesamtumfang wurde nicht erneut geprüft.',
    historyRegressionNoteLabel: 'Regressionsprüfung',
    unverifiedFixField: 'Unabhängige Gegenprüfung',
    unverifiedFixNotice: 'Die Korrektur wurde nicht unabhängig erneut geprüft (Einzelprüfer-Korrekturmodus).',
    historyUnverifiedFixLabel: 'Prüfhinweis',
    rejectedFindingsNotice: (reason) =>
      reason
        ? `Blockierende Befunde als Fehlalarm verworfen — wartet auf Bestätigung (${reason})`
        : 'Blockierende Befunde als Fehlalarm verworfen — wartet auf Bestätigung',
    convergenceHaltText: (osc, pr, pb, r, cb, fn) =>
      `${osc ? 'Oszillation erkannt' : 'Blocker-Anzahl nicht gesunken'} (R${pr}: ${pb} → R${r}: ${cb}${fn}); Auto-Fix für menschliche Entscheidung pausiert`,
    reviewerResultsHeading: '## Ergebnisse pro Prüfer',
    reviewerTableHeader: '| Prüfer | Modell / Aufwand | Urteil | H / M / L / I | Sitzung | Vollständiger Bericht |',
    dedupedFindingsHeading: '## Deduplizierte Befunde',
    dedupedTableHeader: '| Schweregrad | Ort | Problem | Gemeldet von |',
    keyDigestHeading: '## Wichtige Befunde im Überblick',
    noteLabel: 'Hinweis',
    noBlockingIssues: '- Keine blockierenden Probleme festgestellt (siehe vollständigen Bericht).',
    reportNotAvailable: '- Bericht nicht verfügbar.',
    selfFixHeading: '## Auto-Fix & Cross-Review-Übergabe',
    sessionLabel: 'Sitzung',
    noFixSummaryYet: '- Noch keine Fix-Zusammenfassung vorhanden.',
    nextCrossReviewLabel: (id) => `- **Nächste Cross-Review-Runde**: [\`${id}\`](../${id}/review-summary.md)`,
    artifactsHeading: '## Artefakte',
    runMetadataLabel: 'Lauf-Metadaten',
    projectHistoryLabel: 'Projekt-Review-Verlauf',
    architectureBriefLabel: 'Architektur-Entscheidungsbrief',
    proposalBriefLabel: 'Destillierter Konzept-Brief',
    archSynthesisHeading: '## Architektur-Entscheidungssynthese',
    archConsensusHeading: '### 1. Multi-Reviewer Consensus Risks',
    archDivergentHeading: '### 2. Divergent Trade-offs & Route Disagreements',
    archOpenDecisionsHeading: '### 3. Open Decisions Needed From You',
    archSingleReviewerNote: 'Architektur-Audit mit einem einzelnen Prüfer — kein Mehr-Prüfer-Konsens anwendbar.',
    archNoConsensusItems: '- In dieser Runde wurden keine Risiken von 2+ Prüfern gemeinsam gemeldet.',
    archDivergentFallback: '- Vergleiche die Einzelberichte für alternative Architektur-Trade-offs und Lösungswege.',
    archSingleDivergentFallback: '- Einzelprüfer-Perspektive; siehe Abschnitt zu Trade-offs & Alternativen im vollständigen Bericht.',
    archOpenDecisionsClean: '- Keine blockierenden High/Medium-Architekturrisiken; prüfe verbleibende Hinweise und offene Fragen vor der Umsetzung.',
    archOpenDecisionsUnparsedBlocking: (n) =>
      n > 0
        ? `- Das Zusammenfassungs-Gate meldete ${n} blockierende High/Medium-Architekturrisiken, die nicht als strukturierte Befunde extrahiert werden konnten; prüfe vor der Umsetzung die einzelnen Prüferberichte oben.`
        : '- Das Zusammenfassungs-Gate meldete blockierende Architekturrisiken ohne strukturierte Befunde; prüfe vor der Umsetzung die einzelnen Prüferberichte oben.',
    archLensesField: 'Review-Fokus',
    historyArchLensesLabel: 'Fokus',
    archLensNames: {
      'failure-consistency': 'Fehler & Konsistenz',
      'security-trust': 'Sicherheit & Vertrauen',
      'simplicity-alternatives': 'Einfachheit & Alternativen',
      'evolution-operability': 'Wandel & Betrieb',
      'balanced-synthesis': 'Gesamtblick'
    },
    archAlternativesHeading: '### Einfachere Alternativen & Widerlegungsbedingungen',
    archSimplerAltLabel: 'Einfachere Alternative',
    archFalsificationLabel: 'Widerlegungsbedingung',
    archCrossReviewField: 'Cross-Review-Konvergenz',
    historyArchOutcomeLabel: 'Cross-Review',
    archOutcomeConverged: (r, m) => `Nach Peer-Cross-Review in Runde ${r}/${m} konvergiert`,
    archOutcomeMaxRounds: (r, m) => `maxRounds (${r}/${m}) mit offenen Trade-offs erreicht`,
    archOutcomeDeadlock: (r, m) => `In Runde ${r}/${m} wegen Stillstand gestoppt (an Owner eskaliert)`,
    archOutcomeAwaiting: (nr, m) => `Unabhängige Runde fertig; warte auf Peer-Cross-Review Runde ${nr}/${m}`,
    archOutcomeCrossReviewing: (r, m) => `Peer-Cross-Review läuft (Runde ${r}/${m})`,
    archOutcomeSingleRound: 'Einrundiges unabhängiges Architektur-Review',
    archCrossReviewHighlightsHeading: '### Peer-Cross-Review-Highlights',
    archAgreementsLabel: 'Übernommen / Konsens',
    archDisagreementsLabel: 'Offene Meinungsverschiedenheiten',
    archAdditionsLabel: 'Neu aufgedeckt',
    archNextCrossReviewLabel: (id) => `- **Nächste Peer-Cross-Review-Runde**: [\`${id}\`](../${id}/review-summary.md)`,
    historyHeader: (p) => `# ReviewDock-Verlauf · ${p}\n\n> Kompaktes Protokoll aller Review-Runden, Kernbefunde, Fixes und Berichtslinks.\n\n`,
    historyArchitectureTag: 'Architektur',
    historyRoundLabel: (r, m) => `Runde ${r}/${m}`,
    historyBranchLabel: 'Branch',
    historyReviewersLabel: 'Prüfer',
    historyClosedLabel: 'Geschlossen',
    historySummaryLinkLabel: 'Zusammenfassung',
    historyOrchestrationLabel: 'Orchestrierung',
    historyScopeLabel: 'Umfang',
    historyFocusLabel: 'Fokus',
    historyElapsedLabel: 'Dauer',
    historyCarriedForwardLabel: 'Übernommen',
    historySelfFixLabel: 'Auto-Fix',
    stopReviewHeading: (r, m) => `[ReviewDock Review-Stopp-Anweisung — Runde ${r} / ${m}]`,
    stopReviewBody: (lang, r, rp) => [
      'Der Benutzer hat diese Code-Review-Runde manuell gestoppt. **Sofort anhalten** — keine weiteren Dateien prüfen oder Befehle ausführen.',
      'Beende die Prüfung hier und liste sofort **alle bisher gefundenen Mängel** auf:',
      '- Nach Schweregrad (High / Medium / Low / Info) mit Dateipfad, Zeile, Ursache und Lösungsvorschlag gruppieren;',
      '- Falls keine Mängel gefunden wurden, den geprüften Umfang und 0 Befunde klar angeben;',
      '- Strikt schreibgeschützt bleiben und keine Projektdateien ändern.',
      `Verfasse den Bericht auf ${lang} mit diesem einzeiligen JSON-Kommentar in Zeile 1:`,
      `<!-- reviewdock-summary {"round":${r},"verdict":"PASS|PASS_WITH_NOTES|BLOCKED","high":0,"medium":0,"low":0,"info":0} -->`,
      `Veröffentliche den Abschlussbericht sofort unter: ${rp}.`
    ],
    stopSingleLine: (r, m, rp) =>
      `[ReviewDock Review stoppen — Runde ${r}/${m}] Analyse sofort beenden, alle bisher gefundenen Mängel nach High/Medium/Low/Info (mit Datei und Zeile) auflisten, <!-- reviewdock-summary {"round":${r},"verdict":"PASS|PASS_WITH_NOTES|BLOCKED","high":0,"medium":0,"low":0,"info":0} --> in Zeile 1 einfügen und nach ${rp} schreiben`,
    stopFixHeading: (r, m) => `[ReviewDock Fix-Stopp-Anweisung — Runde ${r} / ${m}]`,
    stopFixBody: (lang, rp) => [
      'Der Benutzer hat die automatische Fix-Schleife manuell gestoppt. **Bearbeitung sofort einstellen** — kein commit oder push.',
      `Erstelle eine kurze Zusammenfassung auf ${lang} (geänderte Dateien, Tests, offene Mängel) mit Zeile 1:`,
      '<!-- reviewdock-fix-summary {"status":"blocked","filesChanged":0,"testsPassed":false} -->',
      `Sofort veröffentlichen unter: ${rp}.`
    ],
    coordStopNotice: (r, m, sf) =>
      `[ReviewDock Review stoppen — Runde ${r}/${m}] ${sf} geschrieben. Sofort anhalten: keine Dateien ändern, keine Folgerunden starten und nur bisherige Ergebnisse zusammenfassen.`,
    convergenceHaltNotice: (r, m, osc, pr, pb, cb, fn, sf) =>
      `[ReviewDock Konvergenz-Stopp — Runde ${r}/${m}] ${osc ? 'Oszillation erkannt' : 'Blocker nicht reduziert'} (R${pr}: ${pb} -> R${r}: ${cb}${fn}). ${sf} geschrieben. Auto-Fix sofort stoppen und dem Benutzer zur Entscheidung vorlegen.`,
    coordFinalHeading: '## Abschlussbericht an den Benutzer',
    coordFinalBody: (hasFix, sp) =>
      hasFix
        ? `Sobald alle Reviews (und Fix-/Verifikationsrunden) abgeschlossen sind, lies Zeile 1 der \`review-summary.md\` der letzten Runde (\`<finalRoundDir>/review-summary.md\`, falls eine Folgerunde geöffnet wurde, sonst \`${sp}\`) (\`<!-- reviewdock-run-summary {...} -->\`), prüfe \`runId\`, \`round\`, \`final: true\` dieser letzten Runde sowie den Abgleich deiner letzten Entscheidung und zitiere das \`verdict\` wörtlich zusammen mit deduplizierten Befunden (file:line), Fixes und offenen menschlichen Entscheidungen. Falls das Plugin noch nicht abgeschlossen hat, verweise auf das ReviewDock-Panel statt selbst ein Bestehen zu verkünden. Führe niemals \`git commit\` oder \`git push\` aus.`
        : `Sobald alle Reviews abgeschlossen sind, lies Zeile 1 von \`${sp}\` (\`<!-- reviewdock-run-summary {...} -->\`), prüfe \`runId\`, \`round\` und \`final: true\` und zitiere das \`verdict\` wörtlich in einer schreibgeschützten Zusammenfassung (Ergebnisse und deduplizierte Befunde mit file:line). Falls das Plugin noch nicht abgeschlossen hat, verweise auf das ReviewDock-Panel statt selbst ein Bestehen zu verkünden. Ändere keine Projektdateien und führe niemals \`git commit\` oder \`git push\` aus.`,
    coordArchFinalBody: (bp, sp) =>
      `Sobald alle Architektur-Runden abgeschlossen sind (unabhängige Runde 1 plus Peer-Cross-Review-Runden 2..maxRounds), erstelle EINE umsetzbare, schreibgeschützte **Finale Architektur-Optimierungsempfehlung**:\n1. **Rundenverlauf & Konvergenzergebnis** — unabhängige Runde 1 → Peer-Cross-Review Runde 2..k → frühe Konvergenz, \`maxRounds\` erreicht oder Stillstand-Abbruch;\n2. **Priorisierte Konsens-Optimierungsempfehlungen** — konkret übernommene Verbesserungen über die Prüfer hinweg;\n3. **Gelöste Meinungsverschiedenheiten & Revisionen** — nach Peer-Feedback angepasste Positionen samt technischer Begründung;\n4. **Offene Trade-offs & Entscheidungen** — verbleibende wesentliche Meinungsverschiedenheiten für den Owner (niemals falschen Konsens erzeugen);\n5. **Einfachere Alternativen & Widerlegungsbedingungen** — einfachere Entwürfe und konkrete Bedingungen, die die Empfehlung widerlegen würden.\nSchreibe diese Synthese atomar im Verzeichnis der Abschlussrunde (temporäre Datei + Umbenennen) nach \`${bp}\` (bearbeite \`${sp}\` **NICHT** direkt — ReviewDock erzeugt diese Datei automatisch und bettet \`architecture-brief.md\` ein), gib sie anschließend hier im Chat aus und verweise auf \`${sp}\`. Bleibe strikt schreibgeschützt: ändere keine Projektdateien, wende keine Patches an, führe kein \`git commit\`/\`git push\` aus und überschreite niemals \`maxRounds\`.`,
    manualExtensionsField: 'Manuelle Verlängerungen',
    historyManualExtensionsLabel: 'Manuelle Verlängerung',
    manualExtensionSummary: (count, chain, h, m) =>
      count === 1
        ? `+1 Runde (${chain}; offen ${h}H / ${m}M)`
        : `${count}x (je +1: ${chain}; zuletzt offen ${h}H / ${m}M)`,
    continueFixIneligibleError: (reason) => {
      switch (reason) {
        case 'architecture-mode': return 'Der Architektur-Modus ist strikt schreibgeschützt und kann keine Code-Fixes ausführen.'
        case 'bot-home-readonly': return 'Der Bot-Home-Modus ist strikt schreibgeschützt und kann keine Code-Fixes ausführen.'
        case 'fix-disabled': return 'Auto-Fix ist für diesen Review-Lauf deaktiviert (nur Lesen).'
        case 'non-git': return 'Auto-Fix erfordert ein Git-Repository zum sicheren Zurücksetzen von Patches.'
        case 'no-origin-session': return 'Keine wiederverwendbare aktive Sitzung oder freies Terminal gefunden. Fokussiere deinen Chat oder wechsle den Fixer auf „Prüfer“.'
        case 'run-active': return 'Ein Review-Lauf ist bereits aktiv. Bitte warte, bis er abgeschlossen ist.'
        case 'incomplete-run': return 'Diese Runde ist unvollständig oder nicht parsbar. Nutze Wiederholen statt +1 Runde.'
        case 'no-blocking-findings': return 'Es verbleiben keine umsetzbaren High- oder Medium-Blocker.'
        case 'not-settled-at-cap': return 'Dieser Lauf hat maxRounds noch nicht erreicht und wurde nicht angehalten.'
        default: return 'Beheben & erneut prüfen (+1 Runde) ist für diesen Lauf nicht verfügbar.'
      }
    },
    manualContinuationsField: 'Manuelle Fortsetzungen',
    historyManualContinuationsLabel: 'Manuelle Fortsetzung',
    manualContinuationSummary: (count, chain, withNotes) =>
      `${count}x (${chain}${withNotes > 0 ? `; ${withNotes} mit Notizen` : ''})`,
    continueNextRoundIneligibleError: (reason) => {
      switch (reason) {
        case 'bot-home-readonly': return 'Der Bot-Home-Modus ist auf 1 schreibgeschützte Runde begrenzt.'
        case 'auto-fix-enabled': return 'Auto-Fix ist aktiv; verwende stattdessen Beheben & prüfen (+1).'
        case 'run-active': return 'Ein Review läuft noch. Warte auf den Abschluss vor der Fortsetzung.'
        case 'incomplete-run': return 'Diese Runde ist unvollständig oder nicht parsbar. Nutze Erneut versuchen.'
        default: return 'Fortsetzung zur nächsten Runde nicht möglich.'
      }
    },
    ownerNotesLabel: 'Eigentümer-Notizen',
    missingTerminalCliError: (agent) =>
      `Orca hat ${agent} im Terminal-CLI-Modus gestartet, aber die ausführbare Datei '${agent}' wurde im PATH nicht gefunden. Stelle ${agent} in Orca auf nativen Chat um, installiere die CLI im Terminal-PATH oder setze einen verfügbaren Agenten an die erste Stelle.`
  }
}

export function reviewDocStrings(locale: SupportedUiLocale = 'en'): ReviewDocStrings {
  return REVIEW_DOC_I18N[locale] ?? REVIEW_DOC_I18N.en
}

export function localizedCloseStatus(status: SessionCloseStatus | undefined, locale: SupportedUiLocale = 'en'): string {
  const dict = reviewDocStrings(locale).closeStatus
  if (status === 'closed') return dict.closed
  if (status === 'alreadyClosed') return dict.alreadyClosed
  if (status === 'unsupportedChatSurface') return dict.unsupportedChatSurface
  if (status === 'failed') return dict.failed
  return dict.open
}
