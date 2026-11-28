import { openDb } from '../src/db.ts'

const db = openDb('workplace.db')
const a = db.prepare("DELETE FROM person_identity WHERE kind = 'skype'").run()
const b = db.prepare("DELETE FROM identity_kind WHERE kind = 'skype'").run()
console.log('removed test identities:', a.changes, 'kinds:', b.changes)
db.close()
