const b4a = require('b4a')
const BucketRateLimiter = require('bucket-rate-limit')
const hcCrypto = require('hypercore-crypto')
const HyperDHTAddress = require('hyperdht-address')
const os = require('os')
const safetyCatch = require('safety-catch')
const SuspendResource = require('suspend-resource')
const { version } = require('./package.json')
const BlindPeer = require('./lib/blind-peer.js')
const CoreTracker = require('./lib/core.js')
const AutobaseTracker = require('./lib/autobase.js')
const AutobeeTracker = require('./lib/autobee.js')
const BlindPeeringError = require('./lib/errors.js')
const pickClosest = require('./lib/pick.js')

const MAX_BATCH_MIN = 3
const MAX_BATCH_MAX = 9
const BATCH_IDLE_WAIT = 2000
const BATCH_MAX_WAIT = 10_000
const NOTIFICATION_CAPACITY = 10
const NOTIFICATION_INTERVAL = 1000
const NOTIFICATION_TIMEOUT = 10_000

class BlindPeering extends SuspendResource {
  /**
   * @param {import('hyperdht')} dht
   * @param {import('corestore')} store
   */
  constructor(dht, store, opts = {}) {
    const {
      suspended = false,
      wakeup = null,
      gcWait = 2000,
      relayThrough = null,
      maxBatchMin = MAX_BATCH_MIN,
      maxBatchMax = MAX_BATCH_MAX,
      batchIdleWait = BATCH_IDLE_WAIT,
      batchMaxWait = BATCH_MAX_WAIT,
      backoffResetWait = 10000,
      client = null,
      notificationRateLimit = {
        capacity: NOTIFICATION_CAPACITY,
        interval: NOTIFICATION_INTERVAL,
        timeout: NOTIFICATION_TIMEOUT
      },
      skipConnectionMetadata = false,
      timeout = 0
    } = opts

    super({ suspended })

    this.dht = dht
    this.store = store
    this.wakeup = wakeup
    /** @type {Map<string, BlindPeer>} */
    this.blindPeers = new Map()
    /** @type {Map<string, CoreTracker>} */
    this.cores = new Map()
    /** @type {Map<object, AutobaseTracker>} */
    this.bases = new Map()
    /** @type {Map<object, AutobeeTracker>} */
    this.bees = new Map()

    this.gcWait = gcWait
    this.relayThrough = relayThrough
    this.maxBatchMin = maxBatchMin
    this.maxBatchMax = maxBatchMax
    this.batchIdleWait = batchIdleWait
    this.batchMaxWait = batchMaxWait
    this.backoffResetWait = backoffResetWait
    this.timeout = timeout
    this.notificationRate = {
      limiter: notificationRateLimit
        ? new BucketRateLimiter(
            notificationRateLimit.capacity || NOTIFICATION_CAPACITY,
            notificationRateLimit.interval || NOTIFICATION_INTERVAL
          )
        : null,
      timeout: notificationRateLimit?.timeout || NOTIFICATION_TIMEOUT
    }

    this.stats = {
      addCore: 0,
      addAutobase: 0,
      addAutobee: 0,
      sendNotification: 0,
      addCoresTx: 0,
      addCoresTxRetries: 0,
      coreTrackersCreated: 0,
      coreTrackersDestroyed: 0,
      autobaseTrackersCreated: 0,
      autobaseTrackersDestroyed: 0,
      autobeeTrackersCreated: 0,
      autobeeTrackersDestroyed: 0,
      notificationsTx: 0
    }

    this._handshake = {}
    if (!skipConnectionMetadata) {
      this._handshake.blindPeeringVersion = version
      this._handshake.clientName = client?.name
      this._handshake.clientVersion = client?.version
      this._handshake.osPlatform = os.platform()
    }
    /** @type {Map<BlindPeer, { idleTicks: number, uploaded: number }>} */
    this._gc = new Map()
    this._gcTimer = null

    this._onDhtClose = () => this.close()
    this._onNetworkChange = () => {
      for (const peer of this.blindPeers.values()) peer.onnetworkchange()
    }
    this.dht.on('close', this._onDhtClose)
    this.dht.on('network-change', this._onNetworkChange)
  }

  /**
   * @param {import('hypercore')} core
   * @param {Array<Uint8Array>} blindPeers Array of HyperDHTAddress encoded buffers
   */
  async addCore(core, blindPeers, { referrer = null, priority = 0, timeout = this.timeout } = {}) {
    await core.ready()
    if (core.closing) throw BlindPeeringError.CORE_CLOSED()
    if (this.closing) throw BlindPeeringError.BLIND_PEERING_CLOSED()

    const peers = this._getOrCreateBlindPeers(blindPeers)
    if (peers.length === 0) return

    const key = b4a.toString(core.key, 'hex')
    let tracker = this.cores.get(key)
    if (!tracker) {
      tracker = new CoreTracker(this, core)
      this.cores.set(key, tracker)
    }

    await Promise.all(peers.map((peer) => peer.addCore(tracker, { referrer, priority, timeout })))
  }

  addCoreBackground(core, blindPeers, opts) {
    this.addCore(core, blindPeers, opts).catch(safetyCatch)
  }

  /**
   * @param {import('autobase')} base
   * @param {Array<Uint8Array>} blindPeers Array of HyperDHTAddress encoded buffers
   */
  async addAutobase(
    base,
    blindPeers,
    { referrer = null, priority = 1, timeout = this.timeout } = {}
  ) {
    await base.ready()
    if (base.closing) throw BlindPeeringError.AUTOBASE_CLOSED()
    if (this.closing) throw BlindPeeringError.BLIND_PEERING_CLOSED()

    const peers = this._getOrCreateBlindPeers(blindPeers)
    if (peers.length === 0) return

    let tracker = this.bases.get(base)
    if (!tracker) {
      tracker = new AutobaseTracker(this, base)
      this.bases.set(base, tracker)
    }

    referrer ??= base.wakeupCapability.key
    await Promise.all(
      peers.map((peer) => peer.addAutobase(tracker, { referrer, priority, timeout }))
    )
  }

  addAutobaseBackground(base, blindPeers, opts) {
    this.addAutobase(base, blindPeers, opts).catch(safetyCatch)
  }

  /**
   * @param {import('autobee')} bee
   * @param {Array<Uint8Array>} blindPeers Array of HyperDHTAddress encoded buffers
   */
  async addAutobee(
    bee,
    blindPeers,
    { referrer = null, priority = 1, timeout = this.timeout } = {}
  ) {
    await bee.ready()
    if (bee.closing) throw BlindPeeringError.AUTOBEE_CLOSED()
    if (this.closing) throw BlindPeeringError.BLIND_PEERING_CLOSED()

    const peers = this._getOrCreateBlindPeers(blindPeers)
    if (peers.length === 0) return

    let tracker = this.bees.get(bee)
    if (!tracker) {
      tracker = new AutobeeTracker(this, bee)
      this.bees.set(bee, tracker)
    }

    referrer ??= bee.wakeupCapability.key
    await Promise.all(
      peers.map((peer) => peer.addAutobee(tracker, { referrer, priority, timeout }))
    )
  }

  addAutobeeBackground(bee, blindPeers, opts) {
    this.addAutobee(bee, blindPeers, opts).catch(safetyCatch)
  }

  /**
   * @param {import('hypercore')} core
   * @param {Array<Uint8Array>} blindPeers Array of HyperDHTAddress encoded buffers
   */
  async sendNotification(
    core,
    blindPeers,
    {
      roomKey = null,
      roomDiscoveryKey = null,
      index = null,
      upgrade = null,
      extra = null,
      appId = null
    } = {}
  ) {
    this.stats.sendNotification++
    await this._waitNotificationRateLimit()

    await core.ready()
    if (core.closing || this.closing) return { length: 0 }

    roomKey ??= core.key
    roomDiscoveryKey ??= hcCrypto.discoveryKey(roomKey)
    index ??= core.length - 1

    const request = {
      block: {
        key: core.key,
        index,
        upgrade
      },
      destination: {
        key: roomKey,
        discoveryKey: roomDiscoveryKey
      },
      extra,
      appId
    }

    // shuffle peers for random selection, giving priority to connected ones
    const sortedPeers = blindPeers
      .map((address) => {
        const connected = this.getBlindPeer(address)?.connected === true
        return { address, connected, rand: Math.random() }
      })
      .sort((lhs, rhs) => {
        if (lhs.connected === rhs.connected) return rhs.rand - lhs.rand
        if (lhs.connected) return -1
        return 1
      })

    const errors = []
    for (const { address } of sortedPeers) {
      const peer = this._getOrCreateBlindPeer(decodeKey(address))
      try {
        const res = await peer.sendNotification(request)
        return res ?? { length: 0 }
      } catch (e) {
        if (this.closing) return { length: 0 }
        safetyCatch(e)
        errors.push(e)
      }
    }
    throw BlindPeeringError.NOTIFICATION_FAILED(errors)
  }

  sendNotificationBackground(core, blindPeers, opts) {
    this.sendNotification(core, blindPeers, opts).catch(safetyCatch)
  }

  /**
   * @param {Uint8Array} address HyperDHTAddress encoded buffer
   * @returns {BlindPeer|undefined}
   */
  getBlindPeer(address) {
    return this.blindPeers.get(decodeKey(address).hexKey)
  }

  /**
   * @param {Array<Uint8Array>} blindPeers HyperDHTAddress encoded buffers
   * @returns {Array<BlindPeer>}
   */
  _getOrCreateBlindPeers(blindPeers) {
    const decoded = blindPeers.map(decodeKey)
    return decoded.map((d) => this._getOrCreateBlindPeer(d))
  }

  _getOrCreateBlindPeer({ hexKey, encodedKey }) {
    let peer = this.blindPeers.get(hexKey)
    if (peer) return peer
    peer = new BlindPeer(this, hexKey, encodedKey)
    this.blindPeers.set(hexKey, peer)
    return peer
  }

  async _waitNotificationRateLimit() {
    if (!this.notificationRate.limiter) return

    let timer
    const totalTimeoutAbort = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(BlindPeeringError.NOTIFICATION_RATE_LIMITED())
      }, this.notificationRate.timeout)
      timer.unref()
    })
    totalTimeoutAbort.catch(safetyCatch)

    await this.notificationRate.limiter.wait({ abort: totalTimeoutAbort })
    clearTimeout(timer)
  }

  async _close() {
    this._stopGC()
    this.notificationRate.limiter?.destroy()
    this.dht.off('close', this._onDhtClose)
    this.dht.off('network-change', this._onNetworkChange)
    for (const peer of this.blindPeers.values()) {
      peer.destroy(BlindPeeringError.BLIND_PEERING_CLOSED())
    }
    this.blindPeers.clear()
    this.cores.clear()
    this.bases.clear()
    this.bees.clear()
    this._gc.clear()
  }

  async _suspend() {
    this._stopGC()
    await Promise.all([...this.blindPeers.values()].map((peer) => peer.suspend()))
  }

  async _resume() {
    this._startGC()
    await Promise.all([...this.blindPeers.values()].map((peer) => peer.resume()))
  }

  _addGC(peer) {
    if (this._gc.has(peer)) return
    this._gc.set(peer, { idleTicks: 0, uploaded: getBlocksUploadedTo(peer.channel?.stream) })
    this._startGC()
  }

  _removeGC(peer) {
    this._gc.delete(peer)
    if (!this._gc.size) this._stopGC()
  }

  _startGC() {
    if (this._gcTimer || this.closing || this.shouldBeSuspended || !this._gc.size) return
    this._gcTimer = setInterval(() => this._runGC(), this.gcWait)
  }

  _stopGC() {
    clearInterval(this._gcTimer)
    this._gcTimer = null
  }

  _runGC() {
    for (const [peer, state] of this._gc) {
      const uploaded = getBlocksUploadedTo(peer.channel?.stream)
      if (uploaded !== state.uploaded) {
        state.uploaded = uploaded
        state.idleTicks = 0
      } else if (++state.idleTicks >= 3) {
        this._removeGC(peer)
        this.blindPeers.delete(peer.key)
        peer.destroy()
      }
    }
  }

  registerMetrics(promClient) {
    const self = this
    new promClient.Gauge({
      name: 'blind_peering_add_core',
      help: 'Number of deduplicated addCore method calls',
      collect() {
        this.set(self.stats.addCore)
      }
    })
    new promClient.Gauge({
      name: 'blind_peering_add_autobase',
      help: 'Number of deduplicated addAutobase method calls',
      collect() {
        this.set(self.stats.addAutobase)
      }
    })
    new promClient.Gauge({
      name: 'blind_peering_add_autobee',
      help: 'Number of deduplicated addAutobee method calls',
      collect() {
        this.set(self.stats.addAutobee)
      }
    })
    new promClient.Gauge({
      name: 'blind_peering_send_notification',
      help: 'Number of sendNotification method calls',
      collect() {
        this.set(self.stats.sendNotification)
      }
    })
    new promClient.Gauge({
      name: 'blind_peering_add_cores_tx',
      help: 'Number of addCores wire batches sent',
      collect() {
        this.set(self.stats.addCoresTx)
      }
    })
    new promClient.Gauge({
      name: 'blind_peering_notifications_tx',
      help: 'Number of notifications wire requests sent',
      collect() {
        this.set(self.stats.notificationsTx)
      }
    })
    new promClient.Gauge({
      name: 'blind_peering_add_cores_tx_retries',
      help: 'Number of addCores wire batches retried',
      collect() {
        this.set(self.stats.addCoresTxRetries)
      }
    })
    new promClient.Gauge({
      name: 'blind_peering_core_trackers_created',
      help: 'Number of new cores tracked',
      collect() {
        this.set(self.stats.coreTrackersCreated)
      }
    })
    new promClient.Gauge({
      name: 'blind_peering_core_trackers_destroyed',
      help: 'Number of cores that stopped tracking',
      collect() {
        this.set(self.stats.coreTrackersDestroyed)
      }
    })
    new promClient.Gauge({
      name: 'blind_peering_autobase_trackers_created',
      help: 'Number of new autobases tracked',
      collect() {
        this.set(self.stats.autobaseTrackersCreated)
      }
    })
    new promClient.Gauge({
      name: 'blind_peering_autobase_trackers_destroyed',
      help: 'Number of autobases that stopped tracking',
      collect() {
        this.set(self.stats.autobaseTrackersDestroyed)
      }
    })
    new promClient.Gauge({
      name: 'blind_peering_autobee_trackers_created',
      help: 'Number of new autobees tracked',
      collect() {
        this.set(self.stats.autobeeTrackersCreated)
      }
    })
    new promClient.Gauge({
      name: 'blind_peering_autobee_trackers_destroyed',
      help: 'Number of autobees that stopped tracking',
      collect() {
        this.set(self.stats.autobeeTrackersDestroyed)
      }
    })
  }
}

function getBlocksUploadedTo(stream) {
  if (!stream?.userData) return 0
  let uploadedTotal = 0

  for (const ch of stream.userData) {
    if (ch.protocol !== 'hypercore/alpha') continue
    uploadedTotal += ch.userData?.stats?.wireData?.tx ?? 0
  }

  return uploadedTotal
}

module.exports = BlindPeering
module.exports.pick = pick

/**
 * @param {Uint8Array} target
 * @param {Array<{ key: Uint8Array, group?: any }>} blindPeers keys are HyperDHTAddress encoded buffers
 * @param {number} n
 * @returns {Array<Uint8Array>} the picked keys as given, closest first
 */
function pick(target, blindPeers, n) {
  const infos = toBlindPeerInfos(blindPeers)
  const closest = pickClosest(target, infos, n)
  return closest.map((info) => info.encodedKey)
}

function decodeKey(encodedKey) {
  const { key } = HyperDHTAddress.decode(encodedKey)
  return { key, hexKey: b4a.toString(key, 'hex'), encodedKey }
}

function toBlindPeerInfos(blindPeers) {
  return blindPeers.map((blindPeer) => {
    const { key, encodedKey } = decodeKey(blindPeer.key)
    return { key, encodedKey, group: blindPeer.group }
  })
}
