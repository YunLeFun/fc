// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import storeModule from './session-store.js'

function fixture(appId) {
  const record = {
    _id: 'fixture',
    appId,
    userId: 'Legacy:Case',
    recordType: 'session',
    schemaVersion: 2,
    status: 'active',
    createdAt: 1,
    rotatedAt: 1,
    lastSeenAt: 1,
    idleExpiresAt: 30,
    absoluteExpiresAt: 90,
    version: 1,
  }
  const database = {
    collection: () => ({ doc: () => ({ get: async () => ({ data: [record] }) }) }),
    runTransaction: vi.fn(),
  }
  return { store: new storeModule.FcSessionStore({ database }), database }
}

describe('fC session scope', () => {
  it('passes FC session metadata through with its exact owner', async () => {
    const { store } = fixture('fc')
    await expect(store.findById('fixture')).resolves.toMatchObject({ appId: 'fc', userId: 'Legacy:Case' })
  })

  it('filters unrelated application metadata before any mutation', async () => {
    const { store, database } = fixture('other-fixture')
    await expect(store.findById('fixture')).resolves.toBeNull()
    await expect(store.revoke('fixture', 20)).resolves.toBe(false)
    expect(database.runTransaction).not.toHaveBeenCalled()
  })
})
