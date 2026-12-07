const BlindPeerMuxer = require('blind-peer-muxer')
const b4a = require('b4a')
const safetyCatch = require('safety-catch')
const rrp = require('resolve-reject-promise')
const Backoff = require('./backoff.js')
const BlindPeeringError = require('./errors.js')

const DEFAULT_BACKOFF = [
  0, 1000, 1000, 1000, 2000, 2000, 3000, 3000, 5000, 5000, 15000, 30000, 60000
]
const REQUEST_BACKOFF = DEFAULT_BACKOFF.slice(1)

class BlindPeer {
  /**
   * @param {import('../index.js')} peering
   */
  constructor(peering, key, encodedAddress) {
    this.peering = peering
    this.key = key
    this.encodedAddress = encodedAddress
    this.connects = 0
    this.cores = new Map()
    this.bases = new Map()
    this.pendingNotifications = 0

    this.channel = null
    this.socket = null
    this.connected = false
    this.connecting = null
    this.suspended = peering.shouldBeSuspended
    this.destroyed = false
    this.backoff = new Backoff(DEFAULT_BACKOFF)
  }

  /**
   * @param {import('./core.js')} tracker
   */
  async addCore(tracker, { referrer, priority }) {
    const current = this.cores.get(tracker)
    if (current) return await current.sending.promise

    this.peering.stats.addCore++

    const info = {
      tracker,
      args: { priority, referrer },
      sending: rrp(),
      connection: -1, // the connection the latest request was sent on
      inflight: false, // a request is in flight or waiting to retry
      response: null, // { connection, length, activated } of the latest response
      destroyed: false,
      onappend: () => {
        if (!this.connected) return // the next connection's flush sends the new length
        if (info.response?.activated && info.response.connection === this.connects) return
        if (isReplicatingWith(tracker.core, this.socket.remotePublicKey)) return
        this._flushCore(info)
      },
      destroy: (reason) => {
        if (info.destroyed) return
        info.destroyed = true
        info.sending.reject(reason)
        this.cores.delete(tracker)
        tracker.remove(info, reason)
        this._updateGC()
      }
    }

    this.cores.set(tracker, info)
    tracker.infos.add(info)
    this._updateGC()

    this._backgroundConnect()
    this._flushCore(info)

    return await info.sending.promise
  }

  /**
   * @param {import('./autobase.js')} tracker
   */
  async addAutobase(tracker, args) {
    const current = this.bases.get(tracker)
    if (current) return await current.sending.promise

    this.peering.stats.addAutobase++
    return await this._addBase(tracker, args)
  }

  /**
   * @param {import('./autobee.js')} tracker
   */
  async addAutobee(tracker, args) {
    const current = this.bases.get(tracker)
    if (current) return await current.sending.promise

    this.peering.stats.addAutobee++
    return await this._addBase(tracker, args)
  }

  async _addBase(tracker, { referrer, priority }) {
    const info = {
      tracker,
      args: { priority, referrer },
      sending: rrp(),
      connection: -1, // the connection the latest full send was made on
      visited: new Set(), // cores sent on that connection
      destroyed: false,
      flush: () => this._flushBase(info),
      destroy: (reason) => {
        if (info.destroyed) return
        info.destroyed = true
        info.sending.reject(reason)
        this.bases.delete(tracker)
        tracker.remove(info, reason)
        this._updateGC()
      }
    }

    this.bases.set(tracker, info)
    tracker.infos.add(info)
    this._updateGC()

    this._backgroundConnect()
    this._flushBase(info)

    return await info.sending.promise
  }

  async sendNotification(request) {
    this.pendingNotifications++
    this._updateGC()
    try {
      if (!this.connected) {
        // Don’t wait for the full retry duration. Fail fast so the caller can switch to another blind-peer
        let timeout = null

        try {
          await Promise.race([
            this.connect(),
            new Promise((resolve, reject) => {
              timeout = setTimeout(() => {
                reject(BlindPeeringError.CONNECT_TIMEOUT())
              }, 5_000)
              timeout.unref()
            })
          ])
        } finally {
          clearTimeout(timeout)
        }
      }
      if (!this.connected) throw BlindPeeringError.NOT_CONNECTED()
      this.peering.stats.notificationsTx++
      return await this.channel.requestSendNotification(request)
    } finally {
      this.pendingNotifications--
      this._updateGC()
    }
  }

  async suspend() {
    if (this.suspended) return
    this.suspended = true
    this.backoff.destroy()
    if (this.channel) this.channel.close()
    if (this.socket) this.socket.destroy()
    if (this.connecting) await this.connecting
  }

  async resume() {
    if (!this.suspended) return
    this.suspended = false
    this.backoff = new Backoff(DEFAULT_BACKOFF)
    this._backgroundConnect()
  }

  onnetworkchange() {
    if (this.suspended || this.destroyed) return
    if (this.connected) this.socket.sendKeepAlive()
    const backoff = this.backoff
    this.backoff = new Backoff(DEFAULT_BACKOFF)
    backoff.destroy() // wakes a connect loop waiting on the old backoff
  }

  async connect() {
    if (this.connecting) return this.connecting
    if (this.connected || !this._active()) return

    this.connecting = this._connect()

    try {
      await this.connecting
    } finally {
      this.connecting = null
    }
  }

  _backgroundConnect() {
    this.connect().catch(safetyCatch)
  }

  _active() {
    return !this.destroyed && !this.suspended && this.hasRef()
  }

  hasRef() {
    return this.cores.size + this.bases.size > 0 || this.pendingNotifications > 0
  }

  _updateGC() {
    if (this.destroyed) return
    if (this.hasRef()) this.peering._removeGC(this)
    else this.peering._addGC(this)
  }

  async _connect() {
    this.connects++

    while (this._active()) {
      await this.backoff.run()
      if (!this._active()) break

      const socket = this.peering.dht.connect(this.encodedAddress, {
        relayThrough: this.peering.relayThrough
      })

      const channel = new BlindPeerMuxer(socket, {
        handshake: this.peering._handshake,
        onclose: () => {
          const connected = this.connected
          socket.destroy()
          this.connected = false
          if (connected && this._active()) this._backgroundConnect()
        }
      })

      this.socket = socket
      this.channel = channel
      this.peering.store.replicate(socket)
      this.peering.wakeup?.addStream(socket)

      await socket.opened

      // check if all is good
      if (!socket.destroying && !socket.destroyed) {
        this.connected = true
        break
      }
    }

    if (!this.connected || !this._active()) {
      this.connected = false
      if (this.channel) this.channel.close()
      return
    }

    const connectAttempt = this.connects
    setTimeout(() => {
      if (this.destroyed) return
      if (connectAttempt === this.connects) this.backoff.reset()
    }, this.peering.backoffResetWait).unref()

    this._flush()
  }

  async _flushCore(info) {
    if (!this.connected) return
    if (info.inflight && info.connection === this.connects) return

    const connection = this.connects
    const [message] = info.tracker.getMessages(info)
    const length = message.cores[0].length

    info.connection = connection
    info.inflight = true
    const response = await this._requestWithRetry(info, message, connection)
    if (!response) return

    const entry = response.cores.find((c) => b4a.equals(c.key, info.tracker.core.key))
    info.response = { connection, length: entry.length, activated: entry.activated }
    info.inflight = false
    info.sending.resolve()

    // appended while the request was in flight (or waiting to retry)
    if (info.tracker.core.length !== length) info.onappend()
  }

  async _flushBase(info) {
    if (!this.connected) return // the next connection's flush sends it

    const connection = this.connects
    const full = info.connection !== connection
    if (full) info.visited = new Set()

    const messages = info.tracker.getMessages(info)
    if (messages.length === 0) return

    if (full) info.connection = connection

    const responses = await Promise.all(
      messages.map((message) => this._requestWithRetry(info, message, connection))
    )
    if (responses.includes(null)) return

    if (full) info.sending.resolve()
  }

  async _requestWithRetry(info, message, connection) {
    const isCurrent = () => !info.destroyed && this.connected && connection === this.connects
    // its timer is unref'd: a retry still waiting after its entry is destroyed just stops later
    const retry = new Backoff(REQUEST_BACKOFF)
    while (true) {
      try {
        const response = await this._requestAddCores(message)
        return isCurrent() ? response : null
      } catch (err) {
        if (!isCurrent()) return null
        if (!isRecoverable(err)) {
          info.destroy(err)
          return null
        }
        await retry.run()
        if (!isCurrent()) return null
        this.peering.stats.addCoresTxRetries++
      }
    }
  }

  async _requestAddCores(message) {
    this.peering.stats.addCoresTx++
    return await this.channel.requestAddCores(message)
  }

  _flush() {
    if (!this.connected) return

    this.channel.cork()
    for (const info of this.cores.values()) this._flushCore(info)
    for (const info of this.bases.values()) this._flushBase(info)
    this.channel.uncork()
  }

  destroy(reason) {
    this.destroyed = true
    for (const info of this.cores.values()) info.destroy(reason)
    for (const info of this.bases.values()) info.destroy(reason)
    this.backoff.destroy()
    if (this.channel) this.channel.close()
    if (this.socket) this.socket.destroy()
  }
}

function isRecoverable(err) {
  return err?.code === 'RATE_LIMITED' || err?.code === 'REQUEST_TIMEOUT'
}

function isReplicatingWith(core, remotePublicKey) {
  return core.peers.some((peer) => b4a.equals(peer.remotePublicKey, remotePublicKey))
}

module.exports = BlindPeer
