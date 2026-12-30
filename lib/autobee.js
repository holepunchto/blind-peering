const b4a = require('b4a')
const hcCrypto = require('hypercore-crypto')
const safetyCatch = require('safety-catch')
const BlindPeeringError = require('./errors.js')

class AutobeeTracker {
  /**
   * @param {import('../index.js')} peering
   * @param {import('autobee')} bee
   */
  constructor(peering, bee) {
    this.peering = peering
    this.peering.stats.autobeeTrackersCreated++
    this.bee = bee
    this.infos = new Set()
    this.destroyed = false
    this.writers = []
    this.views = []
    this.known = new Set()
    this.pendingWriters = new Map()
    this.recursive = false
    this.bumping = false
    this.bumpAgain = false
    this.idleTimeout = null
    this.trusted = new Set()

    this._onclose = () => this.destroy(BlindPeeringError.AUTOBEE_CLOSED())
    this._onwriter = (writer) => {
      // if it's a static core we must queue now for flushing cause no one else will
      if (!isStaticCore(writer.core)) return
      this.pendingWriters.set(b4a.toString(writer.core.key, 'hex'), writer.core.key)
      this._queueBump()
    }
    this._onanchor = (anchor, link) => {
      if (!bee.local?.key) return
      if (!b4a.equals(bee.local.key, link.key)) return
      this.pendingWriters.set(b4a.toString(anchor.key, 'hex'), anchor.key)
      this._queueBump()
    }
    this._onappended = (batch) => {
      const last = batch[batch.length - 1]
      if (!last.trusted?.length) return

      const id = b4a.toString(last.trusted[0].key, 'hex')
      if (this.trusted.has(id)) return
      this.trusted.add(id)

      this.bump()
    }
    this._onrotate = () => this.bump()

    bee.on('close', this._onclose)
    bee.on('writer', this._onwriter)
    bee.on('anchor', this._onanchor)
    bee.on('appended', this._onappended)
    bee.on('rotate-local-writer', this._onrotate)

    this.bump()
  }

  getMessages(info) {
    const messages = []
    if (this.writers.length) messages.push({ ...info.args, cores: this.writers })
    if (this.views.length) messages.push({ ...info.args, referrer: null, cores: this.views })
    return messages
  }

  flush() {
    if (this.destroyed || this.bee.closing) return
    for (const info of this.infos) info.flush()
  }

  add(info) {
    this.infos.add(info)
  }

  remove(info, reason) {
    this.infos.delete(info)
    if (this.infos.size === 0) this.destroy(reason)
  }

  async bump() {
    this.bumpAgain = true
    if (this.bumping) return // the running loop picks it up

    this.bumping = true
    try {
      while (this.bumpAgain && !this.destroyed) {
        this.bumpAgain = false
        try {
          await this._bump()
        } catch (err) {
          safetyCatch(err)
        }
      }
    } finally {
      this.bumping = false
    }
  }

  async _bump() {
    const cores = await this.bee.cores({
      wait: true,
      all: true,
      local: true,
      recursive: this.recursive,
      timeout: this.recursive ? 10_000 : 0
    })

    await this._oncores(cores)

    if (!this.recursive && !this.destroyed && (await this.bee.isLocalTrusted?.())) {
      const rcores = await this.bee.cores({
        wait: true,
        all: true,
        local: true,
        recursive: true,
        timeout: 10_000
      })

      await this._oncores(rcores)
      this.recursive = true
    }
  }

  async _oncores(cores) {
    if (this.destroyed) return

    let updated = false

    const visit = (key) => {
      const id = b4a.toString(key, 'hex')
      if (this.known.has(id)) return false
      this.known.add(id)
      updated = true
      return true
    }

    for (const key of cores.views) visit(key)
    for (const key of cores.writers) visit(key)
    for (const key of this.pendingWriters.values()) {
      if (visit(key)) cores.writers.push(key)
    }
    this.pendingWriters.clear()

    if (!updated) return

    // the lengths we have locally
    const storage = this.peering.store.storage
    const settings = { auth: false, head: true, hints: false }
    const viewInfo = await storage.getInfos(cores.views.map(hcCrypto.discoveryKey), settings)
    const writerInfo = await storage.getInfos(cores.writers.map(hcCrypto.discoveryKey), settings)
    if (this.destroyed) return

    this.views = cores.views.map((key, i) => ({ key, length: viewInfo[i]?.head?.length ?? 0 }))
    this.writers = cores.writers.map((key, i) => ({
      key,
      length: writerInfo[i]?.head?.length ?? 0
    }))

    this.flush()
  }

  _queueBump() {
    clearTimeout(this.idleTimeout)
    this.idleTimeout = setTimeout(() => this.bump(), this.peering.batchIdleWait)
  }

  destroy(reason) {
    if (this.destroyed) return
    this.destroyed = true
    this.peering.stats.autobeeTrackersDestroyed++
    this.peering.bees.delete(this.bee)

    clearTimeout(this.idleTimeout)

    this.bee.off('close', this._onclose)
    this.bee.off('writer', this._onwriter)
    this.bee.off('anchor', this._onanchor)
    this.bee.off('appended', this._onappended)
    this.bee.off('rotate-local-writer', this._onrotate)

    for (const info of [...this.infos]) info.destroy(reason)
  }
}

function isStaticCore(core) {
  return !!core.manifest && core.manifest.signers.length === 0
}

module.exports = AutobeeTracker
