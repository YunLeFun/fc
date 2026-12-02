import { Buffer } from 'node:buffer'
import { createHash, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import process from 'node:process'
import { checkServerIdentity } from 'node:tls'
import pg from 'pg'

const digest = value => createHash('sha256').update(value).digest()

function publicSave(value) {
  if (!value || typeof value !== 'object')
    return value
  const { encoded, ...save } = value
  if (encoded) {
    for (const key of ['name', 'rom', 'state']) {
      if (key in save)
        save[key] = JSON.parse(save[key])
    }
  }
  return save
}

export async function dispatchSave(pool, event, maximum) {
  if (typeof event?.uid !== 'string' || !event.uid || event.uid.includes('\0'))
    return { status: 400, reason: 'invalid_request' }
  const { uid, operation, key, input } = event
  let sql
  let args
  switch (operation) {
    case 'list':
      sql = 'SELECT fc.list_saves($1,$2) AS value'
      args = [uid, maximum]
      break
    case 'get':
    case 'remove':
      if (typeof key !== 'string' || !/^[\w-]{1,128}$/.test(key))
        return { status: 400, reason: 'invalid_request' }
      sql = operation === 'get' ? 'SELECT fc.get_save($1,$2) AS value' : 'SELECT fc.remove_save($1,$2) AS value'
      args = [uid, key]
      break
    case 'create': {
      if (!input || typeof input.name !== 'string' || typeof input.rom !== 'string' || typeof input.state !== 'string')
        return { status: 400, reason: 'invalid_save' }
      if (!input.name.length || input.name.length > 256 || !input.rom.length || input.rom.length > 256
        || !input.state.length || Buffer.byteLength(input.state) > 1500000) {
        return { status: 400, reason: 'invalid_save' }
      }
      const fields = [input.name, input.rom, input.state].map(value => value.toWellFormed())
      const encoded = fields.some(value => value.includes('\0'))
      const values = encoded ? fields.map(value => JSON.stringify(value)) : fields
      sql = 'SELECT fc.create_save($1,$2,$3,$4,$5,$6) AS value'
      args = [uid, ...values, maximum, encoded]
      break
    }
    default:
      return { status: 400, reason: 'invalid_request' }
  }
  const { rows: [row] } = await pool.query(sql, args)
  return { status: 200, value: Array.isArray(row.value) ? row.value.map(publicSave) : publicSave(row.value) }
}

export function savesServer(pool, token, maximum) {
  if (typeof token !== 'string' || token.length < 32 || !Number.isSafeInteger(maximum) || maximum < 1)
    throw new Error('Configure the FC service credential and save limit')
  const credential = digest(`Bearer ${token}`)
  return createServer({ headersTimeout: 8000, requestTimeout: 15000 }, async (req, res) => {
    function reply(status, body) {
      res.writeHead(status, { 'cache-control': 'no-store', 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify(body))
    }
    if (req.url !== '/internal/fc/saves')
      return reply(404, { reason: 'not_found' })
    if (req.method !== 'POST')
      return reply(405, { reason: 'method_not_allowed' })
    if (!timingSafeEqual(credential, digest(req.headers.authorization || '')))
      return reply(401, { reason: 'unauthorized' })
    try {
      let size = 0
      const chunks = []
      for await (const chunk of req) {
        size += chunk.length
        // The BFF resends the parsed public JSON plus its authenticated UID.
        if (size > 1700000)
          return reply(413, { reason: 'payload_too_large' })
        chunks.push(chunk)
      }
      const event = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      const { status, ...body } = await dispatchSave(pool, event, maximum)
      reply(status, body)
    }
    catch (error) {
      if (error instanceof SyntaxError || ['22021', '22023'].includes(error.code))
        return reply(400, { reason: 'invalid_request' })
      if (error.code === '55000')
        return reply(409, { reason: 'source_not_adopted' })
      if (error.code === 'FC001')
        return reply(409, { reason: 'save_limit_reached' })
      return reply(503, { reason: 'storage_unavailable' })
    }
  })
}

if (import.meta.main) {
  const { PGHOST: host, PGUSER: user, PGDATABASE: database, PGSSLROOTCERT: ca } = process.env
  if (!host || !user || !database || !ca)
    throw new Error('Configure the FC database, runtime role and trusted CA')
  const pool = new pg.Pool({
    host,
    user,
    database,
    application_name: 'fc-saves',
    max: 6,
    connectionTimeoutMillis: 3500,
    statement_timeout: 5500,
    ssl: { ca: readFileSync(ca), rejectUnauthorized: true, checkServerIdentity: (_, cert) => checkServerIdentity(host, cert) },
  })
  pool.on('error', () => console.error('FC idle database connection closed'))
  const server = savesServer(pool, process.env.FC_SAVES_TOKEN, Number(process.env.FC_MAX_CLOUD_SAVES))
  server.listen(8080, '0.0.0.0')
  process.on('SIGTERM', () => server.close(() => pool.end()))
}
