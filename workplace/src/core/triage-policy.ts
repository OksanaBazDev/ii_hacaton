// FILE: workplace/src/core/triage-policy.ts
// VERSION: 1.0.0
// START_MODULE_CONTRACT
//   PURPOSE: Детерминированная политика разбора почты: что утвердить самому, что передать
//            руководителю, что делегировать, что в сводку, что игнорировать.
//   SCOPE: классификация типа акта и категории, приоритет правил, маршрутизация по оргструктуре,
//          ключ дедупликации, SLA и эскалация. Только чистые функции: без сети, LLM и БД.
//   DEPENDS: нет
//   LINKS: docs/rule-engine.md, work/mail-triage/eval/eval-policy.ts
// END_MODULE_CONTRACT

export type TriageAction =
  | 'спросить_руководителя'
  | 'делегировать'
  | 'авто'
  | 'в_сводку'
  | 'игнорировать'

export type Category =
  | 'деньги'
  | 'кадры'
  | 'обязательства_клиентам'
  | 'руководство'
  | 'продажи'
  | 'клиенты'
  | 'доступы'
  | 'календарь'
  | 'отчёт'
  | 'рассылка'
  | 'репутация'
  | 'прочее'

export type Priority = 'high' | 'normal' | 'low'

export interface Person {
  id: string
  name: string
  email: string
  post: string
}

export interface PolicyInput {
  subject: string
  body: string
  fromName: string
  fromEmail: string
  /** Внутренние домены компании; всё остальное — внешний отправитель. */
  internalDomains?: string[]
  /** Оргструктура: люди с должностями. */
  people: Person[]
  /** Сам руководитель — чтобы не считать его письма «письмами руководства». */
  leader: { name: string; email: string }
  /** Время получения ISO; нужно для SLA. */
  receivedAt?: string
}

export interface PolicyDecision {
  action: TriageAction
  category: Category
  priority: Priority
  /** Кому делегируем; null, если исполнитель не нужен. */
  assignee: Person | null
  /** Через сколько часов решение должно быть принято/выполнено. */
  slaHours: number
  /** Кому эскалировать при просрочке SLA. */
  escalateTo: 'руководитель' | 'постановщик' | null
  /** Причина для дайджеста и аудита. */
  reason: string
  /** Стабильный id сработавшего правила — для метрик и объяснимости. */
  ruleId: string
  /** Ключ дедупликации: письма-повторы схлопываются в одно решение. */
  dedupeKey: string
  /** Нужно ли подтверждение человека перед действием. */
  needsApproval: boolean
  /** Уверенность правила: low → показать в дайджесте с пометкой «проверить». */
  confidence: 'high' | 'low'
}

const DEFAULT_INTERNAL_DOMAINS = ['company.example']

const LEADERSHIP_POST = /(генеральн\p{L}*\s+директор|коммерческ\p{L}*\s+директор|директор\s+по\s+развитию|председател\p{L}*\s+совет)/iu
const LEADER_CONTEXT = /(совет\s+директоров|правлени\p{L}*|акционер\p{L}*)/iu

const NEWSLETTER = /(рассылк|дайджест|вебинар|новост\p{L}*\s+продукт|unsubscribe|отписаться)/iu
const NEWSLETTER_EMAIL = /(news@|noreply|no-reply|digest@|marketing@)/i

const PUBLIC_SPEECH = /(конференц|спикер|выступлен|публичн\p{L}*\s+мероприят|интервью|форум)/iu

const RFP = /(запрос\s+кп|коммерческ\p{L}*\s+предложен|запрос\s+предложен|смет[аы]|тендер|прайс|стоимост\p{L}*\s+внедрен)/iu
const COMPLAINT = /(жалоб|претензи|недовол|инцидент|эскалац\p{L}*\s+клиент|срыв\s+срок)/iu
const ACCESS = /(доступ\s+к|учетн\p{L}*\s+запис|учётн\p{L}*\s+запис|логин|выдать\s+права|права\s+доступа|создать\s+пользовател)/iu

const CALENDAR_CONTEXT = /(планерк|планёрк|встреч|календар|участие|созвон|совещани|звонок|митинг|слот)/iu
const CALENDAR_ACTION = /(перенес|перенос|сдвинуть|подтверд|согласова\p{L}*\s+время)/iu

const HR = /(оффер|найм|увольн|уволит|отпуск|зарплат|штатн|сокращен|кандидат\p{L}*|собеседован|перевод\s+сотрудник)/iu

const MONEY = /(скидк|бюджет|оплат|счет|счёт|закупк|договор|стоимост|цен[аы]|марж|млн|тыс\.?\s*₽|финансир|смет[аы])/iu
const MONEY_DECISION = /(согласу|согласован|утверд|прошу|просим|нужно\s+решени|разреши|одобр|подтверд|до\s+пятниц|до\s+четверг)/iu

const COMMITMENT = /(подтверд|срок|дедлайн|запуск|гаранти|обязательств|поставк|отгрузк|приемк|приёмк)/iu

const REPORT = /(отчёт|отчет|статус|дашборд|прогноз|сводк|обновил|обновлён|итоги|метрик|план\s+декабря|выполнени\p{L}*\s+плана)/iu
const REQUEST = /(прошу|просим|нужно|нужен|необходимо|согласуй|согласуйте|согласование|подтверд|утверд|разреши|одобр|подготовь|ответь|выдай)/iu

function norm(value: string | null | undefined): string {
  return (value ?? '').toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim()
}

function domainOf(email: string): string {
  const at = email.lastIndexOf('@')
  return at >= 0 ? email.slice(at + 1).toLowerCase() : ''
}

function isExternal(email: string, domains: string[]): boolean {
  const domain = domainOf(email)
  if (!domain) return true
  return !domains.some((d) => domain === d.toLowerCase() || domain.endsWith(`.${d.toLowerCase()}`))
}

function findPerson(people: Person[], email: string, name: string): Person | null {
  const mail = email.trim().toLowerCase()
  if (mail) {
    const byEmail = people.find((p) => p.email.toLowerCase() === mail)
    if (byEmail) return byEmail
  }
  const normalized = norm(name)
  if (!normalized) return null
  return people.find((p) => norm(p.name) === normalized) ?? null
}

function byPost(people: Person[], fragment: string): Person | null {
  return people.find((p) => norm(p.post).includes(norm(fragment))) ?? null
}

function isLeadershipLetter(from: Person | null, text: string, leaderEmail: string): boolean {
  if (from && from.email.toLowerCase() !== leaderEmail.toLowerCase() && LEADERSHIP_POST.test(from.post)) return true
  return LEADER_CONTEXT.test(text)
}

function stripSubject(subject: string): string {
  return norm(subject)
    .replace(/^(re|fw|fwd|ответ|пересл)\s*:\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim()
}

export function dedupeKeyFor(input: Pick<PolicyInput, 'subject' | 'fromEmail'>): string {
  return `${norm(input.fromEmail)}|${stripSubject(input.subject)}`
}

const SLA: Record<Priority, number> = { high: 4, normal: 24, low: 72 }

function decision(
  action: TriageAction,
  category: Category,
  priority: Priority,
  ruleId: string,
  reason: string,
  extra: Partial<PolicyDecision> = {},
): PolicyDecision {
  return {
    action,
    category,
    priority,
    assignee: null,
    slaHours: extra.slaHours ?? SLA[priority],
    escalateTo: action === 'спросить_руководителя' ? 'постановщик' : action === 'делегировать' ? 'руководитель' : null,
    reason,
    ruleId,
    dedupeKey: '',
    needsApproval: action === 'спросить_руководителя' || action === 'делегировать',
    confidence: 'high',
    ...extra,
  }
}

/**
 * Единственная точка принятия решения. Порядок правил — это и есть приоритет:
 * сначала отсекаем шум и письма руководства, затем маршруты делегирования,
 * затем рутину календаря, и только потом деньги/кадры/обязательства и сводку.
 */
export function decideTriage(input: PolicyInput): PolicyDecision {
  const domains = input.internalDomains ?? DEFAULT_INTERNAL_DOMAINS
  const subject = norm(input.subject)
  const body = norm(input.body)
  const text = `${subject}\n${body}`
  const external = isExternal(input.fromEmail, domains)
  const from = findPerson(input.people, input.fromEmail, input.fromName)
  const dedupeKey = dedupeKeyFor(input)

  // R1. Рассылки и шум — до всего остального, иначе «бюджет» в вебинаре уйдёт руководителю.
  if (NEWSLETTER.test(text) || NEWSLETTER_EMAIL.test(input.fromEmail) || /рассылк/i.test(input.fromName)) {
    return { ...decision('игнорировать', 'рассылка', 'low', 'newsletter', 'рассылка/шум: действия не требуются', { dedupeKey, needsApproval: false }), dedupeKey }
  }

  // R2. Письма вышестоящего руководства — всегда руководителю.
  if (isLeadershipLetter(from, text, input.leader.email)) {
    return {
      ...decision('спросить_руководителя', 'руководство', 'high', 'leadership.inbox',
        from ? `письмо от руководства: ${from.post}` : 'в письме участвует вышестоящее руководство',
        { slaHours: 4 }),
      dedupeKey,
    }
  }

  // R3. Публичные обязательства и репутация (выступления, конференции, интервью).
  if (PUBLIC_SPEECH.test(text)) {
    return {
      ...decision('спросить_руководителя', 'репутация', 'high', 'public.speaking',
        'внешнее выступление/публичность — решает только руководитель', { slaHours: 24 }),
      dedupeKey,
    }
  }

  // R4. Запрос КП/сметы — продажам, руководителю только итог. Раньше денег: в КП всегда есть бюджет.
  if (RFP.test(text)) {
    const assignee = byPost(input.people, 'Директор по продажам')
    return {
      ...decision('делегировать', 'продажи', 'normal', 'sales.rfp',
        'запрос коммерческого предложения — в продажи, руководителю сообщить итог',
        { assignee, slaHours: 24 }),
      dedupeKey,
    }
  }

  // R5. Жалобы и претензии клиентов — клиентскому сервису, с контролем руководителя.
  if (COMPLAINT.test(text)) {
    const assignee = byPost(input.people, 'Руководитель клиентского сервиса')
    return {
      ...decision('делегировать', 'клиенты', 'high', 'client.complaint',
        'жалоба клиента — в клиентский сервис, руководитель контролирует',
        { assignee, slaHours: 4 }),
      dedupeKey,
    }
  }

  // R6. Запросы доступов — ассистенту (координация), ИТ подключается по факту.
  if (ACCESS.test(text)) {
    const assignee = byPost(input.people, 'Ассистент направления')
    return {
      ...decision('делегировать', 'доступы', 'normal', 'access.request',
        'запрос доступа — ассистенту; после решения по кадрам',
        { assignee, slaHours: 24 }),
      dedupeKey,
    }
  }

  // R7. Внутренняя календарная рутина — можно самому.
  if (!external && CALENDAR_CONTEXT.test(text) && CALENDAR_ACTION.test(text)) {
    return {
      ...decision('авто', 'календарь', 'normal', 'calendar.routine',
        'внутренняя встреча: подтвердить/перенести по правилам календаря', { slaHours: 2 }),
      dedupeKey,
    }
  }

  // R8. Кадры — только руководитель.
  if (HR.test(text)) {
    return {
      ...decision('спросить_руководителя', 'кадры', 'high', 'hr.decision',
        'кадровый вопрос — решает только руководитель', { slaHours: 8 }),
      dedupeKey,
    }
  }

  // R9. Деньги: решение (просьба/согласование) — руководителю, статус оплаты — в сводку.
  if (MONEY.test(text) && (MONEY_DECISION.test(text) || REQUEST.test(text))) {
    return {
      ...decision('спросить_руководителя', 'деньги', 'high', 'money.decision',
        'деньги/бюджет требуют решения руководителя', { slaHours: 4 }),
      dedupeKey,
    }
  }

  // R10. Внешние обязательства клиентам: подтверждение сроков, запуска, поставки.
  if (external && COMMITMENT.test(text)) {
    return {
      ...decision('спросить_руководителя', 'обязательства_клиентам', 'high', 'client.commitment',
        'внешнее обязательство клиенту — подтверждает руководитель', { slaHours: 4 }),
      dedupeKey,
    }
  }

  // R11. Отчёты и статусы — в сводку, отвечать не нужно.
  if (REPORT.test(text)) {
    return {
      ...decision('в_сводку', 'отчёт', 'low', 'report.status',
        'отчёт/статус: информационное, в сводку', { slaHours: 24, needsApproval: false }),
      dedupeKey,
    }
  }

  // R12. Внутренняя информация без запроса — тоже сводка.
  if (!external && !REQUEST.test(text)) {
    return { ...decision('в_сводку', 'прочее', 'low', 'internal.info', 'внутреннее информационное письмо', { needsApproval: false }), dedupeKey }
  }

  // R13. Неизвестное внешнее письмо — безопасный дефолт: руководителю, с пометкой «проверить».
  return {
    ...decision('спросить_руководителя', 'прочее', 'normal', 'fallback.external',
      'неизвестный тип письма — безопасный дефолт: руководителю', { confidence: 'low', slaHours: 24 }),
    dedupeKey,
  }
}
