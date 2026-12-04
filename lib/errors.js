module.exports = class BlindPeeringError extends Error {
  /**
   * @param {string} msg
   * @param {string} code
   * @param {Function} [fn] excluded from the stack trace
   * @param {{ cause?: unknown }} [opts]
   */
  constructor(msg, code, fn = BlindPeeringError, { cause } = {}) {
    super(`${code}: ${msg}`, { cause })
    this.code = code

    if (Error.captureStackTrace) Error.captureStackTrace(this, fn)
  }

  get name() {
    return 'BlindPeeringError'
  }

  static CORE_CLOSED(msg = 'Core closed') {
    return new BlindPeeringError(msg, 'CORE_CLOSED', BlindPeeringError.CORE_CLOSED)
  }

  static AUTOBASE_CLOSED(msg = 'Autobase closed') {
    return new BlindPeeringError(msg, 'AUTOBASE_CLOSED', BlindPeeringError.AUTOBASE_CLOSED)
  }

  static AUTOBEE_CLOSED(msg = 'Autobee closed') {
    return new BlindPeeringError(msg, 'AUTOBEE_CLOSED', BlindPeeringError.AUTOBEE_CLOSED)
  }

  static BLIND_PEERING_CLOSED(msg = 'BlindPeering closed') {
    return new BlindPeeringError(
      msg,
      'BLIND_PEERING_CLOSED',
      BlindPeeringError.BLIND_PEERING_CLOSED
    )
  }
}
