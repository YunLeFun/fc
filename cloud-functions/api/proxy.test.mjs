// @vitest-environment node

import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_UPSTREAM_BASE_URL, proxyRequest, upstreamUrl } from './_proxy.js'

function createContext(request, env = {}) {
  return {
    env,
    request,
    server: { requestId: 'request-1' },
  }
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('edgeOne API proxy', () => {
  it('reports the actual cloud function region on health checks only', async () => {
    vi.stubEnv('TENCENTCLOUD_REGION', 'ap-guangzhou')
    const upstream = async () => Response.json({ ok: true })
    for (const path of ['health', 'membership']) {
      const response = await proxyRequest(createContext(new Request(`https://fc.yunle.fun/api/${path}`)), upstream)
      expect(response.headers.get('x-function-region')).toBe(path === 'health' ? 'ap-guangzhou' : null)
    }
  })

  it('routes logout and save deletion to the hosted BFF and honors rollback configuration', async () => {
    const upstream = vi.fn(async () => Response.json({ ok: true }))
    for (const [method, path, expected] of [
      ['POST', 'session/logout', 'auth.yunle.fun'],
      ['DELETE', 'saves/Old-ID', 'auth.yunle.fun'],
      ['GET', 'saves/Old-ID', 'api.yunle.fun'],
      ['POST', 'session/login', 'api.yunle.fun'],
    ]) {
      await proxyRequest(createContext(new Request(`https://fc.yunle.fun/api/${path}`, { method })), upstream)
      expect(upstream.mock.lastCall[0].hostname).toBe(expected)
    }
    const request = new Request('https://fc.elpsy.cn/api/session/logout', { method: 'POST' })
    await proxyRequest(createContext(request, { FC_MAINTENANCE_UPSTREAM_URL: DEFAULT_UPSTREAM_BASE_URL }), upstream)
    expect(upstream.mock.lastCall[0].hostname).toBe('api.yunle.fun')
  })

  it('maps the same-origin API path to the upstream API gateway', () => {
    const target = upstreamUrl(new URL('https://fc.elpsy.cn/api/saves/save-1?full=1'))
    expect(target.href).toBe(`${DEFAULT_UPSTREAM_BASE_URL}/saves/save-1?full=1`)
  })

  it.each([undefined, 'lang=zh; analytics=1', 'other=__Host-fc-session=value'])('restores a guest locally without an FC credential (%s)', async (cookie) => {
    const transport = vi.fn()
    const request = new Request('https://fc.yunle.fun/api/session?refresh=1', {
      headers: cookie ? { cookie } : {},
    })
    const response = await proxyRequest(createContext(request), transport)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ authenticated: false, ok: true })
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('vary')).toBe('Cookie, Authorization')
    expect(response.headers.has('set-cookie')).toBe(false)
    expect(transport).not.toHaveBeenCalled()
  })

  it.each([
    ['GET', 'session', { cookie: 'lang=zh; __Host-fc-session=existing' }],
    ['GET', 'session', { cookie: '__Host-fc-session=' }],
    ['GET', 'session', { authorization: 'Bearer existing' }],
    ['GET', 'membership', {}],
    ['GET', 'saves', {}],
    ['GET', 'health', {}],
    ['POST', 'session/login', {}],
    ['POST', 'session/logout', {}],
    ['HEAD', 'session', {}],
    ['GET', 'session/', {}],
  ])('forwards %s %s with %j to the session service', async (method, path, headers) => {
    const transport = vi.fn(async () => new Response(null, { status: 204 }))
    const request = new Request(`https://fc.yunle.fun/api/${path}`, { method, headers })
    const response = await proxyRequest(createContext(request), transport)
    expect(transport).toHaveBeenCalledOnce()
    expect(response.status).toBe(204)
  })

  it('forwards cookies, origin and buffered request bodies to the upstream', async () => {
    const transport = vi.fn(async () => new Response('{"ok":true}', {
      headers: {
        'content-type': 'application/json',
        'set-cookie': '__Host-fc-session=token; Path=/; HttpOnly; Secure; SameSite=Lax',
      },
    }))

    const request = new Request('https://fc.elpsy.cn/api/saves?slot=1', {
      body: '{"state":"save"}',
      headers: {
        'cookie': '__Host-fc-session=old-token',
        'origin': 'https://fc.elpsy.cn',
        'x-forwarded-host': 'attacker.example',
      },
      method: 'POST',
    })
    const response = await proxyRequest(createContext(request), transport)

    expect(transport).toHaveBeenCalledOnce()
    const [target, init] = transport.mock.calls[0]
    expect(target.href).toBe(`${DEFAULT_UPSTREAM_BASE_URL}/saves?slot=1`)
    expect(init.headers.get('cookie')).toBe('__Host-fc-session=old-token')
    expect(init.headers.get('origin')).toBe('https://fc.elpsy.cn')
    expect(init.headers.get('content-length')).toBe('16')
    expect(init.headers.get('x-forwarded-host')).toBe('fc.elpsy.cn')
    expect(init.headers.get('x-forwarded-proto')).toBe('https')
    expect(init.redirect).toBeUndefined()
    expect(init.body).toBe('{"state":"save"}')
    expect(await new Request(target, init).text()).toBe('{"state":"save"}')
    expect(response.headers.get('set-cookie')).toContain('__Host-fc-session=token')
    expect(response.headers.get('cache-control')).toBe('no-store')
  })

  it('rejects non-HTTPS upstream configuration without forwarding the request', async () => {
    const transport = vi.fn()
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})

    const response = await proxyRequest(createContext(
      new Request('https://fc.elpsy.cn/api/session', { headers: { cookie: '__Host-fc-session=existing' } }),
      { FC_API_UPSTREAM_URL: 'http://127.0.0.1:9000/fc-api' },
    ), transport)

    expect(response.status).toBe(502)
    expect(await response.json()).toEqual({ ok: false, reason: 'upstream_unavailable' })
    expect(transport).not.toHaveBeenCalled()
    expect(consoleError).toHaveBeenCalledOnce()
  })

  it('does not proxy paths outside the API namespace', async () => {
    const transport = vi.fn()

    const response = await proxyRequest(
      createContext(new Request('https://fc.elpsy.cn/roms/game.nes')),
      transport,
    )

    expect(response.status).toBe(404)
    expect(transport).not.toHaveBeenCalled()
  })
})
