// FILE: workplace/src/agent/tasks/digest.ts
// VERSION: 0.1.0
// START_MODULE_CONTRACT
//   PURPOSE: Собирает текст утреннего дайджеста для Telegram и разбирает callback-кнопки решений.
//   SCOPE: buildDigest (текст + inline-клавиатура + счётчик усечённых решений), parseCallback,
//          локальные форматтеры строк и подгонка текста под лимит 3900 символов.
//   DEPENDS: нет: чистые функции без сети, БД и внешних пакетов.
//   LINKS: workplace/src/connectors/telegram.ts (sendMessage/editMessageText), tests/unit/digest.test.ts
//   ROLE: RUNTIME
//   MAP_MODE: EXPORTS
// END_MODULE_CONTRACT
//
// START_MODULE_MAP
//   DigestDecision - решение, ждущее ответа руководителя
//   DigestPlan - план дня: дата, сводка, блоки
//   DigestInput - вход сборки: план, очередь решений, лимит решений (default 5)
//   InlineButton - одна inline-кнопка Telegram: текст + callback_data
//   DigestMessage - выход: текст, клавиатура, число решений вне лимита
//   buildDigest - собирает сообщение и клавиатуру, укладывая текст в лимит Telegram
//   parseCallback - разбирает callback_data видов approve|reject|open, иначе null
// END_MODULE_MAP

/** Лимит текста: у Telegram 4096, оставляем запас на служебные символы. */
const MAX_TEXT_LENGTH = 3900
/** Больше восьми блоков в утреннем сообщении не показываем: нечитаемо. */
const MAX_BLOCKS = 8
const DEFAULT_MAX_DECISIONS = 5
/** Причина решения — одна короткая фраза, иначе сообщение распухает. */
const REASON_LIMIT = 160

const ELLIPSIS = '…'
const BULLET = '•'
const BLOCK_DASH = '–'
const DECISION_DASH = '—'
const DECISIONS_HEADER = 'Ждут решения:'
const EMPTY_BLOCK_TITLE = 'Без названия'

export interface DigestDecision {
  id: string
  action: string
  subject: string
  reason: string
  category?: string
  assignee?: string | null
}

const CATEGORY_LABELS: Record<string, string> = {
  'обязательства_клиентам': 'клиенты',
  'деньги': 'деньги',
  'кадры': 'кадры',
  'руководство': 'руководство',
  'продажи': 'продажи',
  'рассылка': 'рассылка',
}

function categoryLabel(value: string | undefined): string {
  if (!value) return ''
  return CATEGORY_LABELS[value] ?? value.replace(/_/g, ' ')
}

export interface DigestPlan {
  date: string
  summary: string
  blocks: { start: string; end: string; title: string; kind: string }[]
}

export interface DigestInput {
  plan: DigestPlan
  decisions: DigestDecision[]
  maxDecisions?: number
}

export interface InlineButton {
  text: string
  callback_data: string
}

export interface DigestMessage {
  text: string
  keyboard: InlineButton[][]
  truncated: number
}

/** Строка сообщения; у строк решений хранится ссылка на кнопку. */
interface DigestLine {
  text: string
  decision?: { id: string; number: number }
}

// START_METHOD_clean
// START_CONTRACT: clean
//   PURPOSE: Приводит поле к одной строке и убирает сырые угловые скобки.
//   INPUTS: { value: string | null | undefined - произвольное поле плана/решения }
//   OUTPUTS: { string - схлопнутые пробелы, trim, "<"→"‹", ">"→"›" }
//   SIDE_EFFECTS: нет
//   LINKS: buildDigest (все пользовательские поля идут через clean)
// END_CONTRACT: clean
function clean(value: string | null | undefined): string {
  if (typeof value !== 'string') return ''
  return value
    .replace(/[\s\u0000-\u001f]+/g, ' ')
    .trim()
    .replace(/</g, '‹')
    .replace(/>/g, '›')
}
// END_METHOD_clean

// START_METHOD_brief
// START_CONTRACT: brief
//   PURPOSE: Укорачивает причину решения, чтобы строка оставалась читаемой.
//   INPUTS: { value: string - уже очищенная причина }
//   OUTPUTS: { string - не длиннее REASON_LIMIT, с "…" при обрезке }
//   SIDE_EFFECTS: нет
//   LINKS: formatDecisionLine
// END_CONTRACT: brief
function brief(value: string): string {
  if (value.length <= REASON_LIMIT) return value
  return value.slice(0, REASON_LIMIT - 1).trimEnd() + ELLIPSIS
}
// END_METHOD_brief

// START_METHOD_normalizeDecisionLimit
// START_CONTRACT: normalizeDecisionLimit
//   PURPOSE: Приводит maxDecisions к целому неотрицательному числу.
//   INPUTS: { value: number | undefined - лимит из входа }
//   OUTPUTS: { number - 0 при нуле/минусе, default 5 при отсутствии или NaN }
//   SIDE_EFFECTS: нет
//   LINKS: buildDigest
// END_CONTRACT: normalizeDecisionLimit
function normalizeDecisionLimit(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_MAX_DECISIONS
  if (value <= 0) return 0
  return Math.floor(value)
}
// END_METHOD_normalizeDecisionLimit

// START_METHOD_formatBlockLine
// START_CONTRACT: formatBlockLine
//   PURPOSE: Форматирует блок плана в строку "• 09:00–09:30 Встреча".
//   INPUTS: { block: DigestPlan['blocks'][number] - start, end, title, kind }
//   OUTPUTS: { string - одна строка с маркером "•"; title не теряется }
//   SIDE_EFFECTS: нет
//   LINKS: buildDigest, clean
// END_CONTRACT: formatBlockLine
function formatBlockLine(block: DigestPlan['blocks'][number]): string {
  const start = clean(block?.start)
  const end = clean(block?.end)
  const title = clean(block?.title) || EMPTY_BLOCK_TITLE

  // START_BLOCK_BLOCK_TIME
  const shortTime = (value: string): string => {
    const iso = value.match(/T(\d{2}:\d{2})/)
    if (!iso) return value
    const parsed = new Date(value)
    if (Number.isNaN(parsed.getTime())) return iso[1]
    const tz = process.env.WORKPLACE_TZ ?? 'Europe/Moscow'
    return new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit', timeZone: tz }).format(parsed)
  }
  const startShort = shortTime(start)
  const endShort = shortTime(end)
  let time = ''
  if (clean(block?.kind) !== 'задача') {
    if (startShort && endShort) time = startShort === endShort ? startShort : `${startShort}${BLOCK_DASH}${endShort}`
    else time = startShort || endShort
  }
  // END_BLOCK_BLOCK_TIME

  return `${BULLET} ${time ? `${time} ` : ''}${title}`
}
// END_METHOD_formatBlockLine

// START_METHOD_formatDecisionLine
// START_CONTRACT: formatDecisionLine
//   PURPOSE: Форматирует решение в строку "1) [действие] тема — причина".
//   INPUTS: { decision: DigestDecision - id/action/subject/reason, number: number - видимый номер (1-based) }
//   OUTPUTS: { string - одна строка; пустая тема заменяется id, пустая причина не рисует тире }
//   SIDE_EFFECTS: нет
//   LINKS: buildDigest, clean, brief
// END_CONTRACT: formatDecisionLine
function formatDecisionLine(decision: DigestDecision, number: number): string {
  const action = clean(decision?.action)
  const subject = clean(decision?.subject) || clean(decision?.id)
  const reason = brief(clean(decision?.reason))
  const category = categoryLabel(decision?.category)
  const head = `${number})${action ? ` [${action}]` : ''}${category ? ` [${category}]` : ''} ${subject}`.trimEnd()

  const assignee = clean(decision?.assignee)
  const delegatedTo = /делегир/i.test(action) && assignee ? ` ${DECISION_DASH} ${assignee}` : ''
  return reason ? `${head} ${DECISION_DASH} ${reason}${delegatedTo}` : `${head}${delegatedTo}`
}
// END_METHOD_formatDecisionLine

// START_METHOD_buildDigest
// START_CONTRACT: buildDigest
//   PURPOSE: Собирает сообщение дайджеста: заголовок, сводка, блоки, решения, клавиатура.
//   INPUTS: { input: DigestInput - plan, decisions, maxDecisions (default 5) }
//   OUTPUTS: { DigestMessage - text ≤ 3900, keyboard (ряд на видимое решение), truncated = решения вне лимита }
//   SIDE_EFFECTS: нет
//   LINKS: parseCallback, formatBlockLine, formatDecisionLine, docs/implementation-plan.md (T2)
// END_CONTRACT: buildDigest
export function buildDigest(input: DigestInput): DigestMessage {
  const limit = normalizeDecisionLimit(input.maxDecisions)
  const blockRank = (kind: string): number => {
    const k = clean(kind)
    if (k === 'встреча') return 0
    if (k === 'фокус') return 1
    return 2
  }
  const blocks = [...(input.plan.blocks ?? [])]
    .sort((a, b) => blockRank(a.kind) - blockRank(b.kind) || clean(a.start).localeCompare(clean(b.start)))
    .slice(0, MAX_BLOCKS)
  // Решение без id нельзя отправить кнопкой: parseCallback отвергнет пустой id.
  const decisions = (input.decisions ?? [])
    .filter((decision) => typeof decision?.id === 'string' && decision.id.trim().length > 0)
    .sort((a, b) => {
      const rank = (action: string) => {
        const lower = action.toLowerCase()
        if (lower.includes('руководител')) return 0
        if (lower.includes('делегир')) return 1
        return 2
      }
      return rank(a.action) - rank(b.action)
    })
  const shown = decisions.slice(0, limit)
  const truncated = decisions.length - shown.length

  // START_BLOCK_BUILD_LINES
  const lines: DigestLine[] = [{ text: `**План на ${clean(input.plan.date) || 'сегодня'}**` }]

  const summary = clean(input.plan.summary)
  if (summary) lines.push({ text: summary })

  if (blocks.length > 0) {
    lines.push({ text: '' })
    for (const block of blocks) lines.push({ text: formatBlockLine(block) })
  }

  if (shown.length > 0) {
    lines.push({ text: '' })
    let number = 0
    let currentGroup = ''
    for (const decision of shown) {
      const lower = decision.action.toLowerCase()
      const group = lower.includes('руководител')
        ? '**Ждут только руководителя:**'
        : lower.includes('делегир')
          ? '**Можно делегировать:**'
          : '**Остальное:**'
      if (group !== currentGroup) {
        if (currentGroup) lines.push({ text: '' })
        lines.push({ text: group })
        currentGroup = group
      }
      number += 1
      lines.push({
        text: formatDecisionLine(decision, number),
        decision: { id: decision.id.trim(), number },
      })
    }
  }

  if (truncated > 0) lines.push({ text: `${ELLIPSIS}и ещё ${truncated}` })
  // END_BLOCK_BUILD_LINES

  // START_BLOCK_FIT_TEXT
  const full = lines.map((line) => line.text).join('\n')
  let kept: DigestLine[] = lines
  let text = full

  if (full.length > MAX_TEXT_LENGTH) {
    kept = []
    let length = 0
    for (const line of lines) {
      const added = kept.length === 0 ? line.text.length : line.text.length + 1
      if (length + added > MAX_TEXT_LENGTH - ELLIPSIS.length) break
      kept.push(line)
      length += added
    }

    if (kept.length === 0) {
      // Вырожденный случай: одна строка длиннее лимита — режем посимвольно.
      text = lines[0].text.slice(0, MAX_TEXT_LENGTH - ELLIPSIS.length).trimEnd() + ELLIPSIS
    } else {
      text = kept.map((line) => line.text).join('\n').trimEnd() + ELLIPSIS
    }
  }
  // END_BLOCK_FIT_TEXT

  // START_BLOCK_BUILD_KEYBOARD
  // Кнопки только для решений, которые реально видны в тексте.
  const keyboard: InlineButton[][] = []
  for (const line of kept) {
    if (!line.decision) continue
    const { id, number } = line.decision
    keyboard.push([
      { text: `✅ ${number}`, callback_data: `approve:${id}` },
      { text: `❌ ${number}`, callback_data: `reject:${id}` },
    ])
  }
  // END_BLOCK_BUILD_KEYBOARD

  return { text, keyboard, truncated }
}
// END_METHOD_buildDigest

// START_METHOD_parseCallback
// START_CONTRACT: parseCallback
//   PURPOSE: Разбирает callback_data inline-кнопки в вид и id решения.
//   INPUTS: { data: string - строка вида "approve:<id>" | "reject:<id>" | "open:<id>" }
//   OUTPUTS: { {kind,id} | null - null на мусор, непустой id обязателен; id может содержать ":" }
//   SIDE_EFFECTS: нет
//   LINKS: buildDigest (строит callback_data), workplace/src/api/telegram.ts (обработчик)
// END_CONTRACT: parseCallback
export function parseCallback(
  data: string,
): { kind: 'approve' | 'reject' | 'open'; id: string } | null {
  if (typeof data !== 'string') return null

  const raw = data.trim()
  if (!raw) return null

  const separator = raw.indexOf(':')
  if (separator <= 0) return null

  const kind = raw.slice(0, separator)
  // START_BLOCK_PARSE_ID
  const id = raw.slice(separator + 1).trim()
  if (!id) return null
  // END_BLOCK_PARSE_ID

  // START_BLOCK_PARSE_KIND
  if (kind !== 'approve' && kind !== 'reject' && kind !== 'open') return null
  return { kind, id }
  // END_BLOCK_PARSE_KIND
}
// END_METHOD_parseCallback
