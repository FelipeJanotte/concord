/**
 * Onde ficam os bytes dos arquivos (anexos, sons, fotos de perfil, imagens de prévia de link).
 * Em disco (`DATA_DIR/<pasta>/<id>`) no dev e no Docker; no Vercel Blob quando o projeto tem um store ligado
 * (`BLOB_STORE_ID` ou `BLOB_READ_WRITE_TOKEN`), que é o caso na Vercel (`storage/blob.ts`).
 * O resto do servidor só usa a interface `FileStorage`.
 */
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { UPLOAD_DIR } from '../config'
import { isUuid } from '../repo/util'
import { blobStorage } from './blob'

export interface FileStorage {
  /** Grava tudo o que vier de `data`. Se `data` falhar, nada fica salvo. */
  save(id: string, data: Readable): Promise<void>
  /** Stream do arquivo, ou null se não existir. */
  open(id: string): Promise<{ stream: Readable; size: number } | null>
  remove(id: string): Promise<void>
  /** Todos os ids guardados (para achar arquivos sem registro no banco). */
  list(): Promise<string[]>
  /**
   * Ids gravados antes de `cutoff` (ms). As limpezas de órfãos usam isto com uma folga: com várias instâncias, um
   * arquivo recém-gravado pode ainda não ter registro no banco (o envio está no meio, em outra instância).
   */
  listSavedBefore(cutoff: number): Promise<string[]>
}

/** Folga das limpezas de órfãos: arquivo mais novo que isto nunca é tratado como órfão. */
export const ORPHAN_GRACE_MS = 10 * 60 * 1000

export function diskStorage(dir: string): FileStorage {
  const path = (id: string): string => {
    if (!isUuid(id)) throw new Error(`id de arquivo inválido: ${id}`)
    return join(dir, id)
  }

  return {
    async save(id, data) {
      await mkdir(dir, { recursive: true })
      const final = path(id)
      const partial = `${final}.part`
      try {
        await pipeline(data, createWriteStream(partial, { flags: 'wx' }))
        await rename(partial, final)
      } catch (err) {
        await rm(partial, { force: true })
        throw err
      }
    },

    async open(id) {
      if (!isUuid(id)) return null
      try {
        const info = await stat(path(id))
        return { stream: createReadStream(path(id)), size: info.size }
      } catch {
        return null
      }
    },

    async remove(id) {
      if (!isUuid(id)) return
      await rm(path(id), { force: true })
    },

    async list() {
      try {
        return (await readdir(dir)).filter((name) => isUuid(name))
      } catch {
        return []
      }
    },

    async listSavedBefore(cutoff) {
      const old: string[] = []
      for (const id of await this.list()) {
        const info = await stat(path(id)).catch(() => null)
        if (info && info.mtimeMs < cutoff) old.push(id)
      }
      return old
    }
  }
}

/** Tem store do Vercel Blob configurado? */
export function usesBlob(env: NodeJS.ProcessEnv = process.env): boolean {
  return !!(env.BLOB_STORE_ID?.trim() || env.BLOB_READ_WRITE_TOKEN?.trim())
}

/** Storage de um tipo de arquivo: pasta `folder` no Blob, ou o diretório `dir` no disco. */
export function fileStorage(folder: string, dir: string, env: NodeJS.ProcessEnv = process.env): FileStorage {
  return usesBlob(env) ? blobStorage(folder) : diskStorage(dir)
}

export const storage: FileStorage = fileStorage('uploads', UPLOAD_DIR)
