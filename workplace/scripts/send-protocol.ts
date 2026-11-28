// Отправка протокола в Telegram на утверждение.
import { openDb } from '../src/db.ts'
import { TelegramClient } from '../src/connectors/telegram.ts'
import { sendProtocol } from '../src/api/telegram.ts'

const db = openDb('workplace.db')
const token = process.env.TELEGRAM_BOT_TOKEN
const chatId = process.env.TELEGRAM_OWNER_CHAT_ID
if (!token || !chatId) throw new Error('нужны TELEGRAM_BOT_TOKEN и TELEGRAM_OWNER_CHAT_ID')

const row = db.prepare('SELECT id FROM protocol ORDER BY created_at DESC LIMIT 1').get() as { id: string } | undefined
if (!row) throw new Error('протоколов нет')

const client = new TelegramClient({ token })
const res = await sendProtocol(db, client, { protocolId: row.id, chatId })
console.log('отправлен протокол', row.id, 'message_id =', res.messageId)
db.close()
