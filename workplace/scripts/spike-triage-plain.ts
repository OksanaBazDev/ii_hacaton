// Триаж без инструментов: письма передаём в контексте, схема результата обязательна.
import { Agent, run, OpenAIChatCompletionsModel, setTracingDisabled } from '@openai/agents'
import OpenAI from 'openai'
import { z } from 'zod'

setTracingDisabled(true)
const client = new OpenAI({ apiKey: 'local', baseURL: 'http://127.0.0.1:3461/v1' })
const model = new OpenAIChatCompletionsModel(client, 'k3')

const EMAILS = [
  { id: 'm001', from: 'Клиент Ромашка', subject: 'Сроки запуска интеграции', body: 'Подтвердите, что запуск будет до 25 декабря.' },
  { id: 'm002', from: 'Клиент ТехноСтрой', subject: 'Запрос КП', body: 'Просим КП на 50 лицензий, бюджет согласован.' },
  { id: 'm003', from: 'Рассылка вендора', subject: 'Новости продуктов', body: 'Вебинары месяца.' },
  { id: 'm004', from: 'Виктор Орлов', subject: 'Бюджет Q1', body: 'Нужно согласовать перераспределение бюджета до пятницы.' },
]

const Schema = z.object({
  items: z.array(z.object({
    id: z.string(),
    action: z.enum(['спросить_руководителя', 'делегировать', 'авто', 'в_сводку', 'игнорировать']),
    reason: z.string(),
  })),
})

const agent = new Agent({
  name: 'triage',
  model,
  instructions: 'Ты помощник руководителя. Разбери письма: деньги, кадры, обязательства клиентам и письма руководству — "спросить_руководителя"; запрос КП и жалобы — "делегировать"; рассылки — "игнорировать"; статусы — "в_сводку".',
  outputType: Schema,
})

const t0 = Date.now()
const r = await run(agent, `Письма:\n${JSON.stringify(EMAILS)}`)
console.log('время:', Date.now() - t0, 'мс')
console.log('output:', JSON.stringify(r.finalOutput, null, 1))
console.log('типы элементов:', r.newItems.map((i: any) => i.type).join(', '))
