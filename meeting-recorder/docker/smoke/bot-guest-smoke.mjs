// START_MODULE_CONTRACT
//   PURPOSE: Smoke бота БЕЗ Dion: поднимает локальную страницу гостевого входа (имя → код доступа) и
//            прогоняет РЕАЛЬНЫЙ clients/ktalk-bot/daemon.js: headless Chromium + CDP + join.js + control-HTTP.
//   SCOPE: запуск daemon.js с тестовыми env, POST /meetings, ожидание отчёта страницы, GET /health,
//          GET /meetings, DELETE /meetings/:id, корректная остановка. Без сети и без реальных кредов.
//   DEPENDS: node:http, ../../clients/ktalk-bot/daemon.js, chromium (CHROME_PATH).
//   LINKS: docker/README.md (проверки), clients/ktalk-bot/join.js.
//   Запуск: node docker/smoke/bot-guest-smoke.mjs   (в контейнере bot — docker/smoke смонтирован в /app/docker/smoke)
// END_MODULE_CONTRACT
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DAEMON = path.resolve(__dirname, "../../clients/ktalk-bot/daemon.js");
const TEST_NAME = process.env.SMOKE_BOT_NAME || "Ассистент-смоук";
const TEST_CODE = process.env.SMOKE_GUEST_CODE || "SMOKE-4242"; // фиктивный код, не реальные креды

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// START_BLOCK_TEST_PAGE
// Двухшаговый гостевой экран как у Dion: имя + «Войти как гость» → код доступа + «Присоединиться».
// Страница сама репортит введённые значения, поэтому проверка идёт по фактическому DOM-взаимодействию.
const PAGE = `<!doctype html><meta charset="utf-8"><title>Dion guest smoke</title>
<style>body{font-family:sans-serif;padding:24px}button,input{font-size:18px;margin:8px 0}</style>
<h1>Dion guest (smoke)</h1>
<input id="name" placeholder="Ваше имя" autocomplete="name">
<div><button id="asguest">Войти как гость</button></div>
<div id="codewrap" style="display:none">
  <input id="code" placeholder="Код доступа" autocomplete="one-time-code">
  <div><button id="join">Присоединиться</button></div>
</div>
<div id="room" style="display:none">вы во встрече</div>
<script>
const report = (o) => fetch('/report', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(o) });
document.getElementById('asguest').onclick = () => {
  document.getElementById('codewrap').style.display = 'block';
  report({ step: 'guest', name: document.getElementById('name').value });
};
document.getElementById('join').onclick = () => {
  document.getElementById('room').style.display = 'block';
  report({ step: 'join', name: document.getElementById('name').value, code: document.getElementById('code').value });
};
</script>`;
// END_BLOCK_TEST_PAGE

function startPageServer() {
  const seen = [];
  const srv = http.createServer((req, res) => {
    if (req.method === "POST" && req.url === "/report") {
      let b = "";
      req.on("data", (c) => (b += c));
      req.on("end", () => {
        try { seen.push(JSON.parse(b)); } catch (_) {}
        res.writeHead(204).end();
      });
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(PAGE);
  });
  return new Promise((resolve) => srv.listen(0, "127.0.0.1", () => resolve({ srv, seen, port: srv.address().port })));
}

async function freePort() {
  const srv = http.createServer();
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;
  await new Promise((r) => srv.close(r));
  return port;
}

async function waitJson(url, timeoutMs = 40000, predicate = (r) => r.ok) {
  const t0 = Date.now();
  let last = null;
  while (Date.now() - t0 < timeoutMs) {
    try {
      const r = await fetch(url);
      if (predicate(r)) return r;
      last = r;
    } catch (_) {}
    await sleep(500);
  }
  return last;
}

// START_FUNCTION_main
async function main() {
  if (!fs.existsSync(DAEMON)) throw new Error(`daemon.js не найден: ${DAEMON}`);
  const { srv, seen, port } = await startPageServer();
  const ctrlPort = await freePort();
  const cdpPort = await freePort();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "mr-bot-smoke-"));
  const page = `http://127.0.0.1:${port}/guest`;

  const env = {
    ...process.env,
    KTALK_ALLOW_INSECURE_TEST_URLS: "1",
    MR_GUEST_CODE: TEST_CODE,
    MR_BOT_NAME: TEST_NAME,
    KTALK_DAEMON_PORT: String(ctrlPort),
    KTALK_DAEMON_BIND: "127.0.0.1",
    KTALK_BOT_CDP_PORT: String(cdpPort),
    KTALK_BOT_PROFILE: profile,
    KTALK_BOT_MAX: "2",
    // ingest недоступен специально: страница тестовая, relay не включается.
    KTALK_BROKER: "http://127.0.0.1:9",
  };

  console.log(`[smoke] daemon: ${DAEMON}`);
  console.log(`[smoke] chrome: ${env.CHROME_PATH || "(default)"}; page: ${page}`);
  const child = spawn(process.execPath, [DAEMON], { env, stdio: ["ignore", "pipe", "pipe"] });
  const logs = [];
  const onLine = (buf) => {
    for (const line of buf.toString().split(/\r?\n/)) {
      if (!line.trim()) continue;
      logs.push(line);
      if (logs.length <= 40) console.log(`  [daemon] ${line}`);
    }
  };
  child.stdout.on("data", onLine);
  child.stderr.on("data", onLine);
  let exited = null;
  child.on("exit", (code, sig) => { exited = { code, sig }; });

  try {
    const health = await waitJson(`http://127.0.0.1:${ctrlPort}/health`);
    const h = health && health.ok ? await health.json() : null;
    check("daemon /health отвечает", !!h && h.ok === true, h ? `guest=${h.guest} chrome=${h.chrome}` : `logs: ${logs.slice(-3).join(" | ")}`);
    check("гостевой режим включён (MR_GUEST_CODE)", !!h && h.guest === true);

    const created = await fetch(`http://127.0.0.1:${ctrlPort}/meetings`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ url: page }),
    });
    const createdBody = await created.json().catch(() => ({}));
    check("POST /meetings принял тестовую страницу", created.status === 201, `HTTP ${created.status} ${JSON.stringify(createdBody)}`);

    // Ждём отчёт страницы: имя + код (доказательство, что join.js реально работал в DOM).
    const t0 = Date.now();
    while (Date.now() - t0 < 45000 && !seen.some((s) => s.step === "join")) await sleep(500);
    const guestStep = seen.find((s) => s.step === "guest");
    const joinStep = seen.find((s) => s.step === "join");
    check("нажата «Войти как гость»", !!guestStep, guestStep ? `name="${guestStep.name}"` : "");
    check("заполнено имя", !!guestStep && guestStep.name === TEST_NAME, guestStep ? `"${guestStep.name}"` : "");
    check("введён код доступа и нажато «Присоединиться»", !!joinStep,
      joinStep ? `name="${joinStep.name}" code=${joinStep.code === TEST_CODE ? "(совпал)" : "(НЕ совпал)"}` : `seen=${JSON.stringify(seen)}`);
    check("код доступа совпал с env", !!joinStep && joinStep.code === TEST_CODE);

    const list = await (await fetch(`http://127.0.0.1:${ctrlPort}/meetings`)).json();
    check("GET /meetings показывает встречу", Array.isArray(list.meetings) && list.meetings.length === 1,
      JSON.stringify(list.meetings && list.meetings.map((m) => ({ platform: m.platform, url: m.url }))));

    if (list.meetings && list.meetings[0]) {
      const del = await fetch(`http://127.0.0.1:${ctrlPort}/meetings/${list.meetings[0].id}`, { method: "DELETE" });
      check("DELETE /meetings/:id", del.ok === true, `HTTP ${del.status}`);
      const after = await (await fetch(`http://127.0.0.1:${ctrlPort}/meetings`)).json();
      check("встреча закрыта", Array.isArray(after.meetings) && after.meetings.length === 0);
    }
    check("daemon не упал во время проверки", exited === null, exited ? JSON.stringify(exited) : "");
  } finally {
    try { child.kill("SIGTERM"); } catch (_) {}
    await sleep(2500);
    if (exited === null) { try { child.kill("SIGKILL"); } catch (_) {} }
    srv.close();
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch (_) {}
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n[smoke] ${results.length - failed.length}/${results.length} проверок прошло`);
  if (failed.length) {
    console.log("[smoke] FAIL:", failed.map((f) => f.name).join("; "));
    process.exit(1);
  }
  console.log("[smoke] OK: headless Chromium + CDP + гостевой вход по коду работают");
}
// END_FUNCTION_main

main().catch((e) => { console.error("[smoke] ошибка:", e.message); process.exit(2); });
