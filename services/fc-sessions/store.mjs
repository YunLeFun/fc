import { createHash } from 'node:crypto'
import { SessionError } from '@yunlefun/server-session'

function integer(value) {
  const unwrapped = typeof value === 'object' && value !== null
    ? (value.$numberInt ?? value.$numberLong ?? value.$numberDouble)
    : value
  const number = Number(unwrapped)
  if (unwrapped == null || !Number.isSafeInteger(number) || number < 0)
    throw new Error('Invalid stored FC session number')
  return number
}

function sessionFrom(doc) {
  if (!doc)
    return null
  if (doc.recordType !== 'session' || doc.appId !== 'fc' || ![1, 2].includes(integer(doc.schemaVersion)))
    throw new Error('Unsupported FC session')
  const { _id: id, recordType, schemaVersion, ...session } = doc
  for (const key of ['version', 'createdAt', 'rotatedAt', 'lastSeenAt', 'idleExpiresAt', 'absoluteExpiresAt', 'revokedAt', 'terminatedAt']) {
    if (key in session)
      session[key] = integer(session[key])
  }
  return { id, ...session }
}

async function read(db, id) {
  const { rows } = await db.query('SELECT doc FROM fc.sessions WHERE record_key=$1 AND kind=\'session\'', [id])
  return sessionFrom(rows[0]?.doc)
}

async function save(db, session, insert = false) {
  const { id, ...fields } = session
  const doc = { _id: id, recordType: 'session', schemaVersion: 2, ...fields }
  if (insert)
    await db.query('INSERT INTO fc.sessions(doc) VALUES ($1)', [doc])
  else
    await db.query('UPDATE fc.sessions SET doc=$2 WHERE record_key=$1', [id, doc])
}

async function activeFor(db, uid) {
  const { rows } = await db.query(`SELECT doc FROM fc.sessions WHERE owner_uid=$1 AND kind='session'
    AND doc->>'status'='active' ORDER BY fc.integer_value(doc->'createdAt'),record_key`, [uid])
  return rows.map(r => sessionFrom(r.doc))
}

async function syncIndex(db, uid, active) {
  const id = `user.${createHash('sha256').update('fc\0').update(uid).digest('hex')}`
  const entries = active.map(({ id, createdAt }) => ({ id, createdAt }))
  const doc = { _id: id, recordType: 'user_index', schemaVersion: 2, appId: 'fc', userId: uid, active: entries, version: 1 }
  await db.query(`INSERT INTO fc.sessions AS s(doc) VALUES ($1) ON CONFLICT (record_key) DO UPDATE
    SET doc=excluded.doc || jsonb_build_object('version',fc.integer_value(s.doc->'version')+1)`, [doc])
}

async function endSession(db, current, time, status = 'revoked') {
  await save(db, {
    ...current,
    status,
    ...(status === 'revoked' ? { revokedAt: time } : {}),
    terminatedAt: time,
    version: current.version + 1,
  })
}

async function issue(db, session, maxSessions, now) {
  if (session.appId !== 'fc' || !Number.isInteger(maxSessions) || maxSessions < 1 || maxSessions > 32)
    throw new SessionError('INVALID_INPUT', 'Invalid FC session policy or application')
  await save(db, session, true)
  const all = await activeFor(db, session.userId)
  // A replacement retains its family's creation time. Always reserve a slot for the token being issued.
  const evict = all.filter(row => row.id !== session.id).slice(0, Math.max(0, all.length - maxSessions))
  const removed = new Set(evict.map(row => row.id))
  for (const row of evict)
    await endSession(db, row, now)
  await syncIndex(db, session.userId, all.filter(row => !removed.has(row.id)))
  return { session, revokedSessionIds: [...removed] }
}

function lockOwner(db, uid) {
  return db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 724159))', [uid])
}

export class FcPostgresSessionStore {
  constructor(pool) {
    this.pool = pool
  }

  async transaction(action) {
    const db = await this.pool.connect()
    let failedRollback
    try {
      await db.query('BEGIN ISOLATION LEVEL READ COMMITTED')
      await db.query('SELECT fc.require_session_source()')
      const result = await action(db)
      await db.query('COMMIT')
      return result
    }
    catch (error) {
      try {
        await db.query('ROLLBACK')
      }
      catch (rollbackError) {
        failedRollback = rollbackError
      }
      throw error
    }
    finally {
      db.release(failedRollback)
    }
  }

  withSession(id, missing, action) {
    return this.transaction(async (db) => {
      const { rows } = await db.query('SELECT owner_uid FROM fc.sessions WHERE record_key=$1 AND kind=\'session\'', [id])
      if (!rows.length)
        return missing
      const uid = rows[0].owner_uid
      await lockOwner(db, uid)
      const current = await read(db, id)
      return current?.userId === uid ? action(db, current) : missing
    })
  }

  findById(id) {
    return this.transaction(db => read(db, id))
  }

  createAndEnforceLimit({ session, maxSessions }) {
    return this.transaction(async (db) => {
      await lockOwner(db, session.userId)
      try {
        return await issue(db, session, maxSessions, session.createdAt)
      }
      catch (error) {
        if (error.code === '23505')
          throw new SessionError('SESSION_CONFLICT', 'Session identifier already exists')
        throw error
      }
    })
  }

  touch({ sessionId, expectedVersion, lastSeenAt, idleExpiresAt }) {
    return this.withSession(sessionId, null, async (db, row) => {
      if (row.status !== 'active' || row.version !== expectedVersion)
        return null
      const touched = { ...row, lastSeenAt, idleExpiresAt: Math.min(idleExpiresAt, row.absoluteExpiresAt), version: row.version + 1 }
      await save(db, touched)
      return touched
    })
  }

  async rotate({ currentSessionId, nextSession, expectedVersion, maxSessions, rotatedAt }) {
    try {
      return await this.withSession(currentSessionId, null, async (db, current) => {
        if (current.status !== 'active' || current.version !== expectedVersion || current.userId !== nextSession.userId
          || rotatedAt >= Math.min(current.idleExpiresAt, current.absoluteExpiresAt)) {
          return null
        }
        await endSession(db, current, rotatedAt)
        const result = await issue(db, nextSession, maxSessions, rotatedAt)
        result.revokedSessionIds.unshift(current.id)
        return result
      })
    }
    catch (error) {
      // A duplicate replacement must roll back the revocation of the original token.
      if (error.code === '23505')
        return null
      throw error
    }
  }

  expire({ sessionId, expectedVersion, expiredAt }) {
    return this.withSession(sessionId, false, async (db, row) => {
      if (row.status !== 'active' || row.version !== expectedVersion || expiredAt < Math.min(row.idleExpiresAt, row.absoluteExpiresAt))
        return false
      await endSession(db, row, expiredAt, 'expired')
      await syncIndex(db, row.userId, await activeFor(db, row.userId))
      return true
    })
  }

  revoke(id, revokedAt) {
    return this.withSession(id, false, async (db, row) => {
      if (row.status === 'active') {
        await endSession(db, row, revokedAt)
        await syncIndex(db, row.userId, await activeFor(db, row.userId))
      }
      return true
    })
  }

  revokeOthers({ appId, userId }, keepId, revokedAt) {
    if (appId !== 'fc')
      return Promise.resolve(0)
    return this.transaction(async (db) => {
      await lockOwner(db, userId)
      const active = await activeFor(db, userId)
      const others = active.filter(row => row.id !== keepId)
      for (const row of others)
        await endSession(db, row, revokedAt)
      await syncIndex(db, userId, active.filter(row => row.id === keepId))
      return others.length
    })
  }

  revokeAll(filter, revokedAt) {
    return this.revokeOthers(filter, null, revokedAt)
  }

  async listForUser({ appId, userId }) {
    return appId === 'fc' ? this.transaction(async db => (await activeFor(db, userId)).reverse()) : []
  }
}
