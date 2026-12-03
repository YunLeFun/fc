// @vitest-environment node

import { SsoIdentityProofError } from '@yunlefun/sso/server'
import { afterEach, describe, expect, it } from 'vitest'
import { hostedServer } from './server.mjs'

const SECRET = 'a'.repeat(64)
const ORIGIN = 'https://fc.yunle.fun'

function mockPool() {
  const client = {
    async query(sql) {
      if (sql.includes('fc.read_account'))
        return { rows: [{ account: { profile: { nickname: 'Tester' }, expiry: 4102444800000 } }] }
      if (sql.includes('ORDER BY fc.integer_value'))
        return { rows: [] }
      if (sql.includes('SELECT doc FROM fc.sessions'))
        return { rows: [{ doc: null }] }
      return { rows: [], rowCount: 1 }
    },
    release() {},
  }
  return {
    query: client.query,
    async connect() {
      return client
    },
  }
}

async function listen(server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return `http://127.0.0.1:${port}`
}

describe('fc-bff dual login support', () => {
  const servers = []

  afterEach(async () => {
    await Promise.all(servers.splice(0).map(s => new Promise(resolve => s.close(resolve))))
  })

  it('supports both legacy SSO login and OIDC start when FC_LEGACY_SSO_ENABLED=1', async () => {
    const server = hostedServer(
      {
        FC_BFF_ROUTES: 'all',
        FC_LEGACY_SSO_ENABLED: '1',
        FC_OIDC_ISSUER: 'https://auth.example/api/auth',
        FC_SESSION_CSRF_SECRET: SECRET,
      },
      mockPool(),
      undefined,
      async (proof) => {
        if (proof?.accessToken !== 'valid-proof')
          throw new SsoIdentityProofError(401, 'AUTH_REQUIRED', 'bad proof')
        return {
          accountStatus: 'active',
          displayName: 'Tester',
          phoneVerified: true,
          userId: 'user-1',
        }
      },
    )
    servers.push(server)
    const base = await listen(server)

    const loginRes = await fetch(`${base}/fc-api/session/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'origin': ORIGIN },
      body: JSON.stringify({ accessToken: 'valid-proof' }),
    })
    expect(loginRes.status).toBe(200)
    expect(loginRes.headers.get('x-fc-backend')).toBe('self-hosted')
    expect(loginRes.headers.get('set-cookie')).toContain('__Host-fc-session=')
    const loginBody = await loginRes.json()
    expect(loginBody).toMatchObject({ authenticated: true, member: true, ok: true, user: { uid: 'user-1' } })

    const badProofRes = await fetch(`${base}/fc-api/session/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'origin': ORIGIN },
      body: JSON.stringify({}),
    })
    expect(badProofRes.status).toBe(401)
    expect(await badProofRes.json()).toEqual({ ok: false, reason: 'auth_required' })

    const oidcRes = await fetch(`${base}/fc-api/session/oidc/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'origin': ORIGIN },
      body: JSON.stringify({
        state: 's'.repeat(43),
        nonce: 'n'.repeat(43),
        challenge: 'c'.repeat(43),
      }),
    })
    expect(oidcRes.status).toBe(200)
    const oidcBody = await oidcRes.json()
    expect(oidcBody.url).toContain('https://auth.example/api/auth/oauth2/authorize?')
  })

  it('keeps legacy /session/login disabled by default when FC_LEGACY_SSO_ENABLED is unset', async () => {
    const server = hostedServer(
      {
        FC_BFF_ROUTES: 'all',
        FC_OIDC_ISSUER: 'https://auth.example/api/auth',
        FC_SESSION_CSRF_SECRET: SECRET,
      },
      mockPool(),
    )
    servers.push(server)
    const base = await listen(server)

    const res = await fetch(`${base}/fc-api/session/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'origin': ORIGIN },
      body: JSON.stringify({}),
    })
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ ok: false, reason: 'issuer_unavailable' })
  })

  it('rejects empty proof via real verifySsoIdentityProof when FC_LEGACY_SSO_ENABLED=1', async () => {
    const server = hostedServer(
      {
        FC_BFF_ROUTES: 'all',
        FC_LEGACY_SSO_ENABLED: '1',
        FC_OIDC_ISSUER: 'https://auth.example/api/auth',
        FC_SESSION_CSRF_SECRET: SECRET,
      },
      mockPool(),
    )
    servers.push(server)
    const base = await listen(server)

    const res = await fetch(`${base}/fc-api/session/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'origin': ORIGIN },
      body: JSON.stringify({}),
    })
    expect(res.status).not.toBe(503)
    expect(res.status).toBeGreaterThanOrEqual(400)
    expect(res.status).toBeLessThan(500)
  })
})
