// START_MODULE_CONTRACT
//   PURPOSE: ISOLATED-world мост MAIN ↔ service worker: (1) токен Толка → sw → брокер;
//            (2) релей ingest для Dion (страница не может сама ходить на ws://127.0.0.1: CSP + LNA) — кадры
//            MAIN → port "mr-ingest" → sw держит WS к ingest.
//   SCOPE: только релей сообщений __mrKtalk kind=token и __mrRelay {op: ping|open|text|bin|close}.
//   LINKS: M-KT-EXT, P9-905
// END_MODULE_CONTRACT
(() => {
  "use strict";
  let port = null;
  const b64 = (buf) => {
    const u8 = new Uint8Array(buf);
    let s = "";
    for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
    return btoa(s);
  };
  // MAIN мог стартовать раньше нас — объявляемся сами и отвечаем на его ping.
  const announce = () => window.postMessage({ __mrRelayReady: true }, location.origin);
  announce();
  // URL доверенного ворклета MTS: сайт запрещает blob:, расширение отдаёт свой локальный JS.
  window.postMessage({ __mrWorkletUrl: chrome.runtime.getURL("mtslink-worklet.js") }, location.origin);

  window.addEventListener("message", (ev) => {
    if (ev.source !== window) return;
    const d = ev.data;
    if (!d) return;
    if (d.__mrRelay === true) {
      try {
        if (d.op === "ping") { window.postMessage({ __mrWorkletUrl: chrome.runtime.getURL("mtslink-worklet.js") }, location.origin); return announce(); }
        if (d.op === "open") {
          if (port) try { port.disconnect(); } catch (_) {}
          port = chrome.runtime.connect({ name: "mr-ingest" });
          port.onDisconnect.addListener(() => { port = null; });
          return;
        }
        if (d.op === "close") {
          if (port) try { port.disconnect(); } catch (_) {}
          port = null;
          return;
        }
        if (!port) return;
        // chrome.runtime сериализует в JSON → бинарь как base64
        port.postMessage(d.op === "bin" ? { op: "bin", data: b64(d.data) } : { op: "text", data: d.data });
      } catch (_) {
        port = null; // контекст расширения перезагружен — следующий open переподключит
      }
      return;
    }
    if (d.__mrKtalk !== true || d.kind !== "token") return;
    try {
      chrome.runtime.sendMessage({
        kind: "token",
        session_token: d.session_token,
        expires_at_ms: d.expires_at_ms,
        space_url: d.space_url,
      });
    } catch (_) {
      // service worker мог заснуть — следующий тик publishToken повторит
    }
  });
})();
