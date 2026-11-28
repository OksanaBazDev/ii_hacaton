// IQ-3 финал: поймать РЕАЛЬНЫЙ POST /api/authorize/session, который шлёт само приложение
// (метод/тело/ответ). Секреты МАСКИРУЮТСЯ (ключи + типы + длины, не значения).
// Триггерит повторную авторизацию через Page.reload. node tools/ktalk/cdp-authflow.mjs
const PORT = process.env.KTALK_CDP_PORT || 9222;
const WINDOW_MS = 12000;

function maskVal(v){ return typeof v==='string' ? ('string('+v.length+')') : Array.isArray(v) ? ('array('+v.length+')') : (v&&typeof v==='object') ? ('object{'+Object.keys(v).join(',')+'}') : typeof v; }
function maskBody(s){ if(s==null) return null; try{ const j=JSON.parse(s); return { kind:'json', shape:Object.fromEntries(Object.entries(j).map(([k,v])=>[k,maskVal(v)])) }; }catch{ return { kind:'raw', len:s.length, head: s.slice(0,24).replace(/[A-Za-z0-9._-]{8,}/g,'<redacted>') }; } }

const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
const page = targets.find(t => t.type === 'page' && t.url.includes('ktalk.ru') && !t.url.startsWith('about:'));
if (!page) { console.error('нет страницы Толка'); process.exit(2); }
const ws = new WebSocket(page.webSocketDebuggerUrl);
const pending = new Map(); let id = 1;
const rpc = (m,p={}) => new Promise((res,rej)=>{ const i=id++; pending.set(i,{res,rej}); ws.send(JSON.stringify({id:i,method:m,params:p})); });
const reqs = new Map(); const hits = [];
ws.addEventListener('message', async (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) { const x=pending.get(m.id); pending.delete(m.id); m.error?x.rej(new Error(JSON.stringify(m.error))):x.res(m.result); return; }
  if (m.method === 'Network.requestWillBeSent') {
    const r = m.params.request;
    if (r.url.includes('/authorize/session')) { reqs.set(m.params.requestId, true);
      hits.push({ phase:'request', method:r.method, url:r.url.split('?')[0], postData: maskBody(r.postData) }); }
  }
  if (m.method === 'Network.responseReceived' && reqs.has(m.params.requestId)) {
    const resp = m.params.response;
    const entry = { phase:'response', status:resp.status, mime:resp.mimeType };
    try { const b = await rpc('Network.getResponseBody', { requestId:m.params.requestId }); entry.body = maskBody(b.body); } catch(e){ entry.body='n/a'; }
    hits.push(entry);
  }
});
await new Promise(r => ws.addEventListener('open', r));
await rpc('Network.enable'); await rpc('Page.enable');
console.log('Network включён, перезагружаю вкладку для форса авторизации...');
await rpc('Page.reload', { ignoreCache:false });
await new Promise(r => setTimeout(r, WINDOW_MS));
console.log(JSON.stringify(hits.length ? hits : '(POST /authorize/session не наблюдался за окно — токен ещё валиден, приложение не перевыпускало)', null, 2));
ws.close(); process.exit(0);
