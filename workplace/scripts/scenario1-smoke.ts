// FILE: workplace/scripts/scenario1-smoke.ts
// VERSION: 0.1.0
// START_MODULE_CONTRACT
//   PURPOSE: Быстрая проверка сценария «Утренний план и решения» без Telegram и без изменения живых данных.
//   SCOPE: demo-флаг и отсутствие EWS-задачи; закрытые задачи; сборка дайджеста; approveall на копии БД
//          (решения approved, задачи по делегированию созданы, текст/клавиатура обновились, повтор не ломается).
//   DEPENDS: src/db.ts, src/api/telegram.ts, better-sqlite3, node:fs/os/path
//   LINKS: scripts/demo-reset.ts, scripts/scheduler.ts, tests/unit/digest.test.ts
// END_MODULE_CONTRACT
//
// Запуск внутри контейнера app:  node scripts/scenario1-smoke.ts work
// Живая БД только читается: работа идёт на копии через VACUUM INTO.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { openDb } from '../src/db.ts'
import { buildDigestForTenant, sendDigest, handleUpdate, getSetting } from '../src/api/telegram.ts'

const tenantId = process.argv[2] ?? 'work'
const demoToday = process.env.DEMO_TODAY || '2026-12-07'
const livePath = process.env.WORKPLACE_DB ?? 'workplace.db'

const failures: string[] = []
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`)
  if (!ok) failures.push(name)
}

const dir = mkdtempSync(join(tmpdir(), 'scenario1-smoke-'))
const copyPath = join(dir, 'smoke.db')
try {
  // 1. Демо-режим и статическая проверка планировщика.
  const demoMode = Boolean(process.env.DEMO_TODAY) || process.env.DEMO_MODE === '1'
  check('демо-режим включён (DEMO_TODAY/DEMO_MODE)', demoMode, `DEMO_TODAY=${process.env.DEMO_TODAY ?? '—'}`)
  const schedulerSource = readFileSync('scripts/scheduler.ts', 'utf8')
  check('calendar-invites отключается при DEMO_MODE',
    schedulerSource.includes("job.id !== 'calendar-invites'") && schedulerSource.includes('DEMO_MODE'))

  // 2. Копия живой БД, чтобы ничего не менять на стенде.
  const live = new Database(livePath, { readonly: true })
  live.exec(`VACUUM INTO '${copyPath}'`)
  live.close()
  const db = openDb(copyPath)

  const done = (db.prepare("SELECT COUNT(1) AS n FROM task WHERE tenant_id = ? AND status = 'done'").get(tenantId) as { n: number }).n
  check('есть закрытые задачи для отчётов (>= 3)', done >= 3, `done=${done}`)

  // 3. Дайджест собирается и содержит решения.
  const firstBuild = buildDigestForTenant(db, tenantId, demoToday)
  check('в дайджесте есть решения', firstBuild.decisions.length > 0, `decisions=${firstBuild.decisions.length}`)
  // Гарантируем одно делегирование в проверке — правим только копию БД.
  const delegateTarget = firstBuild.decisions[0]
  if (delegateTarget) {
    db.prepare("UPDATE triage_decision SET action = 'делегировать', reason = 'передать Ольге Смирновой, руководителю сообщить итог' WHERE id = ?")
      .run(delegateTarget.id)
  }
  const built = buildDigestForTenant(db, tenantId, demoToday)
  check('на каждое решение есть кнопка', built.message.keyboard.length === built.decisions.length,
    `keyboard rows=${built.message.keyboard.length}`)

  const sent = { text: '', markup: null as any, answer: '' }
  const client = {
    sendMessage: async (_chat: unknown, text: string) => { sent.text = text; return { message_id: 990001 } },
    editMessageText: async (_chat: unknown, _id: number, text: string, opts: any = {}) => {
      sent.text = text
      if (opts.replyMarkup) sent.markup = opts.replyMarkup
      return true
    },
    editMessageReplyMarkup: async (_chat: unknown, _id: number, markup: unknown) => { sent.markup = markup; return true },
    answerCallbackQuery: async (_id: string, text?: string) => { sent.answer = text ?? ''; return true },
  } as any

  // 4. Отправка дайджеста (заглушка клиента): состояние и кнопка «Утвердить всё».
  const { messageId } = await sendDigest(db, client, { tenantId, chatId: '1', date: demoToday })
  const stateRaw = getSetting(db, `digest:state:${messageId}`)
  const state = stateRaw ? JSON.parse(stateRaw) as { items: { id: string; action: string }[] } : { items: [] }
  check('состояние дайджеста сохранено', state.items.length === built.decisions.length)
  check('кнопка «Утвердить всё» добавлена',
    JSON.stringify(sent.markup ?? {}).includes(`approveall:${messageId}`))
  check('текст дайджеста ушёл как HTML (нет сырого markdown)', !sent.text.includes('**'), sent.text.slice(0, 60))

  // 5. Симуляция нажатия «Утвердить всё» на копии БД.
  const delegateIds = state.items.filter((i) => i.action === 'делегировать').map((i) => i.id)
  const countDelegated = () => delegateIds.length === 0 ? 0 : (db.prepare(
    `SELECT COUNT(1) AS n FROM task WHERE tenant_id = ? AND (${delegateIds.map(() => 'description LIKE ?').join(' OR ')})`,
  ).get(tenantId, ...delegateIds.map((id) => `%triage:${id}%`)) as { n: number }).n

  const beforeDelegated = countDelegated()
  await handleUpdate(db, client, {
    update_id: 1,
    callback_query: { id: 'smoke', data: `approveall:${messageId}`, message: { message_id: messageId, chat: { id: 1 } } },
  } as any, { tenantId, chatId: '1' })

  const statuses = db.prepare(
    `SELECT status FROM triage_decision WHERE id IN (${state.items.map(() => '?').join(',')})`,
  ).all(...state.items.map((i) => i.id)) as { status: string }[]
  check('все решения approved', statuses.every((s) => s.status === 'approved'),
    statuses.map((s) => s.status).join(','))
  check('задачи по делегированию созданы', countDelegated() === beforeDelegated + delegateIds.length,
    `${beforeDelegated} -> ${countDelegated()} (delegates=${delegateIds.length})`)
  const delegatedTask = delegateIds.length > 0 ? db.prepare(
    `SELECT assignee_name FROM task WHERE tenant_id = ? AND description LIKE ? LIMIT 1`,
  ).get(tenantId, `%triage:${delegateIds[0]}%`) as { assignee_name: string | null } | undefined : undefined
  check('у задачи по делегированию есть исполнитель', delegatedTask?.assignee_name === 'Ольга Смирнова',
    String(delegatedTask?.assignee_name))
  check('в тексте ✅ на каждое решение', (sent.text.match(/^\d\) ✅/gm) ?? []).length === state.items.length)
  check('текст сообщает, что все решения приняты', sent.text.includes('Все решения приняты'))
  const markup = JSON.stringify(sent.markup ?? {})
  check('кнопка «Утвердить всё» убрана', !markup.includes('approveall'))
  check('вместо неё «↩️ Изменить N»', (markup.match(/Изменить/g) ?? []).length === state.items.length)

  // 6. Повторное нажатие не должно ломать сообщение.
  let repeatError = ''
  try {
    await handleUpdate(db, client, {
      update_id: 2,
      callback_query: { id: 'smoke2', data: `approveall:${messageId}`, message: { message_id: messageId, chat: { id: 1 } } },
    } as any, { tenantId, chatId: '1' })
  } catch (e) {
    repeatError = e instanceof Error ? e.message : String(e)
  }
  check('повторный approveall без исключения', repeatError === '', repeatError)
  check('повторный approveall отвечает «все решения уже обработаны»',
    sent.answer.includes('все решения уже обработаны'), sent.answer)

  // 7. Мягкий откат: approve -> in_progress -> change -> задача cancelled и осталась в канбане,
  //    событие decision.reverted с oldStatus, повторный approve создаёт новую задачу.
  const softId = delegateIds[0]
  if (softId) {
    const taskBefore = db.prepare(
      'SELECT id, status FROM task WHERE tenant_id = ? AND description LIKE ? ORDER BY created_at DESC LIMIT 1',
    ).get(tenantId, `%triage:${softId}%`) as { id: string; status: string } | undefined
    if (taskBefore) db.prepare("UPDATE task SET status = 'in_progress' WHERE id = ?").run(taskBefore.id)

    await handleUpdate(db, client, {
      update_id: 3,
      callback_query: { id: 'smoke3', data: `change:${softId}`, message: { message_id: messageId, chat: { id: 1 } } },
    } as any, { tenantId, chatId: '1' })

    const afterChange = db.prepare(
      'SELECT id, status, closed_at FROM task WHERE id = ?',
    ).get(taskBefore?.id) as { id: string; status: string; closed_at: string | null } | undefined
    check('«Изменить» не удаляет задачу (осталась в канбане)', afterChange !== undefined, String(taskBefore?.id))
    check('«Изменить» помечает задачу cancelled', afterChange?.status === 'cancelled', String(afterChange?.status))
    check('у отменённой задачи проставлен closed_at', typeof afterChange?.closed_at === 'string')
    check('решение вернулось в proposed',
      (db.prepare('SELECT status FROM triage_decision WHERE id = ?').get(softId) as { status: string }).status === 'proposed')
    const revertEvent = db.prepare(
      "SELECT payload FROM event WHERE type = 'decision.reverted' ORDER BY rowid DESC LIMIT 1",
    ).get() as { payload: string } | undefined
    check('событие decision.reverted с oldStatus=in_progress',
      Boolean(revertEvent) && JSON.parse(revertEvent!.payload).oldStatus === 'in_progress', revertEvent?.payload ?? 'нет события')

    await handleUpdate(db, client, {
      update_id: 4,
      callback_query: { id: 'smoke4', data: `approve:${softId}`, message: { message_id: messageId, chat: { id: 1 } } },
    } as any, { tenantId, chatId: '1' })
    const newTask = db.prepare(
      'SELECT id, status FROM task WHERE tenant_id = ? AND description LIKE ? ORDER BY created_at DESC LIMIT 1',
    ).get(tenantId, `%triage:${softId}%`) as { id: string; status: string } | undefined
    check('повторный ✅ создал новую задачу', Boolean(newTask) && newTask!.id !== taskBefore?.id, `${taskBefore?.id} -> ${newTask?.id}`)
    check('новая задача open', newTask?.status === 'open', String(newTask?.status))
    check('старая задача осталась cancelled',
      (db.prepare('SELECT status FROM task WHERE id = ?').get(taskBefore?.id) as { status: string } | undefined)?.status === 'cancelled')
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}

if (failures.length > 0) {
  console.error(`\nSMOKE FAILED: ${failures.length} проверок не прошло`)
  process.exit(1)
}
console.log('\nSMOKE OK: сценарий 1 проходит проверки')
