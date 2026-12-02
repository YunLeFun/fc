import { requestFcApi } from './fc-api'

const flowKey = 'fc:oidc:pending'
const lifetime = 5 * 60 * 1000

interface Pending {
  state: string
  nonce: string
  verifier: string
  issuer: string
  started: number
}

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}

export async function startFcOidc(): Promise<void> {
  const random = () => base64url(crypto.getRandomValues(new Uint8Array(32)))
  const verifier = random()
  const state = random()
  const nonce = random()
  const challenge = base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))))
  const { issuer, url } = await requestFcApi<{ issuer: string, url: string }>('/session/oidc/start', {
    method: 'POST',
    body: JSON.stringify({ state, nonce, challenge }),
  })
  const endpoint = new URL(issuer)
  const target = new URL(url)
  if (endpoint.protocol !== 'https:' || issuer !== `${endpoint.origin}/api/auth`
    || target.origin !== endpoint.origin || target.pathname !== '/api/auth/oauth2/authorize'
    || target.username || target.password || target.hash) {
    throw new Error('Invalid FC authorization endpoint')
  }
  sessionStorage.setItem(flowKey, JSON.stringify({ issuer, nonce, started: Date.now(), state, verifier } satisfies Pending))
  window.location.assign(target.href)
}

export function isFcOidcReturn(): boolean {
  const { pathname, search } = window.location
  const params = new URLSearchParams(search)
  return pathname === '/' && (params.has('code') || params.has('error'))
}

export function consumeFcOidcReturn() {
  const url = new URL(window.location.href)
  const query = new URLSearchParams(url.search)
  for (const name of ['state', 'code', 'error', 'error_description', 'error_uri', 'iss', 'session_state'])
    url.searchParams.delete(name)
  window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash)
  const invalid = { ok: false, reason: 'invalid_redirect' } as const
  let raw: string | null
  try {
    raw = sessionStorage.getItem(flowKey)
  }
  catch {
    return invalid
  }
  if (!raw || query.getAll('state').length !== 1)
    return invalid
  let flow: Pending
  try {
    flow = JSON.parse(raw)
  }
  catch {
    sessionStorage.removeItem(flowKey)
    return invalid
  }
  if (!flow || flow.state !== query.get('state'))
    return invalid
  sessionStorage.removeItem(flowKey)
  if (!Number.isSafeInteger(flow.started) || flow.started > Date.now() || Date.now() - flow.started > lifetime
    || ![flow.verifier, flow.nonce, flow.state].every(v => typeof v === 'string' && /^[\w-]{43}$/.test(v))
    || (query.has('iss') && (query.getAll('iss').length !== 1 || query.get('iss') !== flow.issuer))) {
    return invalid
  }
  if (query.has('error')) {
    return query.getAll('error').length === 1 && query.get('error') === 'access_denied' && !query.has('code')
      ? { ok: false, reason: 'access_denied' } as const
      : invalid
  }
  const code = query.get('code')
  if (!code || code.length > 2048 || query.getAll('code').length !== 1)
    return invalid
  return { ok: true, proof: { code, nonce: flow.nonce, verifier: flow.verifier } } as const
}
