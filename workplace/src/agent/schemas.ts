// FILE: workplace/src/agent/schemas.ts
// VERSION: 0.1.0
// START_MODULE_CONTRACT
//   PURPOSE: Zod-схемы структурированных ответов агента: триаж входящих и план дня.
//   SCOPE: TriageItemSchema, TriageResultSchema, DayPlanSchema и производные типы.
//   DEPENDS: zod
//   LINKS: workplace/src/agent/run.ts (outputType)
// END_MODULE_CONTRACT

import { z } from 'zod'

/** Решение по одному входящему письму. */
export const TriageActionSchema = z.enum([
  'спросить_руководителя',
  'делегировать',
  'авто',
  'в_сводку',
  'игнорировать',
])

/** Одна строка триажа. */
export const TriageItemSchema = z.object({
  id: z.string().describe('Идентификатор письма из входящих'),
  action: TriageActionSchema.describe('Что делать с письмом'),
  assignee: z.string().nullable().optional().describe('Кому делегировать; null или пропуск, если не применимо'),
  reason: z.string().describe('Короткое объяснение решения'),
})

/** Полный результат триажа входящих. */
export const TriageResultSchema = z.object({
  items: z.array(TriageItemSchema),
})

/** Тип блока в плане дня. */
export const DayBlockKindSchema = z.enum(['встреча', 'задача', 'фокус'])

/** Один блок плана дня. */
export const DayBlockSchema = z.object({
  time: z.string().describe('Время начала блока, ЧЧ:ММ'),
  title: z.string().describe('Название блока'),
  kind: DayBlockKindSchema.describe('Тип блока'),
})

/** План дня: блоки и открытые вопросы к человеку. */
export const DayPlanSchema = z.object({
  blocks: z.array(DayBlockSchema),
  questions: z.array(z.string()).describe('Вопросы, которые нужно уточнить у человека'),
})

export type TriageAction = z.infer<typeof TriageActionSchema>
export type TriageItem = z.infer<typeof TriageItemSchema>
export type TriageResult = z.infer<typeof TriageResultSchema>
export type DayBlockKind = z.infer<typeof DayBlockKindSchema>
export type DayBlock = z.infer<typeof DayBlockSchema>
export type DayPlan = z.infer<typeof DayPlanSchema>
