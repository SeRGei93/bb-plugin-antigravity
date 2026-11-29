# bb-plugin-antigravity

Плагин для [bb](https://getbb.app), добавляющий провайдер **Google Antigravity** (`agy acp`) со встроенным **BB Server Relay**, **пулом Google-аккаунтов (Account Pooler)**, удержанием фоновых задач/субагентов и отображением 5-часовых / недельных квот в BB.

## Главные возможности

1. **Проброс запросов через BB-сервер (`Server Relay`) — как в Account Pooler**
   - Все вызовы `agy` к `daily-cloudcode-pa.googleapis.com` (включая SSE-стрим `streamGenerateContent?alt=sse`, список моделей и `/usage`) автоматически туннелируются с клиентских машин через `CLOUD_CODE_URL` на роут `/api/v1/plugins/antigravity/http/relay` вашего BB-сервера (`ddd.getbb.app`).
   - Клиентскому ноутбуку не нужен локальный VPN: в Google стучится только BB-сервер.
2. **Пул аккаунтов с автопереключением (`Account Pooler`)**
   - Добавляйте 2+ Google-аккаунтов прямо на BB-сервер через PKCE-вход (`bb antigravity account add` → вставка callback-ссылки из любого браузера). Refresh-токены хранятся только на сервере в защищённом `0600` secret storage.
   - Сервер сам обновляет часовые OAuth-токены, синхронно подставляет `Authorization: Bearer ...` и `body.project` (`cloudaicompanionProject`), держит пин активной сессии ради prompt-кэша, уводит новые треды на следующий аккаунт при достижении порога `switchThresholdPercent` (по умолчанию `90%`) по семейству `Gemini` или `Claude & GPT`, и мгновенно делает **failover** на следующий аккаунт при `429` или `5xx`!
   - Если в пул не добавлено ни одного аккаунта, плагин прозрачно работает как **Server Relay** с локальным логином `agy acp --login`.
3. **Встроенный `agy-acp-proxy` и хуки `PreToolUse`**
   - Не даёт BB закрыть ход, пока живы фоновые задачи (`run_command`) и субагенты (`brain/<sessionId>/.system_generated/`).
   - Подчитывает локальные картинки в base64 и пробрасывает опасные команды субагентов (`rm -rf`, `git push`, `BypassSandbox` и др.) в кнопки подтверждения BB, а также исполняет проектные гарды из `.claude/settings.json`.
4. **Provider Usage в `Settings → Usage` и нативный диалект ленты**
   - Отображает 5h и Weekly окна квот в штатной панели Usage BB и переводит PascalCase-инструменты Antigravity в нативные карточки команд, диффов, субагентов и шагов плана.

## Установка

```sh
bb plugin install https://github.com/polza-ai/bb-plugin-antigravity
```

На машине, где открываются воркспейсы, должен быть установлен бинарь `agy` (и выполнен базовый вход `agy acp --login`).

## Добавление нескольких аккаунтов в пул на сервере

```sh
# 1. Начать PKCE-сессию (печатает ссылку для любого браузера)
bb antigravity account add --label "Main Ultra" --priority 10

# 2. Вставить URL страницы https://antigravity.google/oauth-callback?code=... после входа
printf '%s\n' '<CALLBACK_URL_ИЛИ_КОД>' | bb antigravity account login-complete --session <agysess_...> --code-stdin

# 3. Точно так же добавить второй/третий аккаунт
bb antigravity account add --label "Backup" --priority 20

# 4. Проверить пул и живые 5h/Weekly лимиты всех аккаунтов
bb antigravity account list --refresh
bb antigravity status
```

## Проверка и сборка

```sh
npm test
npm run typecheck
env -u BB_CLI /Applications/bb.app/Contents/Resources/app.asar.unpacked/node_modules/bb-app/host-daemon/dist/bb plugin types --check
env -u BB_CLI /Applications/bb.app/Contents/Resources/app.asar.unpacked/node_modules/bb-app/host-daemon/dist/bb plugin build .
```
