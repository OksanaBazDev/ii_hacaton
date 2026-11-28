// FILE: workplace/src/core/person-search.ts
// VERSION: 1.0.0
// START_MODULE_CONTRACT
//   PURPOSE: Поиск человека по имени с опечатками и ошибками распознавания речи.
//   SCOPE: нормализация, транслитерация, расстояние Левенштейна, триграммы, фонетический скелет.
//   DEPENDS: src/db.ts
//   LINKS: src/mcp/server.ts (person_summary)
// END_MODULE_CONTRACT

import type { Db } from '../db.ts'

const TRANSLIT: Record<string, string> = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z', и: 'i', й: 'y',
  к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f',
  х: 'h', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'sch', ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya',
}

export function transliterate(value: string): string {
  return value.toLowerCase().split('').map((ch) => TRANSLIT[ch] ?? ch).join('')
}

export function normalizeName(value: string): string {
  return transliterate(value).replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim()
}

export function levenshtein(a: string, b: string): number {
  if (a === b) return 0
  if (!a.length) return b.length
  if (!b.length) return a.length
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const current = [i]
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(
        prev[j] + 1,
        current[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      )
    }
    prev = current
  }
  return prev[b.length]
}

function trigrams(value: string): Set<string> {
  const text = ` ${value} `
  const set = new Set<string>()
  for (let i = 0; i < text.length - 2; i++) set.add(text.slice(i, i + 3))
  return set
}

function jaccard(a: string, b: string): number {
  const A = trigrams(a)
  const B = trigrams(b)
  if (A.size === 0 || B.size === 0) return 0
  let common = 0
  for (const item of A) if (B.has(item)) common++
  return common / (A.size + B.size - common)
}

// Фонетический скелет: убираем гласные и схлопываем похожие звуки (Oxana ≈ Oksana).
function phonetic(value: string): string {
  return normalizeName(value)
    .replace(/ks/g, 'x')
    .replace(/ph/g, 'f')
    .replace(/ck/g, 'k')
    .replace(/[aeiouy]/g, '')
    .replace(/(.)\1+/g, '$1')
}

function tokenSimilarity(a: string, b: string): number {
  if (a === b) return 1
  const lev = 1 - levenshtein(a, b) / Math.max(a.length, b.length)
  const tri = jaccard(a, b)
  const ph = phonetic(a) === phonetic(b) ? 1 : 1 - levenshtein(phonetic(a), phonetic(b)) / Math.max(phonetic(a).length, phonetic(b).length, 1)
  const prefix = a.startsWith(b) || b.startsWith(a) ? 0.9 : 0
  return Math.max(lev, tri, ph * 0.95, prefix)
}

export function nameSimilarity(query: string, name: string): number {
  const q = normalizeName(query)
  const n = normalizeName(name)
  if (!q || !n) return 0
  if (q === n) return 1
  if (n.includes(q) || q.includes(n)) return 0.95
  const qTokens = q.split(' ').filter(Boolean)
  const nTokens = n.split(' ').filter(Boolean)
  const scores = qTokens.map((qt) => Math.max(...nTokens.map((nt) => tokenSimilarity(qt, nt)), 0))
  const avg = scores.reduce((s, x) => s + x, 0) / scores.length
  const full = 1 - levenshtein(q, n) / Math.max(q.length, n.length)
  return Math.max(avg, full * 0.9)
}

export interface PersonRow {
  id: string
  name: string
  email: string | null
  post: string | null
}

export interface PersonMatch {
  person: PersonRow
  score: number
  alternatives: { name: string; score: number }[]
}

export function findPerson(db: Db, query: string, threshold = 0.62): PersonMatch | null {
  const rows = db.prepare('SELECT id, name, email, post FROM person').all() as PersonRow[]
  if (rows.length === 0) return null
  const scored = rows
    .map((person) => ({ person, score: nameSimilarity(query, person.name) }))
    .sort((a, b) => b.score - a.score)
  const best = scored[0]
  if (!best || best.score < threshold) return null
  return {
    person: best.person,
    score: Math.round(best.score * 100) / 100,
    alternatives: scored.slice(1, 4).map((s) => ({ name: s.person.name, score: Math.round(s.score * 100) / 100 })),
  }
}
