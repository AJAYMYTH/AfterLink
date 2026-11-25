const NON_RETRIABLE_CODES = new Set([
  'VALIDATION_ERROR',
  'AUTH_REQUIRED',
  'AUTH_FAILED',
  'AUTH_EXPIRED',
  'AUTH_INSUFFICIENT_PERMISSIONS',
  'ROUTE_NOT_FOUND',
  'MALFORMED_PAYLOAD',
]);

function isDefaultRetriable(err) {
  if (!err) return false;
  if (err.name === 'AbortError' || err.code === 'ABORT_ERR') return false;
  if (err.code && NON_RETRIABLE_CODES.has(err.code)) return false;
  if (err.code && (
    err.code === 'CONNECTION_TIMEOUT' ||
    err.code === 'CONNECTION_RESET' ||
    err.code === 'CONNECTION_REFUSED' ||
    err.code === 'ROUTE_TIMEOUT' ||
    err.code === 'SERVER_SHUTTING_DOWN' ||
    err.code === 'ECONNRESET' ||
    err.code === 'ETIMEDOUT' ||
    err.code === 'EPIPE'
  )) {
    return true;
  }
  const msg = String(err.message || '');
  return msg.includes('timed out') || msg.includes('Connection closed') || msg.includes('Not connected');
}

class CircuitBreaker {
  constructor(options = {}) {
    this.failureThreshold = options.failureThreshold ?? 5;
    this.resetTimeoutMs = options.resetTimeoutMs ?? 15000;
    this.halfOpenSuccessThreshold = options.halfOpenSuccessThreshold ?? 1;
    this.shouldTrip = options.shouldTrip || ((err) => isDefaultRetriable(err));
    this.onStateChange = options.onStateChange || null;

    this.state = 'CLOSED';
    this.failures = 0;
    this.halfOpenSuccesses = 0;
    this.nextAttemptAt = 0;
  }

  _transition(nextState) {
    if (this.state === nextState) return;
    const prev = this.state;
    this.state = nextState;
    if (this.onStateChange) {
      try {
        this.onStateChange({ from: prev, to: nextState, failures: this.failures });
      } catch {
        // Ignore callback errors
      }
    }
  }

  canAttempt() {
    if (this.state === 'CLOSED') return true;
    if (this.state === 'OPEN') {
      if (Date.now() >= this.nextAttemptAt) {
        this.halfOpenSuccesses = 0;
        this._transition('HALF_OPEN');
        return true;
      }
      return false;
    }
    return true;
  }

  recordSuccess() {
    if (this.state === 'HALF_OPEN') {
      this.halfOpenSuccesses++;
      if (this.halfOpenSuccesses >= this.halfOpenSuccessThreshold) {
        this.failures = 0;
        this._transition('CLOSED');
      }
    } else {
      this.failures = 0;
    }
  }

  recordFailure(err) {
    if (!this.shouldTrip(err)) return;
    this.failures++;
    if (this.state === 'HALF_OPEN' || this.failures >= this.failureThreshold) {
      this.nextAttemptAt = Date.now() + this.resetTimeoutMs;
      this._transition('OPEN');
    }
  }

  async execute(fn) {
    if (!this.canAttempt()) {
      const err = new Error('Circuit breaker is OPEN');
      err.code = 'CIRCUIT_OPEN';
      throw err;
    }
    try {
      const result = await fn();
      this.recordSuccess();
      return result;
    } catch (err) {
      this.recordFailure(err);
      throw err;
    }
  }

  getState() {
    return {
      state: this.state,
      failures: this.failures,
      nextAttemptAt: this.nextAttemptAt,
    };
  }

  reset() {
    this.failures = 0;
    this.halfOpenSuccesses = 0;
    this.nextAttemptAt = 0;
    this._transition('CLOSED');
  }
}

async function withRetry(fn, options = {}) {
  const attempts = Math.max(1, options.attempts ?? 1);
  const delayMs = options.delayMs ?? 100;
  const maxDelayMs = options.maxDelayMs ?? 2000;
  const retryOn = options.retryOn || isDefaultRetriable;
  const signal = options.signal || null;

  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (signal?.aborted) {
      const abortErr = new Error('Request aborted');
      abortErr.name = 'AbortError';
      abortErr.code = 'ABORT_ERR';
      throw abortErr;
    }

    try {
      return await fn(attempt);
    } catch (err) {
      lastError = err;
      if (attempt >= attempts || !retryOn(err, attempt)) {
        throw err;
      }
      const backoff = Math.min(delayMs * Math.pow(2, attempt - 1), maxDelayMs);
      const jitter = Math.random() * backoff * 0.25;
      await sleepWithSignal(backoff + jitter, signal);
    }
  }
  throw lastError;
}

function sleepWithSignal(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const abortErr = new Error('Request aborted');
      abortErr.name = 'AbortError';
      abortErr.code = 'ABORT_ERR';
      return reject(abortErr);
    }

    const onAbort = () => {
      clearTimeout(timer);
      const abortErr = new Error('Request aborted');
      abortErr.name = 'AbortError';
      abortErr.code = 'ABORT_ERR';
      reject(abortErr);
    };

    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (timer.unref) timer.unref();

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

module.exports = {
  CircuitBreaker,
  withRetry,
  isDefaultRetriable,
};
