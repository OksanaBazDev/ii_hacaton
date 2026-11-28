// IQ-3 (дизайн): подтвердить, что sessionToken НАБЛЮДАЕМ в собственных /api-запросах приложения
// -> писателю не нужно минтить токен, достаточно снимать его из трафика. Токен МАСКИРУЕТСЯ (только длина).
const PORT = process.env.KTALK_CDP_PORT || 9222;
const WINDOW_MS = 12000;
const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
const page = targets.find(t => t.type === 'page' && t.url.includes('ktalk.ru') && !t.url.startsWith('about:'));
if (!page) { console.error('нет страницы Толка'); process.exit(2); }
const ws = new WebSocket(page.webSocketDebuggerUrl);
const pending = new Map(); let id = 1;
const rpc = (m,p={}) => new Promise((res,rej)=>{ const i=id++; pending.set(i,{res,rej}); ws.send(JSON.stringify({id:i,method:m,params:p})); });
const tokens = new Set(); const paths = new Set();
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) { const x=pending.get(m.id); pending.delete(m.id); m.error?x.rej(new Error(JSON.stringify(m.error))):x.res(m.result); return; }
  if (m.method === 'Network.requestWillBeSent') {
    const u = m.params.request.url;
    const mm = u.match(/[?&]sessionToken=([^&]+)/);
    if (mm) { tokens.add(mm[1].length); paths.add(u.split('?')[0].replace(/^https?:\/\/[^/]+/, '')); }
  }
});
await new Promise(r => ws.addEventListener('open', r));
await rpc('Network.enable'); await rpc('Page.enable');
const ls = await rpc('Runtime.evaluate', { expression: `(()=>{try{const s=JSON.parse(localStorage.getItem('session')||'{}'); return { session_data_type: typeof s.data, session_data_len: (typeof s.data==='string'?s.data.length:null), has_id_token: !!localStorage.getItem('id_token') };}catch(e){return 'err '+e.name;}})()`, returnByValue:true });
await rpc('Page.reload', { ignoreCache:false });
await new Promise(r => setTimeout(r, WINDOW_MS));
console.log(JSON.stringify({
  sessionToken_в_api_запросах: tokens.size ? { наблюдается:true, уникальных_длин:[...tokens], число_эндпоинтов:paths.size, примеры_путей:[...paths].slice(0,6) } : { наблюдается:false },
  localStorage_session: ls.result?.value
}, null, 2));
ws.close(); process.exit(0);
