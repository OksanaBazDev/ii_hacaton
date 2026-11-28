// FILE: workplace/src/agent/run.ts
// VERSION: 0.1.0
// START_MODULE_CONTRACT
//   PURPOSE: Тонкий слой запуска агента: модель из локального LLM-шлюза и один вызов run() с лимитом шагов.
//   SCOPE: createModel, runAgent, DEFAULT_MAX_TURNS; глобальное отключение трассировки при импорте.
//   DEPENDS: @openai/agents, openai, env WORKPLACE_LLM_URL / WORKPLACE_LLM_MODEL
//   LINKS: workplace/src/agent/schemas.ts, workplace/tests/unit/agent-policy.test.ts
// END_MODULE_CONTRACT
//
// Содержимое писем здесь не логируется и не попадает в трассировку:
// трассировка выключена глобально, а собственных логов у модуля нет.

import OpenAI from 'openai'
import {
  Agent,
  OpenAIChatCompletionsModel,
  run,
  setTracingDisabled,
  type AgentInputItem,
  type AgentOutputType,
  type ModelSettingsToolChoice,
  type TextOutput,
  type Tool,
  type Usage,
} from '@openai/agents'

// Один раз на процесс: наружу не уходит ни один спан с текстом письма.
setTracingDisabled(true)

export const DEFAULT_LLM_BASE_URL = 'http://127.0.0.1:3461/v1'
export const DEFAULT_LLM_MODEL = 'k3'
export const DEFAULT_MAX_TURNS = 8
export const DEFAULT_AGENT_NAME = 'workplace-agent'

// Ключ шлюзу не нужен, но OpenAI-клиент требует непустой apiKey.
const LOCAL_API_KEY = 'local'

/** Итоговый тип ответа агента: текст для 'text', распарсенный объект для zod-схемы. */
type ResolvedOutput<T extends AgentOutputType> = T extends TextOutput
  ? string
  : T extends { _output: infer O }
    ? O
    : string

/** Настройки одного запуска агента. */
export interface RunAgentOptions<TOutput extends AgentOutputType = TextOutput> {
  /** Системная инструкция агента. */
  instructions: string
  /** Пользовательский ввод: строка или готовые элементы диалога. */
  input: string | AgentInputItem[]
  /** Инструменты, доступные агенту. */
  tools?: Tool[]
  /** Схема структурированного ответа; по умолчанию текст. */
  outputType?: TOutput
  /** Лимит ходов; по умолчанию DEFAULT_MAX_TURNS. */
  maxTurns?: number
  /** Принудительный выбор инструмента, например 'required'. */
  toolChoice?: ModelSettingsToolChoice
  /** Имя агента для истории и логов SDK; по умолчанию DEFAULT_AGENT_NAME. */
  name?: string
}

/** Результат одного запуска агента. */
export interface RunAgentResult<TOutput extends AgentOutputType = TextOutput> {
  /** finalOutput из RunResult. */
  output: ResolvedOutput<TOutput> | undefined
  /** Токены и число запросов за прогон, если SDK их посчитал. */
  usage: Usage | undefined
  /** Число новых элементов прогона (newItems.length). */
  steps: number
}

/**
 * Создаёт модель поверх OpenAI-совместимого шлюза.
 * base URL и модель берутся из env с дефолтами из ТЗ.
 */
export function createModel(): OpenAIChatCompletionsModel {
  const baseURL = process.env.WORKPLACE_LLM_URL?.trim() || DEFAULT_LLM_BASE_URL
  const model = process.env.WORKPLACE_LLM_MODEL?.trim() || DEFAULT_LLM_MODEL
  const client = new OpenAI({ apiKey: process.env.WORKPLACE_LLM_KEY?.trim() || LOCAL_API_KEY, baseURL })
  return new OpenAIChatCompletionsModel(client, model)
}

/**
 * Запускает агента один раз и возвращает finalOutput, usage и число шагов.
 * Ничего не логирует: ни ввод, ни вывод.
 */
export async function runAgent<TOutput extends AgentOutputType = TextOutput>(
  options: RunAgentOptions<TOutput>,
): Promise<RunAgentResult<TOutput>> {
  const outputType = (options.outputType ?? 'text') as TOutput

  const agent = new Agent({
    name: options.name ?? DEFAULT_AGENT_NAME,
    instructions: options.instructions,
    model: createModel(),
    tools: options.tools ?? [],
    outputType,
    modelSettings: options.toolChoice ? { toolChoice: options.toolChoice } : {},
  })

  const result = await run(agent, options.input, {
    maxTurns: options.maxTurns ?? DEFAULT_MAX_TURNS,
  })

  return {
    output: result.finalOutput as ResolvedOutput<TOutput> | undefined,
    usage: result.state.usage,
    steps: result.newItems.length,
  }
}
