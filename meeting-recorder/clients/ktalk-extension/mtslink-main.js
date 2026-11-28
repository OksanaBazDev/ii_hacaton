// START_MODULE_CONTRACT
//   PURPOSE: Захват MTS Link (Webinar/Mediasoup): общий звук эфира → ingest; ведущие и «кто говорит»
//            из WebRTC DataChannel + плиток DOM; тихий гость без микрофона и камеры.
//   SCOPE: хуки RTCPeerConnection / RTCDataChannel / WebSocket; AudioWorklet PCM16; ingest через
//          CDP-binding бота или мост расширения; смена sessionId → новая встреча, уход → bye.
//   DEPENDS: /ktalk/ingest/ws, bridge-isolated.js + sw.js, tools/ktalk/cdp-core.mjs.
//   LINKS: M-KT-EXT, V-M-KT-EXT. Разведка tools/mtslink/ (2026-11-26).
//   ПРОТОКОЛ: audio track stream asv2_<mixer>_0 = общий микс; DC "test" {switchers, mixed[]}
//     содержит идентификаторы микшера (не участников), поэтому имя берём из активной DOM-плитки
//     [data-testid=vcsItem] [data-testid=VcsItemSoundBorder.Active] span[title]. DOM даёт только
//     ведущих эфира, не всех слушателей. Собственный userId приходит из GET /api/login.
// END_MODULE_CONTRACT
(() => {
  "use strict";
  if (!/(^|\.)mts-link\.ru$/.test(location.hostname)) return;
  if (window.__mrMtslinkInjected) return;
  window.__mrMtslinkInjected = true;

  const INGEST_URL = (typeof window.__MR_INGEST_URL === "string" && window.__MR_INGEST_URL) || "ws://127.0.0.1:17340/ktalk/ingest/ws";
  const SCHEMA_VERSION = "1.0";
  const SAMPLE_RATE = 48000;
  const BATCH_SAMPLES = 2048;
  const RELEASE_MS = 1400; // серверный mixed мерцает между фразами — не размечаем её как паузу
  const DIAG = (window.__mrKtalkDiag = window.__mrKtalkDiag || []);
  const log = (...a) => {
    try {
      DIAG.push(new Date().toISOString().slice(11, 23) + " " + a.map(String).join(" "));
      if (DIAG.length > 1000) DIAG.shift();
    } catch (_) {}
    console.debug("[mr-ktalk]", ...a);
  };
  const publish = (name, value) => {
    try { window[name] = value; } catch (_) {}
    try { if (window.top !== window) window.top[name] = value; } catch (_) {}
  };

  // START_BLOCK_TRANSPORT
  let mode = null; // cdp | relay | direct
  let ws = null;
  let linkOpen = false;
  let bridgeReady = false;
  const outbox = [];
  window.addEventListener("message", (ev) => {
    if (ev.source !== window || !ev.data || ev.data.__mrRelayReady !== true) return;
    if (bridgeReady && started && mode === "relay") reconnect();
    bridgeReady = true;
  });
  window.postMessage({ __mrRelay: true, op: "ping" }, location.origin);
  const b64 = (buf) => {
    const u8 = new Uint8Array(buf);
    let s = "";
    for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
    return btoa(s);
  };
  function relayPost(op, data) {
    if (mode === "cdp") window.__mrIngestRelay(JSON.stringify({ op, data: data instanceof ArrayBuffer ? b64(data) : data }));
    else window.postMessage({ __mrRelay: true, op, data }, location.origin);
  }
  function openLink() {
    if (linkOpen || ws) return;
    if (!mode && typeof window.__mrIngestRelay === "function") mode = "cdp";
    if (!mode && bridgeReady) mode = "relay";
    if (mode === "cdp" || mode === "relay") {
      relayPost("open"); linkOpen = true; log("ingest через " + (mode === "cdp" ? "CDP-binding" : "расширение")); flush();
      return;
    }
    try {
      ws = new OrigWS(INGEST_URL);
      ws.binaryType = "arraybuffer";
      ws.onopen = () => { mode = "direct"; linkOpen = true; log("ingest WS открыт (прямой)"); flush(); };
      ws.onerror = () => {
        if (mode === "direct") return log("ingest WS ошибка");
        log("прямой WS недоступен (CSP) → релей через расширение");
        ws = null; mode = "relay"; openLink();
      };
      ws.onclose = () => { if (mode === "direct") { linkOpen = false; ws = null; } };
    } catch (_) {
      ws = null; mode = "relay"; openLink();
    }
  }
  const flush = () => { for (const m of outbox.splice(0)) sendRaw(m); };
  function sendRaw(data) {
    if (mode === "direct") { if (ws && ws.readyState === 1) ws.send(data); }
    else relayPost(typeof data === "string" ? "text" : "bin", data);
  }
  function send(obj) {
    const data = JSON.stringify(obj);
    if (linkOpen) sendRaw(data); else outbox.push(data);
  }
  function sendBinary(buf) { if (linkOpen) sendRaw(buf); }
  function closeLink() {
    if (linkOpen && mode !== "direct") relayPost("close");
    try { if (ws) ws.close(); } catch (_) {}
    ws = null; linkOpen = false; outbox.length = 0;
    if (mode === "direct") mode = null;
  }
  // END_BLOCK_TRANSPORT

  let started = false;
  let currentRoom = null;
  let eventTitle = null;
  let ownUserId = null;
  let ownName = null;
  const participants = new Map(); // user:<id> | name:<name> → {key,name}
  const sentParticipants = new Set();
  const mixerUsers = new Map(); // идентификатор mixed → ключ ведущего (если удалось узнать из протокола)
  const pcs = [];
  const tappedTracks = new Set();
  const wire = new Map();
  const trackRefById = new Map();
  let relayGen = 0;
  let startedAtIso = null;
  let nextTrackRef = 1;
  let mixTrackId = null;
  let lastTimelineKey = undefined;
  let lastSpeakerKey = null;
  let mixerActive = false;
  let releaseTimer = null;
  const samplesByTrack = new Map();
  let audioCtx = null;
  let workletReady = null;

  // START_BLOCK_MEETING_IDENTITY
  function meetingRoom() {
    const m = /\/j\/[^/]+\/\d+\/(?:stream-new|session|beforeevent)\/(\d+)/.exec(location.pathname);
    if (m) return "mtslink-" + m[1];
    const event = /\/j\/[^/]+\/(\d+)/.exec(location.pathname);
    return event ? "mtslink-event-" + event[1] : null;
  }
  function title() { return eventTitle || document.title.replace(/\s*[-–—]\s*МТС Линк\s*$/i, "").trim() || currentRoom; }
  function ensureStarted() {
    if (started || !meetingRoom()) return;
    started = true;
    currentRoom = meetingRoom();
    startedAtIso = new Date().toISOString();
    openLink();
    sendHello();
    for (const p of participants.values()) announce(p);
  }
  function sendHello() {
    send({ type: "hello", schema_version: SCHEMA_VERSION, meeting_id: currentRoom,
      source: typeof window.__mrIngestRelay === "function" ? "bot" : "ext", platform: "mtslink",
      title: title(), started_at: startedAtIso, space_url: location.origin });
    log("hello", currentRoom);
  }
  function normName(n) { return String(n || "").replace(/^\s*([^,]+),\s*(.+)$/, "$1 $2").trim(); }
  function userKey(id) { return "user:" + id; }
  function nameKey(n) { return "name:" + normName(n).toLocaleLowerCase("ru"); }
  function addUser(id, name, participationId) {
    if (!id || !name || Number(id) === Number(ownUserId)) return;
    const key = userKey(id);
    const p = { key, name: normName(name) };
    participants.set(key, p);
    if (participationId) mixerUsers.set("participation:" + participationId, key);
    mixerUsers.set(nameKey(name), key);
    announce(p);
  }
  function announce(p) {
    if (!started || sentParticipants.has(p.key)) return;
    sentParticipants.add(p.key);
    send({ type: "participants", participants: [{ key: p.key, display_name: p.name, endpoint_id: p.key }] });
    log("участник", p.name);
  }
  // Не перечисляем сотни слушателей: ростер состоит из ведущих (DOM и события их потоков).
  function syncRoster() {
    for (const tile of document.querySelectorAll('[data-testid="vcsItem"]')) {
      const name = normName(tile.querySelector("span[title]")?.getAttribute("title"));
      if (!name || name === ownName) continue;
      const key = mixerUsers.get(nameKey(name)) || nameKey(name);
      const p = { key, name };
      participants.set(key, p);
      announce(p);
    }
  }
  // END_BLOCK_MEETING_IDENTITY

  // START_BLOCK_AUDIO
  function encodeAudioFrame(trackRef, seq, tMs, sampleRate, int16) {
    const buf = new ArrayBuffer(19 + int16.length * 2);
    const dv = new DataView(buf);
    dv.setUint8(0, 0x01); dv.setUint8(1, trackRef); dv.setUint32(2, seq >>> 0, true);
    dv.setBigUint64(6, BigInt(tMs), true); dv.setUint8(14, 0); dv.setUint32(15, sampleRate >>> 0, true);
    let o = 19;
    for (let i = 0; i < int16.length; i++) { dv.setInt16(o, int16[i], true); o += 2; }
    return buf;
  }
  const WORKLET_SRC = `
    class PcmTap extends AudioWorkletProcessor {
      constructor() { super(); this.buf = new Int16Array(${BATCH_SAMPLES}); this.n = 0; }
      process(inputs) {
        const ch = inputs[0] && inputs[0][0];
        if (ch && ch.length) {
          for (let i = 0; i < ch.length; i++) {
            const s = Math.max(-1, Math.min(1, ch[i]));
            this.buf[this.n++] = s < 0 ? s * 0x8000 : s * 0x7fff;
            if (this.n === this.buf.length) { this.port.postMessage(this.buf, [this.buf.buffer]); this.buf = new Int16Array(${BATCH_SAMPLES}); this.n = 0; }
          }
        }
        return true;
      }
    }
    registerProcessor('pcm-tap', PcmTap);
  `;
  let extensionWorkletUrl = null;
  window.addEventListener("message", (ev) => {
    if (ev.source === window && ev.data?.__mrWorkletUrl) extensionWorkletUrl = ev.data.__mrWorkletUrl;
  });
  async function workletSource() {
    // CDP-бот: локальный код через binding. Расширение: свой chrome-extension:// URL, не blob: сайта.
    if (typeof window.__mrPcmWorkletLoad === "function") {
      const data = JSON.parse(await window.__mrPcmWorkletLoad());
      return URL.createObjectURL(new Blob([data.source], { type: "application/javascript" }));
    }
    if (extensionWorkletUrl) return extensionWorkletUrl;
    await new Promise((resolve) => setTimeout(resolve, 200));
    if (extensionWorkletUrl) return extensionWorkletUrl;
    return URL.createObjectURL(new Blob([WORKLET_SRC], { type: "application/javascript" }));
  }
  function ensureWorklet() {
    if (workletReady) return workletReady;
    audioCtx = new AudioContext({ sampleRate: SAMPLE_RATE });
    try { audioCtx.resume(); } catch (_) {}
    workletReady = workletSource().then((url) => audioCtx.audioWorklet.addModule(url))
      .then(() => log("worklet загружен", audioCtx.state));
    return workletReady;
  }
  function trackRefFor(trackId) {
    let r = trackRefById.get(trackId);
    if (r == null) { r = nextTrackRef++ & 0xff; trackRefById.set(trackId, r); }
    return r;
  }
  async function tapTrack(track, kind) {
    if (!track || track.kind !== "audio" || track.readyState !== "live" || track.muted || tappedTracks.has(track.id)) return;
    ensureStarted();
    if (!started) return;
    tappedTracks.add(track.id);
    const id = track.id;
    const st = { id, ref: trackRefFor(id), kind, seq: 0 };
    wire.set(id, st);
    send({ type: "track_add", track_ref: st.ref, track_id: id, participant_key: null, kind });
    if (kind === "mixed") { mixTrackId = id; lastTimelineKey = undefined; }
    samplesByTrack.set(id, 0);
    log("track_add", kind, id);
    try {
      await ensureWorklet();
      const node = new AudioWorkletNode(audioCtx, "pcm-tap");
      node.port.onmessage = (ev) => {
        if (wire.get(id) !== st) return;
        samplesByTrack.set(st.id, (samplesByTrack.get(st.id) || 0) + ev.data.length);
        sendBinary(encodeAudioFrame(st.ref, st.seq++, Math.round(performance.now()), SAMPLE_RATE, ev.data));
      };
      audioCtx.createMediaStreamSource(new MediaStream([track])).connect(node);
      log("tap через AudioWorklet", kind);
      // На случай если track уже отдал PCM до регистрации onmessage.
      setTimeout(() => log("PCM", st.id, samplesByTrack.get(st.id) || 0), 2000);
    } catch (e) { log("tap не удался", String(e)); }
  }
  function sendTimeline(key) {
    if (!started || !mixTrackId || key === lastTimelineKey) return;
    lastTimelineKey = key;
    const pos = Math.round((samplesByTrack.get(mixTrackId) || 0) * 1000 / SAMPLE_RATE);
    send({ type: "event", t_ms: pos, kind: "dominant_speaker", participant_key: key, track_id: mixTrackId });
  }
  // END_BLOCK_AUDIO

  // START_BLOCK_SPEAKERS
  function activeTile() {
    for (const tile of document.querySelectorAll('[data-testid="vcsItem"]')) {
      if (!tile.querySelector('[data-testid="VcsItemSoundBorder.Active"]')) continue;
      const name = normName(tile.querySelector("span[title]")?.getAttribute("title"));
      if (!name || name === ownName) continue;
      const key = mixerUsers.get(nameKey(name)) || nameKey(name);
      const p = { key, name };
      participants.set(key, p); announce(p);
      return p;
    }
    return null;
  }
  function onSpeakersChanged() {
    const tile = activeTile();
    // Сервер явно говорит, кто в миксе. DOM раскрывает имя; не пишем таймлайн из одной подсветки —
    // она может отставать или относиться к дорожке вне текущего микса.
    const key = mixerActive && tile ? tile.key : null;
    if (key === null && lastTimelineKey) {
      if (!releaseTimer) releaseTimer = setTimeout(() => { releaseTimer = null; applySpeaker(activeTile()?.key || null); }, RELEASE_MS);
      return;
    }
    if (releaseTimer) { clearTimeout(releaseTimer); releaseTimer = null; }
    applySpeaker(key);
  }
  function applySpeaker(key) {
    if (key !== lastSpeakerKey) { lastSpeakerKey = key; updateLive(); }
    sendTimeline(key);
  }
  function onMixerState(text) {
    let m; try { m = JSON.parse(text); } catch (_) { return; }
    if (!Array.isArray(m.switchers) || !Array.isArray(m.mixed)) return;
    // У активного mixed может быть только один звуковой источник на текущем эфире MTS; при нескольких
    // не выбираем произвольно — общий звук всё равно сохраняется, а неоднозначный спикер будет «ВКС».
    const speaking = m.switchers.filter((s) => m.mixed.includes(s.name) && s.audio && s.level > -65);
    mixerActive = speaking.length > 0;
    for (const s of speaking) {
      const key = mixerUsers.get(s.name);
      if (key) { lastSpeakerKey = key; updateLive(); }
    }
    onSpeakersChanged();
  }
  function updateLive() {
    const parts = [...participants.values()].map((p) => ({ key: p.key, name: p.name, speaking: p.key === lastSpeakerKey }));
    publish("__mrKtalkLive", { others: parts.length, participants: parts, speaker: lastSpeakerKey, ts: Date.now() });
  }
  // END_BLOCK_SPEAKERS

  // START_BLOCK_PROTOCOL
  function onApiResponse(url, text) {
    let data; try { data = JSON.parse(text); } catch (_) { return; }
    if (/\/api\/login(?:\?|$)/.test(url)) {
      if (data.id) ownUserId = data.id;
      ownName = normName(data.nickname);
      log("свой userId", ownUserId);
      return;
    }
    if (/\/eventsessions?\/\d+\/cached(?:\?|$)/i.test(url)) {
      eventTitle = data.name || eventTitle;
      return;
    }
    if (/\/eventsessions?\/\d+\/connections(?:\?|$)/i.test(url)) {
      if (data.user?.id) ownUserId = data.user.id;
      return;
    }
    // События ведущих: {user:{id,nickname}, participationId, publicKey, status}.
    const u = data.user || data.createUser;
    if (u?.id && u.nickname && (data.participationId || data.publicKey || data.status)) {
      addUser(u.id, u.nickname, data.participationId);
      if (data.publicKey) mixerUsers.set(data.publicKey, userKey(u.id));
      onPresenceChange();
    }
  }
  function onComet(text) {
    if (!text.startsWith("4")) return;
    let outer; try { outer = JSON.parse(text.slice(1)); } catch (_) { return; }
    if (outer.name !== "message" || !Array.isArray(outer.data?.messages)) return;
    for (const raw of outer.data.messages) {
      let msg; try { msg = JSON.parse(raw); } catch (_) { continue; }
      if (msg.key === "eventSession.status.changed" && ["STOP", "FINISH", "END"].includes(msg.data?.status)) endMeeting("ended");
      if (!/^(?:stream|screensharing|participation|vcs|speaker)/.test(msg.key || "")) continue;
      const data = msg.data;
      for (const item of Array.isArray(data) ? data : [data]) {
        if (!item?.user) continue;
        addUser(item.user.id, item.user.nickname, item.participationId || item.id);
        for (const k of ["publicKey", "streamId", "rtcId"]) if (item[k]) mixerUsers.set(item[k], userKey(item.user.id));
      }
      onPresenceChange();
    }
  }
  const OrigWS = window.WebSocket;
  window.WebSocket = new Proxy(OrigWS, {
    construct(target, args) {
      const sock = Reflect.construct(target, args);
      try {
        if (/msg-edge[^/]*\.webinar\.ru/.test(String(args[0] || ""))) {
          log("сокет Webinar перехвачен");
          sock.addEventListener("message", (e) => { if (typeof e.data === "string") onComet(e.data); });
        }
      } catch (_) {}
      return sock;
    },
  });
  const OrigFetch = window.fetch;
  window.fetch = async function (input, init) {
    const response = await OrigFetch.apply(this, arguments);
    try {
      const url = String(input?.url || input);
      if (/\/api\/(login|eventsessions?\/\d+\/(?:cached|connections))(?:\?|$)/i.test(url) && response.ok) {
        response.clone().text().then((text) => onApiResponse(url, text)).catch(() => {});
      }
    } catch (_) {}
    return response;
  };
  // END_BLOCK_PROTOCOL

  // START_BLOCK_PC_HOOKS
  function tapDc(dc, label) {
    if (label !== "test" || !dc || dc.__mrMtslink) return;
    dc.__mrMtslink = true;
    dc.addEventListener("message", (e) => { if (typeof e.data === "string") onMixerState(e.data); });
  }
  function registerPc(pc) {
    if (!pc || pc.__mrReg) return;
    pc.__mrReg = true; pcs.push(pc);
    log("RTCPeerConnection #" + pcs.length);
    pc.addEventListener("track", (ev) => {
      if (ev.track.kind !== "audio") return;
      const stream = ev.streams[0]?.id || "";
      // asv2_*_0 — звук общего эфира. Технический "test" и собственный microphone не смешиваем с ним.
      const kind = stream.startsWith("asv2_") ? "mixed" : stream === "test" ? null : "self";
      if (kind) tapTrack(ev.track, kind);
    });
    pc.addEventListener("datachannel", (ev) => tapDc(ev.channel, ev.channel.label));
  }
  const PC_METHODS = ["createOffer", "createAnswer", "setLocalDescription", "setRemoteDescription", "addTransceiver", "addTrack", "createDataChannel", "getStats", "getReceivers", "getSenders", "getTransceivers"];
  function wrapProto(proto) {
    if (!proto) return;
    for (const m of PC_METHODS) {
      const orig = proto[m];
      if (typeof orig !== "function" || orig.__mrWrapped) continue;
      const wrapped = function (...a) {
        registerPc(this);
        const r = orig.apply(this, a);
        if (m === "createDataChannel") tapDc(r, a[0]);
        return r;
      };
      wrapped.__mrWrapped = true;
      try { proto[m] = wrapped; } catch (_) {}
    }
  }
  const OrigPC = window.RTCPeerConnection;
  if (OrigPC) {
    window.RTCPeerConnection = new Proxy(OrigPC, { construct(t, a) { const pc = Reflect.construct(t, a); registerPc(pc); return pc; } });
    wrapProto(OrigPC.prototype);
  }
  setInterval(() => {
    for (const pc of pcs) {
      try {
        for (const tr of pc.getTransceivers()) {
          const t = tr.receiver?.track;
          const dir = tr.currentDirection || tr.direction;
          if (t?.kind === "audio" && t.readyState === "live" && !t.muted && /recv/.test(dir || "")) {
            // На публичном эфире только одна реальная входящая аудиодорожка; вторая — inactive/placeholder.
            const remote = pc.getRemoteStreams?.().find((s) => s.getTracks().includes(t));
            tapTrack(t, remote?.id?.startsWith("asv2_") || !remote ? "mixed" : null);
          }
        }
        for (const s of pc.getSenders()) {
          const t = s.track;
          if (t?.kind === "audio" && t.readyState === "live" && !/screen|display|tab|system|экран/i.test(t.label)) tapTrack(t, "self");
        }
      } catch (_) {}
    }
  }, 2000);
  // END_BLOCK_PC_HOOKS

  function reconnect() {
    relayGen++;
    log("расширение перезагружено → переподключаю запись (#" + relayGen + ")");
    linkOpen = false; openLink(); sendHello(); sentParticipants.clear();
    for (const p of participants.values()) announce(p);
    for (const [mediaId, st] of wire) {
      st.id = mediaId + "~r" + relayGen; st.ref = trackRefFor(st.id); st.seq = 0;
      samplesByTrack.set(st.id, 0);
      send({ type: "track_add", track_ref: st.ref, track_id: st.id, participant_key: null, kind: st.kind });
      if (st.kind === "mixed") mixTrackId = st.id;
    }
    lastTimelineKey = undefined; sendTimeline(lastSpeakerKey);
  }
  function finalize(reason) {
    if (!started) return;
    send({ type: "bye", reason }); started = false; log("finalize", reason);
  }
  function onPresenceChange() { syncRoster(); updateLive(); }
  function endMeeting(reason) {
    finalize(reason); closeLink();
    participants.clear(); sentParticipants.clear(); mixerUsers.clear(); tappedTracks.clear(); wire.clear(); trackRefById.clear(); samplesByTrack.clear();
    pcs.length = 0; nextTrackRef = 1; mixTrackId = null; lastTimelineKey = undefined; lastSpeakerKey = null;
    mixerActive = false; currentRoom = null;
    emptySince = null; disconnectedSince = null;
    if (releaseTimer) { clearTimeout(releaseTimer); releaseTimer = null; }
    publish("__mrKtalkLeave", reason === "ended");
    updateLive();
  }
  // START_BLOCK_LIFECYCLE
  const pcClosed = (x) => x.signalingState === "closed" || x.connectionState === "closed";
  let emptySince = null;
  let disconnectedSince = null;
  setInterval(() => {
    if (!started) return;
    const room = meetingRoom();
    if (room !== currentRoom) return endMeeting(room ? "room_change" : "left");
    const connected = pcs.some((pc) => pc.connectionState === "connected" && !pcClosed(pc));
    if (connected) {
      disconnectedSince = null; publish("__mrKtalkLeave", false);
    } else {
      // MTS пересоздаёт PC при выборе медиасервера/переподключении. Это НЕ выход: после 30с
      // оставляем канал записи живым (reconnect продолжит ту же встречу), а бот уйдёт сам.
      if (!disconnectedSince) disconnectedSince = Date.now();
      if (Date.now() - disconnectedSince > 30000) {
        publish("__mrKtalkLeave", true);
        log("соединение потеряно 30с → сигнал leave боту; канал записи оставлен для reconnect");
      }
    }
    if (connected) {
      // Для обычного группового звонка: после реальных участников и 45с пустого эфира бот уходит.
      // Публичный вебинар с сотнями слушателей не закрываем по числу видимых ведущих.
      if (participants.size) emptySince = null;
      else if (!emptySince) emptySince = Date.now();
      if (emptySince && Date.now() - emptySince > 45000) publish("__mrKtalkLeave", true);
    }
  }, 1500);
  new MutationObserver(() => {
    if (!started) return;
    syncRoster(); onSpeakersChanged(); updateLive();
    if (window.__mrKtalkLeave && pcs.some((pc) => pc.connectionState === "connected" && !pcClosed(pc))) {
      // beforeevent → автоматический переход к начавшемуся эфиру: отзываем прежний сигнал боту.
      publish("__mrKtalkLeave", false); disconnectedSince = null;
    }
  })
    .observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-testid", "title", "class"] });
  window.addEventListener("pagehide", () => finalize("pagehide"));
  // END_BLOCK_LIFECYCLE
  log("mtslink-main готов; PC=" + !!OrigPC + " url=" + location.href.slice(0, 100));
})();
