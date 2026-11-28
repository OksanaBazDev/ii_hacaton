// Разведка Dion: выполнить выражение в MAIN-world страницы dion.vc через CDP.
// node tools/dion/cdp-eval.mjs "<expr>"   (или файл: node tools/dion/cdp-eval.mjs @file.js)
import { readFileSync } from "node:fs";
const PORT = process.env.DION_CDP_PORT || 9223;
let expr = process.argv[2] || "location.href";
if (expr.startsWith("@")) expr = readFileSync(expr.slice(1), "utf8");
const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
const page = targets.find(t => t.type === "page" && /dion/.test(t.url)) || targets.find(t => t.type === "page");
if (!page) { console.error("нет страницы"); process.exit(2); }
const ws = new WebSocket(page.webSocketDebuggerUrl);
const pending = new Map(); let id = 1;
const rpc = (m, p = {}) => new Promise((res, rej) => { const i = id++; pending.set(i, { res, rej }); ws.send(JSON.stringify({ id: i, method: m, params: p })); });
ws.addEventListener("message", ev => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { const x = pending.get(m.id); pending.delete(m.id); m.error ? x.rej(new Error(JSON.stringify(m.error))) : x.res(m.result); } });
await new Promise(r => ws.addEventListener("open", r));
const r = await rpc("Runtime.evaluate", { expression: `(async()=>{ ${/\breturn\b/.test(expr) ? expr : "return (" + expr + ")"} })()`, returnByValue: true, awaitPromise: true });
if (r.exceptionDetails) console.error("EXC", JSON.stringify(r.exceptionDetails).slice(0, 800));
const v = r.result?.value;
console.log(typeof v === "string" ? v : JSON.stringify(v, null, 2));
ws.close(); process.exit(0);
