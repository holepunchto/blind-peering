const test = require('brittle')
const b4a = require('b4a')
const {
  getTestnet,
  initBlindPeer,
  setupAutobeeHolder,
  createClient,
  sleep,
  waitUntil,
  waitUntilStoredOn,
  assertUntilIs,
  recordAddedKeys,
  unique
} = require('./helpers')
const { once } = require('events')

test('autobee - another peer reads an added autobee from the blind peer', async (t) => {
  const { bootstrap, blindPeer, swarm, bee, client } = await setupAutobee(t)

  await client.addAutobee(bee, [blindPeer.publicKey])
  await bee.append(JSON.stringify({ block: 2 }))
  await waitUntilStoredOn(t, [blindPeer], bee.local)
  await waitUntilStoredOn(t, [blindPeer], bee.bee.core)
  await waitUntilStoredOn(t, [blindPeer], bee.system.bee.core)

  await client.close()
  await bee.close()
  await swarm.destroy() // only the blind peer has the autobee now

  const { swarm: readerSwarm, bee: reader } = await setupAutobeeHolder(t, bootstrap, bee.key)
  await readerSwarm.flush()
  t.absent(await reader.view.get(b4a.from('latest')), 'no data before joining the blind peer')

  readerSwarm.joinPeer(blindPeer.publicKey)

  await assertUntilIs(
    t,
    async () => {
      const node = await reader.view.get(b4a.from('latest'))
      return node && JSON.parse(node.value).block
    },
    2,
    'read the autobee from the blind peer'
  )
})

test('autobee - client can use a blind-peer to add an autobee', async (t) => {
  const { blindPeer, client, bee } = await setupAutobee(t)
  const addedKeys = recordAddedKeys(blindPeer)

  await client.addAutobee(bee, [blindPeer.publicKey])

  // no await before checking, the cores must already be added when the add resolves
  t.alike(addedKeys.sort(), expectedKeys(bee), 'correct cores were added')

  t.is(client.stats.addAutobee, 1, 'one autobee')
  t.is(client.stats.addCoresTx, 2, 'writers message and views message')

  const writer = await blindPeer.db.getCoreRecord(bee.local.key)
  t.is(writer.priority, 1, 'default priority')
  t.alike(writer.referrer, bee.wakeupCapability.key, 'referrer defaults to the wakeup key')

  for (const key of [bee.bee.core.key, bee.system.bee.core.key]) {
    const view = await blindPeer.db.getCoreRecord(key)
    t.is(view.referrer, null, 'views have no referrer')
  }

  await sleep(500)
  t.alike(addedKeys.sort(), expectedKeys(bee), 'no further cores were added')
})

test('autobee - client can use a blind-peer to add an autobee (multiple writers)', async (t) => {
  const { bootstrap, blindPeer, client, bee } = await setupAutobee(t)

  // bee2 joins before bee1 is added to blind-peer
  const { bee: bee2 } = await setupAutobeeHolder(t, bootstrap, bee.key)
  await bee.append(JSON.stringify({ addWriter: bee2.local.id }))
  await sleep(500)
  // need to write something or the views() will be []
  await bee2.append(JSON.stringify({ block: 2 }))

  const addedKeys = recordAddedKeys(blindPeer)
  await client.addAutobee(bee, [blindPeer.publicKey])

  // bee3 joins after bee1 is added to blind-peer
  const { bee: bee3 } = await setupAutobeeHolder(t, bootstrap, bee.key)
  await bee.append(JSON.stringify({ addWriter: bee3.local.id }))
  await sleep(500)
  await bee3.append(JSON.stringify({ block: 3 }))
  await sleep(500)

  t.alike(addedKeys.sort(), expectedKeys(bee), 'correct cores were added')
})

test('autobee - client adds views if autobee was initially empty (no views)', async (t) => {
  const { blindPeer, client, bee } = await setupAutobee(t, { empty: true })
  const addedKeys = recordAddedKeys(blindPeer)

  // no views yet, so the add resolves once the writer is added
  await client.addAutobee(bee, [blindPeer.publicKey])
  t.alike(addedKeys, [b4a.toString(bee.local.key, 'hex')], 'only the writer was added')
  t.is(client.stats.addCoresTx, 1, 'writers message only')

  // the append creates the views, and the next bump sends them
  await bee.append(JSON.stringify({ block: 1 }))
  await waitUntil(t, () => addedKeys.length >= 3, 'the blind peer added the views')
  await sleep(500) // no further cores should get added

  t.alike(unique(addedKeys), expectedKeys(bee), 'correct cores were added')
})

test('autobee - client coalesces bumps before and after becoming trusted', async (t) => {
  const { blindPeer, client, bee } = await setupAutobee(t)

  let appendedCounter = 0
  let trusted = false
  bee.isLocalTrusted = () => Promise.resolve(trusted)

  const coresCalls = countCoresCalls()

  await client.addAutobee(bee, [blindPeer.publicKey])

  t.alike(coresCalls, { normal: 1, recursive: 0 }, 'initial normal call')

  emitAppended()
  emitAppended()
  emitAppended()
  await sleep(500)

  // 1 for first event, 1 for the coalesced events
  t.alike(coresCalls, { normal: 3, recursive: 0 }, 'untrusted triggers coalesced')

  trusted = true

  emitAppended()
  await sleep(500)

  // 1 normal call the first time, and first recursive call
  t.alike(coresCalls, { normal: 4, recursive: 1 }, 'switched to recursive once trusted')

  emitAppended()
  emitAppended()
  emitAppended()
  await sleep(500)

  // only recursive calls, 1 for first event, 1 for the coalesced events
  t.alike(coresCalls, { normal: 4, recursive: 3 }, 'trusted triggers coalesced')

  function emitAppended() {
    bee.emit('appended', [{ trusted: [{ key: b4a.alloc(32, appendedCounter++), length: 1 }] }])
  }

  function countCoresCalls() {
    const calls = { normal: 0, recursive: 0 }
    const cores = bee.cores.bind(bee)
    bee.cores = (opts = {}) => {
      calls[opts.recursive ? 'recursive' : 'normal']++
      return cores(opts)
    }
    return calls
  }
})

test('autobee - addAutobee on existing connection resolves only after adding cores', async (t) => {
  const { blindPeer, client, store, bee } = await setupAutobee(t)

  // add another core to same blindPeer so the connection is fully established
  await client.addCore(store.get({ name: 'core' }), [blindPeer.publicKey])
  const addedKeys = recordAddedKeys(blindPeer)

  await client.addAutobee(bee, [blindPeer.publicKey])

  t.alike(addedKeys.sort(), expectedKeys(bee), 'resolved after the cores were added')
})

test('autobee - bump is shared between multiple blind-peers', async (t) => {
  const { bootstrap, blindPeer, client, bee } = await setupAutobee(t, { empty: true })
  const { blindPeer: blindPeer2 } = await initBlindPeer(t, bootstrap)

  // to skip recursive call so the test is more focused
  bee.isLocalTrusted = () => Promise.resolve(false)

  let bumps = 0
  const cores = bee.cores.bind(bee)
  bee.cores = (opts) => {
    bumps++
    return cores(opts)
  }

  await client.addAutobee(bee, [blindPeer.publicKey, blindPeer2.publicKey])

  t.is(bumps, 1, 'bumped once, not per blind peer')
  t.is(client.stats.addCoresTx, 2, 'a writer batch to each, the bee has no views yet')
  t.ok(await blindPeer.db.getCoreRecord(bee.local.key), 'first blind peer has the writer')
  t.ok(await blindPeer2.db.getCoreRecord(bee.local.key), 'second blind peer has the writer')

  // a blind peer added later gets the cores from the existing bump
  const { blindPeer: blindPeer3 } = await initBlindPeer(t, bootstrap)

  await client.addAutobee(bee, [blindPeer3.publicKey])

  t.is(bumps, 1, 'no bump for a blind peer added later')
  t.is(client.stats.addCoresTx, 3, 'a writer batch for third blind peer')
  t.ok(await blindPeer3.db.getCoreRecord(bee.local.key), 'third blind peer has the writer')

  await bee.append(JSON.stringify({ block: 1 }))

  await waitUntil(
    t,
    async () => {
      if (!(await blindPeer.db.getCoreRecord(bee.bee.core.key))) return false
      if (!(await blindPeer2.db.getCoreRecord(bee.bee.core.key))) return false
      if (!(await blindPeer3.db.getCoreRecord(bee.bee.core.key))) return false
      return true
    },
    'every blind peer got the views'
  )
  t.is(bumps, 2, 'one bump sent the views to every blind peer')
  t.is(client.stats.addCoresTx, 9, 'a view+writer batch for every blind peer')
})

test('autobee - autobee is sent again on reconnect', async (t) => {
  const { blindPeer, client, bee } = await setupAutobee(t)

  await client.addAutobee(bee, [blindPeer.publicKey])
  const rx = blindPeer.stats.addCoresRx

  await client.suspend()
  await client.resume()

  await waitUntil(t, () => blindPeer.stats.addCoresRx === rx + 2, 'both batches sent again')
})

test('autobee - closing the autobee rejects a pending add', async (t) => {
  const { blindPeer, client, bee } = await setupAutobee(t)
  await blindPeer.close()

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

test('autobee - an anchor is sent with the next bump', async (t) => {
  const { blindPeer, client, bee } = await setupAutobee(t, { clientOpts: { batchIdleWait: 10 } })
  await client.addAutobee(bee, [blindPeer.publicKey])

  const [[anchor]] = await Promise.all([
    once(bee, 'anchor'),
    bee.append(JSON.stringify({ anchor: true }))
  ])

  await waitUntil(
    t,
    async () => !!(await blindPeer.db.getCoreRecord(anchor.key)),
    'blind peer has the anchor'
  )
})

test('autobee - a new local writer is sent right away', async (t) => {
  const { blindPeer, client, store, bee } = await setupAutobee(t, {
    clientOpts: { batchIdleWait: 1_000_000 }
  })
  await client.addAutobee(bee, [blindPeer.publicKey])

  const writer = store.get({ name: 'new-writer' })
  await writer.ready()
  await bee.setLocal(writer.key)

  await waitUntil(
    t,
    async () => !!(await blindPeer.db.getCoreRecord(writer.key)),
    'blind peer has the new writer'
  )
})

test('autobee - close clears the pending bump timer', async (t) => {
  const { blindPeer, client, bee } = await setupAutobee(t, {
    clientOpts: { batchIdleWait: 1_000_000 }
  })

  await client.addAutobee(bee, [blindPeer.publicKey])
  // only an anchor or a static writer queues a bump on the idle timer
  await Promise.all([once(bee, 'anchor'), bee.append(JSON.stringify({ anchor: true }))])
  await client.close()

  t.pass('unless the test hangs, this test passed')
})

test('autobee - closing blind-peering removes the autobee listeners', async (t) => {
  const { blindPeer, bee, client } = await setupAutobee(t)

  t.is(bee.listenerCount('close'), 0, 'bee 0 "close" listeners initially')
  t.is(bee.listenerCount('writer'), 0, 'bee 0 "writer" listeners initially')
  t.is(bee.listenerCount('anchor'), 0, 'bee 0 "anchor" listeners initially')
  t.is(bee.listenerCount('appended'), 0, 'bee 0 "appended" listeners initially')
  t.is(bee.listenerCount('rotate-local-writer'), 0, 'bee 0 "rotate" listeners initially')

  await client.addAutobee(bee, [blindPeer.publicKey])

  t.is(bee.listenerCount('close'), 1, 'bee 1 "close" listener after adding')
  t.is(bee.listenerCount('writer'), 1, 'bee 1 "writer" listener after adding')
  t.is(bee.listenerCount('anchor'), 1, 'bee 1 "anchor" listener after adding')
  t.is(bee.listenerCount('appended'), 1, 'bee 1 "appended" listener after adding')
  t.is(bee.listenerCount('rotate-local-writer'), 1, 'bee 1 "rotate" listener after adding')

  const peer = client.getBlindPeer(blindPeer.publicKey)
  await client.close()

  t.is(peer.destroyed, true, 'closing blind-peering destroyed the peer')
  t.is(bee.listenerCount('close'), 0, 'bee 0 "close" listeners after close')
  t.is(bee.listenerCount('writer'), 0, 'bee 0 "writer" listeners after close')
  t.is(bee.listenerCount('anchor'), 0, 'bee 0 "anchor" listeners after close')
  t.is(bee.listenerCount('appended'), 0, 'bee 0 "appended" listeners after close')
  t.is(bee.listenerCount('rotate-local-writer'), 0, 'bee 0 "rotate" listeners after close')
  t.is(peer.bees.size, 0, 'destroy clears the bees of the peer')
})

test('autobee - addAutobee rejects after the timeout and removes it', async (t) => {
  const { blindPeer, client, bee } = await setupAutobee(t)
  await blindPeer.close()

  await t.exception(
    client.addAutobee(bee, [blindPeer.publicKey], { timeout: 100 }),
    /REQUEST_TIMEOUT/
  )
  t.is(client.bees.size, 0, 'tracker removed')
  t.is(client.getBlindPeer(blindPeer.publicKey).bees.size, 0, 'entry removed')
})

async function setupAutobee(t, { clientOpts = {}, empty = false } = {}) {
  const { bootstrap } = await getTestnet(t)
  const { blindPeer } = await initBlindPeer(t, bootstrap)
  const { swarm, store, bee } = await setupAutobeeHolder(t, bootstrap)
  if (!empty) await bee.append(JSON.stringify({ block: 1 })) // a bee has no views until something is applied
  const client = createClient(t, swarm.dht, store, clientOpts)
  return { bootstrap, blindPeer, swarm, store, bee, client }
}

// the local writer, the view and the system view
function expectedKeys(bee) {
  return [bee.key, bee.bee.core.key, bee.system.bee.core.key]
    .map((key) => b4a.toString(key, 'hex'))
    .sort()
}
