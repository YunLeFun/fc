const ninetyDays = 90 * 24 * 60 * 60 * 1000

export async function sweepSessions(store, now = Date.now()) {
  const due = await store.transaction(async (db) => {
    const { rows } = await db.query(`SELECT record_key, fc.integer_value(doc->'version') AS version FROM fc.sessions
      WHERE kind='session' AND doc->>'status'='active' AND
      least(fc.integer_value(doc->'idleExpiresAt'),fc.integer_value(doc->'absoluteExpiresAt')) <= $1
      ORDER BY least(fc.integer_value(doc->'idleExpiresAt'),fc.integer_value(doc->'absoluteExpiresAt')),record_key LIMIT 250`, [now])
    return rows
  })
  let expired = 0
  for (const row of due) {
    if (await store.expire({ sessionId: row.record_key, expectedVersion: Number(row.version), expiredAt: now }))
      expired++
  }
  const removed = await store.transaction(async (db) => {
    const result = await db.query(`WITH candidates AS (
      SELECT record_key, coalesce(fc.integer_value(doc->'terminatedAt'),
        CASE WHEN fc.integer_value(doc->'schemaVersion')=1 THEN fc.integer_value(doc->'absoluteExpiresAt') END) AS ended
      FROM fc.sessions WHERE kind='session' AND doc->>'status' IN ('expired','revoked'))
      DELETE FROM fc.sessions WHERE record_key IN
      (SELECT record_key FROM candidates WHERE ended <= $1 ORDER BY ended,record_key LIMIT 250)`, [now - ninetyDays])
    return result.rowCount
  })
  return { expired, removed }
}
