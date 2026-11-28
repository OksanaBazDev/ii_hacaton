// PoC-подтверждение DN-3: ловит два стыка «дорожка -> имя» в живой встрече Толка.
//   (1) Jingle source-add с <ssrc-info owner="...endpointId"/> из XMPP-WebSocket (CDP Network).
//   (2) dominant-speaker из datachannel pc (внутристраничный хук — Network его НЕ видит).
// Плюс периодический снимок track<->ssrc<->mid из getStats/SDP.
//
// Node 21+, без зависимостей. Фоновый: node tools/ktalk/cdp-confirm.mjs > tools/ktalk/confirm.log 2>&1
// Пока крутится — зайди на встречу с 2+ людьми и ПОГОВОРИ ПО ОЧЕРЕДИ (чтобы активный спикер менялся).

const PORT = process.env.KTALK_CDP_PORT || 9222;
const POLL_MS = 1500;
const WS_NEEDLES = [/jingle/i, /source-add/i, /source-remove/i, /ssrc-info/i, /\bowner=/i];

// MAIN-world хук: копит datachannel-сообщения и pc. Ставится на каждый новый документ.
const HOOK = `(() => {
  if (window.__mrC) return;
  const C = window.__mrC = { dc: [], pcs: [] };
  const Orig = window.RTCPeerConnection; if (!Orig) return;
  const tap = (ch) => { try { ch.addEventListener('message', (e) => {
    if (typeof e.data === 'string') { C.dc.push({ t: Date.now(), label: ch.label || '', data: e.data.slice(0, 600) }); if (C.dc.length > 300) C.dc.shift(); }
  }); } catch {} };
  const W = function(...a) {
    const pc = new Orig(...a); C.pcs.push(pc);
    try { const oc = pc.createDataChannel.bind(pc); pc.createDataChannel = (...x) => { const ch = oc(...x); tap(ch); return ch; }; } catch {}
    try { pc.addEventListener('datachannel', (e) => tap(e.channel)); } catch {}
    return pc;
  };
  W.prototype = Orig.prototype; window.RTCPeerConnection = W; window.webkitRTCPeerConnection = W;
})()`;

const DRAIN = `(async () => {
  const C = window.__mrC || { dc: [], pcs: [] };
  const dc = C.dc.splice(0);                       // отдать и очистить
  const tracks = [];
  for (const pc of C.pcs) {
    const sdp = pc.remoteDescription?.sdp || '';
    const owners = [];
    let mid = null;
    for (const ln of sdp.split(/\\r?\\n/)) {
      if (ln.startsWith('a=mid:')) mid = ln.slice(6).trim();
      if (ln.includes('ssrc-info') || ln.includes(' owner')) owners.push({ mid, ln: ln.trim().slice(0, 200) });
    }
    let stats = [];
    try { const s = await pc.getStats(); s.forEach(v => { if (v.type === 'inbound-rtp' && v.kind === 'audio') stats.push({ ssrc: v.ssrc, track: v.trackIdentifier, mid: v.mid }); }); } catch {}
    if (stats.length || owners.length) tracks.push({ conn: pc.connectionState, stats, owners });
  }
  return { dc, tracks };
})()`;

const sessions = new Map();
const seenDC = new Set();
let nextIdBase = 1;

function mkRpc(sess) {
  return (method, params = {}) => new Promise((resolve, reject) => {
    const id = sess.nextId++; sess.pending.set(id, { resolve, reject });
    sess.ws.send(JSON.stringify({ id, method, params }));
    setTimeout(() => { if (sess.pending.delete(id)) reject(new Error('timeout ' + method)); }, 8000);
  });
}

async function attach(t) {
  if (sessions.has(t.id)) return;
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  const sess = { ws, nextId: nextIdBase += 1000, pending: new Map() };
  sessions.set(t.id, sess);
  ws.addEventListener('message', (ev) => {
    let m; try { m = JSON.parse(ev.data); } catch { return; }
    if (m.id && sess.pending.has(m.id)) { const p = sess.pending.get(m.id); sess.pending.delete(m.id); m.error ? p.reject(new Error(JSON.stringify(m.error))) : p.resolve(m.result); return; }
    if (m.method === 'Network.webSocketFrameReceived' || m.method === 'Network.webSocketFrameSent') {
      const data = m.params.response?.payloadData ?? '';
      if (typeof data === 'string' && WS_NEEDLES.some(re => re.test(data))) {
        const dir = m.method.endsWith('Sent') ? '->' : '<-';
        console.log(`\n[${new Date().toISOString()}] WS ${dir} (Jingle/source):`);
        console.log('   ' + data.slice(0, 700));
      }
    }
  });
  ws.addEventListener('close', () => sessions.delete(t.id));
  ws.addEventListener('error', () => { try { ws.close(); } catch {} sessions.delete(t.id); });
  const rpc = mkRpc(sess); sess.rpc = rpc;
  await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });
  await rpc('Page.enable'); await rpc('Runtime.enable'); await rpc('Network.enable');
  await rpc('Page.addScriptToEvaluateOnNewDocument', { source: HOOK });
  await rpc('Runtime.evaluate', { expression: HOOK });
  console.log(`[${new Date().toISOString()}] attached: ${t.title} | ${t.url.slice(0, 70)}`);
}

async function tick() {
  let targets = [];
  try { targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json(); }
  catch { return; }
  for (const t of targets.filter(x => x.type === 'page' && x.webSocketDebuggerUrl && !x.url.startsWith('about:'))) {
    try { await attach(t); } catch {}
  }
  for (const [, sess] of sessions) {
    try {
      const r = await sess.rpc('Runtime.evaluate', { expression: DRAIN, returnByValue: true, awaitPromise: true });
      const v = r.result?.value; if (!v) continue;
      for (const msg of v.dc) {
        const key = msg.t + msg.data.slice(0, 80);
        if (seenDC.has(key)) continue; seenDC.add(key);
        const cls = (msg.data.match(/"colibriClass"\s*:\s*"([^"]+)"/) || [])[1] || '';
        const hot = /DominantSpeaker|dominant/i.test(msg.data);
        console.log(`\n[${new Date().toISOString()}] DC${msg.label ? '(' + msg.label + ')' : ''} ${hot ? '*** DOMINANT ***' : cls}`);
        console.log('   ' + msg.data);
      }
      for (const tr of v.tracks) {
        if (tr.owners.length) { console.log(`\n[${new Date().toISOString()}] SDP ssrc-info/owner:`); tr.owners.forEach(o => console.log(`   mid ${o.mid}: ${o.ln}`)); }
      }
    } catch {}
  }
}

console.log(`confirm стартовал (порт ${PORT}). Зайди на встречу с 2+ людьми и говори по очереди. Ctrl+C для стопа.`);
setInterval(tick, POLL_MS);
tick();
