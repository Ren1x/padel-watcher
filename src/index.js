const API_URL =
  "https://api.vivacrm.ru/end-user/api/v1/iSkq6G/products/master-services/d9a5061a-e027-4960-9029-4bf5ec8a0c64/timeslots";

const TARGET_WEEKDAYS = new Set([1, 2, 3, 5]); // Mon Tue Wed Fri (JS: Sun=0)
const TARGET_STARTS = new Set(["20:00", "20:30", "21:00", "21:30"]);
const EXCLUDED_ROOM_NAME = "Падл корт панорамик";
const HORIZON_DAYS = 14;

function addDays(d, days) {
  const x = new Date(d.getTime());
  x.setDate(x.getDate() + days);
  return x;
}

function isoDateLocal(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${dd}`;
}

function hhmm(iso) {
  return iso?.slice(11, 16);
}

function makeKey(slot) {
  return `${slot.timeFrom}|${slot.roomName}|${slot.roomId || ""}|${slot.subServiceId || ""}`;
}

function formatLine(slot) {
  const dt = new Date(slot.timeFrom);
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
  const start = hhmm(slot.timeFrom);
  const end = hhmm(slot.timeTo);
  return `• ${start}–${end} (${wd} ${dm}) — ${slot.roomName}`;
}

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
    throw new Error(`API ${res.status}: ${txt.slice(0, 300)}`);
  }
  return res.json();
}

function extractWantedSlots(payload) {
  const raw = payload?.byTrainer?.NO_TRAINER?.slots;
  if (!Array.isArray(raw)) return [];

  const out = [];
  for (const group of raw) {
    if (!Array.isArray(group) || group.length === 0) continue;
    const first = group[0];
    if (!first || typeof first !== "object") continue;

    const tf0 = first.timeFrom;
    if (typeof tf0 !== "string") continue;

    const startHHMM = hhmm(tf0);
    if (!TARGET_STARTS.has(startHHMM)) continue;

    const wd = new Date(tf0).getDay(); // 0..6
    if (!TARGET_WEEKDAYS.has(wd)) continue;

    for (const slot of group) {
      if (!slot || typeof slot !== "object") continue;
      if (slot.roomName === EXCLUDED_ROOM_NAME) continue;
      out.push(slot);
    }
  }
  return out;
}

async function sendTelegram(env, text) {
  const idsRaw = env.TG_CHAT_IDS || env.TG_CHAT_ID; // на всякий пожарный
  if (!idsRaw) throw new Error("No TG_CHAT_IDS / TG_CHAT_ID provided");

  const chatIds = String(idsRaw)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  for (const chatId of chatIds) {
    const url = `https://api.telegram.org/bot${env.TG_TOKEN}/sendMessage`;
    const body = new URLSearchParams({ chat_id: chatId, text });

    const res = await fetch(url, { method: "POST", body });
    if (!res.ok) {
      const t = await res.text();
      // не падаем полностью из-за одного человека — просто логируем
      console.log(`TG send failed for chat_id=${chatId}: ${res.status} ${t.slice(0, 200)}`);
    }
  }
}

async function run(env, reason) {
  const startedAt = new Date().toISOString();
  console.log(`[${reason}] run started at ${startedAt}`);

  const initDone = await env.SEEN.get("INIT_DONE");
  const isFirst = !initDone;

  const today = new Date();
  const newLines = [];
  let checkedDays = 0;
  let totalCandidates = 0;

  for (let i = 0; i < HORIZON_DAYS; i++) {
    const d = addDays(today, i);
    const wd = d.getDay();
    if (!TARGET_WEEKDAYS.has(wd)) continue;

    checkedDays++;
    const dateStr = isoDateLocal(d);

    const payload = await fetchDay(dateStr);
    const slots = extractWantedSlots(payload);
    totalCandidates += slots.length;

    for (const s of slots) {
      const key = makeKey(s);
      const already = await env.SEEN.get(key);
      if (already) continue;

      await env.SEEN.put(key, "1", { expirationTtl: 21 * 24 * 3600 });

      if (!isFirst) newLines.push(formatLine(s));
    }
  }

  await env.SEEN.put(
    "LAST_RUN",
    JSON.stringify({
      at: startedAt,
      reason,
      checkedDays,
      totalCandidates,
      newFound: newLines.length,
      firstRun: isFirst,
    }),
    { expirationTtl: 30 * 24 * 3600 }
  );

  if (isFirst) {
    await env.SEEN.put("INIT_DONE", "1", { expirationTtl: 365 * 24 * 3600 });
    console.log(`[${reason}] first run: saved state only`);
    return { ok: true, firstRun: true, newFound: 0 };
  }

  if (newLines.length > 0) {
    newLines.sort();
    const msg =
      "🏓 Новые слоты:\n" +
      newLines.join("\n");
    await sendTelegram(env, msg);
    console.log(`[${reason}] sent telegram, newFound=${newLines.length}`);
  } else {
    console.log(`[${reason}] no new slots`);
  }

  return { ok: true, firstRun: false, newFound: newLines.length };
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(run(env, "cron"));
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === "/run") {
      const result = await run(env, "manual");
      return new Response(JSON.stringify(result, null, 2), {
        headers: { "content-type": "application/json; charset=utf-8" },
      });
    }

    const last = await env.SEEN.get("LAST_RUN");
    return new Response(
      `padl-watcher ok\nlast_run: ${last || "none yet"}\nTry /run to run now.\n`,
      { headers: { "content-type": "text/plain; charset=utf-8" } }
    );
  },
};