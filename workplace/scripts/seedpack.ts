// Чистый демо-пак на 2026-12-07: сценарии 1–6.
// Идемпотентный: удаляет старые демо-сущности и создаёт согласованный набор.
import { openDb } from '../src/db.ts'

const db = openDb(process.env.WORKPLACE_DB ?? '/app/data/workplace.db')
const now = new Date().toISOString()
const iso = (local: string) => new Date(local.includes('+') || local.endsWith('Z') ? local : `${local}+03:00`).toISOString()
const day = '2026-12-07'

const people = [
  ['p01', 'Иван Петров', 'Руководитель направления SMB и Digital', 'p01@company.example'],
  ['p02', 'Ольга Смирнова', 'Директор по продажам SMB', 'p02@company.example'],
  ['p03', 'Дмитрий Козлов', 'Руководитель digital-маркетинга', 'p03@company.example'],
  ['p04', 'Анна Волкова', 'Руководитель e-commerce', 'p04@company.example'],
  ['p05', 'Сергей Морозов', 'Руководитель партнёрского канала', 'p05@company.example'],
  ['p06', 'Мария Лебедева', 'Руководитель клиентского сервиса', 'p06@company.example'],
  ['p07', 'Алексей Новиков', 'Аналитик данных', 'p07@company.example'],
  ['p08', 'Екатерина Соколова', 'Ассистент направления', 'p08@company.example'],
  ['p09', 'Виктор Орлов', 'Коммерческий директор', 'p09@company.example'],
  ['p10', 'Наталья Павлова', 'Финансовый контролёр', 'p10@company.example'],
  ['p11', 'Игорь Фёдоров', 'HR-бизнес-партнёр', 'p11@company.example'],
  ['p12', 'Павел Егоров', 'Директор по ИТ', 'p12@company.example'],
] as const

const meetings = [
  ['demo-mtg:q3', 'Q3: вендоры и продвижение', '2026-12-07T17:30:00+03:00', '2026-12-07T18:30:00+03:00', [
    { name: 'Иван Петров', email: 'p01@company.example' },
    { name: 'Ольга Смирнова', email: 'p02@company.example' },
    { name: 'Дмитрий Козлов', email: 'p03@company.example' },
    { name: 'Анна Волкова', email: 'p04@company.example' },
    { name: 'Алексей Новиков', email: 'p07@company.example' },
    { name: 'Оксана Базарова', email: 'oxana.bazarova@develonica.ru' },
  ]],
  ['demo-mtg:1on1', '1:1 с Ольгой Смирновой', '2026-12-07T09:00:00+03:00', '2026-12-07T09:30:00+03:00', [
    { name: 'Иван Петров', email: 'p01@company.example' }, { name: 'Ольга Смирнова', email: 'p02@company.example' },
  ]],
  ['demo-mtg:planning', 'Планёрка направления', '2026-12-07T10:00:00+03:00', '2026-12-07T10:30:00+03:00', [
    { name: 'Иван Петров', email: 'p01@company.example' }, { name: 'Ольга Смирнова', email: 'p02@company.example' },
    { name: 'Дмитрий Козлов', email: 'p03@company.example' }, { name: 'Анна Волкова', email: 'p04@company.example' },
  ]],
  ['demo-mtg:smb', 'Статус продаж SMB', '2026-12-07T11:00:00+03:00', '2026-12-07T12:00:00+03:00', [
    { name: 'Иван Петров', email: 'p01@company.example' }, { name: 'Ольга Смирнова', email: 'p02@company.example' },
    { name: 'Алексей Новиков', email: 'p07@company.example' },
  ]],
  ['demo-mtg:it', 'Синк с ИТ', '2026-12-07T13:30:00+03:00', '2026-12-07T14:00:00+03:00', [
    { name: 'Иван Петров', email: 'p01@company.example' }, { name: 'Павел Егоров', email: 'p12@company.example' },
    { name: 'Ольга Смирнова', email: 'p02@company.example' },
  ]],
  ['demo-mtg:ecom', 'Статус e-commerce', '2026-12-07T15:00:00+03:00', '2026-12-07T16:00:00+03:00', [
    { name: 'Иван Петров', email: 'p01@company.example' }, { name: 'Анна Волкова', email: 'p04@company.example' },
  ]],
] as const

const emails = [
  ['pack:m001', 'Скидка 12% для «Ромашка-Ритейл» — нужно согласование', 'Ольга Смирнова <p02@company.example>', 'деньги', 'спросить_руководителя', 'Клиент просит скидку 12% на продление. Нужно решение руководителя.'],
  ['pack:m002', 'Кандидат на позицию аккаунт-менеджера', 'Игорь Фёдоров <p11@company.example>', 'кадры', 'спросить_руководителя', 'Прошу согласовать оффер кандидату.'],
  ['pack:m003', 'Запрос коммерческого предложения от «ТехноСтрой»', 'Клиент «ТехноСтрой» <client2@tehnostroy.example>', 'продажи', 'спросить_руководителя', 'Прошу подготовить КП и передать в продажи.'],
  ['pack:m004', 'Жалоба на сроки поставки', 'Мария Лебедева <p06@company.example>', 'клиенты', 'делегировать', 'Клиент жалуется на срыв срока, передать в клиентский сервис.'],
  ['pack:m005', 'Подтвердите участие в планёрке', 'Анна Волкова <p04@company.example>', 'календарь', 'авто', 'Внутренняя регулярная встреча, подтвердить участие.'],
  ['pack:m006', 'Новости продуктов за декабрь', 'Рассылка вендора <news@vendor.example>', 'рассылка', 'игнорировать', 'Информационная рассылка.'],
  ['pack:m007', 'Дашборд продаж обновлён', 'Алексей Новиков <p07@company.example>', 'отчёт', 'в_сводку', 'Отчёт за ноябрь, отвечать не нужно.'],
  ['pack:m008', 'Статус по партнёру «Облако Плюс»', 'Сергей Морозов <p05@company.example>', 'деньги', 'спросить_руководителя', 'Обсуждаются условия договора и бюджет.'],
  ['pack:m009', 'Запрос доступа к CRM для аналитика', 'Алексей Новиков <p07@company.example>', 'доступы', 'делегировать', 'Нужен доступ к CRM для анализа вендоров.'],
  ['pack:m010', 'Метрики по вендорам Q3', 'Алексей Новиков <p07@company.example>', 'отчёт', 'делегировать', 'Нужно зафиксировать метрики до 15 декабря.'],
] as const

db.exec(`
  CREATE TABLE IF NOT EXISTS correction (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, kind TEXT NOT NULL, before TEXT NOT NULL, after TEXT NOT NULL, note TEXT, created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS learned_triage_rule (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, subject TEXT NOT NULL, author TEXT, action TEXT NOT NULL, decision_id TEXT, created_at TEXT NOT NULL);
`)

db.pragma('foreign_keys = OFF')
db.transaction(() => {
  db.prepare("DELETE FROM meeting_watcher").run()
  db.prepare("DELETE FROM protocol_followup").run()
  db.prepare("DELETE FROM protocol_event").run()
  db.prepare("DELETE FROM protocol").run()
  db.prepare("DELETE FROM external_link WHERE entity_type = 'task'").run()
  db.prepare("DELETE FROM task").run()
  db.prepare("DELETE FROM calendar_event").run()
  db.prepare("DELETE FROM segment").run()
  db.prepare("DELETE FROM meeting").run()
  db.prepare("DELETE FROM triage_decision").run()
  db.prepare("DELETE FROM source_signal").run()
  db.prepare("DELETE FROM correction").run()
  db.prepare("DELETE FROM learned_triage_rule").run()
  db.prepare("DELETE FROM outbox").run()
  db.prepare("DELETE FROM app_setting WHERE key LIKE 'digest:%' OR key = 'last_digest_message_id'").run()

  for (const [id, name, post, email] of people) {
    db.prepare('INSERT OR REPLACE INTO person(id, name, email, post) VALUES (?, ?, ?, ?)').run(id, name, email, post)
  }
  db.prepare("INSERT OR IGNORE INTO tenant(id, name) VALUES ('work', 'Работа')").run()
  db.prepare("INSERT OR IGNORE INTO tenant(id, name) VALUES ('beta', 'Оксана Базарова')").run()
  db.prepare("INSERT OR REPLACE INTO app_setting(key, value) VALUES ('tenant_profile:work', 'profiles/work.yaml')").run()
  db.prepare("INSERT OR REPLACE INTO app_setting(key, value) VALUES ('tenant_profile:beta', 'profiles/beta.yaml')").run()

  for (const [id, title, start, end, participants] of meetings) {
    db.prepare(`INSERT INTO meeting(id, tenant_id, title, started_at, ended_at, platform, participants_json, imported_at)
      VALUES (?, 'work', ?, ?, ?, 'dion', ?, ?)`).run(id, title, start, end, JSON.stringify(participants), now)
  }

  const q3Segments = [
    ['Иван Петров', 'Коллеги, задача на Q3 — выбрать вендоров для продвижения и зафиксировать метрики.'],
    ['Алексей Новиков', 'Я зафиксирую метрики по вендорам до 15 декабря.'],
    ['Анна Волкова', 'Проанализирую витрину конкурентов и покажу, чего не хватает.'],
    ['Дмитрий Козлов', 'Соберу шортлист вендоров и согласую с Ольгой.'],
    ['Ольга Смирнова', 'Шортлист нужен до 10 декабря, иначе не успеем согласовать бюджет.'],
    ['Дмитрий Козлов', 'После шортлиста проведу переговоры с вендорами.'],
    ['Иван Петров', 'Утвержу шортлист и акцию после переговоров.'],
    ['Анна Волкова', 'По витрине конкурентов работаю параллельно, зависимостей нет.'],
  ]
  q3Segments.forEach(([speaker, text], i) => {
    db.prepare('INSERT INTO segment(meeting_id, idx, start_sec, end_sec, speaker_raw, text) VALUES (?, ?, ?, ?, ?, ?)')
      .run('demo-mtg:q3', i, i * 12, i * 12 + 10, speaker, text)
  })

  for (const [externalId, subject, author, category, action, body] of emails) {
    db.prepare(`INSERT INTO source_signal(id, tenant_id, channel, external_id, author, subject, body, received_at, meta, created_at)
      VALUES (?, 'work', 'mail', ?, ?, ?, ?, ?, ?, ?)`)
      .run(`sig:${externalId}`, externalId, author, subject, body, `${day}T08:00:00+03:00`, JSON.stringify({ category, pack: true }), now)
    db.prepare(`INSERT INTO triage_decision(id, signal_id, tenant_id, action, assignee, reason, sensitive, rule_id, source, status, created_at)
      VALUES (?, ?, 'work', ?, NULL, ?, 0, 'pack', 'rule', 'proposed', ?)`)
      .run(`triage:${externalId}`, `sig:${externalId}`, action, `демо-правило: ${category}`, now)
  }

  const q3Tasks = [
    ['q3-t1', 'Зафиксировать метрики по вендорам Q3', 'Алексей Новиков', 'done', '2026-12-15', 'аналитика', null],
    ['q3-t2', 'Проанализировать витрину конкурентов', 'Анна Волкова', 'in_progress', '2026-12-12', 'CJM', null],
    ['q3-t3', 'Собрать шортлист вендоров Q3', 'Дмитрий Козлов', 'in_progress', '2026-12-10', 'BDM', 'q3-t1'],
    ['q3-t4', 'Провести переговоры с вендорами', 'Дмитрий Козлов', 'todo', '2026-12-14', 'BDM', 'q3-t3'],
    ['q3-t5', 'Утвердить шортлист и акцию', 'Иван Петров', 'todo', '2026-12-16', 'руководителя', 'q3-t4'],
  ] as const
  for (const [id, title, assignee, status, due, role, dependsOn] of q3Tasks) {
    db.prepare(`INSERT INTO task(id, tenant_id, title, status, priority, kind, executor, assignee_name, due, description, source_protocol_id, source_index, role, depends_on, created_at, updated_at, closed_at)
      VALUES (?, 'work', ?, ?, 'normal', 'meeting', 'human', ?, ?, 'Задача из протокола Q3', 'demo-proto:q3', ?, ?, ?, ?, ?, ?)`)
      .run(id, title, status, assignee, due, q3Tasks.findIndex((t) => t[0] === id), role, dependsOn, now, now, status === 'done' ? `${day}T18:00:00.000Z` : null)
  }

  const closed = [
    ['demo-t013', 'Согласовать скрипт звонка для SMB', 'Ольга Смирнова'],
    ['demo-t014', 'Закрыть спор по счёту «ТехноСтрой»', 'Иван Петров'],
    ['demo-t015', 'Утвердить план найма на декабрь', 'Иван Петров'],
  ] as const
  for (const [id, title, assignee] of closed) {
    db.prepare(`INSERT INTO task(id, tenant_id, title, status, priority, kind, executor, assignee_name, due, description, closed_at, created_at, updated_at)
      VALUES (?, 'work', ?, 'done', 'normal', 'own', 'human', ?, '2026-12-06', 'Закрыто на демо', ?, ?, ?)`)
      .run(id, title, assignee, `${day}T18:00:00.000Z`, now, now)
  }

  const betaTasks = [
    ['beta-t1', 'Подготовить план партнёрского канала', 'in_progress', '2026-12-10'],
    ['beta-t2', 'Согласовать бюджет Q1 с финансами', 'todo', '2026-12-12'],
    ['beta-t3', 'Провести встречу с ключевым вендором', 'todo', '2026-12-09'],
  ] as const
  for (const [id, title, status, due] of betaTasks) {
    db.prepare(`INSERT INTO task(id, tenant_id, title, status, priority, kind, executor, assignee_name, due, description, created_at, updated_at)
      VALUES (?, 'beta', ?, ?, 'normal', 'own', 'human', 'Оксана Базарова', ?, 'Демо второго руководителя', ?, ?)`)
      .run(id, title, status, due, now, now)
  }

  const q3Payload = {
    summary: 'Выделить вендоров для продвижения в Q3, проанализировать витрину конкурентов, зафиксировать метрики и провести переговоры.',
    decisions: [
      { text: 'Выделить вендоров для продвижения в Q3', quote: 'задача на Q3 — выбрать вендоров для продвижения' },
      { text: 'Зафиксировать метрики по вендорам до 15 декабря', quote: 'зафиксирую метрики по вендорам до 15 декабря' },
    ],
    tasks: q3Tasks.map(([id, title, assignee]) => ({ title, assignee, quote: title })),
    meetings: [{
      title: 'Согласование шортлиста вендоров Q3',
      when: '2026-12-07T20:50:00+03:00',
      durationMin: 30,
      quote: 'Утвердим шортлист и акцию после переговоров.',
      location: 'https://dion.vc/event/oxana-bazarova',
      accessCode: '376896',
      participants: ['oxana.bazarova@develonica.ru'],
    }],
    obligations: [],
    questions: [],
  }
  db.prepare(`INSERT INTO protocol(id, meeting_id, tenant_id, summary, payload, status, created_at)
    VALUES ('demo-proto:q3', 'demo-mtg:q3', 'work', ?, ?, 'approved', ?)`)
    .run(q3Payload.summary, JSON.stringify(q3Payload), now)

  const followups = [
    ['q3-t1', 'аналитика', 'done', 'Алексей Новиков'],
    ['q3-t2', 'CJM', 'sent', 'Анна Волкова'],
    ['q3-t3', 'BDM', 'sent', 'Дмитрий Козлов'],
    ['q3-t4', 'BDM', 'blocked', 'Дмитрий Козлов'],
    ['q3-t5', 'руководителя', 'blocked', 'Иван Петров'],
  ] as const
  for (const [taskId, role, status, assignee] of followups) {
    db.prepare(`INSERT INTO protocol_followup(id, protocol_id, task_id, tenant_id, assignee, role, question, status, asked_at, due, depends_on)
      VALUES (?, 'demo-proto:q3', ?, 'work', ?, ?, ?, ?, ?, ?, ?)`)
      .run(`fu:${taskId}`, taskId, assignee, role, `Статус задачи: ${q3Tasks.find((t) => t[0] === taskId)?.[1]}`, status, now, q3Tasks.find((t) => t[0] === taskId)?.[4], q3Tasks.find((t) => t[0] === taskId)?.[6] ?? null)
  }

  const calendar = [
    ['pack:1on1', '1:1 с Ольгой Смирновой', '2026-12-07T09:00:00+03:00', '2026-12-07T09:30:00+03:00', null, ''],
    ['pack:planning', 'Планёрка направления', '2026-12-07T10:00:00+03:00', '2026-12-07T10:30:00+03:00', null, ''],
    ['pack:smb', 'Статус продаж SMB', '2026-12-07T11:00:00+03:00', '2026-12-07T12:00:00+03:00', null, ''],
    ['pack:it', 'Синк с ИТ', '2026-12-07T13:30:00+03:00', '2026-12-07T14:00:00+03:00', null, ''],
    ['pack:ecom', 'Статус e-commerce', '2026-12-07T15:00:00+03:00', '2026-12-07T16:00:00+03:00', null, ''],
    ['pack:q3', 'Согласование шортлиста вендоров Q3', '2026-12-07T20:50:00+03:00', '2026-12-07T21:20:00+03:00', 'https://dion.vc/event/oxana-bazarova', 'oxana.bazarova@develonica.ru'],
  ] as const
  for (const [id, summary, start, end, link, attendees] of calendar) {
    db.prepare(`INSERT INTO calendar_event(id, tenant_id, uid, summary, start_at, end_at, categories, organizer, attendees, recurring, link, imported_at)
      VALUES (?, 'work', ?, ?, ?, ?, 'demo', 'Иван Петров', ?, 0, ?, ?)`)
      .run(id, id, summary, iso(start), iso(end), attendees, link, now)
  }

  db.prepare(`INSERT INTO protocol_event(id, protocol_id, ews_id, subject, start_at, status, created_at)
    VALUES ('pe:q3', 'demo-proto:q3', NULL, 'Согласование шортлиста вендоров Q3', '2026-12-07T20:50', 'created', ?)`).run(now)

  db.prepare("INSERT INTO correction(id, tenant_id, kind, before, after, note, created_at) VALUES ('corr:demo-learning', 'work', 'triage', 'делегировать', 'спросить_руководителя', 'Демо: стратегический клиент — такие КП согласую лично', ?)").run(now)
  db.prepare("INSERT INTO learned_triage_rule(id, tenant_id, subject, author, action, decision_id, created_at) VALUES ('learned:demo', 'work', 'Запрос коммерческого предложения от «ТехноСтрой»', 'Клиент «ТехноСтрой» <client2@tehnostroy.example>', 'спросить_руководителя', NULL, ?)").run(now)
})()
db.pragma('foreign_keys = ON')

console.log(JSON.stringify({
  meetings: (db.prepare("SELECT COUNT(1) n FROM meeting WHERE tenant_id='work'").get() as { n: number }).n,
  segments: (db.prepare("SELECT COUNT(1) n FROM segment").get() as { n: number }).n,
  emails: (db.prepare("SELECT COUNT(1) n FROM source_signal WHERE channel='mail'").get() as { n: number }).n,
  tasks: (db.prepare("SELECT COUNT(1) n FROM task WHERE tenant_id='work'").get() as { n: number }).n,
  betaTasks: (db.prepare("SELECT COUNT(1) n FROM task WHERE tenant_id='beta'").get() as { n: number }).n,
  protocols: (db.prepare("SELECT COUNT(1) n FROM protocol WHERE tenant_id='work'").get() as { n: number }).n,
  calendar: (db.prepare("SELECT COUNT(1) n FROM calendar_event WHERE tenant_id='work'").get() as { n: number }).n,
}, null, 2))
