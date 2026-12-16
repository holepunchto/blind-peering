const test = require('brittle')
const os = require('os')
const promClient = require('bare-prom-client')
const Backoff = require('../lib/backoff.js')
const { setup, waitUntil, sleep } = require('./helpers/index.js')

test('basic - destroying the dht closes blind-peering', async (t) => {
  const { swarm, client } = await setup(t, { blindPeerAmount: 0 })

  await swarm.dht.destroy()

  t.ok(client.closing, 'closing')
  await client.closing
  t.ok(client.closed, 'closed')
})

test('basic - network change reconnects without waiting for the backoff', async (t) => {
  const { blindPeer, swarm, client, core } = await setup(t)

  await client.addCore(core, [blindPeer.publicKey])
  const peer = client.getBlindPeer(blindPeer.publicKey)

  // drop the connection, and make the reconnect wait a long time
  peer.backoff = new Backoff([60_000])
  peer.socket.destroy()
  await waitUntil(t, () => peer.connects === 2 && !peer.connected, 'waiting to reconnect')

  swarm.dht.emit('network-change')
  await waitUntil(t, () => peer.connected, 'reconnected', { timeout: 5000 })
  t.pass('reconnected before the backoff ran out')
})

test('basic - client sends handshake', async (t) => {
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

test('basic - client can opt out of connection metadata', async (t) => {
  t.plan(4)
  const { blindPeer, client, core } = await setup(t, {
    clientOpts: { client: { name: 'app', version: '3.2.1' }, skipConnectionMetadata: true }
  })

  blindPeer.on('add-core', (_, __, stream) => {
    const handshake = stream.userData.getLastChannel({ protocol: 'blind-peer' }).handshake
    t.is(handshake.blindPeeringVersion, null)
    t.is(handshake.clientName, null)
    t.is(handshake.clientVersion, null)
    t.is(handshake.osPlatform, null)
  })

  await client.addCore(core, [blindPeer.publicKey])
})

test('basic - no reconnect spam when the connection closes right after opening', async (t) => {
  const { blindPeer, client, core } = await setup(t)
  blindPeer.swarm.on('connection', (conn) => conn.destroy())

  client.addCoreBackground(core, [blindPeer.publicKey])
  await sleep(500)

  // 1 if the blind peer destroys the connection before it opens on our side, 2 if it opened and
  // the reconnect is now waiting on the backoff
  t.ok(client.getBlindPeer(blindPeer.publicKey).connects <= 2, 'did not reconnect spam')
})

test('basic - the backoff resets after staying connected', async (t) => {
  const { blindPeer, client, core } = await setup(t, { clientOpts: { backoffResetWait: 200 } })

  let first = true
  blindPeer.swarm.on('connection', (conn) => {
    if (first) conn.destroy()
    first = false
  })

  await client.addCore(core, [blindPeer.publicKey])

  const peer = client.getBlindPeer(blindPeer.publicKey)
  t.ok(peer.backoff.count > 0, 'not reset yet')

  // the second connection stays open, so the backoff resets after backoffResetWait
  await waitUntil(t, () => peer.backoff.count === 0, 'reset after staying connected', {
    timeout: 3000
  })
  t.pass('backoff reset')
})

test('basic - relayThrough opt passed through', async (t) => {
  t.plan(1)

  const relayThrough = () => {
    t.pass('It was relayed')
    return false
  }
  const { blindPeer, client, core } = await setup(t, { clientOpts: { relayThrough } })

  await client.addCore(core, [blindPeer.publicKey])
})

test('basic - registers all metrics', async (t) => {
  const { client } = await setup(t)
  client.registerMetrics(promClient)
  t.teardown(() => {
    promClient.register.clear()
  })

  client.stats.addCore = 1
  client.stats.addAutobase = 2
  client.stats.addAutobee = 3
  client.stats.sendNotification = 4
  client.stats.addCoresTx = 5
  client.stats.addCoresTxRetries = 6
  client.stats.notificationsTx = 7
  client.stats.coreTrackersCreated = 8
  client.stats.coreTrackersDestroyed = 9
  client.stats.autobaseTrackersCreated = 10
  client.stats.autobaseTrackersDestroyed = 11
  client.stats.autobeeTrackersCreated = 12
  client.stats.autobeeTrackersDestroyed = 13

  const metrics = await promClient.register.metrics()
  t.ok(metrics.includes('blind_peering_add_core 1\n'), 'add_core')
  t.ok(metrics.includes('blind_peering_add_autobase 2\n'), 'add_autobase')
  t.ok(metrics.includes('blind_peering_add_autobee 3\n'), 'add_autobee')
  t.ok(metrics.includes('blind_peering_send_notification 4\n'), 'send_notification')
  t.ok(metrics.includes('blind_peering_add_cores_tx 5\n'), 'add_cores_tx')
  t.ok(metrics.includes('blind_peering_add_cores_tx_retries 6\n'), 'add_cores_tx_retries')
  t.ok(metrics.includes('blind_peering_notifications_tx 7\n'), 'notifications_tx')
  t.ok(metrics.includes('blind_peering_core_trackers_created 8\n'), 'core_trackers_created')
  t.ok(metrics.includes('blind_peering_core_trackers_destroyed 9\n'), 'core_trackers_destroyed')
  t.ok(
    metrics.includes('blind_peering_autobase_trackers_created 10\n'),
    'autobase_trackers_created'
  )
  t.ok(
    metrics.includes('blind_peering_autobase_trackers_destroyed 11\n'),
    'autobase_trackers_destroyed'
  )
  t.ok(metrics.includes('blind_peering_autobee_trackers_created 12\n'), 'autobee_trackers_created')
  t.ok(
    metrics.includes('blind_peering_autobee_trackers_destroyed 13\n'),
    'autobee_trackers_destroyed'
  )
})
