// IQ-3 (дизайн, финал): где в storage лежит строковый sessionToken (~20 символов).
// Рекурсивно обходит localStorage.session + соседние ключи, печатает ПУТИ и ДЛИНЫ строк (значения НЕ печатает).
// Кандидат на токен помечается, если длина совпадает с эталоном (REF_LEN).
const PORT = process.env.KTALK_CDP_PORT || 9222;
const REF_LEN = 20; // длина известного sessionToken-формата
const EXPR = `(() => {
  const ref = ${REF_LEN};
  const hits = [];
  const walk = (v, path, depth) => {
    if (depth > 4 || v == null) return;
    if (typeof v === 'string') { hits.push({ path, len: v.length, token_candidate: v.length === ref && /^[A-Za-z0-9]+$/.test(v) }); return; }
    if (typeof v === 'object') for (const k of Object.keys(v)) walk(v[k], path + '.' + k, depth + 1);
  };
  for (const key of ['session','settings_v2','pip.params_v2']) {
    const raw = localStorage.getItem(key); if (raw == null) continue;
    let v; try { v = JSON.parse(raw); } catch { v = raw; }
    walk(v, key, 0);
  }
  // только строки длиной 12..64 (чтобы не шуметь), и все токен-кандидаты
  return hits.filter(h => h.token_candidate || (h.len >= 12 && h.len <= 64));
})()`;
const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
const page = targets.find(t => t.type === 'page' && t.url.includes('ktalk.ru') && !t.url.startsWith('about:'));
if (!page) { console.error('нет страницы Толка'); process.exit(2); }
const ws = new WebSocket(page.webSocketDebuggerUrl);
const pending = new Map(); let id = 1;
const rpc = (m,p={}) => new Promise((res,rej)=>{ const i=id++; pending.set(i,{res,rej}); ws.send(JSON.stringify({id:i,method:m,params:p})); });
ws.addEventListener('message', (ev) => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { const x=pending.get(m.id); pending.delete(m.id); m.error?x.rej(new Error(JSON.stringify(m.error))):x.res(m.result); } });
await new Promise(r => ws.addEventListener('open', r));
await rpc('Runtime.enable');
const r = await rpc('Runtime.evaluate', { expression: EXPR, returnByValue: true });
console.log(JSON.stringify(r.result?.value, null, 2));
ws.close(); process.exit(0);
