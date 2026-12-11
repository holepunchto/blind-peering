const test = require('brittle')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const { once } = require('events')
const {
  getTestnet,
  initBlindPeer,
  setupPeer,
  loadAutobase,
  setupAutobaseHolder,
  getBlindPeerStoredLength,
  waitUntilStoredOn,
  createClient,
  getPeer,
  waitUntil,
  assertUntilOk,
  assertUntilIs,
  sleep,
  recordAddedKeys
} = require('./helpers')

const batchOpts = { batchIdleWait: 250, batchMaxWait: 1000 }

test('autobase - another peer reads an added autobase from the blind peer', async (t) => {
  const { bootstrap, blindPeer, swarm, base, client } = await setupAutobase(t)
  await base.append({ block: 0 })
  await client.addAutobase(base, [blindPeer.publicKey])
  await base.append({ block: 1 })
  await waitUntilStoredOn(t, [blindPeer], base.view)

  await client.close()
  await swarm.destroy()

  const { swarm: readerSwarm, store: readerStore } = await setupPeer(t, bootstrap)
  readerSwarm.joinPeer(blindPeer.publicKey)
  const reader = readerStore.get({ key: base.view.key, valueEncoding: 'json' })
  t.alike(await reader.get(1), { block: 1 }, 'read the view from the blind peer')
})

test('autobase - client can use a blind-peer to add an autobase', async (t) => {
  const {
    bootstrap,
    blindPeer,
    base: indexer,
    client
  } = await setupAutobase(t, { clientOpts: batchOpts })

  const bases = await addWriters(t, bootstrap, indexer, 2)

  await indexer.append({ some: 'thing' })
  for (const { base } of bases) {
    await base.append({ other: 'thing' })
  }

  await sleep(1000) // Give time to stabilise the signed lengths
  t.is(indexer.activeWriters.map.size, 3, '3 active writers (sanity check)')

  const expectedKeys = [
    ...[...indexer.views()].map((v) => b4a.toString(v.key, 'hex')),
    ...[...indexer.activeWriters].map((w) => b4a.toString(w.core.key, 'hex'))
  ].sort()
  t.is(expectedKeys.length, 6, '3 views and 3 writers (sanity check)')

  // A first writer adds the autobase
  // a core can get added twice if its length changes (autobase acks), so compare unique keys
  const addedKeys = recordAddedKeys(blindPeer)

  await client.addAutobase(indexer, [blindPeer.publicKey])
  t.alike(unique(addedKeys), expectedKeys, 'expected cores added')

  await sleep(500)
  t.alike(unique(addedKeys), expectedKeys, 'no further cores were added')

  // Another writer adds the autobase as well.
  // No cores get re-added when they didn't change
  // Note: this test originally flaked because due to autobase acks,
  // some cores can change. So we merely test that at most 1 core gets added
  const addedKeys2 = recordAddedKeys(blindPeer)

  const client2 = createClient(t, bases[0].swarm.dht, bases[0].store)
  await client2.addAutobase(bases[0].base, [blindPeer.publicKey])

  t.ok(unique(addedKeys2).length <= 1, 'no more than 1 key was added in the second run')
})

test('autobase - adding autobase cores only results in replication sessions if there are length differences', async (t) => {
  let { bootstrap, blindPeer, store: indexerStore, base: indexer, client } = await setupAutobase(t)

  const bases = await addWriters(t, bootstrap, indexer, 2)

  await indexer.append({ some: 'thing' })
  for (const { base } of bases) {
    await base.append({ some: 'thing' })
  }

  await sleep(1000) // Stabilise the views
  t.is(indexer.activeWriters.map.size, 3, '3 active writers (sanity check)')

  await Promise.all(bases.map(({ base }) => base.close())) // To avoid length updates due to acks etc.

  t.is(blindPeer.stats.activations, 0, 'sanity check')

  // A first writer adds the autobase
  const activated = []
  const onaddcore = (entry) => activated.push({ key: entry.key, length: entry.remoteLength })
  blindPeer.on('add-core', onaddcore)
  await client.addAutobase(indexer, [blindPeer.publicKey])
  blindPeer.off('add-core', onaddcore)

  t.is(blindPeer.stats.activations, 6, '3 views and all 3 indexer core activated')
  await waitForCoresDownloaded(blindPeer, activated)

  // 2nd time, everything is already known (no change in autobase state)
  // Re-opening needed, else it won't be added again by the client
  await indexer.close()
  indexer = (await loadAutobase(t, indexerStore)).base

  await client.addAutobase(indexer, [blindPeer.publicKey])
  await sleep(500) // Give time to stabilise

  t.is(blindPeer.stats.activations, 6, 'no cores changed so nothing activated')

  // third time, one core updates and is intantly sent
  // Re-opening needed, else it won't be added again by the client
  await indexer.close()
  indexer = (await loadAutobase(t, indexerStore)).base

  await indexer.append({ 'a new': 'length' })

  await client.addAutobase(indexer, [blindPeer.publicKey])

  await assertUntilIs(
    t,
    () => getBlindPeerStoredLength(blindPeer, indexer.local.key),
    indexer.local.length,
    'after add core they both know the same length'
  )
})

test('autobase - blind-peering respects max batch options for the writer cores', async (t) => {
  const {
    bootstrap,
    blindPeer,
    base: indexer,
    client
  } = await setupAutobase(t, {
    clientOpts: { maxBatchMin: 1, maxBatchMax: 3 },
    autobaseOpts: { ackInterval: 0 }
  })

  const getLengths = (base) => [...base.activeWriters.map.values()].map((b) => b.core.length)

  for (let i = 0; i < 4; i++) {
    await getWakeupPeer(t, bootstrap, indexer)
  }
  // 4 newly added plus indexer
  t.is(indexer.activeWriters.map.size, 5, 'sanity check: all active writers')

  // Wait until they gossip their lengths
  await waitUntil(t, () => indexer.view.length === 4, 'the indexer applied every message')
  t.is(blindPeer.stats.activations, 0, 'sanity check: blind peer has no activations')
  const initLengths = getLengths(indexer)

  // A first writer adds the autobase
  await client.addAutobase(indexer, [blindPeer.publicKey])

  t.alike(getLengths(indexer), initLengths, 'sanity check: autobase cores did not change')
  t.is(blindPeer.stats.activations, 6, '3 views and 3 indexer cores activated')
})

test('autobase - wakeup', async (t) => {
  // idle topics are collected after 5 gc ticks, 2s each by default
  const {
    bootstrap,
    blindPeer,
    swarm: indexerSwarm,
    base: indexer
  } = await setupAutobase(t, { blindPeerOpts: { wakeupGcTickTime: 100 } })
  await indexerSwarm.flush()

  const peers = []
  const nrPeers = 3
  for (let i = 0; i < nrPeers; i++) {
    peers.push(await getWakeupPeer(t, bootstrap, indexer))
  }

  const initWireAnnounceTx = blindPeer.wakeup.stats.wireAnnounce.tx
  for (const { client, base } of peers) {
    await client.addAutobase(base, [blindPeer.publicKey])
  }

  await assertUntilOk(
    t,
    () => blindPeer.wakeup.stats.wireAnnounce.tx > initWireAnnounceTx,
    'sent announce message'
  )
  await sleep(500) // no second session should get opened
  t.is(blindPeer.wakeup.stats.sessionsOpened, 1)

  // Add non-swarming user
  {
    const initAnnounceTx = blindPeer.wakeup.stats.wireAnnounce.tx
    const { store, swarm } = await setupPeer(t, bootstrap)
    const { base } = await loadAutobase(t, store, indexer.local.key)

    // We want to test that the wakeup announce comes from
    // the blind-peer connection, so disable the wakeup protocol
    // between the indexer and this new writer
    const s1 = base.store.replicate(true)
    const s2 = indexer.store.replicate(false)
    s1.pipe(s2).pipe(s1)
    await Promise.all([
      indexer.append({ add: b4a.toString(base.local.key, 'hex') }),
      once(base, 'writable')
    ])
    const initAnnounceRxOther = base.wakeupProtocol.stats.wireAnnounce.rx
    const client = createClient(t, swarm.dht, store, {
      ...batchOpts,
      wakeup: base.wakeupProtocol
    })

    await client.addAutobase(base, [blindPeer.publicKey])

    await assertUntilOk(
      t,
      () => initAnnounceRxOther < base.wakeupProtocol.stats.wireAnnounce.rx,
      'peer received announce'
    )
    t.ok(blindPeer.wakeup.stats.wireAnnounce.tx > initAnnounceTx, 'transmitted announce')
    t.is(blindPeer.wakeup.stats.sessionsOpened, 1, 'still using the same session')
    t.is(blindPeer.wakeup.stats.topicsAdded, 1, 'still using the same topic')

    await client.close()
    await base.close()
    s1.destroy()
    s2.destroy()
  }

  await indexerSwarm.destroy()
  await Promise.all(peers.map((p) => p.swarm.destroy()))

  await assertUntilIs(
    t,
    () => blindPeer.wakeup.stats.sessionsClosed,
    1,
    'session closed after all peers close their channel'
  )
  await assertUntilIs(
    t,
    () => blindPeer.wakeup.stats.topicsGcd,
    1,
    'topic garbage collected after all peers close their channel'
  )
})

test('autobase - addAutobase resolves once the writer and view batches are accepted', async (t) => {
  const { blindPeer, client, base } = await setupAutobase(t)

  await client.addAutobase(base, [blindPeer.publicKey])

  t.is(client.stats.addAutobase, 1, 'one autobase')
  t.is(client.stats.addCoresTx, 2, 'one writer batch and one view batch')

  const writer = await blindPeer.db.getCoreRecord(base.local.key)
  t.ok(writer, 'local writer accepted')
  t.is(writer.priority, 1, 'default priority')
  t.alike(writer.referrer, base.wakeupCapability.key, 'referrer defaults to the wakeup key')

  for (const view of base.views()) {
    const record = await blindPeer.db.getCoreRecord(view.key)
    t.ok(record, 'view accepted')
    t.is(record.referrer, null, 'views have no referrer')
  }
})

test('autobase - addAutobase sends the given referrer and priority', async (t) => {
  const { blindPeer, client, base } = await setupAutobase(t)
  const referrer = b4a.alloc(32, 1)

  await client.addAutobase(base, [blindPeer.publicKey], { referrer, priority: 2 })

  const writer = await blindPeer.db.getCoreRecord(base.local.key)
  t.alike(writer.referrer, referrer, 'referrer sent')
  t.is(writer.priority, 2, 'priority sent')
})

test('autobase - addAutobase to several blind peers shares one tracker', async (t) => {
  const { bootstrap, blindPeer, client, base } = await setupAutobase(t)
  const { blindPeer: blindPeer2 } = await initBlindPeer(t, bootstrap)
  const blindPeers = [blindPeer, blindPeer2]

  await client.addAutobase(
    base,
    blindPeers.map((x) => x.publicKey)
  )

  t.is(client.bases.size, 1, 'one tracker')
  t.is(client.bases.get(base).infos.size, 2, 'one entry per blind peer')
  t.is(client.stats.addAutobase, 2, 'counted per blind peer')
  for (const blindPeer of blindPeers) {
    t.ok(await blindPeer.db.getCoreRecord(base.local.key), 'writer accepted')
  }
})

test('autobase - addAutobase again sends nothing', async (t) => {
  const { blindPeer, client, base } = await setupAutobase(t)

  await client.addAutobase(base, [blindPeer.publicKey])
  const tx = client.stats.addCoresTx
  await client.addAutobase(base, [blindPeer.publicKey], { priority: 2 })

  t.is(client.stats.addAutobase, 1, 'one autobase')
  t.is(client.stats.addCoresTx, tx, 'nothing re-sent')
  t.is((await blindPeer.db.getCoreRecord(base.local.key)).priority, 1, 'first args kept')
})

test('autobase - each blind peer gets the referrer and priority it was added with', async (t) => {
  const { bootstrap, blindPeer: first, client, base } = await setupAutobase(t)
  const { blindPeer: second } = await initBlindPeer(t, bootstrap)
  const referrer = b4a.alloc(32, 1)

  await client.addAutobase(base, [first.publicKey])
  await client.addAutobase(base, [second.publicKey], { referrer, priority: 2 })

  t.is(client.bases.size, 1, 'one tracker')
  const one = await first.db.getCoreRecord(base.local.key)
  t.is(one.priority, 1, 'first blind peer: default priority')
  t.alike(one.referrer, base.wakeupCapability.key, 'first blind peer: default referrer')
  const two = await second.db.getCoreRecord(base.local.key)
  t.is(two.priority, 2, 'second blind peer: its own priority')
  t.alike(two.referrer, referrer, 'second blind peer: its own referrer')
})

test('autobase - addAutobase with no blind peers does nothing', async (t) => {
  const { client, base } = await setupAutobase(t)

  await client.addAutobase(base, [])

  t.is(client.bases.size, 0, 'no tracker')
  t.is(client.stats.addAutobase, 0, 'no autobase')
})

test('autobase - closing the autobase rejects a pending add and removes it', async (t) => {
  const { client, base } = await setupAutobase(t)

  const adding = client.addAutobase(base, [crypto.keyPair().publicKey]) // unreachable
  await waitUntil(t, () => client.bases.size === 1, 'add is pending')

  await base.close()

  await t.exception(adding, /AUTOBASE_CLOSED/, 'pending add rejected')
  t.is(client.bases.size, 0, 'tracker removed')
  t.is(client.stats.autobaseTrackersCreated, 1, 'tracker created')
  t.is(client.stats.autobaseTrackersDestroyed, 1, 'tracker destroyed')
  t.is([...client.blindPeers.values()][0].bases.size, 0, 'entry removed')
})

test('autobase - addAutobase on a closed autobase throws', async (t) => {
  const { blindPeer, client, base } = await setupAutobase(t)
  await base.close()

  await t.exception(client.addAutobase(base, [blindPeer.publicKey]), /AUTOBASE_CLOSED/)
  t.is(client.bases.size, 0, 'no tracker')
})

test('autobase - close rejects a pending add', async (t) => {
  const { client, base } = await setupAutobase(t)

  const adding = client.addAutobase(base, [crypto.keyPair().publicKey]) // unreachable
  await waitUntil(t, () => client.bases.size === 1, 'add is pending')

  await client.close()

  await t.exception(adding, /BLIND_PEERING_CLOSED/, 'pending add rejected')
  t.is(client.bases.size, 0, 'trackers cleared')
})

test('autobase - addAutobase in flight when the connection drops is sent again on reconnect', async (t) => {
  const { blindPeer, client, base } = await setupAutobase(t)

  let dropped = false
  blindPeer.on('add-cores-received', (stream) => {
    if (dropped) return
    dropped = true
    stream.destroy()
  })

  await client.addAutobase(base, [blindPeer.publicKey])

  t.ok(dropped, 'first connection was dropped mid-request')
  t.is(getPeer(client, blindPeer).connects, 2, 'accepted on the second connection')
  t.is(client.stats.addCoresTx, 4, 'both batches sent again on the new connection')
  t.ok(await blindPeer.db.getCoreRecord(base.local.key), 'writer accepted')
})

test('autobase - autobase is sent again on reconnect after it was accepted', async (t) => {
  const { blindPeer, client, base } = await setupAutobase(t)

  await client.addAutobase(base, [blindPeer.publicKey])
  const rx = blindPeer.stats.addCoresRx

  await client.suspend()
  await client.resume()

  await waitUntil(t, () => blindPeer.stats.addCoresRx === rx + 2, 'both batches sent again')
})

test('autobase - a rate limited writer batch is retried on the same connection', async (t) => {
  // one add per referrer, refilled well before the first retry (1s)
  const perReferrerRateLimitParams = { capacity: 1, intervalMs: 500 }
  const { bootstrap, blindPeer, client, base } = await setupAutobase(t, {
    blindPeerOpts: { perReferrerRateLimitParams }
  })

  const referrer = b4a.alloc(32, 1)
  // same referrer, so the second writer batch is rate limited
  const holder2 = await setupAutobaseHolder(t, bootstrap)
  const base2 = holder2.base
  const client2 = createClient(t, holder2.swarm.dht, holder2.store)

  await Promise.all([
    client.addAutobase(base, [blindPeer.publicKey], { referrer }),
    client2.addAutobase(base2, [blindPeer.publicKey], { referrer })
  ])

  t.is(blindPeer.stats.referrerRateLimited, 1, 'one writer batch was rate limited')
  t.is(client.stats.addCoresTxRetries + client2.stats.addCoresTxRetries, 1, 'one retry')
  t.ok(await blindPeer.db.getCoreRecord(base.local.key), 'first writer accepted')
  t.ok(await blindPeer.db.getCoreRecord(base2.local.key), 'second writer accepted')
})

test('autobase - addAutobase while suspended stays pending and resolves after resume', async (t) => {
  const { blindPeer, client, base } = await setupAutobase(t, { clientOpts: { suspended: true } })

  let settled = false
  const adding = client.addAutobase(base, [blindPeer.publicKey]).finally(() => {
    settled = true
  })

  await sleep(500)
  t.is(settled, false, 'still pending while suspended')
  t.is(blindPeer.stats.addCoresRx, 0, 'nothing sent while suspended')

  await client.resume()
  await adding
  t.ok(await blindPeer.db.getCoreRecord(base.local.key), 'accepted after resume')
})

test('autobase - the blind peer is not collected while the autobase is tracked', async (t) => {
  const { blindPeer, client, base } = await setupAutobase(t, { clientOpts: { gcWait: 100 } })

  await client.addAutobase(base, [blindPeer.publicKey])
  await sleep(1000) // well past 3 gc ticks

  t.is(client.blindPeers.size, 1, 'not collected')

  await base.close()
  await waitUntil(t, () => client.blindPeers.size === 0, 'collected once the autobase closed')
})

function unique(keys) {
  return [...new Set(keys)].sort()
}

async function setupAutobase(t, { clientOpts = {}, blindPeerOpts = {}, autobaseOpts = {} } = {}) {
  const { bootstrap } = await getTestnet(t)
  const { blindPeer } = await initBlindPeer(t, bootstrap, blindPeerOpts)
  const { swarm, store, base } = await setupAutobaseHolder(t, bootstrap, null, autobaseOpts)
  const client = createClient(t, swarm.dht, store, clientOpts)
  return { bootstrap, blindPeer, swarm, store, base, client }
}

// indexer writers added to the indexer's autobase, each with one block
async function addWriters(t, bootstrap, indexer, amount) {
  const bases = []
  for (let i = 0; i < amount; i++) {
    const { swarm, base, store } = await setupAutobaseHolder(t, bootstrap, indexer.local.key)
    await swarm.flush()
    await Promise.all([
      once(base, 'is-indexer'),
      indexer.append({ add: b4a.toString(base.local.key, 'hex') })
    ])

    await base.append({ some: 'thing' })
    bases.push({ base, swarm, store })
  }
  return bases
}

// a non-indexer writer of the indexer's autobase, with a client using its wakeup protocol
async function getWakeupPeer(t, bootstrap, indexer) {
  const { store, swarm } = await setupPeer(t, bootstrap)

  const { base } = await loadAutobase(t, store, indexer.local.key, { addIndexers: false })
  swarm.join(base.discoveryKey)
  await Promise.all([
    indexer.append({ add: b4a.toString(base.local.key, 'hex') }),
    once(base, 'writable')
  ])

  await Promise.all([once(indexer, 'writer'), base.append('Message from a writer')])
  const client = createClient(t, swarm.dht, store, { ...batchOpts, wakeup: base.wakeupProtocol })

  return { client, base, store, swarm }
}

async function waitForCoresDownloaded(blindPeer, cores) {
  await Promise.all(
    cores.map(async ({ key, length }) => {
      const core = blindPeer.store.get({ key })
      await core.ready()
      while (core.contiguousLength < length) await once(core, 'download')
      await core.close()
    })
  )
  await blindPeer.flush()
}
