const test = require('brittle')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const { once } = require('events')
const {
  getTestnet,
  initBlindPeer,
  initBlindPeers,
  setupAutobaseHolder,
  createClient,
  getPeer,
  waitUntil,
  sleep
} = require('./helpers')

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
  const { bootstrap } = await getTestnet(t)
  const blindPeers = await initBlindPeers(t, bootstrap, 2)
  const { swarm, store, base } = await setupAutobaseHolder(t, bootstrap)
  const client = createClient(t, swarm.dht, store)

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
  const { bootstrap } = await getTestnet(t)
  const [first, second] = await initBlindPeers(t, bootstrap, 2)
  const { swarm, store, base } = await setupAutobaseHolder(t, bootstrap)
  const client = createClient(t, swarm.dht, store)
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

  const peer = getPeer(client, blindPeer)
  peer.socket.destroy()

  await waitUntil(t, () => peer.connects === 2 && peer.connected, 'reconnected')
  await waitUntil(t, () => blindPeer.stats.addCoresRx === rx + 2, 'both batches sent again')
  t.pass('re-sent')
})

test('autobase - a rate limited writer batch is retried on the same connection', async (t) => {
  // one add per referrer, refilled well before the first retry (1s)
  const perReferrerRateLimitParams = { capacity: 1, intervalMs: 500 }
  const { bootstrap } = await getTestnet(t)
  const { blindPeer } = await initBlindPeer(t, bootstrap, { perReferrerRateLimitParams })
  const { swarm, store, base } = await setupAutobaseHolder(t, bootstrap)
  const client = createClient(t, swarm.dht, store)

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
  const { blindPeer, client, base } = await setupAutobase(t, { suspended: true })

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

// Adding a writer also migrates the system core, and the re-send after the migration would send
// the new writer too. The test detaches that listener, so only the follow-up writer batch is left.
// The new writer is an indexer: autobase closes a non-indexer writer, dropping it from
// `activeWriters`, as soon as its blocks are applied, so it would usually be gone by the time the
// follow-up batch looks.
test('autobase - the follow-up writer batch sends writers added later', async (t) => {
  const { bootstrap } = await getTestnet(t)
  const { blindPeer } = await initBlindPeer(t, bootstrap)
  const { swarm, store, base } = await setupAutobaseHolder(t, bootstrap)
  const client = createClient(t, swarm.dht, store, { batchIdleWait: 250, batchMaxWait: 60_000 })

  await client.addAutobase(base, [blindPeer.publicKey])
  const tracker = client.bases.get(base)
  base.off('reboot', tracker._onreboot)
  const tx = client.stats.addCoresTx

  const { base: base2 } = await setupAutobaseHolder(t, bootstrap, base.key)
  await base.append({ add: b4a.toString(base2.local.key, 'hex') })

  await waitUntil(
    t,
    async () => !!(await blindPeer.db.getCoreRecord(base2.local.key)),
    'the new writer reaches the blind peer'
  )
  t.ok(tracker.flushedWriterBatch, 'sent by the follow-up writer batch')
  t.ok(client.stats.addCoresTx > tx, 'in a follow-up request')
})

// Adding an indexer migrates the system core. The follow-up writer batch is pushed out of the
// test's time frame, so only the re-send after the migration can deliver the new cores.
test('autobase - cores are re-sent after a migration', async (t) => {
  const { bootstrap } = await getTestnet(t)
  const { blindPeer } = await initBlindPeer(t, bootstrap)
  const { swarm, store, base } = await setupAutobaseHolder(t, bootstrap)
  const client = createClient(t, swarm.dht, store, {
    batchIdleWait: 60_000,
    batchMaxWait: 60_000
  })

  await client.addAutobase(base, [blindPeer.publicKey])

  const { base: base2 } = await setupAutobaseHolder(t, bootstrap, base.key)
  const migrated = once(base.core, 'migrate')
  await base.append({ add: b4a.toString(base2.local.key, 'hex') })
  await migrated

  await waitUntil(
    t,
    async () => {
      for (const view of base.views()) {
        if (!(await blindPeer.db.getCoreRecord(view.key))) return false
      }
      return !!(await blindPeer.db.getCoreRecord(base2.local.key))
    },
    'the new writer and the migrated views reach the blind peer'
  )
  t.pass('re-sent after the migration')
})

// TODO: test appends from a non-bootstrap writer after a reconnect. Autobase opens its cores passive
// (only the bootstrap writer, and writers that are behind, are set active), so this is the same
// situation as a passive core in addCore: if the blind peer is up to date on reconnect it won't
// activate, and the appends may never reach it. Autobase couples writer cores to the bootstrap and
// wakeup can pull them in, so it may still work. Unknown until tested. For now we keep v2's
// behaviour: autobase ignores `activated` and doesn't re-send on append.
// Probe: second writer adds the base to the blind peer, reconnect, that writer appends, check the
// blind peer's stored length.

test('autobase - the blind peer is not collected while the autobase is tracked', async (t) => {
  const { blindPeer, client, base } = await setupAutobase(t, { gcWait: 100 })

  await client.addAutobase(base, [blindPeer.publicKey])
  await sleep(1000) // well past 3 gc ticks

  t.is(client.blindPeers.size, 1, 'not collected')

  await base.close()
  await waitUntil(t, () => client.blindPeers.size === 0, 'collected once the autobase closed')
})

async function setupAutobase(t, clientOpts) {
  const { bootstrap } = await getTestnet(t)
  const { blindPeer } = await initBlindPeer(t, bootstrap)
  const { swarm, store, base } = await setupAutobaseHolder(t, bootstrap)
  const client = createClient(t, swarm.dht, store, clientOpts)
  return { bootstrap, blindPeer, swarm, store, base, client }
}
