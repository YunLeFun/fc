'use strict'

const MEMBERSHIP_COLLECTION = 'user_memberships'
const USER_PROFILE_COLLECTION = 'user_profiles'

function firstDoc(data) {
  if (Array.isArray(data))
    return data[0] || null
  return data || null
}

function publicProfile(userId, profile) {
  if (!profile)
    return { name: '云乐坊用户', uid: userId }
  const name = typeof profile.nickname === 'string' && profile.nickname.trim()
    ? profile.nickname.trim()
    : typeof profile.login === 'string' && profile.login.trim()
      ? profile.login.trim()
      : '云乐坊用户'
  return {
    uid: userId,
    name: name.slice(0, 128),
    ...(typeof profile.avatar === 'string' && profile.avatar ? { avatar: profile.avatar.slice(0, 2048) } : {}),
  }
}

function createAccountRepository(database) {
  async function readMembership(userId) {
    const collection = database.collection(MEMBERSHIP_COLLECTION)
    const canonical = firstDoc((await collection.doc(userId).get())?.data)
    if (canonical && (!canonical.userId || canonical.userId === userId))
      return canonical

    const { data } = await collection.where({ userId }).limit(10).get()
    return Array.isArray(data)
      ? data.find(item => item?._id === userId) || data[0] || null
      : null
  }

  async function isMember(userId, now = Date.now()) {
    const membership = await readMembership(userId)
    return Number(membership?.expireAt) > now
  }

  async function getUserProfile(userId) {
    const profile = firstDoc((await database.collection(USER_PROFILE_COLLECTION).doc(userId).get())?.data)
    return publicProfile(userId, profile)
  }

  return { getUserProfile, isMember }
}

module.exports = { createAccountRepository, publicProfile }
