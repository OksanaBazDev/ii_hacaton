// FILE: workplace/src/indexer.ts
// VERSION: 0.1.0
// START_MODULE_CONTRACT
//   PURPOSE: Пересобирает векторный индекс под текущую модель эмбеддингов.
//   SCOPE: очистка segment_vec, батчевая эмбеддинга, запись meta.embedder.
//   DEPENDS: src/db.ts, src/embedder.ts
//   LINKS: workplace-model.md §9
// END_MODULE_CONTRACT

import type { Db } from './db.ts'
import { ensureVecDim, setMeta } from './db.ts'
import { getEmbedder } from './embedder.ts'

export async function reindexVectors(db: Db): Promise<{ segments: number; embedder: string }> {
  const rows = db.prepare('SELECT rowid, text FROM segment ORDER BY rowid').all() as
    { rowid: number; text: string }[]
  const embedder = await getEmbedder()
  ensureVecDim(db, embedder.dim)

  db.exec('DELETE FROM segment_vec')
  const insert = db.prepare('INSERT INTO segment_vec(rowid, embedding) VALUES (?, ?)')

  for (let i = 0; i < rows.length; i += 32) {
    const batch = rows.slice(i, i + 32)
    const vectors = await embedder.embed(batch.map((r) => r.text))
    db.transaction(() => {
      batch.forEach((r, j) => insert.run(BigInt(r.rowid), Buffer.from(vectors[j].buffer)))
    })()
  }

  setMeta(db, 'embedder', embedder.name)
  return { segments: rows.length, embedder: embedder.name }
}
