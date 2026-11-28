// FILE: workplace/src/connectors/develonica-rest.ts
// VERSION: 0.1.0
// START_MODULE_CONTRACT
//   PURPOSE: REST-доступ к Jira/Confluence Девелоники через PowerShell (Schannel проходит WAF).
//   SCOPE: GET/POST/DELETE, разбор JSON, понятные ошибки.
//   DEPENDS: pwsh, vendor/develonica_bridge/request.ps1, naimix-конфиг с кредами
//   LINKS: docs/atlassian-access.md
// END_MODULE_CONTRACT

import { execFile } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { develonicaCreds } from './develonica.ts'

const here = dirname(fileURLToPath(import.meta.url))
const SCRIPT = join(here, '..', '..', 'vendor', 'develonica_bridge', 'request.ps1')
const POWERSHELL = process.env.POWERSHELL ?? 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'

export interface RestRequest {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE'
  body?: unknown
}

export class DevelonicaRest {
  base: string
  user: string
  password: string

  constructor(opts: { host?: 'jira' | 'conf'; credsPath?: string } = {}) {
    const creds = develonicaCreds(opts.credsPath)
    this.user = creds.user
    this.password = creds.password
    this.base = opts.host === 'conf' ? 'https://conf.develonica.group' : 'https://jira.develonica.group'
  }

  request(path: string, opts: RestRequest = {}): Promise<unknown> {
    const args = [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT,
      '-Base', this.base, '-Path', path,
      '-Method', opts.method ?? 'GET',
    ]
    if (opts.body !== undefined) args.push('-BodyJson', JSON.stringify(opts.body))

    return new Promise((resolve, reject) => {
      execFile(POWERSHELL, args, {
        timeout: 90_000,
        maxBuffer: 20 * 1024 * 1024,
        env: { ...process.env, DEV_USER: this.user, DEV_PASS: this.password },
      }, (err, stdout, stderr) => {
        const text = stdout.trim().split(/\r?\n/).pop() ?? ''
        if (!text) return reject(new Error(stderr || err?.message || 'пустой ответ'))
        try {
          const parsed = JSON.parse(text) as { error?: string; message?: string }
          if (parsed.error) return reject(new Error(`${parsed.error} ${parsed.message ?? ''}`.trim()))
          resolve(parsed)
        } catch {
          reject(new Error(`не JSON: ${text.slice(0, 200)}`))
        }
      })
    })
  }
}
