// Захват MTS Link против отладочного Chrome :9224 (тот же путь, что у бота).
// node tools/mtslink/cdp-autocap.mjs > .mtslink-autocap.log
import { attachCapture } from "../ktalk/cdp-core.mjs";
const PORT = process.env.MTSLINK_CDP_PORT || 9224;
attachCapture({ port: PORT, platform: "mtslink", log: (...a) => console.log(new Date().toISOString().slice(11, 23), ...a) })
  .then(() => console.log("[autocap] готов (mtslink); если вкладка уже открыта — перезагрузи её"))
  .catch((e) => { console.error("[autocap] ошибка:", e.message); process.exit(1); });
