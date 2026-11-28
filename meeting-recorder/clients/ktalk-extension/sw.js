// START_MODULE_CONTRACT
//   PURPOSE: Service worker: публикует sessionToken в брокер учётки (PUT /ktalk/auth/token);
//            релей ingest для Dion (port "mr-ingest" → WS к ingest); куки ВКС для бота (PUT /auth/cookies).
//   SCOPE: приём token-сообщений из bridge; fetch к localhost-брокеру (extension-origin, без mixed-content).
//   LINKS: M-KT-EXT, M-KT-AUTH, P9-905
// END_MODULE_CONTRACT
const BROKER_URL = "http://127.0.0.1:17340/ktalk/auth/token";
let lastToken = null;

chrome.runtime.onMessage.addListener((msg) => {
  if (!msg || msg.kind !== "token" || !msg.session_token) return;
  if (msg.session_token === lastToken) return; // не спамим брокер тем же токеном
  lastToken = msg.session_token;
  fetch(BROKER_URL, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      session_token: msg.session_token,
      expires_at_ms: msg.expires_at_ms || 0,
      space_url: msg.space_url || null,
    }),
  }).catch(() => { lastToken = null; /* повторим на следующем тике */ });
});

// Релей ingest (Dion): port "mr-ingest" из bridge → WS к ingest. Порт = одна встреча; закрыт порт
// (вкладка закрыта / endMeeting) → закрываем WS → сервер финализирует встречу.
const INGEST_URL = "ws://127.0.0.1:17340/ktalk/ingest/ws";
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "mr-ingest") return;
  const ws = new WebSocket(INGEST_URL);
  ws.binaryType = "arraybuffer";
  const queue = [];
  ws.onopen = () => { for (const d of queue.splice(0)) ws.send(d); };
  ws.onclose = () => { try { port.disconnect(); } catch (_) {} };
  port.onMessage.addListener((m) => {
    let d = m.data;
    if (m.op === "bin") d = Uint8Array.from(atob(d), (c) => c.charCodeAt(0)).buffer;
    if (ws.readyState === 1) ws.send(d);
    else if (ws.readyState === 0) queue.push(d);
  });
  port.onDisconnect.addListener(() => { try { ws.close(); } catch (_) {} });
});

// Авторизация бота из этого браузера: куки ВКС (вкл. httpOnly) → PUT /auth/cookies/<platform>.
// Демон бота подкладывает их в свой Chrome перед встречей — логиниться ботом отдельно не нужно.
// Публикуем при старте, раз в 10 мин и при изменении кук (вход/обновление сессии), с дебаунсом.
const COOKIE_DOMAINS = { ktalk: "ktalk.ru", dion: "dion.vc", mtslink: "mts-link.ru" };
const COOKIE_URL = "http://127.0.0.1:17340/auth/cookies/";
const cookieTimers = {};
async function publishCookies(platform) {
  try {
    const cookies = await chrome.cookies.getAll({ domain: COOKIE_DOMAINS[platform] });
    if (!cookies.length) return; // не залогинен здесь — прошлый снимок на сервере не трогаем
    await fetch(COOKIE_URL + platform, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cookies }),
    });
  } catch (_) { /* recorder не запущен — повторим по таймеру */ }
}
function publishAllCookies() {
  for (const p of Object.keys(COOKIE_DOMAINS)) publishCookies(p);
}
chrome.cookies.onChanged.addListener(({ cookie }) => {
  const platform = Object.keys(COOKIE_DOMAINS).find((p) => cookie.domain.replace(/^\./, "").endsWith(COOKIE_DOMAINS[p]));
  if (!platform) return;
  clearTimeout(cookieTimers[platform]);
  cookieTimers[platform] = setTimeout(() => publishCookies(platform), 5000);
});
chrome.alarms.create("mr-cookies", { periodInMinutes: 10 });
chrome.alarms.onAlarm.addListener((a) => { if (a.name === "mr-cookies") publishAllCookies(); });
chrome.runtime.onStartup.addListener(publishAllCookies);
chrome.runtime.onInstalled.addListener(publishAllCookies);

// Перезагрузка/обновление расширения рвёт связь уже открытых вкладок с ним (старый мост «осиротел»).
// Впрыскиваем мост заново: он объявится, и dion-main переподключит запись без перезагрузки страницы
// (Толку мост нужен только для токена — захват там идёт напрямую).
chrome.runtime.onInstalled.addListener(async () => {
  try {
    const tabs = await chrome.tabs.query({ url: ["https://*.dion.vc/*", "https://*.ktalk.ru/*", "https://telemost.yandex.ru/*", "https://telemost.360.yandex.ru/*", "https://*.mts-link.ru/*"] });
    for (const t of tabs) {
      chrome.scripting.executeScript({ target: { tabId: t.id }, files: ["bridge-isolated.js"] }).catch(() => {});
      if (/mts-link\.ru/.test(t.url || "")) chrome.scripting.executeScript({ target: { tabId: t.id }, files: ["mtslink-main.js"], world: "MAIN" }).catch(() => {});
    }
  } catch (_) {}
});
