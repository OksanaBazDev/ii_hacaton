// Проверка: поддерживает ли шлюз tool calling (нужно для собственного агентского цикла).
const body = {
  model: 'k3',
  messages: [
    { role: 'system', content: 'Ты помощник. Если нужен инструмент — вызови его.' },
    { role: 'user', content: 'Покажи последние письма за сегодня.' },
  ],
  tools: [{
    type: 'function',
    function: {
      name: 'get_emails',
      description: 'Получить письма из папки',
      parameters: { type: 'object', properties: { folder: { type: 'string' }, limit: { type: 'number' } }, required: ['folder'] },
    },
  }],
  tool_choice: 'auto',
}

const res = await fetch('http://127.0.0.1:3461/v1/chat/completions', {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: 'Bearer local' },
  body: JSON.stringify(body),
  signal: AbortSignal.timeout(120_000),
})
const text = await res.text()
console.log('status', res.status)
try {
  const json = JSON.parse(text)
  const msg = json.choices?.[0]?.message
  console.log('finish:', json.choices?.[0]?.finish_reason)
  console.log('content:', (msg?.content ?? '').slice(0, 200))
  console.log('tool_calls:', JSON.stringify(msg?.tool_calls ?? null).slice(0, 400))
} catch {
  console.log(text.slice(0, 500))
}
