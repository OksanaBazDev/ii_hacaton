// Общий CDP-движок захвата ВКС (Контур.Толк, Dion): подключается к браузеру по порту отладки, авто-прицепляется
// ко ВСЕМ таргетам (страница + вложенные iframe/воркеры), впрыскивает clients/ktalk-extension/
// inject-main.js в каждый page/iframe (до скриптов страницы и в текущий документ), публикует
// sessionToken в брокер и зеркалит консоль [mr-ktalk]. Этого достаточно, чтобы поймать
// RTCPeerConnection в любом realm (расширение-content-script так не умеет).
//
// Используется и диагностикой (cdp-autocap.mjs), и ботом (clients/ktalk-bot/bot.js).

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXT_DIR = path.resolve(__dirname, "..", "..", "clients", "ktalk-extension");

// Платформы: какой MAIN-скрипт впрыскивать, по какому URL узнавать вкладку встречи, публиковать ли
// токен Толка, и relay — гнать ли ingest через CDP-binding (страница Dion не может сама ходить на
// ws://127.0.0.1: CSP connect-src + Local Network Access; node держит WS вместо неё).
export const PLATFORMS = {
  ktalk: { inject: "inject-main.js", match: /ktalk\.ru/, token: true, relay: false },
  dion: { inject: "dion-main.js", match: /dion\.vc/, token: false, relay: true },
  telemost: { inject: "telemost-main.js", match: /telemost/, token: false, relay: true },
  mtslink: { inject: "mtslink-main.js", match: /mts-link\.ru/, token: false, relay: true },
  // демон: один Chrome на все ВКС — впрыскиваем все скрипты (каждый сам проверяет свой хост)
  all: { inject: ["inject-main.js", "dion-main.js", "telemost-main.js", "mtslink-main.js"], match: /ktalk\.ru|dion\.vc|telemost|mts-link\.ru/, token: true, relay: true },
};
export function platformOf(url) {
  if (/(^|\.)mts-link\.ru/.test(url || "")) return "mtslink";
  if (/dion\.vc/.test(url || "")) return "dion";
  if (/telemost(\.360)?\.yandex\./.test(url || "")) return "telemost";
  return "ktalk";
}

export function readInject(platform = "ktalk") {
  const files = [].concat(PLATFORMS[platform].inject);
  // аватар в звонке: скрипт сам проверяет хост и включается только для Dion/теста
  try { fs.accessSync(path.join(EXT_DIR, "avatar-inject.js")); files.push("avatar-inject.js"); } catch (_) {}
  try { fs.accessSync(path.join(EXT_DIR, "mic-inject.js")); files.push("mic-inject.js"); } catch (_) {}
  return files.map((f) => fs.readFileSync(path.join(EXT_DIR, f), "utf8")).join("\n;\n");
}

// attachCapture({ port, broker, log, platform }) → { send, evalOnPage, navigate, pageSessionId, close }
export async function attachCapture({ port = 9222, broker = "http://127.0.0.1:17340", log = console.log, platform = "ktalk", onEvent: externalOnEvent = null } = {}) {
  const P = PLATFORMS[platform];
  // Адрес ingest для MAIN-скрипта: в контейнере recorder живёт по имени сервиса, не на 127.0.0.1.
  // Relay через CDP-binding от этого адреса не зависит, но прямой WS-фолбэк должен знать, куда идти.
  const ingestWsUrl = broker.replace(/^http/, "ws") + "/ktalk/ingest/ws";
  const INJECT = `window.__MR_INGEST_URL=${JSON.stringify(ingestWsUrl)};\n` + readInject(platform);
  const ver = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
  // headless выдаёт себя в UA ("HeadlessChrome") — Dion отвечает «браузер не поддерживается»
  const ua = (ver["User-Agent"] || "").replace("HeadlessChrome", "Chrome");
  const ws = new WebSocket(ver.webSocketDebuggerUrl);

  let nextId = 1;
  const pending = new Map();
  const sessions = new Map(); // sessionId -> { type, url }
  let pageSessionId = null;
  let lastTokenLen = 0;

  function send(method, params = {}, sessionId, timeoutMs = 8000) {
    return new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      const msg = { id, method, params };
      if (sessionId) msg.sessionId = sessionId;
      ws.send(JSON.stringify(msg));
      setTimeout(() => { if (pending.delete(id)) reject(new Error("timeout " + method)); }, timeoutMs);
    });
  }

  async function publishToken(sessionId) {
    if (!P.token) return;
    try {
      const r = await send("Runtime.evaluate", {
        expression: `(()=>{try{const d=JSON.parse(localStorage.session).data;if(!d||!d.token)return null;
          let e=d.expiresAt,ms=0;
          if(typeof e==='number')ms=e>1e12?e:e*1000;
          else if(typeof e==='string'){const n=Date.parse(e);ms=isNaN(n)?(Number(e)||0):n;}
          return JSON.stringify({session_token:d.token,expires_at_ms:ms,space_url:location.origin});
        }catch(e){return null;}})()`,
        returnByValue: true,
      }, sessionId);
      const body = r.result && r.result.value;
      if (!body) return;
      const resp = await fetch(`${broker}/ktalk/auth/token`, {
        method: "PUT", headers: { "content-type": "application/json" }, body,
      });
      const len = JSON.parse(body).session_token.length;
      if (resp.ok && len !== lastTokenLen) {
        lastTokenLen = len;
        log(`[core] токен опубликован в брокер (${len} симв., скрыт)`);
      }
    } catch (_) {}
  }

  async function initSession(sessionId, info) {
    const type = info.type;
    const url = (info.url || "").slice(0, 70);
    sessions.set(sessionId, { type, url });
    await send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sessionId).catch(() => {});
    // всплывающие окна (вход через паспорт/SSO) могут стартовать в ожидании отладчика — отпускаем всегда
    send("Runtime.runIfWaitingForDebugger", {}, sessionId).catch(() => {});
    if (type !== "page" && type !== "iframe") return;
    // не впрыскиваем хуки в посторонние вкладки (например, страницу аватара на localhost)
    if (type === "page" && P.match && !P.match.test(info.url || "")) {
      log(`[core] пропуск инъекции в постороннюю вкладку | ${url}`);
      return;
    }
    if (type === "page" && !pageSessionId && P.match.test(info.url || "")) pageSessionId = sessionId;
    if (/Headless/.test(ver["User-Agent"] || "")) await send("Emulation.setUserAgentOverride", { userAgent: ua }, sessionId).catch(() => {});
    await send("Runtime.enable", {}, sessionId).catch(() => {});
    await send("Page.enable", {}, sessionId).catch(() => {});
    if (P.relay) await send("Runtime.addBinding", { name: RELAY_BINDING }, sessionId).catch(() => {});
    await send("Page.addScriptToEvaluateOnNewDocument", { source: INJECT }, sessionId).catch(() => {});
    await send("Runtime.evaluate", { expression: INJECT }, sessionId).catch(() => {});
    log(`[core] инъекция в ${type} | ${url}`);
    publishToken(sessionId);
  }

  // START_BLOCK_INGEST_RELAY
  // Релей ingest для MAIN-скрипта: {op:"open"|"text"|"bin"|"close", data} → WS к ingest на каждую сессию.
  const ingestUrl = ingestWsUrl;
  const relays = new Map(); // CDP sessionId -> { ws, queue }
  function relayClose(sid) {
    const r = relays.get(sid);
    if (!r) return;
    relays.delete(sid);
    try { r.ws.close(); } catch (_) {}
  }
  function onRelay(sid, payload) {
    let m; try { m = JSON.parse(payload); } catch { return; }
    if (m.op === "open") {
      relayClose(sid);
      const r = { ws: new WebSocket(ingestUrl), queue: [] };
      r.ws.binaryType = "arraybuffer";
      r.ws.addEventListener("open", () => { for (const d of r.queue.splice(0)) r.ws.send(d); });
      r.ws.addEventListener("close", () => { if (relays.get(sid) === r) relays.delete(sid); });
      r.ws.addEventListener("error", () => log("[core] relay: ingest недоступен"));
      relays.set(sid, r);
      log("[core] relay: ingest WS открыт для вкладки");
      return;
    }
    if (m.op === "close") return relayClose(sid);
    const r = relays.get(sid);
    if (!r) return;
    const d = m.op === "bin" ? Buffer.from(m.data, "base64") : m.data;
    if (r.ws.readyState === 1) r.ws.send(d);
    else if (r.ws.readyState === 0) r.queue.push(d);
  }
  // END_BLOCK_INGEST_RELAY

  function onEvent(m) {
    if (m.method === "Page.javascriptDialogOpening") {
      // «Покинуть страницу?» (beforeunload) и прочие диалоги — подтверждаем, иначе reload/выход бота виснут
      send("Page.handleJavaScriptDialog", { accept: true }, m.sessionId).catch(() => {});
    } else if (m.method === "Runtime.bindingCalled" && m.params.name === RELAY_BINDING) {
      onRelay(m.sessionId, m.params.payload);
    } else if (m.method === "Runtime.executionContextsCleared") {
      // документ сменился (навигация/reload): bye из pagehide через binding не доходит — закрываем
      // канал сами, сервер финализирует встречу по закрытию WS
      relayClose(m.sessionId);
    } else if (m.method === "Target.attachedToTarget") {
      initSession(m.params.sessionId, m.params.targetInfo).catch(() => {});
    } else if (m.method === "Target.detachedFromTarget") {
      if (m.params.sessionId === pageSessionId) pageSessionId = null;
      sessions.delete(m.params.sessionId);
      relayClose(m.params.sessionId); // вкладка закрыта → ingest WS закрыт → сервер финализирует
    } else if (m.method === "Runtime.consoleAPICalled") {
      const a = m.params.args || [];
      if (a[0] && a[0].value === "[mr-ktalk]") {
        const rest = a.slice(1).map((x) => (x.value !== undefined ? x.value : x.description)).join(" ");
        const s = sessions.get(m.sessionId);
        log(`[mr-ktalk/${s ? s.type : "?"}] ${rest}`);
      }
    }
    if (externalOnEvent) { try { externalOnEvent(m, send); } catch (_) {} }
  }

  ws.addEventListener("message", (ev) => {
    let m; try { m = JSON.parse(ev.data); } catch { return; }
    if (m.id && pending.has(m.id)) {
      const p = pending.get(m.id); pending.delete(m.id);
      m.error ? p.reject(new Error(JSON.stringify(m.error))) : p.resolve(m.result);
    } else if (m.method) {
      onEvent(m);
    }
  });
  await new Promise((res, rej) => { ws.addEventListener("open", res); ws.addEventListener("error", rej); });
  await send("Target.setDiscoverTargets", { discover: true });
  await send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
  log(`[core] подключён к ${ver.Browser}; auto-attach включён`);

  // держим токен свежим
  const tokenTimer = setInterval(() => {
    for (const [sid, s] of sessions) if (s.type === "page" || s.type === "iframe") publishToken(sid);
  }, 20000);

  // ждём page-сессию ktalk (для навигации/кликов из бота)
  async function waitPageSession(timeoutMs = 20000) {
    const t0 = Date.now();
    while (!pageSessionId && Date.now() - t0 < timeoutMs) await new Promise((r) => setTimeout(r, 200));
    return pageSessionId;
  }

  async function evalOnPage(expression, { returnByValue = true } = {}) {
    const sid = pageSessionId || (await waitPageSession());
    if (!sid) throw new Error("нет page-сессии " + platform);
    const r = await send("Runtime.evaluate", { expression, returnByValue }, sid);
    return r.result && r.result.value;
  }

  async function navigate(url) {
    const sid = pageSessionId || (await waitPageSession());
    if (!sid) throw new Error("нет page-сессии " + platform);
    await send("Page.navigate", { url }, sid);
  }

  function close() {
    clearInterval(tokenTimer);
    for (const sid of [...relays.keys()]) relayClose(sid);
    try { ws.close(); } catch (_) {}
  }

  return { send, evalOnPage, navigate, waitPageSession, setOnEvent(fn) { externalOnEvent = fn; }, get pageSessionId() { return pageSessionId; }, sessions, close };
}
