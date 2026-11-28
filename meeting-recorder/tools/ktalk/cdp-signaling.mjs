// PoC-шаг 3: поймать мэппинг «персональная дорожка remote-audio-N <-> участник».
// Слушает кадры сигналинг-WebSocket приложения Толк через CDP Network-домен и
// печатает те, что похожи на раскладку дорожек/участников.
//
// Пока крутится (DURATION_MS) — говори по очереди с разных аккаунтов, чтобы Толк
// переназначал слоты и слал соответствующие сообщения.
//
// node tools/ktalk/cdp-signaling.mjs

const PORT = process.env.KTALK_CDP_PORT || 9222;
const DURATION_MS = 30000;
const NEEDLES = [/remote-audio/i, /mixedlabel/i, /ssrc/i, /\baudio\b/i, /track/i,
                 /participant/i, /\buser/i, /login/i, /speak/i, /endpoint/i, /slot/i];

const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
const page = targets.find(t => t.type === 'page' && t.url.includes('ktalk.ru') && !t.url.startsWith('about:'));
if (!page) { console.error('Нет страницы Толка — ты точно в встрече в отладочном Chrome?'); process.exit(2); }

const ws = new WebSocket(page.webSocketDebuggerUrl);
const pending = new Map(); let nextId = 1;
const rpc = (method, params = {}) => new Promise((res, rej) => { const id = nextId++; pending.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })); });

const wsUrls = new Map();     // requestId -> url
const seen = new Set();
let frameCount = 0, hitCount = 0;

ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.rej(new Error(JSON.stringify(m.error))) : p.res(m.result); return; }
  if (m.method === 'Network.webSocketCreated') {
    wsUrls.set(m.params.requestId, m.params.url);
    console.log('WS создан:', m.params.url);
  }
  if (m.method === 'Network.webSocketFrameReceived' || m.method === 'Network.webSocketFrameSent') {
    const dir = m.method.endsWith('Sent') ? '->' : '<-';
    const data = m.params.response?.payloadData ?? '';
    frameCount++;
    if (typeof data === 'string' && NEEDLES.some(re => re.test(data))) {
      const key = dir + data.slice(0, 120);
      if (!seen.has(key)) {
        seen.add(key); hitCount++;
        console.log(`\n${dir} [${(wsUrls.get(m.params.requestId) || '').slice(0, 50)}]`);
        console.log('   ' + data.slice(0, 600));
      }
    }
  }
});

await new Promise(r => ws.addEventListener('open', r));
await rpc('Network.enable');
console.log(`Слушаю сигналинг ${DURATION_MS / 1000}s. ГОВОРИ по очереди с разных аккаунтов...\n`);
setTimeout(() => {
  console.log(`\n--- итог: кадров всего ${frameCount}, совпавших уникальных ${hitCount} ---`);
  ws.close(); process.exit(0);
}, DURATION_MS);
