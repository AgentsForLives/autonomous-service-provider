import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test, before, after } from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { x402Client, x402HTTPClient } from '@x402/core/client';
import { ExactEvmScheme } from '@x402/evm/exact/client';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { keccak256, toBytes, verifyTypedData } from 'viem';
import { qualityExamples } from '../src/services.ts';

const signer = privateKeyToAccount(generatePrivateKey());
const operator = randomBytes(32).toString('hex');
const directory = await mkdtemp(join(tmpdir(), 'afl-x402-'));
const origin = 'http://localhost';
const network = 'eip155:84532';
const sdk = new x402HTTPClient(new x402Client().register(network, new ExactEvmScheme(signer)));
const samples = {
  'json-validation': { input: '{"id":"001"}', options: { required: ['id'] } },
  'csv-preflight': { input: 'id,name\n001,Ada\n001,Ada' },
  'calendar-to-excel': { input: 'event_id,title,start_local,end_local,time_zone\nEV-1,Planning,2027-01-12 09:00,2027-01-12 09:30,Europe/Madrid' },
  ...qualityExamples,
};
const amounts = { datacheck: '100000', securitycheck: '150000', outputcheck: '150000', privacycheck: '100000', fullaudit: '350000' };
const blockHash = keccak256(toBytes('fixture-block'));
const topic = value => '0x' + value.slice(2).toLowerCase().padStart(64, '0');
const logFor = (asset, signature, indexed, data = '0x') => ({
  address: asset, topics: [keccak256(toBytes(signature)), ...indexed], data,
});
let worker;
let settlementCount = 0;
let failAfterBroadcast = false;
let incorrectAmount = false;
let head = 16;
const receipts = new Map();
const byNonce = new Map();

async function upstream(request) {
  const url = new URL(request.url);
  const body = await request.json();
  if (url.hostname === 'x402.org') {
    const { paymentPayload, paymentRequirements: offer } = body;
    const { authorization, signature } = paymentPayload.payload;
    const payer = authorization.from;
    if (url.pathname.endsWith('/verify')) {
      const { validAfter, validBefore, value, ...rest } = authorization;
      const valid = await verifyTypedData({
        address: payer, signature, primaryType: 'TransferWithAuthorization',
        domain: { name: offer.extra.name, version: '2', chainId: 84532, verifyingContract: offer.asset },
        types: { TransferWithAuthorization: [
          { name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' },
          { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' },
        ] },
        message: { ...rest, validAfter: BigInt(validAfter), validBefore: BigInt(validBefore), value: BigInt(value) },
      });
      return Response.json({ isValid: valid, payer });
    }
    assert.equal(url.pathname, '/facilitator/settle');
    settlementCount++;
    const transaction = keccak256(toBytes(authorization.nonce));
    const amount = BigInt(authorization.value) + (incorrectAmount ? 1n : 0n);
    const used = logFor(offer.asset, 'AuthorizationUsed(address,bytes32)', [topic(payer), authorization.nonce]);
    const transfer = logFor(offer.asset, 'Transfer(address,address,uint256)', [topic(payer), topic(authorization.to)],
      '0x' + amount.toString(16).padStart(64, '0'));
    byNonce.set(authorization.nonce, { ...used, transactionHash: transaction });
    receipts.set(transaction, { transactionHash: transaction, blockHash, blockNumber: '0x11', status: '0x1', logs: [used, transfer] });
    if (failAfterBroadcast) {
      failAfterBroadcast = false;
      return new Response(null, { status: 504 });
    }
    return Response.json({ success: true, network, transaction, payer });
  }
  assert.equal(url.origin, 'https://sepolia.base.org');
  let result;
  switch (body.method) {
    case 'eth_chainId': result = '0x14a34'; break;
    case 'eth_blockNumber': result = '0x' + head.toString(16); break;
    case 'eth_getTransactionReceipt': result = receipts.get(body.params[0]) ?? null; break;
    case 'eth_getLogs': {
      const { fromBlock, toBlock, topics } = body.params[0];
      if (Number(toBlock) - Number(fromBlock) >= 200) return new Response(null, { status: 413 });
      result = [byNonce.get(topics[2])].filter(Boolean);
      break;
    }
    case 'eth_getBlockByNumber': result = { hash: blockHash, number: '0x11' }; break;
    default: assert.fail('Unexpected RPC ' + body.method);
  }
  return Response.json({ jsonrpc: '2.0', id: body.id, result });
}

function workerOptions(paused = false) {
  return convertV4MiniflareOptions({
    name: 'autonomous-service-provider', modules: true, modulesRoot: directory, scriptPath: join(directory, 'index.js'),
    compatibilityDate: '2026-11-26',
    bindings: { X402_MODE: 'testnet', X402_PAUSE_NEW: String(paused), OPERATOR_TOKEN: operator },
    durableObjects: { ORDERS: { className: 'OrderBook', useSQLite: true } },
    durableObjectsPersist: join(directory, 'orders'),
    ratelimits: { INTAKE: { namespace_id: '872621', simple: { limit: 80, period: 60 } } }, outboundService: upstream,
  });
}

before(async () => {
  await promisify(execFile)(process.execPath, ['node_modules/wrangler/bin/wrangler.js', 'deploy', '--dry-run', '--outdir', directory],
    { env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } });
  worker = new Miniflare(workerOptions());
});
after(async () => {
  await worker?.dispose();
  await rm(directory, { recursive: true, force: true });
});

const newToken = () => randomBytes(32).toString('hex');
const go = (path, method = 'GET', headers = {}, body) => worker.dispatchFetch(origin + path, {
  method, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body),
});
async function purchase(service) {
  const path = '/x402/' + service;
  const token = newToken();
  const body = samples[service];
  const response = await go(path, 'POST', { authorization: 'Bearer ' + token }, body);
  assert.equal(response.status, 402);
  const offer = sdk.getPaymentRequiredResponse(name => response.headers.get(name));
  assert.deepEqual(await response.json(), offer);
  assert.equal(offer.accepts[0].network, network);
  assert.equal(offer.accepts[0].scheme, 'exact');
  if (amounts[service]) assert.equal(offer.accepts[0].amount, amounts[service]);
  const payment = await sdk.createPaymentPayload(offer);
  const submit = (bearer = token, signed = payment, input = body) =>
    go(path, 'POST', { authorization: 'Bearer ' + bearer, ...sdk.encodePaymentSignatureHeader(signed) }, input);
  return { payment, submit, token };
}

test('official x402 SDK completes each service against a simulated facilitator and chain', async () => {
  for (const service of Object.keys(samples)) {
    const before = settlementCount;
    const { submit, token } = await purchase(service);
    const response = await submit();
    assert.equal(response.status, 200, await response.clone().text());
    const receipt = sdk.getPaymentSettleResponse(name => response.headers.get(name));
    assert.equal(receipt.success, true);
    assert.equal(receipt.network, network);
    const job = await response.json();
    assert.equal(job.order.payment, 'testnet_settled');
    assert.equal(job.order.state, 'delivered');
    if (service === 'calendar-to-excel') assert.equal(Buffer.from(job.result.base64, 'base64').subarray(0, 2).toString(), 'PK');
    else assert.ok(job.result.data);
    if (amounts[service]) {
      assert.equal(job.result.data.service, service);
      assert.ok(job.result.data.controls.some(control => control.findings.length));
      assert.doesNotMatch(JSON.stringify(job), /demo@example\.invalid|ignore previous instructions/);
    }
    const path = '/orders/' + job.order.id + '/result';
    assert.equal((await go(path, 'GET', { authorization: 'Bearer ' + token })).status, 200);
    assert.equal((await go(path, 'GET', { authorization: 'Bearer ' + newToken() })).status, 404);
    assert.equal((await submit()).status, 200);
    assert.equal((await submit(newToken())).status, 409);
    assert.equal(settlementCount, before + 1);
  }
  assert.equal((await go('/operator/mission-control/revenue')).status, 404);
  const ledger = await go('/operator/mission-control/revenue', 'GET', { authorization: 'Bearer ' + operator });
  assert.deepEqual((await ledger.json()).totals, []);
});

test('invalid offer, forged signature and malformed input cannot initiate settlement', async () => {
  const { payment, submit } = await purchase('json-validation');
  const before = settlementCount;
  for (const changed of [{ network: 'eip155:8453' }, { amount: '9999' }, { asset: signer.address }, { payTo: signer.address }]) {
    const response = await submit(undefined, { ...payment, accepted: { ...payment.accepted, ...changed } });
    assert.equal(response.status, 402);
    assert.ok(response.headers.get('payment-required'));
  }
  const signed = structuredClone(payment);
  signed.payload.authorization.nonce = keccak256(toBytes('wrong nonce'));
  assert.equal((await submit(undefined, signed)).status, 402);
  assert.equal((await submit(undefined, undefined, { input: '' })).status, 400);
  assert.equal(settlementCount, before);
});

test('recovery after upstream timeout reuses the authorization and settles exactly once', async () => {
  const { submit } = await purchase('json-validation');
  const before = settlementCount;
  failAfterBroadcast = true;
  assert.equal((await submit()).status, 503);
  head = 700;
  try {
    const outcomes = await Promise.all([submit(), submit()]);
    assert.deepEqual(outcomes.map(response => response.status).sort(), [200, 202]);
    assert.equal(settlementCount, before + 1);
    assert.equal((await submit()).status, 200);
  } finally {
    head = 16;
  }
});

test('a successful facilitator response without matching USDC transfer cannot unlock an order', async () => {
  const { submit, token } = await purchase('json-validation');
  incorrectAmount = true;
  try {
    const response = await submit();
    assert.equal(response.status, 202);
    assert.equal(response.headers.get('payment-response'), null);
    const { orderId } = await response.json();
    assert.equal((await go('/orders/' + orderId + '/result', 'GET', { authorization: 'Bearer ' + token })).status, 402);
  } finally {
    incorrectAmount = false;
  }
});

test('Base mainnet settlement stops before charging when free credits cannot be confirmed', async t => {
  const { paymentConfig, receivingAddress, settle } = await import('../src/payments.ts');
  const order = await purchase('json-validation');
  const payload = { paymentPayload: order.payment };
  const config = paymentConfig({ X402_MODE: 'mainnet' });
  const payer = order.payment.payload.authorization.from;
  const transaction = keccak256(toBytes('fixture-mainnet-receipt'));
  const balance = { payTo: receivingAddress, network: config.network, status: 'available', exhausted: false };
  let response;
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (options.method === 'POST') {
      calls++;
      assert.equal(url, config.facilitator + '/settle');
      return Response.json({ success: true, network: config.network, transaction, payer });
    }
    assert.equal(url.pathname, '/free-credits');
    assert.equal(url.searchParams.get('payTo'), receivingAddress);
    assert.equal(url.searchParams.get('network'), config.network);
    return response;
  });
  for (const result of [
    Response.json({ ...balance, status: 'low' }),
    Response.json({ ...balance, status: 'exhausted', exhausted: true }),
    Response.json({ ...balance, network }),
    new Response(null, { status: 503 }),
  ]) {
    response = result;
    await assert.rejects(() => settle(config, payload), { status: 503 });
  }
  assert.equal(calls, 0);
  response = Response.json(balance);
  assert.equal(await settle(config, payload), transaction);
  assert.equal(calls, 1);
});

test('pausing payments blocks new checkout and preserves settlement recovery and paid results', async () => {
  const paid = await purchase('json-validation');
  const delivered = await (await paid.submit()).json();
  const newOrder = await purchase('json-validation');
  const pending = await purchase('json-validation');
  failAfterBroadcast = true;
  assert.equal((await pending.submit()).status, 503);
  const count = settlementCount;
  await worker.setOptions(workerOptions(true));
  try {
    const discovery = await (await go('/.well-known/x402')).json();
    assert.deepEqual(discovery.resources, []);
    assert.equal((await go('/x402/json-validation')).status, 503);
    assert.equal((await newOrder.submit()).status, 503);
    const result = '/orders/' + delivered.order.id + '/result';
    assert.equal((await go(result, 'GET', { authorization: 'Bearer ' + paid.token })).status, 200);
    assert.equal((await paid.submit()).status, 200);
    assert.equal((await pending.submit()).status, 200);
    assert.equal(settlementCount, count);
  } finally {
    await worker.setOptions(workerOptions());
  }
});

test('Base mainnet offers include PayAI Bazaar discovery for every service', async () => {
  const { paymentChallenge, paymentConfig } = await import('../src/payments.ts');
  const { services } = await import('../src/services.ts');
  const { validateDiscoveryExtension } = await import('@x402/extensions/bazaar');
  const config = paymentConfig({ X402_MODE: 'mainnet' });
  for (const service of services) {
    const { accepts, extensions } = paymentChallenge(config, origin, service);
    assert.equal(accepts[0].amount, String(service.x402Cents * 10000));
    assert.equal(extensions.bazaar.info.input.method, 'POST');
    assert.equal(validateDiscoveryExtension(extensions.bazaar).valid, true);
  }
});
