const test = require('brittle')
const HyperDHTAddress = require('hyperdht-address')
const b4a = require('b4a')
const os = require('os')
const Backoff = require('../lib/backoff.js')
const { setup, getPeer, waitUntil, waitUntilStoredOn, sleep } = require('./helpers')

test('addCore tracks correct blindPeers', async (t) => {
  const { bootstrap, blindPeers, client, core } = await setup(t, { blindPeerAmount: 4 })
  const keys = blindPeers.map((x) => x.publicKey)

  await client.addCore(core, [
    keys[0], // [0] just public key
    HyperDHTAddress.encode(keys[1], bootstrap), // [1] just HyperDHTAddress
    keys[2], // [2] public key and HyperDHTAddress
    HyperDHTAddress.encode(keys[2], bootstrap),
    HyperDHTAddress.encode(keys[3], bootstrap), // [3] HyperDHTAddress with different nodes
    HyperDHTAddress.encode(keys[3], [{ host: '10.0.0.1', port: 1 }])
  ])

  t.is(client.blindPeers.size, 4, '4 blind peers were added')
  t.ok(client.blindPeers.has(b4a.toString(keys[0], 'hex')), '[0] tracked')
  t.ok(client.blindPeers.has(b4a.toString(keys[1], 'hex')), '[1] tracked')
  t.ok(client.blindPeers.has(b4a.toString(keys[2], 'hex')), '[2] tracked')
  t.ok(client.blindPeers.has(b4a.toString(keys[3], 'hex')), '[3] tracked')
})

test('can add a core', async (t) => {
  const { blindPeer, client, store, core } = await setup(t)

  {
    await client.addCore(core, [blindPeer.publicKey])

    const record = await blindPeer.db.getCoreRecord(core.key)
    t.alike(record.key, core.key, 'added the core')
    t.is(record.priority, 0, 'default priority')
    t.is(record.referrer, null, 'default no referrer')
    t.is(record.announce, false, 'default no announce')
  }

  {
    const priorityCore = store.get({ name: 'priority-core' })
    await client.addCore(priorityCore, [blindPeer.publicKey], { priority: 1 })

    const record = await blindPeer.db.getCoreRecord(priorityCore.key)
    t.alike(record.key, priorityCore.key, 'added the core with priority')
    t.is(record.priority, 1, 'priority respected')
    t.is(record.referrer, null, 'no referrer')
  }

  {
    const referrerCore = store.get({ name: 'referrer-core' })
    await client.addCore(referrerCore, [blindPeer.publicKey], { referrer: core.key })

    const record = await blindPeer.db.getCoreRecord(referrerCore.key)
    t.alike(record.key, referrerCore.key, 'added the core with referrer')
    t.alike(record.referrer, core.key, 'referrer respected')
    t.is(record.priority, 0, 'default priority')
  }
})

test('addCore adds to every given blind peer', async (t) => {
  const { blindPeers, client, core } = await setup(t, { blindPeerAmount: 3 })

  await client.addCore(
    core,
    blindPeers.map((x) => x.publicKey)
  )

  await waitUntilStoredOn(t, blindPeers, core)
  t.pass('stored on all blind peers')
})

test('repeated addCore sends once', async (t) => {
  const { blindPeer, client, core } = await setup(t)

  await Promise.all([
    client.addCore(core, [blindPeer.publicKey]),
    client.addCore(core, [blindPeer.publicKey])
  ])
  await client.addCore(core, [blindPeer.publicKey])

  t.is(getPeer(client, blindPeer).cores.size, 1, 'one entry')
  t.is(client.stats.addCore, 1, 'one add')
  t.is(client.stats.addCoresTx, 1, 'one tx')
  t.is(blindPeer.stats.addCoresRx, 1, 'one rx')
  t.is(blindPeer.digest.cores, 1, 'blind peer stored one core')
})

test('concurrent addCore of a new core on an existing connection sends once', async (t) => {
  const { blindPeer, client, store, core } = await setup(t)

  await client.addCore(core, [blindPeer.publicKey])
  t.is(client.stats.addCoresTx, 1, 'one tx for the first core')

  // consecutive adds, without giving replication time to start
  const core2 = store.get({ name: 'core2' })
  await Promise.all([
    client.addCore(core2, [blindPeer.publicKey]),
    client.addCore(core2, [blindPeer.publicKey])
  ])
  t.is(client.stats.addCoresTx, 2, 'one tx for the new core')
})

test('multiple addCore before connecting are all sent once connected', async (t) => {
  const { blindPeer, client, store, core } = await setup(t)
  const core2 = store.get({ name: 'core2' })
  const core3 = store.get({ name: 'core3' })

  await Promise.all([
    client.addCore(core, [blindPeer.publicKey]),
    client.addCore(core2, [blindPeer.publicKey]),
    client.addCore(core3, [blindPeer.publicKey])
  ])

  t.is(getPeer(client, blindPeer).connects, 1, 'one connection')
  t.is(client.stats.addCoresTx, 3, 'one tx per core')
  t.is(blindPeer.stats.addCoresRx, 3, 'blind peer received all')
  t.is(blindPeer.digest.cores, 3, 'blind peer stored all')
})

test('addCore in flight when the connection drops is sent again on reconnect', async (t) => {
  const { blindPeer, client, core } = await setup(t)

  let dropped = false
  blindPeer.on('add-cores-received', (stream) => {
    if (dropped) return
    dropped = true
    stream.destroy()
  })

  await client.addCore(core, [blindPeer.publicKey])

  t.ok(dropped, 'first connection was dropped mid-request')
  t.is(getPeer(client, blindPeer).connects, 2, 'accepted on the second connection')
  t.is(client.stats.addCoresTx, 2, 'sent again on the new connection')
})

test('addCore retries on the same connection when rate limited', async (t) => {
  // one add per referrer, refilled well before the first retry (1s)
  const perReferrerRateLimitParams = { capacity: 1, intervalMs: 500 }
  const { blindPeer, client, store, core } = await setup(t, {
    blindPeerOpts: { perReferrerRateLimitParams }
  })
  const core2 = store.get({ name: 'core2' })

  await Promise.all([
    client.addCore(core, [blindPeer.publicKey], { referrer: core.key }),
    client.addCore(core2, [blindPeer.publicKey], { referrer: core.key })
  ])

  t.is(blindPeer.stats.referrerRateLimited, 1, 'one request was rate limited')
  t.is(getPeer(client, blindPeer).connects, 1, 'same connection')
  t.is(client.stats.addCoresTx, 3, 'sent again after the rate limit')
  t.is(blindPeer.digest.cores, 2, 'blind peer stored both')
})

// An active core is replicated by our store on every connection, so appends reach the blind peer
// through replication even when it didn't activate the core.
test('append with an active core is never re-sent', async (t) => {
  const { blindPeer, client, core } = await setup(t)

  await client.addCore(core, [blindPeer.publicKey])
  t.is(client.stats.addCoresTx, 1, 'add: one tx')
  t.is(blindPeer.stats.activations, 1, 'add: new core activated')

  await core.append('block')
  await waitUntilStoredOn(t, [blindPeer], core)
  t.is(client.stats.addCoresTx, 1, 'append: no tx, activated')

  await client.suspend()
  await client.resume()
  await waitUntil(t, () => blindPeer.stats.addCoresRx === 2, 're-sent on reconnect')
  t.is(client.stats.addCoresTx, 2, 'reconnect: one tx')
  t.is(blindPeer.stats.activations, 1, 'reconnect: up to date, not activated')

  await core.append('block')
  await waitUntilStoredOn(t, [blindPeer], core)
  t.is(client.stats.addCoresTx, 2, 'append: no tx, we replicate it')
  t.is(blindPeer.stats.activations, 1, 'append: not activated')
})

// A passive core (or any core in a passive store) only replicates when the blind peer activates
// it, so appends on a connection where it didn't need a re-send.
test('append with a passive core is re-sent when not activated', async (t) => {
  const { blindPeer, client, core } = await setup(t, { coreOpts: { active: false } })

  await client.addCore(core, [blindPeer.publicKey])
  t.is(client.stats.addCoresTx, 1, 'add: one tx')
  t.is(blindPeer.stats.activations, 1, 'add: new core activated')

  await core.append('block')
  await waitUntilStoredOn(t, [blindPeer], core)
  t.is(client.stats.addCoresTx, 1, 'append: no tx, activated')

  await client.suspend()
  await client.resume()
  await waitUntil(t, () => blindPeer.stats.addCoresRx === 2, 're-sent on reconnect')
  t.is(client.stats.addCoresTx, 2, 'reconnect: one tx')
  t.is(blindPeer.stats.activations, 1, 'reconnect: up to date, not activated')

  await core.append('block')
  await waitUntilStoredOn(t, [blindPeer], core)
  t.is(client.stats.addCoresTx, 3, 'append: re-sent')
  t.is(blindPeer.stats.activations, 2, 'append: activated')
})

test('parallel appends send one request', async (t) => {
  const { blindPeer, client, core } = await setup(t, { coreOpts: { active: false } })

  await client.addCore(core, [blindPeer.publicKey])

  // after the reconnect the blind peer is up to date, so it won't activate the core
  await client.suspend()
  await client.resume()
  await waitUntil(t, () => blindPeer.stats.addCoresRx === 2, 're-sent on reconnect')

  await Promise.all([
    core.append('block'),
    core.append('block'),
    core.append('block'),
    core.append('block'),
    core.append('block')
  ])
  await waitUntilStoredOn(t, [blindPeer], core)
  t.is(client.stats.addCoresTx, 3, 'one tx for all appends')
  t.is(blindPeer.stats.activations, 2, 'activated, replication carries the rest')
})

test('addCore while suspended stays pending and resolves after resume', async (t) => {
  const { blindPeer, client, core } = await setup(t, { clientOpts: { suspended: true } })

  let settled = false
  const adding = client.addCore(core, [blindPeer.publicKey]).finally(() => {
    settled = true
  })

  await sleep(500)
  t.is(settled, false, 'still pending while suspended')
  t.is(blindPeer.stats.addCoresRx, 0, 'nothing sent while suspended')

  await client.resume()
  await adding
  t.ok(await blindPeer.db.getCoreRecord(core.key), 'accepted after resume')
})

test('suspend while a request is in flight does not reject, resume re-sends', async (t) => {
  const { blindPeer, client, core } = await setup(t)

  const onaddcores = blindPeer._onaddcores.bind(blindPeer)
  let received = null
  const firstReceived = new Promise((resolve) => (received = resolve))
  let first = true
  blindPeer._onaddcores = async (stream, request) => {
    if (first) {
      first = false
      received()
      await new Promise(() => {}) // never answers the first request
    }
    return onaddcores(stream, request)
  }

  let settled = false
  const adding = client.addCore(core, [blindPeer.publicKey]).finally(() => {
    settled = true
  })

  await firstReceived
  await client.suspend()
  await sleep(200)
  t.is(settled, false, 'still pending after suspend')

  await client.resume()
  await adding
  t.is(client.stats.addCoresTx, 2, 're-sent after resume')
  t.ok(await blindPeer.db.getCoreRecord(core.key), 'accepted after resume')
})

test('a blind peer added while suspending starts suspended', async (t) => {
  const { blindPeers, client, store, core } = await setup(t, { blindPeerAmount: 2 })
  const [first, second] = blindPeers
  const core2 = store.get({ name: 'core2' })

  await client.addCore(core, [first.publicKey])

  // keep the suspend in progress for a while
  const peer = getPeer(client, first)
  const suspendPeer = peer.suspend.bind(peer)
  peer.suspend = async () => {
    await sleep(200)
    return suspendPeer()
  }

  const suspending = client.suspend()
  await waitUntil(t, () => client.suspendChanging !== null, 'suspend in progress')

  let settled = false
  const adding = client.addCore(core2, [second.publicKey]).finally(() => {
    settled = true
  })
  await suspending

  await sleep(500)
  t.is(settled, false, 'still pending while suspended')
  t.is(second.stats.addCoresRx, 0, 'nothing sent while suspended')

  await client.resume()
  await adding
  t.ok(await second.db.getCoreRecord(core2.key), 'accepted after resume')
})

test('close rejects pending adds', async (t) => {
  const { blindPeer, client, core } = await setup(t)
  await blindPeer.close() // unreachable, so the add stays pending

  const adding = client.addCore(core, [blindPeer.publicKey])
  await waitUntil(t, () => client.blindPeers.size === 1, 'add is pending')

  await client.close()

  await t.exception(adding, /BLIND_PEERING_CLOSED/, 'pending add rejected')
  t.is(client.blindPeers.size, 0, 'blind peers cleared')
})

test('destroying the dht closes blind-peering', async (t) => {
  const { swarm, client } = await setup(t, { blindPeerAmount: 0 })

  await swarm.dht.destroy()

  t.ok(client.closing, 'closing')
  await client.closing
  t.ok(client.closed, 'closed')
})

test('network change reconnects without waiting for the backoff', async (t) => {
  const { blindPeer, swarm, client, core } = await setup(t)

  await client.addCore(core, [blindPeer.publicKey])
  const peer = getPeer(client, blindPeer)

  // drop the connection, and make the reconnect wait a long time
  peer.backoff = new Backoff([60_000])
  peer.socket.destroy()
  await waitUntil(t, () => peer.connects === 2 && !peer.connected, 'waiting to reconnect')

  swarm.dht.emit('network-change')
  await waitUntil(t, () => peer.connected, 'reconnected', { timeout: 5000 })
  t.pass('reconnected before the backoff ran out')
})

test('client sends handshake', async (t) => {
  t.plan(4)
  const { blindPeer, client, core } = await setup(t, {
    clientOpts: { client: { name: 'app', version: '3.2.1' } }
  })

  blindPeer.on('add-core', (_, __, stream) => {
    const handshake = stream.userData.getLastChannel({ protocol: 'blind-peer' }).handshake
    t.is(typeof handshake?.blindPeeringVersion, 'string')
    t.is(handshake?.clientName, 'app')
    t.is(handshake?.clientVersion, '3.2.1')
    t.is(handshake?.osPlatform, os.platform())
  })

  await client.addCore(core, [blindPeer.publicKey])
})
