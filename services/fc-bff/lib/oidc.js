'use strict'

const { createRemoteJWKSet, errors, jwtVerify } = require('jose')

const audience = 'https://fc.yunle.fun'
const clients = new Map([
  ['https://fc.yunle.fun', 'fc-yunle-web'],
  ['https://fc.elpsy.cn', 'fc-elpsy-web'],
])
const digestPattern = /^[\w-]{43}$/
const scopes = 'openid fc:login'

class FcLoginError extends Error {
  constructor(status, reason) {
    super(reason)
    this.status = status
    this.reason = reason
  }
}

function fcOidc(issuer, { transport = fetch, keys } = {}) {
  if (!issuer)
    return undefined
  const configured = new URL(issuer)
  if (configured.protocol !== 'https:' || issuer !== `${configured.origin}/api/auth`)
    throw new Error('FC_OIDC_ISSUER must be an exact HTTPS issuer ending in /api/auth')
  const jwks = keys ?? createRemoteJWKSet(new URL(`${issuer}/jwks`), { timeoutDuration: 3000 })
  function clientId(origin) {
    const client = clients.get(origin)
    if (!client)
      throw new FcLoginError(403, 'origin_not_allowed')
    return client
  }
  function start(origin, input) {
    const client = clientId(origin)
    if (![input?.state, input?.nonce, input?.challenge].every(v => typeof v === 'string' && digestPattern.test(v)))
      throw new FcLoginError(400, 'invalid_request')
    const url = new URL(`${issuer}/oauth2/authorize`)
    url.search = new URLSearchParams({
      client_id: client,
      redirect_uri: `${origin}/`,
      response_type: 'code',
      resource: audience,
      scope: scopes,
      state: input.state,
      nonce: input.nonce,
      code_challenge_method: 'S256',
      code_challenge: input.challenge,
    }).toString()
    return { url: url.href, issuer }
  }
  async function exchange(origin, input) {
    const client = clientId(origin)
    if (typeof input?.code !== 'string' || !/^[\x21-\x7E]{1,2048}$/.test(input.code)
      || typeof input.verifier !== 'string' || !digestPattern.test(input.verifier)
      || typeof input.nonce !== 'string' || !digestPattern.test(input.nonce)) {
      throw new FcLoginError(400, 'invalid_request')
    }
    let tokens
    try {
      const response = await transport(`${issuer}/oauth2/token`, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(6000),
        headers: { accept: 'application/json' },
        body: new URLSearchParams({ grant_type: 'authorization_code', client_id: client, resource: audience, redirect_uri: `${origin}/`, code: input.code, code_verifier: input.verifier }),
      })
      if (!response.ok) {
        await response.body?.cancel()
        throw new FcLoginError([400, 401, 403].includes(response.status) ? 401 : 503, [400, 401, 403].includes(response.status) ? 'auth_required' : 'issuer_unavailable')
      }
      tokens = await response.json()
    }
    catch (error) {
      if (error instanceof FcLoginError)
        throw error
      throw new FcLoginError(503, 'issuer_unavailable')
    }
    if (typeof tokens?.token_type !== 'string' || tokens.token_type.toLowerCase() !== 'bearer'
      || ![tokens.id_token, tokens.access_token].every(t => typeof t === 'string' && t.length <= 8192)) {
      throw new FcLoginError(401, 'auth_required')
    }
    const options = { issuer, algorithms: ['EdDSA'], requiredClaims: ['sub', 'iat', 'exp'], maxTokenAge: '5m' }
    let id, access
    try {
      ;[{ payload: id }, { payload: access }] = await Promise.all([
        jwtVerify(tokens.id_token, jwks, { ...options, audience: client }),
        jwtVerify(tokens.access_token, jwks, { ...options, audience, typ: 'at+jwt' }),
      ])
    }
    catch (error) {
      if (error instanceof TypeError || error instanceof errors.JWKSTimeout || error instanceof errors.JWKSInvalid || error.code === 'ERR_JOSE_GENERIC')
        throw new FcLoginError(503, 'issuer_unavailable')
      throw new FcLoginError(401, 'auth_required')
    }
    const audiences = Array.isArray(access.aud) ? access.aud : [access.aud]
    if (id.aud !== client || (id.azp !== undefined && id.azp !== client) || id.nonce !== input.nonce
      || typeof id.sub !== 'string' || !id.sub.length || id.sub.length > 128 || id.sub.trim() !== id.sub || /\p{Cc}/u.test(id.sub)
      || access.sub !== id.sub || access.azp !== client || access.client_id !== client
      || audiences.some(a => a !== audience && a !== `${issuer}/oauth2/userinfo`)
      || typeof access.scope !== 'string' || !access.scope.split(' ').includes('fc:login')) {
      throw new FcLoginError(401, 'auth_required')
    }
    return id.sub
  }
  return { start, exchange }
}

module.exports = { FcLoginError, fcOidc }
