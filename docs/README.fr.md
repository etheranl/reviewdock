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
    <a href="../CHANGELOG.md">Journal des modifications</a> ·
    <a href="../LICENSE">Licence MIT</a>
  </p>
  <img src="../assets/cover.png" alt="Couverture ReviewDock" width="100%" />
</div>

---

**ReviewDock** est un panneau latéral et de barre d'état *local-first* pour [Orca](https://orca.dev) qui transforme la revue de code multi-agents en un flux clair et reproductible. Sélectionnez 1 à N agents parmi 8 agents IA, réglez modèles et effort de raisonnement au même endroit, appliquez une porte qualité par nombre maximal de tours et lancez des audits parallèles en lecture seule directement sur votre espace de travail actif — sans appel réseau externe, sans proxy et parfaitement aligné sur les langues et thèmes natifs d'Orca.

## Démarrage rapide

1. **Installer ReviewDock** dans Orca :
   ```bash
   orca plugin install etheranl/reviewdock
   ```
   *(Avant d'activer tout plugin contenant du code, Orca affiche les autorisations demandées ainsi que la commande `--approve <fingerprint>` pour confirmation.)*
2. **Ouvrir le panneau** en cliquant sur `ReviewDock` dans la barre d'état d'Orca (ou en exécutant `ReviewDock: Toggle Panel` depuis la palette de commandes).
3. **Configurer vos agents** : choisissez un préréglage (`Rapide` / `Équilibré` / `Approfondi`) ou ajustez le modèle, l'effort de raisonnement et la sélection par agent.
4. **Lancer une revue** :
   - Cliquez sur **Lancer** pour un audit immédiat en lecture seule d'un tour sur l'espace de travail actif.
   - Cliquez sur **Copier /cr** et collez dans le chat du projet (avec [`skills/cr/SKILL.md`](../skills/cr/SKILL.md) installé) pour piloter une boucle multi-tours **revue → correctif → revérification**, y compris les sessions coordonnées Codex.

## Fonctionnalités clés

- **Revue conjointe multi-sélection** : exécutez un seul agent principal ou combinez 2–3+ agents en parallèle (ex. Codex + Antigravity + Devin) sur exactement le même diff, avec rapports Markdown isolés enregistrés dans `~/.orca/cr-reports/`.
- **8 agents IA avec découverte locale du catalogue** :
  - Prend en charge **Codex**, **Devin** (sélecteur en trois étapes Fournisseur → Famille de modèles → Effort de raisonnement, modèle unique sans Fusion, plus l'option **Appliquer aux nouveaux terminaux** via `DEVIN_MODEL`), **Antigravity**, **Cursor**, **Claude**, **Pi**, **MiMo Code** et **OpenCode**.
  - Lit automatiquement les caches locaux Orca (`agent-model-catalog.db`) et Devin Desktop sur macOS, Linux et Windows, avec repli intégré et actualisation en un clic.
- **Suit la langue native d'Orca (11 langues)** :
  - Détecte automatiquement `uiLanguage` (`en`, `zh`, `zh-Hant`, `ko`, `ja`, `es`, `fr`, `pt`, `ru`, `tr`, `de`) depuis le profil Orca et traduit le panneau latéral comme l'infobulle de la barre d'état sans mélange de langues.
  - Revient à la langue du système lorsque Orca est réglé sur `system`, avec surcharge manuelle possible via `REVIEWDOCK_UI_LOCALE=<locale>`.
- **Préréglages et interface native soignée** :
  - Les préréglages **Rapide**, **Équilibré** et **Approfondi** synchronisent les 8 agents en un clic tout en préservant vos préréglages personnalisés dans `~/.orca/cr-models.json`.
  - Glissez-déposez l'en-tête des cartes (ou utilisez `↑` / `↓` / `←` / `→` sur la poignée) pour réordonner les agents et les déplacer entre **Agents principaux** et **Autres agents**.
  - S'adapte nativement aux tokens `--orca-*` clair/sombre, à `prefers-reduced-motion` et `prefers-reduced-transparency`.
- **Porte qualité par nombre maximal de tours** :
  - Configurez `maxRounds` (`1–20`) et basculez indépendamment **Valider à la limite**.
  - Tout problème **Medium / High** non résolu bloque toujours. Une fois la limite atteinte sans problème Medium/High, l'option activée liste les notes mineures sans bloquer ; désactivée, elle exige aussi la validation ou correction des notes mineures.
- **Sécurité et fiabilité locales** :
  - **Isolation stricte de l'espace de travail** : vérifie l'identité et le confinement realpath/symlink de l'espace local, en bloquant `/`, `$HOME`, `/tmp`, `/var/folders` et les répertoires de bots (compatible Git worktrees et dossiers sans Git).
  - **Registre de lancement idempotent et rapports isolés** : suit l'état par agent pour éviter tout doublon lors des tentatives et écrit chaque exécution dans un répertoire dédié.
  - **Persistance fail-closed** : écrit `~/.orca/cr-models.json` avec verrou exclusif `.lock`, comparaison SHA-256 et renommage atomique sans jamais écraser silencieusement un fichier corrompu.
  - **100 % hors ligne et sans proxy** : aucun CDN externe, aucune télémétrie, aucune injection `*_BASE_URL` ou relais OAuth.

## Agents pris en charge et capacités

| Agent | Canal de lancement | Modèle | Effort | Vitesse | Notes |
| --- | --- | :---: | :---: | :---: | --- |
| **Codex** | Session chat `/cr` | ✅ | ✅ | — | Lancé via session coordinatrice en chat ; le panneau propose `Copier /cr` |
| **Devin** | CLI `devin -p` contrôlée | ✅ | Via ID modèle | ✅ | Préserve la confiance du projet ; hook `DEVIN_MODEL` en option |
| **Antigravity** | `orca agent launch` | ✅ | ✅ | ✅ | Découvert depuis le catalogue local Orca |
| **Claude** | `orca agent launch` | ✅ | ✅ | Via variante | Le mode rapide autonome suit le client Claude |
| **Cursor** | `orca agent launch` | ✅ | — | ✅ | Prend en charge `auto` et les ID explicites |
| **Pi** | `orca agent launch` | ✅ | ✅ | ✅ | Traduit l'effort vers `--thinking` de Pi |
| **OpenCode** | `orca agent launch` | ✅ | — | ✅ | Utilise `default` ou un ID de modèle explicite |
| **MiMo Code** | `orca agent launch` | — | — | — | Modèle et vitesse gérés par le client MiMo Code |

## Commandes et compétence optionnelle `/cr`

Ouvrez la palette de commandes Orca et recherchez **ReviewDock** :
- `ReviewDock: Toggle Panel` — ouvre ou ferme le panneau latéral (ou cliquez sur la barre d'état)
- `ReviewDock: Start Workspace Review` — lance une revue en lecture seule sur l'espace de travail actif
- `ReviewDock: Cycle Review Preset` — alterne entre Rapide / Équilibré / Approfondi
- `ReviewDock: Refresh Model Catalog` — recharge les caches locaux Orca/Devin et la langue

Pour activer l'orchestration multi-tours `/cr` dans le chat :
```bash
mkdir -p ~/.agents/skills/cr
cp skills/cr/SKILL.md ~/.agents/skills/cr/SKILL.md
```

## Configuration et emplacements

| Chemin / Variable | Rôle |
| --- | --- |
| `~/.orca/cr-models.json` | Configuration persistante ReviewDock (agents sélectionnés, modèles/efforts/vitesses, préréglages, ordre et politique de tours). |
| `~/.orca/cr-reports/<project>/<runId>/` | Répertoire dédié par exécution (`run-meta.json`, `spec-<agent>.md` et rapports `<agent>-review.md`). |
| `REVIEWDOCK_UI_LOCALE` | Variable optionnelle (ex. `fr`, `en`, `zh`, `ja`, `de`) pour fixer la langue manuellement. |

## Autorisations et confidentialité

ReviewDock s'exécute comme plugin Orca `trusted-worker` et ne demande que deux autorisations minimales :
- `workspace:read` — lit l'espace de travail actif et la liste locale afin de cibler exactement le projet focalisé.
- `workspace:write` — ouvre ou ferme la barre latérale droite d'Orca lors d'un clic sur la barre d'état.

Activer **Appliquer aux nouveaux terminaux** sur la carte Devin définit uniquement `DEVIN_MODEL` lors du lancement officiel de `devin`, sans modifier la configuration globale ni injecter de proxy.

## FAQ

- **Pourquoi Codex demande-t-il de coller `/cr` dans le chat du projet ?**  
  Les revues Codex s'exécutent dans une session coordinatrice de chat afin de garder correctifs, contre-vérifications et historique liés à votre projet. ReviewDock prépare le répertoire et copie la commande exacte en un clic.
- **Comment changer la langue du panneau ?**  
  ReviewDock suit automatiquement **Paramètres Orca → Langue** sur les 11 langues intégrées. Après changement, cliquez sur le bouton d'actualisation en haut à droite (ou rouvrez le panneau).
- **Je viens d'installer un nouveau modèle dans Orca ou Devin et il n'apparaît pas encore.**  
  Cliquez sur l'icône d'actualisation en haut à droite (ou lancez `ReviewDock: Refresh Model Catalog`).

## Captures d'écran

<p align="center">
  <img src="../assets/screenshot-dark.png" alt="ReviewDock Thème sombre" width="49%" />
  <img src="../assets/screenshot-light.png" alt="ReviewDock Thème clair" width="49%" />
</p>

## Développement et tests

```bash
# Valider le manifeste, les autorisations, les icônes, la couverture et les captures
orca plugin validate .

# Exécuter la suite complète de tests isolés (y compris les tests réels Chromium CSP)
orca plugin test .

# Rechargement en direct dans Orca pendant le développement
orca plugin dev watch .

# Générer l'entrée de catalogue depuis HEAD
orca plugin release-entry . --json
```

## Licence

[MIT](../LICENSE) © [etheranl](https://github.com/etheranl)
