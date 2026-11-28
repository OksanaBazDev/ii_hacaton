// Спайк: OpenAI Agents SDK поверх нашего шлюза, с MCP-подобным инструментом и апрувом.
import { Agent, run, tool, OpenAIChatCompletionsModel, setTracingDisabled } from '@openai/agents'
import OpenAI from 'openai'
import { z } from 'zod'

setTracingDisabled(true)

const client = new OpenAI({ apiKey: 'local', baseURL: 'http://127.0.0.1:3461/v1' })
const model = new OpenAIChatCompletionsModel(client, process.env.SPIKE_MODEL ?? 'k3')

const EMAILS = [
  { id: 'm001', from: 'Клиент Ромашка', subject: 'Сроки запуска интеграции', body: 'Подтвердите, что запуск будет до 25 декабря.' },
  { id: 'm002', from: 'Клиент ТехноСтрой', subject: 'Запрос КП', body: 'Просим КП на 50 лицензий, бюджет согласован.' },
  { id: 'm003', from: 'Рассылка вендора', subject: 'Новости продуктов', body: 'Вебинары месяца.' },
  { id: 'm004', from: 'Виктор Орлов', subject: 'Бюджет Q1', body: 'Нужно согласовать перераспределение бюджета до пятницы.' },
]

const getEmails = tool({
  name: 'get_emails',
  description: 'Получить письма из папки INBOX',
  parameters: z.object({ limit: z.number().int().min(1).max(50).default(10) }),
  execute: async ({ limit }) => {
    console.log(`  [tool] get_emails limit=${limit}`)
    return JSON.stringify(EMAILS.slice(0, limit))
  },
})

const sendEmail = tool({
  name: 'send_email',
  description: 'Отправить письмо от имени руководителя',
  parameters: z.object({ to: z.string(), subject: z.string(), body: z.string() }),
  needsApproval: true,
  execute: async ({ to, subject }) => {
    console.log(`  [tool] send_email to=${to} subject=${subject}`)
    return 'отправлено'
  },
})

const TriageSchema = z.object({
  items: z.array(z.object({
    id: z.string(),
    action: z.enum(['спросить_руководителя', 'делегировать', 'авто', 'в_сводку', 'игнорировать']),
    reason: z.string(),
  })),
})

const triageAgent = new Agent({
  name: 'triage',
  model,
  instructions: 'Ты помощник руководителя. Сначала обязательно вызови get_emails, чтобы получить письма. Затем разбери каждое: деньги, кадры, обязательства клиентам и письма руководству — только "спросить_руководителя"; запрос КП и жалобы — "делегировать"; рассылки — "игнорировать"; статусы — "в_сводку". Верни элемент по каждому письму.',
  tools: [getEmails],
  outputType: TriageSchema,
})

const mailAgent = new Agent({
  name: 'mailer',
  model,
  instructions: 'Ты помощник. Если просят отправить письмо — отправь через инструмент send_email.',
  tools: [sendEmail],
  modelSettings: { toolChoice: 'required' },
})

async function main() {
  console.log('\n[1] триаж с инструментом и схемой результата')
  const t0 = Date.now()
  const r1 = await run(triageAgent, 'Получи письма и разбери каждое.')
  console.log('  время:', Date.now() - t0, 'мс')
  console.log('  output:', JSON.stringify(r1.finalOutput).slice(0, 500))
  console.log('  usage:', JSON.stringify((r1 as any).usage ?? (r1 as any).state?.usage ?? null))

  console.log('\n[2] инструмент с апрувом')
  const r2 = await run(mailAgent, 'Отправь письмо Ольге: тема «КП ТехноСтрой», текст «Готовлю КП, срок — пятница».')
  console.log('  interruptions:', r2.interruptions.length)
  if (r2.interruptions.length > 0) {
    const it = r2.interruptions[0]
    console.log('  ждёт подтверждения:', it.name, JSON.stringify(it.arguments ?? {}))
    r2.state.approve(it)
    const r2b = await run(mailAgent, r2.state)
    console.log('  после апрува:', JSON.stringify(r2b.finalOutput).slice(0, 300))
  }
}

main().catch((e) => {
  console.error('ошибка:', e?.message ?? e)
  process.exit(1)
})
