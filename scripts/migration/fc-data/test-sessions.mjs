import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { createApiHandler } from '../../../cloudfunctions/fc-api/lib/app.js'
import { sessionBackend } from '../../../cloudfunctions/fc-api/lib/session-client.js'
import { sessionServer } from '../../../services/fc-sessions/server.mjs'
import { FcPostgresSessionStore } from '../../../services/fc-sessions/store.mjs'
import { sweepSessions } from '../../../services/fc-sessions/sweep.mjs'

const require = createRequire(new URL('../../../services/fc-sessions/package.json', import.meta.url))
const { deriveSessionCsrfToken, verifySessionCsrfToken } = require('@yunlefun/server-session')
const { Pool } = require('pg')

const directory = fileURLToPath(new URL('.', import.meta.url))
const sql = name => readFileSync(new URL(name, import.meta.url), 'utf8')
const hash = value => createHash('sha256').update(value).digest('hex')
const ejson = (v, long = true) => ({ [long ? '$numberLong' : '$numberInt']: String(v) })
const hour = 3_600_000

export async function testSessions({ owner, port, password, container, listen }) {
  const uid = 'Legacy:Ab/012'
  const distinct = 'legacy:Ab/012'
  let now = 2_000_000_000_000
  const legacyCookie = randomBytes(32).toString('base64url')
  const key = hash(legacyCookie)
  const doc = { _id: key, appId: 'fc', userId: uid, schemaVersion: ejson(1, false), version: ejson(1, false), recordType: 'session', status: 'active', createdAt: ejson(now), rotatedAt: ejson(now), lastSeenAt: ejson(now), idleExpiresAt: ejson(now + 168 * hour), absoluteExpiresAt: ejson(now + 720 * hour) }
  const idx = { _id: `user.${hash(`fc\0${uid}`)}`, appId: 'fc', userId: uid, schemaVersion: ejson(1, false), version: ejson(1, false), recordType: 'user_index', active: [{ id: key, createdAt: ejson(now) }] }
  const py = (code, input) => execFileSync('python3', ['-B', '-c', code], { cwd: directory, input: JSON.stringify(input), encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })
  const runSql = input => execFileSync('docker', ['exec', '-i', container, 'psql', '-XqAt', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1'], { input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })
  const makePacket = (docs, when) => JSON.parse(py(`import json,sys,session_snapshot as s
docs=json.load(sys.stdin)
print(json.dumps(dict(format=1,source=s.snapshot.SOURCE,scope=s.SCOPE,observedMs=${when},docs=docs,**s.summary(docs))))`, docs))
  const packet = makePacket([doc, idx], now)
  const load = packet => runSql(py('import json,sys,session_snapshot as s; s.load_sql(json.load(sys.stdin))', packet))
  await owner.query(sql('session-control.sql'))
  await owner.query(sql('../../../services/fc-sessions/storage.sql'))
  await owner.query('UPDATE fc.source_control SET authority=\'saves-postgres\'')
  const before = (await owner.query(sql('readback.sql'))).rows[0].jsonb_build_object
  assert.throws(() => makePacket([doc], now))
  assert.throws(() => makePacket([{ ...doc, appId: 'other' }, idx], now))
  load(packet)
  load(packet)
  assert.throws(() => load({ ...packet, observedMs: now - 1 }))
  assert.throws(() => load(makePacket([], now)))
  const imported = JSON.parse(runSql(sql('readback-sessions.sql')))
  assert.deepEqual(imported, [doc, idx])
  await assert.rejects(owner.query('UPDATE fc.source_control SET observed_ms=123'), { code: '55000' })
  await owner.query(`CREATE ROLE test_sessions LOGIN PASSWORD '${password}';
    GRANT USAGE ON SCHEMA fc TO test_sessions;
    GRANT SELECT,INSERT,UPDATE,DELETE ON fc.sessions TO test_sessions;
    GRANT EXECUTE ON FUNCTION fc.require_session_source(),fc.integer_value(jsonb) TO test_sessions`)
  const runtime = new Pool({ host: '127.0.0.1', port, user: 'test_sessions', password, database: 'postgres' })
  try {
    await assert.rejects(runtime.query('SELECT * FROM fc.quotas'), { code: '42501' })
    await assert.rejects(runtime.query('UPDATE fc.source_control SET session_authority=\'postgres\''), { code: '42501' })
    const store = new FcPostgresSessionStore(runtime)
    const credential = randomBytes(32).toString('hex')
    const service = await listen(sessionServer(store, credential, { clock: { now: () => now } }))
    const url = `${service}/internal/fc/sessions`
    assert.equal((await fetch(url, { method: 'POST', body: '{}' })).status, 401)
    const env = { FC_SESSION_BACKEND: 'postgres', FC_SESSIONS_URL: 'https://auth.yunle.fun/internal/fc/sessions', FC_SESSIONS_TOKEN: credential }
    const transport = (_, init) => fetch(url, init)
    const backend = sessionBackend(env, transport)
    await assert.rejects(backend.checkSessionBackend())
    for (const config of [{}, { ...env, FC_SESSION_BACKEND: 'cloudbase' }, { ...env, FC_SESSION_BACKEND: 'paused' }, { ...env, FC_SESSIONS_URL: 'https://other.invalid/internal/fc/sessions' }])
      await assert.rejects(sessionBackend(config, transport).sessions.create({ userId: uid }))
    await owner.query('UPDATE fc.source_control SET session_authority=\'postgres\'')
    assert.throws(() => load(packet))
    await backend.checkSessionBackend()
    const origin = 'https://fc.yunle.fun'
    const csrfKey = randomBytes(32).toString('hex')
    const app = await listen(createServer(createApiHandler({
      ...backend,
      repository: { isMember: async userId => userId === uid, getUserProfile: async userId => ({ uid: userId }) },
      allowedOrigins: [origin],
      verifyIdentity: async () => ({ userId: uid }),
      deriveCsrfToken: token => deriveSessionCsrfToken(token, csrfKey, 'fc-web'),
      verifyCsrfToken: (csrf, token) => verifySessionCsrfToken(csrf, token, csrfKey, 'fc-web'),
      identityError: class IdentityError extends Error {},
    })))
    const request = async (path, cookie, method = 'GET', csrf, from = origin) => {
      const r = await fetch(app + path, {
        method,
        headers: { cookie: `__Host-fc-session=${cookie || ''}`, origin: from, ...(csrf ? { 'x-csrf-token': csrf } : {}) },
      })
      return { status: r.status, body: await r.json(), cookie: r.headers.get('set-cookie') }
    }
    assert.equal((await request('/api/session', legacyCookie)).body.user.uid, uid)
    const second = await backend.sessions.create({ userId: distinct })
    assert.equal((await request('/api/membership', second.token)).body.member, false)
    now += hour
    await Promise.all(Array.from({ length: 6 }, () => backend.sessions.validate(legacyCookie)))
    assert.equal((await store.findById(key)).version, 2)
    now += 24 * hour
    const rotated = await request('/fc-api/session', legacyCookie)
    const replacement = rotated.cookie.match(/__Host-fc-session=([\w-]{43});/)[1]
    assert.equal(rotated.body.authenticated, true)
    assert.notEqual(replacement, legacyCookie)
    assert.equal((await store.findById(hash(replacement))).absoluteExpiresAt, now + 695 * hour)
    assert.equal((await request('/api/session', legacyCookie)).body.authenticated, false)
    assert.equal((await request('/api/session/logout', replacement, 'POST', 'invalid')).status, 403)
    assert.equal((await request('/api/session/logout', replacement, 'POST', rotated.body.csrfToken)).status, 200)
    assert.equal((await request('/api/session', replacement)).body.authenticated, false)
    assert.equal((await request('/api/session/login', null, 'POST', null, 'https://other.invalid')).status, 403)
    const created = await request('/api/session/login', null, 'POST')
    assert.equal(created.status, 200)
    assert.match(created.cookie, /HttpOnly; Secure; SameSite=Lax/)
    const users = await Promise.all(Array.from({ length: 11 }, () => backend.sessions.create({ userId: uid })))
    const valid = await Promise.all(users.map(({ token }) => backend.sessions.validate(token)))
    assert.ok(valid.filter(v => v.ok).length <= 5)
    const filter = { appId: 'fc', userId: uid }
    const active = await store.listForUser(filter)
    assert.equal(active.length, 5)
    assert.equal(await store.revokeOthers(filter, active[0].id, now), 4)
    assert.equal(await store.revokeAll({ ...filter, appId: 'other' }, now), 0)
    assert.equal((await backend.sessions.validate(second.token)).ok, true)
    now += 169 * hour
    assert.equal((await backend.sessions.validate(second.token)).reason, 'expired')
    assert.deepEqual(await sweepSessions(store, now), { expired: 1, removed: 0 })
    const remainingDocs = JSON.parse(runSql(sql('readback-sessions.sql')))
    assert.ok(!JSON.stringify(remainingDocs).includes(legacyCookie))
    await owner.query('UPDATE fc.source_control SET session_authority=\'frozen\'')
    const outage = await request('/api/session', legacyCookie)
    assert.equal(outage.status, 503)
    assert.equal(outage.cookie, null)
    const frozen = JSON.parse(runSql(sql('frozen-sessions.sql')))
    const reverse = JSON.parse(py(`import sys,json,rollback_sessions as r
a,b=json.load(sys.stdin); print(json.dumps(r.target_rows(a,b)))`, [packet, frozen]))
    assert.equal(reverse.find(row => row._id === key).status, 'revoked')
    assert.ok(reverse.every(row => row.appId === 'fc'))
    await owner.query('UPDATE fc.source_control SET session_authority=\'postgres\'')
    assert.equal((await sweepSessions(store, now + 90 * 24 * hour)).removed, remainingDocs.filter(r => r.recordType === 'session').length)
    const after = (await owner.query(sql('readback.sql'))).rows[0].jsonb_build_object
    assert.deepEqual(after.fc_saves, before.fc_saves)
    assert.deepEqual(after.fc_save_quotas, before.fc_save_quotas)
    console.log('FC legacy cookie, login, rotation, logout, concurrency, expiry, retention and frozen replay verified')
  }
  finally {
    await runtime.end()
  }
}
