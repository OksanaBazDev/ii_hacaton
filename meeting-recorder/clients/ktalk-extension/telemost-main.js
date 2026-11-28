// START_MODULE_CONTRACT
//   PURPOSE: MAIN-world захват Яндекс Телемоста (SFU Goloom): входящие аудио-слоты сводятся в ОДНУ
//            mixed-дорожку + свой микрофон → WS ingest; имена и «кто говорит» — из сокета движка (goloom).
//   SCOPE: хуки RTCPeerConnection / WebSocket во ВСЕХ фреймах (звонок живёт в same-origin iframe
//          /private-join/<id>); AudioWorklet PCM16 (батчами); транспорт — как у Dion (CDP-binding / мост / прямой).
//   DEPENDS: ingest WS (mr-ktalk /ktalk/ingest/ws); bridge-isolated.js + sw.js (релей) для расширения.
//   LINKS: M-KT-EXT (общий контракт: hello/participants/track_add/event/bye, __mrKtalkLive/__mrKtalkLeave).
//   ПРОТОКОЛ (наша разведка tools/dion/cdp-recon + github.com/Vexa-ai/vexa PR #1735, telemost-signal.ts):
//     wss://goloom.strm.yandex.net/join, JSON:
//     > hello {participantId, roomId, participantMeta:{name}}                          — свой id
//     < upsertDescription|updateDescription {description:[{id, meta:{name}, sendAudio}]} — ростер
//     < removeDescription {descriptionId:[id]}                                         — ушёл
//     < slotsConfig {slots:[{participant|participantVideoByMid:{participantId}, vad}]}  — кто говорит
//       (сервер шлёт заново при каждом изменении vad; selfView/screen-share — не спикеры)
//   Аудио: 2+ входящих аудио-слота (audio_AA/AB…) по громкости → сводим в один AudioWorklet = общий микс;
//   имена — по таймлайну vad (event.track_id + t_ms = позиция в миксе; режет воркер, split_by_timeline).
// END_MODULE_CONTRACT
(() => {
  "use strict";
  if (!/(^|\.)telemost(\.360)?\.yandex\.(ru|com)$/.test(location.hostname)) return; // демон впрыскивает все платформы
  if (window.__mrTelemostInjected) return;
  window.__mrTelemostInjected = true;

  const INGEST_URL = (typeof window.__MR_INGEST_URL === "string" && window.__MR_INGEST_URL) || "ws://127.0.0.1:17340/ktalk/ingest/ws";
  const SCHEMA_VERSION = "1.0";
  const SAMPLE_RATE = 48000;
  const BATCH_SAMPLES = 2048; // ~43мс на кадр: ~23 сообщения/с на дорожку (релей через мост не захлёбывается)
  const EMPTY_GRACE_MS = 45000;
  const DIAG = (window.__mrKtalkDiag = window.__mrKtalkDiag || []);
  // Звонок живёт в iframe, а актуатор (демон/бот) читает верхнее окно — сигналы кладём в оба (same-origin).
  const publish = (name, value) => {
    try { window[name] = value; } catch (_) {}
    try { if (window.top !== window) window.top[name] = value; } catch (_) {}
  };
  const log = (...a) => {
    try {
      DIAG.push(new Date().toISOString().slice(11, 23) + " " + a.map(String).join(" "));
      if (DIAG.length > 1000) DIAG.shift();
    } catch (_) {}
    console.debug("[mr-ktalk]", ...a);
  };

  // START_BLOCK_TRANSPORT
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
      ws = new OrigWS(INGEST_URL);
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
  let currentRoom = null;      // "telemost-<id>"
  let ownId = null;            // свой participantId (из исходящего hello)
  const people = new Map();    // participantId -> { name, sending }
  const sentParticipants = new Set();
  const pcs = [];
  const tappedTracks = new Set();  // id MediaStreamTrack, к которым прицеплен захват
  const wire = new Map();          // логический id -> { id (track_id в ingest), ref, kind, seq }
  const trackRefById = new Map();
  let relayGen = 0;
  let startedAtIso = null;
  let nextTrackRef = 1;
  let mixTrackId = null;           // track_id общего микса (к нему привязан таймлайн)
  let mixNode = null;              // AudioWorkletNode, в который сведены все входящие аудио-слоты
  let mixPending = null;
  const samplesByTrack = new Map();
  let lastTimelineKey = undefined;
  let lastSpeakerKey = null;
  let sawOthers = false;
  let emptyTimer = null;
  let speaking = new Set();        // participantId со slot.vad=true
  let participantSlots = 0;

  // Встреча = id из пути звонка: /private-join/<id> (iframe звонка) или /j/<id> (оболочка).
  function meetingRoom() {
    const m = /\/(?:private-join|j)\/(\d+)/.exec(location.pathname);
    return m ? "telemost-" + m[1] : null;
  }

  function ensureStarted() {
    if (started) return;
    const room = meetingRoom();
    if (!room) return;
    started = true;
    currentRoom = room;
    startedAtIso = new Date().toISOString();
    openLink();
    sendHello();
    for (const [id, p] of people) announce(id, p);
  }

  function sendHello() {
    send({
      type: "hello",
      schema_version: SCHEMA_VERSION,
      meeting_id: currentRoom,
      source: typeof window.__mrIngestRelay === "function" ? "bot" : "ext", // CDP-ретранслятор есть только у бота
      platform: "telemost",
      title: "Телемост " + currentRoom.slice("telemost-".length),
      started_at: startedAtIso,
      space_url: location.origin,
    });
    log("hello", currentRoom);
  }

  // Перезагрузка расширения посреди встречи — как в Dion: новый канал, повтор hello/участников/дорожек
  // под новыми track_id (сервер продолжает ту же встречу и ставит новые WAV на шкалу по времени старта).
  function reconnect() {
    relayGen++;
    log("расширение перезагружено → переподключаю запись (#" + relayGen + ")");
    linkOpen = false;
    openLink();
    sendHello();
    sentParticipants.clear();
    for (const [id, p] of people) announce(id, p);
    for (const [logical, st] of wire) {
      st.id = logical + "~r" + relayGen;
      st.ref = trackRefFor(st.id);
      st.seq = 0;
      samplesByTrack.set(st.id, 0);
      send({ type: "track_add", track_ref: st.ref, track_id: st.id, participant_key: null, kind: st.kind });
      if (st.kind === "mixed") mixTrackId = st.id;
    }
    lastTimelineKey = undefined;
    sendTimeline(timelineKey());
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

  // Дорожка в ingest + ворклет, который шлёт её PCM. Возвращает узел (для сведения нескольких источников).
  async function openWire(logical, kind) {
    const st = { id: logical, ref: trackRefFor(logical), kind, seq: 0 };
    wire.set(logical, st);
    send({ type: "track_add", track_ref: st.ref, track_id: st.id, participant_key: null, kind });
    log("track_add", logical, "ref", st.ref, kind);
    if (kind === "mixed") { mixTrackId = logical; lastTimelineKey = undefined; }
    samplesByTrack.set(logical, 0);
    await ensureWorklet();
    const node = new AudioWorkletNode(audioCtx, "pcm-tap");
    node.port.onmessage = (ev) => {
      if (wire.get(logical) !== st) return; // встреча сменилась — дорожка отцеплена
      samplesByTrack.set(st.id, (samplesByTrack.get(st.id) || 0) + ev.data.length);
      sendBinary(encodeAudioFrame(st.ref, st.seq++, Math.round(performance.now()), SAMPLE_RATE, ev.data));
    };
    return node;
  }

  // Входящие аудио-слоты (сервер раскладывает по ним говорящих) суммируются Web Audio в одном узле —
  // получается общий микс встречи. Свой микрофон — отдельной дорожкой self.
  async function tapTrack(track, kind) {
    if (!track || track.kind !== "audio" || tappedTracks.has(track.id)) return;
    ensureStarted();
    if (!started) return;
    tappedTracks.add(track.id);
    try {
      let node;
      if (kind === "mixed") {
        if (!mixNode) {
          mixPending = mixPending || openWire("telemost-mix-" + Date.now().toString(36), "mixed");
          mixNode = await mixPending;
        }
        node = mixNode;
      } else {
        node = await openWire(track.id, kind);
      }
      audioCtx.createMediaStreamSource(new MediaStream([track])).connect(node);
      log("tap", kind, track.id);
    } catch (e) {
      log("tap не удался", track.id, String(e));
    }
  }

  function finalize(reason) {
    if (!started) return;
    send({ type: "bye", reason });
    started = false;
    log("finalize", reason);
  }

  // --- участники / присутствие ---
  function announce(id, p) {
    if (!started || sentParticipants.has(id)) return;
    sentParticipants.add(id);
    send({ type: "participants", participants: [{ key: id, display_name: p.name, endpoint_id: id }] });
    log("участник", p.name, id.slice(0, 8));
  }
  function othersPresent() {
    let n = 0;
    for (const id of people.keys()) if (id !== ownId) n++;
    return ownId ? n : Math.max(0, n - 1);
  }
  function updateLive() {
    try {
      const parts = [];
      for (const [id, p] of people) {
        if (id === ownId) continue;
        parts.push({ key: id, name: p.name, speaking: id === lastSpeakerKey });
      }
      publish("__mrKtalkLive", { others: parts.length, participants: parts, speaker: lastSpeakerKey, ts: Date.now() });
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
          // Только сигнал актуатору (бот выйдет); запись в личном браузере идёт до выхода пользователя.
          publish("__mrKtalkLeave", true);
          log("все участники вышли → сигнал leave (запись идёт до выхода пользователя)");
        }
      }, EMPTY_GRACE_MS);
    }
  }

  // Говорящий для таймлайна: vad слотов; несколько сразу — держим текущего, пока он говорит.
  // vad молчит — запасной сигнал: ЕДИНСТВЕННЫЙ участник, чей клиент передаёт звук (sendAudio — его
  // голосовой гейт; так же и при демонстрации без ленты участников, где слотов нет вовсе).
  function timelineKey() {
    let cands = [...speaking].filter((id) => id !== ownId);
    if (!cands.length) {
      cands = [...people].filter(([id, p]) => id !== ownId && p.sending).map(([id]) => id);
      if (cands.length !== 1) cands = [];
    }
    if (!cands.length) return null;
    return cands.includes(lastTimelineKey) ? lastTimelineKey : cands[0];
  }
  // vad Телемоста мерцает (гаснет на доли секунды посреди фразы): «тишину» шлём, только если она
  // продержалась RELEASE_MS; смена на другого говорящего — сразу.
  const RELEASE_MS = 1500;
  let releaseTimer = null;
  function onSpeakersChanged() {
    const key = timelineKey();
    if (key === null && lastTimelineKey) {
      if (!releaseTimer) {
        releaseTimer = setTimeout(() => {
          releaseTimer = null;
          const k = timelineKey();
          if (k !== lastSpeakerKey) { lastSpeakerKey = k; updateLive(); }
          sendTimeline(k);
        }, RELEASE_MS);
      }
      return;
    }
    if (releaseTimer) { clearTimeout(releaseTimer); releaseTimer = null; }
    if (key !== lastSpeakerKey) { lastSpeakerKey = key; updateLive(); }
    sendTimeline(key);
  }
  function sendTimeline(tlKey) {
    if (!started || !mixTrackId || tlKey === lastTimelineKey) return;
    lastTimelineKey = tlKey;
    const pos = Math.round((samplesByTrack.get(mixTrackId) || 0) * 1000 / SAMPLE_RATE);
    send({ type: "event", t_ms: pos, kind: "dominant_speaker", participant_key: tlKey, track_id: mixTrackId });
  }

  function endMeeting(reason) {
    finalize(reason);
    closeLink();
    people.clear(); sentParticipants.clear(); tappedTracks.clear(); wire.clear(); trackRefById.clear(); samplesByTrack.clear();
    pcs.length = 0; nextTrackRef = 1; mixTrackId = null; mixNode = null; mixPending = null;
    lastTimelineKey = undefined; lastSpeakerKey = null; speaking = new Set(); participantSlots = 0;
    sawOthers = false; currentRoom = null;
    if (emptyTimer) { clearTimeout(emptyTimer); emptyTimer = null; }
    if (releaseTimer) { clearTimeout(releaseTimer); releaseTimer = null; }
    publish("__mrKtalkLeave", false);
    updateLive();
  }

  // START_BLOCK_GOLOOM_SOCKET
  // Ростер ездит в нескольких глаголах (upsert/update/hello) — ищем записи по форме {id, meta:{name}}.
  function collectRoster(node, depth) {
    if (!node || typeof node !== "object" || depth > 6) return false;
    let changed = false;
    if (Array.isArray(node)) { for (const x of node) changed = collectRoster(x, depth + 1) || changed; return changed; }
    const name = node.meta && typeof node.meta.name === "string" ? node.meta.name.trim() : "";
    if (typeof node.id === "string" && name) {
      const sending = typeof node.sendAudio === "boolean" ? node.sendAudio : !!(node.meta && node.meta.sendAudio);
      const prev = people.get(node.id);
      people.set(node.id, { name, sending });
      if (!prev) { announce(node.id, { name }); changed = true; }
    }
    for (const k of Object.keys(node)) {
      const v = node[k];
      if (v && typeof v === "object") changed = collectRoster(v, depth + 1) || changed;
    }
    return changed;
  }
  function slotParticipant(slot) {
    if (!slot || typeof slot !== "object" || slot.selfView || slot.participantScreenSharingByMid) return "";
    for (const k of Object.keys(slot)) {
      const v = slot[k];
      if (v && typeof v === "object" && typeof v.participantId === "string") return v.participantId;
    }
    return typeof slot.participantId === "string" ? slot.participantId : "";
  }
  function onGoloomIn(text) {
    let m; try { m = JSON.parse(text); } catch { return; }
    if (!m || typeof m !== "object") return;
    const rosterChanged = collectRoster(m, 0);
    const rd = m.removeDescription;
    let removed = false;
    if (rd) {
      for (const key of ["descriptionId", "description", "participantIds", "ids"]) {
        for (const x of Array.isArray(rd[key]) ? rd[key] : []) {
          const id = typeof x === "string" ? x : x && x.id;
          if (id && people.delete(id)) { speaking.delete(id); removed = true; log("ушёл", id.slice(0, 8)); }
        }
      }
    }
    if (rosterChanged || removed) onPresenceChange();
    const cfg = m.slotsConfig;
    if (cfg && typeof cfg === "object") {
      const now = new Set();
      let slots = 0;
      for (const list of [cfg.slots, cfg.audioSlots, cfg.videoSlots]) {
        for (const slot of Array.isArray(list) ? list : []) {
          const id = slotParticipant(slot);
          if (!id) continue;
          slots++;
          if (slot.vad === true) now.add(id);
        }
      }
      speaking = now;
      participantSlots = slots;
      onSpeakersChanged();
    } else if (m.upsertDescription || m.updateDescription) {
      onSpeakersChanged(); // sendAudio мог смениться — запасной сигнал говорящего
    }
  }
  function onGoloomOut(text) {
    let m; try { m = JSON.parse(text); } catch { return; }
    if (m && m.hello && typeof m.hello.participantId === "string") {
      ownId = m.hello.participantId;
      log("свой participantId", ownId.slice(0, 8));
    }
  }
  const OrigWS = window.WebSocket;
  window.WebSocket = new Proxy(OrigWS, {
    construct(target, args) {
      const sock = Reflect.construct(target, args);
      try {
        const u = String(args[0] || "");
        if (/goloom/i.test(u)) {
          log("сокет Goloom перехвачен", u.split("?")[0]);
          sock.addEventListener("message", (e) => { if (typeof e.data === "string") onGoloomIn(e.data); });
          const s = sock.send;
          sock.send = function (d) { if (typeof d === "string") { try { onGoloomOut(d); } catch (_) {} } return s.call(this, d); };
        }
      } catch (_) {}
      return sock;
    },
  });
  // END_BLOCK_GOLOOM_SOCKET

  // START_BLOCK_PC_HOOKS
  function registerPc(pc) {
    if (!pc || pc.__mrReg) return;
    pc.__mrReg = true;
    pcs.push(pc);
    log("RTCPeerConnection #" + pcs.length);
    pc.addEventListener("track", (ev) => { if (ev.track.kind === "audio") tapTrack(ev.track, "mixed"); });
  }
  const PC_METHODS = ["createOffer", "createAnswer", "setLocalDescription", "setRemoteDescription", "addTransceiver", "addTrack", "getStats", "getReceivers", "getSenders", "getTransceivers"];
  function wrapProto(proto) {
    if (!proto) return;
    for (const m of PC_METHODS) {
      const orig = proto[m];
      if (typeof orig !== "function" || orig.__mrWrapped) continue;
      const wrapped = function (...a) { registerPc(this); return orig.apply(this, a); };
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
  // Свой микрофон (sender) + страховка по receivers (только реально принимающие трансиверы).
  setInterval(() => {
    for (const pc of pcs) {
      try {
        for (const s of pc.getSenders()) {
          const t = s.track;
          if (t && t.kind === "audio" && t.readyState === "live" && !/screen|display|tab|system|вкладк|систем|экран/i.test(t.label)) tapTrack(t, "self");
        }
        for (const tr of pc.getTransceivers()) {
          const t = tr.receiver && tr.receiver.track;
          const dir = tr.currentDirection || tr.direction;
          if (t && t.kind === "audio" && t.readyState === "live" && /recv/.test(dir || "") && !tappedTracks.has(t.id)) tapTrack(t, "mixed");
        }
      } catch (_) {}
    }
  }, 2000);
  // END_BLOCK_PC_HOOKS

  // Вышли из звонка: pc.close() (без события) → опрос; смена/уход с пути звонка.
  const pcClosed = (x) => x.signalingState === "closed" || x.connectionState === "closed";
  setInterval(() => {
    if (!started) return;
    if (pcs.length && pcs.every(pcClosed)) endMeeting("left");
    else if (meetingRoom() !== currentRoom) endMeeting("room_change");
  }, 1500);
  window.addEventListener("pagehide", () => finalize("pagehide"));

  log("telemost-main готов; PC=" + !!OrigPC + " frame=" + (window.top === window ? "top" : "iframe") + " url=" + location.href.slice(0, 80));
})();
