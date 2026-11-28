// START_MODULE_CONTRACT
//   PURPOSE: Smoke ingest-пути recorder'а БЕЗ настоящей ВКС: имитирует бота (WS hello/track_add/audio/bye),
//            проверяет, что встреча создалась, WAV и meeting.md появились, а STT дошла до status=ready.
//   SCOPE: WS-клиент протокола PROTO-INGEST, отправка PCM16 из WAV (или тестового тона), ожидание обработки.
//   DEPENDS: node:http/node:fs (глобальный WebSocket Node 22+), recorder на RECORDER_URL, worker за ним.
//   LINKS: crates/mr-ktalk/src/ingest.rs (PROTO-INGEST), docker/README.md.
//   Запуск:
//     node docker/smoke/ingest-smoke.mjs                    # тон 2 с (проверка файлов и очереди STT)
//     SMOKE_WAV=/path/speech.wav node docker/smoke/ingest-smoke.mjs   # с реальной речью → текст в meeting.md
//   Переменные: RECORDER_URL (http://127.0.0.1:17340), SMOKE_ROOM, SMOKE_TITLE, SMOKE_DATA_DIR (хост-путь /data).
// END_MODULE_CONTRACT
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const RECORDER = (process.env.RECORDER_URL || "http://127.0.0.1:17340").replace(/\/$/, "");
const ROOM = process.env.SMOKE_ROOM || `smoke-${Date.now()}`;
const TITLE = process.env.SMOKE_TITLE || "Linux ingest smoke";
const WS_URL = RECORDER.replace(/^http/, "ws") + "/ktalk/ingest/ws";
const DATA_DIR = process.env.SMOKE_DATA_DIR || "";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}

// START_BLOCK_WAV
// Минимальный разбор RIFF/WAVE: PCM16 mono/stereo → Float без ресемплинга (частота из файла).
function readWav(file) {
  const buf = fs.readFileSync(file);
  if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") throw new Error("не WAV: " + file);
  let off = 12, fmt = null, data = null;
  while (off + 8 <= buf.length) {
    const id = buf.toString("ascii", off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    const body = off + 8;
    if (id === "fmt ") {
      fmt = {
        format: buf.readUInt16LE(body),
        channels: buf.readUInt16LE(body + 2),
        sampleRate: buf.readUInt32LE(body + 4),
        bits: buf.readUInt16LE(body + 14),
      };
    } else if (id === "data") {
      data = buf.subarray(body, Math.min(body + size, buf.length));
    }
    off = body + size + (size % 2);
  }
  if (!fmt || !data) throw new Error("в WAV нет fmt/data");
  if (fmt.format !== 1 || fmt.bits !== 16) throw new Error(`нужен PCM16, а тут format=${fmt.format} bits=${fmt.bits}`);
  const pcm = new Int16Array(data.length / 2);
  for (let i = 0; i < pcm.length; i++) pcm[i] = data.readInt16LE(i * 2);
  return { pcm, channels: fmt.channels, sampleRate: fmt.sampleRate };
}

// Тестовый сигнал: 2 с тона 440 Гц 16 кГц mono PCM16 (речи нет — проверяем файлы и очередь, не текст).
function tonePcm(seconds = 2, sampleRate = 16000) {
  const pcm = new Int16Array(seconds * sampleRate);
  for (let i = 0; i < pcm.length; i++) pcm[i] = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 12000);
  return { pcm, channels: 1, sampleRate };
}
// END_BLOCK_WAV

// START_BLOCK_FRAME
// Заголовок PROTO-INGEST: tag(1) track_ref(1) seq(4) t_ms(8) codec(1) sample_rate(4) + PCM16 LE.
function frame(trackRef, seq, tMs, sampleRate, pcm) {
  const head = Buffer.alloc(19);
  head.writeUInt8(0x01, 0);
  head.writeUInt8(trackRef, 1);
  head.writeUInt32LE(seq, 2);
  head.writeBigUInt64LE(BigInt(tMs), 6);
  head.writeUInt8(0, 14); // codec 0 = PCM16 (поле информативное)
  head.writeUInt32LE(sampleRate, 15);
  const body = Buffer.alloc(pcm.length * 2);
  for (let i = 0; i < pcm.length; i++) body.writeInt16LE(pcm[i], i * 2);
  return Buffer.concat([head, body]);
}
// END_BLOCK_FRAME

function mono(pcm, channels) {
  if (channels <= 1) return pcm;
  const out = new Int16Array(Math.floor(pcm.length / channels));
  for (let i = 0; i < out.length; i++) {
    let sum = 0;
    for (let c = 0; c < channels; c++) sum += pcm[i * channels + c];
    out[i] = Math.round(sum / channels);
  }
  return out;
}

// START_FUNCTION_main
async function main() {
  const src = process.env.SMOKE_WAV ? readWav(process.env.SMOKE_WAV) : tonePcm();
  const pcm = mono(src.pcm, src.channels);
  console.log(`[ingest-smoke] источник: ${process.env.SMOKE_WAV || "(тон 440 Гц)"}, ${src.sampleRate} Гц, ` +
    `${(pcm.length / src.sampleRate).toFixed(1)} с; recorder: ${RECORDER}; room: ${ROOM}`);

  const ws = new WebSocket(WS_URL);
  const pending = [];
  let meetingUuid = null;
  let ackAt = 0;
  ws.addEventListener("message", (ev) => {
    try {
      const m = JSON.parse(typeof ev.data === "string" ? ev.data : Buffer.from(ev.data).toString());
      if (m.type === "ack") { meetingUuid = m.meeting_uuid || null; ackAt = Date.now(); }
    } catch (_) {}
  });
  const opened = new Promise((res, rej) => {
    ws.addEventListener("open", res);
    ws.addEventListener("error", () => rej(new Error("WS не открылся: " + WS_URL)));
    ws.addEventListener("close", () => rej(new Error("WS закрылся до ack")));
  });
  await opened;
  check("WS ingest открыт", true, WS_URL);

  const send = (obj) => ws.send(JSON.stringify(obj));
  send({
    type: "hello", schema_version: "1.0", meeting_id: ROOM, source: "bot",
    title: TITLE, started_at: new Date().toISOString(), platform: "dion",
  });
  for (let i = 0; i < 60 && !meetingUuid; i++) await sleep(200);
  check("recorder ответил ack с meeting_uuid", !!meetingUuid, meetingUuid || "нет ack");

  send({ type: "track_add", track_ref: 0, track_id: "mixed", kind: "mixed" });
  const CHUNK = 2048;
  let seq = 0;
  for (let off = 0; off < pcm.length; off += CHUNK) {
    const part = pcm.subarray(off, Math.min(off + CHUNK, pcm.length));
    const tMs = Math.round((off / src.sampleRate) * 1000);
    ws.send(frame(0, seq++, tMs, src.sampleRate, part));
    await sleep(5); // ~реальный темп: не даём очереди WS захлебнуться
  }
  check("отправлено аудио", seq > 0, `${seq} кадров, ${pcm.length} сэмплов`);
  send({ type: "bye", reason: "smoke" });
  await sleep(1500);
  try { ws.close(); } catch (_) {}

  if (!meetingUuid) { console.log("\n[ingest-smoke] нет meeting_uuid — дальше проверять нечего"); process.exit(1); }

  // Встреча должна дойти до ready: это значит WAV записан и STT отработала.
  let last = null;
  const t0 = Date.now();
  while (Date.now() - t0 < 180000) {
    try {
      const r = await fetch(`${RECORDER}/meetings/${meetingUuid}`);
      if (r.ok) {
        last = await r.json();
        const st = last.meeting && last.meeting.status;
        if (st === "ready" || st === "error") break;
      }
    } catch (_) {}
    await sleep(1500);
  }
  const status = last && last.meeting ? last.meeting.status : "(нет ответа)";
  const folder = last && last.paths ? last.paths.folder : "";
  check("встреча создана", !!folder, folder);
  check("обработка дошла до ready", status === "ready", `status=${status}`);

  if (DATA_DIR && folder.startsWith("/data/")) {
    const hostDir = path.join(DATA_DIR, folder.slice("/data/".length));
    const md = path.join(hostDir, "meeting.md");
    const audio = fs.existsSync(path.join(hostDir, "audio")) ? fs.readdirSync(path.join(hostDir, "audio")) : [];
    check("meeting.md на томе data/", fs.existsSync(md), md);
    check("audio/*.wav на томе data/", audio.some((f) => f.endsWith(".wav")), audio.join(", ") || "пусто");
    if (fs.existsSync(md)) {
      const text = fs.readFileSync(md, "utf8");
      const line = (text.split("\n").find((l) => l.trim() && !l.startsWith("#") && !l.startsWith("-") && !l.startsWith("<a ")) || "").trim();
      console.log(`[ingest-smoke] фрагмент meeting.md: ${line.slice(0, 160)}`);
    }
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n[ingest-smoke] ${results.length - failed.length}/${results.length} проверок прошло`);
  if (failed.length) { console.log("[ingest-smoke] FAIL:", failed.map((f) => f.name).join("; ")); process.exit(1); }
  console.log("[ingest-smoke] OK: ingest → data/meetings → STT → meeting.md");
}
// END_FUNCTION_main

main().catch((e) => { console.error("[ingest-smoke] ошибка:", e.message); process.exit(2); });
