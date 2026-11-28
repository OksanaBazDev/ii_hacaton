// START_MODULE_CONTRACT
//   PURPOSE: Разведка MTS Link через CDP: сигналинг, WebRTC, медиа и DOM перед/после гостевого входа.
//   SCOPE: изолированный Chrome :9224; логирование без токенов/cookie, запрет mic/camera для сайта.
//   DEPENDS: tools/dion/recon-hook.js
//   LINKS: M-KT-EXT (разведка адаптера), V-M-KT-EXT
// END_MODULE_CONTRACT
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const HOOK = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "dion", "recon-hook.js"), "utf8");
const PORT = process.env.MTSLINK_CDP_PORT || 9224;
const ver = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json();
const ws = new WebSocket(ver.webSocketDebuggerUrl);
let id = 1; const pending = new Map(); const sessions = new Map();
const send = (method, params = {}, sessionId) => new Promise((res, rej) => { const i = id++; pending.set(i, { res, rej }); const m = { id: i, method, params }; if (sessionId) m.sessionId = sessionId; ws.send(JSON.stringify(m)); setTimeout(() => pending.delete(i) && rej(new Error("timeout " + method)), 8000); });
const ts = () => new Date().toISOString().slice(11, 23);
const safe = (s) => String(s).replace(/((?:token|auth|password|secret|session|jwt|key)[=:"'][^&,"'\s}]+)/gi, "***");
async function init(sid, info) {
  sessions.set(sid, info.type + "|" + (info.url || "").slice(0, 70));
  await send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sid).catch(() => {});
  await send("Runtime.runIfWaitingForDebugger", {}, sid).catch(() => {});
  if (/worker|page|iframe/.test(info.type)) await send("Network.enable", {}, sid).catch(() => {});
  if (info.type !== "page" && info.type !== "iframe") { console.log(ts(), "[attach]", sessions.get(sid)); return; }
  await send("Runtime.enable", {}, sid).catch(() => {});
  await send("Page.enable", {}, sid).catch(() => {});
  await send("Page.addScriptToEvaluateOnNewDocument", { source: HOOK }, sid).catch(() => {});
  await send("Runtime.evaluate", { expression: HOOK }, sid).catch(() => {});
  console.log(ts(), "[attach]", sessions.get(sid));
}
ws.addEventListener("message", ev => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.rej(new Error(JSON.stringify(m.error))) : p.res(m.result); return; }
  if (m.method === "Page.javascriptDialogOpening") send("Page.handleJavaScriptDialog", { accept: true }, m.sessionId).catch(() => {});
  else if (m.method === "Target.attachedToTarget") init(m.params.sessionId, m.params.targetInfo).catch(() => {});
  else if (m.method === "Network.webSocketCreated") console.log(ts(), "NETWS open", (sessions.get(m.sessionId) || "?").split("|")[0], m.params.requestId, safe(m.params.url));
  else if (m.method === "Network.webSocketFrameReceived" || m.method === "Network.webSocketFrameSent") { const d = safe(m.params.response.payloadData || ""); if (!/^(ping|pong|\{"method":"(ping|pong)")/.test(d)) console.log(ts(), m.method.endsWith("Sent") ? "NETWS >" : "NETWS <", m.params.requestId, d.slice(0, 8000)); }
  else if (m.method === "Network.webSocketClosed") console.log(ts(), "NETWS close", m.params.requestId);
  else if (m.method === "Runtime.consoleAPICalled") { const a = m.params.args || []; if (a[0] && a[0].value === "[dion-recon]") console.log(ts(), (sessions.get(m.sessionId) || "?").split("|")[0], safe(a.slice(1).map(x => x.value ?? x.description).join(" "))); }
});
await new Promise(r => ws.addEventListener("open", r));
await send("Target.setDiscoverTargets", { discover: true });
await send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
for (const name of ["microphone", "camera"]) await send("Browser.setPermission", { permission: { name }, setting: "denied", origin: "https://my.mts-link.ru" }).catch((e) => console.log(ts(), "permission", e.message));
console.log(ts(), "[recon] подключён", ver.Browser, "; mic/camera denied");
setInterval(() => {}, 1 << 30);
