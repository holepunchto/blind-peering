const test = require('brittle')
const { setup, getPeer, sleep, assertUntilOk, assertUntilIs } = require('./helpers')

test('gc - blind peer is gced once it has no cores', async (t) => {
  const { blindPeer, client, core } = await setup(t, { clientOpts: { gcWait: 10 } })

  await client.addCore(core, [blindPeer.publicKey])
  await client.addCore(core, [blindPeer.publicKey])
  t.is(client.stats.coreTrackersCreated, 1, 'one tracker for the core')

  const peer = getPeer(client, blindPeer)
  t.is(client.blindPeers.size, 1, 'not yet gced (sanity check)')
  t.is(peer.cores.size, 1, 'client has 1 core (sanity check)')
  t.absent(client._gc.has(peer), 'not a gc candidate while it has a core')

  await core.close()
  await assertUntilIs(t, () => peer.cores.size, 0, 'client no longer has the core')
  t.is(client.stats.coreTrackersDestroyed, 1, 'its tracker is destroyed')

  await assertUntilIs(t, () => client.blindPeers.size, 0, 'gced after sufficient gc ticks')
  t.ok(peer.destroyed, 'peer destroyed')
  t.is(client._gcTimer, null, 'gc timer stopped once nothing is left to gc')
})

test('gc - blind peer leaves gc when a core is added again', async (t) => {
  const { blindPeer, client, store, core } = await setup(t, { clientOpts: { gcWait: 10_000 } })

  await client.addCore(core, [blindPeer.publicKey])
  const peer = getPeer(client, blindPeer)

  await core.close()
  await assertUntilOk(t, () => client._gc.has(peer), 'peer entered gc after its core closed')

  await client.addCore(store.get({ name: 'core' }), [blindPeer.publicKey])
  t.absent(client._gc.has(peer), 'peer left gc')
  t.is(client._gcTimer, null, 'gc timer stopped')
  t.is(getPeer(client, blindPeer), peer, 'existing peer reused')
})

test('gc - no gc while suspended, gc resumes after resume', async (t) => {
  const { blindPeer, client, core } = await setup(t, { clientOpts: { gcWait: 10 } })

  await client.addCore(core, [blindPeer.publicKey])
  const peer = getPeer(client, blindPeer)

  await client.suspend()
  await core.close()
  await assertUntilOk(t, () => client._gc.has(peer), 'peer is a gc candidate')
  t.is(client._gcTimer, null, 'gc timer not started while suspended')

  await sleep(200)
  t.is(client.blindPeers.size, 1, 'not gced while suspended')

  await client.resume()
  await assertUntilIs(t, () => client.blindPeers.size, 0, 'gced after resume')
})

test('gc - close stops gc and resume does not restart it', async (t) => {
  const { blindPeer, client, core } = await setup(t, { clientOpts: { gcWait: 10_000 } })

  await client.addCore(core, [blindPeer.publicKey])

  await core.close()
  await assertUntilOk(t, () => client._gcTimer, 'gc timer running (sanity check)')

  await client.close()
  t.is(client._gcTimer, null, 'gc timer stopped on close')

  await client.resume()
  t.is(client._gcTimer, null, 'gc timer not restarted after close')
})
