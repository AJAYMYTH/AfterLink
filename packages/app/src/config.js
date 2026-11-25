const { schema: { isZodSchema, validateSchema } } = require('@ajaymyth/core');

function coerceValue(raw, spec, key) {
  if (raw === undefined || raw === '') {
    if (spec.default !== undefined) {
      return typeof spec.default === 'function' ? spec.default() : spec.default;
    }
    if (spec.required) {
      throw new Error(`Missing required configuration key '${key}'`);
    }
    return undefined;
  }

  switch (spec.type) {
    case 'number':
    case 'integer': {
      const num = Number(raw);
      if (Number.isNaN(num)) {
        throw new Error(`Configuration '${key}' must be a valid number (got '${raw}')`);
      }
      if (spec.type === 'integer' && !Number.isInteger(num)) {
        throw new Error(`Configuration '${key}' must be an integer (got '${raw}')`);
      }
      if (spec.min !== undefined && num < spec.min) {
        throw new Error(`Configuration '${key}' must be >= ${spec.min}`);
      }
      if (spec.max !== undefined && num > spec.max) {
        throw new Error(`Configuration '${key}' must be <= ${spec.max}`);
      }
      return num;
    }
    case 'boolean': {
      if (typeof raw === 'boolean') return raw;
      const lowered = String(raw).trim().toLowerCase();
      if (['true', '1', 'yes', 'on'].includes(lowered)) return true;
      if (['false', '0', 'no', 'off'].includes(lowered)) return false;
      throw new Error(`Configuration '${key}' must be a boolean (got '${raw}')`);
    }
    case 'enum': {
      const val = String(raw);
      if (!Array.isArray(spec.values) || !spec.values.includes(val)) {
        throw new Error(`Configuration '${key}' must be one of [${(spec.values || []).join(', ')}]`);
      }
      return val;
    }
    case 'url': {
      try {
        new URL(String(raw));
        return String(raw);
      } catch {
        throw new Error(`Configuration '${key}' must be a valid URL`);
      }
    }
    case 'json': {
      if (typeof raw !== 'string') return raw;
      try {
        return JSON.parse(raw);
      } catch (err) {
        throw new Error(`Configuration '${key}' must be valid JSON: ${err.message}`);
      }
    }
    case 'string':
    default:
      return String(raw);
  }
}

function defineConfig(schema, env = process.env) {
  if (isZodSchema(schema)) {
    const parsed = validateSchema(schema, env, 'config');
    return Object.freeze({
      ...parsed,
      toSafeJSON() {
        const redacted = {};
        for (const [k, v] of Object.entries(parsed)) {
          redacted[k] = /secret|token|password|key/i.test(k) ? '[REDACTED]' : v;
        }
        return redacted;
      },
    });
  }

  const resolved = {};
  const secretKeys = new Set();

  for (const [key, specOrDefault] of Object.entries(schema || {})) {
    const spec = specOrDefault && typeof specOrDefault === 'object' && !Array.isArray(specOrDefault) && ('type' in specOrDefault || 'default' in specOrDefault || 'required' in specOrDefault || 'secret' in specOrDefault)
      ? specOrDefault
      : { type: typeof specOrDefault === 'number' ? 'number' : typeof specOrDefault === 'boolean' ? 'boolean' : 'string', default: specOrDefault };

    if (spec.secret) {
      secretKeys.add(key);
    }

    const envKey = spec.env || key;
    resolved[key] = coerceValue(env[envKey], spec, key);
  }

  Object.defineProperty(resolved, 'toSafeJSON', {
    enumerable: false,
    value() {
      const out = {};
      for (const [k, v] of Object.entries(resolved)) {
        out[k] = secretKeys.has(k) && v !== undefined ? '[REDACTED]' : v;
      }
      return out;
    },
  });

  return Object.freeze(resolved);
}

module.exports = { defineConfig };
