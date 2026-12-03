/**
 * Tipos e estado compartilhados pelos módulos do servidor.
 *
 * Cada domínio vive em `server/modules/<dominio>.ts` e exporta um `ServerModule`.
 * O `server/index.ts` só registra a lista de módulos.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Server, Socket } from 'socket.io'
import type { ClientToServerEvents, ServerToClientEvents, User } from '../src/shared/types'
import { SharedMap } from './cluster'

export interface SocketData {
  /** conta dona do socket (vem do token, definido no handshake) */
  accountId: string
  /** definido depois do `hello`; handlers que exigem login conferem se existe */
  user?: User
}

export type AppServer = Server<ClientToServerEvents, ServerToClientEvents, Record<string, never>, SocketData>
export type AppSocket = Socket<ClientToServerEvents, ServerToClientEvents, Record<string, never>, SocketData>

export interface ServerModule {
  /** Responde as rotas HTTP do módulo. Devolve true se tratou a requisição. */
  http?: (req: IncomingMessage, res: ServerResponse, path: string) => Promise<boolean>
  /** Registra os handlers de um socket recém-conectado (já autenticado). */
  socket?: (io: AppServer, socket: AppSocket) => void
  /** Roda uma vez no boot, com o banco já aberto (ex.: tarefas periódicas). */
  init?: (io: AppServer) => void | Promise<void>
  /**
   * Limpeza periódica (sessões vencidas, arquivos soltos...). Fora da Vercel o próprio módulo chama com
   * `setInterval`; na Vercel (`scheduledSweeps()`) quem chama é o agendamento `sweep` do `vercel.json`, uma vez por
   * execução, numa instância só (`POST /internal/sweep` em `server/app.ts`).
   */
  sweep?: () => Promise<void>
}

/** As limpezas periódicas vêm do agendamento da Vercel (e não de `setInterval`)? */
export function scheduledSweeps(env: NodeJS.ProcessEnv = process.env): boolean {
  return !!env.VERCEL
}

/**
 * Quem está online: socket.id → usuário (uma conta pode ter várias conexões). Compartilhado entre instâncias
 * (`server/cluster.ts`): é a lista de conexões de todas elas, não só das deste processo. Para falar com uma conexão
 * use `io.to(socketId)`; com todas as de uma conta, `io.to(accountRoom(accountId))` — nunca `io.sockets.sockets`,
 * que só tem as conexões desta instância.
 */
export const users = new SharedMap<User>('users', { scope: 'connection' })

/** Sala do Socket.IO com todas as conexões da conta (entram nela ao conectar, em `server/app.ts`). */
export const accountRoom = (accountId: string): string => `account:${accountId}`

/** Contas online, cada uma uma vez. */
export function onlineAccounts(): string[] {
  return [...new Set([...users.values()].map((u) => u.accountId))]
}

/**
 * Roda um handler async sem deixar um erro virar `unhandledRejection` (que
 * derrubaria o servidor). Uso: `socket.on('x', (p) => void guard('x', async () => { ... }))`.
 */
export async function guard(label: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn()
  } catch (err) {
    console.error(`[${label}]`, err)
  }
}
