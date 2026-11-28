// FILE: workplace/scripts/avatar-listener.ts
// Слушает живой транскрипт встречи (meeting-recorder пишет meeting.md по ходу)
// и отвечает голосом аватара, когда к нему обращаются.
//
// Запуск:
//   node --env-file=.env scripts/avatar-listener.ts \
//     --dir C:\...\meeting-recorder\data\meetings\2026-11-27_... \
//     --tenant develonica --project dev-sdls
//
// Проверка одного файла:
//   node scripts/avatar-listener.ts --file test.md --once --no-speak

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

interface Utterance {
  key: string
  speaker: string
  text: string
}

const argv = process.argv.slice(2)
const arg = (name: string, fallback = ''): string => {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback
}
const flag = (name: string): boolean => argv.includes(`--${name}`)

const API = arg('api', process.env.WORKPLACE_API ?? 'http://127.0.0.1:4173')
let TENANT = arg('tenant', process.env.AVATAR_TENANT ?? 'develonica')
let PROJECT = arg('project', process.env.AVATAR_PROJECT ?? '')
const ONCE = flag('once')
const NO_SPEAK = flag('no-speak')
const WAKE = /(?:^|[.!?]\s*)(?:слушай[,\s]+|эй[,\s]+)?(аватар|ассистент|иван)(?=[\s,.:;!?—-]|$)/iu
const QUESTION = /(\?|^(что|как|какой|какая|какие|когда|где|сколько|почему|зачем|можно|расскажи|покажи|найди|напомни)\b)/iu
const SECOND_PERSON = /\b(ты|тебя|тебе|твой|твоя|твои|твоё)\b/iu
let respondAll = false

function latestMeetingDir(): string | null {
  const root = arg('root', process.env.MEETING_ROOT ?? 'C:\\Users\\IKotelnikov\\Desktop\\Projects\\meeting-recorder\\data\\meetings')
  if (!existsSync(root)) return null
  const dirs = readdirSync(root)
    .map((name) => ({ name, path: join(root, name), mtime: statSync(join(root, name)).mtimeMs }))
    .filter((d) => statSync(d.path).isDirectory())
    .sort((a, b) => b.mtime - a.mtime)
  return dirs[0]?.path ?? null
}

function parseUtterances(markdown: string): Utterance[] {
  const out: Utterance[] = []
  const lines = markdown.split(/\r?\n/)
  let current: Utterance | null = null
  const flush = () => {
    if (current && current.text.trim()) out.push({ ...current, text: current.text.trim() })
    current = null
  }
  for (const line of lines) {
    const heading = /^###\s+(\S+)\s+—\s+(.+)$/.exec(line)
    if (heading) {
      flush()
      current = { key: `${heading[1]}|${heading[2]}`, speaker: heading[2].trim(), text: '' }
      continue
    }
    if (current && line.trim() && !line.startsWith('<a id=')) current.text += `${line.trim()} `
  }
  flush()
  return out
}

function extractQuestion(text: string): string | null {
  const match = WAKE.exec(text)
  if (match) {
    const tail = text.slice((match.index ?? 0) + match[0].length)
      .replace(/^[\s,.:;!?—-]+/u, '')
      .trim()
    return tail.length >= 3 ? tail : text.trim()
  }
  if (SECOND_PERSON.test(text) && QUESTION.test(text)) return text.trim()
  return null
}

async function answer(question: string, context: string): Promise<void> {
  const body = { question, context, tenantId: TENANT, projectId: PROJECT, speak: !NO_SPEAK }
  try {
    const res = await fetch(`${API}/api/avatar/answer`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    const data = (await res.json()) as { answer?: string; error?: string; spoken?: boolean; speakError?: string }
    if (!res.ok) {
      console.log('[listener] ошибка ответа:', data.error ?? res.status)
      return
    }
    console.log(`[listener] Q: ${question}`)
    console.log(`[listener] A: ${data.answer}`)
    console.log(`[listener] озвучено: ${data.spoken === true}${data.speakError ? ` (${data.speakError})` : ''}`)
  } catch (e) {
    console.log('[listener] API недоступен:', e instanceof Error ? e.message : String(e))
  }
}

async function resolveScope(dir: string): Promise<void> {
  if (PROJECT) return
  let title = ''
  let link = ''
  let participantCount = 0
  try {
    const meta = JSON.parse(readFileSync(join(dir, 'meeting.json'), 'utf8')) as { title?: string; link?: string; url?: string; web_url?: string; participants?: unknown[] }
    title = meta.title ?? ''
    link = meta.link ?? meta.url ?? meta.web_url ?? ''
    participantCount = Array.isArray(meta.participants) ? meta.participants.length : 0
  } catch {
    /* нет meeting.json — останется title из имени папки */
  }
  respondAll = participantCount > 0 && participantCount <= 2
  if (!title) title = dir.split(/[\\/]/).pop() ?? ''
  try {
    const query = `title=${encodeURIComponent(title)}${link ? `&link=${encodeURIComponent(link)}` : ''}`
    const res = await fetch(`${API}/api/avatar/scope?${query}`)
    const data = (await res.json()) as { tenantId?: string; projectId?: string | null; source?: string }
    if (data.tenantId) TENANT = data.tenantId
    if (data.projectId) PROJECT = data.projectId
    console.log(`[listener] скоуп из ${data.source}: ${TENANT}/${PROJECT || '—'} (встреча: ${title})`)
  } catch (e) {
    console.log('[listener] скоуп не определён:', e instanceof Error ? e.message : String(e))
  }
}

async function main(): Promise<void> {
  const fixedFile = arg('file', '')
  const dir = arg('dir', fixedFile ? '' : latestMeetingDir() ?? '')
  const file = fixedFile || join(dir, 'meeting.md')
  if (!fixedFile && dir) await resolveScope(dir)
  console.log(`[listener] файл: ${file}`)
  console.log(`[listener] тенант: ${TENANT}, проект: ${PROJECT}, озвучка: ${!NO_SPEAK}`)
  if (!existsSync(file)) {
    console.log('[listener] файл ещё не создан, жду')
    if (ONCE) return
  }

  let seen = new Set<string>()
  let history: string[] = []
  let followUpUntil = 0
  if (!ONCE && existsSync(file)) {
    // при старте не отвечаем на старые реплики
    for (const u of parseUtterances(readFileSync(file, 'utf8'))) seen.add(u.key)
  }

  const tick = async () => {
    if (!existsSync(file)) return
    const utterances = parseUtterances(readFileSync(file, 'utf8'))
    const fresh = ONCE ? utterances.slice(-1) : utterances.filter((u) => !seen.has(u.key))
    for (const u of fresh) {
      seen.add(u.key)
      if (/аватар/i.test(u.speaker)) continue
      history.push(`${u.speaker}: ${u.text}`)
      if (history.length > 20) history = history.slice(-20)
      let question = extractQuestion(u.text)
      if (!question && followUpUntil > Date.now() && QUESTION.test(u.text)) question = u.text.trim()
      if (!question && respondAll && QUESTION.test(u.text)) question = u.text.trim()
      if (!question) continue
      await answer(question, history.slice(-8).join('\n'))
      followUpUntil = Date.now() + 60_000
    }
  }

  await tick()
  if (ONCE) return
  setInterval(() => { tick().catch(() => {}) }, Number(arg('interval', '3000')))
}

await main()
