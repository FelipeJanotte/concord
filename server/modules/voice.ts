/**
 * Salas de voz: valida a entrada, emite o token do LiveKit (o áudio e a tela passam
 * pelo LiveKit, não por aqui) e mantém a lista de quem está em cada sala. Skill `concord-voice`.
 *
 * Permissões (v2, skill `concord-permissions`): entrar exige `view` + `connect`; o token
 * sai com microfone se `speak` e tela se `share`; cada um só vê o `voice:state` das salas
 * que pode ver; `applyVoiceAccess` reaplica tudo quando cargos ou regras mudam.
 *
 * Moderação (B6, `server/modules/moderation.ts`): `kickFromVoice` tira uma conexão da sala e
 * `setServerMuted` silencia uma conta para todos (entra no cálculo do `speak`, então vale no
 * token, ao vivo no LiveKit e se a pessoa sair e voltar). O silêncio fica no banco (`server_mutes`,
 * `server/repo/moderation.ts`), carregado no `init`: sobrevive a reiniciar o servidor.
 */
import {
  can,
  channelPermissions,
  MAX_WATCHED_SCREENS,
  SCREEN_PREVIEW_MAX_CHARS,
  SCREEN_PREVIEW_PREFIX,
  type AccessState,
  type ScreenPreviewResult,
  type VoicePermissions,
  type VoiceState
} from '../../src/shared/types'
import { accessSnapshot, allowed, currentAccess, dmMembersOf } from '../access'
import { once, onPurge, SharedMap, SharedSet } from '../cluster'
import { guard, users, type AppServer, type ServerModule } from '../context'
import { closeRoom, createVoiceCredentials, kickFromRoom, liveKitConfig, updateVoicePermissions } from '../livekit'
import { limiters, retryText } from '../middleware/rate-limit'
import { findChannel } from '../repo/channels'
import { listServerMutes, setServerMute } from '../repo/moderation'
import { isTimedOut, onTimeoutsChange } from './timeouts'

// Tudo compartilhado entre instâncias (`server/cluster.ts`). Objeto lido daqui e alterado precisa de `set` de novo.

/** socket.id → estado de voz */
const voice = new SharedMap<VoiceState>('voice:state', { scope: 'connection' })
/** socket.id → o que o token/LiveKit permite publicar agora (para só atualizar o que mudou) */
const published = new SharedMap<VoicePermissions>('voice:published', { scope: 'connection' })
/**
 * socket.id → a escolha da própria pessoa (botão de microfone, sem microfone), separada do silêncio
 * forçado (sem `speak`, moderador). Quando ela volta a poder falar, o `muted` da lista volta a ser
 * isto na hora, sem esperar o app avisar (antes ficava "mutada" até clicar para se desmutar).
 */
const selfMuted = new SharedMap<boolean>('voice:self-muted', { scope: 'connection' })
/** contas silenciadas por um moderador (B6): cache do banco (`server_mutes`), carregado no `init`. */
const serverMuted = new SharedSet('voice:server-muted', { scope: 'global' })
/** prévia da tela (data URL grande e passageira): só avisa as outras instâncias, não guarda no Redis */
const screenPreviews = new SharedMap<string>('voice:previews', { scope: 'connection', persist: false })
const watchRequests = new SharedMap<string[]>('voice:watching', { scope: 'connection' })

const PREVIEW_UNAVAILABLE: ScreenPreviewResult = { ok: false, error: 'Prévia indisponível' }

function isScreenPreview(image: unknown): image is string {
  return typeof image === 'string' && image.startsWith(SCREEN_PREVIEW_PREFIX) && image.length <= SCREEN_PREVIEW_MAX_CHARS
}

async function canPreview(accountId: string, channelId: string): Promise<boolean> {
  return (await allowed(accountId, 'view', channelId)) && (await allowed(accountId, 'connect', channelId))
}

export const voiceStates = (): VoiceState[] => [...voice.values()]

function isScreenList(ids: unknown): ids is string[] {
  return Array.isArray(ids) && ids.length <= MAX_WATCHED_SCREENS && ids.every((id) => typeof id === 'string')
}

function sameIds(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((id, i) => b[i] === id)
}

function inSameRoom(viewer: VoiceState, screenId: string): boolean {
  return screenId !== viewer.userId && voice.get(screenId)?.channelId === viewer.channelId
}

function watchedScreens(viewer: VoiceState): string[] {
  return (watchRequests.get(viewer.userId) ?? []).filter((id) => voice.get(id)?.sharing)
}

function forgetScreen(screenId: string): void {
  for (const [viewerId, ids] of watchRequests) {
    if (ids.includes(screenId)) watchRequests.set(viewerId, ids.filter((id) => id !== screenId))
  }
}

function forgetConnection(socketId: string): void {
  watchRequests.delete(socketId)
  forgetScreen(socketId)
}

function voicePermissions(access: AccessState, accountId: string, channelId: string): VoicePermissions {
  const perms = channelPermissions(access, accountId, channelId)
  return { canSpeak: perms.has('speak') && !isServerMuted(accountId), canShare: perms.has('share'), canVideo: perms.has('video') }
}

/** Permissões de voz em qualquer sala: numa DM valem os membros e o bloqueio (`allowed`), não os cargos. */
async function voicePermissionsIn(accountId: string, channelId: string): Promise<VoicePermissions> {
  if (!dmMembersOf(channelId)) return voicePermissions(await currentAccess(), accountId, channelId)
  return { canSpeak: await allowed(accountId, 'speak', channelId), canShare: await allowed(accountId, 'share', channelId), canVideo: await allowed(accountId, 'video', channelId) }
}

/** A conta vê a sala? Numa DM, só os dois membros (nem a dona); nas outras, a regra dos cargos. */
function seesRoom(access: AccessState, accountId: string, channelId: string): boolean {
  const dm = dmMembersOf(channelId)
  return dm ? dm.includes(accountId) : can(access, accountId, 'view', channelId)
}

/** Sala de voz em que a conexão está (ou undefined). */
export function voiceChannelOf(socketId: string): string | undefined {
  return voice.get(socketId)?.channelId
}

/** Conexões que estão na sala de voz `channelId`. */
export function voiceSocketsIn(channelId: string): string[] {
  return voiceStates()
    .filter((v) => v.channelId === channelId)
    .map((v) => v.userId)
}

/** Estado de voz que a conta pode ver (quem está em sala privada não aparece para quem não vê a sala). */
export function voiceStatesFor(accountId: string, socketId?: string): VoiceState[] {
  const access = accessSnapshot()
  const room = socketId ? voiceChannelOf(socketId) : undefined
  return voiceStates()
    .filter((v) => seesRoom(access, accountId, v.channelId))
    .map((v) => (room && v.channelId === room ? { ...v, watching: watchedScreens(v) } : v))
}

/** Quem quer saber quando as salas mudam (B8: a chamada acaba quando os dois saem da sala da conversa). */
const roomListeners = new Set<(io: AppServer) => void>()

/** Registra um aviso chamado depois de toda mudança nas salas (junto com o `voice:state`). */
export function onVoiceRoomsChange(fn: (io: AppServer) => void): void {
  roomListeners.add(fn)
}

/** `voice:state` (sempre a lista completa que cada conexão pode ver), para as conexões de todas as instâncias. */
export function emitVoice(io: AppServer): void {
  for (const [socketId, user] of users) io.to(socketId).emit('voice:state', voiceStatesFor(user.accountId, socketId))
  for (const fn of roomListeners) fn(io)
}

/**
 * Ponto único chamado depois de qualquer mudança de cargos/membros/regras (A4):
 * quem perdeu `view`/`connect` sai da sala (e do LiveKit); quem continua tem
 * `speak`/`share` atualizados ao vivo no LiveKit (sem `speak` fica silenciado, sem
 * `share` a tela para). No fim, cada um recebe o `voice:state` das salas que vê.
 */
export function applyVoiceAccess(io: AppServer, access: AccessState): void {
  for (const current of voiceStates()) {
    const socketId = current.userId
    const accountId = users.get(socketId)?.accountId
    if (!accountId) continue
    // conversa privada: cargos e regras não valem (o bloqueio é tratado por `leaveDmVoice`)
    if (dmMembersOf(current.channelId)) continue
    if (!can(access, accountId, 'connect', current.channelId)) {
      leaveVoice(io, socketId, { emit: false })
      continue
    }
    const state: VoiceState = { ...current, serverMuted: isServerMuted(accountId) }
    const next = voicePermissions(access, accountId, state.channelId)
    const before = published.get(socketId)
    if (before && before.canSpeak === next.canSpeak && before.canShare === next.canShare && before.canVideo === next.canVideo) {
      if (state.serverMuted !== current.serverMuted) voice.set(socketId, state)
      continue
    }
    published.set(socketId, next)
    // sem `speak` aparece silenciado; voltou a poder falar: volta ao que a própria pessoa escolheu
    state.muted = !next.canSpeak || (selfMuted.get(socketId) ?? state.muted)
    if (!next.canShare) {
      state.sharing = false
      screenPreviews.delete(socketId)
      forgetScreen(socketId)
    }
    voice.set(socketId, state)
    if (liveKitConfig) void updateVoicePermissions(liveKitConfig, state.channelId, socketId, next)
  }
  emitVoice(io)
}

function leaveVoice(io: AppServer, socketId: string, { emit = true } = {}): void {
  const state = voice.get(socketId)
  if (!state) return
  voice.delete(socketId)
  published.delete(socketId)
  selfMuted.delete(socketId)
  screenPreviews.delete(socketId)
  forgetConnection(socketId)
  if (liveKitConfig) void kickFromRoom(liveKitConfig, state.channelId, socketId)
  if (emit) emitVoice(io)
}

/** A conta está silenciada por um moderador? */
export function isServerMuted(accountId: string): boolean {
  return serverMuted.has(accountId) || isTimedOut(accountId)
}

/** Tira a conexão `socketId` da sala (moderação). Devolve o estado que ela tinha, ou undefined se não estava em sala. */
export function kickFromVoice(io: AppServer, socketId: string): VoiceState | undefined {
  const state = voice.get(socketId)
  if (!state || !users.has(socketId)) return undefined
  leaveVoice(io, socketId)
  return state
}

/**
 * Silencia (ou tira o silêncio) da conta para todos. Vale para todas as conexões dela
 * nas salas e para as próximas entradas; no LiveKit o microfone deixa de ser aceito.
 * Grava no banco antes de aplicar: se a gravação falhar, nada muda (e o erro sobe para o `guard`).
 */
export async function setServerMuted(io: AppServer, accountId: string, muted: boolean, mutedBy: string | null = null): Promise<void> {
  await setServerMute(accountId, muted, mutedBy)
  if (muted) serverMuted.add(accountId)
  else serverMuted.delete(accountId)
  applyVoiceAccess(io, accessSnapshot())
}

/**
 * Bloqueio entre duas contas (v3): quem estiver na sala de voz da conversa delas sai (e do LiveKit).
 * Chamado pelo `friend:block`; emite `voice:state` se alguém saiu.
 */
export function leaveDmVoice(io: AppServer, dmChannelId: string): void {
  let changed = false
  for (const state of voiceStates()) {
    if (state.channelId !== dmChannelId || !users.has(state.userId)) continue
    leaveVoice(io, state.userId, { emit: false })
    changed = true
  }
  if (changed) emitVoice(io)
}

/** Tira todo mundo de uma sala (usado quando o canal é apagado). Não emite `voice:state`. */
export function clearVoiceChannel(_io: AppServer, channelId: string): void {
  for (const [sid, state] of voice) {
    if (state.channelId !== channelId) continue
    voice.delete(sid)
    published.delete(sid)
    selfMuted.delete(sid)
    screenPreviews.delete(sid)
    forgetConnection(sid)
  }
  // Sempre encerra: pode haver alguém no LiveKit que a lista não conhece (o 404 é ignorado).
  if (liveKitConfig) void closeRoom(liveKitConfig, channelId)
}

export const voiceModule: ServerModule = {
  /** Silêncios guardados no banco (B6): valem desde a primeira entrada depois de o servidor subir. */
  async init(io) {
    const fromDb = new Set(await listServerMutes())
    for (const accountId of [...serverMuted]) if (!fromDb.has(accountId)) serverMuted.delete(accountId)
    for (const accountId of fromDb) serverMuted.add(accountId)
    onTimeoutsChange((io) => applyVoiceAccess(io, accessSnapshot()))
    // conexões de uma instância que sumiu saíram da lista: todo mundo recebe a lista nova (uma instância só)
    onPurge((dropped) => {
      const ids = dropped.get('voice:state')
      if (!ids?.length) return
      void once(`purge-voice:${ids.sort().join()}`).then((mine) => mine && emitVoice(io))
    })
  },

  socket(io, socket) {
    socket.on('voice:join', (payload, ack) => {
      if (typeof ack !== 'function') return
      void guard('voice:join', async () => {
        const user = socket.data.user
        if (!user) return ack({ ok: false, error: 'Não autenticado' })
        if (!liveKitConfig) return ack({ ok: false, error: 'A voz não está configurada neste servidor' })
        const found = typeof payload?.channelId === 'string' ? await findChannel(payload.channelId) : undefined
        // sala de voz da comunidade ou conversa privada (v3: chamada entre os dois membros)
        const channel = found && (found.type === 'voice' || found.type === 'dm') ? found : undefined
        // Sem permissão de ver, responde como se o canal não existisse (não revela salas privadas).
        if (!channel || !(await allowed(user.accountId, 'view', channel.id))) {
          return ack({ ok: false, error: 'Canal de voz não encontrado' })
        }
        if (!(await allowed(user.accountId, 'connect', channel.id))) {
          // numa DM o único motivo é bloqueio: a mensagem não diz quem bloqueou
          const error = channel.type === 'dm' ? 'Não foi possível entrar na chamada' : 'Você não tem permissão para entrar nesta sala'
          return ack({ ok: false, error })
        }
        // Sem `speak`, entra só para ouvir (e os outros veem silenciado); sem `share`, sem tela.
        const permissions = await voicePermissionsIn(user.accountId, channel.id)
        const credentials = await createVoiceCredentials(liveKitConfig, user, channel.id, permissions)
        if (!socket.connected) return
        // Trocar de sala: sai da anterior (inclusive no LiveKit) antes de entrar na nova.
        if (voice.get(socket.id)?.channelId !== channel.id) leaveVoice(io, socket.id)
        voice.set(socket.id, {
          userId: socket.id,
          channelId: channel.id,
          muted: !!payload.muted || !permissions.canSpeak,
          serverMuted: isServerMuted(user.accountId),
          deafened: !!payload.deafened,
          // Entrar (ou trocar de sala) começa sem tela; o app avisa com voice:sharing ao publicar.
          sharing: false
        })
        published.set(socket.id, permissions)
        selfMuted.set(socket.id, !!payload.muted)
        screenPreviews.delete(socket.id)
        forgetConnection(socket.id)
        ack({ ok: true, ...credentials, ...permissions })
        emitVoice(io)
      })
    })

    socket.on('voice:leave', () => leaveVoice(io, socket.id))

    socket.on('voice:update', (payload) => {
      const state = voice.get(socket.id)
      if (!state) return
      const canSpeak = published.get(socket.id)?.canSpeak !== false
      // Sem poder falar o app sempre manda "mutado" (por causa do silêncio): isso não é escolha da
      // pessoa e não pode ficar valendo depois que o moderador tirar o silêncio.
      if (canSpeak) selfMuted.set(socket.id, !!payload?.muted)
      // quem não pode falar continua aparecendo silenciado
      voice.set(socket.id, { ...state, muted: !!payload?.muted || !canSpeak, deafened: !!payload?.deafened })
      emitVoice(io)
    })

    socket.on('voice:sharing', (sharing) => {
      const state = voice.get(socket.id)
      if (!state || typeof sharing !== 'boolean' || state.sharing === sharing) return
      // sem `share` não aparece "ao vivo" (o LiveKit também não aceita a tela)
      if (sharing && published.get(socket.id)?.canShare === false) return
      voice.set(socket.id, { ...state, sharing })
      if (!sharing) {
        screenPreviews.delete(socket.id)
        forgetScreen(socket.id)
      }
      emitVoice(io)
    })

    socket.on('voice:watching', (screenIds) => {
      const state = voice.get(socket.id)
      if (!state || !isScreenList(screenIds)) return
      if (!limiters.screenWatching.take(socket.id).ok) return
      const next = [...new Set(screenIds)].filter((id) => inSameRoom(state, id))
      if (sameIds(next, watchRequests.get(socket.id) ?? [])) return
      watchRequests.set(socket.id, next)
      emitVoice(io)
    })

    socket.on('voice:preview', (image) => {
      if (!voice.get(socket.id)?.sharing || !isScreenPreview(image)) return
      if (!limiters.screenPreview.take(socket.id).ok) return
      screenPreviews.set(socket.id, image)
    })

    socket.on('voice:preview-get', (userId, ack) => {
      if (typeof ack !== 'function') return
      void guard('voice:preview-get', async () => {
        const user = socket.data.user
        const state = typeof userId === 'string' ? voice.get(userId) : undefined
        if (!user || !state?.sharing || !(await canPreview(user.accountId, state.channelId))) return ack(PREVIEW_UNAVAILABLE)
        const limited = limiters.screenPreviewGet.take(user.accountId)
        if (!limited.ok) return ack({ ok: false, error: `Muitos pedidos de prévia. ${retryText(limited.retryAfterMs)}` })
        ack({ ok: true, image: screenPreviews.get(state.userId) ?? null })
      })
    })

    socket.on('disconnect', () => leaveVoice(io, socket.id))
  }
}
