import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { SignJWT } from 'jose';
import { Server, generateDevCerts } from '../src';
import Client from '../../client/src/Client';

describe('private Node deployment', () => {
  const secret = randomBytes(32).toString('base64url');
  const issuer = 'afterlink-test';
  const audience = 'test-worker';
  const clients = [];
  let certs;
  let server;

  beforeAll(async () => {
    certs = await generateDevCerts({ commonName: 'localhost' });
  });

  afterEach(async () => {
    await Promise.all(clients.splice(0).map((client) => client.disconnect()));
    if (server) await server.close({ force: true });
    server = null;
  });

  function token(roles, expires = '2m') {
    return new SignJWT({ roles })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuer(issuer)
      .setAudience(audience)
      .setSubject('test-api')
      .setIssuedAt()
      .setExpirationTime(expires)
      .sign(Buffer.from(secret));
  }

  function createServer(options = {}) {
    return new Server({
      port: 0,
      tls: { enabled: true, ...certs },
      auth: { type: 'jwt', secret, issuer, audience },
      privateDeployment: { topics: { 'job.completed': ['job-api'] } },
      logger: false,
      ...options,
    });
  }

  function client(auth, tls = { ca: certs.cert }) {
    const connection = new Client(`afterlinks://127.0.0.1:${server.transport.address().port}`, { auth, tls });
    clients.push(connection);
    return connection;
  }

  async function start() {
    server = createServer();
    server.on('job.submit', (req, res) => {
      const { jobId } = req.body;
      res.send({ jobId, status: 'accepted' });
      server.publish('job.completed', { jobId, status: 'done' });
    }, {
      type: 'object',
      properties: { jobId: { type: 'string' } },
      required: ['jobId'],
    }, { roles: ['job-api'] });
    await server.listen();
  }

  it('requires TLS, explicit roles, and a non-wildcard listener', () => {
    expect(() => createServer({ tls: undefined })).toThrow(/requires TLS/);
    expect(() => createServer({ host: '0.0.0.0' })).toThrow(/specific bind address/);
    expect(() => createServer({ auth: undefined })).toThrow(/requires JWT/);
    expect(() => createServer({ browser: { enabled: true } })).toThrow(/browser/);
    const protectedServer = createServer();
    expect(() => protectedServer.on('ping', () => ({}))).toThrow(/caller roles/);
    expect(() => protectedServer.publish('unlisted', {})).toThrow(/Declare/);
  });

  it('accepts a trusted job request and delivers a server event to its subscriber', async () => {
    await start();
    expect(server.transport.address().address).toBe('127.0.0.1');
    const api = client(await token(['job-api']));
    await api.connect();
    let receive;
    const event = new Promise((resolve) => { receive = resolve; });
    await api.subscribe('job.completed', receive);
    await expect(api.request('job.submit', { jobId: 'one' })).resolves.toEqual({ jobId: 'one', status: 'accepted' });
    await expect(event).resolves.toEqual({ jobId: 'one', status: 'done' });
    expect(server.router.getSubscribers('job.completed')).toBe(1);
    const closedAtServer = once([...server.connections][0].socket, 'close');
    await api.disconnect();
    await closedAtServer;
    expect(server.router.getSubscribers('job.completed')).toBe(0);
  });

  it('requires a trusted TLS certificate and current identity before granting permissions', async () => {
    await start();
    const auth = await token(['job-api']);
    await expect(client(auth, {}).connect()).rejects.toMatchObject({ code: 'TLS_CERT_INVALID' });
    await expect(client(undefined).connect()).rejects.toMatchObject({ code: 'AUTH_FAILED' });

    const otherService = client(await token(['other-service']));
    await otherService.connect();
    await expect(otherService.request('job.submit', { jobId: 'one' })).rejects.toMatchObject({
      code: 'AUTH_INSUFFICIENT_PERMISSIONS',
    });
    await expect(otherService.subscribe('job.completed', () => {})).rejects.toMatchObject({
      code: 'AUTH_INSUFFICIENT_PERMISSIONS',
    });
    expect(server.router.getSubscribers('job.completed')).toBe(0);
  });

  it('delivers completion events only through the job server', async () => {
    await start();
    const api = client(await token(['job-api']));
    const publisher = client(await token(['job-api']));
    await Promise.all([api.connect(), publisher.connect()]);

    const events = [];
    let receive;
    const event = new Promise((resolve) => { receive = resolve; });
    await api.subscribe('job.completed', (message) => {
      events.push(message.jobId);
      if (message.jobId === 'server-job') receive(message);
    });
    publisher.publish('job.completed', { jobId: 'client-job' });
    await publisher.request('job.submit', { jobId: 'server-job' });
    await event;
    expect(events).toEqual(['server-job']);
  });

  it('ends subscriptions on expiry and allows an acknowledged subscription with a fresh identity', async () => {
    await start();
    const api = client(await token(['job-api'], '3s'));
    await api.connect();
    const closed = once(api.socket, 'close');
    const closedAtServer = once([...server.connections][0].socket, 'close');
    await api.subscribe('job.completed', () => {});
    await Promise.all([closed, closedAtServer]);
    expect(server.router.getSubscribers('job.completed')).toBe(0);

    const refreshed = client(await token(['job-api']));
    await refreshed.connect();
    await refreshed.subscribe('job.completed', () => {});
    expect(server.router.getSubscribers('job.completed')).toBe(1);
  }, 10000);
});
