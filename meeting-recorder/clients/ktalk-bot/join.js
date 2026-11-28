// START_MODULE_CONTRACT
//   PURPOSE: Гостевой вход в событие Dion БЕЗ кредов — имя + код доступа из env (MR_GUEST_CODE).
//            Один источник правды для демона (daemon.js) и smoke-проверки (docker/smoke/bot-guest-smoke.mjs).
//   SCOPE: построение JS-выражения для Runtime.evaluate: заполнить имя, при необходимости код доступа,
//          нажать «Войти как гость» / «Войти» / «Присоединиться»; вернуть результат шага.
//   DEPENDS: ничего (чистый ES-модуль, исполняется в странице через CDP).
//   LINKS: M-KT-BOT, docker/README.md (гостевой код), tools/dion/join-guest.mjs (разведка гостевого экрана).
//   ВАЖНО: код доступа НЕ логируется и НЕ попадает в файлы — только значение из env в память страницы.
// END_MODULE_CONTRACT

/**
 * START_FUNCTION_buildDionGuestJoin
 * START_CONTRACT: buildDionGuestJoin
 *   PURPOSE: Собирает самодостаточное JS-выражение для гостевого входа Dion (выполняется в странице).
 *   INPUTS: { name: string - имя, которое увидят участники; code: string - код доступа (пусто = гость по ссылке) }
 *   OUTPUTS: string - JS-выражение, возвращающее JSON {action, joined, hasCodeInput, clicks}
 *   SIDE_EFFECTS: нет (в странице — заполняет поля и жмёт кнопки)
 *   LINKS: M-KT-BOT, docker/smoke/bot-guest-smoke.mjs
 * END_CONTRACT: buildDionGuestJoin
 */
export function buildDionGuestJoin({ name = "Ассистент", code = "" } = {}) {
  const NAME = JSON.stringify(String(name || "Ассистент"));
  const CODE = JSON.stringify(String(code || ""));
  return `(() => {
  const NAME = ${NAME};
  const CODE = ${CODE};
  const MAX_CLICKS = 3;
  const st = (window.__mrGuestJoin = window.__mrGuestJoin || { clicks: {}, code: "" });

  const vis = (el) => !!el && el.getClientRects().length > 0 && el.offsetParent !== null;
  const setVal = (el, val) => {
    const w = el.ownerDocument.defaultView || window;
    const proto = el.tagName === "TEXTAREA" ? w.HTMLTextAreaElement.prototype : w.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value").set;
    setter.call(el, val);
    el.dispatchEvent(new w.Event("input", { bubbles: true }));
    el.dispatchEvent(new w.Event("change", { bubbles: true }));
  };
  const labelOf = (el) =>
    ((el.placeholder || "") + " " + (el.getAttribute("aria-label") || "") + " " +
      (el.name || "") + " " + (el.id || "") + " " + (el.getAttribute("autocomplete") || "")).toLowerCase();
  const textOf = (el) => ((el.innerText || "") + " " + (el.getAttribute("aria-label") || "")).trim();
  const clickOnce = (el, key) => {
    const n = (st.clicks[key] = (st.clicks[key] || 0) + 1);
    if (n > MAX_CLICKS) return false;
    el.click();
    return true;
  };

  const inputs = [...document.querySelectorAll("input,textarea")].filter(vis);
  const nameInput = inputs.find((el) => /имя|name|фио|nick/.test(labelOf(el)));
  // Код доступа: поле с подсказкой «код», либо маскированное (placeholder из «*»), либо numeric/one-time-code
  const codeInput = inputs.find((el) => /код|code|pin/.test(labelOf(el)) ||
    /^[*\\u2022\\s]+$/.test(el.placeholder || "") ||
    /one-time-code/.test(el.getAttribute("autocomplete") || ""));

  const bodyText = document.body ? document.body.innerText || "" : "";
  const joined = !!document.querySelector("video") ||
    /вы\s+в[о]?\s+(встрече|комнате)|участник|подождите, вас|waiting room|зал ожидания/i.test(bodyText);
  const out = (action, extra) => JSON.stringify(Object.assign({
    action, joined: false, hasCodeInput: !!codeInput, clicks: st.clicks,
  }, extra || {}));
  if (joined) return out("joined", { joined: true });

  if (nameInput && nameInput.value !== NAME) { setVal(nameInput, NAME); return out("name"); }
  if (codeInput && CODE && codeInput.value !== CODE) { setVal(codeInput, CODE); st.code = "filled"; return out("code"); }
  if (codeInput && !CODE && !codeInput.value) return out("need_code");

  const btns = [...document.querySelectorAll("button,[role=button],a[role=button]")].filter(vis);
  const byText = (re) => btns.find((b) => re.test(textOf(b)));
  const disabled = (b) => b.disabled === true || b.getAttribute("aria-disabled") === "true";

  // 1) Экран входа гостя: «Войти как гость» (код в ссылке) — заполнили имя и жмём.
  const guestBtn = byText(/войти как гость|continue as guest|join as guest|sign in as guest|as a guest/i);
  if (guestBtn && !disabled(guestBtn) && !codeInput) {
    return clickOnce(guestBtn, "guest") ? out("guest") : out("guest_blocked");
  }
  // 2) Код введён — входим.
  const joinBtn = byText(/^(войти|войти в комнату|присоединиться|продолжить|join|enter|continue)$/i);
  if (joinBtn && !disabled(joinBtn) && (codeInput ? !!CODE : true)) {
    return clickOnce(joinBtn, "join") ? out("join") : out("join_blocked");
  }
  // 3) Экран предпросмотра Dion: «Join meeting» / «Join without a microphone».
  const joinMeeting = byText(/join meeting|join without a microphone|присоединиться к встрече|войти в комнату/i);
  if (joinMeeting && !disabled(joinMeeting)) {
    return clickOnce(joinMeeting, "joinMeeting") ? out("joinMeeting") : out("joinMeeting_blocked");
  }
  return out("wait");
})()`;
}
// END_FUNCTION_buildDionGuestJoin
