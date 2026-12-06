'use strict'

const process = require('node:process')
const cloudbase = require('@cloudbase/node-sdk')
const {
  deriveSessionCsrfToken,
  verifySessionCsrfToken,
} = require('@yunlefun/server-session')
const { SsoIdentityProofError, verifySsoIdentityProof } = require('@yunlefun/sso/server')
const { fcOidc } = require('./oidc')
const { createAccountRepository } = require('./repository')
const { createSaveRepository } = require('./saves')
const { sessionBackend } = require('./session-client')

const CLOUDBASE_ENV_ID = process.env.CLOUDBASE_ENV_ID || 'yunlefun-8g7ybcxc7345c490'
const FC_APP_ID = 'fc'
const SESSION_CSRF_SCOPE = 'fc-web'

function requiredSecret(name) {
  const value = process.env[name]
  if (!value || value.length < 32)
    throw new Error(`${name} must contain at least 32 characters`)
  return value
}

function positiveInteger(raw, fallback) {
  const value = Number(raw)
  return Number.isSafeInteger(value) && value > 0 ? value : fallback
}

function allowedOrigins() {
  const origins = (process.env.FC_ALLOWED_ORIGINS || 'https://fc.yunle.fun,https://fc.elpsy.cn')
    .split(',')
    .map(origin => origin.trim())
    .filter(Boolean)
  if (!origins.length || origins.some((origin) => {
    try {
      return new URL(origin).origin !== origin
    }
    catch {
      return true
    }
  })) {
    throw new Error('FC_ALLOWED_ORIGINS must contain exact origins')
  }
  return Object.freeze(origins)
}

function createRuntime() {
  const database = cloudbase.init({ env: cloudbase.SYMBOL_CURRENT_ENV }).database()
  const csrfSecret = requiredSecret('FC_SESSION_CSRF_SECRET')
  const loginMode = process.env.FC_LOGIN_MODE || 'legacy'
  if (!['legacy', 'oidc'].includes(loginMode) || (loginMode === 'oidc' && !process.env.FC_OIDC_ISSUER))
    throw new Error('FC login requires a supported mode and an explicit issuer in OIDC mode')
  const maximumSaves = positiveInteger(process.env.FC_MAX_CLOUD_SAVES, 20)
  return {
    allowedOrigins: allowedOrigins(),
    oidc: loginMode === 'oidc' ? fcOidc(process.env.FC_OIDC_ISSUER) : undefined,
    deriveCsrfToken: token => deriveSessionCsrfToken(token, csrfSecret, SESSION_CSRF_SCOPE),
    maximumSaves,
    repository: { ...createAccountRepository(database), ...createSaveRepository(process.env) },
    ...sessionBackend(process.env),
    verifyCsrfToken: (csrfToken, sessionToken) => verifySessionCsrfToken(
      csrfToken,
      sessionToken,
      csrfSecret,
      SESSION_CSRF_SCOPE,
    ),
    verifyIdentity: loginMode === 'legacy'
      ? proof => verifySsoIdentityProof(proof, {
        appId: FC_APP_ID,
        clientId: 'fc-web',
        cloudbaseEnvId: CLOUDBASE_ENV_ID,
        issuer: 'https://www.yunle.fun',
        jwksUrl: 'https://api.yunle.fun/sso-ticket',
        requiredScope: 'identity:bootstrap',
      })
      : undefined,
    identityError: SsoIdentityProofError,
  }
}

module.exports = { createRuntime }
