// PoC вариант A2 (устойчивый): фоновый наблюдатель WebRTC-дорожек Контур.Толк через CDP.
//
// Отличие от cdp-inspect.mjs: держит сессию открытой и ставит хук на RTCPeerConnection
// в КАЖДЫЙ новый документ через Page.addScriptToEvaluateOnNewDocument — поэтому переживает
// редиректы логина и загрузку комнаты как отдельной страницы (там одноразовый evaluate-хук
// терялся бы). Раз в POLL_MS снимает дамп и печатает строку при изменении числа аудиодорожек.
//
// Node 21+ (встроенные fetch/WebSocket), без зависимостей.
//   node tools/ktalk/cdp-watch.mjs
// Остановить: Ctrl+C (или kill фонового процесса).

const PORT = process.env.KTALK_CDP_PORT || 9222;
const POLL_MS = 2000;

const HOOK = `(() => {
  if (window.__mrPcHooked) return;
  const Orig = window.RTCPeerConnection;
  if (!Orig) return;
  window.__mrPcs = window.__mrPcs || [];
  const Wrapped = function(...a){ const pc = new Orig(...a); window.__mrPcs.push(pc); return pc; };
  Wrapped.prototype = Orig.prototype;
  window.RTCPeerConnection = Wrapped;
  window.webkitRTCPeerConnection = Wrapped;
  window.__mrPcHooked = true;
})()`;

const DUMP = `(() => {
  const pcs = window.__mrPcs || [];
  const pcsOut = pcs.map(pc => {
    const recvs = (pc.getReceivers ? pc.getReceivers() : [])
      .filter(r => r.track && r.track.kind === 'audio')
      .map(r => ({ id: r.track.id, label: r.track.label, state: r.track.readyState }));
    const mids = (pc.getTransceivers ? pc.getTransceivers() : [])
      .filter(t => t.receiver && t.receiver.track && t.receiver.track.kind === 'audio')
      .map(t => t.mid);
    return { conn: pc.connectionState, audio: recvs.length, mids, recvs };
  });
  return { hooked: !!window.__mrPcHooked, url: location.href, pcCount: pcs.length, pcs: pcsOut };
})()`;

const sessions = new Map(); // targetId -> {ws, nextId, pending}
let lastSig = '';

function rpc(sess, method, params = {}) {
  const id = sess.nextId++;
  return new Promise((resolve, reject) => {
    sess.pending.set(id, { resolve, reject });
    sess.ws.send(JSON.stringify({ id, method, params }));
    setTimeout(() => { if (sess.pending.delete(id)) reject(new Error('rpc timeout ' + method)); }, 8000);
  });
}

async function attach(t) {
  if (sessions.has(t.id)) return;
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  const sess = { ws, nextId: 1, pending: new Map() };
  sessions.set(t.id, sess);
  ws.addEventListener('message', (ev) => {
    let m; try { m = JSON.parse(ev.data); } catch { return; }
    if (m.id && sess.pending.has(m.id)) {
      const { resolve, reject } = sess.pending.get(m.id); sess.pending.delete(m.id);
      m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result);
    }
  });
  ws.addEventListener('close', () => sessions.delete(t.id));
  ws.addEventListener('error', () => { try { ws.close(); } catch {} sessions.delete(t.id); });
  await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });
  await rpc(sess, 'Page.enable');
  await rpc(sess, 'Runtime.enable');
  // хук на каждый будущий документ (переживает редиректы/перезагрузку комнаты)
  await rpc(sess, 'Page.addScriptToEvaluateOnNewDocument', { source: HOOK });
  // и в текущий документ сразу
  await rpc(sess, 'Runtime.evaluate', { expression: HOOK });
  console.log(`[${new Date().toISOString()}] attached: ${t.title} | ${t.url.slice(0, 80)}`);
}

async function tick() {
  let targets = [];
  try { targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json(); }
  catch { console.log(`[${new Date().toISOString()}] CDP недоступен на :${PORT} (браузер закрыт?)`); return; }
  for (const t of targets.filter(x => x.type === 'page' && x.webSocketDebuggerUrl)) {
    try { await attach(t); } catch {}
  }
  for (const [id, sess] of sessions) {
    try {
      const r = await rpc(sess, 'Runtime.evaluate', { expression: DUMP, returnByValue: true, awaitPromise: true });
      const v = r.result && r.result.value;
      if (!v) continue;
      const maxAudio = v.pcCount ? Math.max(0, ...v.pcs.map(p => p.audio)) : 0;
      const sig = `${id}|${v.pcCount}|${maxAudio}`;
      if (sig !== lastSig && v.pcCount > 0) {
        lastSig = sig;
        console.log(`\n[${new Date().toISOString()}] pc=${v.pcCount} maxAudioReceivers=${maxAudio}`);
        console.log('  url:', v.url);
        for (const p of v.pcs) console.log(`  pc conn=${p.conn} audio=${p.audio} mids=[${p.mids}]`);
        console.log(maxAudio >= 2
          ? '  >>> ВЕРДИКТ: РАЗДЕЛЬНЫЕ дорожки на участника -> вариант A работает, диаризация не нужна.'
          : maxAudio === 1
            ? '  >>> пока 1 аудиодорожка. Если говорящих 2+, а дорожка одна -> это МИКС (нужен вариант B).'
            : '  >>> аудиодорожек у pc нет (микрофоны выключены или ещё не подключились).');
      }
    } catch {}
  }
}

console.log(`watch стартовал, порт ${PORT}, опрос каждые ${POLL_MS} мс. Логинься в Толк и заходи на встречу.`);
setInterval(tick, POLL_MS);
tick();
