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
    let dest = window.__mrAvatarDest;
    if (!dest || !dest.stream.getAudioTracks()[0] || dest.stream.getAudioTracks()[0].readyState === 'ended') {
      dest = ctx.createMediaStreamDestination();
    }
    window.__mrAvatarCtx = ctx;
    window.__mrAvatarDest = dest;
    const stream = new MediaStream([dest.stream.getAudioTracks()[0]]);
    if (constraints.video) {
      try {
        const videoOnly = await original({ ...constraints, audio: false });
        for (const track of videoOnly.getVideoTracks()) stream.addTrack(track);
      } catch (e) {
        console.warn('mic-inject: video track unavailable', e && e.message);
      }
    }
    window.__mrMicStream = stream;
    return stream;
  };
  window.__mrMicInjected = true;
})();
