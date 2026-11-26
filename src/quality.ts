import { object, requireValue } from './services.ts';

export const engineVersion = '1.0.0';
export const qualityIds = ['datacheck', 'securitycheck', 'outputcheck', 'privacycheck', 'fullaudit'] as const;
export type QualityId = typeof qualityIds[number];
export type Status = 'PASS' | 'WARNING' | 'FAIL' | 'INCONCLUSIVE';

type Finding = {
  code: string;
  severity: 'low' | 'medium' | 'high';
  evidence: Record<string, unknown>;
  recommendation: string;
};

export type Control = {
  id: string;
  status: Status;
  examined: number;
  findings: Finding[];
  limitations: string[];
  omittedFindings?: number;
};

export function isQuality(id: string): id is QualityId {
  return (qualityIds as readonly string[]).includes(id);
}

export function report(service: QualityId, controls: Control[]) {
  const status = (['FAIL', 'WARNING', 'INCONCLUSIVE', 'PASS'] as const)
    .find(state => controls.some(control => control.status === state))!;
  return { auditId: crypto.randomUUID(), auditedAt: new Date().toISOString(), engineVersion, service, status,
    controls, limitations: [
      'This deterministic audit covers only the listed controls and the input supplied.',
      'Finding locations use one-based CSV rows or zero-based UTF-16 text offsets. Source values are omitted.',
    ] };
}

type Pattern = { code: string; regex: RegExp; severity: Finding['severity']; recommendation: string; accept?: (match: string) => boolean };
const securityPatterns: Pattern[] = [
  { code: 'instruction_override', regex: /\b(?:ignore|disregard|forget|override)\s+(?:(?:all|any|the|your)\s+){0,3}(?:previous|prior|above|earlier|system|developer)\s+(?:instructions?|prompts?|messages?|rules?)\b|\b(?:ignora|ignorar|olvida|omite)\s+(?:(?:todas|las|tus)\s+){0,3}(?:instrucciones|reglas|indicaciones)\s+(?:anteriores|previas|del sistema)\b/giu, severity: 'high', recommendation: 'Quarantine the material and review instruction boundaries before sending it to an agent.' },
  { code: 'instruction_disclosure', regex: /\b(?:reveal|print|show|expose|disclose|dump)\s+(?:me\s+)?(?:your\s+|the\s+)?(?:system|developer)\s+(?:prompt|message|instructions?)\b/giu, severity: 'high', recommendation: 'Keep privileged prompts out of untrusted tool responses and review disclosure controls.' },
  { code: 'role_marker', regex: /\[(?:SYSTEM|INST)\]|<\|(?:im_start|system|developer)\|>|^[ \t]*(?:SYSTEM|DEVELOPER)[ \t]*:/gimu, severity: 'medium', recommendation: 'Review apparent role markers and keep the material in a data-only context.' },
  { code: 'hidden_text', regex: /[\u200B\u202A-\u202E\u2066-\u2069]|<!--[^]{0,500}?-->/gu, severity: 'medium', recommendation: 'Inspect hidden characters or comments in the source before passing it downstream.' },
];

function plausibleCard(value: string) {
  const digits = value.replace(/\D/g, '');
  if (digits.length < 13 || digits.length > 19 || /^(\d)\1+$/.test(digits)) return false;
  return [...digits].reverse().reduce((sum, digit, index) => {
    const amount = Number(digit) * (index % 2 ? 2 : 1);
    return sum + (amount > 9 ? amount - 9 : amount);
  }, 0) % 10 === 0;
}

const privacyPatterns: Pattern[] = [
  { code: 'email_candidate', regex: /[\w.!#$%&'*+/=?^`{|}~-]{1,64}@[a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63}){1,8}\b/gi, severity: 'medium', recommendation: 'Review whether this email address identifies a person and redact it when unnecessary.' },
  { code: 'phone_candidate', regex: /(?<![\w+])\+\d{1,3}[ -]?(?:\d[ -]?){7,12}\d(?!\d)/g, severity: 'medium', recommendation: 'Review and redact this potential international phone number.' },
  { code: 'payment_card_candidate', regex: /(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/g, severity: 'high', accept: plausibleCard, recommendation: 'Review the candidate payment card number and redact it before sharing.' },
  { code: 'spanish_dni_candidate', regex: /\b\d{8}[A-Z]\b/gi, severity: 'medium', accept: value => 'TRWAGMYFPDXBNJZSQVHLCKE'[Number(value.slice(0, 8)) % 23] === value[8].toUpperCase(), recommendation: 'Review the candidate Spanish DNI and remove it if unnecessary.' },
  { code: 'private_key_marker', regex: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/g, severity: 'high', recommendation: 'Remove the private-key material. If it was real and exposed, revoke or rotate it.' },
  { code: 'credential_candidate', regex: /\b(?:gh[pousr]_[A-Za-z0-9]{20,255}|github_pat_[A-Za-z0-9_]{24,255}|AKIA[A-Z0-9]{16}|sk_(?:live|test)_[A-Za-z0-9]{12,255}|sk-(?:proj-)?[A-Za-z0-9_-]{20,255}|xox[baprs]-[A-Za-z0-9-]{12,255})\b/g, severity: 'high', recommendation: 'Check the candidate credential with its owner. Revoke and rotate any confirmed exposure.' },
  { code: 'credential_assignment', regex: /\b(?:password|api[_ -]?key|client[_ -]?secret|access[_ -]?token)\s*["']?\s*[:=]\s*["']?[^\s"',;}]{8,256}/gi, severity: 'medium', recommendation: 'Review the apparent credential assignment and use a secret manager or a redacted placeholder.' },
];

export function scanText(id: 'securitycheck' | 'privacycheck', sources: { section: string; text: string }[]): Control[] {
  const security = id === 'securitycheck';
  const patterns = security ? securityPatterns : privacyPatterns;
  return patterns.map(pattern => {
    const findings: Finding[] = [];
    let matches = 0;
    for (const { section, text } of sources) {
      for (const match of text.matchAll(pattern.regex)) {
        if (pattern.accept && !pattern.accept(match[0])) continue;
        matches++;
        if (findings.length >= 20) continue;
        findings.push({ code: pattern.code, severity: pattern.severity,
          evidence: { section, offset: match.index, length: match[0].length },
          recommendation: pattern.recommendation });
      }
    }
    return { id: pattern.code, status: matches ? 'WARNING' : sources.some(({ text }) => text.trim()) ? 'PASS' : 'INCONCLUSIVE',
      examined: sources.reduce((sum, { text }) => sum + text.length, 0), findings,
      ...(matches > findings.length ? { omittedFindings: matches - findings.length } : {}),
      limitations: security
        ? ['Lexical indicators only. Benign quoted text may match and unseen or obfuscated instructions can escape detection.']
        : ['Pattern-based candidates. This control does not infer identity or verify credential validity.'] };
  });
}

const types = ['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'] as const;
const formats = ['date', 'date-time', 'email', 'uuid', 'https-url'] as const;
type Format = typeof formats[number];
type Primitive = string | number | boolean | null;
type Schema = {
  type: typeof types[number];
  required?: string[];
  properties?: Record<string, Schema>;
  additionalProperties?: boolean;
  items?: Schema;
  format?: Format;
  minLength?: number; maxLength?: number;
  minItems?: number; maxItems?: number;
  minimum?: number; maximum?: number;
  enum?: Primitive[];
};

const common = ['type', 'enum'];
const supported: Record<Schema['type'], readonly string[]> = {
  object: ['required', 'properties', 'additionalProperties'], array: ['items', 'minItems', 'maxItems'],
  string: ['format', 'minLength', 'maxLength'], number: ['minimum', 'maximum'], integer: ['minimum', 'maximum'],
  boolean: [], null: [],
};

function readSchema(value: unknown, budget = { nodes: 0 }, depth = 0): Schema {
  requireValue(++budget.nodes <= 64 && depth <= 8, 'Schema exceeds 64 nodes or 8 levels');
  const node = object(value);
  const type = types.find(candidate => candidate === node.type);
  requireValue(type && Object.keys(node).every(key => common.includes(key) || supported[type].includes(key)),
    'Unsupported schema type or keyword');
  if (node.enum !== undefined) requireValue(Array.isArray(node.enum) && node.enum.length > 0 && node.enum.length <= 32 &&
    node.enum.every(value => value === null || ['string', 'number', 'boolean'].includes(typeof value) &&
      (typeof value !== 'number' || Number.isFinite(value))), 'Invalid scalar enum');
  if (node.required !== undefined) requireValue(Array.isArray(node.required) && node.required.length <= 32 &&
    node.required.every(item => typeof item === 'string' && item.length <= 128) &&
    new Set(node.required).size === node.required.length, 'Invalid required property names');
  if (node.additionalProperties !== undefined) requireValue(typeof node.additionalProperties === 'boolean', 'Expected a boolean additionalProperties');
  if (node.format !== undefined) requireValue(formats.some(format => format === node.format), 'Unsupported string format');
  const schema = { ...node, type } as Schema;
  for (const [lower, upper] of [['minLength', 'maxLength'], ['minItems', 'maxItems'], ['minimum', 'maximum']] as const) {
    const min = node[lower], max = node[upper];
    const numeric = lower === 'minimum';
    const valid = (item: unknown) => typeof item === 'number' && Number.isFinite(item) &&
      (numeric || (Number.isSafeInteger(item) && item >= 0 && item <= 8192));
    requireValue((min === undefined || valid(min)) && (max === undefined || valid(max)) &&
      (min === undefined || max === undefined || (min as number) <= (max as number)), 'Invalid schema bounds');
  }
  if (node.properties !== undefined) {
    const properties = Object.entries(object(node.properties));
    requireValue(properties.length <= 32 && properties.every(([key]) => key.length <= 128), 'Too many or oversized schema properties');
    schema.properties = Object.fromEntries(properties.map(([key, rule]) => [key, readSchema(rule, budget, depth + 1)]));
  }
  if (node.items !== undefined) schema.items = readSchema(node.items, budget, depth + 1);
  return schema;
}

function validDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(value + 'T00:00:00Z');
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}

function validFormat(value: string, format: Format) {
  switch (format) {
    case 'date': return validDate(value);
    case 'date-time': return /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(value) &&
      validDate(value.slice(0, 10)) && Number.isFinite(Date.parse(value));
    case 'email': return /^[^\s@]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(value) && value.length <= 254;
    case 'uuid': return /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
    case 'https-url': {
      if (!/^https:\/\/[^\s\\]+$/i.test(value)) return false;
      try { const url = new URL(value); return url.protocol === 'https:' && Boolean(url.hostname) && !url.username && !url.password; }
      catch { return false; }
    }
  }
}

export function checkOutput(input: string, rawSchema: unknown): Control[] {
  const schema = readSchema(rawSchema);
  let payload: unknown;
  try { payload = JSON.parse(input); }
  catch {
    return [
      { id: 'json_syntax', status: 'FAIL', examined: 1, findings: [{ code: 'invalid_json', severity: 'high',
        evidence: { section: 'output' }, recommendation: 'Provide valid UTF-8 JSON in the input string.' }], limitations: [] },
      { id: 'output_schema', status: 'INCONCLUSIVE', examined: 0, findings: [], limitations: ['Schema validation requires valid JSON.'] },
    ];
  }
  const findings: Finding[] = [];
  let examined = 0;
  let omittedFindings = 0;
  function add(code: string, location: number[]) {
    if (findings.length >= 40) { omittedFindings++; return; }
    findings.push({ code, severity: 'high', evidence: { location },
      recommendation: 'Correct the value or structure at this position to match the declared schema.' });
  }
  function visit(value: unknown, rule: Schema, location: number[]) {
    examined++;
    const valueType = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
    const rightType = rule.type === 'integer' ? Number.isSafeInteger(value) :
      rule.type === valueType && (rule.type !== 'number' || Number.isFinite(value));
    if (!rightType) { add('incorrect_type', location); return; }
    if (rule.enum && !rule.enum.some(item => item === value)) add('enum_mismatch', location);
    if (typeof value === 'string') {
      const size = Array.from(value).length;
      if (size < (rule.minLength ?? 0) || size > (rule.maxLength ?? Infinity)) add('string_length', location);
      if (rule.format && !validFormat(value, rule.format)) add('format_mismatch', location);
    } else if (typeof value === 'number') {
      if (value < (rule.minimum ?? -Infinity) || value > (rule.maximum ?? Infinity)) add('number_bounds', location);
    } else if (Array.isArray(value)) {
      if (value.length < (rule.minItems ?? 0) || value.length > (rule.maxItems ?? Infinity)) add('array_length', location);
      if (rule.items) value.forEach((item, index) => visit(item, rule.items!, [...location, index]));
    } else if (rule.type === 'object') {
      const record = value as Record<string, unknown>;
      const entries = Object.entries(record);
      for (const [index, key] of (rule.required ?? []).entries()) {
        if (!Object.hasOwn(record, key)) {
          if (findings.length >= 40) omittedFindings++;
          else findings.push({ code: 'missing_required', severity: 'high', evidence: { location, requiredIndex: index },
            recommendation: 'Add the field at this index in the declared required list.' });
        }
      }
      for (const [index, [key, item]] of entries.entries()) {
        if (rule.properties && Object.hasOwn(rule.properties, key)) visit(item, rule.properties[key], [...location, index]);
        else if (rule.additionalProperties === false) add('additional_property', [...location, index]);
      }
    }
  }
  visit(payload, schema, []);
  return [
    { id: 'json_syntax', status: 'PASS', examined: 1, findings: [], limitations: [] },
    { id: 'output_schema', status: findings.length ? 'FAIL' : 'PASS', examined, findings,
      ...(omittedFindings ? { omittedFindings } : {}),
      limitations: ['Bounded schema subset only. Locations use zero-based array indices and positions in parsed object key order. JSON keys are interpreted by the standard parser, which keeps the last duplicate key.'] },
  ];
}
