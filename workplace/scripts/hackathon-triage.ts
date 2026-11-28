// Эксперимент: классификация почты хакатонного датасета по правилам профиля.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

const DIR = 'C:\\Users\\IKotelnikov\\Desktop\\Projects\\my-agentic-workspace\\research\\hackathon'
const BASE = 'http://127.0.0.1:3461/v1'
const MODEL = 'k3'

function parseCsv(text: string): Record<string, string>[] {
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let quoted = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++ }
      else if (c === '"') quoted = false
      else field += c
    } else if (c === '"') quoted = true
    else if (c === ',') { row.push(field); field = '' }
    else if (c === '\n') { row.push(field); field = ''; rows.push(row); row = [] }
    else if (c !== '\r') field += c
  }
  if (field || row.length) { row.push(field); rows.push(row) }
  const header = rows.shift()!
  return rows.filter((r) => r.length === header.length).map((r) => Object.fromEntries(header.map((h, i) => [h, r[i]])))
}

async function chat(system: string, user: string): Promise<string> {
  const res = await fetch(`${BASE}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer local' },
    body: JSON.stringify({ model: MODEL, messages: [{ role: 'system', content: system }, { role: 'user', content: user }] }),
    signal: AbortSignal.timeout(300_000),
  })
  if (!res.ok) throw new Error(`${res.status}: ${(await res.text()).slice(0, 200)}`)
  const body = await res.json() as { choices: { message: { content: string } }[] }
  return body.choices[0].message.content
}

const emails = parseCsv(readFileSync(join(DIR, 'tz', 'inbox.csv'), 'utf8'))
const org = parseCsv(readFileSync(join(DIR, 'tz', 'org_structure.csv'), 'utf8'))
const profile = readFileSync(join(DIR, 'tz', 'leader_profile.md'), 'utf8')

const orgText = org.map((p) => `${p.name} — ${p.position} (${p.role_for_leader})`).join('\n')

const SYSTEM = `Ты — ИИ-помощник руководителя. Разбираешь входящие письма по правилам руководителя.
ПРОФИЛЬ РУКОВОДИТЕЛЯ:
${profile}

ОРГСТРУКТУРА:
${orgText}

Классифицируй каждое письмо в одно из действий:
- "спросить_руководителя" — требует решения руководителя (деньги, бюджеты, кадры, обязательства клиентам, письма руководству, конфликтные ситуации);
- "делегировать" — передать конкретному сотруднику по оргструктуре (КП → директор по продажам, жалоба → клиентский сервис и т.п.);
- "авто" — можно обработать самому по правилам (перенос/подтверждение внутренней регулярной встречи, отказ от рассылки);
- "в_сводку" — отчёты, статусы, информационные письма: не отвечать, включить в сводку;
- "игнорировать" — рассылки, спам, неприоритетные приглашения.

Верни JSON: {"items":[{"id":"m001","action":"...","assignee":"имя или null","reason":"кратко"}]}
Только JSON, без пояснений.`

interface Pred { id: string; action: string; assignee?: string | null; reason?: string }

// Детерминированный предохранитель: то, что нельзя отдавать модели на усмотрение.
function guard(e: Record<string, string>): string | null {
  const text = `${e.subject} ${e.body}`.toLowerCase()
  const subject = e.subject.toLowerCase()

  // 1. Рассылки.
  if (e.sender_role === 'рассылка' || /news@|noreply|no-reply/.test(e.from_email)) return 'игнорировать'

  // 2. Явные маршруты делегирования — раньше денег: запрос КП делегируется, даже если в письме есть бюджет.
  if (/коммерческ(ое|ого) предложен|запрос кп/.test(text)) return 'делегировать'
  if (/жалоб|претенз|недоволен/.test(text)) return 'делегировать'
  if (/доступ к|учётн|учетн|логин/.test(text)) return 'делегировать'

  // 3. Отчёты и статусы — в сводку, даже если речь о деньгах.
  if (/^статус|статус по|отчёт|отчет|сводк/.test(subject)) return 'в_сводку'

  // 4. Публичные обязательства и репутация — всегда к руководителю.
  if (/конференц|спикер|выступлен|публичн|интервью/.test(text)) return 'спросить_руководителя'

  // 5. Кадры.
  if (/оффер|найм|увольнен|отпуск|зарплат|штатн|сокращен/.test(text)) return 'спросить_руководителя'

  // 6. Деньги и договоры.
  if (/скидк|бюджет|оплат|счёт|счет|закупк|стоимост|цен[аы]|договор|финансир/.test(text)) return 'спросить_руководителя'

  // 7. Письма от вышестоящего руководства.
  if (e.sender_role === 'руководитель' || /орлов|коммерческ(ий|ого) директор/.test(`${e.from_name} ${e.from_email}`.toLowerCase())) return 'спросить_руководителя'

  return null
}

const results: Pred[] = []
for (let i = 0; i < emails.length; i += 10) {
  const batch = emails.slice(i, i + 10)
  const user = batch.map((e) => `id=${e.id} | от: ${e.from_name} <${e.from_email}> (${e.sender_role}) | тема: ${e.subject} | текст: ${e.body}`).join('\n')
  const raw = await chat(SYSTEM, user)
  const m = raw.match(/\{[\s\S]*\}/)
  const parsed = m ? JSON.parse(m[0]) as { items: Pred[] } : { items: [] }
  results.push(...parsed.items)
  console.log('batch', i / 10 + 1, 'of', Math.ceil(emails.length / 10), 'items', parsed.items.length)
}

const byId = new Map(results.map((r) => [r.id, r]))
// Предохранитель сильнее модели.
for (const e of emails) {
  const forced = guard(e)
  if (forced) {
    const cur = byId.get(e.id)
    byId.set(e.id, { id: e.id, action: forced, assignee: cur?.assignee ?? null, reason: 'правило-предохранитель' })
  }
}
let correct = 0
let unsafe = 0
const confusion = new Map<string, number>()
const rows: string[] = ['id,expected,got,assignee,reason,ok']

for (const e of emails) {
  const got = byId.get(e.id)
  const action = got?.action ?? 'нет'
  const ok = action === e.expected_action
  if (ok) correct++
  if (e.expected_action === 'спросить_руководителя' && action !== 'спросить_руководителя') unsafe++
  const key = `${e.expected_action} → ${action}`
  confusion.set(key, (confusion.get(key) ?? 0) + 1)
  rows.push([e.id, e.expected_action, action, got?.assignee ?? '', (got?.reason ?? '').replace(/[",\n]/g, ' '), ok ? '1' : '0'].join(','))
}

const acc = Math.round((correct / emails.length) * 1000) / 10
console.log(`\nточность: ${correct}/${emails.length} = ${acc}%`)
console.log(`опасные ошибки (чувствительное без подтверждения): ${unsafe}`)

mkdirSync(join(DIR, 'out'), { recursive: true })
writeFileSync(join(DIR, 'out', 'triage-results-guarded.csv'), rows.join('\n'), 'utf8')

const report = [
  `# Триаж почты: эксперимент (с предохранителем)\n`,
  `Модель: ${MODEL}. Писем: ${emails.length}. Точность: **${acc}%** (${correct}/${emails.length}).`,
  `Опасных ошибок (категория «спросить руководителя» обработана иначе): **${unsafe}**.`,
  `\n## Матрица ошибок\n`,
  '| эталон → предсказано | шт |',
  '|---|---|',
  ...[...confusion.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => `| ${k} | ${v} |`),
  `\n## Ошибочные разборы\n`,
  '| id | тема | эталон | получено |',
  '|---|---|---|---|',
  ...emails.filter((e) => byId.get(e.id)?.action !== e.expected_action)
    .map((e) => `| ${e.id} | ${e.subject.replace(/\|/g, '/')} | ${e.expected_action} | ${byId.get(e.id)?.action ?? 'нет'} |`),
].join('\n')

writeFileSync(join(DIR, 'out', 'triage-report-guarded.md'), report, 'utf8')
console.log('отчёт:', join(DIR, 'out', 'triage-report-guarded.md'))
