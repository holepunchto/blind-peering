const BlindPeerMuxer = require('blind-peer-muxer')
const b4a = require('b4a')
const safetyCatch = require('safety-catch')
const rrp = require('resolve-reject-promise')
const Backoff = require('./backoff.js')
const BlindPeeringError = require('./errors.js')

const DEFAULT_BACKOFF = [
  0, 1000, 1000, 1000, 2000, 2000, 3000, 3000, 5000, 5000, 15000, 30000, 60000
]
// request retries always follow a failure, so skip the immediate first step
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
    // tracker -> this blind peer's entry for that autobase
    this.bases = new Map()

    this.channel = null
    this.socket = null
    this.connected = false
    this.connecting = null
    this.suspended = peering.shouldBeSuspended
    this.destroyed = false
    this.backoff = new Backoff(DEFAULT_BACKOFF)
  }

  async addCore(core, { referrer, priority }) {
    const publicKey = b4a.toString(core.key, 'hex')
    const current = this.cores.get(publicKey)
    if (current) return await current.sending.promise

    this.peering.stats.addCore++

    const info = {
      core: core.session({ weak: true }),
      args: { priority, referrer },
      sending: rrp(),
      connection: -1, // the connection the latest request was sent on
      inflight: false, // a request is in flight or waiting to retry
      response: null, // { connection, length, activated } of the latest response
      retries: new Set(), // backoffs of requests waiting to retry
      destroyed: false,
      destroy: (reason) => {
        if (info.destroyed) return
        info.destroyed = true
        for (const retry of info.retries) retry.destroy()
        info.sending.reject(reason)
        this.cores.delete(publicKey)
        info.core.off('close', onclose)
        info.core.off('orphaned', onclose)
        info.core.off('append', onappend)
        info.core.close().catch(safetyCatch)
        this._updateGC()
      }
    }
    info.sending.promise.catch(noop)

    const onclose = () => info.destroy(BlindPeeringError.CORE_CLOSED())
    info.core.on('close', onclose)
    info.core.on('orphaned', onclose)

    const onappend = () => this._onappend(info)
    info.core.on('append', onappend)

    this.cores.set(publicKey, info)
    this._updateGC()

    this._backgroundConnect()
    if (this.connected) this._flushCore(info)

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
      retries: new Set(), // backoffs of requests waiting to retry
      destroyed: false,
      flush: () => {
        if (this.connected) this._flushBase(info)
      },
      destroy: (reason) => {
        if (info.destroyed) return
        info.destroyed = true
        for (const retry of info.retries) retry.destroy()
        info.sending.reject(reason)
        this.bases.delete(tracker)
        tracker.remove(info, reason)
        this._updateGC()
      }
    }
    info.sending.promise.catch(noop)

    this.bases.set(tracker, info)
    tracker.infos.add(info)
    this._updateGC()

    this._backgroundConnect()
    if (this.connected) this._flushBase(info)

    return await info.sending.promise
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
    return this.cores.size + this.bases.size > 0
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

  // The blind peer only gets appends through replication. If it didn't activate the core
  // on this connection and we aren't replicating it with them, re-send so it fetches the new length.
  _onappend(info) {
    // the in-flight request, or the next connection's flush, sends the new length
    if (info.inflight || !this.connected) return
    if (info.response?.activated && info.response.connection === this.connects) return
    if (isReplicatingWith(info.core, this.socket.remotePublicKey)) return
    this._flushCore(info)
  }

  async _flushCore(info) {
    const connection = this.connects
    const length = info.core.length

    info.connection = connection
    info.inflight = true
    const message = { ...info.args, cores: [{ key: info.core.key, length }] }
    const response = await this._requestWithRetry(info, message, connection)
    if (!response) return

    const entry = response.cores.find((c) => b4a.equals(c.key, info.core.key))
    info.response = { connection, length: entry.length, activated: entry.activated }
    info.inflight = false
    info.sending.resolve()

    // appended while the request was in flight (or waiting to retry)
    if (info.core.length !== length) this._onappend(info)
  }

  // The first send on a connection is a full send: it starts over and sends the initial writer and
  // view batches, and only its acceptance resolves the add. Later sends on that connection are
  // follow-ups: they send only cores not yet sent on it, and never affect the promise.
  async _flushBase(info) {
    if (!info.tracker.listed) return // the tracker flushes once it has its first listing

    const connection = this.connects
    const full = info.connection !== connection

    if (full) {
      info.connection = connection
      info.visited = new Set()
    }

    // built once: a retry re-sends the same messages, since building marks cores as visited.
    // Views have no referrer.
    const writers = { ...info.args, cores: info.tracker.getWriterCores(info.visited) }
    const views = { ...info.args, referrer: null, cores: info.tracker.getViewCores(info.visited) }
    const accepted = await Promise.all([
      this._requestWithRetry(info, writers, connection),
      this._requestWithRetry(info, views, connection)
    ])

    if (full && accepted.every(Boolean)) info.sending.resolve()
  }

  // Sends until accepted. Returns the response, or null if the connection stopped being current
  // or the error isn't recoverable (the entry is destroyed then). Nothing to send counts as accepted.
  async _requestWithRetry(info, message, connection) {
    if (message.cores.length === 0) return { cores: [] }

    const isCurrent = () => !info.destroyed && this.connected && connection === this.connects
    const retry = new Backoff(REQUEST_BACKOFF)
    info.retries.add(retry)
    try {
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
        }
      }
    } finally {
      retry.destroy()
      info.retries.delete(retry)
    }
  }

  async _requestAddCores(message) {
    this.peering.stats.addCoresTx++
    return await this.channel.requestAddCores(message)
  }

  _flush() {
    if (!this.connected) return

    this.channel.cork()
    for (const info of this.cores.values()) {
      if (info.connection !== this.connects) this._flushCore(info)
    }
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

function noop() {}

module.exports = BlindPeer
