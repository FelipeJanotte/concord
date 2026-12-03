/**
 * Utilidades dos testes de integração do servidor (`server/tests/*.test.ts`): sobem o servidor de verdade (mesmo código
 * do `npm run server`) num processo separado, com porta livre e DATA_DIR
 * temporário, e conectam clientes Socket.IO tipados.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { io, type Socket } from 'socket.io-client'
import type {
  AccountInfo,
  AuthResult,
  Channel,
  ClientToServerEvents,
  ServerState,
  ServerToClientEvents,
  UploadResult,
  User
} from '../../src/shared/types'
import { createTestDatabase, PGLITE, type TestDatabase } from './database'

const ROOT = resolve(__dirname, '../..')

export type ClientSocket = Socket<ServerToClientEvents, ClientToServerEvents>

function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const srv = createServer()
    srv.once('error', rej)
    srv.listen(0, () => {
      const { port } = srv.address() as { port: number }
      srv.close(() => res(port))
    })
  })
}

export class TestServer {
  url = ''
  private child: ChildProcess | null = null
  private output = ''
  /** credenciais da primeira conta (a dona: pode tudo, inclusive criar canais) */
  private ownerCreds: (ReturnType<typeof uniqueCredentials> & { token: string }) | null = null
  private ownerUser: TestUser | null = null

  constructor(
    readonly dataDir: string,
    private readonly database: TestDatabase,
    private readonly extraEnv: Record<string, string> = {},
    private readonly imports: string[] = []
  ) {}

  /**
   * Cria um servidor com DATA_DIR e banco novos e vazios. `prepare` roda antes
   * de subir (ex.: escrever um db.json antigo no DATA_DIR para testar a importação);
   * `env` acrescenta variáveis de ambiente ao servidor.
   * `owner` (padrão true): cadastra logo a primeira conta, que vira a dona (`asOwner()`),
   * para os testes criarem canais. Use false quando o teste conta cadastros ou quer ser a dona.
   * `pglite`: usa o PGlite no DATA_DIR mesmo com DATABASE_URL_TEST (o que só existe no PGlite, ex.: backup).
   */
  static async start(
    opts: { prepare?: (dataDir: string) => void; env?: Record<string, string>; owner?: boolean; imports?: string[]; pglite?: boolean } = {}
  ): Promise<TestServer> {
    const dataDir = mkdtempSync(join(tmpdir(), 'concord-test-'))
    opts.prepare?.(dataDir)
    const server = new TestServer(dataDir, opts.pglite ? PGLITE : await createTestDatabase(), opts.env, opts.imports)
    try {
      await server.boot()
      if (opts.owner ?? true) {
        const creds = uniqueCredentials('Dona')
        const res = await server.register(creds)
        if (!res.ok) throw new Error(`cadastro da dona falhou: ${res.error}`)
        server.ownerCreds = { ...creds, token: res.token }
      }
    } catch (err) {
      await server.destroy()
      throw err
    }
    return server
  }

  /**
   * Outra instância do mesmo servidor: mesmo banco, outro processo e porta (testes de várias instâncias com Redis,
   * `server/tests/cluster.test.ts`). Não apaga o banco no `destroy` (é do servidor original).
   */
  static async startPeer(of: TestServer, env: Record<string, string> = {}): Promise<TestServer> {
    const dataDir = mkdtempSync(join(tmpdir(), 'concord-test-'))
    const shared: TestDatabase = { url: of.database.url, drop: async () => {} }
    const peer = new TestServer(dataDir, shared, { ...of.extraEnv, ...env }, of.imports)
    peer.ownerCreds = of.ownerCreds
    try {
      await peer.boot()
    } catch (err) {
      await peer.destroy()
      throw err
    }
    return peer
  }

  /** A dona, conectada (reconecta se o servidor reiniciou). */
  async asOwner(): Promise<TestUser> {
    if (!this.ownerCreds) throw new Error('servidor de teste iniciado sem dona (owner: false)')
    if (this.ownerUser?.socket.connected) return this.ownerUser
    const socket = await this.connect(this.ownerCreds.token)
    const hello = await socket.emitWithAck('hello')
    this.ownerUser = { ...this.ownerCreds, socket, self: hello.self, account: hello.account, state: hello.state }
    return this.ownerUser
  }

  /** Cria um canal como a dona. */
  async createChannel(name: string, type: 'text' | 'voice' = 'text'): Promise<Channel> {
    const owner = await this.asOwner()
    const res = await owner.socket.emitWithAck('channel:create', { name, type })
    if (!res.ok) throw new Error(res.error)
    return res.channel
  }

  async boot(): Promise<void> {
    const port = await freePort()
    this.url = `http://localhost:${port}`
    this.output = ''
    const child = spawn(process.execPath, ['--import', 'tsx', ...this.imports.flatMap((m) => ['--import', m]), 'server/index.ts'], {
      cwd: ROOT,
      env: {
        ...process.env,
        PORT: String(port),
        DATA_DIR: this.dataDir,
        // Sem DATABASE_URL_TEST, o servidor usa PGlite dentro do DATA_DIR temporário.
        DATABASE_URL: this.database.url ?? '',
        GOOGLE_CLIENT_ID: '',
        GOOGLE_CLIENT_SECRET: '',
        // Os testes fazem muitas ações seguidas; o limite em si é testado em rate-limit.test.ts
        // (que passa RATE_LIMIT_MULTIPLIER=1).
        RATE_LIMIT_MULTIPLIER: '1000',
        ...this.extraEnv
      },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    this.child = child
    child.stdout?.on('data', (d: Buffer) => (this.output += d.toString()))
    child.stderr?.on('data', (d: Buffer) => (this.output += d.toString()))

    // Com a suíte inteira em paralelo (dezenas de servidores subindo juntos) o boot passa de 20 s.
    const deadline = Date.now() + 45_000
    while (Date.now() < deadline) {
      if (child.exitCode !== null) throw new Error(`servidor saiu (código ${child.exitCode}):\n${this.output}`)
      try {
        const res = await fetch(this.url + '/')
        if (res.ok) return
      } catch {
        // ainda subindo
      }
      await sleep(150)
    }
    throw new Error(`servidor não respondeu em 45 s:\n${this.output}`)
  }

  /**
   * Mata o processo sem aviso (no Windows não há SIGTERM): também prova que o
   * que foi confirmado no banco sobrevive a uma queda.
   */
  async stop(): Promise<void> {
    const child = this.child
    if (!child) return
    this.child = null
    if (child.exitCode !== null) return
    const exited = new Promise((res) => child.once('exit', res))
    child.kill()
    await exited
  }

  /** Mata o processo com SIGKILL: nem o `disconnect` dos sockets roda (instância que some de repente). */
  async kill(): Promise<void> {
    const child = this.child
    if (!child || child.exitCode !== null) return
    this.child = null
    const exited = new Promise((res) => child.once('exit', res))
    child.kill('SIGKILL')
    await exited
  }

  /** Reinicia sobre o mesmo DATA_DIR e banco (testa persistência). */
  async restart(): Promise<void> {
    await this.stop()
    await this.boot()
  }

  /** Para, apaga o DATA_DIR e o banco temporário. */
  async destroy(): Promise<void> {
    this.ownerUser?.socket.close()
    await this.stop()
    rmSync(this.dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    await this.database.drop()
  }

  /** Log do servidor (útil para depurar um teste que falhou). */
  get log(): string {
    return this.output
  }

  // ---------- HTTP ----------

  async post<T = Record<string, unknown>>(path: string, body: unknown): Promise<T> {
    const res = await fetch(this.url + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    })
    return (await res.json()) as T
  }

  /** Envia um arquivo como o app faz (`POST /uploads`). Devolve status HTTP e corpo. */
  async upload(
    token: string | null,
    data: Uint8Array | string,
    { name = 'arquivo.bin', type = 'application/octet-stream' }: { name?: string; type?: string } = {}
  ): Promise<{ status: number; body: UploadResult }> {
    const headers: Record<string, string> = { 'content-type': type, 'x-file-name': encodeURIComponent(name) }
    if (token) headers.authorization = `Bearer ${token}`
    const res = await fetch(this.url + '/uploads', { method: 'POST', headers, body: data })
    return { status: res.status, body: (await res.json()) as UploadResult }
  }

  register(body: { email: string; password: string; name: string; tag: string }): Promise<AuthResult> {
    return this.post<AuthResult>('/auth/register', body)
  }

  login(email: string, password: string): Promise<AuthResult> {
    return this.post<AuthResult>('/auth/login', { email, password })
  }

  // ---------- Socket ----------

  /** Conecta com um token. Rejeita com o erro do handshake (ex.: `unauthorized`). */
  connect(token: string): Promise<ClientSocket> {
    return new Promise((res, rej) => {
      const s: ClientSocket = io(this.url, { transports: ['websocket'], auth: { token }, reconnection: false, forceNew: true })
      s.once('connect', () => res(s))
      s.once('connect_error', (err) => {
        s.close()
        rej(err)
      })
    })
  }

  /** Cria uma conta nova, conecta e manda `hello`. */
  async newUser(name = 'Pessoa'): Promise<TestUser> {
    const creds = uniqueCredentials(name)
    const result = await this.register(creds)
    if (!result.ok) throw new Error(`cadastro falhou: ${result.error}`)
    const socket = await this.connect(result.token)
    const hello = await socket.emitWithAck('hello')
    return { ...creds, token: result.token, socket, self: hello.self, account: hello.account, state: hello.state }
  }
}

export interface TestUser {
  email: string
  password: string
  name: string
  tag: string
  token: string
  socket: ClientSocket
  self: User
  account: AccountInfo
  state: ServerState
}

/** E-mail e id (tag) únicos para não colidir entre testes. */
export function uniqueCredentials(name = 'Pessoa'): { email: string; password: string; name: string; tag: string } {
  const tag = randomBytes(4).toString('hex').slice(0, 5)
  return { email: `${tag}@teste.com`, password: 'senha-forte-123', name, tag }
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

type ServerEvent = keyof ServerToClientEvents
type EventArgs<E extends ServerEvent> = Parameters<ServerToClientEvents[E]>

/**
 * Espera um evento do servidor (opcionalmente um que satisfaça `match`).
 * Rejeita depois de `ms` milissegundos.
 */
export function waitFor<E extends ServerEvent>(
  socket: ClientSocket,
  event: E,
  match: (...args: EventArgs<E>) => boolean = () => true,
  ms = 3000
): Promise<EventArgs<E>> {
  const s = socket as unknown as {
    on(e: string, fn: (...a: unknown[]) => void): void
    off(e: string, fn: (...a: unknown[]) => void): void
  }
  const promise = new Promise<EventArgs<E>>((res, rej) => {
    const timer = setTimeout(() => {
      s.off(event, listener)
      rej(new Error(`timeout esperando "${event}"`))
    }, ms)
    const listener = (...args: unknown[]): void => {
      if (!match(...(args as EventArgs<E>))) return
      clearTimeout(timer)
      s.off(event, listener)
      res(args as EventArgs<E>)
    }
    s.on(event, listener)
  })
  return handled(promise)
}

/**
 * Os testes criam a espera antes de disparar a ação e só depois dão `await`.
 * Marca a promise como tratada para uma falha nesse meio-tempo não virar
 * "unhandled rejection"; o `await` continua recebendo o erro.
 */
function handled<T>(promise: Promise<T>): Promise<T> {
  promise.catch(() => {})
  return promise
}

/** Garante que um evento NÃO chega dentro de `ms`. */
export function expectNoEvent<E extends ServerEvent>(
  socket: ClientSocket,
  event: E,
  match: (...args: EventArgs<E>) => boolean = () => true,
  ms = 400
): Promise<void> {
  return handled(
    waitFor(socket, event, match, ms).then(
      () => {
        throw new Error(`evento "${event}" não deveria ter chegado`)
      },
      () => undefined
    )
  )
}
