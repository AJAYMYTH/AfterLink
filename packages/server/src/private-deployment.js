const isNonEmptyString = (value) => typeof value === 'string' && value.trim().length > 0;
const isPositiveInteger = (value) => Number.isSafeInteger(value) && value > 0 && value <= 2_147_483_647;

function isRoleList(value) {
  return Array.isArray(value) && value.length > 0 && value.every(isNonEmptyString);
}

function validatePrivateDeployment(config) {
  const { auth, browser, compression, health, host, maxConnections, metrics, privateDeployment, rateLimit, requestTimeout, tls } = config;
  if (tls?.enabled !== true || tls.rejectUnauthorized === false ||
      (tls.minVersion && !['TLSv1.2', 'TLSv1.3'].includes(tls.minVersion))) {
    throw new TypeError('Private deployment requires TLS with verification and TLS 1.2 or newer');
  }
  if (!isNonEmptyString(host) || host === '0.0.0.0' || host === '::' || host === '::0') {
    throw new TypeError('Private deployment requires a specific bind address');
  }
  if (auth?.type !== 'jwt' || !isNonEmptyString(auth.secret) || Buffer.byteLength(auth.secret) < 32 ||
      !isNonEmptyString(auth.issuer) || !isNonEmptyString(auth.audience)) {
    throw new TypeError('Private deployment requires JWT issuer, audience, and a secret of at least 32 bytes');
  }
  if (browser?.enabled || compression?.enabled || health?.enabled !== false || metrics?.enabled) {
    throw new TypeError('Disable the browser bridge, compression, health, and metrics in private deployment');
  }
  if (!isPositiveInteger(maxConnections) || !isPositiveInteger(requestTimeout) ||
      rateLimit?.enabled !== true || !isPositiveInteger(rateLimit.requestsPerSecond) ||
      !isPositiveInteger(rateLimit.burstSize)) {
    throw new TypeError('Private deployment requires positive connection, timeout, and rate limits');
  }

  const topics = privateDeployment?.topics;
  if (!topics || Object.getPrototypeOf(topics) !== Object.prototype) {
    throw new TypeError('Private deployment requires a topic policy object');
  }
  return new Map(Object.entries(topics).map(([topic, roles]) => {
    if (!isNonEmptyString(topic) || !isRoleList(roles)) {
      throw new TypeError('Each protected topic requires one or more subscriber roles');
    }
    return [topic, [...roles]];
  }));
}

module.exports = { isRoleList, validatePrivateDeployment };
