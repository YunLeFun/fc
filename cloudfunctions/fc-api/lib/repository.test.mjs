// @vitest-environment node

import { describe, expect, it } from 'vitest'
import repositoryModule from './repository.js'

const { createAccountRepository } = repositoryModule

function fakeDatabase(seed) {
  return {
    collection(name) {
      const docs = Object.entries(seed[name] || {}).map(([id, value]) => ({ _id: id, ...value }))
      return {
        doc: id => ({ get: async () => ({ data: docs.filter(row => row._id === id) }) }),
        where({ userId }) {
          const matches = docs.filter(row => row.userId === userId)
          return {
            limit(n) {
              return { get: async () => ({ data: matches.slice(0, n) }) }
            },
          }
        },
      }
    },
  }
}

describe('fC account repository', () => {
  it('reads the canonical membership document by uid', async () => {
    const database = fakeDatabase({
      user_memberships: {
        'user-1': { expireAt: 2_000, userId: 'user-1' },
      },
    })
    const repository = createAccountRepository(database)

    await expect(repository.isMember('user-1', 1_000)).resolves.toBe(true)
    await expect(repository.isMember('user-1', 3_000)).resolves.toBe(false)
  })

  it('projects only safe public profile fields', async () => {
    const database = fakeDatabase({
      user_profiles: {
        'user-1': {
          avatar: 'https://example.com/avatar.png',
          nickname: 'Tester',
          phone: '13800000000',
        },
      },
    })
    const repository = createAccountRepository(database)

    await expect(repository.getUserProfile('user-1')).resolves.toEqual({
      avatar: 'https://example.com/avatar.png',
      name: 'Tester',
      uid: 'user-1',
    })
  })

  it('uses the original UID when membership is stored under a different key', async () => {
    const repository = createAccountRepository(fakeDatabase({
      user_memberships: { first: { userId: 'Legacy-A', expireAt: 2000 } },
    }))
    await expect(repository.isMember('Legacy-A', 1000)).resolves.toBe(true)
    await expect(repository.isMember('legacy-a', 1000)).resolves.toBe(false)
  })
})
