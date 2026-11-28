// FILE: workplace/src/batch.ts
// VERSION: 0.1.0
// START_MODULE_CONTRACT
//   PURPOSE: Пакетная обработка всех встреч meeting-recorder: импорт и извлечение.
//   SCOPE: обход папок, фильтр по статусу, пропуск уже обработанных, прогресс в stdout.
//   DEPENDS: src/db.ts, src/importer.ts, src/llm-extractor.ts
//   LINKS: workplace/README.md
// END_MODULE_CONTRACT

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { openDb } from './db.ts'
import { importMeeting } from './importer.ts'
import { extractMeetingLlm } from './llm-extractor.ts'

const ROOT = process.env.MEETINGS_ROOT
  ?? 'C:\\Users\\IKotelnikov\\Desktop\\Projects\\meeting-recorder\\data\\meetings'

function arg(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : fallback
}

interface MeetingMeta {
  id: string
  title?: string
  status?: string
  started_at?: string
}

function listMeetings(): { folder: string; meta: MeetingMeta }[] {
  const out: { folder: string; meta: MeetingMeta }[] = []
  for (const name of readdirSync(ROOT)) {
    const folder = join(ROOT, name)
    const metaPath = join(folder, 'meeting.json')
    if (!existsSync(metaPath) || !existsSync(join(folder, 'transcript', 'segments.jsonl'))) continue
    try {
      const raw = JSON.parse(readFileSync(metaPath, 'utf8'))
      const meta: MeetingMeta = raw.meeting ?? raw
      if (!meta.id || meta.status !== 'ready') continue
      out.push({ folder, meta })
    } catch {
      // битый meeting.json — пропускаем
    }
  }
  return out.sort((a, b) => (a.meta.started_at ?? '').localeCompare(b.meta.started_at ?? ''))
}

async function main(): Promise<void> {
  const cmd = process.argv[2]
  const tenantId = arg('tenant')
  const limit = Number(arg('limit', '0'))
  const db = openDb(arg('db') ?? 'workplace.db')
  const meetings = listMeetings()
  const selected = limit > 0 ? meetings.slice(0, limit) : meetings

  if (cmd === 'import') {
    let ok = 0
    let failed = 0
    for (const m of selected) {
      try {
        const res = await importMeeting(db, m.folder, { tenantId })
        ok++
        console.log(`ok ${res.meetingId.slice(0, 8)} seg=${res.segments} new=${res.newSegments} ${m.meta.title ?? ''}`)
      } catch (e) {
        failed++
        console.log(`fail ${m.meta.id.slice(0, 8)} ${(e as Error).message}`)
      }
    }
    console.log(`import: ok=${ok} failed=${failed} total=${selected.length}`)
  } else if (cmd === 'extract') {
    const onlyNew = process.argv.includes('--only-new')
    const concurrency = Number(arg('concurrency', '3'))
    const queue = selected.filter((m) => {
      if (!onlyNew) return true
      const existing = db.prepare(
        "SELECT COUNT(*) AS n FROM extract WHERE meeting_id = ? AND extractor LIKE 'llm:%'",
      ).get(m.meta.id) as { n: number }
      return existing.n === 0
    })

    let cursor = 0
    const counters = { ok: 0, failed: 0, created: 0 }

    const worker = async () => {
      while (true) {
        const i = cursor++
        if (i >= queue.length) return
        const m = queue[i]
        const t0 = Date.now()
        try {
          const res = await extractMeetingLlm(db, m.meta.id, { batch: 40 })
          counters.ok++
          counters.created += res.created
          console.log(`ok ${m.meta.id.slice(0, 8)} ${res.created} (${Date.now() - t0} ms) ${m.meta.title ?? ''}`)
        } catch (e) {
          counters.failed++
          console.log(`fail ${m.meta.id.slice(0, 8)} ${(e as Error).message.slice(0, 120)}`)
        }
      }
    }

    await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker))
    console.log(`extract: ok=${counters.ok} failed=${counters.failed} created=${counters.created} total=${queue.length}`)
  } else {
    console.log('команды: import | extract [--only-new] [--limit n] [--tenant t]')
  }
  db.close()
}

main().catch((e) => {
  console.error('ошибка:', e instanceof Error ? e.message : e)
  process.exit(1)
})
