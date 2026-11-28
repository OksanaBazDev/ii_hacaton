import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { openDb } from '../../src/db.ts'
import { addCorrection } from '../../src/agent/learning.ts'
import { ensureProtocolTable, runProtocol } from '../../src/agent/tasks/protocol.ts'

mkdirSync(join(process.cwd(), '.tmp'), { recursive: true })
const dbPath = join(process.cwd(), '.tmp', `protocol-learning-${process.pid}.db`)
if (existsSync(dbPath)) rmSync(dbPath)
const db = openDb(dbPath)
db.pragma('foreign_keys = OFF')
db.exec(`CREATE TABLE IF NOT EXISTS segment (
  id TEXT PRIMARY KEY, meeting_id TEXT NOT NULL, idx INTEGER, start_sec REAL,
  speaker_raw TEXT, text TEXT NOT NULL
)`)
ensureProtocolTable(db)
db.prepare("INSERT INTO segment(id, meeting_id, idx, start_sec, speaker_raw, text) VALUES ('s1','m1',0,0,'Иван','Обсудили запуск 25 декабря')").run()
addCorrection(db, {
  tenantId: 'alfa',
  kind: 'protocol',
  before: 'запуск перенесли на 20 декабря',
  after: 'запуск 25 декабря',
  note: 'правка протокола',
})

test('протокол учитывает правки руководителя', async () => {
  let instructions = ''
  const result = await runProtocol(db, 'm1', {
    tenantId: 'alfa',
    runner: async (input) => {
      instructions = input.instructions
      return { summary: 'тест', decisions: [], tasks: [], obligations: [], meetings: [], questions: [] }
    },
  })
  assert.match(instructions, /Руководитель раньше исправлял/)
  assert.match(instructions, /25 декабря/)
  assert.equal(result.protocol.summary, 'тест')
})

process.on('exit', () => {
  db.close()
  if (existsSync(dbPath)) rmSync(dbPath)
})
