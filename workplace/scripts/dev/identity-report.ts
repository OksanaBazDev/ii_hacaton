import { openDb } from '../src/db.ts'
import { duplicateCandidates } from '../src/identity.ts'

const db = openDb('workplace.db')
const n = (t: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n
console.log('persons:', n('person'), 'identities:', n('person_identity'), 'segments:', n('segment'))

console.log('\nпо видам идентичностей:')
for (const r of db.prepare('SELECT kind, COUNT(*) AS n FROM person_identity GROUP BY kind').all() as any[]) {
  console.log(` ${r.kind.padEnd(6)} ${r.n}`)
}

console.log('\nсвой профиль:')
for (const r of db.prepare(
  `SELECT p.id, p.name, p.email, p.post, p.org_domain,
     (SELECT COUNT(DISTINCT s.meeting_id) FROM segment s WHERE s.person_id = p.id) AS meetings
   FROM person p WHERE p.email LIKE '%kotelnikov%' OR p.name LIKE '%Котельников%' OR p.name LIKE '%Kotelnikov%'`,
).all() as any[]) {
  console.log(' ', r.id, '|', r.name, '|', r.email, '|', r.post, '| встреч:', r.meetings)
}

const dups = duplicateCandidates(db)
console.log('\nкандидаты в дубли:', dups.length)
for (const d of dups.slice(0, 10)) console.log(' ', d.a, '<->', d.b, '—', d.reason)
db.close()
