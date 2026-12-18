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
    this.bees = new Map()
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
  async addCore(tracker, args) {
    const current = this.cores.get(tracker)
    if (current) return await this._wait(current, args.timeout)

    this.peering.stats.addCore++

    const info = this._createInfo(this.cores, tracker, args)
    info.inflightConnection = -1
    info.response = null // { connection, length, activated } of the latest response
    info.onappend = () => {
      if (!this.connected) return // the next connection's flush sends the new length
      if (info.response?.activated && info.response.connection === this.connects) return
      if (isReplicatingWith(tracker.core, this.socket.remotePublicKey)) return
      this._flushCore(info)
    }

    this.cores.set(tracker, info)
    tracker.add(info)
    this._updateGC()

    this._backgroundConnect()
    this._flushCore(info)

    return await this._wait(info, args.timeout)
  }

  /**
   * @param {import('./autobase.js')} tracker
   */
  async addAutobase(tracker, args) {
    const current = this.bases.get(tracker)
    if (current) return await this._wait(current, args.timeout)

    this.peering.stats.addAutobase++

    const info = this._createInfo(this.bases, tracker, args)
    info.flush = () => this._flushBase(info)
    info.fullSendConnection = -1
    info.visited = new Set() // cores sent on that connection

    this.bases.set(tracker, info)
    tracker.add(info)
    this._updateGC()

    this._backgroundConnect()
    this._flushBase(info)

    return await this._wait(info, args.timeout)
  }

  /**
   * @param {import('./autobee.js')} tracker
   */
  async addAutobee(tracker, args) {
    const current = this.bees.get(tracker)
    if (current) return await this._wait(current, args.timeout)

    this.peering.stats.addAutobee++

    const info = this._createInfo(this.bees, tracker, args)
    info.flush = () => this._flushBee(info)

    this.bees.set(tracker, info)
    tracker.add(info)
    this._updateGC()

    this._backgroundConnect()
    this._flushBee(info)

    return await this._wait(info, args.timeout)
  }

  _createInfo(infos, tracker, { referrer, priority }) {
    const info = {
      tracker,
      args: { priority, referrer },
      sending: rrp(),
      waiters: new Set(), // callers waiting on sending
      settled: false,
      destroyed: false,
      destroy: (reason) => {
        if (info.destroyed) return
        info.destroyed = true
        info.sending.reject(reason)
        infos.delete(tracker)
        tracker.remove(info, reason)
        this._updateGC()
      }
    }

    info.sending.promise.then(
      (value) => {
        info.settled = true
        for (const ref of info.waiters) ref.resolve(value)
      },
      (err) => {
        info.settled = true
        for (const ref of info.waiters) ref.reject(err)
      }
    )

    return info
  }

  async _wait(info, timeout) {
    if (info.settled) return await info.sending.promise

    const ref = rrp()
    let timer = null

    info.waiters.add(ref)

    if (timeout) {
      timer = setTimeout(() => ref.reject(BlindPeeringError.REQUEST_TIMEOUT()), timeout)
    }

    try {
      return await ref.promise
    } catch (err) {
      if (info.waiters.size === 1) info.destroy(err)
      throw err
    } finally {
      clearTimeout(timer)
      info.waiters.delete(ref)
    }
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
    return this.cores.size + this.bases.size + this.bees.size > 0 || this.pendingNotifications > 0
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
    if (info.inflightConnection === this.connects) return

    const connection = this.connects
    const [message] = info.tracker.getMessages(info)
    const length = message.cores[0].length

    info.inflightConnection = connection
    const response = await this._requestWithRetry(info, message, connection)
    if (!response) return

    const [entry] = response.cores
    info.response = { connection, length: entry.length, activated: entry.activated }
    info.inflightConnection = -1
    info.sending.resolve()

    // appended while the request was in flight
    if (info.tracker.core.length !== length) info.onappend()
  }

  async _flushBase(info) {
    if (!this.connected) return

    const connection = this.connects
    const full = info.fullSendConnection !== connection
    if (full) info.visited = new Set()

    const messages = info.tracker.getMessages(info)
    if (messages.length === 0) return

    if (full) info.fullSendConnection = connection

    const responses = await Promise.all(
      messages.map((message) => this._requestWithRetry(info, message, connection))
    )
    if (responses.includes(null)) return
    if (full) info.sending.resolve()
  }

  async _flushBee(info) {
    if (!this.connected) return

    const connection = this.connects

    const messages = info.tracker.getMessages(info)
    if (messages.length === 0) return

    const responses = await Promise.all(
      messages.map((message) => this._requestWithRetry(info, message, connection))
    )
    if (responses.includes(null)) return

    info.sending.resolve()
  }

  async _requestWithRetry(info, message, connection) {
    const isCurrent = () => !info.destroyed && this.connected && connection === this.connects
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
    for (const info of this.bees.values()) this._flushBee(info)
    this.channel.uncork()
  }

  destroy(reason) {
    this.destroyed = true
    for (const info of this.cores.values()) info.destroy(reason)
    for (const info of this.bases.values()) info.destroy(reason)
    for (const info of this.bees.values()) info.destroy(reason)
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
