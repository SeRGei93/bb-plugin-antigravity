# bb-plugin-antigravity

Плагин для [bb](https://getbb.app), добавляющий провайдер **Google Antigravity** (`agy acp`): запускайте треды на моделях Gemini, Claude и GPT через встроенный **BB Server Relay** (без локального VPN на ноутбуках), объединяйте несколько Google-аккаунтов в **пул с автопереключением квот**, удерживайте фоновые задачи и субагентов и следите за 5-часовыми и недельными лимитами прямо в bb.

![Демонстрация автопереключения пула аккаунтов и выбора моделей Antigravity в bb](screenshots/demo.gif)

## Возможности

- **BB Server Relay без локального VPN** — весь трафик `agy` к `daily-cloudcode-pa.googleapis.com` (включая SSE-стримы, список моделей и `/usage`) автоматически туннелируется с подключённых машин через BB-сервер (`/api/v1/plugins/antigravity/http/relay`).
- **Пул Google-аккаунтов с автопереключением и Provider Retry** — добавляйте 2+ аккаунта через визуальную панель `Settings → Plugins → Antigravity` или CLI. Сервер держит пин активной сессии ради prompt-кэша, переводит новые треды на следующий аккаунт при достижении `switchThresholdPercent` (по умолчанию `90%`) и мгновенно делает failover при `429` или `5xx`. Если исчерпан и локальный аккаунт/весь пул, плагин переводит уведомление `⚠ ... quota reached ... Resets in ...` в ошибку `429` с точным временем сброса для автоматического продолжения хода через **BB Provider Retry**.
- **Живая панель `/swarm` и карточки роя** — боковая вкладка **«Рой»** (с авто-открытием при старте `/swarm`) и пилл в композере показывают план координатора (`plan.json`), активный состав агентов с фильтрацией по `@имени` и ленту сообщений `board.jsonl`, а инструменты `swarm`, `post_message`, `read_board` и `swarm_wait` рендерятся как нативные карточки.
- **Форк треда (`fork: tip`), `/compact`, `ask_question` и `Max` reasoning** — клонирование SQLite-сессий Antigravity (`VACUUM INTO` + замена UUID и копирование `brain/`), ручное и автоматическое сжатие контекста с подсчётом токенов из `transcript.jsonl`, интерактивные карточки вопросов без лишней преамбулы (`agy 1.5.18+`), уровень рассуждений `Max` и перенос `<system_instructions>` / скиллов BB в нативный `_meta.antigravity.systemPrompt.append`.
- **Удержание фоновых задач, баннеры и защита при релоаде** — встроенный `agy-acp-proxy` запускает каждую сессию в изолированном воркере (`--process-per-session`), не закрывает ход, пока живы фоновые команды или субагенты, рисует нативные плашки `backgroundTask`, автоматически повторяет `401` и `session_busy` (`-32003`), подчитывает локальные картинки в base64 и сохраняет работоспособность `bb-bridge` MCP после перезагрузки/обновления плагина.
- **Контроль прав, бейджи «Вне песочницы» и хуки `PreToolUse`** — поддержка режимов `Auto`, `Accept edits` и `Full access` (включая живую смену посреди хода), краткие описания `toolSummary` и деструктивный бейдж **«Вне песочницы»** для `BypassSandbox`, отправка опасных команд субагентов (`rm -rf`, `git push`, `BypassSandbox`) в кнопки подтверждения bb, мост проектных гардов `.claude/settings.json` и встроенные кнопки **Install** / **Update** (`agy update`).

## Установка

```sh
bb plugin install https://github.com/polza-ai/bb-plugin-antigravity
```

Установка отслеживает последний тег релиза (`v0.x`); обновить плагин можно командой `bb plugin update antigravity`.

На машине, где открываются воркспейсы, должен быть установлен [Google Antigravity CLI](https://antigravity.google/docs/getting-started) (`agy`) и выполнен базовый вход `agy acp --login`.

Затем откройте **Settings → Plugins → Antigravity**, нажмите **+ Добавить Google-аккаунт**, войдите в браузере и вставьте URL/код со страницы `antigravity.google/oauth-callback`. Точно так же добавьте резервные аккаунты и расставьте приоритеты — сервер сам начнёт маршрутизировать запросы и балансировать квоты.

## Скриншоты

Панель пула Google-аккаунтов в настройках плагина: статусы, приоритеты, живые квоты 5h / Weekly по `Gemini` и `Claude & GPT`, а также параметры Server Relay и прокси.

![Панель пула Google-аккаунтов Antigravity в настройках bb](screenshots/settings-pool.png)

Выбор модели в композере bb: модели провайдера Antigravity, уровни reasoning (`Low / Medium / High / XHigh`) и индикатор пула.

![Выбор модели Antigravity и уровня reasoning в композере bb](screenshots/model-picker.png)

Панель `Settings → Provider usage`: агрегированные 5-часовые и недельные окна квот пула с указанием активного и резервного аккаунта.

![Окна квот Antigravity в Settings → Provider usage](screenshots/usage.png)

## Как это работает

- **Серверная часть** (`server.ts`, `src/pool/`) поднимает HTTP-роуты `/relay` и `/usage`, хранит refresh-токены пула в защищённом `0600` secret storage и метаданные в SQLite, обновляет часовые OAuth-токены, синхронно подставляет `Authorization: Bearer ...` и `body.project`, держит 30-минутный session pin для сохранения prompt-кэша, обновляет квоты по расписанию каждые 5 минут и публикует их в `Settings → Provider usage`.
- **Хост-часть** (`src/host.ts`, `src/runtime/`, `src/dialect.ts`, `src/hooks.ts`) запускает `agy acp` через встроенный `agy-acp-proxy`, пробрасывает переменные `BB_AGY_RELAY_URL` / `BB_AGY_USAGE_URL` / `BB_AGY_HUB_TOKEN`, удерживает `end_turn` до завершения фоновых команд и субагентов, управляет `~/.gemini/config/hooks.json` и переводит PascalCase-инструменты Antigravity в нативные карточки bb.
- **Фронтенд** (`app.tsx`, `src/ui/`) добавляет секцию управления пулом в `Settings → Plugins → Antigravity` с OAuth PKCE-подключением, управлением приоритетами и real-time обновлением квот.

## CLI

```sh
# Статус Server Relay, пула аккаунтов, бинаря agy и хуков
bb antigravity status

# Добавить аккаунт в пул через OAuth PKCE (код передаётся через stdin)
bb antigravity account add --label "Main Ultra" --priority 10
printf '%s\n' '<CALLBACK_URL_ИЛИ_КОД>' | bb antigravity account login-complete --session <agysess_...> --code-stdin

# Проверить список аккаунтов, живые 5h/Weekly квоты и управление пулом
bb antigravity account list --refresh
bb antigravity account priority <id> 20
bb antigravity usage

# Управление хуками PreToolUse и ротация токена машины
bb antigravity hooks install
bb antigravity token rotate
```

## Разработка

```sh
npm install
npm test
npm run typecheck
bb plugin types --check
bb plugin build .
bb plugin install /path/to/bb-antigravity --yes
```

Подробности для агентов и полный список флагов CLI описаны в [`skills/antigravity/SKILL.md`](skills/antigravity/SKILL.md).

## Лицензия

[MIT](LICENSE).
