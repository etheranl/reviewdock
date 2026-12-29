<div align="center">
  <img src="../assets/icon.png" alt="ReviewDock" width="88" height="88" />
  <h1>ReviewDock</h1>
  <p><strong>Ejecuta Codex, Claude, Gemini, Devin y Cursor juntos en Orca para revisar código y planes — detecta errores reales, confirma planes de corrección y aplica parches reversibles, 100 % local.</strong></p>
  <p>
    <a href="https://orca.dev/plugins/etheranl/reviewdock"><strong>Abrir en Orca →</strong></a> ·
    <a href="../CHANGELOG.md">Cambios v2.3.0</a> ·
    <a href="../LICENSE">Licencia MIT</a> ·
    <span>11 idiomas</span>
  </p>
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
  <img src="../assets/cover.png" alt="ReviewDock v2.1.1 — Revisión multiagente de código y planes en Orca con confirmación de plan y parches reversibles" width="100%" />
</div>

---

## ¿Por qué ReviewDock?

- **Detecta puntos ciegos con 8 agentes de IA**: Ejecuta auditorías paralelas e independientes con **Codex**, **Claude**, **Antigravity (Gemini/Claude)**, **Devin**, **Cursor**, **Pi**, **OpenCode** y **MiMo Code**, con seguimiento automático del modelo más reciente (`Latest`), ranuras multimodelo (`+`) y consenso deduplicado `2x`.
- **Revisión unificada de Código y Arquitectura — Convergencia automática sin interruptor**: Cada revisión evalúa **tanto errores de implementación como calidad arquitectónica y de diseño** en 6 alcances (`Auto`, `Sin commit`, `Último commit`, `Rama`, `Repo completo` y `Diseño / Plan (pre-impl)`; en repos limpios o sin Git, `Auto` recurre suavemente a la revisión de plan). `Diseño / Plan (pre-impl)` ofrece **entrada híbrida** (`0–3` documentos de diseño opcionales + delta del chat), verificación de solo lectura sobre el código real y revisión automática sin editar código. Con `>= 2` revisores, usa el selector superior **Veredicto final** para elegir un **★ Lead Reviewer** (sintetiza **1 veredicto de diseño final** incluso en solo lectura, omitiendo revisión cruzada) o dejar la **revisión cruzada intrarronda** automática con convergencia conservadora `issueResolutions`.
- **Barra lateral Apple macOS HIG, hallazgos en vivo y paginador multirronda**: Observa los hallazgos progresivos mientras corren los revisores, navega rondas pasadas (`◀ R1 / R2 ▶`) con sus resúmenes y parches en modo solo lectura, edita **Auto-fix** o el equipo antes de continuar y revierte cambios con `fix-*.patch` LIFO.
- **100 % local, cero telemetría**: Reutiliza tu chat activo de Orca (0 pestañas extra), nunca hace commit/push automático, declara solo **5 capacidades mínimas** y sigue automáticamente los temas claro/oscuro y 11 idiomas de Orca.
- **Dispositivos remotos emparejados de Orca (federación multi-SO)**: Detecta automáticamente espacios de trabajo en servidores Orca emparejados (incluyendo macOS ↔ Windows / Linux), descubre agentes y modelos instalados en remoto, aísla perfiles por host, ejecuta revisiones de forma nativa mediante federación oficial (`--on <environment>`) y sincroniza el progreso, el registro de hallazgos y los informes Markdown en tu barra lateral local sin permisos adicionales.

## Inicio rápido en 2 pasos

1. **Instala en Orca**: Haz clic en [**Abrir en Orca**](https://orca.dev/plugins/etheranl/reviewdock) o ejecuta:
   ```bash
   orca plugin install etheranl/reviewdock
   ```
   *(O en Orca: **Configuración → Plugins → Añadir plugin → Desde URL Git…** → `https://github.com/etheranl/reviewdock`. Orca muestra las 5 capacidades exactas antes de habilitarlo.)*
2. **Elige alcance y revisores, y pulsa Iniciar revisión**: Abre `ReviewDock` en la barra de estado, elige alcance y revisores (**★ Lead** para curación directa o sin Lead para revisión cruzada automática) y pulsa **Iniciar revisión** — informes, registro priorizado, saltos `file:line` y parches deshacibles aparecen en la barra lateral.

## Galería visual

<table>
  <tr>
    <td width="50%">
      <img src="../assets/screenshot-dark.png" alt="Alcance unificado en 6 niveles, Auto-fix superior, barra lateral Apple macOS HIG y ranuras extra" width="100%" />
      <p align="center"><strong>Configuración unificada, Auto-fix superior y ranuras (+)</strong><br/><sub>Alcance en 6 niveles, Auto-fix arriba, barra lateral macOS HIG, hook Codex Fast, selector Devin y ranuras (+)</sub></p>
    </td>
    <td width="50%">
      <img src="../assets/screenshot-lead-flow.png" alt="Paginador multirronda, curación Lead, triaje en línea y deshacer parche por ronda" width="100%" />
      <p align="center"><strong>Paginador multirronda, curación Lead y deshacer por ronda</strong><br/><sub>Paginador ◀ R1 / R2 ▶, prioridad #1/#2, triaje en línea, Deshacer parche por ronda y barra inferior compacta</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="../assets/screenshot-architecture.png" alt="Plan de corrección aprobado, hallazgos en vivo, barra Detener de 48px y lector Markdown" width="100%" />
      <p align="center"><strong>Hallazgos en vivo, plan de corrección y lector Markdown</strong><br/><sub>Plan confirmado antes de editar, vista previa en vivo, barra Detener de 48px y lector integrado</sub></p>
    </td>
    <td width="50%">
      <img src="../assets/screenshot-light.png" alt="Tema claro nativo macOS con tokens adaptativos de Orca y registro multirronda" width="100%" />
      <p align="center"><strong>Tema claro macOS y cuidado local-first</strong><br/><sub>Tokens nativos de Orca, 11 idiomas, Auto-fix superior, registro multirronda y cero telemetría</sub></p>
    </td>
  </tr>
</table>

## Agentes compatibles

| Agente | Canal | Modelo | Esfuerzo | Velocidad / Fast | Notas |
| --- | --- | :---: | :---: | :---: | --- |
| **Codex** | `orca orchestration` / `agent launch` | ✅ | ✅ | CLI terminal (`serviceTier`) | Catálogo local de Orca; **Fast** opcional inyecta `-c service_tier=priority` solo en terminal durante ejecuciones activas |
| **Devin** | `orca orchestration` / `agent launch` | ✅ | Vía ID modelo | ✅ | Selector Proveedor → Familia → Esfuerzo; hook `DEVIN_MODEL` acotado a ejecuciones activas |
| **Antigravity** | `orca orchestration` / `agent launch` | ✅ | ✅ | ✅ | Catálogo local (`z1:` Zstd); admite copias extra `+` |
| **Claude** | `orca orchestration` / `agent launch` | ✅ | ✅ | Vía variante | Fast independiente sigue la configuración del cliente |
| **Cursor** | `orca orchestration` / `agent launch` | ✅ | — | ✅ | Admite `auto` e IDs explícitos |
| **Pi** | `orca orchestration` / `agent launch` | ✅ | ✅ | ✅ | Mapea esfuerzo a `--thinking` |
| **OpenCode** | `orca orchestration` / `agent launch` | ✅ | — | ✅ | Usa `default` o ID explícito |
| **MiMo Code** | `orca orchestration` / `agent launch` | — | — | — | Sigue la configuración del cliente |

## Permisos y seguridad local

ReviewDock funciona como plugin `trusted-worker` con **5 capacidades mínimas** — cero APIs en la nube, cero telemetría, cero proxies y cero commits automáticos:

| Capacidad / Mecanismo | Alcance local exacto |
| --- | --- |
| `workspace:read` / `workspace:write` | Identifica el workspace enfocado, abre/cierra la barra lateral y salta a `file:line` en el editor de Orca. |
| `agent:read` / `agent:launch` / `terminal:send` | Reutiliza tu chat/terminal activo (0 pestañas extra), lanza revisores en paralelo y entrega señales de parada. |
| Hooks `agent.launch.before` acotados | Inyecta `-c service_tier=priority` (Codex CLI) o `DEVIN_MODEL` **solo durante una revisión activa de ReviewDock** en ese workspace — nunca edita `~/.codex/config.toml` ni sesiones ajenas. |
| Parches reversibles y protección Bot Home | Captura `fix-origin.patch` / `fix-reviewer-<slot>.patch` para **Deshacer / Reaplicar** LIFO; cuando el chat actual (no revisor) corrige, primero comunica su plan (`fix-plan.md`) y espera confirmación del revisor antes de editar código; los chats de Orca Bots ejecutan estrictamente 1 ronda en solo lectura (`bot-home-readonly`), protegiendo `SOUL.md`, `MEMORY.md` y `bot.json`. |
| Cierre automático de sub-sesiones (opcional) | Activo por defecto: libera sub-revisores terminados, elimina sesiones temporales Devin CLI (`rm --force`) y archiva de forma recuperable sesiones Codex (`codex archive`) por huellas locales de solo lectura (`sessions.db`, `~/.codex/sessions`), preservando siempre tu chat principal; desactivar pasa `--keep-open`. |

## Opcional: Skill de chat `/cr`

Instala la skill en inglés fijada a `v2.3.0` para iniciar ciclos multirronda con `/cr` en cualquier chat de proyecto:

```bash
mkdir -p ~/.agents/skills/cr
curl -fsSL https://raw.githubusercontent.com/etheranl/reviewdock/v2.3.0/skills/cr/SKILL.md -o ~/.agents/skills/cr/SKILL.md
```

<details>
<summary><strong>Referencia completa, comandos y ubicaciones de archivos</strong></summary>

- **Perfiles por worktree (`workspaceProfiles`)**: herencia de 3 niveles en `~/.orca/cr-models.json` (`.lock` + SHA-256 CAS).
- **Alcance unificado de 6 niveles, revisión Diseño/Plan pre-impl, Auto-fix superior y barra fija estilo macOS**: `Auto` (recurre a la revisión de plan si el repo está limpio), `Sin commit`, `Último commit`, `Rama`, `Full repo` y `Diseño / Plan (pre-impl)` (híbrido `0–3` docs + delta del chat, verificación de código en solo lectura, revisión in-place de docs del repo o `revised-proposal.md` + guardia anticódigo); `findings-ledger.json` (`RD-NNN`); `>= 2` revisores con Lead ejecutan curación directa y sin Lead ejecutan revisión cruzada intrarronda automática; **Auto-fix** ubicado arriba en vistas inactiva y continuable con barra inferior compacta estilo macOS, `owner-notes.md` (`0o600`) y **Reintentar faltantes (n)**.
- **Convergencia al detener y cachés locales de solo lectura**: **Detener** cierra siempre las rondas interrumpidas como `STOPPED`. Para descubrir modelos realiza lecturas locales de solo lectura de `agent-model-catalog.db`, `profile-state.db`, `acp-messages` y `devin models list`; `DEVIN_MODEL` se aplica a `devin acp` en ejecuciones activas salvo que se pase `--model` explícito.
- **Comandos**: `ReviewDock: Toggle Panel`, `ReviewDock: Start Workspace Review`, `ReviewDock: Refresh Model Catalog`; variable `REVIEWDOCK_UI_LOCALE`.

</details>

## Licencia

[MIT](../LICENSE) © [etheranl](https://github.com/etheranl)
