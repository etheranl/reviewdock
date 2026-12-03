---
name: cr
description: >-
  Run a structured single-agent or multi-agent joint code review (CR) workflow governed by
  ReviewDock (~/.orca/cr-models.json): reads selected reviewers, per-agent model/effort/speed,
  max review rounds soft-cap without Medium/High findings, and generates independent persistent
  review reports in the active Orca client language (defaulting to English).
---

# ReviewDock `/cr` Multi-Agent Code Review Workflow

When triggered by `/cr` (or `$cr`, `/skill:cr`), follow this workflow strictly.

## Language Policy

- **Default baseline**: English.
- **Follow the active Orca client language**: If the user's Orca client is configured to another language (any of Orca's 11 built-in UI languages: `en`, `zh`, `zh-Hant`, `ko`, `ja`, `es`, `fr`, `pt`, `ru`, `tr`, `de`) or the user writes in another language, write the review report and summary in that language.

## 1. Load Configuration & Resolve Reviewer Lineup

1. Read `~/.orca/cr-models.json` (if missing, prompt the user to open Orca's **ReviewDock** sidebar panel or fall back to the default single reviewer `codex`).
   - **Fail closed on corrupted config**: If the JSON file is malformed or unreadable, stop dispatching, preserve the original file untouched, and ask the user to fix it before retrying.
2. Read:
   - `reviewers: AgentId[]` — selected reviewer lineup (`0` to `N` agents; if `reviewers` is empty `[]` and the user did not explicitly name reviewers via `/cr <agent>`, stop and ask the user to select at least 1 reviewer in **ReviewDock** or specify reviewers explicitly instead of silently falling back to `codex`);
   - `agents[id]` — per-agent `model`, `effort`, and `speed` / `serviceTier` / `fast`;
   - `reviewPolicy.maxRounds` — maximum back-and-forth review rounds per task (`1–20`, default `3`);
   - `reviewPolicy.allowPassAtMaxRoundsWithoutMediumOrHigh`:
     - `true`: when reaching or exceeding `maxRounds` with zero unresolved Medium / High findings, allow passing and list remaining Low / Info notes for reference;
     - `false`: do not auto-pass; require remaining low-priority items to be resolved or explicitly confirmed by the user;
   - `reviewPolicy.allowDirectFixAndReReview` (default `false`):
     - `false`: strictly read-only audit; reviewers must never modify project files;
     - `true`: **never auto-commit, push, or switch branches**. Follow **Single-Author Convergence Rules (Anti-Ping-Pong)**:
       1. **Single author across ALL rounds**: keep every background reviewer worker strictly **read-only** in every round. Only the coordinator / original conversation agent triages findings and applies minimal surgical patches in the working tree (writing `fix-summary-<agent>.md` so ReviewDock captures an undoable `fix-<agent>.patch`). Never delegate code edits to multiple reviewer agents who can fight over style.
       2. **High / Medium only**: ONLY confirmed objective **High / Medium** defects (with concrete trigger path & failure consequence) trigger fixes and another review round. **Low / Info** items are strictly advisory — list them in the final summary and pass without starting another round.
       3. **Round 2+ Strict Convergence Lock**: from Round 2 onward, reviewers verify ONLY whether prior High/Medium issues were fixed and whether the patch introduced new objective High/Medium regressions — never expand scope to untouched code and never block on coding style or alternative designs.
       4. **Oscillation & Conflict Circuit Breaker**: if reviewers directly contradict each other on the same file/design, or if Round `R >= 2` blocking (`High + Medium`) count does not decrease compared to Round `R - 1`, halt the auto-fix loop immediately and present the conflict to the user for decision.
   - `reviewPolicy.autoCloseCompletedSessions` (default `true`):
     - `true`: after each round's reports and concise summary documents (`review-summary.md`, `LATEST-SUMMARY.md`, `HISTORY.md`) are verified on disk, automatically close/release the review and self-fix tabs opened for that round (`orca orchestration worker-release --dispatch <id>` for supervised workers, `orca terminal close --terminal <handle> --tab` for managed terminals) so finished tabs do not accumulate;
     - `false`: keep opened review tabs open while still writing the persistent summary documents.
   - `reviewPolicy.reviewScope` (`auto` | `uncommitted` | `branch` | `last-commit` | `full-repo`, default `auto`):
     - `auto`: prefer branch changes vs baseline, else uncommitted changes, else latest commit on a clean main branch;
     - `uncommitted`: working-tree changes only;
     - `branch`: current branch vs default baseline branch plus working tree;
     - `last-commit`: latest commit (`HEAD~1..HEAD`) only;
     - `full-repo`: audit the entire repository source code (auto-skip `.gitignore` entries, dependencies, build/cache artifacts, and binary/media files), works for both Git and non-Git project directories.
3. **Lineup Precedence & Substitution Policy**:
   - Precedence: **explicitly named reviewers** > **configured `reviewers`** > **explicitly user-authorized substitutes**.
   - Track and report all three sets in the run summary and reports: `expected`, `actual`, and `failed`.
   - If a reviewer is unavailable (not installed, not signed in, or fails to launch): **preserve completed reports from all other reviewers**, keep the run marked incomplete while any expected report is missing, and **never silently substitute** another agent without explicit user authorization.

## 2. Target Workspace & Review Scope

1. Launch independent review agents in the focused workspace: keep parallel audits strictly **read-only** by default (and whenever `reviewPolicy.allowDirectFixAndReReview` is `false` or 2+ reviewers run concurrently). Only allow direct working-tree edits when `allowDirectFixAndReReview` is `true` in single-reviewer mode or during the sequential single-fixer handoff stage — and **always** forbid `git commit`, `git push`, `git reset --hard`, or branch switching.
2. Always preserve the full baseline review scope (optional focus notes narrow attention on top of — never replace — the baseline scope):
   - **Full repository (`full-repo`)**: audit the entire repository source code, configuration, and tests (not limited to any Git diff), while automatically skipping `.gitignore`-ignored entries, dependency directories (`node_modules/`, `vendor/`, `.venv/`), build/cache artifacts (`dist/`, `build/`, `out/`, `target/`, `.next/`, `.cache/`), binary/media files, and symlinks pointing outside the repository. On Round 2+ in auto-fix mode, still keep the strict regression-only convergence lock instead of re-scanning the entire repo.
   - **Git repositories (`auto` / `branch` / `uncommitted` / `last-commit`)**: record the mainline baseline (`origin/main`, `main`, etc.), `merge-base`, current `HEAD`, all commits and net diff in `merge-base..HEAD`, plus staged, unstaged, and untracked changes according to `reviewScope`.
   - **Non-Git directories**: review project source code, configuration, and tests inside the target directory while skipping dependency caches, build artifacts, and symlinks pointing outside the directory.
3. Save each reviewer's independent persistent Markdown report under `~/.orca/cr-reports/<project>/<runId>/<agent>-review.md` without overwriting existing runs, and instruct each reviewer to include:
   - Line 1 machine-readable header so **ReviewDock** updates live round progress and issue counts accurately:
     `<!-- reviewdock-summary {"round":1,"verdict":"PASS|PASS_WITH_NOTES|BLOCKED","high":0,"medium":0,"low":0,"info":0} -->`
   - A fenced ` ```reviewdock-findings ` JSON array (`[{"severity":"high|medium|low|info","file":"relative/path.ts","line":42,"title":"..."}]`) so ReviewDock can deduplicate overlapping findings across reviewers and enable one-click `file:line` editor jumps.
   - In direct-fix mode, ReviewDock captures an isolated `fix-<agent>.patch` snapshot per fixer (via throwaway `GIT_INDEX_FILE`, never touching `.git/index` or commits) so any agent's edits can be reversed cleanly with one click.
4. **Structured Coordinator State (`coordinator-state.json`, schema v1)**:
   - Whenever acting as a coordinator (including Round 2+ follow-up directories), atomically write `<reportDir>/coordinator-state.json` (write to a temp file in the same directory and rename) at each key lifecycle checkpoint so ReviewDock reconciles deterministic state without guessing from logs:
     - **After dispatching workers**: set `schemaVersion: 1`, `runId`, `round`, `maxRounds`, `projectDir`, optional `previousRunId`, `phase: "collecting"`, `expectedReviewers`, `dispatches: [{ agent, dispatchId, handle, workerMode, orchestrationRunId, status }]`, and `updatedAt`.
     - **After triage / fix decision**: update `phase` (`"fixing" | "skipped" | "halted" | "completed"`), `decision` (`"fixed" | "skipped" | "halted" | "blocked"`), optional `reason`, and `fixSummaryPath` (relative to `<reportDir>`).
     - **When opening a Round 2+ directory**: update the current round's `coordinator-state.json` with `phase: "verifying"` and `nextRoundDir: "<next-round-dir-name>"`, and write a fresh `coordinator-state.json` inside the new round directory referencing `previousRunId: "<prev-runId>"`.

## 3. Round Counting & Quality Gate

- **The first pass counts as round 1**; each completed **fix → re-review** cycle increments the round counter by 1.
- **Missing reports keep the run incomplete** and must not pass.
- **Any unresolved Medium / High finding always blocks** regardless of the round count and must be fixed and re-verified.
- When reaching or exceeding `maxRounds` with zero unresolved Medium / High findings:
  - If `allowPassAtMaxRoundsWithoutMediumOrHigh` is `true`: pass without blocking and clearly list remaining Low / Info notes for the user's reference (`PASS_WITH_NOTES`).
  - If `allowPassAtMaxRoundsWithoutMediumOrHigh` is `false`: do not auto-pass; require all remaining items to be resolved or explicitly confirmed by the user.

## 4. Aggregation, Persistent Summary & Session Cleanup

- For every completed round (and after any self-fix steps finish), persist a **concise, high-signal** summary document (`~/.orca/cr-reports/<project>/<runId>/review-summary.md`) and update the project's rolling ledger (`~/.orca/cr-reports/<project>/HISTORY.md` + `LATEST-SUMMARY.md`) — without dirtying the project's Git working tree — recording the round, verdict, deduplicated High/Medium/Low findings with file paths, self-fix outcomes, and links to every individual report (`<agent>-review.md`, `fix-summary-<agent>.md`).
- **Close finished review conversations right after persisting documentation** (whenever `reviewPolicy.autoCloseCompletedSessions` is not `false`):
  - Always launch coordinator-managed reviewers via `orca orchestration worker-start` **without `--keep-open`** (never bare `orca agent launch` from a chat coordinator), and prefer continuing the original reviewer via `orca orchestration send --to dispatch:<dispatch_id>` when running sequential self-fixes.
  - Once reports and `review-summary.md` are verified on disk, Orca auto-releases finished workers (or release any remaining worker with `orca orchestration worker-release --environment local --dispatch <dispatch_id> --json`; archive settled Codex review sessions via `codex_cr_session.py archive` where applicable). Never close the user's own reused coordinator conversation.
- Always report the explicit gate verdict (`PASS` / `PASS_WITH_NOTES` / `NEEDS_FIX` / `INCOMPLETE`), `round / maxRounds`, and the paths to `review-summary.md` and individual reports.
