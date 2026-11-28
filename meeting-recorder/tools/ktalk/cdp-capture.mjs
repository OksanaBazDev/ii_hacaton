// Live-захват Контур.Толк через CDP-инъекцию (обход того, что Chrome 155 не грузит
// распакованные расширения через --load-extension). Инжектит код захвата из
// clients/ktalk-extension/inject-main.js в каждый новый документ + публикует токен в брокер.
// Токен читается из страницы и уходит в брокер из Node — НЕ печатается.
//
// node tools/ktalk/cdp-capture.mjs
// Держать запущенным во время встречи. Логинься/перезаходи во встречу — хук поймает pc.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.KTALK_CDP_PORT || 9222;
const BROKER = process.env.KTALK_BROKER || "http://127.0.0.1:17340";
const INJECT = fs.readFileSync(path.resolve(__dirname, "..", "..", "clients", "ktalk-extension", "inject-main.js"), "utf8");

const sessions = new Map();
let lastTokenLen = 0;

function mkRpc(sess) {
  return (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = sess.nextId++;
      sess.pending.set(id, { resolve, reject });
      sess.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => { if (sess.pending.delete(id)) reject(new Error("timeout " + method)); }, 8000);
    });
}

async function publishToken(rpc) {
  // читаем токен в странице, PUT в брокер из Node (без mixed-content, без печати значения)
  const r = await rpc("Runtime.evaluate", {
    expression: `(()=>{try{const d=JSON.parse(localStorage.session).data;if(!d||!d.token)return null;
      let e=d.expiresAt,ms=0;
      if(typeof e==='number')ms=e>1e12?e:e*1000;            // sec vs ms
      else if(typeof e==='string'){const n=Date.parse(e);ms=isNaN(n)?(Number(e)||0):n;} // ISO-дата или число строкой
      return JSON.stringify({session_token:d.token,expires_at_ms:ms,space_url:location.origin});
    }catch(e){return null;}})()`,
    returnByValue: true,
  });
  const body = r.result && r.result.value;
  if (!body) return false;
  try {
    const resp = await fetch(`${BROKER}/ktalk/auth/token`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body,
    });
    const len = JSON.parse(body).session_token.length;
    if (resp.ok && len !== lastTokenLen) {
      lastTokenLen = len;
      console.log(`[cdp-capture] токен опубликован в брокер (${len} симв., значение скрыто)`);
    }
    return resp.ok;
  } catch (e) {
    console.log("[cdp-capture] брокер недоступен:", e.message);
    return false;
  }
}

async function attach(t) {
  if (sessions.has(t.id)) return;
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  const sess = { ws, nextId: 1, pending: new Map() };
  sessions.set(t.id, sess);
  ws.addEventListener("message", (ev) => {
    let m; try { m = JSON.parse(ev.data); } catch { return; }
    if (m.id && sess.pending.has(m.id)) {
      const p = sess.pending.get(m.id); sess.pending.delete(m.id);
      m.error ? p.reject(new Error(JSON.stringify(m.error))) : p.resolve(m.result);
    }
  });
  ws.addEventListener("close", () => sessions.delete(t.id));
  ws.addEventListener("error", () => { try { ws.close(); } catch {} sessions.delete(t.id); });
  await new Promise((res, rej) => { ws.addEventListener("open", res); ws.addEventListener("error", rej); });
  const rpc = mkRpc(sess); sess.rpc = rpc;
  await rpc("Page.enable");
  await rpc("Runtime.enable");
  await rpc("Page.addScriptToEvaluateOnNewDocument", { source: INJECT }); // на все будущие документы
  await rpc("Runtime.evaluate", { expression: INJECT });                   // и в текущий
  console.log(`[cdp-capture] инъекция в: ${t.title} | ${t.url.slice(0, 60)}`);
  await publishToken(rpc);
}

async function tick() {
  let targets = [];
  try { targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json(); }
  catch { console.log(`[cdp-capture] нет CDP на :${PORT}`); return; }
  for (const t of targets.filter((x) => x.type === "page" && x.url.includes("ktalk.ru") && x.webSocketDebuggerUrl)) {
    try { await attach(t); } catch (e) { /* переподключимся на следующем тике */ }
  }
  for (const [, sess] of sessions) { try { await publishToken(sess.rpc); } catch {} }
}

console.log(`[cdp-capture] старт (порт ${PORT}). Инжектит захват + публикует токен. Логинься и заходи на встречу.`);
setInterval(tick, 5000);
tick();
