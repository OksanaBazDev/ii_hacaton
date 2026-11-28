import { openDb } from '../src/db.ts'
import { extractMeetingLlm } from '../src/llm-extractor.ts'

const db = openDb('workplace.db')
const missing = db.prepare(`SELECT m.id, m.title FROM meeting m
  WHERE NOT EXISTS (SELECT 1 FROM extract e WHERE e.meeting_id = m.id AND e.extractor LIKE 'llm:%')`)
  .all() as { id: string; title: string | null }[]

console.log('missing:', missing.length)
for (const m of missing) {
  const t0 = Date.now()
  try {
    const res = await extractMeetingLlm(db, m.id, { tenantId: 'alfa', batch: 40 })
    console.log(`ok ${m.id.slice(0, 8)} ${res.created} (${Date.now() - t0} ms) ${m.title ?? ''}`)
  } catch (e) {
    console.log(`fail ${m.id.slice(0, 8)} ${(e as Error).message.slice(0, 100)}`)
  }
}
db.close()
