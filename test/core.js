const test = require('brittle')
const HyperDHTAddress = require('hyperdht-address')
const b4a = require('b4a')
const {
  setup,
  setupPeer,
  waitUntil,
  waitUntilStoredOn,
  assertUntilIs,
  sleep
} = require('./helpers/index.js')

test('core - another peer reads an added core from the blind peer', async (t) => {
  const { bootstrap, blindPeer, swarm, client, core } = await setup(t)
  await core.append('block 0')
  await client.addCore(core, [blindPeer.publicKey])
  await core.append('block 1')
  await waitUntilStoredOn(t, [blindPeer], core)

  await client.close()
  await swarm.destroy()

  const { swarm: readerSwarm, store: readerStore } = await setupPeer(t, bootstrap)
  readerSwarm.joinPeer(blindPeer.publicKey)
  const reader = readerStore.get({ key: core.key })
  t.is(b4a.toString(await reader.get(1)), 'block 1', 'read the core from the blind peer')
})

test('core - other clients help upload a core even if they did not add it', async (t) => {
  const { bootstrap, blindPeer, swarm, core, client } = await setup(t)
  await core.append(['block 0', 'block 1'])
  await swarm.listen()

  await client.addCore(core, [blindPeer.publicKey])
  await waitUntilStoredOn(t, [blindPeer], core)
  await client.close()

  await core.append('block 2')

  const peer2 = await setup(t, { bootstrap })

  const copy = peer2.store.get({ key: core.key })
  peer2.swarm.joinPeer(swarm.keyPair.publicKey)
  await Promise.all([copy.get(0), copy.get(1), copy.get(2)])

  const blindPeerCopy = blindPeer.store.get({ key: core.key })
  await blindPeerCopy.ready()
  t.is(blindPeerCopy.contiguousLength, 2, 'sanity: blind peer has 2 blocks')

  // peer2 adds just its own core, not copy directly
  await peer2.client.addCore(peer2.core, [blindPeer.publicKey])

  await assertUntilIs(t, () => blindPeerCopy.contiguousLength, 3, 'blind peer synced')
})

test('core - addCore tracks correct blindPeers', async (t) => {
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
  t.ok(client.getBlindPeer(keys[0]), '[0] tracked')
  t.ok(client.getBlindPeer(keys[1]), '[1] tracked')
  t.ok(client.getBlindPeer(keys[2]), '[2] tracked')
  t.ok(client.getBlindPeer(keys[3]), '[3] tracked')
})

test('core - can add a core', async (t) => {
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

test('core - addCore adds to every given blind peer', async (t) => {
  const { blindPeers, client, core } = await setup(t, { blindPeerAmount: 3 })

  await client.addCore(
    core,
    blindPeers.map((x) => x.publicKey)
  )

  await waitUntilStoredOn(t, blindPeers, core)
  t.pass('stored on all blind peers')
})

test('core - repeated addCore sends once', async (t) => {
  const { blindPeer, client, store, core } = await setup(t)

  // concurrent, before connecting
  await Promise.all([
    client.addCore(core, [blindPeer.publicKey]),
    client.addCore(core, [blindPeer.publicKey])
  ])
  // again, after it was accepted
  await client.addCore(core, [blindPeer.publicKey])

  // concurrent on the existing connection, while the first is in flight
  const core2 = store.get({ name: 'core2' })
  await Promise.all([
    client.addCore(core2, [blindPeer.publicKey]),
    client.addCore(core2, [blindPeer.publicKey])
  ])

  t.is(client.getBlindPeer(blindPeer.publicKey).cores.size, 2, 'one entry per core')
  t.is(client.stats.addCore, 2, 'one add per core')
  t.is(client.stats.addCoresTx, 2, 'one tx per core')
  t.is(blindPeer.stats.addCoresRx, 2, 'one rx per core')
  t.is(blindPeer.digest.cores, 2, 'blind peer stored each core once')
})

test('core - multiple addCore before connecting are all sent once connected', async (t) => {
  const { blindPeer, client, store, core } = await setup(t)
  const core2 = store.get({ name: 'core2' })
  const core3 = store.get({ name: 'core3' })

  await Promise.all([
    client.addCore(core, [blindPeer.publicKey]),
    client.addCore(core2, [blindPeer.publicKey]),
    client.addCore(core3, [blindPeer.publicKey])
  ])

  t.is(client.getBlindPeer(blindPeer.publicKey).connects, 1, 'one connection')
  t.is(client.stats.addCoresTx, 3, 'one tx per core')
  t.is(blindPeer.stats.addCoresRx, 3, 'blind peer received all')
  t.is(blindPeer.digest.cores, 3, 'blind peer stored all')
})

test('core - addCore in flight when the connection drops is sent again on reconnect', async (t) => {
  const { blindPeer, client, core } = await setup(t)

  let dropped = false
  blindPeer.on('add-cores-received', (stream) => {
    if (dropped) return
    dropped = true
    stream.destroy()
  })

  await client.addCore(core, [blindPeer.publicKey])

  t.ok(dropped, 'first connection was dropped mid-request')
  t.is(client.getBlindPeer(blindPeer.publicKey).connects, 2, 'accepted on the second connection')
  t.is(client.stats.addCoresTx, 2, 'sent again on the new connection')
})

test('core - addCore retries on the same connection when rate limited', async (t) => {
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
  t.is(client.getBlindPeer(blindPeer.publicKey).connects, 1, 'same connection')
  t.is(client.stats.addCoresTx, 3, 'sent again after the rate limit')
  t.is(client.stats.addCoresTxRetries, 1, 'one retry')
  t.is(blindPeer.digest.cores, 2, 'blind peer stored both')
})

test('core - append with an active core is never re-sent', async (t) => {
  const { blindPeer, client, core } = await setup(t)

  await client.addCore(core, [blindPeer.publicKey])
  t.is(client.stats.addCoresTx, 1, 'add: one tx')
  t.is(blindPeer.stats.activations, 1, 'add: new core activated')

  await core.append('block')
  await waitUntilStoredOn(t, [blindPeer], core)
  t.is(client.stats.addCoresTx, 1, 'append: no tx')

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

test('core - append with a passive core is re-sent when not activated', async (t) => {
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

test('core - parallel appends send one request', async (t) => {
  const { blindPeer, client, core } = await setup(t, { coreOpts: { active: false } })

  await client.addCore(core, [blindPeer.publicKey])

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

test('core - addCoreBackground adds core', async (t) => {
  const { blindPeer, client, core } = await setup(t)
  client.addCoreBackground(core, [blindPeer.publicKey])
  await waitUntilStoredOn(t, [blindPeer], core)
})

test('core - addCore while suspended stays pending and resolves after resume', async (t) => {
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

test('core - close rejects pending adds', async (t) => {
  const { blindPeer, client, core } = await setup(t)
  await blindPeer.close()

  const adding = client.addCore(core, [blindPeer.publicKey])
  await waitUntil(t, () => client.blindPeers.size === 1, 'add is pending')

  await client.close()

  await t.exception(adding, /BLIND_PEERING_CLOSED/, 'pending add rejected')
  t.is(client.blindPeers.size, 0, 'blind peers cleared')
})

test('core - closing the core rejects a pending add', async (t) => {
  const { blindPeer, client, core } = await setup(t)
  await blindPeer.close() // unreachable, so the add stays pending

  const adding = client.addCore(core, [blindPeer.publicKey])
  await waitUntil(t, () => client.cores.size === 1, 'add is pending')

  await core.close()

  await t.exception(adding, /CORE_CLOSED/, 'pending add rejected')
  t.is(client.cores.size, 0, 'tracker removed')
})

test('core - addCore on a closed core throws', async (t) => {
  const { blindPeer, client, core } = await setup(t)
  await core.close()

  await t.exception(client.addCore(core, [blindPeer.publicKey]), /CORE_CLOSED/)
  t.is(client.stats.addCoresTx, 0, 'nothing sent')
})

test('core - an error the blind peer cannot recover from rejects the add and removes it', async (t) => {
  const { blindPeer, client, core } = await setup(t)

  // simulate the blind peer failing the request with an error we don't retry. Only the error
  // code reaches the client, and it must be one the muxer can send, else it closes the channel
  blindPeer._onaddcores = async () => {
    const err = new Error('some unexpected error')
    err.code = 'REQUEST_NOT_HANDLED'
    throw err
  }

  await t.exception(
    client.addCore(core, [blindPeer.publicKey]),
    /REQUEST_NOT_HANDLED/,
    'add rejected'
  )
  t.is(client.stats.addCoresTx, 1, 'not retried')
  t.is(client.getBlindPeer(blindPeer.publicKey).cores.size, 0, 'entry removed')
  t.is(client.cores.size, 0, 'tracker removed')
})

test('core - addCore rejects after the constructor timeout and stops tracking', async (t) => {
  const { blindPeer, client, core } = await setup(t, { clientOpts: { timeout: 100 } })
  await blindPeer.close()

  await t.exception(client.addCore(core, [blindPeer.publicKey]), /REQUEST_TIMEOUT/)
  t.is(client.getBlindPeer(blindPeer.publicKey).cores.size, 0, 'entry removed')
  t.is(client.cores.size, 0, 'tracker removed')
})

test('core - addCore timeout 0 overrides the constructor timeout', async (t) => {
  const { blindPeer, client, core } = await setup(t, { clientOpts: { timeout: 100 } })
  await blindPeer.close()

  client.addCoreBackground(core, [blindPeer.publicKey], { timeout: 0 })

  await sleep(500)
  t.is(client.cores.size, 1, 'still tracked')
})

test('core - addCore stops tracking when every waiting caller timed out', async (t) => {
  const { blindPeer, client, core } = await setup(t)
  await blindPeer.close()

  const first = client.addCore(core, [blindPeer.publicKey], { timeout: 100 })
  const second = client.addCore(core, [blindPeer.publicKey], { timeout: 300 })

  await t.exception(first, /REQUEST_TIMEOUT/)
  t.is(client.cores.size, 1, 'still tracked')

  await t.exception(second, /REQUEST_TIMEOUT/)
  t.is(client.cores.size, 0, 'tracker removed')
})

test('core - addCore with a timeout resolves for an already sent core', async (t) => {
  const { blindPeer, client, core } = await setup(t)

  await client.addCore(core, [blindPeer.publicKey])
  await blindPeer.close()

  await client.addCore(core, [blindPeer.publicKey], { timeout: 100 })

  t.is(client.cores.size, 1, 'still tracked')
  t.is(client.getBlindPeer(blindPeer.publicKey).cores.size, 1, 'entry kept')
})
