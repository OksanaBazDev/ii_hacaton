// Разведка Dion: auto-attach ко всем таргетам отладочного браузера, впрыск recon-hook.js,
// зеркало консоли [dion-recon] в stdout. node tools/dion/cdp-recon.mjs > .dion-recon.log
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const HOOK = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "recon-hook.js"), "utf8");
const PORT = process.env.DION_CDP_PORT || 9223;
const ver = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json();
const ws = new WebSocket(ver.webSocketDebuggerUrl);
let id = 1; const pending = new Map(); const sessions = new Map();
const send = (method, params = {}, sessionId) => new Promise((res, rej) => { const i = id++; pending.set(i, { res, rej }); const m = { id: i, method, params }; if (sessionId) m.sessionId = sessionId; ws.send(JSON.stringify(m)); setTimeout(() => pending.delete(i) && rej(new Error("timeout")), 8000); });
const ts = () => new Date().toISOString().slice(11, 23);
async function init(sid, info) {
  sessions.set(sid, info.type + "|" + (info.url || "").slice(0, 60));
  await send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sid).catch(() => {});
  if (/worker|page|iframe/.test(info.type)) await send("Network.enable", {}, sid).catch(() => {});
  if (info.type !== "page" && info.type !== "iframe") { await send("Runtime.runIfWaitingForDebugger", {}, sid).catch(() => {}); console.log(ts(), "[attach]", sessions.get(sid)); return; }
  await send("Runtime.enable", {}, sid).catch(() => {});
  await send("Page.enable", {}, sid).catch(() => {});
  await send("Page.addScriptToEvaluateOnNewDocument", { source: HOOK }, sid).catch(() => {});
  await send("Runtime.evaluate", { expression: HOOK }, sid).catch(() => {});
  // всплывающее окно (вход через паспорт) могло стартовать в ожидании отладчика — отпускаем
  await send("Runtime.runIfWaitingForDebugger", {}, sid).catch(() => {});
  console.log(ts(), "[attach]", sessions.get(sid));
}
ws.addEventListener("message", ev => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.rej(new Error(JSON.stringify(m.error))) : p.res(m.result); return; }
  if (m.method === "Page.javascriptDialogOpening") send("Page.handleJavaScriptDialog", { accept: true }, m.sessionId).catch(() => {});
  else if (m.method === "Target.attachedToTarget") init(m.params.sessionId, m.params.targetInfo).catch(() => {});
  else if (m.method === "Network.webSocketCreated") console.log(ts(), "NETWS open", (sessions.get(m.sessionId) || "?").split("|")[0], m.params.requestId, m.params.url.replace(/(token|auth)[^&]*/gi, "$1=***"));
  else if (m.method === "Network.webSocketFrameReceived" || m.method === "Network.webSocketFrameSent") { const d = m.params.response.payloadData || ""; if (!/"method":"(ping|pong)"/.test(d)) console.log(ts(), m.method.endsWith("Sent") ? "NETWS >" : "NETWS <", m.params.requestId, d.slice(0, 60000)); }
  else if (m.method === "Network.webSocketClosed") console.log(ts(), "NETWS close", m.params.requestId);
  else if (m.method === "Runtime.consoleAPICalled") { const a = m.params.args || []; if (a[0] && a[0].value === "[dion-recon]") console.log(ts(), (sessions.get(m.sessionId) || "?").split("|")[0], a.slice(1).map(x => x.value ?? x.description).join(" ")); }
});
await new Promise(r => ws.addEventListener("open", r));
await send("Target.setDiscoverTargets", { discover: true });
await send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
console.log(ts(), "[recon] подключён", ver.Browser);
setInterval(() => {}, 1 << 30);
