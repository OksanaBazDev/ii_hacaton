// FILE: workplace/scripts/meeting-watcher-smoke.ts
// VERSION: 1.0.0
// START_MODULE_CONTRACT
//   PURPOSE: Безопасная проверка watcher на копии БД и фикстуре, без Telegram и живых данных.
//   SCOPE: создаёт фикстуру, копирует БД, прогоняет watcher дважды, проверяет идемпотентность.
//   DEPENDS: src/meeting-watcher.ts, src/db.ts
//   LINKS: MEETING-WATCHER.md
// END_MODULE_CONTRACT

import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { openDb } from '../src/db.ts'
import { runMeetingWatcher } from '../src/meeting-watcher.ts'

const live = openDb('/app/data/workplace.db')
if (existsSync('/tmp/watcher-smoke.db')) rmSync('/tmp/watcher-smoke.db')
live.exec("VACUUM INTO '/tmp/watcher-smoke.db'")
live.close()

const root = '/tmp/watcher-smoke/meetings'
rmSync('/tmp/watcher-smoke', { recursive: true, force: true })
mkdirSync(`${root}/demo-ready/transcript`, { recursive: true })
writeFileSync(`${root}/demo-ready/meeting.json`, JSON.stringify({
  meeting: { id: 'fixture-watch-smoke', title: 'Smoke watcher', status: 'ready', started_at: '2026-12-07T10:00:00Z' },
}))
writeFileSync(`${root}/demo-ready/transcript/segments.jsonl`, [
  JSON.stringify({ idx: 0, speaker: 'Иван Петров', text: 'Обсудили запуск партнёрского канала с вендорами в третьем квартале.' }),
  JSON.stringify({ idx: 1, speaker: 'Оксана Базарова', text: 'Оксана подготовит шортлист вендоров до пятнадцатого декабря.' }),
].join('\n'))

const db = openDb('/tmp/watcher-smoke.db')
let sends = 0
const runner = async () => ({
  summary: 'Обсудили запуск партнёрского канала и подготовку шортлиста вендоров.',
  decisions: [{ text: 'Запустить партнёрский канал в Q3', quote: 'Обсудили запуск партнёрского канала с вендорами в третьем квартале.' }],
  tasks: [{ title: 'Подготовить шортлист вендоров', assignee: 'Оксана Базарова', due: '2026-12-15', quote: 'Оксана подготовит шортлист вендоров до пятнадцатого декабря.' }],
  obligations: [],
  meetings: [],
  questions: [],
})
const opts = {
  db,
  meetingsRoot: root,
  tenantId: 'work',
  chatId: 'smoke',
  runner,
  send: async () => { sends++; return 999 },
}
const first = await runMeetingWatcher(opts)
const second = await runMeetingWatcher(opts)
const state = db.prepare("SELECT status, protocol_id, message_id FROM meeting_watcher WHERE meeting_id = 'fixture-watch-smoke'").get() as
  | { status: string; protocol_id: string | null; message_id: number | null }
  | undefined
db.close()

const ok = first.imported === 1 && first.protocols === 1 && first.sent === 1 && first.errors.length === 0
  && second.sent === 0 && second.skipped === 1 && sends === 1
  && state?.status === 'done' && state?.message_id === 999
console.log(JSON.stringify({ ok, first, second, sends, state }, null, 2))
if (!ok) {
  console.error('SMOKE FAIL')
  process.exit(1)
}
console.log('SMOKE OK: watcher импортирует, создаёт протокол, отправляет один раз и не повторяет')
