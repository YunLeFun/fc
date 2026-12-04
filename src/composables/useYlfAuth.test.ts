import { beforeEach, describe, expect, it, vi } from 'vitest'

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    headers: { 'content-type': 'application/json' },
    status,
  })
}

describe('useYlfAuth OIDC 会话', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.resetModules()
    window.history.replaceState({}, '', 'http://localhost:3000/')
    sessionStorage.clear()
    localStorage.clear()
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({
      authenticated: false,
      ok: true,
    })))
  })

  it('普通访问只恢复 BFF 会话，不触发 OIDC 回调', async () => {
    const { useYlfAuth } = await import('./useYlfAuth')
    const state = useYlfAuth()

    await Promise.all([state.initAuth(), state.initAuth()])

    expect(fetch).toHaveBeenCalledOnce()
    expect(fetch).toHaveBeenCalledWith('/api/session', expect.objectContaining({
      credentials: 'include',
    }))
    expect(state.ready.value).toBe(true)
    expect(state.user.value).toBeNull()
  })

  it('oIDC 回跳校验 PKCE 事务后换取 BFF 会话并支持带 CSRF 登出', async () => {
    const stateToken = 's'.repeat(43)
    const verifier = 'v'.repeat(43)
    const nonce = 'n'.repeat(43)
    sessionStorage.setItem('fc:oidc:pending', JSON.stringify({
      issuer: 'https://auth.yunle.fun/api/auth',
      nonce,
      started: Date.now(),
      state: stateToken,
      verifier,
    }))
    window.history.replaceState({}, '', `http://localhost:3000/?code=auth-code-1&state=${stateToken}`)

    vi.mocked(fetch)
      .mockResolvedValueOnce(jsonResponse({
        authenticated: true,
        csrfToken: 'csrf-token',
        member: true,
        ok: true,
        user: { uid: 'user-1', name: 'Tester' },
      }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }))

    const { useYlfAuth } = await import('./useYlfAuth')
    const state = useYlfAuth()
    await state.initAuth()

    expect(fetch).toHaveBeenCalledWith('/api/session/oidc/complete', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({
        code: 'auth-code-1',
        nonce,
        verifier,
      }),
    }))
    expect(window.location.search).toBe('')
    expect(state.user.value).toEqual({ uid: 'user-1', name: 'Tester' })
    expect(state.member.value).toBe(true)

    await state.logout()
    const logoutInit = vi.mocked(fetch).mock.calls[1]?.[1]
    expect(new Headers(logoutInit?.headers).get('x-csrf-token')).toBe('csrf-token')
    expect(state.user.value).toBeNull()
  })

  it('登录按钮通过 /api/session/oidc/start 发起 PKCE 顶层跳转', async () => {
    const assign = vi.fn()
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: {
        ...window.location,
        assign,
      },
    })
    const authUrl = 'https://auth.yunle.fun/api/auth/oauth2/authorize?client_id=fc-web'
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({
      issuer: 'https://auth.yunle.fun/api/auth',
      url: authUrl,
    })))

    const { useYlfAuth } = await import('./useYlfAuth')
    const result = await useYlfAuth().login()

    expect(result).toEqual({ ok: true, redirecting: true })
    expect(fetch).toHaveBeenCalledWith('/api/session/oidc/start', expect.objectContaining({
      method: 'POST',
    }))
    expect(assign).toHaveBeenCalledWith(authUrl)
  })
})
