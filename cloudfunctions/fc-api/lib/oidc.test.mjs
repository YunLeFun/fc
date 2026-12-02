// @vitest-environment node
import { generateKeyPair, SignJWT } from 'jose'
import { expect, it } from 'vitest'
import oidc from './oidc.js'

const issuer = 'https://issuer.example/api/auth'
const origin = 'https://fc.elpsy.cn'
const audience = 'https://fc.yunle.fun'
const client = 'fc-elpsy-web'
const uid = 'Old.Mixed_01'
const nonce = 'n'.repeat(43)
const verifier = 'v'.repeat(43)
const input = { code: 'one-time-code', nonce, verifier }

it('binds a signed identity and FC access token to the client, nonce and legacy subject', async () => {
  const { publicKey, privateKey } = await generateKeyPair('EdDSA')
  async function signed(claims, typ) {
    return new SignJWT(claims).setProtectedHeader({ alg: 'EdDSA', typ }).setIssuer(issuer).setIssuedAt().setExpirationTime('5m').sign(privateKey)
  }
  const id = { aud: client, sub: uid, nonce }
  const access = { aud: [audience, `${issuer}/oauth2/userinfo`], azp: client, client_id: client, sub: uid, scope: 'openid fc:login' }
  let tokens
  async function issue(idClaims = id, accessClaims = access) {
    tokens = { token_type: 'Bearer', id_token: await signed(idClaims, 'JWT'), access_token: await signed(accessClaims, 'at+jwt') }
  }
  const provider = oidc.fcOidc(issuer, {
    keys: publicKey,
    async transport(url, init) {
      expect(url).toBe(`${issuer}/oauth2/token`)
      expect(init.body.get('redirect_uri')).toBe(`${origin}/`)
      expect(init.body.get('client_id')).toBe(client)
      expect(init.body.get('code_verifier')).toBe(verifier)
      return Response.json(tokens)
    },
  })
  const start = new URL(provider.start(origin, { challenge: verifier, state: verifier, nonce }).url)
  expect(start.searchParams.get('client_id')).toBe(client)
  expect(start.searchParams.get('code_challenge_method')).toBe('S256')
  await issue()
  expect(await provider.exchange(origin, input)).toBe(uid)
  for (const change of [{ nonce: verifier }, { aud: 'fc-yunle-web' }, { sub: 'different' }]) {
    await issue({ ...id, ...change })
    await expect(provider.exchange(origin, input)).rejects.toMatchObject({ status: 401 })
  }
  for (const change of [{ scope: 'openid' }, { aud: issuer }, { azp: 'fc-yunle-web' }, { client_id: 'fc-yunle-web' }]) {
    await issue(id, { ...access, ...change })
    await expect(provider.exchange(origin, input)).rejects.toMatchObject({ status: 401 })
  }
})
