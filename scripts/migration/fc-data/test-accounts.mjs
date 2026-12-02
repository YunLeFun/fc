import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { hostedServer } from '../../../services/fc-bff/server.mjs'

export async function checkAccounts({ owner, runtime, container, listen }) {
  const key = 'Old.Mixed_FC'
  const fixture = {
    user_profiles: [{ _id: key, nickname: '  FC Fixture  ' }],
    user_memberships: [{ _id: 'other-key', userId: key, expireAt: { $numberDouble: '4.1024448E+12' } }],
  }
  const folder = fileURLToPath(new URL('.', import.meta.url))
  const sql = (rows, at, hashOnly = false) => execFileSync('python3', ['-B', '-c', `
import json,sys,account_snapshot as a
rows,at=json.load(sys.stdin)
s=dict(version=1,source=a.SOURCE,observedMs=at,fields=a.FIELDS,collections=rows,sha256=a.digest(rows))
${hashOnly ? 'print(s["sha256"])' : 'a.emit_sql(s)'}
`], { cwd: folder, input: JSON.stringify([rows, at]), encoding: 'utf8' }).trim()
  const load = script => execFileSync('docker', ['exec', '-i', container, 'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres'], { input: script, stdio: ['pipe', 'pipe', 'pipe'] })
  await owner.query(readFileSync(new URL('../../../services/fc-bff/accounts.sql', import.meta.url), 'utf8'))
  const hash = sql(fixture, 1, true)
  load(sql(fixture, 1))
  const ids = () => owner.query('SELECT id FROM fc.account_documents ORDER BY id')
  const baseline = (await ids()).rows
  load(sql(fixture, 1))
  assert.deepEqual((await ids()).rows, baseline)
  assert.throws(() => load(sql({ ...fixture, user_profiles: [] }, 1)))
  const { rows: [role] } = await runtime.query('SELECT current_user AS name')
  assert.equal(role.name, 'fc_test_service')
  await owner.query('GRANT EXECUTE ON FUNCTION fc.read_account(text,text),fc.integer_value(jsonb),fc.require_session_source() TO fc_test_service; GRANT SELECT,INSERT,UPDATE,DELETE ON fc.sessions TO fc_test_service')
  await assert.rejects(runtime.query('SELECT doc FROM fc.account_documents'), { code: '42501' })
  const stage = { FC_BFF_ROUTES: 'all', FC_ACCOUNT_SNAPSHOT_SHA256: hash, FC_SESSION_CSRF_SECRET: randomBytes(32).toString('hex'), FC_OIDC_ISSUER: 'https://issuer.fixture/api/auth' }
  const root = await listen(hostedServer(stage, runtime, { exchange: async () => key }))
  const site = 'https://fc.yunle.fun'
  const login = await fetch(`${root}/fc-api/session/oidc/complete`, { method: 'POST', headers: { origin: site }, body: '{}' })
  assert.equal(login.status, 200)
  const { user, member, csrfToken } = await login.json()
  assert.deepEqual(user, { uid: key, name: 'FC Fixture' })
  assert.equal(member, true)
  const headers = { 'cookie': login.headers.get('set-cookie').split(';')[0], 'origin': site, 'x-csrf-token': csrfToken }
  assert.equal((await (await fetch(`${root}/fc-api/membership`, { headers })).json()).member, true)
  const create = await fetch(`${root}/fc-api/saves`, { headers, method: 'POST', body: JSON.stringify({ name: 'test', rom: 'test', state: '{}' }) })
  assert.equal(create.status, 201)
  const { save } = await create.json()
  await owner.query('UPDATE fc.account_read_source SET mode=\'frozen\'')
  assert.equal((await fetch(`${root}/fc-api/membership`, { headers })).status, 503)
  assert.throws(() => load(sql(fixture, 2)))
  await owner.query('UPDATE fc.account_read_source SET mode=\'shadow\'')
  const removed = { user_profiles: [], user_memberships: [] }
  load(sql(removed, 2))
  assert.equal((await fetch(`${root}/fc-api/membership`, { headers })).status, 503)
  await owner.query('UPDATE fc.account_read_source SET mode=\'live\'')
  const fresh = await listen(hostedServer({ ...stage, FC_ACCOUNT_SNAPSHOT_SHA256: undefined }, runtime))
  assert.equal((await (await fetch(`${fresh}/fc-api/membership`, { headers })).json()).member, false)
  assert.deepEqual((await (await fetch(`${fresh}/fc-api/session`, { headers })).json()).user, { uid: key, name: '云乐坊用户' })
  assert.equal((await fetch(`${fresh}/fc-api/saves`, { headers })).status, 403)
  assert.equal((await fetch(`${fresh}/fc-api/saves/${save._id}`, { method: 'DELETE', headers })).status, 200)
  assert.equal((await fetch(`${fresh}/fc-api/session/logout`, { method: 'POST', headers })).status, 200)
  assert.equal((await (await fetch(`${fresh}/fc-api/session`, { headers })).json()).authenticated, false)
  assert.throws(() => load(sql(fixture, 3)))
  console.log('Hosted FC profile, membership, revocation, session and save lifecycles passed on PostgreSQL')
}
