<div align="center">
  <img src="../assets/icon.png" alt="ReviewDock" width="88" height="88" />
  <h1>ReviewDock</h1>
  <p><strong>Deja que Codex, Claude, Gemini, Devin y Cursor revisen juntos tu código y arquitectura en Orca — 100 % local.</strong></p>
  <p>
    <a href="https://orca.dev/plugins/etheranl/reviewdock"><strong>Abrir en Orca →</strong></a> ·
    <a href="../CHANGELOG.md">Cambios v1.7.0</a> ·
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
  <img src="../assets/cover.png" alt="ReviewDock v1.7.0 — Banco de revisión multiagente de código y arquitectura para Orca" width="100%" />
</div>

---

## ¿Por qué ReviewDock?

- **Detecta puntos ciegos con 8 agentes de IA**: Ejecuta auditorías paralelas e independientes con **Codex**, **Claude**, **Antigravity (Gemini/Claude)**, **Devin**, **Cursor**, **Pi**, **OpenCode** y **MiMo Code**, además de ranuras multimodelo del mismo agente (`+`) con consenso deduplicado `2x`.
- **★ Lead Reviewer cura y elimina ruido**: Designa un **★ Lead Reviewer** opcional para fusionar duplicados en causas raíz, priorizar bloqueadores `#1/#2`, auditar diffs de corrección desde la Ronda 2+, recalificar severidades y descartar falsos positivos o sobreingeniería.
- **Revisión unificada de Código y Arquitectura — Convergencia automática sin interruptor**: Cada revisión evalúa **tanto errores de implementación como calidad arquitectónica y de diseño** en 6 alcances (`Auto`, `Sin commit`, `Último commit`, `Rama`, `Repo completo` y `Conversación / Propuesta`; en repos limpios o sin Git, `Auto` recurre suavemente a `Conversación / Propuesta`). Con `>= 2` revisores, elegir **★ Lead Reviewer** ejecuta curación directa del Lead (sin revisión cruzada); sin Lead, ejecuta automáticamente **revisión cruzada intrarronda entre pares**. Compatible con **Autocorrección** (con parches `fix-*.patch` LIFO) o pausa de solo lectura con notas opcionales.
- **100 % local, cero telemetría**: Reutiliza tu chat activo de Orca (0 pestañas extra), nunca hace commit/push automático, sin servidores externos ni proxies, y sigue automáticamente los temas claro/oscuro y 11 idiomas de Orca.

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
      <img src="../assets/screenshot-dark.png" alt="Registro de hallazgos curado con prioridad Lead, consenso 2x y deshacer parche" width="100%" />
      <p align="center"><strong>Registro curado y deshacer parche</strong><br/><sub>Prioridad #1/#2, consenso 2x, filtrado de ruido, triaje en línea, Deshacer y +1 ronda manual</sub></p>
    </td>
    <td width="50%">
      <img src="../assets/screenshot-lead-flow.png" alt="Lead Reviewer, pipeline de roles en vivo y Codex Fast" width="100%" />
      <p align="center"><strong>★ Lead Reviewer, Auto-fix superior y Codex Fast</strong><br/><sub>Alcance unificado en 6 niveles, Auto-fix en la parte superior, barra inferior compacta estilo macOS, hook Codex Fast y selector Devin</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="../assets/screenshot-architecture.png" alt="Revisión cruzada de Arquitectura, lector integrado y notas del propietario" width="100%" />
      <p align="center"><strong>Revisión cruzada automática y continuación con notas</strong><br/><sub>Revisión cruzada automática sin Lead o curación directa del Lead, lector Markdown integrado y notas opcionales</sub></p>
    </td>
    <td width="50%">
      <img src="../assets/screenshot-light.png" alt="Tema claro adaptativo de Orca con reordenación por arrastre y 11 idiomas" width="100%" />
      <p align="center"><strong>Tema claro y cuidado local-first</strong><br/><sub>Tokens nativos de Orca, 11 idiomas, arrastrar para ordenar y copias multimodelo (+)</sub></p>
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
| Parches reversibles y protección Bot Home | Captura `fix-origin.patch` / `fix-reviewer-<slot>.patch` para **Deshacer / Reaplicar** LIFO; los chats de Orca Bots ejecutan estrictamente 1 ronda en solo lectura (`bot-home-readonly`), protegiendo `SOUL.md`, `MEMORY.md` y `bot.json`. |
| Cierre automático de sub-sesiones (opcional) | Activo por defecto: libera sub-revisores terminados, elimina sesiones temporales Devin CLI (`rm --force`) y archiva de forma recuperable sesiones Codex (`codex archive`) por huellas locales de solo lectura (`sessions.db`, `~/.codex/sessions`), preservando siempre tu chat principal; desactivar pasa `--keep-open`. |

## Opcional: Skill de chat `/cr`

Instala la skill en inglés fijada a `v1.7.0` para iniciar ciclos multirronda con `/cr` en cualquier chat de proyecto:

```bash
mkdir -p ~/.agents/skills/cr
curl -fsSL https://raw.githubusercontent.com/etheranl/reviewdock/v1.7.0/skills/cr/SKILL.md -o ~/.agents/skills/cr/SKILL.md
```

<details>
<summary><strong>Referencia completa, comandos y ubicaciones de archivos</strong></summary>

- **Perfiles por worktree (`workspaceProfiles`)**: herencia de 3 niveles en `~/.orca/cr-models.json` (`.lock` + SHA-256 CAS).
- **Alcance unificado de 6 niveles, Auto-fix superior y barra fija estilo macOS**: `Auto` (recurre a `Conversación / Propuesta` si el repo está limpio), `Sin commit`, `Último commit`, `Rama`, `Full repo` y `Conversación / Propuesta`; `findings-ledger.json` (`RD-NNN`); `>= 2` revisores con Lead ejecutan curación directa y sin Lead ejecutan revisión cruzada intrarronda automática; **Auto-fix** ubicado arriba en vistas inactiva y continuable con barra inferior compacta estilo macOS, `owner-notes.md` (`0o600`) y **Reintentar faltantes (n)**.
- **Convergencia al detener y cachés locales de solo lectura**: **Detener** cierra siempre las rondas interrumpidas como `STOPPED`. Para descubrir modelos realiza lecturas locales de solo lectura de `agent-model-catalog.db`, `profile-state.db`, `acp-messages` y `devin models list`; `DEVIN_MODEL` se aplica a `devin acp` en ejecuciones activas salvo que se pase `--model` explícito.
- **Comandos**: `ReviewDock: Toggle Panel`, `ReviewDock: Start Workspace Review`, `ReviewDock: Refresh Model Catalog`; variable `REVIEWDOCK_UI_LOCALE`.

</details>

## Licencia

[MIT](../LICENSE) © [etheranl](https://github.com/etheranl)
