<div align="center">
  <img src="../assets/icon.png" alt="ReviewDock" width="88" height="88" />
  <h1>ReviewDock</h1>
  <p><strong>Lass Codex, Claude, Gemini, Devin &amp; Cursor deinen Code und deine Architektur gemeinsam in Orca prüfen — 100 % lokal.</strong></p>
  <p>
    <a href="https://orca.dev/plugins/etheranl/reviewdock"><strong>In Orca öffnen →</strong></a> ·
    <a href="../CHANGELOG.md">v1.7.0 Changelog</a> ·
    <a href="../LICENSE">MIT-Lizenz</a> ·
    <span>11 Sprachen</span>
  </p>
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
  <img src="../assets/cover.png" alt="ReviewDock v1.7.0 — Multi-Agenten-Code- & Architektur-Review-Workbench für Orca" width="100%" />
</div>

---

## Warum ReviewDock?

- **Blinde Flecken über 8 KI-Agenten aufdecken**: Parallele unabhängige Reviews mit **Codex**, **Claude**, **Antigravity (Gemini/Claude)**, **Devin**, **Cursor**, **Pi**, **OpenCode** und **MiMo Code** — plus Multi-Modell-Zusatzslots (`+`) desselben Tools mit `2x`-Konsens.
- **★ Lead Reviewer kuratiert & entfernt Rauschen**: Ein optionaler **★ Lead Reviewer** führt Duplikate auf Ursachen zusammen, priorisiert Blocker `#1/#2`, prüft Fix-Diffs ab Runde 2+, bewertet Schweregrade neu und streicht Fehlalarme oder Over-Engineering.
- **Einheitlicher Code- & Architektur-Review-Stream — Automatische Konvergenz ohne Schalter**: Jedes Review prüft **sowohl konkrete Implementierungsfehler als auch Architektur- und Designqualität** über 6 Umfänge (`Auto`, `Nicht committet`, `Letzter Commit`, `Branch`, `Gesamtes Repo` und `Aktueller Chat / Entwurf`; bei sauberem Repo oder ohne Git fällt `Auto` nahtlos auf `Aktueller Chat / Entwurf` zurück). Bei `>= 2` Prüfern führt ein gewählter **★ Lead Reviewer** direkt die Lead-Kuration aus (ohne Peer-Cross-Review); ohne Lead läuft automatisch ein **Intra-Runden-Peer-Cross-Review**. Unterstützt **Auto-Fix** (`fix-*.patch` LIFO) oder Nur-Lesen-Pause mit optionalen Notizen.
- **100 % Lokal, Null Telemetrie**: Nutzt deinen aktiven Orca-Chat weiter (0 Extra-Tabs), führt niemals Auto-Commits/Pushes aus, keine externen Server oder Proxys, passt sich automatisch an Orca Hell/Dunkel und 11 Sprachen an.

## Schnellstart in 2 Schritten

1. **In Orca installieren**: Klicke auf [**In Orca öffnen**](https://orca.dev/plugins/etheranl/reviewdock) oder führe aus:
   ```bash
   orca plugin install etheranl/reviewdock
   ```
   *(Oder in der Orca-UI: **Einstellungen → Plugins → Plugin hinzufügen → Aus Git-URL…** → `https://github.com/etheranl/reviewdock`. Vor dem Aktivieren zeigt Orca alle 5 Berechtigungen.)*
2. **Umfang & Prüfer wählen und Review starten**: Klicke auf `ReviewDock` in der Statusleiste, wähle Umfang und Prüfer (**★ Lead** für direkte Kuration oder ohne Lead für automatisches Cross-Review) und starte — Berichte, priorisierte Fundliste, `file:line`-Sprünge und rücknehmbare Patches erscheinen direkt in der Seitenleiste.

## Vorschau

<table>
  <tr>
    <td width="50%">
      <img src="../assets/screenshot-dark.png" alt="Kuratiertes Findings-Register mit Lead-Ranking, 2x-Konsens und Patch-Rücknahme" width="100%" />
      <p align="center"><strong>Kuratiertes Findings-Register &amp; Patch-Undo</strong><br/><sub>#1/#2 Lead-Rang, 2x-Konsens, Rauschfilter, Inline-Triage, Rücknahme und manuelle +1-Runde</sub></p>
    </td>
    <td width="50%">
      <img src="../assets/screenshot-lead-flow.png" alt="Lead-Reviewer-Schalter, Live-Rollen-Pipeline und Codex Fast" width="100%" />
      <p align="center"><strong>★ Lead Reviewer, Auto-Fix oben &amp; Codex Fast</strong><br/><sub>6-stufiger einheitlicher Umfang, Auto-Fix oben, kompakte macOS-Footer-Leiste, Codex-Fast-Hook und Devin-3-Stufen-Auswahl</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="../assets/screenshot-architecture.png" alt="Architektur-Cross-Review, integrierter Berichtsleser und Notiz-Fortsetzung" width="100%" />
      <p align="center"><strong>Auto-Cross-Review &amp; Notiz-Fortsetzung</strong><br/><sub>Automatisches Peer-Cross-Review ohne Lead oder direkte Lead-Kuration, Markdown-Leser und optionale Notizen</sub></p>
    </td>
    <td width="50%">
      <img src="../assets/screenshot-light.png" alt="Adaptives Orca-Hell-Theme mit Drag-to-Reorder und 11 Sprachen" width="100%" />
      <p align="center"><strong>Hell-Theme &amp; Local-First-Feinschliff</strong><br/><sub>Adaptive Orca-Theme-Tokens, 11 Sprachen, Drag-to-Reorder und Multi-Modell-(+)-Slots</sub></p>
    </td>
  </tr>
</table>

## Unterstützte Agenten

| Agent | Kanal | Modell | Denkaufwand | Tempo / Fast | Hinweise |
| --- | --- | :---: | :---: | :---: | --- |
| **Codex** | `orca orchestration` / `agent launch` | ✅ | ✅ | Terminal-CLI (`serviceTier`) | Lokaler Orca-Katalog; optionales **Fast** injiziert `-c service_tier=priority` per aktivem Terminal-Hook |
| **Devin** | `orca orchestration` / `agent launch` | ✅ | Über Modell-ID | ✅ | 3-stufige Auswahl Anbieter → Familie → Aufwand; aktiver `DEVIN_MODEL`-Hook |
| **Antigravity** | `orca orchestration` / `agent launch` | ✅ | ✅ | ✅ | Lokaler Orca-Katalog (`z1:` Zstd); unterstützt `+`-Zusatzslots |
| **Claude** | `orca orchestration` / `agent launch` | ✅ | ✅ | Über Varianten-ID | Separater Fast-Modus folgt Claude-Client-Einstellungen |
| **Cursor** | `orca orchestration` / `agent launch` | ✅ | — | ✅ | Unterstützt `auto` und explizite Modell-IDs |
| **Pi** | `orca orchestration` / `agent launch` | ✅ | ✅ | ✅ | Bildet Aufwand auf Pi `--thinking` ab |
| **OpenCode** | `orca orchestration` / `agent launch` | ✅ | — | ✅ | Nutzt `default` oder explizite Modell-ID |
| **MiMo Code** | `orca orchestration` / `agent launch` | — | — | — | Folgt MiMo-Code-Client-Einstellungen |

## Berechtigungen & lokale Sicherheit

ReviewDock läuft als Orca-`trusted-worker`-Plugin mit **5 minimalen Berechtigungen** — null Cloud-APIs, null Telemetrie, null Proxys, keine automatischen Git-Commits/Pushes:

| Berechtigung / Mechanismus | Genauer lokaler Umfang |
| --- | --- |
| `workspace:read` / `workspace:write` | Fokussierten Arbeitsbereich lesen, Seitenleiste umschalten und zu `file:line`-Funden im Editor springen. |
| `agent:read` / `agent:launch` / `terminal:send` | Aktiven Orca-Chat/Terminal wiederverwenden (0 Extra-Tabs), Prüfer parallel starten und Stoppsignale senden. |
| Begrenzte `agent.launch.before`-Hooks | Injiziert Codex `-c service_tier=priority` (nur Terminal-CLI) oder Devin `DEVIN_MODEL` **ausschließlich während eines aktiven ReviewDock-Laufs** in diesem Workspace — ändert niemals `~/.codex/config.toml` oder fremde Sitzungen. |
| Umkehrbare Patches & Bot-Home-Schutz | Isolierte `fix-origin.patch` / `fix-reviewer-<slot>.patch` für LIFO **Rückgängig / Erneut anwenden**; Orca-Bot-Chats laufen strikt 1-Runden-Nur-Lesen (`bot-home-readonly`) zum Schutz von `SOUL.md`, `MEMORY.md` und `bot.json`. |
| Optionales automatisches Schließen | Standardmäßig aktiv: gibt fertige Sub-Prüfer frei, entfernt ReviewDock-Devin-CLI-Temp-Sitzungen (`rm --force`) und archiviert Codex-Prüfsitzungen wiederherstellbar (`codex archive`) anhand lokaler Nur-Lesen-Fingerabdrücke (`sessions.db`, `~/.codex/sessions`). Schont stets Haupt-/Nutzer-Chats; deaktivieren sendet `--keep-open`. |

## Optional: `/cr`-Chat-Skill

Für mehrstufige Reviews per `/cr` im Projekt-Chat lässt sich der englische Skill auf `v1.7.0` gepinnt installieren:

```bash
mkdir -p ~/.agents/skills/cr
curl -fsSL https://raw.githubusercontent.com/etheranl/reviewdock/v1.7.0/skills/cr/SKILL.md -o ~/.agents/skills/cr/SKILL.md
```

<details>
<summary><strong>Vollständige Referenz, Befehle &amp; Dateipfade</strong></summary>

- **Worktree-Profile (`workspaceProfiles`)**: 3-stufige Vererbung in `~/.orca/cr-models.json` (`.lock` + SHA-256-CAS).
- **6-Stufen-Umfang, Auto-Fix oben &amp; kompakte macOS-Footer-Leiste**: `Auto` (fällt bei sauberem Repo auf `Aktueller Chat / Entwurf` zurück), `Nicht committet`, `Letzter Commit`, `Branch`, `Full repo` und `Aktueller Chat / Entwurf`; `findings-ledger.json` (`RD-NNN`); `>= 2` Prüfer mit Lead führen direkte Kuration, ohne Lead automatisches Peer-Cross-Review aus; **Auto-Fix** steht im Leerlauf und bei Fortsetzungen ganz oben mit kompakter macOS-Aktionsleiste, `owner-notes.md` (`0o600`) und **Nur fehlende wiederholen**.
- **Stopp-Konvergenz & lokale Nur-Lesen-Caches**: **Stopp** schließt unterbrochene Läufe stets als `STOPPED` ab. Zur Modellerkennung liest ReviewDock lokal schreibgeschützt `agent-model-catalog.db`, `profile-state.db`, `acp-messages` und `devin models list`; `DEVIN_MODEL` gilt für `devin acp`-Starts während aktiver Läufe (sofern kein explizites `--model` übergeben wurde).
- **Befehle**: `ReviewDock: Toggle Panel`, `ReviewDock: Start Workspace Review`, `ReviewDock: Refresh Model Catalog`; Umgebungsvariable `REVIEWDOCK_UI_LOCALE`.

</details>

## Lizenz

[MIT](../LICENSE) © [etheranl](https://github.com/etheranl)
