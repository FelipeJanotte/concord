/**
 * Contas: rotas HTTP de cadastro/login/fotos e o evento `account:update`.
 * As regras ficam em `server/auth.ts` (skill `concord-accounts`).
 */
import { pipeline } from 'node:stream/promises'
import type { AuthConfig, ProfileChange } from '../../src/shared/types'
import { avatarStorage, findAccount, GOOGLE_CLIENT_ID, googleLogin, login, register, revokeSession, updateProfile } from '../auth'
import { guard, scheduledSweeps, users, type ServerModule } from '../context'
import { CUSTOM_STATUS_SWEEP_INTERVAL_MS, SESSION_SWEEP_INTERVAL_MS } from '../config'
import { clientIp, readJson, sendJson } from '../http'
import { limiters, pruneAllLimiters, retryText } from '../middleware/rate-limit'
import { clearExpiredCustomStatuses } from '../repo/accounts'
import { deleteExpiredSessions } from '../repo/sessions'

async function clearExpiredStatuses(): Promise<void> {
  const cleared = new Set(await clearExpiredCustomStatuses(Date.now()))
  for (const [socketId, u] of users) {
    if (!cleared.has(u.accountId)) continue
    u.customStatus = null
    users.set(socketId, u) // propaga para as outras instâncias
  }
}

async function deleteExpiredSessionsAndLog(): Promise<void> {
  const n = await deleteExpiredSessions()
  if (n) console.log(`[sessões] ${n} sessão(ões) vencida(s) apagada(s)`)
}

export const accountsModule: ServerModule = {
  async http(req, res, path) {
    if (req.method === 'GET' && path === '/auth/config') {
      sendJson(res, 200, { googleClientId: GOOGLE_CLIENT_ID } satisfies AuthConfig)
      return true
    }

    if (req.method === 'GET' && path.startsWith('/avatars/')) {
      const account = await findAccount(path.slice('/avatars/'.length))
      const file = account?.avatarType ? await avatarStorage.open(account.id) : null
      if (!account?.avatarType || !file) {
        res.writeHead(404).end()
        return true
      }
      res.writeHead(200, {
        'content-type': account.avatarType,
        'content-length': file.size,
        'x-content-type-options': 'nosniff',
        'cache-control': 'public, max-age=31536000, immutable'
      })
      await pipeline(file.stream, res)
      return true
    }

    if (req.method !== 'POST' || !path.startsWith('/auth/')) return false
    let body: Record<string, unknown>
    try {
      body = await readJson(req)
    } catch {
      sendJson(res, 400, { ok: false, error: 'Requisição inválida' })
      return true
    }
    const limit = (name: 'register' | 'login'): boolean => {
      const result = limiters[name].take(clientIp(req))
      if (result.ok) return false
      res.setHeader('retry-after', String(Math.ceil(result.retryAfterMs / 1000)))
      sendJson(res, 429, { ok: false, error: `Muitas tentativas deste computador. ${retryText(result.retryAfterMs)}` })
      return true
    }
    switch (path) {
      case '/auth/register':
        if (limit('register')) return true
        sendJson(res, 200, await register(body))
        return true
      case '/auth/login':
        if (limit('login')) return true
        sendJson(res, 200, await login(body))
        return true
      case '/auth/google':
        if (limit('login')) return true
        sendJson(res, 200, await googleLogin(body))
        return true
      case '/auth/logout':
        await revokeSession(body.token)
        sendJson(res, 200, { ok: true })
        return true
    }
    return false
  },

  socket(io, socket) {
    socket.on('account:update', (payload, ack) => {
      if (typeof ack !== 'function') return
      void guard('account:update', async () => {
        const account = await findAccount(socket.data.accountId)
        if (!socket.data.user || !account) return ack({ ok: false, error: 'Não autenticado' })
        const limited = limiters.profile.take(account.id)
        if (!limited.ok) return ack({ ok: false, error: `Muitas alterações seguidas. ${retryText(limited.retryAfterMs)}` })
        const res = await updateProfile(account, payload ?? {})
        if (res.ok) {
          const { name, tag, avatarUrl, bio, customStatus } = res.account
          const change: ProfileChange = { accountId: account.id, name, tag, avatarUrl, bio, customStatus }
          for (const [socketId, u] of users) {
            if (u.accountId === account.id) users.set(socketId, Object.assign(u, change))
          }
          io.emit('user:updated', change)
        }
        ack(res)
      })
    })
  },

  init() {
    // Baldes de limite ficam na memória de cada instância: cada uma limpa os seus.
    setInterval(pruneAllLimiters, SESSION_SWEEP_INTERVAL_MS).unref()
    if (scheduledSweeps()) return
    // Sessões vencidas e status com prazo são limpos de tempos em tempos (na Vercel, pelo agendamento).
    const cleanup = (): Promise<void> => guard('sessions:sweep', deleteExpiredSessionsAndLog)
    void cleanup()
    setInterval(() => void cleanup(), SESSION_SWEEP_INTERVAL_MS).unref()
    setInterval(() => void guard('custom-status:sweep', clearExpiredStatuses), CUSTOM_STATUS_SWEEP_INTERVAL_MS).unref()
  },

  async sweep() {
    await deleteExpiredSessionsAndLog()
    await clearExpiredStatuses()
  }
}
