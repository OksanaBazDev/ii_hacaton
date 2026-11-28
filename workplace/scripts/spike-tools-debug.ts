// Отладка: доходят ли инструменты до шлюза и вызывает ли их модель.
import { Agent, run, tool, OpenAIChatCompletionsModel, setTracingDisabled } from '@openai/agents'
import OpenAI from 'openai'
import { z } from 'zod'

setTracingDisabled(true)
const client = new OpenAI({ apiKey: 'local', baseURL: 'http://127.0.0.1:3461/v1' })
const model = new OpenAIChatCompletionsModel(client, 'k3')

const getEmails = tool({
  name: 'get_emails',
  description: 'Получить письма из INBOX',
  parameters: z.object({ limit: z.number().default(3) }),
  execute: async ({ limit }) => {
    console.log('  [tool] вызван get_emails', limit)
    return JSON.stringify([{ id: 'm001', subject: 'Сроки' }, { id: 'm002', subject: 'КП' }])
  },
})

const agent = new Agent({
  name: 'probe',
  model,
  instructions: 'Ты обязан пользоваться инструментами, если они есть. Вызови get_emails и перечисли темы писем.',
  tools: [getEmails],
  modelSettings: { toolChoice: 'required' },
})

const r = await run(agent, 'Получи письма и перечисли темы.')
console.log('final:', JSON.stringify(r.finalOutput).slice(0, 300))
console.log('items:', r.newItems.map((i: any) => i.type + (i.type === 'tool_call' ? ':' + i.name : '')).join(', '))
console.log('usage:', JSON.stringify((r as any).usage ?? null))
