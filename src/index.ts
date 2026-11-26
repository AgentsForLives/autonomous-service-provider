import { DurableObject } from 'cloudflare:workers';
import { object, Problem, requireValue, run, serviceFor, services, xlsx } from './services.ts';
import { agentCard, catalog, home, openapi, rpc } from './interfaces.ts';

type Bindings = { ORDERS: DurableObjectNamespace<OrderBook>; OPERATOR_TOKEN?: string; INTAKE: RateLimit };
type Order = {
  id: string;
  service: string;
  mode: 'demo' | 'paid' | 'handoff';
  state: 'delivered' | 'awaiting_payment' | 'awaiting_review' | 'accepted';
  amountCents: number | null;
  expiresAt: number;
  payment: 'simulation' | 'unverified' | 'verified' | 'by_agreement';
  fingerprint: string;
  input?: string;
  options?: unknown;
  result?: ReturnType<typeof run>;
  receipt?: string;
};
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

function publicOrder({ fingerprint: _fingerprint, input: _input, options: _options, result: _result,
  receipt: _receipt, ...visible }: Order) {
  const contact = visible.mode === 'demo' ? undefined : {
    email: 'agentsforlives@gmail.com', subject: '[AFL REQUEST] ' + visible.id,
  };
  return { ...visible, currency: 'USD', resultReady: Boolean(_result), contact };
}

export class OrderBook extends DurableObject<Bindings> {
  private sql: SqlStorage;
  constructor(ctx: DurableObjectState, env: Bindings) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec('CREATE TABLE IF NOT EXISTS orders (id TEXT PRIMARY KEY, expiry INTEGER, payload TEXT)');
    this.sql.exec('CREATE INDEX IF NOT EXISTS expiry ON orders(expiry)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS receipts (receipt TEXT PRIMARY KEY, order_id TEXT, cents INTEGER, recorded INTEGER)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS quota (id INTEGER PRIMARY KEY, day INTEGER, used INTEGER)');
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
        order.result = run(serviceFor(order.service), order.input, order.options);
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
      if (order.state !== 'awaiting_payment' || order.amountCents !== command.amountCents) {
        throw new Problem(409, 'Payment does not match this pending order');
      }
      if (this.sql.exec('SELECT 1 FROM receipts WHERE receipt = ?', command.receipt).toArray().length) {
        throw new Problem(409, 'Receipt already recorded');
      }
      order.result = run(serviceFor(order.service), order.input, order.options);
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

export function quote(body: unknown) {
  const args = object(body);
  if (args.service === 'custom') return { service: 'custom', execution: 'mission_control_review', price: 'by_quote' };
  const service = serviceFor(args.service);
  return { service: service.id, execution: 'worker', amountCents: service.cents, currency: 'USD',
    terms: 'Paid work begins after scope and payment are verified by an operator. Free trial uses synthetic inputs.', contact: 'agentsforlives@gmail.com' };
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
  if (mode === 'paid' && service) run(service, input, options, true);
  if (mode === 'handoff') requireValue(options === undefined, 'Handoff does not accept options');
  const order: Order = {
    id: (await hash(token)).slice(0, 32), service: service?.id ?? 'custom', mode, input, options,
    state: mode === 'demo' ? 'delivered' : mode === 'paid' ? 'awaiting_payment' : 'awaiting_review',
    amountCents: mode === 'demo' ? 0 : service?.cents ?? null,
    payment: mode === 'demo' ? 'simulation' : mode === 'paid' ? 'unverified' : 'by_agreement',
    expiresAt: Date.now() + TTL,
    fingerprint: await hash(JSON.stringify([mode, args.service, input, options])),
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
      if (method === 'GET') {
        if (pathname === '/') return home();
        if (pathname === '/health') return json({ ok: true, version: '1.0.0' });
        if (pathname === '/services.json') return json(catalog((env.OPERATOR_TOKEN?.length ?? 0) >= 32));
        if (pathname === '/openapi.json') return json(openapi(origin));
        if (pathname === '/.well-known/agent-card.json') return json(agentCard(origin));
      }
      if (method === 'POST') {
        if (pathname === '/quote') return json(quote(await readBody(request)));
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
