const test = require('brittle')
const b4a = require('b4a')
const HyperDHTAddress = require('hyperdht-address')
const { pick } = require('../index.js')

const key = (x) => b4a.alloc(32, x)

test('pick - picks the n closest, closest first', (t) => {
  const blindPeers = [{ key: key(5) }, { key: key(1) }, { key: key(3) }]

  t.alike(pick(key(0), blindPeers, 2), [key(1), key(3)], 'the two closest')
})

test('pick - n larger than the list picks all', (t) => {
  const blindPeers = [{ key: key(5) }, { key: key(1) }]

  t.alike(pick(key(0), blindPeers, 10), [key(1), key(5)], 'all, closest first')
})

test('pick - prefers a group that was not picked yet', (t) => {
  const blindPeers = [
    { key: key(1), group: 'a' },
    { key: key(2), group: 'a' },
    { key: key(3), group: 'b' }
  ]

  t.alike(pick(key(0), blindPeers, 2), [key(1), key(3)], 'one from each group')
})

test('pick - reuses groups once every group was picked', (t) => {
  const blindPeers = [
    { key: key(1), group: 'a' },
    { key: key(2), group: 'a' },
    { key: key(3), group: 'b' },
    { key: key(4), group: 'b' }
  ]

  t.alike(pick(key(0), blindPeers, 4), [key(1), key(3), key(2), key(4)], 'round robin')
})

test('pick - blind peers without a group are picked by distance only', (t) => {
  const blindPeers = [{ key: key(1), group: 'a' }, { key: key(2), group: 'a' }, { key: key(3) }]

  t.alike(pick(key(0), blindPeers, 3), [key(1), key(3), key(2)], 'ungrouped is not held back')
})

test('pick - picks by public key and returns HyperDHT addresses as given', (t) => {
  const nodes = [{ host: '127.0.0.1', port: 49737 }]
  const blindPeers = [
    { key: HyperDHTAddress.encode(key(5), nodes) },
    { key: key(1) },
    { key: HyperDHTAddress.encode(key(3), nodes) }
  ]

  t.alike(pick(key(0), blindPeers, 2), [blindPeers[1].key, blindPeers[2].key], 'the two closest')
})
