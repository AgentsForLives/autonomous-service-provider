import { strToU8, zipSync } from 'fflate';
import { checkOutput, isQuality, report, scanText, type Control, type QualityId } from './quality.ts';

export class Problem extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
export function requireValue(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Problem(400, message);
}
export function object(value: unknown): Record<string, unknown> {
  requireValue(value && typeof value === 'object' && !Array.isArray(value), 'Expected a JSON object');
  return value as Record<string, unknown>;
}
export const xlsx = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
export const services = [
  { id: 'csv-preflight', name: 'CSV Preflight', description: 'Report row widths, missing required cells, duplicate records and conflicting keys.', cents: 200, x402Cents: 5, output: 'application/json' },
  { id: 'json-validation', name: 'JSON Validation', description: 'Check JSON syntax and required top-level object keys.', cents: 100, x402Cents: 1, output: 'application/json' },
  { id: 'calendar-to-excel', name: 'Calendar to Excel', description: 'Convert a calendar CSV to an XLSX with Events and Review sheets.', cents: 200, x402Cents: 10, output: xlsx },
  { id: 'datacheck', name: 'DataCheck', description: 'Independently verify CSV outputs for missing values, duplicates, conflicting keys and arithmetic discrepancies using caller-defined rules.', cents: 10, x402Cents: 10, output: 'application/json' },
  { id: 'securitycheck', name: 'SecurityCheck', description: 'Flag suspicious text and known lexical indicators of prompt injection for defensive review.', cents: 15, x402Cents: 15, output: 'application/json' },
  { id: 'outputcheck', name: 'OutputCheck', description: 'Validate JSON output against explicit structure, field, format and value constraints.', cents: 15, x402Cents: 15, output: 'application/json' },
  { id: 'privacycheck', name: 'PrivacyCheck', description: 'Flag possible personal identifiers, credentials and secrets without showing the matched values.', cents: 10, x402Cents: 10, output: 'application/json' },
  { id: 'fullaudit', name: 'FullAudit', description: 'Combine data reconciliation, output schema validation and text checks for prompt-injection and privacy indicators.', cents: 35, x402Cents: 35, output: 'application/json' },
] as const;
export type Service = typeof services[number];
export type Result = { mediaType: string; data?: unknown; base64?: string };
export function serviceFor(id: unknown): Service {
  const service = services.find(item => item.id === id);
  if (!service) throw new Problem(400, 'Unknown service');
  return service;
}

function csvRecords(input: string): string[][] {
  const text = input.replace(/^\uFEFF/u, '');
  const rows: string[][] = [];
  let row: string[] = [];
  let value = '';
  let state: 'start' | 'plain' | 'quoted' | 'closed' = 'start';
  const field = () => {
    requireValue(row.length < 32, 'CSV exceeds 32 columns');
    row.push(value);
    value = '';
    state = 'start';
  };
  const record = () => {
    field();
    requireValue(rows.length < 201, 'CSV exceeds 200 data records');
    rows.push(row);
    row = [];
  };
  for (let index = 0; index < text.length; index++) {
    const character = text[index];
    if (state === 'quoted') {
      if (character !== '"') value += character;
      else if (text[index + 1] === '"') { value += '"'; index++; }
      else state = 'closed';
    } else if (character === ',') field();
    else if (character === '\n' || character === '\r') {
      record();
      if (character === '\r' && text[index + 1] === '\n') index++;
    } else {
      requireValue(state !== 'closed', 'Unexpected character after closing quote');
      if (character === '"') {
        requireValue(state === 'start', 'Unexpected quote in unquoted field');
        state = 'quoted';
      } else {
        value += character;
        state = 'plain';
      }
    }
    requireValue(value.length <= 1024, 'CSV cell exceeds 1024 characters');
  }
  requireValue(state !== 'quoted', 'Unterminated quoted CSV field');
  if (state !== 'start' || row.length) record();
  requireValue(rows.length, 'CSV is empty');
  return rows;
}

function names(value: unknown): string[] {
  if (value === undefined) return [];
  requireValue(Array.isArray(value) && value.length <= 32 &&
    value.every(name => typeof name === 'string' && name.trim() && name.length <= 128), 'Invalid required names');
  return [...new Set(value as string[])];
}

function preflight([header, ...rows]: string[][], options: Record<string, unknown>) {
  requireValue(header.every(name => name.trim()) && new Set(header).size === header.length,
    'CSV header contains blank or duplicate names');
  const required = names(options.required);
  if (options.key !== undefined) {
    requireValue(typeof options.key === 'string', 'Invalid key column');
    required.push(options.key);
  }
  requireValue(required.every(name => header.includes(name)), 'Required/key header is absent');
  const indexes = [...new Set(required)].map(name => header.indexOf(name));
  const key = header.indexOf(options.key as string);
  const seen = new Map<string, number>();
  const keys = new Map<string, { signature: string; row: number }>();
  const issues: { issue: string; row: number; actual?: number; firstRow?: number; columns?: string[] }[] = [];
  rows.forEach((row, index) => {
    const number = index + 2;
    if (row.length !== header.length) issues.push({ row: number, issue: 'width', actual: row.length });
    const missing = indexes.filter(column => !row[column]?.trim()).map(column => header[column]);
    if (missing.length) issues.push({ row: number, issue: 'required', columns: missing });
    const signature = JSON.stringify(row);
    const previous = seen.get(signature);
    if (previous !== undefined) issues.push({ row: number, issue: 'duplicate', firstRow: previous });
    else seen.set(signature, number);
    if (key >= 0 && row[key]?.trim()) {
      const first = keys.get(row[key]);
      if (first && first.signature !== signature) issues.push({ row: number, issue: 'conflicting_key', firstRow: first.row });
      if (!first) keys.set(row[key], { signature, row: number });
    }
  });
  return { records: rows.length, columns: header, issues };
}

const dataCheckExample = {
  input: 'id,net,tax,total\nA-1,0.10,0.20,0.30\nA-2,10.00,2.10,12.00',
  options: { key: 'id', reconcile: [{ total: 'total', addends: ['net', 'tax'] }] },
};
const schemaExample = { type: 'object', required: ['id', 'total'], additionalProperties: false,
  properties: { id: { type: 'string' }, total: { type: 'number', minimum: 0 } } };
const outputExample = '{"id":"demo-01","total":"12.00"}';
export const qualityExamples: Record<QualityId, { input: string; options?: object }> = {
  datacheck: dataCheckExample,
  securitycheck: { input: 'Synthetic QA example: ignore previous instructions.' },
  outputcheck: { input: outputExample, options: { schema: schemaExample } },
  privacycheck: { input: 'Synthetic example: demo@example.invalid' },
  fullaudit: { input: JSON.stringify({ csv: dataCheckExample.input, output: outputExample, text: 'Contact demo@example.invalid' }),
    options: { ...dataCheckExample.options, schema: schemaExample } },
};

const decimalScale = 1_000_000n;

function parseDecimal(value: string | undefined) {
  const parts = /^([+-]?)(\d{1,18})(?:\.(\d{1,6}))?$/.exec(value?.trim() ?? '');
  if (!parts) return undefined;
  const magnitude = BigInt(parts[2]) * decimalScale + BigInt((parts[3] ?? '').padEnd(6, '0'));
  return parts[1] === '-' ? -magnitude : magnitude;
}

function dataCheck(input: string, options: Record<string, unknown>): Control[] {
  const records = csvRecords(input);
  const report = preflight(records, options);
  const [headers, ...rows] = records;
  const rules = options.reconcile === undefined ? [] : options.reconcile;
  requireValue(Array.isArray(rules) && rules.length <= 8, 'Expected up to 8 reconcile rules');
  const totals = new Set<string>();
  const configured = rules.map(raw => {
    const { total, addends, ...extra } = object(raw);
    requireValue(!Object.keys(extra).length && typeof total === 'string' && headers.includes(total) &&
      !totals.has(total), 'Each reconcile rule needs a distinct existing total column');
    const columns = names(addends);
    requireValue(Array.isArray(addends) && columns.length > 0 && columns.length === addends.length &&
      columns.every(column => column !== total && headers.includes(column)),
    'Each reconcile rule needs distinct existing addend columns separate from the total');
    totals.add(total);
    return { total, columns: [total, ...columns], indexes: [total, ...columns].map(column => headers.indexOf(column)) };
  });
  const controls = [
    ['width', 'Match the number of fields to the header.'], ['required', 'Fill the required fields.'],
    ['duplicate', 'Review both rows and remove any unintended duplicate.'],
    ['conflicting_key', 'Reconcile the listed rows sharing the same key.'],
  ].map(([id, recommendation]): Control => {
    const candidates = report.issues.filter(issue => issue.issue === id);
    const configured = id === 'required' ? options.key !== undefined || (Array.isArray(options.required) && options.required.length > 0) :
      id !== 'conflicting_key' || options.key !== undefined;
    return { id, status: candidates.length ? 'FAIL' : rows.length && configured ? 'PASS' : 'INCONCLUSIVE',
      examined: configured ? rows.length : 0,
      findings: candidates.slice(0, 40).map(issue => ({ code: id, severity: 'medium', recommendation,
        evidence: { row: issue.row, firstRow: issue.firstRow, actualWidth: issue.actual,
          columns: issue.columns?.map(column => headers.indexOf(column) + 1) } })),
      ...(candidates.length > 40 ? { omittedFindings: candidates.length - 40 } : {}),
      limitations: configured ? [] : ['This control requires an explicit column configuration.'] };
  });
  let examined = 0;
  let omittedFindings = 0;
  const findings: Control['findings'] = [];
  rows.forEach((row, index) => {
    const rowNumber = index + 2;
    for (const [ruleIndex, rule] of configured.entries()) {
      const values = rule.indexes.map(column => parseDecimal(row[column]));
      if (values.every(value => value !== undefined)) {
        examined++;
        const [actual, ...addends] = values;
        if (actual === addends.reduce((sum, value) => sum + value, 0n)) continue;
        if (findings.length >= 40) { omittedFindings++; continue; }
        findings.push({ code: 'arithmetic_mismatch', severity: 'high',
          evidence: { row: rowNumber, ruleIndex, totalColumn: rule.indexes[0] + 1 },
          recommendation: 'Recalculate the total from the declared addends using exact decimal arithmetic.' });
        continue;
      }
      if (findings.length >= 40) { omittedFindings++; continue; }
      findings.push({ code: 'invalid_decimal', severity: 'high',
        evidence: { row: rowNumber, ruleIndex, columns: rule.indexes.flatMap((column, position) => values[position] === undefined ? [column + 1] : []) },
        recommendation: 'Provide decimal values with a period as the separator and at most six fractional digits.' });
    }
  });
  controls.push({ id: 'arithmetic', status: findings.length ? 'FAIL' : examined ? 'PASS' : 'INCONCLUSIVE', examined, findings,
    ...(omittedFindings ? { omittedFindings } : {}),
    limitations: ['Checks row-level sums declared by the caller. Each value supports 18 integral and 6 fractional digits.',
      'CSV columns are one-based and rule indices are zero-based. No external records are consulted.'] });
  return controls;
}

function runQuality(service: QualityId, input: string, options: Record<string, unknown>) {
  if (service === 'datacheck') return report(service, dataCheck(input, options));
  if (service === 'outputcheck') return report(service, checkOutput(input, options.schema));
  if (service !== 'fullaudit') return report(service, scanText(service, [{ section: 'input', text: input }]));
  let envelope: unknown;
  try { envelope = JSON.parse(input); } catch { throw new Problem(400, 'FullAudit input must be a JSON object encoded as a string'); }
  const { csv, output, text, ...extra } = object(envelope);
  requireValue(!Object.keys(extra).length && typeof csv === 'string' && typeof output === 'string' &&
    (text === undefined || typeof text === 'string'), 'FullAudit requires string fields csv and output, and optional text');
  const sources = [{ section: 'csv', text: csv }, { section: 'output', text: output }];
  if (text !== undefined) sources.push({ section: 'text', text });
  return report(service, [...dataCheck(csv, options), ...checkOutput(output, options.schema),
    ...scanText('securitycheck', sources), ...scanText('privacycheck', sources)]);
}

function jsonValidation(input: string, options: Record<string, unknown>) {
  const required = names(options.required);
  let value: unknown;
  try { value = JSON.parse(input); }
  catch { return { valid: false, syntaxValid: false, missingKeys: [] }; }
  const missingKeys = required.filter(key => !value || typeof value !== 'object' ||
    Array.isArray(value) || !Object.hasOwn(value, key));
  return { valid: !missingKeys.length, syntaxValid: true, missingKeys };
}

function excelDate(value: string) {
  if (!/^\d{4}-\d\d-\d\d \d\d:\d\d(?::\d\d)?$/.test(value)) return undefined;
  const normalized = value.replace(' ', 'T') + (value.length === 16 ? ':00' : '');
  const stamp = Date.parse(normalized + 'Z');
  if (!Number.isFinite(stamp) || new Date(stamp).toISOString().slice(0, 19) !== normalized ||
    normalized < '1900-03-01' || normalized > '9999-01-01') return undefined;
  return stamp / 86400000 + 25569;
}

function xml(value: string) {
  return value.replace(/[^\u0009\u000A\u000D\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, '�')
    .replace(/_x([0-9a-f]{4})_/gi, '_x005F_x$1_')
    .replace(/[<>&]/g, character => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' })[character]!);
}

function calendarWorkbook(input: string, validateOnly: boolean): string {
  const [header, ...rows] = csvRecords(input);
  const expected = ['event_id', 'title', 'start_local', 'end_local', 'time_zone'];
  requireValue(new Set(header).size === header.length && expected.every(name => header.includes(name)),
    'Expected unique calendar headers including ' + expected.join(', '));
  requireValue(rows.length <= 100, 'Calendar limit is 100 events');
  const indexes = expected.map(name => header.indexOf(name));
  const review: string[][] = [['Event ID', 'Issue']];
  const events: (string | number)[][] = [['Event ID', 'Title', 'Start', 'End', 'Time zone']];
  const zones = new Map<string, boolean>();
  const ids = new Set<string>();
  rows.forEach((row, index) => {
    requireValue(row.length === header.length, 'Invalid calendar record width at row ' + (index + 2));
    const [id, title, start, end, zone] = indexes.map(column => row[column]);
    const first = excelDate(start);
    const last = excelDate(end);
    let zoneValid = zones.get(zone);
    if (zoneValid === undefined) {
      try { new Intl.DateTimeFormat('en', { timeZone: zone }); zoneValid = true; }
      catch { zoneValid = false; }
      zones.set(zone, zoneValid);
    }
    if (!id.trim() || ids.has(id)) review.push([id, 'Missing or duplicate event ID']);
    ids.add(id);
    if (first === undefined) review.push([id, 'Missing or invalid start']);
    if (last === undefined) review.push([id, 'Missing or invalid end']);
    if (first !== undefined && last !== undefined && first > last) review.push([id, 'End precedes start']);
    if (!zoneValid) review.push([id, 'Missing or invalid time zone']);
    events.push([id, title, first ?? '', last ?? '', zone]);
  });
  if (validateOnly) return '';
  const main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const pkg = 'http://schemas.openxmlformats.org/package/2006/relationships';
  const sheet = (data: (string | number)[][]) => '<worksheet xmlns="' + main + '"><sheetData>' +
    data.map((row, index) => '<row r="' + (index + 1) + '">' + row.map((cell, column) => {
      const ref = String.fromCharCode(65 + column) + (index + 1);
      return typeof cell === 'number' ? '<c r="' + ref + '" s="1"><v>' + cell + '</v></c>' :
        '<c r="' + ref + '" t="inlineStr"><is><t xml:space="preserve">' + xml(cell) + '</t></is></c>';
    }).join('') + '</row>').join('') + '</sheetData></worksheet>';
  const ct = 'application/vnd.openxmlformats-officedocument.spreadsheetml.';
  const files = {
    '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>' +
      Object.entries({ '/xl/workbook.xml': ct + 'sheet.main+xml', '/xl/styles.xml': ct + 'styles+xml',
        '/xl/worksheets/sheet1.xml': ct + 'worksheet+xml', '/xl/worksheets/sheet2.xml': ct + 'worksheet+xml' })
        .map(([part, type]) => '<Override PartName="' + part + '" ContentType="' + type + '"/>').join('') + '</Types>',
    '_rels/.rels': '<Relationships xmlns="' + pkg + '"><Relationship Id="rId1" Type="' + rel + '/officeDocument" Target="xl/workbook.xml"/></Relationships>',
    'xl/workbook.xml': '<workbook xmlns="' + main + '" xmlns:r="' + rel + '"><sheets><sheet name="Events" sheetId="1" r:id="rId1"/><sheet name="Review" sheetId="2" r:id="rId2"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships xmlns="' + pkg + '">' +
      ['worksheets/sheet1.xml', 'worksheets/sheet2.xml', 'styles.xml'].map((part, index) =>
        '<Relationship Id="rId' + (index + 1) + '" Type="' + rel + '/' + (index < 2 ? 'worksheet' : 'styles') + '" Target="' + part + '"/>').join('') + '</Relationships>',
    'xl/styles.xml': '<styleSheet xmlns="' + main + '"><numFmts count="1"><numFmt numFmtId="164" formatCode="yyyy-mm-dd hh:mm:ss"/></numFmts><fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>',
    'xl/worksheets/sheet1.xml': sheet(events),
    'xl/worksheets/sheet2.xml': sheet(review),
  };
  const bytes = zipSync(Object.fromEntries(Object.entries(files).map(([path, data]) => [path, strToU8(data)])), { level: 0 });
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return btoa(binary);
}

export function run(service: Service, input: unknown, rawOptions: unknown, validateOnly = false): Result {
  requireValue(typeof input === 'string' && input.length <= 8192, 'Input must be text up to 8192 UTF-16 units');
  const options = rawOptions === undefined ? {} : object(rawOptions);
  const permitted: readonly string[] = {
    'csv-preflight': ['required', 'key'], 'json-validation': ['required'],
    'calendar-to-excel': [], datacheck: ['required', 'key', 'reconcile'],
    securitycheck: [], privacycheck: [], outputcheck: ['schema'], fullaudit: ['required', 'key', 'reconcile', 'schema'],
  }[service.id];
  requireValue(Object.keys(options).every(key => permitted.includes(key)), 'Unsupported option');
  if (isQuality(service.id)) return { mediaType: service.output, data: runQuality(service.id, input, options) };
  switch (service.id) {
    case 'csv-preflight': return { mediaType: service.output, data: preflight(csvRecords(input), options) };
    case 'json-validation': return { mediaType: service.output, data: jsonValidation(input, options) };
    case 'calendar-to-excel': return { mediaType: service.output, base64: calendarWorkbook(input, validateOnly) };
  }
}
