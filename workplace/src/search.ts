// FILE: workplace/src/search.ts
// VERSION: 0.1.0
// START_MODULE_CONTRACT
//   PURPOSE: Гибридный поиск по сегментам: полнотекст (FTS5 trigram) + векторы (sqlite-vec) + RRF.
//   SCOPE: фильтр по проекту, слияние рангов, выдача с источником совпадения.
//   DEPENDS: src/db.ts, src/embedder.ts
//   LINKS: workplace-model.md §9
// END_MODULE_CONTRACT

import type { Db } from './db.ts'
import { getEmbedder } from './embedder.ts'
import { chatOpenAI, readApiKey } from './llm-extractor.ts'
import { portOpen } from './net.ts'

export interface Hit {
  segmentId: string
  text: string
  speaker: string | null
  startSec: number | null
  meetingId: string
  meetingTitle: string | null
  projectId: string | null
  score: number
  via: string[]
}

const K = 60

// Замена смысловому поиску, пока нет модели эмбеддингов: LLM расширяет запрос синонимами.
async function expandQuery(query: string, apiKey: string): Promise<string[]> {
  const gateway = await portOpen(3461)
  const baseUrl = process.env.WORKPLACE_LLM_URL
    ?? (gateway ? 'http://127.0.0.1:3461/v1' : 'https://api.deepseek.com/v1')
  const model = process.env.WORKPLACE_LLM_MODEL ?? (gateway ? 'k3.1-pro' : 'deepseek-flash')
  const raw = await chatOpenAI(
    baseUrl,
    gateway ? 'local' : apiKey,
    model,
    'Ты помогаешь искать по расшифровкам рабочих встреч. Верни JSON {"terms":[...]}: 5-8 ключевых слов и синонимов, которые могут встречаться в тексте по этому запросу. Только отдельные слова, без пояснений.',
    query,
  )
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start < 0 || end < 0) return []
  try {
    const obj = JSON.parse(raw.slice(start, end + 1)) as { terms?: unknown }
    if (!Array.isArray(obj.terms)) return []
    return obj.terms.map((t) => String(t).trim()).filter((t) => t.length >= 3).slice(0, 8)
  } catch {
    return []
  }
}

export async function searchSegments(
  db: Db,
  query: string,
  opts: { limit?: number; projectId?: string; tenantId?: string; expand?: boolean } = {},
): Promise<Hit[]> {
  const limit = opts.limit ?? 10
  const tenant = opts.tenantId ?? null
  const scores = new Map<string, { score: number; via: Set<string> }>()

  const add = (id: string, rank: number, via: string) => {
    const cur = scores.get(id) ?? { score: 0, via: new Set<string>() }
    cur.score += 1 / (K + rank)
    cur.via.add(via)
    scores.set(id, cur)
  }

  // Полнотекст: триграммы требуют запрос >= 3 символов.
  if (query.trim().length >= 3) {
    try {
      const rows = db.prepare(
        `SELECT f.segment_id AS segment_id
         FROM segment_fts f
         JOIN segment s ON s.id = f.segment_id
         JOIN meeting m ON m.id = s.meeting_id
         WHERE segment_fts MATCH ? AND (? IS NULL OR m.tenant_id = ?)
         ORDER BY rank LIMIT ?`,
      ).all(query, tenant, tenant, limit * 5) as { segment_id: string }[]
      rows.forEach((r, i) => add(r.segment_id, i, 'fts'))
    } catch {
      // синтаксис MATCH не принял запрос — остаётся только вектор
    }
  }

  // Расширение запроса синонимами через LLM — пока векторный индекс на заглушке.
  if (opts.expand) {
    const apiKey = readApiKey()
    if (apiKey) {
      try {
        const terms = await expandQuery(query, apiKey)
        if (terms.length > 0) {
          const fts = terms.map((t) => `"${t.replace(/"/g, '')}"`).join(' OR ')
          const rows = db.prepare(
            `SELECT f.segment_id AS segment_id
             FROM segment_fts f
             JOIN segment s ON s.id = f.segment_id
             JOIN meeting m ON m.id = s.meeting_id
             WHERE segment_fts MATCH ? AND (? IS NULL OR m.tenant_id = ?)
             ORDER BY rank LIMIT ?`,
          ).all(fts, tenant, tenant, limit * 5) as { segment_id: string }[]
          rows.forEach((r, i) => add(r.segment_id, i + 3, 'expand'))
        }
      } catch {
        // расширение не сработало — остаются обычные каналы
      }
    }
  }

  // Векторы — только если индекс собран настоящей моделью, иначе шум.
  const embedderName = (db.prepare("SELECT value FROM meta WHERE key = 'embedder'").get() as
    | { value: string }
    | undefined)?.value
  if (!embedderName?.startsWith('stub')) {
    try {
      const embedder = await getEmbedder()
      const [vec] = await embedder.embed([query])
      const rows = db.prepare(
        `SELECT v.rowid AS rowid, v.distance AS distance
         FROM segment_vec v
         JOIN segment s ON s.rowid = v.rowid
         JOIN meeting m ON m.id = s.meeting_id
         WHERE v.embedding MATCH ? AND k = ? AND (? IS NULL OR m.tenant_id = ?)`,
      ).all(Buffer.from(vec.buffer), limit * 5, tenant, tenant) as { rowid: number; distance: number }[]
      for (const r of rows) {
        const seg = db.prepare('SELECT id FROM segment WHERE rowid = ?').get(r.rowid) as { id: string } | undefined
        if (seg) add(seg.id, rows.indexOf(r), 'vec')
      }
    } catch {
      // векторный поиск недоступен — остаётся полнотекст
    }
  }

  const ids = [...scores.entries()].sort((a, b) => b[1].score - a[1].score).map(([id]) => id)
  if (ids.length === 0) return []

  const placeholders = ids.map(() => '?').join(',')
  const rows = db.prepare(
    `SELECT s.id, s.text, s.speaker_raw, s.start_sec, s.meeting_id,
            m.title, m.project_id
     FROM segment s JOIN meeting m ON m.id = s.meeting_id
     WHERE s.id IN (${placeholders})`,
  ).all(...ids) as {
    id: string; text: string; speaker_raw: string; start_sec: number
    meeting_id: string; title: string | null; project_id: string | null
  }[]

  return rows
    .filter((r) => !opts.projectId || r.project_id === opts.projectId)
    .map((r) => ({
      segmentId: r.id,
      text: r.text,
      speaker: r.speaker_raw,
      startSec: r.start_sec,
      meetingId: r.meeting_id,
      meetingTitle: r.title,
      projectId: r.project_id,
      score: scores.get(r.id)?.score ?? 0,
      via: [...(scores.get(r.id)?.via ?? [])],
    }))
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
}
