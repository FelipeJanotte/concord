/**
 * Monta o servidor do Concord sem abrir porta: HTTP + Socket.IO com todos os módulos.
 *
 * - `server/index.ts` (dev, Docker): chama `start()` e depois `listen`.
 * - `server/vercel.ts` (Vercel): exporta o `httpServer` para a função; `start()` roda uma vez por instância e as
 *   requisições esperam por ele.
 *
 * `basePath` (ex.: `/api` na Vercel, onde o servidor divide o domínio com o site) é tirado do caminho antes das
 * rotas dos módulos, e o Socket.IO atende em `<basePath>/socket.io`.
 */
import { timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http'
import { Server } from 'socket.io'
import { accountFromToken } from './auth'
import { accountRoom, users, type AppServer, type ServerModule } from './context'
import { startCluster } from './cluster'
import { databaseConfigFromEnv, openDatabase } from './db/client'
import { ensureInitialData } from './db/seed'
import { sendJson } from './http'
import { accountsModule } from './modules/accounts'
import { auditModule } from './modules/audit'
import { backupModule } from './modules/backup'
import { callsModule } from './modules/calls'
import { categoriesModule } from './modules/categories'
import { channelsModule } from './modules/channels'
import { embedsModule } from './modules/embeds'
import { messagesModule } from './modules/messages'
import { moderationModule } from './modules/moderation'
import { musicModule } from './modules/music'
import { permissionsModule } from './modules/permissions'
import { dmsModule } from './modules/dms'
import { friendsModule } from './modules/friends'
import { preferencesModule } from './modules/preferences'
import { presenceModule } from './modules/presence'
import { reactionsModule } from './modules/reactions'
import { readsModule } from './modules/reads'
import { uploadsModule } from './modules/uploads'
import { playlistsModule } from './modules/playlists'
import { pokemonModule } from './modules/pokemon'
import { soundsModule } from './modules/sounds'
import { pollsModule } from './modules/polls'
import { timeoutsModule } from './modules/timeouts'
import { toolsModule } from './modules/tools'
import { voiceModule } from './modules/voice'


// Módulo novo: crie o arquivo em server/modules/ e acrescente aqui.
// A ordem importa só no `disconnect`: a voz sai antes da presença.
const modules: ServerModule[] = [
  // primeiro: carrega o acesso no boot (os outros consultam no hello)
  permissionsModule,
  accountsModule,
  uploadsModule,
  channelsModule,
  categoriesModule,
  messagesModule,
  embedsModule,
  reactionsModule,
  readsModule,
  voiceModule,
  moderationModule,
  timeoutsModule,
  callsModule,
  soundsModule,
  playlistsModule,
  pokemonModule,
  musicModule,
  preferencesModule,
  friendsModule,
  dmsModule,
  toolsModule,
  pollsModule,
  auditModule,
  presenceModule,
  backupModule
]

export interface ConcordApp {
  httpServer: HttpServer
  io: AppServer
  /** Abre o banco e inicia os módulos (uma vez; chamadas seguintes devolvem a mesma promessa). */
  start: () => Promise<void>
}

/** `/api/` → `/api`; vazio ou `/` → sem prefixo. */
export function normalizeBasePath(raw: string | undefined): string {
  const value = (raw ?? '').trim().replace(/\/+$/, '')
  if (!value) return ''
  return value.startsWith('/') ? value : `/${value}`
}

/** Caminho da requisição sem o prefixo; null se ela não for para o servidor. */
export function stripBasePath(path: string, basePath: string): string | null {
  if (!basePath) return path
  if (path === basePath) return '/'
  return path.startsWith(`${basePath}/`) ? path.slice(basePath.length) : null
}

/** Rota que o agendamento `sweep` da Vercel chama (`vercel.json`); fora da Vercel os módulos usam `setInterval`. */
export const SWEEP_PATH = '/internal/sweep'

/** O pedido traz o `CRON_SECRET` (a Vercel manda `Authorization: Bearer <CRON_SECRET>`)? Sem segredo, ninguém passa. */
export function isScheduledCall(authorization: string | undefined, secret: string | undefined): boolean {
  const expected = secret?.trim()
  if (!expected || !authorization) return false
  const given = Buffer.from(authorization)
  const wanted = Buffer.from(`Bearer ${expected}`)
  return given.length === wanted.length && timingSafeEqual(given, wanted)
}

/** Roda a limpeza de cada módulo; uma que falhar não impede as outras. */
async function handleSweep(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (req.method !== 'POST' && req.method !== 'GET') return sendJson(res, 405, { error: 'método não permitido' })
  if (!isScheduledCall(req.headers.authorization, process.env.CRON_SECRET)) return sendJson(res, 404, { error: 'não encontrado' })
  const failed: string[] = []
  for (const [i, mod] of modules.entries()) {
    if (!mod.sweep) continue
    try {
      await mod.sweep()
    } catch (err) {
      console.error('[sweep]', err)
      failed.push(String(i))
    }
  }
  sendJson(res, failed.length ? 500 : 200, { ok: failed.length === 0 })
}

export function createConcordApp(options: { basePath?: string } = {}): ConcordApp {
  const basePath = normalizeBasePath(options.basePath)
  let started: Promise<void> | null = null

  async function boot(): Promise<void> {
    // O banco abre (e aplica as migrations, fora da Vercel) antes de aceitar qualquer conexão.
    await openDatabase(databaseConfigFromEnv())
    // várias instâncias (Vercel): adaptador Redis e estado compartilhado, antes dos módulos lerem ou gravarem estado
    await startCluster(io)
    const seeded = await ensureInitialData()
    if (seeded) console.log(`[banco] ${seeded}`)
    for (const mod of modules) await mod.init?.(io)
  }

  function start(): Promise<void> {
    if (!started) {
      started = boot()
      // falhou: a próxima requisição tenta de novo (ex.: banco fora do ar por um instante)
      started.catch(() => {
        started = null
      })
    }
    return started
  }

  async function handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // O app roda em file:// (build) ou localhost:5173 (dev), então liberamos CORS.
    res.setHeader('access-control-allow-origin', '*')
    res.setHeader('access-control-allow-headers', 'content-type, authorization, x-file-name, x-sound-name, x-sound-emoji')
    res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS')
    if (req.method === 'OPTIONS') {
      res.writeHead(204).end()
      return
    }

    const path = stripBasePath(new URL(req.url ?? '/', 'http://x').pathname, basePath)
    if (path === null) return sendJson(res, 404, { error: 'não encontrado' })

    await start()
    if (path === SWEEP_PATH) return handleSweep(req, res)
    for (const mod of modules) {
      if (mod.http && (await mod.http(req, res, path))) return
    }

    if (req.method === 'GET' && path === '/') {
      return sendJson(res, 200, { name: 'concord-server', online: users.size })
    }

    sendJson(res, 404, { error: 'não encontrado' })
  }

  const httpServer = createServer((req, res) => {
    handleHttp(req, res).catch((err) => {
      console.error('[http]', err)
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'Erro interno do servidor' })
    })
  })

  const io: AppServer = new Server(httpServer, {
    path: `${basePath}/socket.io`,
    cors: { origin: '*' },
    // fotos de perfil chegam como data URL pelo account:update
    maxHttpBufferSize: 1_000_000
  })

  // Só aceita conexões com uma sessão válida.
  io.use((socket, next) => {
    const token = (socket.handshake.auth as { token?: unknown } | undefined)?.token
    start()
      .then(() => accountFromToken(token))
      .then(
        (account) => {
          if (!account) return next(new Error('unauthorized'))
          socket.data.accountId = account.id
          next()
        },
        (err) => {
          // Falha do banco não é sessão inválida: o app não deve apagar o token.
          console.error('[auth]', err)
          next(new Error('server_error'))
        }
      )
  })

  io.on('connection', (socket) => {
    void socket.join(accountRoom(socket.data.accountId))
    for (const mod of modules) mod.socket?.(io, socket)
  })

  return { httpServer, io, start }
}
