'use strict'

const { randomUUID } = require('node:crypto')

class SaveLimitError extends Error {
  constructor() {
    super('Cloud save limit reached')
    this.name = 'SaveLimitError'
  }
}

class SaveStorageUnavailable extends Error {}

function createSaveRepository(env, transport = fetch) {
  const token = env.FC_SAVES_TOKEN
  let endpoint
  if (env.FC_SAVE_BACKEND === 'postgres' && typeof token === 'string' && token.length >= 32 && URL.canParse(env.FC_SAVES_URL)) {
    const url = new URL(env.FC_SAVES_URL)
    if (url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash && url.pathname === '/internal/fc/saves')
      endpoint = url.href
  }
  async function call(operation, uid, fields) {
    if (!endpoint)
      throw new SaveStorageUnavailable()
    let body
    let response
    try {
      response = await transport(endpoint, {
        method: 'POST',
        headers: { 'authorization': `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ operation, uid, ...fields }),
        redirect: 'error',
        signal: AbortSignal.timeout(9000),
      })
      body = await response.json()
    }
    catch {
      throw new SaveStorageUnavailable()
    }
    if (response.status === 409 && body?.reason === 'save_limit_reached')
      throw new SaveLimitError()
    if (!response.ok || !body || !Object.hasOwn(body, 'value'))
      throw new SaveStorageUnavailable()
    return body.value
  }
  let readyUntil = 0
  let probe
  async function checkSaveBackend() {
    if (Date.now() < readyUntil)
      return
    if (!probe) {
      probe = call('list', `fc-health-${randomUUID()}`).then((saves) => {
        if (!Array.isArray(saves))
          throw new SaveStorageUnavailable()
        readyUntil = Date.now() + 15000
      }).finally(() => { probe = undefined })
    }
    await probe
  }
  return {
    checkSaveBackend,
    listSaves: uid => call('list', uid),
    getSave: (uid, key) => call('get', uid, { key }),
    createSave: (uid, input) => call('create', uid, { input: { name: input.name, rom: input.rom, state: input.state } }),
    removeSave: (uid, key) => call('remove', uid, { key }),
  }
}

module.exports = { SaveLimitError, SaveStorageUnavailable, createSaveRepository }
