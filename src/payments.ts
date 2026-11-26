import { declareDiscoveryExtension } from '@x402/extensions/bazaar';
import { object, Problem, qualityExamples, type Service } from './services.ts';
import { isQuality } from './quality.ts';

export const receivingAddress = '0x17CD0861f8c081c310c15C79717D89589013cD24';
const base = {
  network: 'eip155:8453', chainId: '0x2105', name: 'USD Coin', asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
  rpc: 'https://mainnet.base.org', facilitator: 'https://facilitator.payai.network', testnet: false,
};
const sepolia = {
  network: 'eip155:84532', chainId: '0x14a34', name: 'USDC', asset: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
  rpc: 'https://sepolia.base.org', facilitator: 'https://x402.org/facilitator', testnet: true,
};
type Config = typeof base;
export type PaymentEnv = { X402_MODE?: string; X402_PAUSE_NEW?: string };
export const newPaymentsPaused = (env: PaymentEnv) => env.X402_PAUSE_NEW === 'true';
export function paymentConfig(env: PaymentEnv): Config | undefined {
  if (env.X402_MODE === 'testnet') return sepolia;
  if (env.X402_MODE === 'mainnet') return base;
}

const maxTimeoutSeconds = 60;
const address = /^0x[0-9a-f]{40}$/i;
const bytes32 = /^0x[0-9a-f]{64}$/i;
const quantity = /^0x[0-9a-f]{1,16}$/i;
// Keccak-256 of the Solidity event signatures. Both observations must come from native USDC.
const transfer = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const authorizationUsed = '0x98de503528ee59b575ef0c0a2576a82497bfc029a5685b209e9ec333479b10a5';
const topicAddress = (value: string) => '0x' + value.slice(2).toLowerCase().padStart(64, '0');
const sameHex = (left: unknown, right: string) => typeof left === 'string' && left.toLowerCase() === right.toLowerCase();
const validHash = (value: unknown): value is string => typeof value === 'string' && bytes32.test(value);

export function paymentInfo(env: PaymentEnv, origin: string) {
  const config = paymentConfig(env);
  return {
    protocol: 'x402', version: 2, mode: config ? (config.testnet ? 'testnet' : 'mainnet') : 'off',
    network: config?.network, asset: config?.asset, token: 'USDC',
    endpointTemplate: origin + '/x402/{service}', methods: ['POST'],
    terms: origin + '/payment-terms', paused: newPaymentsPaused(env),
    commercialPayments: config?.testnet === false && !newPaymentsPaused(env),
  };
}

const discoveryExamples = {
  'csv-preflight': 'id,name\n001,Ada',
  'json-validation': '{"id":"001"}',
  'calendar-to-excel': 'event_id,title,start_local,end_local,time_zone\nEV-1,Planning,2027-01-12 09:00,2027-01-12 09:30,Europe/Madrid',
};

function discoveryFor(service: Service) {
  const { bazaar } = declareDiscoveryExtension({
    input: isQuality(service.id) ? qualityExamples[service.id] : { input: discoveryExamples[service.id] }, bodyType: 'json',
    inputSchema: {
      properties: { input: { type: 'string' }, options: { type: 'object' } },
      required: ['input'],
    },
  });
  return { bazaar: { ...bazaar, info: { ...bazaar.info, input: { ...bazaar.info.input, method: 'POST' } } } };
}

export function paymentChallenge(config: Config, origin: string, service: Service, error?: string) {
  return {
    x402Version: 2,
    error,
    resource: {
      url: origin + '/x402/' + service.id, description: service.description, mimeType: 'application/json',
      serviceName: service.name, tags: ['data', 'automation'],
    },
    extensions: config.testnet ? undefined : discoveryFor(service),
    accepts: [{
      scheme: 'exact', network: config.network, amount: String(service.x402Cents * 10000), asset: config.asset,
      payTo: receivingAddress, maxTimeoutSeconds, extra: { name: config.name, version: '2', assetTransferMethod: 'eip3009' },
    }],
  };
}
type Challenge = ReturnType<typeof paymentChallenge>;
type Authorization = { from: string; to: string; value: string; validAfter: string; validBefore: string; nonce: string };
export type Payment = ReturnType<typeof readPayment>;
export type Proof = { success: true; transaction: string; network: string; payer: string };
export function readPayment(encoded: string, challenge: Challenge) {
  try {
    if (encoded.length > 3400) throw new Error();
    const bytes = Uint8Array.from(atob(encoded), character => character.charCodeAt(0));
    const supplied = object(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
    const expected = challenge.accepts[0];
    const accepted = object(supplied.accepted);
    const extra = object(accepted.extra);
    const payload = object(supplied.payload);
    const raw = object(payload.authorization);
    const { from, to, value, validAfter, validBefore, nonce } = raw;
    if (supplied.x402Version !== 2 || (supplied.resource !== undefined && object(supplied.resource).url !== challenge.resource.url) ||
      accepted.scheme !== expected.scheme || accepted.network !== expected.network || accepted.amount !== expected.amount ||
      !sameHex(accepted.asset, expected.asset) || !sameHex(accepted.payTo, expected.payTo) ||
      accepted.maxTimeoutSeconds !== maxTimeoutSeconds || extra.name !== expected.extra.name || extra.version !== '2' ||
      ![undefined, 'eip3009'].includes(extra.assetTransferMethod as string | undefined) ||
      typeof from !== 'string' || !address.test(from) || sameHex(from, receivingAddress) || !sameHex(to, receivingAddress) ||
      value !== expected.amount || !validHash(nonce) ||
      typeof validAfter !== 'string' || !/^\d{1,12}$/.test(validAfter) ||
      typeof validBefore !== 'string' || !/^\d{1,12}$/.test(validBefore) || Number(validBefore) <= Number(validAfter) ||
      typeof payload.signature !== 'string' || !/^0x(?:[0-9a-f]{2}){1,1024}$/i.test(payload.signature)) throw new Error();
    const authorization: Authorization = { from, to: to as string, value, validAfter, validBefore, nonce };
    const echo = supplied.extensions;
    const extensions = echo && typeof echo === 'object' && Object.hasOwn(echo, 'bazaar') ? challenge.extensions : undefined;
    return {
      x402Version: 2, paymentRequirements: expected,
      paymentPayload: {
        x402Version: 2, resource: challenge.resource, accepted: expected,
        payload: { authorization, signature: payload.signature }, extensions,
      },
    };
  } catch {
    throw new Problem(402, 'Payment authorization does not match the offer');
  }
}

export function encodedHeader(value: unknown) {
  return btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(value))));
}

async function post(url: string, body: unknown) {
  const response = await fetch(url, {
    method: 'POST', body: JSON.stringify(body), redirect: 'manual',
    headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Problem(503, 'Payment upstream unavailable');
  return object(await response.json());
}

export async function verify(config: Config, payment: Payment) {
  const now = Math.floor(Date.now() / 1000);
  const { validAfter, validBefore, from } = payment.paymentPayload.payload.authorization;
  if (Number(validAfter) > now || Number(validBefore) <= now + 3 || Number(validBefore) > now + maxTimeoutSeconds + 30) {
    throw new Problem(402, 'Authorization must be active and within the payment timeout');
  }
  const verified = await post(config.facilitator + '/verify', payment);
  if (verified.isValid !== true || !sameHex(verified.payer, from)) throw new Problem(402, 'Payment authorization was rejected');
}

async function requireFreeCredits(config: Config) {
  const url = new URL('/free-credits', config.facilitator);
  url.searchParams.set('payTo', receivingAddress);
  url.searchParams.set('network', config.network);
  const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(8000) });
  if (!response.ok) throw new Problem(503, 'Free settlement credits cannot be verified');
  const credits = object(await response.json());
  if (!sameHex(credits.payTo, receivingAddress) || credits.network !== config.network ||
    credits.status !== 'available' || credits.exhausted !== false) {
    throw new Problem(503, 'New settlements paused: sufficient free credits could not be confirmed');
  }
}

export async function settle(config: Config, payment: Payment) {
  if (!config.testnet) await requireFreeCredits(config);
  const result = await post(config.facilitator + '/settle', payment);
  if (result.success === true && result.network === config.network && validHash(result.transaction) &&
    sameHex(result.payer, payment.paymentPayload.payload.authorization.from)) return result.transaction.toLowerCase();
}

async function rpc(config: Config, method: string, params: unknown[]) {
  const response = await post(config.rpc, { jsonrpc: '2.0', id: 1, method, params });
  if (response.id !== 1 || response.error || !Object.hasOwn(response, 'result')) throw new Problem(503, 'Chain confirmation unavailable');
  return response.result;
}

export async function firstBlock(config: Config) {
  const chain = await rpc(config, 'eth_chainId', []);
  if (!sameHex(chain, config.chainId)) throw new Problem(503, 'Unexpected RPC network');
  return Math.max(0, (await blockNumber(config)) - 2);
}

async function blockNumber(config: Config) {
  const block = await rpc(config, 'eth_blockNumber', []);
  if (typeof block !== 'string' || !quantity.test(block)) throw new Problem(503, 'Chain confirmation unavailable');
  return Number(BigInt(block));
}

type Log = { address?: string; topics?: unknown[]; data?: string; removed?: boolean; transactionHash?: string };
const authTopics = (auth: Authorization) => [authorizationUsed, topicAddress(auth.from), auth.nonce.toLowerCase()];
function match(log: Log, asset: string, topics: string[]) {
  return log?.removed !== true && sameHex(log?.address, asset) && Array.isArray(log?.topics) &&
    log.topics.length === topics.length && topics.every((topic, i) => sameHex(log.topics![i], topic));
}

export async function recoverTransaction(config: Config, payment: Payment, first: number) {
  const auth = payment.paymentPayload.payload.authorization;
  const topics = authTopics(auth);
  // The authorization is live for at most 90 seconds. Keep the lookup small even on late retries.
  const head = await blockNumber(config);
  const last = Math.min(head, first + 499);
  // The public Base endpoints limit eth_getLogs to a 200-block range.
  for (let start = first; start <= last; start += 200) {
    const end = Math.min(start + 199, last);
    const logs = await rpc(config, 'eth_getLogs', [{ address: config.asset, topics,
      fromBlock: '0x' + start.toString(16), toBlock: '0x' + end.toString(16) }]);
    if (!Array.isArray(logs)) throw new Problem(503, 'Chain confirmation unavailable');
    const log = logs.find((entry: Log) => match(entry, config.asset, topics) && validHash(entry.transactionHash));
    if (log) return log.transactionHash.toLowerCase() as string;
  }
}

export async function confirm(config: Config, payment: Payment, transaction: string): Promise<Proof | undefined> {
  const auth = payment.paymentPayload.payload.authorization;
  const raw = await rpc(config, 'eth_getTransactionReceipt', [transaction]);
  if (raw === null) return;
  const receipt = object(raw);
  if (!sameHex(receipt.transactionHash, transaction) || receipt.status !== '0x1' ||
    !validHash(receipt.blockHash) || typeof receipt.blockNumber !== 'string' || !quantity.test(receipt.blockNumber) ||
    !Array.isArray(receipt.logs)) return;
  const authIndex = receipt.logs.findIndex((log: Log) => match(log, config.asset, authTopics(auth)));
  const send = receipt.logs[authIndex + 1] as Log | undefined;
  if (authIndex < 0 || !send || !match(send, config.asset, [transfer, topicAddress(auth.from), topicAddress(auth.to)]) ||
    !validHash(send.data) || BigInt(send.data) !== BigInt(auth.value)) return;
  const block = await rpc(config, 'eth_getBlockByNumber', [receipt.blockNumber, false]);
  if (block === null || !sameHex(object(block).hash, receipt.blockHash)) return;
  if (!config.testnet) {
    const finalized = object(await rpc(config, 'eth_getBlockByNumber', ['finalized', false])).number;
    if (typeof finalized !== 'string' || !quantity.test(finalized) || BigInt(finalized) < BigInt(receipt.blockNumber)) return;
  }
  return { success: true, transaction, network: config.network, payer: auth.from };
}
