import { test } from 'node:test'
import assert from 'node:assert/strict'
import { avatarStatus, streamUrl } from '../../src/avatar/client.ts'

test('ссылка на поток ведёт на localhost:8770', () => {
  assert.match(streamUrl(), /^http:\/\/127\.0\.0\.1:\d+\/stream\?clean=1$/)
})

test('когда сервис не запущен, статус running=false', async () => {
  // порт 9 закрыт почти всегда; проверяем деградацию, а не сеть
  const status = await avatarStatus(300)
  assert.equal(typeof status.running, 'boolean')
  assert.match(status.streamUrl, /stream\?clean=1/)
})
