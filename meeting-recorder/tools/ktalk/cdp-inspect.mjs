// PoC: инспектор WebRTC-дорожек Контур.Толк через Chrome DevTools Protocol.
//
// Отвечает на ключевой вопрос варианта A: шлёт ли SFU Толка ОТДЕЛЬНУЮ аудиодорожку
// на каждого участника (тогда спикеры размечаются «из коробки», без диаризации),
// или один серверный микс (тогда падаем на вариант B — active-speaker события).
//
// Требует Node 21+ (встроенные fetch и WebSocket). Зависимостей нет.
//
// Как пользоваться:
//   1) tools\ktalk\relaunch-debug.ps1   — поднять клиент с CDP
//   2) node tools\ktalk\cdp-inspect.mjs hook   — установить перехватчик RTCPeerConnection
//   3) зайти/перезайти в тестовую встречу (2-3 человека)
//   4) node tools\ktalk\cdp-inspect.mjs dump   — снять живые дорожки
//
// Режимы:
//   hook  — врезать обёртку в window.RTCPeerConnection (копит инстансы в window.__mrPcs)
//   dump  — перечислить аудиодорожки по всем перехваченным pc (по умолчанию делает и hook, и dump)

const PORT = process.env.KTALK_CDP_PORT || 9222;
const MODE = process.argv[2] || 'both';

// Выражение-перехватчик. Идемпотентно: вешается один раз, копит все созданные
// RTCPeerConnection в window.__mrPcs. new RTCPeerConnection() резолвит глобал в момент
// вызова, поэтому обёртка ловит все pc, созданные ПОСЛЕ установки хука — отсюда шаг
// «перезайти во встречу».
const HOOK = `(() => {
  if (window.__mrPcHooked) return 'already-hooked';
  const Orig = window.RTCPeerConnection;
  if (!Orig) return 'no-RTCPeerConnection';
  window.__mrPcs = window.__mrPcs || [];
  const Wrapped = function(...args) {
    const pc = new Orig(...args);
    window.__mrPcs.push(pc);
    return pc;
  };
  Wrapped.prototype = Orig.prototype;
  window.RTCPeerConnection = Wrapped;
  window.webkitRTCPeerConnection = Wrapped;
  window.__mrPcHooked = true;
  return 'hook-installed';
})()`;

// Выражение-дамп. Для каждого перехваченного pc собирает входящие аудио-ресиверы.
// Отдельная аудиодорожка на участника => getReceivers() с kind==='audio' будет
// несколько; один микс => ровно одна.
const DUMP = `(() => {
  const pcs = window.__mrPcs || [];
  const out = { hooked: !!window.__mrPcHooked, pcCount: pcs.length, pcs: [] };
  for (const pc of pcs) {
    const recvs = (pc.getReceivers ? pc.getReceivers() : [])
      .filter(r => r.track && r.track.kind === 'audio')
      .map(r => ({
        trackId: r.track.id,
        label: r.track.label,
        enabled: r.track.enabled,
        muted: r.track.muted,
        readyState: r.track.readyState,
      }));
    const trans = (pc.getTransceivers ? pc.getTransceivers() : [])
      .filter(t => t.receiver && t.receiver.track && t.receiver.track.kind === 'audio')
      .map(t => ({ mid: t.mid, direction: t.direction, currentDirection: t.currentDirection }));
    out.pcs.push({
      connectionState: pc.connectionState,
      iceConnectionState: pc.iceConnectionState,
      audioReceivers: recvs.length,
      receivers: recvs,
      transceivers: trans,
    });
  }
  return out;
})()`;

function wsSend(ws, pending, method, params = {}) {
  const id = pending.nextId++;
  return new Promise((resolve, reject) => {
    pending.map.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}

async function runOnTarget(target, expression) {
  return await new Promise((resolve, reject) => {
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    const pending = { nextId: 1, map: new Map() };
    const timer = setTimeout(() => { try { ws.close(); } catch {} reject(new Error('timeout')); }, 15000);
    ws.addEventListener('message', (ev) => {
      let msg; try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.id && pending.map.has(msg.id)) {
        const { resolve: res, reject: rej } = pending.map.get(msg.id);
        pending.map.delete(msg.id);
        if (msg.error) rej(new Error(JSON.stringify(msg.error))); else res(msg.result);
      }
    });
    ws.addEventListener('error', (e) => { clearTimeout(timer); reject(new Error('ws error: ' + (e.message || e.type))); });
    ws.addEventListener('open', async () => {
      try {
        await wsSend(ws, pending, 'Runtime.enable');
        const r = await wsSend(ws, pending, 'Runtime.evaluate', {
          expression, returnByValue: true, awaitPromise: true,
        });
        clearTimeout(timer);
        ws.close();
        resolve(r.result && r.result.value);
      } catch (e) { clearTimeout(timer); try { ws.close(); } catch {} reject(e); }
    });
  });
}

async function main() {
  let targets;
  try {
    targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
  } catch (e) {
    console.error(`Не могу достучаться до CDP на :${PORT}. Запущен ли клиент через relaunch-debug.ps1?`);
    console.error(e.message);
    process.exit(2);
  }
  const pages = targets.filter(t => t.type === 'page');
  console.log(`CDP targets: ${targets.length} всего, ${pages.length} page(s)`);
  for (const t of pages) {
    console.log(`\n=== target: ${t.title} ===`);
    console.log(`    url: ${t.url}`);
    const doHook = MODE === 'hook' || MODE === 'both';
    const doDump = MODE === 'dump' || MODE === 'both';
    try {
      if (doHook) console.log(`    hook: ${await runOnTarget(t, HOOK)}`);
      if (doDump) {
        const res = await runOnTarget(t, DUMP);
        console.log('    dump:', JSON.stringify(res, null, 2).split('\n').map(l => '    ' + l).join('\n').trim());
        if (res && res.pcCount > 0) {
          const maxAudio = Math.max(0, ...res.pcs.map(p => p.audioReceivers));
          console.log(`    >>> ВЕРДИКТ: макс. аудио-ресиверов на одном pc = ${maxAudio}`);
          console.log(`        ${maxAudio >= 2 ? 'РАЗДЕЛЬНЫЕ дорожки на участника -> вариант A работает, диаризация не нужна.'
            : maxAudio === 1 ? 'похоже на ОДИН МИКС -> нужен вариант B (active-speaker). Проверь при 2+ говорящих.'
            : 'аудио-ресиверов нет -> ты точно во встрече со звуком?'}`);
        } else {
          console.log('    >>> pc не перехвачено. Поставь hook, затем ПЕРЕЗАЙДИ во встречу, потом dump.');
        }
      }
    } catch (e) {
      console.log(`    (пропуск: ${e.message})`);
    }
  }
}

main();
