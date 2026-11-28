// Разведочный хук ВКС (MAIN-world; Dion, Телемост): логирует сигналинг (WebSocket), DataChannel'ы,
// треки RTCPeerConnection и запросы к api-video. Только для исследования протокола.
(() => {
  if (window.__dionRecon) return; window.__dionRecon = true;
  const L = (...a) => { try { console.debug("[dion-recon]", ...a.map(x => typeof x === "string" ? x : JSON.stringify(x))); } catch (_) {} };
  const cut = (s, n = 1500) => (typeof s === "string" ? s : String(s)).slice(0, n);
  // --- WebSocket
  const WS = window.WebSocket;
  window.WebSocket = new Proxy(WS, { construct(T, args) {
    const ws = new T(...args); const url = String(args[0]).replace(/token=[^&]+/i, "token=***");
    L("WS open", url);
    ws.addEventListener("message", e => { if (typeof e.data === "string") L("WS <", url.slice(0, 60), cut(e.data, /message\.add|presentation\.update|questions?\.|reaction\.update/.test(e.data) ? 100 : 15000)); else L("WS < binary", e.data && (e.data.byteLength || e.data.size)); });
    const s = ws.send.bind(ws); ws.send = d => { L("WS >", url.slice(0, 60), cut(typeof d === "string" ? d : "[bin]")); return s(d); };
    ws.addEventListener("close", e => L("WS close", url.slice(0, 60), e.code));
    return ws; } });
  // --- RTCPeerConnection
  const PC = window.RTCPeerConnection;
  window.RTCPeerConnection = new Proxy(PC, { construct(T, args) {
    const pc = new T(...args); const n = (window.__dionPCs = window.__dionPCs || []).push(pc);
    L("PC new #" + n);
    pc.addEventListener("track", e => L("PC#" + n + " track", { kind: e.track.kind, id: e.track.id, label: e.track.label, mid: e.transceiver && e.transceiver.mid, streams: e.streams.map(s => s.id) }));
    pc.addEventListener("datachannel", e => L("PC#" + n + " remote DC", e.channel.label));
    pc.addEventListener("connectionstatechange", () => L("PC#" + n + " state", pc.connectionState));
    const cdc = pc.createDataChannel.bind(pc);
    pc.createDataChannel = (label, opts) => { const dc = cdc(label, opts);
      let cnt = 0; dc.addEventListener("message", e => { if ((label === "stats" || label === "test") && cnt++ % 20) return; L("DC<" + label, cut(typeof e.data === "string" ? e.data : "[bin]", 1200)); });
      return dc; };
    const srd = pc.setRemoteDescription.bind(pc);
    pc.setRemoteDescription = d => { try { L("PC#" + n + " remoteSDP", (d.sdp || "").split(/\r?\n/).filter(l => /^(m=|a=mid|a=msid|a=ssrc:\d+ (msid|cname)|a=(send|recv)only|a=sendrecv|a=inactive)/.test(l)).join(" | ").slice(0, 3000)); } catch (_) {} return srd(d); };
    return pc; } });
  window.RTCPeerConnection.prototype = PC.prototype;
  // --- Worker / MediaSource: часть ВКС держит медиа в отдельном потоке, PC на странице не виден.
  const W = window.Worker;
  if (W) window.Worker = new Proxy(W, { construct(T, args) {
    const w = new T(...args); L("WORKER new", String(args[0]).slice(0, 200)); return w;
  } });
  const MSC = window.MediaSource;
  if (MSC) {
    window.MediaSource = new Proxy(MSC, { construct(T, args) {
      const ms = new T(...args); L("MEDIA SOURCE new");
      const asb = ms.addSourceBuffer.bind(ms); ms.addSourceBuffer = (mime) => { L("MEDIA buffer", mime); return asb(mime); };
      return ms;
    } });
    window.MediaSource.prototype = MSC.prototype;
  }
  // --- fetch к api-video
  const F = window.fetch;
  window.fetch = async function (input, init) {
    const url = String(input && input.url || input);
    const r = await F.apply(this, arguments);
    // всё, кроме статики/телеметрии (общая разведка ВКС: Dion, Телемост, …)
    if (!/\.(js|css|png|jpe?g|svg|woff2?|ico|webp|mp3|wasm)(\?|$)|metrika|mc\.yandex|event-tracker|sentry/.test(url)) { try { if (!/json/i.test(r.headers.get("content-type") || "")) return r; const t = await r.clone().text(); L("FETCH", (init && init.method) || "GET", url.replace(/token=[^&]+/i, "token=***"), r.status, cut(t, 1200)); } catch (_) {} }
    return r;
  };
  L("hook ok", location.href);
})();
