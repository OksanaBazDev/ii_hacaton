import { attachCapture } from '../../tools/ktalk/cdp-core.mjs'
try {
  const cap = await attachCapture({ port: 9333, broker: 'http://127.0.0.1:17340', platform: 'dion', log: ()=>{} })
  const { targetInfos } = await cap.send('Target.getTargets')
  for (const t of targetInfos.filter(x=>x.url.includes('8770/stream'))) {
    await cap.send('Target.closeTarget', { targetId: t.targetId }).catch(()=>{})
    console.log('closed avatar tab', t.targetId.slice(0,8))
  }
  cap.close()
} catch (e) { console.log('cleanup skip', e.message) }
