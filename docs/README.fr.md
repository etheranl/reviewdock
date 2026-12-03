<div align="center">
  <img src="../assets/icon.png" alt="ReviewDock" width="88" height="88" />
  <h1>ReviewDock</h1>
  <p><strong>Atelier de revue de code multi-agents pour Orca</strong></p>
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
  <p>
    <a href="https://orca.dev/plugins/etheranl/reviewdock">Page du plugin Orca</a> ·
    <a href="../CHANGELOG.md">Journal des modifications</a> ·
    <a href="../LICENSE">Licence MIT</a>
  </p>
  <img src="../assets/cover.png" alt="Couverture ReviewDock" width="100%" />
</div>

---

**ReviewDock** est un atelier *local-first* dans la barre latérale et la barre d'état d'[Orca](https://orca.dev). Sélectionnez 1 à N agents parmi 8 agents IA, réglez modèles et effort au même endroit, appliquez une porte qualité par tours max et lancez des audits parallèles en lecture seule sur votre espace de travail actif — sans appel externe, sans proxy et aligné automatiquement sur la langue et le thème d'Orca.

## Démarrage rapide

1. **Installer ReviewDock** :
   - **CLI** :
     ```bash
     orca plugin install etheranl/reviewdock
     ```
   - **Interface Orca** : ouvrez **Settings → Plugins → Add plugin → From a Git URL…** et saisissez `https://github.com/etheranl/reviewdock` (ou passez par la [Page du plugin Orca](https://orca.dev/plugins/etheranl/reviewdock)).
   *(Avant d'activer un plugin contenant du code, Orca affiche ses autorisations exactes et demande confirmation via `--approve <fingerprint>`.)*
2. **Ouvrir le panneau** : cliquez sur `ReviewDock` dans la barre d'état (ou exécutez `ReviewDock: Toggle Panel`).
3. **Choisir vos agents** : sélectionnez un préréglage (`Rapide` / `Équilibré` / `Approfondi`) ou personnalisez modèles, effort et sélection.
4. **Lancer une revue** :
   - Cliquez sur **Lancer** pour démarrer en parallèle tous les agents sélectionnés (y compris **Codex**) sur l'espace de travail actif, avec rapports Markdown indépendants dans `~/.orca/cr-reports/`.
   - *(Optionnel)* Saisissez `/cr` dans le chat du projet (avec [`skills/cr/SKILL.md`](../skills/cr/SKILL.md) installé) pour piloter une boucle multi-tours **revue → correctif → revérification**.

## Fonctionnalités clés

- **Réutilisation du chat actif & orchestration Orca native (0 onglet supplémentaire)** : Réutilise votre chat natif Orca actif (`orca agent send`, Orca `1.4.287+`) ou votre terminal d’agent actif et lance les 8 réviseurs (dont **Codex** et **Devin**) nativement via **Orca Orchestration** (`orca orchestration worker-start`). Orca libère automatiquement les workers terminés tout en conservant votre échange (repli automatique vers un seul coordinateur sur les anciennes versions).
- **Portée de revue à 4 niveaux & aperçu en direct** : Choisissez **Auto** (par défaut), **Non commité**, **Branche** ou **Dernier commit** avec aperçu instantané. Le mode **Auto** cible uniformément `HEAD~1..HEAD` sur un `main` propre.
- **Lecteur Markdown intégré dans Orca** : Cliquez sur **Résumé**, **Rapports** ou un réviseur terminé pour consulter `review-summary.md`, chaque rapport d’agent, les correctifs et `HISTORY.md` directement dans le panneau avec onglets et liens cliquables `file:line`.
- **Déduplication inter-agents et saut direct à la ligne** : analyse le bloc JSON `reviewdock-findings` (avec repli Markdown), fusionne les doublons entre réviseurs avec badge de consensus (`2x`) et ouvre directement `file:line` dans l'éditeur Orca d'un clic.
- **8 agents IA avec découverte locale** : prend en charge **Codex**, **Devin** (sélecteur en 3 étapes Fournisseur → Famille → Effort sans Fusion, hook `DEVIN_MODEL` en option), **Antigravity**, **Cursor**, **Claude**, **Pi**, **MiMo Code** et **OpenCode** via les caches locaux sur macOS, Linux et Windows.
- **Anglais par défaut, suit les 11 langues d'Orca** : utilise l'anglais comme référence et suit automatiquement `uiLanguage` (`en`, `zh`, `zh-Hant`, `ko`, `ja`, `es`, `fr`, `pt`, `ru`, `tr`, `de`) pour le panneau, la barre d'état, les commandes et la langue des rapports générés (`REVIEWDOCK_UI_LOCALE` pris en charge).
- **Porte qualité par tours max** : configurez `maxRounds` (`1–20`) et **Valider à la limite** séparément. Tout problème **Medium / High** non résolu bloque toujours ; à la limite sans Medium/High, l'option activée liste les notes mineures sans bloquer.
- **Progression en direct, synchro multi-tours et bouton Arrêter** : suit le flux en direct, le numéro de tour et les compteurs `Haut / Moyen / Bas` pour le panneau et les tours `/cr` en chat. Cliquez sur **Arrêter** pour interrompre immédiatement et conserver les défauts déjà trouvés ; **Réinitialiser** efface sélection et état ensemble.
- **Correction directe, garde-fous de convergence anti-ping-pong et annulation de patch en un clic (désactivée par défaut)** : lecture seule stricte par défaut ; interdit toujours `git commit`, `push` et changement de branche. En mode orchestré, **seul l’agent de la conversation d’origine / coordinateur applique des correctifs minimaux sur tous les tours** tandis que les réviseurs restent strictement en lecture seule (éliminant le ping-pong A↔B) ; seuls les défauts objectifs **Élevés / Moyens** déclenchent un correctif. À partir du deuxième tour, les réviseurs vérifient les correctifs précédents et recherchent les régressions. Si le tour précédent comptait des défauts bloquants et que leur nombre reste stable ou augmente, la correction automatique est suspendue (`Pause · arbitrage`). Si un de ces défauts touche alors un fichier corrigé au tour précédent, le motif indiqué est une oscillation. Le bouton **Annuler** nécessite un espace de travail Git et un correctif enregistré (`fix-<agent>.patch`).
- **Synthèses persistantes concises** : enregistre `review-summary.md`, `LATEST-SUMMARY.md` et un journal `HISTORY.md` dans `~/.orca/cr-reports/` (sans salir l'arbre Git) pour ne jamais perdre le contexte.
- **UI native et sécurité locale** : tokens `--orca-*` clair/sombre, réordonnancement par glisser-déposer et clavier (`↑`/`↓`/`←`/`→`), isolation stricte du projet local, suivi idempotent et écriture fail-closed avec `.lock` + SHA-256 sur `~/.orca/cr-models.json`. Zéro CDN, zéro télémétrie, zéro proxy.

## Captures d'écran

<p align="center">
  <img src="../assets/screenshot-dark.png" alt="ReviewDock Thème sombre" width="49%" />
  <img src="../assets/screenshot-light.png" alt="ReviewDock Thème clair" width="49%" />
</p>

## Agents pris en charge et capacités

| Agent | Canal direct | Modèle | Effort | Vitesse | Notes |
| --- | --- | :---: | :---: | :---: | --- |
| **Codex** | `orca orchestration` / `agent launch` | ✅ | ✅ | — | Détecté dans le catalogue Orca local ; Fast suit le client |
| **Devin** | `orca orchestration` / `agent launch` | ✅ | Via ID modèle | ✅ | Définit `DEVIN_MODEL` automatiquement via le hook `agent.launch.before` |
| **Antigravity** | `orca orchestration` / `agent launch` | ✅ | ✅ | ✅ | Découvert depuis le catalogue local Orca |
| **Claude** | `orca orchestration` / `agent launch` | ✅ | ✅ | Via variante | Mode rapide autonome selon le client Claude |
| **Cursor** | `orca orchestration` / `agent launch` | ✅ | — | ✅ | Prend en charge `auto` et ID explicites |
| **Pi** | `orca orchestration` / `agent launch` | ✅ | ✅ | ✅ | Mappe l'effort vers `--thinking` |
| **OpenCode** | `orca orchestration` / `agent launch` | ✅ | — | ✅ | Utilise `default` ou ID explicite |
| **MiMo Code** | `orca orchestration` / `agent launch` | — | — | — | Modèle et vitesse selon le client MiMo Code |

## Commandes et compétence optionnelle `/cr`

Recherchez **ReviewDock** dans la palette de commandes Orca :
- `ReviewDock: Toggle Panel` — ouvrir/fermer le panneau latéral
- `ReviewDock: Start Workspace Review` — lancer une revue en lecture seule sur le projet actif
- `ReviewDock: Cycle Review Preset` — basculer Rapide / Équilibré / Approfondi
- `ReviewDock: Refresh Model Catalog` — recharger les caches locaux et la langue

Installer la compétence `/cr` en une ligne (sans cloner le dépôt) :
```bash
mkdir -p ~/.agents/skills/cr
curl -fsSL https://raw.githubusercontent.com/etheranl/reviewdock/main/skills/cr/SKILL.md -o ~/.agents/skills/cr/SKILL.md
```

## Configuration et emplacements

| Chemin / Variable | Rôle |
| --- | --- |
| `~/.orca/cr-models.json` | Configuration persistante (agents, modèles/efforts/vitesses, préréglages, ordre et politique). |
| `~/.orca/cr-reports/<project>/<runId>/` | Dossier isolé par exécution (`run-meta.json`, `spec-<agent>.md`, `<agent>-review.md`). |
| `REVIEWDOCK_UI_LOCALE` | Variable optionnelle (ex. `fr`, `en`, `zh`, `ja`) pour figer une langue. |

## Autorisations et confidentialité

Plugin Orca `trusted-worker` ne demandant que deux autorisations minimales :
- `workspace:read` — identifie le projet local actif à auditer.
- `workspace:write` — ouvre ou ferme la barre latérale droite depuis la barre d'état.

Activer **Appliquer aux nouveaux terminaux** sur Devin définit uniquement `DEVIN_MODEL` lors des lancements officiels de `devin`.

## FAQ

- **Quand utiliser « Lancer » plutôt que `/cr` ?**  
  Cliquez sur **Lancer** dans le panneau pour démarrer immédiatement en parallèle tous les agents sélectionnés (Codex inclus). Saisissez `/cr` dans le chat du projet (avec la skill optionnelle) pour une boucle multi-tours automatisée **revue → correctif → revérification**.
- **Comment changer la langue du panneau et des rapports ?**  
  L'anglais est la base par défaut ; ReviewDock suit automatiquement **Paramètres Orca → Langue** sur les 11 langues intégrées. Cliquez sur actualiser en haut à droite après changement.
- **Un nouveau modèle ajouté dans Orca ou Devin n'apparaît pas encore.**  
  Cliquez sur l'icône d'actualisation en haut à droite (ou `ReviewDock: Refresh Model Catalog`).

## Développement et tests

```bash
orca plugin validate .          # Valider manifeste, autorisations et ressources
orca plugin test .              # Suite complète isolée (y compris Chromium CSP DOM)
orca plugin dev watch .         # Rechargement en direct dans Orca
orca plugin release-entry . --json
```

## Licence

[MIT](../LICENSE) © [etheranl](https://github.com/etheranl)
