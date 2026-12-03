/**
 * Várias instâncias do servidor ao mesmo tempo (Vercel: cada função é uma instância; ADR 0019).
 *
 * Sem `REDIS_URL` (dev, Docker, testes) nada disto liga: os mapas abaixo são `Map`/`Set` comuns e o servidor é um
 * processo só, como sempre foi. Com `REDIS_URL`:
 *
 * - **Socket.IO:** adaptador Redis, então `io.emit`, `io.to(socketId)` e `io.to(accountRoom(id))` chegam às conexões
 *   de todas as instâncias.
 * - **Estado:** `SharedMap`/`SharedSet` têm a mesma interface de `Map`/`Set` (leitura síncrona, da memória local), e
 *   cada escrita vai para as outras instâncias (pub/sub) e para um hash no Redis (quem sobe depois carrega de lá).
 *   É consistência eventual: duas instâncias escrevendo a mesma chave quase ao mesmo tempo, vale a última mensagem.
 * - **Conexões:** nos mapas de escopo `connection` (chave = socket.id) cada entrada lembra a instância dona. Cada
 *   instância renova uma chave com validade (`concord:instance:<id>`); entradas de instância que sumiu sem rodar o
 *   `disconnect` (congelou, caiu) são apagadas pela limpeza periódica.
 * - **Uma vez só:** `once(chave)` escolhe uma instância para um efeito que todas veriam (ex.: fim de um timeout).
 * - **Avisos:** `broadcast(tópico)` / `onBroadcast(tópico, fn)` para "recarregue do banco" (cargos, conversas).
 *
 * Valores precisam ser JSON (nada de timers ou funções dentro). Objeto lido de um mapa e alterado no lugar não se
 * propaga: grave de novo com `set`.
 */
import { randomUUID } from 'node:crypto'
import { createAdapter } from '@socket.io/redis-adapter'
import { createClient } from 'redis'
import type { AppServer } from './context'

export const INSTANCE_ID = randomUUID()

/**
 * Prefixo de todas as chaves e canais no Redis. Separa os ambientes que dividem o mesmo Redis (na Vercel o Upstash
 * está ligado a produção e preview): sem isso um servidor de preview entraria no cluster da produção, veria os
 * usuários dela e os `io.emit` dele chegariam aos apps de produção. Cada branch de preview tem o seu.
 * `REDIS_PREFIX` força um (testes).
 */
export function clusterPrefix(env: NodeJS.ProcessEnv = process.env): string {
  const forced = env.REDIS_PREFIX?.trim()
  if (forced) return forced.endsWith(':') ? forced : `${forced}:`
  const vercelEnv = env.VERCEL_ENV?.trim()
  if (!vercelEnv) return 'concord:local:'
  if (vercelEnv === 'production') return 'concord:production:'
  const scope = (env.VERCEL_GIT_COMMIT_REF || env.VERCEL_DEPLOYMENT_ID || 'sem-branch').replace(/[^\w.-]/g, '-')
  return `concord:${vercelEnv}:${scope}:`
}

let PREFIX = clusterPrefix()
const channel = (): string => `${PREFIX}cluster`

/** Intervalos da chave de vida e da limpeza (as variáveis encurtam nos testes). */
const positive = (raw: string | undefined, fallback: number): number => (Number(raw) > 0 ? Number(raw) : fallback)
const HEARTBEAT_MS = positive(process.env.CLUSTER_HEARTBEAT_MS, 10_000)
const INSTANCE_TTL_MS = positive(process.env.CLUSTER_INSTANCE_TTL_MS, 35_000)
const PURGE_MS = positive(process.env.CLUSTER_PURGE_MS, 15_000)

type Scope = 'connection' | 'global'

interface MapOp {
  kind: 'map'
  from: string
  name: string
  op: 'set' | 'delete' | 'clear'
  key?: string
  value?: unknown
  owner?: string
}

interface BroadcastOp {
  kind: 'broadcast'
  from: string
  topic: string
  data?: unknown
}

interface Replica {
  readonly name: string
  readonly scope: Scope
  readonly persist: boolean
  applyRemote(op: MapOp): void
  loadEntry(key: string, value: unknown, owner: string | undefined): void
  /** instâncias donas de alguma entrada (só escopo connection) */
  owners(): Set<string>
  /** tira, só daqui, as entradas das instâncias mortas; devolve as chaves tiradas */
  dropOwners(dead: Set<string>): string[]
}

type Redis = ReturnType<typeof createClient>

const replicas = new Map<string, Replica>()
const broadcastHandlers = new Map<string, ((data: unknown) => void)[]>()
let pub: Redis | null = null

const hashKey = (name: string): string => `${PREFIX}map:${name}`
const instanceKey = (id: string): string => `${PREFIX}instance:${id}`

function logError(label: string): (err: unknown) => void {
  return (err) => console.error(`[cluster] ${label}:`, err)
}

function publish(op: MapOp | BroadcastOp): void {
  if (!pub) return
  pub.publish(channel(), JSON.stringify(op)).catch(logError('publish'))
}

function persistOp(replica: Replica, op: MapOp): void {
  if (!pub || !replica.persist) return
  const key = hashKey(replica.name)
  const write =
    op.op === 'set'
      ? pub.hSet(key, op.key!, JSON.stringify({ v: op.value ?? null, o: op.owner }))
      : op.op === 'delete'
        ? pub.hDel(key, op.key!)
        : pub.del(key)
  write.catch(logError(`gravar ${replica.name}`))
}

function send(replica: Replica, op: Omit<MapOp, 'kind' | 'from' | 'name'>): void {
  if (!pub) return
  const full: MapOp = { kind: 'map', from: INSTANCE_ID, name: replica.name, ...op }
  persistOp(replica, full)
  publish(full)
}

interface ReplicaOptions {
  /** `connection`: chave = socket.id, some quando a instância dona some. `global`: independe de instância. */
  scope: Scope
  /** false = só avisa as outras instâncias, sem guardar no Redis (dado grande e passageiro, ex.: prévia de tela) */
  persist?: boolean
}

type ChangeListener = (key: string) => void

/** `Map<string, V>` compartilhado entre instâncias (ver o topo do arquivo). */
export class SharedMap<V> extends Map<string, V> implements Replica {
  readonly scope: Scope
  readonly persist: boolean
  private readonly ownerOf = new Map<string, string>()
  private readonly listeners: ChangeListener[] = []

  constructor(
    readonly name: string,
    options: ReplicaOptions
  ) {
    super()
    this.scope = options.scope
    this.persist = options.persist !== false
    register(this)
  }

  /** Chamado quando outra instância muda uma chave (inclusive limpeza de instância morta). */
  onRemoteChange(fn: ChangeListener): void {
    this.listeners.push(fn)
  }

  override set(key: string, value: V): this {
    super.set(key, value)
    // ainda montando (o construtor do Map não chama set sem argumentos, mas por garantia)
    if (!this.ownerOf) return this
    const owner = this.scope === 'connection' ? INSTANCE_ID : undefined
    if (owner) this.ownerOf.set(key, owner)
    send(this, { op: 'set', key, value, owner })
    return this
  }

  override delete(key: string): boolean {
    const had = super.delete(key)
    this.ownerOf.delete(key)
    if (had) send(this, { op: 'delete', key })
    return had
  }

  override clear(): void {
    super.clear()
    this.ownerOf.clear()
    send(this, { op: 'clear' })
  }

  applyRemote(op: MapOp): void {
    if (op.op === 'clear') {
      const keys = [...this.keys()]
      super.clear()
      this.ownerOf.clear()
      for (const key of keys) this.notify(key)
      return
    }
    const key = op.key!
    if (op.op === 'set') {
      super.set(key, op.value as V)
      if (op.owner) this.ownerOf.set(key, op.owner)
    } else {
      super.delete(key)
      this.ownerOf.delete(key)
    }
    this.notify(key)
  }

  loadEntry(key: string, value: unknown, owner: string | undefined): void {
    super.set(key, value as V)
    if (owner) this.ownerOf.set(key, owner)
    this.notify(key)
  }

  owners(): Set<string> {
    return new Set(this.ownerOf.values())
  }

  dropOwners(dead: Set<string>): string[] {
    const dropped: string[] = []
    for (const [key, owner] of this.ownerOf) {
      if (!dead.has(owner)) continue
      super.delete(key)
      this.ownerOf.delete(key)
      dropped.push(key)
      this.notify(key)
    }
    return dropped
  }

  private notify(key: string): void {
    for (const fn of this.listeners) fn(key)
  }
}

/** `Set<string>` compartilhado entre instâncias (ver o topo do arquivo). */
export class SharedSet extends Set<string> implements Replica {
  readonly scope: Scope
  readonly persist = true
  private readonly ownerOf = new Map<string, string>()

  constructor(
    readonly name: string,
    options: Omit<ReplicaOptions, 'persist'>
  ) {
    super()
    this.scope = options.scope
    register(this)
  }

  override add(value: string): this {
    const had = super.has(value)
    super.add(value)
    if (!this.ownerOf) return this
    const owner = this.scope === 'connection' ? INSTANCE_ID : undefined
    if (owner) this.ownerOf.set(value, owner)
    if (!had) send(this, { op: 'set', key: value, value: 1, owner })
    return this
  }

  override delete(value: string): boolean {
    const had = super.delete(value)
    this.ownerOf.delete(value)
    if (had) send(this, { op: 'delete', key: value })
    return had
  }

  override clear(): void {
    super.clear()
    this.ownerOf.clear()
    send(this, { op: 'clear' })
  }

  applyRemote(op: MapOp): void {
    if (op.op === 'clear') {
      super.clear()
      this.ownerOf.clear()
    } else if (op.op === 'set') {
      super.add(op.key!)
      if (op.owner) this.ownerOf.set(op.key!, op.owner)
    } else {
      super.delete(op.key!)
      this.ownerOf.delete(op.key!)
    }
  }

  loadEntry(key: string, _value: unknown, owner: string | undefined): void {
    super.add(key)
    if (owner) this.ownerOf.set(key, owner)
  }

  owners(): Set<string> {
    return new Set(this.ownerOf.values())
  }

  dropOwners(dead: Set<string>): string[] {
    const dropped: string[] = []
    for (const [key, owner] of this.ownerOf) {
      if (!dead.has(owner)) continue
      super.delete(key)
      this.ownerOf.delete(key)
      dropped.push(key)
    }
    return dropped
  }
}

function register(replica: Replica): void {
  if (replicas.has(replica.name)) throw new Error(`[cluster] nome repetido: ${replica.name}`)
  replicas.set(replica.name, replica)
}

/** Avisa as outras instâncias (não roda aqui). */
export function broadcast(topic: string, data?: unknown): void {
  publish({ kind: 'broadcast', from: INSTANCE_ID, topic, data })
}

export function onBroadcast(topic: string, fn: (data: unknown) => void): void {
  broadcastHandlers.set(topic, [...(broadcastHandlers.get(topic) ?? []), fn])
}

/**
 * true em uma instância só, para a mesma `key`, durante `ttlMs` (sem Redis, sempre true). Use para efeitos que
 * todas as instâncias disparariam, como o fim de um timer guardado num mapa compartilhado.
 */
export async function once(key: string, ttlMs = 60_000): Promise<boolean> {
  if (!pub) return true
  const result = await pub.set(`${PREFIX}once:${key}`, INSTANCE_ID, { NX: true, PX: ttlMs })
  return result === 'OK'
}

/** O cluster está ligado (há Redis)? */
export function clustered(): boolean {
  return pub !== null
}

function onMessage(raw: string): void {
  let op: MapOp | BroadcastOp
  try {
    op = JSON.parse(raw) as MapOp | BroadcastOp
  } catch {
    return
  }
  if (op.from === INSTANCE_ID) return
  if (op.kind === 'broadcast') {
    for (const fn of broadcastHandlers.get(op.topic) ?? []) {
      try {
        fn(op.data)
      } catch (err) {
        logError(`aviso ${op.topic}`)(err)
      }
    }
    return
  }
  replicas.get(op.name)?.applyRemote(op)
}

async function loadAll(client: Redis): Promise<void> {
  for (const replica of replicas.values()) {
    if (!replica.persist) continue
    const entries = await client.hGetAll(hashKey(replica.name))
    for (const [key, raw] of Object.entries(entries)) {
      try {
        const { v, o } = JSON.parse(raw) as { v: unknown; o?: string }
        replica.loadEntry(key, v, o)
      } catch {
        // entrada corrompida: ignora
      }
    }
  }
}

/** Apaga as entradas de instâncias que não renovaram a chave de vida. */
export async function purgeDeadInstances(): Promise<void> {
  const client = pub
  if (!client) return
  const owners = new Set<string>()
  for (const replica of replicas.values()) if (replica.scope === 'connection') for (const o of replica.owners()) owners.add(o)
  owners.delete(INSTANCE_ID)
  if (owners.size === 0) return
  const ids = [...owners]
  const alive = await client.mGet(ids.map(instanceKey))
  const dead = new Set(ids.filter((_, i) => alive[i] === null))
  if (dead.size === 0) return
  const droppedBy = new Map<string, string[]>()
  for (const replica of replicas.values()) {
    if (replica.scope !== 'connection') continue
    const dropped = replica.dropOwners(dead)
    if (dropped.length === 0) continue
    droppedBy.set(replica.name, dropped)
    if (replica.persist) await client.hDel(hashKey(replica.name), dropped)
  }
  if (droppedBy.size === 0) return
  for (const fn of purgeListeners) {
    try {
      fn(droppedBy)
    } catch (err) {
      logError('aviso de limpeza')(err)
    }
  }
}

type PurgeListener = (droppedBy: Map<string, string[]>) => void
const purgeListeners: PurgeListener[] = []

/**
 * Chamado depois que a limpeza tirou conexões de instâncias mortas, com as chaves tiradas de cada mapa (ex.:
 * reenviar a lista de voz). Todas as instâncias limpam e chamam; use `once` para avisar os apps uma vez só.
 */
export function onPurge(fn: PurgeListener): void {
  purgeListeners.push(fn)
}

/**
 * Liga o cluster se houver `REDIS_URL`: adaptador do Socket.IO, carga do estado guardado, assinatura das mudanças,
 * chave de vida e limpeza. Roda no boot, antes do `init` dos módulos.
 */
export async function startCluster(io: AppServer, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const url = env.REDIS_URL?.trim()
  if (!url || pub) return
  PREFIX = clusterPrefix(env)
  const client: Redis = createClient({ url })
  client.on('error', logError('redis'))
  const adapterSub = client.duplicate()
  const stateSub = client.duplicate()
  adapterSub.on('error', logError('redis (adaptador)'))
  stateSub.on('error', logError('redis (estado)'))
  await Promise.all([client.connect(), adapterSub.connect(), stateSub.connect()])
  pub = client

  const beat = (): Promise<unknown> => client.set(instanceKey(INSTANCE_ID), '1', { PX: INSTANCE_TTL_MS })
  await beat()
  io.adapter(createAdapter(client, adapterSub, { key: `${PREFIX}socket.io` }))
  await stateSub.subscribe(channel(), onMessage)
  await loadAll(client)
  await purgeDeadInstances()

  setInterval(() => void beat().catch(logError('chave de vida')), HEARTBEAT_MS).unref()
  setInterval(() => void purgeDeadInstances().catch(logError('limpeza')), PURGE_MS).unref()
  console.log(`[cluster] instância ${INSTANCE_ID.slice(0, 8)} ligada ao Redis (${PREFIX})`)
}
