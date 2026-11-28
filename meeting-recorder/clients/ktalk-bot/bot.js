// START_MODULE_CONTRACT
//   PURPOSE: Headless-бот (Модель 2): запускает Chrome с портом отладки, через CDP впрыскивает
//            тот же захват (tools/ktalk/cdp-core.mjs) во ВСЕ фреймы, заходит на встречу и молчит.
//   SCOPE: запуск Chrome (+durable профиль), attachCapture, авто-join, авто-mute, устойчивость/стоп.
//   DEPENDS: tools/ktalk/cdp-core.mjs (захват), clients/ktalk-extension/inject-main.js (код),
//            recorder (ingest 127.0.0.1:17340). НЕ зависит от --load-extension (Chrome 155 его игнорит).
//   LINKS: M-KT-BOT, docs/ktalk-integration-plan.xml#KT-3; механика — [[ktalk-solo-no-pc]]
//   Использование:
//     node bot.js --login [dion]          (headful; залогинься в Толк/Dion один раз, профиль сохранится)
//     node bot.js <ссылка-встречи>         (headless; молча заходит и захватывает)
//   ВАЖНО: захват включается только когда на встрече есть ЕЩЁ участники (Толк не создаёт
//   PeerConnection в одиночной встрече) — это нормально, бот пишет реальный разговор.
// END_MODULE_CONTRACT
import { spawn } from "node:child_process";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { attachCapture, platformOf, readInject } from "../../tools/ktalk/cdp-core.mjs";
import { buildDionGuestJoin } from "./join.js";
import { attachAvatar, restoreDionAuth } from "./avatar-bridge.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CHROME = process.env.CHROME_PATH || (process.platform === "win32" ? "C:/Program Files/Google/Chrome/Application/chrome.exe" : "/usr/bin/chromium");
const PROFILE = process.env.KTALK_BOT_PROFILE || path.resolve(__dirname, (process.env.MR_GUEST_CODE || process.env.AVATAR_GUEST_CODE) ? ".profile-guest" : process.env.AVATAR_URL ? ".profile-avatar" : ".profile");
// Гостевой вход Dion по коду доступа: только env, код не логируется и не пишется в файлы.
const GUEST_CODE = (process.env.MR_GUEST_CODE || process.env.AVATAR_GUEST_CODE || "").trim();
const BOT_NAME = process.env.MR_BOT_NAME || "Ассистент";
const PORT = Number(process.env.KTALK_BOT_CDP_PORT || 9333);
const BROKER = process.env.KTALK_BROKER || "http://127.0.0.1:17340";

const LOGIN = process.argv.includes("--login");
const MEETING_URL = process.argv.find((a) => a.startsWith("https://"));

function launchChrome(headless, url) {
  const args = [
    `--remote-debugging-port=${PORT}`,
    "--remote-allow-origins=*",
    `--user-data-dir=${PROFILE}`,          // durable auth: сессия Толка переживает перезапуск
    "--no-first-run",
    "--no-default-browser-check",
    "--use-fake-ui-for-media-stream",      // авто-grant mic без диалога (в headless UI нет)
    "--autoplay-policy=no-user-gesture-required",
    "--mute-audio",
    `--user-agent=Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36`,                        // не выводить звук встречи в систему; захват (Web Audio) не трогает
    "--disable-features=BlockInsecurePrivateNetworkRequests,ContentSecurityPolicy",
    "--disable-web-security",              // только изолированный профиль бота: MTS запрещает blob-worklet
    ...(/^(1|true|yes|on)$/i.test(process.env.MR_CHROME_NO_SANDBOX || "") || process.env.MR_IN_CONTAINER === "1"
      ? ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"] // контейнер: нет setuid-sandbox, малый /dev/shm
      : []),
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--force-webrtc-ip-handling-policy=default",
    "--disable-extensions",
    "--disable-component-extensions-with-background-pages",
    // никакой реальной камеры/микрофона: Chrome отдаёт наш файл-заглушку
    "--use-fake-device-for-media-stream",
    `--use-file-for-fake-video-capture=${path.join(__dirname, "assets", "avatar-loop.y4m")}`,
    `--use-file-for-fake-audio-capture=${path.join(__dirname, "assets", "silence.wav")}`,
  ];
  if (headless) args.push("--headless=new");
  args.push(url || "about:blank");
  return spawn(CHROME, args, { stdio: "ignore" });
}

async function waitCdp(timeoutMs = 20000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return true; } catch (_) {}
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error("CDP не поднялся на :" + PORT);
}

// Гостевой вход Dion по коду: имя + код + «Войти как гость»/«Войти» (тот же join.js, что у демона).
async function joinByGuestCode(cap) {
  const script = buildDionGuestJoin({ name: BOT_NAME, code: GUEST_CODE });
  let last = "";
  for (let i = 0; i < 45; i++) {
    const raw = await cap.evalOnPage(script).catch(() => null);
    let step = null; try { step = raw ? JSON.parse(raw) : null; } catch (_) {}
    if (step && step.action !== last) { console.log("[bot] гость:", step.action); last = step.action; }
    if (step && (step.joined || step.action === "need_code")) break;
    await new Promise((r) => setTimeout(r, 1000));
  }
}

// Предзаход → «Войти»/«Присоединиться» → при необходимости гостевая форма → мьют.
async function joinAndMute(cap) {
  if (GUEST_CODE && platformOf(MEETING_URL) === "dion") { await joinByGuestCode(cap); return; }
  for (let i = 0; i < 40; i++) {
    const r = await cap.evalOnPage(`(()=>{
      const vis=el=>el&&el.offsetParent!==null;
      const btns=[...document.querySelectorAll("button,[role=button]")].filter(vis);
      const guest=btns.find(b=>/войти как гость/i.test((b.innerText||"")));
      if(guest){
        const input=[...document.querySelectorAll("input")].find(i=>/имя/i.test(i.placeholder||i.getAttribute("aria-label")||""));
        if(input){
          const setter=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set;
          setter.call(input,${JSON.stringify(BOT_NAME)}); input.dispatchEvent(new Event("input",{bubbles:true}));
        }
        guest.click(); return "guest";
      }
      const codeInput=[...document.querySelectorAll("input")].find(i=>/код/i.test(i.placeholder||i.getAttribute('aria-label')||'')||/\*/.test(i.placeholder||''));
      if(codeInput && (window.__MR_GUEST_CODE||"") && codeInput.value!==window.__MR_GUEST_CODE){
        const setter=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set;
        setter.call(codeInput, window.__MR_GUEST_CODE); codeInput.dispatchEvent(new Event("input",{bubbles:true}));
      }
      const join=btns.find(b=>/^(войти|присоединиться)$/i.test((b.innerText||"").trim()));
      if(join){join.click();return "join";}
      return "wait";
    })()`).catch(() => "err");
    if (r === "join" || r === "guest") { console.log("[bot] нажал вход:", r); }
    await new Promise((r) => setTimeout(r, 1000));
    const done = await cap.evalOnPage(`(()=>!!document.querySelector("video")||/участник|подождите/i.test(document.body.innerText||""))()`).catch(() => false);
    if (done) break;
  }
  await new Promise((r) => setTimeout(r, 3000));
  const muted = await cap.evalOnPage(`(()=>{
    const vis=el=>el&&el.offsetParent!==null;
    const btns=[...document.querySelectorAll("button,[role=button]")].filter(vis);
    const off=btns.find(b=>/выключить микрофон/i.test((b.getAttribute("aria-label")||b.innerText||"")));
    if(off){off.click();return "muted";}
    return "already-off-or-not-found";
  })()`).catch(() => "err");
  console.log("[bot] микрофон:", muted);
}

async function runBot() {
  if (!MEETING_URL) { console.error("usage: node bot.js --login | node bot.js <https://…ktalk.ru/room>"); process.exit(2); }
  console.log("[bot] запуск headless Chrome, встреча:", MEETING_URL);
  const chrome = launchChrome(true, MEETING_URL);
  let stopping = false;

  const shutdown = async () => {
    if (stopping) return; stopping = true;
    console.log("[bot] graceful stop…");
    try { await cap.navigate("about:blank"); } catch (_) {}   // триггерит pagehide → bye (дослать хвост)
    await new Promise((r) => setTimeout(r, 1500));
    try { cap.close(); } catch (_) {}
    try { chrome.kill(); } catch (_) {}
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  chrome.on("exit", () => { if (!stopping) { console.log("[bot] Chrome вышел — код 1 (оркестратор перезапустит)"); process.exit(1); } });

  await waitCdp();
  const cap = await attachCapture({ port: PORT, broker: BROKER, platform: platformOf(MEETING_URL), log: (...a) => console.log(...a) });
  await cap.waitPageSession();
  // Гостевой вход по коду (MR_GUEST_CODE) — без кук/DPAPI: код кладём в страницу до навигации.
  if (process.env.AVATAR_URL || GUEST_CODE) {
    const sid = await cap.waitPageSession();
    if (!GUEST_CODE) await restoreDionAuth(cap);
    const guestPrelude = GUEST_CODE
      ? `window.__MR_GUEST_CODE=${JSON.stringify(GUEST_CODE)};\n`
      : "";
    // перезагружаем вкладку с гарантированной инъекцией (PC ловятся с самого начала)
    await cap.send("Page.addScriptToEvaluateOnNewDocument", { source: guestPrelude + readInject(platformOf(MEETING_URL)) }, sid).catch(() => {});
    await cap.navigate(MEETING_URL);
    await new Promise((r) => setTimeout(r, 6000));
  }
  await joinAndMute(cap);
  if (process.env.AVATAR_URL) {
    // включаем камеру/микрофон в UI ДО подмены треков: иначе Dion берёт реальные устройства
    try {
      const on = await cap.evalOnPage(`(()=>{const c=document.getElementById('btn-camera-off'); if(c)c.click(); const m=document.getElementById('btn-microphone-off'); if(m)m.click(); return {cam:!!c,mic:!!m}})()`);
      console.log("[avatar] камера/микрофон в UI:", JSON.stringify(on));
      await new Promise((r) => setTimeout(r, 1800));
    } catch (e) { console.error("[avatar] не включил камеру/микрофон:", e.message); }
    try { await attachAvatar(cap, process.env.AVATAR_URL); } catch (e) { console.error("[avatar] ошибка:", e.message); }
  }
  console.log("[bot] в встрече, молчу; захват идёт через CDP → ingest. Ctrl+C — выход.");
  // Авто-выход: когда ВСЕ участники покинут встречу (presence, не тишина/мьют) — inject-main
  // выставит window.__mrKtalkLeave. Пока есть хоть один человек — сидим.
  const leaveWatch = setInterval(async () => {
    if (stopping) { clearInterval(leaveWatch); return; }
    const leave = await cap.evalOnPage("window.__mrKtalkLeave===true").catch(() => false);
    if (leave) { clearInterval(leaveWatch); console.log("[bot] все вышли — покидаю встречу"); shutdown(); }
  }, 5000);
}

// Профиль один на все ВКС: логин в каждую — отдельным запуском (--login | --login dion).
const LOGIN_URLS = { ktalk: process.env.KTALK_SPACE || "https://your-company.ktalk.ru/", dion: "https://dion.vc/home" };

async function runLogin() {
  const platform = process.argv.includes("dion") ? "dion" : "ktalk";
  console.log("[bot] headful-логин", platform, "; профиль:", PROFILE);
  const chrome = launchChrome(false, LOGIN_URLS[platform]);
  console.log("[bot] залогинься в открытом окне и закрой его, когда закончишь.");
  chrome.on("exit", () => process.exit(0));
}

(LOGIN ? runLogin() : runBot()).catch((e) => { console.error("[bot] ошибка:", e.message); process.exit(1); });
