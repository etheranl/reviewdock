<div align="center">
  <img src="../assets/icon.png" alt="ReviewDock" width="88" height="88" />
  <h1>ReviewDock</h1>
  <p><strong>Mesa de trabajo de revisión de código multiagente para Orca</strong></p>
  <p>
    <a href="../README.md">English</a> ·
    <a href="README.zh-CN.md">简体中文</a> ·
    <a href="README.zh-TW.md">繁體中文</a> ·
    <a href="README.ja.md">日本語</a> ·
    <a href="README.ko.md">한국어</a> ·
    <strong>Español</strong> ·
    <a href="README.fr.md">Français</a> ·
    <a href="README.pt.md">Português</a> ·
    <a href="README.ru.md">Русский</a> ·
    <a href="README.tr.md">Türkçe</a> ·
    <a href="README.de.md">Deutsch</a>
  </p>
  <p>
    <a href="https://orca.dev/plugins/etheranl/reviewdock">Página del plugin en Orca</a> ·
    <a href="../CHANGELOG.md">Historial de cambios</a> ·
    <a href="../LICENSE">Licencia MIT</a>
  </p>
  <img src="../assets/cover.png" alt="Portada de ReviewDock" width="100%" />
</div>

---

**ReviewDock** es una mesa de trabajo *local-first* en la barra lateral y de estado de [Orca](https://orca.dev). Selecciona de 1 a N revisores entre 8 agentes de IA, ajusta modelos y razonamiento en un solo lugar, aplica un límite máximo de rondas y lanza auditorías paralelas de solo lectura sobre tu proyecto activo — sin llamadas externas, sin proxies y siguiendo automáticamente el idioma y tema de Orca.

## Inicio rápido

1. **Instala ReviewDock**:
   - **CLI**:
     ```bash
     orca plugin install etheranl/reviewdock
     ```
   - **Interfaz de Orca**: abre **Settings → Plugins → Add plugin → From a Git URL…** e introduce `https://github.com/etheranl/reviewdock` (o instálalo desde la [Página del plugin en Orca](https://orca.dev/plugins/etheranl/reviewdock)).
   *(Antes de activar un plugin con código, Orca muestra los permisos exactos y pide confirmación con `--approve <fingerprint>`.)*
2. **Abre el panel**: haz clic en `ReviewDock` en la barra de estado (o ejecuta `ReviewDock: Toggle Panel` en la paleta de comandos).
3. **Configura tu equipo**: elige un preajuste (`Rápido` / `Equilibrado` / `Profundo`) o personaliza modelos, nivel y revisores.
4. **Lanza una revisión**:
   - Pulsa **Iniciar revisión** para lanzar en paralelo a todos los revisores seleccionados (incluido **Codex**) en el espacio de trabajo activo y guardar informes independientes en `~/.orca/cr-reports/`.
   - *(Opcional)* Escribe `/cr` en el chat del proyecto (con [`skills/cr/SKILL.md`](../skills/cr/SKILL.md) instalado) para ejecutar un ciclo automático multirronda **revisión → corrección → reverificación**.

## Características principales

- **Reutilización del chat activo y orquestación nativa de Orca (0 pestañas extra)**: Reutiliza tu chat nativo activo abierto (`orca agent send`, Orca `1.4.287+`) o terminal de agente enfocado y despacha a los 8 revisores (incluidos **Codex** y **Devin**) nativamente mediante **Orca Orchestration** (`orca orchestration worker-start`). Orca libera automáticamente cada worker al terminar y conserva tu conversación intacta (con respaldo a un único coordinador Orca en versiones antiguas).
- **Perfiles independientes por proyecto / worktree (`workspaceProfiles`)**: Guarda automáticamente revisores, modelos/nivel/velocidad, preajustes, política y enfoque por worktree en `~/.orca/cr-models.json` sin ensuciar ningún repositorio Git. Resuelve en 3 niveles (**sobrescritura del worktree actual → herencia de solo lectura del sibling más reciente del mismo repo hasta editar/lanzar → predeterminado global**), con una barra superior compacta para **Usar como global** y **Restaurar predeterminado**.
- **Selector de 2 modos (`Código` / `Arquitectura`)**: Cambia entre revisión de **Código** y revisión de **Arquitectura** y diseño técnico (guardada por worktree con herencia en 3 niveles). En modo **Arquitectura**, un árbol Git limpio nunca bloquea el inicio (recurre a la arquitectura del repo + propuesta del chat), el chat coordinador reutilizado resume la propuesta en `<reportDir>/proposal-brief.md` antes de lanzar revisores en paralelo, y **ambos controles `autoFix` y `fixWithReviewer` están habilitados** (modificación sensible al objetivo: edita código/docs con `fix-*.patch` deshacibles en repositorios de código, o revisa `proposal-brief.md` / `round-<r>/revised-proposal.md` en propuestas de chat; solo `bot-home-readonly` permanece estrictamente de 1 ronda en solo lectura).
- **Compatibilidad con el área Orca Bots**: Invoca ReviewDock directamente desde cualquier chat de Orca Bots para revisar la **conversación actual** sin configuración adicional (`bot-home-readonly`, estrictamente de 1 ronda en solo lectura; destila el contexto del chat en `proposal-brief.md` mientras protege `SOUL.md`, `MEMORY.md`, `bot.json` y todos los archivos de Bot Home).
- **Alcance de revisión de 5 niveles y vista previa en vivo**: Elige entre **Auto** (por defecto), **Sin commit**, **Rama**, **Último commit** o **Todo el repo** (`Full repo`) con vista previa en tiempo real del rango y del ejecutor de correcciones. **Auto** audita `HEAD~1..HEAD` en un `main` limpio; **Full repo** audita proyectos Git y no-Git omitiendo automáticamente `.gitignore`, dependencias, cachés de compilación y binarios.
- **Lector Markdown integrado en Orca**: Haz clic en **Resumen**, **Informes** o en cualquier revisor completado para leer `review-summary.md`, informes por agente, resúmenes de corrección e `HISTORY.md` dentro del propio panel con pestañas y saltos clicables `file:line`.
- **Registro por hallazgo (`findings-ledger.json`), IDs estables `RD-NNN` y triaje en panel**: analiza JSON estructurado `reviewdock-findings` (con `evidence` opcional y respaldo Markdown), asigna IDs deterministas entre rondas (`RD-001`, …) mediante `<reportDir>/findings-ledger.json` y el script síncrono `<reportDir>/prepare-triage.mjs`, marca bloqueadores sin evidencia como **Sin evidencia**, rastrea tres estados ortogonales (`validity`, `disposition`, `verification`) junto con insignias de consenso (`2x`), y permite saltar a `file:line` o decidir por hallazgo (**Corregir / Descartar / Aceptar riesgo** con motivo opcional).
- **Curación integral opcional del Lead Reviewer y diagrama compacto en vivo**: Designa un único **Lead Reviewer** opcional (`★ Lead`, persistido por worktree con herencia en 3 niveles; se limpia automáticamente al deseleccionar/eliminar; se omite con 1 revisor) en cualquier tarjeta seleccionada (incluidas ranuras extra como `codex__2`), junto a un diagrama compacto en vivo (`Revisores → [★ Lead →] Fix / Solo lectura`) en el panel. El Lead participa en la revisión independiente de Ronda 1 (aislamiento O8) y en la revisión cruzada, y luego ejecuta una **curación y confirmación final de solo lectura** (reutilizando su sesión activa con respaldo preservando modelo y hooks): **fusiona duplicados/síntomas** en causas raíz canónicas (`merged`/`mergedInto` con absorción de fuentes y validación fail-closed de ciclos/destinos), **reordena por prioridad** (`#1`, `#2`, … en el registro, resumen, panel y colas de corrección), **audita contra el código fuente** (incluyendo auditoría del `git diff` y `fix-*.patch` en Ronda 2+ para detectar ediciones irrazonables), **recalifica severidades** (tanto elevaciones hacia autofix como rebajas fuera de autofix preservando `originalSeverity`) y **descarta falsos positivos y cambios irrazonables, sobreingenierizados o fuera de alcance** (`rejectionCategory`), fallando cerrado como `INCOMPLETE` si falta o es inválido; en modo Arquitectura produce la **Recomendación final de arquitectura confirmada por el Lead** consolidada, priorizada y con una sección explícita de **Propuestas rechazadas / descartadas**.
- **Ranuras paralelas multimodelo en la misma herramienta (copias `+`)**: Pulsa `+` en cualquier tarjeta para crear ranuras extra por worktree (`<agent>__2`, hasta 4 instancias por herramienta / 12 ranuras extra en total), ejecutando por ejemplo **Antigravity** con **Claude Opus** y **Gemini** en paralelo con modelo/nivel/velocidad propios, informes independientes (`<slotId>-review.md`) y consenso deduplicado `2x`. Varios lotes de Devin con modelos distintos se lanzan en serie automáticamente para evitar colisiones de `DEVIN_MODEL`.
- **8 agentes de IA con descubrimiento local en vivo (`z1:` Zstd + respaldo de Devin)**: admite **Codex**, **Devin** (selector de 3 pasos Proveedor → Familia → Nivel sin Fusion, hook opcional `DEVIN_MODEL`, caché de Devin Desktop con respaldo `orca-cache`), **Antigravity**, **Cursor**, **Claude**, **Pi**, **MiMo Code** y **OpenCode**, decodificando de forma transparente las filas `z1:` comprimidas con Zstd de `agent-model-catalog.db` en macOS, Linux y Windows.
- **Inglés como base, sigue los 11 idiomas de Orca**: usa inglés por defecto y sigue automáticamente `uiLanguage` (`en`, `zh`, `zh-Hant`, `ko`, `ja`, `es`, `fr`, `pt`, `ru`, `tr`, `de`) en panel, barra de estado, comandos e informes generados; admite `REVIEWDOCK_UI_LOCALE`.
- **Puerta de calidad determinista, verificación, cobertura y aprobación en un clic**: configura `maxRounds` (`1–5` en el panel; los valores guardados hasta `20` siguen aplicándose) y **Autoaprobar solo Low** por separado (aplica en todas las rondas). Los hallazgos **Medium / High** siempre bloquean; los informes no analizables y los de ronda 2+ sin `reviewdock-verification` obligatorio fallan en cerrado como `INCOMPLETE` (`unparsedReport` / `missingVerification`, sin disparar falsamente el cortacircuitos de convergencia); las auditorías **Full repo** rastrean `reviewdock-coverage` y limitan aprobaciones incompletas a `PASS_WITH_NOTES`; los bloqueadores descartados (`skipped`) o disputados en ronda 2+ quedan en `NEEDS_SIGN_OFF` (retirar una disputa exige evidencia verificada) con barra **Aprobar**; las decisiones del usuario pasan a `PASS_WITH_NOTES` conservando cada motivo; los resúmenes de regresión muestran el progreso `n / N`, conteos reportados/únicos confirmados por revisor y el aviso de revisor único (`review-summary.md` es la única fuente de verdad del veredicto).
- **Continuación manual — Corrección `+1` con escritura Y siguiente ronda en solo lectura con notas del propietario (ambos modos)**:
  - **Autocorrección con escritura (`autoFix = true`, Código y Arquitectura)**: ReviewDock mantiene la parada estricta automática en `maxRounds`. Cuando una ejecución con autocorrección habilitada termina o se pausa aún con bloqueadores accionables **High / Medium** (respetando decisiones del usuario y curación del Lead; nunca en `bot-home-readonly`), aparece **Corregir y revisar +1 ronda** (`cr.continueFixAndReReview`), que extiende solo el `maxRounds` de **esa ejecución** en `run-meta.json` sin tocar `~/.orca/cr-models.json`, conserva `runDir`, `findings-ledger.json` (`RD-NNN`, decisiones del usuario, curación del Lead) y `fix-*.patch` para deshacer en LIFO, ejecuta un único ciclo en `round-<N+1>/` y vuelve a detenerse.
  - **Pausa en solo lectura y siguiente ronda manual (`autoFix = false`, Código y Arquitectura)**: Tras completar la ronda `r` en solo lectura sin modificar archivos, ReviewDock pausa para tu inspección y muestra un campo compacto opcional de **notas del propietario** + botón **Continuar a Ronda `r+1`** (`cr.continueNextRound`). No modifica `~/.orca/cr-models.json`, guarda de forma segura cualquier nota opcional (`<= 16 KiB`) en `round-<r+1>/owner-notes.md` (`0o600`, nunca inyectada en comandos de shell), vuelve a capturar el estado del workspace (incluyendo ediciones manuales hechas en pausa), conserva `findings-ledger.json` (`RD-NNN` y decisiones del usuario) y ejecuta la ronda `r+1` en solo lectura antes de pausar de nuevo (repetible `R1 → R2 → R3 → …`).
- **Reintentar solo revisores faltantes y cierre inmediato al omitir**: Cuando una ronda termina en `INCOMPLETE` o `STOPPED`, **Reintentar faltantes (n)** copia los informes válidos de la misma ronda (incluidos `proposal-brief.md`, contexto de convergencia de ronda 2+, tiempos originales y tus decisiones de triaje) a una nueva ejecución inmutable y relanza **solo** los revisores fallidos, ausentes, no analizables, sin verificación o con cambio de modelo — con botón secundario **Reintentar todo**, etiquetas **Conservado**, respaldo automático a reejecución completa si cambia el código y **Cerrar válidos** sin lanzar sesiones si desmarcas los revisores fallidos.
- **Modelo unificado de Arquitectura de 1 ronda (`1 ronda = Independiente + Revisión cruzada + Lead`)**: Cada revisor realiza de forma independiente una evaluación arquitectónica completa bajo el mismo criterio unificado (sin división por enfoques). Dentro de **UNA sola ronda `r`**, las ejecuciones de Arquitectura con 2+ revisores siguen **subfase `r.1` revisión independiente paralela** (aislamiento estricto O8) → **subfase `r.2` revisión cruzada intrarronda paralela** (`<slotId>-cross-review.md`, leyendo los informes `r.1` de pares con aislamiento O8 dentro de `r.2` y reutilizando sesiones activas — ¡nunca consume la Ronda 2!) → **subfase `r.3` curación y decisión del Lead** (si hay Lead; 1 revisor omite `r.2`/`r.3`). Con `autoFix = true`, se aplican los cambios aprobados (código/docs o revisión de propuesta) y la ronda `r+1` (completa `independiente + cruzada + Lead`) los verifica hasta `maxRounds`; con `autoFix = false`, la ejecución pausa tras la ronda `r` para tu inspección y continuación opcional (los artefactos previos de v1.6.2 siguen siendo 100 % legibles).
- **Controles separados de autocorrección y revisor, vista previa en vivo, anti-ping-pong y deshacer con parches por rol**:
  - **Corregir y re-revisar** (activado por defecto en nuevas instalaciones; las configuraciones previas con `false` explícito permanecen en solo lectura al migrar): permite **únicamente a tu conversación original reutilizada** aplicar parches mínimos en un workspace Git mientras los revisores en segundo plano siguen en solo lectura. Sin conversación original reutilizable o sin Git, degrada limpiamente a solo lectura (nunca deja que los revisores editen en silencio) con una vista previa en vivo justo debajo.
  - Subinterruptor **Permitir corrección por revisor** (desactivado por defecto; deshabilitado conservando su estado guardado cuando el interruptor principal está apagado): con `>= 2` revisores ejecuta primero una auditoría paralela de solo lectura y luego despacha de forma estrictamente **secuencial** solo a los revisores que reportaron bloqueos High/Medium confirmados (los hallazgos consensuados pertenecen solo al primer proponente; cada ranura captura su propio `fix-reviewer-<slotId>.patch` aislado) antes de la verificación de regresión de Ronda 2+; con un único revisor permite autocorrección directa mostrando el aviso **«La corrección no fue re-verificada de forma independiente»**.
  - Nunca ejecuta `git commit`, `push` ni cambia de rama. Solo los defectos objetivos **High / Medium** disparan arreglos; desde la ronda 2 aplica verificación estricta de regresión y cortacircuito ante oscilación/no convergencia (`Pausado · decidir`), con **Deshacer / Reaplicar** mediante parches por rol (`fix-origin.patch` / `fix-reviewer-<agent>.patch`, compatible con `fix-<agent>.patch`).
- **Convergencia inmediata al detener, liberación de workers y limpieza nativa estricta**: **Detener** encadena `orca orchestration worker-stop` + `worker-release` (y `--interrupt` para coordinadores en terminal enfocada), converge con límite de tiempo, captura parches parciales para Deshacer y garantiza que los informes incompletos concluyan `STOPPED` (nunca falsamente `PASS`). Con **Cerrar sub-sesiones al terminar** activo (por defecto), los workers finalizados se liberan y solo se limpian si coinciden huellas multifactor exclusivas de worker (`spec-<agent>.md`, `taskId` o UUID no coordinador): **Devin** elimina sesiones temporales (`rm --force`), **Codex** solo archiva de forma recuperable (`codex archive <uuid>`) y las sesiones del coordinador/usuario quedan siempre protegidas. Desactivarlo pasa `--keep-open` y omite toda limpieza.
- **Resúmenes persistentes concisos**: guarda automáticamente `review-summary.md`, `LATEST-SUMMARY.md` y un historial continuo de 50 ejecuciones `HISTORY.md` en `~/.orca/cr-reports/` (sin ensuciar el árbol Git) para no perder contexto.
- **UI nativa y seguridad local**: tokens `--orca-*` claro/oscuro, reordenación por arrastre y teclado (`↑`/`↓`/`←`/`→`), aislamiento estricto de carpetas locales, registro idempotente y guardado fail-closed con `.lock` + SHA-256 en `~/.orca/cr-models.json`. Sin CDN, sin telemetría, sin proxies.

## Capturas de pantalla

<p align="center">
  <img src="../assets/screenshot-dark.png" alt="ReviewDock Tema oscuro" width="49%" />
  <img src="../assets/screenshot-light.png" alt="ReviewDock Tema claro" width="49%" />
</p>

## Agentes compatibles y capacidades

| Agente | Canal directo | Modelo | Razonamiento | Velocidad | Notas |
| --- | --- | :---: | :---: | :---: | --- |
| **Codex** | `orca orchestration` / `agent launch` | ✅ | ✅ | Terminal CLI (`serviceTier`) | Descubierto desde el catálogo local de Orca; Fast inyecta `-c service_tier=priority` vía `agent.launch.before` en lanzamientos Terminal CLI (el Chat nativo sigue al cliente) |
| **Devin** | `orca orchestration` / `agent launch` | ✅ | Vía ID modelo | ✅ | Configura `DEVIN_MODEL` automáticamente vía hook `agent.launch.before` |
| **Antigravity** | `orca orchestration` / `agent launch` | ✅ | ✅ | ✅ | Detectado en catálogo local de Orca |
| **Claude** | `orca orchestration` / `agent launch` | ✅ | ✅ | Vía variante | Modo rápido independiente sigue el cliente |
| **Cursor** | `orca orchestration` / `agent launch` | ✅ | — | ✅ | Admite `auto` e IDs explícitos |
| **Pi** | `orca orchestration` / `agent launch` | ✅ | ✅ | ✅ | Mapea el nivel a `--thinking` |
| **OpenCode** | `orca orchestration` / `agent launch` | ✅ | — | ✅ | Usa `default` o ID explícito |
| **MiMo Code** | `orca orchestration` / `agent launch` | — | — | — | Modelo y velocidad definidos en el cliente |

## Comandos y habilidad opcional `/cr`

Busca **ReviewDock** en la paleta de comandos de Orca:
- `ReviewDock: Toggle Panel` — abre/cierra el panel lateral
- `ReviewDock: Start Workspace Review` — inicia una revisión de solo lectura en el proyecto activo
- `ReviewDock: Refresh Model Catalog` — recarga cachés locales e idioma

Instala la habilidad opcional `/cr` en una línea (sin clonar el repositorio):
```bash
mkdir -p ~/.agents/skills/cr
curl -fsSL https://raw.githubusercontent.com/etheranl/reviewdock/v1.6.2/skills/cr/SKILL.md -o ~/.agents/skills/cr/SKILL.md
```

## Configuración y rutas

| Ruta / Variable | Propósito |
| --- | --- |
| `~/.orca/cr-models.json` | Configuración persistente (valores globales, `workspaceProfiles` por worktree con `leadReviewer`, `extraSlots` y enfoque independiente, modelos/nivel/velocidad, preajustes, orden y política de rondas y corrección). |
| `~/.orca/cr-reports/<project>/<runId>/` | Directorio aislado por ejecución (`run-meta.json`, registro `findings-ledger.json`, script síncrono `prepare-triage.mjs`, `spec-<slotId>.md`, `<slotId>-review.md`, `review-summary.md` y parches por rol `fix-origin.patch` / `fix-reviewer-<slotId>.patch`, compatible con `fix-<agent>.patch`). |
| `~/.orca/cr-reports/<project>/HISTORY.md` | Registro idempotente de las últimas 50 revisiones junto a `LATEST-SUMMARY.md` (nunca modifica tu repositorio Git). |
| `REVIEWDOCK_UI_LOCALE` | Variable opcional (p. ej. `es`, `en`, `zh`, `ja`) para fijar un idioma. |

## Permisos y privacidad

ReviewDock se ejecuta como plugin `trusted-worker` de Orca y declara cinco permisos en `orca-plugin.json`:
- `workspace:read` — lee la identidad del espacio de trabajo enfocado y la lista de espacios locales para auditar el proyecto exacto.
- `workspace:write` — abre o cierra la barra lateral derecha de Orca desde la barra de estado y ejecuta acciones de interfaz como saltar a hallazgos en el editor.
- `agent:read` — consulta los agentes y conversaciones activas del espacio de trabajo para reutilizar tu chat existente y seguir el progreso de la revisión.
- `agent:launch` — inicia sesiones coordinadoras o agentes revisores de forma nativa mediante Orca.
- `terminal:send` — envía instrucciones de revisión y señales de detención a terminales o conversaciones de agentes en ejecución reutilizables.

### Cierre automático de subrevisiones (activado por defecto)
- Cuando está activado, ReviewDock libera los trabajadores de subrevisión finalizados, **elimina permanentemente** las sesiones de subrevisión coincidentes de Devin CLI (`devin rm --force`) y **archiva** de forma recuperable las sesiones coincidentes de Codex (`codex archive`, nunca llama a `delete`).
- Para coincidir únicamente con subrevisores iniciados por ReviewDock (estrictamente mediante huellas exclusivas de trabajador: `spec-<slotId>.md`, `taskId` y UUID de sesión del trabajador, nunca directorios ni rutas simples de informes), el plugin realiza lecturas **locales de solo lectura** de `sessions.db` de Devin (texto del chat) y de los archivos rollout de Codex en `~/.codex/sessions`. Nunca sube datos y preserva siempre el chat coordinador y las sesiones del usuario. Desactivar esta opción pasa `--keep-open` y omite toda limpieza nativa.

### Cachés locales y archivos de estado en solo lectura
- Para el selector de modelos y la desambiguación del foco multichat, ReviewDock lee localmente en solo lectura `agent-model-catalog.db` de Orca, `profile-state.db` de Orca (extrayendo solo `uiLanguage` y los campos de pestaña activa de `workspaceSession` mediante `json_extract` de SQLite), los metadatos `acp-messages` de Devin Desktop y la salida local de `devin models list` cuando no hay caché de Desktop. No realiza peticiones de red ocultas, telemetría ni cambios de proxy.

### Hooks de inicio (`agent.launch.before`: `DEVIN_MODEL` y Codex `-c service_tier`)
- **Hook de terminal Codex `Fast` (`serviceTier`)**: Cuando una ranura de Codex activa **Fast** (desactivado por defecto) en un modelo con `serviceTier`, ReviewDock inyecta `-c service_tier=priority` (o el nivel anunciado por el modelo) en el comando CLI de Codex **solo durante una revisión activa de ReviewDock en ese espacio de trabajo**. Nunca modifica lanzamientos normales fuera de ReviewDock ni `~/.codex/config.toml`, y solo se aplica a lanzamientos **Terminal CLI** (las sesiones de Chat nativo de Orca no invocan `agent.launch.before`).
- **Devin `DEVIN_MODEL` — Aplicar en nuevas terminales desactivado (por defecto, `devinLaunchHook: false`)**: ReviewDock inyecta el `DEVIN_MODEL` elegido en las revisiones de Devin iniciadas por ReviewDock y en lanzamientos de Devin dentro de un espacio de trabajo **mientras haya una revisión activa de Devin en curso** (porque Orca lanza `devin acp` y envía los prompts después por ACP, por lo que la línea de comandos por sí sola no basta para distinguirlos). Los lanzamientos con `--model` explícito o que apunten a un spec ajeno no se modifican.
- **Devin `DEVIN_MODEL` — Aplicar en nuevas terminales activado (`devinLaunchHook: true`)**: define `DEVIN_MODEL` en todos los lanzamientos oficiales de `devin` de ese espacio de trabajo sin `--model` explícito; nunca modifica configuraciones globales ni inyecta proxies. **Obsoleto**: este interruptor se eliminará en una versión futura; las configuraciones que ya lo tienen activado seguirán funcionando hasta entonces.

## Preguntas frecuentes

- **¿Cuándo usar «Iniciar revisión» frente a `/cr`?**  
  Pulsa **Iniciar revisión** en el panel lateral para lanzar en un clic todos los revisores seleccionados (incluido Codex) en paralelo. Escribe `/cr` en el chat del proyecto (con la skill opcional) cuando quieras un bucle automático multirronda **revisión → corrección → reverificación**.
- **¿Cómo cambio el idioma del panel y los informes?**  
  Parte de inglés y sigue automáticamente **Configuración de Orca → Idioma** en los 11 idiomas. Tras cambiarlo, pulsa actualizar arriba a la derecha.
- **No aparece un modelo recién instalado en Orca o Devin.**  
  Pulsa el icono de actualizar arriba a la derecha (o `ReviewDock: Refresh Model Catalog`).

## Desarrollo y pruebas

```bash
orca plugin validate .          # Validar manifiesto, permisos y recursos
orca plugin test .              # Suite completa aislada (incluye Chromium CSP DOM)
orca plugin dev watch .         # Recarga en vivo durante el desarrollo
orca plugin release-entry . --json
```

## Licencia

[MIT](../LICENSE) © [etheranl](https://github.com/etheranl)
