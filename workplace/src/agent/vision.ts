// FILE: workplace/src/agent/vision.ts
// VERSION: 1.0.0
// START_MODULE_CONTRACT
//   PURPOSE: Разбор изображений мультимодальной моделью: описание и извлечение текста (OCR).
//   SCOPE: чтение файла, data URL, запрос chat/completions с image_url.
//   DEPENDS: node:fs, переменные WORKPLACE_LLM_URL / WORKPLACE_LLM_MODEL / WORKPLACE_LLM_KEY
//   LINKS: src/api/telegram.ts (фото и документы)
// END_MODULE_CONTRACT

import { readFileSync } from 'node:fs'
import { extname } from 'node:path'

function mimeFor(path: string): string {
  const ext = extname(path).toLowerCase()
  if (ext === '.png') return 'image/png'
  if (ext === '.webp') return 'image/webp'
  if (ext === '.gif') return 'image/gif'
  return 'image/jpeg'
}

export async function describeImage(path: string, prompt = 'Опиши изображение и извлеки весь текст (OCR). Верни текст и краткое описание.'): Promise<string> {
  const base = (process.env.WORKPLACE_LLM_URL ?? 'http://127.0.0.1:3461/v1').replace(/\/$/, '')
  const model = process.env.WORKPLACE_LLM_MODEL ?? 'k3'
  const apiKey = process.env.WORKPLACE_LLM_KEY ?? (base.includes('127.0.0.1') ? 'local' : '')
  const data = readFileSync(path).toString('base64')
  const res = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
    body: JSON.stringify({
      model,
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: prompt },
          { type: 'image_url', image_url: { url: `data:${mimeFor(path)};base64,${data}` } },
        ],
      }],
      max_tokens: 1200,
    }),
  })
  if (!res.ok) throw new Error(`vision HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`)
  const json = (await res.json()) as { choices?: { message?: { content?: string } }[] }
  return json.choices?.[0]?.message?.content?.trim() || 'Не удалось разобрать изображение.'
}
