import { Buffer } from 'node:buffer'
import { createHash, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import process from 'node:process'
import { checkServerIdentity } from 'node:tls'
import { ServerSessionService } from '@yunlefun/server-session'
import pg from 'pg'
import policy from '../../cloudfunctions/fc-api/lib/session-policy.js'
import { FcPostgresSessionStore } from './store.mjs'
import { sweepSessions } from './sweep.mjs'

const digest = text => createHash('sha256').update(text).digest()
const validToken = token => typeof token === 'string' && /^[\w-]{43}$/.test(token)

export function sessionServer(store, credential, dependencies = {}) {
  if (typeof credential !== 'string' || credential.length < 32)
    throw new Error('Configure the dedicated FC session service credential')
  const expected = digest(`Bearer ${credential}`)
  const sessions = new ServerSessionService({ store, policy, ...dependencies })
  return createServer({ headersTimeout: 6000, requestTimeout: 8000 }, async (req, res) => {
    function reply(status, body) {
      res.writeHead(status, { 'cache-control': 'no-store', 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify(body))
    }
    if (req.url !== '/internal/fc/sessions')
      return reply(404, { reason: 'not_found' })
    if (req.method !== 'POST')
      return reply(405, { reason: 'method_not_allowed' })
    if (!timingSafeEqual(expected, digest(req.headers.authorization || '')))
      return reply(401, { reason: 'unauthorized' })
    try {
      let bytes = 0
      const chunks = []
      for await (const chunk of req) {
        bytes += chunk.length
        if (bytes > 4096)
          return reply(413, { reason: 'payload_too_large' })
        chunks.push(chunk)
      }
      const data = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      switch (data?.operation) {
        case 'health':
          await store.transaction(() => true)
          return reply(200, { value: true })
        case 'create': {
          if (typeof data.userId !== 'string')
            return reply(400, { reason: 'invalid_request' })
          const { token } = await sessions.create({ appId: 'fc', userId: data.userId })
          return reply(200, { value: { token } })
        }
        case 'validate':
        case 'rotate':
        case 'revoke': {
          if (!validToken(data.token))
            return reply(400, { reason: 'invalid_request' })
          if (data.operation === 'revoke')
            return reply(200, { value: await sessions.revoke(data.token) })
          if (data.operation === 'rotate') {
            const result = await sessions.rotate(data.token)
            const value = 'token' in result ? { token: result.token, session: { userId: result.session.userId } } : result
            return reply(200, { value })
          }
          const result = await sessions.validate(data.token)
          const value = result.ok ? { ok: true, session: { userId: result.session.userId }, shouldRotate: result.shouldRotate } : result
          return reply(200, { value })
        }
        default:
          return reply(400, { reason: 'invalid_request' })
      }
    }
    catch (error) {
      if (error instanceof SyntaxError || error.code === 'INVALID_INPUT')
        return reply(400, { reason: 'invalid_request' })
      if (error.code === 'SESSION_CONFLICT')
        return reply(409, { reason: 'session_conflict' })
      return reply(503, { reason: 'sessions_unavailable' })
    }
  })
}

export function runtimePool() {
  const { PGHOST: host, PGUSER: user, PGDATABASE: database, PGSSLROOTCERT: ca } = process.env
  if (!host || !user || !database || !ca)
    throw new Error('Configure the FC session database, runtime role and trusted CA')
  const pool = new pg.Pool({
    host,
    user,
    database,
    application_name: 'fc-sessions',
    max: 6,
    connectionTimeoutMillis: 3000,
    statement_timeout: 4500,
    ssl: { ca: readFileSync(ca), rejectUnauthorized: true, checkServerIdentity: (_, cert) => checkServerIdentity(host, cert) },
  })
  pool.on('error', () => console.error('FC session database connection closed'))
  return pool
}

if (import.meta.main) {
  const pool = runtimePool()
  const store = new FcPostgresSessionStore(pool)
  const server = sessionServer(store, process.env.FC_SESSIONS_TOKEN)
  server.listen(8080, '0.0.0.0')
  // A single production instance owns this timer. User requests independently enforce both deadlines.
  let sweeping
  function sweep() {
    if (!sweeping) {
      sweeping = sweepSessions(store).then(counts => console.warn('FC session cleanup', counts)).catch((error) => {
        if (error.code !== '55000')
          console.error('FC session cleanup failed')
      }).finally(() => { sweeping = undefined })
    }
  }
  sweep()
  const timer = setInterval(sweep, 60 * 60 * 1000)
  process.on('SIGTERM', () => {
    clearInterval(timer)
    server.close(async () => {
      await sweeping
      await pool.end()
    })
  })
}
