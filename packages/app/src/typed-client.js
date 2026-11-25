const { Client, ClientPool } = require('@ajaymyth/client');
const { schema: { validateSchema } } = require('@ajaymyth/core');

function createTypedClient(clientOrUrl, options = {}) {
  const ownsClient = typeof clientOrUrl === 'string';
  const client = ownsClient
    ? new Client(clientOrUrl, options.clientOptions || {})
    : clientOrUrl;

  const contractMap = new Map();
  if (options.contract && Array.isArray(options.contract.routes)) {
    for (const r of options.contract.routes) {
      contractMap.set(r.name, r);
    }
  }

  const validateInput = Boolean(options.validateInput);
  const validateOutput = Boolean(options.validateOutput);

  async function callRoute(route, body = {}, reqOptions = {}) {
    const spec = contractMap.get(route);
    let payload = body;
    if (validateInput && spec?.inputSchema) {
      payload = validateSchema(spec.inputSchema, body, route);
    }
    const result = await client.request(route, payload, reqOptions);
    if (validateOutput && spec?.outputSchema) {
      return validateSchema(spec.outputSchema, result, route);
    }
    return result;
  }

  function streamRoute(route, body = {}, reqOptions = {}) {
    const spec = contractMap.get(route);
    let payload = body;
    if (validateInput && spec?.inputSchema) {
      payload = validateSchema(spec.inputSchema, body, route);
    }
    return client.stream(route, payload, reqOptions);
  }

  function makeProxy(segments = []) {
    const fn = function () {};
    return new Proxy(fn, {
      get(_target, prop) {
        if (typeof prop !== 'string') return undefined;
        if (segments.length === 0) {
          if (prop === '$client') return client;
          if (prop === '$pool') return client instanceof ClientPool ? client : null;
          if (prop === '$connect') return () => client.connect();
          if (prop === '$disconnect') return () => client.disconnect();
          if (prop === '$call') return callRoute;
          if (prop === '$stream') return streamRoute;
          if (prop === '$subscribe') return (topic, handler) => client.subscribe(topic, handler);
          if (prop === '$unsubscribe') return (topic) => client.unsubscribe(topic);
          if (prop === '$publish') return (topic, data) => client.publish(topic, data);
          if (prop === '$contract') return options.contract || null;
        }
        if (prop === 'then' && segments.length === 0) return undefined;
        return makeProxy([...segments, prop]);
      },
      apply(_target, _thisArg, args) {
        const route = segments.join('/');
        const [body = {}, reqOptions = {}] = args;
        const spec = contractMap.get(route);
        if (spec?.streaming || reqOptions.stream) {
          return streamRoute(route, body, reqOptions);
        }
        return callRoute(route, body, reqOptions);
      },
    });
  }

  return makeProxy([]);
}

module.exports = { createTypedClient };
