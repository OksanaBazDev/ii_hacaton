// FILE: workplace/src/core/profile.ts
// VERSION: 0.1.0
// START_MODULE_CONTRACT
//   PURPOSE: Профиль руководителя как YAML-конфиг: разбор без внешних зависимостей, zod-валидация с путём поля и текст для системного промпта.
//   SCOPE: LeaderProfileSchema, LeaderProfile, ProfileConfigError, loadProfileFromYaml, loadProfileFile, profileToPrompt. Сеть и БД не используются.
//   DEPENDS: zod
//   LINKS: workplace/tests/unit/profile.test.ts, workplace/tests/fixtures/leader-profile.yaml
// END_MODULE_CONTRACT
//
// START_MODULE_MAP
//   ChannelSchema - допустимые каналы: telegram, email, cli
//   LeaderProfileSchema - zod-схема профиля; timezone по умолчанию Europe/Moscow
//   LeaderProfile - тип профиля после валидации
//   ProfileConfigError - ошибка разбора YAML или валидации; сообщение содержит путь поля
//   loadProfileFromYaml - разбирает YAML-текст и возвращает валидный профиль
//   loadProfileFile - читает YAML-файл и возвращает валидный профиль
//   profileToPrompt - собирает блок профиля для системного промпта
// END_MODULE_MAP

import { readFileSync } from 'node:fs'
import { z } from 'zod'

/** Канал доставки подтверждений и отчётов. */
export const ChannelSchema = z.enum(['telegram', 'email', 'cli'])

/** Схема профиля руководителя. Если timezone не указан, подставляется Europe/Moscow. */
export const LeaderProfileSchema = z.object({
  name: z.string().trim().min(1, 'имя не может быть пустым'),
  role: z.string().trim().min(1, 'роль не может быть пустой').optional(),
  goals: z
    .array(z.string().trim().min(1, 'цель не может быть пустой'))
    .min(1, 'нужна хотя бы одна цель'),
  neverWithoutApproval: z.array(z.string().trim().min(1, 'правило не может быть пустым')),
  autoAllowed: z.array(z.string().trim().min(1, 'правило не может быть пустым')),
  channels: z.object({
    approvals: ChannelSchema,
    reports: ChannelSchema,
  }),
  style: z.string().trim().min(1, 'стиль не может быть пустым').optional(),
  timezone: z.string().trim().min(1, 'часовой пояс не может быть пустым').default('Europe/Moscow'),
})

export type Channel = z.infer<typeof ChannelSchema>
export type LeaderProfile = z.infer<typeof LeaderProfileSchema>

/** Ошибка конфигурации профиля: и синтаксис YAML, и несоответствие схеме. */
export class ProfileConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ProfileConfigError'
  }
}

// START_BLOCK_YAML_TYPES
/** Узел простого YAML: скаляр-строка, список скаляров или вложенный объект. */
type YamlValue = string | YamlValue[] | { [key: string]: YamlValue }

/** Значимая строка YAML: содержимое без отступа, отступ и номер строки для ошибок. */
interface YamlLine {
  readonly content: string
  readonly indent: number
  readonly lineNumber: number
}

interface ParsedYamlBlock {
  readonly value: YamlValue
  readonly next: number
}
// END_BLOCK_YAML_TYPES

// START_BLOCK_YAML_LINES
/**
 * Отрезает комментарий от строки, не трогая `#` внутри кавычек.
 * Комментарием считается `#` в начале строки или после пробела.
 */
function stripYamlComment(raw: string): string {
  let quote: '"' | "'" | null = null
  for (let index = 0; index < raw.length; index += 1) {
    const char = raw[index]
    if (quote !== null) {
      if (char === quote) quote = null
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    const previous = raw[index - 1]
    if (char === '#' && (index === 0 || previous === ' ' || previous === '\t')) {
      return raw.slice(0, index)
    }
  }
  return raw
}

/**
 * Режет текст на значимые строки: пустые строки и комментарии пропускаются,
 * отступ обязан быть кратен 2, табуляция запрещена.
 */
function splitYamlLines(text: string): YamlLine[] {
  const lines: YamlLine[] = []
  const rawLines = text.replace(/^\uFEFF/, '').split(/\r?\n/)

  for (let index = 0; index < rawLines.length; index += 1) {
    const raw = rawLines[index] ?? ''
    const lineNumber = index + 1
    if (raw.includes('\t')) {
      throw new ProfileConfigError(
        `строка ${lineNumber}: табуляция не поддерживается, отступ — только пробелами`,
      )
    }
    const content = stripYamlComment(raw).trimEnd()
    if (content.trim() === '') continue

    const indent = content.length - content.trimStart().length
    if (indent % 2 !== 0) {
      throw new ProfileConfigError(
        `строка ${lineNumber}: отступ ${indent} не кратен 2 (вложенность — по 2 пробела)`,
      )
    }
    lines.push({ content: content.trimStart(), indent, lineNumber })
  }
  return lines
}
// END_BLOCK_YAML_LINES

// START_BLOCK_YAML_SCALARS
/** Убирает парные одинарные или двойные кавычки; кавычки не обязательны. */
function unquoteYamlScalar(value: string): string {
  if (value.length < 2) return value
  const first = value[0]
  const last = value[value.length - 1]
  if ((first === '"' || first === "'") && first === last) {
    return value.slice(1, -1)
  }
  return value
}

/** Скаляр профиля — всегда строка; `[]` и `{}` дают пустые коллекции. */
function parseYamlScalar(raw: string): YamlValue {
  const value = raw.trim()
  if (value === '[]') return []
  if (value === '{}') return {}
  return unquoteYamlScalar(value)
}

function isYamlMapping(value: YamlValue): value is { [key: string]: YamlValue } {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Делит строку сопоставления на ключ и остаток значения по первому двоеточию. */
function splitYamlKey(line: YamlLine): { key: string; rest: string } {
  const colonIndex = line.content.indexOf(':')
  if (colonIndex <= 0) {
    throw new ProfileConfigError(
      `строка ${line.lineNumber}: ожидалось «ключ: значение», получено «${line.content}»`,
    )
  }
  const key = unquoteYamlScalar(line.content.slice(0, colonIndex).trim())
  if (key === '') {
    throw new ProfileConfigError(`строка ${line.lineNumber}: пустой ключ`)
  }
  return { key, rest: line.content.slice(colonIndex + 1).trim() }
}
// END_BLOCK_YAML_SCALARS

// START_BLOCK_YAML_BLOCKS
function isYamlListLine(line: YamlLine): boolean {
  return line.content === '-' || line.content.startsWith('- ')
}

function parseYamlBlock(lines: YamlLine[], start: number): ParsedYamlBlock {
  const first = lines[start]
  if (first === undefined) {
    throw new ProfileConfigError('внутренняя ошибка парсера: пустой блок')
  }
  return isYamlListLine(first) ? parseYamlList(lines, start) : parseYamlMapping(lines, start)
}

/** Разбирает набор «ключ: значение» на одном уровне отступа. */
function parseYamlMapping(lines: YamlLine[], start: number): ParsedYamlBlock {
  const indent = lines[start]?.indent ?? 0
  const result: { [key: string]: YamlValue } = {}
  let index = start

  while (index < lines.length) {
    const line = lines[index]
    if (line === undefined) break
    if (line.indent < indent) break
    if (line.indent > indent) {
      throw new ProfileConfigError(
        `строка ${line.lineNumber}: неожиданный отступ ${line.indent} (ожидался ${indent})`,
      )
    }
    if (isYamlListLine(line)) {
      throw new ProfileConfigError(`строка ${line.lineNumber}: элемент списка вне списка`)
    }

    const { key, rest } = splitYamlKey(line)
    if (Object.hasOwn(result, key)) {
      throw new ProfileConfigError(`строка ${line.lineNumber}: ключ «${key}» повторяется`)
    }
    index += 1

    if (rest !== '') {
      result[key] = parseYamlScalar(rest)
      continue
    }

    const child = lines[index]
    if (child !== undefined && child.indent > indent) {
      const parsedChild = parseYamlBlock(lines, index)
      result[key] = parsedChild.value
      index = parsedChild.next
      continue
    }
    result[key] = ''
  }

  return { value: result, next: index }
}

/** Разбирает список «- значение»; вложенные объекты и списки внутри списка не поддерживаются. */
function parseYamlList(lines: YamlLine[], start: number): ParsedYamlBlock {
  const indent = lines[start]?.indent ?? 0
  const result: YamlValue[] = []
  let index = start

  while (index < lines.length) {
    const line = lines[index]
    if (line === undefined || line.indent < indent) break
    if (line.indent > indent) {
      throw new ProfileConfigError(
        `строка ${line.lineNumber}: неожиданный отступ ${line.indent} (ожидался ${indent})`,
      )
    }
    if (!isYamlListLine(line)) {
      throw new ProfileConfigError(
        `строка ${line.lineNumber}: в списке ожидался элемент «- значение»`,
      )
    }

    const item = line.content.slice(1).trim()
    if (item === '') {
      throw new ProfileConfigError(
        `строка ${line.lineNumber}: пустой элемент списка не поддерживается`,
      )
    }
    result.push(parseYamlScalar(item))
    index += 1

    const nextLine = lines[index]
    if (nextLine !== undefined && nextLine.indent > indent) {
      throw new ProfileConfigError(
        `строка ${nextLine.lineNumber}: вложенные структуры внутри списка не поддерживаются`,
      )
    }
  }

  return { value: result, next: index }
}

/** Разбирает документ целиком; корень обязан быть набором ключей верхнего уровня. */
function parseYamlDocument(text: string): { [key: string]: YamlValue } {
  const lines = splitYamlLines(text)
  if (lines.length === 0) return {}

  const first = lines[0]
  if (first === undefined) return {}
  if (first.indent !== 0) {
    throw new ProfileConfigError(
      `строка ${first.lineNumber}: корневые ключи должны быть без отступа`,
    )
  }

  const parsed = parseYamlBlock(lines, 0)
  if (parsed.next !== lines.length) {
    const line = lines[parsed.next]
    throw new ProfileConfigError(
      `строка ${line?.lineNumber ?? parsed.next + 1}: не удалось разобрать строку «${line?.content ?? ''}»`,
    )
  }
  if (!isYamlMapping(parsed.value)) {
    throw new ProfileConfigError('корень профиля должен быть набором ключей «ключ: значение»')
  }
  return parsed.value
}
// END_BLOCK_YAML_BLOCKS

// START_BLOCK_VALIDATION
function formatIssuePath(path: readonly PropertyKey[]): string {
  if (path.length === 0) return '(корень)'
  return path.map((segment) => String(segment)).join('.')
}

function formatValidationIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => `  - ${formatIssuePath(issue.path)}: ${issue.message}`)
    .join('\n')
}
// END_BLOCK_VALIDATION

// START_METHOD_loadProfileFromYaml
// START_CONTRACT: loadProfileFromYaml
//   PURPOSE: Разобрать YAML-текст профиля и провалидировать его схемой.
//   INPUTS: { text: string - YAML-текст профиля }
//   OUTPUTS: { LeaderProfile - валидированный профиль }
//   SIDE_EFFECTS: нет
//   LINKS: LeaderProfileSchema, parseYamlDocument, formatValidationIssues
// END_CONTRACT: loadProfileFromYaml
export function loadProfileFromYaml(text: string): LeaderProfile {
  // START_BLOCK_PARSE_YAML
  const document = parseYamlDocument(text)
  // END_BLOCK_PARSE_YAML

  // START_BLOCK_VALIDATE_PROFILE
  const parsed = LeaderProfileSchema.safeParse(document)
  if (!parsed.success) {
    throw new ProfileConfigError(
      `Некорректный профиль руководителя:\n${formatValidationIssues(parsed.error)}`,
    )
  }
  // END_BLOCK_VALIDATE_PROFILE

  return parsed.data
}
// END_METHOD_loadProfileFromYaml

// START_METHOD_loadProfileFile
// START_CONTRACT: loadProfileFile
//   PURPOSE: Прочитать YAML-файл профиля и вернуть валидированный профиль.
//   INPUTS: { path: string - путь к YAML-файлу }
//   OUTPUTS: { LeaderProfile - валидированный профиль }
//   SIDE_EFFECTS: читает файл с диска
//   LINKS: loadProfileFromYaml, readFileSync
// END_CONTRACT: loadProfileFile
export function loadProfileFile(path: string): LeaderProfile {
  // START_BLOCK_READ_FILE
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause)
    throw new ProfileConfigError(`Не удалось прочитать файл профиля «${path}»: ${reason}`)
  }
  // END_BLOCK_READ_FILE

  // START_BLOCK_VALIDATE_FILE
  try {
    return loadProfileFromYaml(text)
  } catch (cause) {
    if (cause instanceof ProfileConfigError) {
      throw new ProfileConfigError(`Файл профиля «${path}»: ${cause.message}`)
    }
    throw cause
  }
  // END_BLOCK_VALIDATE_FILE
}
// END_METHOD_loadProfileFile

/** Дописывает список правил; пустой список проговаривается явно. */
function appendProfileList(lines: string[], items: readonly string[]): void {
  if (items.length === 0) {
    lines.push('- нет')
    return
  }
  for (const item of items) {
    lines.push(`- ${item}`)
  }
}

// START_METHOD_profileToPrompt
// START_CONTRACT: profileToPrompt
//   PURPOSE: Собрать текст профиля для системного промпта: цели, запреты без подтверждения, автономные действия, стиль.
//   INPUTS: { profile: LeaderProfile - валидированный профиль }
//   OUTPUTS: { string - многострочный блок для системного промпта }
//   SIDE_EFFECTS: нет
//   LINKS: LeaderProfile
// END_CONTRACT: profileToPrompt
export function profileToPrompt(profile: LeaderProfile): string {
  // START_BLOCK_HEADER
  const lines: string[] = ['Профиль руководителя.', '', `Имя: ${profile.name}`]
  if (profile.role !== undefined) {
    lines.push(`Роль: ${profile.role}`)
  }
  lines.push(`Часовой пояс: ${profile.timezone}`)
  // END_BLOCK_HEADER

  // START_BLOCK_GOALS
  lines.push('', 'Цели:')
  profile.goals.forEach((goal, index) => {
    lines.push(`${index + 1}. ${goal}`)
  })
  // END_BLOCK_GOALS

  // START_BLOCK_RULES
  lines.push('', 'Чего нельзя без подтверждения:')
  appendProfileList(lines, profile.neverWithoutApproval)
  lines.push('', 'Что можно делать автономно:')
  appendProfileList(lines, profile.autoAllowed)
  // END_BLOCK_RULES

  // START_BLOCK_STYLE_AND_CHANNELS
  if (profile.style !== undefined) {
    lines.push('', `Стиль: ${profile.style}`)
  }
  lines.push(
    '',
    `Каналы: подтверждения — ${profile.channels.approvals}, отчёты — ${profile.channels.reports}.`,
  )
  // END_BLOCK_STYLE_AND_CHANNELS

  return lines.join('\n')
}
// END_METHOD_profileToPrompt
