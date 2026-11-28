// PoC-шаг 2: доказать, что входящую аудиодорожку можно привязать к участнику.
// Снимает по живому pc: track.id каждого аудио-ресивера, mid, msid/stream из SDP
// (remoteDescription), и trackIdentifier из getStats(inbound-rtp). Плюс пытается
// вытащить участников из состояния приложения (эвристики по window).
//
// node tools/ktalk/cdp-identity.mjs

const PORT = process.env.KTALK_CDP_PORT || 9222;

const EXPR = `(async () => {
  const pcs = window.__mrPcs || [];
  const res = [];
  for (const pc of pcs) {
    const audio = (pc.getReceivers?.() || []).filter(r => r.track && r.track.kind === 'audio');
    if (!audio.length) continue;
    const trans = (pc.getTransceivers?.() || []).filter(t => t.receiver?.track?.kind === 'audio')
      .map(t => ({ mid: t.mid, trackId: t.receiver.track.id, label: t.receiver.track.label }));
    // getStats -> inbound-rtp audio: trackIdentifier, ssrc
    const stats = [];
    try {
      const s = await pc.getStats();
      s.forEach(v => { if (v.type === 'inbound-rtp' && v.kind === 'audio')
        stats.push({ ssrc: v.ssrc, trackIdentifier: v.trackIdentifier, mid: v.mid }); });
    } catch {}
    // SDP: a=mid / a=msid строки
    const sdp = pc.remoteDescription?.sdp || '';
    const msid = [];
    let curMid = null;
    for (const line of sdp.split(/\\r?\\n/)) {
      if (line.startsWith('a=mid:')) curMid = line.slice(6).trim();
      if (line.startsWith('a=msid:')) msid.push({ mid: curMid, msid: line.slice(7).trim() });
      if (line.startsWith('a=ssrc:') && /cname|label|mslabel/.test(line)) msid.push({ mid: curMid, ssrc: line.slice(7).trim() });
    }
    res.push({ conn: pc.connectionState, transceivers: trans, stats, msid });
  }
  // эвристика: поискать в window что-то похожее на список участников
  const hints = [];
  try {
    for (const k of Object.keys(window)) {
      if (/participant|member|roster|store|redux/i.test(k)) hints.push(k);
    }
  } catch {}
  return { pcCount: pcs.length, audioPcs: res, windowHints: hints.slice(0, 30) };
})()`;

const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
const pages = targets.filter(t => t.type === 'page' && t.webSocketDebuggerUrl && !t.url.startsWith('about:'));
for (const t of pages) {
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  const pending = new Map(); let nextId = 1;
  const rpc = (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++; pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.reject(new Error(JSON.stringify(m.error))) : p.resolve(m.result); }
  });
  await new Promise(r => ws.addEventListener('open', r));
  await rpc('Runtime.enable');
  const r = await rpc('Runtime.evaluate', { expression: EXPR, returnByValue: true, awaitPromise: true });
  console.log(`\n=== ${t.title} | ${t.url} ===`);
  console.log(JSON.stringify(r.result?.value, null, 2));
  ws.close();
}
process.exit(0);
