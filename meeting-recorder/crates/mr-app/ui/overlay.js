async function invoke(cmd) {
  if (window.__TAURI__?.core?.invoke) {
    return window.__TAURI__.core.invoke(cmd);
  }
  throw new Error("Tauri required for overlay");
}

document.getElementById("btn-start").addEventListener("click", async () => {
  try {
    await invoke("overlay_start_recording");
  } catch (e) {
    const msg =
      typeof e === "string"
        ? e
        : e?.message || String(e);
    console.error(e);
    alert(
      "Не удалось начать запись: системный звук (loopback) недоступен.\n\n" + msg
    );
  }
});

document.getElementById("btn-snooze").addEventListener("click", async () => {
  try {
    await invoke("overlay_snooze");
  } catch (e) {
    console.error(e);
  }
});
