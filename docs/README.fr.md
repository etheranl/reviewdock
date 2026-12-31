<div align="center">
  <img src="../assets/icon.png" alt="ReviewDock" width="88" height="88" />
  <h1>ReviewDock</h1>
  <p><strong>Exécutez Codex, Claude, Gemini, Devin et Cursor ensemble dans Orca pour relire votre code et vos plans — détectez les vrais bugs, validez les plans de correction et appliquez des patchs réversibles, 100 % local.</strong></p>
  <p>
    <a href="https://orca.dev/plugins/etheranl/reviewdock"><strong>Ouvrir dans Orca →</strong></a> ·
    <a href="../CHANGELOG.md">Nouveautés v2.3.1</a> ·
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
  <img src="../assets/cover.png" alt="ReviewDock v2.1.1 — Revue multi-agents de code et de plans dans Orca avec validation de plan et patchs réversibles" width="100%" />
</div>

---

## Pourquoi ReviewDock ?

- **Détectez les angles morts sur 8 agents IA** : Lancez des audits indépendants en parallèle sur **Codex**, **Claude**, **Antigravity (Gemini/Claude)**, **Devin**, **Cursor**, **Pi**, **OpenCode** et **MiMo Code**, avec suivi automatique du dernier modèle (`Latest`), emplacements multimodèles (`+`) et consensus dédupliqué `2x`.
- **Revue unifiée Code & Architecture — Convergence automatique sans interrupteur** : Chaque revue vérifie **à la fois les bugs d'implémentation et la qualité architecturale/conception** sur 6 portées (`Auto`, `Non commité`, `Dernier commit`, `Branche`, `Dépôt complet` et `Design / Plan (pré-impl)` ; sur dépôt propre ou hors Git, `Auto` bascule vers la revue de conception). `Design / Plan (pré-impl)` offre une **entrée hybride** (`0–3` documents de design optionnels + delta du chat), vérification en lecture seule du dépôt et révision strictement sans modification de code. Avec `>= 2` réviseurs, le sélecteur **Verdict final** permet de choisir un **★ Lead Reviewer** (produit **1 synthèse de conception finale** même en lecture seule, sans revue croisée) ou la **revue croisée intra-tour** automatique avec convergence conservatrice `issueResolutions`.
- **Barre latérale Apple macOS HIG, constats en direct & pagination multi-tours** : Suivez les constats progressifs pendant l'exécution, parcourez les tours précédents (`◀ R1 / R2 ▶`) avec résumés et patchs en lecture seule, modifiez **Auto-fix** ou l'équipe directement sur la vue de continuation et annulez vos patchs en LIFO (`fix-*.patch`).
- **100 % local, zéro télémétrie** : Réutilise votre chat Orca actif (0 onglet supplémentaire), jamais de commit/push automatique, déclare seulement **5 capacités minimales** et suit automatiquement les thèmes sombre/clair et les 11 langues d'Orca.
- **Appareils distants appairés Orca (fédération multi-OS)** : Détecte automatiquement les espaces hébergés sur des serveurs Orca appairés (macOS ↔ Windows / Linux), découvre les agents et modèles installés à distance, isole les profils par hôte, exécute les revues nativement via la fédération officielle (`--on <environment>`) et reflète l'avancement, le registre et les rapports Markdown localement sans aucune permission supplémentaire.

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
      <img src="../assets/screenshot-dark.png" alt="Portée unifiée à 6 niveaux, Auto-fix en haut, barre latérale Apple macOS HIG et emplacements (+)" width="100%" />
      <p align="center"><strong>Configuration unifiée, Auto-fix en haut &amp; emplacements (+)</strong><br/><sub>Portée à 6 niveaux, Auto-fix en haut, barre latérale macOS HIG, hook Codex Fast, sélecteur Devin et copies (+)</sub></p>
    </td>
    <td width="50%">
      <img src="../assets/screenshot-lead-flow.png" alt="Pagination multi-tours, curation Lead, triage en ligne et annulation de patch par tour" width="100%" />
      <p align="center"><strong>Pagination multi-tours, curation Lead &amp; annulation par tour</strong><br/><sub>Pagination ◀ R1 / R2 ▶, rang #1/#2, triage en ligne, Annuler patch par tour et barre inférieure compacte</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="../assets/screenshot-architecture.png" alt="Plan de correction validé, constats en direct, barre Arrêter 48px et lecteur Markdown" width="100%" />
      <p align="center"><strong>Constats en direct, plan validé &amp; lecteur Markdown</strong><br/><sub>Plan confirmé avant modification, aperçu progressif en direct, barre Arrêter 48px et lecteur intégré</sub></p>
    </td>
    <td width="50%">
      <img src="../assets/screenshot-light.png" alt="Thème clair natif macOS avec tokens Orca, Auto-fix en haut et registre multi-tours" width="100%" />
      <p align="center"><strong>Thème clair macOS &amp; finition locale</strong><br/><sub>Tokens natifs Orca, 11 langues, Auto-fix en haut, registre multi-tours et zéro télémétrie</sub></p>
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
| Patchs réversibles & garde Bot Home | Capture `fix-origin.patch` / `fix-reviewer-<slot>.patch` pour **Annuler / Réappliquer** LIFO ; lorsque le chat courant (non-relecteur) corrige, il partage d'abord son plan (`fix-plan.md`) et attend la confirmation du relecteur avant d'éditer le code ; les chats Orca Bots restent en 1 tour lecture seule (`bot-home-readonly`), protégeant `SOUL.md`, `MEMORY.md` et `bot.json`. |
| Fermeture auto des sous-sessions (option) | Activée par défaut : libère les workers terminés, supprime les sessions temporaires Devin CLI (`rm --force`) et archive de manière récupérable Codex (`codex archive`) par empreintes locales en lecture seule (`sessions.db`, `~/.codex/sessions`), préservant toujours votre chat principal ; désactiver passe `--keep-open`. |

## Optionnel : Skill de chat `/cr`

Installez la skill en anglais épinglée sur `v2.3.1` pour piloter des boucles multi-tours par `/cr` dans tout chat projet :

```bash
mkdir -p ~/.agents/skills/cr
curl -fsSL https://raw.githubusercontent.com/etheranl/reviewdock/v2.3.1/skills/cr/SKILL.md -o ~/.agents/skills/cr/SKILL.md
```

<details>
<summary><strong>Référence complète, commandes et chemins</strong></summary>

- **Profils par worktree (`workspaceProfiles`)** : héritage sur 3 niveaux dans `~/.orca/cr-models.json` (`.lock` + SHA-256 CAS).
- **Portée unifiée à 6 niveaux, revue Design/Plan pré-impl, Auto-fix en haut &amp; pied fixe macOS** : `Auto` (bascule vers la revue de conception si le dépôt est propre), `Non commité`, `Dernier commit`, `Branche`, `Full repo` et `Design / Plan (pré-impl)` (hybride `0–3` docs + delta du chat, ancrage code en lecture seule, révision in-place des docs du dépôt ou `revised-proposal.md` + garde anti-édition de code) ; `findings-ledger.json` (`RD-NNN`) ; `>= 2` réviseurs avec Lead lancent la curation directe et sans Lead la revue croisée automatique ; **Auto-fix** placé en haut en mode inactif et continuable, barre d'actions fixe compacte macOS, `owner-notes.md` (`0o600`) et **Relancer manquants (n)**.
- **Convergence à l'arrêt & caches locaux en lecture seule** : **Arrêter** conclut toujours tout tour interrompu en `STOPPED`. Pour la découverte des modèles, ReviewDock lit localement en lecture seule `agent-model-catalog.db`, `profile-state.db`, `acp-messages` et `devin models list` ; `DEVIN_MODEL` s'applique à `devin acp` pendant une exécution active sauf `--model` explicite.
- **Commandes** : `ReviewDock: Toggle Panel`, `ReviewDock: Start Workspace Review`, `ReviewDock: Refresh Model Catalog` ; variable `REVIEWDOCK_UI_LOCALE`.

</details>

## Licence

[MIT](../LICENSE) © [etheranl](https://github.com/etheranl)
