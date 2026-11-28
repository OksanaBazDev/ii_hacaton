// Захват Dion через CDP против УЖЕ запущенного отладочного Chrome (порт 9223): обход CSP + впрыск
// clients/ktalk-extension/dion-main.js во все таргеты, зеркало консоли [mr-ktalk]. Путь бота.
// node tools/dion/cdp-autocap.mjs   (после старта — перезагрузи вкладку встречи)
import { attachCapture } from "../ktalk/cdp-core.mjs";

const PORT = process.env.DION_CDP_PORT || 9223;
attachCapture({ port: PORT, platform: "dion", log: (...a) => console.log(new Date().toISOString().slice(11, 23), ...a) })
  .then(() => console.log("[autocap] готов (dion)"))
  .catch((e) => { console.error("[autocap] ошибка:", e.message); process.exit(1); });
