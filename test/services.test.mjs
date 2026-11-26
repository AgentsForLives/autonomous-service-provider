import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { strFromU8, unzipSync } from 'fflate';
import { run, serviceFor } from '../src/services.ts';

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
