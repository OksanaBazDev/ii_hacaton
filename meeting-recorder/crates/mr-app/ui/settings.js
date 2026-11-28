function tauriInvoke(cmd, args = {}) {
  if (window.__TAURI__?.core?.invoke) {
    return window.__TAURI__.core.invoke(cmd, args);
  }
  throw new Error(
    "Откройте настройки из приложения Meeting Recorder (Tauri), а не в браузере."
  );
}

function setNested(obj, path, value) {
  const parts = path.split(".");
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    cur[parts[i]] = cur[parts[i]] || {};
    cur = cur[parts[i]];
  }
  cur[parts[parts.length - 1]] = value;
}

function clearSaveStatus() {
  const el = document.getElementById("save-status");
  el.textContent = "";
  el.className = "status";
}

function fillForm(cfg) {
  document.getElementById("meetings_dir").value = cfg.storage?.meetings_dir || "";
  document.getElementById("vault_subfolder").value = cfg.obsidian?.vault_subfolder || "";
  document.getElementById("detection_enabled").checked = !!cfg.detection?.enabled;
  document.getElementById("mic_threshold").value = cfg.detection?.mic_active_threshold_sec ?? 5;
  document.getElementById("auto_start").checked = !!cfg.detection?.auto_start;
  document.getElementById("auto_delay").value = cfg.detection?.auto_start_delay_sec ?? 5;
  document.getElementById("model_variant").value = cfg.stt?.model_variant || "gigaam-v3-e2e-rnnt";
  document.getElementById("llm_enabled").checked = !!cfg.llm?.enabled;
  document.getElementById("llm_base_url").value = cfg.llm?.base_url || "";
  document.getElementById("llm_model").value = cfg.llm?.model || "";
  const keyInput = document.getElementById("llm_api_key");
  keyInput.value = "";
  keyInput.placeholder = cfg.llm?.has_api_key
    ? "•••••••• (оставьте пустым, чтобы не менять)"
    : "sk-… (обязателен для проверки)";
  document.getElementById("llm_use_system_certs").checked =
    cfg.llm?.tls?.use_system_certs !== false;
  document.getElementById("llm_insecure_skip").checked =
    !!cfg.llm?.tls?.insecure_skip_verify;
  document.getElementById("llm_ca_path").value = cfg.llm?.tls?.ca_cert_path || "";
  document.getElementById("templates_dir").textContent = cfg.storage?.templates_dir || "";
  document.getElementById("consent_enabled").checked = !!cfg.consent?.enabled;
  document.getElementById("consent_text").value = cfg.consent?.copy_to_clipboard_text || "";
}

function collectPatch() {
  const patch = {};
  setNested(patch, "storage.meetings_dir", document.getElementById("meetings_dir").value);
  setNested(patch, "obsidian.vault_subfolder", document.getElementById("vault_subfolder").value);
  setNested(patch, "detection.enabled", document.getElementById("detection_enabled").checked);
  setNested(
    patch,
    "detection.mic_active_threshold_sec",
    Number(document.getElementById("mic_threshold").value)
  );
  setNested(patch, "detection.auto_start", document.getElementById("auto_start").checked);
  setNested(
    patch,
    "detection.auto_start_delay_sec",
    Number(document.getElementById("auto_delay").value)
  );
  setNested(patch, "stt.model_variant", document.getElementById("model_variant").value);
  setNested(patch, "llm.enabled", document.getElementById("llm_enabled").checked);
  setNested(patch, "llm.base_url", document.getElementById("llm_base_url").value.trim());
  setNested(patch, "llm.model", document.getElementById("llm_model").value.trim());
  const apiKey = document.getElementById("llm_api_key").value.trim();
  if (apiKey) {
    setNested(patch, "llm.api_key", apiKey);
  }
  setNested(
    patch,
    "llm.tls.use_system_certs",
    document.getElementById("llm_use_system_certs").checked
  );
  setNested(
    patch,
    "llm.tls.insecure_skip_verify",
    document.getElementById("llm_insecure_skip").checked
  );
  const caPath = document.getElementById("llm_ca_path").value.trim();
  setNested(patch, "llm.tls.ca_cert_path", caPath || null);
  setNested(patch, "consent.enabled", document.getElementById("consent_enabled").checked);
  setNested(
    patch,
    "consent.copy_to_clipboard_text",
    document.getElementById("consent_text").value
  );
  return patch;
}

function collectLlmTestParams() {
  const apiKey = document.getElementById("llm_api_key").value.trim();
  return {
    baseUrl: document.getElementById("llm_base_url").value.trim() || null,
    apiKey: apiKey || null,
    model: document.getElementById("llm_model").value.trim() || null,
    tls: {
      use_system_certs: document.getElementById("llm_use_system_certs").checked,
      insecure_skip_verify: document.getElementById("llm_insecure_skip").checked,
      ca_cert_path: document.getElementById("llm_ca_path").value.trim() || null,
    },
  };
}

function dot(on) {
  return `<span class="services-dot ${on ? "on" : "off"}"></span>`;
}

function renderServicesStatus(s) {
  const el = document.getElementById("services-summary");
  if (!s) {
    el.innerHTML = '<div class="services-line">Не удалось получить статус служб.</div>';
    return;
  }
  const apiLine = s.api_online
    ? `${dot(true)}<strong>API</strong> <code>${s.api_url}</code> — работает`
    : `${dot(false)}<strong>API</strong> <code>${s.api_url}</code> — недоступен${s.api_error ? ` (${escapeHtml(s.api_error)})` : ""}`;
  let workerExtra = "";
  if (s.worker_online) {
    if (s.model_ready) {
      workerExtra = ", модель загружена";
    } else if (s.model_variant) {
      workerExtra = `, модель «${escapeHtml(s.model_variant)}» не скачана`;
    }
  }
  const workerLine = s.worker_online
    ? `${dot(true)}<strong>Worker</strong> <code>${s.worker_url}</code> — работает${workerExtra}`
    : `${dot(false)}<strong>Worker</strong> <code>${s.worker_url}</code> — недоступен${s.worker_error ? ` (${escapeHtml(s.worker_error)})` : ""}`;
  el.innerHTML = `<div class="services-line">${apiLine}</div><div class="services-line">${workerLine}</div>`;
}

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

let servicesPollTimer = null;

async function refreshServicesStatus(tryEnsure = false) {
  const summary = document.getElementById("services-summary");
  if (!summary.querySelector(".services-line")) {
    summary.textContent = tryEnsure ? "Запуск служб…" : "Проверка служб…";
  }
  try {
    const s = tryEnsure
      ? await tauriInvoke("ensure_services_cmd")
      : await tauriInvoke("get_services_status_cmd");
    renderServicesStatus(s);
    return s;
  } catch (e) {
    summary.innerHTML = `<div class="services-line status err">Ошибка: ${escapeHtml(e)}</div>`;
    return null;
  }
}

function startServicesPolling() {
  if (servicesPollTimer) return;
  servicesPollTimer = setInterval(() => {
    refreshServicesStatus(false);
  }, 5000);
}

let downloadPollTimer = null;

function stopDownloadPoll() {
  if (downloadPollTimer) {
    clearInterval(downloadPollTimer);
    downloadPollTimer = null;
  }
}

function syncVariantSelect(variants, selectedVariant) {
  const sel = document.getElementById("model_variant");
  const current = selectedVariant || sel.value;
  sel.innerHTML = "";
  variants.forEach((v) => {
    const opt = document.createElement("option");
    opt.value = v.variant;
    opt.textContent = `${v.ready ? "✓ " : ""}${v.label || v.variant}`;
    opt.disabled = !v.ready;
    sel.appendChild(opt);
  });
  if (current && [...sel.options].some((o) => o.value === current && !o.disabled)) {
    sel.value = current;
  } else {
    const firstReady = variants.find((v) => v.ready);
    if (firstReady) sel.value = firstReady.variant;
  }
}

function startDownloadPoll(variant) {
  stopDownloadPoll();
  downloadPollTimer = setInterval(async () => {
    try {
      const data = await tauriInvoke("list_models_status_cmd");
      renderModelsCatalog(data);
      const v = (data?.variants || []).find((x) => x.variant === variant);
      if (!v) return;
      const done =
        !v.downloading &&
        (v.ready || v.phase === "done" || v.phase === "error" || v.phase === "cancelled");
      if (done) {
        stopDownloadPoll();
        await refreshServicesStatus(false);
        const el = document.getElementById("model-status");
        if (v.ready || v.phase === "done") {
          el.textContent = `«${v.label || variant}» готова к использованию.`;
          el.className = "status ok";
        } else if (v.phase === "cancelled") {
          el.textContent = "Загрузка отменена.";
          el.className = "status warn";
        } else if (v.phase === "error") {
          el.textContent = v.message || "Ошибка загрузки.";
          el.className = "status err";
        }
      }
    } catch (_) {
      /* worker ещё поднимается */
    }
  }, 500);
}

function renderModelsCatalog(data) {
  const root = document.getElementById("models-catalog");
  const variants = data?.variants || [];
  if (!variants.length) {
    root.innerHTML = '<p class="status">Список моделей пуст.</p>';
    return;
  }
  syncVariantSelect(variants, document.getElementById("model_variant").value);
  root.innerHTML = variants
    .map((v) => {
      const st = v.state || (v.ready ? "ready" : "missing");
      let badge = "не скачана";
      let badgeClass = "badge-missing";
      if (st === "downloading" || v.downloading) {
        badge = `загрузка ${v.percent || 0}%`;
        badgeClass = "badge-loading";
      } else if (st === "ready" || v.ready) {
        badge = `готова · ${v.installed_human} на диске`;
        badgeClass = "badge-ready";
      } else if (st === "partial") {
        badge = `на диске ${v.installed_human}, загрузка не завершена`;
        badgeClass = "badge-partial";
      }
      let actionBtn = "";
      if (st === "downloading" || v.downloading) {
        actionBtn = `<button type="button" class="secondary" data-action="cancel" data-variant="${escapeHtml(v.variant)}">Отменить</button>`;
      } else if (st === "ready" || v.ready) {
        actionBtn = `<button type="button" class="secondary danger" data-action="delete" data-variant="${escapeHtml(v.variant)}">Удалить</button>`;
      } else {
        const dlLabel = st === "partial" ? "Догрузить" : "Скачать";
        actionBtn = `<button type="button" class="primary" data-action="download" data-variant="${escapeHtml(v.variant)}">${dlLabel}</button>`;
      }
      const progressHtml = v.downloading
        ? `<div class="model-card-progress"><div class="progress-bar"><div class="progress-fill" style="width:${Math.min(100, v.percent || 0)}%"></div></div><div class="progress-log">${escapeHtml(v.message || "")}</div></div>`
        : "";
      return `<div class="model-card" data-variant="${escapeHtml(v.variant)}">
        <div class="model-card-head">
          <div class="model-card-title">${escapeHtml(v.label || v.variant)}</div>
          <div class="model-card-actions">${actionBtn}</div>
        </div>
        <div class="model-card-meta">
          <span class="model-badge ${badgeClass}">${escapeHtml(badge)}</span>
          <span class="model-size-hint">≈ ${escapeHtml(v.size_hint_human || "—")} при скачивании</span>
        </div>
        ${progressHtml}
      </div>`;
    })
    .join("");
}

async function refreshModelsCatalog() {
  try {
    const data = await tauriInvoke("list_models_status_cmd");
    renderModelsCatalog(data);
    return data;
  } catch (e) {
    document.getElementById("models-catalog").innerHTML =
      `<p class="status err">Не удалось обновить каталог: ${escapeHtml(e)}</p>`;
    return null;
  }
}

async function downloadVariant(variant) {
  const el = document.getElementById("model-status");
  const catalog = await refreshModelsCatalog();
  const item = catalog?.variants?.find((v) => v.variant === variant);
  if (item && (item.ready || item.state === "ready")) {
    el.textContent =
      "Модель уже готова. Выберите её в «Модель для распознавания» выше и нажмите «Сохранить».";
    el.className = "status ok";
    return;
  }
  if (item && item.state === "partial") {
    el.textContent = `На диске ${item.installed_human} — загрузка не завершена. Запускаем догрузку…`;
    el.className = "status";
  }
  el.textContent = "Подготовка загрузки…";
  el.className = "status";
  try {
    await refreshServicesStatus(true);
    startDownloadPoll(variant);
    const msg = await tauriInvoke("download_model_cmd", { variant });
    el.textContent = msg;
    el.className = "status";
    await refreshModelsCatalog();
  } catch (e) {
    stopDownloadPoll();
    el.textContent = String(e);
    el.className = "status err";
    await refreshModelsCatalog();
  }
}

async function cancelVariant(variant) {
  const el = document.getElementById("model-status");
  try {
    const msg = await tauriInvoke("cancel_download_model_cmd", { variant });
    el.textContent = msg;
    el.className = "status warn";
    stopDownloadPoll();
    await refreshModelsCatalog();
  } catch (e) {
    el.textContent = String(e);
    el.className = "status err";
  }
}

async function deleteVariant(variant, label) {
  if (!confirm(`Удалить «${label || variant}» с диска?`)) return;
  const el = document.getElementById("model-status");
  el.textContent = "Удаление…";
  el.className = "status";
  try {
    const msg = await tauriInvoke("delete_model_cmd", { variant });
    el.textContent = msg;
    el.className = "status ok";
    await refreshModelsCatalog();
    await refreshServicesStatus(false);
  } catch (e) {
    el.textContent = String(e);
    el.className = "status err";
  }
}

document.getElementById("models-catalog").addEventListener("click", async (ev) => {
  const btn = ev.target.closest("button[data-action]");
  if (!btn || btn.disabled) return;
  const variant = btn.dataset.variant;
  const action = btn.dataset.action;
  const card = btn.closest(".model-card");
  const label = card?.querySelector(".model-card-title")?.textContent || variant;
  btn.disabled = true;
  try {
    if (action === "download") await downloadVariant(variant);
    else if (action === "cancel") await cancelVariant(variant);
    else if (action === "delete") await deleteVariant(variant, label);
  } finally {
    btn.disabled = false;
  }
});

document.querySelectorAll(".tab").forEach((btn) => {
  btn.addEventListener("click", () => {
    clearSaveStatus();
    document.querySelectorAll(".tab").forEach((t) => t.classList.remove("active"));
    document.querySelectorAll(".panel").forEach((p) => p.classList.remove("active"));
    btn.classList.add("active");
    document.getElementById(`panel-${btn.dataset.tab}`).classList.add("active");
    if (btn.dataset.tab === "models") {
      refreshModelsCatalog();
    }
  });
});

document.getElementById("btn-check-services").addEventListener("click", () => {
  refreshServicesStatus(true);
});

document.getElementById("btn-save").addEventListener("click", async () => {
  const status = document.getElementById("save-status");
  status.textContent = "Сохранение…";
  status.className = "status";
  try {
    await tauriInvoke("save_config_cmd", { patch: collectPatch() });
    status.textContent = "Сохранено в config.yaml";
    status.className = "status ok";
  } catch (e) {
    status.textContent = `Ошибка: ${e}`;
    status.className = "status err";
  }
});

document.getElementById("llm_ca_file").addEventListener("change", async (ev) => {
  const file = ev.target.files?.[0];
  const status = document.getElementById("llm_ca_status");
  if (!file) return;
  status.textContent = "Чтение сертификата…";
  status.className = "status";
  try {
    const pem = await file.text();
    const path = await tauriInvoke("install_llm_ca_cert_cmd", { pemContent: pem });
    document.getElementById("llm_ca_path").value = path;
    document.getElementById("llm_use_system_certs").checked = false;
    status.textContent = `Сертификат сохранён. Нажмите «Сохранить», чтобы записать путь в config.yaml.`;
    status.className = "status ok";
  } catch (e) {
    status.textContent = `Ошибка: ${e}`;
    status.className = "status err";
  }
  ev.target.value = "";
});

let lastMicTestWav = null;

document.getElementById("btn-test-mic").addEventListener("click", async () => {
  const status = document.getElementById("mic-test-status");
  const btnTest = document.getElementById("btn-test-mic");
  const btnPlay = document.getElementById("btn-play-mic-test");
  status.textContent = "Запись 4 секунды… говорите в микрофон.";
  status.className = "status";
  btnTest.disabled = true;
  btnPlay.disabled = true;
  try {
    const report = await tauriInvoke("test_microphone_cmd");
    lastMicTestWav = report.wavPath || null;
    status.textContent = report.summary || (report.ok ? "OK" : "Ошибка");
    status.className = report.ok ? "status ok" : "status err";
    btnPlay.disabled = !lastMicTestWav;
  } catch (e) {
    status.textContent = String(e);
    status.className = "status err";
    lastMicTestWav = null;
    btnPlay.disabled = true;
  } finally {
    btnTest.disabled = false;
  }
});

document.getElementById("btn-play-mic-test").addEventListener("click", async () => {
  if (!lastMicTestWav) return;
  const status = document.getElementById("mic-test-status");
  const btnPlay = document.getElementById("btn-play-mic-test");
  status.textContent = "Воспроизведение…";
  status.className = "status";
  btnPlay.disabled = true;
  try {
    await tauriInvoke("play_mic_test_wav_cmd", { path: lastMicTestWav });
    status.textContent = "Воспроизведение завершено.";
    status.className = "status ok";
  } catch (e) {
    status.textContent = `Воспроизведение: ${e}`;
    status.className = "status err";
  } finally {
    btnPlay.disabled = false;
  }
});

document.getElementById("btn-open-mic-test-folder").addEventListener("click", async () => {
  try {
    await tauriInvoke("open_mic_test_folder_cmd");
  } catch (e) {
    const status = document.getElementById("mic-test-status");
    status.textContent = String(e);
    status.className = "status err";
  }
});

document.getElementById("btn-refresh-devices").addEventListener("click", async () => {
  const list = document.getElementById("device-list");
  list.innerHTML = "";
  try {
    const devices = await tauriInvoke("list_audio_devices_cmd");
    devices.forEach((d) => {
      const li = document.createElement("li");
      li.textContent = d;
      list.appendChild(li);
    });
  } catch (e) {
    list.innerHTML = `<li class="status err">${escapeHtml(e)}</li>`;
  }
});

document.getElementById("btn-open-templates").addEventListener("click", async () => {
  try {
    await tauriInvoke("open_templates_dir_cmd");
  } catch (e) {
    const status = document.getElementById("save-status");
    status.textContent = `Ошибка: ${e}`;
    status.className = "status err";
  }
});

document.getElementById("btn-test-llm").addEventListener("click", async () => {
  const el = document.getElementById("llm-test-status");
  el.textContent = "Проверка…";
  el.className = "status";
  const btn = document.getElementById("btn-test-llm");
  btn.disabled = true;
  try {
    await refreshServicesStatus(true);
    const params = collectLlmTestParams();
    const msg = await tauriInvoke("test_llm_cmd", { params });
    el.textContent = msg;
    el.className = "status ok";
  } catch (e) {
    el.textContent = String(e);
    el.className = "status err";
  } finally {
    btn.disabled = false;
  }
});

(async () => {
  const saveStatus = document.getElementById("save-status");
  try {
    const cfg = await tauriInvoke("get_config_cmd");
    fillForm(cfg);
    document.getElementById("btn-refresh-devices").click();
    await refreshServicesStatus(false);
    startServicesPolling();
    await refreshModelsCatalog();
    saveStatus.textContent = "";
  } catch (e) {
    saveStatus.textContent = `Не удалось загрузить настройки: ${e}`;
    saveStatus.className = "status err";
    await refreshServicesStatus(true);
    startServicesPolling();
  }
})();
