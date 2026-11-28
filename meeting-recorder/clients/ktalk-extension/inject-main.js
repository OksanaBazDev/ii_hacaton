// START_MODULE_CONTRACT
//   PURPOSE: MAIN-world захват Контур.Толк (Jitsi): пер-трековый PCM + identity → WS ingest; публикация токена.
//   SCOPE: хуки RTCPeerConnection / RTCDataChannel / WebSocket; AudioWorklet PCM16; IdentityMap; кодек кадров.
//   DEPENDS: ingest WS (mr-ktalk /ktalk/ingest/ws), брокер токена (через bridge→sw).
//   LINKS: M-KT-EXT, P9-905/P9-910..P9-914; механика подтверждена tools/ktalk/ (AudioSourcesMap, presence).
//   СТАТУС: код готов, живая проверка — на встрече (P9-915). Загрузка: chrome://extensions → Load unpacked.
// END_MODULE_CONTRACT
(() => {
  "use strict";
  if (!/(^|\.)ktalk\.ru$/.test(location.hostname)) return; // демон впрыскивает все платформы во все вкладки
  if (window.__mrKtalkInjected) return;
  window.__mrKtalkInjected = true;

  const INGEST_URL = (typeof window.__MR_INGEST_URL === "string" && window.__MR_INGEST_URL) || "ws://127.0.0.1:17340/ktalk/ingest/ws";
  const SCHEMA_VERSION = "1.0";
  const SAMPLE_RATE = 48000;
  // Диагностика: в консоль И в window.__mrKtalkDiag (чтобы снять дамп без доступа к браузеру —
  // F12 → Console → `copy(window.__mrKtalkDiag.join("\n"))`).
  const DIAG = (window.__mrKtalkDiag = window.__mrKtalkDiag || []);
  const log = (...a) => {
    try {
      DIAG.push(new Date().toISOString().slice(11, 23) + " " + a.map(String).join(" "));
      if (DIAG.length > 1000) DIAG.shift();
    } catch (_) {}
    console.debug("[mr-ktalk]", ...a);
  };

  // --- состояние встречи ---
  let ws = null;
  let wsReady = false;
  const outbox = []; // буфер до открытия WS
  let nextTrackRef = 1;
  const trackRefById = new Map(); // track_id -> u8
  const ssrcOwner = new Map(); // ssrc -> endpointId (из AudioSourcesMap)
  const endpointInfo = new Map(); // endpointId -> { key, nick } (из presence)
  const sentParticipants = new Set(); // key, уже отправленные в participants
  const pcs = []; // все RTCPeerConnection (для getStats-реконсиляции)
  const tappedTracks = new Set(); // track_id уже захваченные
  const identified = new Set(); // track_id, которым уже отправлен track_identity
  const selfTapped = new Set(); // свои sender-дорожки
  const activeRemote = new Set(); // живые удалённые дорожки (справочно)
  let started = false;
  // presence-учёт участников (НЕ по звуку): кто реально в комнате. Выход/финал — только когда ВСЕ ушли.
  const peers = new Map();   // endpointId -> key (все присутствующие, включая себя)
  let ownKey = null;         // ключ своего аккаунта (исключаем из «других»)
  let sawOthers = false;     // были ли когда-либо другие участники
  let emptyTimer = null;     // пауза перед выводом «все ушли» (на случай реконнекта)
  let lastSpeakerKey = null; // текущий говорящий (для живой статы)
  let currentRoom = null;    // комната (воркспейс) текущей встречи — для детекта смены/выхода
  const EMPTY_GRACE_MS = 45000;

  function send(obj) {
    const data = JSON.stringify(obj);
    if (wsReady) ws.send(data);
    else outbox.push(data);
  }
  function sendBinary(buf) {
    if (wsReady) ws.send(buf);
    // аудио до открытия WS отбрасываем (хвост стартовой миллисекунды некритичен)
  }

  function openIngest() {
    if (ws) return;
    try {
      ws = new WebSocket(INGEST_URL);
      ws.binaryType = "arraybuffer";
      ws.onopen = () => {
        wsReady = true;
        log("ingest WS открыт");
        for (const m of outbox.splice(0)) ws.send(m);
      };
      ws.onclose = () => { wsReady = false; ws = null; };
      ws.onerror = (e) => log("ingest WS ошибка", e);
    } catch (e) {
      log("не удалось открыть ingest WS (mixed-content? recorder не запущен?)", e);
    }
  }

  // Комната (воркспейс) = первый сегмент пути. Под-маршруты внутри встречи игнорируем,
  // чтобы не рвать запись на сменах под-пути; меняется первый сегмент → другая встреча.
  function meetingRoom() {
    return location.pathname.split("/")[1] || "ktalk-meeting";
  }

  // Заголовок встречи: заголовок вкладки, но если это дженерик экрана входа — имя комнаты
  // (чтобы встречи различались не только по времени).
  function meetingTitle() {
    const t = (document.title || "").trim();
    if (!t || /подключение к встрече/i.test(t)) return currentRoom || meetingRoom();
    return t;
  }

  function ensureStarted() {
    if (started) return;
    started = true;
    currentRoom = meetingRoom();
    openIngest();
    send({
      type: "hello",
      schema_version: SCHEMA_VERSION,
      meeting_id: currentRoom,
      source: typeof window.__mrIngestRelay === "function" ? "bot" : "ext", // CDP-ретранслятор есть только у бота
      title: meetingTitle(),
      started_at: new Date().toISOString(),
      space_url: location.origin,
    });
    publishToken();
  }

  // --- кодек бинарного аудио-кадра (зеркало mr-ktalk ingest::AudioFrame) ---
  function encodeAudioFrame(trackRef, seq, tMs, sampleRate, int16) {
    const buf = new ArrayBuffer(19 + int16.length * 2);
    const dv = new DataView(buf);
    dv.setUint8(0, 0x01);
    dv.setUint8(1, trackRef);
    dv.setUint32(2, seq >>> 0, true);
    dv.setBigUint64(6, BigInt(tMs), true);
    dv.setUint8(14, 0); // codec = pcm16
    dv.setUint32(15, sampleRate >>> 0, true);
    let o = 19;
    for (let i = 0; i < int16.length; i++) { dv.setInt16(o, int16[i], true); o += 2; }
    return buf;
  }

  // --- AudioWorklet (inline через blob: в MAIN нет chrome.runtime.getURL) ---
  const WORKLET_SRC = `
    class PcmTap extends AudioWorkletProcessor {
      process(inputs) {
        const ch = inputs[0] && inputs[0][0];
        if (ch && ch.length) {
          const out = new Int16Array(ch.length);
          for (let i = 0; i < ch.length; i++) {
            let s = Math.max(-1, Math.min(1, ch[i]));
            out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
          }
          this.port.postMessage(out, [out.buffer]);
        }
        return true;
      }
    }
    registerProcessor('pcm-tap', PcmTap);
  `;
  let audioCtx = null;
  let workletReady = null;
  let mutedSink = null; // gain=0: ScriptProcessor обязан тянуться к destination, но без эха в колонки
  function ensureCtx() {
    if (audioCtx) return audioCtx;
    audioCtx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: SAMPLE_RATE });
    try { audioCtx.resume(); } catch (_) {}
    return audioCtx;
  }
  function ensureWorklet() {
    if (workletReady) return workletReady;
    ensureCtx();
    const url = URL.createObjectURL(new Blob([WORKLET_SRC], { type: "application/javascript" }));
    workletReady = audioCtx.audioWorklet.addModule(url);
    return workletReady;
  }
  function mutedDestination() {
    if (!mutedSink) { mutedSink = audioCtx.createGain(); mutedSink.gain.value = 0; mutedSink.connect(audioCtx.destination); }
    return mutedSink;
  }

  function trackRefFor(trackId) {
    let r = trackRefById.get(trackId);
    if (r == null) { r = nextTrackRef++ & 0xff; trackRefById.set(trackId, r); }
    return r;
  }

  // Вид входящей дорожки по её id: микс бриджа (mixedlabelaudio0) vs пер-спикерная (remote-audio-N).
  function trackKindOf(track) {
    return /mixed/i.test((track && track.id) || "") ? "mixed" : "per_speaker";
  }

  // Прицепить захват к аудио-дорожке. kind: "per_speaker" | "mixed" (входящие) | "self" (свой микрофон).
  async function tapTrack(track, kind) {
    if (!track || track.kind !== "audio") return;
    const trackId = track.id;
    if (tappedTracks.has(trackId)) return;
    tappedTracks.add(trackId);
    kind = kind || "per_speaker";
    ensureStarted();
    // track_add шлём СРАЗУ, до инициализации аудио-графа: даже если ворклет упадёт, сервер уже
    // знает о дорожке, а в логе видно, докуда дошли (track_add есть, аудио нет → проблема в графе).
    const ref = trackRefFor(trackId);
    send({ type: "track_add", track_ref: ref, track_id: trackId, participant_key: null, kind });
    log("track_add", trackId, "ref", ref, kind);
    let seq = 0;
    const emit = (int16) => sendBinary(encodeAudioFrame(ref, seq++, Math.round(performance.now()), SAMPLE_RATE, int16));
    const stream = new MediaStream([track]);
    try {
      await ensureWorklet();
      const srcNode = audioCtx.createMediaStreamSource(stream);
      const node = new AudioWorkletNode(audioCtx, "pcm-tap");
      node.port.onmessage = (ev) => emit(ev.data);
      srcNode.connect(node);
      log("tap через AudioWorklet", trackId);
    } catch (e) {
      // CSP/отказ ворклета → резерв на ScriptProcessor (устаревший, но всегда есть, без blob-модуля).
      log("worklet упал → резерв ScriptProcessor", trackId, String(e));
      try {
        ensureCtx();
        const srcNode = audioCtx.createMediaStreamSource(stream);
        const sp = audioCtx.createScriptProcessor(4096, 1, 1);
        sp.onaudioprocess = (ev) => {
          const ch = ev.inputBuffer.getChannelData(0);
          const out = new Int16Array(ch.length);
          for (let i = 0; i < ch.length; i++) { const s = Math.max(-1, Math.min(1, ch[i])); out[i] = s < 0 ? s * 0x8000 : s * 0x7fff; }
          emit(out);
        };
        srcNode.connect(sp);
        sp.connect(mutedDestination());
        log("tap через ScriptProcessor", trackId);
      } catch (e2) {
        log("tap полностью не удался", trackId, String(e2));
      }
    }
    // NB: выход/финал НЕ привязаны к звуку — молчание/мьют не считается уходом (решает presence ниже).
    if (kind === "per_speaker") activeRemote.add(trackId); // кандидаты для P2P-привязки (mixed не берём)
  }

  // Отправить bye (конец записи). Зовём ТОЛЬКО при реальном уходе пользователя: страница закрыта,
  // ушёл сам, смена комнаты. НЕ по тишине/мьюту и НЕ когда ушли другие (это лишь сигнал боту).
  function finalize(reason) {
    if (!started) return;
    send({ type: "bye", reason });
    started = false;
    log("finalize", reason);
  }

  // --- presence-учёт: кто в комнате, кто говорит; сигнал «все ушли» для бота/демона ---
  function readOwnKey() {
    if (ownKey) return ownKey;
    // Свой ключ участника Jitsi = ext_sub из OIDC-клеймов (совпадает с key в presence).
    try { ownKey = JSON.parse(localStorage.getItem("id_token_claims_obj")).ext_sub || null; } catch (_) {}
    if (!ownKey) { try { ownKey = (JSON.parse(localStorage.session).data || {}).key || null; } catch (_) {} }
    return ownKey;
  }
  function othersPresent() {
    readOwnKey();
    const keys = new Set();
    for (const k of peers.values()) if (k) keys.add(k);
    if (ownKey && keys.has(ownKey)) { keys.delete(ownKey); return keys.size; }
    // ключ свой неизвестен — считаем, что одна из записей это мы (минус один).
    return keys.size > 0 ? keys.size - 1 : 0;
  }
  function updateLive() {
    try {
      const parts = [];
      const seen = new Set();
      for (const [ep, k] of peers.entries()) {
        if (!k || k === ownKey || seen.has(k)) continue;
        seen.add(k);
        const info = endpointInfo.get(ep);
        parts.push({ key: k, name: info ? info.nick : k, speaking: k === lastSpeakerKey });
      }
      window.__mrKtalkLive = { others: parts.length, participants: parts, speaker: lastSpeakerKey, ts: Date.now() };
    } catch (_) {}
  }
  // Пересчёт после каждого изменения presence: сидим, пока есть хоть один другой участник.
  function onPresenceChange() {
    const others = othersPresent();
    updateLive();
    if (others > 0) {
      sawOthers = true;
      if (emptyTimer) { clearTimeout(emptyTimer); emptyTimer = null; }
    } else if (sawOthers && !emptyTimer) {
      // все ушли — ждём EMPTY_GRACE (вдруг кто-то переподключается), потом сигналим уход.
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

  // Полный сброс пер-встречных данных (НЕ трогает хуки RTCPeerConnection/WebSocket и ownKey).
  function resetMeetingState() {
    peers.clear();
    endpointInfo.clear();
    sentParticipants.clear();
    ssrcOwner.clear();
    tappedTracks.clear();
    identified.clear();
    selfTapped.clear();
    activeRemote.clear();
    trackRefById.clear();
    pcs.length = 0; // старые PC закрыты Толком при смене комнаты; новые поймают хуки
    nextTrackRef = 1;
    sawOthers = false;
    lastSpeakerKey = null;
    if (emptyTimer) { clearTimeout(emptyTimer); emptyTimer = null; }
    try { window.__mrKtalkLeave = false; } catch (_) {}
    try { window.__mrKtalkLive = { others: 0, participants: [], speaker: null, ts: Date.now() }; } catch (_) {}
  }

  // Смена воркспейса / выход из комнаты: финализируем текущую встречу (bye) и закрываем ingest-WS —
  // сервер рвёт сессию, следующая комната запишется как ОТДЕЛЬНАЯ встреча (новый hello на свежем WS).
  function endMeeting(reason) {
    finalize(reason);
    try { if (ws) ws.close(); } catch (_) {}
    ws = null;
    wsReady = false;
    outbox.length = 0;
    resetMeetingState();
  }

  // Watcher комнаты: пока идёт запись — следим за первым сегментом пути. Сменился (другая встреча
  // или выход на главную) → завершаем текущую сразу. Новая комната сама пришлёт hello (ensureStarted).
  setInterval(() => {
    if (!started) return;
    const room = meetingRoom();
    if (room !== currentRoom) {
      log("смена комнаты: " + currentRoom + " → " + room);
      endMeeting("room_change");
    }
  }, 1500);

  // Реконсиляция личности: track → ssrc (getStats) → owner (AudioSourcesMap) → key (presence).
  // Плюс захват своих sender-дорожек как self. Крутится, пока идентичность не доедет.
  async function reconcile() {
    for (const pc of pcs) {
      // свои аудио-дорожки (исходящие) → self
      try {
        for (const s of pc.getSenders ? pc.getSenders() : []) {
          if (s.track && s.track.kind === "audio" && !selfTapped.has(s.track.id)) {
            selfTapped.add(s.track.id);
            tapTrack(s.track, "self");
          }
        }
      } catch (_) {}
      // входящие аудио-дорожки участников → per_speaker. Снимаем прямо с receivers на случай,
      // если событие 'track' пришло до регистрации pc (поздний хук через getStats).
      try {
        for (const r of pc.getReceivers ? pc.getReceivers() : []) {
          if (r.track && r.track.kind === "audio" && r.track.readyState === "live" && !tappedTracks.has(r.track.id)) {
            tapTrack(r.track, trackKindOf(r.track));
          }
        }
      } catch (_) {}
      // входящие: сопоставить trackId↔ssrc и разрешить владельца
      let stats;
      try { stats = await pc.getStats(); } catch (_) { continue; }
      const trackToSsrc = new Map();
      stats.forEach((v) => {
        if (v.type === "inbound-rtp" && v.kind === "audio" && v.trackIdentifier && v.ssrc != null) {
          trackToSsrc.set(v.trackIdentifier, String(v.ssrc));
        }
      });
      for (const [trackId, ssrc] of trackToSsrc) {
        if (identified.has(trackId)) continue;
        const owner = ssrcOwner.get(ssrc);
        const info = owner && endpointInfo.get(owner);
        if (info && info.key) {
          identified.add(trackId);
          send({ type: "track_identity", track_id: trackId, participant_key: info.key });
          log("identity", trackId, "→", info.nick);
        }
      }
    }
    // Встреча вдвоём идёт P2P (мимо JVB) — AudioSourcesMap нет. Если собеседник ровно один и
    // неподписанная живая дорожка тоже одна — она его.
    const others = [...endpointInfo.entries()].filter(([, i]) => i.key && i.key !== readOwnKey());
    const othersKeys = new Set(others.map(([, i]) => i.key));
    const pending = [...activeRemote].filter((t) => !identified.has(t));
    if (othersKeys.size === 1 && pending.length === 1) {
      const info = others[0][1];
      identified.add(pending[0]);
      send({ type: "track_identity", track_id: pending[0], participant_key: info.key });
      log("identity (P2P, единственный собеседник)", pending[0], "→", info.nick);
    }
  }
  setInterval(() => { reconcile().catch(() => {}); }, 2000);

  // --- хук RTCPeerConnection ---
  // Толк берёт конструктор не из window (webrtc-adapter держит свою ссылку), поэтому Proxy на
  // конструкторе не срабатывал. Ловим ДВА способа: (1) Proxy на window-конструкторе,
  // (2) патч методов ПРОТОТИПА — их зовут на каждом экземпляре, какой бы ссылкой его ни создали.
  // registerPc идемпотентен (pc.__mrReg), так что двойной регистрации нет.
  const tapDc = (ch) => {
    try { ch.addEventListener("message", (e) => { if (typeof e.data === "string") onColibri(e.data); }); } catch (_) {}
  };
  function registerPc(pc) {
    if (!pc || pc.__mrReg) return;
    pc.__mrReg = true;
    pcs.push(pc);
    log("RTCPeerConnection зарегистрирован #" + pcs.length);
    try {
      pc.addEventListener("track", (ev) => { try { tapTrack(ev.track, trackKindOf(ev.track)); } catch (e) { log("tap fail", e); } });
      pc.addEventListener("datachannel", (e) => tapDc(e.channel)); // JVB data channel: AudioSourcesMap/DominantSpeaker
    } catch (e) { log("pc hook fail", e); }
  }
  const OrigPC = window.RTCPeerConnection;
  // getStats/getReceivers Jitsi зовёт ПОСТОЯННО (статистика) — через них регистрируем PC даже если
  // начальная negotiation прошла до того, как мы перебили адаптер (встреча один-на-один после коннекта).
  const PC_METHODS = ["createOffer", "createAnswer", "setLocalDescription", "setRemoteDescription", "addIceCandidate", "addTrack", "createDataChannel", "getStats", "getReceivers", "getSenders", "getTransceivers"];
  function wrapProto(proto) {
    if (!proto) return;
    for (const m of PC_METHODS) {
      const orig = proto[m];
      if (typeof orig !== "function" || orig.__mrWrapped) continue;
      const wrapped = function (...a) {
        registerPc(this);
        const r = orig.apply(this, a);
        if (m === "createDataChannel" && r) tapDc(r);
        return r;
      };
      wrapped.__mrWrapped = true;
      try { proto[m] = wrapped; } catch (_) {}
    }
  }
  function applyPcPatches() {
    const Cur = window.RTCPeerConnection;
    if (!Cur) return;
    // (1) конструктор: оборачиваем текущий (адаптер мог подменить window.RTCPeerConnection своим)
    if (!Cur.__mrProxy) {
      const P = new Proxy(Cur, {
        construct(target, args) { const pc = Reflect.construct(target, args); registerPc(pc); return pc; },
      });
      try { P.__mrProxy = true; } catch (_) {}
      try { window.RTCPeerConnection = P; } catch (_) {}
      try { window.webkitRTCPeerConnection = P; } catch (_) {}
    }
    // (2) прототип ТЕКУЩЕГО конструктора: ловит экземпляры в обход window (адаптер держит свою ссылку)
    wrapProto(Cur.prototype);
    wrapProto(window.RTCPeerConnection && window.RTCPeerConnection.prototype);
  }
  if (OrigPC) {
    applyPcPatches();
    // Адаптер Толка перезахватывает конструктор/методы ПОСЛЕ нас (content-script не всегда раньше
    // бандла). Повторяем патч, пока не поймаем первое соединение или не истекут 15с — каждый проход
    // снова оборачивает то, что адаптер успел перебить.
    let passes = 0;
    const repatch = setInterval(() => {
      applyPcPatches();
      if (++passes > 30 || pcs.length) clearInterval(repatch);
    }, 500);
    // Самопроверка: на 5-й секунде видно, стоит ли патч и поймали ли мы PC (для следующего дампа).
    setTimeout(() => {
      const p = window.RTCPeerConnection && window.RTCPeerConnection.prototype;
      log("проверка@5с pcs=" + pcs.length +
          " SRD=" + (p && p.setRemoteDescription && p.setRemoteDescription.__mrWrapped ? "wrapped" : "native") +
          " ctor=" + (window.RTCPeerConnection && window.RTCPeerConnection.__mrProxy ? "proxy" : "raw") +
          " iframes=" + document.querySelectorAll("iframe").length);
    }, 5000);
  }

  // Контр-приём к «чистой ссылке из iframe»: Толк может создать iframe, забрать из него
  // нетронутый contentWindow.RTCPeerConnection и удалить iframe (realm остаётся жив по ссылке,
  // но его нет ни в дереве фреймов, ни среди CDP-таргетов). Патчим RTCPeerConnection в realm
  // КАЖДОГО создаваемого iframe в момент вставки в DOM — до того, как приложение прочитает ссылку.
  function patchWin(win, where) {
    try {
      if (!win || win === window || win.__mrFramePatched) return;
      const FPC = win.RTCPeerConnection;
      if (!FPC) return;
      win.__mrFramePatched = true;
      log("патч realm iframe (" + where + ")");
      try {
        win.RTCPeerConnection = new Proxy(FPC, {
          construct(t, a) { const pc = Reflect.construct(t, a); registerPc(pc); return pc; },
        });
      } catch (_) {}
      wrapProto(FPC.prototype);
    } catch (e) { log("patchWin fail", String(e)); }
  }
  const _append = Node.prototype.appendChild;
  Node.prototype.appendChild = function (n) {
    const r = _append.call(this, n);
    try { if (n && n.tagName === "IFRAME") patchWin(n.contentWindow, "append"); } catch (_) {}
    return r;
  };
  const _insert = Node.prototype.insertBefore;
  Node.prototype.insertBefore = function (n, ref) {
    const r = _insert.call(this, n, ref);
    try { if (n && n.tagName === "IFRAME") patchWin(n.contentWindow, "insert"); } catch (_) {}
    return r;
  };
  // Подстраховка: периодически патчим realm ещё живущих в DOM iframe (на случай других путей вставки).
  setInterval(() => {
    try { for (const f of document.querySelectorAll("iframe")) patchWin(f.contentWindow, "scan"); } catch (_) {}
  }, 1000);

  function onColibri(text) {
    let msg; try { msg = JSON.parse(text); } catch { return; }
    switch (msg.colibriClass) {
      case "AudioSourcesMap":
        for (const m of msg.mappedSources || []) if (m.ssrc != null && m.owner) ssrcOwner.set(String(m.ssrc), m.owner);
        break;
      case "DominantSpeakerEndpointChangeEvent": {
        const ep = msg.dominantSpeakerEndpoint;
        const info = ep && endpointInfo.get(ep);
        lastSpeakerKey = info ? info.key : null;
        updateLive();
        send({ type: "event", t_ms: Math.round(performance.now()), kind: "dominant_speaker", participant_key: lastSpeakerKey });
        break;
      }
      default:
        break;
    }
  }

  // --- хук XMPP WebSocket (Proxy: сохраняет WebSocket.OPEN и пр.; presence → endpointId → {key,nick}) ---
  const OrigWS = window.WebSocket;
  window.WebSocket = new Proxy(OrigWS, {
    construct(target, args) {
      const sock = Reflect.construct(target, args);
      try {
        const u = String(args[0] || "");
        if (/xmpp|bosh|websocket|meet|jitsi/i.test(u)) {
          log("XMPP WebSocket перехвачен", u.slice(0, 60));
          sock.addEventListener("message", (e) => { try { if (typeof e.data === "string") onXmpp(e.data); } catch (_) {} });
        } else {
          log("WebSocket (не-XMPP)", u.slice(0, 60));
        }
      } catch (_) {}
      return sock;
    },
  });

  function onXmpp(xml) {
    // presence: resource(JID) = endpointId; jitsi_participant_user-info (JSON) = key + ФИО/пост/отдел.
    if (xml.indexOf("<presence") === -1) return;
    const from = /from="[^"]*\/([0-9a-f]{6,})"/i.exec(xml);
    const ep = from && from[1];
    if (!ep) return;

    // Уход участника: presence type="unavailable" — убираем из комнаты и пересчитываем (НЕ по звуку).
    if (/<presence[^>]*type="unavailable"/i.test(xml)) {
      peers.delete(ep);
      endpointInfo.delete(ep);
      log("presence ушёл", ep);
      onPresenceChange();
      return;
    }

    // Полный профиль из user-info (HTML-entity-кодирован): ФИО = Фамилия Имя Отчество.
    let key = null, fio = null, post = null, dept = null, surname = null;
    const ui = /user-info[^>]*>([^<]+)</i.exec(xml);
    if (ui) {
      try {
        const o = JSON.parse(ui[1].replace(/&quot;/g, '"').replace(/&amp;/g, "&"));
        key = o.key || null;
        surname = o.lastName || null;
        fio = [o.lastName, o.firstName, o.middleName].filter(Boolean).join(" ").trim() || null;
        post = o.post || null;
        dept = o.department || null;
      } catch (_) {}
    }
    if (!key) {
      const km = /&quot;key&quot;\s*:\s*&quot;([^&]+)&quot;|"key"\s*:\s*"([^"]+)"/.exec(xml);
      key = km ? km[1] || km[2] : null;
    }
    const nick = /<nick[^>]*>([^<]*)<\/nick>/i.exec(xml);
    // Гость: профиля (user-info/key) нет — всё равно участник (иначе бот сочтёт комнату пустой и уйдёт).
    // Ключ по endpoint, имя — введённый ник (без ника — служебный endpoint, не человек).
    if (!key) {
      if (!nick) return;
      key = "guest-" + ep;
    }
    const display = fio || (nick && nick[1].trim() ? nick[1].trim() : key.startsWith("guest-") ? "Гость" : key); // ФИО, иначе имя, иначе ключ

    endpointInfo.set(ep, { key, nick: display });
    peers.set(ep, key);
    onPresenceChange();
    if (!sentParticipants.has(key)) {
      sentParticipants.add(key);
      log("presence участник", display, key.slice(0, 8));
      ensureStarted();
      // email резолвим из API по key (в presence его нет); не блокируем — отправляем, как доедет.
      resolveEmail(surname, key).then((email) => {
        send({
          type: "participants",
          participants: [{ key, display_name: display, endpoint_id: ep, post, department: dept, email }],
        });
      });
    }
  }

  // key → email через /api/Users?query=<фамилия> (сам app так ходит; матч по key). Токен из localStorage.
  async function resolveEmail(surname, key) {
    try {
      const token = (JSON.parse(localStorage.session).data || {}).token;
      if (!token || !surname) return null;
      const r = await fetch(`/api/Users?query=${encodeURIComponent(surname)}&sessionToken=${token}`);
      if (!r.ok) return null;
      const j = await r.json();
      const list = Array.isArray(j) ? j : j.items || j.users || [];
      const hit = list.find((u) => u && u.key === key);
      return (hit && hit.email) || null;
    } catch (_) {
      return null;
    }
  }

  // --- публикация токена в брокер (через bridge → sw) ---
  function publishToken() {
    try {
      const raw = localStorage.getItem("session");
      if (!raw) return;
      const data = JSON.parse(raw).data || {};
      if (!data.token) return;
      window.postMessage(
        { __mrKtalk: true, kind: "token", session_token: data.token, expires_at_ms: Number(data.expiresAt) || 0, space_url: location.origin },
        location.origin
      );
    } catch (e) { log("token publish fail", e); }
  }
  setInterval(publishToken, 60000); // держим токен свежим в брокере

  // финализация bundle при уходе: beforeunload (закрытие) + pagehide (навигация/bfcache/SPA)
  window.addEventListener("beforeunload", () => finalize("unload"));
  window.addEventListener("pagehide", () => finalize("pagehide"));

  log("inject-main готов; хуки PC=" + !!OrigPC + " WS=" + !!OrigWS +
      " фрейм=" + (window.top === window ? "top" : "iframe") + " url=" + location.href.slice(0, 80));
})();
