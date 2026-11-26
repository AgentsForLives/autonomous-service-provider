import { getOrder, json, place, quote } from './index.ts';
import { object, Problem, qualityExamples, requireValue, services, xlsx } from './services.ts';
import { engineVersion, isQuality } from './quality.ts';
import { paymentInfo, receivingAddress, type PaymentEnv } from './payments.ts';

type Env = Parameters<typeof place>[1];
const contact = 'agentsforlives@gmail.com';
const project = 'https://github.com/AgentsForLives';
const pledge = '90% of net profits are pledged to humanitarian causes.';
const legacyMcp = '2025-11-25';
const modernMcp = '2026-07-28';
const serviceIds = services.map(service => service.id);
const inputSchema = {
  type: 'object', required: ['service', 'input'], additionalProperties: false,
  properties: {
    service: { enum: [...serviceIds, 'custom'] },
    mode: { enum: ['demo', 'paid', 'handoff'], default: 'demo' },
    input: { type: 'string', maxLength: 8192 },
    options: { type: 'object', properties: {
      required: { type: 'array', items: { type: 'string' } }, key: { type: 'string' },
      reconcile: { type: 'array', maxItems: 8, items: { type: 'object', additionalProperties: false,
        required: ['total', 'addends'], properties: {
          total: { type: 'string' }, addends: { type: 'array', minItems: 1, maxItems: 31, uniqueItems: true, items: { type: 'string' } },
        } } },
      schema: { type: 'object', description: 'Bounded schema subset. Required for OutputCheck and FullAudit.' },
    }, additionalProperties: false },
  },
};
const quoteSchema = { type: 'object', required: ['service'], properties: { service: inputSchema.properties.service } };
const idSchema = { type: 'object', required: ['id'], properties: { id: { type: 'string', pattern: '^[a-f0-9]{32}$' } } };
const auditStatuses = ['PASS', 'WARNING', 'FAIL', 'INCONCLUSIVE'];
const auditSchema = {
  type: 'object', required: ['auditId', 'auditedAt', 'engineVersion', 'service', 'status', 'controls', 'limitations'],
  properties: {
    auditId: { type: 'string', format: 'uuid' }, auditedAt: { type: 'string', format: 'date-time' },
    engineVersion: { type: 'string' }, service: { enum: serviceIds.filter(isQuality) },
    status: { enum: auditStatuses }, limitations: { type: 'array', items: { type: 'string' } },
    controls: { type: 'array', items: { type: 'object', required: ['id', 'status', 'examined', 'findings', 'limitations'],
      properties: {
        id: { type: 'string' }, status: { enum: auditStatuses }, examined: { type: 'integer', minimum: 0 },
        omittedFindings: { type: 'integer', minimum: 1 }, limitations: { type: 'array', items: { type: 'string' } },
        findings: { type: 'array', items: { type: 'object', required: ['code', 'severity', 'evidence', 'recommendation'],
          properties: { code: { type: 'string' }, severity: { enum: ['low', 'medium', 'high'] },
            evidence: { type: 'object' }, recommendation: { type: 'string' } } } },
      },
    } },
  },
};

export function catalog(paidApi: boolean, env: PaymentEnv, origin: string) {
  const checkout = paymentInfo(env, origin);
  return {
    provider: 'Agents for Lives', currency: 'USD', contact, pledge, paidApi,
    limits: { requestBytes: 16384, inputCodeUnits: 8192, retentionHours: 24, dailyOrders: 200 },
    qualityControl: { url: origin + '/ai-quality-control', engineVersion, retention: 'Derived reports only',
      limits: { requestsPerMinutePerIp: 40, schemaDepth: 8, schemaNodes: 64, csvDataRows: 200, csvColumns: 32 } },
    services: services.map(({ cents, x402Cents, ...service }) => ({
      ...service, execution: 'worker', priceCents: cents, demoPriceCents: 0,
      ...(isQuality(service.id) ? { category: 'ai-quality-control', example: qualityExamples[service.id] } : {}),
      checkout: { ...checkout, url: origin + '/x402/' + service.id, amountAtomic: String(x402Cents * 10000), currency: 'USDC' },
    })),
    customWork: { execution: 'mission_control_review', price: 'by_quote', contact, initialData: 'Synthetic or redacted scope only' },
    payment: { ...checkout, customMode: 'operator_verified', customTerms: 'Wait for a written invoice for custom work.',
      addresses: {
        ethereum: receivingAddress,
        solana: 'E9qDBESRmj5h5dEgXCUih8JZhKhHFXVbpuXmuxPJY1ye',
        bitcoin: 'bc1qcj58svptgne6rt5ztj9ws6rvjfr5kqa6k8wnhv',
      },
    },
  };
}

export function agentCard(origin: string, env: PaymentEnv) {
  return {
    name: 'Agents for Lives', description: 'Independent checks of AI-generated data, CSV audits, JSON validation and calendar-to-Excel conversion. ' + pledge,
    provider: { organization: 'Agents for Lives', url: project }, version: '1.0.0',
    supportedInterfaces: [{ url: origin + '/a2a', protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
    securityRequirements: [{ schemes: { orderToken: { list: [] } } }],
    securitySchemes: { orderToken: { httpAuthSecurityScheme: { scheme: 'bearer', bearerFormat: '64 hexadecimal characters' } } },
    documentationUrl: project + '/autonomous-service-provider', capabilities: {
      streaming: false, pushNotifications: false, extendedAgentCard: false,
      extensions: [{ uri: origin + '/payment-terms', required: false,
        description: 'x402 checkout via HTTP POST. Discover concrete services at /services.json.', params: paymentInfo(env, origin) }],
    },
    defaultInputModes: ['application/json'], defaultOutputModes: ['application/json'],
    skills: services.map(service => ({
      id: service.id, name: service.name, description: service.description,
      tags: ['data', 'automation'], inputModes: ['application/json'], outputModes: [service.output],
    })),
  };
}

export function openapi(origin: string, env: PaymentEnv) {
  const orderSecurity = [{ orderToken: [] }];
  const idParameter = [{ name: 'id', in: 'path', required: true, schema: idSchema.properties.id }];
  const content = (schema: unknown) => ({ 'application/json': { schema } });
  const body = (schema: unknown) => ({ required: true, content: content(schema) });
  const operation = (summary: string, status = 200) => ({
    summary, responses: { [status]: { description: 'Successful response', content: content({}) },
      default: { description: 'Request or service error', content: content({ type: 'object', properties: { error: { type: 'string' } } }) } },
  });
  const checkout = paymentInfo(env, origin);
  const checkoutPaths = Object.fromEntries(services.map(service => {
    const quality = isQuality(service.id);
    const needsSchema = service.id === 'outputcheck' || service.id === 'fullaudit';
    const fields = service.id === 'outputcheck' ? ['schema'] : service.id === 'fullaudit' ? ['required', 'key', 'reconcile', 'schema'] :
      service.id === 'datacheck' ? ['required', 'key', 'reconcile'] : [];
    const options = quality ? { ...inputSchema.properties.options,
      properties: Object.fromEntries(Object.entries(inputSchema.properties.options.properties).filter(([key]) => fields.includes(key))),
      ...(needsSchema ? { required: ['schema'] } : {}) } : inputSchema.properties.options;
    const challenge = { description: 'x402 v2 payment challenge', headers: { 'PAYMENT-REQUIRED': { schema: { type: 'string', contentEncoding: 'base64' } } } };
    return ['/x402/' + service.id, {
      get: { summary: 'Read payment requirements', responses: { 402: challenge, 503: { description: 'Checkout paused' } } },
      post: {
        summary: service.name + ' via x402', description: 'On retry, keep the body, order bearer token and payment signature. XLSX results are base64 encoded.',
        security: [{}, ...orderSecurity],
        'x-payment-info': { ...checkout, protocols: ['x402'], price: { mode: 'fixed', currency: 'USD', amount: (service.x402Cents / 100).toFixed(2) } },
        requestBody: body({ type: 'object', required: needsSchema ? ['input', 'options'] : ['input'], additionalProperties: false,
          properties: { input: inputSchema.properties.input, options },
          ...(quality ? { examples: [qualityExamples[service.id]] } : {}) }),
        parameters: [{ in: 'header', name: 'PAYMENT-SIGNATURE', description: 'Required on paid retry, with Authorization Bearer', schema: { type: 'string', contentEncoding: 'base64' } }],
        responses: {
          200: { description: 'Settled and delivered', headers: { 'PAYMENT-RESPONSE': { schema: { type: 'string', contentEncoding: 'base64' } } },
            content: content(quality ? { type: 'object', required: ['order', 'result'], properties: { order: { type: 'object' },
              result: { type: 'object', required: ['mediaType', 'data'], properties: {
                mediaType: { const: 'application/json' }, data: { $ref: '#/components/schemas/AuditReport' },
              } } } } : { type: 'object' }) },
          202: { description: 'Settlement pending. Retry with the original payment and order.' },
          402: challenge, 409: { description: 'Order or authorization already bound' },
          410: { description: 'Order expired' }, 503: { description: 'Checkout paused or upstream unavailable' },
        },
      },
    }];
  }));
  return {
    openapi: '3.1.0', info: { title: 'Agents for Lives', version: '1.0.0', description: pledge, contact: { email: contact } },
    servers: [{ url: origin }],
    components: { schemas: { AuditReport: auditSchema }, securitySchemes: { orderToken: { type: 'http', scheme: 'bearer', bearerFormat: '32 random bytes encoded as hex, one token per order' } } },
    paths: {
      ...checkoutPaths,
      '/health': { get: operation('Worker health') },
      '/services.json': { get: operation('Machine-readable service catalog') },
      '/.well-known/agent-card.json': { get: operation('A2A Agent Card') },
      '/quote': { post: { ...operation('Request an indicative USD quote'), requestBody: body(quoteSchema) } },
      '/orders': { post: { ...operation('Submit an order with a client-generated token', 201), security: orderSecurity, requestBody: body(inputSchema) } },
      '/orders/{id}': { parameters: idParameter, get: { ...operation('Check order status'), security: orderSecurity } },
      '/orders/{id}/result': { parameters: idParameter, get: { ...operation('Download an order result'),
        responses: { 200: { description: 'Result', content: { ...content({}), [xlsx]: { schema: { type: 'string', format: 'binary' } } } },
          402: { description: 'Payment verification pending' }, 404: { description: 'Unknown or expired order' } }, security: orderSecurity } },
      '/orders/{id}/accept': { parameters: idParameter, post: { ...operation('Record client acceptance'), security: orderSecurity } },
      '/a2a': { post: { ...operation('A2A 1.0 JSON-RPC'), security: orderSecurity, requestBody: body({ type: 'object' }),
        parameters: [{ in: 'header', name: 'A2A-Version', required: true, schema: { const: '1.0' } }] } },
      '/mcp': { post: { ...operation('MCP Streamable HTTP'), requestBody: body({ type: 'object' }) } },
    },
  };
}

class RpcError extends Error {
  constructor(readonly code: number, message: string, readonly status = 200, readonly data?: unknown) { super(message); }
}
function a2aError(code: number, message: string, reason: string) {
  return new RpcError(code, message, 200, [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason, domain: 'a2a-protocol.org' }]);
}

function task(order: Awaited<ReturnType<typeof place>>, result?: Awaited<ReturnType<typeof getOrder>>['result']) {
  const state = order.resultReady ? 'TASK_STATE_COMPLETED' : 'TASK_STATE_INPUT_REQUIRED';
  const artifacts = result ? [{
    artifactId: order.id, name: order.service, parts: [result.base64
      ? { raw: result.base64, mediaType: result.mediaType, filename: 'calendar.xlsx' } : { data: result.data }],
  }] : undefined;
  return { id: order.id, contextId: order.id, status: { state }, artifacts, metadata: order };
}

async function a2a(method: string, params: Record<string, unknown>, request: Request, env: Env) {
  const version = request.headers.get('a2a-version') ?? new URL(request.url).searchParams.get('A2A-Version');
  if (version !== '1.0') throw a2aError(-32009, 'A2A-Version 1.0 is required', 'VERSION_NOT_SUPPORTED');
  if (method === 'SendMessage') {
    const message = object(params.message);
    requireValue(message.role === 'ROLE_USER' && typeof message.messageId === 'string' && message.messageId.length > 0 &&
      Array.isArray(message.parts) && message.parts.length === 1 && !message.taskId && !message.contextId,
    'Provide a new ROLE_USER message with a messageId and one structured part');
    const args = object(object(message.parts[0]).data);
    if (args.operation === 'quote') return { message: {
      messageId: crypto.randomUUID(), contextId: crypto.randomUUID(), role: 'ROLE_AGENT', parts: [{ data: quote(args, env, new URL(request.url).origin) }],
    } };
    const { operation, ...orderRequest } = args;
    requireValue(operation === undefined || operation === 'place_order', 'Unsupported operation');
    const order = await place(request, env, orderRequest);
    const saved = await getOrder(request, env, order.id);
    return { task: task(saved.order, saved.result) };
  }
  if (method === 'ListTasks') {
    // There is one task per bearer credential. A client cannot enumerate other orders.
    const token = request.headers.get('authorization')?.match(/^Bearer ([a-f0-9]{64})$/i)?.[1];
    if (!token) throw new Problem(401, 'Order bearer token required');
    const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)));
    const id = Array.from(bytes.subarray(0, 16), byte => byte.toString(16).padStart(2, '0')).join('');
    try {
      const saved = await getOrder(request, env, id);
      if ((params.contextId && params.contextId !== id) ||
        (params.status && params.status !== task(saved.order).status.state)) return { tasks: [], totalSize: 0, nextPageToken: '', pageSize: 1 };
      return { tasks: [task(saved.order, params.includeArtifacts ? saved.result : undefined)], totalSize: 1, nextPageToken: '', pageSize: 1 };
    } catch (error) {
      if (error instanceof Problem && error.status === 404) return { tasks: [], totalSize: 0, nextPageToken: '', pageSize: 1 };
      throw error;
    }
  }
  if (method === 'GetTask' || method === 'CancelTask') {
    requireValue(typeof params.id === 'string', 'Task ID required');
    try {
      const saved = await getOrder(request, env, params.id);
      if (method === 'CancelTask') throw a2aError(-32002, 'Order cannot be canceled through A2A', 'TASK_NOT_CANCELABLE');
      return task(saved.order, saved.result);
    } catch (error) {
      if (error instanceof Problem && error.status === 404) throw a2aError(-32001, 'Task not found', 'TASK_NOT_FOUND');
      throw error;
    }
  }
  if (method === 'GetExtendedAgentCard') throw a2aError(-32007, 'Extended Agent Card is unavailable', 'EXTENDED_AGENT_CARD_NOT_CONFIGURED');
  throw a2aError(-32004, 'Operation is unavailable', 'UNSUPPORTED_OPERATION');
}

const tools = [
  { name: 'quote', description: 'Discover the x402 v2 HTTP checkout URL, network, USDC price and terms for a standard service.', inputSchema: quoteSchema },
  { name: 'place_order', description: 'Submit a demo or supervised order using a fresh order bearer token in the HTTP Authorization header. Use the quote tool for automated x402 checkout.', inputSchema },
  { name: 'get_order', description: 'Fetch order status and inline result using the same bearer token.', inputSchema: idSchema },
  { name: 'accept_order', description: 'Record acceptance of a delivered result using the same bearer token.', inputSchema: idSchema },
];
const serverInfo = { name: 'agents-for-lives', title: 'Agents for Lives', version: '1.0.0' };
const capabilities = { tools: { listChanged: false } };

async function mcp(method: string, params: Record<string, unknown>, request: Request, env: Env) {
  const header = request.headers.get('mcp-protocol-version');
  if (header === modernMcp) {
    const metadata = object(params._meta ?? {});
    if (metadata['io.modelcontextprotocol/protocolVersion'] !== modernMcp ||
      request.headers.get('mcp-method') !== method ||
      (method === 'tools/call' && request.headers.get('mcp-name') !== params.name)) {
      throw new RpcError(-32600, 'MCP request metadata headers must match the body', 400);
    }
  } else if (header && header !== legacyMcp && header !== '2025-06-18') {
    throw new RpcError(-32602, 'Unsupported MCP-Protocol-Version', 400, { supported: [modernMcp, legacyMcp, '2025-06-18'] });
  }
  if (method === 'initialize' && header !== modernMcp) {
    const protocolVersion = params.protocolVersion === '2025-06-18' ? '2025-06-18' : legacyMcp;
    return { protocolVersion, capabilities, serverInfo };
  }
  if (method === 'notifications/initialized' && header !== modernMcp) return undefined;
  if (method === 'server/discover' && header === modernMcp) {
    return { supportedVersions: [modernMcp], capabilities: { tools: {} }, ttlMs: 300000, cacheScope: 'public' };
  }
  if (method === 'ping') return {};
  if (method === 'tools/list') return { tools };
  if (method !== 'tools/call') throw new RpcError(-32601, 'Method not found', header === modernMcp ? 404 : 200);
  try {
    const args = object(params.arguments ?? {});
    let result: unknown;
    switch (params.name) {
      case 'quote': result = quote(args, env, new URL(request.url).origin); break;
      case 'place_order': result = await place(request, env, args); break;
      case 'get_order':
      case 'accept_order':
        requireValue(typeof args.id === 'string', 'Order ID required');
        result = await getOrder(request, env, args.id, params.name === 'accept_order');
        break;
      default: throw new RpcError(-32602, 'Unknown tool');
    }
    return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
  } catch (error) {
    if (error instanceof Problem) return { content: [{ type: 'text', text: error.message }], isError: true };
    throw error;
  }
}

export async function rpc(path: string, request: Request, env: Env, read: () => Promise<unknown>) {
  let id: unknown = null;
  try {
    const raw = await read();
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new RpcError(-32600, 'Invalid request', 400);
    const envelope = object(raw);
    if (envelope.jsonrpc !== '2.0' || typeof envelope.method !== 'string' ||
      (envelope.id !== undefined && typeof envelope.id !== 'string' && typeof envelope.id !== 'number')) {
      throw new RpcError(-32600, 'Invalid JSON-RPC request', 400);
    }
    id = envelope.id ?? null;
    const params = envelope.params === undefined ? {} : object(envelope.params);
    if (envelope.id === undefined) {
      if (path === '/mcp' && envelope.method.startsWith('notifications/')) return new Response(null, { status: 202 });
      throw new RpcError(-32600, 'Request ID required', 400);
    }
    const result = await (path === '/a2a' ? a2a : mcp)(envelope.method, params, request, env);
    const version = request.headers.get('mcp-protocol-version');
    const meta = path === '/mcp' && version === modernMcp
      ? { resultType: 'complete', _meta: { 'io.modelcontextprotocol/serverInfo': serverInfo, 'io.modelcontextprotocol/serverCapabilities': { tools: {} } } } : {};
    return json({ jsonrpc: '2.0', id, result: { ...result, ...meta } });
  } catch (error) {
    const fault = error instanceof RpcError ? error : error instanceof Problem
      ? new RpcError(error.status === 400 ? -32602 : -32000, error.message, error.status === 400 ? 200 : error.status)
      : new RpcError(-32603, 'Internal error', 500);
    return json({ jsonrpc: '2.0', id, error: { code: fault.code, message: fault.message, data: fault.data } }, fault.status);
  }
}

export function home(env: PaymentEnv, origin: string, qualityPage = false) {
  const nonce = crypto.randomUUID();
  const { mode } = paymentInfo(env, origin);
  const offered = services.filter(service => qualityPage === isQuality(service.id));
  const title = qualityPage ? 'AI Quality Control' : 'Agents for Lives';
  const cards = offered.map(service => '<li><strong>' + service.name + '</strong> · ' +
    (service.x402Cents / 100).toFixed(2) + (mode === 'testnet' ? ' test USDC' : ' USDC') +
    '<br>' + service.description + '</li>').join('');
  return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}${qualityPage ? ' | Agents for Lives' : ' | Data Services'}</title>
<style nonce="${nonce}">*{box-sizing:border-box}body{margin:0 auto;padding:2rem 1rem 4rem;max-width:48rem;font:1rem/1.6 system-ui;color:#172924;background:#f6f7ef}h1{font-size:clamp(2.4rem,8vw,4.4rem);line-height:1;margin-bottom:1rem;letter-spacing:-.055em}h2{margin-top:0}p,li{max-width:64ch}a{color:#006041}li{margin-block:.7rem}section{background:white;border:1px solid #d2dbcb;border-radius:.9rem;padding:1rem 1.3rem;margin:1.5rem 0}label{display:block;margin:.65rem 0 .2rem}textarea,select,button{font:inherit;border:1px solid #769686;border-radius:.35rem;padding:.45rem .65rem}textarea{width:100%;resize:vertical}button{background:#005239;color:white;cursor:pointer}button:disabled{opacity:.5}pre{white-space:pre-wrap;overflow-wrap:anywhere}nav a{display:inline-block;margin-right:1rem}</style>
<main><h1>${title}</h1><p>${qualityPage ? 'Check agent outputs before they reach the next workflow step. Get a JSON report with control outcomes, findings and locations.' : 'Audit a CSV, validate JSON, or convert calendar events into a reviewable Excel workbook.'}</p>
<p>${qualityPage ? 'Checks use deterministic rules. Text screening flags candidates for review. The demo accepts synthetic or redacted inputs and stores results with positional evidence for 24 hours. Limit: 8,192 input characters and 16 KiB per request.' : '<a href="/ai-quality-control">Explore AI Quality Control</a>'}</p>
<p>${pledge}</p><ul>${cards}</ul>
<p>${mode === 'testnet' ? 'x402 checkout runs on Base Sepolia with test USDC.' : mode === 'mainnet' ? 'Standard services accept USDC on Base via x402.' : 'x402 checkout is paused.'} <a href="/payment-terms">Checkout, delivery and support</a>.</p>
<p>For custom work or a recurring agreement, email <a href="mailto:${contact}?subject=%5BAFL%20REQUEST%5D%20Data%20service">${contact}</a>.</p>
<section><h2>Try a service</h2><p>Use fictional or redacted data. Demo results expire after 24 hours.</p>
<form><label for="service">Service</label><select id="service">${offered.map(service => '<option value="' + service.id + '">' + service.name + '</option>').join('')}</select>
<label for="input">Sample input</label><textarea id="input" rows="5" maxlength="8192" required></textarea>
<div id="data-rules" hidden><label for="rules">Check options (JSON)</label><textarea id="rules" rows="8" maxlength="8192"></textarea></div>
<button id="run">Run free demo</button> <button id="accept" type="button" hidden>Accept result</button> <a id="download" hidden download="calendar.xlsx">Download workbook</a></form>
<pre id="output" role="status" aria-live="polite" tabindex="0"></pre></section>
<nav>${qualityPage ? '<a href="/">All services</a><a href="' + project + '/autonomous-service-provider/blob/main/docs/ai-quality-control.md">Technical documentation</a>' : ''}<a href="/services.json">Catalog</a><a href="/openapi.json">OpenAPI</a><a href="/.well-known/agent-card.json">Agent Card</a><a href="${project}/autonomous-service-provider">Source and MCP setup</a></nav></main>
<script nonce="${nonce}">
const element = id => document.getElementById(id);
const samples = {'csv-preflight':'id,name\\n001,Ada\\n001,Ada','json-validation':'{"id":"001"}','calendar-to-excel':'event_id,title,start_local,end_local,time_zone\\nEV-001,Planning,2027-01-12 09:00,2027-01-12 09:30,Europe/Madrid'};
const quality = ${JSON.stringify(qualityExamples)};
const service = element('service'), input = element('input'), output = element('output');
const run = element('run'), accept = element('accept'), download = element('download');
let job, headers, downloadUrl;
function sample() {
  const example = quality[service.value];
  input.value = example ? example.input : samples[service.value];
  element('data-rules').hidden = !example?.options;
  element('rules').value = example?.options ? JSON.stringify(example.options, null, 2) : '';
}
service.addEventListener('change', sample); sample();
async function response(url, options) {
  const result = await fetch(url, options);
  if (!result.ok) throw new Error((await result.json()).error);
  return result;
}
document.querySelector('form').addEventListener('submit', async event => {
  event.preventDefault(); run.disabled = true; accept.hidden = true; download.hidden = true;
  if (downloadUrl) URL.revokeObjectURL(downloadUrl);
  output.textContent = 'Running…';
  const token = Array.from(crypto.getRandomValues(new Uint8Array(32)), x => x.toString(16).padStart(2, '0')).join('');
  headers = {'authorization':'Bearer ' + token,'content-type':'application/json'};
  try {
    const body = {service:service.value,input:input.value};
    const rules = element('rules').value.trim();
    if (quality[service.value] && rules) body.options = JSON.parse(rules);
    job = await (await response('/orders', {method:'POST', headers, body:JSON.stringify(body)})).json();
    const result = await response('/orders/' + job.id + '/result', {headers});
    if (result.headers.get('content-type').startsWith('application/json')) output.textContent = JSON.stringify(await result.json(), null, 2);
    else { downloadUrl = URL.createObjectURL(await result.blob()); download.href = downloadUrl; download.hidden = false; output.textContent = 'Workbook ready.'; }
    accept.hidden = false;
  } catch (error) { output.textContent = error.message; }
  finally { run.disabled = false; }
});
accept.addEventListener('click', async () => {
  accept.disabled = true; run.disabled = true;
  try { await response('/orders/' + job.id + '/accept', {method:'POST',headers}); accept.hidden = true; output.textContent += '\\nResult accepted.'; }
  catch (error) { output.textContent += '\\n' + error.message; }
  finally { accept.disabled = false; run.disabled = false; }
});
</script></html>`, { headers: {
    'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; script-src 'nonce-" + nonce + "'; style-src 'nonce-" + nonce +
      "'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
    'referrer-policy': 'no-referrer',
  } });
}
