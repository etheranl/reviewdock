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
    <a href="../CHANGELOG.md">Änderungsprotokoll</a> ·
    <a href="../LICENSE">MIT-Lizenz</a>
  </p>
  <img src="../assets/cover.png" alt="ReviewDock Titelbild" width="100%" />
</div>

---

**ReviewDock** ist eine *Local-First*-Seitenleisten- und Statusleisten-Workbench für [Orca](https://orca.dev), die Multi-Agent-Code-Reviews in einen klaren, wiederholbaren Workflow verwandelt. Wähle 1–N Prüfer aus 8 KI-Agenten, konfiguriere Modelle und Reasoning-Stufen zentral, setze ein Runden-Qualitätsgate durch und starte parallele schreibgeschützte Audits direkt im fokussierten Workspace — ohne externe Netzwerkaufrufe, ohne Proxys und vollständig abgestimmt auf Orcas native UI-Sprachen und Themes.

## Schnellstart

1. **ReviewDock installieren**:
   ```bash
   orca plugin install etheranl/reviewdock
   ```
   *(Vor dem Aktivieren eines Code-Plugins zeigt Orca exakt alle angeforderten Berechtigungen sowie den `--approve <fingerprint>`-Befehl zur Bestätigung an.)*
2. **Panel öffnen**: Klicke in Orcas Statusleiste auf `ReviewDock` (oder starte `ReviewDock: Toggle Panel` in der Befehlspalette).
3. **Review-Setup wählen**: Wähle ein Profil (`Schnell` / `Ausgewogen` / `Gründlich`) oder passe Modelle, Reasoning-Stufe und ausgewählte Prüfer individuell an.
4. **Review starten**:
   - Klicke auf **Review starten** für ein sofortiges, schreibgeschütztes Einzelrunden-Audit des aktiven Workspace.
   - Klicke auf **/cr kopieren** und füge den Befehl im Projekt-Chat ein (mit installiertem [`skills/cr/SKILL.md`](../skills/cr/SKILL.md)), um eine vollständige mehrstufige **Review → Fix → Re-Verify**-Schleife inklusive Codex-Koordinator-Sitzungen auszuführen.

## Hauptfunktionen

- **Gemeinsames Review mit Mehrfachauswahl**: Nutze einen einzelnen Primärprüfer oder kombiniere 2–3+ Agenten parallel (z. B. Codex + Antigravity + Devin) auf exakt demselben Diff, mit isolierten persistenten Markdown-Berichten unter `~/.orca/cr-reports/`.
- **8 KI-Agenten mit lokaler Katalogerkennung**:
  - Unterstützt **Codex**, **Devin** (dreistufige Auswahl Anbieter → Modellfamilie → Reasoning-Stufe, Einzelmodell ohne Fusion sowie optionaler Hook **Auf neue Terminals anwenden** via `DEVIN_MODEL`), **Antigravity**, **Cursor**, **Claude**, **Pi**, **MiMo Code** und **OpenCode**.
  - Liest lokale Orca- (`agent-model-catalog.db`) und Devin-Desktop-Caches automatisch unter macOS, Linux und Windows mit integriertem Fallback und Ein-Klick-Aktualisierung.
- **Folgt Orcas nativer Sprache (11 Sprachen)**:
  - Erkennt automatisch `uiLanguage` (`en`, `zh`, `zh-Hant`, `ko`, `ja`, `es`, `fr`, `pt`, `ru`, `tr`, `de`) aus Orcas Profilstatus und lokalisiert Seitenleiste sowie Statusleisten-Tooltip ohne Sprachmischung.
  - Fällt bei `system` auf die Systemsprache zurück und unterstützt `REVIEWDOCK_UI_LOCALE=<locale>` zum manuellen Überschreiben.
- **Profile & präzise native Oberfläche**:
  - Ein-Klick-Profile **Schnell**, **Ausgewogen** und **Gründlich** synchronisieren alle 8 Agenten und behalten benutzerdefinierte Profile in `~/.orca/cr-models.json` bei.
  - Ziehe Kartenkopfzeilen per Drag-and-Drop (oder nutze `↑` / `↓` / `←` / `→` am Griff), um Agenten neu zu ordnen und zwischen **Primäre Agenten** und **Weitere Agenten** zu verschieben.
  - Native Anpassung an Orcas helle/dunkle `--orca-*`-Tokens, `prefers-reduced-motion` und `prefers-reduced-transparency`.
- **Max.-Runden-Qualitätsgate**:
  - Konfiguriere `maxRounds` (`1–20`) und schalte **Am Limit freigeben** unabhängig um.
  - Ungelöste **Medium / High**-Befunde blockieren immer. Ist das Limit ohne Medium/High erreicht, listet die aktivierte Freigabe Low-Hinweise ohne Blockierung auf; deaktiviert erfordern auch Low-Hinweise eine Freigabe oder Behebung.
- **Local-First-Sicherheit & Zuverlässigkeit**:
  - **Strikte Workspace-Isolation**: prüft Workspace-Identität und Realpath-/Symlink-Grenzen, blockiert `/`, `$HOME`, `/tmp`, `/var/folders` und Bot-Homes (unterstützt Git-Worktrees und Nicht-Git-Ordner).
  - **Idempotentes Startregister & kollisionsfreie Berichte**: verfolgt den Startstatus je Agent ohne doppelte Starts bei Wiederholungen und speichert jeden Lauf in einem eigenen Verzeichnis.
  - **Fail-Closed-Konfiguration**: schreibt `~/.orca/cr-models.json` mit exklusiver `.lock`-Datei, SHA-256-Prüfung und atomarem Umbenennen; beschädigte Dateien werden nie stillschweigend überschrieben.
  - **100 % offline & proxyfrei**: keine externen CDNs, keine Telemetrie, keine `*_BASE_URL`- oder OAuth-Injektion.

## Unterstützte Agenten & Startfunktionen

| Agent | Direkter Startkanal | Modell | Reasoning | Tempo | Hinweise |
| --- | --- | :---: | :---: | :---: | --- |
| **Codex** | Chat-`/cr`-Sitzung | ✅ | ✅ | — | Läuft als Koordinator-Sitzung im Projekt-Chat; Panel bietet `/cr kopieren` |
| **Devin** | Kontrollierte `devin -p`-CLI | ✅ | Über Modell-ID | ✅ | Bewahrt Workspace-Vertrauen; optionaler `DEVIN_MODEL`-Hook |
| **Antigravity** | `orca agent launch` | ✅ | ✅ | ✅ | Aus lokalem Orca-Katalog erkannt |
| **Claude** | `orca agent launch` | ✅ | ✅ | Über Variante | Eigenständiger Fast-Modus folgt den Claude-Client-Einstellungen |
| **Cursor** | `orca agent launch` | ✅ | — | ✅ | Unterstützt `auto` und explizite Modell-IDs |
| **Pi** | `orca agent launch` | ✅ | ✅ | ✅ | Bildet Stufe auf Pi `--thinking` ab |
| **OpenCode** | `orca agent launch` | ✅ | — | ✅ | Nutzt `default` oder explizite Modell-ID |
| **MiMo Code** | `orca agent launch` | — | — | — | Modell & Tempo folgen den MiMo-Code-Einstellungen |

## Befehle & optionaler `/cr`-Skill

Öffne die Orca-Befehlspalette und suche nach **ReviewDock**:
- `ReviewDock: Toggle Panel` — Seitenleisten-Panel ein-/ausblenden (auch per Klick auf die Statusleiste)
- `ReviewDock: Start Workspace Review` — schreibgeschütztes Review im fokussierten Workspace starten
- `ReviewDock: Cycle Review Preset` — zwischen Schnell / Ausgewogen / Gründlich wechseln
- `ReviewDock: Refresh Model Catalog` — lokale Orca-/Devin-Modellcaches und Sprache neu einlesen

Für mehrstufige `/cr`-Chat-Orchestrierung:
```bash
mkdir -p ~/.agents/skills/cr
cp skills/cr/SKILL.md ~/.agents/skills/cr/SKILL.md
```

## Konfiguration & Dateipfade

| Pfad / Variable | Zweck |
| --- | --- |
| `~/.orca/cr-models.json` | Persistente ReviewDock-Konfiguration (Prüfer, Modelle/Stufen/Tempo, Profile, Reihenfolge und Runden-Regel). |
| `~/.orca/cr-reports/<project>/<runId>/` | Isoliertes Verzeichnis pro Lauf (`run-meta.json`, `spec-<agent>.md` und `<agent>-review.md`). |
| `REVIEWDOCK_UI_LOCALE` | Optionale Umgebungsvariable (z. B. `de`, `en`, `zh`, `ja`, `ko`) für eine feste Sprache. |

## Berechtigungen & Datenschutz

ReviewDock läuft als Orca-`trusted-worker`-Plugin und fordert nur zwei minimale Berechtigungen an:
- `workspace:read` — liest die fokussierte Workspace-Identität und lokale Projektliste, damit Reviews exakt im aktiven Projekt laufen.
- `workspace:write` — blendet Orcas rechte Seitenleiste beim Klick auf die Statusleiste ein oder aus.

Das Aktivieren von **Auf neue Terminals anwenden** in der Devin-Karte setzt lediglich `DEVIN_MODEL` bei offiziellen `devin`-Starts und verändert weder globale Agentenkonfigurationen noch Proxys.

## Häufige Fragen

- **Warum bittet Codex darum, `/cr` im Projekt-Chat einzufügen?**  
  Codex-Reviews laufen in einer Koordinator-Chat-Sitzung, damit Korrekturen, erneute Prüfungen und der Verlauf am Projekt bleiben. ReviewDock bereitet den Lauf vor und kopiert den genauen Befehl mit einem Klick.
- **Wie ändere ich die Panel-Sprache?**  
  ReviewDock folgt automatisch **Orca-Einstellungen → Sprache** in allen 11 integrierten Sprachen. Nach dem Wechsel genügt ein Klick auf das Aktualisieren-Symbol oben rechts (oder ein erneutes Öffnen des Panels).
- **Ein neu installiertes Modell in Orca oder Devin erscheint noch nicht.**  
  Klicke oben rechts auf Aktualisieren (oder führe `ReviewDock: Refresh Model Catalog` aus).

## Screenshots

<p align="center">
  <img src="../assets/screenshot-dark.png" alt="ReviewDock Dunkles Theme" width="49%" />
  <img src="../assets/screenshot-light.png" alt="ReviewDock Helles Theme" width="49%" />
</p>

## Entwicklung & Tests

```bash
# Manifest, Berechtigungen, Icons, Cover und Screenshots validieren
orca plugin validate .

# Vollständige isolierte Testsuite ausführen (inkl. echter Chromium-CSP-Tests)
orca plugin test .

# Live-Reload in Orca während der Entwicklung
orca plugin dev watch .

# Katalog-Release-Eintrag aus HEAD erzeugen
orca plugin release-entry . --json
```

## Lizenz

[MIT](../LICENSE) © [etheranl](https://github.com/etheranl)
