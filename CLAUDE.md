# padl-watcher

Telegram-бот на Cloudflare Workers для мониторинга доступности слотов падел-кортов (PadlHub/ViVaCRM).

## Структура проекта

```
padl-watcher/
├── src/index.js      # Весь код воркера (единственный файл)
├── wrangler.jsonc    # Конфигурация Cloudflare Workers
├── package.json      # Зависимости и скрипты
└── test/             # Тесты (vitest + @cloudflare/vitest-pool-workers)
```

## Команды

```bash
npm run dev      # Локальный запуск (wrangler dev)
npm run deploy   # Деплой на Cloudflare (wrangler deploy)
npm test         # Запуск тестов (vitest)
```

## Архитектура

### Endpoints

| Endpoint | Метод | Описание |
|----------|-------|----------|
| `/` | GET | Health check |
| `/telegram` | POST | Webhook от Telegram |
| `/run?key=ADMIN_KEY` | GET | Ручной запуск cron |

### Cron

Триггер `*/10 * * * *` (каждые 10 минут) — опрос API и рассылка уведомлений подписчикам.

### KV Storage (namespace: SEEN)

| Ключ | Описание |
|------|----------|
| `user:<chatId>` | Настройки пользователя (days, times, enabled) |
| `subs` | JSON-массив активных подписчиков |
| `seen:<chatId>:<slotKey>` | Флаг "слот уже отправлен" (anti-spam) |
| `state:<chatId>` | UI-состояние (выбор дней/времени, пагинация) |
| `rl1:<chatId>`, `rlm:<chatId>` | Rate limiting |

## Переменные окружения

### Обязательные (secrets)

- `TG_TOKEN` — токен Telegram-бота
- `TG_WEBHOOK_SECRET` — секрет для валидации webhook

### Опциональные

- `ALLOWED_CHAT_IDS` — whitelist chat IDs (через запятую)
- `ADMIN_KEY` — ключ для ручного запуска `/run`

## Внешние API

### ViVaCRM Booking API

```
POST https://api.vivacrm.ru/end-user/api/v1/iSkq6G/products/master-services/d9a5061a-e027-4960-9029-4bf5ec8a0c64/timeslots
Body: { "date": "YYYY-MM-DD", "trainers": { "type": "NO_TRAINER" }, "roomFormat": "FULL_ROOM" }
```

### Telegram Bot API

Используются методы: `sendMessage`, `editMessageText`, `answerCallbackQuery`

## Стиль кода

Согласно `.prettierrc`:
- Tabs для отступов
- Single quotes
- Semicolons
- Print width: 140

## Ключевые константы (src/index.js)

- `HORIZON_DAYS = 14` — горизонт мониторинга
- `EXCLUDED_ROOM_NAME = "Падл корт панорамик"` — исключённый корт
- `TIMES` — слоты времени 07:00-23:30 (шаг 30 мин)
- Timezone: `Europe/Moscow`
