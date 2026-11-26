import { DurableObject } from 'cloudflare:workers';
import { object, Problem, requireValue, run, serviceFor, services, xlsx } from './services.ts';
import { isQuality } from './quality.ts';
import { agentCard, catalog, home, openapi, rpc } from './interfaces.ts';
import { confirm, encodedHeader, firstBlock, newPaymentsPaused, paymentChallenge, paymentConfig, paymentInfo, readPayment,
  recoverTransaction, settle, verify, type Payment, type PaymentEnv, type Proof } from './payments.ts';

type Bindings = PaymentEnv & { ORDERS: DurableObjectNamespace<OrderBook>; OPERATOR_TOKEN?: string; INTAKE: RateLimit };
type Order = {
  id: string;
  service: string;
  mode: 'demo' | 'paid' | 'handoff' | 'x402';
  state: 'delivered' | 'awaiting_payment' | 'awaiting_review' | 'accepted';
  amountCents: number | null;
  expiresAt: number;
  payment: 'simulation' | 'unverified' | 'verified' | 'by_agreement' | 'testnet_settled';
  fingerprint: string;
  input?: string;
  options?: unknown;
  result?: ReturnType<typeof run>;
  pendingResult?: ReturnType<typeof run>;
  receipt?: string;
};
type Intent = { authorization: string; payload_hash: string; first_block: number; transaction_hash: string | null };
type Command =
  | { kind: 'create'; order: Order }
  | { kind: 'read' | 'accept'; id: string }
  | { kind: 'verify'; id: string; receipt: string; amountCents: number }
  | { kind: 'handoffs' };

const TTL = 24 * 3600 * 1000;
const MAX_BYTES = 16384;
const utf8 = new TextEncoder();

export function json(value: unknown, status = 200) {
  return Response.json(value, { status, headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } });
}

async function hash(text: string) {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8.encode(text))),
    byte => byte.toString(16).padStart(2, '0')).join('');
}

async function readBody(request: Request) {
  if (!/^application\/(?:a2a\+)?json(?:\s*;|$)/i.test(request.headers.get('content-type') ?? '')) {
    throw new Problem(415, 'Content-Type must be application/json');
  }
  if (Number(request.headers.get('content-length')) > MAX_BYTES) throw new Problem(413, 'Request body too large');
  const reader = request.body?.getReader();
  if (!reader) throw new Problem(400, 'JSON body required');
  const bytes = new Uint8Array(MAX_BYTES);
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (length + value.length > MAX_BYTES) {
      void reader.cancel().catch(() => {});
      throw new Problem(413, 'Request body too large');
    }
    bytes.set(value, length);
    length += value.length;
  }
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length))); }
  catch { throw new Problem(400, 'Invalid UTF-8 JSON body'); }
}

function publicOrder({ fingerprint: _fingerprint, input: _input, options: _options, result: _result, pendingResult: _pending,
  receipt: _receipt, ...visible }: Order) {
  const contact = visible.mode === 'demo' || visible.mode === 'x402' ? undefined : {
    email: 'agentsforlives@gmail.com', subject: '[AFL REQUEST] ' + visible.id,
  };
  return { ...visible, currency: 'USD', resultReady: Boolean(_result), contact };
}

export class OrderBook extends DurableObject<Bindings> {
  private sql: SqlStorage;
  private paying = new Set<string>();
  constructor(ctx: DurableObjectState, env: Bindings) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec('CREATE TABLE IF NOT EXISTS orders (id TEXT PRIMARY KEY, expiry INTEGER, payload TEXT)');
    this.sql.exec('CREATE INDEX IF NOT EXISTS expiry ON orders(expiry)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS receipts (receipt TEXT PRIMARY KEY, order_id TEXT, cents INTEGER, recorded INTEGER)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS quota (id INTEGER PRIMARY KEY, day INTEGER, used INTEGER)');
    this.sql.exec(`CREATE TABLE IF NOT EXISTS x402_intents (
      order_id TEXT PRIMARY KEY, authorization TEXT NOT NULL UNIQUE, payload_hash TEXT NOT NULL,
      first_block INTEGER NOT NULL, transaction_hash TEXT
    )`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS x402_ledger (
      order_id TEXT PRIMARY KEY, network TEXT NOT NULL, amount INTEGER NOT NULL, service TEXT NOT NULL, recorded INTEGER NOT NULL
    )`);
  }

  missionControl(from: number, to: number) {
    return this.sql.exec(`SELECT network, service, COUNT(*) AS orders, SUM(amount) AS amountAtomic
      FROM x402_ledger WHERE network = 'eip155:8453' AND recorded >= ? AND recorded < ?
      GROUP BY network, service ORDER BY service`, from, to).toArray();
  }

  async pay(order: Order, payment: Payment): Promise<string> {
    const config = paymentConfig(this.env);
    if (!config || config.network !== payment.paymentRequirements.network) return JSON.stringify({ status: 503, error: 'Checkout unavailable' });
    if (this.paying.has(order.id)) return JSON.stringify({ pending: true });
    this.paying.add(order.id);
    try {
      const previous = this.load(order.id);
      const intent = this.sql.exec<Intent>('SELECT * FROM x402_intents WHERE order_id = ?', order.id).toArray()[0];
      if (!previous && intent) throw new Problem(410, 'Order expired. Contact support with the order ID before paying again.');
      if (previous && previous.fingerprint !== order.fingerprint) throw new Problem(409, 'Use the original order body or a new token for a different request');

      const auth = payment.paymentPayload.payload.authorization;
      const authorization = await hash([config.network, config.asset.toLowerCase(), auth.from.toLowerCase(), auth.nonce.toLowerCase()].join(':'));
      const payloadHash = await hash(JSON.stringify(payment.paymentPayload.payload));
      if (intent && (intent.authorization !== authorization || intent.payload_hash !== payloadHash)) {
        throw new Problem(409, 'Retry with the original payment authorization');
      }
      let transaction = intent?.transaction_hash ?? undefined;
      if (previous?.result && transaction) {
        const proof: Proof = { success: true, transaction, network: config.network, payer: auth.from };
        return JSON.stringify({ proof, order: publicOrder(previous), result: previous.result });
      }
      if (!intent) {
        if (newPaymentsPaused(this.env)) throw new Problem(503, 'New x402 payments are paused');
        if (this.sql.exec('SELECT 1 FROM x402_intents WHERE authorization = ?', authorization).toArray().length) {
          throw new Problem(409, 'Authorization already belongs to another order');
        }
        await verify(config, payment);
        const first = await firstBlock(config);
        if (await this.ctx.storage.getAlarm() === null) await this.ctx.storage.setAlarm(order.expiresAt);
        this.ctx.storage.transactionSync(() => {
          if (this.sql.exec('SELECT 1 FROM x402_intents WHERE authorization = ?', authorization).toArray().length) {
            throw new Problem(409, 'Authorization already belongs to another order');
          }
          this.apply({ kind: 'create', order });
          this.sql.exec('INSERT INTO x402_intents VALUES (?, ?, ?, ?, NULL)', order.id, authorization, payloadHash, first);
        });
      } else if (!transaction) {
        transaction = await recoverTransaction(config, payment, intent.first_block);
      }
      // A timeout can occur after the facilitator broadcasts. Persist the nonce first and retry only that nonce.
      if (!transaction && Number(auth.validBefore) > Date.now() / 1000 + 3) {
        if (newPaymentsPaused(this.env)) throw new Problem(503, 'New x402 payments are paused');
        transaction = await settle(config, payment);
      }
      if (!transaction) return JSON.stringify({ pending: true });
      this.sql.exec('UPDATE x402_intents SET transaction_hash = ? WHERE order_id = ?', transaction, order.id);
      const proof = await confirm(config, payment, transaction);
      if (!proof) return JSON.stringify({ pending: true });
      this.sql.exec('INSERT OR IGNORE INTO x402_ledger VALUES (?, ?, ?, ?, ?)', order.id, config.network,
        Number(payment.paymentRequirements.amount), order.service, Date.now());
      const delivered = this.ctx.storage.transactionSync(() => {
        const saved = this.load(order.id);
        if (!saved) throw new Problem(410, 'Order expired. Contact support with the order ID.');
        saved.result = saved.pendingResult ?? run(serviceFor(saved.service), saved.input, saved.options);
        delete saved.pendingResult;
        delete saved.input;
        delete saved.options;
        saved.payment = config.testnet ? 'testnet_settled' : 'verified';
        saved.state = 'delivered';
        this.save(saved);
        return saved;
      });
      return JSON.stringify({ proof, order: publicOrder(delivered), result: delivered.result });
    } catch (error) {
      if (error instanceof Problem) return JSON.stringify({ status: error.status, error: error.message });
      return JSON.stringify({ status: 503, error: 'Settlement unavailable. Retry with the same token, body and signature.' });
    } finally {
      this.paying.delete(order.id);
    }
  }

  async alarm() {
    this.sql.exec('DELETE FROM orders WHERE expiry <= ?', Date.now());
    const next = this.sql.exec<{ expiry: number }>('SELECT expiry FROM orders ORDER BY expiry LIMIT 1').toArray()[0];
    if (next) await this.ctx.storage.setAlarm(next.expiry);
  }

  async command(command: Command): Promise<string> {
    try {
      if (command.kind === 'create' && await this.ctx.storage.getAlarm() === null) {
        await this.ctx.storage.setAlarm(command.order.expiresAt);
      }
      const value = this.ctx.storage.transactionSync(() => this.apply(command));
      return JSON.stringify({ value });
    } catch (error) {
      if (error instanceof Problem) return JSON.stringify({ status: error.status, error: error.message });
      throw error;
    }
  }

  private save(order: Order) {
    this.sql.exec('INSERT OR REPLACE INTO orders VALUES (?, ?, ?)', order.id, order.expiresAt, JSON.stringify(order));
  }

  private load(id: string): Order | undefined {
    const row = this.sql.exec<{ payload: string }>('SELECT payload FROM orders WHERE id = ? AND expiry > ?', id, Date.now()).toArray()[0];
    return row ? JSON.parse(row.payload) as Order : undefined;
  }

  private apply(command: Command): Order | Order[] {
    if (command.kind === 'create') {
      const order = command.order;
      const previous = this.load(order.id);
      if (previous) {
        if (previous.fingerprint !== order.fingerprint) throw new Problem(409, 'Use a new token for a different request');
        return previous;
      }
      const day = Math.floor(Date.now() / TTL);
      const quota = this.sql.exec<{ day: number; used: number }>('SELECT day, used FROM quota WHERE id = 1').toArray()[0];
      const used = quota?.day === day ? quota.used : 0;
      if (used >= 200) throw new Problem(429, 'Daily order limit reached');
      if (order.mode === 'demo') {
        order.result = order.pendingResult ?? run(serviceFor(order.service), order.input, order.options);
        delete order.pendingResult;
        delete order.input;
        delete order.options;
      }
      this.sql.exec('INSERT OR REPLACE INTO quota VALUES (1, ?, ?)', day, used + 1);
      this.save(order);
      return order;
    }
    if (command.kind === 'handoffs') {
      return this.sql.exec<{ payload: string }>(
        "SELECT payload FROM orders WHERE expiry > ? AND json_extract(payload, '$.mode') = 'handoff' ORDER BY expiry LIMIT 200", Date.now()
      ).toArray().map(row => JSON.parse(row.payload) as Order);
    }
    const order = this.load(command.id);
    if (!order) throw new Problem(404, 'Order not found');
    if (command.kind === 'accept') {
      if (!order.result) throw new Problem(409, 'Result is pending');
      order.state = 'accepted';
      this.save(order);
    }
    if (command.kind === 'verify') {
      if (order.payment === 'verified' && order.receipt === command.receipt && order.amountCents === command.amountCents) return order;
      if (order.mode !== 'paid' || order.state !== 'awaiting_payment' || order.amountCents !== command.amountCents) {
        throw new Problem(409, 'Payment does not match this pending order');
      }
      if (this.sql.exec('SELECT 1 FROM receipts WHERE receipt = ?', command.receipt).toArray().length) {
        throw new Problem(409, 'Receipt already recorded');
      }
      order.result = order.pendingResult ?? run(serviceFor(order.service), order.input, order.options);
      delete order.pendingResult;
      delete order.input;
      delete order.options;
      order.payment = 'verified';
      order.receipt = command.receipt;
      order.state = 'delivered';
      this.sql.exec('INSERT INTO receipts VALUES (?, ?, ?, ?)', command.receipt, order.id, command.amountCents, Date.now());
      this.save(order);
    }
    return order;
  }
}

async function command(env: Bindings, operation: Command): Promise<Order | Order[]> {
  const payload = JSON.parse(await env.ORDERS.getByName('intake-v1').command(operation));
  if (payload.error) throw new Problem(payload.status, payload.error);
  return payload.value;
}

function accessToken(request: Request) {
  const token = request.headers.get('authorization')?.match(/^Bearer ([a-f0-9]{64})$/i)?.[1];
  if (!token) throw new Problem(401, 'A unique random 32-byte bearer token in hexadecimal is required');
  return token;
}

export function quote(body: unknown, env: PaymentEnv, origin: string) {
  const args = object(body);
  if (args.service === 'custom') return { service: 'custom', execution: 'mission_control_review', price: 'by_quote' };
  const service = serviceFor(args.service);
  return { service: service.id, execution: 'worker', amountCents: service.cents, currency: 'USD',
    terms: origin + '/payment-terms', checkout: { ...paymentInfo(env, origin),
      url: origin + '/x402/' + service.id, amountAtomic: String(service.x402Cents * 10000) }, contact: 'agentsforlives@gmail.com' };
}

export async function place(request: Request, env: Bindings, body: unknown) {
  const token = accessToken(request);
  const args = object(body);
  requireValue(Object.keys(args).every(key => ['service', 'mode', 'input', 'options'].includes(key)), 'Unsupported order field');
  const { input, options } = args;
  const mode = args.mode ?? 'demo';
  requireValue(mode === 'demo' || mode === 'paid' || mode === 'handoff', 'Unsupported mode');
  const service = mode === 'handoff' ? (requireValue(args.service === 'custom', 'Use service custom for handoff'), null) : serviceFor(args.service);
  requireValue(typeof input === 'string' && input.length > 0 && input.length <= (mode === 'handoff' ? 1000 : 8192), 'Invalid input length');
  if (mode === 'paid' && (env.OPERATOR_TOKEN?.length ?? 0) < 32) throw new Problem(503, 'Paid API intake is paused. Email agentsforlives@gmail.com to agree a pilot.');
  const quality = service && isQuality(service.id);
  if (mode === 'paid' && service && !quality) run(service, input, options, true);
  if (mode === 'handoff') requireValue(options === undefined, 'Handoff does not accept options');
  const order: Order = {
    id: (await hash(token)).slice(0, 32), service: service?.id ?? 'custom', mode,
    ...(quality ? { pendingResult: run(service, input, options) } : { input, options }),
    state: mode === 'demo' ? 'delivered' : mode === 'paid' ? 'awaiting_payment' : 'awaiting_review',
    amountCents: mode === 'demo' ? 0 : service?.cents ?? null,
    payment: mode === 'demo' ? 'simulation' : mode === 'paid' ? 'unverified' : 'by_agreement',
    expiresAt: Date.now() + TTL,
    fingerprint: await hash(JSON.stringify([...(quality ? [token] : []), mode, args.service, input, options])),
  };
  return publicOrder(await command(env, { kind: 'create', order }) as Order);
}

export async function getOrder(request: Request, env: Bindings, id: string, accept = false) {
  const token = accessToken(request);
  if (id !== (await hash(token)).slice(0, 32)) throw new Problem(404, 'Order not found');
  const order = await command(env, { kind: accept ? 'accept' : 'read', id }) as Order;
  return { order: publicOrder(order), result: order.result };
}

async function operator(request: Request, env: Bindings, path: string) {
  const configured = env.OPERATOR_TOKEN;
  if (!configured || configured.length < 32) throw new Problem(404, 'Route not found');
  const supplied = request.headers.get('authorization') ?? '';
  const left = await hash(supplied);
  const right = await hash('Bearer ' + configured);
  let different = 0;
  for (let index = 0; index < left.length; index++) different |= left.charCodeAt(index) ^ right.charCodeAt(index);
  if (different) throw new Problem(404, 'Route not found');
  if (path === '/operator/mission-control/revenue' && request.method === 'GET') {
    const params = new URL(request.url).searchParams;
    const from = params.has('from') ? Date.parse(params.get('from')!) : 0;
    const to = params.has('to') ? Date.parse(params.get('to')!) : Date.now();
    requireValue(Number.isSafeInteger(from) && Number.isSafeInteger(to) && from >= 0 && to > from, 'Use a valid ISO 8601 date range');
    const totals = await env.ORDERS.getByName('intake-v1').missionControl(from, to);
    return json({ source: 'x402', asset: 'USDC', decimals: 6, from, to, totals });
  }
  if (path === '/operator/handoffs' && request.method === 'GET') {
    const orders = await command(env, { kind: 'handoffs' }) as Order[];
    return json(orders.map(order => ({ ...publicOrder(order), scope: order.input })));
  }
  const match = /^\/operator\/orders\/([a-f0-9]{32})\/verify-payment$/.exec(path);
  if (!match || request.method !== 'POST') throw new Problem(404, 'Route not found');
  const { receipt, amountCents } = object(await readBody(request));
  requireValue(typeof receipt === 'string' && /^(ethereum:0x[a-f0-9]{64}|bitcoin:[a-f0-9]{64}|solana:[1-9A-HJ-NP-Za-km-z]{80,90})$/.test(receipt), 'Expected canonical mainnet receipt');
  requireValue(typeof amountCents === 'number' && Number.isSafeInteger(amountCents) && amountCents > 0, 'Invalid amount');
  return json(publicOrder(await command(env, { kind: 'verify', id: match[1], receipt: await hash(receipt), amountCents }) as Order));
}

async function checkout(request: Request, env: Bindings, serviceId: string) {
  const service = serviceFor(serviceId);
  const config = paymentConfig(env);
  if (!config) throw new Problem(503, 'x402 checkout is paused');
  const origin = new URL(request.url).origin;
  const challenge = (error?: string) => {
    const payment = paymentChallenge(config, origin, service, error);
    const response = json(payment, 402);
    response.headers.set('payment-required', encodedHeader(payment));
    return request.method === 'HEAD' ? new Response(null, { status: 402, headers: response.headers }) : response;
  };
  const signature = request.headers.get('payment-signature');
  if ((!signature || request.method !== 'POST') && newPaymentsPaused(env)) {
    throw new Problem(503, 'New x402 payments are paused');
  }
  if (request.method !== 'POST') return challenge();

  if (!signature && !request.body) return challenge();
  const args = object(await readBody(request));
  requireValue(Object.keys(args).every(key => key === 'input' || key === 'options'), 'Unsupported checkout field');
  requireValue(typeof args.input === 'string' && args.input.length > 0, 'Input must be nonempty');
  const result = run(service, args.input, args.options, true);
  if (!signature) return challenge();
  const token = accessToken(request);
  const quality = isQuality(service.id);
  const order: Order = {
    id: (await hash(token)).slice(0, 32), service: service.id, mode: 'x402',
    state: 'awaiting_payment', payment: 'unverified', amountCents: service.x402Cents,
    expiresAt: Date.now() + TTL,
    ...(quality ? { pendingResult: result } : { input: args.input, options: args.options }),
    fingerprint: await hash(JSON.stringify([...(quality ? [token] : []), 'x402', config.network, service.id, args.input, args.options])),
  };
  try {
    const payment = readPayment(signature, paymentChallenge(config, origin, service));
    const { status, error, pending, proof, ...delivery } = JSON.parse(await env.ORDERS.getByName('intake-v1').pay(order, payment));
    if (status === 402) return challenge(error);
    if (status) return json({ error, orderId: order.id }, status);
    if (pending) {
      const response = json({ state: 'settlement_pending', orderId: order.id, retry: 'Repeat POST with the same body, bearer token and PAYMENT-SIGNATURE.' }, 202);
      response.headers.set('retry-after', '5');
      return response;
    }
    const response = json(delivery);
    response.headers.set('payment-response', encodedHeader(proof));
    return response;
  } catch (error) {
    if (error instanceof Problem && error.status === 402) return challenge(error.message);
    throw error;
  }
}

export default {
  async fetch(request: Request, env: Bindings): Promise<Response> {
    try {
      const { origin, pathname } = new URL(request.url);
      const method = request.method;
      if (request.headers.has('origin') && request.headers.get('origin') !== origin) {
        throw new Problem(403, 'Cross-origin requests are not allowed');
      }
      if (method === 'POST' || pathname.startsWith('/orders/') || pathname.startsWith('/operator/')) {
        const ip = request.headers.get('cf-connecting-ip') ?? 'local';
        if (!(await env.INTAKE.limit({ key: ip })).success) throw new Problem(429, 'Request rate limit exceeded');
      }
      if (pathname.startsWith('/operator/')) return await operator(request, env, pathname);
      const paidService = /^\/x402\/([a-z-]+)$/.exec(pathname)?.[1];
      if (paidService && ['GET', 'HEAD', 'POST'].includes(method)) return await checkout(request, env, paidService);
      if (method === 'GET') {
        if (pathname === '/') return home(env, origin);
        if (pathname === '/health') return json({ ok: true, version: '1.2.0', x402: paymentInfo(env, origin).mode });
        if (pathname === '/ai-quality-control') return home(env, origin, true);
        if (pathname === '/services.json') return json(catalog((env.OPERATOR_TOKEN?.length ?? 0) >= 32, env, origin));
        if (pathname === '/openapi.json') return json(openapi(origin, env));
        if (pathname === '/.well-known/agent-card.json') return json(agentCard(origin, env));
        if (pathname === '/.well-known/x402') return json({ version: 1, mode: paymentInfo(env, origin).mode,
          resources: paymentConfig(env) && !newPaymentsPaused(env) ? services.map(service => origin + '/x402/' + service.id) : [] });
        if (pathname === '/payment-terms') return new Response(paymentTerms(env, origin), { headers: {
          'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
        } });
      }
      if (method === 'POST') {
        if (pathname === '/quote') return json(quote(await readBody(request), env, origin));
        if (pathname === '/orders') return json(await place(request, env, await readBody(request)), 201);
        if (pathname === '/a2a' || pathname === '/mcp') {
          return await rpc(pathname, request, env, () => readBody(request));
        }
      }
      if (pathname === '/mcp') return new Response(null, { status: 405, headers: { allow: 'POST' } });
      const order = /^\/orders\/([a-f0-9]{32})(?:\/(result|accept))?$/.exec(pathname);
      if (order && ((method === 'GET' && order[2] !== 'accept') || (method === 'POST' && order[2] === 'accept'))) {
        const value = await getOrder(request, env, order[1], order[2] === 'accept');
        if (order[2] !== 'result') return json(value.order);
        if (!value.result) {
          if (value.order.payment === 'unverified') throw new Problem(402, 'Payment verification pending');
          throw new Problem(409, 'Result is pending');
        }
        if (!value.result.base64) return json(value.result.data);
        return new Response(Uint8Array.from(atob(value.result.base64), char => char.charCodeAt(0)), {
          headers: { 'content-type': xlsx, 'content-disposition': 'attachment; filename="calendar.xlsx"', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
        });
      }
      throw new Problem(404, 'Route not found');
    } catch (error) {
      if (error instanceof Problem) return json({ error: error.message }, error.status);
      return json({ error: 'Service temporarily unavailable' }, 503);
    }
  },
};

function paymentTerms(env: PaymentEnv, origin: string) {
  const { mode, network } = paymentInfo(env, origin);
  return [
    'Agents for Lives · x402 payment terms',
    mode === 'testnet' ? 'Base Sepolia pilot. Test USDC has no financial value. Send only test USDC in response to the challenge.' :
      mode === 'mainnet' ? 'Payment network ' + network + '. Use native USDC and a compatible x402 v2 client.' : 'Checkout is paused.',
    'The HTTP 402 offer specifies the service, recipient, network, token and exact amount. Use POST with supported inputs as documented in OpenAPI.',
    'A 200 response with PAYMENT-RESPONSE includes the settled receipt and result. XLSX is returned inline as base64. Results expire 24 hours after order creation.',
    'A 202 response means confirmation is pending. On 202 or a timeout, repeat the request with the same bearer token, JSON and PAYMENT-SIGNATURE. Do not sign a replacement.',
    'For a settlement or delivery issue, contact agentsforlives@gmail.com with the order ID and transaction hash if available. Keep tokens, signatures and input private. Support reconciles the ledger and coordinates redelivery or a remedy where applicable.',
    'The receipt is a technical settlement record. For commercial payments, invoicing and applicable tax depend on the supplier and customer details and jurisdiction. Statutory rights apply.',
    'Treat this as a pilot for synthetic or redacted data. The facilitator sees payment data. Orders and results are deleted after 24 hours. Settlement data is retained privately for reconciliation and replay prevention.',
    'AI Quality Control processes raw content in request memory. Its order record stores only audit metadata and positional findings for 24 hours. Reports omit source excerpts and detected credentials.',
    'Prices and supported inputs: ' + origin + '/services.json',
    'Custom work and recurring agreements: agentsforlives@gmail.com.',
    '90% of net profits are pledged to humanitarian causes.',
  ].join('\n\n');
}
