const LEVELS = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100,
};

const DEFAULT_REDACT_KEYS = new Set([
  'password',
  'passwd',
  'secret',
  'token',
  'jwt',
  'authorization',
  'auth',
  'apikey',
  'api_key',
  'privatekey',
  'private_key',
]);

function redactValue(value, redactSet, seen = new WeakSet()) {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Buffer.isBuffer(value)) {
    return `<Buffer ${value.length}B>`;
  }
  if (value instanceof Error) {
    return { name: value.name, message: value.message, code: value.code };
  }
  if (seen.has(value)) {
    return '[Circular]';
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, redactSet, seen));
  }

  const out = {};
  for (const [key, val] of Object.entries(value)) {
    if (redactSet.has(key.toLowerCase())) {
      out[key] = '[REDACTED]';
    } else {
      out[key] = redactValue(val, redactSet, seen);
    }
  }
  return out;
}

class StructuredLogger {
  constructor(options = {}) {
    this.level = options.level || 'info';
    this.format = options.format || (process.env.NODE_ENV === 'production' ? 'json' : 'pretty');
    this.service = options.service || 'afterlink';
    this.bindings = options.bindings ? { ...options.bindings } : {};
    this.redactKeys = new Set(
      (options.redact || Array.from(DEFAULT_REDACT_KEYS)).map((k) => String(k).toLowerCase())
    );
    this.sink = options.sink || ((level, line) => {
      if (level === 'error') {
        console.error(line);
      } else if (level === 'warn') {
        console.warn(line);
      } else {
        console.log(line);
      }
    });
  }

  child(bindings = {}) {
    return new StructuredLogger({
      level: this.level,
      format: this.format,
      service: this.service,
      bindings: { ...this.bindings, ...bindings },
      redact: Array.from(this.redactKeys),
      sink: this.sink,
    });
  }

  isLevelEnabled(level) {
    const threshold = LEVELS[this.level] ?? LEVELS.info;
    const current = LEVELS[level] ?? LEVELS.info;
    return current >= threshold;
  }

  log(level, message, meta = null) {
    if (!this.isLevelEnabled(level)) return;

    const mergedMeta = meta
      ? redactValue({ ...this.bindings, ...meta }, this.redactKeys)
      : redactValue(this.bindings, this.redactKeys);

    if (this.format === 'json') {
      const entry = {
        timestamp: new Date().toISOString(),
        level,
        service: this.service,
        message,
        ...(Object.keys(mergedMeta).length > 0 ? mergedMeta : {}),
      };
      this.sink(level, JSON.stringify(entry));
      return;
    }

    const prefix = `[AfterLink${this.service && this.service !== 'afterlink' ? `:${this.service}` : ''}]`;
    const metaKeys = Object.keys(mergedMeta);
    const metaStr = metaKeys.length > 0 ? ` ${JSON.stringify(mergedMeta)}` : '';
    const levelPrefix = level === 'info' ? '' : `${level.toUpperCase()} `;
    this.sink(level, `${prefix} ${levelPrefix}${message}${metaStr}`);
  }

  debug(message, meta) {
    this.log('debug', message, meta);
  }

  info(message, meta) {
    this.log('info', message, meta);
  }

  warn(message, meta) {
    this.log('warn', message, meta);
  }

  error(message, meta) {
    this.log('error', message, meta);
  }
}

function createLogger(options = {}) {
  if (options === false) {
    return new StructuredLogger({ level: 'silent' });
  }
  if (options instanceof StructuredLogger) {
    return options;
  }
  if (options && typeof options.info === 'function' && typeof options.error === 'function') {
    return options;
  }
  return new StructuredLogger(options === true ? {} : options);
}

module.exports = {
  StructuredLogger,
  createLogger,
  redactValue,
  LEVELS,
};
