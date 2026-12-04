const test = require('brittle')
const b4a = require('b4a')
const {
  getTestnet,
  initBlindPeer,
  setupAutobeeHolder,
  createClient,
  getPeer,
  waitUntil
} = require('./helpers')

test('addAutobee resolves once the listed cores are accepted', async (t) => {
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

test('addAutobee on an existing connection waits for the first listing', async (t) => {
  const { blindPeer, client, store, bee } = await setupAutobee(t)

  // already connected, so the add doesn't wait for a connection, only for the listing
  await client.addCore(store.get({ name: 'core' }), [blindPeer.publicKey])

  await client.addAutobee(bee, [blindPeer.publicKey])

  t.ok(await blindPeer.db.getCoreRecord(bee.local.key), 'resolved after the writer was accepted')
})

test('addAutobee to several blind peers lists the cores once', async (t) => {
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

test('autobee is sent again on reconnect', async (t) => {
  const { blindPeer, client, bee } = await setupAutobee(t)

  await client.addAutobee(bee, [blindPeer.publicKey])
  const rx = blindPeer.stats.addCoresRx

  getPeer(client, blindPeer).socket.destroy()

  await waitUntil(t, () => blindPeer.stats.addCoresRx === rx + 2, 'both batches sent again')
})

test('closing the autobee rejects a pending add', async (t) => {
  const { blindPeer, client, bee } = await setupAutobee(t)
  await blindPeer.close() // unreachable, so the add stays pending

  const adding = client.addAutobee(bee, [blindPeer.publicKey])
  await waitUntil(t, () => client.bees.size === 1, 'add is pending')

  await bee.close()

  await t.exception(adding, /AUTOBEE_CLOSED/, 'pending add rejected')
})

test('addAutobee on a closed autobee throws', async (t) => {
  const { blindPeer, client, bee } = await setupAutobee(t)
  await bee.close()

  await t.exception(client.addAutobee(bee, [blindPeer.publicKey]), /AUTOBEE_CLOSED/)
})

test('addAutobee sends the given referrer and priority', async (t) => {
  const { blindPeer, client, bee } = await setupAutobee(t)
  const referrer = b4a.alloc(32, 1)

  await client.addAutobee(bee, [blindPeer.publicKey], { referrer, priority: 2 })

  const writer = await blindPeer.db.getCoreRecord(bee.local.key)
  t.alike(writer.referrer, referrer, 'referrer sent')
  t.is(writer.priority, 2, 'priority sent')
})

async function setupAutobee(t, clientOpts) {
  const { bootstrap } = await getTestnet(t)
  const { blindPeer } = await initBlindPeer(t, bootstrap)
  const { swarm, store, bee } = await setupAutobeeHolder(t, bootstrap)
  await bee.append(b4a.from(JSON.stringify({}))) // a bee has no views until something is applied
  const client = createClient(t, swarm.dht, store, clientOpts)
  return { bootstrap, blindPeer, swarm, store, bee, client }
}
