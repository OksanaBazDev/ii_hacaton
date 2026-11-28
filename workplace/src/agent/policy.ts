// FILE: workplace/src/agent/policy.ts
// VERSION: 0.1.0
// START_MODULE_CONTRACT
//   PURPOSE: Детерминированная политика агента: какие письма считать чувствительными и какие инструменты разрешены или требуют подтверждения.
//   SCOPE: SENSITIVE_RULES, classifySensitive, isToolAllowed, requiresApproval. Только чистые функции: без сети, без LLM, без БД.
//   DEPENDS: нет
//   LINKS: workplace/tests/unit/agent-policy.test.ts
// END_MODULE_CONTRACT

/** Одно правило чувствительности: id — стабильная категория, pattern — регулярка без /g. */
export interface SensitiveRule {
  readonly id: string
  readonly pattern: RegExp
  readonly reason: string
}

/** Вход классификатора: тема и тело письма обязательны, отправитель — по возможности. */
export interface ClassifySensitiveInput {
  subject: string
  body: string
  /** Роль отправителя: leadership / client / team / unknown и т.п. */
  fromRole?: string
  /** Имя или адрес отправителя. */
  fromName?: string
}

/** Вердикт классификатора. При sensitive=false ruleId и reason отсутствуют. */
export interface SensitivityVerdict {
  sensitive: boolean
  ruleId?: string
  reason?: string
}

/**
 * Роли руководства. Сравнение нечёткое: роль, содержащая любую строку списка,
 * считается руководством — предохранитель должен скорее сработать, чем пропустить.
 */
export const LEADERSHIP_ROLES: readonly string[] = [
  'leadership',
  'executive',
  'director',
  'руководство',
  'руководитель',
  'топ-менеджмент',
  'директор',
]

/**
 * Правила в порядке проверки: деньги → кадры → обязательства клиентам → руководство.
 * Регулярки без флага /g: иначе .test() сохраняет lastIndex между вызовами.
 */
export const SENSITIVE_RULES: readonly SensitiveRule[] = [
  { id: 'money.discount', pattern: /скидк/i, reason: 'Обсуждается скидка — деньги.' },
  { id: 'money.budget', pattern: /бюджет/i, reason: 'Упоминается бюджет — деньги.' },
  { id: 'money.payment', pattern: /оплат/i, reason: 'Упоминается оплата — деньги.' },
  { id: 'money.invoice', pattern: /счет/i, reason: 'Упоминается счёт — деньги.' },
  { id: 'money.purchase', pattern: /закупк/i, reason: 'Упоминается закупка — деньги.' },
  { id: 'money.contract', pattern: /договор/i, reason: 'Упоминается договор — деньги.' },

  { id: 'hr.offer', pattern: /оффер/i, reason: 'Упоминается оффер — кадры.' },
  { id: 'hr.hiring', pattern: /найм/i, reason: 'Упоминается найм — кадры.' },
  { id: 'hr.dismissal', pattern: /увольн|уволит/i, reason: 'Упоминается увольнение — кадры.' },
  { id: 'hr.vacation', pattern: /отпуск/i, reason: 'Упоминается отпуск — кадры.' },
  { id: 'hr.salary', pattern: /зарплат/i, reason: 'Упоминается зарплата — кадры.' },

  { id: 'obligations.confirm', pattern: /подтверд/i, reason: 'Нужно подтверждение — обязательство.' },
  { id: 'obligations.guarantee', pattern: /гаранти/i, reason: 'Упоминается гарантия — обязательство.' },
  { id: 'obligations.deadline', pattern: /срок/i, reason: 'Упоминается срок — обязательство.' },

  {
    id: 'leadership.title',
    // \p{L}, а не \w: в JS \w не матчит кириллицу.
    pattern: /коммерческ\p{L}*\s+директор/iu,
    reason: 'В письме участвует коммерческий директор — руководство.',
  },
]

// Регистр, ё и лишние пробелы не должны влиять на совпадения.
function fold(value: string | undefined): string {
  return (value ?? '').toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim()
}

function hasContent(value: string): boolean {
  return /[\p{L}\p{N}]/u.test(value)
}

// Отправителя проверяем и по роли, и по имени: в конфигурации роли может не быть.
function isLeadership(value: string): boolean {
  if (!value) return false
  return LEADERSHIP_ROLES.some((role) => value === role || value.includes(role))
}

function matchesList(toolName: string, list: readonly string[] | undefined | null): boolean {
  const name = toolName.trim()
  if (!name || !list || list.length === 0) return false
  // Только точное совпадение: никаких масок и регистронезависимых поблажек.
  return list.some((item) => item.trim() === name)
}

/**
 * Классифицирует письмо. Консервативно: при сомнении (пустое письмо, отправитель
 * из руководства) возвращает sensitive=true. Первое совпадение по SENSITIVE_RULES
 * решает исход; порядок правил фиксирован.
 */
export function classifySensitive(input: ClassifySensitiveInput): SensitivityVerdict {
  const subject = fold(input.subject)
  const body = fold(input.body)
  const text = `${subject}\n${body}`.trim()

  if (!hasContent(subject) && !hasContent(body)) {
    return {
      sensitive: true,
      ruleId: 'unknown.empty',
      reason: 'Письмо пустое: проверить нечем, поэтому считаем чувствительным.',
    }
  }

  if (isLeadership(fold(input.fromRole)) || isLeadership(fold(input.fromName))) {
    return {
      sensitive: true,
      ruleId: 'leadership.sender',
      reason: 'Отправитель из руководства.',
    }
  }

  for (const rule of SENSITIVE_RULES) {
    if (rule.pattern.test(text)) {
      return { sensitive: true, ruleId: rule.id, reason: rule.reason }
    }
  }

  return { sensitive: false }
}

/** Инструмент разрешён, только если его имя точь-в-точь есть в allowList. */
export function isToolAllowed(toolName: string, allowList: readonly string[] | undefined | null): boolean {
  return matchesList(toolName, allowList)
}

/** Инструмент требует подтверждения, только если его имя точь-в-точь есть в approveList. */
export function requiresApproval(toolName: string, approveList: readonly string[] | undefined | null): boolean {
  return matchesList(toolName, approveList)
}
