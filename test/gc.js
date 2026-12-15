const test = require('brittle')
const { setup, sleep, assertUntilOk, assertUntilIs } = require('./helpers')

test('gc - blind peer is gced once it has no cores', async (t) => {
  const { blindPeer, client, store, core } = await setup(t, { clientOpts: { gcWait: 10 } })
  const core2 = store.get({ name: 'core2' })

  await client.addCore(core, [blindPeer.publicKey])
  await client.addCore(core2, [blindPeer.publicKey])

  const peer = client.getBlindPeer(blindPeer.publicKey)
  t.is(peer.cores.size, 2, 'client has 2 cores (sanity check)')

  await core.close()
  await assertUntilIs(t, () => peer.cores.size, 1, 'client no longer has the first core')

  await sleep(200) // well past 3 gc ticks
  t.is(client.blindPeers.size, 1, 'not gced while it still has a core')

  await core2.close()
  await assertUntilIs(t, () => peer.cores.size, 0, 'client no longer has the second core')
  t.is(client.stats.coreTrackersDestroyed, 2, 'both trackers destroyed')

  await assertUntilIs(t, () => client.blindPeers.size, 0, 'gced once it has no cores')
  t.ok(peer.destroyed, 'peer destroyed')
})

test('gc - blind peer leaves gc when a core is added again', async (t) => {
  const { blindPeer, client, store, core } = await setup(t, { clientOpts: { gcWait: 10_000 } })

  await client.addCore(core, [blindPeer.publicKey])
  const peer = client.getBlindPeer(blindPeer.publicKey)

  await core.close()
  await assertUntilOk(t, () => client._gc.has(peer), 'peer entered gc after its core closed')

  await client.addCore(store.get({ name: 'core' }), [blindPeer.publicKey])
  t.absent(client._gc.has(peer), 'peer left gc')
  t.is(client._gcTimer, null, 'gc timer stopped')
  t.is(client.getBlindPeer(blindPeer.publicKey), peer, 'existing peer reused')
})

test('gc - no gc while suspended, gc resumes after resume', async (t) => {
  const { blindPeer, client, core } = await setup(t, { clientOpts: { gcWait: 10 } })

  await client.addCore(core, [blindPeer.publicKey])
  const peer = client.getBlindPeer(blindPeer.publicKey)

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
