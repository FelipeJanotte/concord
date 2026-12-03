// Mapas compartilhados entre instâncias, sem Redis: comportam-se como Map/Set e aplicam as mensagens de fora.
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { clustered, clusterPrefix, INSTANCE_ID, once, SharedMap, SharedSet } from './cluster'

const name = (): string => `teste:${randomUUID()}`
const other = randomUUID()

describe('SharedMap sem Redis', () => {
  it('é um Map comum: set, get, delete, iterar', () => {
    const map = new SharedMap<number>(name(), { scope: 'global' })
    map.set('a', 1).set('b', 2)
    expect(map.get('a')).toBe(1)
    expect([...map]).toEqual([['a', 1], ['b', 2]])
    expect(map.delete('a')).toBe(true)
    expect(map.size).toBe(1)
    expect(clustered()).toBe(false)
  })

  it('mudança vinda de outra instância entra no mapa e avisa quem ouve', () => {
    const map = new SharedMap<string>(name(), { scope: 'global' })
    const heard: string[] = []
    map.onRemoteChange((key) => heard.push(key))
    map.applyRemote({ kind: 'map', from: other, name: map.name, op: 'set', key: 'x', value: 'oi' })
    expect(map.get('x')).toBe('oi')
    map.applyRemote({ kind: 'map', from: other, name: map.name, op: 'delete', key: 'x' })
    expect(map.has('x')).toBe(false)
    map.set('y', 'local')
    map.applyRemote({ kind: 'map', from: other, name: map.name, op: 'clear' })
    expect(map.size).toBe(0)
    expect(heard).toEqual(['x', 'x', 'y'])
  })

  it('limpeza tira só as conexões das instâncias mortas', () => {
    const map = new SharedMap<number>(name(), { scope: 'connection' })
    map.set('minha', 1)
    map.applyRemote({ kind: 'map', from: other, name: map.name, op: 'set', key: 'dela', value: 2, owner: other })
    expect(map.owners()).toEqual(new Set([INSTANCE_ID, other]))
    expect(map.dropOwners(new Set([other]))).toEqual(['dela'])
    expect([...map.keys()]).toEqual(['minha'])
  })

  it('carga do Redis entra com a dona', () => {
    const map = new SharedMap<number>(name(), { scope: 'connection' })
    map.loadEntry('k', 5, other)
    expect(map.get('k')).toBe(5)
    expect(map.dropOwners(new Set([other]))).toEqual(['k'])
  })

  it('nome repetido é erro (cada mapa tem um hash e um canal próprios)', () => {
    const n = name()
    new SharedMap<number>(n, { scope: 'global' })
    expect(() => new SharedSet(n, { scope: 'global' })).toThrow('nome repetido')
  })
})

describe('SharedSet sem Redis', () => {
  it('é um Set comum e aplica as mensagens de fora', () => {
    const set = new SharedSet(name(), { scope: 'connection' })
    set.add('a').add('a')
    expect([...set]).toEqual(['a'])
    set.applyRemote({ kind: 'map', from: other, name: set.name, op: 'set', key: 'b', value: 1, owner: other })
    expect(set.has('b')).toBe(true)
    expect(set.dropOwners(new Set([other]))).toEqual(['b'])
    expect(set.delete('a')).toBe(true)
    expect(set.size).toBe(0)
  })
})

describe('clusterPrefix', () => {
  it('separa produção, cada branch de preview e o local (mesmo Redis, clusters diferentes)', () => {
    expect(clusterPrefix({})).toBe('concord:local:')
    expect(clusterPrefix({ VERCEL_ENV: 'production', VERCEL_GIT_COMMIT_REF: 'main' })).toBe('concord:production:')
    expect(clusterPrefix({ VERCEL_ENV: 'preview', VERCEL_GIT_COMMIT_REF: 'feat/voz' })).toBe('concord:preview:feat-voz:')
    expect(clusterPrefix({ VERCEL_ENV: 'preview', VERCEL_DEPLOYMENT_ID: 'dpl_1' })).toBe('concord:preview:dpl_1:')
  })

  it('REDIS_PREFIX força o prefixo (testes), sempre terminando em dois-pontos', () => {
    expect(clusterPrefix({ REDIS_PREFIX: 'teste:abc', VERCEL_ENV: 'production' })).toBe('teste:abc:')
    expect(clusterPrefix({ REDIS_PREFIX: 'teste:abc:' })).toBe('teste:abc:')
  })
})

describe('once sem Redis', () => {
  it('sempre deixa (um processo só)', async () => {
    expect(await once('qualquer')).toBe(true)
    expect(await once('qualquer')).toBe(true)
  })
})
