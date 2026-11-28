// Одноразовая проба: создаём RTCPeerConnection в realm страницы Толка и смотрим, ловит ли его хук.
// Отвечает на вопрос «хуки рабочие, но встреча пустая?» vs «хуки не видят PC в принципе».
const PORT = process.env.KTALK_CDP_PORT || 9222;
const ROOM = process.env.KTALK_ROOM || "ktalk.ru"; // URL/часть URL вкладки встречи
const list = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
const page = list.find((t) => t.type === "page" && t.url.includes(ROOM))
  || list.find((t) => t.type === "page" && t.url.includes("ktalk.ru"));
if (!page) { console.log("нет page-таргета Толка"); process.exit(1); }
const ws = new WebSocket(page.webSocketDebuggerUrl);
let id = 1;
const call = (m, p = {}) => new Promise((r) => {
  const i = id++;
  const h = (e) => { const d = JSON.parse(e.data); if (d.id === i) { ws.removeEventListener("message", h); r(d.result); } };
  ws.addEventListener("message", h);
  ws.send(JSON.stringify({ id: i, method: m, params: p }));
});
await new Promise((r) => ws.addEventListener("open", r));
const r = await call("Runtime.evaluate", {
  returnByValue: true,
  expression: `(()=>{
    const before=(window.__mrKtalkDiag||[]).length;
    let err=null, pc=null;
    try { pc=new RTCPeerConnection(); pc.createDataChannel("x"); pc.getStats(); } catch(e){ err=String(e); }
    const after=(window.__mrKtalkDiag||[]).slice(before);
    return {ctorName: (RTCPeerConnection&&RTCPeerConnection.name), isProxy: !!(RTCPeerConnection&&RTCPeerConnection.__mrProxy), srdWrapped: !!(RTCPeerConnection&&RTCPeerConnection.prototype.setRemoteDescription.__mrWrapped), err, newDiag: after};
  })()`,
});
console.log(JSON.stringify(r.result.value, null, 1));
setTimeout(() => process.exit(0), 1500);
