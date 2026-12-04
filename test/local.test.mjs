// Mac mini runtime: the in-process sync queue, the hourly timer and the Express app.
// Runs under tsx, which loads the TypeScript sources directly.
import assert from 'node:assert/strict';
import { request } from 'node:http';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

import { buildEnv, ServiceConfigSchema } from '../src/config.js';
import { openDatabase } from '../src/db.js';
import { setEnv } from '../src/env.js';
import { buildApp, exposureBlockReason, hostHeaderName, isLoopback, startupExposureWarning } from '../src/http.js';
import { LocalSyncQueue, MAX_RETRIES, msUntilNextHour } from '../src/local-queue.js';
import { setLogLevel } from '../src/log.js';
import { VERSION } from '../src/version.js';

setLogLevel('error');

const b64url = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
const TOKEN = `${b64url({ alg: 'HS512', typ: 'JWT' })}.${b64url({ sub: '00000000-0000-4000-8000-000000000001', iss: 'flighty-api', iat: 0 })}.sig`;

test('queue runs one message at a time, in order, and folds duplicates', async () => {
  const seen = [];
  let active = 0;
  let maxActive = 0;
  const queue = new LocalSyncQueue(async (message) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, 5));
    seen.push(message);
    active -= 1;
  });
  await queue.send({ op: 'start' });
  await queue.send({ op: 'continue' });
  await queue.send({ op: 'continue', force: true });
  await queue.idle();
  assert.equal(maxActive, 1);
  assert.deepEqual(seen, [{ op: 'start' }, { op: 'continue', force: true }]);
});

test('queue retries a failing message up to MAX_RETRIES times, then drops it', async () => {
  let attempts = 0;
  const queue = new LocalSyncQueue(async () => {
    attempts += 1;
    throw new Error('sync busy');
  }, () => 1);
  await queue.send({ op: 'continue' });
  await queue.idle();
  assert.equal(attempts, MAX_RETRIES + 1);
});

test('queue recovers when a retry succeeds and ignores sends after stop', async () => {
  let attempts = 0;
  const queue = new LocalSyncQueue(async () => {
    attempts += 1;
    if (attempts < 3) throw new Error('transient');
  }, () => 1);
  await queue.send({ op: 'start' });
  await queue.idle();
  assert.equal(attempts, 3);
  queue.stop();
  await queue.send({ op: 'start' });
  await queue.idle();
  assert.equal(attempts, 3);
});

test('hourly timer fires at the top of the hour', () => {
  const hour = 3_600_000;
  assert.equal(msUntilNextHour(hour * 10), hour);
  assert.equal(msUntilNextHour(hour * 10 + 1_000), hour - 1_000);
  assert.equal(msUntilNextHour(hour * 11 - 1), 1);
});

test('host and loopback helpers', () => {
  assert.equal(isLoopback('127.0.0.1'), true);
  assert.equal(isLoopback('::ffff:127.0.0.1'), true);
  assert.equal(isLoopback('10.0.0.5'), false);
  assert.equal(hostHeaderName('Flighty-MCP.odell.io:443'), 'flighty-mcp.odell.io');
  assert.equal(hostHeaderName('[::1]:8712'), '::1');
});

test('exposure: without Access, tunneled-looking requests are refused', () => {
  const local = ServiceConfigSchema.parse({});
  const header = (h) => ({ header: (name) => h[name.toLowerCase()] });
  assert.equal(exposureBlockReason(local, header({ host: '127.0.0.1:8712' })), null);
  assert.match(exposureBlockReason(local, header({ host: 'flighty-mcp.odell.io' })), /not localhost/);
  assert.match(exposureBlockReason(local, header({ host: 'localhost', 'cf-ray': 'abc' })), /edge headers/);
  const listed = ServiceConfigSchema.parse({ allowedHosts: ['flighty-mcp.odell.io'] });
  assert.match(exposureBlockReason(listed, header({ host: 'localhost' })), /allowedHosts/);
  assert.match(startupExposureWarning(listed), /Refusing \/mcp/);
  const access = ServiceConfigSchema.parse({ allowedHosts: ['flighty-mcp.odell.io'], cloudflareAccess: { teamDomain: 'aodell.cloudflareaccess.com', aud: 'aud' } });
  assert.equal(exposureBlockReason(access, header({ host: 'flighty-mcp.odell.io', 'cf-ray': 'x' })), null);
  assert.equal(startupExposureWarning(access), null);
});

async function serve(config) {
  const db = openDatabase(':memory:');
  setEnv(buildEnv(config, { DB: db }));
  const app = buildApp({ config: () => config, healthy: () => true });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, close: () => new Promise((resolve) => server.close(() => { db.close(); resolve(); })) };
}

function rawPost(base, path, headers) {
  return new Promise((resolve, reject) => {
    const u = new URL(base);
    request({ host: u.hostname, port: u.port, path, method: 'POST', headers }, (res) => resolve(res.statusCode ?? 0))
      .on('error', reject)
      .end('{}');
  });
}

test('HTTP: health, Host check, exposure guard, and MCP tools on localhost', async () => {
  const config = ServiceConfigSchema.parse({ port: 0, allowedHosts: ['localhost', '127.0.0.1'], flightyToken: TOKEN, dbPath: ':memory:' });
  const { base, close } = await serve(config);
  try {
    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true, version: VERSION });

    assert.equal(await rawPost(base, '/mcp', { host: 'evil.com', 'content-type': 'application/json' }), 403);
    assert.equal(await rawPost(base, '/mcp', { host: 'localhost', 'cf-ray': 'abc', 'content-type': 'application/json' }), 403);
    assert.equal((await fetch(`${base}/mcp`)).status, 405);
    assert.equal((await fetch(`${base}/nope`)).status, 404);

    const client = new Client({ name: 'test', version: '0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
    assert.equal(client.getServerVersion()?.version, VERSION);
    const tools = (await client.listTools()).tools.map((t) => t.name);
    for (const name of ['get_server_info', 'list_flights', 'refresh_cache', 'search_airports', 'wait_for_sync']) {
      assert.ok(tools.includes(name), `missing tool ${name}`);
    }
    const info = await client.callTool({ name: 'get_server_info', arguments: {} });
    const body = JSON.parse(info.content[0].text);
    assert.equal(body.name, 'flighty-mcp');
    assert.equal(body.runtime, 'mac-mini');
    await client.close();
  } finally {
    await close();
  }
});

test('HTTP: with Access configured, /mcp needs a valid Access JWT; /health stays public', async () => {
  const config = ServiceConfigSchema.parse({
    port: 0,
    allowedHosts: ['flighty-mcp.odell.io'],
    cloudflareAccess: { teamDomain: 'aodell.cloudflareaccess.com', aud: 'aud-tag' },
    dbPath: ':memory:',
  });
  const { base, close } = await serve(config);
  try {
    assert.equal((await fetch(`${base}/health`)).status, 200);
    assert.equal(await rawPost(base, '/mcp', { host: 'flighty-mcp.odell.io', 'content-type': 'application/json' }), 401);
    assert.equal(
      await rawPost(base, '/mcp', { host: 'flighty-mcp.odell.io', 'content-type': 'application/json', 'cf-access-jwt-assertion': 'not.a.jwt' }),
      401,
    );
  } finally {
    await close();
  }
});
