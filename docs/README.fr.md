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
- **Profils indépendants par projet / worktree (`workspaceProfiles`)** : Sauvegarde automatiquement réviseurs, modèles/efforts/vitesses, préréglages, politique et focus dédié pour chaque worktree dans `~/.orca/cr-models.json` sans jamais salir le dépôt Git. Résolution à 3 niveaux (**surcharge du worktree courant → héritage en lecture seule du sibling le plus récent du même dépôt jusqu’à édition/lancement → défaut global**), avec une barre supérieure compacte pour **Définir par défaut** et **Réinitialiser**.
- **Sélecteur 2 modes (`Code` / `Architecture`)** : Basculez entre la revue de **Code** et la revue d’**Architecture** et de conception technique (persistée par worktree avec héritage à 3 niveaux). En mode **Architecture**, un arbre Git propre ne bloque jamais la revue (repli automatique sur l’architecture du dépôt + proposition du chat), le chat coordinateur réutilisé distille la proposition dans `<reportDir>/proposal-brief.md` avant le lancement parallèle, et **les deux interrupteurs `autoFix` et `fixWithReviewer` sont pris en charge** (modification adaptée à la cible : édite le code/la doc avec des patches `fix-*.patch` annulables sur un dépôt de code, ou révise `proposal-brief.md` / `round-<r>/revised-proposal.md` pour une proposition de conversation ; seul `bot-home-readonly` reste strictement sur 1 tour en lecture seule).
- **Prise en charge de la zone Orca Bots** : Lancez ReviewDock directement depuis n'importe quel chat Bot Orca pour auditer la **conversation actuelle** sans sélection de cible supplémentaire (`bot-home-readonly`, strictement 1 tour en lecture seule ; synthétise le contexte dans `proposal-brief.md` tout en protégeant `SOUL.md`, `MEMORY.md`, `bot.json` et tous les fichiers Bot Home).
- **Portée de revue à 5 niveaux & aperçu en direct** : Choisissez **Auto** (par défaut), **Non commité**, **Branche**, **Dernier commit** ou **Dépôt complet** (`Full repo`) avec aperçu en direct de la portée et de l’exécuteur de correctifs. **Auto** cible `HEAD~1..HEAD` sur un `main` propre ; **Full repo** audite les dossiers Git et non-Git en ignorant automatiquement `.gitignore`, dépendances, caches de build et fichiers binaires.
- **Lecteur Markdown intégré dans Orca** : Cliquez sur **Résumé**, **Rapports** ou un réviseur terminé pour consulter `review-summary.md`, chaque rapport d’agent, les correctifs et `HISTORY.md` directement dans le panneau avec onglets et liens cliquables `file:line`.
- **Registre par constat (`findings-ledger.json`), IDs stables `RD-NNN` et triage dans le panneau** : analyse le bloc JSON `reviewdock-findings` (avec `evidence` optionnel et repli Markdown), attribue des IDs déterministes inter-tours (`RD-001`, …) via `<reportDir>/findings-ledger.json` et le script synchrone `<reportDir>/prepare-triage.mjs`, signale les bloquants sans preuve (**Sans preuve**), suit trois dimensions d'état orthogonales (`validity`, `disposition`, `verification`) et les badges de consensus (`2x`), et permet le saut `file:line` ainsi que le triage unitaire (**Corriger / Rejeter / Accepter risque** avec motif optionnel).
- **Curation complète optionnelle du Lead Reviewer et schéma compact en direct** : Désignez un unique **Lead Reviewer** optionnel (`★ Lead`, persisté par worktree avec héritage sur 3 niveaux ; effacé automatiquement si désélectionné/supprimé ; ignoré avec un seul réviseur) sur toute carte sélectionnée (y compris les emplacements supplémentaires comme `codex__2`), accompagné d'un bandeau de pipeline ultra-compact en direct (`Réviseurs → [★ Lead →] Fix / Lecture seule`). Le Lead participe à la revue indépendante du Tour 1 (isolation O8) et aux revues croisées, puis exécute une **passe de curation et confirmation finale strictement en lecture seule** (réutilisation de session en priorité avec repli conservant modèle/hooks) : il **fusionne les doublons et symptômes** vers la cause racine canonique (`merged`/`mergedInto` avec absorption des sources et validation fail-closed des cycles/cibles), **réordonne par priorité** (`#1`, `#2`, … dans le registre, le résumé, le panneau et les files de correction), **audite le code source** (y compris le `git diff` et les `fix-*.patch` dès le Tour 2+ pour repérer les modifications déraisonnables), **réévalue les sévérités** (rehaussements vers l'auto-fix et rétrogradations hors auto-fix en conservant `originalSeverity`) et **écarte faux positifs comme changements déraisonnables, sur-ingénierisés ou hors périmètre** (`rejectionCategory`), échouant fermé en `INCOMPLETE` si le bloc manque ou est invalide ; en mode Architecture, il produit une **Recommandation finale d'architecture confirmée par le Lead** consolidée, priorisée et dotée d'une section explicite **Propositions rejetées / écartées**.
- **Emplacements parallèles multimodèles pour un même outil (copies `+`)** : Cliquez sur `+` sur n'importe quelle carte pour ajouter des emplacements propres au worktree (`<agent>__2`, jusqu'à 4 instances par outil / 12 emplacements supplémentaires au total), permettant par exemple de lancer **Antigravity** avec **Claude Opus** et **Gemini** en parallèle avec modèle/effort/vitesse indépendants, rapports distincts (`<slotId>-review.md`) et consensus dédupliqué `2x`. Plusieurs emplacements Devin aux modèles différents démarrent automatiquement en série pour éviter tout croisement de `DEVIN_MODEL`.
- **8 agents IA avec découverte locale en direct (`z1:` Zstd + repli Devin)** : prend en charge **Codex**, **Devin** (sélecteur en 3 étapes Fournisseur → Famille → Effort sans Fusion, hook `DEVIN_MODEL` en option, cache Devin Desktop avec repli `orca-cache`), **Antigravity**, **Cursor**, **Claude**, **Pi**, **MiMo Code** et **OpenCode** en décodant nativement les lignes `z1:` compressées Zstd de `agent-model-catalog.db` sur macOS, Linux et Windows.
- **Anglais par défaut, suit les 11 langues d'Orca** : utilise l'anglais comme référence et suit automatiquement `uiLanguage` (`en`, `zh`, `zh-Hant`, `ko`, `ja`, `es`, `fr`, `pt`, `ru`, `tr`, `de`) pour le panneau, la barre d'état, les commandes et la langue des rapports générés (`REVIEWDOCK_UI_LOCALE` pris en charge).
- **Porte qualité déterministe, vérification, couverture et validation en un clic** : configurez `maxRounds` (`1–5` dans le panneau ; les valeurs enregistrées jusqu’à `20` restent appliquées) et **Valider si Low uniquement** séparément (valable à chaque tour). Tout problème **Medium / High** bloque toujours ; les rapports non analysables ainsi que les tours 2+ omettant `reviewdock-verification` échouent en mode fermé (`INCOMPLETE` : `unparsedReport` / `missingVerification`, sans déclencher à tort le disjoncteur de convergence) ; les revues **Full repo** suivent `reviewdock-coverage` et plafonnent la couverture incomplète à `PASS_WITH_NOTES` ; les bloquants écartés (`skipped`) ou contestés passent en `NEEDS_SIGN_OFF` (le retrait exige une preuve vérifiée) avec barre **Valider** ; le triage utilisateur passe en `PASS_WITH_NOTES` en conservant tous les motifs ; les résumés de régression affichent la progression `n / N`, les constats signalés/uniques confirmés par réviseur et l'avertissement de réviseur unique (`review-summary.md` fait seule foi pour le verdict).
- **Poursuite manuelle — Correctif `+1` en écriture ET tour suivant en lecture seule avec notes propriétaire (les 2 modes)** :
  - **Auto-fix en écriture (`autoFix = true`, Code et Architecture)** : ReviewDock s'arrête toujours strictement à `maxRounds`. Lorsqu'une revue avec correction automatique activée se termine ou se met en pause alors que des bloquants **High / Medium** actionnables subsistent (en respectant le triage utilisateur et la curation du Lead ; jamais dans `bot-home-readonly`), le bouton **Corriger et relire (+1 tour)** (`cr.continueFixAndReReview`) prolonge **uniquement cette exécution** de `+1` dans `run-meta.json` sans toucher à `~/.orca/cr-models.json`, conserve `runDir`, `findings-ledger.json` (`RD-NNN`, décisions utilisateur, curation du Lead) et `fix-*.patch` pour l'annulation LIFO, exécute un seul cycle dans `round-<N+1>/` puis s'arrête.
  - **Pause en lecture seule et tour suivant manuel (`autoFix = false`, Code et Architecture)** : Après le règlement en lecture seule du tour `r` sans modifier les fichiers, ReviewDock se met en pause pour votre inspection et affiche un champ compact optionnel **note propriétaire** + le bouton **Continuer au tour `r+1`** (`cr.continueNextRound`). Il ne touche jamais à `~/.orca/cr-models.json`, enregistre en toute sécurité toute note optionnelle (`<= 16 KiB`) dans `round-<r+1>/owner-notes.md` (`0o600`, jamais interpolée dans des commandes shell), reprend un instantané de l'espace de travail (capturant vos modifications manuelles faites pendant la pause), conserve `findings-ledger.json` (`RD-NNN` et décisions utilisateur) et lance le tour `r+1` en lecture seule avant de remettre en pause (répétable `R1 → R2 → R3 → …`).
- **Relancer uniquement les réviseurs manquants et clôture sans relance** : Lorsqu'un tour s'arrête sur `INCOMPLETE` ou `STOPPED`, **Relancer manquants (n)** copie les rapports valides du même tour (ainsi que `proposal-brief.md`, le contexte de convergence tour 2+, les durées d'origine et vos décisions de triage) vers un nouvel historique immuable et ne relance **que** les emplacements échoués, absents, illisibles, sans vérification ou modifiés — avec un bouton secondaire **Tout relancer**, des badges **Repris**, un repli automatique en relance complète si le code a changé, et **Clôturer les valides** sans lancer aucune session si vous décochez les réviseurs en échec.
- **Modèle unifié d’Architecture sur 1 tour (`1 tour = Indépendant + Revue croisée + Lead`)** : Chaque relecteur mène indépendamment une revue d’architecture complète selon la même grille unifiée (sans répartition par angles). Au sein d’**UN seul tour `r`**, les exécutions Architecture à 2+ relecteurs enchaînent **sous-phase `r.1` revue indépendante parallèle** (isolation stricte O8) → **sous-phase `r.2` revue croisée intra-tour parallèle** (`<slotId>-cross-review.md`, lisant les rapports `r.1` des pairs avec isolation O8 dans `r.2` en réutilisant les sessions actives — sans jamais consommer le Tour 2 !) → **sous-phase `r.3` curation et décision du Lead** (si Lead défini ; 1 seul relecteur ignore `r.2`/`r.3`). Avec `autoFix = true`, les changements approuvés (code/doc ou révision de proposition) sont appliqués puis le tour `r+1` (complet `indépendant + revue croisée + Lead`) les vérifie jusqu’à `maxRounds` ; avec `autoFix = false`, la revue se met en pause après le tour `r` pour inspection et poursuite manuelle éventuelle (les anciens artefacts v1.6.2 restent 100 % lisibles).
- **Double interrupteur de correction, aperçu en direct, garde-fous anti-ping-pong et annulation par patch nommé par rôle** :
  - **Corriger et revérifier** (activé par défaut à l’installation ; les configs existantes avec `false` explicite restent en lecture seule à la migration) : autorise **uniquement la conversation d’origine réutilisée** à appliquer des correctifs minimaux dans un workspace Git, tous les réviseurs en arrière-plan restant strictement en lecture seule. Sans conversation réutilisable ou hors Git, repli propre en lecture seule (aucune édition silencieuse par un réviseur), avec aperçu en direct sous les interrupteurs.
  - Sous-option **Autoriser le correctif par réviseur** (désactivée par défaut ; grisée en conservant son état sauvegardé si l’option principale est coupée) : avec `>= 2` réviseurs, lance d’abord un audit parallèle en lecture seule, puis exécute de façon strictement **séquentielle** uniquement les réviseurs ayant signalé des blocages High/Medium confirmés (les constats partagés n’appartiennent qu’au premier proposant ; chaque créneau capture son propre `fix-reviewer-<slotId>.patch` isolé) avant la vérification de régression du tour 2+ ; avec un seul réviseur, autorise l’autocorrection directe en affichant l’avis **« Le correctif n’a pas fait l’objet d’une contre-revue indépendante »**.
  - Interdit toujours `git commit`, `push` et changement de branche. Seuls les défauts objectifs **High / Medium** déclenchent un correctif ; dès le 2e tour, contrôle strict de régression et disjoncteur d’oscillation/non-convergence (`Pause · arbitrage`), avec **Annuler / Réappliquer** via des patches par rôle (`fix-origin.patch` / `fix-reviewer-<agent>.patch`, compatible avec `fix-<agent>.patch`).
- **Convergence immédiate à l’arrêt, libération des workers et nettoyage natif strict** : **Arrêter** enchaîne `orca orchestration worker-stop` + `worker-release` (plus `--interrupt` sur un coordinateur terminal actif), converge dans un délai borné, capture les patches partiels pour Annuler et garantit que tout rapport interrompu se termine en `STOPPED` (jamais faussement `PASS`). Avec **Fermer les sous-sessions à la fin** activé (par défaut), les workers terminés sont libérés et nettoyés uniquement sur empreinte multifactorielle exclusive au worker (`spec-<agent>.md`, `taskId` ou UUID non coordinateur) — **Devin** supprime les sessions temporaires (`rm --force`), **Codex** archive de manière récupérable uniquement (`codex archive <uuid>`), et les sessions coordinateur/utilisateur restent toujours préservées. Désactivé, `--keep-open` est transmis et tout nettoyage est ignoré.
- **Synthèses persistantes concises** : enregistre `review-summary.md`, `LATEST-SUMMARY.md` et un journal roulant sur 50 exécutions `HISTORY.md` dans `~/.orca/cr-reports/` (sans salir l'arbre Git) pour ne jamais perdre le contexte.
- **UI native et sécurité locale** : tokens `--orca-*` clair/sombre, réordonnancement par glisser-déposer et clavier (`↑`/`↓`/`←`/`→`), isolation stricte du projet local, suivi idempotent et écriture fail-closed avec `.lock` + SHA-256 sur `~/.orca/cr-models.json`. Zéro CDN, zéro télémétrie, zéro proxy.

## Captures d'écran

<p align="center">
  <img src="../assets/screenshot-dark.png" alt="ReviewDock Thème sombre" width="49%" />
  <img src="../assets/screenshot-light.png" alt="ReviewDock Thème clair" width="49%" />
</p>

## Agents pris en charge et capacités

| Agent | Canal direct | Modèle | Effort | Vitesse | Notes |
| --- | --- | :---: | :---: | :---: | --- |
| **Codex** | `orca orchestration` / `agent launch` | ✅ | ✅ | Terminal CLI (`serviceTier`) | Détecté dans le catalogue Orca local ; Fast injecte `-c service_tier=priority` via `agent.launch.before` pour les lancements Terminal CLI (le Chat natif suit le client) |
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
- `ReviewDock: Refresh Model Catalog` — recharger les caches locaux et la langue

Installer la compétence `/cr` en une ligne (sans cloner le dépôt) :
```bash
mkdir -p ~/.agents/skills/cr
curl -fsSL https://raw.githubusercontent.com/etheranl/reviewdock/v1.6.2/skills/cr/SKILL.md -o ~/.agents/skills/cr/SKILL.md
```

## Configuration et emplacements

| Chemin / Variable | Rôle |
| --- | --- |
| `~/.orca/cr-models.json` | Configuration persistante (valeurs globales, `workspaceProfiles` par worktree avec `leadReviewer`, `extraSlots` et focus dédié, modèles/efforts/vitesses, préréglages, ordre et politique de tours/correction). |
| `~/.orca/cr-reports/<project>/<runId>/` | Dossier isolé par exécution (`run-meta.json`, registre `findings-ledger.json`, script synchrone `prepare-triage.mjs`, `spec-<slotId>.md`, `<slotId>-review.md`, `review-summary.md` et patches par rôle `fix-origin.patch` / `fix-reviewer-<slotId>.patch`, compatible avec `fix-<agent>.patch`). |
| `~/.orca/cr-reports/<project>/HISTORY.md` | Journal idempotent des 50 dernières revues avec `LATEST-SUMMARY.md` (ne modifie jamais votre dépôt Git). |
| `REVIEWDOCK_UI_LOCALE` | Variable optionnelle (ex. `fr`, `en`, `zh`, `ja`) pour figer une langue. |

## Autorisations et confidentialité

ReviewDock fonctionne en tant que plugin Orca `trusted-worker` et déclare cinq autorisations dans `orca-plugin.json` :
- `workspace:read` — lit l'identité de l'espace de travail actif et la liste des espaces locaux afin de cibler exactement le bon projet.
- `workspace:write` — ouvre ou ferme la barre latérale droite d'Orca depuis la barre d'état et exécute des actions d'interface telles que le saut vers un constat dans l'éditeur.
- `agent:read` — interroge l'état des agents et conversations actives du projet afin de réutiliser votre chat existant et suivre la progression de la revue.
- `agent:launch` — lance nativement les sessions coordinatrices ou les agents réviseurs via Orca.
- `terminal:send` — envoie les instructions de revue et signaux d'arrêt aux terminaux ou conversations d'agents en cours réutilisables.

### Fermeture automatique des sous-revues (activée par défaut)
- Lorsqu'elle est activée, ReviewDock libère les travailleurs terminés, **supprime définitivement** les sessions de sous-revue Devin CLI correspondantes (`devin rm --force`) et **archive** de manière récupérable les sessions Codex correspondantes (`codex archive`, sans jamais appeler `delete`).
- Afin de ne cibler que les sous-réviseurs lancés par ReviewDock (uniquement via des empreintes propres au travailleur : `spec-<slotId>.md`, `taskId` et UUID de session du travailleur, jamais de simples dossiers ou chemins de rapports), le plugin lit **localement en lecture seule** `sessions.db` de Devin (texte du chat) et les fichiers rollout Codex sous `~/.codex/sessions`. Aucune donnée n'est jamais envoyée en ligne, et le chat coordinateur comme vos sessions utilisateur restent toujours préservés. Désactiver l'option transmet `--keep-open` et ignore tout nettoyage natif.

### Caches locaux et fichiers d'état en lecture seule
- Pour le sélecteur de modèles et la levée d'ambiguïté du focus multi-chats, ReviewDock lit localement en lecture seule `agent-model-catalog.db` d'Orca, `profile-state.db` d'Orca (en extrayant uniquement `uiLanguage` et les champs d'onglet actif de `workspaceSession` via SQLite `json_extract`), les métadonnées `acp-messages` de Devin Desktop et la sortie locale `devin models list` lorsqu'aucun cache Desktop n'est présent. Aucune requête réseau cachée, télémétrie ni modification de proxy.

### Hooks de lancement (`agent.launch.before` : `DEVIN_MODEL` et Codex `-c service_tier`)
- **Hook terminal Codex `Fast` (`serviceTier`)** : Lorsqu’un emplacement Codex active **Fast** (désactivé par défaut) sur un modèle déclarant `serviceTier`, ReviewDock injecte `-c service_tier=priority` (ou le niveau annoncé) dans la commande CLI de Codex **uniquement pendant une revue ReviewDock active dans cet espace de travail**. Les lancements Codex ordinaires et `~/.codex/config.toml` ne sont jamais modifiés, et le hook s’applique uniquement aux lancements **Terminal CLI** (les sessions Chat natives d’Orca n’invoquent pas `agent.launch.before`).
- **Devin `DEVIN_MODEL` — Appliquer aux nouveaux terminaux désactivé (par défaut, `devinLaunchHook: false`)** : ReviewDock injecte le `DEVIN_MODEL` sélectionné pour les revues Devin lancées par ReviewDock ainsi que pour les lancements Devin dans un espace de travail **pendant qu'une revue Devin active est en cours** (car Orca lance `devin acp` puis transmet les prompts via ACP, ce qui empêche de les distinguer par la seule ligne de commande). Les lancements précisant `--model` ou pointant vers un spec sans lien restent inchangés.
- **Devin `DEVIN_MODEL` — Appliquer aux nouveaux terminaux activé (`devinLaunchHook: true`)** : définit `DEVIN_MODEL` pour tous les lancements officiels de `devin` dans cet espace de travail sans `--model` explicite ; ne modifie jamais les configurations globales ni n'injecte de proxy. **Obsolète** : ce commutateur sera supprimé dans une version future ; les configurations qui l’ont déjà activé continueront de fonctionner jusque-là.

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
