import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { strFromU8, unzipSync } from 'fflate';
import { qualityExamples, run, serviceFor } from '../src/services.ts';

test('CSV Preflight uses logical rows, preserves keys and reports data defects', () => {
  const csv = '\ufeffid,name\r\n0001,"Ada, A."\r\n0001,"Ada, A."\r\n0001,"new\nname"\r\n0002\r\n';
  const result = run(serviceFor('csv-preflight'), csv, { required: ['name'], key: 'id' });
  assert.equal(result.data.records, 4);
  assert.deepEqual(result.data.issues, [
    { row: 3, issue: 'duplicate', firstRow: 2 },
    { row: 4, issue: 'conflicting_key', firstRow: 2 },
    { row: 5, issue: 'width', actual: 1 },
    { row: 5, issue: 'required', columns: ['name'] },
  ]);
});

test('CSV Preflight rejects invalid headers, quoting, and oversized inputs', () => {
  const service = serviceFor('csv-preflight');
  for (const value of ['id,id\n1,2', 'id\na"b', 'id\n"abc', 'id\n"abc"d', 'x'.repeat(8193)]) {
    assert.throws(() => run(service, value));
  }
});

test('JSON validation distinguishes broken syntax and inherited keys', () => {
  const service = serviceFor('json-validation');
  assert.equal(run(service, '{', {}).data.syntaxValid, false);
  assert.deepEqual(run(service, '{"id":null}', { required: ['id', 'constructor'] }).data,
    { valid: false, syntaxValid: true, missingKeys: ['constructor'] });
  assert.equal(run(service, '{"id":"0001"}', { required: ['id'] }).data.valid, true);
});

test('DataCheck reconciles exact decimals and reports row defects with evidence', () => {
  const service = serviceFor('datacheck');
  const csv = 'id,net,tax,total\n001,0.1,0.2,0.3\n001,0.1,0.2,0.3\n' +
    '001,999999999999999999.123456,-0.000001,999999999999999999.123455\n' +
    '002,10,2.10,12\n003,3,,3';
  const options = { key: 'id', reconcile: [{ total: 'total', addends: ['net', 'tax'] }] };
  const result = run(service, csv, options).data;
  assert.equal(result.status, 'FAIL');
  const controls = Object.fromEntries(result.controls.map(control => [control.id, control]));
  assert.equal(controls.arithmetic.examined, 4);
  assert.deepEqual(controls.arithmetic.findings.map(({ code, evidence }) => [code, evidence]), [
    ['arithmetic_mismatch', { row: 5, ruleIndex: 0, totalColumn: 4 }],
    ['invalid_decimal', { row: 6, ruleIndex: 0, columns: [3] }],
  ]);
  assert.equal(controls.duplicate.findings[0].evidence.firstRow, 2);
  assert.equal(controls.conflicting_key.findings[0].evidence.row, 4);
  assert.equal(run(service, 'id,net\n001,2').data.status, 'INCONCLUSIVE');
  for (const addends of [['net', 'net'], ['missing'], ['total'], []]) {
    assert.throws(() => run(service, csv, { reconcile: [{ total: 'total', addends }] }, true), { status: 400 });
  }
});

test('quality reports expose locations without reproducing source values', () => {
  for (const [id, expected] of Object.entries({ datacheck: 'FAIL', securitycheck: 'WARNING',
    outputcheck: 'FAIL', privacycheck: 'WARNING', fullaudit: 'FAIL' })) {
    const { input, options } = qualityExamples[id];
    const audit = run(serviceFor(id), input, options).data;
    assert.equal(audit.status, expected);
    assert.match(audit.auditId, /^[a-f0-9-]{36}$/);
    assert.ok(Number.isFinite(Date.parse(audit.auditedAt)));
    assert.equal(audit.engineVersion, '1.0.0');
    assert.doesNotMatch(JSON.stringify(audit), /example\.invalid|12\.00|ignore previous/);
    assert.ok(audit.controls.some(control => control.findings.length));
  }
  const output = serviceFor('outputcheck');
  assert.equal(run(output, '["2026-02-30"]', { schema: { type: 'array', items: { type: 'string', format: 'date' } } }).data.status, 'FAIL');
  assert.throws(() => run(output, '"sample"', { schema: { type: 'string', pattern: 'forbidden' } }), { status: 400 });
  assert.equal(run(serviceFor('securitycheck'), '  ').data.status, 'INCONCLUSIVE');
});

test('Calendar demo makes a real XLSX with date cells, review flags and inert formula text', async () => {
  const csv = await readFile(new URL('../examples/sample-calendar.csv', import.meta.url), 'utf8');
  const result = run(serviceFor('calendar-to-excel'),
    csv + 'EV-004,=5+5,2027-02-30 10:00,2027-01-13 11:00,Europe/Madrid', {});
  const zip = unzipSync(Buffer.from(result.base64, 'base64'));
  assert.match(strFromU8(zip['xl/workbook.xml']), /name="Events".+name="Review"/);
  const events = strFromU8(zip['xl/worksheets/sheet1.xml']);
  assert.match(events, /r="C2" s="1"><v>\d/);
  assert.match(events, /t="inlineStr"><is><t xml:space="preserve">=5\+5<\/t>/);
  assert.doesNotMatch(events, /<f[ >]/);
  assert.match(strFromU8(zip['xl/worksheets/sheet2.xml']), /EV-003.+Missing or invalid start/);
});

test('calendar rejects nonmatching records and checks time zone', () => {
  const service = serviceFor('calendar-to-excel');
  const header = 'event_id,title,start_local,end_local,time_zone\n';
  assert.throws(() => run(service, header + 'EV-001,Fictional'));
  const result = run(service, header + 'EV-001,Fictional,2027-01-12 11:00,2027-01-12 10:00,Mars/Phobos');
  const review = strFromU8(unzipSync(Buffer.from(result.base64, 'base64'))['xl/worksheets/sheet2.xml']);
  assert.match(review, /End precedes start/);
  assert.match(review, /Missing or invalid time zone/);
});
