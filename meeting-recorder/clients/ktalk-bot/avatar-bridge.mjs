import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

const VAULT = "C:\\Users\\IKotelnikov\\Desktop\\Projects\\meeting-recorder\\data\\auth\\dion.cookies.enc";
const RENDERER = process.env.AVATAR_RENDERER || "http://127.0.0.1:8780";

export async function restoreDionAuth(cap) {
  try {
    let raw = process.env.AVATAR_COOKIES || "";
    if (!raw) {
      const ps = `Add-Type -AssemblyName System.Security;
$b=[IO.File]::ReadAllBytes('${VAULT}');
$d=[Security.Cryptography.ProtectedData]::Unprotect($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser);
[Console]::Out.Write([Text.Encoding]::UTF8.GetString($d))`;
      raw = execFileSync("powershell.exe", ["-NoProfile", "-Command", ps], { encoding: "utf8" });
    }
    const parsed = JSON.parse(raw);
    const cookies = (parsed.cookies || []).map((c) => ({
      name: c.name, value: c.value, domain: c.domain, path: c.path || "/",
      secure: Boolean(c.secure), httpOnly: Boolean(c.httpOnly),
      sameSite: c.sameSite === "no_restriction" ? "None" : c.sameSite === "lax" ? "Lax" : "Strict",
      expires: c.session ? -1 : c.expires,
    }));
    if (cookies.length) await cap.send("Storage.setCookies", { cookies });
    console.log("[avatar] cookies Dion восстановлены:", cookies.length);
  } catch (e) {
    console.log("[avatar] cookies не восстановлены:", e.message);
  }
}

// Камера/микрофон бота = аватар: кадры из локального рендерера Simli, голос через PCM.
export async function attachAvatar(cap, avatarUrl) {
  const base = avatarUrl.replace(/\/+$/, "");
  const log = (...a) => console.log("[avatar]", ...a);

  const meetingSid = await cap.waitPageSession();
  const init = await cap.send("Runtime.evaluate", {
    expression: "window.__mrAvatarInit().then(x=>JSON.stringify(x))",
    awaitPromise: true, returnByValue: true,
  }, meetingSid, 30000);
  let initValue = init.result && init.result.value;
  try { initValue = typeof initValue === "string" ? JSON.parse(initValue) : initValue; } catch (_) {}
  if (!initValue || !initValue.ok) {
    log("страница звонка не готова:", (initValue && initValue.error) || JSON.stringify(init.exceptionDetails || init));
    return;
  }

  // стартовый кадр-фолбэк
  try {
    const photo = await fetch(`${base}/media/avatar_16x9.png`).then((r) => r.arrayBuffer());
    const dataUrl = `data:image/png;base64,${Buffer.from(photo).toString("base64")}`;
    await cap.send("Runtime.evaluate", {
      expression: `window.__mrAvatarPhoto(${JSON.stringify(dataUrl)}).then(x=>JSON.stringify(x))`,
      awaitPromise: true, returnByValue: true,
    }, meetingSid, 30000);
    log("кадр-фолбэк поставлен");
  } catch (e) {
    log("кадр-фолбэк не поставлен:", e.message);
  }

  // рендерер Simli (отдельный Chrome)
  try {
    const started = await fetch(`${RENDERER}/start`, { method: "POST" }).then((r) => r.json());
    log("рендерер:", JSON.stringify(started));
  } catch (e) {
    log("рендерер недоступен:", e.message);
  }

  let pumping = false;
  let frames = 0;
  if (!process.env.AVATAR_STREAM_URL) setInterval(async () => {
    if (pumping) return;
    pumping = true;
    try {
      const r = await fetch(`${RENDERER}/frame.jpg`, { cache: "no-store" });
      if (r.status === 200) {
        const buf = Buffer.from(await r.arrayBuffer());
        // чёрный/idle-кадр Simli маленький по размеру — не затираем последний живой кадр
        if (buf.length > 5000) {
          frames++;
          await cap.evalOnPage(`window.__mrAvatarFrame(${JSON.stringify(buf.toString("base64"))})`);
        }
      }
    } catch (_) {
    } finally {
      pumping = false;
    }
  }, 100).unref?.();

  const wsUrl = base.replace(/^http/, "ws") + "/ws";
  const connect = () => {
    const ws = new WebSocket(wsUrl);
    ws.addEventListener("open", () => log("WS голоса открыт"));
    ws.addEventListener("message", async (ev) => {
      let m;
      try { m = JSON.parse(ev.data); } catch { return; }
      if (m.type === "pcm" && m.data) {
        await cap.evalOnPage(`window.__mrAvatarPcm && window.__mrAvatarPcm(${JSON.stringify(m.data)})`).catch(() => {});
      } else if (m.type === "utterance_start") {
        await cap.evalOnPage("window.__mrAvatarSpeaking && window.__mrAvatarSpeaking(true)").catch(() => {});
      } else if (m.type === "turn_end" || m.type === "stop") {
        await cap.evalOnPage("window.__mrAvatarSpeaking && window.__mrAvatarSpeaking(false)").catch(() => {});
      }
    });
    ws.addEventListener("close", () => setTimeout(connect, 1500));
    ws.addEventListener("error", () => {});
  };
  connect();

  // Dion может вернуть реальную камеру/микрофон — раз в 2 с возвращаем треки аватара
  setInterval(async () => {
    try { await cap.evalOnPage("window.__mrAvatarEnsure && window.__mrAvatarEnsure()") } catch (_) {}
  }, 2000).unref?.();

  setInterval(async () => {
    const d = await cap.evalOnPage("JSON.stringify({diag:window.__mrAvatarDiag(),debug:window.__mrAvatarDebug?window.__mrAvatarDebug():null})").catch(() => null);
    if (d) log("состояние:", String(d).slice(0, 180), "frames-from-renderer:", frames);
  }, 20000).unref?.();
}
