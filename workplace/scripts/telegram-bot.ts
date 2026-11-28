// Long-polling бот: принимает команды и нажатия кнопок.
import { openDb } from '../src/db.ts'
import { TelegramClient } from '../src/connectors/telegram.ts'
import { getSetting, handleUpdate, setSetting } from '../src/api/telegram.ts'
import { tenantByChat } from '../src/core/tenants.ts'

const db = openDb(process.env.WORKPLACE_DB ?? 'workplace.db')
let dbToken: string | undefined
let dbChat: string | undefined
try {
  dbToken = (db.prepare("SELECT value FROM app_setting WHERE key = 'bot:token'").get() as { value: string } | undefined)?.value
  dbChat = (db.prepare("SELECT value FROM app_setting WHERE key = 'bot:chat'").get() as { value: string } | undefined)?.value
} catch {
  dbToken = undefined
  dbChat = undefined
}
const token = dbToken || process.env.TELEGRAM_BOT_TOKEN
const chatId = dbChat || process.env.TELEGRAM_OWNER_CHAT_ID
if (!token) throw new Error('нужен TELEGRAM_BOT_TOKEN')

const client = new TelegramClient({ token })
const tenantId = process.argv[2] ?? 'develonica'
let offset = Number(getSetting(db, 'telegram_offset') ?? 0)
const seen = new Set<number>()

const originalSend = client.sendMessage.bind(client)
client.sendMessage = async (...args: Parameters<typeof originalSend>) => {
  const [, text] = args
  console.log(`[send ${new Date().toISOString()}] ${String(text).slice(0, 60)}`)
  return originalSend(...args)
}

console.log('бот слушает, offset =', offset)

await fetch(`https://api.telegram.org/bot${token}/setMyCommands`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    commands: [
      { command: 'digest', description: 'план дня' },
      { command: 'tasks', description: 'открытые задачи' },
      { command: 'today', description: 'встречи на сегодня' },
      { command: 'protocols', description: 'протоколы' },
      { command: 'protocol', description: 'утвердить протокол' },
      { command: 'decisions', description: 'очередь решений' },
      { command: 'stats', description: 'экономия времени' },
      { command: 'person', description: 'сводка по сотруднику' },
      { command: 'remember', description: 'запомнить указание' },
      { command: 'hooks', description: 'правила-хуки' },
      { command: 'pause', description: 'пауза напоминаний' },
      { command: 'resume', description: 'снять паузу' },
      { command: 'send', description: 'письмо: адрес | тема | текст' },
      { command: 'say', description: 'озвучить текст аватаром' },
      { command: 'avatar', description: 'состояние аватара' },
      { command: 'help', description: 'справка' },
    ],
  }),
}).catch((e) => console.error('setMyCommands:', e instanceof Error ? e.message : e))

for (;;) {
  let updates: { update_id: number }[] = []
  try {
    updates = await client.getUpdates(offset, 30)
  } catch (e) {
    console.error('ошибка getUpdates:', e instanceof Error ? e.message : e)
    await new Promise((r) => setTimeout(r, 3000))
    continue
  }
  if (updates.length === 0) continue

  for (const update of updates) {
    if (seen.has(update.update_id)) continue
    seen.add(update.update_id)
    if (seen.size > 500) seen.clear()
    try {
      const chat = (update as { message?: { chat?: { id: number } }; callback_query?: { message?: { chat?: { id: number } } } })
      const chatIdOf = chat.message?.chat?.id ?? chat.callback_query?.message?.chat?.id
      const tenant = chatIdOf ? tenantByChat(db, chatIdOf) : null
      await handleUpdate(db, client, update as never, { tenantId: tenant?.id ?? tenantId, chatId: chatId ?? '' })
    } catch (e) {
      console.error('ошибка обработки:', e instanceof Error ? e.message : e)
    }
    offset = Math.max(offset, update.update_id + 1)
    setSetting(db, 'telegram_offset', String(offset))
  }
}
