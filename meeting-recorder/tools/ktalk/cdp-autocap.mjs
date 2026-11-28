// Диагностика/захват против УЖЕ запущенного отладочного Chrome (порт 9222): прицепляется ко всем
// таргетам, впрыскивает захват, зеркалит консоль [mr-ktalk]. Тонкая обёртка над cdp-core.mjs.
//
// node tools/ktalk/cdp-autocap.mjs

import { attachCapture } from "./cdp-core.mjs";

const PORT = process.env.KTALK_CDP_PORT || 9222;
const BROKER = process.env.KTALK_BROKER || "http://127.0.0.1:17340";

attachCapture({ port: PORT, broker: BROKER, log: (...a) => console.log(...a) })
  .then(() => console.log("[autocap] готов; заходи во встречу (во все фреймы инъекция + консоль зеркалится)"))
  .catch((e) => { console.error("[autocap] ошибка:", e.message); process.exit(1); });
