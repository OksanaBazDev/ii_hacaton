// Smoke: Simli в странице (как в звонке) → подмена треков в RTCPeerConnection → проверка байтов.
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { chromium } from 'playwright-core'
import { avatarStatus, startAvatar, avatarSpeak } from '../src/avatar/client.ts'

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const AVATAR = 'http://127.0.0.1:8770'
const INJECT = readFileSync(
  'C:\\Users\\IKotelnikov\\Desktop\\Projects\\meeting-recorder\\clients\\ktalk-extension\\avatar-inject.js',
  'utf8',
)

const mock = `<!doctype html><meta charset="utf-8"><body>
<script>
const pcA = new RTCPeerConnection();
const pcB = new RTCPeerConnection();
pcA.onicecandidate = (e) => e.candidate && pcB.addIceCandidate(e.candidate);
pcB.onicecandidate = (e) => e.candidate && pcA.addIceCandidate(e.candidate);
pcB.ontrack = (e) => { window.__remote = e.streams[0]; };
(async () => {
  const ctx = new AudioContext();
  const osc = ctx.createOscillator();
  const dest = ctx.createMediaStreamDestination();
  osc.connect(dest);
  osc.start();
  const canvas = document.createElement('canvas');
  canvas.width = 320; canvas.height = 240;
  const g = canvas.getContext('2d');
  setInterval(() => { g.fillStyle = '#123'; g.fillRect(0, 0, 320, 240); g.fillStyle = '#fff'; g.fillText(new Date().toISOString(), 10, 20); }, 100);
  const stream = new MediaStream([dest.stream.getAudioTracks()[0], canvas.captureStream(10).getVideoTracks()[0]]);
  for (const track of stream.getTracks()) pcA.addTrack(track, stream);
  const offer = await pcA.createOffer();
  await pcA.setLocalDescription(offer);
  await pcB.setRemoteDescription(offer);
  const answer = await pcB.createAnswer();
  await pcB.setLocalDescription(answer);
  await pcA.setRemoteDescription(answer);
  window.__stats = async () => {
    const out = { A: [], B: [], states: { A: pcA.connectionState, B: pcB.connectionState } };
    for (const [name, pc] of [['A', pcA], ['B', pcB]]) {
      const s = await pc.getStats();
      out[name] = [...s.values()]
        .filter((x) => x.type === 'inbound-rtp' || x.type === 'outbound-rtp')
        .map((x) => ({ type: x.type, kind: x.kind, bytes: x.bytesReceived ?? x.bytesSent ?? 0, frames: x.framesDecoded ?? x.framesEncoded ?? 0 }));
    }
    return out;
  };
})();
</script></body>`

const server = createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  res.end(mock)
})
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = (server.address() as { port: number }).port

if (!(await avatarStatus()).running) await startAvatar()
const tokenRes = await fetch(`${AVATAR}/api/simli/session`, { method: 'POST' })
const token = (await tokenRes.json()) as { ok: boolean; session_token?: string; reason?: string }
console.log('token:', token.ok ? 'ok' : token.reason)
if (!token.ok) process.exit(2)

const browser = await chromium.launch({
  executablePath: CHROME,
  headless: true,
  args: [
    '--autoplay-policy=no-user-gesture-required',
    '--use-fake-ui-for-media-stream',
    '--disable-web-security',
    '--disable-features=BlockInsecurePrivateNetworkRequests,ContentSecurityPolicy',
    '--mute-audio',
  ],
})
const page = await browser.newPage()
page.on('console', (m) => { if (m.text().includes('[mr-avatar]')) console.log(m.text()) })
await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'load' })
await page.evaluate((script) => { (window as unknown as { __mrAvatarTest: boolean }).__mrAvatarTest = true; eval(script) }, INJECT)
const init = await page.evaluate((t) => (window as unknown as { __mrAvatarInit: (x: string) => Promise<unknown> }).__mrAvatarInit(t), token.session_token!)
console.log('init:', JSON.stringify(init))
await avatarSpeak('Проверка аватара в звонке. Это тестовая фраза.')
await page.waitForTimeout(6000)
const debug = await page.evaluate(() => (window as unknown as { __mrAvatarDebug: () => unknown }).__mrAvatarDebug())
console.log('debug:', JSON.stringify(debug))
const stats = await page.evaluate(() => (window as unknown as { __stats: () => Promise<unknown> }).__stats())
const diag = await page.evaluate(() => (window as unknown as { __mrAvatarDiag: () => unknown }).__mrAvatarDiag())
console.log('diag:', JSON.stringify(diag))
console.log('stats:', JSON.stringify(stats))
const b = (stats as { B: { kind: string; bytes: number; frames: number }[] }).B
const audio = b.find((x) => x.kind === 'audio')?.bytes ?? 0
const video = b.find((x) => x.kind === 'video')?.bytes ?? 0
console.log(`received audio=${audio} video=${video}`)
await browser.close()
server.close()
process.exit(audio > 0 && video > 0 ? 0 : 1)
