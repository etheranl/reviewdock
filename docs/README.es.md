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
    <a href="../CHANGELOG.md">Historial de cambios</a> ·
    <a href="../LICENSE">Licencia MIT</a>
  </p>
  <img src="../assets/cover.png" alt="Portada de ReviewDock" width="100%" />
</div>

---

**ReviewDock** es un panel lateral y de barra de estado *local-first* para [Orca](https://orca.dev) que convierte la revisión de código multiagente en un flujo limpio y repetible. Elige entre 1 y N revisores de 8 agentes de IA, ajusta modelos y nivel de razonamiento en un solo lugar, aplica una puerta de calidad por rondas máximas y lanza auditorías paralelas de solo lectura directamente sobre tu espacio de trabajo activo — sin llamadas externas, sin proxies y totalmente alineado con los idiomas y temas nativos de Orca.

## Inicio rápido

1. **Instala ReviewDock** en Orca:
   ```bash
   orca plugin install etheranl/reviewdock
   ```
   *(Antes de activar cualquier plugin con código, Orca muestra exactamente los permisos solicitados y el comando `--approve <fingerprint>` para confirmar.)*
2. **Abre el panel** haciendo clic en `ReviewDock` en la barra de estado de Orca (o ejecutando `ReviewDock: Toggle Panel` desde la paleta de comandos).
3. **Configura tu equipo de revisión**: elige un preajuste (`Rápido` / `Equilibrado` / `Profundo`) o personaliza modelos, nivel de razonamiento y revisores por agente.
4. **Lanza una revisión**:
   - Haz clic en **Iniciar revisión** para una auditoría inmediata de solo lectura de una ronda en el espacio de trabajo activo.
   - Haz clic en **Copiar /cr** y pégalo en el chat del proyecto (con [`skills/cr/SKILL.md`](../skills/cr/SKILL.md) instalado) para ejecutar un bucle completo de varias rondas **revisión → corrección → reverificación**, incluidas las sesiones coordinadas de Codex.

## Características principales

- **Revisión conjunta multiselección**: ejecuta un solo revisor principal o combina 2–3+ agentes en paralelo (como Codex + Antigravity + Devin) sobre exactamente el mismo diff, guardando informes Markdown aislados en `~/.orca/cr-reports/`.
- **8 agentes de IA con detección automática de catálogo local**:
  - Compatible con **Codex**, **Devin** (selector en tres etapas Proveedor → Familia de modelos → Nivel de razonamiento, modelo único sin Fusion y gancho opcional **Aplicar en nuevas terminales** con `DEVIN_MODEL`), **Antigravity**, **Cursor**, **Claude**, **Pi**, **MiMo Code** y **OpenCode**.
  - Lee automáticamente las cachés locales de Orca (`agent-model-catalog.db`) y Devin Desktop en macOS, Linux y Windows, con respaldo integrado y actualización en un clic.
- **Sigue el idioma nativo de Orca (11 idiomas)**:
  - Detecta automáticamente `uiLanguage` (`en`, `zh`, `zh-Hant`, `ko`, `ja`, `es`, `fr`, `pt`, `ru`, `tr`, `de`) desde el estado de perfil de Orca y localiza tanto el panel lateral como la barra de estado sin mezcla de idiomas.
  - Usa el idioma del sistema cuando Orca está en `system` y admite la variable `REVIEWDOCK_UI_LOCALE=<locale>` para forzar un idioma concreto.
- **Preajustes e interfaz nativa cuidada**:
  - Los preajustes **Rápido**, **Equilibrado** y **Profundo** sincronizan los 8 agentes en un clic conservando tus preajustes personalizados en `~/.orca/cr-models.json`.
  - Arrastra encabezados de tarjeta (o usa las teclas `↑` / `↓` / `←` / `→` en el control de arrastre) para reordenar agentes y moverlos entre **Agentes principales** y **Otros agentes**.
  - Adaptación nativa a los tokens `--orca-*` claro/oscuro, `prefers-reduced-motion` y `prefers-reduced-transparency`.
- **Puerta de calidad de rondas máximas**:
  - Configura `maxRounds` (`1–20`) y controla de forma independiente **Aprobar al límite**.
  - Cualquier hallazgo **Medium / High** sin resolver bloquea siempre. Al alcanzar el límite sin hallazgos Medium/High, activarlo lista las notas de baja prioridad sin bloquear; desactivarlo exige resolución o confirmación también para notas bajas.
- **Seguridad y fiabilidad locales**:
  - **Aislamiento estricto del espacio de trabajo**: valida la identidad y contención realpath/symlink del espacio local, bloqueando `/`, `$HOME`, `/tmp`, `/var/folders` y directorios de bots (compatible con Git worktrees y carpetas sin Git).
  - **Registro idempotente e informes sin colisiones**: registra el estado de lanzamiento por agente evitando duplicados en reintentos y guarda cada ejecución en un directorio exclusivo.
  - **Persistencia fail-closed**: escribe `~/.orca/cr-models.json` con bloqueo exclusivo `.lock`, verificación SHA-256 y renombrado atómico; nunca sobrescribe silenciosamente un archivo dañado.
  - **100 % offline y sin proxies**: sin CDN externos, sin telemetría ni inyección de `*_BASE_URL` o OAuth.

## Agentes compatibles y capacidades de lanzamiento

| Agente | Canal directo | Modelo | Razonamiento | Velocidad | Notas |
| --- | --- | :---: | :---: | :---: | --- |
| **Codex** | Sesión `/cr` en chat | ✅ | ✅ | — | Se ejecuta mediante sesión coordinadora en chat; el panel ofrece `Copiar /cr` |
| **Devin** | CLI `devin -p` controlada | ✅ | Vía ID de modelo | ✅ | Preserva la confianza del proyecto; gancho opcional `DEVIN_MODEL` |
| **Antigravity** | `orca agent launch` | ✅ | ✅ | ✅ | Detectado desde el catálogo local de Orca |
| **Claude** | `orca agent launch` | ✅ | ✅ | Vía variante | El modo rápido independiente sigue la configuración del cliente |
| **Cursor** | `orca agent launch` | ✅ | — | ✅ | Admite `auto` e IDs explícitos de modelo |
| **Pi** | `orca agent launch` | ✅ | ✅ | ✅ | Asigna el esfuerzo a `--thinking` de Pi |
| **OpenCode** | `orca agent launch` | ✅ | — | ✅ | Usa `default` o un ID explícito de modelo |
| **MiMo Code** | `orca agent launch` | — | — | — | Modelo y velocidad siguen la configuración del cliente |

## Comandos y habilidad opcional `/cr`

Abre la paleta de comandos de Orca y busca **ReviewDock**:
- `ReviewDock: Toggle Panel` — abre o cierra el panel lateral (también al hacer clic en la barra de estado)
- `ReviewDock: Start Workspace Review` — inicia una revisión de solo lectura en el espacio de trabajo activo
- `ReviewDock: Cycle Review Preset` — alterna entre Rápido / Equilibrado / Profundo
- `ReviewDock: Refresh Model Catalog` — recarga las cachés locales de Orca/Devin y el idioma de la interfaz

Para activar la orquestación multirronda `/cr` en chat:
```bash
mkdir -p ~/.agents/skills/cr
cp skills/cr/SKILL.md ~/.agents/skills/cr/SKILL.md
```

## Configuración y rutas

| Ruta / Variable | Propósito |
| --- | --- |
| `~/.orca/cr-models.json` | Configuración persistente de ReviewDock (revisores, modelos/esfuerzo/velocidad, preajustes, orden y política de rondas). |
| `~/.orca/cr-reports/<project>/<runId>/` | Directorio aislado por ejecución con `run-meta.json`, `spec-<agent>.md` e informes `<agent>-review.md`. |
| `REVIEWDOCK_UI_LOCALE` | Variable opcional (p. ej. `es`, `en`, `zh`, `ja`, `de`) para fijar un idioma concreto. |

## Permisos y privacidad

ReviewDock funciona como plugin `trusted-worker` de Orca y solicita solo dos permisos mínimos:
- `workspace:read` — lee la identidad del espacio de trabajo enfocado y la lista local para auditar exactamente el proyecto activo.
- `workspace:write` — abre o cierra la barra lateral derecha de Orca al pulsar la barra de estado.

Activar **Aplicar en nuevas terminales** en Devin solo define `DEVIN_MODEL` al iniciar el binario oficial `devin`, sin alterar configuraciones globales ni inyectar proxies.

## Preguntas frecuentes

- **¿Por qué Codex pide pegar `/cr` en el chat del proyecto?**  
  Las revisiones con Codex se ejecutan en una sesión coordinadora de chat para mantener correcciones, nuevas rondas e historial ligados a tu proyecto. ReviewDock prepara el directorio y copia el comando exacto con un clic.
- **¿Cómo cambio el idioma del panel?**  
  ReviewDock sigue automáticamente **Configuración de Orca → Idioma** en los 11 idiomas integrados. Tras cambiarlo, pulsa el botón de actualizar arriba a la derecha (o vuelve a abrir el panel).
- **Instalé un nuevo modelo en Orca o Devin y aún no aparece.**  
  Pulsa el icono de actualizar en la esquina superior derecha (o ejecuta `ReviewDock: Refresh Model Catalog`).

## Capturas de pantalla

<p align="center">
  <img src="../assets/screenshot-dark.png" alt="ReviewDock Tema oscuro" width="49%" />
  <img src="../assets/screenshot-light.png" alt="ReviewDock Tema claro" width="49%" />
</p>

## Desarrollo y pruebas

```bash
# Validar manifiesto, permisos, iconos, portada y capturas
orca plugin validate .

# Ejecutar la suite completa de pruebas aisladas (incluye pruebas reales en Chromium CSP)
orca plugin test .

# Recarga en vivo en Orca durante el desarrollo
orca plugin dev watch .

# Generar la entrada de catálogo desde HEAD
orca plugin release-entry . --json
```

## Licencia

[MIT](../LICENSE) © [etheranl](https://github.com/etheranl)
