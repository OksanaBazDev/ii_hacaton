// Генератор диаграмм архитектуры и потоков в SVG.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const OUT = join(process.cwd(), 'docs', 'diagrams')

type Kind = 'in' | 'proc' | 'human' | 'agent' | 'store' | 'tele' | 'future'

const STYLE: Record<Kind, { fill: string; stroke: string; dash?: string }> = {
  in: { fill: '#eef2ff', stroke: '#6366f1' },
  proc: { fill: '#ecfdf5', stroke: '#10b981' },
  human: { fill: '#eff6ff', stroke: '#3b82f6' },
  agent: { fill: '#fff7ed', stroke: '#f97316' },
  store: { fill: '#f8fafc', stroke: '#0f172a' },
  tele: { fill: '#f1f5f9', stroke: '#94a3b8' },
  future: { fill: '#ffffff', stroke: '#94a3b8', dash: '7 5' },
}

interface Box {
  id: string
  x: number
  y: number
  w: number
  h: number
  title: string
  lines?: string[]
  kind?: Kind
}

interface Edge {
  points: [number, number][]
  label?: string
  dashed?: boolean
  color?: string
  labelAt?: [number, number]
  both?: boolean
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

function box(b: Box): string {
  const s = STYLE[b.kind ?? 'proc']
  const dash = s.dash ? ` stroke-dasharray="${s.dash}"` : ''
  const lines = (b.lines ?? []).map((l, i) =>
    `<text x="${b.x + 18}" y="${b.y + 62 + i * 19}" font-size="13" fill="#475569">${esc(l)}</text>`).join('')
  return `<g>
    <rect x="${b.x}" y="${b.y}" width="${b.w}" height="${b.h}" rx="12" fill="${s.fill}" stroke="${s.stroke}" stroke-width="2"${dash}/>
    <text x="${b.x + 18}" y="${b.y + 34}" font-size="16" font-weight="600" fill="#0f172a">${esc(b.title)}</text>
    ${lines}
  </g>`
}

function edge(e: Edge): string {
  const d = e.points.map((p, i) => `${i === 0 ? 'M' : 'L'}${p[0]},${p[1]}`).join(' ')
  const color = e.color ?? '#475569'
  const dash = e.dashed ? ' stroke-dasharray="6 5"' : ''
  const start = e.both ? ' marker-start="url(#arrL)"' : ''
  const label = e.label
    ? `<text x="${(e.labelAt ?? [e.points[0][0], e.points[0][1] - 8])[0]}" y="${(e.labelAt ?? [0, 0])[1]}" font-size="12" fill="#64748b">${esc(e.label)}</text>`
    : ''
  return `<path d="${d}" fill="none" stroke="${color}" stroke-width="2"${dash} marker-end="url(#arr)"${start}/>${label}`
}

function svg(width: number, height: number, title: string, subtitle: string, boxes: Box[], edges: Edge[]): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <defs>
    <marker id="arr" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0,0 L10,5 L0,10 z" fill="#475569"/>
    </marker>
    <marker id="arrL" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0,0 L10,5 L0,10 z" fill="#94a3b8"/>
    </marker>
    <style>.t{font-family:"Segoe UI",Arial,sans-serif;fill:#0f172a}</style>
  </defs>
  <rect width="${width}" height="${height}" fill="#ffffff"/>
  <text x="40" y="52" class="t" font-size="28" font-weight="700">${esc(title)}</text>
  <text x="40" y="80" class="t" font-size="14" fill="#64748b">${esc(subtitle)}</text>
  ${boxes.map(box).join('\n')}
  ${edges.map(edge).join('\n')}
</svg>`
}

// ---------- 1. Приём задачи-информации ----------
const d1: Box[] = [
  { id: 'ch', x: 30, y: 170, w: 230, h: 150, kind: 'in', title: 'Входной канал', lines: ['звонок / расшифровка', 'почта', 'Telegram', 'голосовое боту', 'Jira / ручной ввод'] },
  { id: 'cn', x: 310, y: 185, w: 180, h: 120, kind: 'proc', title: 'Коннектор', lines: ['входящий канал', 'формат → сигнал'] },
  { id: 'pa', x: 540, y: 155, w: 300, h: 180, kind: 'proc', title: 'Система разбора', lines: ['факты (в т.ч. деньги)', 'черновики задач', 'решения', 'обещания', 'люди · встречи'] },
  { id: 'pe', x: 890, y: 185, w: 230, h: 120, kind: 'human', title: 'Ожидание', lines: ['подтверждения', 'человеком'] },
  { id: 'ed', x: 1170, y: 185, w: 230, h: 120, kind: 'human', title: 'Правки', lines: ['и утверждение', 'чатик с агентом'] },
  { id: 'kb', x: 1450, y: 165, w: 300, h: 160, kind: 'store', title: 'База знаний', lines: ['факты · люди · задачи', 'решения · обещания', 'проекты · организации'] },
  { id: 'au', x: 1170, y: 380, w: 230, h: 120, kind: 'agent', title: 'Автоматизация', lines: ['календарь «возможно»', 'публикация в Jira', 'удаление отклонённого'] },
  { id: 'te', x: 540, y: 560, w: 560, h: 84, kind: 'tele', title: 'Трассировка и телеметрия', lines: ['кто, когда, что правил и утверждал — со всех компонентов'] },
  { id: 'an', x: 1170, y: 560, w: 300, h: 84, kind: 'tele', title: 'Система анализа', lines: ['предлагает автоматизировать правила'] },
]

const d1e: Edge[] = [
  { points: [[260, 245], [306, 245]] },
  { points: [[490, 245], [536, 245]] },
  { points: [[840, 245], [886, 245]] },
  { points: [[1120, 245], [1166, 245]] },
  { points: [[1400, 245], [1446, 245]] },
  { points: [[710, 155], [710, 100], [1600, 100], [1600, 161]], label: 'контекст базы знаний', labelAt: [1080, 92], dashed: true, both: true },
  { points: [[1005, 305], [1005, 340], [1285, 340], [1285, 376]], label: 'до утверждения (черновики)', labelAt: [1012, 334], dashed: true },
  { points: [[1400, 305], [1400, 340], [1285, 340], [1285, 376]], dashed: true },
  { points: [[1400, 440], [1610, 440], [1610, 329]] },
  { points: [[1005, 305], [1005, 520], [820, 520], [820, 556]], dashed: true },
  { points: [[1285, 305], [1285, 520], [1000, 520], [1000, 556]], dashed: true },
  { points: [[1400, 440], [1400, 520], [1100, 520], [1100, 556]], dashed: true },
  { points: [[1100, 602], [1166, 602]] },
]

// ---------- 2. Работа над человеческой задачей ----------
const d2: Box[] = [
  { id: 'todo', x: 30, y: 200, w: 200, h: 110, kind: 'in', title: 'To Do', lines: ['задача открыта'] },
  { id: 'prog', x: 270, y: 200, w: 200, h: 110, kind: 'human', title: 'In Progress', lines: ['человек взял в работу'] },
  { id: 'ctx', x: 510, y: 180, w: 280, h: 150, kind: 'proc', title: 'Контекст', lines: ['вся база знаний', 'внешние источники', 'Confluence по ссылкам'] },
  { id: 'plan', x: 830, y: 170, w: 300, h: 170, kind: 'agent', title: 'Черновик решения', lines: ['что найти', 'какие подзадачи', 'кому делегировать', 'предложения по выполнению'] },
  { id: 'rev', x: 1170, y: 180, w: 220, h: 150, kind: 'human', title: 'Человек', lines: ['дорабатывает план', 'пишет людям', 'ставит статусы'] },
  { id: 'act', x: 1430, y: 180, w: 220, h: 150, kind: 'agent', title: 'Агент', lines: ['создаёт задачи людям', 'встречи и напоминания', 'внешние действия'] },
  { id: 'ext', x: 830, y: 420, w: 300, h: 110, kind: 'proc', title: 'Коннекторы и MCP', lines: ['Jira · Confluence · почта', 'данные для решения'] },
  { id: 'out1', x: 1170, y: 420, w: 220, h: 90, kind: 'store', title: 'Задачи людям', lines: ['в их трекеры'] },
  { id: 'out2', x: 1430, y: 420, w: 220, h: 90, kind: 'store', title: 'Задачи агенту', lines: ['в нашем трекере'] },
]

const d2e: Edge[] = [
  { points: [[230, 255], [266, 255]] },
  { points: [[470, 255], [506, 255]] },
  { points: [[790, 255], [826, 255]] },
  { points: [[1130, 255], [1166, 255]] },
  { points: [[1390, 255], [1426, 255]] },
  { points: [[980, 340], [980, 416]], dashed: true, both: true, label: 'подтягивает', labelAt: [988, 380] },
  { points: [[1280, 330], [1280, 392], [980, 392], [980, 344]], dashed: true, label: 'доработка', labelAt: [1090, 384] },
  { points: [[1400, 330], [1400, 416]] },
  { points: [[1540, 330], [1540, 416]] },
]

// ---------- 3. Работа над агентской задачей ----------
const d3: Box[] = [
  { id: 'take', x: 30, y: 200, w: 230, h: 120, kind: 'agent', title: 'Агент берёт задачу', lines: ['по таймеру', 'или по очереди'] },
  { id: 'chk', x: 300, y: 200, w: 250, h: 120, kind: 'proc', title: 'Проверка', lines: ['возможно ли выполнить', 'есть ли данные'] },
  { id: 'dr', x: 590, y: 170, w: 300, h: 180, kind: 'agent', title: 'Черновик действий', lines: ['создать встречу', 'напоминание', 'задача в Jira', 'страница в Confluence'] },
  { id: 'rv', x: 940, y: 80, w: 250, h: 120, kind: 'human', title: 'Ревью человеком', lines: ['если требует контроля'] },
  { id: 'ap', x: 940, y: 320, w: 250, h: 120, kind: 'proc', title: 'Заливка в прод', lines: ['если можно автоматически', 'внешние системы'] },
  { id: 'rs', x: 30, y: 400, w: 230, h: 110, kind: 'tele', title: 'Отложить', lines: ['новое время', 'или условие'] },
  { id: 'cn', x: 590, y: 430, w: 300, h: 110, kind: 'proc', title: 'Коннекторы', lines: ['Jira · Confluence', 'почта · календарь'] },
  { id: 'tel', x: 940, y: 500, w: 250, h: 90, kind: 'tele', title: 'Телеметрия', lines: ['каждый шаг агента'] },
]

const d3e: Edge[] = [
  { points: [[260, 260], [296, 260]] },
  { points: [[425, 320], [425, 355], [145, 355], [145, 396]], dashed: true, label: 'нельзя', labelAt: [330, 348] },
  { points: [[550, 260], [586, 260]] },
  { points: [[890, 230], [936, 180]], label: 'если нужен контроль', labelAt: [760, 158] },
  { points: [[890, 270], [936, 350]], label: 'если можно автоматически', labelAt: [780, 330] },
  { points: [[1190, 200], [1190, 280], [1065, 280], [1065, 316]], dashed: true },
  { points: [[740, 350], [740, 426]] },
  { points: [[890, 460], [936, 460], [1065, 460], [1065, 440]] },
  { points: [[1065, 440], [1065, 496]], dashed: true },
]

// ---------- 4. Агент встреч ----------
const d4: Box[] = [
  { id: 'self', x: 40, y: 140, w: 220, h: 100, kind: 'human', title: 'Идём сами', lines: ['присутствуем лично'] },
  { id: 'bot', x: 40, y: 290, w: 220, h: 100, kind: 'agent', title: 'Отправляем бота', lines: ['по таймеру', 'вместо человека'] },
  { id: 'tr', x: 340, y: 185, w: 280, h: 160, kind: 'proc', title: 'Транскрибация', lines: ['GigaAM, на лету', 'диаризация по спикерам', 'куски ~3:30'] },
  { id: 'in', x: 690, y: 200, w: 260, h: 130, kind: 'store', title: 'Входной канал', lines: ['тот же разбор,', 'что и для писем'] },
  { id: 'ft', x: 1020, y: 120, w: 420, h: 260, kind: 'future', title: 'Roadmap (не в этой итерации)', lines: ['анализ в реальном времени и реакции', 'подсказки из базы знаний', 'уведомление «тебя требуют» в Telegram', 'общение через аватара', 'ответы на вопросы на встрече'] },
]

const d4e: Edge[] = [
  { points: [[260, 190], [300, 190], [300, 240], [336, 240]] },
  { points: [[260, 340], [300, 340], [300, 290], [336, 290]] },
  { points: [[620, 265], [686, 265]] },
  { points: [[950, 265], [1016, 265]], dashed: true },
]

mkdirSync(OUT, { recursive: true })
const files: [string, string][] = [
  ['01-intake.svg', svg(1780, 680, 'Приём задачи-информации', 'Входной сигнал → коннектор → разбор → утверждение человеком → база знаний и автоматизации', d1, d1e)],
  ['02-human-task.svg', svg(1700, 560, 'Работа над человеческой задачей', 'Задача открыта человеком: контекст → черновик плана → доработка → делегирование', d2, d2e)],
  ['03-agent-task.svg', svg(1260, 640, 'Работа над агентской задачей', 'Агент берёт задачу по таймеру или очереди; ветки «требует контроля» и «автоматически»', d3, d3e)],
  ['04-meeting-agent.svg', svg(1480, 460, 'Агент встреч', 'Присутствие или бот → транскрибация → входной канал разбора; roadmap за рамками итерации', d4, d4e)],
]

for (const [name, content] of files) {
  writeFileSync(join(OUT, name), content, 'utf8')
  console.log('written', name)
}
