// Avatar in-call: камера — кадры из отдельной вкладки Simli, микрофон — PCM голоса.
// Работает только на dion.vc (или в тестовом режиме).
(() => {
  if (window.__mrAvatar) return;
  const isDion = /(^|\.)dion\.vc$/.test(location.hostname) || location.hostname === 'dion.vc';
  if (!isDion && !window.__mrAvatarTest) return;
  window.__mrAvatar = true;

  const MR_AUDIO_ONLY = true;
  const pcs = window.__mrDionPcs || [];
  const Orig = window.RTCPeerConnection;
  if (!Orig) return;
  function Wrapped(...args) {
    const pc = new Orig(...args);
    pcs.push(pc);
    return pc;
  }
  Wrapped.prototype = Orig.prototype;
  window.RTCPeerConnection = Wrapped;
  window.webkitRTCPeerConnection = Wrapped;

  let canvas = null;
  let ctx2d = null;
  let videoTrack = null;
  let audioTrack = null;
  let audioCtx = null;
  let dest = null;
  let ready = false;
  let frames = 0;
  let lastBitmap = null;
  let diag = { stage: 'init', error: '', attached: false };

  function logDiag(stage, error) {
    diag.stage = stage;
    if (error) diag.error = String(error).slice(0, 300);
    console.log('[mr-avatar]', stage, diag.error || '');
  }

  function ensureCanvas() {
    if (canvas) return;
    canvas = document.createElement('canvas');
    canvas.width = 1024;
    canvas.height = 576;
    canvas.style.cssText = 'position:fixed;left:-2px;top:-2px;width:2px;height:2px;opacity:0.01;pointer-events:none;z-index:-1';
    document.documentElement.appendChild(canvas);
    ctx2d = canvas.getContext('2d');
    ctx2d.fillStyle = '#0b0d10';
    ctx2d.fillRect(0, 0, canvas.width, canvas.height);
    const stream = canvas.captureStream(15);
    videoTrack = stream.getVideoTracks()[0];
    // постоянное «дыхание»: перерисовываем последний кадр 12 раз/с, даже если новых нет
    setInterval(() => {
      if (!lastBitmap || !ctx2d) return;
      const t = Date.now();
      const s = 1.24 * (1 + 0.004 * Math.sin(t / 700));
      ctx2d.fillStyle = '#0b0d10';
      ctx2d.fillRect(0, 0, canvas.width, canvas.height);
      ctx2d.save();
      ctx2d.translate(canvas.width / 2 + canvas.width * 0.11, canvas.height / 2);
      ctx2d.scale(s, s);
      ctx2d.drawImage(lastBitmap, -canvas.width / 2, -canvas.height / 2, canvas.width, canvas.height);
      ctx2d.restore();
    }, 80);
  }

  function ensureAudio() {
    if (window.__mrAvatarCtx && window.__mrAvatarDest && window.__mrAvatarCtx.state !== 'closed') {
      audioCtx = window.__mrAvatarCtx;
      dest = window.__mrAvatarDest;
      const current = dest.stream.getAudioTracks()[0];
      if (current && current.readyState !== 'ended') { audioTrack = current; return; }
      dest = audioCtx.createMediaStreamDestination();
      window.__mrAvatarDest = dest;
      audioTrack = dest.stream.getAudioTracks()[0];
      audioTrack.enabled = false;
      return;
    }
    if (audioCtx && audioCtx.state !== 'closed' && audioTrack && audioTrack.readyState !== 'ended') return;
    try { if (audioCtx && audioCtx.state !== 'closed') audioCtx.close(); } catch (_) {}
    audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    dest = audioCtx.createMediaStreamDestination();
    window.__mrAvatarCtx = audioCtx;
    window.__mrAvatarDest = dest;
    audioTrack = dest.stream.getAudioTracks()[0];
    audioTrack.enabled = false;
  }

  function findSenderTrack(pc, kind) {
    const senders = pc.getSenders();
    const direct = senders.find((s) => s.track && s.track.kind === kind);
    if (direct) return direct;
    // берём только трансиверы, которые реально шлют (sendonly/sendrecv), иначе replaceTrack не даёт RTP
    const transceiver = pc.getTransceivers().find((t) => {
      const dir = t.direction || '';
      const sends = dir === 'sendonly' || dir === 'sendrecv';
      return sends && (t.receiver?.track?.kind === kind || t.sender?.track?.kind === kind);
    });
    return transceiver ? transceiver.sender : null;
  }

  function findPc() {
    const list = window.__mrDionPcs || pcs;
    const connected = list.filter((pc) => pc.connectionState === 'connected');
    const pool = connected.length ? connected : list;
    return pool.find((pc) => pc.getSenders().some((s) => s.track && s.track.kind === 'audio')) || pool[0];
  }

  async function attachTracks(force = false) {
    if (MR_AUDIO_ONLY) {
      ready = true;
      diag.attached = true;
      logDiag('audio-only', '');
      return;
    }
    if ((ready && !force) || !videoTrack || !audioTrack) return;
    const pc = findPc();
    if (!pc) throw new Error('нет RTCPeerConnection');
    const stream = new MediaStream([videoTrack, audioTrack]);
    const audioSender = findSenderTrack(pc, 'audio');
    if (audioSender) await audioSender.replaceTrack(audioTrack);
    else pc.addTrack(audioTrack, stream);
    const videoSenders = pc.getSenders().filter((s) => s.track && s.track.kind === 'video');
    if (videoSenders.length) { for (const sender of videoSenders) await sender.replaceTrack(videoTrack); }
    else pc.addTrack(videoTrack, stream);
    if (!ready) audioTrack.enabled = false;
    ready = true;
    diag.attached = true;
    logDiag('attached', '');
  }

  // Dion может перехватить камеру/микрофон после включения в UI — возвращаем свои треки
  window.__mrAvatarEnsure = async () => {
    if (!videoTrack || !audioTrack || !ready) return false;
    try { await attachTracks(true); return true } catch (_) { return false }
  };

  window.__mrAvatarInit = async () => {
    try {
      ensureCanvas();
      ensureAudio();
      await audioCtx.resume().catch(() => {});
      logDiag('ready', '');
      return { ok: true };
    } catch (e) {
      logDiag('init.failed', e && e.message);
      return { ok: false, error: diag.error };
    }
  };

  window.__mrAvatarFrame = async (b64) => {
    if (!ctx2d) return;
    try {
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const blob = new Blob([bytes], { type: 'image/jpeg' });
      const bitmap = await createImageBitmap(blob);
      lastBitmap?.close?.();
      lastBitmap = bitmap;
      frames++;
      if (!ready) await attachTracks();
    } catch (e) {
      if (!diag.frameError) { diag.frameError = String(e && e.message).slice(0, 200); logDiag('frame.failed', diag.frameError); }
    }
  };

  let photo = null;
  window.__mrAvatarPhoto = async (dataUrl) => {
    ensureCanvas();
    ensureAudio();
    photo = new Image();
    await new Promise((resolve, reject) => {
      photo.onload = resolve;
      photo.onerror = reject;
      photo.src = dataUrl;
    });
    ctx2d.drawImage(photo, 0, 0, canvas.width, canvas.height);
    frames++;
    await attachTracks();
    logDiag('photo', '');
    return { ok: true };
  };

  function pcmToFloat(b64) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const view = new DataView(bytes.buffer);
    const samples = new Float32Array(bytes.length / 2);
    for (let i = 0; i < samples.length; i++) samples[i] = view.getInt16(i * 2, true) / 32768;
    return samples;
  }

  let nextStart = 0;
  window.__mrAvatarPcm = (b64) => {
    if (!audioCtx) return;
    try {
      const samples = pcmToFloat(b64);
      const buffer = audioCtx.createBuffer(1, samples.length, 16000);
      buffer.copyToChannel(samples, 0);
      ensureAudio();
      const src = audioCtx.createBufferSource();
      src.buffer = buffer;
      src.connect(window.__mrAvatarDest || dest);
      const at = Math.max(audioCtx.currentTime + 0.03, nextStart);
      src.start(at);
      nextStart = at + buffer.duration;
      audioTrack.enabled = true;
      if (!ready) attachTracks().catch(() => {});
    } catch (e) {
      logDiag('pcm.failed', e.message);
    }
  };

  window.__mrAvatarSpeaking = (on) => {
    if (!audioTrack) return;
    if (on) audioTrack.enabled = true;
    else setTimeout(() => { if (audioCtx && nextStart <= audioCtx.currentTime + 0.05) audioTrack.enabled = false; }, 250);
  };

  window.__mrAvatarDiag = () => ({ ...diag, pcs: pcs.length, states: pcs.map((p) => p.connectionState), frames });
  window.__mrAvatarDebug = () => ({
    video: videoTrack ? { state: videoTrack.readyState, muted: videoTrack.muted } : null,
    audio: audioTrack ? { state: audioTrack.readyState, enabled: audioTrack.enabled } : null,
    frames,
    canvas: canvas ? { w: canvas.width, h: canvas.height } : null,
  });

  window.addEventListener('pagehide', () => { ready = false; });
})();
