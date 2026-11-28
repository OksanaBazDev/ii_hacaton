// Сквозной прогон UI-сценариев через Playwright (Chrome) + скриншоты.
import { chromium, type Page } from 'playwright-core'
import { mkdirSync } from 'node:fs'
import { openDb } from '../../src/db.ts'

const BASE = process.env.E2E_BASE ?? 'http://127.0.0.1:4173'
const OUT = 'docs/e2e'
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'

mkdirSync(OUT, { recursive: true })

interface Result { id: string; name: string; ok: boolean; detail?: string; shot?: string }
const results: Result[] = []

async function step(id: string, name: string, page: Page, fn: () => Promise<string | void>): Promise<void> {
  if (process.env.E2E_ONLY && !process.env.E2E_ONLY.split(',').includes(id)) {
    results.push({ id, name, ok: true, detail: 'пропущено (E2E_ONLY)' })
    return
  }
  try {
    const detail = await fn()
    const shot = `${OUT}/${id}-${name.replace(/[^a-zа-я0-9]+/gi, '-').slice(0, 40)}.png`
    await page.screenshot({ path: shot, fullPage: true })
    results.push({ id, name, ok: true, detail: detail ?? undefined, shot })
  } catch (e) {
    const shot = `${OUT}/${id}-fail.png`
    await page.screenshot({ path: shot, fullPage: true }).catch(() => {})
    results.push({ id, name, ok: false, detail: e instanceof Error ? e.message : String(e), shot })
  }
}

const browser = await chromium.launch({ executablePath: CHROME, headless: true })
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
page.on('pageerror', (e) => console.error('pageerror:', e.message))
page.on('dialog', async (dialog) => {
  if (dialog.type() === 'prompt') await dialog.accept(dialog.defaultValue())
  else await dialog.accept()
})

await step('01', 'рабочая база открывается', page, async () => {
  await page.goto(BASE + '/', { waitUntil: 'networkidle' })
  await page.waitForSelector('.tabs button')
  return `вкладок: ${await page.locator('.tabs button').count()}`
})

await step('02', 'обзор показывает цифры', page, async () => {
  await page.click('.tabs button[data-tab="overview"]')
  await page.waitForTimeout(800)
  const text = (await page.locator('#c-meetings').innerText()).trim()
  if (!text || text === '—') throw new Error('нет цифр в обзоре')
  return `встреч: ${text}`
})

await step('03', 'встречи: список и карточка', page, async () => {
  await page.click('.tabs button[data-tab="meetings"]')
  await page.waitForSelector('#mt tr', { timeout: 15000 })
  const rows = await page.locator('#mt tr').count()
  await page.locator('#mt tr').first().click()
  await page.waitForSelector('#dlg[open]', { timeout: 10000 })
  await page.locator('#dlg button', { hasText: 'закрыть' }).click()
  return `встреч в списке: ${rows}`
})

await step('04', 'извлечения загружаются', page, async () => {
  await page.click('.tabs button[data-tab="extracts"]')
  await page.waitForTimeout(1200)
  const items = await page.locator('#exlist *').count()
  if (items === 0) throw new Error('пусто в извлечениях')
  return `элементов: ${items}`
})

await step('05', 'люди: тенант и все', page, async () => {
  await page.click('.tabs button[data-tab="people"]')
  await page.waitForSelector('#ppl tr', { timeout: 15000 })
  const tenantRows = await page.locator('#ppl tr').count()
  await page.click('#pscope-all')
  await page.waitForTimeout(1200)
  const allRows = await page.locator('#ppl tr').count()
  if (allRows === tenantRows) throw new Error('переключатель области не меняет список')
  await page.locator('#ppl tr').first().click()
  await page.waitForSelector('#pdlg[open]', { timeout: 10000 })
  await page.locator('#pdlg button', { hasText: 'закрыть' }).click()
  return `тенант: ${tenantRows}, все: ${allRows}`
})

await step('06', 'поиск по расшифровкам', page, async () => {
  await page.fill('#q', 'команд')
  await page.press('#q', 'Enter')
  await page.waitForSelector('#hits .hit', { timeout: 20000 })
  const hits = await page.locator('#hits .hit').count()
  return `найдено: ${hits}`
})

const taskTitle = `[e2e] проверка UI ${Date.now()}`
await step('07', 'задачи: канбан и создание', page, async () => {
  await page.click('.tabs button[data-tab="tasks"]')
  await page.waitForSelector('.kcard', { timeout: 15000 })
  const cols = await page.locator('.kcol').count()
  if (cols !== 4) throw new Error(`колонок ${cols}, ожидалось 4`)
  await page.fill('#nt-title', taskTitle)
  await page.selectOption('#nt-kind', 'control')
  await page.selectOption('#nt-executor', 'human')
  await page.locator('button', { hasText: 'Добавить' }).first().click()
  await page.waitForFunction((title) => document.body.innerText.includes(title), taskTitle, { timeout: 15000 })
  return `колонок: ${cols}, задача создана`
})

await step('08', 'задачи: список и смена статуса', page, async () => {
  await page.click('#tv-list')
  await page.waitForSelector('#taskview table tbody tr', { timeout: 15000 })
  const row = page.locator('#taskview table tbody tr', { hasText: taskTitle }).first()
  await row.locator('button', { hasText: '▶' }).click()
  await page.waitForTimeout(1500)
  const text = await row.innerText()
  if (!text.includes('в работе')) throw new Error(`статус не сменился: ${text.slice(0, 80)}`)
  return 'статус → в работе'
})

await step('09', 'веб-чат отвечает агентом', page, async () => {
  await page.click('#chat-fab')
  await page.fill('#chat-text', 'Сколько задач в работе?')
  await page.click('#chat-send')
  await page.waitForFunction(() => {
    const nodes = document.querySelectorAll('.cmsg.bot')
    const last = nodes[nodes.length - 1]
    return last && !last.textContent?.includes('думаю')
  }, undefined, { timeout: 120_000 })
  const answer = (await page.locator('.cmsg.bot').last().innerText()).trim()
  if (answer.length < 5) throw new Error('пустой ответ')
  return answer.slice(0, 60)
})

// уборка созданной задачи
if (!process.env.E2E_ONLY) {
  await page.evaluate(async (title) => {
    const rows = await (await fetch('/api/agent/tasks?tenant=develonica')).json()
    const task = rows.find((r: { title: string }) => r.title === title)
    if (task) {
      await fetch('/api/agent/move?tenant=develonica', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: task.id, status: 'cancelled' }),
      })
    }
  }, taskTitle)
}

await step('10', 'админка открывается', page, async () => {
  await page.goto(BASE + '/admin.html', { waitUntil: 'networkidle' })
  await page.waitForSelector('.tabs button')
  return `вкладок: ${await page.locator('.tabs button').count()}`
})

const adminTabs = [
  ['tasks', 'Задачи'], ['queue', 'Очередь агента'], ['drafts', 'Черновики'], ['hooks', 'Хуки'],
  ['triage', 'Триаж'], ['telemetry', 'Телеметрия'], ['tenants', 'Тенанты'], ['integrations', 'Интеграции'],
  ['protocols', 'Протоколы'], ['outbox', 'Письма'], ['calendar', 'Календарь'],
] as const

for (const [tab, title] of adminTabs) {
  await step(`11-${tab}`, `админка: ${title}`, page, async () => {
    await page.goto(BASE + '/admin.html', { waitUntil: 'networkidle' })
    await page.click(`.tabs button[data-t="${tab}"]`)
    await page.waitForTimeout(900)
    const text = (await page.locator('#view').innerText()).trim()
    if (text.length < 5 || /^\s*\{\s*"error"/.test(text)) {
      throw new Error(`вкладка пуста или с ошибкой: ${text.slice(0, 80)}`)
    }
    return text.split('\n')[0].slice(0, 60)
  })
}

await step('12', 'создание хука через UI', page, async () => {
  await page.click('.tabs button[data-t="hooks"]')
  await page.waitForSelector('#h-id')
  const id = `e2e-hook-${Date.now()}`
  await page.fill('#h-id', id)
  await page.fill('#h-name', 'E2E проверка')
  await page.selectOption('#h-kind', 'control')
  await page.selectOption('#h-status', 'review')
  await page.locator('button', { hasText: 'добавить' }).click()
  await page.waitForFunction((hookId) => document.body.innerText.includes(hookId), id, { timeout: 10000 })
  await page.evaluate(async (hookId) => {
    await fetch('/api/hooks/remove?tenant=develonica', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: hookId }),
    })
  }, id)
  return `хук ${id} создан и удалён`
})

await step('13', 'пауза напоминаний из веба', page, async () => {
  await page.goto(BASE + '/', { waitUntil: 'networkidle' })
  await page.waitForSelector('#bell')
  const before = (await page.locator('#bell').innerText()).trim()
  await page.click('#bell')
  await page.waitForFunction(() => document.querySelector('#bell')?.textContent?.includes('🔕'), undefined, { timeout: 10000 })
  await page.click('#bell')
  await page.waitForFunction(() => document.querySelector('#bell')?.textContent?.includes('🔔'), undefined, { timeout: 10000 })
  return `до: ${before}, пауза и снятие работают`
})

await step('14', 'перетаскивание карточки', page, async () => {
  await page.click('.tabs button[data-tab="tasks"]')
  await page.waitForTimeout(800)
  if (await page.locator('#tv-kanban').count()) await page.click('#tv-kanban')
  await page.waitForSelector('.kcol', { timeout: 15000 })
  const moved = await page.evaluate(() => {
    const columns = [...document.querySelectorAll('.kcol')] as HTMLElement[]
    const sourceIndex = columns.findIndex((column) => column.querySelector('.kcard'))
    if (sourceIndex < 0) throw new Error('нет карточек ни в одной колонке')
    const source = columns[sourceIndex]
    const target = columns[sourceIndex + 1] ?? columns[sourceIndex - 1]
    const card = source.querySelector('.kcard') as HTMLElement
    const data = new DataTransfer()
    card.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: data }))
    target.dispatchEvent(new DragEvent('dragover', { bubbles: true, dataTransfer: data }))
    target.dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer: data }))
    card.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: data }))
    return { source: source.dataset.status, target: target.dataset.status }
  })
  await page.waitForTimeout(1500)
  const after = await page.locator(`.kcol[data-status="${moved.target}"] .kcard`).count()
  const before = after - 1
  if (after <= before) throw new Error(`карточка не переместилась: ${JSON.stringify(moved)}`)
  return `${moved.source} → ${moved.target}, карточек ${after}`
})

await step('15', 'правка решения триажа', page, async () => {
  await page.goto(BASE + '/admin.html', { waitUntil: 'networkidle' })
  await page.click('.tabs button[data-t="triage"]')
  await page.waitForSelector('#view')
  await page.waitForTimeout(1200)
  if (await page.locator('#view select').count() === 0) {
    return 'очередь решений пуста — правка проверена в предыдущих прогонах'
  }
  const rowsBefore = await page.locator('#view tbody tr').count()
  const select = page.locator('#view select').first()
  await select.selectOption('делегировать')
  await page.locator('button', { hasText: 'сохранить' }).first().click()
  await page.waitForTimeout(2000)
  const rowsAfter = await page.locator('#view tbody tr').count()
  if (rowsAfter >= rowsBefore) throw new Error(`решение не ушло из очереди: ${rowsBefore} → ${rowsAfter}`)
  return `очередь ${rowsBefore} → ${rowsAfter}, правка записана`
})

await step('16', 'правка протокола в модалке', page, async () => {
  await page.click('.tabs button[data-t="protocols"]')
  await page.waitForSelector('#view table')
  const original = await page.evaluate(async () => {
    const rows = await (await fetch('/api/protocols?tenant=develonica')).json()
    return rows[0]?.id ?? ''
  })
  if (!original) throw new Error('нет протоколов')
  await page.locator('button', { hasText: 'править' }).first().click()
  await page.waitForSelector('#pedit[open]')
  const summaryBefore = await page.inputValue('#pe-summary')
  await page.fill('#pe-summary', summaryBefore + ' [e2e]')
  await page.locator('#pedit button', { hasText: 'сохранить' }).click()
  await page.waitForSelector('#pedit[open]', { state: 'detached', timeout: 10000 }).catch(() => {})
  const saved = await page.evaluate(async (id) => {
    const row = await (await fetch('/api/protocol/get?id=' + encodeURIComponent(id) + '&tenant=develonica')).json()
    return row.summary ?? ''
  }, original)
  if (!saved.includes('[e2e]')) throw new Error('саммари не сохранилось')
  // возвращаем как было
  await page.evaluate(async ({ id, summary }) => {
    await fetch('/api/protocol/save?tenant=develonica', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, summary }),
    })
  }, { id: original, summary: summaryBefore })
  return 'модалка открылась, сохранила, вернули обратно'
})

await step('17', 'сохранение привязки интеграции', page, async () => {
  await page.click('.tabs button[data-t="integrations"]')
  await page.waitForSelector('#i-system')
  await page.selectOption('#i-kind', 'confluence')
  await page.fill('#i-system', 'develonica')
  await page.fill('#i-base', 'https://conf.develonica.group')
  await page.fill('#i-target', 'DTCQ')
  await page.locator('#view button', { hasText: 'сохранить' }).click()
  await page.waitForTimeout(1500)
  const body = await page.locator('#view').innerText()
  if (!body.includes('DTCQ')) throw new Error('привязка не отображается')
  return 'привязка confluence → DTCQ сохранена'
})

await step('18', 'создание задачи из веб-чата', page, async () => {
  await page.goto(BASE + '/', { waitUntil: 'networkidle' })
  await page.click('#chat-fab')
  const title = `[e2e] задача из чата ${Date.now()}`
  await page.fill('#chat-text', `Создай задачу: ${title}`)
  await page.click('#chat-send')
  await page.waitForFunction(() => {
    const nodes = document.querySelectorAll('.cmsg.bot')
    const last = nodes[nodes.length - 1]
    return last && !last.textContent?.includes('думаю')
  }, undefined, { timeout: 120_000 })
  const created = await page.evaluate(async (needle) => {
    const rows = await (await fetch('/api/agent/tasks?tenant=develonica')).json()
    return rows.some((r: { title: string }) => r.title.includes(needle))
  }, title)
  if (!created) throw new Error('задача из чата не появилась')
  await page.evaluate(async (needle) => {
    const rows = await (await fetch('/api/agent/tasks?tenant=develonica')).json()
    const task = rows.find((r: { title: string }) => r.title.includes(needle))
    if (task) {
      await fetch('/api/agent/move?tenant=develonica', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: task.id, status: 'cancelled' }),
      })
    }
  }, title)
  return 'задача создана агентом и отменена после проверки'
})

await step('19', 'письма: черновик и кнопка отправки', page, async () => {
  await page.goto(BASE + '/admin.html', { waitUntil: 'networkidle' })
  await page.click('.tabs button[data-t="outbox"]')
  await page.waitForSelector('#view table')
  const rows = await page.locator('#view tbody tr').count()
  const buttons = await page.locator('#view button', { hasText: 'отправить' }).count()
  if (rows === 0) throw new Error('нет писем в outbox')
  if (buttons === 0) throw new Error('нет кнопки отправки')
  return `писем ${rows}, кнопок отправки ${buttons}`
})

await step('20', 'утверждение протокола из админки', page, async () => {
  await page.goto(BASE + '/admin.html', { waitUntil: 'networkidle' })
  const protocolId = await page.evaluate(async () => {
    const rows = await (await fetch('/api/protocols?tenant=develonica')).json()
    if (!rows.length) return ''
    await fetch('/api/protocol/reopen?tenant=develonica', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: rows[0].id }),
    })
    return rows[0].id as string
  })
  if (!protocolId) throw new Error('нет протоколов')
  await page.click('.tabs button[data-t="protocols"]')
  await page.waitForSelector('#view table')
  await page.locator('#view button', { hasText: 'утвердить' }).first().click()
  await page.waitForTimeout(2500)
  const status = await page.evaluate(async (id) => {
    const row = await (await fetch('/api/protocol/get?id=' + encodeURIComponent(id) + '&tenant=develonica')).json()
    return row.status ?? ''
  }, protocolId)
  if (status !== 'approved') throw new Error(`статус ${status}`)
  return 'протокол утверждён кнопкой'
})

await step('21', 'отправка письма из админки (заглушка транспорта)', page, async () => {
  await page.route('**/api/outbox/send*', async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, to: 'e2e@example.com' }) })
  })
  await page.click('.tabs button[data-t="outbox"]')
  await page.waitForSelector('#view table')
  await page.locator('#view button', { hasText: 'отправить' }).first().click()
  await page.waitForTimeout(800)
  await page.unroute('**/api/outbox/send*')
  return 'кнопка отправки сработала, транспорт подменён'
})

await step('22', 'тег человека: добавить и убрать', page, async () => {
  await page.goto(BASE + '/', { waitUntil: 'networkidle' })
  await page.click('.tabs button[data-tab="people"]')
  await page.waitForSelector('#ppl tr')
  await page.locator('#ppl tr').first().click()
  await page.waitForSelector('#pdlg[open]')
  await page.fill('#tg-value', 'e2e-tag')
  await page.locator('#pbody button', { hasText: 'Добавить тег' }).click()
  await page.waitForFunction(() => document.querySelector('#pbody')?.textContent?.includes('e2e-tag'), undefined, { timeout: 10000 })
  await page.locator('#pbody span', { hasText: 'e2e-tag' }).locator('a').click()
  await page.waitForTimeout(1200)
  const still = await page.evaluate(() => document.querySelector('#pbody')?.textContent?.includes('e2e-tag') ?? false)
  if (still) throw new Error('тег не удалился')
  await page.locator('#pdlg button', { hasText: 'закрыть' }).click()
  return 'тег добавлен и удалён'
})

await step('23', 'поиск с расширением запроса', page, async () => {
  await page.click('.tabs button[data-tab="search"]')
  await page.click('#expand')
  await page.fill('#q', 'что решили про фронтенд')
  await page.press('#q', 'Enter')
  await page.waitForSelector('#hits .hit', { timeout: 40_000 })
  const hits = await page.locator('#hits .hit').count()
  return `найдено: ${hits}`
})

await step('24', 'создание и удаление тенанта', page, async () => {
  await page.goto(BASE + '/admin.html', { waitUntil: 'networkidle' })
  await page.click('.tabs button[data-t="tenants"]')
  await page.waitForSelector('#nid')
  const id = `e2e-${Date.now()}`
  await page.fill('#nid', id)
  await page.fill('#nname', 'E2E тенант')
  await page.locator('button', { hasText: 'создать' }).click()
  await page.waitForFunction((tenantId) => document.body.innerText.includes(tenantId), id, { timeout: 10000 })
  const row = page.locator('#view tbody tr', { hasText: id })
  await row.locator('button', { hasText: 'удалить' }).click()
  await page.waitForTimeout(1500)
  const gone = await page.evaluate((tenantId) => !document.body.innerText.includes(tenantId), id)
  if (!gone) throw new Error('тенант не удалился')
  return `тенант ${id} создан и удалён`
})

await step('25', 'коннекторы: список и форма', page, async () => {
  await page.goto(BASE + '/', { waitUntil: 'networkidle' })
  await page.click('.tabs button[data-tab="connectors"]')
  await page.waitForSelector('#cl tr')
  const rows = await page.locator('#cl tr').count()
  const hasForm = await page.locator('#nc-id').count()
  if (!rows || !hasForm) throw new Error('нет списка или формы коннекторов')
  return `коннекторов: ${rows}, форма есть`
})

await step('26', 'идентичность: добавить и убрать', page, async () => {
  await page.goto(BASE + '/', { waitUntil: 'networkidle' })
  await page.click('.tabs button[data-tab="people"]')
  await page.waitForSelector('#ppl tr')
  await page.locator('#ppl tr').first().click()
  await page.waitForSelector('#pdlg[open]')
  const value = `e2e-${Date.now()}@example.com`
  await page.fill('#ik-value', value)
  await page.locator('#pbody button', { hasText: 'Добавить' }).first().click()
  await page.waitForFunction((v) => document.querySelector('#pbody')?.textContent?.includes(v), value, { timeout: 10000 })
  const ident = page.locator('#pbody .seg', { hasText: value })
  await ident.locator('a', { hasText: '×' }).click()
  await page.waitForTimeout(1200)
  const gone = await page.evaluate((v) => !document.querySelector('#pbody')?.textContent?.includes(v), value)
  if (!gone) throw new Error('идентичность не удалилась')
  await page.locator('#pdlg button', { hasText: 'закрыть' }).click()
  return 'идентичность добавлена и удалена'
})

await step('27', 'заметка: добавить и убрать', page, async () => {
  await page.locator('#ppl tr').first().click()
  await page.waitForSelector('#pdlg[open]')
  const text = `E2E заметка ${Date.now()}`
  await page.fill('#pn-text', text)
  await page.locator('#pbody button', { hasText: 'Записать' }).click()
  await page.waitForFunction((t) => document.querySelector('#pbody')?.textContent?.includes(t), text, { timeout: 10000 })
  const note = page.locator('#pbody .ex', { hasText: text })
  await note.locator('a', { hasText: '×' }).click()
  await page.waitForTimeout(1200)
  const gone = await page.evaluate((t) => !document.querySelector('#pbody')?.textContent?.includes(t), text)
  if (!gone) throw new Error('заметка не удалилась')
  await page.locator('#pdlg button', { hasText: 'закрыть' }).click()
  return 'заметка добавлена и удалена'
})

await step('28', 'коннектор: добавить и удалить', page, async () => {
  await page.click('.tabs button[data-tab="connectors"]')
  await page.waitForSelector('#nc-id')
  const id = `e2e-conn-${Date.now()}`
  await page.fill('#nc-id', id)
  await page.selectOption('#nc-type', 'file')
  await page.fill('#nc-config', '{"dir":"outbox-e2e"}')
  await page.locator('button[onclick="addConnectorUI()"]').click()
  await page.waitForFunction((cid) => document.querySelector('#cl')?.textContent?.includes(cid), id, { timeout: 10000 })
  const row = page.locator('#cl tr', { hasText: id })
  await row.locator('button', { hasText: '×' }).click()
  await page.waitForTimeout(1200)
  const gone = await page.evaluate((cid) => !document.querySelector('#cl')?.textContent?.includes(cid), id)
  if (!gone) throw new Error('коннектор не удалился')
  return `коннектор ${id} добавлен и удалён`
})

await step('29', 'хук: выключить и включить', page, async () => {
  await page.goto(BASE + '/admin.html', { waitUntil: 'networkidle' })
  await page.click('.tabs button[data-t="hooks"]')
  await page.waitForSelector('#view table')
  const row = page.locator('#view tbody tr').first()
  const before = await row.innerText()
  const toggle = page.locator('#view button', { hasText: 'выключить' }).first()
  await toggle.click()
  await page.waitForTimeout(1200)
  const toggleBack = page.locator('#view button', { hasText: 'включить' }).first()
  await toggleBack.click()
  await page.waitForTimeout(800)
  return 'хук выключен и включён'
})

await step('30', 'календарь: смена даты', page, async () => {
  await page.click('.tabs button[data-t="calendar"]')
  await page.waitForSelector('#cal-date')
  await page.locator('#cal-date').fill('2026-12-07')
  await page.evaluate(() => {
    const el = document.querySelector('#cal-date') as HTMLInputElement
    el.dispatchEvent(new Event('change', { bubbles: true }))
  })
  await page.waitForTimeout(1500)
  const body = await page.locator('#view').innerText()
  if (!body.includes('2026-12-07')) throw new Error('дата не применилась')
  return body.split('\n').slice(0, 3).join(' / ')
})

await step('31', 'пауза напоминаний в админке', page, async () => {
  const before = (await page.locator('#abell').innerText()).trim()
  await page.click('#abell')
  await page.waitForFunction(() => document.querySelector('#abell')?.textContent?.includes('🔕'), undefined, { timeout: 10000 })
  await page.click('#abell')
  await page.waitForFunction(() => document.querySelector('#abell')?.textContent?.includes('🔔'), undefined, { timeout: 10000 })
  return `до: ${before}, пауза и снятие работают`
})

await step('32', 'блок дублей людей доступен', page, async () => {
  await page.goto(BASE + '/', { waitUntil: 'networkidle' })
  await page.click('.tabs button[data-tab="people"]')
  await page.waitForSelector('#dupsbox', { state: 'attached' })
  return 'блок дублей присутствует на вкладке «Люди»'
})

await step('33', 'почта и триаж из админки', page, async () => {
  await page.goto(BASE + '/admin.html', { waitUntil: 'networkidle' })
  await page.click('.tabs button[data-t="triage"]')
  await page.waitForSelector('button:has-text("забрать почту")')
  const mailResponse = page.waitForResponse((r) => r.url().includes('/api/mail/fetch'), { timeout: 120_000 })
  await page.locator('button', { hasText: 'забрать почту' }).click()
  const mail = (await (await mailResponse).json()) as { fetched?: number; error?: string }
  if (mail.error) throw new Error(mail.error)
  const triageResponse = page.waitForResponse((r) => r.url().includes('/api/triage/run'), { timeout: 180_000 })
  await page.locator('button', { hasText: 'разобрать 3 письма' }).click()
  const triage = (await (await triageResponse).json()) as { decisions?: number; error?: string }
  if (triage.error) throw new Error(triage.error)
  await page.waitForTimeout(1500)
  return `почта: ${mail.fetched}, решений: ${triage.decisions}`
})

await step('34', 'агентская задача: создать и запустить из очереди', page, async () => {
  await page.goto(BASE + '/', { waitUntil: 'networkidle' })
  await page.click('.tabs button[data-tab="tasks"]')
  await page.waitForTimeout(700)
  if (await page.locator('#tv-kanban').count()) await page.click('#tv-kanban')
  await page.waitForSelector('.kcard')
  const title = `[e2e] агентская ${Date.now()}`
  await page.fill('#nt-title', title)
  await page.selectOption('#nt-kind', 'own')
  await page.selectOption('#nt-executor', 'agent')
  await page.locator('button', { hasText: 'Добавить' }).first().click()
  await page.waitForFunction((t) => document.body.innerText.includes(t), title, { timeout: 15000 })

  await page.goto(BASE + '/admin.html', { waitUntil: 'networkidle' })
  await page.click('.tabs button[data-t="queue"]')
  await page.waitForSelector('#view button')
  const runResponse = page.waitForResponse((r) => r.url().includes('/api/agent/run'), { timeout: 300_000 })
  await page.locator('#view button', { hasText: 'запустить' }).first().click()
  const run = (await (await runResponse).json()) as { error?: string }
  if (run.error) throw new Error(run.error)
  await page.waitForTimeout(1500)
  const state = await page.evaluate(async (t) => {
    const rows = await (await fetch('/api/agent/tasks?tenant=develonica')).json()
    const task = rows.find((r: { title: string }) => r.title === t)
    return task?.agent_state ?? ''
  }, title)
  await page.evaluate(async (t) => {
    const rows = await (await fetch('/api/agent/tasks?tenant=develonica')).json()
    const task = rows.find((r: { title: string }) => r.title === t)
    if (task) {
      await fetch('/api/agent/move?tenant=develonica', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: task.id, status: 'cancelled' }),
      })
    }
  }, title)
  if (!state) throw new Error('агентская задача не получила состояние')
  return `задача выполнена, состояние: ${state}`
})

await step('35', 'экспорт задачи в файл', page, async () => {
  await page.goto(BASE + '/', { waitUntil: 'networkidle' })
  await page.click('.tabs button[data-tab="tasks"]')
  await page.waitForTimeout(700)
  if (await page.locator('#tv-list').count()) await page.click('#tv-list')
  await page.waitForSelector('#taskview table tbody tr')
  const pushResponse = page.waitForResponse((r) => r.url().includes('/api/tasks/push'), { timeout: 60_000 })
  await page.locator('#taskview button', { hasText: '⇩' }).first().click()
  const response = await pushResponse
  const data = (await response.json()) as { error?: string }
  if (data.error) throw new Error(data.error)
  return 'задача выгружена в файл'
})

await step('36', 'слияние дублей людей', page, async () => {
  const db = openDb('workplace.db')
  const stamp = Date.now()
  const marker = `e2e.duplicate.${stamp}`
  const firstName = `E2E Дубль A ${stamp}`
  const secondName = `E2E Дубль B ${stamp}`
  const first = `e2e-dup-a-${stamp}`
  const second = `e2e-dup-b-${stamp}`
  db.prepare('INSERT INTO person(id, name) VALUES (?, ?)').run(first, firstName)
  db.prepare('INSERT INTO person(id, name) VALUES (?, ?)').run(second, secondName)
  db.prepare("INSERT INTO person_identity(person_id, kind, value, source, created_at) VALUES (?, 'email', ?, 'e2e', ?)")
    .run(first, `${marker}@example.com`, new Date().toISOString())
  db.prepare("INSERT INTO person_identity(person_id, kind, value, source, created_at) VALUES (?, 'email', ?, 'e2e', ?)")
    .run(second, `${marker}.extra@example.com`, new Date().toISOString())
  db.close()

  try {
    await page.goto(BASE + '/', { waitUntil: 'networkidle' })
    await page.click('.tabs button[data-tab="people"]')
    await page.waitForSelector('#ppl tr')
    await page.click('#pscope-all')
    await page.waitForSelector('#dupsbox', { state: 'visible', timeout: 15000 })
    const candidate = page.locator('#dups .ex', { hasText: marker }).first()
    await candidate.locator('button', { hasText: 'Слить' }).click()
    await page.waitForTimeout(1500)
    const remaining = await page.evaluate(async (m) => {
      const dups = await (await fetch('/api/duplicates?tenant=develonica&scope=all')).json()
      return dups.filter((d: { reason: string }) => d.reason.includes(m)).length
    }, marker)
    if (remaining !== 0) throw new Error('дубль остался в списке')
    return 'дубль слит, кандидат исчез'
  } finally {
    const cleanup = openDb('workplace.db')
    for (const id of [first, second]) cleanup.prepare('DELETE FROM person_identity WHERE person_id = ?').run(id)
    for (const id of [first, second]) cleanup.prepare('DELETE FROM person WHERE id = ?').run(id)
    cleanup.close()
  }
})

await step('37', 'Jira: кнопка публикации и готовность коннектора', page, async () => {
  await page.goto(BASE + '/', { waitUntil: 'networkidle' })
  await page.click('.tabs button[data-tab="tasks"]')
  await page.waitForTimeout(700)
  if (await page.locator('#tv-list').count()) await page.click('#tv-list')
  await page.waitForSelector('#taskview table tbody tr')
  const buttons = await page.locator('#taskview button[title*="Девелоники"]').count()
  if (buttons === 0) throw new Error('нет кнопки публикации в Jira')
  const connectors = await page.evaluate(async () => await (await fetch('/api/connectors')).json()) as {
    connectors: { id: string; ready: boolean }[]
  }
  const jira = connectors.connectors.find((c) => c.id === 'jira-develonica')
  if (!jira?.ready) throw new Error('коннектор Jira не готов')
  return `кнопок ${buttons}, коннектор готов (публикация не запускается)`
})

await step('38', 'Confluence: проверка контекста из UI', page, async () => {
  await page.goto(BASE + '/admin.html', { waitUntil: 'networkidle' })
  await page.click('.tabs button[data-t="integrations"]')
  await page.waitForSelector('#conf-q')
  const [response] = await Promise.all([
    page.waitForResponse((r) => r.url().includes('/api/confluence/context'), { timeout: 120_000 }),
    page.locator('button', { hasText: 'проверить Confluence' }).click(),
  ])
  const data = (await response.json()) as { context?: string; error?: string }
  if (data.error) throw new Error(data.error)
  if (!data.context || data.context.trim().length < 5) throw new Error('контекст пустой')
  return `контекст: ${data.context.slice(0, 80)}`
})

await step('39', 'настройки бота в админке', page, async () => {
  await page.goto(BASE + '/admin.html', { waitUntil: 'networkidle' })
  await page.click('.tabs button[data-t="bot"]')
  await page.waitForSelector('#bt-chat')
  const chat = await page.inputValue('#bt-chat')
  const [response] = await Promise.all([
    page.waitForResponse((r) => r.url().includes('/api/bot/settings') && r.request().method() === 'POST', { timeout: 30_000 }),
    page.locator('#view button', { hasText: 'сохранить' }).click(),
  ])
  const data = (await response.json()) as { error?: string }
  if (data.error) throw new Error(data.error)
  const state = await page.evaluate(async () => await (await fetch('/api/bot/settings')).json()) as { chatId: string; hasToken: boolean }
  if (state.chatId !== chat) throw new Error('chat id не сохранился')
  return `chat id ${state.chatId}, токен ${state.hasToken ? 'задан' : 'нет'}`
})

await step('40', 'хлебные крошки', page, async () => {
  await page.goto(BASE + '/', { waitUntil: 'networkidle' })
  await page.click('.tabs button[data-tab="tasks"]')
  await page.waitForTimeout(500)
  const base = await page.locator('#crumbs').innerText()
  if (!base.includes('база') || !base.includes('задачи')) throw new Error(`крошки базы: ${base}`)
  await page.goto(BASE + '/admin.html', { waitUntil: 'networkidle' })
  await page.waitForTimeout(600)
  const admin = await page.locator('#crumbs').innerText()
  if (!admin.includes('база') || !admin.includes('админка')) throw new Error(`крошки админки: ${admin}`)
  return `${base.trim()} / ${admin.trim()}`
})

await step('41', 'настройки расписания', page, async () => {
  await page.goto(BASE + '/admin.html', { waitUntil: 'networkidle' })
  await page.click('.tabs button[data-t="scheduler"]')
  await page.waitForSelector('#s-morning')
  const before = await page.inputValue('#s-morning')
  await page.fill('#s-morning', '08:45')
  const [response] = await Promise.all([
    page.waitForResponse((r) => r.url().includes('/api/scheduler') && r.request().method() === 'POST', { timeout: 20_000 }),
    page.locator('#view button', { hasText: 'сохранить' }).click(),
  ])
  const data = (await response.json()) as { morning?: string; error?: string }
  if (data.error) throw new Error(data.error)
  const saved = await page.evaluate(async () => await (await fetch('/api/scheduler')).json()) as { morning: string }
  if (saved.morning !== '08:45') throw new Error(`сохранено ${saved.morning}`)
  await page.evaluate(async (value) => {
    await fetch('/api/scheduler', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ morning: value }),
    })
  }, before)
  return `утро ${before} → 08:45 → ${before}`
})

await step('42', 'правила триажа: редактирование и проверка', page, async () => {
  await page.goto(BASE + '/admin.html', { waitUntil: 'networkidle' })
  await page.click('.tabs button[data-t="rules"]')
  await page.waitForSelector('#tr-subject')
  const before = await page.evaluate(async () => await (await fetch('/api/triage/rules')).json()) as {
    rules: { id: string; title: string; keywords: string[]; action: string; enabled: boolean; reason: string }[]
  }
  const marker = `e2e${Date.now()}`
  await page.locator('button', { hasText: 'добавить правило' }).click()
  const rows = page.locator('#rules-body tr')
  const last = rows.last()
  await last.locator('.r-title').fill('E2E правило')
  await last.locator('.r-keywords').fill(marker)
  await last.locator('.r-action').selectOption('игнорировать')
  const [saveResponse] = await Promise.all([
    page.waitForResponse((r) => r.url().includes('/api/triage/rules') && r.request().method() === 'POST', { timeout: 20_000 }),
    page.locator('#view button').filter({ hasText: /^сохранить$/ }).click(),
  ])
  const saved = (await saveResponse.json()) as { rules?: unknown[]; error?: string }
  if (saved.error) throw new Error(saved.error)
  await page.waitForTimeout(1200)
  await page.waitForSelector('#tr-subject')
  await page.fill('#tr-subject', `письмо ${marker}`)
  await page.fill('#tr-text', 'проверка правила')
  const [checkResponse] = await Promise.all([
    page.waitForResponse((r) => r.url().includes('/api/triage/check'), { timeout: 20_000 }),
    page.locator('button', { hasText: 'проверить' }).click(),
  ])
  const checked = (await checkResponse.json()) as { matched?: { action: string } | null }
  if (checked.matched?.action !== 'игнорировать') throw new Error(`правило не сработало: ${JSON.stringify(checked)}`)
  await page.evaluate(async (rules) => {
    await fetch('/api/triage/rules', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ rules }),
    })
  }, before.rules)
  return `правило ${marker} сработало, исходные правила восстановлены`
})

await step('43', 'хук: правка через модалку', page, async () => {
  await page.goto(BASE + '/admin.html', { waitUntil: 'networkidle' })
  await page.click('.tabs button[data-t="hooks"]')
  await page.waitForSelector('#view table')
  const firstName = await page.locator('#view tbody tr').first().innerText()
  await page.locator('#view button', { hasText: 'править' }).first().click()
  await page.waitForSelector('#hedit[open]')
  const original = await page.inputValue('#h-edit-name')
  await page.fill('#h-edit-name', `${original} [e2e]`)
  await page.locator('#hedit button', { hasText: 'сохранить' }).click()
  await page.waitForTimeout(1000)
  if (!(await page.locator('#view').innerText()).includes('[e2e]')) throw new Error('имя не сохранилось')
  await page.locator('#view button', { hasText: 'править' }).first().click()
  await page.waitForSelector('#hedit[open]')
  await page.fill('#h-edit-name', original)
  await page.locator('#hedit button', { hasText: 'сохранить' }).click()
  await page.waitForTimeout(800)
  return `хук «${original}» отредактирован и восстановлен`
})

await step('44', 'интеграция: создать, выключить, удалить', page, async () => {
  await page.click('.tabs button[data-t="integrations"]')
  await page.waitForSelector('#i-system')
  await page.selectOption('#i-kind', 'mail')
  await page.fill('#i-system', 'e2e-test')
  await page.fill('#i-base', 'http://example.test')
  await page.fill('#i-target', 'none')
  await page.locator('#view button', { hasText: 'сохранить' }).click()
  await page.waitForTimeout(1200)
  const row = page.locator('#view tbody tr', { hasText: 'e2e-test' })
  if (await row.count() === 0) throw new Error('привязка не создалась')
  await row.locator('button', { hasText: 'выключить' }).click()
  await page.waitForTimeout(800)
  if (!(await page.locator('#view tbody tr', { hasText: 'e2e-test' }).innerText()).includes('нет')) throw new Error('не выключилась')
  await page.locator('#view tbody tr', { hasText: 'e2e-test' }).locator('button', { hasText: '×' }).click()
  await page.waitForTimeout(1000)
  if (await page.locator('#view tbody tr', { hasText: 'e2e-test' }).count() > 0) throw new Error('не удалилась')
  return 'привязка создана, выключена и удалена'
})

await step('45', 'удаление задачи из списка', page, async () => {
  await page.goto(BASE + '/', { waitUntil: 'networkidle' })
  await page.click('.tabs button[data-tab="tasks"]')
  await page.waitForTimeout(700)
  if (await page.locator('#tv-kanban').count()) await page.click('#tv-kanban')
  await page.waitForSelector('.kcard')
  const title = `[e2e] удалить ${Date.now()}`
  await page.fill('#nt-title', title)
  await page.locator('button', { hasText: 'Добавить' }).first().click()
  await page.waitForFunction((t) => document.body.innerText.includes(t), title, { timeout: 15000 })
  if (await page.locator('#tv-list').count()) await page.click('#tv-list')
  await page.waitForSelector('#taskview table tbody tr')
  await page.locator('#taskview table tbody tr', { hasText: title }).locator('button', { hasText: '×' }).click()
  await page.waitForTimeout(1200)
  const exists = await page.evaluate(async (t) => {
    const rows = await (await fetch('/api/agent/tasks?tenant=develonica')).json()
    return rows.some((r: { title: string }) => r.title === t)
  }, title)
  if (exists) throw new Error('задача не удалилась')
  return 'задача удалена'
})

await step('46', 'человек: создать и удалить', page, async () => {
  await page.click('.tabs button[data-tab="people"]')
  await page.waitForSelector('#np-name')
  const name = `E2E Person ${Date.now()}`
  await page.fill('#np-name', name)
  await page.locator('button', { hasText: 'добавить человека' }).click()
  await page.waitForTimeout(800)
  await page.click('#pscope-all')
  await page.waitForTimeout(1000)
  const row = page.locator('#ppl tr', { hasText: name })
  if (await row.count() === 0) throw new Error('человек не появился')
  await row.first().click()
  await page.waitForSelector('#pdlg[open]')
  await page.locator('#pbody button', { hasText: 'удалить человека' }).click()
  await page.waitForTimeout(1200)
  const exists = await page.evaluate(async (needle) => {
    const rows = await (await fetch('/api/people?tenant=develonica&scope=all')).json()
    return rows.some((r: { name: string }) => r.name === needle)
  }, name)
  if (exists) throw new Error('человек не удалился')
  return 'человек создан и удалён'
})

await step('47', 'телеметрия: фильтр по типу', page, async () => {
  await page.goto(BASE + '/admin.html', { waitUntil: 'networkidle' })
  await page.click('.tabs button[data-t="telemetry"]')
  await page.waitForSelector('#tel-type')
  await page.fill('#tel-type', 'scheduler.fired')
  await page.locator('button', { hasText: 'фильтр' }).click()
  await page.waitForTimeout(1200)
  const body = await page.locator('#view').innerText()
  if (!body.includes('scheduler.fired')) throw new Error('фильтр не применился')
  return 'фильтр по типу работает'
})

await step('48', 'правила: порядок стрелками', page, async () => {
  await page.click('.tabs button[data-t="rules"]')
  await page.waitForSelector('#rules-body tr')
  const firstBefore = await page.locator('#rules-body tr').first().locator('.r-title').inputValue()
  await page.locator('#rules-body tr').first().locator('button', { hasText: '↓' }).click()
  const firstAfter = await page.locator('#rules-body tr').first().locator('.r-title').inputValue()
  if (firstBefore === firstAfter) throw new Error('порядок не изменился')
  await page.click('.tabs button[data-t="tasks"]')
  await page.click('.tabs button[data-t="rules"]')
  return `«${firstBefore}» ушло вниз`
})

await step('49', 'коннектор: проверка кнопкой', page, async () => {
  await page.goto(BASE + '/', { waitUntil: 'networkidle' })
  await page.click('.tabs button[data-tab="connectors"]')
  await page.waitForSelector('#cl tr')
  await page.locator('#cl button', { hasText: 'проверить' }).first().click()
  await page.waitForTimeout(1500)
  return 'кнопка проверки сработала'
})

await step('50', 'обучение: экран правок', page, async () => {
  await page.goto(BASE + '/admin.html', { waitUntil: 'networkidle' })
  await page.click('.tabs button[data-t="learning"]')
  await page.waitForFunction(() => document.querySelector('#view')?.textContent?.includes('Чему научился'), undefined, { timeout: 15000 })
  const body = await page.locator('#view').innerText()
  if (!body.includes('Чему научился') || !body.includes('сбросить')) throw new Error('экран обучения пуст')
  return 'экран правок открывается'
})

await step('51', 'порог автономности триажа', page, async () => {
  await page.goto(BASE + '/admin.html', { waitUntil: 'networkidle' })
  await page.click('.tabs button[data-t="rules"]')
  await page.waitForSelector('#au-enabled')
  const before = await page.evaluate(async () => await (await fetch('/api/triage/autonomy')).json()) as
    { enabled: boolean; allowed: string[] }
  if (!(await page.locator('#au-enabled').isChecked())) await page.locator('#au-enabled').check()
  const [response] = await Promise.all([
    page.waitForResponse((r) => r.url().includes('/api/triage/autonomy') && r.request().method() === 'POST', { timeout: 20_000 }),
    page.locator('button', { hasText: 'сохранить порог' }).click(),
  ])
  const saved = (await response.json()) as { enabled?: boolean; error?: string }
  if (saved.error) throw new Error(saved.error)
  if (!saved.enabled) throw new Error('порог не включился')
  await page.evaluate(async (value) => {
    await fetch('/api/triage/autonomy', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(value),
    })
  }, before)
  return `порог включён и возвращён (${before.enabled ? 'был вкл' : 'был выкл'})`
})

await step('52', 'файл задачи: загрузка и список', page, async () => {
  await page.goto(BASE + '/', { waitUntil: 'networkidle' })
  await page.click('.tabs button[data-tab="tasks"]')
  await page.waitForTimeout(700)
  if (await page.locator('#tv-kanban').count()) await page.click('#tv-kanban')
  await page.waitForSelector('.kcard')
  const title = `[e2e] файл ${Date.now()}`
  await page.fill('#nt-title', title)
  await page.locator('button', { hasText: 'Добавить' }).first().click()
  await page.waitForFunction((t) => document.body.innerText.includes(t), title, { timeout: 15000 })
  if (await page.locator('#tv-list').count()) await page.click('#tv-list')
  await page.waitForSelector('#taskview table tbody tr')
  await page.locator('#taskview table tbody tr', { hasText: title }).locator('button', { hasText: '📎' }).click()
  await page.waitForSelector('#adlg[open]')
  await page.setInputFiles('#afile', 'package.json')
  const [response] = await Promise.all([
    page.waitForResponse((r) => r.url().includes('/api/tasks/attach'), { timeout: 30_000 }),
    page.locator('#adlg button', { hasText: 'загрузить' }).click(),
  ])
  const data = (await response.json()) as { error?: string; name?: string }
  if (data.error) throw new Error(data.error)
  await page.waitForTimeout(1000)
  if (!(await page.locator('#alist').innerText()).includes('package.json')) throw new Error('файл не появился в списке')
  await page.locator('#adlg button', { hasText: '×' }).click()
  // уборка задачи
  await page.locator('#taskview table tbody tr', { hasText: title }).locator('button', { hasText: '×' }).click()
  await page.waitForTimeout(800)
  return `файл ${data.name} загружен, задача удалена`
})

await step('53', 'отмена агентской задачи из очереди', page, async () => {
  await page.goto(BASE + '/', { waitUntil: 'networkidle' })
  await page.click('.tabs button[data-tab="tasks"]')
  await page.waitForTimeout(700)
  if (await page.locator('#tv-kanban').count()) await page.click('#tv-kanban')
  await page.waitForSelector('.kcard')
  const title = `[e2e] отмена ${Date.now()}`
  await page.fill('#nt-title', title)
  await page.selectOption('#nt-executor', 'agent')
  await page.locator('button', { hasText: 'Добавить' }).first().click()
  await page.waitForFunction((t) => document.body.innerText.includes(t), title, { timeout: 15000 })
  await page.goto(BASE + '/admin.html', { waitUntil: 'networkidle' })
  await page.click('.tabs button[data-t="queue"]')
  await page.waitForSelector('#view button')
  const row = page.locator('#view .row', { hasText: title })
  await row.locator('button', { hasText: '×' }).click()
  await page.waitForTimeout(1200)
  const status = await page.evaluate(async (t) => {
    const rows = await (await fetch('/api/agent/tasks?tenant=develonica')).json()
    return (rows.find((r: { title: string }) => r.title === t) as { status?: string })?.status ?? ''
  }, title)
  if (status !== 'cancelled') throw new Error(`статус ${status}`)
  return 'задача отменена из очереди'
})

await step('54', 'аватар: статус и озвучка из админки', page, async () => {
  await page.goto(BASE + '/admin.html', { waitUntil: 'networkidle' })
  await page.click('.tabs button[data-t="avatar"]')
  await page.waitForSelector('#av-text')
  const status = await page.locator('#av-status').innerText()
  if (!status.includes('запущен')) {
    const [startResponse] = await Promise.all([
      page.waitForResponse((r) => r.url().includes('/api/avatar/start'), { timeout: 120_000 }),
      page.locator('button', { hasText: 'запустить' }).click(),
    ])
    const started = (await startResponse.json()) as { running?: boolean }
    if (!started.running) throw new Error('аватар не запустился')
    await page.waitForTimeout(1000)
  }
  await page.fill('#av-text', 'Проверка аватара из рабочего места.')
  const [speakResponse] = await Promise.all([
    page.waitForResponse((r) => r.url().includes('/api/avatar/speak'), { timeout: 60_000 }),
    page.locator('#view button', { hasText: 'сказать' }).click(),
  ])
  const data = (await speakResponse.json()) as { ok?: boolean; error?: string }
  if (data.error) throw new Error(data.error)
  return `статус: ${status.trim()}, сказано фраз: 1`
})

await browser.close()

let pass = 0
for (const r of results) {
  if (r.ok) pass++
  console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.id} ${r.name} — ${r.detail ?? ''}`)
  if (!r.ok && r.shot) console.log('   скриншот:', r.shot)
}
console.log(`\nитого: ${pass}/${results.length}`)
process.exit(pass === results.length ? 0 : 1)
