import { openDb } from '../src/db.ts'

const db = openDb('workplace.db')
const del = db.transaction(() => {
  const ids = db.prepare("SELECT id FROM extract WHERE extractor LIKE 'llm:%'").all() as { id: string }[]
  db.prepare("DELETE FROM evidence WHERE extract_id IN (SELECT id FROM extract WHERE extractor LIKE 'llm:%')").run()
  db.prepare("DELETE FROM extract WHERE extractor LIKE 'llm:%'").run()
  return ids.length
})()
console.log('удалено извлечений:', del)
db.close()
