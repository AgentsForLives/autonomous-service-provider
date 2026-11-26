import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';

const base = new URL(process.argv[2] ?? 'http://127.0.0.1:8787');
async function call(path, { method = 'GET', body, token, headers } = {}) {
  return fetch(new URL(path, base), {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: 'Bearer ' + token } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
    redirect: 'error', signal: AbortSignal.timeout(10000),
  });
}
assert.equal((await (await call('/health')).json()).ok, true);
const card = await (await call('/.well-known/agent-card.json')).json();
assert.equal(card.supportedInterfaces[0].url, new URL('/a2a', base).href);
assert.equal(card.supportedInterfaces[0].protocolVersion, '1.0');
const catalog = await (await call('/services.json')).json();
const spec = await (await call('/openapi.json')).json();
assert.equal(spec.openapi, '3.1.0');
const quality = {
  datacheck: ['100000', 'FAIL'], securitycheck: ['150000', 'WARNING'],
  outputcheck: ['150000', 'FAIL'], privacycheck: ['100000', 'WARNING'], fullaudit: ['350000', 'FAIL'],
};
assert.match(await (await call('/ai-quality-control')).text(), /<h1>AI Quality Control<\/h1>/);
const samples = {
  'csv-preflight': 'id,name\n0001,Ada\n0001,Ada',
  'json-validation': '{"id":"0001"}',
  'calendar-to-excel': await readFile(new URL('../examples/sample-calendar.csv', import.meta.url), 'utf8'),
};
for (const [service, input] of Object.entries(samples)) {
  const token = randomBytes(32).toString('hex');
  const quote = await call('/quote', { method: 'POST', body: { service } });
  assert.equal(quote.status, 200);
  const submit = await call('/orders', { method: 'POST', body: { service, input, mode: 'demo' }, token });
  assert.equal(submit.status, 201);
  const order = await submit.json();
  assert.equal(order.payment, 'simulation');
  assert.equal(order.amountCents, 0);
  const path = '/orders/' + order.id;
  assert.equal((await call(path + '/result', { token: randomBytes(32).toString('hex') })).status, 404);
  const result = await call(path + '/result', { token });
  assert.equal(result.status, 200);
  if (service === 'calendar-to-excel') {
    assert.equal(Buffer.from(await result.arrayBuffer()).subarray(0, 2).toString(), 'PK');
  } else {
    assert.equal(typeof await result.json(), 'object');
  }
  const accepted = await call(path + '/accept', { method: 'POST', token });
  assert.equal((await accepted.json()).state, 'accepted');
  console.log(service + ': demo accepted, 0 USD, ' + order.id);
}
const elapsed = [];
for (const [service, [amount, status]] of Object.entries(quality)) {
  const listing = catalog.services.find(candidate => candidate.id === service);
  assert.equal(listing.category, 'ai-quality-control');
  assert.equal(listing.checkout.amountAtomic, amount);
  assert.ok(card.skills.find(skill => skill.id === service));
  assert.ok(spec.paths['/x402/' + service].post.requestBody);
  const token = randomBytes(32).toString('hex');
  const started = performance.now();
  const submit = await call('/orders', { method: 'POST', body: { service, ...listing.example }, token });
  assert.equal(submit.status, 201);
  const order = await submit.json();
  assert.equal(order.payment, 'simulation');
  const result = await call('/orders/' + order.id + '/result', { token });
  const audit = await result.json();
  assert.equal(audit.status, status);
  assert.equal(audit.service, service);
  assert.ok(audit.controls.some(control => control.findings.length));
  elapsed.push(Math.round(performance.now() - started));
  if (listing.checkout.mode === 'testnet' && !listing.checkout.paused) {
    const challenge = await call('/x402/' + service, { method: 'POST', body: listing.example });
    assert.equal(challenge.status, 402);
    assert.ok(challenge.headers.get('payment-required'));
    const { accepts: [offer] } = await challenge.json();
    assert.equal(offer.network, 'eip155:84532');
    assert.equal(offer.amount, amount);
  }
  console.log(service + ': ' + audit.status + ', ' + elapsed.at(-1) + ' ms demo round-trip');
}
console.log('Quality demos + report retrieval, ms: ' + JSON.stringify(elapsed));
const a2a = await call('/a2a', { method: 'POST', headers: { 'A2A-Version': '1.0' }, body: {
  jsonrpc: '2.0', id: 1, method: 'SendMessage',
  params: { message: { messageId: 'synthetic-quote', role: 'ROLE_USER',
    parts: [{ data: { operation: 'quote', service: 'json-validation' } }] } },
} });
assert.equal((await a2a.json()).result.message.parts[0].data.amountCents, 100);
const version = '2026-07-28';
const mcp = await call('/mcp', { method: 'POST', headers: { 'MCP-Protocol-Version': version,
  'Mcp-Method': 'tools/list', accept: 'application/json, text/event-stream' }, body: {
  jsonrpc: '2.0', id: 1, method: 'tools/list',
  params: { _meta: { 'io.modelcontextprotocol/protocolVersion': version,
    'io.modelcontextprotocol/clientInfo': { name: 'afl-smoke', version: '1.0.0' },
    'io.modelcontextprotocol/clientCapabilities': {} } },
} });
assert.equal((await mcp.json()).result.tools.length, 4);
console.log('A2A quote and modern MCP tool discovery passed.');
