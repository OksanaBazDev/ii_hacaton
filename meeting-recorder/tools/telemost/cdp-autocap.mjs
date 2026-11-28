// Захват Телемоста через CDP против УЖЕ запущенного отладочного Chrome (порт 9224): впрыск
// clients/ktalk-extension/telemost-main.js во все таргеты, зеркало консоли [mr-ktalk]. Путь бота.
// node tools/telemost/cdp-autocap.mjs   (после старта — перезагрузи вкладку встречи)
import { attachCapture } from "../ktalk/cdp-core.mjs";

const PORT = process.env.TELEMOST_CDP_PORT || 9224;
attachCapture({ port: PORT, platform: "telemost", log: (...a) => console.log(new Date().toISOString().slice(11, 23), ...a) })
  .then(() => console.log("[autocap] готов (telemost)"))
  .catch((e) => { console.error("[autocap] ошибка:", e.message); process.exit(1); });
