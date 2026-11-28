// Панель ботов (Контур.Толк, Dion): отправить бота на встречу, список активных с живой статой (кто в комнате /
// кто говорит), остановить. Ходит в mr-api (/ktalk/*) напрямую по базовому URL из get_api_base.
"use strict";

const invoke = (cmd, args) =>
  window.__TAURI__ && window.__TAURI__.core ? window.__TAURI__.core.invoke(cmd, args) : Promise.reject("no tauri");

let base = "http://127.0.0.1:17340";
const $ = (id) => document.getElementById(id);
const setStatus = (s) => { $("status").textContent = s; };
const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
const shortUrl = (u) => { try { return new URL(u).pathname.replace(/^\//, "") || u; } catch { return u; } };

async function send() {
  const url = $("url").value.trim();
  if (!/^https:\/\/([^/]*ktalk\.ru\/|dion\.vc\/event\/|telemost(\.360)?\.yandex\.(ru|com)\/j\/|([^/]+\.)?mts-link\.ru\/j\/)/.test(url)) { setStatus("Нужна ссылка на встречу: Толк, Dion, Телемост или MTS Link"); return; }
  setStatus("Отправляю бота… (первый запуск поднимает браузер, ~10с)");
  $("send").disabled = true;
  try {
    const r = await fetch(`${base}/ktalk/bot`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ url }),
    });
    const j = await r.json().catch(() => ({}));
    if (r.ok) { setStatus("Бот отправлен."); $("url").value = ""; tick(); }
    else setStatus("Ошибка: " + (j.message || j.error || r.status));
  } catch (e) {
    setStatus("Не удалось — запущен ли recorder? " + e);
  } finally {
    $("send").disabled = false;
  }
}

const PLATFORM_NAME = { ktalk: "Толк", dion: "Dion", telemost: "Телемост", mtslink: "MTS Link" };

async function login(platform) {
  const name = PLATFORM_NAME[platform];
  setStatus(`Открываю окно входа (${name})…`);
  try {
    const r = await fetch(`${base}/ktalk/bot/login`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ platform }),
    });
    if (r.ok) setStatus(`Открылось окно ${name} — войди в аккаунт бота и закрой окно. Потом отправляй ботов.`);
    else setStatus("Не удалось открыть окно входа (" + r.status + ").");
  } catch (e) {
    setStatus("Не удалось — запущен ли recorder? " + e);
  }
}

async function stop(id) {
  try { await fetch(`${base}/ktalk/bot/${encodeURIComponent(id)}`, { method: "DELETE" }); tick(); } catch (_) {}
}

async function tick() {
  let data;
  try { data = await (await fetch(`${base}/ktalk/bots`)).json(); }
  catch { render(null); return; }
  render(data.meetings || []);
}

function render(meetings) {
  const el = $("list");
  if (meetings === null) { el.innerHTML = '<p class="status">Нет связи с recorder.</p>'; return; }
  if (!meetings.length) { el.innerHTML = '<p class="status">Активных ботов нет.</p>'; return; }
  el.innerHTML = "";
  for (const m of meetings) {
    const live = m.live || {};
    const parts = live.participants || [];
    const who = parts.length
      ? parts.map((p) => (p.speaking ? `<span class="ktalk-speaking">🔊 ${esc(p.name)}</span>` : esc(p.name))).join(", ")
      : "— пока никого";
    const card = document.createElement("div");
    card.className = "ktalk-card";
    card.innerHTML =
      `<div class="ktalk-row"><b>${esc(PLATFORM_NAME[m.platform] || "Толк")}: ${esc(shortUrl(m.url))}</b><button class="secondary" type="button">Стоп</button></div>` +
      `<div class="status">В комнате: ${live.others ?? 0} · идёт ${m.uptime_sec || 0}с</div>` +
      `<div class="status">${who}</div>`;
    card.querySelector("button").addEventListener("click", () => stop(m.id));
    el.appendChild(card);
  }
}

async function init() {
  try { base = await invoke("get_api_base"); } catch (_) {}
  $("send").addEventListener("click", send);
  $("login").addEventListener("click", () => login("ktalk"));
  $("login-dion").addEventListener("click", () => login("dion"));
  $("url").addEventListener("keydown", (e) => { if (e.key === "Enter") send(); });
  tick();
  setInterval(tick, 3000);
}

init();
