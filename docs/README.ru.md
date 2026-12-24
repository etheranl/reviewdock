<div align="center">
  <img src="../assets/icon.png" alt="ReviewDock" width="88" height="88" />
  <h1>ReviewDock</h1>
  <p><strong>Запустите совместное ревью кода и архитектуры в Orca силами Codex, Claude, Gemini, Devin и Cursor — 100% локально.</strong></p>
  <p>
    <a href="https://orca.dev/plugins/etheranl/reviewdock"><strong>Открыть в Orca →</strong></a> ·
    <a href="../CHANGELOG.md">Список изменений v1.7.0</a> ·
    <a href="../LICENSE">Лицензия MIT</a> ·
    <span>11 языков</span>
  </p>
  <p>
    <a href="../README.md">English</a> ·
    <a href="README.zh-CN.md">简体中文</a> ·
    <a href="README.zh-TW.md">繁體中文</a> ·
    <a href="README.ja.md">日本語</a> ·
    <a href="README.ko.md">한국어</a> ·
    <a href="README.es.md">Español</a> ·
    <a href="README.fr.md">Français</a> ·
    <a href="README.pt.md">Português</a> ·
    <strong>Русский</strong> ·
    <a href="README.tr.md">Türkçe</a> ·
    <a href="README.de.md">Deutsch</a>
  </p>
  <img src="../assets/cover.png" alt="ReviewDock v1.7.0 — Мультиагентный инструмент ревью кода и архитектуры для Orca" width="100%" />
</div>

---

## Почему ReviewDock?

- **Выявляйте слепые зоны с 8 ИИ-агентами**: Параллельный независимый аудит через **Codex**, **Claude**, **Antigravity (Gemini/Claude)**, **Devin**, **Cursor**, **Pi**, **OpenCode** и **MiMo Code** — плюс мультимодельные доп. слоты (`+`) одного инструмента с консенсусом `2x`.
- **★ Lead Reviewer курирует и убирает шум**: Опциональный **★ Lead Reviewer** объединяет дубликаты в первопричины, ранжирует блокеры `#1/#2`, проверяет diff правок со 2-го раунда, переоценивает серьёзность и отсеивает ложные срабатывания и избыточную сложность.
- **Единый поток ревью кода и архитектуры — автоматическая сходимость без переключателя**: Каждый запуск проверяет **как баги реализации, так и качество архитектуры/дизайна** в 6 областях (`Авто`, `Незакоммиченные`, `Последний коммит`, `Ветка`, `Весь репозиторий` и `Текущий диалог / план`; в чистом репозитории или без Git режим `Авто` плавно переходит к `Текущий диалог / план`). При `>= 2` ревьюерах выбор **★ Lead Reviewer** сразу запускает курацию Lead (без взаимного ревью), а без Lead автоматически запускается **внутрираундовое перекрёстное ревью**. Поддерживает **Автоисправление** (`fix-*.patch` LIFO) или паузу чтения с заметками владельца.
- **100% локально, без телеметрии**: Переиспользует активный чат Orca (0 лишних вкладок), никогда не коммитит и не пушит, без облачных API и прокси, автоматически следует светлой/тёмной теме и 11 языкам Orca.

## Быстрый старт за 2 шага

1. **Установите в Orca**: Нажмите [**Открыть в Orca**](https://orca.dev/plugins/etheranl/reviewdock) или выполните:
   ```bash
   orca plugin install etheranl/reviewdock
   ```
   *(Либо в UI Orca: **Настройки → Плагины → Добавить плагин → Из Git URL…** → `https://github.com/etheranl/reviewdock`. Перед включением Orca покажет ровно 5 разрешений.)*
2. **Выберите область и ревьюеров и нажмите «Запустить»**: Откройте `ReviewDock` в строке состояния, выберите область и агентов (**★ Lead** для прямой курации или без Lead для автоматического перекрёстного ревью) и запустите — отчёты, ранжированный реестр, переходы `file:line` и откатываемые патчи сразу появятся на боковой панели.

## Скриншоты

<table>
  <tr>
    <td width="50%">
      <img src="../assets/screenshot-dark.png" alt="Курируемый реестр находок с рангом Lead, консенсусом 2x и откатом патча" width="100%" />
      <p align="center"><strong>Курируемый реестр и откат патчей</strong><br/><sub>Ранг #1/#2, консенсус 2x, фильтр шума, триаж в строке, Отменить и ручной +1 раунд</sub></p>
    </td>
    <td width="50%">
      <img src="../assets/screenshot-lead-flow.png" alt="Lead Reviewer, живая схема ролей и Codex Fast" width="100%" />
      <p align="center"><strong>★ Lead Reviewer, Автофикс сверху и Codex Fast</strong><br/><sub>Единая 6-уровневая область, автофикс сверху, компактная нижняя панель в стиле macOS, хук Codex Fast и выбор Devin</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="../assets/screenshot-architecture.png" alt="Архитектурное перекрёстное ревью, встроенный просмотрщик и заметка владельца" width="100%" />
      <p align="center"><strong>Авто-перекрёстное ревью и продолжение с заметкой</strong><br/><sub>Автоматическое перекрёстное ревью без Lead или прямая курация Lead, встроенный просмотрщик и заметки владельца</sub></p>
    </td>
    <td width="50%">
      <img src="../assets/screenshot-light.png" alt="Адаптивная светлая тема Orca с перетаскиванием и 11 языками" width="100%" />
      <p align="center"><strong>Светлая тема и локальная аккуратность</strong><br/><sub>Нативные токены Orca, 11 языков, сортировка перетаскиванием и доп. слоты (+)</sub></p>
    </td>
  </tr>
</table>

## Поддерживаемые агенты

| Агент | Канал | Модель | Уровень | Скорость / Fast | Примечания |
| --- | --- | :---: | :---: | :---: | --- |
| **Codex** | `orca orchestration` / `agent launch` | ✅ | ✅ | Терминал CLI (`serviceTier`) | Локальный каталог Orca; опциональный **Fast** добавляет `-c service_tier=priority` только в терминале во время активного ревью |
| **Devin** | `orca orchestration` / `agent launch` | ✅ | Через ID модели | ✅ | 3-шаговый выбор Провайдер → Семейство → Уровень; хук `DEVIN_MODEL` только для активного ревью |
| **Antigravity** | `orca orchestration` / `agent launch` | ✅ | ✅ | ✅ | Локальный каталог (`z1:` Zstd); поддерживает доп. слоты `+` |
| **Claude** | `orca orchestration` / `agent launch` | ✅ | ✅ | Через вариант | Отдельный Fast следует настройкам клиента |
| **Cursor** | `orca orchestration` / `agent launch` | ✅ | — | ✅ | Поддерживает `auto` и явные ID моделей |
| **Pi** | `orca orchestration` / `agent launch` | ✅ | ✅ | ✅ | Отображает уровень в `--thinking` |
| **OpenCode** | `orca orchestration` / `agent launch` | ✅ | — | ✅ | `default` или явный ID модели |
| **MiMo Code** | `orca orchestration` / `agent launch` | — | — | — | Следует настройкам клиента |

## Разрешения и локальная безопасность

ReviewDock работает как плагин `trusted-worker` с **5 минимальными разрешениями** — без облачных API, телеметрии, прокси и автоматических коммитов:

| Разрешение / Механизм | Точная локальная область |
| --- | --- |
| `workspace:read` / `workspace:write` | Определяет активный проект, открывает боковую панель и переходит к `file:line` в редакторе Orca. |
| `agent:read` / `agent:launch` / `terminal:send` | Переиспользует ваш активный чат/терминал (0 лишних вкладок), запускает ревьюеров параллельно и передаёт сигнал остановки. |
| Ограниченные хуки `agent.launch.before` | Добавляет `-c service_tier=priority` (Codex CLI) или `DEVIN_MODEL` **строго во время активного запуска ReviewDock** в этом workspace — никогда не правит `~/.codex/config.toml` и сторонние сессии. |
| Обратимые патчи и защита Bot Home | Сохраняет `fix-origin.patch` / `fix-reviewer-<slot>.patch` для LIFO **Отменить / Повторить**; чаты Orca Bots работают строго 1 раунд только для чтения (`bot-home-readonly`), защищая `SOUL.md`, `MEMORY.md` и `bot.json`. |
| Автозакрытие подсессий (опционально) | Включено по умолчанию: освобождает завершённых воркеров, удаляет временные сессии Devin CLI (`rm --force`) и обратимо архивирует Codex (`codex archive`) по локальным read-only отпечаткам (`sessions.db`, `~/.codex/sessions`), всегда сохраняя основной чат; отключение передаёт `--keep-open`. |

## Опционально: навык чата `/cr`

Установите англоязычный навык, закреплённый на `v1.7.0`, чтобы запускать многораундовые циклы командой `/cr` в любом чате проекта:

```bash
mkdir -p ~/.agents/skills/cr
curl -fsSL https://raw.githubusercontent.com/etheranl/reviewdock/v1.7.0/skills/cr/SKILL.md -o ~/.agents/skills/cr/SKILL.md
```

<details>
<summary><strong>Полный справочник, команды и пути файлов</strong></summary>

- **Профили по worktree (`workspaceProfiles`)**: 3-уровневое наследование в `~/.orca/cr-models.json` (`.lock` + SHA-256 CAS).
- **6 уровней единой области, автофикс сверху и компактная панель macOS**: `Авто` (в чистом репозитории — `Текущий диалог / план`), `Незакоммиченные`, `Последний коммит`, `Ветка`, `Full repo` и `Текущий диалог / план`; `findings-ledger.json` (`RD-NNN`); `>= 2` ревьюеров с Lead — прямая курация, без Lead — автоматическое перекрёстное ревью; **Автофикс** расположен сверху в режиме ожидания и продолжения с компактной закреплённой панелью macOS, `owner-notes.md` (`0o600`) и **Повторить недостающих (n)**.
- **Сходимость при остановке и локальные кэши только для чтения**: **Стоп** гарантирует статус `STOPPED` для прерванных раундов. Для поиска моделей читаются локально в режиме чтения `agent-model-catalog.db`, `profile-state.db`, `acp-messages` и `devin models list`; `DEVIN_MODEL` применяется к `devin acp` во время активного запуска, если не передан явный `--model`.
- **Команды**: `ReviewDock: Toggle Panel`, `ReviewDock: Start Workspace Review`, `ReviewDock: Refresh Model Catalog`; переменная `REVIEWDOCK_UI_LOCALE`.

</details>

## Лицензия

[MIT](../LICENSE) © [etheranl](https://github.com/etheranl)
