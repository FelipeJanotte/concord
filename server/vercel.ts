/**
 * Entrada do servidor na Vercel (serviço `server` do `vercel.json`). A função recebe o `http.Server` e atende HTTP e
 * WebSocket (Socket.IO) por ele; não há `listen`. O servidor divide o domínio com o site, então tudo dele fica em
 * `/api` (o app usa `https://<domínio>/api` como endereço do servidor).
 *
 * Cada instância abre o banco e inicia os módulos na primeira requisição (`start`). Rodar local como na Vercel:
 * `API_BASE_PATH=/api npm run server`.
 */
import './env'
import { createConcordApp } from './app'

const app = createConcordApp({ basePath: process.env.API_BASE_PATH ?? '/api' })
void app.start().catch((err) => console.error('[inicialização] falhou:', err))

export default app.httpServer
