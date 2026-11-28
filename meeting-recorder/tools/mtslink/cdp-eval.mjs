// Диагностика MTS Link через CDP. Только чтение DOM/состояния; без join и изменений встречи.
// node tools/mtslink/cdp-eval.mjs [expression]
const PORT = process.env.MTSLINK_CDP_PORT || 9224;
const targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
for (const t of targets.filter((x) => x.type === "page")) console.log("TARGET", t.id, t.url, JSON.stringify(t.title));
const t = targets.find((x) => x.type === "page" && /mts-link\.ru/.test(x.url));
if (!t) process.exit(1);
const ws = new WebSocket(t.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener("open", r, { once: true }));
let id = 0;
const pending = new Map();
ws.addEventListener("message", (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.reject(m.error) : p.resolve(m.result); }
});
const call = (method, params = {}) => new Promise((resolve, reject) => {
  const n = ++id; pending.set(n, { resolve, reject }); ws.send(JSON.stringify({ id: n, method, params }));
  setTimeout(() => { if (pending.delete(n)) reject(new Error("timeout " + method)); }, 10000);
});
const expression = process.argv[2] || `JSON.stringify({title:document.title,url:location.href,text:document.body?.innerText?.slice(0,12000),buttons:[...document.querySelectorAll('button,[role=button],a')].filter(x=>x.getClientRects().length).map(x=>({tag:x.tagName,text:x.innerText,aria:x.getAttribute('aria-label'),disabled:x.disabled})).slice(0,100),inputs:[...document.querySelectorAll('input')].map(x=>({name:x.name,type:x.type,placeholder:x.placeholder})),frames:[...document.querySelectorAll('iframe')].map(x=>x.src)})`;
const r = await call("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }).catch((e) => ({ error: e.message || e }));
console.log(JSON.stringify(r, null, 2));
ws.close();
