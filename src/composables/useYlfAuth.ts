import { computed, ref } from 'vue'
import { FcApiError, requestFcApi, setFcApiCsrfToken } from '../lib/fc-api'
import { consumeFcOidcReturn, isFcOidcReturn, startFcOidc } from '../lib/fc-oidc'

const PROFILE_CACHE_KEY = 'fc:ylf:profile'

export interface YlfUser {
  uid: string
  name: string
  avatar?: string
}

interface SessionPayload {
  ok: true
  authenticated: boolean
  csrfToken?: string
  member?: boolean
  user?: YlfUser
}

export interface LoginResult {
  ok: boolean
  reason?: 'access_denied' | 'error' | 'invalid_redirect' | 'server_error'
  redirecting?: boolean
}

let sessionInitialization: Promise<void> | undefined
let initialized = false

const user = ref<YlfUser | null>(null)
const member = ref(false)
const ready = ref(false)
const loading = ref(false)
const isLoggedIn = computed(() => !!user.value)

export function hasPendingSsoRedirect(): boolean {
  return typeof window !== 'undefined' && isFcOidcReturn()
}

function readCachedProfile(uid: string): YlfUser | null {
  try {
    const parsed = JSON.parse(localStorage.getItem(PROFILE_CACHE_KEY) ?? 'null') as Partial<YlfUser> | null
    return parsed?.uid === uid && typeof parsed.name === 'string'
      ? { uid, name: parsed.name, ...(typeof parsed.avatar === 'string' ? { avatar: parsed.avatar } : {}) }
      : null
  }
  catch {
    return null
  }
}

function cacheProfile(profile: YlfUser | null): void {
  try {
    if (profile)
      localStorage.setItem(PROFILE_CACHE_KEY, JSON.stringify(profile))
    else
      localStorage.removeItem(PROFILE_CACHE_KEY)
  }
  catch {
    // 浏览器禁用持久存储时仅影响头像/昵称缓存，不影响 HttpOnly 会话。
  }
}

function applySession(payload: SessionPayload): void {
  setFcApiCsrfToken(payload.csrfToken)
  member.value = payload.authenticated && payload.member === true
  if (!payload.authenticated || !payload.user) {
    user.value = null
    return
  }
  const cached = readCachedProfile(payload.user.uid)
  user.value = payload.user.name === '云乐坊用户' ? cached ?? payload.user : payload.user
  cacheProfile(user.value)
}

async function restoreSession(): Promise<void> {
  applySession(await requestFcApi<SessionPayload>('/session'))
}

async function consumeRedirect(): Promise<LoginResult | null> {
  if (!hasPendingSsoRedirect())
    return null
  const callback = consumeFcOidcReturn()
  if (!callback.ok)
    return callback
  const payload = await requestFcApi<SessionPayload>('/session/oidc/complete', {
    method: 'POST',
    body: JSON.stringify(callback.proof),
  })
  applySession(payload)
  return { ok: true }
}

async function initializeSession(): Promise<void> {
  try {
    const redirect = await consumeRedirect()
    if (!redirect?.ok)
      await restoreSession()
    if (redirect && !redirect.ok && redirect.reason !== 'access_denied')
      console.warn('[ylf-auth] OIDC 回跳未建立会话：', redirect.reason)
  }
  catch (error) {
    console.error('云乐坊会话初始化失败', error)
    user.value = null
    member.value = false
    setFcApiCsrfToken()
  }
  finally {
    initialized = true
    ready.value = true
  }
}

async function initAuth(): Promise<void> {
  if (initialized)
    return
  if (!sessionInitialization)
    sessionInitialization = initializeSession()
  return sessionInitialization
}

async function refreshSession(): Promise<void> {
  await restoreSession()
  initialized = true
  ready.value = true
}

async function login(): Promise<LoginResult> {
  loading.value = true
  try {
    await startFcOidc()
    return { ok: true, redirecting: true }
  }
  catch (error) {
    console.error('云乐坊登录跳转失败', error)
    return {
      ok: false,
      reason: error instanceof TypeError ? 'invalid_redirect' : 'error',
    }
  }
  finally {
    loading.value = false
  }
}

async function logout(): Promise<void> {
  try {
    if (user.value) {
      await requestFcApi<{ ok: true }>('/session/logout', {
        body: '{}',
        method: 'POST',
      })
    }
  }
  catch (error) {
    if (!(error instanceof FcApiError && error.status === 401))
      throw error
  }
  finally {
    user.value = null
    member.value = false
    setFcApiCsrfToken()
    cacheProfile(null)
  }
}

export function useYlfAuth() {
  return {
    user,
    member,
    isLoggedIn,
    ready,
    loading,
    initAuth,
    refreshSession,
    login,
    logout,
  }
}
