// Онбординг второго руководителя.
import { openDb } from '../src/db.ts'
import { createTenant, listTenants } from '../src/core/tenants.ts'

const db = openDb('workplace.db')

const args = process.argv.slice(2)
if (args.length === 0) {
  console.log('текущие тенанты:')
  for (const t of listTenants(db)) console.log(' ', t.id, '|', t.name, '| chat:', t.chatId ?? '—', '| профиль:', t.profilePath ?? '—')
  console.log('\nсоздать: node scripts/onboard.ts --id beta --name "Второй руководитель" --chat 123 --profile profiles/beta.yaml')
  process.exit(0)
}

const get = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 ? args[i + 1] : undefined
}

const info = createTenant(db, {
  id: get('id') ?? '',
  name: get('name') ?? '',
  chatId: get('chat'),
  profilePath: get('profile'),
})
console.log('тенант создан:', info)
db.close()
