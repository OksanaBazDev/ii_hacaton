// Отправка утреннего дайджеста в Telegram.
import { openDb } from '../src/db.ts'
import { TelegramClient } from '../src/connectors/telegram.ts'
import { sendDigest } from '../src/api/telegram.ts'

const db = openDb('workplace.db')
const token = process.env.TELEGRAM_BOT_TOKEN
const chatId = process.env.TELEGRAM_OWNER_CHAT_ID
if (!token || !chatId) throw new Error('нужны TELEGRAM_BOT_TOKEN и TELEGRAM_OWNER_CHAT_ID')

const client = new TelegramClient({ token })
const res = await sendDigest(db, client, {
  tenantId: process.argv[2] ?? 'develonica',
  chatId,
  date: process.argv[3],
})
console.log('отправлено, message_id =', res.messageId)
db.close()
