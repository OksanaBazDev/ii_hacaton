// FILE: workplace/src/core/triage-rules.ts
// VERSION: 0.1.0
// START_MODULE_CONTRACT
//   PURPOSE: Правила триажа, редактируемые из UI: слова → действие.
//   SCOPE: значения по умолчанию, загрузка/сохранение, проверка совпадения.
//   DEPENDS: src/api/telegram.ts (getSetting/setSetting)
//   LINKS: docs/ui-audit.md (правила триажа)
// END_MODULE_CONTRACT

import type { Db } from '../db.ts'
import { getSetting, setSetting } from '../api/telegram.ts'

export const TRIAGE_ACTIONS = ['авто', 'в_сводку', 'делегировать', 'спросить_руководителя', 'игнорировать'] as const
export type TriageAction = (typeof TRIAGE_ACTIONS)[number]

export interface TriageRule {
  id: string
  title: string
  keywords: string[]
  action: TriageAction
  enabled: boolean
  reason: string
}

const KEY = 'triage:rules'

export const DEFAULT_TRIAGE_RULES: TriageRule[] = [
  {
    id: 'money',
    title: 'Деньги',
    keywords: ['скидк', 'бюджет', 'оплат', 'счет', 'закупк', 'договор'],
    action: 'спросить_руководителя',
    enabled: true,
    reason: 'упоминаются деньги или договорённости',
  },
  {
    id: 'hr',
    title: 'Кадры',
    keywords: ['оффер', 'найм', 'увольн', 'отпуск', 'зарплат'],
    action: 'спросить_руководителя',
    enabled: true,
    reason: 'кадровый вопрос',
  },
  {
    id: 'obligations',
    title: 'Обязательства',
    keywords: ['подтверд'],
    action: 'спросить_руководителя',
    enabled: true,
    reason: 'нужно подтверждение от руководителя',
  },
]

function normalize(text: string): string {
  return text.toLowerCase().replace(/ё/g, 'е')
}

function sanitize(rules: TriageRule[]): TriageRule[] {
  return rules
    .filter((r) => r && typeof r.id === 'string' && r.id.length > 0)
    .map((r) => ({
      id: r.id,
      title: typeof r.title === 'string' ? r.title : r.id,
      keywords: Array.isArray(r.keywords) ? r.keywords.filter((k) => typeof k === 'string' && k.trim().length > 0) : [],
      action: (TRIAGE_ACTIONS as readonly string[]).includes(r.action) ? r.action : 'спросить_руководителя',
      enabled: r.enabled !== false,
      reason: typeof r.reason === 'string' ? r.reason : '',
    }))
}

export function loadTriageRules(db: Db): TriageRule[] {
  const raw = getSetting(db, KEY)
  if (!raw) return DEFAULT_TRIAGE_RULES
  try {
    const parsed = JSON.parse(raw) as TriageRule[]
    const rules = sanitize(parsed)
    return rules.length > 0 ? rules : DEFAULT_TRIAGE_RULES
  } catch {
    return DEFAULT_TRIAGE_RULES
  }
}

export function saveTriageRules(db: Db, rules: TriageRule[]): TriageRule[] {
  const next = sanitize(rules)
  setSetting(db, KEY, JSON.stringify(next))
  return next
}

export function matchTriageRule(text: string, rules: TriageRule[]): TriageRule | null {
  const normalized = normalize(text)
  for (const rule of rules) {
    if (!rule.enabled) continue
    if (rule.keywords.some((keyword) => normalized.includes(normalize(keyword)))) return rule
  }
  return null
}
