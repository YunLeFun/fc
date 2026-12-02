'use strict'

const { ServerSessionService } = require('@yunlefun/server-session')
const policy = require('./session-policy')
const { FcSessionStore } = require('./session-store')

class SessionsUnavailable extends Error {}
class SessionConflict extends Error {}

function sessionBackend(env, database, transport = fetch) {
  const mode = env.FC_SESSION_BACKEND
  if (mode === 'cloudbase') {
    return { sessions: new ServerSessionService({ store: new FcSessionStore({ database }), policy }) }
  }
  const endpoint = 'https://auth.yunle.fun/internal/fc/sessions'
  const token = env.FC_SESSIONS_TOKEN
  async function call(operation, args) {
    if (mode !== 'postgres' || env.FC_SESSIONS_URL !== endpoint || typeof token !== 'string' || token.length < 32)
      throw new SessionsUnavailable()
    let response
    let result
    try {
      response = await transport(endpoint, {
        method: 'POST',
        headers: { 'authorization': `Bearer ${token}`, 'content-type': 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(7500),
        body: JSON.stringify({ operation, ...args }),
      })
      result = await response.json()
    }
    catch {
      throw new SessionsUnavailable()
    }
    if (response.status === 409 && result?.reason === 'session_conflict')
      throw new SessionConflict()
    if (!response.ok || !result || !Object.hasOwn(result, 'value'))
      throw new SessionsUnavailable()
    return result.value
  }
  return {
    checkSessionBackend: () => call('health'),
    sessions: {
      create: ({ userId }) => call('create', { userId }),
      validate: token => call('validate', { token }),
      rotate: token => call('rotate', { token }),
      revoke: token => call('revoke', { token }),
    },
  }
}

module.exports = { sessionBackend, SessionConflict, SessionsUnavailable }
