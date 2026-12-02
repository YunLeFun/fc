'use strict'

const { randomUUID } = require('node:crypto')
const { SaveLimitError } = require('./repository')

class SaveStorageUnavailable extends Error {}

function selectSaveRepository(legacy, env, transport = fetch) {
  const backend = env.FC_SAVE_BACKEND ?? 'cloudbase'
  if (backend === 'cloudbase')
    return legacy
  if (backend !== 'postgres' && backend !== 'paused')
    throw new Error('Invalid FC_SAVE_BACKEND')
  const token = env.FC_SAVES_TOKEN
  const endpoint = env.FC_SAVES_URL
  if (backend === 'postgres') {
    const url = new URL(endpoint)
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/internal/fc/saves' || !token || token.length < 32)
      throw new Error('Configure the FC save endpoint and credential')
  }
  async function call(operation, uid, fields) {
    if (backend === 'paused')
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
    ...legacy,
    checkSaveBackend,
    listSaves: uid => call('list', uid),
    getSave: (uid, key) => call('get', uid, { key }),
    createSave: (uid, input) => call('create', uid, { input: { name: input.name, rom: input.rom, state: input.state } }),
    removeSave: (uid, key) => call('remove', uid, { key }),
  }
}

module.exports = { SaveStorageUnavailable, selectSaveRepository }
