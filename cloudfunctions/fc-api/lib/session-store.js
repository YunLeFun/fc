'use strict'

const { CloudBaseSessionStore } = require('@yunlefun/server-session-cloudbase')

const FC_APP_ID = 'fc'

class FcSessionStore extends CloudBaseSessionStore {
  // The SDK uses this lookup before checking expiry, touching activity or rotating.
  async findById(sessionId) {
    const session = await super.findById(sessionId)
    return session?.appId === FC_APP_ID ? session : null
  }

  async revoke(sessionId, revokedAt) {
    if (!await this.findById(sessionId))
      return false
    return super.revoke(sessionId, revokedAt)
  }
}

module.exports = { FC_APP_ID, FcSessionStore }
