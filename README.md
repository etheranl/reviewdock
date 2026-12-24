<div align="center">
  <img src="assets/icon.png" alt="ReviewDock" width="88" height="88" />
  <h1>ReviewDock</h1>
  <p><strong>Let Codex, Claude, Gemini, Devin &amp; Cursor review your code and architecture together in Orca — 100% local.</strong></p>
  <p>
    <a href="https://orca.dev/plugins/etheranl/reviewdock"><strong>Open in Orca →</strong></a> ·
    <a href="CHANGELOG.md">v1.7.0 Changelog</a> ·
    <a href="LICENSE">MIT License</a> ·
    <span>11 Languages</span>
  </p>
  <p>
    <strong>English</strong> ·
    <a href="docs/README.zh-CN.md">简体中文</a> ·
    <a href="docs/README.zh-TW.md">繁體中文</a> ·
    <a href="docs/README.ja.md">日本語</a> ·
    <a href="docs/README.ko.md">한국어</a> ·
    <a href="docs/README.es.md">Español</a> ·
    <a href="docs/README.fr.md">Français</a> ·
    <a href="docs/README.pt.md">Português</a> ·
    <a href="docs/README.ru.md">Русский</a> ·
    <a href="docs/README.tr.md">Türkçe</a> ·
    <a href="docs/README.de.md">Deutsch</a>
  </p>
  <img src="assets/cover.png" alt="ReviewDock v1.7.0 — Multi-Agent Code & Architecture Review Workbench for Orca" width="100%" />
</div>

---

## Why ReviewDock?

- **Catch Blind Spots Across 8 AI Agents**: Run parallel independent audits across **Codex**, **Claude**, **Antigravity (Gemini/Claude)**, **Devin**, **Cursor**, **Pi**, **OpenCode**, and **MiMo Code** — plus same-tool multi-model extra slots (`+`) with `2x` deduplicated consensus.
- **Lead Reviewer Curates & Cuts Noise**: Designate an optional **★ Lead Reviewer** to re-merge duplicates into root causes, rank blockers `#1/#2`, audit Round 2+ fix diffs, upgrade/downgrade severities, and prune false positives or over-engineered suggestions before anything touches your code.
- **Unified Code & Architecture Review — Zero-Toggle Automatic Convergence**: Every review inspects **both concrete implementation bugs and architectural/design quality** across 6 scopes (`Auto`, `Uncommitted`, `Last commit`, `Branch`, `Full repo`, and `Conversation / Proposal`; `Auto` falls back smoothly to `Conversation / Proposal` on clean repos). With `>= 2` reviewers, picking a **★ Lead Reviewer** runs Lead curation directly (no peer cross-review); leaving Lead unset automatically runs **intra-round peer cross-review** to filter false positives and build consensus. Turn **Auto-fix** on for target-aware code/proposal edits with reversible `fix-*.patch` LIFO undo — or keep it off to pause read-only with optional owner notes.
- **100% Local-First, Zero Telemetry**: Reuses your active Orca chat (0 extra tabs), never auto-commits or pushes, never sends code or telemetry to third-party servers, and adapts automatically to Orca's Dark/Light themes and 11 UI languages.

## 2-Step Quick Start

1. **Install in Orca**: Click [**Open in Orca**](https://orca.dev/plugins/etheranl/reviewdock), or run:
   ```bash
   orca plugin install etheranl/reviewdock
   ```
   *(Or in Orca UI: **Settings → Plugins → Add plugin → From a Git URL…** → `https://github.com/etheranl/reviewdock`. Orca displays the exact 5 capabilities before enabling.)*
2. **Pick Scope & Reviewers, Then Click Start Review**: Click `ReviewDock` in Orca's status bar, choose your scope (`Auto`, `Uncommitted`, `Last commit`, `Branch`, `Full repo`, or `Conversation / Proposal`) and reviewers (pick **★ Lead** for direct Lead curation, or leave Lead unset for automatic peer cross-review), and click **Start Review** — reports, ranked findings ledger, editor `file:line` jumps, and undoable patches appear right inside the sidebar.

## Visual Showcase

<table>
  <tr>
    <td width="50%">
      <img src="assets/screenshot-dark.png" alt="Curated findings ledger with Lead ranking, 2x consensus, and patch undo" width="100%" />
      <p align="center"><strong>Curated Findings Ledger &amp; Patch Undo</strong><br/><sub>#1/#2 Lead rank, 2x consensus, noise pruning, inline Fix/Reject/Accept risk, Undo Patch, and manual +1 round</sub></p>
    </td>
    <td width="50%">
      <img src="assets/screenshot-lead-flow.png" alt="Multi-agent setup with Lead Reviewer toggle, live role pipeline, and Codex Fast" width="100%" />
      <p align="center"><strong>★ Lead Reviewer, Live Role Pipeline &amp; Codex Fast</strong><br/><sub>Code/Architecture toggle, live pipeline strip, Codex Fast terminal hook, and Devin 3-stage picker</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="assets/screenshot-architecture.png" alt="Architecture mode cross-review, built-in report reader, and owner-note continuation" width="100%" />
      <p align="center"><strong>Architecture Cross-Review &amp; Owner-Note Next Round</strong><br/><sub>Intra-round independent + peer cross-review + Lead decision, built-in report reader, and optional owner notes</sub></p>
    </td>
    <td width="50%">
      <img src="assets/screenshot-light.png" alt="Adaptive Orca light theme with drag-to-reorder agents and 11 languages" width="100%" />
      <p align="center"><strong>Light Theme &amp; Local-First Craft</strong><br/><sub>Adaptive Orca theme tokens, 11 languages, drag-to-reorder cards, and same-tool multi-model (+) slots</sub></p>
    </td>
  </tr>
</table>

## Supported Agents

| Agent | Dispatch Channel | Model | Reasoning Effort | Speed / Fast | Notes |
| --- | --- | :---: | :---: | :---: | --- |
| **Codex** | `orca orchestration` / `agent launch` | ✅ | ✅ | Terminal CLI (`serviceTier`) | Live local Orca catalog; opt-in **Fast** injects `-c service_tier=priority` via active-run Terminal hook |
| **Devin** | `orca orchestration` / `agent launch` | ✅ | Via model ID | ✅ | 3-stage Vendor → Family → Effort picker; active-run `DEVIN_MODEL` hook |
| **Antigravity** | `orca orchestration` / `agent launch` | ✅ | ✅ | ✅ | Live local Orca catalog (`z1:` Zstd decoded); supports `+` extra multi-model slots |
| **Claude** | `orca orchestration` / `agent launch` | ✅ | ✅ | Via variant ID | Standalone Fast mode follows Claude client settings |
| **Cursor** | `orca orchestration` / `agent launch` | ✅ | — | ✅ | Supports `auto` and explicit model IDs |
| **Pi** | `orca orchestration` / `agent launch` | ✅ | ✅ | ✅ | Maps effort to Pi `--thinking` |
| **OpenCode** | `orca orchestration` / `agent launch` | ✅ | — | ✅ | Uses `default` or explicit model ID |
| **MiMo Code** | `orca orchestration` / `agent launch` | — | — | — | Model & speed follow MiMo Code client settings |

## Permissions & Local-First Safety

ReviewDock runs as an Orca `trusted-worker` plugin with **5 minimal capabilities** — zero cloud APIs, zero telemetry, zero proxies, and zero automatic Git commits/pushes:

| Capability / Mechanism | Exact Local Scope |
| --- | --- |
| `workspace:read` / `workspace:write` | Read focused workspace identity to target the exact project; toggle the sidebar and jump to `file:line` findings in Orca's editor. |
| `agent:read` / `agent:launch` / `terminal:send` | Reuse your active Orca chat or terminal (0 extra tabs), launch parallel reviewers natively, and deliver stop signals. |
| Scoped `agent.launch.before` hooks | Injects Codex `-c service_tier=priority` (Terminal CLI only) or Devin `DEVIN_MODEL` **strictly during an active ReviewDock run** in that workspace — never touches `~/.codex/config.toml` or unrelated sessions. |
| Reversible patches & Bot Home guard | Captures isolated `fix-origin.patch` / `fix-reviewer-<slot>.patch` snapshots for LIFO **Undo / Reapply**; Orca Bots chats run strictly 1-round read-only (`bot-home-readonly`), protecting `SOUL.md`, `MEMORY.md`, and `bot.json`. |
| Optional sub-session auto-close | Enabled by default: releases finished sub-reviewers, removes ReviewDock Devin CLI temp sessions (`rm --force`), and recoverably archives Codex review sessions (`codex archive`) using local read-only fingerprint checks (`sessions.db`, `~/.codex/sessions`). Always spares your coordinator/user chats; toggle off to pass `--keep-open`. |

## Optional: `/cr` Chat Skill

Prefer triggering multi-round reviews by typing `/cr` directly inside any project chat? Install the bundled pure-English skill pinned to `v1.7.0`:

```bash
mkdir -p ~/.agents/skills/cr
curl -fsSL https://raw.githubusercontent.com/etheranl/reviewdock/v1.7.0/skills/cr/SKILL.md -o ~/.agents/skills/cr/SKILL.md
```

<details>
<summary><strong>Full Feature Reference, Commands, File Locations &amp; Development</strong></summary>

### Highlights
- **Per-Worktree Independent Profiles (`workspaceProfiles`)**: 3-tier resolution (`current worktree override → newest same-repo sibling inheritance → global default`) stored centrally in `~/.orca/cr-models.json` with exclusive `.lock` + SHA-256 CAS (never dirties Git repos).
- **6-Tier Unified Scope & Live Preview**: `Auto` (reviews changes when present, or falls back smoothly to `Conversation / Proposal` on clean repos/non-Git folders), `Uncommitted`, `Last commit`, `Branch`, `Full repo` (with `reviewdock-coverage` tracking), and `Conversation / Proposal` (distilled `proposal-brief.md`). Automatic convergence: `>= 2` reviewers with **★ Lead** runs Lead curation directly; `>= 2` reviewers without Lead runs automatic intra-round peer cross-review.
- **Stop Convergence & Local Read-Only Caches**: Clicking **Stop** settles interrupted runs cleanly as `STOPPED` (never falsely `PASS`) and captures partial patches for Undo. For model discovery and active-chat detection, ReviewDock performs local read-only reads of `agent-model-catalog.db`, `profile-state.db`, Devin Desktop's `acp-messages`, and local `devin models list` output; `DEVIN_MODEL` applies to `devin acp` launches during an active ReviewDock run unless explicit `--model` is passed.
- **Per-Finding Ledger (`findings-ledger.json`) & Deterministic Gate**: Stable `RD-NNN` IDs across rounds, `prepare-triage.mjs` synchronous pre-triage, fail-closed `INCOMPLETE` on unparsed reports / missing R2+ `reviewdock-verification` / invalid Lead confirmation, one-click `Approve & Pass` sign-off, and **Retry missing (n)** carry-forward + zero-session **Settle valid**.
- **Split Auto-Fix & Primary-CTA Continuations**: Master **Auto-fix & re-review** (reused current chat edits; downgrades cleanly to read-only if non-Git or no origin chat) + subordinate **Fix with reviewer** (proposer-owned sequential self-fix or single-reviewer self-fix with unverified notice); when writable runs stop at `maxRounds`/halt with High/Medium blockers remaining, the primary button promotes **Fix & re-review (RN)** with secondary **Re-review only (RN)** (read-only regression check of manual fixes) and **New review**; read-only paused runs promote **Continue Round N** + **New review** with optional `owner-notes.md` (`0o600`) across both Code and Architecture modes.
- **11 Built-In Languages**: Defaults to English and follows Orca `uiLanguage` (`en`, `zh`, `zh-Hant`, `ko`, `ja`, `es`, `fr`, `pt`, `ru`, `tr`, `de`), or override via `REVIEWDOCK_UI_LOCALE`.

### Commands
- `ReviewDock: Toggle Panel` — open or close the sidebar panel (bound to the status bar item)
- `ReviewDock: Start Workspace Review` — launch a review for the focused workspace
- `ReviewDock: Refresh Model Catalog` — rescan local Orca & Devin caches and UI locale

### File Locations
- `~/.orca/cr-models.json` — global defaults and per-worktree `workspaceProfiles`
- `~/.orca/cr-reports/<project>/<runId>/` — `run-meta.json`, `findings-ledger.json`, `prepare-triage.mjs`, specs, `<slotId>-review.md`, `<slotId>-cross-review.md`, `lead-confirmation.md`, `review-summary.md`, `round-<r>/owner-notes.md`, and rollback `fix-*.patch` snapshots
- `~/.orca/cr-reports/<project>/HISTORY.md` & `LATEST-SUMMARY.md` — rolling 50-run history outside Git

### Development & Testing
```bash
orca plugin validate .          # Validate manifest, capabilities, and assets
orca plugin check .             # Check plugin bundle and diagnostics
orca plugin types .             # Generate Orca plugin typings
CR_TEST_REQUIRE_CHROME=1 orca plugin test .  # Full isolated + 11-locale Chromium E2E suite
```

</details>

## License

[MIT](LICENSE) © [etheranl](https://github.com/etheranl)
