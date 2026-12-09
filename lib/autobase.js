const b4a = require('b4a')
const BlindPeeringError = require('./errors.js')

class AutobaseTracker {
  /**
   * @param {import('../index.js')} peering
   * @param {import('autobase')} base
   */
  constructor(peering, base) {
    this.peering = peering
    this.peering.stats.autobaseTrackersCreated++
    this.base = base
    this.infos = new Set()

    this.destroyed = false
    this._onclose = () => this.destroy(BlindPeeringError.AUTOBASE_CLOSED())
    base.on('close', this._onclose)

    // flush writer batch after batchIdleWait of no new writer events
    // or after maxBatchWait
    this.flushedWriterBatch = false
    this.idleTimeout = null
    this.maxTimeout = setTimeout(() => this._flushWriterBatch(), peering.batchMaxWait)
    this._onwriter = () => {
      clearTimeout(this.idleTimeout)
      this.idleTimeout = setTimeout(() => this._flushWriterBatch(), peering.batchIdleWait)
    }
    base.on('writer', this._onwriter)

    // flush on first reboot after migration
    this.migrated = false
    this._onmigrate = () => {
      this.migrated = true
    }
    this._onreboot = () => {
      if (!this.migrated) return
      this.migrated = false
      this.flush()
    }
    base.core.on('migrate', this._onmigrate)
    base.on('reboot', this._onreboot)
  }

  getMessages(info) {
    const writers = this._getWriterCores(info.visited)
    const views = this._getViewCores(info.visited)

    const messages = []
    if (writers.length) messages.push({ ...info.args, cores: writers })
    if (views.length) messages.push({ ...info.args, referrer: null, cores: views })
    return messages
  }

  _getWriterCores(visited) {
    const { maxBatchMin, maxBatchMax } = this.peering
    const cores = []
    addCore(cores, visited, this.base.local.key, this.base.local.length)

    const overflow = []
    const priorityOverflow = []
    for (const writer of this.base.activeWriters) {
      // remoteContiguousLength === 0 means no peer we ever met acknowledged they have the first block
      if (
        isStaticCore(writer.core) ||
        writer.core.remoteContiguousLength === 0 ||
        cores.length < maxBatchMin
      ) {
        addCore(cores, visited, writer.core.key, writer.core.length)
      } else {
        // No peer we ever met acknowledged they have all blocks (meaning blind peer needs to download it)
        if (writer.core.length > writer.core.remoteContiguousLength) {
          priorityOverflow.push(writer.core)
        } else {
          overflow.push(writer.core)
        }
      }
    }

    addRandom(cores, visited, priorityOverflow, maxBatchMax)
    addRandom(cores, visited, overflow, maxBatchMax)
    return cores
  }

  _getViewCores(visited) {
    const cores = []
    for (const view of this.base.views()) {
      addCore(cores, visited, view.key, view.signedLength)
    }
    return cores
  }

  flush() {
    if (this.destroyed || this.base.closing) return
    for (const info of this.infos) info.flush()
  }

  add(info) {
    this.infos.add(info)
  }

  remove(info, reason) {
    this.infos.delete(info)
    if (this.infos.size === 0) this.destroy(reason)
  }

  _flushWriterBatch() {
    if (this.flushedWriterBatch) return
    this.flushedWriterBatch = true
    clearTimeout(this.idleTimeout)
    clearTimeout(this.maxTimeout)
    this.base.off('writer', this._onwriter)
    this.flush()
  }

  destroy(reason) {
    if (this.destroyed) return
    this.destroyed = true
    this.peering.stats.autobaseTrackersDestroyed++
    this.peering.bases.delete(this.base)

    clearTimeout(this.idleTimeout)
    clearTimeout(this.maxTimeout)

    this.base.off('close', this._onclose)
    this.base.off('writer', this._onwriter)
    this.base.off('reboot', this._onreboot)
    this.base.core.off('migrate', this._onmigrate)

    for (const info of [...this.infos]) info.destroy(reason)
  }
}

function addRandom(cores, visited, list, max) {
  for (let i = 0; i < list.length && cores.length < max; i++) {
    const next = i + Math.floor(Math.random() * (list.length - i))
    const core = list[next]
    addCore(cores, visited, core.key, core.length)
    list[next] = list[i]
  }
}

function addCore(cores, visited, key, length) {
  const id = b4a.toString(key, 'hex')
  if (visited.has(id)) return
  visited.add(id)
  cores.push({ key, length })
}

function isStaticCore(core) {
  return !!core.manifest && core.manifest.signers.length === 0
}

module.exports = AutobaseTracker
