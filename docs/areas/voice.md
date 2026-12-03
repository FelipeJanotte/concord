# Voz

Fluxo: o app pede para entrar (`voice:join`), o servidor do Concord valida e devolve `{ url, token }`, e o app
conecta direto no **LiveKit** (SFU self-hosted, sobe com `docker compose up -d`). Cada pessoa tem **uma** conexão
com o LiveKit, que repassa o áudio para os outros. Sem o LiveKit rodando, ninguém entra na voz.

## Servidor (LiveKit) — `server/livekit.ts` + `server/modules/voice.ts`

O áudio (e a tela, na B3) passa pelo LiveKit, um SFU self-hosted que roda pelo `docker compose` (ver
`docs/areas/dev-workflow.md`). O servidor do Concord não toca na mídia; ele:

1. **Valida e emite o token.** `voice:join {channelId, muted, deafened}` exige `hello`, LiveKit configurado, um
   canal de voz existente e as permissões do canal (v2, `docs/areas/permissions.md`): sem `view` responde "Canal de
   voz não encontrado" (não revela sala privada), sem `connect` "Você não tem permissão para entrar nesta sala".
   O ack é `{ ok: true, url, token, canSpeak, canShare }` (`JoinVoiceResult` = `VoiceCredentials` +
   `VoicePermissions` em `shared/types/voice.ts`). O JWT (`createVoiceCredentials`) vale **60 s** (só para
   conectar; depois o LiveKit renova a sessão — curto para quem foi tirado não voltar com um token guardado) e
   libera **uma sala** (`room` = id do canal) com:
   - identidade = `User.id` (= `socket.id`; duas conexões da mesma conta não se derrubam no LiveKit);
   - `name` = `nome#tag` e atributo `accountId`;
   - `canPublishSources` (`publishSources`) = microfone se `canSpeak`, tela e áudio da tela se `canShare`
     (câmera bloqueada); `canPublish` = tem alguma fonte; `canPublishData` = false; sem `roomAdmin`/`roomCreate`/`roomList`.
2. **Mantém o estado.** O mapa `voice` (socket.id → `VoiceState`) continua sendo a fonte da lista de quem está em
   cada sala; cada conexão recebe `voice:state` **só das salas que pode ver** (`voiceStatesFor`) ao entrar, sair,
   trocar de sala, em `voice:update` e em `voice:sharing` (indicador "ao vivo"; entrar ou trocar de sala zera
   `sharing`). Sem `speak`, a pessoa fica sempre `muted: true` (mesmo mandando `voice:update`); sem `share`,
   `voice:sharing true` é ignorado.
3. **Tira da sala no LiveKit** quando a pessoa sai pelo Concord (`voice:leave`, `disconnect`, troca de sala):
   `kickFromRoom` → `RoomService.RemoveParticipant`. Canal apagado → `closeRoom` → `DeleteRoom` (sempre, mesmo se
   a lista estiver vazia: pode haver alguém no LiveKit que ela não conhece). Sem isso, um cliente modificado
   continuaria ouvindo depois de "sair". Erros `not_found` são ignorados; outros só geram log
   (`[livekit] ... falhou`), nunca derrubam o handler.
4. **Reaplica permissões ao vivo** (`applyVoiceAccess`, chamado pela v2 a cada mudança de cargos/regras): quem
   perdeu `connect` sai (e é removido do LiveKit); quem perdeu/ganhou `speak` ou `share` tem as permissões trocadas
   no LiveKit (`updateVoicePermissions` → `RoomService.UpdateParticipant`, conjunto completo, só quando muda).

5. **Chamada numa conversa privada (v3, servidor da B8).** O `voice:join` também aceita um canal `dm` (sala LiveKit =
   id da conversa). Nele, cargos e regras não valem: só os dois membros entram (`allowed`, que usa os membros da DM),
   e só se ninguém tiver bloqueado o outro. O bloqueio responde "Não foi possível entrar na chamada", sem dizer quem
   bloqueou. Para quem não é membro, inclusive a dona, a resposta é "Canal de voz não encontrado". As permissões de
   falar e compartilhar vêm de `voicePermissionsIn`; o `voice:state` da sala vai só para os membros (`seesRoom`).
   O `applyVoiceAccess` ignora DMs. Quando alguém bloqueia, o `friend:block` chama `leaveDmVoice`, que tira os dois
   da sala e do LiveKit. Canal de texto continua sem voz.
   O "telefone" (tocar, atender, desligar) é o `server/modules/calls.ts` (B8, `docs/areas/calls.md`): ele usa
   `onVoiceRoomsChange` (aviso depois de toda mudança nas salas, junto com o `voice:state`) para encerrar a chamada
   quando os dois saem da sala. No app, `joinVoice` com um canal `dm` não troca a tela (fica na conversa).

Não existe mais `voice:signal`, `voice:peer-left` nem `peers` no ack.

Configuração (`server/.env`, valores de dev em `server/.env.example`):

| Variável | Para quê |
|---|---|
| `LIVEKIT_URL` | endereço `ws://`/`wss://` que o **app** usa (vai no ack). Para a rede local, use o IP da máquina. |
| `LIVEKIT_API_KEY` / `LIVEKIT_API_SECRET` | mesmos de `livekit.yaml` (`keys:`). O segredo precisa de 32+ caracteres. |
| `LIVEKIT_API_URL` (opcional) | endereço que o **servidor** usa para a API. Padrão: `LIVEKIT_URL` com `ws`→`http`. |

Sem as três primeiras, o servidor sobe com `Voz (LiveKit): desativada` e `voice:join` responde
"A voz não está configurada neste servidor".

Testes: `server/livekit.test.ts` (config e token) e `server/tests/voice.test.ts` (integração com o LiveKit falso
de `server/tests/fake-livekit.ts`, que registra as chamadas `RemoveParticipant`/`DeleteRoom`/`UpdateParticipant`;
o token é conferido com `TokenVerifier`). Permissões na voz (token sem microfone/tela, atualização ao vivo, saída
ao perder `connect`): `server/tests/permissions.test.ts`. Chamada em DM (membros, quem é de fora, bloqueio, cargos
não afetam): `server/tests/voice-dm.test.ts`. Para um teste novo com voz:
`TestServer.start({ env: liveKitEnv(await livekit.start()) })` e crie as salas com `server.createChannel(nome, 'voice')`
(só a dona cria canal).

## Cliente (`livekit-client`) — `src/renderer/src/lib/voice.ts`

Classe `VoiceClient`, exportada como `voice`, chamada por `joinVoice`, `leaveVoice`, `toggleMute` e `toggleDeafen`
em `lib/actions/voice.ts` (reexportados por `lib/client.ts`). A API pública (`join`, `leave`, `setMuted`,
`setDeafened`, `teardown`, `setSocket`) é a mesma da antiga malha P2P, então a interface não mudou.

```
clica na sala ─► createLocalAudioTrack(echoCancellation/noiseSuppression/autoGainControl)
                 (falhou? entra só para ouvir e devolve micError)
              ─► emitWithAck('voice:join', {channelId, muted, deafened}) ─► { url, token }
              ─► new Room(...).connect(url, token, { autoSubscribe: false })
              ─► assina as faixas de quem já está na sala (menos tela; ver "Assinatura sob demanda")
              ─► publishTrack(mic, { source: Microphone })  +  room.startAudio()
```

- **Assinatura sob demanda (B29):** a sala conecta com `autoSubscribe: false` e o `VoiceClient` decide o que assinar,
  publicação por publicação (`RemoteTrackPublication.setSubscribed`, em `applySubscription`): tudo que **não** é tela
  (microfone, câmera, bot de música) é assinado sempre; tela (`ScreenShare`) e áudio da tela (`ScreenShareAudio`)
  só quando o id de conexão de quem compartilha está em `watchedScreens`. Vale em três momentos: logo depois do
  `connect` (percorre `room.remoteParticipants`, porque o LiveKit não repassa `TrackPublished` de quem já estava na
  sala antes de conectar), a cada `RoomEvent.TrackPublished` (quem entra depois ou publica depois) e a cada
  `setWatchedScreens` (só as publicações de tela; microfone e câmera não recebem chamada nova). Só chama
  `setSubscribed` quando `pub.isDesired` difere do desejado.
  Por que `autoSubscribe: false` e não `true` + desassinar a tela no `TrackPublished`: com `true` o servidor já
  assina e manda vídeo antes do app desassinar (pico de banda a cada tela nova), e quem já estava compartilhando ao
  entrar chegaria assinado. O custo é ter de assinar o resto à mão: esquecer um caminho deixaria alguém mudo, por isso
  os testes cobrem quem já estava, quem publica depois e a troca da lista.

- **Áudio dos outros:** `TrackSubscribed` (só `Track.Kind.Audio`; vídeo/tela fica para a B3) → `track.attach()`
  cria o `<audio>`, que fica mudo: com `webAudioMix: true` na `Room` o som sai pelo `AudioContext` do LiveKit (um
  `GainNode` por faixa, que deixa o volume passar de 100%; ADR 0018). `TrackUnsubscribed` → `detach()` + `remove()`.
- **Mute:** `mic.mute()` / `unmute()` (o LiveKit para de enviar e avisa os outros).
- **Deafen:** `setVolume(0)` em todas as faixas de áudio (`applyVolume`), inclusive as de quem chega depois. Na UI, deafen também
  silencia o microfone (`applyAudio` em `lib/actions/voice.ts`).
- O estado de mute/deafen vai para o servidor em `voice:join` (inicial) e `voice:update`; todos recebem por
  `voice:state`, que mostra os ícones vermelhos.
- **Quem está falando:** medido no app (B23, seção "Borda de quem fala" abaixo). `publishSpeaking()` filtra a
  própria pessoa quando está silenciada e os outros quando está em deafen, e só atualiza `store.speaking`
  quando o conjunto muda.
- **Troca de sala:** a Room atual só fecha **depois** que o servidor aceita a nova (`teardown()` vem depois do ack do
  `voice:join`). Troca recusada (canal apagado, sem permissão, voz desligada): o `join` lança o erro, libera o
  microfone aberto para a sala nova e a pessoa continua na antiga, com áudio; o servidor também a mantém lá. O
  servidor troca de sala sozinho no `voice:join` aceito, sem precisar de `voice:leave`.
  Ao aceitar, o servidor **tira a pessoa da sala antiga no LiveKit** (`RemoveParticipant`), e o aviso pode chegar
  antes da resposta. Por isso, do envio do `voice:join` até fechar a antiga, o `Disconnected` dela é esperado
  (`switchingFrom`): não vira "Você foi removido" nem manda `voice:leave` (que tiraria a pessoa da sala nova). Só se a
  troca for **recusada** e a antiga tiver caído nesse meio-tempo, aí é tratado como queda (`endSwitch`). Testes: bloco
  "bug: trocar de sala" em `lib/voice.test.ts`.
- **Falha ao conectar no LiveKit** (depois do ack): emite `voice:leave` (o servidor já tinha colocado a pessoa na
  lista) e lança "Não foi possível conectar ao servidor de voz..."; o `joinVoice` vê `voice.inRoom === false` e zera
  o estado (`OUT_OF_VOICE`), inclusive quando era uma troca de sala. Enquanto o `connect` não termina, um
  `RoomEvent.Disconnected` **não** vira "queda" (`connecting`): quem trata é o `join`, com a mensagem certa.
- **Entrada interrompida:** se a pessoa sair, trocar de sala ou o socket do Concord cair enquanto o LiveKit conecta,
  o `join` devolve `{ cancelled: true }` (sem erro) e o `joinVoice` **não** grava `myVoiceChannelId` (antes a UI
  mostrava a pessoa na sala sem áudio). Testes: bloco "revisão do #9" em `lib/voice.test.ts` e
  `lib/actions/voice-join.test.ts`.
- **Socket do Concord caiu e voltou:** a queda ainda fecha a sala (`voice.teardown()` no `disconnect`, e o servidor
  tira a conexão antiga da lista e do LiveKit), mas o `client.ts` lembra a sala (`rejoinAfterReconnect`) e chama
  `joinVoice(sala, { show: false })` logo depois do `hello`: a pessoa volta sozinha, com corte de um ou dois
  segundos. Na Vercel isso acontece a cada `maxDuration` do servidor (`docs/areas/deploy.md`). Logout esquece a
  sala. Testes: "caiu estando numa sala de voz" em `lib/client-session.test.ts`.
- **Queda não pedida** (`RoomEvent.Disconnected` com a Room ainda ativa: removido pelo servidor, sala encerrada,
  LiveKit fora do ar): sai, avisa o servidor e chama `voice.onUnexpectedDisconnect(mensagem)`, que em
  `lib/actions/voice.ts` limpa a store e mostra o toast. `teardown()` remove os listeners antes de desconectar,
  então sair por conta própria não dispara esse aviso.
- **Queda do socket do Concord:** `lib/client.ts` chama `voice.teardown()` (sem avisar o servidor).
- Dependências injetáveis (`new VoiceClient({ createRoom, createMicTrack })`): os testes em
  `lib/voice.test.ts` usam Room, microfone e faixas falsos.

## Borda de quem fala (B23)

O anel de "está falando" usa a **cor de destaque do tema** (`ring-primary`, que segue `ThemeConfig.accent` por
`deriveTokens`) no avatar (`UserAvatar`), no quadro da grade (`ParticipantTile` em `VoiceGrid`) e no overlay
(`OverlayApp`, que recebe o tema ao vivo). O verde (`ring-success`) ficou só para o efeito sonoro tocando.

**Por que medir no app:** antes vinha do `ActiveSpeakersChanged` do LiveKit, que decide no servidor com um limiar
próprio: voz baixa que todo mundo ouvia não acendia a borda. Agora a regra é **se eu ouço a pessoa, a borda acende**.

| Peça | Papel |
|---|---|
| `lib/speaking/speaking.ts` | Pura `nextSpeaking(estado, nívelDb, ms)`: acende em `SPEAKING_ON_DB` (-50 dBFS), entre -50 e `SPEAKING_OFF_DB` (-56) mantém como estava (histerese), abaixo de -56 segura aceso por `SPEAKING_HOLD_MS` (300 ms) e só então apaga (sem piscar entre palavras). |
| `lib/speaking/detector.ts` | `SpeakingDetector`: um `AnalyserNode` por voz num `AudioContext` próprio (só mede, não toca nada), lido a cada `SPEAKING_TICK_MS` (50 ms) com `rmsDb` (de `lib/leveler/level.ts`). `watch(id, trackOf)` recebe uma função que devolve a faixa atual: se a faixa trocou (microfone trocado, filtro de ruído ligado/desligado, `restartTrack`), o detector solta a antiga e mede a nova; sem faixa = silêncio. `onChange` só quando o conjunto muda; `unwatch` apaga na hora. |
| `lib/voice.ts` | Cria o detector na entrada: `watch` do meu microfone (`this.mic?.mediaStreamTrack`, que é a faixa já processada pelo filtro de ruído/volume) e do microfone de cada pessoa no `TrackSubscribed` (bot de música incluído; áudio da tela não conta); `unwatch` no `TrackUnsubscribed`; `destroy` no `teardown`. |
| `src/main/index.ts` | `backgroundThrottling: false` na janela principal: sem isso o Chromium segura os timers em 1 vez por segundo com a janela escondida (jogo na frente) e a borda do overlay atrasaria. |

**Testes:** `lib/speaking/speaking.test.ts` (limiares, histerese, espera, voltar a falar), `lib/speaking/detector.test.ts`
(AudioContext falso: acender/apagar, faixa trocada, sem faixa, `unwatch`, não avisar à toa, `destroy`),
`lib/voice.test.ts` (bloco "quem está falando": meu microfone e o dos outros vigiados, bot sim e tela não, sair
desliga, filtros de mute/deafen), `components/speaking-ring.test.tsx` e `overlay/overlay.test.tsx` (cor do anel).
**À mão:** duas contas na sala, falar baixo e a borda acende na cor do tema; trocar o tema muda a cor (também no
overlay); silêncio apaga sem piscar.

**Problemas conhecidos:** os limiares são o ponto de partida do roadmap; microfone sem filtro de ruído num ambiente
barulhento (ventilador perto) pode passar de -50 dBFS e manter a própria borda acesa. Ajustar medindo com voz real.

## Permissões de voz no app (v2)

O servidor decide `canSpeak` (`speak`) e `canShare` (`share`) e o token do LiveKit já sai com elas (seção do
servidor acima). O app acompanha:

- **Entrar sem `speak`:** o `join` lê `canSpeak`/`canShare` do ack (ausentes = `true`, servidor antigo) e, sem
  `speak`, descarta o microfone antes de conectar. Publicar mesmo assim faria o `livekit-client` lançar
  `PublishTrackError ... insufficient permissions (403)` e a entrada falharia. A pessoa entra **só ouvindo**:
  `store.voiceCanSpeak = false`, aviso "Você não tem permissão para falar nesta sala: entrou só para ouvir.", botão de
  microfone cortado e que só avisa (o deafen ainda pode ser tirado). O `voice:update` sempre vai com `muted: true`.
- **Sem `share`:** `store.voiceCanShare = false`, o botão "Compartilhar a tela" some e o `toggleScreenShare` só avisa.
- **Mudança com a pessoa na sala:** o servidor troca as permissões no LiveKit (`UpdateParticipant`), e o app recebe
  `RoomEvent.ParticipantPermissionsChanged` (só o da própria conexão conta). `permissionsFrom`
  (`lib/voice-permissions.ts`) aplica a mesma regra do `hasPermissionsToPublish` do `livekit-client`: precisa de
  `canPublish` e a fonte na lista; lista vazia = qualquer fonte; `MICROPHONE` = 2 e `SCREEN_SHARE` = 3 no protocolo.
  Ao **perder `speak`**: despublica e libera o microfone. Ao **recuperar**: abre o microfone de novo (mudo se estava
  mudo), liga a supressão de ruído e publica. O `voice.onPermissionsChange` atualiza a store, avisa a pessoa e reenvia
  o `voice:update` (o servidor mantém silenciado quem não pode falar). Ao **perder `share`** compartilhando: o LiveKit
  despublica a tela, e o "ao vivo" é desligado.
- **Saída forçada** (`voice:state` sem a própria conexão, ex.: perdeu `connect`): sai localmente, zera o estado e toca
  o som de saída (B16).
- **Silenciado por um moderador (B6):** o servidor trata como perder `speak` (mesmo caminho acima); o
  `VoiceState.serverMuted` troca os avisos por "Um moderador silenciou você nas salas de voz." e mostra o escudo
  vermelho. Expulsão da voz chega como `moderation:kicked` antes do `voice:state`. Detalhes na `docs/areas/moderation.md`.
- **Testes:** `lib/voice-permissions.test.ts`, `lib/voice.test.ts` (bloco "permissões de voz (v2)"),
  `lib/actions/voice-permissions.test.ts` e `components/VoiceView.test.tsx`.

## Compartilhar a tela (B3)

```
botão "Compartilhar a tela" (VoiceView) ─► toggleScreenShare()
  Electron:  abre o ScreenPicker ─► window.api.screen.getSources() ─► IPC screen-sources (desktopCapturer)
             escolhe ─► startScreenShare(id, áudio) ─► IPC screen-select (guarda a escolha no main, 15 s)
  navegador: (npm run dev em localhost:5173) o próprio navegador pergunta
  ─► voice.startScreenShare(áudio) ─► localParticipant.setScreenShareEnabled(true, {...})
  ─► getDisplayMedia ─► setDisplayMediaRequestHandler entrega a fonte escolhida (sem escolha: recusa)
  ─► emit('voice:sharing', true)  ─► todos veem "ao vivo" na sidebar e no tile
```

- **Main** (`src/main/screen-share.ts`): `createScreenShareController` (testável sem Electron) só aceita ids da
  última listagem; a escolha vale para **um** `getDisplayMedia` e expira em 15 s. Áudio = `'loopback'` (só Windows;
  `window.api.screen.canShareAudio`). O loopback captura **todo** o áudio do PC, inclusive a voz dos outros que o
  Concord toca: quem assiste pode ouvir eco. Por isso o áudio vem desmarcado.
- **Captura:** escolhida pela pessoa (A21, ver "Qualidade e FPS da tela" abaixo); padrão 1080p a 15 fps com
  `contentHint: 'detail'` (texto legível). O token já libera `screen_share` e `screen_share_audio`.
- **Receber:** `store.screens` (ids de conexão) = quem tem tela **publicada**, assinada ou não (B29): entra no
  `TrackPublished` com `source === ScreenShare` (ou na varredura depois do `connect`) e sai no `TrackUnpublished`; a
  própria tela entra como prévia via `LocalTrackPublished`. A faixa (`TrackSubscribed`) só chega para as telas
  assistidas e fica no mapa interno `screens`; desassinar (`TrackUnsubscribed`) tira a faixa, mas a tela continua em
  `store.screens`. O áudio da tela (`ScreenShareAudio`) toca como os
  outros áudios (respeita deafen e o volume de saída), mas com **volume próprio por pessoa**, separado da voz dela
  (ver "Volume do áudio da tela" abaixo). O `ScreenVideo` (exportado de `ScreenTile.tsx` para a miniatura da A22 reusar) liga a faixa num `<video muted>` com `attachScreen(userId, el)` (de `@/lib/client`). Como a assinatura vem depois do
  clique, o `<video>` monta antes da faixa chegar: `attachScreen` guarda o elemento (`screenViews`) e o `VoiceClient`
  liga a faixa nele quando ela chega (e desliga quando é desassinada); a função devolvida tira o elemento.
- **Parar:** botão de novo (`stopScreenShare`) ou pelo sistema (janela fechada): `LocalTrackUnpublished` chama
  `voice.onScreenShareEnded`, que desliga `sharing` e avisa o servidor uma vez só.
- **Assistir é opcional** (`components/voice/VoiceGrid.tsx` + `ScreenTile.tsx` + `lib/featured-screens.ts`): ninguém
  entra assistindo sozinho. Quando alguém compartilha, os outros veem na grade um card da tela (`ScreenTile`, B29:
  **sem vídeo**, botão do ui-sdk com o avatar de quem compartilha, "Tela de Ana", "Ao vivo" e "Assistir tela"; nome
  acessível "Assistir: Tela de Ana") e no quadro da pessoa o botão "Assistir". Só o `ScreenPane` do destaque tem
  `<video>`: a faixa é assinada quando a tela entra no destaque e desassinada quando sai ("Parar de assistir", tirar
  pelo seletor ou sair da tela da sala), voltando ao card. Clicar assiste: a tela vai para o
  destaque (`ScreenStage`) e a pessoa passa a contar como espectadora. Podem ficar **várias telas em destaque ao
  mesmo tempo**. `featuredScreens(telas, escolhidas)` devolve as escolhidas que ainda estão ao vivo, em ordem (sem
  escolha: `[]`, nem a própria); o `VoiceGrid` corrige `chosen` quando uma delas acaba, então a tela que volta não
  entra assistindo de novo. `toggleFeatured` põe no fim/tira do destaque (a última também sai: para de assistir) e
  `moveScreen(ordem, arrastada, destino)` leva a arrastada para o lugar do destino.
  - `ScreenStage` (destaque, prop `featured`): barra de cima **sempre à vista** com "Ao vivo", "Assistindo: Tela de
    Ana e Tela de Bia" (`Intl.ListFormat` pt-BR), o seletor "Telas ao vivo" (um botão por tela, com mais de uma;
    clicar **põe ou tira do destaque**, `aria-pressed` nas que estão), "Parar de assistir" (`EyeOff`, volta para a
    grade com os cards; some em tela cheia) e "Tela cheia". Cada tela em destaque é um `ScreenPane`
    (`data-screen-pane`) com o próprio `<video>`, todos dividindo o espaço (`flex-1`).
  - A **própria tela** também tem card ("Sua tela"): clicar abre a prévia no destaque, mas ela não conta como
    espectador e nunca vai para o destaque sozinha.
  - **Organizar** (com 2 ou mais em destaque): arrastar uma tela sobre outra muda a ordem (HTML5 drag and drop; o id
    arrastado fica num `ref` do `ScreenStage`, sem `dataTransfer`; vale em qualquer arranjo, grade incluída) e um botão
    só alterna o arranjo em ciclo lado a lado → empilhadas → grade (`nextArrangement`), com o nome e o ícone do
    **próximo**: "Empilhar as telas" (`Rows2`), "Pôr as telas em grade" (`LayoutGrid`), "Pôr as telas lado a lado"
    (`Columns2`); `data-arrangement` = `side-by-side`|`stacked`|`grid`.
  - **Arranjo padrão** (B30, `defaultArrangement`/`stageArrangement` em `lib/featured-screens.ts`): sem escolha da
    pessoa, 1–2 telas ficam lado a lado e **3 ou mais em grade**; depois que ela escolhe pelo botão, a escolha vale
    mesmo quando entra ou sai tela. Na **grade** (`StageArea` no `ScreenTile.tsx`) as telas ficam centralizadas
    (`justify-center` + `align-content: safe center`), em 16:9, com colunas e largura de `bestTileLayout` sobre a área
    medida por `useElementSize` (espaço de 4 px; `data-columns` e `--tile-w`); sem espaço, rola na vertical.
    Cada tela mostra o nome embaixo. A ordem é local do `VoiceGrid` e o arranjo, do `ScreenStage` (não salvos;
    parar de assistir volta ao padrão).
  - **Pendente (B30):** o botão "Abrir miniatura" na barra do `ScreenStage`, chamando `openScreenPip` (de
    `@/lib/client`, já existe com a A22).
  - Embaixo, a fileira "Membros da chamada" (`role="group"`), **centralizada**, com os cards das
    telas que não estão em destaque (`ScreenTile`, clicar = assistir **só** essa) e os participantes. A centralização usa `ml-auto` no primeiro e
    `mr-auto` no último filho (não `justify-center`, que cortaria o começo quando a fileira rola de lado).
  - "Esconder membros"/"Mostrar membros" (ícones `UserX`/`Users`, `aria-pressed`, ao lado de "Parar de assistir"; some em
    tela cheia): esconde/mostra essa fileira para a tela ganhar espaço. Props `membersHidden`/`onToggleMembers` do
    `ScreenStage`; o estado (`membersHidden`) é local do `VoiceGrid`, não salvo. Na grade todos aparecem sempre.
  - No quadro de quem compartilha, o "Ao vivo" vira o botão "Assistir" (só essa) quando a tela dela já chegou (e
    não está em destaque).
  - **Volume do áudio da tela** (`components/voice/ScreenAudioControl.tsx`, na barra do `ScreenStage`): para cada
    tela em destaque de **outra pessoa** que tem áudio, o botão "Silenciar a tela de Ana"/"Ativar o som da tela de
    Ana" (`aria-pressed`) e o controle "Volume da tela de Ana" (0–100%, passo 5%). Quem tem áudio na tela vem de
    `store.screenAudio` (ids de conexão, publicado pelo `VoiceClient`, limpo ao sair da sala); a própria tela não
    ganha controle. Só para mim e por **conta**: `setScreenVolume`/`setScreenMuted` (ver B4), sem mexer no volume
    nem no silêncio da voz da pessoa (e vice-versa). Silenciar guarda o volume ajustado; tirar o silêncio volta a ele.
  - A escolha é estado local do `VoiceGrid` (não salva): ao trocar de sala ou sair da tela da sala, para de assistir.
- **Quem está assistindo** (como os espectadores de uma transmissão no Discord):
  ```
  VoiceGrid: watchedScreens(featured, eu) muda ─► watchScreens('room', lista) (lib/actions/screen-watching.ts)
  miniatura (A22)                               ─► watchScreens('pip', lista)
    ─► guarda a lista da origem ─► união das origens (sem repetir; sala primeiro, na ordem de cada lista)
    ─► voice.setWatchedScreens(união) (VoiceClient)
    ─► só envia se for diferente do `watching` que o servidor já mandou para mim ─► emit('voice:watching', união)
  servidor: valida, guarda por conexão ─► emitVoice ─► voice:state com `watching` em cada VoiceState da MINHA sala
  quem compartilha: screenViewers(voice, eu) ─► ScreenViewers "Assistindo: Ana e Bia" (avatares + nomes)
  ```
  - **Conta** como espectador: só as telas **em destaque** de outras pessoas (`watchedScreens` tira a própria).
    Grade, cards e miniaturas da faixa não contam. Desmontar o `VoiceGrid` (sair da tela da sala) zera a origem `room`.
  - **Origens** (`watchScreens(origin: WatchOrigin, ids)`, `WatchOrigin = 'room' | 'pip'`): a sala (`VoiceGrid`) e a
    miniatura flutuante (A22) informam cada uma as suas telas; o servidor recebe a **união**. Tirar uma origem
    (lista vazia) mantém as telas da outra. O estado das origens mora no módulo `screen-watching.ts` (não na store:
    nenhuma tela desenha a partir dele) e é zerado sempre que `myVoiceChannelId` muda (sair, cair ou trocar de sala;
    `useApp.subscribe` no próprio módulo), junto com `voice.setWatchedScreens([])`: nada da sala anterior vai para a
    nova. Fora da sala não guarda nem envia nada.
  - **`VoiceClient.setWatchedScreens(ids)`** (`lib/voice.ts`): guarda, sem repetir, os ids de conexão das telas que
    eu assisto, lidos em `voice.watchedScreens` (cópia); `teardown` esquece. Na sala, assina a tela e o áudio da tela
    de quem entrou na lista e desassina de quem saiu (B29, ver "Assinatura sob demanda" em "Cliente"). Fora da sala só
    guarda. O `watchScreens` chama com a união mesmo quando não reenvia o `voice:watching` (o servidor já tinha a lista).
  - **Contrato** (`src/shared/types/voice.ts`): `voice:watching (screenIds: string[])` (cliente → servidor) e o
    campo opcional `VoiceState.watching?: string[]` (ids de conexão das telas que aquela pessoa assiste).
    `MAX_WATCHED_SCREENS = 25`.
  - **Servidor** (`server/modules/voice.ts`): ignora quem não está numa sala, lista que não é array de strings ou
    com mais de 25, e acima de `LIMITS.screenWatching` (rajada de 10, depois 2/s). Guarda em `watchRequests` (por
    conexão) só ids **sem repetir, da mesma sala e que não sejam a própria**; lista igual à guardada não emite nada.
    Ao montar o `voice:state` conta só quem **está compartilhando** (o aviso pode chegar antes do
    `voice:sharing`; quando ele chega, passa a contar). Limpa: ao sair/trocar de sala, desconectar ou ser tirado
    da sala (`forgetConnection`: o que a pessoa assistia e quem assistia a tela dela) e ao parar de compartilhar
    ou perder `share` (`forgetScreen`: voltar a compartilhar não volta a contar ninguém).
  - **Privacidade:** `watching` só vai nos estados da sala de quem recebe (`voiceStatesFor(conta, socketId)`); quem
    vê a sala de fora (barra de canais) recebe sem o campo. Nunca `io.emit`.
  - **Tela:** `components/voice/ScreenViewers.tsx` (olho + até 3 avatares + "Assistindo: Ana e Bia" ou "Ninguém
    assistindo") aparece na barra do `ScreenStage` quando a **própria** tela está em destaque e no painel "Voz
    conectada" (`VoiceStatusPanel` em `UserPanel.tsx`) enquanto compartilho.
  - **Banda (B29):** só as telas assistidas (sala ou miniatura, a união das origens) são assinadas no LiveKit; o card
    da grade não baixa vídeo nem áudio da tela. O controle de volume da tela (`store.screenAudio`) só aparece depois
    que o áudio da tela assinado chega. A própria tela não passa por assinatura (é local) e a prévia do "ao vivo"
    (`LivePreview`) vem do servidor (`voice:preview-get`), então nenhuma das duas muda.
  - **Problema conhecido:** se a conexão cair e voltar com a mesma tela em destaque, o servidor esqueceu a lista e
    o app só reenvia quando ela mudar (tirar e pôr a tela de novo resolve).
- **Grade centralizada com tamanho automático** (`TileGrid` em `VoiceGrid.tsx` + `lib/tile-layout.ts`): os quadros
  (pessoas e, sem destaque, os cards das telas) ficam centralizados na horizontal e na vertical, e o tamanho sai de
  `bestTileLayout(quantos, largura, altura)`: testa de 1 a N colunas e fica com a que deixa o quadro 16:9 maior sem
  passar da área (empate: menos colunas). A área é medida com `useElementSize` (`ResizeObserver`), então os quadros
  crescem/encolhem com a janela e com quem entra/sai; a última linha fica no meio. Largura vai em `--tile-w`
  (`data-columns` mostra as colunas). Gente demais: mínimo de 160 px e a grade rola (`align-content: safe center`
  não corta o topo). No painel da chamada privada (`CallPanel`, sem altura definida) a `VoiceGrid` recebe
  `fill={false}`: só a largura conta, com máximo de 320 px, e no empate prefere mais colunas (lado a lado). Antes de
  medir (ou sem `ResizeObserver`), 240 px.
- **Tela cheia** (`lib/fullscreen.ts`: `useFullscreen`, `toggleFullscreen`): vai para tela cheia o **quadro inteiro**
  do `ScreenStage` (não só o `<video>`), então a barra com o seletor e "Sair da tela cheia" continua à vista. Botão,
  duplo clique no vídeo ou Esc. Recusa do sistema vira o aviso "Não foi possível abrir em tela cheia.". **No
  Electron precisa da permissão `fullscreen`**: `src/main/permissions.ts` (`allowPermission`) libera `media`,
  `notifications` e `fullscreen` no `setPermissionRequestHandler`. Antes só as duas primeiras eram liberadas e o
  botão "Tela cheia" não fazia nada (o `requestFullscreen` era recusado em silêncio).
- `sharing` no servidor é só indicador (o cliente avisa); quem pode publicar a tela é decidido pelo token do LiveKit.
- **Testes:** `src/main/screen-share.test.ts` (controlador, sem Electron), `lib/voice.test.ts` (blocos "tela" e
  "volume do áudio da tela"), `lib/actions/devices.test.ts` (bloco "volume do áudio da tela": guardar por conta,
  salvar e reabrir),
  `lib/actions/screen.test.ts` (botão, seletor, erros, aviso único ao servidor), `components/voice/voice.test.tsx`
  (jsdom: bloco "áudio da tela em destaque"; seletor, card sem `<video>` com "Assistir tela", só o destaque tem vídeo e
  parar volta ao card, ninguém entra assistindo, clicar no card assiste e avisa o servidor, própria prévia sem
  contar, "Parar de assistir", tirar a última pelo seletor, sair da tela da sala, tela assistida que acaba e volta,
  quem assiste a minha tela na barra, duas telas em destaque, arrastar para reordenar, lado a lado/empilhadas/grade, 3+ telas
  abrem em grade com o tamanho medido, arranjo escolhido que continua com a 3ª tela,
  "Assistir" no quadro, esconder/mostrar membros, tela cheia do quadro com botão/duplo clique e a recusa, grade
  centralizada com o tamanho medido), `components/voice-panel.test.tsx` (espectadores no "Voz conectada"),
  `lib/actions/screen-watching.test.ts` (envia só quando muda, fora da sala não envia, união das origens `room`/`pip`,
  `pip` sozinha, tirar uma origem mantém a outra, união para o `VoiceClient`, trocar/sair da sala zera as origens),
  `lib/voice.test.ts` (bloco "telas que eu assisto": `setWatchedScreens` sem repetir, cópia, `teardown` esquece;
  bloco "assinatura das telas sob demanda (B29)": quem já estava, publicado depois, assistir/parar assina e desassina
  só a tela e o áudio da tela, microfone e câmera intactos, `<video>` montado antes da faixa; `connect` com
  `autoSubscribe: false` no bloco "join"; bloco "tela": publicada/despublicada e desassinar mantém disponível),
  `lib/featured-screens.test.ts` (escolha, pôr/tirar, reordenar, `watchedScreens`, `screenViewers`, arranjo padrão e ciclo),
  `lib/tile-layout.test.ts` (colunas e tamanho, limites, sem altura, gente demais), `src/main/permissions.test.ts`
  e `server/tests/voice.test.ts` (`voice:sharing` e o bloco `voice:watching`: só a sala recebe, validação, lista
  igual, parar de compartilhar, sair/desconectar, trocar de sala e o limite real com `RATE_LIMIT_MULTIPLIER=1`).
  À mão: três janelas (A, B, C) na mesma sala com o LiveKit rodando. A compartilha: B e C veem o card (sem vídeo;
  em `chrome://webrtc-internals`/DevTools de B não há faixa de vídeo recebida até clicar), sem destaque, e A vê "Ninguém assistindo" no "Voz conectada". B clica no card: A vê "Assistindo: B" (barra do
  destaque ao abrir a própria prévia e "Voz conectada"); C clica também: "Assistindo: B e C". B usa "Parar de
  assistir": volta à grade e A vê só C. A abre a própria prévia: não conta. C sai da sala: some da lista. A para de
  compartilhar e volta: ninguém assistindo. Com duas telas: destaque pelo seletor, arrastar, empilhar, tela cheia
  (botão, duplo clique, Esc) e o "ao vivo" some ao parar.

### Qualidade e FPS da tela (A21)

Quem compartilha escolhe a resolução (720p, 1080p, 1440p, Original) e a taxa de quadros (15, 30, 60 fps). Só
cliente, sem evento novo.

| Peça | Arquivo |
|---|---|
| `screenCapture(quality)` (pura: tamanho, `contentHint`, bitrate), `parseScreenQuality`, `DEFAULT_SCREEN_QUALITY` | `src/shared/screen.ts` |
| Escolha guardada na máquina (`concord:screen-quality`), `chooseScreenQuality`, `store.screenQuality` | `lib/actions/screen-quality.ts`, `store/voice.ts` |
| Publicar e trocar no ar (`startScreenShare(audio, quality)`, `setScreenQuality`) | `lib/voice.ts` |
| Seletores "Resolução" e "Taxa de quadros" | `components/voice/ScreenQualitySelect.tsx` (no `ScreenPicker` e no "Voz conectada" enquanto compartilha) |

- **Regras:** até 15 fps usa `contentHint: 'detail'` (texto nítido); acima, `'motion'` (fluidez). "Original" pede
  até 3840×2160 (o LiveKit usa 1080p quando a resolução não vem, por isso há um teto). Bitrate (bps) por resolução
  × fps: 720p 1,5M/2,5M/4M; 1080p 2,5M/4M/6M; 1440p 4M/7M/12M; Original 6M/10M/16M. Sem simulcast (`screenShareEncoding`).
- **Trocar no ar:** `setScreenQuality` pega a publicação `ScreenShare` local, muda o `contentHint`, chama
  `applyConstraints` na faixa e `sender.setParameters` (bitrate e fps). Não republica: quem assiste não perde a tela.
- **Riscos:** 1440p/60 e Original pesam na CPU de quem compartilha e na banda do SFU. Sem teto por enquanto; se for
  preciso, vira ADR. `applyConstraints` pode entregar menos que o pedido (a fonte é menor ou a GPU não acompanha).
- **Testes:** `src/shared/screen.test.ts`, `lib/actions/screen-quality.test.ts`, bloco "tela" de `lib/voice.test.ts`
  (publica com a qualidade, troca sem republicar, sem tela não faz nada), `components/voice/ScreenQualitySelect.test.tsx`.
  À mão: compartilhar em 720p/60 e olhar em `chrome://webrtc-internals` de quem assiste (`frameWidth`, `framesPerSecond`);
  trocar para 1080p/15 no "Voz conectada" sem a tela piscar para os outros.

### Miniatura flutuante da tela (A22)

Janela flutuante dentro do app com a tela de alguém da minha sala enquanto não estou na tela da sala.

| Peça | Arquivo |
|---|---|
| Posição e tamanho (puras: 16:9 + cabeçalho de 36 px, mínimo 240 px, dentro da janela; guardados em `concord:screen-pip`) | `lib/screen-pip.ts` |
| `pipScreenId` | `store/screen-pip.ts` |
| `openScreenPip`, `closeScreenPip`, `leaveRoomView`, `enterRoomView`, `backToRoom` | `lib/actions/screen-pip.ts` |
| Janela (arrastar pelo cabeçalho, redimensionar pelo canto, trocar de tela, voltar, fechar) | `components/voice/ScreenPip.tsx`, montada em `App.tsx` |

- **Abrir:** ao sair da tela da sala (o `VoiceGrid` desmonta) com tela em destaque, abre a primeira do destaque.
  `openScreenPip(id)` só abre com a pessoa numa sala e a tela existindo. Entrar de novo na sala (`VoiceGrid` monta)
  fecha a miniatura. Vale também para a chamada privada (o `CallPanel` usa o `VoiceGrid`).
- **Assistir:** a miniatura informa a origem `pip` (`watchScreens('pip', [id])`); fechar zera a origem. Ao sair da
  sala, a miniatura abre **antes** de zerar a origem `room`, para o servidor não receber um "não assisto nada" no meio.
- **Fecha sozinha:** quando a tela acaba (sai de `store.screens`) ou a pessoa sai/troca de sala.
- **"Voltar para a sala":** botão ou duplo clique no vídeo: abre a sala de voz da comunidade ou a conversa (DM).
- **Testes:** `lib/screen-pip.test.ts`, `lib/actions/screen-pip.test.ts`, `components/voice/ScreenPip.test.tsx` e o
  bloco `VoiceGrid` de `components/voice/voice.test.tsx` (sair com destaque abre e continua assistindo, sem destaque
  para, voltar fecha). À mão: assistir a uma tela, ir para um canal de texto: a miniatura aparece no canto inferior
  direito; arrastar, redimensionar, reabrir o app (volta no mesmo lugar), "Trocar de tela" com duas telas e a tela
  que acaba fechando a miniatura.

## Prévia do "ao vivo"

Passar o mouse no "Ao vivo" de alguém na barra de canais mostra uma **miniatura da tela**, sem entrar na sala (nem
no LiveKit). Por que miniatura e não vídeo: ADR `docs/decisions/0004-previa-do-ao-vivo-por-miniatura.md`.

```
quem compartilha: sharing vira true ─► 1 s depois e a cada SCREEN_PREVIEW_INTERVAL_MS (5 s)
  snapshotScreen(faixa da própria tela) ─► JPEG de até 480 px de largura ─► emit('voice:preview', dataUrl)
servidor: guarda só a última miniatura de cada conexão (memória)
quem passa o mouse: LivePreview (HoverCard) ─► fetchScreenPreview(userId) ─► voice:preview-get ─► { ok, image }
  e de novo a cada 5 s enquanto o cartão está aberto
```

- **Contrato** (`shared/types/voice.ts`): `voice:preview (image)`, `voice:preview-get (userId, ack)` →
  `ScreenPreviewResult` = `{ ok: true, image: string | null }` (`null` = ainda não chegou) ou `{ ok: false, error }`.
  Constantes `SCREEN_PREVIEW_PREFIX` (`data:image/jpeg;base64,`), `SCREEN_PREVIEW_MAX_CHARS` (200 000),
  `SCREEN_PREVIEW_WIDTH` (480) e `SCREEN_PREVIEW_INTERVAL_MS` (5000).
- **Servidor** (`server/modules/voice.ts`, mapa `screenPreviews`): `voice:preview` só vale para quem está numa sala
  **compartilhando**, com o prefixo certo e até o tamanho máximo; o resto é ignorado em silêncio. A miniatura some ao
  parar de compartilhar, sair, trocar ou entrar de novo na sala, perder `share` e apagar o canal.
  `voice:preview-get` exige `view` **e** `connect` na sala de quem compartilha (numa DM: ser membro e sem bloqueio,
  via `allowed`); qualquer recusa (conexão inexistente, sem tela, sem permissão, id inválido) responde
  "Prévia indisponível", sem revelar o motivo.
- **Limites** (`LIMITS`): `screenPreview` por conexão (3 seguidas, depois 1 a cada 4 s; excesso é ignorado) e
  `screenPreviewGet` por conta (10 seguidas, depois 1/s; excesso responde "Muitos pedidos de prévia. Tente de novo em N s.").
- **App:** `lib/actions/screen-preview.ts` liga/desliga o envio observando `store.sharing` (`useApp.subscribe`), então
  vale para todo caminho que para a tela (botão, sistema, sair, perder `share`). A faixa vem de
  `voice.screenMediaTrack(selfId)`; `lib/screen-snapshot.ts` desenha um quadro num `<canvas>` por um `<video>`
  temporário (`previewSize` mantém a proporção). Imagem maior que o limite não é enviada.
- **Tela:** `components/voice/LivePreview.tsx` troca o `LiveBadge` do `VoiceMember` na `ChannelSidebar` por um
  `HoverCard` (abre em 250 ms, à direita) com o título "Tela de Ana", a imagem ou "Carregando prévia...",
  "A prévia aparece em instantes." / o erro.
- **Testes:** `server/tests/screen-preview.test.ts` (enviar e buscar de fora da sala, inválidas, limpeza ao parar e
  sair, sem `view`/sem `connect`), `lib/actions/screen-preview.test.ts` (intervalo, parar sem timer pendente, sem
  faixa/sem imagem, `fetchScreenPreview`), `lib/screen-snapshot.test.ts` (`previewSize`) e
  `components/voice/LivePreview.test.tsx` (passar o mouse mostra a imagem sem `voice:join`, sem imagem, recusa).
  À mão: duas janelas, uma compartilha numa sala, a outra fica fora e passa o mouse no "Ao vivo".
- **Limites conhecidos:** a miniatura atrasa até 5 s; não tem áudio; o `snapshotScreen` (canvas/vídeo) não roda no
  jsdom e não tem teste automatizado.

## Câmera na sala de voz (B21)

Cada um liga a própria câmera na sala; o vídeo ocupa o quadro da pessoa na grade (no lugar da foto). A tela
compartilhada continua em destaque e as câmeras vão para a faixa de miniaturas.

- **Permissão:** permissão de canal nova `video` ("Ligar a câmera", depende de `connect` como `speak`/`share`).
  `voice:join` devolve `canVideo`; o token só libera a fonte `camera` com ela (`publishSources`) e perder com a
  pessoa na sala troca as permissões no LiveKit (`UpdateParticipant`), que despublica a câmera. Comunidades que já
  existiam ganham `video` em todo cargo que tinha `share` (migration `0010_camera_permission`, só dados).
- **Cliente** (`lib/voice.ts`): `setCamera(on)` usa `setCameraEnabled` com **640x360 a 24 fps, ~350 kbps e sem
  simulcast** (`CAMERA_CAPTURE`/`CAMERA_PUBLISH`: não pesa no upload de quem joga). Câmeras da sala (a própria
  inclusa) ficam em `store.cameras` (ids de conexão), separadas de `store.screens`; `attachCamera(userId, el)`
  liga num `<video>`. A câmera parar sozinha (perdeu `video`, desconectou) chama `onCameraEnded`.
- **Desligar não despublica:** `setCameraEnabled(false)` do `livekit-client` só **silencia** a faixa (a publicação
  continua; a luz da câmera apaga). Por isso o `VoiceClient` ouve `TrackMuted`/`TrackUnmuted` da fonte câmera (a
  própria e as remotas): silenciada sai de `store.cameras` (o quadro volta para a foto) e religar põe de volta. Quem
  entra depois recebe a câmera desligada já silenciada (`track.isMuted`) e não a mostra. Sem isso o quadro ficava
  com o último frame parado depois de desligar.
- **Câmera escolhida:** "Câmera" em Configurações de voz (`selectCamera`, salva em `concord:audio.camera`,
  `store.cameraId`); com a câmera ligada troca na hora (`switchActiveDevice('videoinput')`).
- **Ações** (`lib/actions/voice.ts`): `toggleCamera` (avisa fora da sala/sem permissão; erros do sistema em pt-BR:
  negada, não encontrada, em uso), `attachCamera`. `store.cameraOn` e `store.voiceCanVideo`; sair da sala zera.
- **Tela:** botão "Ligar a câmera"/"Desligar a câmera" no `VoiceView` e no "Voz conectada" (some sem `video`);
  ícone mostra o estado atual, como microfone/áudio: desligada `VideoOff` (riscada), ligada `Video`
  (teste em `components/camera-icon.test.tsx`). Os `ControlButton` (56px, redondos) têm `shrink-0` e a
  fileira dos controles tem `flex-wrap`: com o chat da sala aberto (painel de 360 px por padrão, redimensionável: `docs/areas/home.md`) ou em janela estreita eles
  quebram linha em vez de virar ovais achatados (mesmo teste; o `CallPanel` usa a mesma regra); `CameraVideo` em
  `components/voice/CameraTile.tsx`, usado pelo `ParticipantTile`; a própria câmera aparece espelhada.
- **Testes:** `lib/voice.test.ts` (blocos "câmera (B21)" e "câmera desligada e religada (B21)"), `lib/actions/camera.test.ts`, `components/VoiceView.test.tsx`,
  `lib/voice-permissions.test.ts`, `server/livekit.test.ts`, `server/tests/permissions.test.ts` (token e perda ao
  vivo) e `server/db/camera-permission.test.ts` (migration). À mão: duas janelas na mesma sala, as duas ligam a
  câmera e se veem.
- **Pendente:** câmera no painel da chamada privada (B8), câmera em destaque/tela cheia e fundo desfocado.

## Chat de texto da sala

Botão "Chat" no topo da `VoiceView` abre, ao lado da sala, o chat de texto do canal de voz (mesmo `ChatView` dos
canais de texto). Detalhes, permissões e testes em `docs/areas/messages.md` ("Chat de texto da sala de voz").

## Controles fora da sala: "Voz conectada"

Na sala de voz os controles ficam embaixo da grade (`VoiceView`); em **qualquer outra tela** (chat de texto, Home,
ferramentas) ficam no painel "Voz conectada" (`VoiceStatusPanel` em `components/UserPanel.tsx`, em cima da conta nas
duas barras laterais), como no Discord:

- linha de cima: "Voz conectada", o nome da sala (clique volta para ela; chamada privada abre a conversa),
  Configurações de voz e Desconectar;
- linha de baixo: **Câmera** (só com `voiceCanVideo`), **Compartilhar a tela** (só com `voiceCanShare`) e **Efeitos
  sonoros**, verdes quando ligados (`aria-pressed`). Microfone e áudio ficam nos botões do `UserPanel`.
- **O `ScreenPicker` fica montado uma vez só, no `UserPanel`** (junto das Configurações, `UserSettingsDialog`), e não
  mais dentro da `VoiceView`/`CallPanel`: antes, fora da sala o `toggleScreenShare` abria `screenPickerOpen` sem
  nenhum seletor na tela. Não monte de novo em outra tela (abriria duas janelas). Os efeitos sonoros são um popup
  ancorado em cada botão (`SoundboardPopover`, veja `docs/areas/sounds.md`), sem nada montado no `UserPanel`.
- **Testes:** `components/voice-panel.test.tsx` (botões, permissões, câmera, seletor de tela e sons abrindo do painel,
  parar de compartilhar).

## Dispositivos, volume e menu de botão direito (B4)

**Só cliente:** nada vai para o servidor e não há evento novo.

- **Voz e vídeo** (`components/settings/VoiceSettings.tsx`, seção das Configurações, `docs/areas/settings.md`):
  microfone e saída. O botão de ondas sonoras na `VoiceView`, no painel da chamada e no "Voz conectada"
  (`VoiceStatusPanel`) abre as Configurações direto nessa seção (`openDeviceSettings`). As Configurações ficam
  montadas no `UserPanel`, então dá para escolher o microfone antes de entrar numa sala. Fora da rede local, a voz precisa do LiveKit com TURN e domínio com HTTPS (A14: `docs/areas/deploy.md`).
  Também tem a seção "Sobreposição em jogos" (overlay, B15:
  `docs/areas/overlay.md`).
  **Altura:** a janela tem muitas seções (dispositivos, volumes, ruído, pressione para falar, sons, sobreposição) e
  passa da altura de uma tela comum. Por isso o `DialogContent` é `flex max-h-[85vh] flex-col` (como os diálogos de
  administração) e tudo abaixo do título fica numa área que rola (`data-testid="device-settings-body"`,
  `min-h-0 flex-1 overflow-y-auto`). Seção nova entra **dentro** dessa área; fora dela volta a cortar.
- **Botão direito sobre uma pessoa** (`components/voice/MemberContextMenu.tsx`, shadcn `ui/context-menu`), no tile
  da sala de voz (`VoiceGrid`) e na lista embaixo do canal na barra lateral (`ChannelSidebar`):
  1. nome#tag;
  2. **Volume** (controle de 0 a 200%, de 1 em 1%; as setas do teclado mexem nele, não no menu);
  3. **Silenciar** (só para mim; o menu fica aberto para dar para ajustar o volume na mesma vez);
  4. **Ver perfil** (`components/UserProfileDialog.tsx`: avatar, nome#tag, online e sala de voz em que está).
  Em si mesmo, só "Ver perfil". Quem eu silenciei ganha um ícone de alto-falante cortado no tile e na barra lateral.
  **Itens que ainda vão entrar neste menu:** "Cargos" (B5, só para quem pode gerenciar membros, depende da A4) e
  "Mensagem" (A7/B7, abre a DM com a pessoa).

| Peça | Papel |
|---|---|
| `lib/voice.ts` | `listDevices(kind)`, `setInputDevice(id)`, `setOutputDevice(id)`, `setUserVolume(accountId, 0–2)`, `setUserMuted(accountId, bool)`, `setScreenVolume(accountId, 0–1)`, `setScreenMuted(accountId, bool)` (áudio da tela da pessoa). `null` = padrão do sistema. `applyVolume(track)` decide pela faixa: voz = volume/silêncio da pessoa; áudio da tela = volume/silêncio da tela; × volume de saída; deafen = 0; com o equalizador a faixa fica em 0 e o volume vai para o ganho dele. |
| `lib/actions/devices.ts` | `listAudioDevices`, `selectAudioInput`, `selectAudioOutput`, `setUserVolume`, `setUserMuted`, `setScreenVolume`, `setScreenMuted`, `openDeviceSettings` (abre as Configurações em "Voz e vídeo"), `canChooseAudioOutput`, `loadAudioPreferences`. |
| `store/devices.ts` | `audioInputId`, `audioOutputId`, `userVolumes[accountId]`, `userMuted[accountId]`, `screenVolumes[accountId]`, `screenMuted[accountId]`. |
| `store/voice.ts` | `screenAudio`: ids de conexão com áudio na tela agora (só quem tem, controle do `ScreenAudioControl`). |

- **Microfone:** fora da sala, a escolha vale para a próxima entrada (`createMicTrack(deviceId)`); dentro, troca na
  hora com `room.switchActiveDevice('audioinput', id)` (sem microfone, "só ouvindo", não mexe). Se o escolhido
  sumiu (desconectado), entra com o padrão do sistema em vez de cair no modo só ouvir.
- **Saída:** vai na criação da `Room` (`audioOutput`) e troca na hora com `switchActiveDevice('audiooutput', id)`.
  Só aparece se o ambiente tem `HTMLMediaElement.setSinkId` (o Electron tem).
- **Volume por pessoa:** guardado por **conta** (o token traz `attributes.accountId`; a identidade muda a cada
  conexão). Aplicado com `RemoteAudioTrack.setVolume` ao receber o microfone da pessoa e na hora ao mexer no
  controle. Só o microfone; o áudio da tela tem volume e silêncio próprios (`screenVolumes`/`screenMuted`, mesmas
  regras, controle na barra do `ScreenStage`, 0–100%). Vai de **0 a 200%, de 1 em 1%** (`USER_VOLUME_MAX = 2` e
  `clampUserVolume` em `lib/mic-gain.ts`, usados pela ação, pelo `VoiceClient` e pelos dois controles). Passa de
  100% porque o `webAudioMix` troca o `<audio>` por um `GainNode` (ADR 0018). O valor aplicado é volume × saída;
  acima de 100% pode saturar (clipar) quem já fala alto.
- **Bot de música:** entra no mesmo caminho com a chave fixa `MUSIC_BOT_VOLUME_ID` (`'music-bot'`, em `lib/voice.ts`):
  o participante sem `accountId` e com `attributes.bot === 'music'` (token de `server/music/livekit-publisher.ts`)
  tem o microfone guardado em `voices` com essa chave (`volumeIdOf`). Volume e silenciar valem para o bot de qualquer
  sala e ficam em `userVolumes`/`userMuted` como os de uma pessoa. Botão direito no bot da barra lateral:
  `MusicBotContextMenu` (só volume e silenciar; `docs/areas/music.md`).
- **Silenciar alguém:** também por conta. O volume aplicado vira 0, mas o valor ajustado continua em `userVolumes`;
  ao tirar o silêncio, volta ao que era. Mexer no volume enquanto silenciado só guarda o valor. Não afeta os outros:
  é só no meu app (para silenciar para todos, B6 "silenciar pelo servidor").
- **Preferências desta máquina:** `localStorage` `concord:audio` = `{ input, output, camera, volumes, muted, sounds, noise, micGain, micSensitivity, outputVolume, leveler, levelerTarget, soundboardVolume, screenVolumes, screenMuted }` (`volumes` = `{ accountId: 0–2 }` e `screenVolumes` = `{ accountId: 0–1 }`, só os diferentes de 100%; `screenMuted` = lista de contas), lido ao carregar o
  app (`loadAudioPreferences`) e de novo depois do `disconnect()` (sair da conta não apaga). Dados inválidos ou
  armazenamento bloqueado: volta aos padrões sem quebrar.
- **Lista:** `Room.getLocalDevices(kind, false)` (não pede permissão só para listar). Os apelidos do Windows
  `default`/`communications` saem da lista (a opção "Padrão do sistema" cobre). Sem permissão de microfone os nomes
  vêm vazios: viram "Microfone 1", "Saída 1" e o diálogo explica. Ligar/desligar um fone com o diálogo aberto
  atualiza a lista (`devicechange`). Escolha salva de um aparelho desconectado aparece como "Dispositivo desconectado".
- **Testes:** `lib/voice.test.ts` (blocos "dispositivos e volume" e "silenciar alguém"), `lib/actions/devices.test.ts`
  (preferências, silenciar, erros, filtro da lista), `components/settings/VoiceSettings.test.tsx` (jsdom: seletores,
  desconectado, sem `setSinkId`, altura limitada com as seções na área que rola) e `components/voice/MemberContextMenu.test.tsx` (jsdom: menu no tile e na barra
  lateral, só "Ver perfil" em si mesmo, volume, silenciar mantendo o volume e o menu aberto, cartão de perfil, menu
  do bot de música com só volume e silenciar).
  À mão: trocar de fone no meio da conversa e conferir que o outro continua ouvindo; botão direito numa pessoa,
  baixar o volume, silenciar, tirar o silêncio (volta ao volume ajustado) e reiniciar o app (tudo continua).

## Volume do microfone e volume de saída

Dois controles em Configurações de voz (`VolumeSettings` em `settings/VoiceSettings.tsx`), cada um com "Voltar para 100%".
**Só cliente:** nenhum evento novo; salvos em `concord:audio` como `micGain` e `outputVolume`.

| Peça | Papel |
|---|---|
| `lib/mic-gain.ts` | `clampMicGain` (0 a `MIC_GAIN_MAX` = 2), `clampOutputVolume` (0 a 1; inválido volta a 1), interface `GainControl` e `MicGainProcessor` (processador do `livekit-client` com a supressão desligada: microfone → volume → portão da sensibilidade → faixa publicada; ver "Sensibilidade do microfone"). |
| `lib/noise/processor.ts` | O `AutoNoiseProcessor` ganhou um `GainNode` "volume" entre seco/molhado e a saída, e `setGain`. |
| `lib/voice.ts` | `setMicGain(0–2)` e `setOutputVolume(0–1)`; `attachProcessor` escolhe o processador antes de publicar; `gainControl` é quem aplica o volume agora. |
| `lib/actions/devices.ts` + `store/devices.ts` | `micGain`/`outputVolume` (padrão 1), `setMicGain`, `setOutputVolume`, carregados em `loadAudioPreferences`. |

- **Microfone (0–200%):** com a supressão de ruído ligada, o volume vai no próprio processador de ruído (não há dois
  processadores: o `livekit-client` aceita só um por faixa). Com ela desligada, o `MicGainProcessor` entra **sempre**
  (mesmo em 100%), porque ele também faz o corte da sensibilidade. Desligar a supressão dentro da sala troca o de
  ruído por ele. Fora da sala só guarda o valor. A mudança é suave (`setTargetAtTime`), sem estalo. Quem escuta recebe o áudio já com o volume.
  O `autoGainControl` do WebRTC continua ligado: ele age antes, este volume multiplica depois.
- **Saída (0–100%):** multiplica o volume de cada pessoa (`applyVolume` = pessoa × saída) e vale também para o áudio
  das telas, os efeitos sonoros (`sounds.ts`) e os sons de entrar/sair (`voice-sounds.ts`, inclusive o "Testar").
  Fica em 0–100%; o `webAudioMix` permitiria mais (ADR 0018). O toque de chamada
  (`Ringer`) não é afetado, para não perder uma ligação com o volume baixo.
- **Testes:** `lib/mic-gain.test.ts` (limites, ligação dos nós, `setGain`, `destroy`), `lib/noise/noise.test.ts` (nó de
  volume no processador de ruído), `lib/voice.test.ts` (bloco "volume do microfone e de saída": com/sem supressão,
  antes de publicar, troca ao desligar a supressão, limites, pessoa × saída, áudio da tela),
  `lib/actions/devices.test.ts` (salvar, reabrir, dados ruins, erro), `components/settings/VoiceSettings.test.tsx`
  (controles, "Voltar para 100%", "Testar" com o volume de saída), `sounds.test.ts` e `voice-sounds.test.ts`.
  À mão: numa sala com outra janela, subir o microfone para 200% e baixar para 0% (o outro ouve mudar na hora, com e
  sem a supressão de ruído); baixar a saída e conferir voz, tela e efeitos sonoros.

## Sensibilidade do microfone

Um slider em Configurações de voz (`MicSensitivity` em
`settings/VoiceSettings.tsx`) escolhe a partir de que volume o microfone abre (portão de ruído, como a sensibilidade
do Discord). Por trás do slider, uma barra (`Meter` do ui-sdk) mostra o volume do microfone ao vivo: verde quando
passa da linha, cinza quando fica cortado. Vale **com e sem** a supressão de ruído: com ela, o corte vem depois do
RNNoise e cuida do que ele não tira (voz de vídeo na caixa de som), deixando o microfone em silêncio nas pausas.
**Só cliente:** nenhum evento novo; salvo em `concord:audio` como `micSensitivity`.

| Peça | Papel |
|---|---|
| `lib/mic-gate.ts` | Puras: `clampSensitivity` (-100 a 0 dB; inválido volta a **-60**, o padrão) e `nextGate` (abre com nível ≥ linha; fecha só depois de `GATE_HOLD_MS` = 300 ms abaixo, para não cortar o fim da palavra). |
| `lib/mic-gate.ts` | `MicGate`: põe um `GainNode` (portão) e um analisador depois do volume do processador; a cada 50 ms mede o nível (`rmsDb` de `lib/leveler/level.ts`), avisa `onLevel` e abre/fecha o portão (abre em ~5 ms, fecha em ~50 ms, sem estalo). `setSensitivity` muda na hora. Começa fechado. |
| `lib/mic-gain.ts`, `lib/noise/processor.ts` | Os dois processadores do microfone montam um `MicGate` no fim da cadeia (`MicProcessorSettings`: `gain`, `sensitivityDb`, `onLevel`, `clock`) e repassam `setSensitivity`. Com o RNNoise, o nível medido já é o da voz limpa. |
| `lib/mic-level.ts` | `MicLevelMonitor` (`micLevelMonitor`): fora da sala, abre o microfone escolhido só para medir o nível enquanto o slider está na tela; `stop` fecha captura e AudioContext (e solta uma captura que chegar depois do `stop`). |
| `lib/voice.ts` | `setMicSensitivity(db)` e `onMicLevel` (nível vindo do processador na sala); `micProcessor` é o processador atual (de ruído ou de volume), que recebe volume e sensibilidade. |
| `lib/actions/devices.ts` + `store/devices.ts` | `micSensitivity`, `micLevel` (dBFS ou `null`), `setMicSensitivity`, `startMicLevelPreview` (fora da sala liga o monitor; na sala o nível já vem do processador) e `stopMicLevelPreview` (ao desmontar o slider). |

- **Linha e barra na mesma escala:** as duas vão de -100 a 0 dBFS; a barra é `nível + 100` (0 a 100).
- **Fora da sala** a medição é do microfone sem o RNNoise e sem o volume do microfone; na sala, depois dos dois. Com
  a supressão ligada, o teclado aparece mais alto na barra fora da sala do que vai chegar de fato.
- **Testes:** `lib/mic-gate.test.ts`, `lib/mic-gain.test.ts` (bloco "com sensibilidade"), `lib/mic-level.test.ts`,
  `lib/voice.test.ts` (sensibilidade com e sem supressão, ao entrar, na hora, `onMicLevel`, trocar a supressão na sala), `lib/noise/noise.test.ts` (bloco "com sensibilidade"), `lib/actions/devices.test.ts`
  e `components/settings/VoiceSettings.test.tsx` (slider, barra, frases, para o monitor ao fechar). **À mão:** desligar
  a supressão, falar e digitar olhando a barra; numa sala com outra janela, conferir que o teclado abaixo da linha não
  chega e o começo das frases não some.

## Equalizador automático de vozes

Opcional (desligado por padrão), em Configurações → Voz e vídeo. Mede a voz de cada pessoa da sala e aumenta quem
está baixo ou abaixa quem está alto, para todos ficarem no mesmo volume. **Só cliente e só para quem ouve:** cada um
liga e escolhe o alvo para si; nenhum evento novo; o áudio enviado não muda. Por que no ouvinte e com Web Audio
própria: `docs/decisions/0004-equalizador-no-ouvinte.md`.

| Peça | Papel |
|---|---|
| `lib/leveler/level.ts` | Puras: `rmsDb` (nível do bloco em dBFS), `nextGain` (próximo ganho rumo ao alvo), `LEVELER_TARGETS` (`low` -30, `medium` -24, `high` -18 dBFS), `clampLevelerTarget`, limites `LEVELER_GAIN_MIN` 0,25 e `LEVELER_GAIN_MAX` 3, piso de fala `SPEECH_FLOOR_DB` -50. |
| `lib/leveler/leveler.ts` | `VoiceLeveler`: um `AudioContext` para todas as vozes; por voz `MediaStreamSource → Analyser → Gain → destination`; laço de 100 ms que mede e ajusta; `setVolume` (o volume pedido pelo app), `setTarget`, `setOutput` (`setSinkId`), `onGainsChange` e `destroy`. |
| `lib/voice.ts` | `setLeveler(bool)`, `setLevelerTarget`, `onLevelerGains`. Com ele ligado, o microfone de cada pessoa (`Track.Source.Microphone` com `accountId`) vai para o `VoiceLeveler`; o áudio da tela continua no caminho normal. |
| `lib/actions/devices.ts` + `store/devices.ts` | `voiceLeveler` (padrão `false`), `voiceLevelerTarget` (padrão `medium`), `levelerGains` (só em memória); `setVoiceLeveler`, `setVoiceLevelerTarget`; salvos em `concord:audio` como `leveler` e `levelerTarget`. |
| `components/settings/VoiceSettings.tsx` | Seção "Equalizador automático": interruptor e "Volume-alvo" (Baixo/Médio/Alto, bloqueado com ele desligado). |
| `components/voice/MemberContextMenu.tsx` | Com ele ligado, "Equalizador: +40%", "−25%" ou "sem ajuste" abaixo do volume da pessoa. |

**Fluxo:**

```
faixa no LiveKit com setVolume(0) (o Chrome ainda precisa dela anexada para entregar o áudio WebRTC)
faixa ─► MediaStreamSource ─► Analyser (mede) ─► Gain (automático × volume pedido) ─► destination
volume pedido = deafen ? 0 : silenciado ? 0 : volume da pessoa × volume de saída
```

- **Regras do ajuste:** só mede com fala (bloco acima de -50 dBFS); silêncio e ruído de fundo não sobem o ganho.
  Abaixa em cerca de 1 s e sobe em cerca de 3 s (abaixar rápido evita susto; subir devagar evita "bombear" o
  ruído). Ganho de 0,25 a 3 (−75% a +200%). Cada mudança aplicada com `setTargetAtTime` (sem estalo). O ganho é
  medido antes do volume da pessoa: baixar alguém no botão direito continua valendo por cima do equalizador.
- **Ligar/desligar dentro da sala** troca na hora as faixas de caminho; ao desligar, a faixa volta a tocar com
  `setVolume` como antes. Sair da sala desmonta o `VoiceLeveler` (fecha o `AudioContext`); a próxima sala cria outro.
- **Deafen** no caminho do equalizador zera o ganho (a faixa no LiveKit já está em 0). **Saída escolhida** (B4) vai para o
  `AudioContext.setSinkId`, como no `ChimePlayer`.
- **Aviso do ganho:** `onGainsChange` só dispara quando o ganho arredondado (passos de 5%) muda; contas em 100% não
  aparecem no mapa.
- **Testes:** `lib/leveler/level.test.ts` (nível, convergência, piso, limites, abaixa mais rápido do que sobe),
  `lib/leveler/leveler.test.ts` (nós ligados, voz baixa sobe e alta desce, volume pedido, deafen, remover, saída,
  destroy), `lib/voice.test.ts` (bloco "equalizador automático": caminhos, tela de fora, deafen, alternar na sala,
  sair, alvo/saída, ganho repassado), `lib/actions/devices.test.ts`, `VoiceSettings.test.tsx` e
  `MemberContextMenu.test.tsx`. À mão: 2–3 contas numa sala, uma falando baixo e outra alto; ligar o equalizador e
  conferir o ganho no botão direito e o volume igualando; deafen silencia; trocar a saída; desligar volta ao normal.
- **Problemas conhecidos:** quem fica muito tempo em silêncio mantém o último ganho (de propósito: não sobe ruído).
  Microfone com muito ruído constante acima de -50 dBFS pode ser tratado como fala; a supressão de ruído de quem fala
  (B13) resolve. Log `[equalizador] saída indisponível` = a saída escolhida não deu, tocando na padrão.

## Sons de entrar e sair da sala (B16)

Um som curto quando alguém **entra** na sala de voz em que estou (duas notas subindo) e outro quando alguém **sai**
(descendo). Também toca quando eu mesmo entro ou saio. **Só cliente:** nenhum evento novo.

| Peça | Papel |
|---|---|
| `lib/sounds/chime.ts` | `ChimePlayer`: gera os sons **na hora pela Web Audio** (osciladores senoidais com envelope; sem arquivos de áudio, sem licença para conferir). Volume com teto baixo (25% do máximo no "100%"), usa a saída escolhida (`AudioContext.setSinkId`, quando existe) e junta o mesmo som repetido em menos de 400 ms (`MERGE_WINDOW_MS`). |
| `lib/sounds/transitions.ts` | `roomChanges(prev, next, minhaSala, eu)`: quem apareceu e quem sumiu da minha sala entre dois `voice:state` (função pura; eu fico de fora). |
| `lib/actions/voice-sounds.ts` | `handleVoiceStateChange` (chamado no listener de `voice:state` em `lib/actions/voice.ts`), `enteredVoiceRoom`/`leftVoiceRoom` (chamados em `joinVoice`, `leaveVoice` e na queda da sala), `playVoiceSound`, `previewVoiceSound` (botão Testar). |
| `store/devices.ts` + `lib/actions/devices.ts` | `voiceSoundsEnabled` (padrão ligado) e `voiceSoundsVolume` (padrão 50%), salvos em `concord:audio` (`sounds`); `setVoiceSounds`. Interruptor, volume e "Testar" em Configurações de voz. |

- **Não toca:** fora de uma sala; na carga inicial (o `hello` não passa pelo listener); com deafen; com o interruptor
  desligado; quando só muda mute/deafen/tela de alguém. Quem já estava na sala quando eu entro não conta como "entrou"
  (a lista anterior já tem essas pessoas). Queda do socket do Concord não toca som de saída (só a queda da sala do LiveKit).
- **Várias mudanças juntas** (mesmo `voice:state` ou rajada) viram no máximo um som de cada tipo.
- **Testes:** `lib/sounds/sounds.test.ts` (notas, volume, junção, saída escolhida, sem `setSinkId`, erro de áudio;
  `roomChanges`), `lib/actions/voice-sounds.test.ts` (com socket falso: entra/sai, outras salas, fora de sala,
  lista da minha entrada, deafen, interruptor, trocar de sala, própria entrada/saída, falha ao entrar, queda, Testar),
  `lib/actions/devices.test.ts` e `components/settings/VoiceSettings.test.tsx` (preferência e controles). À mão: três
  janelas na mesma sala; a terceira entra e sai e as outras ouvem os dois sons; com deafen, silêncio.

## Supressão de ruído automática (B13)

Tira teclado, ventilador, som de vídeo vazando e ruído de fundo do microfone **antes de enviar**, sem a pessoa escolher nada. Roda no app
de quem fala (processador da faixa do microfone no `livekit-client`); quem ouve recebe limpo. Um único interruptor
("Supressão de ruído automática", ligado por padrão, salvo em `concord:audio` como `noise`) desliga tudo: microfone cru.

| Peça | Papel |
|---|---|
| `lib/noise/processor.ts` | `AutoNoiseProcessor` (`TrackProcessor` do LiveKit): microfone → seco + (RNNoise → molhado) → volume → portão da sensibilidade (`MicGate`) → faixa publicada. Com o RNNoise carregado, fica no molhado **o tempo todo**; se ele falha no meio, crossfade para o seco (sem estalo, sem republicar). Não mexe na captura: a supressão nativa continua como o microfone foi aberto (ver "Supressão nativa só muda reabrindo a captura"). |
| `lib/noise/engine.ts` | Motor: **RNNoise** (MIT) de `@sapphi-red/web-noise-suppressor`, WASM + AudioWorklet, carregado com `import()` só quando o filtro liga. Os arquivos (`rnnoise*.wasm`, worklet) vão empacotados pelo Vite (`?url`). O WASM é baixado uma vez e o worklet é registrado uma vez por AudioContext. |
| `lib/voice.ts` | `setNoiseSuppression(on)`, `onNoiseModeChange`. Antes de publicar o microfone: `mic.setAudioContext(ctx48k)` + `mic.setProcessor(...)` (um AudioContext a 48 kHz **novo a cada entrada na sala**, fechado no `teardown`, com o vigia do relógio). Ligar/desligar na sala: `stopProcessor`/`setProcessor` + `mic.restartTrack(micCapture(...))`, que reabre a captura com a nativa ligada ou desligada, no mesmo microfone escolhido (o mesmo AudioContext continua). |
| `lib/audio-clock.ts` | `AudioClockWatchdog`: a cada 2 s (`CLOCK_CHECK_MS`) compara o `currentTime` do AudioContext com o relógio real; abaixo de 0,9x (`MIN_CLOCK_RATE`) em 2 medições seguidas, `suspend()` + `resume()`, o log `[voz] áudio do microfone rodava a Nx...; microfone reaberto` e o `VoiceClient` refaz o microfone (`reopenMic`: `stopProcessor` + `restartTrack` + processador novo, o mesmo que desligar e ligar a supressão). Contexto suspenso de propósito não conta. Ver "Voz robotizada" abaixo. |
| `store/devices.ts` | `noiseSuppression` e `noiseMode` (`'advanced' \| 'light-fallback' \| 'off' \| null`), mostrado como frase em Configurações de voz. |

- **Por que sempre ligado (antes era automático):** o modo automático (`NoiseDecider`, removido) só ligava o RNNoise
  com ruído de fundo **constante** acima de -50 dBFS por 2 s, medido pelo percentil 20% do nível. Teclado e áudio de
  vídeo são intermitentes: não subiam esse fundo, e o microfone ficava só com a nativa, que deixa passar os dois. Com a
  supressão ligada, o RNNoise processa tudo. Custo: o worklet roda o tempo todo (antes também rodava, só ficava em
  espera). Voz de vídeo vazando é voz: o RNNoise não tira; contra isso valem o cancelamento de eco (fone/caixa) e a
  sensibilidade (corta nas pausas).
- **Modos:** `advanced` = RNNoise (+ a nativa); `light-fallback` = o RNNoise
  não está disponível (não carregou, erro no AudioWorklet, PC com menos de 3 núcleos, ou o `setProcessor` falhou);
  `off` = desligada pela pessoa; `null` = fora de sala.
- **Nunca derruba a voz:** qualquer falha do filtro cai para a supressão nativa e a pessoa entra/continua falando; só
  aparece um log `[ruído]` e a frase do diálogo muda.
- **Sempre mono (correção do "só do lado esquerdo" e dos picotes):** o RNNoise está configurado com `maxChannels: 1` e
  só processa o canal 0. Com microfone de dois canais (headset USB, placa de som), o canal direito saía zerado, e a
  faixa de saída (`MediaStreamDestination`, com 2 canais por padrão) levava isso adiante. O `livekit-client` publica em
  **estéreo** quando a faixa tem 2 canais e, em estéreo, **desliga RED e DTX**: quem ouvia tinha a voz só no lado
  esquerdo e picotes com a perda de pacotes. Agora o nó do RNNoise e a saída dos dois processadores
  (`createMonoDestination`/`forceMono` em `lib/mic-gain.ts`) mixam para 1 canal, e o microfone é publicado com
  `MIC_PUBLISH` (`forceStereo: false`) em `lib/voice.ts`, então RED e DTX continuam ligados mesmo com microfone
  estéreo cru. Testes: blocos "em mono" de `noise.test.ts` e `mic-gain.test.ts` e "microfone publicado em mono" de
  `voice.test.ts`.
- **Voz robotizada (AudioContext preso a 2/3):** medido no Electron 37 (Chromium 138), em 3 de 7 tentativas: depois de
  um pico de CPU (um jogo, por exemplo), o AudioContext com o worklet do RNNoise passa a andar a **~0,65x** do relógio
  real e **não volta** quando a CPU folga. A faixa publicada entrega só ~2/3 do áudio; quem ouve recebe o resto
  "inventado" pelo Opus (voz metálica) e o jitter buffer cresce sem parar (30 → 320 ms). O estado fica no contexto
  (destruir e recriar o RNNoise no mesmo contexto não destrava); um contexto novo anda a 1x e `suspend()` + `resume()`
  destrava na hora. Cadeia sem AudioWorklet (só o ganho), no mesmo pico, nunca travou. Duas defesas em `lib/voice.ts`:
  o **vigia** (`AudioClockWatchdog`, destrava sozinho em ~4 s) e um **AudioContext novo a cada entrada** (sair e
  entrar recomeça o áudio). Antes o contexto era criado uma vez e reaproveitado entre salas. **Ainda robotizava às vezes** (relato depois do vigia): desligar e ligar a "Supressão de ruído" curava na hora, sem contexto novo; essa troca faz `stopProcessor` + nova captura (`restartTrack`) + processador novo. Por isso o vigia, depois de destravar o relógio, também refaz o microfone desse jeito (`reopenMic` em `lib/voice.ts`; teste "o vigia achando o áudio preso..." em `voice.test.ts`). Não confirmado: se a voz robotizar **sem** o log `[voz] áudio do microfone rodava...` no console, o travamento não reduz o `currentTime` e o vigia não o vê; mande o console (F12, filtro `[voz]`/`[ruído]`) da hora do sintoma.
- **Supressão nativa só muda reabrindo a captura:** no Electron 37 (Chromium 138), `applyConstraints({ noiseSuppression })`
  numa faixa de microfone aberta **resolve sem erro e não muda nada** (`getSettings().noiseSuppression` continua igual e o
  nível medido também). Antes, desligar a supressão dentro da sala deixava a nativa ligada (não era "microfone cru"), e
  ligar numa sala em que se entrou com ela desligada deixava o modo leve sem nenhuma supressão. Agora
  `setNoiseSuppression` reabre a captura com `restartTrack` (o `livekit-client` troca a faixa enviada e mantém o mudo);
  se o microfone não reabre, log `[ruído] não foi possível reabrir o microfone...`. Pelo mesmo motivo, **no modo avançado
  a nativa continua ligada junto com o RNNoise** (o processador tentava desligá-la com `applyConstraints`, sem efeito, e
  essa tentativa foi removida). Desligá-la de verdade a cada troca de modo exigiria reabrir o microfone a cada troca
  (corte no áudio e o processador recomeçando a medição); fica como proposta se a dupla supressão soar "abafada".
- **Verificado no app empacotado** (`electron-builder --dir`, `dist/win-unpacked/concord.exe` com
  `--remote-debugging-port` e um script CDP): o WASM e o worklet ficam dentro do `app.asar`
  (`out/renderer/assets/rnnoise*.wasm`, `workletProcessor-*.js`) e carregam por `file://` sem `asarUnpack` e sem erro de
  CSP (WASM SIMD, ~70 ms). Atenuação medida do nó do RNNoise: ruído rosa -33 dBFS → -47; rosa -47 → -91; marrom -26 → -82;
  branco -35 → -40 (ruído branco é o ponto fraco do RNNoise); tom puro passa intacto. Com microfone falso
  (`--use-fake-device-for-media-stream --use-file-for-fake-audio-capture=<wav>`) tocando ruído rosa: a 40 dBFS cru, o
  analisador (que mede **depois** da nativa, porque a faixa já sai processada do `getUserMedia`) vê -45,5 dBFS e o
  avançado ligava; a -45 dBFS cru, via -50,8 e ficava no leve (a nativa tira só ~5 dB desse ruído). Essa medição é a
  origem da troca para o RNNoise sempre ligado.
- **Núcleos:** o avançado exige 3 ou mais (`navigator.hardwareConcurrency`); qualquer dual-core com hyper-threading já
  informa 4.
- **CSP:** `script-src` ganhou `'wasm-unsafe-eval'` (necessário para compilar WebAssembly; não libera `eval` de JS).
- **Trocar de motor:** outra função com a assinatura de `NoiseEngineLoader` (ex.: o GTCRN do mesmo pacote, ou
  DeepFilterNet3). O resto não muda.
- **Testes:** `lib/noise/noise.test.ts` (processador com Web Audio falso: RNNoise ligado desde o início, motor que
  falha, PC fraco, erro no worklet, destroy, mono),
  `lib/voice.test.ts` (bloco B13: filtro antes de publicar, contexto novo a cada entrada e fechado ao sair, vigia ligado
  e desligado, falha → entra com a nativa, desligado = sem nativa e sem RNNoise (só o processador de volume e sensibilidade), ligar/desligar dentro da sala reabrindo a captura (o
  microfone falso, como o Chromium, ignora `applyConstraints`), mesmo microfone escolhido ao reabrir, microfone que não
  reabre, sair), `lib/actions/devices.test.ts`,
  `lib/audio-clock.test.ts` (vigia: relógio em dia, preso a 2/3, medição lenta isolada, recomeça depois de destravar,
  suspenso de propósito, `stop`, falha ao retomar) e `components/settings/VoiceSettings.test.tsx`. **À mão (o que os testes não medem):** a qualidade e o atraso do filtro
  e o uso de CPU; falar teclando e com ventilador e ouvir na outra janela.

## Botões na miniatura da barra de tarefas (B24)

Como no Discord: em chamada (sala de voz ou chamada privada, `myVoiceChannelId`), passar o mouse no ícone do Concord
na barra de tarefas do Windows mostra 3 botões: **silenciar/ativar microfone**, **desativar/ativar áudio** e **sair
da chamada**. Fora de chamada os botões somem. Só Windows (`BrowserWindow.setThumbarButtons`).

| Peça | Papel |
|---|---|
| `src/shared/thumbar.ts` | Contrato: `ThumbarAction` (`mute`, `deafen`, `leave`), `ThumbarButton` (`action`, `tooltip`, `icon` em data URL PNG), `ThumbarBridge`, `THUMBAR_ICON_SIZE` (32 px) e `THUMBAR_TOOLTIP_MAX` (64). |
| `src/main/thumbar.ts` | `cleanThumbarButtons` (só ações conhecidas, sem repetir, ícone PNG, dica cortada) e `setupThumbar` (IPC `thumbar-buttons` → `setThumbarButtons`; clique manda `thumbar-click` com a ação). O ícone vira `nativeImage` com `scaleFactor` 2 (32 px desenhados = 16 px lógicos, nítido em tela de alta densidade). Fora do Windows não faz nada. Com a janela ainda escondida (ela nasce com `show: false` e o app manda `[]` ao iniciar), guarda só a última lista e aplica no evento `show`: chamar `setThumbarButtons` antes de a janela aparecer devolve `true`, mas o Windows nunca mais mostra os botões dessa janela. |
| `src/preload/index.ts` | `window.api.thumbar`: `setButtons`, `onClick`. |
| `lib/thumbar-icons.tsx` | Ícones desenhados no app: o ícone do lucide (`Mic`, `MicOff`, `Headphones`, `HeadphoneOff`, `PhoneOff`) vira SVG (`renderToStaticMarkup`) e depois PNG num canvas. Ligado em branco; desligado e sair na cor do token `--destructive` (mesma do selo das notificações). |
| `lib/actions/thumbar.ts` | `startThumbar` (chamado em `main.tsx`): acompanha a store e manda os botões só quando microfone/áudio/estar em chamada mudam; clique chama `toggleMute`, `toggleDeafen` e `leaveVoice` (as mesmas ações dos botões do `UserPanel`). |

**Regras:**
- O microfone aparece silenciado com `muted`, sem microfone (`noMic`) ou sem permissão de falar (`voiceCanSpeak`),
  igual ao que os outros veem; o clique nesses casos dá o mesmo aviso do botão do app.
- Os 5 ícones são desenhados uma vez por abertura do app (cache em memória); se o canvas falhar, nenhum botão é posto
  (o Windows não aceita botão sem ícone).
- Saiu da chamada enquanto os ícones eram desenhados: os botões não aparecem depois.

**Testes:** `src/main/thumbar.test.ts` (validação, Windows × outros sistemas, ícone em 2x, clique avisa a ação),
`lib/actions/thumbar.test.ts` (aparecer/sumir, troca de ícone e dica, sem microfone/sem `speak`, sem reenviar à toa,
corrida com o desenho, clique) e `lib/thumbar-icons.test.ts` (SVG do tamanho e cor certos). **À mão (Windows):**
entrar numa sala, passar o mouse no ícone da barra de tarefas, clicar nos 3 botões e conferir que o ícone troca e que
a outra janela vê o silêncio; sair e os botões somem.

**Problemas conhecidos:** o Windows só mostra os botões depois que a janela apareceu na barra de tarefas; reiniciar o
Explorer tira os botões até o próximo estado mudar (entrar, silenciar etc.).

## Pressione para falar (B20)

Modo em que o microfone **só abre enquanto uma tecla (ou botão do mouse) está pressionada**, mesmo com um jogo em
primeiro plano. Fica em Configurações de voz ("Pressione para falar"), é preferência desta máquina (`concord:ptt`:
`enabled`, `binding`, `sounds`) e vem desligado. Tecla padrão: **V**.

| Peça | Papel |
|---|---|
| `src/shared/push-to-talk.ts` | `PttBinding` (`kind: 'key' \| 'mouse'`, `code`, `label`), `PttConfig`, `PushToTalkBridge`, `cleanBinding`/`cleanPttConfig`, `PTT_RELEASE_DELAY_MS` (200 ms), `PTT_CAPTURE_TIMEOUT_MS` (10 s), `PTT_MOUSE_BUTTONS` (3, 4, 5). |
| `src/main/push-to-talk.ts` | `createPushToTalkController` (lógica, testável) e `setupPushToTalk` (IPC `ptt-config`, `ptt-capture`; avisos `ptt-change` e `ptt-unavailable` para a janela principal). Nomes das teclas em `keyLabel`. |
| `src/preload/index.ts` | `window.api.pushToTalk`: `setConfig`, `capture`, `onChange`, `onUnavailable`. |
| `lib/actions/push-to-talk.ts` | Preferência, `syncMicGate`, `handlePttChange` (abre/fecha + som), `setPushToTalk`, `setPttSounds`, `choosePttKey`, `startPushToTalk` (chamado em `main.tsx`; `disconnect` recarrega a preferência). |
| `store/push-to-talk.ts` | `pushToTalk`, `pttBinding`, `pttSounds`, `pttPressed`, `pttCapturing`, `pttAvailable`. |
| `lib/voice.ts` | `setMicGate(open)`: portão do microfone separado do mute (`micSilenced = muted \|\| gateClosed`). |
| `components/voice/PushToTalk.tsx` | `PushToTalkSettings` (seção do diálogo) e `PushToTalkHint` (indicador "Pressione V para falar" / "Microfone aberto" na sala e no painel da chamada). |
| `lib/sounds/chime.ts` | Sons `ptt-on` (Lá5) e `ptt-off` (Mi5), uma nota curta cada. |

**Por que `uiohook-napi`:** o `globalShortcut` do Electron só avisa quando o atalho é pressionado, nunca quando é solto.
O `uiohook-napi` (MIT, N-API com binários prontos para Windows/macOS/Linux, sem compilar e sem `electron-rebuild`)
é um gancho de teclado e mouse do sistema inteiro. Está em `dependencies` (vai no instalador; o
`externalizeDepsPlugin` deixa fora do bundle) e é carregado com `require` só na primeira vez que o gancho é preciso:
se o binário faltar, o resto do app continua e a janela recebe `ptt-unavailable` (o modo desliga com aviso).
O `electron-builder.yml` tem `npmRebuild: false`: sem isso o `npm run dist` tentava recompilar o `uiohook-napi` com
o `node-gyp` (exige Python e Visual Studio) mesmo ele já trazendo o binário pronto em `prebuilds/win32-x64`.

**Fluxo:** ligar o modo → `setConfig({ enabled: true, binding })` → o main liga o gancho → tecla pressionada →
`ptt-change true` → `pttPressed` + `voice.setMicGate(true)` (+ som `ptt-on`) → solta → depois de 200 ms
`ptt-change false` → portão fecha (+ `ptt-off`).

**Regras:**
- **Privacidade:** o gancho só roda com o modo ligado e uma tecla escolhida, ou enquanto a pessoa escolhe a tecla.
  Só a tecla escolhida é comparada; nenhuma outra tecla sai do processo principal.
- **Não é "silenciado":** o portão fechado não muda `muted` no `voice:join`/`voice:update`; os outros não veem o ícone
  de microfone cortado, só deixam de ouvir (o LiveKit recebe o `mute()` da faixa). O "falando" da própria pessoa some.
- Silenciado (mute/deafen), sem microfone ou sem `speak` ganham do portão: pressionar não abre nada e não toca som.
- A repetição automática do teclado (tecla segurada) não conta; pressionar de novo dentro dos 200 ms mantém aberto.
- Trocar a tecla ou desligar com a tecla pressionada fecha o microfone na hora.
- Escolher a tecla: a próxima tecla ou botão do meio/lateral do mouse; clique esquerdo/direito são ignorados; Esc ou
  10 s sem nada = desiste. Durante a escolha a tecla atual não abre o microfone.
- O som respeita o interruptor da seção e usa o volume dos sons de entrar/sair (B16) e a saída escolhida (B4).
- No navegador (`npm run dev` sem Electron) não existe a ponte: a seção mostra "Disponível só no app instalado".

**Testes:** `src/main/push-to-talk.test.ts` (gancho só quando precisa, indisponível, pressionar/repetir/soltar com
atraso, mouse, trocar tecla, escolher tecla, Esc, tempo esgotado, nomes), `src/shared/push-to-talk.test.ts`
(validação), `lib/actions/push-to-talk.test.ts` (preferência, portão, sons, trocar tecla, indisponível, fora do
Electron), `lib/voice.test.ts` (bloco B20: portão fechado entra mudo mas não "silenciado", abre/fecha, mute ganha),
`lib/sounds/sounds.test.ts` e `components/voice/PushToTalk.test.tsx`. **À mão:** com um jogo (ou outro programa) na
frente, segurar a tecla e conferir na outra janela que ela ouve e vê o "falando"; soltar e o som some.

**Problemas conhecidos:**
- macOS exige permissão de **Acessibilidade/Monitoramento de entrada** para o gancho; sem ela, nenhuma tecla chega
  (ainda não há aviso específico; o Concord hoje só gera instalador Windows).
- Jogos rodando **como administrador** no Windows não repassam teclas para programas sem privilégio: o push-to-talk
  não vê a tecla enquanto esse jogo está em foco (mesma limitação do Discord; rodar o Concord como administrador resolve).
- A tecla escolhida continua chegando aos outros programas (não é "engolida"): escolher uma tecla que o jogo não usa.

## Limites e evolução

- **Escala:** o SFU aguenta salas grandes (dezenas de pessoas); o gargalo passa a ser a banda/CPU do servidor do
  LiveKit, não de cada cliente.
- **NAT:** em dev o LiveKit usa UDP 7882 e TCP 7881 (fallback). Entre redes restritivas (4G, empresas), ative o
  TURN embutido do LiveKit (`turn.enabled` em `livekit.yaml`, com domínio e TLS) antes de ir para a internet.
- **Volume acima de 100%:** precisaria de `webAudioMix` e de refazer o deafen sobre a Web Audio.
- **Teste de microfone** (medidor de nível no diálogo) ainda não existe.
- **Supressão de ruído e CPU:** o "se adapta ao PC" hoje é por núcleos (≥ 3) e por erro no AudioWorklet; ainda não
  mede atraso real do processamento. Se o RNNoise pesar em algum PC, o próximo passo é medir a carga do worklet e
  cair para o leve automaticamente.
- **Áudio da tela sem eco:** o Electron ≥ 43.4.0 respeita `restrictOwnAudio: true` no
  `setDisplayMediaRequestHandler` (exclui o próprio app do loopback no Windows/macOS). O projeto está no Electron 37,
  então a correção definitiva exige subir o Electron. Enquanto isso, quem assiste pode silenciar ou baixar o áudio
  da tela de quem compartilha (`ScreenAudioControl`).

## Depuração

1. Servidor: o log ao iniciar mostra `Voz (LiveKit): <url>` ou `desativada`. Falhas da API do LiveKit aparecem
   como `[livekit] ... falhou`.
2. LiveKit: `docker compose logs -f livekit` mostra quem entrou, candidatos ICE e erros de token.
3. App: no DevTools do Electron (Ctrl+Shift+I), filtre o console por `[voz]` (`livekit-client` também loga lá).
4. "Não foi possível conectar ao servidor de voz": o LiveKit não está rodando, `LIVEKIT_URL` aponta para um
   endereço que o app não alcança (ex.: `localhost` em outro PC) ou as chaves de `server/.env` não batem com
   `livekit.yaml`.
5. Conecta mas não passa áudio: ICE não fecha. Confira `LIVEKIT_NODE_IP` e a porta 7882/UDP no firewall (ver
   `docs/areas/dev-workflow.md`). `chrome://webrtc-internals` numa janela do Electron mostra bytes enviados/recebidos.
6. Microfone negado: `main/index.ts` libera `media` em `setPermissionRequestHandler`. O toast traduz
   `NotAllowedError`, `NotFoundError` e `NotReadableError`.
7. Testar sozinho numa máquina: duas janelas no mesmo PC funcionam, mas dá microfonia sem fone.
8. Trocou de fone e não ouve nada: a saída salva pode ser um aparelho desconectado; volte para "Padrão do
   sistema" em Configurações de voz. Alguém baixinho ou mudo: botão direito na pessoa e confira o volume e o
   "Silenciar" (ficam salvos por conta, neste computador; o ícone de alto-falante cortado indica silenciado por você).
9. Não toca o som de entrar/sair: confira em Configurações de voz se o interruptor está ligado, o volume acima de 0 e
   se você não está em deafen; o botão "Testar" toca mesmo com o interruptor desligado.
10. Outros me ouvem baixo/alto demais: confira o "Volume do microfone" em Configurações de voz (100% = como o
    sistema entrega). Ouço todo mundo baixo: "Volume de saída" (multiplica o volume de cada pessoa). Log
    `[voz] não foi possível ajustar o volume do microfone` = o processador não entrou (o áudio segue a 100%).
11. Supressão de ruído "indisponível neste computador": veja no console o log `[ruído]` (WASM bloqueado pela CSP,
    AudioWorklet sem suporte, menos de 3 núcleos). A voz continua com a supressão nativa. Som "abafado" ou robótico:
    desligue o interruptor para comparar com o microfone cru. Robótico que começa no meio da chamada, uma pessoa por
    vez, e passa ao sair e entrar: veja no console de quem fala o log `[voz] áudio do microfone rodava a Nx` (o vigia
    destravou o AudioContext; seção "Voz robotizada"). Para medir: `ctx.currentTime` contra `performance.now()`.
    **No app instalado** o Ctrl+Shift+I não abre o DevTools (o `optimizer.watchWindowShortcuts` bloqueia em produção):
    feche o Concord, abra `%LOCALAPPDATA%\Programs\concord\concord.exe --remote-debugging-port=9222`, vá em
    `edge://inspect` (ou `chrome://inspect`) no navegador, "Configure..." com `localhost:9222`, e clique em "inspect"
    na página `index.html`. Roteiro do filtro: entre numa sala, abra Configurações → Voz e vídeo e leia a frase do
    modo; com um ventilador ou chiado perto do microfone, em ~4 s ela passa para o avançado; no console não deve haver
    `[ruído]`. Desligar e religar o interruptor na sala reabre o microfone (um corte curto no áudio é esperado).
12. Voz de alguém só num lado do fone, ou picotando: confira no `chrome://webrtc-internals` de quem fala se o
    `outbound-rtp` de áudio está com 1 canal e o SDP sem `stereo=1`. Com 2 canais, o microfone saiu do caminho
    mono (`MIC_PUBLISH` e `forceMono`, seção "Supressão de ruído automática"). Picote com 1 canal = rede: veja
    `packetsLost` e `jitter` no `inbound-rtp` de quem ouve.
13. Equalizador ligado e alguém continua baixo: o ganho para em 300% (veja "Equalizador: +200%" no botão direito);
    o microfone da pessoa está baixo demais e ela precisa subir o "Volume do microfone". "sem ajuste" o tempo todo:
    a pessoa ainda não falou acima do piso de fala ou o equalizador não entrou (veja `[equalizador]` no console).
