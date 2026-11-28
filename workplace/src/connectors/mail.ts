// FILE: workplace/src/connectors/mail.ts
// VERSION: 0.1.0
// START_MODULE_CONTRACT
//   PURPOSE: Читает почту из контейнера mail-merge-sync через EWS-скрипт.
//   SCOPE: доставка скрипта в контейнер, вызов docker exec, разбор JSON-строк.
//   DEPENDS: docker CLI, vendor/mail_bridge/fetch_mail.py
//   LINKS: docs/reuse-map.md, docs/implementation-plan.md (M1/M2)
// END_MODULE_CONTRACT

import { execFile } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const SCRIPT = join(here, '..', '..', 'vendor', 'mail_bridge', 'fetch_mail.py')
const TARGET = '/app/mail_bridge/fetch_mail.py'
const SCRIPT_SEND = join(here, '..', '..', 'vendor', 'mail_bridge', 'send_mail.py')
const TARGET_SEND = '/app/mail_bridge/send_mail.py'

export interface MailMessage {
  id: string
  subject: string
  from_name: string
  from_email: string
  to: string[]
  received: string | null
  is_read: boolean
  body: string
  folder: string
}

function run(cmd: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 20 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${cmd} ${args.join(' ')}: ${stderr || err.message}`))
      else resolve(stdout)
    })
  })
}

export class MailClient {
  container: string
  mailbox: string
  private prepared = false

  constructor(opts: { container?: string; mailbox?: string } = {}) {
    this.container = opts.container ?? process.env.MAIL_CONTAINER ?? 'mail-merge-sync-mail-merge-sync-1'
    this.mailbox = opts.mailbox ?? process.env.MAIL_MAILBOX ?? 'mailbox_develonica'
  }

  private async prepare(): Promise<void> {
    if (this.prepared) return
    await run('docker', ['exec', this.container, 'mkdir', '-p', '/app/mail_bridge'], 30_000)
    await run('docker', ['cp', SCRIPT, `${this.container}:${TARGET}`], 30_000)
    this.prepared = true
  }

  async fetchInbox(opts: { limit?: number; folder?: 'inbox' | 'sent' } = {}): Promise<MailMessage[]> {
    await this.prepare()
    const limit = opts.limit ?? 20
    const out = await run(
      'docker',
      ['exec', this.container, 'python', TARGET, '--mailbox', this.mailbox, '--limit', String(limit), '--folder', opts.folder ?? 'inbox'],
      180_000,
    )
    const messages: MailMessage[] = []
    for (const line of out.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed.startsWith('{')) continue
      const parsed = JSON.parse(trimmed) as MailMessage & { error?: string }
      if (parsed.error) throw new Error(`mail: ${parsed.error}`)
      messages.push(parsed)
    }
    return messages
  }

  async health(): Promise<{ ok: boolean; detail: string }> {
    try {
      const messages = await this.fetchInbox({ limit: 1 })
      return { ok: true, detail: `доступно писем: ${messages.length > 0 ? 'да' : 'пусто'}` }
    } catch (e) {
      return { ok: false, detail: e instanceof Error ? e.message : String(e) }
    }
  }

  async sendMail(input: { to: string; subject: string; body: string }): Promise<{ ok: boolean; to: string }> {
    await this.prepare()
    await run('docker', ['cp', SCRIPT_SEND, `${this.container}:${TARGET_SEND}`], 30_000)
    const out = await run(
      'docker',
      ['exec', this.container, 'python', TARGET_SEND, '--mailbox', this.mailbox,
        '--to', input.to, '--subject', input.subject, '--body', input.body],
      120_000,
    )
    return JSON.parse(out.trim().split(/\r?\n/).pop() ?? '{}') as { ok: boolean; to: string }
  }
}
