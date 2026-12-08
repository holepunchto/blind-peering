const xorDistance = require('xor-distance')

/**
 * Picks the n entries whose keys are closest to key by XOR distance, spreading them across groups.
 * Sorts list in place.
 *
 * @param {Uint8Array} key
 * @param {Array<{ key: Uint8Array, group?: any }>} list
 * @param {number} n
 * @returns the n closest entries, closest first
 */
module.exports = function pickClosest(key, list, n) {
  if (!list || !list.length) return []

  if (n > list.length) n = list.length

  const usedGroups = new Set()

  for (let i = 0; i < n; i++) {
    let current = null
    for (let j = i; j < list.length; j++) {
      if (usedGroups.has(list[j].group)) continue
      const next = xorDistance(list[j].key, key)
      if (current && xorDistance.gt(next, current)) continue
      const tmp = list[i]
      list[i] = list[j]
      list[j] = tmp
      current = next
    }
    if (current === null) {
      // Every remaining peer is from a used group, clear so we keep balancing across groups
      usedGroups.clear()
      i--
      continue
    }
    if (list[i].group) usedGroups.add(list[i].group)
  }

  return list.slice(0, n)
}
