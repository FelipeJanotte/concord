/**
 * Servidor do Concord: contas (HTTP), canais e mensagens, lista de usuários
 * online e salas de voz (o áudio e a tela passam pelo LiveKit; aqui só sai o
 * token de acesso e a lista de quem está em cada sala).
 *
 *   npm run server          (com recarregamento automático)
 *   PORT=4000 npm run server
 *
 * Este arquivo só abre a porta. A montagem (HTTP, Socket.IO e a lista de módulos) fica em `server/app.ts`; a lógica
 * de cada domínio, em `server/modules/<dominio>.ts`; o acesso a dados, em `server/repo/`. Na Vercel a entrada é
 * `server/vercel.ts`.
 */
import './env'
import { networkInterfaces } from 'node:os'
import { createConcordApp } from './app'
import { GOOGLE_CLIENT_ID } from './auth'
import { closeDatabase, describeDatabase } from './db/client'
import { liveKitConfig } from './livekit'

const PORT = Number(process.env.PORT ?? 3001)
const { httpServer, io, start } = createConcordApp({ basePath: process.env.API_BASE_PATH })

async function main(): Promise<void> {
  await start()
  await new Promise<void>((resolve) => httpServer.listen(PORT, resolve))
  console.log(`\nConcord server rodando na porta ${PORT}`)
  console.log(`  Local:  http://localhost:${PORT}`)
  for (const list of Object.values(networkInterfaces())) {
    for (const iface of list ?? []) {
      if (iface.family === 'IPv4' && !iface.internal) console.log(`  Rede:   http://${iface.address}:${PORT}`)
    }
  }
  console.log(`  Banco: ${describeDatabase()}`)
  console.log(`  Voz (LiveKit): ${liveKitConfig ? liveKitConfig.url : 'desativada (configure LIVEKIT_* em server/.env)'}`)
  console.log(`  Login com Google: ${GOOGLE_CLIENT_ID ? 'ativado' : 'desativado (configure server/.env)'}`)
  console.log('')
}

let stopping = false
async function shutdown(signal: string): Promise<void> {
  if (stopping) return
  stopping = true
  console.log(`\n[${signal}] encerrando...`)
  io.close()
  await closeDatabase().catch((err) => console.error('[banco] erro ao fechar:', err))
  process.exit(0)
}
process.on('SIGINT', () => void shutdown('SIGINT'))
process.on('SIGTERM', () => void shutdown('SIGTERM'))

main().catch(async (err) => {
  console.error('[inicialização] falhou:', err)
  await closeDatabase().catch(() => {})
  process.exit(1)
})
