// START_MODULE_CONTRACT
//   PURPOSE: Оркестратор параллельных встреч: ОДИН headless Chrome (один профиль/логин) + по ВКЛАДКЕ
//            на встречу. Движок захвата (cdp-core) авто-цепляется ко всем вкладкам и пишет их разом.
//   SCOPE: запуск Chrome, attachCapture (общий), открытие вкладки на каждую ссылку, авто-join+mute,
//          watchdog вкладок, graceful stop.
//   DEPENDS: ../../tools/ktalk/cdp-core.mjs, recorder (ingest). Профиль логинится один раз (bot.js --login).
//   LINKS: M-KT-BOT, P9-932 (N встреч). Один профиль делится МЕЖДУ ВКЛАДКАМИ (не процессами).
//   Использование:
//     node orchestrator.js <url1> <url2> …          — встречи из argv
//     node orchestrator.js --file meetings.txt       — по ссылке на строку
//   Переменные: KTALK_BOT_MAX (лимит вкладок, по умолчанию 8), KTALK_BOT_PROFILE, KTALK_BOT_CDP_PORT.
// END_MODULE_CONTRACT
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { attachCapture } from "../../tools/ktalk/cdp-core.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CHROME = process.env.CHROME_PATH || "C:/Program Files/Google/Chrome/Application/chrome.exe";
const PROFILE = process.env.KTALK_BOT_PROFILE || path.resolve(__dirname, ".profile");
const PORT = Number(process.env.KTALK_BOT_CDP_PORT || 9333);
const MAX = Number(process.env.KTALK_BOT_MAX || 8);

function readUrls() {
  const fileIdx = process.argv.indexOf("--file");
  if (fileIdx !== -1 && process.argv[fileIdx + 1]) {
    return fs.readFileSync(process.argv[fileIdx + 1], "utf-8").split(/\r?\n/).map((s) => s.trim()).filter((s) => s.startsWith("https://"));
  }
  return process.argv.filter((a) => a.startsWith("https://"));
}

function launchChrome() {
  const args = [
    `--remote-debugging-port=${PORT}`, "--remote-allow-origins=*",
    `--user-data-dir=${PROFILE}`, "--no-first-run", "--no-default-browser-check",
    "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required",
    "--mute-audio", // не выводить звук встречи в систему; на захват (Web Audio) не влияет
    "--headless=new", "about:blank",
  ];
  return spawn(CHROME, args, { stdio: "ignore" });
}

async function waitCdp(timeoutMs = 20000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try { if ((await fetch(`http://127.0.0.1:${PORT}/json/version`)).ok) return; } catch (_) {}
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error("CDP не поднялся на :" + PORT);
}

// Присоединиться + заглушить микрофон в КОНКРЕТНОЙ вкладке (по её ws-эндпоинту).
async function joinTab(wsUrl, label) {
  const ws = new WebSocket(wsUrl);
  let id = 1;
  const call = (m, p = {}) => new Promise((res) => {
    const i = id++;
    const h = (e) => { const d = JSON.parse(e.data); if (d.id === i) { ws.removeEventListener("message", h); res(d.result); } };
    ws.addEventListener("message", h);
    ws.send(JSON.stringify({ id: i, method: m, params: p }));
  });
  await new Promise((r) => ws.addEventListener("open", r));
  await call("Runtime.enable");
  for (let i = 0; i < 30; i++) {
    const r = await call("Runtime.evaluate", { returnByValue: true, expression:
      `(()=>{const vis=el=>el&&el.offsetParent!==null;const b=[...document.querySelectorAll("button,[role=button]")].filter(vis).find(x=>(x.innerText||"").trim().startsWith("Присоединиться"));if(b){b.click();return "join";}return "wait";})()` });
    if (r.result && r.result.value === "join") { console.log(`[orch] ${label}: join`); break; }
    await new Promise((r) => setTimeout(r, 1000));
  }
  await new Promise((r) => setTimeout(r, 4000));
  await call("Runtime.evaluate", { returnByValue: true, expression:
    `(()=>{const vis=el=>el&&el.offsetParent!==null;const off=[...document.querySelectorAll("button,[role=button]")].filter(vis).find(x=>/выключить микрофон/i.test((x.getAttribute("aria-label")||x.innerText||"")));if(off){off.click();return "muted";}return "off";})()` });
  try { ws.close(); } catch (_) {}
}

async function openMeeting(cap, url) {
  const { targetId } = await cap.send("Target.createTarget", { url });
  // ждём, пока у вкладки появится ws-эндпоинт
  for (let i = 0; i < 20; i++) {
    const list = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
    const t = list.find((x) => x.id === targetId && x.webSocketDebuggerUrl);
    if (t) { await joinTab(t.webSocketDebuggerUrl, url.slice(-24)); return; }
    await new Promise((r) => setTimeout(r, 500));
  }
  console.log("[orch] не дождался вкладки для", url);
}

async function main() {
  const urls = readUrls();
  if (!urls.length) { console.error("usage: node orchestrator.js <url…> | --file meetings.txt"); process.exit(2); }
  const active = urls.slice(0, MAX);
  if (urls.length > MAX) console.warn(`[orch] ${urls.length} встреч > лимита ${MAX}; беру первые ${MAX} (ресурсы!).`);

  console.log(`[orch] один Chrome, ${active.length} вкладок (один профиль/логин)`);
  const chrome = launchChrome();
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return; stopping = true;
    console.log("[orch] стоп — закрываю браузер (вкладки пошлют bye)");
    try { await cap.send("Browser.close"); } catch (_) {}
    try { cap.close(); } catch (_) {}
    try { chrome.kill(); } catch (_) {}
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  chrome.on("exit", () => { if (!stopping) { console.log("[orch] Chrome вышел"); process.exit(1); } });

  await waitCdp();
  const cap = await attachCapture({ port: PORT, log: (...a) => console.log(...a) });
  for (const u of active) await openMeeting(cap, u);
  console.log(`[orch] поднято встреч: ${active.length}; молчу, пишу все. Ctrl+C — выход.`);
}

main().catch((e) => { console.error("[orch] ошибка:", e.message); process.exit(1); });
