# Hospedagem pela internet (A14)

Até a v5 a voz só funcionava na rede local (o LiveKit anunciava o IP da máquina e não havia TURN). Com isto,
uma VPS com Docker e um domínio bastam para o grupo usar de qualquer lugar.

## Peças

| Arquivo | Papel |
|---|---|
| `Dockerfile` | Imagem só do servidor: `node:22-bookworm-slim` (Debian: o `@livekit/rtc-node` do bot de música só tem binário glibc) com ffmpeg e yt-dlp, `npm ci` (com dev: o servidor roda com `tsx`), copia `server/` e `src/shared/`, usuário `node`, volume `/data`, healthcheck em `/` (com `node`, sem wget), `CMD npx tsx server/index.ts`. |
| `.dockerignore` | Fora: `node_modules`, `server/.env`, `server/data`, testes, `src/renderer`/`main`/`preload`, `.git`... |
| `docker-compose.prod.yml` | `server` (atrás do Caddy, `TRUST_PROXY=1`, `DATABASE_URL` = `concord_app`, `DATABASE_MIGRATE_URL` = dono, `LIVEKIT_URL=wss://LIVEKIT_DOMAIN`, `LIVEKIT_API_URL=http://livekit:7880`), `postgres` (não exposto), `pg-backup` (diário, 7 no volume `pg-backups`), `livekit` (`LIVEKIT_KEYS` do `.env`, portas 7881/tcp, 7882/udp, 3478/udp) e `caddy` (80/443). Variáveis obrigatórias com `${X:?defina X no .env}`. |
| `deploy/livekit.yaml` | LiveKit de produção: `use_external_ip: true` (IP público), TCP 7881 + UDP 7882, **TURN** em 3478/udp; sem chave no arquivo (vem do `LIVEKIT_KEYS`). Mesma versão do LiveKit do `docker-compose.yml` de dev. |
| `deploy/Caddyfile` | HTTPS automático: `CONCORD_DOMAIN` → `server:3001` (HTTP + WebSocket), `LIVEKIT_DOMAIN` → `livekit:7880`. |
| `deploy/postgres/02-app-role.sh` | Cria `concord_app` com a senha de `APP_DB_PASSWORD` (privilégio mínimo; o `docker/postgres/init/02-app-role.sql` de dev tem senha fixa). |
| `deploy/.env.example` | Domínios, senhas, `FILES_SIGNING_SECRET`, chave/segredo do LiveKit (≥ 32 caracteres), Google e Spotify (bot de música, `docs/areas/music.md`) opcionais. Vai em `.env` na raiz (ignorado pelo git). |
| `deploy/README.md` | Guia passo a passo para quem vai hospedar, dia a dia (logs, atualizar, backup/restaurar) e problemas comuns. |

## Regras

- **Variável nova no servidor:** se for usada em produção, acrescente no `server` do compose (e no
  `deploy/.env.example` se vier do `.env`). O teste `server/deploy.test.ts` falha se o compose ler uma variável
  que o exemplo não tem.
- Nada de porta do Postgres exposta; publicadas só 80, 443, 7881, 7882/udp e 3478/udp (o teste confere).
- Ao subir a versão do LiveKit, troque nos dois compose (o teste confere que são iguais).
- O app aponta para `https://CONCORD_DOMAIN`; o servidor entrega ao app o `wss://LIVEKIT_DOMAIN` no `voice:join`.

## Servidor na Vercel (em migração, ADR 0019)

O projeto `concord` da Vercel tem dois serviços no `vercel.json` (Vercel Services, beta):

| Serviço | O que é |
|---|---|
| `web` | O renderer como site estático: `ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci`, `npx electron-vite build`, saída `out/renderer`, cache longo em `/assets/*`. |
| `server` | O servidor como Function: entrada `server/vercel.ts` (exporta o `http.Server` de `server/app.ts`, sem `listen`), prefixo `/api`, `maxDuration` 800 s (o WebSocket cai nesse tempo e o app reconecta). O build roda `npm run db:migrate`. |

Rotas: `/api` e `/api/*` vão para `server`; o resto para `web`. No app, o endereço do servidor é
`https://<domínio>/api`; `socketTarget()` (`lib/core.ts`) separa a origem e põe o caminho no `path` do Socket.IO
(`/api/socket.io`), porque o socket.io-client leria o caminho como namespace. `VITE_DEFAULT_SERVER` aceita caminho.

| Peça | Na Vercel | Fora dela (dev, Docker) |
|---|---|---|
| Banco | Neon (Marketplace): `DATABASE_URL` (pooler) nas instâncias, pool de 5; `DATABASE_URL_UNPOOLED` nas migrations | Postgres do compose ou PGlite |
| Migrations | `server/scripts/migrate.ts` no build, só com `VERCEL_ENV=production` (os previews usam o mesmo banco) | ao abrir o banco |
| Arquivos | Vercel Blob privado (`BLOB_STORE_ID` + OIDC da função): `uploads/`, `sounds/`, `avatars/`, `embeds/` (`server/storage/blob.ts`) | disco em `DATA_DIR` |
| Estado entre instâncias | Upstash Redis (`REDIS_URL`) — **a fazer** | memória do processo |
| Voz | LiveKit Cloud (`LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET` nas variáveis do projeto) | LiveKit do compose |

- **Rodar local como na Vercel:** `API_BASE_PATH=/api npm run server` e use `http://localhost:3001/api` no login.
- **Variável nova no servidor:** na Vercel vai em Settings → Environment Variables do projeto (produção e preview).

### Etapas que faltam

1. **Estado no Redis:** adaptador `@socket.io/redis-adapter` e os mapas em memória (`context.ts` `users`,
   `presence.ts`, `voice.ts`, `calls.ts`, `timeouts.ts`, `sounds.ts`, cache de `access.ts`, limites de
   `auth.ts`/`rate-limit.ts`) compartilhados; os laços em `io.sockets.sockets` (14 lugares) rodando em toda instância.
   Até lá, o servidor na Vercel só é correto com uma instância ativa.
2. **Voz sobrevive à reconexão:** o app sai da sala quando o socket cai (`client.ts`, `disconnect`); na Vercel isso
   acontece a cada `maxDuration`.
3. **Limpezas periódicas** (`setInterval` de sessões, status, anexos e prévias) em Vercel Schedules.
4. **Anexos acima de 4,5 MB:** envio direto do app para o Blob (a função recusa corpos maiores).
5. **Bot de música** num Daemon (ffmpeg + yt-dlp), fora da função.

### Não funciona no navegador

Precisa da ponte do Electron: login com Google, pressione para falar, overlay, notificações nativas e selo no ícone,
atualização automática e áudio do Windows ao compartilhar a tela. O navegador pede permissão de microfone e câmera.

## Testes

`server/deploy.test.ts`: serviços do compose, toda variável do compose no `.env` de exemplo, obrigatórias com
mensagem, portas publicadas, `TRUST_PROXY` e usuários do banco, versão do LiveKit igual à de dev, o servidor aceita
os endereços do LiveKit do compose (`readLiveKitConfig`), portas e TURN do `livekit.yaml`, rotas do Caddy, o que a
imagem copia e ignora, script do `concord_app` e o `vercel.json` (serviços, rotas, entrada e migrations no build). `server/app.test.ts`: prefixo `/api`. `server/storage/blob.test.ts`: storage no Blob com o SDK em memória. `src/renderer/src/lib/default-server.test.ts` e `socket-target.test.ts`: endereço com caminho. Não sobe Docker: subir de verdade é o passo a passo do
`deploy/README.md` numa VPS.

## Problemas conhecidos / depuração

| Sintoma | Causa e solução |
|---|---|
| Site da Vercel abre, mas não conecta ("Não foi possível conectar") | Endereço sem o `/api` no fim, servidor em `http://` (conteúdo misto) ou `VITE_DEFAULT_SERVER` errado. O console do navegador mostra o motivo. |
| Deploy do `server` falha no build | `npm run db:migrate` sem acesso ao banco (`DATABASE_URL_UNPOOLED`) ou migration com erro: log do build. |
| Certificado não sai | DNS não aponta para a máquina ou 80/443 fechadas (`logs caddy`). |
| Voz conecta mas sem áudio | Portas de mídia fechadas (7881/tcp, 7882/udp, 3478/udp) ou o provedor bloqueia UDP (o TCP 7881 é o plano B). `logs livekit`. |
| Servidor reinicia em loop | Falta variável (`logs server`) ou o Postgres ainda não ficou `healthy`. |
| Pendente | TURN com TLS na 443 (redes que só deixam HTTPS passar), imagem publicada no registry pelo CI e backup para fora da máquina (S3/R2). |
