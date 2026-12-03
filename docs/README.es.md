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
- **Selector de alcance de 4 niveles y vista previa en vivo**: Elige entre **Auto** (por defecto), **Sin commit**, **Rama** o **Último commit** con vista previa en tiempo real. El modo **Auto** audita `HEAD~1..HEAD` cuando `main` está limpio para mantener la consistencia entre revisores.
- **Lector Markdown integrado en Orca**: Haz clic en **Resumen**, **Informes** o en cualquier revisor completado para leer `review-summary.md`, informes por agente, resúmenes de corrección e `HISTORY.md` dentro del propio panel con pestañas y saltos clicables `file:line`.
- **Deduplicación de hallazgos entre agentes y salto a línea**: analiza JSON estructurado `reviewdock-findings` (con respaldo Markdown), fusiona hallazgos duplicados con insignia de consenso (`2x`) y permite abrir `file:line` directamente en el editor de Orca con un clic.
- **8 agentes de IA con descubrimiento local**: admite **Codex**, **Devin** (selector de 3 pasos Proveedor → Familia → Nivel sin Fusion, hook opcional `DEVIN_MODEL`), **Antigravity**, **Cursor**, **Claude**, **Pi**, **MiMo Code** y **OpenCode**, leyendo cachés locales en macOS, Linux y Windows.
- **Inglés como base, sigue los 11 idiomas de Orca**: usa inglés por defecto y sigue automáticamente `uiLanguage` (`en`, `zh`, `zh-Hant`, `ko`, `ja`, `es`, `fr`, `pt`, `ru`, `tr`, `de`) en panel, barra de estado, comandos e informes generados; admite `REVIEWDOCK_UI_LOCALE`.
- **Puerta de calidad por rondas**: configura `maxRounds` (`1–20`) y **Aprobar al límite** por separado. Cualquier hallazgo **Medium / High** pendiente bloquea siempre; al límite sin Medium/High, la aprobación automática lista notas bajas sin bloquear.
- **Progreso en vivo, auto-sincronización de rondas y botón Detener**: muestra actividad en streaming, número de ronda y conteo `Alto / Medio / Bajo` tanto para lanzamientos del panel como para rondas `/cr` en chat. Pulsa **Detener** para interrumpir al instante y conservar todos los defectos hallados; **Restablecer** limpia revisores y estado de revisión juntos.
- **Corrección directa, guardrails de convergencia anti-ping-pong y deshacer parche en un clic (desactivada por defecto)**: solo lectura por defecto; incluso activada prohíbe `git commit`, `push` o cambiar de rama. En modo orquestado, **solo la conversación original / coordinador aplica correcciones mínimas en todas las rondas** mientras los revisores en segundo plano permanecen en solo lectura (evitando el ping-pong A↔B); solo los defectos objetivos **Altos / Medios** disparan arreglos. A partir de la segunda ronda se verifican las correcciones anteriores y se comprueba si hay regresiones. Si la ronda anterior tenía defectos bloqueantes y su número se mantiene o aumenta, se pausa la corrección automática (`Pausado · decidir`). Si en ese caso un defecto bloqueante afecta a un archivo corregido en la ronda anterior, se indica que hay oscilación. **Deshacer** requiere un espacio de trabajo Git y un parche guardado (`fix-<agent>.patch`).
- **Resúmenes persistentes concisos**: guarda automáticamente `review-summary.md`, `LATEST-SUMMARY.md` y un historial continuo `HISTORY.md` en `~/.orca/cr-reports/` (sin ensuciar el árbol Git) para no perder contexto.
- **UI nativa y seguridad local**: tokens `--orca-*` claro/oscuro, reordenación por arrastre y teclado (`↑`/`↓`/`←`/`→`), aislamiento estricto de carpetas locales, registro idempotente y guardado fail-closed con `.lock` + SHA-256 en `~/.orca/cr-models.json`. Sin CDN, sin telemetría, sin proxies.

## Capturas de pantalla

<p align="center">
  <img src="../assets/screenshot-dark.png" alt="ReviewDock Tema oscuro" width="49%" />
  <img src="../assets/screenshot-light.png" alt="ReviewDock Tema claro" width="49%" />
</p>

## Agentes compatibles y capacidades

| Agente | Canal directo | Modelo | Razonamiento | Velocidad | Notas |
| --- | --- | :---: | :---: | :---: | --- |
| **Codex** | `orca orchestration` / `agent launch` | ✅ | ✅ | — | Descubierto desde el catálogo local de Orca; Fast sigue al cliente |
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
- `ReviewDock: Cycle Review Preset` — cambia entre Rápido / Equilibrado / Profundo
- `ReviewDock: Refresh Model Catalog` — recarga cachés locales e idioma

Instala la habilidad opcional `/cr` en una línea (sin clonar el repositorio):
```bash
mkdir -p ~/.agents/skills/cr
curl -fsSL https://raw.githubusercontent.com/etheranl/reviewdock/main/skills/cr/SKILL.md -o ~/.agents/skills/cr/SKILL.md
```

## Configuración y rutas

| Ruta / Variable | Propósito |
| --- | --- |
| `~/.orca/cr-models.json` | Configuración persistente (revisores, modelos/nivel/velocidad, preajustes, orden y política). |
| `~/.orca/cr-reports/<project>/<runId>/` | Directorio aislado por ejecución (`run-meta.json`, `spec-<agent>.md`, `<agent>-review.md`). |
| `REVIEWDOCK_UI_LOCALE` | Variable opcional (p. ej. `es`, `en`, `zh`, `ja`) para fijar un idioma. |

## Permisos y privacidad

Solo solicita dos permisos mínimos como plugin `trusted-worker`:
- `workspace:read` — lee el espacio de trabajo enfocado para auditar el proyecto exacto.
- `workspace:write` — abre o cierra la barra lateral derecha desde la barra de estado.

Activar **Aplicar en nuevas terminales** en Devin solo define `DEVIN_MODEL` en lanzamientos oficiales de `devin`.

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
