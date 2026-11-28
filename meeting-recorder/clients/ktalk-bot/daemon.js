// START_MODULE_CONTRACT
//   PURPOSE: Управляемый bot-демон (Модель 2): ОДИН headless Chrome (один профиль/логин), по вкладке
//            на встречу; ВКС: Контур.Толк, Dion, Яндекс Телемост (платформа — по ссылке). Захват всех вкладок через
//            cdp-core. Контроль по HTTP: добавить/убрать встречу, список + живая стата (кто в комнате,
//            кто говорит), авто-выход когда все ушли. Dion: одна учётка = одна встреча одновременно.
//   SCOPE: launch Chrome, attachCapture, control-HTTP, открытие/закрытие вкладок, join+mute, leave-watch,
//          гостевой вход Dion по коду доступа (MR_GUEST_CODE) — без кук и без логина.
//   DEPENDS: ../../tools/ktalk/cdp-core.mjs, ./join.js, recorder (ingest по KTALK_BROKER).
//   LINKS: M-KT-BOT, docker/compose.linux.yml (внешний демон в контейнере bot).
//   Переменные: KTALK_BOT_CDP_PORT (9333), KTALK_DAEMON_PORT (17342), KTALK_DAEMON_BIND (127.0.0.1),
//   KTALK_BOT_PROFILE, CHROME_PATH, KTALK_BOT_MAX (8), KTALK_BROKER (http://127.0.0.1:17340),
//   MR_GUEST_CODE / AVATAR_GUEST_CODE (гостевой код Dion), MR_BOT_NAME (имя гостя), MR_BOT_MEETINGS
//   (ссылки через запятую/точку с запятой — открыть сразу при старте), MR_CHROME_NO_SANDBOX=1 (контейнер).
// END_MODULE_CONTRACT
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { attachCapture, platformOf, readInject } from "../../tools/ktalk/cdp-core.mjs";
import { buildDionGuestJoin } from "./join.js";
import { attachAvatar } from "./avatar-bridge.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const IS_WINDOWS = process.platform === "win32";

// Chrome по умолчанию: Windows — установленный Chrome; Linux/контейнер — chromium из дистрибутива.
function defaultChrome() {
  if (IS_WINDOWS) return "C:/Program Files/Google/Chrome/Application/chrome.exe";
  for (const p of ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable"]) {
    try { if (fs.existsSync(p)) return p; } catch (_) {}
  }
  return "/usr/bin/chromium";
}
const CHROME = process.env.CHROME_PATH || defaultChrome();
const GUEST_CODE = (process.env.MR_GUEST_CODE || process.env.AVATAR_GUEST_CODE || "").trim();
const GUEST = GUEST_CODE.length > 0;
const PROFILE = process.env.KTALK_BOT_PROFILE || path.resolve(__dirname, GUEST ? ".profile-guest" : ".profile");
const CDP_PORT = Number(process.env.KTALK_BOT_CDP_PORT || 9333);
const CTRL_PORT = Number(process.env.KTALK_DAEMON_PORT || 17342);
// 127.0.0.1 — как раньше (нативно); 0.0.0.0 — контейнер, чтобы recorder ходил по имени сервиса.
const CTRL_BIND = process.env.KTALK_DAEMON_BIND || "127.0.0.1";
const MAX = Number(process.env.KTALK_BOT_MAX || 8);
const BROKER = process.env.KTALK_BROKER || "http://127.0.0.1:17340";
const BOT_NAME = process.env.MR_BOT_NAME || "Ассистент";
// Тестовый стенд (smoke): разрешить ссылки, которые не похожи на ВКС (локальная страница гостевого входа).
const ALLOW_TEST_URLS = /^(1|true|yes|on)$/i.test(process.env.KTALK_ALLOW_INSECURE_TEST_URLS || "");
// Dion не пускает одну учётку на несколько встреч сразу.
const PLATFORM_MAX = { dion: 1 };
const URL_RE = {
  ktalk: /^https:\/\/[^/]*ktalk\.ru\//,
  // гостевая ссылка Dion: /event/<slug> (с showWeb) и экран входа гостя /auth/login/guest?slug=…&eventId=…
  dion: /^https:\/\/dion\.vc\/(event\/[^/?#]+|auth\/login\/guest)/,
  telemost: /^https:\/\/telemost(\.360)?\.yandex\.(ru|com)\/j\/\d+/,
  mtslink: /^https:\/\/([^/]+\.)?mts-link\.ru\/j\/[^/]+\/\d+(?:\/(?:stream-new|session|beforeevent)\/\d+)?/,
};
// MTS Link: публичный вебинар/встреча гостем с этим именем (микрофон и камера запрещены).
const MTSLINK_NAME = process.env.MR_BOT_NAME || "Ассистент";
// Телемост: бот заходит ГОСТЕМ под этим именем (куки Яндекс ID — это весь аккаунт, их не копируем).
const TELEMOST_NAME = process.env.MR_BOT_NAME || "Ассистент";

const meetings = new Map(); // id -> { url, platform, targetId, ws, call, startedMs }
let cap = null;
let chrome = null;
let stopping = false;

// Разделение join и регистрации: тяжёлая первая загрузка вебинара не отменяет уже созданную вкладку.
async function joinTask(id, call, platform) {
  try { await joinMute(call, id, platform); } catch (e) { console.log(`[daemon] ${id}: join: ${e.message}`); }
}

// START_BLOCK_CHROME_ARGS
// Контейнер пересоздали → в профиле остался SingletonLock от прошлого Chrome (hostname старого
// контейнера). Chromium считает профиль занятым другим хостом и молча выходит. Свой хост не трогаем:
// там Chrome сам разбирается с живостью pid.
function clearStaleProfileLocks(dir) {
  const lock = path.join(dir, "SingletonLock");
  let target = "";
  try { target = fs.readlinkSync(lock); } catch (_) { return false; }
  const dash = target.lastIndexOf("-");
  const host = dash > 0 ? target.slice(0, dash) : target;
  if (host === os.hostname()) return false; // тот же хост: решает сам Chrome
  for (const f of ["SingletonLock", "SingletonCookie", "SingletonSocket"]) {
    try { fs.rmSync(path.join(dir, f), { force: true, recursive: true }); } catch (_) {}
  }
  console.log(`[daemon] профиль ${dir}: снят устаревший SingletonLock (${host})`);
  return true;
}

// Аргументы Chrome: нативные и контейнерные (no-sandbox, малый /dev/shm) — один список.
function chromeArgs(extra = []) {
  const args = [
    `--remote-debugging-port=${CDP_PORT}`, "--remote-allow-origins=*",
    `--user-data-dir=${PROFILE}`, "--no-first-run", "--no-default-browser-check",
    "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", "--autoplay-policy=no-user-gesture-required",
    "--mute-audio",
    `--user-agent=Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36`, // не выводить звук встречи в систему; на захват (Web Audio) не влияет
    // Только изолированный Chrome бота: MTS запрещает blob-worklet; личный Chrome не затрагивается.
    "--disable-features=BlockInsecurePrivateNetworkRequests,ContentSecurityPolicy",
    "--disable-web-security",
    ...extra,
  ];
  // В контейнере нет прав на setuid-sandbox, а /dev/shm обычно 64 МБ.
  if (/^(1|true|yes|on)$/i.test(process.env.MR_CHROME_NO_SANDBOX || "") || process.env.MR_IN_CONTAINER === "1") {
    args.push("--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage");
  }
  if (process.env.MR_CHROME_ARGS) args.push(...process.env.MR_CHROME_ARGS.split(/\s+/).filter(Boolean));
  if (process.env.MR_FAKE_VIDEO) args.push(`--use-file-for-fake-video-capture=${process.env.MR_FAKE_VIDEO}`);
  args.push("--headless=new", "about:blank");
  return args;
}

function launchChrome() {
  return spawn(CHROME, chromeArgs(), { stdio: "ignore" });
}
// END_BLOCK_CHROME_ARGS

async function waitCdp(timeoutMs = 20000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try { if ((await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`)).ok) return; } catch (_) {}
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error("CDP не поднялся на :" + CDP_PORT);
}

// Отдельное debugger-соединение к конкретной вкладке (для join/mute/live/leave).
function connectTab(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let id = 1;
  const call = (m, p = {}) => new Promise((res, rej) => {
    const i = id++;
    const h = (e) => { const d = JSON.parse(e.data); if (d.id === i) { ws.removeEventListener("message", h); d.error ? rej(new Error(JSON.stringify(d.error))) : res(d.result); } };
    ws.addEventListener("message", h);
    ws.send(JSON.stringify({ id: i, method: m, params: p }));
    setTimeout(() => { ws.removeEventListener("message", h); rej(new Error("timeout " + m)); }, 8000);
  });
  return new Promise((res) => { ws.addEventListener("open", () => res({ ws, call })); });
}

async function waitTargetWs(targetId, timeoutMs = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json`)).json();
    const t = list.find((x) => x.id === targetId && x.webSocketDebuggerUrl);
    if (t) return t.webSocketDebuggerUrl;
    await new Promise((r) => setTimeout(r, 400));
  }
  return null;
}

const JOIN_KTALK = `(()=>{const vis=el=>el&&el.offsetParent!==null;const b=[...document.querySelectorAll("button,[role=button]")].filter(vis).find(x=>(x.innerText||"").trim().startsWith("Присоединиться"));if(b){b.click();return "join";}return "wait";})()`;
const MUTE_KTALK = `(()=>{const vis=el=>el&&el.offsetParent!==null;const off=[...document.querySelectorAll("button,[role=button]")].filter(vis).find(x=>/выключить микрофон/i.test((x.getAttribute("aria-label")||x.innerText||"")));if(off){off.click();return "muted";}return "off";})()`;

// Dion (профиль/куки): заглушка «Открыто в приложении» → «Открыть в браузере»; экран входа → «Войти…»
// (микрофон у бота запрещён правом сайта, поэтому кнопка — «Войти без микрофона»; мьютить нечего).
// Гостевой вход по коду — join.js (без кук и без логина).
const JOIN_DION = `(()=>{const vis=el=>el&&el.offsetParent!==null;const bs=[...document.querySelectorAll("button,[role=button]")].filter(vis);const t=x=>(x.innerText||"").trim();const web=bs.find(x=>t(x)==="Открыть в браузере");if(web){web.click();return "wait";}const b=bs.find(x=>/^Войти/.test(t(x)));if(b&&!b.disabled){b.click();return "join";}return "wait";})()`;

// Телемост (селекторы — github.com/Vexa-ai/vexa PR #1735, join/src/telemost/selectors.ts): оболочка /j/<id>
// → «Продолжить в браузере»; звонок — в same-origin iframe /private-join/<id>: имя гостя → «Подключиться».
// Микрофон/камера сайту запрещены правом, так что бот гарантированно немой.
const JOIN_TELEMOST = `(()=>{const docs=[document,...[...document.querySelectorAll("iframe")].map(f=>{try{return f.contentDocument}catch(e){return null}}).filter(Boolean)];
const vis=el=>el&&el.getClientRects().length>0;const q=s=>docs.flatMap(d=>[...d.querySelectorAll(s)]).filter(vis);
const byText=(re)=>q("button,[role=button]").find(b=>re.test((b.innerText||"").trim()));
const cont=q('[data-testid="meeting-continue-in-browser-continue"]')[0]||byText(/^(продолжить в браузере|continue in browser)$/i);if(cont){cont.click();return "wait";}
const ok=q('[data-testid="telemost-3-onboarding-confirm"],[data-testid="telemost-3-onboarding-close"]')[0];if(ok){ok.click();return "wait";}
const inp=q('input[data-testid="orb-textinput-input"],input[name="name"]')[0];
if(inp&&inp.value!==${JSON.stringify(TELEMOST_NAME)}){const W=inp.ownerDocument.defaultView;Object.getOwnPropertyDescriptor(W.HTMLInputElement.prototype,"value").set.call(inp,${JSON.stringify(TELEMOST_NAME)});inp.dispatchEvent(new W.Event("input",{bubbles:true}));return "wait";}
const j=q('[data-testid="enter-conference-button"]')[0]||byText(/^(подключиться|присоединиться|join)/i);if(j&&!j.disabled){j.click();return "join";}
return "wait";})()`;

const JOIN_MTSLINK = `(()=>{const vis=el=>el&&el.getClientRects().length>0;const bs=[...document.querySelectorAll("button,[role=button]")].filter(vis);const byText=re=>bs.find(b=>re.test((b.innerText||"").trim()));
const connect=byText(/^подключиться$/i);if(connect){connect.click();return "wait";}
const inp=[...document.querySelectorAll('input#name,input[name="name"]')].find(vis);
if(inp&&inp.value!==${JSON.stringify(MTSLINK_NAME)}){Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(inp,${JSON.stringify(MTSLINK_NAME)});inp.dispatchEvent(new Event("input",{bubbles:true}));inp.dispatchEvent(new Event("change",{bubbles:true}));return "wait";}
const join=byText(/^присоединиться$/i);if(join&&!join.disabled){join.click();return "join";}
return document.querySelector('[data-testid="vcsItem"]')?"joined":"wait";})()`;

// START_FUNCTION_joinMute
async function joinMute(call, label, platform) {
  await call("Runtime.enable").catch(() => {});
  // Гость по коду: имя + код + «Войти как гость»/«Войти». Куки и профиль не нужны.
  // platform === "test" — локальный стенд smoke (KTALK_ALLOW_INSECURE_TEST_URLS=1).
  if (GUEST && (platform === "dion" || platform === "test")) {
    const script = buildDionGuestJoin({ name: BOT_NAME, code: GUEST_CODE });
    let last = "";
    for (let i = 0; i < 45; i++) {
      const r = await call("Runtime.evaluate", { expression: script, returnByValue: true }).catch(() => null);
      let step = null;
      try { step = r && r.result && r.result.value ? JSON.parse(r.result.value) : null; } catch (_) {}
      if (step && step.action !== last) {
        // Код доступа в лог не попадает: только факт шага.
        console.log(`[daemon] ${label}: guest ${step.action}`);
        last = step.action;
      }
      if (step && (step.joined || step.action === "need_code")) break;
      await new Promise((r) => setTimeout(r, 1000));
    }
    if (process.env.MR_FAKE_VIDEO && !process.env.AVATAR_URL) {
      try {
        await call('Runtime.evaluate', { expression: `(()=>{const c=document.getElementById('btn-camera-off');if(c)c.click();return {cam:!!c}})()` }).catch(() => {});
        console.log('[daemon] static video: camera enabled');
      } catch (e) { console.log('[daemon] static video:', e && e.message); }
    }
    if (process.env.AVATAR_URL) {
      try {
        const dionCode = fs.readFileSync(path.resolve(__dirname, '..', 'ktalk-extension', 'dion-main.js'), 'utf8');
        await call('Runtime.evaluate', { expression: `window.__MR_INGEST_URL='ws://recorder:17340/ktalk/ingest/ws';\n${dionCode}` }).catch(() => {});
        await new Promise((r) => setTimeout(r, 800));
        const avatarCode = fs.readFileSync(path.resolve(__dirname, '..', 'ktalk-extension', 'avatar-inject.js'), 'utf8');
        await call('Runtime.evaluate', { expression: avatarCode }).catch(() => {});
        await call('Runtime.evaluate', { expression: 'window.__mrAvatarInit && window.__mrAvatarInit()' }).catch(() => {});
        const micCode = fs.readFileSync(path.resolve(__dirname, '..', 'ktalk-extension', 'mic-inject.js'), 'utf8');
        await call('Runtime.evaluate', { expression: micCode }).catch(() => {});
        await call('Runtime.evaluate', { expression: `(()=>{const c=document.getElementById('btn-camera-off');if(c)c.click();const m=document.getElementById('btn-microphone-off');if(m)m.click();return {cam:!!c,mic:!!m,micId:m&&m.id}})()` }).catch(() => {});
        await new Promise((r) => setTimeout(r, 1800));
        const capLike = {
          waitPageSession: async () => null,
          send: async (method, params) => call(method, params),
          evalOnPage: async (expression) => {
            const r = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
            return r && r.result ? r.result.value : null;
          },
        };
        await attachAvatar(capLike, process.env.AVATAR_URL);
        if (process.env.AVATAR_STREAM_URL) {
          try {
            const { targetId } = await cap.send('Target.createTarget', { url: process.env.AVATAR_STREAM_URL });
            const streamWs = await waitTargetWs(targetId);
            if (streamWs) {
              const tab = await connectTab(streamWs);
              await tab.call('Page.enable').catch(() => {});
              await tab.call('Emulation.setDeviceMetricsOverride', { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false }).catch(() => {});
              await cap.send('Target.activateTarget', { targetId }).catch(() => {});
              let busy = false;
              setInterval(async () => {
                if (busy) return;
                busy = true;
                try {
                  const shot = await tab.call('Page.captureScreenshot', { format: 'jpeg', quality: 60 });
                  if (shot && shot.data) {
                    await call('Runtime.evaluate', { expression: `window.__mrAvatarFrame(${JSON.stringify(shot.data)})` });
                  }
                } catch (_) {} finally { busy = false; }
              }, 120).unref?.();
              console.log('[daemon] avatar stream capture:', targetId.slice(0, 8));
            }
          } catch (e) { console.log('[daemon] stream capture:', e && e.message); }
        }
        let greeted = false;
        setInterval(async () => {
          if (greeted) return;
          try {
            const r = await call('Runtime.evaluate', {
              expression: `(()=>{const b=[...document.querySelectorAll('button')].find(x=>/^\d+$/.test((x.innerText||'').trim()));return b?Number((b.innerText||'').trim()):0})()`,
              returnByValue: true,
            });
            const count = r && r.result ? Number(r.result.value) : 0;
            if (count >= 2) {
              greeted = true;
              const agenda = [
                'Здравствуйте, коллеги. Я Руководитель.',
                'Рад вас видеть. Сегодня на повестке: метрики по вендорам до пятнадцатого декабря,',
                'витрина конкурентов, шортлист вендоров, переговоры и утверждение акции.',
                'Прошу отвечать по задачам в срок. Начинаем.'
              ].join(' ');
              await fetch(`${process.env.AVATAR_URL.replace(/\/+$/, '')}/api/speak`, {
                method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: agenda }),
              });
              console.log('[daemon] greeting on participant join');
            }
          } catch (_) {}
        }, 2000).unref?.();
        setInterval(async () => {
          try {
            await call('Runtime.evaluate', { expression: `(()=>{const b=document.getElementById('btn-microphone-off');if(b)b.click();return !!b})()` });
          } catch (_) {}
        }, 3000).unref?.();
      } catch (e) {
        console.log('[daemon] avatar:', e && e.message);
      }
    }
    return;
  }
  const join = { dion: JOIN_DION, telemost: JOIN_TELEMOST, mtslink: JOIN_MTSLINK }[platform] || JOIN_KTALK;
  for (let i = 0; i < 30; i++) {
    const r = await call("Runtime.evaluate", { expression: join, returnByValue: true }).catch(() => null);
    if (r && r.result && r.result.value === "join") { console.log(`[daemon] ${label}: join`); break; }
    await new Promise((r) => setTimeout(r, 1000));
  }
  if (platform !== "ktalk") return; // Dion/Телемост: микрофон запрещён правом сайта — мьютить нечего
  await new Promise((r) => setTimeout(r, 4000));
  await call("Runtime.evaluate", { expression: MUTE_KTALK, returnByValue: true }).catch(() => {});
}
// END_FUNCTION_joinMute

// Авторизация из браузера пользователя: расширение публикует куки ВКС в recorder (/auth/cookies),
// здесь они ставятся в Chrome бота перед каждой встречей — отдельный вход ботом не нужен; протухшая
// сессия бота заменяется живой. Нет кук (расширение не стоит) — остаётся то, что в профиле бота.
// Гостевой вход (MR_GUEST_CODE) куки не использует вовсе — на Linux DPAPI/расширения нет.
const SAMESITE = { no_restriction: "None", lax: "Lax", strict: "Strict" };
function toCdpCookie(c) {
  const out = { name: c.name, value: c.value, path: c.path || "/", secure: !!c.secure, httpOnly: !!c.httpOnly };
  if (SAMESITE[c.sameSite]) out.sameSite = SAMESITE[c.sameSite];
  if (!c.session && c.expirationDate) out.expires = c.expirationDate;
  // host-only кука задаётся через url (без domain), доменная — через domain (.dion.vc)
  if (c.hostOnly) out.url = `https://${c.domain}${out.path}`;
  else out.domain = c.domain;
  return out;
}
async function applyHostAuth(platform) {
  if (platform === "telemost") return; // гостем, без кук
  if (GUEST) return; // гость по коду: ни кук, ни DPAPI
  try {
    const r = await fetch(`${BROKER}/auth/cookies/${platform}`);
    if (!r.ok) { console.log(`[daemon] ${platform}: кук из браузера нет — профиль бота как есть`); return; }
    const { cookies } = await r.json();
    await cap.send("Storage.setCookies", { cookies: cookies.map(toCdpCookie) });
    console.log(`[daemon] ${platform}: авторизация из браузера пользователя (${cookies.length} кук)`);
  } catch (e) {
    console.log(`[daemon] ${platform}: не удалось взять куки из браузера: ${e.message}`);
  }
}

// Dion без showWeb=true уводит на «Открыто в приложении DION» (deeplink в десктоп-клиент).
function normalizeUrl(url, platform) {
  if (platform !== "dion") return url;
  const u = new URL(url);
  u.searchParams.set("showWeb", "true");
  return u.toString();
}

// Платформа ссылки; для smoke-стенда разрешаем локальную страницу (только с KTALK_ALLOW_INSECURE_TEST_URLS=1).
function meetingPlatform(url) {
  const known = ["dion", "telemost", "mtslink"].find((p) => URL_RE[p].test(url));
  if (known) return known;
  if (URL_RE.ktalk.test(url)) return "ktalk";
  if (ALLOW_TEST_URLS && /^https?:\/\//.test(url)) return "test";
  return platformOf(url);
}

// START_FUNCTION_openMeeting
function setupIngestRelay(pageWs) {
  let sock = null;
  let queue = [];
  const openSocket = () => {
    try { if (sock) sock.close(); } catch (_) {}
    sock = new WebSocket('ws://recorder:17340/ktalk/ingest/ws');
    sock.binaryType = 'arraybuffer';
    sock.addEventListener('open', () => { for (const d of queue.splice(0)) { try { sock.send(d); } catch (_) {} } });
    sock.addEventListener('error', () => console.log('[daemon] ingest WS error'));
    sock.addEventListener('close', () => { sock = null; });
  };
  pageWs.addEventListener('message', (ev) => {
    let m; try { m = JSON.parse(ev.data); } catch { return; }
    if (m.method !== 'Runtime.bindingCalled' || m.params.name !== '__mrIngestRelay') return;
    let p; try { p = JSON.parse(m.params.payload); } catch { return; }
    if (p.op === 'open') { queue = []; openSocket(); console.log('[daemon] ingest relay open'); return; }
    if (!sock) return;
    const data = p.op === 'bin' ? Buffer.from(String(p.data || ''), 'base64') : p.data;
    if (sock.readyState === 1) { try { sock.send(data); } catch (_) {} }
    else if (sock.readyState === 0) queue.push(data);
  });
}

async function openMeeting(rawUrl) {
  const platform = meetingPlatform(rawUrl);
  // Ссылка должна совпасть с шаблоном своей платформы (или быть тестовой при KTALK_ALLOW_INSECURE_TEST_URLS=1).
  const valid = platform === "test" ? ALLOW_TEST_URLS : !!(URL_RE[platform] && URL_RE[platform].test(rawUrl));
  if (!valid) {
    const e = new Error("нужна ссылка на встречу: Толк, Dion, Телемост или MTS Link");
    e.code = "bad_url";
    throw e;
  }
  const url = normalizeUrl(rawUrl, platform);
  if (meetings.size >= MAX) throw new Error(`лимит встреч ${MAX}`);
  const lim = PLATFORM_MAX[platform];
  if (lim && [...meetings.values()].filter((m) => m.platform === platform).length >= lim) {
    const e = new Error(`${platform}: бот уже на встрече (одна учётка — одна встреча)`);
    e.code = "busy";
    throw e;
  }
  // Сначала пустая вкладка: cdp-core успевает поставить UA/хуки/binding, и только потом навигация —
  // иначе первая загрузка встречи проходит без них.
  await applyHostAuth(platform);
  const { targetId } = await cap.send("Target.createTarget", { url: "about:blank" });
  const wsUrl = await waitTargetWs(targetId);
  if (!wsUrl) throw new Error("вкладка не поднялась");
  const { ws, call } = await connectTab(wsUrl);
  await new Promise((r) => setTimeout(r, 1000));
  setupIngestRelay(ws);
  await call("Runtime.enable").catch(() => {});
  await call("Runtime.addBinding", { name: "__mrIngestRelay" }).catch(() => {});
  await call("Page.addScriptToEvaluateOnNewDocument", { source: readInject(platform) }).catch(() => {});
  await call("Page.navigate", { url });
  const id = targetId.slice(0, 8).toLowerCase();
  meetings.set(id, { url, platform, targetId, ws, call, startedMs: Date.now() });
  joinTask(id, call, platform);
  console.log(`[daemon] + встреча ${id} ${url}`);
  return { id, platform };
}
// END_FUNCTION_openMeeting

async function closeMeeting(id, reason = "api") {
  const m = meetings.get(id);
  if (!m) return false;
  meetings.delete(id);
  try { await m.call("Page.navigate", { url: "about:blank" }); } catch (_) {} // триггерит bye
  await new Promise((r) => setTimeout(r, 1200));
  try { await cap.send("Target.closeTarget", { targetId: m.targetId }); } catch (_) {}
  try { m.ws.close(); } catch (_) {}
  console.log(`[daemon] - встреча ${id} (${reason})`);
  return true;
}

async function liveOf(m) {
  try {
    const r = await m.call("Runtime.evaluate", { expression: "JSON.stringify(window.__mrKtalkLive||null)", returnByValue: true });
    return r && r.result && r.result.value ? JSON.parse(r.result.value) : null;
  } catch (_) { return null; }
}

// Авто-выход: когда inject-main выставит __mrKtalkLeave (все участники ушли по presence) — закрываем вкладку.
function startLeaveWatch() {
  setInterval(async () => {
    for (const [id, m] of [...meetings]) {
      try {
        const r = await m.call("Runtime.evaluate", { expression: "window.__mrKtalkLeave===true", returnByValue: true });
        if (r && r.result && r.result.value === true) await closeMeeting(id, "все вышли");
      } catch (_) {}
    }
  }, 5000);
}

function readBody(req) {
  return new Promise((res) => { let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => res(b)); });
}

// START_FUNCTION_startControl
function startControl() {
  const srv = http.createServer(async (req, res) => {
    const send = (code, obj) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
    try {
      const url = new URL(req.url, "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/health") {
        return send(200, {
          ok: true, count: meetings.size, max: MAX,
          guest: GUEST, broker: BROKER, chrome: CHROME,
          profile: PROFILE, bind: `${CTRL_BIND}:${CTRL_PORT}`,
        });
      }
      if (req.method === "POST" && url.pathname === "/meetings") {
        const body = JSON.parse((await readBody(req)) || "{}");
        if (!body.url) return send(400, { error: "bad_url", message: "нужна ссылка на встречу: Толк, Dion, Телемост или MTS Link" });
        let opened;
        try { opened = await openMeeting(body.url); } catch (e) {
          if (e.code === "busy") return send(409, { error: "busy", message: e.message });
          if (e.code === "bad_url") return send(400, { error: "bad_url", message: e.message });
          throw e;
        }
        return send(201, { id: opened.id, url: body.url, platform: opened.platform });
      }
      if (req.method === "GET" && url.pathname === "/meetings") {
        const out = [];
        for (const [id, m] of meetings) out.push({ id, url: m.url, platform: m.platform, uptime_sec: Math.round((Date.now() - m.startedMs) / 1000), live: await liveOf(m) });
        return send(200, { meetings: out });
      }
      const mDel = url.pathname.match(/^\/meetings\/([a-z0-9]+)$/);
      if (req.method === "DELETE" && mDel) {
        const ok = await closeMeeting(mDel[1], "api");
        return send(ok ? 200 : 404, { ok });
      }
      send(404, { error: "not_found" });
    } catch (e) { send(500, { error: "daemon", message: String(e.message || e) }); }
  });
  srv.listen(CTRL_PORT, CTRL_BIND, () => console.log(`[daemon] control на http://${CTRL_BIND}:${CTRL_PORT}`));
}
// END_FUNCTION_startControl

async function shutdown() {
  if (stopping) return; stopping = true;
  console.log("[daemon] стоп — закрываю браузер");
  try { await cap.send("Browser.close"); } catch (_) {}
  try { cap && cap.close(); } catch (_) {}
  try { chrome && chrome.kill(); } catch (_) {}
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

// Ссылки из env: без API-запроса (unattended Linux-сервер) — открыть сразу после старта демона.
function meetingsFromEnv() {
  const raw = process.env.MR_BOT_MEETINGS || process.env.KTALK_BOT_MEETINGS || "";
  return raw.split(/[\s,;]+/).map((s) => s.trim()).filter((s) => /^https?:\/\//.test(s));
}

async function main() {
  console.log(`[daemon] запуск одного headless Chrome (гость по коду: ${GUEST ? "да" : "нет"})`);
  try { fs.mkdirSync(PROFILE, { recursive: true }); } catch (_) {}
  clearStaleProfileLocks(PROFILE);
  chrome = launchChrome();
  chrome.on("exit", () => { if (!stopping) { console.log("[daemon] Chrome вышел"); setTimeout(() => process.exit(1), 1500); } });
  await waitCdp();
  // BROKER важен и для relay: страница Dion не может сама открыть ws на recorder (CSP), WS держит node.
  cap = await attachCapture({ port: CDP_PORT, broker: BROKER, platform: "all", log: (...a) => console.log(...a) });
  // Бот Dion/Телемоста/MTS Link молчит гарантированно: сайтам запрещены микрофон/камера.
  for (const origin of ["https://dion.vc", "https://telemost.yandex.ru", "https://telemost.360.yandex.ru", "https://my.mts-link.ru"]) {
    for (const name of ["microphone", "camera"]) {
      await cap.send("Browser.setPermission", { permission: { name }, setting: "denied", origin }).catch((e) => console.log("[daemon] setPermission", origin, name, e.message));
    }
  }
  startLeaveWatch();
  startControl();
  for (const url of meetingsFromEnv()) {
    try {
      const { id } = await openMeeting(url);
      console.log(`[daemon] автозапуск из env: ${id} ${url}`);
    } catch (e) { console.log(`[daemon] автозапуск не удался (${url}): ${e.message}`); }
  }
  console.log("[daemon] готов. POST /meetings {url} — отправить бота; GET /meetings — стата; DELETE /meetings/:id — убрать.");
}

main().catch((e) => { console.error("[daemon] ошибка:", e.message); process.exit(1); });
