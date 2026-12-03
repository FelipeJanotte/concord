import { timeoutMessage, type MemberTimeout } from '../../src/shared/types'
import { once, SharedMap } from '../cluster'
import { guard, type AppServer, type ServerModule } from '../context'
import { listServerTimeouts, setServerTimeout } from '../repo/moderation'

/**
 * conta → até quando está de castigo (ms). Compartilhado entre instâncias (`server/cluster.ts`); o timer do fim é
 * local, e cada instância arma o seu. Quando vence, `once` escolhe uma só para gravar e avisar.
 */
const timeouts = new SharedMap<number>('moderation:timeouts', { scope: 'global' })
const timers = new Map<string, NodeJS.Timeout>()
const listeners = new Set<(io: AppServer) => void>()
let ioRef: AppServer | null = null

export function onTimeoutsChange(fn: (io: AppServer) => void): void {
  listeners.add(fn)
}

export function isTimedOut(accountId: string): boolean {
  return timeouts.has(accountId)
}

export function timeoutRefusal(accountId: string): string | null {
  const until = timeouts.get(accountId)
  return until === undefined ? null : timeoutMessage(until, Date.now())
}

export function activeTimeouts(): MemberTimeout[] {
  return [...timeouts].map(([accountId, until]) => ({ accountId, until }))
}

/** (Re)arma o timer local do fim do castigo conforme o mapa. */
function schedule(io: AppServer, accountId: string): void {
  clearTimeout(timers.get(accountId))
  timers.delete(accountId)
  const until = timeouts.get(accountId)
  if (until === undefined) return
  const timer = setTimeout(
    () =>
      void guard('moderation:timeout-end', async () => {
        // trocado ou tirado enquanto esperava; ou outra instância já cuidou
        if (timeouts.get(accountId) !== until || !(await once(`timeout-end:${accountId}:${until}`))) return
        await setTimedOut(io, accountId, null)
      }),
    Math.max(0, until - Date.now())
  )
  timer.unref()
  timers.set(accountId, timer)
}

timeouts.onRemoteChange((accountId) => {
  if (ioRef) schedule(ioRef, accountId)
})

export async function setTimedOut(io: AppServer, accountId: string, until: number | null, timedOutBy: string | null = null): Promise<void> {
  await setServerTimeout(accountId, until, timedOutBy)
  if (until === null) timeouts.delete(accountId)
  else timeouts.set(accountId, until)
  schedule(io, accountId)
  io.emit('moderation:timeout-changed', { accountId, until })
  for (const fn of listeners) fn(io)
}

export const timeoutsModule: ServerModule = {
  async init(io) {
    ioRef = io
    const valid = new Map<string, number>()
    for (const { accountId, until } of await listServerTimeouts()) {
      if (until <= Date.now()) await setServerTimeout(accountId, null)
      else valid.set(accountId, until)
    }
    // o banco manda: tira o que não está lá, põe o que falta
    for (const accountId of [...timeouts.keys()]) if (!valid.has(accountId)) timeouts.delete(accountId)
    for (const [accountId, until] of valid) if (timeouts.get(accountId) !== until) timeouts.set(accountId, until)
    for (const accountId of new Set([...timers.keys(), ...timeouts.keys()])) schedule(io, accountId)
  },

  socket(_io, socket) {
    socket.on('moderation:timeouts', (ack) => {
      if (typeof ack !== 'function') return
      ack(socket.data.user ? activeTimeouts() : [])
    })
  }
}
