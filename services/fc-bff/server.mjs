import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import process from 'node:process'
import { checkServerIdentity } from 'node:tls'
import { deriveSessionCsrfToken, ServerSessionService, verifySessionCsrfToken } from '@yunlefun/server-session'
import { SsoIdentityProofError, verifySsoIdentityProof } from '@yunlefun/sso/server'
import pg from 'pg'
import app from '../../cloudfunctions/fc-api/lib/app.js'
import oidc from '../../cloudfunctions/fc-api/lib/oidc.js'
import account from '../../cloudfunctions/fc-api/lib/repository.js'
import saves from '../../cloudfunctions/fc-api/lib/saves.js'
import session from '../../cloudfunctions/fc-api/lib/session-client.js'
import { dispatchSave } from '../fc-saves/server.mjs'
import policy from '../fc-sessions/policy.mjs'
import { FcPostgresSessionStore } from '../fc-sessions/store.mjs'

export function postgresAccounts(pool, pinnedHash) {
  if (pinnedHash != null && !/^[a-f0-9]{64}$/.test(pinnedHash))
    throw new Error('Invalid FC account snapshot pin')
  async function read(uid) {
    try {
      const { rows: [row] } = await pool.query('SELECT fc.read_account($1,$2) AS account', [uid, pinnedHash ?? null])
      return row.account
    }
    catch {
      throw new saves.SaveStorageUnavailable()
    }
  }
  return {
    checkAccountBackend: () => read(randomUUID()),
    async getUserProfile(uid) {
      return account.publicProfile(uid, (await read(uid)).profile)
    },
    async isMember(uid, now = Date.now()) {
      const { expiry } = await read(uid)
      const number = expiry && typeof expiry === 'object'
        ? expiry.$numberDouble ?? expiry.$numberLong ?? expiry.$numberInt ?? expiry.$numberDecimal
        : expiry
      return Number(number) > now
    },
  }
}

function databaseServices(pool, maximum, pin) {
  const store = new FcPostgresSessionStore(pool)
  const sessions = new ServerSessionService({ store, policy })
  async function runSession(action) {
    try {
      return await action()
    }
    catch (error) {
      if (error.code === 'SESSION_CONFLICT')
        throw new session.SessionConflict()
      throw new session.SessionsUnavailable()
    }
  }
  async function save(operation, uid, fields) {
    try {
      const result = await dispatchSave(pool, { uid, operation, ...fields }, maximum)
      if (result.status === 200)
        return result.value
    }
    catch (error) {
      if (error.code === 'FC001')
        throw new saves.SaveLimitError()
    }
    throw new saves.SaveStorageUnavailable()
  }
  return {
    checkSessionBackend: () => runSession(() => store.transaction(() => true)),
    sessions: {
      create: input => runSession(() => sessions.create(input)),
      validate: key => runSession(() => sessions.validate(key)),
      rotate: key => runSession(() => sessions.rotate(key)),
      revoke: key => runSession(() => sessions.revoke(key)),
    },
    repository: {
      ...postgresAccounts(pool, pin),
      listSaves: uid => save('list', uid),
      getSave: (uid, key) => save('get', uid, { key }),
      createSave: (uid, input) => save('create', uid, { input }),
      removeSave: (uid, key) => save('remove', uid, { key }),
      checkSaveBackend: () => save('list', randomUUID()),
    },
  }
}

export function hostedServer(env, pool, provider, legacyVerifier) {
  const scope = env.FC_BFF_ROUTES
  const limited = scope === 'logout-and-delete'
  const legacyEnabled = !limited && env.FC_LEGACY_SSO_ENABLED === '1'
  const secret = env.FC_SESSION_CSRF_SECRET
  const maximum = Number(env.FC_MAX_CLOUD_SAVES || 20)
  if ((!limited && scope !== 'all') || !secret || secret.length < 32 || !Number.isSafeInteger(maximum) || maximum < 1)
    throw new Error('Configure the hosted FC routes, CSRF secret and save limit')
  if (!limited && (!pool || !env.FC_OIDC_ISSUER))
    throw new Error('Configure the hosted FC database and issuer')
  const handle = app.createApiHandler({
    ...(limited
      ? { ...session.sessionBackend(env), repository: saves.createSaveRepository(env) }
      : databaseServices(pool, maximum, env.FC_ACCOUNT_SNAPSHOT_SHA256)),
    maximumSaves: maximum,
    allowedOrigins: ['https://fc.yunle.fun', 'https://fc.elpsy.cn'],
    oidc: limited ? undefined : provider ?? oidc.fcOidc(env.FC_OIDC_ISSUER),
    verifyIdentity: legacyEnabled
      ? legacyVerifier ?? (proof => verifySsoIdentityProof(proof, {
        appId: 'fc',
        clientId: 'fc-web',
        cloudbaseEnvId: env.CLOUDBASE_ENV_ID || 'yunlefun-8g7ybcxc7345c490',
        issuer: 'https://www.yunle.fun',
        jwksUrl: 'https://api.yunle.fun/sso-ticket',
        requiredScope: 'identity:bootstrap',
      }))
      : undefined,
    identityError: legacyEnabled ? SsoIdentityProofError : undefined,
    deriveCsrfToken: token => deriveSessionCsrfToken(token, secret, 'fc-web'),
    verifyCsrfToken: (csrf, token) => verifySessionCsrfToken(csrf, token, secret, 'fc-web'),
  })
  return createServer({ headersTimeout: 8000, requestTimeout: 20000 }, (req, res) => {
    const path = req.url.split('?')[0]
    if (limited && !((req.method === 'GET' && path === '/health')
      || (req.method === 'POST' && path === '/fc-api/session/logout')
      || (req.method === 'DELETE' && /^\/fc-api\/saves\/[\w-]{1,128}$/.test(path)))) {
      res.writeHead(404, { 'cache-control': 'no-store' }).end()
      return
    }
    res.setHeader('x-fc-backend', 'self-hosted')
    handle(req, res).catch(() => {
      if (!res.headersSent)
        res.writeHead(500, { 'cache-control': 'no-store' })
      res.end()
    })
  })
}

if (import.meta.main) {
  const env = process.env
  let pool
  if (env.FC_BFF_ROUTES === 'all') {
    const { PGHOST: host, PGDATABASE: database, PGUSER: user, PGSSLROOTCERT: ca } = env
    if (!host || !database || !user || (!ca && host !== '127.0.0.1' && !host.startsWith('/')))
      throw new Error('Configure the FC database and verified TLS for network connections')
    pool = new pg.Pool({
      host,
      database,
      user,
      application_name: 'fc-bff',
      max: 6,
      connectionTimeoutMillis: 3000,
      statement_timeout: 5000,
      ssl: ca ? { ca: readFileSync(ca), rejectUnauthorized: true, checkServerIdentity: (_, cert) => checkServerIdentity(host, cert) } : false,
    })
    pool.on('error', () => console.error('Idle FC database connection closed'))
  }
  const server = hostedServer(env, pool)
  server.listen(Number(env.PORT || 8080), env.BIND || '0.0.0.0')
  process.on('SIGTERM', () => server.close(() => pool?.end()))
}
