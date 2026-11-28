// IQ-3 добивка: какой МЕТОД у /api/authorize/session (Allow на 405 + OPTIONS). Без side-effects:
// только GET (уже 405) и OPTIONS (preflight). POST вслепую НЕ шлём (может ротировать токен).
const PORT = process.env.KTALK_CDP_PORT || 9222;
const EXPR = `(async () => {
  const out = {};
  try { const r = await fetch('/api/authorize/session', { credentials:'include' });
    out.get = { status:r.status, allow:r.headers.get('allow') }; } catch(e){ out.get = 'err '+e.name; }
  try { const o = await fetch('/api/authorize/session', { method:'OPTIONS', credentials:'include' });
    out.options = { status:o.status, allow:o.headers.get('allow'), acam:o.headers.get('access-control-allow-methods') }; } catch(e){ out.options = 'err '+e.name; }
  return out;
})()`;
const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
const page = targets.find(t => t.type === 'page' && t.url.includes('ktalk.ru') && !t.url.startsWith('about:'));
if (!page) { console.error('нет страницы Толка'); process.exit(2); }
const ws = new WebSocket(page.webSocketDebuggerUrl);
const pending = new Map(); let id = 1;
const rpc = (m, p = {}) => new Promise((res, rej) => { const i = id++; pending.set(i, { res, rej }); ws.send(JSON.stringify({ id:i, method:m, params:p })); });
ws.addEventListener('message', (ev) => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { const x = pending.get(m.id); pending.delete(m.id); m.error ? x.rej(new Error(JSON.stringify(m.error))) : x.res(m.result); } });
await new Promise(r => ws.addEventListener('open', r));
await rpc('Runtime.enable');
const r = await rpc('Runtime.evaluate', { expression: EXPR, returnByValue: true, awaitPromise: true });
console.log(JSON.stringify(r.result?.value, null, 2));
ws.close(); process.exit(0);
