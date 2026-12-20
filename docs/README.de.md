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
- **Projekt- / Worktree-unabhängige Profile (`workspaceProfiles`)**: Speichert Prüfer, Modelle/Stufen/Tempo, Profile, Review-Regeln und Worktree-Fokus automatisch pro Worktree zentral in `~/.orca/cr-models.json` (ohne Ziel-Git-Repos zu verschmutzen). 3-stufige Auflösung (**aktuelles Worktree → jüngstes Sibling-Worktree desselben Repos (rein schreibgeschützt bis zur Bearbeitung/Ausführung) → globaler Standard**) mit kompakter Profilleiste für **Als Standard** und **Zurücksetzen**.
- **2-Modus-Umschalter (`Code` / `Architektur`)**: Wechsle nahtlos zwischen **Code**-Review und **Architektur**- & Design-Review (pro Worktree mit 3-stufiger Vererbung gespeichert). Im **Architektur**-Modus blockiert ein sauberer Git-Arbeitsbaum niemals, ein wiederverwendeter Chat-Koordinator destilliert Vorschläge in `<reportDir>/proposal-brief.md`, und **beide Schalter (`autoFix` und `fixWithReviewer`) werden unterstützt** (zielabhängige Anpassung: Code/Doku-Änderungen mit LIFO-Undo-fähigem `fix-*.patch` in Code-Repos bzw. Überarbeitung von `proposal-brief.md` / `round-<r>/revised-proposal.md` bei reinen Gesprächskonzepten; nur `bot-home-readonly` bleibt streng 1-rundig schreibgeschützt).
- **Unterstützung für den Orca-Bots-Bereich**: Starte ReviewDock direkt aus einem Orca-Bot-Chat, um ohne zusätzliche Zielauswahl die **aktuelle Unterhaltung** zu prüfen (`bot-home-readonly`, strikt einrundig und schreibgeschützt; verdichtet den Gesprächskontext in `proposal-brief.md` und schützt `SOUL.md`, `MEMORY.md`, `bot.json` sowie alle Bot-Home-Dateien).
- **5-stufiger Prüfumfang & Live-Vorschau**: Wähle **Auto** (Standard), **Uncommittet**, **Branch**, **Letzter Commit** oder **Gesamtes Repo** (`Full repo`) inklusive Live-Vorschau von Prüfbereich und Korrektur-Zuständigkeit. Smart-**Auto** prüft auf einem sauberen `main` einheitlich `HEAD~1..HEAD`; **Full repo** auditiert Git- und Nicht-Git-Ordner vollständig und überspringt automatisch `.gitignore`, Abhängigkeiten, Build-Caches und Binärdateien.
- **Integrierter Orca-Markdown-Berichtsleser**: Klicke auf **Zusammenfassung**, **Berichte** oder einen fertigen Reviewer, um `review-summary.md`, Einzelberichte, Fix-Berichte und `HISTORY.md` per Tabs und klickbaren `file:line`-Sprüngen direkt im Panel zu lesen.
- **Einzelbefund-Ledger (`findings-ledger.json`), stabile `RD-NNN`-IDs & Panel-Triage**: parst strukturierte `reviewdock-findings`-JSON-Blöcke (mit optionalem `evidence` und Markdown-Fallback), vergibt über `<reportDir>/findings-ledger.json` und das synchrone Skript `<reportDir>/prepare-triage.mjs` rundenübergreifend stabile IDs (`RD-001`, …), kennzeichnet Blocker ohne Nachweis (**Ohne Nachweis**), führt drei orthogonale Zustände (`validity`, `disposition`, `verification`) samt Konsens-Badge (`2x`) und erlaubt neben dem Klick-Sprung zu `file:line` die direkte Einzeltriage (**Beheben / Verwerfen / Risiko akzept.** mit optionalem Grund).
- **Optionale Lead-Reviewer-Vollkuration & kompaktes Live-Rollen-Diagramm**: Bestimme auf jeder ausgewählten Prüferkarte (inkl. Zusatz-Slots wie `codex__2`) einen optionalen einzelnen **Lead Reviewer** (`★ Lead`, Worktree-spezifisch mit 3-stufiger Vererbung gespeichert; wird beim Abwählen/Entfernen automatisch gelöscht; bei Einzelprüfer automatisch übersprungen), begleitet von einem ultrakompakten Live-Pipeline-Streifen (`Prüfer → [★ Lead →] Fix / Nur Lesen`) im Panel. Der Lead nimmt regulär am unabhängigen Runde-1-Review (strikte O8-Isolation) und am Cross-Review teil und führt danach eine **streng schreibgeschützte Lead-Kuration & Endbestätigung** durch (bevorzugte Sitzungs-Wiederverwendung mit Modell-/Hook-treuem Fallback): Er **führt Duplikate/Symptome zusammen** (`merged`/`mergedInto` mit Quellenübernahme und Fail-Closed-Zyklus-/Zielprüfung), **priorisiert die Ausführungsreihenfolge** (`#1`, `#2`, … in Ledger, Zusammenfassung, Panel und Fix-Queues), **verifiziert am echten Quellcode** (inkl. Prüfung der `git diff`- / `fix-*.patch`-Änderungen ab Runde 2 auf unangemessene Fixes), **bewertet Schweregrade neu** (sowohl Hochstufungen in als auch Herabstufungen aus dem Auto-Fix mit erhaltenem `originalSeverity`) und **verwirft Fehlalarme sowie unangemessene, überkonstruierte oder außerhalb des Umfangs liegende Vorschläge** (`rejectionCategory`), fail-closed als `INCOMPLETE` bei fehlendem/ungültigem Block; im Architektur-Modus liefert er eine konsolidierte, priorisierte **vom Lead bestätigte finale Architektur-Optimierungsempfehlung** inkl. Abschnitt **Abgelehnte / verworfene Vorschläge**.
- **Parallele Multi-Modell-Slots pro Tool (`+`-Kopien)**: Klicke auf `+` auf einer Agentenkarte, um Worktree-eigene Zusatz-Slots (`<agent>__2`, bis zu 4 Instanzen pro Tool / 12 Zusatz-Slots insgesamt) anzulegen — etwa **Antigravity** parallel mit **Claude Opus** und **Gemini** inklusive eigener Modelle/Stufen/Tempo, separater Berichte (`<slotId>-review.md`) und modellübergreifendem `2x`-Konsens. Mehrere Devin-Slots mit unterschiedlichen Modellen starten automatisch seriell, um `DEVIN_MODEL`-Überschneidungen auszuschließen.
- **8 KI-Agenten, lokale Live-Katalogerkennung (`z1:`-Zstd + Devin-Fallback)**: unterstützt **Codex**, **Devin** (dreistufige Auswahl ohne Fusion, optionaler `DEVIN_MODEL`-Hook, Devin-Desktop-Cache mit `orca-cache`-Fallback), **Antigravity**, **Cursor**, **Claude**, **Pi**, **MiMo Code** und **OpenCode** — inklusive transparenter Dekodierung moderner `z1:`-Zstd-Zeilen in Orcas `agent-model-catalog.db` auf macOS, Linux und Windows.
- **Englisch als Basis, folgt allen 11 Orca-Sprachen**: nutzt Englisch als Standardbasis und passt Panel, Statusleiste, Befehle und erzeugte Berichtssprache automatisch an Orcas `uiLanguage` (`en`, `zh`, `zh-Hant`, `ko`, `ja`, `es`, `fr`, `pt`, `ru`, `tr`, `de`) an (`REVIEWDOCK_UI_LOCALE` unterstützt).
- **Deterministisches Qualitätsgate, Verifikation, Abdeckung & Ein-Klick-Freigabe**: `maxRounds` (`1–5` im Panel-Stepper; gespeicherte Werte bis `20` bleiben wirksam) und **Nur-Low automatisch freigeben** (für jede Runde gültig) unabhängig konfigurierbar. Ungelöste **Medium / High**-Befunde blockieren immer; nicht parsbare Berichte sowie Runde-2+-Berichte ohne erforderlichen `reviewdock-verification`-Block schließen fail-closed als `INCOMPLETE` ab (`unparsedReport` / `missingVerification`, ohne den Konvergenz-Schutzschalter fälschlich auszulösen); **Full repo**-Prüfungen verfolgen `reviewdock-coverage` und deckeln unvollständige Abdeckung auf `PASS_WITH_NOTES`; verworfene (`skipped`) oder strittige Blocker landen bei `NEEDS_SIGN_OFF` (Rücknahme erfordert geprüften Nachweis) mit direkter **Freigeben**-Leiste; Benutzertriage schließt unter Beibehaltung aller Gründe als `PASS_WITH_NOTES` ab; Regressions-Zusammenfassungen zeigen den Fortschritt `n / N`, gemeldete/einzigartig bestätigte Befunde je Prüfer sowie den Einzelprüfer-Hinweis (`review-summary.md` ist die einzige verbindliche Urteilsquelle).
- **Manuelles Fortsetzen — Schreibfähiges `+1` Beheben & Prüfen UND Nur-Lesen-Folgerunde mit Notizen (beide Modi)**:
  - **Auto-Fix aktiv (`autoFix = true`, Code & Architektur)**: ReviewDock stoppt bei `maxRounds` weiterhin automatisch hart. Verbleiben umsetzbare High/Medium-Blocker (außer `bot-home-readonly`), erweitert **Beheben & prüfen (+1)** (`cr.continueFixAndReReview`) ausschließlich das `maxRounds` dieses Laufs in `run-meta.json` um `+1` (ohne `~/.orca/cr-models.json` zu ändern), behält `runDir`, `findings-ledger.json` und frühere `fix-*.patch`-Dateien bei und führt genau einen Zyklus in `round-<N+1>/` aus.
  - **Auto-Fix aus (`autoFix = false`, Code & Architektur)**: Nach jeder Nur-Lesen-Runde pausiert ReviewDock ohne Dateiänderungen und bietet ein optionales **Notizfeld** + **Weiter zu Runde `r+1`** (`cr.continueNextRound`). Es lässt `~/.orca/cr-models.json` unangetastet, speichert optionale Notizen (`<= 16 KiB`) sicher in `round-<r+1>/owner-notes.md` (`0o600`, niemals in Shell-Befehle interpoliert), aktualisiert den Arbeitsbaum-Snapshot (inkl. manueller Änderungen), bewahrt das Ledger und startet Runde `r+1` schreibgeschützt (beliebig wiederholbar).
- **Nur fehlende Prüfer wiederholen & Sofort-Abschluss beim Überspringen**: Endet eine Runde mit `INCOMPLETE` oder `STOPPED`, übernimmt **Fehlende wiederholen (n)** gültige Berichte derselben Runde (inkl. `proposal-brief.md`, Runde-2+-Konvergenzkontext, ursprünglicher Laufzeiten und Benutzertriage) schreibgeschützt in einen neuen Lauf und startet **nur** fehlgeschlagene, fehlende, unlesbare, unvollständig verifizierte oder umkonfigurierte Slots neu — mit kompaktem **Alle wiederholen**, **Übernommen**-Markierung, automatischem Voll-Neustart bei Code-Änderungen und sitzungsfreiem **Gültige abschließen**, sobald fehlgeschlagene Prüfer abgewählt werden.
- **Einheitliches Einzelrunden-Architekturmodell (`1 Runde = Unabhängig + Peer-Cross-Review + Lead`)**: Innerhalb **EINER Runde `r`** durchlaufen Architektur-Läufe mit 2+ Prüfern **Teilphase `r.1` paralleles unabhängiges Review** (O8-Isolation) → **Teilphase `r.2` paralleles rundeninternes Peer-Cross-Review** (`<slotId>-cross-review.md`, bevorzugte Sitzungs-Wiederverwendung — verbraucht keine Runde 2!) → **Teilphase `r.3` Lead-Kuration & Entscheidung** (Einzelprüfer überspringen `r.2`/`r.3`). Mit `autoFix = true` werden genehmigte Änderungen angewendet und in Runde `r+1` vollständig nachgeprüft; mit `autoFix = false` pausiert der Lauf nach Runde `r` zur Prüfung und optionalen Fortsetzung (ältere v1.6.2-Läufe bleiben 100 % lesbar).
- **Getrennte Fix-Schalter, Live-Vorschau, Anti-Ping-Pong-Schutz & rollenbenanntes Patch-Rückgängig**:
  - **Auto-Fix & Nachprüfung** (bei Neuinstallation standardmäßig **an**; bestehende Konfigurationen mit explizitem `false` bleiben bei Migration schreibgeschützt): erlaubt **ausschließlich der wiederverwendeten Original-Konversation** minimale Korrekturen in Git-Workspaces, während alle Hintergrund-Prüfer schreibgeschützt bleiben. Ohne wiederverwendbare Konversation oder ohne Git erfolgt ein sauberer Fallback auf reines Lesen (nie heimliche Prüfer-Edits), angezeigt durch eine Live-Vorschau direkt unter den Schaltern.
  - Unter-Schalter **Fix durch Prüfer erlauben** (standardmäßig **aus**; deaktiviert bei ausgeschaltetem Hauptschalter unter Beibehaltung des gespeicherten Zustands): führt bei `>= 2` Prüfern zuerst ein paralleles Nur-Lese-Audit aus und lässt danach nur Prüfer mit bestätigten High/Medium-Blockern strikt **sequenziell** ihre eigenen Befunde beheben (Konsens-Befunde gehören nur dem ersten Melder; jeder Fix-Slot speichert ein isoliertes `fix-reviewer-<slotId>.patch`) vor der Regressionsprüfung in Runde 2+; bei einem einzelnen Prüfer ist direkter Selbst-Fix mit dem Hinweis **„Fix wurde nicht unabhängig nachgeprüft“** zulässig.
  - Kein automatisches `git commit`, `push` oder Branch-Wechsel. Nur objektive **High / Medium**-Befunde lösen Fixes aus, ab Runde 2 greift strikte Regressionsprüfung samt Oszillations-/Nicht-Konvergenz-Unterbrechung (`Pausiert · entscheiden`); **Rückgängig / Wiederholen** nutzt rollenbenannte Snapshots (`fix-origin.patch` / `fix-reviewer-<agent>.patch`, kompatibel zu `fix-<agent>.patch`).
- **Sofortige Stopp-Konvergenz, Worker-Freigabe & strikte native Sitzungsbereinigung**: **Stoppen** verkettet `orca orchestration worker-stop` + `worker-release` (sowie `--interrupt` für fokussierte Terminal-Koordinatoren), konvergiert zeitlich begrenzt, sichert Teil-Patches für Rückgängig und schließt abgebrochene Berichte immer mit `STOPPED` ab (nie fälschlich `PASS`). Ist **Sub-Reviews automatisch schließen** aktiv (Standard), werden fertige Worker freigegeben und nur bei striktem Multi-Faktor-Fingerabdruck (`spec-<agent>.md`, `taskId` oder Nicht-Koordinator-UUID) bereinigt — **Devin** löscht temporäre Review-Sitzungen (`rm --force`), **Codex** archiviert ausschließlich wiederherstellbar (`codex archive <uuid>`), und Koordinator-/Nutzer-Chats bleiben bedingungslos geschützt. Deaktiviert wird `--keep-open` übergeben und jede Bereinigung übersprungen.
- **Kompakte persistente Review-Historie**: speichert `review-summary.md`, `LATEST-SUMMARY.md` sowie eine fortlaufende 50-Läufe-`HISTORY.md` unter `~/.orca/cr-reports/` (ohne den Git-Arbeitsbaum zu verändern), damit kein Kontext verloren geht.
- **Native UI & Local-First-Sicherheit**: Orcas helle/dunkle `--orca-*`-Tokens, Drag-and-Drop- und Tastatursortierung (`↑`/`↓`/`←`/`→`), strikte Workspace-Isolation, idempotente Startverfolgung und Fail-Closed-Speicherung per `.lock` + SHA-256 in `~/.orca/cr-models.json`. Keine CDNs, keine Telemetrie, keine Proxys.

## Screenshots

<p align="center">
  <img src="../assets/screenshot-dark.png" alt="ReviewDock Dunkles Theme" width="49%" />
  <img src="../assets/screenshot-light.png" alt="ReviewDock Helles Theme" width="49%" />
</p>

## Unterstützte Agenten & Startfunktionen

| Agent | Direkter Kanal | Modell | Reasoning | Tempo | Hinweise |
| --- | --- | :---: | :---: | :---: | --- |
| **Codex** | `orca orchestration` / `agent launch` | ✅ | ✅ | Terminal-CLI (`serviceTier`) | Aus lokalem Orca-Katalog erkannt; Fast injiziert `-c service_tier=priority` per `agent.launch.before` für Terminal-CLI-Starts (nativer Chat folgt Client-Einstellungen) |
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
- `ReviewDock: Refresh Model Catalog` — lokale Caches und Sprache aktualisieren

Optionalen `/cr`-Skill in einer Zeile installieren (ohne das Repo zu klonen):
```bash
mkdir -p ~/.agents/skills/cr
curl -fsSL https://raw.githubusercontent.com/etheranl/reviewdock/v1.6.2/skills/cr/SKILL.md -o ~/.agents/skills/cr/SKILL.md
```

## Konfiguration & Pfade

| Pfad / Variable | Zweck |
| --- | --- |
| `~/.orca/cr-models.json` | Persistente Konfiguration (globale Standards, worktree-spezifische `workspaceProfiles` inkl. `leadReviewer`, `extraSlots` & Fokus, Modelle/Stufen/Tempo, Profile, Reihenfolge, Runden- & Fix-Regeln). |
| `~/.orca/cr-reports/<project>/<runId>/` | Isoliertes Verzeichnis pro Lauf (`run-meta.json`, Befund-Ledger `findings-ledger.json`, synchrones Skript `prepare-triage.mjs`, `spec-<slotId>.md`, `<slotId>-review.md`, `review-summary.md` sowie rollenbenannte Rollback-Patches `fix-origin.patch` / `fix-reviewer-<slotId>.patch`, kompatibel zu `fix-<agent>.patch`). |
| `~/.orca/cr-reports/<project>/HISTORY.md` | Idempotentes 50-Läufe-Journal neben `LATEST-SUMMARY.md` (verändert nie dein Git-Repository). |
| `REVIEWDOCK_UI_LOCALE` | Optionale Umgebungsvariable (z. B. `de`, `en`, `zh`, `ja`) für eine feste Sprache. |

## Berechtigungen & Datenschutz

ReviewDock läuft als Orca-`trusted-worker`-Plugin und deklariert fünf Berechtigungen in `orca-plugin.json`:
- `workspace:read` — liest die Identität des fokussierten Workspaces sowie die lokale Workspace-Liste, damit Reviews exakt das Zielprojekt treffen.
- `workspace:write` — öffnet oder schließt die rechte Orca-Seitenleiste über die Statusleiste und führt UI-Aktionen wie das Springen zu Befunden im Editor aus.
- `agent:read` — fragt aktive Agenten und Konversationen im Workspace ab, um deinen bestehenden Chat wiederzuverwenden und den Review-Fortschritt zu verfolgen.
- `agent:launch` — startet Koordinator-Sitzungen oder Prüfer-Agenten nativ über Orca.
- `terminal:send` — sendet Review-Anweisungen und Stoppsignale an wiederverwendbare laufende Agenten-Terminals oder Chats.

### Unter-Review-Sitzungen automatisch schließen (standardmäßig aktiv)
- Wenn aktiviert, gibt ReviewDock abgeschlossene Unter-Prüfer frei, **löscht** passende ReviewDock-Devin-CLI-Sitzungen **dauerhaft** (`devin rm --force`) und **archiviert** passende Codex-Sitzungen wiederherstellbar (`codex archive`, ruft niemals `delete` auf).
- Um ausschließlich selbst gestartete ReviewDock-Unter-Prüfer zu treffen (strikt über Worker-exklusive Fingerabdrücke: `spec-<slotId>.md`, `taskId` und Worker-Sitzungs-UUID, niemals über normale Berichtsverzeichnisse oder Berichtspfade), liest das Plugin **lokal und schreibgeschützt** Devins `sessions.db` (Chattext) sowie Codex-Rollout-Dateien unter `~/.codex/sessions`. Es werden keinerlei Daten hochgeladen; der Koordinator-Chat und unabhängige Benutzersitzungen bleiben stets erhalten. Das Deaktivieren übergibt `--keep-open` und überspringt jede Bereinigung.

### Lokale schreibgeschützte Caches & Zustandsdateien
- Für die Modellauswahl und die Fokus-Eindeutigkeit bei mehreren Chats liest ReviewDock lokal schreibgeschützt Orcas `agent-model-catalog.db`, Orcas `profile-state.db` (extrahiert per SQLite `json_extract` nur `uiLanguage` und die für den Multi-Chat-Fokus benötigten `workspaceSession`-Felder für aktive Tabs), Devin Desktops `acp-messages`-Metadaten sowie die lokale Ausgabe von `devin models list`, falls kein Desktop-Cache vorhanden ist. Keine versteckten Netzwerkzugriffe, keine Telemetrie, keine Proxys.

### Start-Hooks (`agent.launch.before`: `DEVIN_MODEL` & Codex `-c service_tier`)
- **Codex `Fast` (`serviceTier`)-Terminal-Hook**: Wenn ein Codex-Slot für ein Modell mit `serviceTier` **Fast** (standardmäßig aus) aktiviert, injiziert ReviewDock `-c service_tier=priority` (oder das deklarierte Tier) **nur während eines aktiven ReviewDock-Reviews in diesem Workspace** in den Codex-CLI-Befehl. Reguläre Nicht-ReviewDock-Starts und `~/.codex/config.toml` bleiben unberührt; der Hook gilt ausschließlich für **Terminal-CLI**-Starts (native Orca-Chat-Sitzungen rufen `agent.launch.before` nicht auf).
- **Devin `DEVIN_MODEL` — Auf neue Terminals anwenden aus (Standard, `devinLaunchHook: false`)**: ReviewDock setzt das gewählte `DEVIN_MODEL` für von ReviewDock gestartete Devin-Reviews sowie für Devin-Starts in einem Workspace, **während dort ein aktives ReviewDock-Devin-Review läuft** (da Orca `devin acp` startet und Prompts erst später über ACP sendet, sodass die Kommandozeile allein nicht zur Unterscheidung ausreicht). Starts mit explizitem `--model` oder Verweis auf eine fremde Spec-Datei bleiben unangetastet.
- **Devin `DEVIN_MODEL` — Auf neue Terminals anwenden an (`devinLaunchHook: true`)**: setzt `DEVIN_MODEL` bei allen offiziellen `devin`-Starts in diesem Workspace ohne explizites `--model`; ändert niemals globale Agenten-Konfigurationen und injiziert keine Proxys. **Veraltet**: Dieser Schalter wird in einer künftigen Version entfernt; Konfigurationen, die ihn bereits aktiviert haben, funktionieren bis dahin weiter.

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
