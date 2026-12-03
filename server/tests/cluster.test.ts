/**
 * Várias instâncias do servidor com Redis de verdade (Vercel, ADR 0019; `server/cluster.ts`): dois processos no
 * mesmo banco e no mesmo Redis, cada pessoa conectada num deles. Confere que o que acontece numa instância chega às
 * conexões da outra (presença, mensagens, sala da conta, voz) e que a instância que morre sem avisar sai da lista.
 *
 * Só roda com `REDIS_URL_TEST` (o CI sobe um Redis; local: `docker run -p 6379:6379 redis:7-alpine` e
 * `REDIS_URL_TEST=redis://localhost:6379` no server/.env). Sem ela o arquivo é pulado.
 */
import { randomBytes } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { FakeLiveKit, liveKitEnv } from './fake-livekit'
import { TestServer, waitFor, type TestUser } from './helpers'

const REDIS = process.env.REDIS_URL_TEST?.trim()

describe.skipIf(!REDIS)('várias instâncias com Redis', () => {
  const livekit = new FakeLiveKit()
  let a: TestServer
  let b: TestServer
  const open: TestUser[] = []

  beforeAll(async () => {
    const apiUrl = await livekit.start()
    const env = {
      REDIS_URL: REDIS!,
      // cada execução num cluster próprio (o Redis do CI é compartilhado entre os testes)
      REDIS_PREFIX: `teste:${randomBytes(4).toString('hex')}`,
      // instância morta sai da lista em ~2 s (e não em 35 s)
      CLUSTER_HEARTBEAT_MS: '300',
      CLUSTER_INSTANCE_TTL_MS: '1200',
      CLUSTER_PURGE_MS: '300',
      ...liveKitEnv(apiUrl)
    }
    a = await TestServer.start({ env })
    b = await TestServer.startPeer(a)
  })

  afterAll(async () => {
    for (const u of open) u.socket.close()
    await b?.destroy()
    await a?.destroy()
    await livekit.stop()
  })

  async function userOn(server: TestServer, name: string): Promise<TestUser> {
    const u = await server.newUser(name)
    open.push(u)
    return u
  }

  it('quem conecta numa instância aparece para quem está na outra (e já vem no hello)', async () => {
    const ana = await userOn(a, 'Ana')
    const joined = waitFor(ana.socket, 'user:joined', (u) => u.name === 'Beto')
    const beto = await userOn(b, 'Beto')
    expect((await joined)[0].id).toBe(beto.self.id)
    expect(beto.state.users.map((u) => u.id)).toContain(ana.self.id)
  })

  it('mensagem enviada numa instância chega na outra', async () => {
    const ana = await userOn(a, 'Ana')
    const beto = await userOn(b, 'Beto')
    const geral = ana.state.channels.find((c) => c.name === 'geral')!
    const got = waitFor(beto.socket, 'message:new', (m) => m.content === 'oi do outro lado')
    ana.socket.emit('message:send', { channelId: geral.id, content: 'oi do outro lado' })
    expect((await got)[0].channelId).toBe(geral.id)
  })

  it('a mesma conta em duas instâncias: a outra janela recebe as preferências (sala account:<id>)', async () => {
    const ana = await userOn(a, 'Ana')
    const outraJanela = await b.connect(ana.token)
    await outraJanela.emitWithAck('hello')
    const synced = waitFor(outraJanela, 'preferences:updated', (p) => p.doNotDisturb === true)
    const res = await ana.socket.emitWithAck('preferences:update', { doNotDisturb: true })
    expect(res.ok).toBe(true)
    await synced
    outraJanela.close()
  })

  it('entrar na voz numa instância atualiza a lista de quem está na outra', async () => {
    const ana = await userOn(a, 'Ana')
    const beto = await userOn(b, 'Beto')
    const sala = ana.state.channels.find((c) => c.type === 'voice')!
    const seen = waitFor(beto.socket, 'voice:state', (list) => list.some((v) => v.userId === ana.self.id && v.channelId === sala.id))
    const res = await ana.socket.emitWithAck('voice:join', { channelId: sala.id, muted: false, deafened: false })
    expect(res.ok).toBe(true)
    await seen
    // e o novo hello de quem chega na outra instância já traz a pessoa na sala
    const caio = await userOn(b, 'Caio')
    expect(caio.state.voice.some((v) => v.userId === ana.self.id)).toBe(true)
  })

  it('instância que morre sem avisar: as conexões dela saem da lista da outra', async () => {
    const ana = await userOn(a, 'Ana')
    const extra = await TestServer.startPeer(a)
    const dani = await userOn(extra, 'Dani')
    const left = waitFor(ana.socket, 'user:left', (id) => id === dani.self.id, 8000)
    await extra.kill() // SIGKILL: o disconnect não roda; quem limpa é a chave de vida vencida
    await left
    await extra.destroy()
  }, 20_000)
})
