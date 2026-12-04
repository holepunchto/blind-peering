const b4a = require('b4a')
const hcCrypto = require('hypercore-crypto')
const safetyCatch = require('safety-catch')
const Backoff = require('./backoff.js')
const BlindPeeringError = require('./errors.js')

// listing retries always follow a failure, so skip the immediate first step
const LIST_BACKOFF = [1000, 1000, 1000, 2000, 2000, 3000, 3000, 5000, 5000, 15000, 30000, 60000]

/**
 * Shared state and listeners for one autobee instance, across all the blind peers it was added
 * to. Listing an autobee's cores reads its DB, so the tracker lists once and every blind peer
 * sends from that listing. Each blind peer has its own entry in `infos`, with its own `visited`
 * set and its own `referrer` / `priority`.
 */
class AutobeeTracker {
  /**
   * @param {import('../index.js')} peering
   * @param {import('autobee')} bee
   */
  constructor(peering, bee) {
    this.peering = peering
    this.bee = bee
    this.infos = new Set()
    this.destroyed = false

    // the latest listing ({ key, length } each), empty until the first listing finished
    this.listed = false
    this.writers = []
    this.views = []
    this.known = new Set() // every core listed so far, to skip a listing with nothing new
    // writers a listing doesn't include, added to every listing: static writers and our anchors
    this.extraWriters = new Map()
    this.recursive = false // true once a recursive listing has finished
    this.listing = false
    this.relist = false
    this.retry = new Backoff(LIST_BACKOFF)
    this.idleTimeout = null
    this.trusted = new Set()

    this._onclose = () => this.destroy(BlindPeeringError.AUTOBEE_CLOSED())
    this._onwriter = (writer) => {
      // if it's a static core we must queue now for flushing cause no one else will
      if (!isStaticCore(writer.core)) return
      this.extraWriters.set(b4a.toString(writer.core.key, 'hex'), writer.core.key)
      this._queueList()
    }
    this._onanchor = (anchor, link) => {
      if (!b4a.equals(link.key, bee.local.key)) return
      this.extraWriters.set(b4a.toString(anchor.key, 'hex'), anchor.key)
      this._queueList()
    }
    this._onappending = (batch) => {
      const last = batch[batch.length - 1]
      if (!last.trusted?.length) return

      const id = b4a.toString(last.trusted[0].key, 'hex')
      if (this.trusted.has(id)) return
      this.trusted.add(id)

      setTimeout(() => this.list(), 500).unref()
    }

    bee.on('close', this._onclose)
    bee.on('writer', this._onwriter)
    bee.on('anchor', this._onanchor)
    bee.on('appending', this._onappending)

    this.list()
  }

  /**
   * The cores to send to one blind peer. `visited` holds the cores already sent to it on the
   * current connection: they are skipped, and the ones returned are marked.
   */
  getWriterCores(visited) {
    return unvisited(this.writers, visited)
  }

  getViewCores(visited) {
    return unvisited(this.views, visited)
  }

  flush() {
    if (this.destroyed || this.bee.closing) return
    for (const info of this.infos) info.flush()
  }

  remove(info, reason) {
    this.infos.delete(info)
    if (this.infos.size === 0) this.destroy(reason)
  }

  // Lists the cores and flushes if something is new. A call while a listing runs lists once more
  // after it.
  async list() {
    if (this.listing) {
      this.relist = true
      return
    }

    this.listing = true
    try {
      do {
        this.relist = false
        await this._list()
      } while (this.relist && !this.destroyed)
    } finally {
      this.listing = false
    }
  }

  async _list() {
    while (!this.destroyed) {
      try {
        await this._update(
          await this.bee.cores({
            wait: true,
            all: true,
            local: true,
            recursive: this.recursive,
            timeout: this.recursive ? 10_000 : 0
          })
        )

        if (!this.recursive && !this.destroyed && (await this.bee.isLocalTrusted())) {
          await this._update(
            await this.bee.cores({
              wait: true,
              all: true,
              local: true,
              recursive: true,
              timeout: 10_000
            })
          )
          this.recursive = true
        }
        return
      } catch (err) {
        safetyCatch(err)
        // only the first listing is retried: the adds wait for it
        if (this.listed) return
        await this.retry.run()
      }
    }
  }

  async _update({ writers, views }) {
    if (this.destroyed) return

    writers = [...writers, ...this.extraWriters.values()]

    let hasNew = false
    for (const key of [...writers, ...views]) {
      const id = b4a.toString(key, 'hex')
      if (this.known.has(id)) continue
      this.known.add(id)
      hasNew = true
    }
    if (this.listed && !hasNew) return

    const [writerLengths, viewLengths] = await Promise.all([
      this._getLengths(writers),
      this._getLengths(views)
    ])
    if (this.destroyed) return

    this.writers = writers.map((key, i) => ({ key, length: writerLengths[i] }))
    this.views = views.map((key, i) => ({ key, length: viewLengths[i] }))
    this.listed = true
    this.flush()
  }

  // the lengths we have locally
  async _getLengths(keys) {
    const storage = this.peering.store.storage
    const settings = { auth: false, head: true, hints: false }
    const infos = await storage.getInfos(keys.map(hcCrypto.discoveryKey), settings)
    return infos.map((info) => info?.head?.length ?? 0)
  }

  _queueList() {
    clearTimeout(this.idleTimeout)
    this.idleTimeout = setTimeout(() => this.list(), this.peering.batchIdleWait)
  }

  destroy(reason) {
    if (this.destroyed) return
    this.destroyed = true
    if (this.peering.bees.get(this.bee) === this) this.peering.bees.delete(this.bee)

    clearTimeout(this.idleTimeout)
    this.retry.destroy()

    this.bee.off('close', this._onclose)
    this.bee.off('writer', this._onwriter)
    this.bee.off('anchor', this._onanchor)
    this.bee.off('appending', this._onappending)

    for (const info of [...this.infos]) info.destroy(reason)
  }
}

function unvisited(cores, visited) {
  const result = []
  for (const core of cores) {
    const id = b4a.toString(core.key, 'hex')
    if (visited.has(id)) continue
    visited.add(id)
    result.push(core)
  }
  return result
}

function isStaticCore(core) {
  return !!core.manifest && core.manifest.signers.length === 0
}

module.exports = AutobeeTracker
