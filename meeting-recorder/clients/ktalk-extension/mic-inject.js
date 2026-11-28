// Synthesized microphone: Dion receives an audio track fed by avatar PCM,
// so the avatar can join a meeting without OBS/virtual audio devices.
(() => {
  if (window.__mrMicInjected) return;
  const md = navigator.mediaDevices;
  if (!md || !md.getUserMedia) return;
  const original = md.getUserMedia.bind(md);
  md.getUserMedia = async (constraints = {}) => {
    if (!constraints.audio) return original(constraints);
    try {
      if (window.__mrAvatarInit) await window.__mrAvatarInit();
    } catch (_) {}
    const ctx = window.__mrAvatarCtx || new (window.AudioContext || window.webkitAudioContext)();
    const dest = window.__mrAvatarDest || ctx.createMediaStreamDestination();
    window.__mrAvatarCtx = ctx;
    window.__mrAvatarDest = dest;
    const stream = new MediaStream([dest.stream.getAudioTracks()[0]]);
    window.__mrMicStream = stream;
    return stream;
  };
  window.__mrMicInjected = true;
})();
