// Перенос авторизации Dion: cookies *.dion.vc из отладочного Chrome (FROM, 9223) в Chrome бота (TO, 9333).
// Значения не печатаются. node tools/dion/copy-auth.mjs [from] [to]
const FROM = process.argv[2] || 9223, TO = process.argv[3] || 9333;
async function browserRpc(port) {
  const v = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
  const ws = new WebSocket(v.webSocketDebuggerUrl); let id = 1; const p = new Map();
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && p.has(m.id)) { const x = p.get(m.id); p.delete(m.id); m.error ? x.rej(new Error(JSON.stringify(m.error))) : x.res(m.result); } };
  await new Promise((r) => (ws.onopen = r));
  return { call: (method, params = {}) => new Promise((res, rej) => { const i = id++; p.set(i, { res, rej }); ws.send(JSON.stringify({ id: i, method, params })); }), close: () => ws.close() };
}
const src = await browserRpc(FROM), dst = await browserRpc(TO);
const { cookies } = await src.call("Storage.getCookies");
const dion = cookies.filter((c) => /(^|\.)dion\.vc$/.test(c.domain.replace(/^\./, "")) || c.domain.endsWith("dion.vc"));
await dst.call("Storage.setCookies", { cookies: dion.map(({ size, session, ...c }) => (session ? { ...c, expires: undefined } : c)) });
console.log("скопировано cookies:", dion.length, dion.map((c) => c.domain + ":" + c.name).join(", "));
src.close(); dst.close(); process.exit(0);
