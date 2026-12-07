const test = require('brittle')
const b4a = require('b4a')
const {
  getTestnet,
  initBlindPeer,
  setupAutobeeHolder,
  createClient,
  getPeer,
  sleep,
  waitUntil
} = require('./helpers')
const { once } = require('events')

test('autobee - addAutobee resolves once the listed cores are accepted', async (t) => {
  const { blindPeer, client, bee } = await setupAutobee(t)

  await client.addAutobee(bee, [blindPeer.publicKey])

  t.is(client.stats.addAutobee, 1, 'one autobee')
  t.is(client.stats.addAutobase, 0, 'not counted as an autobase')

  const writer = await blindPeer.db.getCoreRecord(bee.local.key)
  t.ok(writer, 'local writer accepted')
  t.is(writer.priority, 1, 'default priority')
  t.alike(writer.referrer, bee.wakeupCapability.key, 'referrer defaults to the wakeup key')

  const { views } = await bee.cores({ wait: true, all: true, local: true })
  t.is(views.length, 2, 'the bee has views (sanity check)')
  for (const key of views) {
    const record = await blindPeer.db.getCoreRecord(key)
    t.ok(record, 'view accepted')
    t.is(record.referrer, null, 'views have no referrer')
  }
})

test('autobee - addAutobee on an existing connection waits for the first listing', async (t) => {
  const { blindPeer, client, store, bee } = await setupAutobee(t)

  // already connected, so the add doesn't wait for a connection, only for the listing
  await client.addCore(store.get({ name: 'core' }), [blindPeer.publicKey])

  await client.addAutobee(bee, [blindPeer.publicKey])

  t.ok(await blindPeer.db.getCoreRecord(bee.local.key), 'resolved after the writer was accepted')
})

test('autobee - addAutobee to several blind peers lists the cores once', async (t) => {
  const { bootstrap } = await getTestnet(t)
  const { blindPeer } = await initBlindPeer(t, bootstrap)
  const { blindPeer: blindPeer2 } = await initBlindPeer(t, bootstrap)
  const { swarm, store, bee } = await setupAutobeeHolder(t, bootstrap)
  await bee.append(b4a.from(JSON.stringify({}))) // a bee has no views until something is applied
  const client = createClient(t, swarm.dht, store)

  // counts the listings, the expensive part that the blind peers share
  let listings = 0
  const cores = bee.cores.bind(bee)
  bee.cores = (opts) => {
    listings++
    return cores(opts)
  }

  await client.addAutobee(bee, [blindPeer.publicKey, blindPeer2.publicKey])

  // the local writer is trusted, so the first listing is followed by a recursive one
  t.is(listings, 2, 'listed once, not per blind peer')
  t.is(client.stats.addCoresTx, 4, 'a writer and a view batch to each')
  t.ok(await blindPeer.db.getCoreRecord(bee.local.key), 'first blind peer has the writer')
  t.ok(await blindPeer2.db.getCoreRecord(bee.local.key), 'second blind peer has the writer')
})

test('autobee - autobee is sent again on reconnect', async (t) => {
  const { blindPeer, client, bee } = await setupAutobee(t)

  await client.addAutobee(bee, [blindPeer.publicKey])
  const rx = blindPeer.stats.addCoresRx

  getPeer(client, blindPeer).socket.destroy()

  await waitUntil(t, () => blindPeer.stats.addCoresRx === rx + 2, 'both batches sent again')
})

test('autobee - closing the autobee rejects a pending add', async (t) => {
  const { blindPeer, client, bee } = await setupAutobee(t)
  await blindPeer.close() // unreachable, so the add stays pending

  const adding = client.addAutobee(bee, [blindPeer.publicKey])
  await waitUntil(t, () => client.bees.size === 1, 'add is pending')

  await bee.close()

  await t.exception(adding, /AUTOBEE_CLOSED/, 'pending add rejected')
  t.is(client.stats.autobeeTrackersCreated, 1, 'tracker created')
  t.is(client.stats.autobeeTrackersDestroyed, 1, 'tracker destroyed')
})

test('autobee - addAutobee on a closed autobee throws', async (t) => {
  const { blindPeer, client, bee } = await setupAutobee(t)
  await bee.close()

  await t.exception(client.addAutobee(bee, [blindPeer.publicKey]), /AUTOBEE_CLOSED/)
})

test('autobee - addAutobee sends the given referrer and priority', async (t) => {
  const { blindPeer, client, bee } = await setupAutobee(t)
  const referrer = b4a.alloc(32, 1)

  await client.addAutobee(bee, [blindPeer.publicKey], { referrer, priority: 2 })

  const writer = await blindPeer.db.getCoreRecord(bee.local.key)
  t.alike(writer.referrer, referrer, 'referrer sent')
  t.is(writer.priority, 2, 'priority sent')
})

test('autobee - an anchor is sent with the next listing', async (t) => {
  const { blindPeer, client, bee } = await setupAutobee(t, { batchIdleWait: 10 })
  await client.addAutobee(bee, [blindPeer.publicKey])

  const [[anchor]] = await Promise.all([
    once(bee, 'anchor'),
    bee.append(b4a.from(JSON.stringify({ anchor: true })))
  ])

  await waitUntil(
    t,
    async () => !!(await blindPeer.db.getCoreRecord(anchor.key)),
    'blind peer has the anchor'
  )
})

test('autobee - a new listing resends known cores with fresh lengths', async (t) => {
  const { blindPeer, client, bee } = await setupAutobee(t, { batchIdleWait: 10 })
  await client.addAutobee(bee, [blindPeer.publicKey])

  const lengths = []
  blindPeer.on('add-cores-received', (stream, request) => {
    for (const core of request.cores) {
      if (b4a.equals(core.key, bee.local.key)) lengths.push(core.length)
    }
  })

  // the anchor is new, so the listing is sent again
  await bee.append(b4a.from(JSON.stringify({ anchor: true })))
  const length = bee.local.length

  await waitUntil(t, () => lengths.length > 0, 'local writer sent again')
  t.is(lengths[0], length, 'with its current length')
})

test('autobee - a new trusted writer triggers a listing', async (t) => {
  const { bootstrap } = await getTestnet(t)
  const { blindPeer } = await initBlindPeer(t, bootstrap)

  let trusted = null
  const { swarm, store, bee } = await setupAutobeeHolder(t, bootstrap, {
    mostRecentTrusted: () => trusted
  })
  trusted = { key: bee.local.key, length: 1 }
  await bee.append(b4a.from(JSON.stringify({})))
  const client = createClient(t, swarm.dht, store)

  let listings = 0
  const cores = bee.cores.bind(bee)
  bee.cores = (opts) => {
    listings++
    return cores(opts)
  }

  await client.addAutobee(bee, [blindPeer.publicKey])

  // first trusted writer seen by the tracker
  let before = listings
  await bee.append(b4a.from(JSON.stringify({})))
  await waitUntil(t, () => listings > before, 'listed for the first trusted writer')

  before = listings
  await bee.append(b4a.from(JSON.stringify({})))
  await sleep(1000)
  t.is(listings, before, 'same trusted writer, no listing')

  trusted = { key: b4a.alloc(32, 1), length: 1 }
  await bee.append(b4a.from(JSON.stringify({})))
  await waitUntil(t, () => listings > before, 'listed for the new trusted writer')
})

test('autobee - listings are recursive once the local writer is trusted', async (t) => {
  const { blindPeer, client, bee } = await setupAutobee(t)

  const recursive = []
  const cores = bee.cores.bind(bee)
  bee.cores = (opts) => {
    recursive.push(opts.recursive)
    return cores(opts)
  }

  await client.addAutobee(bee, [blindPeer.publicKey])
  t.alike(recursive, [false, true], 'first listing followed by a recursive one')

  await bee.append(b4a.from(JSON.stringify({}))) // triggers another listing
  await waitUntil(t, () => recursive.length === 3, 'listed again')
  t.is(recursive[2], true, 'later listings are recursive only')
})

async function setupAutobee(t, clientOpts) {
  const { bootstrap } = await getTestnet(t)
  const { blindPeer } = await initBlindPeer(t, bootstrap)
  const { swarm, store, bee } = await setupAutobeeHolder(t, bootstrap)
  await bee.append(b4a.from(JSON.stringify({}))) // a bee has no views until something is applied
  const client = createClient(t, swarm.dht, store, clientOpts)
  return { bootstrap, blindPeer, swarm, store, bee, client }
}
