import { openDb } from '../src/db.ts'
import { SYSTEM, parseJsonArray, chatOpenAI } from '../src/llm-extractor.ts'

const db = openDb('workplace.db')
const segs = db.prepare(
  'SELECT idx, speaker_raw, text FROM segment WHERE meeting_id = ? ORDER BY idx LIMIT 10',
).all('eedac6fb-596e-46fa-8058-77df42d9f7a9') as { idx: number; speaker_raw: string; text: string }[]
const user = segs.map((s) => `[${s.idx}] ${s.speaker_raw}: ${s.text}`).join('\n')

for (const model of ['k3', 'kimi-for-coding', 'k3.1-pro']) {
  const t0 = Date.now()
  try {
    const raw = await chatOpenAI('http://127.0.0.1:3461/v1', 'local', model, SYSTEM, user)
    const items = parseJsonArray(raw)
    console.log(`${model}: ${Date.now() - t0} ms, items=${items.length}, sample=${raw.slice(0, 80).replace(/\n/g, ' ')}`)
  } catch (e) {
    console.log(`${model}: ${Date.now() - t0} ms, ERROR ${(e as Error).message.slice(0, 120)}`)
  }
}
db.close()
