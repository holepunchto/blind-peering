const b4a = require('b4a')
const safetyCatch = require('safety-catch')
const BlindPeeringError = require('./errors.js')

class CoreTracker {
  /**
   * @param {import('../index.js')} peering
   * @param {import('hypercore')} core
   */
  constructor(peering, core) {
    this.peering = peering
    this.peering.stats.coreTrackersCreated++
    this.key = b4a.toString(core.key, 'hex')
    this.core = core.session({ weak: true })
    this.infos = new Set()
    this.destroyed = false

    this._onclose = () => this.destroy(BlindPeeringError.CORE_CLOSED())
    this._onappend = () => {
      for (const info of this.infos) info.onappend()
    }

    this.core.on('close', this._onclose)
    this.core.on('orphaned', this._onclose)
    this.core.on('append', this._onappend)
  }

  getMessages(info) {
    return [{ ...info.args, cores: [{ key: this.core.key, length: this.core.length }] }]
  }

  add(info) {
    this.infos.add(info)
  }

  remove(info, reason) {
    this.infos.delete(info)
    if (this.infos.size === 0) this.destroy(reason)
  }

  destroy(reason) {
    if (this.destroyed) return
    this.destroyed = true
    this.peering.stats.coreTrackersDestroyed++
    this.peering.cores.delete(this.key)

    this.core.off('close', this._onclose)
    this.core.off('orphaned', this._onclose)
    this.core.off('append', this._onappend)
    this.core.close().catch(safetyCatch)

    for (const info of [...this.infos]) info.destroy(reason)
  }
}

module.exports = CoreTracker
