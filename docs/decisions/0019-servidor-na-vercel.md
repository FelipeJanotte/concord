# 0019 — Servidor na Vercel (Functions + Neon + Blob + Upstash)

- **Data:** 2026-12-03
- **Situação:** aceita (migração em andamento: etapas em `docs/areas/deploy.md`, "Servidor na Vercel")

## Contexto
O site (renderer) já estava na Vercel e o servidor só rodava em VPS com Docker (A14). A ideia é deixar tudo num
lugar só, sem máquina para manter. O servidor foi escrito como **um processo único e sempre ligado**: guarda em
memória quem está online, as salas de voz, chamadas, timeouts e caches de permissão; grava arquivos em disco; e
cada módulo emite percorrendo os sockets do próprio processo (`io.sockets.sockets`).

Na Vercel o servidor vira uma Function: várias instâncias ao mesmo tempo, disco temporário, e o WebSocket cai
quando a função chega ao tempo máximo (300 s no Hobby, até 800 s no Pro; o app reconecta).

## Decisão
O servidor roda como serviço `server` do `vercel.json` (entrada `server/vercel.ts`, em `/api`), com Postgres no
Neon, arquivos no Vercel Blob e o estado compartilhado entre instâncias no Upstash Redis (adaptador do
Socket.IO); a voz vai para o LiveKit Cloud. O Docker continua funcionando igual (mesmo código).

## Alternativas descartadas
| Opção | Por que não |
|---|---|
| Só o site na Vercel e o servidor em VPS/Railway/Fly com o Dockerfile | Funciona sem mudar código, mas continua havendo uma máquina para manter; foi a alternativa recomendada e o dono preferiu tudo na Vercel. |
| Docker Compose na Vercel | A Vercel não roda contêineres sempre ligados; o Dockerfile só vira imagem de função ou Daemon (sem tráfego de entrada). |
| LiveKit na própria Vercel | Precisa de portas UDP e de um processo de mídia sempre ligado. |
| Uma instância só do servidor | A Vercel escala as funções sozinha; não há como fixar uma instância. |

## Consequências
- Cada instância abre o banco na primeira requisição e não migra: as migrations rodam no build (`npm run db:migrate`),
  só no deploy de produção (os previews usam o mesmo banco).
- Envio de anexo passa pela função: na Vercel o corpo da requisição tem limite de 4,5 MB (o app permite 25 MB) até
  o envio ir direto do app para o Blob.
- Estado em memória vira `SharedMap`/`SharedSet` (`server/cluster.ts`), replicado por Redis com consistência
  eventual; emissões vão por sala (`account:<id>`, `socket.id`) em vez de `io.sockets.sockets`. Sem `REDIS_URL` tudo
  segue como um processo só, então Docker e testes não mudam.
- A queda do WebSocket a cada `maxDuration` vira um corte de um ou dois segundos na voz: o app volta sozinho.
- Limpezas periódicas saem do `setInterval` para um agendamento da Vercel com `CRON_SECRET`.
- O bot de música (ffmpeg + yt-dlp, áudio por horas) não roda numa função; fica para um Daemon.
