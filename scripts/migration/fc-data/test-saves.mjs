import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { setTimeout as delay } from 'node:timers/promises'
import { createApiHandler } from '../../../cloudfunctions/fc-api/lib/app.js'
import { createSaveRepository } from '../../../cloudfunctions/fc-api/lib/saves.js'
import { savesServer } from '../../../services/fc-saves/server.mjs'

import { checkAccounts } from './test-accounts.mjs'
import { testSessions } from './test-sessions.mjs'

const require = createRequire(new URL('../../../services/fc-saves/package.json', import.meta.url))
const { Pool } = require('pg')

const container = `fc-saves-test-${randomUUID()}`
const password = randomBytes(24).toString('hex')
const token = randomBytes(32).toString('hex')
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const servers = []
async function listen(server) {
  servers.push(server)
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${server.address().port}`
}

let owner
let runtime
try {
  docker('run', '-d', '--pull=never', '--name', container, '-p', '127.0.0.1::5432', '--tmpfs', '/var/lib/postgresql:rw,size=160m', '-e', `POSTGRES_PASSWORD=${password}`, 'postgres:18.6-alpine@sha256:9ba53c7d41ea093baf5c1ba635ba5434c4f979880527d49bb7d9237d3193085b')
  const port = Number(docker('port', container, '5432/tcp').split(':').pop())
  owner = new Pool({ host: '127.0.0.1', port, user: 'postgres', database: 'postgres', password, connectionTimeoutMillis: 1500 })
  for (let attempt = 0; ; attempt++) {
    try {
      await owner.query('SELECT 1')
      break
    }
    catch (error) {
      if (attempt > 80)
        throw error
      await delay(200)
    }
  }
  await owner.query(readFileSync(new URL('schema.sql', import.meta.url), 'utf8'))
  await owner.query(readFileSync(new URL('../../../services/fc-saves/storage.sql', import.meta.url), 'utf8'))
  await owner.query(`CREATE ROLE fc_test_service LOGIN PASSWORD '${password}';
    GRANT USAGE ON SCHEMA fc TO fc_test_service;
    GRANT EXECUTE ON FUNCTION fc.list_saves(text,integer),fc.get_save(text,text),
      fc.create_save(text,text,text,text,integer,boolean),fc.remove_save(text,text) TO fc_test_service`)
  runtime = new Pool({ host: '127.0.0.1', port, user: 'fc_test_service', database: 'postgres', password })
  await assert.rejects(runtime.query('SELECT doc FROM fc.saves'), { code: '42501' })
  const storage = await listen(savesServer(runtime, token, 5))
  const url = `${storage}/internal/fc/saves`
  assert.equal((await fetch(url, { method: 'POST' })).status, 401)
  const alice = 'Legacy:Ab/012'
  const bob = 'legacy:Ab/012'
  const a = randomBytes(32).toString('base64url')
  const b = randomBytes(32).toString('base64url')
  const origin = 'https://fc.yunle.fun'
  const legacy = { isMember: async uid => uid === alice || uid === bob }
  const env = { FC_SAVE_BACKEND: 'postgres', FC_SAVES_TOKEN: token, FC_SAVES_URL: 'https://auth.yunle.fun/internal/fc/saves' }
  const repository = { ...legacy, ...createSaveRepository(env, (_, init) => fetch(url, init)) }
  const app = await listen(createServer(createApiHandler({
    repository,
    maximumSaves: 5,
    allowedOrigins: [origin],
    sessions: { validate: async key => ({ ok: key === a || key === b, session: { userId: key === a ? alice : bob } }) },
    verifyCsrfToken: (csrf, session) => csrf === session,
    identityError: class IdentityError extends Error {},
  })))
  const call = async (path, method = 'GET', cookie = a, input, csrf = cookie) => {
    const result = await fetch(`${app}/fc-api${path}`, {
      method,
      headers: { 'cookie': `__Host-fc-session=${cookie}`, 'origin': origin, 'x-csrf-token': csrf },
      body: input === undefined ? undefined : JSON.stringify(input),
    })
    return { status: result.status, ...await result.json() }
  }
  const input = { name: '进度 🕹', rom: 'test', state: '云'.repeat(500000), userId: bob }
  assert.equal((await call('/saves')).status, 503)
  assert.equal((await call('/health')).status, 503)
  for (const config of [{}, { FC_SAVE_BACKEND: 'cloudbase' }, { FC_SAVE_BACKEND: 'paused' }, { ...env, FC_SAVES_TOKEN: '' }]) {
    let transportCalls = 0
    const closed = createSaveRepository(config, () => ++transportCalls)
    await assert.rejects(closed.listSaves(alice), { name: 'Error' })
    await assert.rejects(closed.createSave(alice, input))
    assert.equal(transportCalls, 0)
  }
  assert.equal((await call('/saves', 'POST', a, input, 'invalid')).status, 403)
  assert.equal((await call('/saves', 'GET', randomBytes(32).toString('base64url'))).status, 401)
  await owner.query('UPDATE fc.source_control SET authority=\'saves-postgres\'')
  assert.equal((await call('/health')).status, 200)
  const unusual = { rom: 'rom\0', name: 'name\uD800', state: 's\0tate' }
  const special = await call('/saves', 'POST', a, unusual)
  assert.equal(special.save.name, unusual.name.toWellFormed())
  assert.equal((await call('/saves')).saves[0].rom, unusual.rom)
  assert.equal((await call(`/saves/${special.save._id}`)).state, unusual.state)
  assert.equal((await call(`/saves/${special.save._id}`, 'DELETE')).status, 200)
  const created = await call('/saves', 'POST', a, input)
  assert.equal(created.status, 201)
  const id = created.save._id
  assert.match(id, /^[\da-f]{8}-[\da-f]{4}-7[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/)
  assert.deepEqual((await call('/saves')).saves, [created.save])
  assert.equal((await call(`/saves/${id}`)).state, input.state)
  assert.equal((await call(`/saves/${id}`, 'GET', b)).status, 404)
  assert.equal((await call(`/saves/${id}`, 'DELETE', b)).status, 404)
  const batch = await Promise.all(Array.from({ length: 14 }, () => call('/saves', 'POST', a, { ...input, state: 'small' })))
  assert.equal(batch.filter(r => r.status === 201).length, 4)
  assert.equal(batch.filter(r => r.status === 409 && r.reason === 'save_limit_reached').length, 10)
  const removed = await Promise.all([call(`/saves/${id}`, 'DELETE'), call(`/saves/${id}`, 'DELETE')])
  assert.deepEqual(removed.map(r => r.status).sort(), [200, 404])
  assert.equal((await owner.query('SELECT save_count FROM fc.quotas WHERE owner_uid=$1', [alice])).rows[0].save_count, '4')
  await owner.query('UPDATE fc.source_control SET authority=\'cloudbase\'')
  assert.equal((await call('/saves', 'POST', a, { ...input, state: 'closed' })).status, 503)
  assert.equal((await owner.query('SELECT count(*) FROM fc.saves')).rows[0].count, '4')
  await testSessions({ owner, port, password, container, listen })
  await checkAccounts({ owner, runtime, container, listen })
  console.log('FC HTTP BFF and PostgreSQL passed owner isolation, source freeze, concurrent quota, maximum save and deletion checks')
}
finally {
  for (const server of servers.reverse())
    await new Promise(resolve => server.close(resolve))
  await Promise.all([owner?.end(), runtime?.end()])
  docker('rm', '-fv', container)
}
