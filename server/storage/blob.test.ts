// FileStorage no Vercel Blob, com o SDK trocado por um store em memória (sem rede).
import { randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import { text } from 'node:stream/consumers'
import { describe, expect, it } from 'vitest'
import { blobStorage, type BlobApi } from './blob'
import { fileStorage, usesBlob } from './index'

function memoryBlob(): BlobApi & { files: Map<string, Buffer> } {
  const files = new Map<string, Buffer>()
  const savedAt = new Map<string, Date>()
  const api = {
    files,
    async put(pathname: string, body: unknown) {
      const chunks: Buffer[] = []
      for await (const chunk of body as Readable) chunks.push(Buffer.from(chunk as Buffer))
      files.set(pathname, Buffer.concat(chunks))
      savedAt.set(pathname, new Date())
      return { pathname }
    },
    async get(pathname: string) {
      const data = files.get(pathname)
      if (!data) return null
      return { statusCode: 200, stream: Readable.toWeb(Readable.from([data])), blob: { size: data.length } }
    },
    async del(pathname: string | string[]) {
      for (const p of [pathname].flat()) files.delete(p)
    },
    async list(options?: { prefix?: string; cursor?: string }) {
      const all = [...files.keys()].filter((p) => p.startsWith(options?.prefix ?? '')).sort()
      // páginas de 1 para exercitar o cursor
      const start = options?.cursor ? Number(options.cursor) : 0
      const hasMore = start + 1 < all.length
      const blobs = all.slice(start, start + 1).map((pathname) => ({ pathname, uploadedAt: savedAt.get(pathname) ?? new Date() }))
      return { blobs, hasMore, cursor: hasMore ? String(start + 1) : undefined }
    }
  }
  return api as unknown as BlobApi & { files: Map<string, Buffer> }
}

describe('blobStorage', () => {
  it('grava na pasta do tipo, lê de volta com o tamanho e apaga', async () => {
    const api = memoryBlob()
    const storage = blobStorage('uploads', api)
    const id = randomUUID()
    await storage.save(id, Readable.from([Buffer.from('olá')]))
    expect([...api.files.keys()]).toEqual([`uploads/${id}`])

    const file = await storage.open(id)
    expect(file?.size).toBe(Buffer.byteLength('olá'))
    expect(await text(file!.stream)).toBe('olá')

    await storage.remove(id)
    expect(await storage.open(id)).toBeNull()
  })

  it('lista só os ids da sua pasta, passando por todas as páginas', async () => {
    const api = memoryBlob()
    const uploads = blobStorage('uploads', api)
    const sounds = blobStorage('sounds', api)
    const a = randomUUID()
    const b = randomUUID()
    await uploads.save(a, Readable.from(['x']))
    await uploads.save(b, Readable.from(['y']))
    await sounds.save(randomUUID(), Readable.from(['z']))
    api.files.set('uploads/lixo', Buffer.from('?'))
    expect((await uploads.list()).sort()).toEqual([a, b].sort())
  })

  it('listSavedBefore: só os gravados antes do corte (folga das limpezas de órfãos)', async () => {
    const api = memoryBlob()
    const uploads = blobStorage('uploads', api)
    const id = randomUUID()
    await uploads.save(id, Readable.from(['x']))
    expect(await uploads.listSavedBefore(Date.now() - 60_000)).toEqual([])
    expect(await uploads.listSavedBefore(Date.now() + 60_000)).toEqual([id])
  })

  it('id que não é uuid: não abre e não grava', async () => {
    const storage = blobStorage('uploads', memoryBlob())
    expect(await storage.open('../segredo')).toBeNull()
    await expect(storage.save('../segredo', Readable.from(['x']))).rejects.toThrow('id de arquivo inválido')
  })
})

describe('fileStorage', () => {
  it('usa o Blob quando o projeto tem store; senão o disco', () => {
    expect(usesBlob({})).toBe(false)
    expect(usesBlob({ BLOB_STORE_ID: 'store_x' })).toBe(true)
    expect(usesBlob({ BLOB_READ_WRITE_TOKEN: 'vercel_blob_rw_x' })).toBe(true)
    expect(fileStorage('uploads', '/tmp/x', {})).toBeDefined()
  })
})
