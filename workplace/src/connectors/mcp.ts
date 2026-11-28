// FILE: workplace/src/connectors/mcp.ts
// VERSION: 0.1.0
// START_MODULE_CONTRACT
//   PURPOSE: Минимальный MCP-клиент для stdio-серверов на newline-delimited JSON-RPC 2.0.
//   SCOPE: запуск дочернего процесса, initialize + notifications/initialized, tools/list,
//          tools/call, таймауты запросов, сбор stderr и корректное закрытие.
//   DEPENDS: node:child_process, node:readline
//   LINKS: workplace/tests/fixtures/fake-mcp-server.ts, workplace/tests/contract/mcp.test.ts
// END_MODULE_CONTRACT
//
// START_MODULE_MAP
//   McpClientOptions - опции запуска stdio-сервера (command, args, env, cwd, timeoutMs)
//   ToolInfo - описание инструмента из tools/list (name, description, inputSchema)
//   McpError - ошибка клиента/сервера с JSON-RPC code и хвостом stderr
//   McpClient - клиент: start / listTools / callTool / close
// END_MODULE_MAP
//
// START_CHANGE_SUMMARY
//   LAST_CHANGE: v0.1.0 - первая версия stdio MCP-клиента.
// END_CHANGE_SUMMARY

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createInterface, type Interface } from 'node:readline'

const PROTOCOL_VERSION = '2024-11-05'
const CLIENT_INFO = { name: 'workplace', version: '0.1.0' } as const
const DEFAULT_TIMEOUT_MS = 30_000
const STDERR_TAIL_LINES = 50
const CLOSE_GRACE_MS = 2_000

// START_CONTRACT: McpClientOptions
//   PURPOSE: Описывает, как запустить stdio MCP-сервер.
//   INPUTS: { command: string - исполняемый файл; args?: string[] - аргументы;
//             env?: Record<string,string> - добавки к process.env; cwd?: string - рабочий каталог;
//             timeoutMs?: number - таймаут запроса, по умолчанию 30000 }
//   OUTPUTS: { McpClientOptions - тип опций }
//   SIDE_EFFECTS: нет
//   LINKS: McpClient
// END_CONTRACT: McpClientOptions
export interface McpClientOptions {
  command: string
  args?: string[]
  env?: Record<string, string>
  cwd?: string
  timeoutMs?: number
}

// START_CONTRACT: ToolInfo
//   PURPOSE: Нормализованное описание инструмента MCP-сервера.
//   INPUTS: { name: string; description: string; inputSchema: unknown }
//   OUTPUTS: { ToolInfo - тип элемента tools/list }
//   SIDE_EFFECTS: нет
//   LINKS: McpClient.listTools
// END_CONTRACT: ToolInfo
export interface ToolInfo {
  name: string
  description: string
  inputSchema: unknown
}

// START_CONTRACT: McpError
//   PURPOSE: Единая ошибка клиента: таймаут, падение процесса, ошибка JSON-RPC.
//   INPUTS: { message: string; options?: { code?: number | null; detail?: string | null } }
//   OUTPUTS: { McpError - Error с полями code и detail }
//   SIDE_EFFECTS: нет
//   LINKS: McpClient
// END_CONTRACT: McpError
export class McpError extends Error {
  readonly code: number | null
  readonly detail: string | null

  constructor(message: string, options: { code?: number | null; detail?: string | null } = {}) {
    super(message)
    this.name = 'McpError'
    this.code = options.code ?? null
    this.detail = options.detail ?? null
  }
}

interface PendingRequest {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

interface RpcErrorBody {
  code?: number
  message?: string
  data?: unknown
}

interface RpcMessage {
  jsonrpc?: string
  id?: number | string | null
  method?: string
  result?: unknown
  error?: RpcErrorBody
}

type ClientState = 'idle' | 'running' | 'closed'

// START_CLASS_McpClient
// START_CONTRACT: McpClient
//   PURPOSE: Ведёт MCP-сессию с дочерним процессом поверх stdin/stdout.
//   INPUTS: { options: McpClientOptions - команда запуска и таймаут }
//   OUTPUTS: { McpClient - объект с start/listTools/callTool/close/isRunning }
//   SIDE_EFFECTS: запускает и завершает дочерний процесс, пишет JSON-RPC в его stdin,
//                 читает stdout и stderr.
//   LINKS: fake-mcp-server.ts, tests/contract/mcp.test.ts
// END_CONTRACT: McpClient
export class McpClient {
  private readonly command: string
  private readonly args: string[]
  private readonly env: Record<string, string>
  private readonly cwd: string | undefined
  private readonly timeoutMs: number

  private child: ChildProcessWithoutNullStreams | null = null
  private stdoutReader: Interface | null = null
  private stderrReader: Interface | null = null
  private readonly pending = new Map<number, PendingRequest>()
  private readonly stderrTail: string[] = []
  private nextId = 0
  private state: ClientState = 'idle'
  private startPromise: Promise<void> | null = null
  private closePromise: Promise<void> | null = null

  constructor(options: McpClientOptions) {
    if (typeof options?.command !== 'string' || !options.command.trim()) {
      throw new McpError('MCP: command обязателен и не может быть пустым')
    }
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new McpError(`MCP: timeoutMs должен быть положительным числом, получено ${String(options.timeoutMs)}`)
    }
    this.command = options.command
    this.args = options.args ? [...options.args] : []
    this.env = options.env ? { ...options.env } : {}
    this.cwd = options.cwd
    this.timeoutMs = timeoutMs
  }

  get isRunning(): boolean {
    return this.state === 'running' && this.child !== null && this.child.exitCode === null
  }

  // START_METHOD_start
  // START_CONTRACT: start
  //   PURPOSE: Запускает процесс, выполняет initialize и отправляет notifications/initialized.
  //   INPUTS: нет
  //   OUTPUTS: { Promise<void> - сессия готова к tools/list и tools/call }
  //   SIDE_EFFECTS: spawn дочернего процесса, обмен JSON-RPC
  //   LINKS: close, request, notify
  // END_CONTRACT: start
  async start(): Promise<void> {
    if (this.state === 'closed') {
      throw new McpError('MCP: клиент уже закрыт, создайте новый McpClient')
    }
    if (this.startPromise) {
      if (this.isRunning) return this.startPromise
      throw this.notRunningError()
    }

    this.startPromise = this.handshake()
    try {
      await this.startPromise
    } catch (err) {
      this.startPromise = null
      throw err
    }
  }
  // END_METHOD_start

  // START_METHOD_handshake
  // START_CONTRACT: handshake
  //   PURPOSE: Поднимает процесс и проводит initialize-рукопожатие.
  //   INPUTS: нет
  //   OUTPUTS: { Promise<void> - сессия готова }
  //   SIDE_EFFECTS: spawn, запись JSON-RPC, чтение потоков
  //   LINKS: start, request, notify
  // END_CONTRACT: handshake
  private async handshake(): Promise<void> {
    // START_BLOCK_SPAWN
    const child = spawn(this.command, this.args, {
      cwd: this.cwd,
      env: { ...process.env, ...this.env },
      windowsHide: true,
    })
    this.child = child
    this.state = 'running'

    this.stderrReader = createInterface({ input: child.stderr })
    this.stderrReader.on('line', (line) => this.pushStderr(line))
    this.stderrReader.on('error', () => {
      /* поток stderr не должен ронять клиент */
    })

    this.stdoutReader = createInterface({ input: child.stdout })
    this.stdoutReader.on('line', (line) => this.handleLine(line))
    this.stdoutReader.on('error', () => {
      /* ошибку транспорта обработает событие exit/error процесса */
    })

    child.stdin.on('error', () => {
      /* EPIPE после падения процесса; pending отклонит обработчик exit/error */
    })
    child.on('error', (err) => {
      this.failPending(
        new McpError(`MCP: не удалось запустить процесс ${this.command}: ${err.message}`, {
          detail: this.stderrText() || null,
        }),
      )
    })
    child.on('exit', (code, signal) => {
      const tail = this.stderrText()
      this.failPending(
        new McpError(
          `MCP-сервер ${this.command} завершился (код ${code ?? '—'}, сигнал ${signal ?? '—'})` +
            (tail ? `\nstderr:\n${tail}` : ''),
          { detail: tail || null },
        ),
      )
    })
    // END_BLOCK_SPAWN

    // START_BLOCK_HANDSHAKE
    try {
      await this.request('initialize', {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: CLIENT_INFO,
      })
    } catch (err) {
      await this.close().catch(() => undefined)
      throw err
    }
    this.notify('notifications/initialized', {})
    // END_BLOCK_HANDSHAKE
  }
  // END_METHOD_handshake

  // START_METHOD_listTools
  // START_CONTRACT: listTools
  //   PURPOSE: Запрашивает tools/list и нормализует ответ.
  //   INPUTS: нет
  //   OUTPUTS: { Promise<ToolInfo[]> - инструменты сервера }
  //   SIDE_EFFECTS: JSON-RPC запрос в дочерний процесс
  //   LINKS: request
  // END_CONTRACT: listTools
  async listTools(): Promise<ToolInfo[]> {
    const result = await this.request<{ tools?: unknown }>('tools/list', {})
    const rawTools = Array.isArray(result?.tools) ? result.tools : []
    return rawTools.map((raw) => {
      const tool = (raw ?? {}) as { name?: unknown; description?: unknown; inputSchema?: unknown }
      if (typeof tool.name !== 'string' || !tool.name) {
        throw new McpError('MCP: tools/list вернул инструмент без имени')
      }
      return {
        name: tool.name,
        description: typeof tool.description === 'string' ? tool.description : '',
        inputSchema: tool.inputSchema ?? { type: 'object' },
      }
    })
  }
  // END_METHOD_listTools

  // START_METHOD_callTool
  // START_CONTRACT: callTool
  //   PURPOSE: Вызывает tools/call и возвращает серверный result.
  //   INPUTS: { name: string - имя инструмента; args: unknown - аргументы (arguments) }
  //   OUTPUTS: { Promise<unknown> - поле result ответа JSON-RPC }
  //   SIDE_EFFECTS: JSON-RPC запрос в дочерний процесс
  //   LINKS: request
  // END_CONTRACT: callTool
  async callTool(name: string, args: unknown): Promise<unknown> {
    if (typeof name !== 'string' || !name.trim()) {
      throw new McpError('MCP: имя инструмента обязательно')
    }
    return this.request('tools/call', { name, arguments: args ?? {} })
  }
  // END_METHOD_callTool

  // START_METHOD_close
  // START_CONTRACT: close
  //   PURPOSE: Завершает сессию: отклоняет pending, закрывает потоки и убивает процесс.
  //   INPUTS: нет
  //   OUTPUTS: { Promise<void> - процесс завершён или принудительно убит }
  //   SIDE_EFFECTS: kill дочернего процесса
  //   LINKS: failPending
  // END_CONTRACT: close
  async close(): Promise<void> {
    if (this.closePromise) return this.closePromise

    this.state = 'closed'
    this.failPending(new McpError('MCP: клиент закрыт, запрос отменён'))
    const child = this.child
    this.child = null
    this.stdoutReader?.close()
    this.stderrReader?.close()
    this.stdoutReader = null
    this.stderrReader = null

    if (!child) {
      this.closePromise = Promise.resolve()
      return this.closePromise
    }

    this.closePromise = new Promise<void>((resolve) => {
      let settled = false
      let forceTimer: NodeJS.Timeout | null = null
      const finish = (): void => {
        if (settled) return
        settled = true
        if (forceTimer) clearTimeout(forceTimer)
        resolve()
      }

      forceTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          /* процесс уже завершён */
        }
        finish()
      }, CLOSE_GRACE_MS)

      child.once('close', finish)
      try {
        child.stdin.end()
      } catch {
        /* поток уже закрыт */
      }
      try {
        child.kill()
      } catch {
        /* процесс уже завершён */
      }
      if (child.exitCode !== null || child.signalCode !== null) finish()
    })

    await this.closePromise
  }
  // END_METHOD_close

  // START_METHOD_request
  // START_CONTRACT: request
  //   PURPOSE: Отправляет JSON-RPC запрос и ждёт ответ с таймаутом.
  //   INPUTS: { method: string; params: unknown; T - тип result }
  //   OUTPUTS: { Promise<T> - result ответа }
  //   SIDE_EFFECTS: запись в stdin, таймер
  //   LINKS: handleLine, failPending
  // END_CONTRACT: request
  private request<T = unknown>(method: string, params: unknown): Promise<T> {
    const child = this.child
    if (this.state !== 'running' || !child || child.exitCode !== null) {
      return Promise.reject(this.notRunningError())
    }

    const id = ++this.nextId
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        const tail = this.stderrText()
        reject(
          new McpError(
            `MCP: таймаут ${this.timeoutMs} мс при вызове ${method}` + (tail ? `\nstderr:\n${tail}` : ''),
            { detail: tail || null },
          ),
        )
      }, this.timeoutMs)

      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      })

      const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params })
      child.stdin.write(`${payload}\n`, 'utf8', (err) => {
        if (!err) return
        const pending = this.pending.get(id)
        if (!pending) return
        clearTimeout(pending.timer)
        this.pending.delete(id)
        reject(
          new McpError(`MCP: не удалось отправить ${method}: ${err.message}`, {
            detail: this.stderrText() || null,
          }),
        )
      })
    })
  }
  // END_METHOD_request

  // START_METHOD_notify
  // START_CONTRACT: notify
  //   PURPOSE: Отправляет JSON-RPC нотификацию без id, не ожидая ответа.
  //   INPUTS: { method: string; params: unknown }
  //   OUTPUTS: { void }
  //   SIDE_EFFECTS: запись в stdin
  //   LINKS: start
  // END_CONTRACT: notify
  private notify(method: string, params: unknown): void {
    const child = this.child
    if (!child || child.stdin.destroyed) return
    const payload = JSON.stringify({ jsonrpc: '2.0', method, params })
    child.stdin.write(`${payload}\n`, 'utf8', () => {
      /* нотификации не требуют ответа; ошибки транспорта обработает exit/error */
    })
  }
  // END_METHOD_notify

  // START_METHOD_handleLine
  // START_CONTRACT: handleLine
  //   PURPOSE: Разбирает одну строку stdout как JSON-RPC сообщение и будит pending.
  //   INPUTS: { line: string }
  //   OUTPUTS: { void }
  //   SIDE_EFFECTS: resolve/reject соответствующего pending, удаление таймера
  //   LINKS: request
  // END_CONTRACT: handleLine
  private handleLine(line: string): void {
    const text = line.trim()
    if (!text) return

    let message: RpcMessage
    try {
      message = JSON.parse(text) as RpcMessage
    } catch {
      // stdout сервера обязан быть JSON-RPC; посторонние строки не ломают сессию
      return
    }
    if (message.id === undefined || message.id === null) return

    const id = typeof message.id === 'number' ? message.id : Number(message.id)
    if (!Number.isInteger(id)) return
    const pending = this.pending.get(id)
    if (!pending) return

    clearTimeout(pending.timer)
    this.pending.delete(id)

    if (message.error) {
      const code = typeof message.error.code === 'number' ? message.error.code : null
      const serverText = message.error.message ?? 'сервер не передал error.message'
      pending.reject(new McpError(`MCP: ошибка ${code ?? '?'}: ${serverText}`, { code }))
      return
    }
    pending.resolve(message.result)
  }
  // END_METHOD_handleLine

  private pushStderr(line: string): void {
    this.stderrTail.push(line)
    if (this.stderrTail.length > STDERR_TAIL_LINES) this.stderrTail.shift()
  }

  private stderrText(): string {
    return this.stderrTail.join('\n')
  }

  private failPending(error: Error): void {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer)
      this.pending.delete(id)
      pending.reject(error)
    }
  }

  private notRunningError(): McpError {
    if (this.state === 'closed') {
      return new McpError('MCP: клиент закрыт (close() уже вызван)')
    }
    if (this.state === 'idle') {
      return new McpError('MCP: клиент не запущен, вызовите start()')
    }
    const code = this.child?.exitCode ?? null
    const signal = this.child?.signalCode ?? null
    const tail = this.stderrText()
    return new McpError(
      `MCP-сервер ${this.command} завершился (код ${code ?? '—'}, сигнал ${signal ?? '—'})` +
        (tail ? `\nstderr:\n${tail}` : ''),
      { detail: tail || null },
    )
  }
}
// END_CLASS_McpClient
