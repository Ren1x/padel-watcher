# padl-watcher 🏓 — Telegram бот для мониторинга слотов падела (Cloudflare Workers)

Этот проект — Cloudflare Worker, который:
- по расписанию (cron) мониторит слоты бронирования падела через API padlhub/vivacrm
- присылает уведомления в Telegram
- позволяет **настраивать подписку прямо в Telegram** кнопками:
  - выбор дней недели (Пн–Вс)
  - выбор времени старта (07:00–23:30, шаг 30 минут, можно несколько)
  - подтверждение подписки
  - отписка

Работает в облаке и не зависит от твоего компьютера.

---

## Как это устроено

### Worker endpoints
- `POST /telegram` — webhook от Telegram (команды и inline-кнопки)
- `scheduled()` — cron-задача, проверяет API и рассылает новые слоты
- `GET /` — healthcheck (“padl-watcher ok”)
- `GET /run?key=...` — ручной запуск проверки (опционально, закрыт ключом)

### Хранилище (Cloudflare KV, binding: `SEEN`)
Используются ключи:
- `user:<chatId>` — настройки пользователя:  
  `{ enabled: boolean, days: number[], times: string[], updatedAt: string }`
- `subs` — список активных подписчиков (массив chatId)
- `seen:<chatId>:<slotKey>` — персональный антиспам (один слот одному пользователю приходит один раз)
- `state:<chatId>` — состояние мастера настройки (days/times/page)
- `rl1:<chatId>`, `rlm:<chatId>` — rate limit (1/сек и ~30/мин)

---

## Требования
- Node.js (желательно LTS)
- Cloudflare аккаунт
- Telegram bot token (через @BotFather)
- Wrangler (используем через `npx wrangler ...`)

---

## Настройка проекта

### 1) Логин в Cloudflare
```bash
npx wrangler login