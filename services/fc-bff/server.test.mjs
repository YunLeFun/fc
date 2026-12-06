// @vitest-environment node

import { SsoIdentityProofError } from '@yunlefun/sso/server'
import { afterEach, describe, expect, it } from 'vitest'
import { SaveStorageUnavailable } from '../../cloudfunctions/fc-api/lib/saves.js'
import { hostedServer, httpAccounts } from './server.mjs'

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

describe('fc-bff httpAccounts backend', () => {
  const servers = []
  const TOKEN = 't'.repeat(40)
  const PROFILE_URL = 'http://yunlefun-main-api:3000/v1/account/profiles'
  const MEMBERSHIP_URL = 'http://yunlefun-main-api:3816/internal/v1/finance/storage-membership'

  afterEach(async () => {
    await Promise.all(servers.splice(0).map(s => new Promise(resolve => s.close(resolve))))
  })

  it('reads profile, default profile on 404 or null, membership state, and health probe over HTTP', async () => {
    const accounts = httpAccounts({
      profileUrl: PROFILE_URL,
      membershipUrl: MEMBERSHIP_URL,
      membershipToken: TOKEN,
      fetchImpl: async (url, init) => {
        const parsed = new URL(url)
        if (`${parsed.origin}${parsed.pathname}` === PROFILE_URL) {
          expect(init.method).toBe('GET')
          const userId = parsed.searchParams.get('userId')
          if (userId === 'user-with-profile') {
            return new Response(JSON.stringify({
              userId: 'user-with-profile',
              nickname: 'PlayTester',
              login: 'playtester',
              avatar: 'https://cdn.yunle.fun/a.png',
            }), { status: 200 })
          }
          return new Response('null', { status: 404 })
        }
        const payload = JSON.parse(init.body)
        expect(url).toBe(MEMBERSHIP_URL)
        expect(init.headers.authorization).toBe(`Bearer ${TOKEN}`)
        expect(init.headers['x-yunle-storage-membership']).toBe('file-quota-membership/v1')
        const expiryMap = new Map([
          ['user-active', 4102444800000],
          ['user-expired', 1000],
        ])
        const expireAt = expiryMap.get(payload.uid) ?? null
        return new Response(JSON.stringify({
          contract: 'file-quota-membership/v1',
          uid: payload.uid,
          nonce: payload.nonce,
          tenant: 'yunlefun-8g7ybcxc7345c490',
          authority: 'native',
          membership: expireAt === null ? null : { level: 'official', expireAt },
        }), { status: 200 })
      },
    })

    await expect(accounts.getUserProfile('user-with-profile')).resolves.toEqual({
      uid: 'user-with-profile',
      name: 'PlayTester',
      avatar: 'https://cdn.yunle.fun/a.png',
    })
    await expect(accounts.getUserProfile('user-without-profile')).resolves.toEqual({
      uid: 'user-without-profile',
      name: '云乐坊用户',
    })
    await expect(accounts.isMember('user-active', 2000)).resolves.toBe(true)
    await expect(accounts.isMember('user-expired', 2000)).resolves.toBe(false)
    await expect(accounts.isMember('user-none', 2000)).resolves.toBe(false)
    await expect(accounts.checkAccountBackend()).resolves.toBeUndefined()
  })

  it('fails closed on nonce mismatch, uid mismatch, tenant/authority mismatch, non-200 status, and malformed JSON', async () => {
    const scenarios = [
      () => new Response(JSON.stringify({
        contract: 'file-quota-membership/v1',
        uid: 'u1',
        nonce: 'wrong-nonce',
        tenant: 'yunlefun-8g7ybcxc7345c490',
        authority: 'native',
        membership: null,
      }), { status: 200 }),
      body => new Response(JSON.stringify({
        contract: 'file-quota-membership/v1',
        uid: 'other-user',
        nonce: body.nonce,
        tenant: 'yunlefun-8g7ybcxc7345c490',
        authority: 'native',
        membership: null,
      }), { status: 200 }),
      body => new Response(JSON.stringify({
        contract: 'file-quota-membership/v1',
        uid: body.uid,
        nonce: body.nonce,
        tenant: 'wrong-tenant',
        authority: 'shanghai',
        membership: null,
      }), { status: 200 }),
      () => new Response('upstream error', { status: 503 }),
      () => new Response('{not-json', { status: 200 }),
    ]

    for (const responder of scenarios) {
      const accounts = httpAccounts({
        profileUrl: PROFILE_URL,
        membershipUrl: MEMBERSHIP_URL,
        membershipToken: TOKEN,
        fetchImpl: async (_url, init) => responder(JSON.parse(init.body)),
      })
      await expect(accounts.isMember('u1')).rejects.toBeInstanceOf(SaveStorageUnavailable)
    }

    const badProfile = httpAccounts({
      profileUrl: PROFILE_URL,
      membershipUrl: MEMBERSHIP_URL,
      membershipToken: TOKEN,
      fetchImpl: async () => new Response('{bad', { status: 200 }),
    })
    await expect(badProfile.getUserProfile('u1')).rejects.toBeInstanceOf(SaveStorageUnavailable)
  })

  it('wires FC_ACCOUNT_BACKEND=http and FC_LEGACY_SSO_ENABLED=0 without touching fc.read_account', async () => {
    const queries = []
    const client = {
      async query(sql) {
        queries.push(sql)
        if (sql.includes('fc.list_saves'))
          return { rows: [{ value: [] }] }
        if (sql.includes('ORDER BY fc.integer_value'))
          return { rows: [] }
        if (sql.includes('SELECT doc FROM fc.sessions'))
          return { rows: [{ doc: null }] }
        return { rows: [], rowCount: 1 }
      },
      release() {},
    }
    const pool = {
      query: client.query,
      async connect() {
        return client
      },
    }

    const accounts = httpAccounts({
      profileUrl: PROFILE_URL,
      membershipUrl: MEMBERSHIP_URL,
      membershipToken: TOKEN,
      fetchImpl: async (url, init) => {
        const parsed = new URL(url)
        if (`${parsed.origin}${parsed.pathname}` === PROFILE_URL)
          return new Response(JSON.stringify({ userId: parsed.searchParams.get('userId'), nickname: 'HttpUser' }), { status: 200 })
        const body = JSON.parse(init.body)
        return new Response(JSON.stringify({
          contract: 'file-quota-membership/v1',
          uid: body.uid,
          nonce: body.nonce,
          tenant: 'yunlefun-8g7ybcxc7345c490',
          authority: 'native',
          membership: { level: 'official', expireAt: 4102444800000 },
        }), { status: 200 })
      },
    })

    const server = hostedServer(
      {
        FC_BFF_ROUTES: 'all',
        FC_LEGACY_SSO_ENABLED: '0',
        FC_ACCOUNT_BACKEND: 'http',
        FC_OIDC_ISSUER: 'https://auth.example/api/auth',
        FC_SESSION_CSRF_SECRET: SECRET,
      },
      pool,
      {
        start: () => ({ url: 'https://auth.example/api/auth/oauth2/authorize' }),
        exchange: async () => 'oidc-user-1',
      },
      undefined,
      accounts,
    )
    servers.push(server)
    const base = await listen(server)

    const healthRes = await fetch(`${base}/health`)
    expect(healthRes.status).toBe(200)

    const loginRes = await fetch(`${base}/fc-api/session/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'origin': ORIGIN },
      body: JSON.stringify({}),
    })
    expect(loginRes.status).toBe(503)
    expect(await loginRes.json()).toEqual({ ok: false, reason: 'issuer_unavailable' })

    const completeRes = await fetch(`${base}/fc-api/session/oidc/complete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'origin': ORIGIN },
      body: JSON.stringify({ code: 'auth-code' }),
    })
    expect(completeRes.status).toBe(200)
    expect(await completeRes.json()).toMatchObject({
      authenticated: true,
      member: true,
      ok: true,
      user: { uid: 'oidc-user-1', name: 'HttpUser' },
    })
    expect(queries.some(sql => sql.includes('fc.read_account'))).toBe(false)
  })
})
