import { openDb } from '../src/db.ts'

const db = openDb('workplace.db')
const byExtractor = db.prepare(
  'SELECT extractor, kind, COUNT(*) AS n FROM extract GROUP BY extractor, kind ORDER BY extractor, kind',
).all() as { extractor: string; kind: string; n: number }[]
console.log('--- по извлекателям ---')
for (const r of byExtractor) console.log(`${r.extractor.padEnd(12)} ${r.kind.padEnd(10)} ${r.n}`)

console.log('\n--- примеры LLM ---')
const rows = db.prepare(
  `SELECT kind, confidence, json_extract(payload, '$.text') AS text
   FROM extract WHERE extractor LIKE 'llm:%' AND kind IN ('decision','obligation','risk')
   ORDER BY kind, confidence DESC LIMIT 10`,
).all() as { kind: string; confidence: number; text: string }[]
for (const r of rows) console.log(`${r.kind.padEnd(10)} ${r.confidence.toFixed(2)}  ${r.text.slice(0, 120)}`)
db.close()
