class PendingRequests {
  constructor(timeoutMs = 30000) {
    this.map = new Map();
    this.timeoutMs = timeoutMs;
  }

  add(id, resolve, reject, timeoutMs = this.timeoutMs) {
    let timeout = null;
    if (timeoutMs > 0) {
      timeout = setTimeout(() => {
        this.map.delete(id);
        reject(new Error(`Request ${id} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      if (timeout.unref) timeout.unref();
    }
    this.map.set(id, { resolve, reject, timeout });
  }

  resolve(id, payload) {
    const pending = this.map.get(id);
    if (!pending) return;
    if (pending.timeout) clearTimeout(pending.timeout);
    this.map.delete(id);
    pending.resolve(payload);
  }

  reject(id, error) {
    const pending = this.map.get(id);
    if (!pending) return;
    if (pending.timeout) clearTimeout(pending.timeout);
    this.map.delete(id);
    pending.reject(error);
  }

  clear(reason = new Error('Connection closed')) {
    for (const entry of this.map.values()) {
      if (entry.timeout) clearTimeout(entry.timeout);
      try {
        entry.reject(reason);
      } catch {
        // Ignore rejection errors during cleanup
      }
    }
    this.map.clear();
  }

  size() {
    return this.map.size;
  }
}

module.exports = PendingRequests;
