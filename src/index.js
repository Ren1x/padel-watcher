/**
 * padl-watcher (Cloudflare Worker)
 * - Telegram bot UI with inline buttons (days + times)
 * - Per-user subscription settings (KV)
 * - Cron runner checks API and notifies each subscriber based on their settings
 * - Security:
 *   - Telegram webhook secret header check (X-Telegram-Bot-Api-Secret-Token)
 *   - per-user rate limiting
 *   - optional whitelist (ALLOWED_CHAT_IDS)
 */

const API_URL =
  "https://api.vivacrm.ru/end-user/api/v1/iSkq6G/products/master-services/d9a5061a-e027-4960-9029-4bf5ec8a0c64/timeslots";

const EXCLUDED_ROOM_NAME = "Падл корт панорамик";
const HORIZON_DAYS = 14;

// Times UI: 07:00..23:30 step 30 min
const TIMES = (() => {
  const out = [];
  for (let h = 7; h <= 23; h++) {
    for (let m of [0, 30]) {
      if (h === 23 && m === 30) out.push("23:30");
      else if (h < 23 || m === 0) out.push(`${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`);
    }
  }
  // ensure ends with 23:30
  if (!out.includes("23:30")) out.push("23:30");
  return out;
})();

const TIMES_PAGE_SIZE = 12; // 3 cols x 4 rows

// Weekdays: JS getUTCDay(): Sun=0 .. Sat=6
// We'll display in human order: Mon..Sun
const WEEKDAY_ORDER = [1, 2, 3, 4, 5, 6, 0];
const WEEKDAY_SHORT_RU = {
  0: "Вс",
  1: "Пн",
  2: "Вт",
  3: "Ср",
  4: "Чт",
  5: "Пт",
  6: "Сб",
};
const WEEKDAY_FULL_RU = {
  0: "Воскресенье",
  1: "Понедельник",
  2: "Вторник",
  3: "Среда",
  4: "Четверг",
  5: "Пятница",
  6: "Суббота",
};

// ---------- KV keys ----------
const K = {
  user: (chatId) => `user:${chatId}`,
  state: (chatId) => `state:${chatId}`,
  subs: () => `subs`,
  // Legacy per-slot key (kept for backward compatibility; no longer used)
  seen: (chatId, slotKey) => `seen:${chatId}:${slotKey}`,
  // New: per-day list of seen start-times (massively reduces KV ops)
  seenDay: (chatId, dateStr) => `seen2:${chatId}:${dateStr}`,
  rl1: (chatId) => `rl1:${chatId}`, // 1 second lock
  rlm: (chatId) => `rlm:${chatId}`, // per-minute counter
  nowrl: (chatId) => `nowrl:${chatId}`, // /now cooldown
};

// ---------- helpers ----------
function jsonParseSafe(s, fallback) {
  try {
    return JSON.parse(s);
  } catch {
    return fallback;
  }
}

function uniq(arr) {
  return Array.from(new Set(arr));
}

function chunk(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

// ISO date in Europe/Moscow (YYYY-MM-DD) using Intl
function isoDateMsk(dateObj) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Moscow",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(dateObj);
  const get = (type) => parts.find((p) => p.type === type)?.value;
  return `${get("year")}-${get("month")}-${get("day")}`;
}

// weekday (0..6) for a Moscow date string YYYY-MM-DD
function weekdayFromMskDateStr(dateStr) {
  // Use noon +03:00 to avoid any boundary weirdness
  return new Date(`${dateStr}T12:00:00+03:00`).getUTCDay();
}

function hhmm(iso) {
  return iso?.slice(11, 16);
}

function slotKey(slot) {
  // We dedupe by Moscow day + start time (not by court), because the user only cares that
  // *at least one* of the courts has this time available.
  const dt = new Date(slot.timeFrom);
  const d = isoDateMsk(dt);
  const start = hhmm(slot.timeFrom);
  return `${d}|${start}`;
}

function dayTitle(slotTimeFrom) {
  const dt = new Date(slotTimeFrom);
  const weekday = new Intl.DateTimeFormat("ru-RU", {
    timeZone: "Europe/Moscow",
    weekday: "long",
  }).format(dt);
  const dm = new Intl.DateTimeFormat("ru-RU", {
    timeZone: "Europe/Moscow",
    day: "2-digit",
    month: "2-digit",
  }).format(dt);

  const wd = weekday.charAt(0).toUpperCase() + weekday.slice(1);
  return `${wd} ${dm}`; // e.g. "Вторник 10.02"
}

function groupSlotsText(slots, header) {
  // Group by Moscow date and list unique start times
  const byDate = new Map(); // dateStr -> { title, times:Set }

  for (const slot of slots) {
    const dt = new Date(slot.timeFrom);
    const dateStr = isoDateMsk(dt);
    const title = dayTitle(slot.timeFrom);
    const start = hhmm(slot.timeFrom);

    let rec = byDate.get(dateStr);
    if (!rec) {
      rec = { title, times: new Set() };
      byDate.set(dateStr, rec);
    }
    rec.times.add(start);
  }

  const dateKeys = Array.from(byDate.keys()).sort();
  const lines = [];

  for (const dk of dateKeys) {
    const rec = byDate.get(dk);
    const times = Array.from(rec.times).sort();
    lines.push(`${rec.title}:`);
    for (const t of times) lines.push(` - ${t}`);
  }

  if (lines.length === 0) return header;
  return header + "\n" + lines.join("\n");
}

// ---------- Seen slots helpers ----------
async function getSeenTimesForDay(env, chatId, dateStr) {
  const raw = await env.SEEN.get(K.seenDay(chatId, dateStr));
  const arr = raw ? jsonParseSafe(raw, []) : [];
  if (!Array.isArray(arr)) return new Set();
  return new Set(arr.filter((x) => typeof x === "string" && /^\d{2}:\d{2}$/.test(x)));
}

async function saveSeenTimesForDay(env, chatId, dateStr, setOrArr) {
  const arr = Array.isArray(setOrArr) ? setOrArr : Array.from(setOrArr || []);
  const uniqSorted = uniq(arr.filter((x) => typeof x === "string" && /^\d{2}:\d{2}$/.test(x))).sort();
  await env.SEEN.put(K.seenDay(chatId, dateStr), JSON.stringify(uniqSorted), {
    expirationTtl: 21 * 24 * 3600,
  });
}

function textDaysSelected(days) {
  if (!days?.length) return "не выбрано";
  const sorted = WEEKDAY_ORDER.filter((d) => days.includes(d)).map((d) => WEEKDAY_SHORT_RU[d]);
  return sorted.join(", ");
}

function textTimesSelected(times) {
  if (!times?.length) return "не выбрано";
  const sorted = TIMES.filter((t) => times.includes(t));
  return sorted.join(", ");
}

// ---------- Telegram API ----------
async function tgCall(env, method, payload) {
  const url = `https://api.telegram.org/bot${env.TG_TOKEN}/${method}`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const t = await res.text();
    throw new Error(`TG ${method} ${res.status}: ${t.slice(0, 400)}`);
  }
  return res.json();
}

async function tgSend(env, chatId, text, keyboard) {
  const payload = { chat_id: chatId, text, disable_web_page_preview: true };
  if (keyboard) payload.reply_markup = keyboard;
  return tgCall(env, "sendMessage", payload);
}

async function tgEdit(env, chatId, messageId, text, keyboard) {
  const payload = { chat_id: chatId, message_id: messageId, text, disable_web_page_preview: true };
  if (keyboard) payload.reply_markup = keyboard;
  return tgCall(env, "editMessageText", payload);
}

async function tgAnswerCallback(env, callbackQueryId, text) {
  const payload = { callback_query_id: callbackQueryId, text, show_alert: false };
  return tgCall(env, "answerCallbackQuery", payload);
}

// ---------- Security ----------
function verifyWebhookSecret(request, env) {
  const secret = env.TG_WEBHOOK_SECRET;
  if (!secret) return false;
  const hdr = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
  return hdr === secret;
}

// Optional whitelist (comma-separated chat ids)
// If env.ALLOWED_CHAT_IDS is set, only those chat IDs are allowed.
function isAllowedChat(env, chatId) {
  const raw = (env.ALLOWED_CHAT_IDS || "").trim();
  if (!raw) return true;
  const allowed = raw.split(",").map((s) => s.trim()).filter(Boolean);
  return allowed.includes(String(chatId));
}

// Basic per-user rate limit:
// - 1 action / second
// - up to 30 actions / minute
async function checkRateLimit(env, chatId) {
  // 1-second lock (KV doesn't allow TTL < 60s, so we store the last action timestamp)
  const lockKey = K.rl1(chatId);
  const last = await env.SEEN.get(lockKey);
  const now = Date.now();
  const lastTs = last ? Number(last) : 0;
  if (Number.isFinite(lastTs) && lastTs > 0 && now - lastTs < 1000) {
    return { ok: false, reason: "Слишком быстро. Подожди секунду." };
  }
  // Keep this key briefly; 10 minutes is enough and avoids KV TTL restrictions
  await env.SEEN.put(lockKey, String(now), { expirationTtl: 600 });

  // per-minute counter (best-effort, KV not strictly atomic)
  const mKey = K.rlm(chatId);
  const val = await env.SEEN.get(mKey);
  const n = val ? Number(val) : 0;
  const next = Number.isFinite(n) ? n + 1 : 1;
  await env.SEEN.put(mKey, String(next), { expirationTtl: 60 });
  if (next > 30) return { ok: false, reason: "Ты слишком часто кликаешь. Дай боту подышать 😄" };

  return { ok: true };
}

// ---------- Data access ----------
async function getUser(env, chatId) {
  const raw = await env.SEEN.get(K.user(chatId));
  const u = raw ? jsonParseSafe(raw, null) : null;
  if (u && typeof u === "object") return u;
  return {
    enabled: false,
    days: [],   // array of 0..6
    times: [],  // array of "HH:MM"
    updatedAt: null,
  };
}

async function saveUser(env, chatId, user) {
  user.updatedAt = new Date().toISOString();
  await env.SEEN.put(K.user(chatId), JSON.stringify(user), { expirationTtl: 365 * 24 * 3600 });
}

async function getState(env, chatId) {
  const raw = await env.SEEN.get(K.state(chatId));
  const s = raw ? jsonParseSafe(raw, null) : null;
  if (s && typeof s === "object") return s;

  // default state
  return {
    step: "days", // "days" | "times"
    days: [],
    times: [],
    page: 0,
  };
}

async function saveState(env, chatId, state) {
  await env.SEEN.put(K.state(chatId), JSON.stringify(state), { expirationTtl: 7 * 24 * 3600 });
}

async function clearState(env, chatId) {
  await env.SEEN.delete(K.state(chatId));
}

async function getSubs(env) {
  const raw = await env.SEEN.get(K.subs());
  const arr = raw ? jsonParseSafe(raw, []) : [];
  if (!Array.isArray(arr)) return [];
  return arr.map(String);
}

async function setSubs(env, subs) {
  await env.SEEN.put(K.subs(), JSON.stringify(uniq(subs.map(String))), { expirationTtl: 365 * 24 * 3600 });
}

async function addSub(env, chatId) {
  const subs = await getSubs(env);
  if (!subs.includes(String(chatId))) subs.push(String(chatId));
  await setSubs(env, subs);
}

async function removeSub(env, chatId) {
  const subs = await getSubs(env);
  const next = subs.filter((x) => x !== String(chatId));
  await setSubs(env, next);
}

// Snapshot current availability as "seen" for a user (quiet subscribe)
async function snapshotSeenForUser(env, chatId, user) {
  // Disabled to reduce KV usage and to allow immediate notifications after subscribe.
  // (User requested: "пусть спамит при выборе, а потом показывает только новое")
  return;
}

// ---------- Booking API ----------
async function fetchDay(dateStr) {
  const body = {
    date: dateStr,
    trainers: { type: "NO_TRAINER" },
    roomFormat: "FULL_ROOM",
  };

  const res = await fetch(API_URL, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      origin: "https://padlhub.ru",
      referer: "https://padlhub.ru/",
      "user-agent": "Mozilla/5.0",
    },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const txt = await res.text();
    throw new Error(`API ${res.status}: ${txt.slice(0, 400)}`);
  }
  return res.json();
}

// payload.byTrainer.NO_TRAINER.slots: Array<Array<slot>>,
// where outer group is "same timeFrom, different courts"
function extractSlots(payload, unionTimesSet) {
  const raw = payload?.byTrainer?.NO_TRAINER?.slots;
  if (!Array.isArray(raw)) return [];

  const out = [];
  for (const group of raw) {
    if (!Array.isArray(group) || group.length === 0) continue;
    const first = group[0];
    if (!first || typeof first !== "object") continue;

    const tf0 = first.timeFrom;
    if (typeof tf0 !== "string") continue;

    const start = hhmm(tf0);
    if (unionTimesSet && unionTimesSet.size > 0 && !unionTimesSet.has(start)) continue;

    // We only need to know that at least one court is available at this time.
    // So we take the first non-excluded slot from the group and ignore the rest.
    for (const slot of group) {
      if (!slot || typeof slot !== "object") continue;
      if (slot.roomName === EXCLUDED_ROOM_NAME) continue;
      out.push(slot);
      break;
    }
  }
  return out;
}

// ---------- UI builders ----------
function kbDays(state) {
  const sel = new Set(state.days || []);
  const rows = [];

  // 3 columns rows for Mon..Sat, then Sun
  const ordered = WEEKDAY_ORDER; // Mon..Sun
  const btns = ordered.map((d) => {
    const on = sel.has(d);
    const label = `${WEEKDAY_SHORT_RU[d]}${on ? " ✅" : ""}`;
    return { text: label, callback_data: `DAY:${d}` };
  });

  // 3 columns
  const grid = chunk(btns.slice(0, 6), 3);
  rows.push(...grid);
  rows.push([btns[6]]); // Sunday on its own row

  rows.push([{ text: "➡️ Дальше: время", callback_data: "STEP:TIMES" }]);
  rows.push([{ text: "🚫 Отписаться", callback_data: "UNSUB" }]);

  return { inline_keyboard: rows };
}

function kbTimes(state) {
  const sel = new Set(state.times || []);
  const page = Math.max(0, Number(state.page || 0));
  const pages = Math.ceil(TIMES.length / TIMES_PAGE_SIZE);
  const p = Math.min(page, Math.max(0, pages - 1));

  const slice = TIMES.slice(p * TIMES_PAGE_SIZE, p * TIMES_PAGE_SIZE + TIMES_PAGE_SIZE);
  const btns = slice.map((t) => {
    const on = sel.has(t);
    return { text: `${t}${on ? " ✅" : ""}`, callback_data: `TIME:${t}` };
  });

  const rows = [];
  // 3 columns
  rows.push(...chunk(btns, 3));

  // nav
  rows.push([
    { text: "⬅️", callback_data: `PAGE:${p - 1}` },
    { text: `Стр ${p + 1}/${pages}`, callback_data: "NOP" },
    { text: "➡️", callback_data: `PAGE:${p + 1}` },
  ]);

  // actions
  rows.push([
    { text: "⬅️ Назад: дни", callback_data: "STEP:DAYS" },
    { text: "✅ Подтвердить", callback_data: "CONFIRM" },
  ]);
  rows.push([{ text: "🚫 Отписаться", callback_data: "UNSUB" }]);

  return { inline_keyboard: rows };
}

function screenText(state, user) {
  const enabled = user.enabled ? "✅ Включена" : "⛔️ Выключена";
  if (state.step === "times") {
    return (
      `Настройка подписки\n` +
      `Статус: ${enabled}\n\n` +
      `Дни: ${textDaysSelected(state.days)}\n` +
      `Время старта: ${textTimesSelected(state.times)}\n\n` +
      `Выбери время старта (шаг 30 минут):`
    );
  }
  return (
    `Настройка подписки\n` +
    `Статус: ${enabled}\n\n` +
    `Дни: ${textDaysSelected(state.days)}\n` +
    `Время старта: ${textTimesSelected(state.times)}\n\n` +
    `Выбери дни недели:`
  );
}

// ---------- Telegram update handling ----------
async function handleStart(env, chatId, messageId) {
  const user = await getUser(env, chatId);
  const state = await getState(env, chatId);

  // Pre-fill state from existing user settings for convenience
  state.days = Array.isArray(user.days) ? user.days : [];
  state.times = Array.isArray(user.times) ? user.times : [];
  state.step = "days";
  state.page = 0;
  await saveState(env, chatId, state);

  const text = screenText(state, user);
  const kb = kbDays(state);
  if (messageId) {
    await tgEdit(env, chatId, messageId, text, kb);
  } else {
    await tgSend(env, chatId, text, kb);
  }
}

async function handleStatus(env, chatId) {
  const user = await getUser(env, chatId);
  const text =
    `Статус: ${user.enabled ? "✅ включена" : "⛔️ выключена"}\n` +
    `Дни: ${textDaysSelected(user.days)}\n` +
    `Время старта: ${textTimesSelected(user.times)}\n\n` +
    `Команды:\n` +
    `/start — настроить\n` +
    `/unsubscribe — отключить`;
  await tgSend(env, chatId, text);
}

// Show current matches for the user
async function handleNow(env, chatId) {
  // Anti-spam: /now can be heavy (multiple API calls). Allow at most once per 2 minutes per chat.
  const coolKey = K.nowrl(chatId);
  const last = await env.SEEN.get(coolKey);
  const nowTs = Date.now();
  const lastTs = last ? Number(last) : 0;
  if (Number.isFinite(lastTs) && lastTs > 0 && nowTs - lastTs < 120000) {
    const sec = Math.ceil((120000 - (nowTs - lastTs)) / 1000);
    await tgSend(env, chatId, `Давай не так быстро 🙂 /now можно раз в 2 минуты. Подожди ${sec}с.`);
    return;
  }
  // KV TTL must be >= 60s, so store timestamp and keep the key for 10 minutes.
  await env.SEEN.put(coolKey, String(nowTs), { expirationTtl: 600 });

  const user = await getUser(env, chatId);
  if (!user.enabled) {
    await tgSend(env, chatId, "Подписка сейчас выключена. Включи через /start → ✅ Подтвердить");
    return;
  }

  const daySet = new Set(user.days || []);
  const timeSet = new Set(user.times || []);
  if (daySet.size === 0 || timeSet.size === 0) {
    await tgSend(env, chatId, "У тебя не выбраны дни/время. Открой /start и настрой.");
    return;
  }

  // Build date strings for next 14 days where weekday matches user's days
  const now = new Date();
  const dateStrs = [];
  for (let i = 0; i < HORIZON_DAYS; i++) {
    const d = new Date(now.getTime() + i * 86400000);
    const ds = isoDateMsk(d);
    const wd = weekdayFromMskDateStr(ds);
    if (daySet.has(wd)) dateStrs.push(ds);
  }

  const foundSlots = [];
  for (const ds of dateStrs) {
    try {
      const payload = await fetchDay(ds);
      const candidates = extractSlots(payload, timeSet);
      for (const slot of candidates) {
        const wd = new Date(slot.timeFrom).getUTCDay();
        if (!daySet.has(wd)) continue;
        const start = hhmm(slot.timeFrom);
        if (!timeSet.has(start)) continue;
        foundSlots.push(slot);
      }
    } catch (e) {
      console.log(`[now] fetch error for ${ds}: ${String(e).slice(0, 200)}`);
    }
  }

  if (foundSlots.length === 0) {
    await tgSend(env, chatId, "Сейчас по твоим фильтрам ничего не вижу. Если слот появится — пришлю уведомление.");
    return;
  }

  // `lines` currently holds formatted strings; instead, we want grouped times.
  // Rebuild grouped text from the collected slots.
  const groupedText = groupSlotsText(foundSlots, "🏓 Сейчас доступны слоты по твоим фильтрам:");
  await tgSend(env, chatId, groupedText);
}

async function handleUnsubscribe(env, chatId) {
  const user = await getUser(env, chatId);
  user.enabled = false;
  await saveUser(env, chatId, user);
  await removeSub(env, chatId);
  await clearState(env, chatId);
  await tgSend(env, chatId, "Ок, подписку выключил. Если захочешь снова — /start");
}

async function handleConfirm(env, chatId, messageId, ctx) {
  const user = await getUser(env, chatId);
  const state = await getState(env, chatId);

  const days = Array.isArray(state.days) ? uniq(state.days) : [];
  const times = Array.isArray(state.times) ? uniq(state.times) : [];

  if (days.length === 0) {
    await tgAnswerCallback(env, ctx.callbackId, "Выбери хотя бы один день 🙂");
    return;
  }
  if (times.length === 0) {
    await tgAnswerCallback(env, ctx.callbackId, "Выбери хотя бы одно время 🙂");
    return;
  }

  user.days = days;
  user.times = times;
  user.enabled = true;
  await saveUser(env, chatId, user);
  await addSub(env, chatId);

  await tgAnswerCallback(env, ctx.callbackId, "Готово! Подписка включена ✅");

  // Update UI message
  state.step = "days";
  state.page = 0;
  await saveState(env, chatId, state);

  const text =
    `✅ Подписка включена\n\n` +
    `Дни: ${textDaysSelected(days)}\n` +
    `Время старта: ${textTimesSelected(times)}\n\n` +
    `Если захочешь изменить — /start\n` +
    `Отключить — /unsubscribe`;

  if (messageId) {
    await tgEdit(env, chatId, messageId, text, {
      inline_keyboard: [
        [{ text: "🧪 Показать слоты сейчас", callback_data: "NOW" }],
        [{ text: "⚙️ Изменить настройки", callback_data: "OPEN" }],
        [{ text: "🚫 Отписаться", callback_data: "UNSUB" }],
      ],
    });
  } else {
    await tgSend(env, chatId, text);
  }
}

async function handleCallback(env, cb, requestCtx) {
  const chatId = cb.message?.chat?.id;
  const messageId = cb.message?.message_id;
  const data = cb.data || "";
  const cbid = cb.id;

  if (!chatId || !messageId) {
    await tgAnswerCallback(env, cbid, "Не вижу чат/сообщение 🤷‍♂️");
    return;
  }

  // Security: allowlist
  if (!isAllowedChat(env, chatId)) {
    await tgAnswerCallback(env, cbid, "Этот бот приватный 🙂");
    return;
  }

  // Rate limit
  const rl = await checkRateLimit(env, chatId);
  if (!rl.ok) {
    await tgAnswerCallback(env, cbid, rl.reason);
    return;
  }

  // State
  const user = await getUser(env, chatId);
  const state = await getState(env, chatId);

  // helper ctx for confirm
  const ctx = {
    callbackId: cbid,
    waitUntil: requestCtx.waitUntil,
  };

  if (data === "NOP") {
    await tgAnswerCallback(env, cbid, "ок");
    return;
  }
  if (data === "OPEN") {
    await tgAnswerCallback(env, cbid, "Настройки");
    await handleStart(env, chatId, messageId);
    return;
  }

  if (data === "NOW") {
    await tgAnswerCallback(env, cbid, "Смотрю…");
    await handleNow(env, chatId);
    return;
  }

  if (data === "UNSUB") {
    await tgAnswerCallback(env, cbid, "Отключаю…");
    await handleUnsubscribe(env, chatId);
    return;
  }

  if (data === "STEP:DAYS") {
    state.step = "days";
    await saveState(env, chatId, state);
    await tgAnswerCallback(env, cbid, "Дни");
    await tgEdit(env, chatId, messageId, screenText(state, user), kbDays(state));
    return;
  }

  if (data === "STEP:TIMES") {
    state.step = "times";
    state.page = 0;
    await saveState(env, chatId, state);
    await tgAnswerCallback(env, cbid, "Время");
    await tgEdit(env, chatId, messageId, screenText(state, user), kbTimes(state));
    return;
  }

  if (data.startsWith("DAY:")) {
    const d = Number(data.split(":")[1]);
    if (!Number.isFinite(d) || d < 0 || d > 6) {
      await tgAnswerCallback(env, cbid, "Странный день 😄");
      return;
    }
    const set = new Set(state.days || []);
    if (set.has(d)) set.delete(d);
    else set.add(d);
    state.days = Array.from(set);
    await saveState(env, chatId, state);
    await tgAnswerCallback(env, cbid, `${WEEKDAY_FULL_RU[d]}: ${set.has(d) ? "вкл" : "выкл"}`);
    await tgEdit(env, chatId, messageId, screenText(state, user), kbDays(state));
    return;
  }

  if (data.startsWith("TIME:")) {
    const t = data.split(":").slice(1).join(":"); // "20:00"
    if (!TIMES.includes(t)) {
      await tgAnswerCallback(env, cbid, "Странное время 😄");
      return;
    }
    const set = new Set(state.times || []);
    if (set.has(t)) set.delete(t);
    else set.add(t);
    state.times = Array.from(set);
    await saveState(env, chatId, state);
    await tgAnswerCallback(env, cbid, `${t}: ${set.has(t) ? "вкл" : "выкл"}`);
    await tgEdit(env, chatId, messageId, screenText(state, user), kbTimes(state));
    return;
  }

  if (data.startsWith("PAGE:")) {
    const p = Number(data.split(":")[1]);
    const pages = Math.ceil(TIMES.length / TIMES_PAGE_SIZE);
    const next = Math.max(0, Math.min(p, pages - 1));
    state.page = next;
    state.step = "times";
    await saveState(env, chatId, state);
    await tgAnswerCallback(env, cbid, `Страница ${next + 1}/${pages}`);
    await tgEdit(env, chatId, messageId, screenText(state, user), kbTimes(state));
    return;
  }

  if (data === "CONFIRM") {
    await handleConfirm(env, chatId, messageId, ctx);
    return;
  }

  await tgAnswerCallback(env, cbid, "Не понял кнопку 🤔");
}

async function handleMessage(env, msg, requestCtx) {
  const chatId = msg.chat?.id;
  const text = (msg.text || "").trim();

  if (!chatId) return;

  // Security: allowlist
  if (!isAllowedChat(env, chatId)) {
    await tgSend(env, chatId, "Этот бот приватный 🙂");
    return;
  }

  // Rate limit (messages too)
  const rl = await checkRateLimit(env, chatId);
  if (!rl.ok) {
    await tgSend(env, chatId, rl.reason);
    return;
  }

  if (text === "/start" || text === "/subscribe") {
    await handleStart(env, chatId);
    return;
  }

  if (text === "/status") {
    await handleStatus(env, chatId);
    return;
  }

  if (text === "/now" || text === "/test") {
    await handleNow(env, chatId);
    return;
  }

  if (text === "/unsubscribe" || text === "/stop") {
    await handleUnsubscribe(env, chatId);
    return;
  }

  // Ignore non-commands to avoid spam loops
  if (!text.startsWith("/")) return;

  await tgSend(env, chatId, "Команды:\n/start — настроить\n/status — статус\n/unsubscribe — отключить");
}

// ---------- Cron runner ----------
async function cronRun(env) {
  const subs = await getSubs(env);
  if (subs.length === 0) {
    console.log("[cron] no subscribers");
    return;
  }

  const users = [];
  for (const id of subs) {
    const u = await getUser(env, id);
    if (u.enabled) users.push({ chatId: id, user: u });
  }
  if (users.length === 0) {
    console.log("[cron] no enabled users");
    return;
  }

  // Union of times + weekdays across users to reduce API parsing
  const unionTimes = new Set();
  const unionDays = new Set();
  for (const { user } of users) {
    for (const t of user.times || []) unionTimes.add(t);
    for (const d of user.days || []) unionDays.add(d);
  }
  if (unionTimes.size === 0 || unionDays.size === 0) {
    console.log("[cron] unionTimes/unionDays empty");
    return;
  }

  // Build date strings for next 14 days where weekday matches unionDays
  const now = new Date();
  const dateStrs = [];
  for (let i = 0; i < HORIZON_DAYS; i++) {
    const d = new Date(now.getTime() + i * 86400000);
    const ds = isoDateMsk(d);
    const wd = weekdayFromMskDateStr(ds);
    if (unionDays.has(wd)) dateStrs.push(ds);
  }
  if (dateStrs.length === 0) {
    console.log("[cron] no dates to check");
    return;
  }

  // Fetch each relevant date once, collect candidates
  const allCandidates = [];
  for (const ds of dateStrs) {
    try {
      const payload = await fetchDay(ds);
      const candidates = extractSlots(payload, unionTimes);
      allCandidates.push(...candidates);
    } catch (e) {
      console.log(`[cron] fetch error for ${ds}: ${String(e).slice(0, 200)}`);
    }
  }

  if (allCandidates.length === 0) {
    console.log("[cron] no candidates");
    return;
  }

  // For each user: filter and send only NEW slots for that user
  for (const { chatId, user } of users) {
    const daySet = new Set(user.days || []);
    const timeSet = new Set(user.times || []);
    if (daySet.size === 0 || timeSet.size === 0) continue;

    const lines = [];

    // Cache seen sets per date for this user (<= 14 reads per cron run)
    const seenByDate = new Map(); // dateStr -> Set("HH:MM")

    for (const slot of allCandidates) {
      const wd = new Date(slot.timeFrom).getUTCDay();
      if (!daySet.has(wd)) continue;

      const start = hhmm(slot.timeFrom);
      if (!timeSet.has(start)) continue;

      const dt = new Date(slot.timeFrom);
      const dateStr = isoDateMsk(dt);

      let seenSet = seenByDate.get(dateStr);
      if (!seenSet) {
        seenSet = await getSeenTimesForDay(env, chatId, dateStr);
        seenByDate.set(dateStr, seenSet);
      }

      if (seenSet.has(start)) continue;

      // Mark as seen in memory; persist after the loop
      seenSet.add(start);
      lines.push(slot);
    }

    // Persist updated seen sets only for dates that changed
    for (const [dateStr, set] of seenByDate.entries()) {
      await saveSeenTimesForDay(env, chatId, dateStr, set);
    }

    if (lines.length > 0) {
      const msg = groupSlotsText(lines, "🏓 Новые слоты:");
      try {
        await tgSend(env, chatId, msg);
        console.log(`[cron] sent to ${chatId}, new=${lines.length}`);
      } catch (e) {
        console.log(`[cron] send error to ${chatId}: ${String(e).slice(0, 200)}`);
      }
    }
  }
}

// ---------- Worker entry ----------
export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(cronRun(env));
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // Public status
    if (request.method === "GET" && url.pathname === "/") {
      return new Response("padl-watcher ok\n", {
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }

    // Manual run endpoint (optional): /run?key=ADMIN_KEY
    if (request.method === "GET" && url.pathname === "/run") {
      const key = url.searchParams.get("key") || "";
      if (!env.ADMIN_KEY || key !== env.ADMIN_KEY) {
        return new Response("forbidden\n", { status: 403 });
      }
      await cronRun(env);
      return new Response("ok\n", { headers: { "content-type": "text/plain; charset=utf-8" } });
    }

    // Telegram webhook endpoint
    if (request.method === "POST" && url.pathname === "/telegram") {
      if (!verifyWebhookSecret(request, env)) {
        return new Response("unauthorized\n", { status: 401 });
      }

      const update = await request.json().catch(() => null);
      if (!update) return new Response("bad request\n", { status: 400 });

      try {
        if (update.callback_query) {
          await handleCallback(env, update.callback_query, { waitUntil: (p) => ctx.waitUntil(p) });
        } else if (update.message) {
          await handleMessage(env, update.message, { waitUntil: (p) => ctx.waitUntil(p) });
        }
      } catch (e) {
        console.log(`handle error: ${String(e).slice(0, 400)}`);
      }

      return new Response("ok\n", { headers: { "content-type": "text/plain; charset=utf-8" } });
    }

    return new Response("not found\n", { status: 404 });
  },
};