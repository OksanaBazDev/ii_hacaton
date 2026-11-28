// Открывает ВТОРУЮ вкладку в том же отладочном Chrome и заходит в ту же комнату — чтобы на
// встрече стало 2 участника и Толк поднял PeerConnection (в одиночной встрече он его не создаёт).
const PORT = process.env.KTALK_CDP_PORT || 9222;
const ROOM = process.env.KTALK_ROOM;
if (!ROOM) { console.error("Задай KTALK_ROOM=https://<пространство>.ktalk.ru/<комната>"); process.exit(2); }
const ver = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json();
const bws = new WebSocket(ver.webSocketDebuggerUrl);
let id = 1;
const bcall = (m, p = {}) => new Promise((r) => {
  const i = id++;
  const h = (e) => { const d = JSON.parse(e.data); if (d.id === i) { bws.removeEventListener("message", h); r(d.result); } };
  bws.addEventListener("message", h);
  bws.send(JSON.stringify({ id: i, method: m, params: p }));
});
await new Promise((r) => bws.addEventListener("open", r));
const { targetId } = await bcall("Target.createTarget", { url: ROOM });
console.log("вторая вкладка создана:", targetId);
// ждём загрузку, затем жмём "Присоединиться" в ней
await new Promise((r) => setTimeout(r, 8000));
const list = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
const t = list.find((x) => x.id === targetId) || list.find((x) => x.type === "page" && x.url.includes(ROOM));
const ws = new WebSocket(t.webSocketDebuggerUrl);
let id2 = 1;
const call = (m, p = {}) => new Promise((r) => {
  const i = id2++;
  const h = (e) => { const d = JSON.parse(e.data); if (d.id === i) { ws.removeEventListener("message", h); r(d.result); } };
  ws.addEventListener("message", h);
  ws.send(JSON.stringify({ id: i, method: m, params: p }));
});
await new Promise((r) => ws.addEventListener("open", r));
const r = await call("Runtime.evaluate", {
  returnByValue: true,
  expression: `(()=>{const b=[...document.querySelectorAll("button,[role=button]")].find(x=>x.offsetParent!==null&&(x.innerText||"").trim().startsWith("Присоединиться"));if(!b)return "нет кнопки";b.click();return "клик по join во 2-й вкладке";})()`,
});
console.log(r.result.value);
setTimeout(() => process.exit(0), 1000);
