/**
 * Chamadas privadas (v3, B8): o "telefone" das conversas — tocar, atender, recusar, cancelar,
 * desligar e o tempo limite. O áudio é a sala de voz da própria conversa (`voice:join` com o id
 * do canal `dm`, em `server/modules/voice.ts`). Contrato em `src/shared/types/calls.ts`; skill `concord-calls`.
 *
 * Em memória (uma chamada por conversa e por pessoa), compartilhada entre instâncias (`server/cluster.ts`): o
 * prazo fica na chamada (`deadline`), cada instância arma o próprio timer e `once` escolhe quem encerra.
 */
import {
  CALL_RING_MS,
  type CallEndReason,
  type CallInfo,
  type CallResult,
  type OkResult
} from '../../src/shared/types'
import { allowed, dmMembersOf } from '../access'
import { once, SharedMap } from '../cluster'
import { guard, users, type AppServer, type AppSocket, type ServerModule } from '../context'
import { liveKitConfig } from '../livekit'
import { limiters, retryText } from '../middleware/rate-limit'
import { emitToAccount } from './friends'
import { leaveDmVoice, onVoiceRoomsChange, voiceSocketsIn } from './voice'

interface Call extends CallInfo {
  /** tempo limite (ms): tocando sem resposta, ou atendida e ninguém entrou na sala; null = sem prazo */
  deadline: number | null
  /** como a chamada acaba se o prazo vencer */
  deadlineReason: CallEndReason | null
  /** alguém já esteve na sala da conversa depois de atender (para saber quando "os dois saíram") */
  joined: boolean
}

/** canal `dm` → chamada em andamento */
const calls = new SharedMap<Call>('calls', { scope: 'global' })
/** timers locais do prazo de cada chamada */
const timers = new Map<string, ReturnType<typeof setTimeout>>()
let ioRef: AppServer | null = null

/** Tempo de toque; `CALL_RING_MS` no ambiente encurta nos testes. */
function ringTimeout(): number {
  return Number(process.env.CALL_RING_MS) || CALL_RING_MS
}

const info = ({ channelId, callerId, calleeId, status, since }: Call): CallInfo => ({
  channelId,
  callerId,
  calleeId,
  status,
  since
})

const fail = (error: string): { ok: false; error: string } => ({ ok: false, error })

/** Chamadas em que a conta está (como quem liga ou quem recebe). */
export function callsOf(accountId: string): CallInfo[] {
  return [...calls.values()].filter((c) => c.callerId === accountId || c.calleeId === accountId).map(info)
}

function inCall(accountId: string): boolean {
  return callsOf(accountId).length > 0
}

function emitBoth(io: AppServer, call: Call): void {
  const payload = info(call)
  emitToAccount(io, call.callerId, 'call:updated', payload)
  emitToAccount(io, call.calleeId, 'call:updated', payload)
}

/** (Re)arma o timer local conforme o prazo gravado na chamada. */
function schedule(io: AppServer, channelId: string): void {
  clearTimeout(timers.get(channelId))
  timers.delete(channelId)
  const call = calls.get(channelId)
  if (!call?.deadline || !call.deadlineReason) return
  const { deadline, deadlineReason } = call
  const timer = setTimeout(
    () =>
      void guard('call:timeout', async () => {
        if (calls.get(channelId)?.deadline !== deadline || !(await once(`call-end:${channelId}:${deadline}`))) return
        endCall(io, channelId, deadlineReason)
      }),
    Math.max(0, deadline - Date.now())
  )
  timer.unref?.()
  timers.set(channelId, timer)
}

calls.onRemoteChange((channelId) => {
  if (ioRef) schedule(ioRef, channelId)
})

function save(io: AppServer, call: Call): void {
  calls.set(call.channelId, call)
  schedule(io, call.channelId)
}

function arm(io: AppServer, call: Call, reason: CallEndReason): void {
  save(io, { ...call, deadline: Date.now() + ringTimeout(), deadlineReason: reason })
}

/**
 * Encerra a chamada da conversa: avisa os dois (`call:ended`, antes do `voice:state`) e tira
 * todo mundo da sala. Não faz nada se não há chamada. Usado também pelo bloqueio (`friend:block`).
 */
export function endCall(io: AppServer, channelId: string, reason: CallEndReason): void {
  const call = calls.get(channelId)
  if (!call) return
  calls.delete(channelId)
  schedule(io, channelId)
  const ended = { channelId, callerId: call.callerId, calleeId: call.calleeId, reason }
  emitToAccount(io, call.callerId, 'call:ended', ended)
  emitToAccount(io, call.calleeId, 'call:ended', ended)
  leaveDmVoice(io, channelId)
}

/** Chamada atendida: quando os dois saem da sala da conversa, acabou. */
function watchRooms(io: AppServer): void {
  for (const call of [...calls.values()]) {
    if (call.status !== 'active') continue
    const someone = voiceSocketsIn(call.channelId).length > 0
    if (someone && !call.joined) {
      save(io, { ...call, joined: true, deadline: null, deadlineReason: null })
    } else if (!someone && call.joined) {
      endCall(io, call.channelId, 'ended')
    }
  }
}

let watching = false

/** A conversa existe e a conta é membro? Devolve a outra pessoa. */
function otherMember(channelId: unknown, accountId: string): string | null {
  if (typeof channelId !== 'string') return null
  const members = dmMembersOf(channelId)
  if (!members?.includes(accountId)) return null
  return members[0] === accountId ? members[1] : members[0]
}

export const callsModule: ServerModule = {
  init(io) {
    ioRef = io
    if (watching) return
    watching = true
    onVoiceRoomsChange(watchRooms)
  },

  socket(io, socket) {
    const me = (): string | undefined => socket.data.user?.accountId

    socket.on('call:invite', (channelId, ack) => {
      if (typeof ack !== 'function') return
      void guard('call:invite', async () => {
        const id = me()
        if (!id) return ack(fail('Não autenticado'))
        const other = otherMember(channelId, id)
        if (!other) return ack(fail('Conversa não encontrada'))
        if (!liveKitConfig) return ack(fail('A voz não está configurada neste servidor'))
        const limited = limiters.call.take(id)
        if (!limited.ok) return ack(fail(`Muitas ligações seguidas. ${retryText(limited.retryAfterMs)}`))
        // bloqueio (de qualquer lado): a mensagem não diz quem bloqueou
        if (!(await allowed(id, 'connect', channelId))) return ack(fail('Não foi possível ligar'))
        if (calls.has(channelId)) return ack(fail('Já há uma chamada nesta conversa'))
        if (inCall(id)) return ack(fail('Você já está em outra chamada'))
        if (inCall(other)) return ack(fail('Essa pessoa está em outra chamada'))
        const call: Call = {
          channelId,
          callerId: id,
          calleeId: other,
          status: 'ringing',
          since: Date.now(),
          deadline: null,
          deadlineReason: null,
          joined: false
        }
        arm(io, call, 'missed')
        emitBoth(io, call)
        ack({ ok: true, call: info(call) })
      })
    })

    socket.on('call:accept', (channelId, ack) => {
      if (typeof ack !== 'function') return
      const id = me()
      const call = typeof channelId === 'string' ? calls.get(channelId) : undefined
      if (!id || !call || call.calleeId !== id || call.status !== 'ringing') {
        return ack(fail('Essa chamada não está tocando'))
      }
      const active: Call = { ...call, status: 'active', since: Date.now() }
      // atendeu e ninguém entrou na sala a tempo: encerra (ex.: o app fechou no meio)
      arm(io, active, 'ended')
      emitBoth(io, active)
      watchRooms(io) // quem ligou já está na sala
      ack({ ok: true, call: info(active) } satisfies CallResult)
    })

    const finish =
      (rule: (call: Call, id: string) => CallEndReason | null, error: string) =>
      (channelId: string, ack: (res: OkResult) => void): void => {
        if (typeof ack !== 'function') return
        const id = me()
        const call = typeof channelId === 'string' ? calls.get(channelId) : undefined
        const reason = id && call ? rule(call, id) : null
        if (!call || !reason) return ack(fail(error))
        endCall(io, call.channelId, reason)
        ack({ ok: true })
      }

    socket.on(
      'call:decline',
      finish((c, id) => (c.calleeId === id && c.status === 'ringing' ? 'declined' : null), 'Essa chamada não está tocando')
    )
    socket.on(
      'call:cancel',
      finish((c, id) => (c.callerId === id && c.status === 'ringing' ? 'cancelled' : null), 'Essa chamada não está tocando')
    )
    socket.on(
      'call:end',
      finish((c, id) => {
        if (c.callerId !== id && c.calleeId !== id) return null
        if (c.status === 'active') return 'ended'
        return c.callerId === id ? 'cancelled' : 'declined'
      }, 'Nenhuma chamada nesta conversa')
    )

    socket.on('call:list', (ack) => {
      if (typeof ack !== 'function') return
      const id = me()
      ack(id ? callsOf(id) : [])
    })

    // Saiu de todas as conexões enquanto tocava: quem ligou desistiu; quem recebe perdeu a chamada.
    socket.on('disconnect', () => {
      const id = me()
      if (!id || stillOnline(socket, id)) return
      for (const call of [...calls.values()]) {
        if (call.status !== 'ringing') continue
        if (call.callerId === id) endCall(io, call.channelId, 'cancelled')
        else if (call.calleeId === id) endCall(io, call.channelId, 'missed')
      }
    })
  }
}

/** A conta tem outra conexão aberta (em qualquer instância)? */
function stillOnline(socket: AppSocket, accountId: string): boolean {
  for (const [socketId, user] of users) if (socketId !== socket.id && user.accountId === accountId) return true
  return false
}
