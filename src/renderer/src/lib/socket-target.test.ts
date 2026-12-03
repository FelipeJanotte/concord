// Endereço do servidor com caminho (Vercel: https://<domínio>/api) → origem + path do Socket.IO.
import { describe, expect, it } from 'vitest'
import { socketTarget } from './core'

describe('socketTarget', () => {
  it('servidor na raiz: o caminho padrão do Socket.IO', () => {
    expect(socketTarget('http://localhost:3001')).toEqual({ origin: 'http://localhost:3001', path: '/socket.io' })
    expect(socketTarget('https://concord.exemplo.com/')).toEqual({ origin: 'https://concord.exemplo.com', path: '/socket.io' })
  })

  it('servidor com caminho: o caminho vai para o path (não vira namespace)', () => {
    expect(socketTarget('https://concord.vercel.app/api')).toEqual({ origin: 'https://concord.vercel.app', path: '/api/socket.io' })
    expect(socketTarget(' https://concord.vercel.app/api/ ')).toEqual({ origin: 'https://concord.vercel.app', path: '/api/socket.io' })
  })
})
