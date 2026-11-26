import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test, before, after } from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

const operatorToken = randomBytes(32).toString('hex');
const testReceipt = 'ethereum:0x' + randomBytes(32).toString('hex');
const workdir = await mkdtemp(join(tmpdir(), 'afl-worker-'));
const configuration = {
  name: 'autonomous-service-provider', modules: true, modulesRoot: workdir, scriptPath: join(workdir, 'index.js'), compatibilityDate: '2026-11-26',
  durableObjects: { ORDERS: { className: 'OrderBook', useSQLite: true } },
  ratelimits: { INTAKE: { namespace_id: '872621', simple: { limit: 40, period: 60 } } },
};
let worker, pausedWorker;
before(async () => {
  await promisify(execFile)(process.execPath, [
    'node_modules/wrangler/bin/wrangler.js', 'deploy', '--dry-run', '--outdir', workdir,
  ], { env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } });
  worker = new Miniflare(convertV4MiniflareOptions({ ...configuration, bindings: { OPERATOR_TOKEN: operatorToken } }));
  pausedWorker = new Miniflare(convertV4MiniflareOptions(configuration));
});
after(async () => {
  await Promise.all([worker?.dispose(), pausedWorker?.dispose()]);
  await rm(workdir, { recursive: true, force: true });
});

const sample = { service: 'json-validation', input: '{"id":1}', options: { required: ['id'] } };
const newToken = () => randomBytes(32).toString('hex');
async function request(path, options = {}, instance = worker) {
  const { body, token, headers, method } = options;
  return instance.dispatchFetch('http://localhost' + path, {
    method: method ?? (body === undefined ? 'GET' : 'POST'),
    headers: { 'cf-connecting-ip': '192.0.2.' + (1 + randomBytes(1)[0] % 250),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: 'Bearer ' + token } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
async function rpc(endpoint, method, params, token, headers) {
  return request(endpoint, { token, headers, body: { jsonrpc: '2.0', id: 1, method, params } });
}

test('discovery publishes the callable A2A card, OpenAPI and the data and quality services', async () => {
  const health = await (await request('/health')).json();
  assert.equal(health.ok, true);
  assert.match(await (await request('/')).text(), /Run free demo/);
  const catalog = await (await request('/services.json')).json();
  assert.equal(catalog.services.filter(service => service.execution === 'worker').length, 8);
  const card = await (await request('/.well-known/agent-card.json')).json();
  assert.deepEqual(card.supportedInterfaces, [{ url: 'http://localhost/a2a', protocolBinding: 'JSONRPC', protocolVersion: '1.0' }]);
  assert.equal(card.skills.length, 8);
  assert.equal(catalog.services.filter(service => service.category === 'ai-quality-control').length, 5);
  assert.match(await (await request('/ai-quality-control')).text(), /FullAudit/);
  const api = await (await request('/openapi.json')).json();
  assert.equal(api.openapi, '3.1.0');
  assert.ok(api.paths['/orders/{id}/result'].get.security);
  assert.deepEqual(api.paths['/x402/fullaudit'].post.requestBody.content['application/json'].schema.required, ['input', 'options']);
});

test('three services deliver and record demo acceptance with zero payment', async () => {
  const examples = [
    { ...sample },
    { service: 'csv-preflight', input: 'id,name\n1,A\n1,A' },
    { service: 'calendar-to-excel', input: 'event_id,title,start_local,end_local,time_zone\nA,Test,2027-01-12 09:00,2027-01-12 09:30,Europe/Madrid' },
  ];
  for (const body of examples) {
    const token = newToken();
    assert.equal((await request('/quote', { body: { service: body.service } })).status, 200);
    const submitted = await request('/orders', { token, body });
    assert.equal(submitted.status, 201);
    const order = await submitted.json();
    assert.equal(order.payment, 'simulation');
    assert.equal(order.amountCents, 0);
    const result = await request('/orders/' + order.id + '/result', { token });
    assert.equal(result.status, 200);
    if (body.service === 'calendar-to-excel') assert.equal(Buffer.from(await result.arrayBuffer()).subarray(0, 2).toString(), 'PK');
    else assert.equal((await result.json()).valid ?? true, true);
    const accepted = await request('/orders/' + order.id + '/accept', { token, method: 'POST' });
    assert.equal((await accepted.json()).state, 'accepted');
  }
});

test('concurrent retries are idempotent; different payloads and tokens cannot reuse orders', async () => {
  const token = newToken();
  const orders = await Promise.all(Array.from({ length: 4 }, () =>
    request('/orders', { token, body: sample }).then(response => response.json())));
  assert.ok(orders[0].id);
  assert.deepEqual(orders, orders.map(() => orders[0]));
  assert.equal((await request('/orders', { token, body: { ...sample, input: '{}' } })).status, 409);
  assert.equal((await request('/orders/' + orders[0].id, { token: newToken() })).status, 404);
  assert.equal((await request('/orders/' + orders[0].id)).status, 401);
});

test('paid flow requires external operator attestation; amount and receipt replay are rejected', async () => {
  const body = { ...sample, mode: 'paid' };
  const token = newToken();
  assert.equal((await request('/orders', { token, body }, pausedWorker)).status, 503);
  const order = await (await request('/orders', { token, body })).json();
  const second = await (await request('/orders', { token: newToken(), body })).json();
  const path = '/operator/orders/' + order.id + '/verify-payment';
  const payment = { receipt: testReceipt, amountCents: 100 };
  assert.equal(order.state, 'awaiting_payment');
  assert.equal((await request('/orders/' + order.id + '/result', { token })).status, 402);
  assert.equal((await request(path, { token, body: payment })).status, 404);
  assert.equal((await request(path, { token: operatorToken, body: { ...payment, amountCents: 101 } })).status, 409);
  assert.equal((await (await request(path, { token: operatorToken, body: payment })).json()).payment, 'verified');
  assert.equal((await request(path, { token: operatorToken, body: payment })).status, 200);
  assert.equal((await request('/operator/orders/' + second.id + '/verify-payment', { token: operatorToken, body: payment })).status, 409);
  assert.equal((await (await request('/orders/' + order.id + '/result', { token })).json()).valid, true);
});

test('handoff data is restricted to the operator; malformed, oversized and cross-origin requests are rejected', async () => {
  const token = newToken();
  const scope = 'Fictional client needs a weekly calendar export';
  const handoff = await (await request('/orders', { token, body: { mode: 'handoff', service: 'custom', input: scope } })).json();
  assert.equal(handoff.state, 'awaiting_review');
  assert.ok(!Object.values(handoff).includes(scope));
  assert.equal((await request('/operator/handoffs', { token })).status, 404);
  assert.ok((await (await request('/operator/handoffs', { token: operatorToken })).json()).some(item => item.id === handoff.id && item.scope === scope));
  assert.equal((await request('/orders', { token, body: { ...sample, input: 'x'.repeat(17000) } })).status, 413);
  assert.equal((await request('/orders', { token, body: { ...sample, callback: 'https://example.com' } })).status, 400);
  assert.equal((await request('/mcp', { body: {}, headers: { origin: 'https://example.com' } })).status, 403);
});

test('A2A 1.0 sends a real task and retrieves only the authorized artifact', async () => {
  const token = newToken();
  const headers = { 'A2A-Version': '1.0' };
  const args = { message: { role: 'ROLE_USER', messageId: 'synthetic', parts: [{ data: sample }] } };
  const sent = await (await rpc('/a2a', 'SendMessage', args, token, headers)).json();
  assert.equal(sent.result.task.status.state, 'TASK_STATE_COMPLETED');
  const id = sent.result.task.id;
  const got = await (await rpc('/a2a', 'GetTask', { id }, token, headers)).json();
  assert.equal(got.result.artifacts[0].parts[0].data.valid, true);
  assert.equal((await (await rpc('/a2a', 'GetTask', { id }, newToken(), headers)).json()).error.code, -32001);
  assert.equal((await (await rpc('/a2a', 'GetTask', { id }, token)).json()).error.code, -32009);
});

test('MCP serves modern discovery and legacy initialization, execution and retrieval', async () => {
  const version = '2026-07-28';
  const discover = await (await rpc('/mcp', 'server/discover',
    { _meta: { 'io.modelcontextprotocol/protocolVersion': version } }, undefined,
    { 'MCP-Protocol-Version': version, 'Mcp-Method': 'server/discover' })).json();
  assert.ok(discover.result.supportedVersions.includes(version));
  const init = await (await rpc('/mcp', 'initialize', { protocolVersion: '2025-11-25' })).json();
  assert.equal(init.result.protocolVersion, '2025-11-25');
  const list = await (await rpc('/mcp', 'tools/list', {})).json();
  assert.equal(list.result.tools.length, 4);
  const token = newToken();
  const created = await (await rpc('/mcp', 'tools/call', { name: 'place_order', arguments: sample }, token)).json();
  const id = created.result.structuredContent.id;
  const got = await (await rpc('/mcp', 'tools/call', { name: 'get_order', arguments: { id } }, token)).json();
  assert.equal(got.result.structuredContent.result.data.valid, true);
});
