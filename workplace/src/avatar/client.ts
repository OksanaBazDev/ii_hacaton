// FILE: workplace/src/avatar/client.ts
// VERSION: 0.1.0
// START_MODULE_CONTRACT
//   PURPOSE: Управление локальным сервисом аватара (текст → голос → липсинк) и озвучка фраз.
//   SCOPE: статус, запуск/остановка python-сервиса, speak, ссылка на поток.
//   DEPENDS: vendor/avatar-demo (внешний демо-сервис), node:child_process
//   LINKS: docs/avatar.md
// END_MODULE_CONTRACT

import { spawn, type ChildProcess } from 'node:child_process'
import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

const DEMO_DIR = join(process.cwd(), 'vendor', 'avatar-demo')
const PORT = Number(process.env.AVATAR_PORT ?? 8770)
const BASE = process.env.AVATAR_BASE ?? process.env.AVATAR_URL ?? `http://172.17.0.1:${PORT}`

let child: ChildProcess | null = null

export interface AvatarStatus {
  running: boolean
  voice?: string
  renderer?: string
  status?: string
  photoReady?: boolean
  streamUrl: string
}

export function streamUrl(): string {
  return `${BASE}/stream?clean=1`
}

export async function avatarStatus(timeoutMs = 1500): Promise<AvatarStatus> {
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    const res = await fetch(`${BASE}/api/info`, { signal: controller.signal })
    clearTimeout(timer)
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const info = (await res.json()) as {
      voice?: { name?: string } | string
      renderer?: { mode?: string } | string
      state?: { status?: string }
      photo_ready?: boolean
    }
    return {
      running: true,
      voice: typeof info.voice === 'string' ? info.voice : info.voice?.name,
      renderer: typeof info.renderer === 'string' ? info.renderer : info.renderer?.mode,
      status: info.state?.status,
      photoReady: info.photo_ready,
      streamUrl: streamUrl(),
    }
  } catch {
    return { running: false, streamUrl: streamUrl() }
  }
}

export async function startAvatar(): Promise<AvatarStatus> {
  const current = await avatarStatus()
  if (current.running) return current
  mkdirSync(join(DEMO_DIR, 'data'), { recursive: true })
  const out = join(DEMO_DIR, 'data', 'server.out.log')
  child = spawn('python', ['-m', 'avatar_app.cli', 'serve'], {
    cwd: DEMO_DIR,
    env: {
      ...process.env,
      PYTHONPATH: join(DEMO_DIR, '.pylibs'),
      PYTHONUNBUFFERED: '1',
      // httpx падает на NO_PROXY с [::1]; для внешних Fish/Simli нужен чистый список
      NO_PROXY: 'localhost,127.0.0.1',
      no_proxy: 'localhost,127.0.0.1',
    },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout?.on('data', (chunk: Buffer) => appendFileSync(out, chunk))
  child.stderr?.on('data', (chunk: Buffer) => appendFileSync(out, chunk))
  child.on('exit', () => { child = null })

  for (let attempt = 0; attempt < 40; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 500))
    const status = await avatarStatus()
    if (status.running) return status
  }
  return avatarStatus()
}

export async function stopAvatar(): Promise<AvatarStatus> {
  try {
    await fetch(`${BASE}/api/stop`, { method: 'POST' })
  } catch {
    /* сервис уже недоступен */
  }
  if (child) {
    child.kill()
    child = null
  }
  return avatarStatus()
}

export async function avatarSpeak(text: string, interrupt = true): Promise<{ ok: boolean; sentences?: number; error?: string }> {
  const clean = text.trim()
  if (!clean) return { ok: false, error: 'пустой текст' }
  try {
    const res = await fetch(`${BASE}/api/speak`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: clean, interrupt }),
    })
    const data = (await res.json()) as { ok?: boolean; sentences?: number; reason?: string; detail?: string }
    if (!res.ok) return { ok: false, error: data.reason ?? data.detail ?? `HTTP ${res.status}` }
    return { ok: true, sentences: data.sentences }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}
