const test = require('brittle')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const HyperDHTAddress = require('hyperdht-address')
const blindPush = require('blind-push')
const { once } = require('events')
const {
  setup,
  getTestnet,
  setupPushGateway,
  initBlindPeer,
  setupPeer,
  createClient,
  assertUntilIs,
  sleep,
  waitUntil,
  waitUntilStoredOn
} = require('./helpers')

test('notifications - a notification reaches the push gateway and verifies against the core', async (t) => {
  const { blindPeer, sentMessages, core, client } = await setupNotifications(t)

  const upgrade = { start: 0, length: 1 }
  const [, response] = await Promise.all([
    once(blindPeer, 'notification-sent'),
    client.sendNotification(core, [blindPeer.publicKey], { extra: b4a.from('extra'), upgrade })
  ])

  t.is(sentMessages.length, 1, 'gateway received one forwarded push')
  t.is(response.length, core.length, 'returns the blind peer response')

  const rawPayload = b4a.from(sentMessages[0].android.data.payload, 'base64')
  const notification = blindPush.decode(rawPayload)
  t.alike(notification.discoveryKey, core.discoveryKey, 'room discovery key forwarded')

  const result = await blindPush.readNotification(
    core.state.storage.store,
    core.key,
    notification.payload
  )
  t.ok(result, 'forwarded payload verifies')
  t.alike(result.extra, b4a.from('extra'), 'extra')
  t.alike(result.result.key, core.key, 'targets the sender core')
  t.is(result.result.block.index, core.length - 1, 'contains the latest block')
  t.is(result.result.proof.upgrade.length, upgrade.length, 'contains the given upgrade length')
})

test('notifications - a peer that never added the core sends a notification the blind peer is behind on', async (t) => {
  const { bootstrap, blindPeer, sentMessages, swarm, core, client } = await setupNotifications(t)
  await waitUntilStoredOn(t, [blindPeer], core)
  await client.close()
  await swarm.listen()

  await core.append('block 2')

  // needs both sides to have a passive corestore, otherwise this side will
  // set up hypercore replication for the core always
  const { swarm: swarm2, store: store2 } = await setupPeer(t, bootstrap, {
    storeOpts: { active: false }
  })
  const copy = store2.get({ key: core.key })
  await copy.ready() // for passive stores, core needs to be ready before joining
  swarm2.joinPeer(swarm.keyPair.publicKey)
  await copy.get(2)

  const blindPeerCopy = blindPeer.store.get({ key: core.key })
  await blindPeerCopy.ready()
  t.is(blindPeerCopy.contiguousLength, 2, 'sanity: blind peer has 2 blocks')

  const client2 = createClient(t, swarm2.dht, store2)
  const [, response] = await Promise.all([
    once(blindPeer, 'notification-sent'),
    client2.sendNotification(copy, [blindPeer.publicKey])
  ])

  t.is(blindPeerCopy.contiguousLength, 3, 'blind peer has 3 blocks')
  t.is(sentMessages.length, 1, 'gateway received one forwarded push')
  t.is(response.length, 3, 'blind peer responded with length 3')
})

test('notifications - sendNotification sends the notification to the blind peer', async (t) => {
  const { blindPeer, sentMessages, core, client } = await setupNotifications(t)

  const [[request], response] = await Promise.all([
    once(blindPeer, 'notification-sent'),
    client.sendNotification(core, [blindPeer.publicKey], { extra: b4a.from('extra') })
  ])

  t.is(sentMessages.length, 1, 'gateway received one forwarded push')
  t.is(response.length, core.length, 'returns the blind peer response')
  t.alike(request.block.key, core.key, 'block key')
  t.is(request.block.index, core.length - 1, 'defaults to the latest block')
  t.alike(request.destination.key, core.key, 'room key defaults to the core key')
  t.alike(request.destination.discoveryKey, core.discoveryKey, 'room discovery key')
  t.alike(request.extra, b4a.from('extra'), 'extra')
  t.is(client.stats.sendNotification, 1, 'sendNotification stat')
  t.is(client.stats.notificationsTx, 1, 'notificationsTx stat')
  t.is(blindPeer.stats.notificationsRx, 1, 'blind-peer notification rx stat')
  t.is(blindPeer.stats.notificationsSent, 1, 'blind-peer notification sent stat')
})

test('notifications - sendNotification sends the given room, index and upgrade', async (t) => {
  const { blindPeer, sentMessages, core, client } = await setupNotifications(t)
  const roomKey = crypto.randomBytes(32)

  const [[request]] = await Promise.all([
    once(blindPeer, 'notification-sent'),
    client.sendNotification(core, [blindPeer.publicKey], {
      roomKey,
      index: 0,
      upgrade: { start: 0, length: 1 },
      appId: 'app'
    })
  ])

  t.alike(request.destination.key, roomKey, 'room key')
  t.alike(request.destination.discoveryKey, crypto.discoveryKey(roomKey), 'room discovery key')
  t.is(request.block.index, 0, 'index')
  t.alike(request.block.upgrade, { start: 0, length: 1 }, 'upgrade')
  t.is(request.appId, 'app', 'app id')
  t.is(sentMessages.length, 1, 'gateway received one forwarded push')
})

test('notifications - sendNotification fails when no blind peer is reachable', async (t) => {
  const { blindPeer, core, client } = await setupNotifications(t)
  await blindPeer.close()

  const err = await client.sendNotification(core, [blindPeer.publicKey]).catch((e) => e)
  t.is(err.code, 'NOTIFICATION_FAILED', 'rejected')
  t.alike(
    err.cause.errors.map((e) => e.code),
    ['CONNECT_TIMEOUT'],
    'the cause holds the error of each blind peer'
  )
  t.ok(err.message.endsWith('(CONNECT_TIMEOUT)'), 'the message lists the error of each blind peer')
  t.is(client.stats.sendNotification, 1, 'sendNotification stat')
  t.is(client.stats.notificationsTx, 0, 'nothing sent')
})

test('notifications - sendNotification gets rate limited', async (t) => {
  const { blindPeer, core, client } = await setupNotifications(t, {
    notificationRateLimit: { capacity: 2, interval: 750, timeout: 1250 }
  })

  client.sendNotificationBackground(core, [blindPeer.publicKey])
  client.sendNotificationBackground(core, [blindPeer.publicKey])
  client.sendNotificationBackground(core, [blindPeer.publicKey])
  const lastSend = client.sendNotification(core, [blindPeer.publicKey])

  await assertUntilIs(t, () => client.stats.notificationsTx, 2, 'burst 2')
  await assertUntilIs(t, () => client.stats.notificationsTx, 3, 'send 1 for passed interval')

  await t.exception(lastSend, /NOTIFICATION_RATE_LIMITED/, 'throw for time out')
})

test('notifications - sendNotification falls back to the next blind peer when one fails', async (t) => {
  const { bootstrap } = await getTestnet(t)
  const { gateway, sentMessages } = await setupPushGateway(t, bootstrap)
  // rejects the unknown core after a second lookup, 5s later by default
  const { blindPeer: failing } = await initBlindPeer(t, bootstrap, {
    pushGatewayKeys: [gateway.publicKey],
    retryRecordLookupTimeout: 100
  })
  const { blindPeer: working } = await initBlindPeer(t, bootstrap, {
    pushGatewayKeys: [gateway.publicKey]
  })

  const { swarm, store } = await setupPeer(t, bootstrap)
  const core = store.get({ name: 'core' })
  await core.append(['block 0', 'block 1'])
  await core.setUserData('referrer', core.key)

  // the working blind peer knows the core, but we're not connected to it
  const initClient = createClient(t, swarm.dht, store)
  await initClient.addCore(core, [working.publicKey])
  await initClient.close()

  // connected to the failing one through another core, so it doesn't know this one
  // connected blind peers are tried first
  const other = store.get({ name: 'other' })
  await other.append('block 0')
  const client = createClient(t, swarm.dht, store)
  await client.addCore(other, [failing.publicKey])

  const response = await client.sendNotification(core, [failing.publicKey, working.publicKey])

  t.is(failing.stats.notificationsRx, 1, 'the failing blind peer was tried first')
  t.is(working.stats.notificationsSent, 1, 'the working blind peer sent it')
  t.is(response.length, core.length, 'returns the working blind peer response')
  t.is(client.stats.notificationsTx, 2, 'sent to both')
  t.is(sentMessages.length, 1, 'gateway received one forwarded push')
})

test('notifications - sendNotification failure holds the error of every blind peer', async (t) => {
  const { bootstrap } = await getTestnet(t)
  const { swarm, store } = await setupPeer(t, bootstrap)
  const core = store.get({ name: 'core' })
  await core.append('block 0')

  const client = createClient(t, swarm.dht, store, { suspended: true })
  const blindPeers = [crypto.keyPair().publicKey, crypto.keyPair().publicKey]

  const err = await client.sendNotification(core, blindPeers).catch((e) => e)
  t.is(err.code, 'NOTIFICATION_FAILED', 'rejected')
  t.alike(
    err.cause.errors.map((e) => e.code),
    ['NOT_CONNECTED', 'NOT_CONNECTED'],
    'one error per blind peer'
  )
  t.ok(
    err.message.endsWith('(NOT_CONNECTED, NOT_CONNECTED)'),
    'the message lists the error of each blind peer'
  )
})

test('notifications - sendNotification on a closed core sends nothing', async (t) => {
  const { blindPeer, core, client } = await setupNotifications(t)
  await core.close()

  const response = await client.sendNotification(core, [blindPeer.publicKey])

  t.alike(response, { length: 0 }, 'empty response')
  t.is(client.stats.notificationsTx, 0, 'nothing sent')
  t.is(blindPeer.stats.notificationsRx, 0, 'nothing received')
})

test('notifications - closing blind-peering during sendNotification returns an empty response', async (t) => {
  const { bootstrap } = await getTestnet(t)
  const { swarm, store } = await setupPeer(t, bootstrap)
  const core = store.get({ name: 'core' })
  await core.append('block 0')

  const client = createClient(t, swarm.dht, store)

  // unreachable, so it's still connecting when we close
  const sending = client.sendNotification(core, [crypto.keyPair().publicKey])
  await waitUntil(t, () => client.blindPeers.size === 1, 'connecting to the blind peer')

  await client.close()

  t.alike(await sending, { length: 0 }, 'empty response')
  t.is(client.stats.notificationsTx, 0, 'nothing sent')
})

test('notifications - a pending notification keeps the blind peer from being collected', async (t) => {
  const { bootstrap } = await getTestnet(t)

  // the gateway holds the push, so the notification stays pending
  let release = null
  const held = new Promise((resolve) => (release = resolve))
  const { gateway } = await setupPushGateway(t, bootstrap, { send: () => held })
  const { blindPeer } = await initBlindPeer(t, bootstrap, { pushGatewayKeys: [gateway.publicKey] })

  const { swarm, store } = await setupPeer(t, bootstrap)
  const core = store.get({ name: 'core' })
  await core.append(['block 0', 'block 1'])
  await core.setUserData('referrer', core.key)

  const initClient = createClient(t, swarm.dht, store)
  await initClient.addCore(core, [blindPeer.publicKey])
  await initClient.close()

  // nothing else is added, so the notification is the only reason to keep the blind peer
  const client = createClient(t, swarm.dht, store, { gcWait: 10 })
  const sending = client.sendNotification(core, [blindPeer.publicKey])
  await once(blindPeer, 'notification-rx')

  await sleep(200) // many gc ticks
  t.is(client.blindPeers.size, 1, 'not collected while the notification is pending')

  release()
  await sending
  await waitUntil(t, () => client.blindPeers.size === 0, 'collected once it was sent')
})

test('notifications - sendNotification to a HyperDHT address reuses the existing blind peer', async (t) => {
  const { bootstrap, blindPeer, core, client } = await setupNotifications(t)
  const peer = client.getBlindPeer(blindPeer.publicKey)

  await client.sendNotification(core, [HyperDHTAddress.encode(blindPeer.publicKey, bootstrap)])

  t.is(client.blindPeers.size, 1, 'no second blind peer')
  t.is(client.getBlindPeer(blindPeer.publicKey), peer, 'same blind peer')
  t.is(blindPeer.stats.notificationsSent, 1, 'sent')
})

test('notifications - sendNotification distributes requests across connected blind peers', async (t) => {
  const {
    bootstrap,
    gateway,
    blindPeer: blindPeer1,
    sentMessages,
    core,
    client
  } = await setupNotifications(t, { notificationRateLimit: null })
  const { blindPeer: blindPeer2 } = await initBlindPeer(t, bootstrap, {
    pushGatewayKeys: [gateway.publicKey]
  })
  await client.addCore(core, [blindPeer2.publicKey])

  t.is(client.blindPeers.size, 2, 'client has two blind peers')
  t.ok(
    Array.from(client.blindPeers.values()).every((peer) => peer.connected),
    'both blind peers are connected'
  )

  const promises = []
  for (let i = 0; i < 64; i++) {
    promises.push(client.sendNotification(core, [blindPeer1.publicKey, blindPeer2.publicKey]))
  }
  await Promise.all(promises)

  t.ok(blindPeer1.stats.notificationsSent > 0, 'first blind peer sent a notification')
  t.ok(blindPeer2.stats.notificationsSent > 0, 'second blind peer sent a notification')
  t.is(
    blindPeer1.stats.notificationsSent + blindPeer2.stats.notificationsSent,
    64,
    'each request used one blind peer'
  )
  t.is(sentMessages.length, 64, 'gateway received every notification')
  t.is(client.stats.notificationsTx, 64, 'client counted every notification')
})

test('notifications - send push notification falls back when a blind peer is unreachable', async (t) => {
  // the setup client adds the core to the blind peer, then a new client sends the notifications
  const {
    blindPeer,
    sentMessages,
    swarm,
    store,
    core,
    client: initClient
  } = await setupNotifications(t)
  await initClient.close()

  const deadKey = crypto.keyPair().publicKey
  const client = createClient(t, swarm.dht, store, { notificationRateLimit: null })

  t.is(sentMessages.length, 0, 'sanity check')

  // peers are tried in random order, so some requests hit the dead peer first and must fall back
  const total = 64
  const promises = []
  for (let i = 0; i < total; i++) {
    promises.push(client.sendNotification(core, [deadKey, blindPeer.publicKey]))
  }
  await Promise.all(promises)

  t.is(blindPeer.stats.notificationsSent, total, 'working blind peer sent every notification')
  t.is(sentMessages.length, total, 'gateway received every notification')
})

test('notifications - blind-peering handles not ready cores for push notifications', async (t) => {
  const { blindPeer, sentMessages, store, client } = await setupNotifications(t)

  {
    const core = store.get({ name: 'core' })
    await core.ready()
    await Promise.all([
      once(blindPeer, 'notification-sent'),
      client.sendNotification(core, [blindPeer.publicKey])
    ])
    t.is(sentMessages.length, 1, 'push gateway received the notification when core was ready')
  }

  {
    const core = store.get({ name: 'core' })
    await Promise.all([
      once(blindPeer, 'notification-sent'),
      client.sendNotification(core, [blindPeer.publicKey])
    ])
    t.is(sentMessages.length, 2, 'push gateway received the notification when core was not ready')
  }
})

test('notifications - sendNotification only creates the blind peers it tries', async (t) => {
  const { blindPeers, core, client } = await setup(t, { blindPeerAmount: 2 })
  await core.append('block 0')

  await client.sendNotification(core, [blindPeers[0].publicKey, blindPeers[1].publicKey])

  t.is(client.blindPeers.size, 1, 'only one blind peer')
})

// A blind peer forwarding to a push gateway, and a client with a core it already added there
async function setupNotifications(t, clientOpts) {
  const { bootstrap } = await getTestnet(t)
  const { gateway, sentMessages } = await setupPushGateway(t, bootstrap)
  const { blindPeer } = await initBlindPeer(t, bootstrap, { pushGatewayKeys: [gateway.publicKey] })

  const { swarm, store } = await setupPeer(t, bootstrap)
  const core = store.get({ name: 'core' })
  await core.append(['block 0', 'block 1'])
  await core.setUserData('referrer', core.key)

  const client = createClient(t, swarm.dht, store, clientOpts)
  await client.addCore(core, [blindPeer.publicKey])

  return { bootstrap, gateway, blindPeer, sentMessages, swarm, store, core, client }
}
