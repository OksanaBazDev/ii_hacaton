// FILE: workplace/scripts/meeting-watcher.ts
// VERSION: 1.0.0
// START_MODULE_CONTRACT
//   PURPOSE: CLI watcher встреч: ready → импорт → протокол → Telegram.
//   SCOPE: env MEETINGS_ROOT/WORKPLACE_DB/TENANT/CHAT; вызов runMeetingWatcher.
//   DEPENDS: src/meeting-watcher.ts, src/db.ts
//   LINKS: deploy/docker-compose.yml, MEETING-WATCHER.md
// END_MODULE_CONTRACT

import { openDb } from '../src/db.ts'
import { runMeetingWatcher } from '../src/meeting-watcher.ts'

const dbPath = process.env.WORKPLACE_DB ?? '/app/data/workplace.db'
const meetingsRoot = process.env.MEETINGS_ROOT ?? '/meeting-data/meetings'
const tenantId = process.argv[2] ?? process.env.MEETING_TENANT ?? 'work'
const db = openDb(dbPath)

const chatRow = db.prepare("SELECT value FROM app_setting WHERE key = ?").get(`tenant_chat:${tenantId}`) as { value: string } | undefined
const chatId = chatRow?.value ?? process.env.TELEGRAM_OWNER_CHAT_ID ?? null
const dryRun = process.env.WATCHER_DRY_RUN === '1'

const result = await runMeetingWatcher({
  db,
  meetingsRoot,
  tenantId,
  chatId,
  dryRun,
  onLog: (line) => console.log(`[watcher] ${line}`),
})

console.log(JSON.stringify({ ...result, dryRun, meetingsRoot, tenantId, chatId: chatId ? 'set' : null }))
db.close()
