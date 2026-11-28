import { openDb } from '../src/db.ts'
import { SYSTEM, parseJsonArray } from '../src/llm-extractor.ts'

const db = openDb('workplace.db')
const segs = db.prepare(
  'SELECT idx, speaker_raw, text FROM segment WHERE meeting_id = ? ORDER BY idx LIMIT 20',
).all('eedac6fb-596e-46fa-8058-77df42d9f7a9') as { idx: number; speaker_raw: string; text: string }[]
const user = segs.map((s) => `[${s.idx}] ${s.speaker_raw}: ${s.text}`).join('\n')

const res = await fetch('http://127.0.0.1:11434/api/chat', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    model: 'hf.co/unsloth/Qwen3-4B-Instruct-2507-GGUF:Q4_K_M',
    stream: false, think: false, format: 'json', options: { temperature: 0 },
    messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: user }],
  }),
  signal: AbortSignal.timeout(240_000),
})
const body = await res.json() as { message?: { content?: string } }
const content = body.message?.content ?? ''
console.log('RAW:', content.slice(0, 800))
console.log('parsed:', parseJsonArray(content).length)
db.close()
