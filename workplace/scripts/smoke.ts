// FILE: workplace/test/smoke.ts
// VERSION: 0.1.0
// START_MODULE_CONTRACT
//   PURPOSE: Сквозная проверка прототипа: импорт, извлечение, принятие, поиск, идемпотентность.
//   SCOPE: временная база, реальная встреча из meeting-recorder.
//   DEPENDS: src/*
//   LINKS: verification-plan (пока нет)
// END_MODULE_CONTRACT

import assert from 'node:assert/strict'
import { existsSync, rmSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { openDb } from '../src/db.ts'
import { importMeeting } from '../src/importer.ts'
import { acceptExtract, extractMeeting } from '../src/extractor.ts'
import { searchSegments } from '../src/search.ts'

const dbPath = join(process.cwd(), '.tmp', 'smoke.db')
mkdirSync(join(process.cwd(), '.tmp'), { recursive: true })
for (const suffix of ['', '-wal', '-shm']) {
  if (existsSync(dbPath + suffix)) rmSync(dbPath + suffix)
}

const MEETINGS = process.env.MEETINGS_ROOT
  ?? 'C:\\Users\\IKotelnikov\\Desktop\\Projects\\meeting-recorder\\data\\meetings'
const folder = join(MEETINGS, '2026-11-19_13-04-41_eedac6')

const db = openDb(dbPath)
db.prepare("INSERT OR IGNORE INTO tenant(id, name) VALUES ('alfa', 'Альфа-Банк')").run()
db.prepare("INSERT OR IGNORE INTO tenant(id, name) VALUES ('develonica', 'Девелоника')").run()
db.prepare("INSERT OR IGNORE INTO project(id, tenant_id, kind, name) VALUES ('alfa-orchestrator', 'alfa', 'product', 'Оркестратор')").run()

console.log('[1] импорт встречи')
const first = await importMeeting(db, folder, { tenantId: 'alfa', projectId: 'alfa-orchestrator' })
assert.ok(first.segments > 100, `сегментов должно быть много, получено ${first.segments}`)
assert.equal(first.newSegments, first.segments, 'первый импорт добавляет все сегменты')
assert.ok(first.persons >= 2, 'должно быть минимум два внешних спикера')

console.log('[2] извлечение предложений')
const ex1 = extractMeeting(db, first.meetingId)
assert.ok(ex1.created > 0, 'правила должны что-то найти')

console.log('[3] принятие задачи создаёт task')
const taskRow = db.prepare("SELECT id FROM extract WHERE kind = 'task' AND status = 'proposed' LIMIT 1").get() as
  | { id: string }
  | undefined
assert.ok(taskRow, 'должна найтись хотя бы одна задача')
assert.equal(acceptExtract(db, taskRow!.id, 'alfa'), 'accepted')
const task = db.prepare('SELECT title FROM task WHERE id = ?').get(taskRow!.id) as { title: string }
assert.ok(task.title.length > 0, 'задача создана')

console.log('[4] полнотекстовый поиск')
const hits = await searchSegments(db, 'команд', { limit: 5, tenantId: 'alfa' })
assert.ok(hits.length > 0, 'полнотекст должен найти слово')
assert.ok(hits.some((h) => h.via.includes('fts')), 'совпадение должно прийти из FTS, а не только из вектора')

console.log('[4b] чужой тенант ничего не видит')
const foreign = await searchSegments(db, 'команд', { limit: 5, tenantId: 'develonica' })
assert.equal(foreign.length, 0, 'поиск в чужом тенанте пуст')

console.log('[5] повторный импорт идемпотентен')
const second = await importMeeting(db, folder, { tenantId: 'alfa', projectId: 'alfa-orchestrator' })
assert.equal(second.newSegments, 0, 'повторный импорт не добавляет сегментов')
assert.equal(second.embeddedSegments, 0, 'повторный импорт не считает векторы заново')

console.log('[6] повторное извлечение не плодит дубли')
const ex2 = extractMeeting(db, first.meetingId)
assert.equal(ex2.created, 0, 'дедуп по ключу работает')

console.log('[7] импорт в чужой тенант отклоняется')
let rejected = false
try {
  await importMeeting(db, folder, { tenantId: 'develonica', projectId: 'alfa-orchestrator' })
} catch {
  rejected = true
}
assert.ok(rejected, 'проект чужого тенанта не должен импортироваться')

console.log('\nOK: прототип работает')
db.close()
