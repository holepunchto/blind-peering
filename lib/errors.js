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

  /** @param {Error[]} errors the error of each blind peer tried */
  static NOTIFICATION_FAILED(errors) {
    const reasons = errors.map((e) => e.code || e.message).join(', ')
    return new BlindPeeringError(
      `No blind peer accepted the notification (${reasons})`,
      'NOTIFICATION_FAILED',
      BlindPeeringError.NOTIFICATION_FAILED,
      { cause: new AggregateError(errors) }
    )
  }

  static NOTIFICATION_RATE_LIMITED(msg = 'Timed out waiting for the notification rate limit') {
    return new BlindPeeringError(
      msg,
      'NOTIFICATION_RATE_LIMITED',
      BlindPeeringError.NOTIFICATION_RATE_LIMITED
    )
  }

  static CONNECT_TIMEOUT(msg = 'Timed out connecting to the blind peer') {
    return new BlindPeeringError(msg, 'CONNECT_TIMEOUT', BlindPeeringError.CONNECT_TIMEOUT)
  }

  static REQUEST_TIMEOUT(msg = 'Request timed out') {
    return new BlindPeeringError(msg, 'REQUEST_TIMEOUT', BlindPeeringError.REQUEST_TIMEOUT)
  }

  static NOT_CONNECTED(msg = 'Could not connect to the blind peer') {
    return new BlindPeeringError(msg, 'NOT_CONNECTED', BlindPeeringError.NOT_CONNECTED)
  }

  static BLIND_PEERING_CLOSED(msg = 'BlindPeering closed') {
    return new BlindPeeringError(
      msg,
      'BLIND_PEERING_CLOSED',
      BlindPeeringError.BLIND_PEERING_CLOSED
    )
  }
}
