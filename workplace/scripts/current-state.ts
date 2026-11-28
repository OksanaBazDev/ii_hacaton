// Текущая картина: архитектура и сквозной поток. Рендер в docs/current-*.svg + png.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const OUT = join(process.cwd(), 'docs')
type Kind = 'in' | 'proc' | 'human' | 'agent' | 'store' | 'tele' | 'ext'

const STYLE: Record<Kind, { fill: string; stroke: string }> = {
  in: { fill: '#eef2ff', stroke: '#6366f1' },
  proc: { fill: '#ecfdf5', stroke: '#10b981' },
  human: { fill: '#eff6ff', stroke: '#3b82f6' },
  agent: { fill: '#fff7ed', stroke: '#f97316' },
  store: { fill: '#f8fafc', stroke: '#0f172a' },
  tele: { fill: '#f1f5f9', stroke: '#94a3b8' },
  ext: { fill: '#fdf2f8', stroke: '#db2777' },
}

interface Box { id: string; x: number; y: number; w: number; h: number; title: string; lines?: string[]; kind?: Kind }
interface Edge { points: [number, number][]; label?: string; dashed?: boolean; both?: boolean; labelAt?: [number, number] }

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

function box(b: Box): string {
  const s = STYLE[b.kind ?? 'proc']
  const lines = (b.lines ?? []).map((l, i) =>
    `<text x="${b.x + 14}" y="${b.y + 52 + i * 17}" font-size="12" fill="#475569">${esc(l)}</text>`).join('')
  return `<g><rect x="${b.x}" y="${b.y}" width="${b.w}" height="${b.h}" rx="10" fill="${s.fill}" stroke="${s.stroke}" stroke-width="2"/>
  <text x="${b.x + 14}" y="${b.y + 28}" font-size="14" font-weight="600" fill="#0f172a">${esc(b.title)}</text>${lines}</g>`
}

function edge(e: Edge): string {
  const d = e.points.map((p, i) => `${i === 0 ? 'M' : 'L'}${p[0]},${p[1]}`).join(' ')
  const dash = e.dashed ? ' stroke-dasharray="6 5"' : ''
  const both = e.both ? ' marker-start="url(#arrL)"' : ''
  const label = e.label ? `<text x="${(e.labelAt ?? [e.points[0][0], e.points[0][1] - 6])[0]}" y="${(e.labelAt ?? [0, 0])[1]}" font-size="11" fill="#64748b">${esc(e.label)}</text>` : ''
  return `<path d="${d}" fill="none" stroke="#475569" stroke-width="1.6"${dash} marker-end="url(#arr)"${both}/>${label}`
}

function svg(w: number, h: number, title: string, subtitle: string, boxes: Box[], edges: Edge[]): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
  <defs>
    <marker id="arr" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="#475569"/></marker>
    <marker id="arrL" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="#94a3b8"/></marker>
  </defs>
  <rect width="${w}" height="${h}" fill="#ffffff"/>
  <text x="40" y="46" font-family="Segoe UI,Arial" font-size="24" font-weight="700" fill="#0f172a">${esc(title)}</text>
  <text x="40" y="72" font-family="Segoe UI,Arial" font-size="13" fill="#64748b">${esc(subtitle)}</text>
  ${boxes.map(box).join('\n')}
  ${edges.map(edge).join('\n')}
</svg>`
}

// ---------- Архитектура ----------
const A: Box[] = [
  { id: 'ex', x: 30, y: 100, w: 250, h: 70, kind: 'ext', title: 'Exchange (EWS)', lines: ['почта и календарь'] },
  { id: 'tg', x: 310, y: 100, w: 210, h: 70, kind: 'ext', title: 'Telegram', lines: ['бот и кнопки'] },
  { id: 'ja', x: 550, y: 100, w: 220, h: 70, kind: 'ext', title: 'Jira Альфа', lines: ['закрытый контур'] },
  { id: 'jd', x: 800, y: 100, w: 250, h: 70, kind: 'ext', title: 'Jira + Confluence Девелоники', lines: ['DVLENGEXL, DTCQ'] },
  { id: 'llm', x: 1080, y: 100, w: 220, h: 70, kind: 'ext', title: 'Шлюз LLM :3461', lines: ['k3, эмбеддинги'] },

  { id: 'mb', x: 30, y: 220, w: 250, h: 80, kind: 'proc', title: 'mail bridge', lines: ['docker exec, EWS', '20 писем'] },
  { id: 'cb', x: 310, y: 220, w: 210, h: 80, kind: 'proc', title: 'calendar bridge', lines: ['чтение и запись', 'EWS'] },
  { id: 'tc', x: 550, y: 220, w: 220, h: 80, kind: 'proc', title: 'Telegram-клиент', lines: ['send / edit / callback', 'long polling'] },
  { id: 'at', x: 800, y: 220, w: 250, h: 80, kind: 'proc', title: 'Atlassian Alfa', lines: ['docker exec в VPN', 'REST + basic'] },
  { id: 'dr', x: 1080, y: 220, w: 220, h: 80, kind: 'proc', title: 'Develonica REST', lines: ['powershell.exe', 'Schannel против WAF'] },
  { id: 'mcp', x: 1330, y: 220, w: 170, h: 80, kind: 'proc', title: 'MCP-клиент', lines: ['stdio JSON-RPC', 'инструменты'] },

  { id: 'ing', x: 30, y: 360, w: 300, h: 120, kind: 'agent', title: 'Приём', lines: ['source_signal', 'mail / calendar', 'дедуп по external_id'] },
  { id: 'ag', x: 360, y: 360, w: 380, h: 120, kind: 'agent', title: 'Агент', lines: ['триаж (предохранитель + LLM)', 'план дня, протокол, раннер', 'политика, схемы, обучение'] },
  { id: 'core', x: 770, y: 360, w: 380, h: 120, kind: 'proc', title: 'Домен', lines: ['задачи, статусы, хуки', 'интеграции тенантов', 'телеметрия, Jira-sync'] },
  { id: 'api', x: 1180, y: 360, w: 320, h: 120, kind: 'proc', title: 'API и UI', lines: ['/api/*, web/index, admin', 'Telegram-обработчик', 'планировщик'] },

  { id: 'ui', x: 30, y: 540, w: 280, h: 90, kind: 'human', title: 'Рабочая база', lines: ['встречи, задачи, люди', 'канбан и список'] },
  { id: 'adm', x: 340, y: 540, w: 280, h: 90, kind: 'human', title: 'Админка агента', lines: ['очередь, черновики, хуки', 'интеграции, телеметрия'] },
  { id: 'bot', x: 650, y: 540, w: 240, h: 90, kind: 'human', title: 'Бот', lines: ['дайджест, кнопки', 'маршрут по тенанту'] },
  { id: 'sch', x: 920, y: 540, w: 240, h: 90, kind: 'human', title: 'Планировщик', lines: ['08:30 / 17:00', 'очередь агента'] },

  { id: 'db', x: 30, y: 700, w: 1560, h: 170, kind: 'store', title: 'SQLite: одна база на рабочее место', lines: [
    'встречи и сегменты (74 / 20 619) · source_signal · triage_decision · protocol',
    'task + kind/executor/status · external_link · outbox · calendar_event',
    'tenant · tenant_integration · hook · correction · telemetry_event · app_setting',
  ] },
]

const AE: Edge[] = [
  { points: [[155, 170], [155, 216]], label: 'EWS', labelAt: [160, 196] },
  { points: [[415, 170], [415, 216]], label: 'Bot API', labelAt: [420, 196] },
  { points: [[660, 170], [660, 216]], label: 'VPN', labelAt: [665, 196] },
  { points: [[925, 170], [925, 216]], label: 'WAF', labelAt: [930, 196] },
  { points: [[1190, 170], [1190, 216]], label: 'chat/completions', labelAt: [1195, 196] },
  { points: [[155, 300], [155, 356]], label: '', labelAt: [160, 330] },
  { points: [[415, 300], [415, 356]] },
  { points: [[660, 300], [660, 356]] },
  { points: [[925, 300], [925, 356]] },
  { points: [[1190, 300], [1190, 356]] },
  { points: [[1415, 300], [1300, 356]], dashed: true },
  { points: [[180, 480], [180, 536]] },
  { points: [[480, 480], [480, 536]] },
  { points: [[900, 480], [900, 536]] },
  { points: [[1320, 480], [1320, 536]] },
  { points: [[800, 630], [800, 696]], label: 'чтение и запись', labelAt: [806, 668] },
]

// ---------- Поток ----------
const F: Box[] = [
  { id: 'src', x: 30, y: 150, w: 200, h: 80, kind: 'in', title: 'Сигнал', lines: ['письмо, встреча', 'ручной ввод'] },
  { id: 'sig', x: 270, y: 150, w: 200, h: 80, kind: 'store', title: 'source_signal', lines: ['дедуп', 'тенант'] },
  { id: 'tri', x: 510, y: 150, w: 240, h: 80, kind: 'agent', title: 'Триаж', lines: ['предохранитель → LLM', '5 действий'] },
  { id: 'dg', x: 790, y: 150, w: 220, h: 80, kind: 'human', title: 'Дайджест в TG', lines: ['план + решения', 'кнопки'] },
  { id: 'dec', x: 1050, y: 150, w: 200, h: 80, kind: 'human', title: 'Решение', lines: ['✅ / ❌', 'правка = обучение'] },
  { id: 'task', x: 1290, y: 150, w: 180, h: 80, kind: 'proc', title: 'Задача', lines: ['вид, исполнитель', 'статус'] },
  { id: 'jira', x: 1500, y: 150, w: 180, h: 80, kind: 'ext', title: 'Jira', lines: ['DVLENGEXL', 'публикация'] },

  { id: 'mt', x: 30, y: 400, w: 200, h: 80, kind: 'in', title: 'Встреча', lines: ['транскрипт'] },
  { id: 'pr', x: 270, y: 400, w: 240, h: 80, kind: 'agent', title: 'Протокол', lines: ['саммари + цитаты', 'задачи, решения'] },
  { id: 'ap', x: 550, y: 400, w: 220, h: 80, kind: 'human', title: 'Утверждение', lines: ['кнопка в TG'] },
  { id: 'out', x: 810, y: 400, w: 260, h: 80, kind: 'proc', title: 'Задачи и письмо', lines: ['task + outbox', 'календарь'] },
  { id: 'sync', x: 1400, y: 400, w: 280, h: 80, kind: 'tele', title: 'Обратная синхронизация', lines: ['Jira → задача', 'путь переходов'] },
]

const FE: Edge[] = [
  { points: [[230, 190], [266, 190]] },
  { points: [[470, 190], [506, 190]] },
  { points: [[750, 190], [786, 190]] },
  { points: [[1010, 190], [1046, 190]] },
  { points: [[1250, 190], [1286, 190]] },
  { points: [[1470, 190], [1496, 190]] },
  { points: [[230, 440], [266, 440]] },
  { points: [[510, 440], [546, 440]] },
  { points: [[770, 440], [806, 440]] },
  { points: [[1590, 230], [1590, 396]], dashed: true, label: 'статус', labelAt: [1596, 320] },
  { points: [[1400, 440], [1380, 440], [1380, 234]], dashed: true, label: 'обновление задачи', labelAt: [1180, 432] },
]

mkdirSync(OUT, { recursive: true })
writeFileSync(join(OUT, 'current-architecture.svg'), svg(1760, 900,
  'Рабочее место: что есть сейчас',
  'Слои: внешние системы → коннекторы → ядро → интерфейсы → одна база. 2026-11-26',
  A, AE), 'utf8')
writeFileSync(join(OUT, 'current-flow.svg'), svg(1720, 560,
  'Сквозной поток',
  'Письмо и встреча проходят один и тот же путь: сигнал → разбор → человек → задача → публикация → синхронизация',
  F, FE), 'utf8')
console.log('svg готовы')
