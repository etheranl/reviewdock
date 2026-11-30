<div align="center">
  <img src="../assets/icon.png" alt="ReviewDock" width="88" height="88" />
  <h1>ReviewDock</h1>
  <p><strong>Мультиагентная панель код-ревью для Orca</strong></p>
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
  <p>
    <a href="https://orca.dev/plugins/etheranl/reviewdock">Страница плагина в Orca</a> ·
    <a href="../CHANGELOG.md">История изменений</a> ·
    <a href="../LICENSE">Лицензия MIT</a>
  </p>
  <img src="../assets/cover.png" alt="Обложка ReviewDock" width="100%" />
</div>

---

**ReviewDock** — локальная боковая панель и виджет строки состояния для [Orca](https://orca.dev). Выбирайте 1–N ревьюеров из 8 ИИ-агентов, настраивайте модели, уровень рассуждений и лимит раундов в одном месте и запускайте параллельный read-only аудит активного проекта — без внешних запросов, без прокси и с автоматической подстройкой под язык и тему Orca.

## Быстрый старт

1. **Установите ReviewDock**:
   - **CLI**:
     ```bash
     orca plugin install etheranl/reviewdock
     ```
   - **Интерфейс Orca**: откройте **Settings → Plugins → Add plugin → From a Git URL…** и укажите `https://github.com/etheranl/reviewdock` (или установите со [Страницы плагина в Orca](https://orca.dev/plugins/etheranl/reviewdock)).
   *(Перед включением плагина с кодом Orca покажет точный список прав и команду `--approve <fingerprint>`.)*
2. **Откройте панель**: нажмите `ReviewDock` в строке состояния (или `ReviewDock: Toggle Panel`).
3. **Настройте состав**: выберите пресет (`Быстро` / `Баланс` / `Глубоко`) или настройте модели, уровень и агентов вручную.
4. **Запустите проверку**:
   - Нажмите **Запустить**, чтобы мгновенно параллельно запустить всех выбранных ревьюеров (включая **Codex**) в активной рабочей области и сохранить независимые отчёты в `~/.orca/cr-reports/`.
   - *(Опционально)* Введите `/cr` в чате проекта (с установленным [`skills/cr/SKILL.md`](../skills/cr/SKILL.md)) для автоматического многораундового цикла **ревью → правка → перепроверка**.

## Ключевые возможности

- **Параллельный мультиагентный аудит**: один основной агент или 2–3+ агентов одновременно (Codex + Antigravity + Devin) по одному diff с отдельными Markdown-отчётами в `~/.orca/cr-reports/`.
- **8 ИИ-агентов и локальные каталоги**: поддержка **Codex**, **Devin** (трёхэтапный выбор без Fusion, опциональный хук `DEVIN_MODEL`), **Antigravity**, **Cursor**, **Claude**, **Pi**, **MiMo Code** и **OpenCode** с авточтением локальных кэшей на macOS, Linux и Windows.
- **Английский по умолчанию, следует 11 языкам Orca**: базовый язык — английский, при выборе другого `uiLanguage` (`en`, `zh`, `zh-Hant`, `ko`, `ja`, `es`, `fr`, `pt`, `ru`, `tr`, `de`) панель, строка состояния, команды и язык отчётов автоматически подстраиваются под клиент Orca (`REVIEWDOCK_UI_LOCALE` для фиксации).
- **Контроль качества по лимиту раундов**: настраивайте `maxRounds` (`1–20`) и **Пропуск на лимите** независимо. Нерешённые **Medium / High** блокируют всегда; на лимите без Medium/High автопропуск выводит низкие замечания без блокировки.
- **Нативный UI и локальная безопасность**: токены `--orca-*` светлой/тёмной тем, сортировка перетаскиванием и клавиатурой (`↑`/`↓`/`←`/`→`), строгая изоляция рабочих папок, идемпотентный запуск и fail-closed сохранение `~/.orca/cr-models.json` с `.lock` + SHA-256. Без CDN, телеметрии и прокси.

## Скриншоты

<p align="center">
  <img src="../assets/screenshot-dark.png" alt="ReviewDock Тёмная тема" width="49%" />
  <img src="../assets/screenshot-light.png" alt="ReviewDock Светлая тема" width="49%" />
</p>

## Поддерживаемые агенты и запуск

| Агент | Прямой запуск | Модель | Уровень | Скорость | Примечания |
| --- | --- | :---: | :---: | :---: | --- |
| **Codex** | `orca agent launch` | ✅ | ✅ | — | Обнаруживается из локального кэша Orca; Fast следует настройкам клиента |
| **Devin** | Контролируемый `devin -p` | ✅ | Через ID модели | ✅ | Сохраняет доверие проекта; хук `DEVIN_MODEL` по желанию |
| **Antigravity** | `orca agent launch` | ✅ | ✅ | ✅ | Из локального каталога Orca |
| **Claude** | `orca agent launch` | ✅ | ✅ | Через вариант | Быстрый режим следует клиенту Claude |
| **Cursor** | `orca agent launch` | ✅ | — | ✅ | `auto` и явные ID моделей |
| **Pi** | `orca agent launch` | ✅ | ✅ | ✅ | Передаёт уровень в `--thinking` |
| **OpenCode** | `orca agent launch` | ✅ | — | ✅ | `default` или явный ID |
| **MiMo Code** | `orca agent launch` | — | — | — | Модель и скорость из клиента MiMo Code |

## Команды и опциональный навык `/cr`

Найдите **ReviewDock** в палитре команд Orca:
- `ReviewDock: Toggle Panel` — открыть/скрыть боковую панель
- `ReviewDock: Start Workspace Review` — запустить read-only ревью активного проекта
- `ReviewDock: Cycle Review Preset` — переключить Быстро / Баланс / Глубоко
- `ReviewDock: Refresh Model Catalog` — обновить локальные кэши и язык

Установка `/cr` в одну строку (без клонирования репозитория):
```bash
mkdir -p ~/.agents/skills/cr
curl -fsSL https://raw.githubusercontent.com/etheranl/reviewdock/main/skills/cr/SKILL.md -o ~/.agents/skills/cr/SKILL.md
```

## Конфигурация и файлы

| Путь / Переменная | Назначение |
| --- | --- |
| `~/.orca/cr-models.json` | Постоянная конфигурация (ревьюеры, модели/уровни/скорость, пресеты, порядок и правила). |
| `~/.orca/cr-reports/<project>/<runId>/` | Изолированный каталог запуска (`run-meta.json`, `spec-<agent>.md`, `<agent>-review.md`). |
| `REVIEWDOCK_UI_LOCALE` | Необязательная переменная (например, `ru`, `en`, `zh`, `ja`) для фиксации языка. |

## Права и конфиденциальность

Как `trusted-worker` плагин, запрашивает только два минимальных права:
- `workspace:read` — чтение активной рабочей области для точной привязки ревью.
- `workspace:write` — переключение правой панели по клику в строке состояния.

Опция **Применять в новых терминалах** для Devin лишь задаёт `DEVIN_MODEL` при запуске официального `devin`.

## Частые вопросы

- **Когда использовать кнопку «Запустить», а когда `/cr`?**  
  Кнопка **Запустить** в боковой панели в один клик параллельно запускает всех выбранных ревьюеров (включая Codex). Команду `/cr` в чате проекта (с опциональным навыком) используйте, если нужен автоматический многораундовый цикл **ревью → правка → перепроверка**.
- **Как переключить язык панели и отчётов?**  
  По умолчанию используется английский; ReviewDock автоматически следует **Orca Settings → Language** для всех 11 языков. Нажмите «Обновить» в правом верхнем углу после смены.
- **Новая модель в Orca или Devin ещё не появилась.**  
  Нажмите значок обновления справа сверху (или `ReviewDock: Refresh Model Catalog`).

## Разработка и тестирование

```bash
orca plugin validate .          # Проверка манифеста, прав и ресурсов
orca plugin test .              # Полный набор изолированных тестов (включая Chromium CSP DOM)
orca plugin dev watch .         # Горячая перезагрузка в Orca
orca plugin release-entry . --json
```

## Лицензия

[MIT](../LICENSE) © [etheranl](https://github.com/etheranl)
