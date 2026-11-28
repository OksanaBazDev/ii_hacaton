import { openDb } from '../src/db.ts'

const db = openDb('workplace.db')
const removed = db.transaction(() => {
  db.prepare("DELETE FROM evidence WHERE extract_id IN (SELECT id FROM extract WHERE extractor = 'llm:k3.1-pro')").run()
  return db.prepare("DELETE FROM extract WHERE extractor = 'llm:k3.1-pro'").run().changes
})()
console.log('removed:', removed)
const left = db.prepare('SELECT extractor, COUNT(*) AS n FROM extract GROUP BY extractor').all()
console.log(left)
db.close()
