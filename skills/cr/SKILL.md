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
     - `true`: **never auto-commit, push, or switch branches**. With **1 reviewer**, the reviewer may fix confirmed issues directly, run verification, and re-check its own diff before reporting remaining findings. With **2+ reviewers**, keep parallel audit rounds strictly read-only to avoid write conflicts; after audit reports finish, **each reviewer who found issues fixes its own findings sequentially** (one at a time, outputting `fix-summary-<agent>.md`), and then peer reviewers automatically cross-review each other's fixes in Round `N + 1`.
3. **Lineup Precedence & Substitution Policy**:
   - Precedence: **explicitly named reviewers** > **configured `reviewers`** > **explicitly user-authorized substitutes**.
   - Track and report all three sets in the run summary and reports: `expected`, `actual`, and `failed`.
   - If a reviewer is unavailable (not installed, not signed in, or fails to launch): **preserve completed reports from all other reviewers**, keep the run marked incomplete while any expected report is missing, and **never silently substitute** another agent without explicit user authorization.

## 2. Target Workspace & Review Scope

1. Launch independent review agents in the focused workspace: keep parallel audits strictly **read-only** by default (and whenever `reviewPolicy.allowDirectFixAndReReview` is `false` or 2+ reviewers run concurrently). Only allow direct working-tree edits when `allowDirectFixAndReReview` is `true` in single-reviewer mode or during the sequential single-fixer handoff stage — and **always** forbid `git commit`, `git push`, `git reset --hard`, or branch switching.
2. Always preserve the full baseline review scope (optional focus notes narrow attention on top of — never replace — the baseline scope):
   - **Git repositories**: record the mainline baseline (`origin/main`, `main`, etc.), `merge-base`, current `HEAD`, all commits and net diff in `merge-base..HEAD`, plus staged, unstaged, and untracked changes.
   - **Non-Git directories**: review project source code, configuration, and tests inside the target directory while skipping dependency caches, build artifacts, and symlinks pointing outside the directory.
3. Save each reviewer's independent persistent Markdown report under `~/.orca/cr-reports/<project>/<runId>/<agent>-review.md` without overwriting existing runs, and instruct each reviewer to put a single-line machine-readable header on line 1 so **ReviewDock** updates live round progress and issue counts accurately:
   `<!-- reviewdock-summary {"round":1,"verdict":"PASS|PASS_WITH_NOTES|BLOCKED","high":0,"medium":0,"low":0,"info":0} -->`

## 3. Round Counting & Quality Gate

- **The first pass counts as round 1**; each completed **fix → re-review** cycle increments the round counter by 1.
- **Missing reports keep the run incomplete** and must not pass.
- **Any unresolved Medium / High finding always blocks** regardless of the round count and must be fixed and re-verified.
- When reaching or exceeding `maxRounds` with zero unresolved Medium / High findings:
  - If `allowPassAtMaxRoundsWithoutMediumOrHigh` is `true`: pass without blocking and clearly list remaining Low / Info notes for the user's reference (`PASS_WITH_NOTES`).
  - If `allowPassAtMaxRoundsWithoutMediumOrHigh` is `false`: do not auto-pass; require all remaining items to be resolved or explicitly confirmed by the user.

## 4. Aggregation & Reporting

- For multi-agent joint reviews, aggregate findings across all reviewers, deduplicate overlapping issues, label severity (`High` / `Medium` / `Low` / `Info`) with exact file paths and line numbers, and include the path to each independent report.
- Always state the explicit gate verdict (`PASS` / `PASS_WITH_NOTES` / `NEEDS_FIX` / `INCOMPLETE`) along with `round / maxRounds`.
