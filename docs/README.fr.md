<div align="center">
  <img src="../assets/icon.png" alt="ReviewDock" width="88" height="88" />
  <h1>ReviewDock</h1>
  <p><strong>Faites relire ensemble votre code et votre architecture par Codex, Claude, Gemini, Devin et Cursor dans Orca — 100 % local.</strong></p>
  <p>
    <a href="https://orca.dev/plugins/etheranl/reviewdock"><strong>Ouvrir dans Orca →</strong></a> ·
    <a href="../CHANGELOG.md">Nouveautés v1.7.0</a> ·
    <a href="../LICENSE">Licence MIT</a> ·
    <span>11 langues</span>
  </p>
  <p>
    <a href="../README.md">English</a> ·
    <a href="README.zh-CN.md">简体中文</a> ·
    <a href="README.zh-TW.md">繁體中文</a> ·
    <a href="README.ja.md">日本語</a> ·
    <a href="README.ko.md">한국어</a> ·
    <a href="README.es.md">Español</a> ·
    <strong>Français</strong> ·
    <a href="README.pt.md">Português</a> ·
    <a href="README.ru.md">Русский</a> ·
    <a href="README.tr.md">Türkçe</a> ·
    <a href="README.de.md">Deutsch</a>
  </p>
  <img src="../assets/cover.png" alt="ReviewDock v1.7.0 — Atelier multi-agents de revue de code et d'architecture pour Orca" width="100%" />
</div>

---

## Pourquoi ReviewDock ?

- **Détectez les angles morts sur 8 agents IA** : Lancez des audits indépendants en parallèle sur **Codex**, **Claude**, **Antigravity (Gemini/Claude)**, **Devin**, **Cursor**, **Pi**, **OpenCode** et **MiMo Code**, plus des emplacements multimodèles d'un même outil (`+`) avec consensus dédupliqué `2x`.
- **★ Lead Reviewer filtre le bruit** : Désignez un **★ Lead Reviewer** optionnel pour fusionner les doublons en causes racines, classer les bloquants `#1/#2`, auditer les diffs de correction dès le Tour 2+, réévaluer les sévérités et écarter faux positifs ou sur-ingénierie.
- **Revue unifiée Code & Architecture — Convergence automatique sans interrupteur** : Chaque revue vérifie **à la fois les bugs d'implémentation et la qualité architecturale/conception** sur 6 portées (`Auto`, `Non commité`, `Dernier commit`, `Branche`, `Dépôt complet` et `Conversation / Proposition` ; sur dépôt propre ou hors Git, `Auto` bascule vers `Conversation / Proposition`). Avec `>= 2` réviseurs, choisir **★ Lead Reviewer** lance directement la curation du Lead (sans revue croisée) ; sans Lead, la **revue croisée intra-tour entre pairs** s'exécute automatiquement. Compatible **Auto-fix** (`fix-*.patch` LIFO) ou pause en lecture seule avec notes optionnelles.
- **100 % local, zéro télémétrie** : Réutilise votre chat Orca actif (0 onglet supplémentaire), jamais de commit/push automatique, aucun serveur externe ni proxy, et suit automatiquement les thèmes sombre/clair et les 11 langues d'Orca.

## Démarrage rapide en 2 étapes

1. **Installer dans Orca** : Cliquez sur [**Ouvrir dans Orca**](https://orca.dev/plugins/etheranl/reviewdock) ou lancez :
   ```bash
   orca plugin install etheranl/reviewdock
   ```
   *(Ou dans Orca : **Paramètres → Plugins → Ajouter un plugin → Depuis une URL Git…** → `https://github.com/etheranl/reviewdock`. Les 5 capacités exactes s'affichent avant activation.)*
2. **Choisir portée & réviseurs puis cliquer sur Lancer** : Ouvrez `ReviewDock` dans la barre d'état, sélectionnez la portée et vos agents (**★ Lead** pour curation directe ou sans Lead pour revue croisée automatique) et lancez — rapports, registre classé, liens `file:line` et patchs annulables apparaissent directement dans la barre latérale.

## Aperçu visuel

<table>
  <tr>
    <td width="50%">
      <img src="../assets/screenshot-dark.png" alt="Registre curé avec rang Lead, consensus 2x et annulation de patch" width="100%" />
      <p align="center"><strong>Registre curé &amp; annulation de patch</strong><br/><sub>Rang #1/#2, consensus 2x, filtrage du bruit, triage en ligne, Annuler et +1 tour manuel</sub></p>
    </td>
    <td width="50%">
      <img src="../assets/screenshot-lead-flow.png" alt="Lead Reviewer, pipeline de rôles en direct et Codex Fast" width="100%" />
      <p align="center"><strong>★ Lead Reviewer, Auto-fix en haut &amp; Codex Fast</strong><br/><sub>Portée unifiée à 6 niveaux, Auto-fix en haut, barre inférieure fixe compacte macOS, hook Codex Fast et sélecteur Devin</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="../assets/screenshot-architecture.png" alt="Revue croisée Architecture, lecteur intégré et suite avec note propriétaire" width="100%" />
      <p align="center"><strong>Revue croisée automatique &amp; suite avec note</strong><br/><sub>Revue croisée automatique sans Lead ou curation directe du Lead, lecteur Markdown intégré et notes optionnelles</sub></p>
    </td>
    <td width="50%">
      <img src="../assets/screenshot-light.png" alt="Thème clair adaptatif Orca avec glisser-déposer et 11 langues" width="100%" />
      <p align="center"><strong>Thème clair &amp; finition locale</strong><br/><sub>Tokens natifs Orca, 11 langues, réordonnancement par glisser-déposer et copies (+)</sub></p>
    </td>
  </tr>
</table>

## Agents pris en charge

| Agent | Canal | Modèle | Effort | Vitesse / Fast | Notes |
| --- | --- | :---: | :---: | :---: | --- |
| **Codex** | `orca orchestration` / `agent launch` | ✅ | ✅ | Terminal CLI (`serviceTier`) | Catalogue local Orca ; **Fast** optionnel injecte `-c service_tier=priority` uniquement en terminal durant une revue active |
| **Devin** | `orca orchestration` / `agent launch` | ✅ | Via ID modèle | ✅ | Sélecteur Fournisseur → Famille → Effort ; hook `DEVIN_MODEL` limité aux revues actives |
| **Antigravity** | `orca orchestration` / `agent launch` | ✅ | ✅ | ✅ | Catalogue local (`z1:` Zstd) ; emplacements supplémentaires `+` |
| **Claude** | `orca orchestration` / `agent launch` | ✅ | ✅ | Via variante | Fast autonome suit la configuration du client |
| **Cursor** | `orca orchestration` / `agent launch` | ✅ | — | ✅ | Prend en charge `auto` et IDs explicites |
| **Pi** | `orca orchestration` / `agent launch` | ✅ | ✅ | ✅ | Mappe l'effort vers `--thinking` |
| **OpenCode** | `orca orchestration` / `agent launch` | ✅ | — | ✅ | Utilise `default` ou ID explicite |
| **MiMo Code** | `orca orchestration` / `agent launch` | — | — | — | Suit les réglages du client |

## Permissions & sécurité locale

ReviewDock s'exécute comme plugin `trusted-worker` avec **5 capacités minimales** — zéro API cloud, zéro télémétrie, zéro proxy, zéro commit automatique :

| Capacité / Mécanisme | Portée locale exacte |
| --- | --- |
| `workspace:read` / `workspace:write` | Identifie l'espace de travail actif, ouvre/ferme le panneau et saute à `file:line` dans l'éditeur Orca. |
| `agent:read` / `agent:launch` / `terminal:send` | Réutilise votre chat/terminal actif (0 onglet en plus), lance les réviseurs en parallèle et transmet les arrêts. |
| Hooks `agent.launch.before` bornés | Injecte `-c service_tier=priority` (Codex CLI) ou `DEVIN_MODEL` **uniquement pendant une exécution ReviewDock active** dans ce workspace — ne touche jamais `~/.codex/config.toml` ni d'autres sessions. |
| Patchs réversibles & garde Bot Home | Capture `fix-origin.patch` / `fix-reviewer-<slot>.patch` pour **Annuler / Réappliquer** LIFO ; les chats Orca Bots restent en 1 tour lecture seule (`bot-home-readonly`), protégeant `SOUL.md`, `MEMORY.md` et `bot.json`. |
| Fermeture auto des sous-sessions (option) | Activée par défaut : libère les workers terminés, supprime les sessions temporaires Devin CLI (`rm --force`) et archive de manière récupérable Codex (`codex archive`) par empreintes locales en lecture seule (`sessions.db`, `~/.codex/sessions`), préservant toujours votre chat principal ; désactiver passe `--keep-open`. |

## Optionnel : Skill de chat `/cr`

Installez la skill en anglais épinglée sur `v1.7.0` pour piloter des boucles multi-tours par `/cr` dans tout chat projet :

```bash
mkdir -p ~/.agents/skills/cr
curl -fsSL https://raw.githubusercontent.com/etheranl/reviewdock/v1.7.0/skills/cr/SKILL.md -o ~/.agents/skills/cr/SKILL.md
```

<details>
<summary><strong>Référence complète, commandes et chemins</strong></summary>

- **Profils par worktree (`workspaceProfiles`)** : héritage sur 3 niveaux dans `~/.orca/cr-models.json` (`.lock` + SHA-256 CAS).
- **Portée unifiée à 6 niveaux, Auto-fix en haut &amp; pied fixe macOS** : `Auto` (bascule vers `Conversation / Proposition` si le dépôt est propre), `Non commité`, `Dernier commit`, `Branche`, `Full repo` et `Conversation / Proposition` ; `findings-ledger.json` (`RD-NNN`) ; `>= 2` réviseurs avec Lead lancent la curation directe et sans Lead la revue croisée automatique ; **Auto-fix** placé en haut en mode inactif et continuable, barre d'actions fixe compacte macOS, `owner-notes.md` (`0o600`) et **Relancer manquants (n)**.
- **Convergence à l'arrêt & caches locaux en lecture seule** : **Arrêter** conclut toujours tout tour interrompu en `STOPPED`. Pour la découverte des modèles, ReviewDock lit localement en lecture seule `agent-model-catalog.db`, `profile-state.db`, `acp-messages` et `devin models list` ; `DEVIN_MODEL` s'applique à `devin acp` pendant une exécution active sauf `--model` explicite.
- **Commandes** : `ReviewDock: Toggle Panel`, `ReviewDock: Start Workspace Review`, `ReviewDock: Refresh Model Catalog` ; variable `REVIEWDOCK_UI_LOCALE`.

</details>

## Licence

[MIT](../LICENSE) © [etheranl](https://github.com/etheranl)
