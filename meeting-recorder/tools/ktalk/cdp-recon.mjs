// Разведка открытых вопросов реализации (IQ-1, IQ-3) в контексте живой страницы Толка.
// Выполняется через CDP в MAIN-world. СЕКРЕТЫ МАСКИРУЮТСЯ: печатаются только форма/ключи/длины/статус.
//
// node tools/ktalk/cdp-recon.mjs

const PORT = process.env.KTALK_CDP_PORT || 9222;

const EXPR = `(async () => {
  const out = {};

  // IQ-1: mixed-content для ws:// на loopback против удалённого хоста (конструктор бросает синхронно, если заблокировано)
  try { const w = new WebSocket('ws://127.0.0.1:1'); out.ws_loopback = 'constructed (loopback НЕ заблокирован)'; try{w.close()}catch{} }
  catch (e) { out.ws_loopback = 'threw ' + e.name + ': ' + (e.message||'').slice(0,100); }
  try { const w = new WebSocket('ws://example.com:81'); out.ws_remote = 'constructed'; try{w.close()}catch{} }
  catch (e) { out.ws_remote = 'threw ' + e.name; }

  // IQ-3a: форма localStorage (маскируем значения)
  try {
    out.ls_keys = Object.keys(localStorage);
    const raw = localStorage.getItem('session');
    if (raw == null) out.ls_session = 'absent';
    else { let v; try { v = JSON.parse(raw); } catch { v = null; }
      out.ls_session = (v && typeof v === 'object') ? { kind:'json', keys:Object.keys(v) } : { kind:'string', len: raw.length }; }
  } catch (e) { out.ls_session = 'err ' + e.name; }

  // IQ-3b: /api/authorize/session с cookie страницы (как будет делать расширение)
  try {
    const r = await fetch('/api/authorize/session', { credentials:'include' });
    const ct = r.headers.get('content-type') || '';
    const body = await r.text();
    const info = { status: r.status, content_type: ct, body_len: body.length };
    try { const j = JSON.parse(body);
      info.json_keys = Object.keys(j);
      // маскируем значения: показываем тип и длину строк
      info.shape = Object.fromEntries(Object.entries(j).map(([k,val]) =>
        [k, typeof val === 'string' ? ('string(' + val.length + ')') : (Array.isArray(val) ? 'array' : typeof val)]));
    } catch { info.sample_masked = body.slice(0,40).replace(/[A-Za-z0-9_-]{8,}/g,'<redacted>'); }
    out.authorize_session = info;
  } catch (e) { out.authorize_session = 'err ' + e.name + ': ' + (e.message||'').slice(0,100); }

  out.page_url = location.href;
  return out;
})()`;

const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
const page = targets.find(t => t.type === 'page' && t.url.includes('ktalk.ru') && !t.url.startsWith('about:'))
          || targets.find(t => t.type === 'page' && !t.url.startsWith('about:'));
if (!page) { console.error('Нет страницы в отладочном Chrome. Открой вкладку с Толком.'); process.exit(2); }

const ws = new WebSocket(page.webSocketDebuggerUrl);
const pending = new Map(); let id = 1;
const rpc = (m, p = {}) => new Promise((res, rej) => { const i = id++; pending.set(i, { res, rej }); ws.send(JSON.stringify({ id: i, method: m, params: p })); });
ws.addEventListener('message', (ev) => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { const x = pending.get(m.id); pending.delete(m.id); m.error ? x.rej(new Error(JSON.stringify(m.error))) : x.res(m.result); } });
await new Promise(r => ws.addEventListener('open', r));
await rpc('Runtime.enable');
const r = await rpc('Runtime.evaluate', { expression: EXPR, returnByValue: true, awaitPromise: true });
console.log(JSON.stringify(r.result?.value, null, 2));
ws.close();
process.exit(0);
