// FILE: workplace/src/agent/voice.ts
// VERSION: 0.1.0
// START_MODULE_CONTRACT
//   PURPOSE: Расшифровка голосовых сообщений через GigaAM (venv meeting-recorder).
//   SCOPE: вызов python-скрипта, разбор JSON, склейка текста.
//   DEPENDS: vendor/stt/transcribe.py, meeting-recorder venv
//   LINKS: docs/design-chat.md
// END_MODULE_CONTRACT

import { execFile } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const SCRIPT = join(here, '..', '..', 'vendor', 'stt', 'transcribe.py')
const PYTHON = process.env.STT_PYTHON ?? 'C:\\Users\\IKotelnikov\\Desktop\\Projects\\meeting-recorder\\python-worker\\.venv\\Scripts\\python.exe'

export interface VoiceSegment {
  start: number
  end: number
  text: string
}

export function transcribeAudio(path: string): Promise<VoiceSegment[]> {
  return new Promise((resolve, reject) => {
    execFile(PYTHON, [SCRIPT, path], {
      timeout: 300_000,
      maxBuffer: 10 * 1024 * 1024,
      env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
    }, (err, stdout, stderr) => {
      if (err) return reject(new Error(stderr || err.message))
      const line = stdout.trim().split(/\r?\n/).pop() ?? '[]'
      try {
        resolve(JSON.parse(line) as VoiceSegment[])
      } catch {
        reject(new Error(`STT вернул не JSON: ${line.slice(0, 200)}`))
      }
    })
  })
}

export async function transcribeToText(path: string): Promise<string> {
  const segments = await transcribeAudio(path)
  return segments.map((s) => s.text.trim()).filter(Boolean).join(' ').trim()
}
