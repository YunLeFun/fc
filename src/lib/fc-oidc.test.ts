import { beforeEach, expect, it } from 'vitest'
import { consumeFcOidcReturn, isFcOidcReturn } from './fc-oidc'

const issuer = 'https://issuer.example/api/auth'
const state = 's'.repeat(43)
const nonce = 'n'.repeat(43)
const verifier = 'v'.repeat(43)
const key = 'fc:oidc:pending'
const flow = () => ({ issuer, started: Date.now(), state, nonce, verifier })

beforeEach(() => {
  window.history.replaceState(null, '', '/')
  sessionStorage.clear()
})

it('consumes the matching tab flow once and removes authorization data from history', () => {
  sessionStorage.setItem(key, JSON.stringify(flow()))
  window.history.replaceState(null, '', `/?game=mario&code=accepted&state=${state}&iss=${encodeURIComponent(issuer)}#play`)
  expect(isFcOidcReturn()).toBe(true)
  expect(consumeFcOidcReturn()).toEqual({ ok: true, proof: { code: 'accepted', verifier, nonce } })
  expect(window.location.search + window.location.hash).toBe('?game=mario#play')
  expect(sessionStorage.getItem(key)).toBeNull()
  expect(consumeFcOidcReturn().ok).toBe(false)
})

it('cleans incomplete callbacks and preserves a pending flow for another state', () => {
  sessionStorage.setItem(key, JSON.stringify(flow()))
  for (const suffix of ['', '&state=other', `&state=${state}&state=${state}`]) {
    window.history.replaceState(null, '', `/?code=returned${suffix}`)
    expect(isFcOidcReturn()).toBe(true)
    expect(consumeFcOidcReturn().ok).toBe(false)
    expect(window.location.search).toBe('')
    expect(sessionStorage.getItem(key)).toBeTruthy()
  }
})

it('rejects expired or differently issued callbacks and handles declined consent', () => {
  const prepare = (params: string, started = Date.now()) => {
    sessionStorage.setItem(key, JSON.stringify({ ...flow(), started }))
    window.history.replaceState(null, '', `/?state=${state}&${params}`)
    return consumeFcOidcReturn()
  }
  expect(prepare('code=c', Date.now() - 300_001).ok).toBe(false)
  expect(prepare('code=c&iss=https://other.example').ok).toBe(false)
  expect(prepare('error=access_denied')).toEqual({ ok: false, reason: 'access_denied' })
})
