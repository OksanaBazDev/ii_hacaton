const phrases = [
  'Иван, привет! Это твой цифровой аватар. Я в комнате, камера и микрофон теперь мои.',
  'Проверка связи. Если ты видишь лицо и слышишь голос — значит, всё работает.',
  'Могу отвечать на вопросы голосом. Скажи что-нибудь, и я отвечу.',
  'Это была проверка аватара в звонке. Спасибо!',
]
for (let i = 0; i < phrases.length; i++) {
  await fetch('http://127.0.0.1:8770/api/speak', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: phrases[i], interrupt: true }),
  })
  console.log('say', i + 1, phrases[i])
  await new Promise((r) => setTimeout(r, 22000))
}
