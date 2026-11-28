// FILE: workplace/src/agent/tasks/digest-state.ts
// VERSION: 0.1.0
// START_MODULE_CONTRACT
//   PURPOSE: Чистое состояние утреннего дайджеста: разбор сохранённых state/choices и рендер текста с клавиатурой.
//   SCOPE: DigestState, parseDigestState, parseDigestChoices, renderDigestState (approve/reject/change/approveall).
//   DEPENDS: нет: чистые функции без БД, сети и Telegram.
//   LINKS: workplace/src/api/telegram.ts (sendDigest, handleUpdate), tests/unit/digest-state.test.ts
//   ROLE: RUNTIME
//   MAP_MODE: EXPORTS
// END_MODULE_CONTRACT
//
// START_MODULE_MAP
//   DigestItem - одно решение в сохранённом дайджесте
//   DigestState - состояние сообщения: tenantId, chatId, baseText, items
//   DigestKeyboardRow - одна inline-кнопка
//   parseDigestState - JSON → DigestState | null, битый JSON не бросает
//   parseDigestChoices - JSON → Record<id, boolean>, мусор → {}
//   renderDigestState - текст с ✅/❌ и клавиатура: пары approve/reject, «↩️ Изменить N», «✅ Утвердить всё»
// END_MODULE_MAP

export interface DigestItem {
  id: string
  subject: string
  action: string
}

export interface DigestState {
  tenantId: string
  chatId: string
  baseText: string
  items: DigestItem[]
}

export interface DigestKeyboardRow {
  text: string
  callback_data: string
}

export interface DigestRender {
  text: string
  keyboard: DigestKeyboardRow[][]
}

const ALL_DONE_NOTE = '\n\nВсе решения приняты. Если ошиблись — нажмите «Изменить».'
/** Уже проставленная галочка/крестик перед телом решения, чтобы повторный рендер не дублировал знак. */
const DECISION_MARK = /^(?:✅|❌)\s*/

// START_METHOD_parseDigestState
// START_CONTRACT: parseDigestState
//   PURPOSE: Разбирает сохранённый JSON состояния дайджеста, не падая на битых данных.
//   INPUTS: { raw: string | null | undefined - значение app_setting digest:state:<id> }
//   OUTPUTS: { DigestState | null - null, если JSON битый или нет массива items }
//   SIDE_EFFECTS: нет
//   LINKS: workplace/src/api/telegram.ts (loadDigestState)
// END_CONTRACT: parseDigestState
export function parseDigestState(raw: string | null | undefined): DigestState | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as Partial<DigestState>
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.items)) return null
    return {
      tenantId: String(parsed.tenantId ?? ''),
      chatId: String(parsed.chatId ?? ''),
      baseText: String(parsed.baseText ?? ''),
      items: parsed.items.filter(
        (item): item is DigestItem => typeof item?.id === 'string' && item.id.trim().length > 0,
      ),
    }
  } catch {
    return null
  }
}
// END_METHOD_parseDigestState

// START_METHOD_parseDigestChoices
// START_CONTRACT: parseDigestChoices
//   PURPOSE: Разбирает сохранённые ответы по решениям, отбрасывая мусор.
//   INPUTS: { raw: string | null | undefined - значение app_setting digest:choices:<id> }
//   OUTPUTS: { Record<id, boolean> - только boolean-значения; {} на битый JSON }
//   SIDE_EFFECTS: нет
//   LINKS: workplace/src/api/telegram.ts (loadDigestChoices)
// END_CONTRACT: parseDigestChoices
export function parseDigestChoices(raw: string | null | undefined): Record<string, boolean> {
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    const choices: Record<string, boolean> = {}
    if (parsed && typeof parsed === 'object') {
      for (const [id, value] of Object.entries(parsed)) {
        if (typeof value === 'boolean') choices[id] = value
      }
    }
    return choices
  } catch {
    return {}
  }
}
// END_METHOD_parseDigestChoices

// START_METHOD_renderDigestState
// START_CONTRACT: renderDigestState
//   PURPOSE: Рисует текст и клавиатуру дайджеста по сохранённому состоянию и ответам.
//   INPUTS: { state, choices, messageId? - нужен для кнопки approveall:<messageId> }
//   OUTPUTS: { {text, keyboard} - ✅/❌ в строках решений; пары approve/reject, «↩️ Изменить N»,
//              «✅ Утвердить всё» пока есть необработанные; финальная строка когда обработаны все }
//   SIDE_EFFECTS: нет
//   LINKS: workplace/src/api/telegram.ts (handleUpdate), tests/unit/digest-state.test.ts
// END_CONTRACT: renderDigestState
export function renderDigestState(
  state: DigestState,
  choices: Record<string, boolean>,
  messageId?: number,
): DigestRender {
  const items = state.items ?? []
  const lines = String(state.baseText ?? '').split('\n').map((line) => {
    for (let index = 0; index < items.length; index++) {
      const item = items[index]
      const prefix = `${index + 1}) `
      if (!line.startsWith(prefix)) continue
      const value = choices[item.id]
      const body = line.slice(prefix.length).replace(DECISION_MARK, '')
      if (typeof value === 'boolean') return `${prefix}${value ? '✅' : '❌'} ${body}`
      return `${prefix}${body}`
    }
    return line
  })

  let text = lines.join('\n')
  const chosen = items.filter((item) => typeof choices[item.id] === 'boolean')
  if (items.length > 0 && chosen.length === items.length) text += ALL_DONE_NOTE

  const keyboard: DigestKeyboardRow[][] = items.map((item, index) => {
    if (typeof choices[item.id] === 'boolean') {
      return [{ text: `↩️ Изменить ${index + 1}`, callback_data: `change:${item.id}` }]
    }
    return [
      { text: `✅ ${index + 1}`, callback_data: `approve:${item.id}` },
      { text: `❌ ${index + 1}`, callback_data: `reject:${item.id}` },
    ]
  })
  // Пока есть необработанные решения — оставляем кнопку «Утвердить всё».
  if (typeof messageId === 'number' && chosen.length < items.length) {
    keyboard.push([{ text: '✅ Утвердить всё', callback_data: `approveall:${messageId}` }])
  }
  return { text, keyboard }
}
// END_METHOD_renderDigestState
