// START_MODULE_CONTRACT
//   PURPOSE: MAIN-world захват Dion (dion.vc, своё SFU на pion): общий микс + свой микрофон → WS ingest;
//            таймлайн говорящих из DataChannel "vad"; участники/присутствие из JSON-RPC сокета конференции.
//   SCOPE: хуки RTCPeerConnection / createDataChannel / WebSocket; AudioWorklet PCM16 (батчами);
//          транспорт ingest: прямой WS (бот: CSP обойдён через CDP) либо релей bridge→sw (CSP Dion режет ws://127.0.0.1).
//   DEPENDS: ingest WS (mr-ktalk /ktalk/ingest/ws); bridge-isolated.js + sw.js (релей) для расширения.
//   LINKS: M-KT-EXT (общий с Толком контракт: hello/participants/track_add/event/bye, __mrKtalkLive/__mrKtalkLeave).
//   ПРОТОКОЛ (разведка tools/dion/): сокет wss://sockets-pool.dion.vc/conference/... JSON-RPC:
//     > client:main:request:subscribe:conference {event_id, conf_user_session_id}  — свой session_id
//     < server:you_joined {event:{id,name,slug}}
//     < server:response:conf_speakers_state_zip "<base64 gzip JSON>" → {speakers:[{user_id,session_id,name,email,position}]}
//     < server:speaker_joined {…speaker} | server:speaker_disconnected {session_id}
//     DC "vad" ← {"session_id": "<говорящий>" | ""} (~0.5с при речи, ~4с в тишине)
//   Аудио: SFU сводит всех в ОДНУ входящую дорожку (recvonly mid 9) → kind=mixed; имена — по таймлайну VAD
//   (event.track_id + t_ms = позиция в этой дорожке; режет воркер, split_by_timeline).
// END_MODULE_CONTRACT
(() => {
  "use strict";
  if (!/(^|\.)dion\.vc$/.test(location.hostname)) return; // демон впрыскивает все платформы во все вкладки
  if (window.__mrDionInjected) return;
  window.__mrDionInjected = true;

  const INGEST_URL = (typeof window.__MR_INGEST_URL === "string" && window.__MR_INGEST_URL) || "ws://127.0.0.1:17340/ktalk/ingest/ws";
  const SCHEMA_VERSION = "1.0";
  const SAMPLE_RATE = 48000;
  const BATCH_SAMPLES = 2048; // ~43мс на кадр: ~23 сообщения/с на дорожку (релей через мост не захлёбывается)
  const EMPTY_GRACE_MS = 45000;
  const DIAG = (window.__mrKtalkDiag = window.__mrKtalkDiag || []);
  const log = (...a) => {
    try {
      DIAG.push(new Date().toISOString().slice(11, 23) + " " + a.map(String).join(" "));
      if (DIAG.length > 1000) DIAG.shift();
    } catch (_) {}
    console.debug("[mr-ktalk]", ...a);
  };

  // START_BLOCK_TRANSPORT
  // Страница Dion не может сама ходить на ws://127.0.0.1 (CSP connect-src + Local Network Access).
  // Порядок: (1) CDP-binding бота/демона __mrIngestRelay — WS к ingest держит node;
  // (2) мост расширения (bridge-isolated → sw держит WS); (3) прямой WS — запасной (с промптом LNA).
  let mode = null;        // "cdp" | "relay" | "direct"
  let ws = null;
  let linkOpen = false;
  let bridgeReady = false;
  const outbox = [];      // управляющие кадры до готовности канала
  window.addEventListener("message", (ev) => {
    if (ev.source !== window || !ev.data || ev.data.__mrRelayReady !== true) return;
    // Мост объявился заново посреди записи — расширение перезагрузили: старый порт мёртв → переподключаемся.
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
    if (mode === "cdp") {
      window.__mrIngestRelay(JSON.stringify({ op, data: data instanceof ArrayBuffer ? b64(data) : data }));
    } else {
      window.postMessage({ __mrRelay: true, op, data }, location.origin);
    }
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
      ws = new WebSocket(INGEST_URL);
      ws.binaryType = "arraybuffer";
      ws.onopen = () => { mode = "direct"; linkOpen = true; log("ingest WS открыт (прямой)"); flush(); };
      ws.onerror = () => {
        if (mode === "direct") return log("ingest WS ошибка");
        log("прямой WS недоступен (CSP) → релей через расширение");
        ws = null; mode = "relay"; openLink();
      };
      ws.onclose = () => { if (mode === "direct") { linkOpen = false; ws = null; } };
    } catch (e) {
      ws = null; mode = "relay"; openLink();
    }
  }
  function flush() {
    for (const m of outbox.splice(0)) sendRaw(m);
  }
  function sendRaw(data) {
    if (mode === "direct") { if (ws && ws.readyState === 1) ws.send(data); }
    else relayPost(typeof data === "string" ? "text" : "bin", data);
  }
  function send(obj) {
    const data = JSON.stringify(obj);
    if (linkOpen) sendRaw(data); else outbox.push(data);
  }
  function sendBinary(buf) {
    if (linkOpen) sendRaw(buf); // аудио до открытия канала отбрасываем
  }
  function closeLink() {
    if (linkOpen && mode !== "direct") relayPost("close");
    try { if (ws) ws.close(); } catch (_) {}
    ws = null; linkOpen = false; outbox.length = 0;
    if (mode === "direct") mode = null;
  }
  // END_BLOCK_TRANSPORT

  // --- состояние встречи ---
  let started = false;
  let currentRoom = null;      // "dion-<slug>-<session>"
  const callSuffix = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  let eventInfo = null;        // {id, name, slug} из you_joined
  let ownSession = null;       // свой conf_user_session_id
  const sessions = new Map();  // session_id -> {key(user_id), name, email, post}
  const sentParticipants = new Set();
  const pcs = [];
  window.__mrDionPcs = pcs;
  const tappedTracks = new Set();  // id MediaStreamTrack, к которым прицеплен захват
  const wire = new Map();          // id MediaStreamTrack -> { id (track_id в ingest), ref, kind, seq }
  const trackRefById = new Map();
  let relayGen = 0;                // номер переподключения релея (суффикс новых track_id)
  let startedAtIso = null;
  let nextTrackRef = 1;
  let mixTrackId = null;       // текущая mixed-дорожка (к ней привязан таймлайн VAD)
  const samplesByTrack = new Map(); // track_id -> отправлено сэмплов (позиция для t_ms таймлайна)
  let lastTimelineKey = undefined;  // последний отправленный говорящий (шлём только смены)
  let lastSpeakerKey = null;        // для живой статы
  let sawOthers = false;
  let emptyTimer = null;

  const ownKey = () => (ownSession && sessions.get(ownSession) ? sessions.get(ownSession).key : null);

  function meetingRoom() {
    if (eventInfo && eventInfo.slug) return "dion-" + eventInfo.slug + "-" + callSuffix;
    const m = /^\/event\/([^/?#]+)/.exec(location.pathname);
    return m ? "dion-" + m[1] + "-" + callSuffix : null;
  }

  function ensureStarted() {
    if (started) return;
    const room = meetingRoom();
    if (!room) return; // не во встрече
    started = true;
    currentRoom = room;
    startedAtIso = new Date().toISOString();
    openLink();
    sendHello();
    // участники, увиденные до старта
    for (const s of sessions.values()) announce(s);
  }

  function sendHello() {
    send({
      type: "hello",
      schema_version: SCHEMA_VERSION,
      meeting_id: currentRoom,
      source: typeof window.__mrIngestRelay === "function" ? "bot" : "ext", // CDP-ретранслятор есть только у бота
      platform: "dion",
      title: (eventInfo && eventInfo.name) || currentRoom.slice(5),
      started_at: startedAtIso,
      space_url: location.origin,
    });
    log("hello", currentRoom);
  }

  // Расширение перезагрузили посреди встречи: новый канал = новая сессия ingest. Повторяем hello
  // (сервер продолжит ту же встречу — комната та же, bye не было), участников и дорожки. Дорожки —
  // под НОВЫМИ track_id: звук за время обрыва потерян, новые WAV сервер ставит на шкалу по времени
  // старта, а таймлайн VAD начинается заново от позиции 0 новой mixed-дорожки.
  function reconnect() {
    relayGen++;
    log("расширение перезагружено → переподключаю запись (#" + relayGen + ")");
    linkOpen = false;
    openLink();
    sendHello();
    sentParticipants.clear();
    for (const s of sessions.values()) announce(s);
    for (const [mediaId, st] of wire) {
      st.id = mediaId + "~r" + relayGen;
      st.ref = trackRefFor(st.id);
      st.seq = 0;
      samplesByTrack.set(st.id, 0);
      send({ type: "track_add", track_ref: st.ref, track_id: st.id, participant_key: null, kind: st.kind });
      if (st.kind === "mixed") mixTrackId = st.id;
    }
    lastTimelineKey = undefined;
    sendTimeline(lastSpeakerKey);
  }

  // --- аудио ---
  function encodeAudioFrame(trackRef, seq, tMs, sampleRate, int16) {
    const buf = new ArrayBuffer(19 + int16.length * 2);
    const dv = new DataView(buf);
    dv.setUint8(0, 0x01);
    dv.setUint8(1, trackRef);
    dv.setUint32(2, seq >>> 0, true);
    dv.setBigUint64(6, BigInt(tMs), true);
    dv.setUint8(14, 0);
    dv.setUint32(15, sampleRate >>> 0, true);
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
  let audioCtx = null;
  let workletReady = null;
  function ensureWorklet() {
    if (workletReady) return workletReady;
    audioCtx = new AudioContext({ sampleRate: SAMPLE_RATE });
    try { audioCtx.resume(); } catch (_) {}
    const url = URL.createObjectURL(new Blob([WORKLET_SRC], { type: "application/javascript" }));
    workletReady = audioCtx.audioWorklet.addModule(url);
    return workletReady;
  }
  function trackRefFor(trackId) {
    let r = trackRefById.get(trackId);
    if (r == null) { r = nextTrackRef++ & 0xff; trackRefById.set(trackId, r); }
    return r;
  }

  async function tapTrack(track, kind) {
    if (!track || track.kind !== "audio" || tappedTracks.has(track.id)) return;
    ensureStarted();
    if (!started) return;
    const trackId = track.id;
    tappedTracks.add(trackId);
    const st = { id: trackId, ref: trackRefFor(trackId), kind, seq: 0 };
    wire.set(trackId, st);
    send({ type: "track_add", track_ref: st.ref, track_id: st.id, participant_key: null, kind });
    log("track_add", trackId, "ref", st.ref, kind);
    if (kind === "mixed") { mixTrackId = trackId; lastTimelineKey = undefined; }
    samplesByTrack.set(trackId, 0);
    try {
      await ensureWorklet();
      const node = new AudioWorkletNode(audioCtx, "pcm-tap");
      node.port.onmessage = (ev) => {
        if (wire.get(trackId) !== st) return; // встреча сменилась — дорожка отцеплена
        samplesByTrack.set(st.id, (samplesByTrack.get(st.id) || 0) + ev.data.length);
        sendBinary(encodeAudioFrame(st.ref, st.seq++, Math.round(performance.now()), SAMPLE_RATE, ev.data));
      };
      audioCtx.createMediaStreamSource(new MediaStream([track])).connect(node);
      log("tap через AudioWorklet", trackId);
    } catch (e) {
      log("tap не удался", trackId, String(e));
    }
  }

  function finalize(reason) {
    if (!started) return;
    send({ type: "bye", reason });
    started = false;
    log("finalize", reason);
  }

  // --- участники / присутствие ---
  // "Kotelnikov, Ivan" → "Kotelnikov Ivan" (Фамилия Имя, как ФИО в Толке).
  const normName = (n) => String(n || "").replace(/^\s*([^,]+),\s*(.+)$/, "$1 $2").trim();

  function upsertSpeaker(sp) {
    if (!sp || !sp.session_id) return;
    const s = { session: sp.session_id, key: sp.user_id || sp.session_id, name: normName(sp.name) || sp.email || sp.user_id, email: sp.email || null, post: sp.position || null };
    sessions.set(sp.session_id, s);
    announce(s);
  }
  function announce(s) {
    if (!started || sentParticipants.has(s.key)) return;
    sentParticipants.add(s.key);
    send({ type: "participants", participants: [{ key: s.key, display_name: s.name, endpoint_id: s.session, post: s.post, email: s.email }] });
    log("участник", s.name, s.key.slice(0, 8));
  }
  function othersPresent() {
    const own = ownKey();
    const keys = new Set();
    for (const s of sessions.values()) if (s.key !== own) keys.add(s.key);
    return own ? keys.size : Math.max(0, keys.size - 1);
  }
  function updateLive() {
    try {
      const own = ownKey();
      const parts = [];
      const seen = new Set();
      for (const s of sessions.values()) {
        if (s.key === own || seen.has(s.key)) continue;
        seen.add(s.key);
        parts.push({ key: s.key, name: s.name, speaking: s.key === lastSpeakerKey });
      }
      window.__mrKtalkLive = { others: parts.length, participants: parts, speaker: lastSpeakerKey, ts: Date.now() };
    } catch (_) {}
  }
  function onPresenceChange() {
    const others = othersPresent();
    updateLive();
    if (others > 0) {
      sawOthers = true;
      if (emptyTimer) { clearTimeout(emptyTimer); emptyTimer = null; }
    } else if (sawOthers && !emptyTimer) {
      emptyTimer = setTimeout(() => {
        emptyTimer = null;
        if (othersPresent() === 0) {
          // Только СИГНАЛ актуатору (бот/демон закроет вкладку → канал закроется → сервер финализирует).
          // Запись НЕ финализируем: в личном браузере человек ещё на встрече, кто-то может вернуться —
          // встреча кончается, когда вышел сам пользователь (pagehide / уход из звонка / смена комнаты).
          window.__mrKtalkLeave = true;
          log("все участники вышли → сигнал leave (запись идёт до выхода пользователя)");
        }
      }, EMPTY_GRACE_MS);
    }
  }

  function onVad(text) {
    let sid = "";
    try { sid = JSON.parse(text).session_id || ""; } catch (_) { return; }
    const s = sid ? sessions.get(sid) : null;
    const key = s ? s.key : null;
    const own = ownKey();
    if (key !== lastSpeakerKey) { lastSpeakerKey = key && key !== own ? key : null; updateLive(); }
    // таймлайн для разметки микса: свой голос в миксе отсутствует (он в self) → как тишина
    sendTimeline(key && key !== own ? key : null);
  }

  function sendTimeline(tlKey) {
    if (!started || !mixTrackId || tlKey === lastTimelineKey) return;
    lastTimelineKey = tlKey;
    const pos = Math.round((samplesByTrack.get(mixTrackId) || 0) * 1000 / SAMPLE_RATE);
    send({ type: "event", t_ms: pos, kind: "dominant_speaker", participant_key: tlKey, track_id: mixTrackId });
  }

  // Конец встречи: bye + закрыть канал; следующая встреча — новый hello на свежем канале.
  function endMeeting(reason) {
    finalize(reason);
    closeLink();
    sessions.clear(); sentParticipants.clear(); tappedTracks.clear(); wire.clear(); trackRefById.clear(); samplesByTrack.clear();
    pcs.length = 0; nextTrackRef = 1; mixTrackId = null; lastTimelineKey = undefined; lastSpeakerKey = null;
    sawOthers = false; eventInfo = null; currentRoom = null;
    if (emptyTimer) { clearTimeout(emptyTimer); emptyTimer = null; }
    try { window.__mrKtalkLeave = false; } catch (_) {}
    updateLive();
  }

  async function gunzipB64(b64) {
    const bin = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const stream = new Blob([bin]).stream().pipeThrough(new DecompressionStream("gzip"));
    return JSON.parse(await new Response(stream).text());
  }

  // START_BLOCK_CONF_SOCKET
  function onConfIn(text) {
    let m; try { m = JSON.parse(text); } catch { return; }
    const p = m.params;
    switch (m.method) {
      case "server:you_joined": {
        const ev = p && p.event;
        const next = ev && ev.slug ? { id: ev.id, name: ev.name, slug: ev.slug } : null;
        if (started && next && "dion-" + next.slug !== currentRoom) endMeeting("room_change");
        eventInfo = next;
        log("you_joined", next && next.slug);
        break;
      }
      case "server:response:conf_speakers_state_zip":
        if (typeof p === "string") {
          gunzipB64(p).then((st) => {
            const list = (st && st.speakers) || [];
            // полный срез: кого нет в списке — ушёл
            const live = new Set(list.map((x) => x.session_id));
            for (const sid of [...sessions.keys()]) if (!live.has(sid)) sessions.delete(sid);
            list.forEach(upsertSpeaker);
            onPresenceChange();
          }).catch((e) => log("speakers_state decode fail", String(e)));
        }
        break;
      case "server:speaker_joined":
      case "server:speaker_mic_state_changed":
      case "server:speaker_cam_state_changed":
        upsertSpeaker(p);
        onPresenceChange();
        break;
      case "server:speaker_disconnected":
      case "server:speaker_left":
      case "server:speaker_kicked":
        if (p && p.session_id) { sessions.delete(p.session_id); log("ушёл", p.session_id.slice(0, 8)); onPresenceChange(); }
        break;
      case "server:response:unsubscribe:conference":
        if (started) endMeeting("left");
        break;
      default:
        break;
    }
  }
  function onConfOut(text) {
    let m; try { m = JSON.parse(text); } catch { return; }
    if (m.method === "client:main:request:subscribe:conference" && m.params) {
      ownSession = m.params.conf_user_session_id || ownSession;
      log("свой session", String(ownSession).slice(0, 8));
    } else if (/unsubscribe:conference/.test(m.method || "") && started) {
      endMeeting("left");
    }
  }
  const OrigWS = window.WebSocket;
  window.WebSocket = new Proxy(OrigWS, {
    construct(target, args) {
      const sock = Reflect.construct(target, args);
      try {
        const u = String(args[0] || "");
        if (/sockets-pool|\/conference/i.test(u)) {
          log("сокет конференции перехвачен", u.split("?")[0]);
          sock.addEventListener("message", (e) => { if (typeof e.data === "string") onConfIn(e.data); });
          const s = sock.send;
          sock.send = function (d) { if (typeof d === "string") { try { onConfOut(d); } catch (_) {} } return s.call(this, d); };
        }
      } catch (_) {}
      return sock;
    },
  });
  // END_BLOCK_CONF_SOCKET

  // START_BLOCK_PC_HOOKS
  function tapDc(dc, label) {
    if (label === "vad" && dc && !dc.__mrVad) {
      dc.__mrVad = true;
      dc.addEventListener("message", (e) => { if (typeof e.data === "string") onVad(e.data); });
    }
  }
  function registerPc(pc) {
    if (!pc || pc.__mrReg) return;
    pc.__mrReg = true;
    pcs.push(pc);
    log("RTCPeerConnection #" + pcs.length);
    pc.addEventListener("track", (ev) => { if (ev.track.kind === "audio") tapTrack(ev.track, "mixed"); });
  }
  const PC_METHODS = ["createOffer", "setLocalDescription", "setRemoteDescription", "addTransceiver", "createDataChannel", "getStats", "getReceivers", "getSenders", "getTransceivers"];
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
    window.RTCPeerConnection = new Proxy(OrigPC, {
      construct(t, a) { const pc = Reflect.construct(t, a); registerPc(pc); return pc; },
    });
    wrapProto(OrigPC.prototype);
  }
  // Свой микрофон (sender) + страховка по receivers, если 'track' пришёл до регистрации PC.
  // Аудио демонстрации экрана (отдельный sender) не берём — это не голос.
  setInterval(() => {
    for (const pc of pcs) {
      try {
        for (const s of pc.getSenders()) {
          const t = s.track;
          if (t && t.kind === "audio" && t.readyState === "live" && !/screen|display|tab|system|вкладк|систем|экран/i.test(t.label)) tapTrack(t, "self");
        }
        // receiver.track есть и у sendonly-трансиверов (немой) — берём только реально принимающие
        for (const tr of pc.getTransceivers()) {
          const t = tr.receiver && tr.receiver.track;
          // Dion may expose real remote audio on a sendonly transceiver;
          // tap any live receiver audio track, not only recv/sendrecv.
          if (t && t.kind === "audio" && t.readyState === "live" && !/screen|display|tab|system|вкладк|систем|экран/i.test(t.label || "") && !tappedTracks.has(t.id)) tapTrack(t, "mixed");
        }
      } catch (_) {}
    }
  }, 2000);
  // END_BLOCK_PC_HOOKS

  // Вышли из звонка: приложение делает pc.close() — это НЕ шлёт connectionstatechange, поэтому опрос.
  // Плюс SPA-уход со страницы встречи без живого соединения.
  const pcClosed = (x) => x.signalingState === "closed" || x.connectionState === "closed";
  setInterval(() => {
    if (!started) return;
    if (pcs.length && pcs.every(pcClosed)) endMeeting("left");
    else if (!/^\/event\//.test(location.pathname) && pcs.every((x) => x.connectionState !== "connected")) endMeeting("left");
  }, 1500);
  window.addEventListener("pagehide", () => finalize("pagehide"));

  log("dion-main готов; PC=" + !!OrigPC + " url=" + location.href.slice(0, 80));
})();
