# Blind Peering

Client for interacting with [blind peers](https://github.com/holepunchto/blind-peer), sending RPC requests to keep hypercores, autobases and autobees available.

## Install

```
npm install blind-peering
```

## API

#### `const blindPeering = new BlindPeering(dht, store, opts)`

Create a new Blind Peering instance. `dht` is a HyperDHT instance and `store` is a Corestore instance.

`opts` include:

- `suspended`: whether to start in suspended state (default `false`)
- `wakeup`: a Wakeup object
- `notificationRateLimit`: `{ capacity: 10, interval: 1000, timeout: 10000 }` rate limit for `sendNotification`. Pass `null` to disable.
- `client`: `{ name, version }` optional identifier of the application using blind-peering, sent to blind peers in the connection handshake.
- `skipConnectionMetadata` if set to `true`, client does not include any non-essential metadata in the connection to the blind peer.
- `timeout`: default timeout in ms for `addCore`, `addAutobase` and `addAutobee` (default `0`, no timeout).

#### `await blindPeering.addCore(core, blindPeers, opts)`

Add a Hypercore to the given blind peers. `blindPeers` is a list of blind peer keys (public keys or HyperDHT addresses, as buffers). Resolves once the blind peers accepted the core.

`opts` include:

- `referrer`: key of a referrer hypercore to pass to the blind peer
- `priority`: integer indicating the priority to request. See Blind Peer for the possibilities
- `timeout`: ms to wait for the blind peers to accept, overriding the constructor `timeout`.

#### `blindPeering.addCoreBackground(core, blindPeers, opts)`

Same as `addCore`, but is sync (it runs in the background).

#### `await blindPeering.addAutobase(base, blindPeers, opts)`

Add an autobase to the given blind peers. `base` is an Autobase instance. Its writers and views are sent, and kept up to date as they change.

`opts` are the same as for `addCore`.

#### `blindPeering.addAutobaseBackground(base, blindPeers, opts)`

Same as `addAutobase`, but runs in the background.

#### `await blindPeering.addAutobee(bee, blindPeers, opts)`

Add an autobee to the given blind peers. `bee` is an Autobee instance. Its writers and views are sent, and kept up to date as they change.

`opts` are the same as for `addCore`.

#### `blindPeering.addAutobeeBackground(bee, blindPeers, opts)`

Same as `addAutobee`, but runs in the background.

#### `const { length } = await blindPeering.sendNotification(core, blindPeers, { roomKey = core.key, roomDiscoveryKey, index = core.length - 1, upgrade = null, extra, appId })`

Ask one of the given blind peers to create a `blind-push` notification for `core` and forward it to its configured push gateway. Connected blind peers are tried first, in random order, falling back to the next one on failure. Throws a `NOTIFICATION_FAILED` error if none succeed.

This requires that the blind peer already has the core or autobase attached for replication.

Returns `{ length }`, where `length` is the blind peer's core length when the notification proof was generated. This is the expected length of the receiver's core after it receives and applies the notification.

Save the returned length and pass it as `upgrade: { start: 0, length }` when sending the next notification. This lets the blind peer build a proof that the receiver can apply from its expected previous core length. Omitting `upgrade` requests a full upgrade. A returned length of `0` means no usable notification length is available.

#### `blindPeering.sendNotificationBackground(core, blindPeers, opts)`

Same as `sendNotification`, but runs in the background.

#### `const peer = blindPeering.getBlindPeer(address)`

Get the client-side blind peer for `address` (a HyperDHTAddress encoded buffer or a public key), or `undefined` if there is none.

#### `await blindPeering.suspend()`

Suspend all activity.

#### `await blindPeering.resume()`

Resume activity after having been suspended.

#### `await blindPeering.close()`

Close the blind peering instance.

#### `const keys = BlindPeering.pick(target, blindPeers, n)`

Optional helper to choose which blind peers to use. Picks the `n` blind peers closest to `target` by XOR distance, from different groups where possible.

`blindPeers` is a list of `{ key, group }`, where `group` is optional and indicates where the blind peer is hosted. Returns the picked keys, closest first.
