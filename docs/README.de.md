<div align="center">
  <img src="../assets/icon.png" alt="ReviewDock" width="88" height="88" />
  <h1>ReviewDock</h1>
  <p><strong>Führe Codex, Claude, Gemini, Devin &amp; Cursor gemeinsam in Orca für Code- und Plan-Reviews aus — echte Bugs finden, Fix-Pläne abstimmen, umkehrbare Patches anwenden, 100 % lokal.</strong></p>
  <p>
    <a href="https://orca.dev/plugins/etheranl/reviewdock"><strong>In Orca öffnen →</strong></a> ·
    <a href="../CHANGELOG.md">v2.2.0 Changelog</a> ·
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
  <img src="../assets/cover.png" alt="ReviewDock v2.1.1 — Multi-Agenten-Code- & Plan-Reviews in Orca mit Fix-Plan-Freigabe und Patch-Undo" width="100%" />
</div>

---

## Warum ReviewDock?

- **Blinde Flecken über 8 KI-Agenten aufdecken**: Parallele unabhängige Reviews mit **Codex**, **Claude**, **Antigravity (Gemini/Claude)**, **Devin**, **Cursor**, **Pi**, **OpenCode** und **MiMo Code** — mit automatischer Verfolgung neuester Kanalmodelle (`Latest`), Zusatzslots (`+`) und `2x`-Konsens.
- **Einheitlicher Code- & Architektur-Review-Stream — Automatische Konvergenz ohne Schalter**: Jedes Review prüft **sowohl konkrete Implementierungsfehler als auch Architektur- und Designqualität** über 6 Umfänge (`Auto`, `Nicht committet`, `Letzter Commit`, `Branch`, `Gesamtes Repo` und `Design / Plan (vor Impl.)`; bei sauberem Repo oder ohne Git fällt `Auto` nahtlos auf Entwurfs-Review zurück). `Design / Plan (vor Impl.)` bietet **Hybrid-Eingabe** (`0–3` optionale Design-Docs + Chat-Delta), verpflichtende Nur-Lesen-Codebasis-Prüfung und strenge Nur-Plan-Revision (`Kein Code`). Bei `>= 2` Prüfern wählst du über **Endurteil** oben entweder einen **★ Lead Reviewer** (erstellt auch im Nur-Lesen-Modus **1 finales Design-Urteil**, ohne Cross-Review) oder automatisches **Intra-Runden-Peer-Cross-Review** mit konservativer `issueResolutions`-Konvergenz.
- **Apple macOS HIG Seitenleiste, Live-Funde & Multi-Runden-Pager**: Sieh neue Funde bereits während des Laufs, blättere über `◀ R1 / R2 ▶` schreibgeschützt durch frühere Runden und Patches, bearbeite **Auto-Fix** oder das Team direkt vor der Fortsetzung und mache Patches per LIFO (`fix-*.patch`) rückgängig.
- **100 % Lokal, Null Telemetrie**: Nutzt deinen aktiven Orca-Chat weiter (0 Extra-Tabs), führt niemals Auto-Commits/Pushes aus, benötigt nur **5 minimale Berechtigungen** und passt sich automatisch an Orca Hell/Dunkel und 11 Sprachen an.
- **Gekoppelte Orca-Remote-Geräte (Cross-OS-Föderation)**: Erkennt automatisch Workspaces auf gekoppelten Orca-Servern (inkl. macOS ↔ Windows / Linux), liest dort installierte Agenten und Modellkataloge aus, trennt Profile pro Host, führt Reviews nativ über offizielle Orca-Föderation (`--on <environment>`) aus und spiegelt Live-Fortschritt, Befundregister und Markdown-Berichte ohne neue Berechtigungen in die lokale Seitenleiste.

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
      <img src="../assets/screenshot-dark.png" alt="6-stufiger Umfang, Auto-Fix oben, Apple macOS HIG Seitenleiste und Multi-Modell-Slots" width="100%" />
      <p align="center"><strong>Einheitliches Setup, Auto-Fix oben &amp; (+) Slots</strong><br/><sub>6-stufiger Umfang, Auto-Fix oben, macOS HIG Seitenleiste, Codex-Fast-Hook, Devin-Auswahl und (+) Slots</sub></p>
    </td>
    <td width="50%">
      <img src="../assets/screenshot-lead-flow.png" alt="Multi-Runden-Pager, Lead-Kuration, Inline-Triage und Patch-Undo pro Runde" width="100%" />
      <p align="center"><strong>Multi-Runden-Pager, Lead-Kuration &amp; Patch-Undo pro Runde</strong><br/><sub>◀ R1 / R2 ▶ Verlaufspager, #1/#2 Lead-Rang, Inline-Triage, Patch-Undo pro Runde und kompakte Footer-Leiste</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="../assets/screenshot-architecture.png" alt="Freigegebener Fix-Plan, Live-Funde, 48px-Stopp-Leiste und Markdown-Leser" width="100%" />
      <p align="center"><strong>Live-Funde, Fix-Plan-Freigabe &amp; Berichtsleser</strong><br/><sub>Freigegebener Fix-Plan, progressive Live-Vorschau, 48px-Stopp-Leiste und eingebauter Markdown-Leser</sub></p>
    </td>
    <td width="50%">
      <img src="../assets/screenshot-light.png" alt="Natives macOS-Hell-Theme mit Orca-Tokens, Auto-Fix oben und Multi-Runden-Register" width="100%" />
      <p align="center"><strong>macOS-Hell-Theme &amp; Local-First-Feinschliff</strong><br/><sub>Adaptive Orca-Theme-Tokens, 11 Sprachen, Auto-Fix oben, Multi-Runden-Register und null Telemetrie</sub></p>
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
| Umkehrbare Patches & Bot-Home-Schutz | Isolierte `fix-origin.patch` / `fix-reviewer-<slot>.patch` für LIFO **Rückgängig / Erneut anwenden**; korrigiert der aktuelle Chat (kein Reviewer), teilt er zuerst seinen Korrekturplan (`fix-plan.md`) und bearbeitet Code erst nach Reviewer-Bestätigung; Orca-Bot-Chats laufen strikt 1-Runden-Nur-Lesen (`bot-home-readonly`) zum Schutz von `SOUL.md`, `MEMORY.md` und `bot.json`. |
| Optionales automatisches Schließen | Standardmäßig aktiv: gibt fertige Sub-Prüfer frei, entfernt ReviewDock-Devin-CLI-Temp-Sitzungen (`rm --force`) und archiviert Codex-Prüfsitzungen wiederherstellbar (`codex archive`) anhand lokaler Nur-Lesen-Fingerabdrücke (`sessions.db`, `~/.codex/sessions`). Schont stets Haupt-/Nutzer-Chats; deaktivieren sendet `--keep-open`. |

## Optional: `/cr`-Chat-Skill

Für mehrstufige Reviews per `/cr` im Projekt-Chat lässt sich der englische Skill auf `v2.2.0` gepinnt installieren:

```bash
mkdir -p ~/.agents/skills/cr
curl -fsSL https://raw.githubusercontent.com/etheranl/reviewdock/v2.2.0/skills/cr/SKILL.md -o ~/.agents/skills/cr/SKILL.md
```

<details>
<summary><strong>Vollständige Referenz, Befehle &amp; Dateipfade</strong></summary>

- **Worktree-Profile (`workspaceProfiles`)**: 3-stufige Vererbung in `~/.orca/cr-models.json` (`.lock` + SHA-256-CAS).
- **6-Stufen-Umfang, Vor-Impl.-Design-Review, Auto-Fix oben &amp; kompakte macOS-Footer-Leiste**: `Auto` (fällt bei sauberem Repo auf Entwurfs-Review zurück), `Nicht committet`, `Letzter Commit`, `Branch`, `Full repo` und `Design / Plan (vor Impl.)` (Hybrid `0–3` Docs + Chat-Delta, Codebasis-Abgleich, In-Repo-Planrevision oder `revised-proposal.md` + Diff-Guard); `findings-ledger.json` (`RD-NNN`); `>= 2` Prüfer mit Lead führen direkte Kuration, ohne Lead automatisches Peer-Cross-Review aus; **Auto-Fix** steht im Leerlauf und bei Fortsetzungen ganz oben mit kompakter macOS-Aktionsleiste, `owner-notes.md` (`0o600`) und **Nur fehlende wiederholen**.
- **Stopp-Konvergenz & lokale Nur-Lesen-Caches**: **Stopp** schließt unterbrochene Läufe stets als `STOPPED` ab. Zur Modellerkennung liest ReviewDock lokal schreibgeschützt `agent-model-catalog.db`, `profile-state.db`, `acp-messages` und `devin models list`; `DEVIN_MODEL` gilt für `devin acp`-Starts während aktiver Läufe (sofern kein explizites `--model` übergeben wurde).
- **Befehle**: `ReviewDock: Toggle Panel`, `ReviewDock: Start Workspace Review`, `ReviewDock: Refresh Model Catalog`; Umgebungsvariable `REVIEWDOCK_UI_LOCALE`.

</details>

## Lizenz

[MIT](../LICENSE) © [etheranl](https://github.com/etheranl)
