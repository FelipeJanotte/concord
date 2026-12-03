// Prefixo do servidor quando ele divide o domínio com o site (Vercel: /api).
import { describe, expect, it } from 'vitest'
import { isScheduledCall, normalizeBasePath, stripBasePath } from './app'

describe('normalizeBasePath', () => {
  it('vazio ou barra = sem prefixo; sempre com barra no começo e sem no fim', () => {
    expect(normalizeBasePath(undefined)).toBe('')
    expect(normalizeBasePath(' / ')).toBe('')
    expect(normalizeBasePath('/api/')).toBe('/api')
    expect(normalizeBasePath('api')).toBe('/api')
  })
})

describe('isScheduledCall', () => {
  it('só passa com o Bearer do CRON_SECRET; sem segredo configurado, ninguém passa', () => {
    expect(isScheduledCall('Bearer segredo-longo', 'segredo-longo')).toBe(true)
    expect(isScheduledCall('Bearer outro', 'segredo-longo')).toBe(false)
    expect(isScheduledCall(undefined, 'segredo-longo')).toBe(false)
    expect(isScheduledCall('Bearer ', '')).toBe(false)
    expect(isScheduledCall('Bearer undefined', undefined)).toBe(false)
  })
})

describe('stripBasePath', () => {
  it('sem prefixo: o caminho passa igual', () => {
    expect(stripBasePath('/auth/login', '')).toBe('/auth/login')
  })

  it('com prefixo: tira o prefixo; fora dele não é do servidor', () => {
    expect(stripBasePath('/api', '/api')).toBe('/')
    expect(stripBasePath('/api/auth/login', '/api')).toBe('/auth/login')
    expect(stripBasePath('/apix/auth', '/api')).toBeNull()
    expect(stripBasePath('/auth/login', '/api')).toBeNull()
  })
})
