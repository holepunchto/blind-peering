const setupTestnet = require('hyperdht/testnet')
const HyperDHT = require('hyperdht')
const Corestore = require('corestore')
const tmpDir = require('test-tmp')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const Client = require('../../index.js')
const Hyperswarm = require('hyperswarm')
const Autobase = require('autobase')
const Autobee = require('autobee')
const ProtomuxRPCRouter = require('protomux-rpc-router')
const BlindPushGateway = require('blind-push-gateway')
const BlindPeer = require('blind-peer')

let clientCounter = 0 // For clean teardown order

async function getTestnet(t) {
  const testnet = await setupTestnet()
  t.teardown(
    async () => {
      await testnet.destroy()
    },
    { order: Infinity }
  )

  return testnet
}

function createClient(t, dht, store, opts) {
  const client = new Client(dht, store, opts)
  t.teardown(async () => await client.close())
  return client
}

async function loadAutobase(
  t,
  store,
  autobaseBootstrap = null,
  { addIndexers = true, namespace = 'base', autobaseOpts = {} } = {}
) {
  const open = (store) => {
    return store.get('view', { valueEncoding: 'json' })
  }

  const apply = async (batch, view, base) => {
    for (const { value } of batch) {
      if (value.add) {
        const key = b4a.from(value.add, 'hex')
        await base.addWriter(key, { indexer: addIndexers })
        continue
      }

      await view.append(value)
    }
  }

  const base = new Autobase(store.namespace(namespace), autobaseBootstrap, {
    open,
    apply,
    valueEncoding: 'json',
    ackInterval: 10,
    ackThreshold: 0,
    ...autobaseOpts
  })
  await base.ready()
  t.teardown(
    async () => {
      if (!base.closing) await base.update()
      await base.close()
    },
    { order: -1 }
  )
  return { base }
}

async function loadAutobee(t, store, key = null) {
  async function apply(nodes, view, host) {
    for (const node of nodes) {
      const op = JSON.parse(node.value)

      if (op.addWriter) host.addWriter(op.addWriter)
      if (op.anchor) await host.createAnchor(node.key, node.length)

      const w = view.write()
      w.tryPut(Buffer.from('latest'), node.value)
      await w.flush()
    }
  }

  const bee = new Autobee(store.namespace('autobee'), key, {
    isTrusted: (key) => true,
    mostRecentTrusted: () => ({ key: bee.local.key, length: bee.local.length }),
    apply
  })
  t.teardown(async () => await bee.close())
  await bee.ready()

  return { bee }
}

async function initBlindPeer(t, bootstrap, opts = {}) {
  const blindPeer = new BlindPeer(await tmpDir(t), { bootstrap, ...opts })
  t.teardown(() => blindPeer.close(), { order: clientCounter++ })

  await blindPeer.listen()
  await blindPeer.swarm.flush()
  return { blindPeer }
}

async function initBlindPeers(t, bootstrap, amount) {
  const blindPeers = []

  for (let i = 0; i < amount; i++) {
    const { blindPeer } = await initBlindPeer(t, bootstrap)
    blindPeers.push(blindPeer)
  }

  return blindPeers
}

async function getBlindPeerStoredLength(blindPeer, key) {
  const [info] = await blindPeer.store.storage.getInfos([crypto.discoveryKey(key)])
  return info?.head?.length ?? 0
}

function waitUntilStoredOn(t, blindPeers, core, count = blindPeers.length) {
  return waitUntil(
    t,
    async () => {
      const lengths = await Promise.all(
        blindPeers.map((blindPeer) => getBlindPeerStoredLength(blindPeer, core.key))
      )
      return lengths.filter((length) => length === core.length).length === count
    },
    `the core is stored on ${count} blind peers`
  )
}

async function setupPushGateway(t, bootstrap, { send } = {}) {
  const sentMessages = []
  const dht = new HyperDHT({ bootstrap })
  const router = new ProtomuxRPCRouter()
  // push service stub to simulate real fcm send
  const pushServiceStub = {
    send: async (message) => {
      if (send) await send(message)
      sentMessages.push(message)
    }
  }
  const gateway = new BlindPushGateway(dht, router, pushServiceStub)

  t.teardown(
    async () => {
      await gateway.close()
      await dht.destroy()
    },
    { order: clientCounter++ }
  )

  await gateway.ready()

  return { gateway, sentMessages }
}

async function setupPeer(t, bootstrap) {
  const storage = await tmpDir(t)
  const swarm = new Hyperswarm({ bootstrap })
  const store = new Corestore(storage)

  const order = clientCounter++
  swarm.on('connection', (c) => {
    store.replicate(c)
    c.on('error', () => {})
  })
  t.teardown(
    async () => {
      await swarm.destroy()
      await store.close()
    },
    { order }
  )

  return { swarm, store }
}

async function setupAutobaseHolder(t, bootstrap, autobaseBootstrap = null, autobaseOpts = {}) {
  const { swarm, store } = await setupPeer(t, bootstrap)
  const { base } = await loadAutobase(t, store, autobaseBootstrap, { autobaseOpts })
  swarm.join(base.discoveryKey)

  return { swarm, store, base }
}

async function setupAutobeeHolder(t, bootstrap, key = null) {
  const { swarm, store } = await setupPeer(t, bootstrap)
  const { bee } = await loadAutobee(t, store, key)
  swarm.join(bee.discoveryKey)

  return { swarm, store, bee }
}

function sleep(delay = 1000) {
  return new Promise((resolve) => setTimeout(resolve, delay))
}

async function poll(condition, timeout) {
  const deadline = Date.now() + timeout
  while (!(await condition())) {
    if (Date.now() >= deadline) return false
    await sleep(10)
  }
  return true
}

async function waitUntil(t, condition, message, { timeout = 10_000 } = {}) {
  if (await poll(condition, timeout)) return true
  t.fail(`timed out waiting until ${message}`)
  return false
}

async function assertUntilOk(t, condition, message, { timeout = 10_000 } = {}) {
  const ok = await poll(condition, timeout)
  t.ok(ok, message)
  return ok
}

async function assertUntilIs(t, actual, expected, message, { timeout = 10_000 } = {}) {
  let value
  const ok = await poll(async () => (value = await actual()) === expected, timeout)
  t.is(value, expected, message)
  return ok
}

async function setup(
  t,
  { blindPeerOpts = {}, coreOpts = {}, clientOpts = {}, blindPeerAmount = 1 } = {}
) {
  const { bootstrap } = await getTestnet(t)

  const blindPeers = []
  for (let i = 0; i < blindPeerAmount; i++) {
    const { blindPeer } = await initBlindPeer(t, bootstrap, blindPeerOpts)
    blindPeers.push(blindPeer)
  }

  const { swarm, store } = await setupPeer(t, bootstrap)
  const core = store.get({ name: 'core', ...coreOpts })
  await core.ready()

  const client = createClient(t, swarm.dht, store, clientOpts)

  return { bootstrap, blindPeers, blindPeer: blindPeers[0], swarm, store, core, client }
}

// keys of the cores the blind peer adds from now on
function recordAddedKeys(blindPeer) {
  const addedKeys = []
  blindPeer.on('add-core', (record) => addedKeys.push(b4a.toString(record.key, 'hex')))
  return addedKeys
}

// the client side BlindPeer for a blind peer instance
function getPeer(client, blindPeer) {
  return client.blindPeers.get(b4a.toString(blindPeer.publicKey, 'hex'))
}

module.exports = {
  getTestnet,
  setup,
  setupPeer,
  createClient,
  initBlindPeer,
  initBlindPeers,
  setupPushGateway,
  loadAutobase,
  setupAutobaseHolder,
  setupAutobeeHolder,
  getBlindPeerStoredLength,
  getPeer,
  waitUntilStoredOn,
  sleep,
  waitUntil,
  assertUntilOk,
  assertUntilIs,
  recordAddedKeys
}
