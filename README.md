<div align="center">
  <img src="assets/icon.png" alt="ReviewDock" width="88" height="88" />
  <h1>ReviewDock</h1>
  <p><strong>Multi-Agent Code Review Workbench for Orca</strong></p>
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
  <p>
    <a href="CHANGELOG.md">Changelog</a> ·
    <a href="LICENSE">MIT License</a>
  </p>
  <img src="assets/cover.png" alt="ReviewDock Cover" width="100%" />
</div>

---

**ReviewDock** is a local-first sidebar and status-bar workbench for [Orca](https://orca.dev) that turns multi-agent code review into a clean, repeatable workflow. Pick 1–N reviewers across 8 AI agents, tune models and reasoning effort in one place, enforce a max-round quality gate, and launch parallel read-only reviews directly against your focused workspace — with zero external network calls, zero proxies, and full alignment with Orca's native UI languages and themes.

## Quick Start

1. **Install ReviewDock** in Orca:
   ```bash
   orca plugin install etheranl/reviewdock
   ```
   *(Before enabling any code plugin, Orca displays its exact capabilities and prints a `--approve <fingerprint>` command for confirmation.)*
2. **Open the panel** by clicking `ReviewDock` in Orca's status bar (or running `ReviewDock: Toggle Panel` from the command palette).
3. **Configure your review lineup**: pick a preset (`Fast` / `Balanced` / `Deep`) or customize per-agent models, reasoning effort, and selected reviewers.
4. **Run a review**:
   - Click **Start Review** for an immediate, single-round read-only audit of your focused workspace.
   - Click **Copy /cr** and paste in your project chat (with [`skills/cr/SKILL.md`](skills/cr/SKILL.md) installed) to drive a full multi-round **review → fix → re-verify** loop, including Codex coordinator sessions.

## Key Features

- **Multi-Select Joint Review**: Run a single primary reviewer or combine 2–3+ agents (such as Codex + Antigravity + Devin) concurrently against the exact same diff, producing isolated persistent Markdown reports under `~/.orca/cr-reports/`.
- **8 AI Agents with Local Catalog Discovery**:
  - Supports **Codex**, **Devin** (Vendor → Model Family → Reasoning Effort three-stage picker, single-model without Fusion, plus optional `DEVIN_MODEL` hook for new terminals), **Antigravity**, **Cursor**, **Claude**, **Pi**, **MiMo Code**, and **OpenCode**.
  - Reads local Orca (`agent-model-catalog.db`) and Devin Desktop caches automatically across macOS, Linux, and Windows, with graceful built-in fallbacks and one-click catalog refresh.
- **Follows Orca's Native Language (11 Locales)**:
  - Automatically detects Orca's configured `uiLanguage` (`en`, `zh`, `zh-Hant`, `ko`, `ja`, `es`, `fr`, `pt`, `ru`, `tr`, `de`) from Orca's profile state, localizing both the sidebar panel and status-bar tooltip with zero mixed-language leakage.
  - Falls back to your system locale when Orca is set to `system`, and supports `REVIEWDOCK_UI_LOCALE=<locale>` for manual overrides.
- **Presets & Craft-Tuned Native UI**:
  - One-click **Fast**, **Balanced**, and **Deep** presets synchronize all 8 agents while preserving any custom preset names/models you save in `~/.orca/cr-models.json`.
  - Drag-and-drop card headers (or use `ArrowUp` / `ArrowDown` / `ArrowLeft` / `ArrowRight` on the drag grip) to reorder agents and move them between **Primary Agents** and collapsible **Other Agents**.
  - Adapts natively to Orca's dark and light `--orca-*` tokens, `prefers-reduced-motion`, and `prefers-reduced-transparency`.
- **Max-Rounds Quality Gate**:
  - Configure `maxRounds` (`1–20`) and toggle **Auto-pass at limit** independently.
  - Any unresolved **Medium / High** finding always blocks regardless of round count. When the limit is reached with no Medium / High findings remaining, enabling auto-pass lists low-priority notes without blocking; disabling it requires sign-off or cleanup for low notes as well.
- **Local-First Security & Reliability**:
  - **Strict workspace isolation**: validates focused workspace identity and realpath/symlink containment, blocking `/`, `$HOME`, `/tmp`, `/var/folders`, and bot homes while supporting both Git worktrees and non-Git folders.
  - **Idempotent launch registry**: records per-agent launch states (`pending` / `accepted` / `unknown` / `failed` / `cancelled`) so retries never duplicate active reviews, and writes every run into a collision-free exclusive report directory.
  - **Fail-closed config persistence**: writes `~/.orca/cr-models.json` via exclusive `.lock` file + SHA-256 compare-and-swap + atomic rename; never silently overwrites corrupted config files.
  - **100% offline & zero proxy**: no remote CDNs, no telemetry, and no `*_BASE_URL` or OAuth relay injection.

## Supported Agents & Launch Capabilities

| Agent | Direct Launch Channel | Model | Reasoning Effort | Speed Variant | Notes |
| --- | --- | :---: | :---: | :---: | --- |
| **Codex** | Chat `/cr` session | ✅ | ✅ | — | Runs via coordinator chat session; panel provides one-click `Copy /cr` (or continuation command) |
| **Devin** | Controlled `devin -p` CLI | ✅ | Via model ID | ✅ | Preserves workspace trust; optional `DEVIN_MODEL` launch hook for new terminals |
| **Antigravity** | `orca agent launch` | ✅ | ✅ | ✅ | Discovered from local Orca catalog |
| **Claude** | `orca agent launch` | ✅ | ✅ | Via variant ID | Standalone Fast mode follows Claude client settings |
| **Cursor** | `orca agent launch` | ✅ | — | ✅ | Supports `auto` and explicit model IDs |
| **Pi** | `orca agent launch` | ✅ | ✅ | ✅ | Maps effort to Pi `--thinking` |
| **OpenCode** | `orca agent launch` | ✅ | — | ✅ | Uses `default` or explicit model ID |
| **MiMo Code** | `orca agent launch` | — | — | — | Model & speed follow MiMo Code client settings |

## Commands & Optional `/cr` Multi-Round Skill

Open the Orca Command Palette and search **ReviewDock**:
- `ReviewDock: Toggle Panel` — open or close the sidebar panel (also bound to clicking the status bar item)
- `ReviewDock: Start Workspace Review` — launch a read-only review for the focused workspace
- `ReviewDock: Cycle Review Preset` — switch between Fast / Balanced / Deep
- `ReviewDock: Refresh Model Catalog` — re-read local Orca & Devin model caches and UI locale

To enable multi-round `/cr` chat orchestration (including Codex launches and `--panel-run` continuation):
```bash
mkdir -p ~/.agents/skills/cr
cp skills/cr/SKILL.md ~/.agents/skills/cr/SKILL.md
```

## Configuration & File Locations

| Path / Variable | Purpose |
| --- | --- |
| `~/.orca/cr-models.json` | Persistent ReviewDock configuration (reviewers, per-agent models/efforts/speeds, presets, agent layout, round gate policy). Legacy localized vendor entries normalize automatically to canonical keys. |
| `~/.orca/cr-reports/<project>/<runId>/` | Isolated per-run metadata (`run-meta.json`), review specs (`spec-<agent>.md`), and persistent Markdown review reports (`<agent>-review.md`). |
| `REVIEWDOCK_UI_LOCALE` | Optional environment override (e.g. `en`, `zh`, `zh-Hant`, `ja`, `ko`, `de`) when you want a fixed language instead of following Orca's UI language. |

## Permissions & Privacy

ReviewDock runs as an Orca `trusted-worker` plugin and requests only two minimal capabilities:
- `workspace:read` — reads the focused workspace identity and local workspace list so reviews always target the exact project you focused.
- `workspace:write` — toggles Orca's right sidebar when clicking the status bar item.

Enabling **Apply to new terminals** inside the Devin card only sets `DEVIN_MODEL` on official `devin` launches; it never mutates global agent configs or injects any proxy.

## FAQ

- **Why does Codex ask me to paste `/cr` in project chat?**  
  Codex reviews run inside a coordinator chat session so follow-up fixes, re-checks, and session history stay attached to your workspace. ReviewDock prepares the run directory and puts the exact `/cr` (or continuation) command on your clipboard with one click.
- **How do I change the panel language?**  
  ReviewDock automatically follows **Orca Settings → Language** across all 11 built-in Orca languages. After switching Orca's language, click the top-right refresh button (or reopen the panel) to sync immediately.
- **I just installed a new model in Orca or Devin — why isn't it listed yet?**  
  Click the refresh icon in the top-right corner of ReviewDock (or run `ReviewDock: Refresh Model Catalog`) to re-scan your local Orca and Devin caches.

## Screenshots

<p align="center">
  <img src="assets/screenshot-dark.png" alt="ReviewDock Dark Theme" width="49%" />
  <img src="assets/screenshot-light.png" alt="ReviewDock Light Theme" width="49%" />
</p>

## Development & Testing

```bash
# Validate manifest, capabilities, icons, cover, and screenshots
orca plugin validate .

# Run full isolated test suite (worker, catalog, i18n, runner, and real Chromium CSP DOM tests)
orca plugin test .

# Live-reload inside Orca while developing
orca plugin dev watch .

# Generate catalog release entry from committed HEAD
orca plugin release-entry . --json
```

## License

[MIT](LICENSE) © [etheranl](https://github.com/etheranl)
