const { AsyncLocalStorage } = require('async_hooks');
const crypto = require('crypto');
const http = require('http');
const https = require('https');

function randomHex(bytes) {
  return crypto.randomBytes(bytes).toString('hex');
}

function toOtlpAttributes(attributes) {
  return Object.entries(attributes || {})
    .filter(([, v]) => v !== undefined)
    .map(([key, value]) => {
      if (typeof value === 'number') {
        return Number.isInteger(value)
          ? { key, value: { intValue: String(value) } }
          : { key, value: { doubleValue: value } };
      }
      if (typeof value === 'boolean') {
        return { key, value: { boolValue: value } };
      }
      return { key, value: { stringValue: String(value) } };
    });
}

function spanKindToOtlp(kind) {
  switch (kind) {
    case 'SERVER': return 2;
    case 'CLIENT': return 3;
    case 'PRODUCER': return 4;
    case 'CONSUMER': return 5;
    case 'INTERNAL':
    default: return 1;
  }
}

/**
 * Custom Span implementation matching OpenTelemetry Span interface.
 */
class Span {
  constructor(name, attributes = {}, kind = 'INTERNAL', manager = null, context = {}) {
    this.name = name;
    this.kind = kind;
    this.traceId = context.traceId || randomHex(16);
    this.spanId = context.spanId || randomHex(8);
    this.parentSpanId = context.parentSpanId || null;
    this.startTime = Date.now();
    this.endTime = 0;
    this.duration = 0;
    this.attributes = { ...attributes };
    this.status = 'OK';
    this.children = [];
    this.manager = manager;
  }

  setAttribute(key, value) {
    this.attributes[key] = value;
    return this;
  }

  setStatus(status) {
    if (status === 'OK' || status === 'ERROR') {
      this.status = status;
    }
    return this;
  }

  end() {
    this.endTime = Date.now();
    this.duration = (this.endTime - this.startTime) / 1000;
    if (this.manager) {
      this.manager.exportSpan(this);
    }
  }
}

/**
 * TracingManager handles context propagation, sampling, and exporting.
 */
class TracingManager {
  constructor(config = {}) {
    this.config = {
      enabled: false,
      serviceName: 'afterlink-server',
      serviceVersion: require('../../package.json').version,
      exporter: { type: 'console', endpoint: '', headers: {} },
      sampleRate: 1.0,
      propagateContext: true,
      ...config,
    };
    this.storage = new AsyncLocalStorage();
    this.exportedSpans = [];
  }

  startSpan(name, attributes = {}, kind = 'INTERNAL') {
    if (!this.config.enabled) {
      return new Span(name, attributes, kind, null);
    }

    const sampled = Math.random() < this.config.sampleRate;
    if (!sampled) {
      return new Span(name, attributes, kind, null);
    }

    const parentSpan = this.getActiveSpan();
    const span = new Span(name, attributes, kind, this, {
      traceId: parentSpan ? parentSpan.traceId : randomHex(16),
      parentSpanId: parentSpan ? parentSpan.spanId : null,
    });

    if (parentSpan) {
      parentSpan.children.push(span);
    }

    return span;
  }

  runWithSpan(span, fn) {
    return this.storage.run(span, fn);
  }

  getActiveSpan() {
    return this.storage.getStore() || null;
  }

  getActiveTraceId() {
    const active = this.getActiveSpan();
    return active ? active.traceId : null;
  }

  exportSpan(span) {
    this.exportedSpans.push(span);
    if (this.exportedSpans.length > 5000) {
      this.exportedSpans.shift();
    }

    const exporterType = this.config.exporter?.type || 'console';
    if (exporterType === 'console') {
      const msg = `[AfterLink Trace] Span End: ${span.name} (${span.duration}s) traceId=${span.traceId} status=${span.status} attributes=${JSON.stringify(span.attributes)}`;
      console.log(msg);
    } else if (exporterType === 'otlp' && this.config.exporter?.endpoint) {
      this._sendOtlpSpan(span);
    }
  }

  _sendOtlpSpan(span) {
    try {
      const endpointUrl = new URL(this.config.exporter.endpoint);
      const transport = endpointUrl.protocol === 'https:' ? https : http;
      const body = JSON.stringify({
        resourceSpans: [
          {
            resource: {
              attributes: [
                { key: 'service.name', value: { stringValue: this.config.serviceName } },
                { key: 'service.version', value: { stringValue: this.config.serviceVersion } },
              ],
            },
            scopeSpans: [
              {
                scope: { name: 'afterlink.tracing', version: this.config.serviceVersion },
                spans: [
                  {
                    traceId: span.traceId,
                    spanId: span.spanId,
                    ...(span.parentSpanId ? { parentSpanId: span.parentSpanId } : {}),
                    name: span.name,
                    kind: spanKindToOtlp(span.kind),
                    startTimeUnixNano: String(span.startTime * 1000000),
                    endTimeUnixNano: String(span.endTime * 1000000),
                    attributes: toOtlpAttributes(span.attributes),
                    status: { code: span.status === 'ERROR' ? 2 : 1 },
                  },
                ],
              },
            ],
          },
        ],
      });

      const req = transport.request(
        {
          hostname: endpointUrl.hostname,
          port: endpointUrl.port || (endpointUrl.protocol === 'https:' ? 443 : 80),
          path: endpointUrl.pathname + endpointUrl.search,
          method: 'POST',
          timeout: 3000,
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body),
            ...(this.config.exporter.headers || {}),
          },
        },
        (res) => {
          res.resume();
        }
      );
      req.on('error', () => {
        // Never allow telemetry export errors to interrupt request flow
      });
      req.end(body);
    } catch {
      // Ignore invalid endpoint or export errors
    }
  }
}

module.exports = {
  Span,
  TracingManager,
};
