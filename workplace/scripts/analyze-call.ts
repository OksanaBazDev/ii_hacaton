// Разбор транскрипта созвона: чанки → конспекты → сводка.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'

const SRC = 'C:\\Users\\IKotelnikov\\Desktop\\Projects\\meeting-recorder\\data\\meetings\\2026-11-26_11-04-36_96fa53\\meeting.md'
const OUT = join(process.cwd(), 'docs', 'research', 'call-2026-11-26.md')
const BASE = 'http://127.0.0.1:3461/v1'
const MODEL = 'k3'

async function chat(system: string, user: string): Promise<string> {
  const res = await fetch(`${BASE}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer local' },
    body: JSON.stringify({ model: MODEL, messages: [{ role: 'system', content: system }, { role: 'user', content: user }] }),
    signal: AbortSignal.timeout(600_000),
  })
  if (!res.ok) throw new Error(`${res.status}: ${(await res.text()).slice(0, 200)}`)
  const body = await res.json() as { choices: { message: { content: string } }[] }
  return body.choices[0].message.content
}

const text = readFileSync(SRC, 'utf8')
const parts: string[] = []
let buf = ''
for (const block of text.split(/\n(?=### )/)) {
  if (buf.length + block.length > 22000 && buf.length > 0) {
    parts.push(buf)
    buf = ''
  }
  buf += block + '\n'
}
if (buf.trim()) parts.push(buf)

console.log('чанков:', parts.length)

const summaries: string[] = []
for (let i = 0; i < parts.length; i++) {
  const s = await chat(
    'Ты конспектируешь технический созвон по проектированию системы. Пиши по-русски, сжато, без воды. Сохраняй названия, термины и конкретные формулировки участников.',
    `Часть ${i + 1} из ${parts.length} транскрипта. Сделай подробный конспект: о чём говорили, какие блоки/компоненты обсуждали, какие решения приняли, какие термины и названия использовали, какие вопросы остались открытыми. Формат — маркированный список по темам.\n\n${parts[i]}`,
  )
  summaries.push(`## Часть ${i + 1}\n\n${s}`)
  console.log('часть', i + 1, 'готова')
}

const merged = await chat(
  'Ты системный аналитик. Собери из конспектов одного созвона единый документ проектирования. Пиши по-русски, структурно, без воды. Не выдумывай того, чего нет в конспектах.',
  `Собери единый разбор созвона по конспектам ниже. Разделы:
1. Цель и контекст созвона.
2. Компоненты и потоки, которые обсуждали (с пояснением, как участники их называли).
3. Принятые решения (списком, с причиной, если названа).
4. Термины и названия (глоссарий).
5. Открытые вопросы и развилки (с вариантами, если обсуждали).
6. Что договорились делать дальше.
7. Ценные формулировки участников (2–5 цитат).

${summaries.join('\n\n')}`,
)

mkdirSync(dirname(OUT), { recursive: true })
writeFileSync(OUT, `# Разбор созвона 2026-11-26 (Ivan + Oxana)\n\n${merged}\n\n---\n\n${summaries.join('\n\n')}\n`, 'utf8')
console.log('готово:', OUT)
