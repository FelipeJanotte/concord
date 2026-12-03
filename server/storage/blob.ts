/**
 * `FileStorage` no Vercel Blob (store privado), usado quando o servidor roda na Vercel: o disco das funções é
 * temporário e não é compartilhado entre instâncias. Cada tipo de arquivo fica numa pasta do store
 * (`uploads/<id>`, `sounds/<id>`, `avatars/<id>`, `embeds/<id>`).
 *
 * Autenticação: na Vercel o SDK usa o token OIDC da função + `BLOB_STORE_ID` (variáveis que a Vercel põe ao ligar o
 * store ao projeto); fora dela, `BLOB_READ_WRITE_TOKEN`. Os arquivos nunca ficam públicos: o servidor confere a
 * permissão e repassa os bytes, como faz com o disco.
 */
import { Readable } from 'node:stream'
import type { ReadableStream as WebReadableStream } from 'node:stream/web'
import { del, get, list, put } from '@vercel/blob'
import { isUuid } from '../repo/util'
import type { FileStorage } from './index'

/** Partes do SDK que o storage usa (os testes trocam por uma versão em memória). */
export interface BlobApi {
  put: typeof put
  get: typeof get
  del: typeof del
  list: typeof list
}

const sdk: BlobApi = { put, get, del, list }

export function blobStorage(folder: string, api: BlobApi = sdk): FileStorage {
  const pathname = (id: string): string => {
    if (!isUuid(id)) throw new Error(`id de arquivo inválido: ${id}`)
    return `${folder}/${id}`
  }

  async function listAll(): Promise<{ id: string; savedAt: number }[]> {
    const files: { id: string; savedAt: number }[] = []
    let cursor: string | undefined
    do {
      const page = await api.list({ prefix: `${folder}/`, cursor })
      for (const blob of page.blobs) {
        const id = blob.pathname.slice(folder.length + 1)
        if (isUuid(id)) files.push({ id, savedAt: new Date(blob.uploadedAt).getTime() })
      }
      cursor = page.hasMore ? page.cursor : undefined
    } while (cursor)
    return files
  }

  return {
    async save(id, data) {
      // Se `data` falhar no meio (ex.: passou do limite), o put rejeita e nada fica salvo.
      await api.put(pathname(id), data, { access: 'private', addRandomSuffix: false, allowOverwrite: true })
    },

    async open(id) {
      if (!isUuid(id)) return null
      const found = await api.get(pathname(id), { access: 'private' })
      if (!found || found.statusCode !== 200) return null
      return { stream: Readable.fromWeb(found.stream as WebReadableStream<Uint8Array>), size: found.blob.size }
    },

    async remove(id) {
      if (!isUuid(id)) return
      await api.del(pathname(id))
    },

    async list() {
      return (await listAll()).map((f) => f.id)
    },

    async listSavedBefore(cutoff) {
      return (await listAll()).filter((f) => f.savedAt < cutoff).map((f) => f.id)
    }
  }
}
