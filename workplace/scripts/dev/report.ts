import { openDb } from '../src/db.ts'

const db = openDb('workplace.db')
const q = (sql: string, ...p: unknown[]) => db.prepare(sql).all(...p)

console.log('== по типам ==')
for (const r of q("SELECT kind, COUNT(*) AS n, ROUND(AVG(confidence),2) AS conf FROM extract WHERE status='proposed' GROUP BY kind ORDER BY n DESC") as any[]) {
  console.log(`${r.kind.padEnd(10)} ${String(r.n).padStart(5)}  conf=${r.conf}`)
}

console.log('\n== по встречам (топ-10) ==')
for (const r of q(`SELECT m.title, COUNT(*) AS n FROM extract e JOIN meeting m ON m.id=e.meeting_id
  WHERE e.status='proposed' GROUP BY m.id ORDER BY n DESC LIMIT 10`) as any[]) {
  console.log(`${String(r.n).padStart(4)}  ${r.title ?? '—'}`)
}

console.log('\n== встречи без извлечений ==')
const empty = q(`SELECT m.id, m.title FROM meeting m
  WHERE NOT EXISTS (SELECT 1 FROM extract e WHERE e.meeting_id = m.id)` ) as any[]
console.log(empty.length, 'из', (q('SELECT COUNT(*) AS n FROM meeting')[0] as { n: number }).n)
for (const r of empty.slice(0, 10)) console.log(' -', r.title ?? r.id)

console.log('\n== решения (примеры) ==')
for (const r of q(`SELECT json_extract(payload,'$.text') AS t FROM extract WHERE kind='decision' ORDER BY confidence DESC LIMIT 8`) as any[]) {
  console.log(' •', r.t)
}

console.log('\n== риски (примеры) ==')
for (const r of q(`SELECT json_extract(payload,'$.text') AS t FROM extract WHERE kind='risk' ORDER BY confidence DESC LIMIT 8`) as any[]) {
  console.log(' •', r.t)
}

console.log('\n== дубли по смыслу ==')
const dups = q(`SELECT LOWER(SUBSTR(json_extract(payload,'$.text'),1,60)) AS k, COUNT(*) AS n
  FROM extract GROUP BY k HAVING n > 1 ORDER BY n DESC LIMIT 8`) as any[]
for (const r of dups) console.log(` ${String(r.n).padStart(3)}  ${r.k}`)
db.close()
