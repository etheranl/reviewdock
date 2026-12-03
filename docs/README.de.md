<div align="center">
  <img src="../assets/icon.png" alt="ReviewDock" width="88" height="88" />
  <h1>ReviewDock</h1>
  <p><strong>Multi-Agent-Code-Review-Workbench für Orca</strong></p>
  <p>
    <a href="../README.md">English</a> ·
    <a href="README.zh-CN.md">简体中文</a> ·
    <a href="README.zh-TW.md">繁體中文</a> ·
    <a href="README.ja.md">日本語</a> ·
    <a href="README.ko.md">한국어</a> ·
    <a href="README.es.md">Español</a> ·
    <a href="README.fr.md">Français</a> ·
    <a href="README.pt.md">Português</a> ·
    <a href="README.ru.md">Русский</a> ·
    <a href="README.tr.md">Türkçe</a> ·
    <strong>Deutsch</strong>
  </p>
  <p>
    <a href="https://orca.dev/plugins/etheranl/reviewdock">Orca-Plugin-Seite</a> ·
    <a href="../CHANGELOG.md">Änderungsprotokoll</a> ·
    <a href="../LICENSE">MIT-Lizenz</a>
  </p>
  <img src="../assets/cover.png" alt="ReviewDock Titelbild" width="100%" />
</div>

---

**ReviewDock** ist eine *Local-First*-Seitenleisten- und Statusleisten-Workbench für [Orca](https://orca.dev). Wähle 1–N Prüfer aus 8 KI-Agenten, steuere Modelle, Reasoning-Stufen und Runden-Gate zentral und starte parallele schreibgeschützte Audits direkt im fokussierten Projekt — ohne externe Netzwerkaufrufe, ohne Proxys und automatisch abgestimmt auf Orcas Sprache und Theme.

## Schnellstart

1. **ReviewDock installieren**:
   - **CLI**:
     ```bash
     orca plugin install etheranl/reviewdock
     ```
   - **Orca-UI**: Öffne **Settings → Plugins → Add plugin → From a Git URL…** und gib `https://github.com/etheranl/reviewdock` ein (oder installiere über die [Orca-Plugin-Seite](https://orca.dev/plugins/etheranl/reviewdock)).
   *(Vor der Aktivierung eines Code-Plugins zeigt Orca die exakten Berechtigungen und fordert eine Bestätigung per `--approve <fingerprint>` an.)*
2. **Panel öffnen**: Klicke auf `ReviewDock` in der Statusleiste (oder starte `ReviewDock: Toggle Panel`).
3. **Setup wählen**: Wähle ein Profil (`Schnell` / `Ausgewogen` / `Gründlich`) oder passe Modelle, Stufe und Prüfer an.
4. **Review starten**:
   - Klicke auf **Review starten**, um alle ausgewählten Prüfer (inkl. **Codex**) sofort parallel im fokussierten Workspace zu starten und unabhängige Berichte unter `~/.orca/cr-reports/` zu speichern.
   - *(Optional)* Tippe `/cr` im Projekt-Chat (mit installiertem [`skills/cr/SKILL.md`](../skills/cr/SKILL.md)) für automatische mehrstufige **Review → Fix → Re-Verify**-Schleifen.

## Hauptfunktionen

- **Aktiven Chat wiederverwenden & native Orca-Orchestrierung (0 neue Tabs)**: Verwendet deinen offenen, aktiven nativen Orca-Chat (Orca `1.4.287+` `orca agent send`) oder dein fokussiertes Agenten-Terminal direkt weiter und startet alle 8 Reviewer (inkl. **Codex** und **Devin**) nativ über **Orca Orchestration** (`orca orchestration worker-start`). Fertige Worker werden automatisch freigegeben, dein Chat bleibt unberührt (auf älteren Hosts automatischer Fallback auf einen einzelnen Koordinator).
- **4-stufiger Prüfumfang & Live-Vorschau**: Wähle **Auto** (Standard), **Uncommittet**, **Branch** oder **Letzter Commit** inklusive Live-Vorschau des aufgelösten Git-Bereichs. Smart-**Auto** prüft auf einem sauberen `main` einheitlich `HEAD~1..HEAD`.
- **Integrierter Orca-Markdown-Berichtsleser**: Klicke auf **Zusammenfassung**, **Berichte** oder einen fertigen Reviewer, um `review-summary.md`, Einzelberichte, Fix-Berichte und `HISTORY.md` per Tabs und klickbaren `file:line`-Sprüngen direkt im Panel zu lesen.
- **Agentenübergreifende Befund-Deduplizierung & Dateisprung**: parst strukturierte `reviewdock-findings`-JSON-Blöcke (mit Markdown-Fallback), führt doppelte Befunde mit Konsens-Badge (`2x`) zusammen und springt per Klick auf `file:line` direkt zur Zeile im Orca-Editor.
- **8 KI-Agenten, lokale Katalogerkennung**: unterstützt **Codex**, **Devin** (dreistufige Auswahl ohne Fusion, optionaler `DEVIN_MODEL`-Hook), **Antigravity**, **Cursor**, **Claude**, **Pi**, **MiMo Code** und **OpenCode** über lokale Caches auf macOS, Linux und Windows.
- **Englisch als Basis, folgt allen 11 Orca-Sprachen**: nutzt Englisch als Standardbasis und passt Panel, Statusleiste, Befehle und erzeugte Berichtssprache automatisch an Orcas `uiLanguage` (`en`, `zh`, `zh-Hant`, `ko`, `ja`, `es`, `fr`, `pt`, `ru`, `tr`, `de`) an (`REVIEWDOCK_UI_LOCALE` unterstützt).
- **Max.-Runden-Qualitätsgate**: `maxRounds` (`1–20`) und **Am Limit freigeben** unabhängig einstellbar. Ungelöste **Medium / High**-Befunde blockieren immer; am Limit ohne Medium/High listet die Freigabe Low-Hinweise ohne Blockierung.
- **Live-Fortschritt, Runden-Auto-Sync & Stopp-Steuerung**: zeigt Live-Aktivität pro Agent, aktuelle Runde und `Hoch / Mittel / Niedrig`-Funde für Sidebar- und `/cr`-Chat-Runden automatisch an. **Stoppen** bricht sofort ab und sichert bisherige Funde; **Zurücksetzen** leert Auswahl und Review-Status gemeinsam.
- **Optional „Direkt beheben, Anti-Ping-Pong-Konvergenzschutz & Patch-Rückgängig“ (standardmäßig aus)**: standardmäßig strikt schreibgeschützt; auch aktiviert sind `git commit`, `push` und Branch-Wechsel verboten. Im orchestrierten Modus **nimmt in allen Runden nur der ursprüngliche Chat / Koordinator minimale Korrekturen vor**, während Hintergrund-Prüfer strikt schreibgeschützt bleiben (kein A↔B-Ping-Pong); nur objektive **High / Medium**-Fehler lösen Fixes aus. Ab Runde 2 prüfen die Reviewer frühere Korrekturen und mögliche Regressionen. Gab es in der Vorrunde Blocker und bleibt ihre Anzahl gleich oder steigt sie, pausiert die automatische Korrektur (`Pausiert · entscheiden`). Betrifft dann ein Blocker eine in der Vorrunde korrigierte Datei, wird dies als Oszillation gemeldet. **Rückgängig** setzt einen Git-Arbeitsbereich und einen gespeicherten Patch (`fix-<agent>.patch`) voraus.
- **Kompakte persistente Review-Historie**: speichert `review-summary.md`, `LATEST-SUMMARY.md` sowie eine fortlaufende `HISTORY.md` unter `~/.orca/cr-reports/` (ohne den Git-Arbeitsbaum zu verändern), damit kein Kontext verloren geht.
- **Native UI & Local-First-Sicherheit**: Orcas helle/dunkle `--orca-*`-Tokens, Drag-and-Drop- und Tastatursortierung (`↑`/`↓`/`←`/`→`), strikte Workspace-Isolation, idempotente Startverfolgung und Fail-Closed-Speicherung per `.lock` + SHA-256 in `~/.orca/cr-models.json`. Keine CDNs, keine Telemetrie, keine Proxys.

## Screenshots

<p align="center">
  <img src="../assets/screenshot-dark.png" alt="ReviewDock Dunkles Theme" width="49%" />
  <img src="../assets/screenshot-light.png" alt="ReviewDock Helles Theme" width="49%" />
</p>

## Unterstützte Agenten & Startfunktionen

| Agent | Direkter Kanal | Modell | Reasoning | Tempo | Hinweise |
| --- | --- | :---: | :---: | :---: | --- |
| **Codex** | `orca orchestration` / `agent launch` | ✅ | ✅ | — | Aus lokalem Orca-Katalog erkannt; Fast folgt Client-Einstellungen |
| **Devin** | `orca orchestration` / `agent launch` | ✅ | Über Modell-ID | ✅ | Setzt `DEVIN_MODEL` automatisch per `agent.launch.before`-Hook |
| **Antigravity** | `orca orchestration` / `agent launch` | ✅ | ✅ | ✅ | Aus lokalem Orca-Katalog erkannt |
| **Claude** | `orca orchestration` / `agent launch` | ✅ | ✅ | Über Variante | Fast-Modus folgt den Claude-Client-Einstellungen |
| **Cursor** | `orca orchestration` / `agent launch` | ✅ | — | ✅ | `auto` und explizite Modell-IDs |
| **Pi** | `orca orchestration` / `agent launch` | ✅ | ✅ | ✅ | Bildet Stufe auf `--thinking` ab |
| **OpenCode** | `orca orchestration` / `agent launch` | ✅ | — | ✅ | `default` oder explizite Modell-ID |
| **MiMo Code** | `orca orchestration` / `agent launch` | — | — | — | Modell & Tempo folgen MiMo Code |

## Befehle & optionaler `/cr`-Skill

Suche in der Orca-Befehlspalette nach **ReviewDock**:
- `ReviewDock: Toggle Panel` — Seitenleisten-Panel ein-/ausblenden
- `ReviewDock: Start Workspace Review` — schreibgeschütztes Review im aktiven Projekt starten
- `ReviewDock: Cycle Review Preset` — zwischen Schnell / Ausgewogen / Gründlich wechseln
- `ReviewDock: Refresh Model Catalog` — lokale Caches und Sprache aktualisieren

Optionalen `/cr`-Skill in einer Zeile installieren (ohne das Repo zu klonen):
```bash
mkdir -p ~/.agents/skills/cr
curl -fsSL https://raw.githubusercontent.com/etheranl/reviewdock/main/skills/cr/SKILL.md -o ~/.agents/skills/cr/SKILL.md
```

## Konfiguration & Pfade

| Pfad / Variable | Zweck |
| --- | --- |
| `~/.orca/cr-models.json` | Persistente Konfiguration (Prüfer, Modelle/Stufen/Tempo, Profile, Reihenfolge, Runden-Regel). |
| `~/.orca/cr-reports/<project>/<runId>/` | Isoliertes Verzeichnis pro Lauf (`run-meta.json`, `spec-<agent>.md`, `<agent>-review.md`). |
| `REVIEWDOCK_UI_LOCALE` | Optionale Umgebungsvariable (z. B. `de`, `en`, `zh`, `ja`) für eine feste Sprache. |

## Berechtigungen & Datenschutz

Als `trusted-worker`-Plugin werden nur zwei minimale Berechtigungen benötigt:
- `workspace:read` — erkennt das fokussierte lokale Projekt für gezielte Audits.
- `workspace:write` — öffnet oder schließt die rechte Seitenleiste über die Statusleiste.

**Auf neue Terminals anwenden** bei Devin setzt lediglich `DEVIN_MODEL` bei offiziellen `devin`-Starts.

## Häufige Fragen

- **Wann nutze ich „Review starten“ vs. `/cr`?**  
  **Review starten** in der Seitenleiste startet alle gewählten Prüfer (inkl. Codex) mit einem Klick parallel. Tippe `/cr` im Projekt-Chat (mit optionalem Skill), wenn ein Koordinator eine mehrstufige **Review → Fix → Re-Verify**-Schleife steuern soll.
- **Wie ändere ich die Panel- und Berichtssprache?**  
  Englisch ist die Standardbasis; ReviewDock folgt automatisch **Orca-Einstellungen → Sprache** (alle 11 Sprachen). Nach dem Wechsel oben rechts aktualisieren.
- **Ein neu hinzugefügtes Modell erscheint noch nicht.**  
  Oben rechts auf Aktualisieren klicken (oder `ReviewDock: Refresh Model Catalog`).

## Entwicklung & Tests

```bash
orca plugin validate .          # Manifest, Berechtigungen und Assets validieren
orca plugin test .              # Vollständige isolierte Tests (inkl. Chromium-CSP-DOM)
orca plugin dev watch .         # Live-Reload in Orca
orca plugin release-entry . --json
```

## Lizenz

[MIT](../LICENSE) © [etheranl](https://github.com/etheranl)
