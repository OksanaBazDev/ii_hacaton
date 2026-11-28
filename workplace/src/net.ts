// FILE: workplace/src/net.ts
// VERSION: 0.1.0
// START_MODULE_CONTRACT
//   PURPOSE: Быстрая проверка, слушает ли локальный порт.
//   SCOPE: TCP-connect с таймаутом, без внешних зависимостей.
//   DEPENDS: node:net
//   LINKS: workplace/README.md
// END_MODULE_CONTRACT

import net from 'node:net'

export function portOpen(port: number, host = '127.0.0.1', timeout = 400): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host })
    let settled = false
    const done = (value: boolean) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(value)
    }
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
    socket.setTimeout(timeout, () => done(false))
  })
}
