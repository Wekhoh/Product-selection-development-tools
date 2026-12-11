import test from 'node:test';
import assert from 'node:assert/strict';
import { assertNoRawPii, detectRawPii, sanitizeDiagnosticText, scrubLocalUserPaths } from '../src/contracts.mjs';

test('numeric browse-node paths can identify leaf coverage while phone fields and free text stay protected', () => {
  const digits = ['176', '1234', '5678'].join('');
  const path = '201:302:' + digits;
  const audit = { coverage_audit: { leaf_categories: { [path]: 2 }, category_counts: { [path]: 3 } } };
  assert.doesNotThrow(() => assertNoRawPii(audit));
  assert.doesNotThrow(() => assertNoRawPii(JSON.stringify(audit)));
  for (const contact of [{ [digits]: 2 }, { phone: path }, { note: digits }, { note: 'Call ' + path },
    { supplier_contact: { ['86:' + digits]: 'call' } }, { misc: { [path]: 1 } }, { misc: path }]) {
    assert.throws(() => assertNoRawPii(contact), /unredacted PII/);
  }
});

test('OpenAI resource identifiers survive redaction while a phone in the same message is masked', () => {
  const phone = ['138', '1234', '5678'].join('');
  for (const prefix of ['resp_', 'msg_', 'ws_', 'rs_', 'batch_', 'file_', 'dec_', 'call_', 'req_', 'file-']) {
    const id = prefix + 'Ab_X-' + phone + '-example';
    assert.equal(detectRawPii(id), null, prefix);
    assert.equal(sanitizeDiagnosticText(id), id);
    assert.equal(detectRawPii(id + ' 联系电话 ' + phone), 'cn_mobile_number');
    assert.equal(sanitizeDiagnosticText(id + ' 联系电话 ' + phone), id + ' 联系电话 [REDACTED_PHONE]');
  }
});

test('diagnostic contact redaction preserves product specifications and machine identifiers', () => {
  const contacts = ['202-555-0147', '(202) 555-0147', '202.555.0147', '2025550147'];
  const identifiers = '2026-12-11 B020255501 ASIN 3836536005 201:2025550147:306 02025550-0147-4012-8202-555202555014 ' +
    'feed2025550147ab'.repeat(4) + ' 203.2000015 × 55.50 × 14.7 mm (8 × 2.2 × 0.6 in)';
  const raw = [...contacts, 'user@example.com', identifiers].join(' / ');
  const clean = [...contacts.map(() => '[REDACTED_PHONE]'), '[REDACTED_EMAIL]', identifiers].join(' / ');
  assert.equal(sanitizeDiagnosticText(raw), clean);
});

test('Chinese product sizes, rooms and storage tiers survive privacy checks and diagnostic redaction', () => {
  for (const description of [
    '3栋厂房', '3层收纳架', '大号3层收纳架', '中号2层展示盒', '小号4层零件架',
    '型号3层抽屉', '加厚号2层架', '底座2层防滑垫', '卡座2层隔板', '插座2层支架',
    '分区3层工具包', '展示区3层陈列架', '工作区3层工具车', 'A区2层样品盒',
    '浴室2层置物架', '卧室3层实木架', '办公室2层桌面收纳盒',
    '教室2层图书架', '画室2层画材架', '茶室2层茶杯架', '3层交叉胶合板',
  ]) {
    assert.equal(detectRawPii(description), null, description);
    assert.doesNotThrow(() => assertNoRawPii({ specification: description }));
    assert.equal(sanitizeDiagnosticText(description), description);
  }
});

test('Chinese address evidence redacts the whole contiguous building and unit number', () => {
  for (const [address, units] of [
    ['示例市样本区虚构路八十八号3栋502室', ['八十八号', '3栋', '502室']],
    ['示例县8号楼2单元1301室', ['8号楼', '2单元', '1301室']],
    ['样本区6栋501室', ['6栋', '501室']],
    ['示例工业园 A座 9楼', ['A座', '9楼']],
    ['示例小区2幢3单元601室', ['2幢', '3单元', '601室']],
    ['示例公寓12楼301室', ['12楼', '301室']],
    ['示例大厦5层办公区', ['5层']],
    ['示例写字楼 楼层：七', ['楼层：七']],
  ]) {
    assert.equal(detectRawPii(address), 'detailed_street_address', address);
    assert.throws(() => assertNoRawPii({ note: address }), /detailed_street_address/);
    const scrubbed = sanitizeDiagnosticText(address);
    assert.match(scrubbed, /\[REDACTED_(UNIT|STREET)\]/);
    for (const unit of units) assert.ok(!scrubbed.includes(unit), scrubbed);
    assert.equal(detectRawPii(scrubbed), null);
  }
  assert.equal(detectRawPii('广东深圳'), null);
});

test('scrubLocalUserPaths and sanitizeDiagnosticText redact Windows forward/backslash and POSIX user paths cleanly', () => {
  const winForward = 'C:/Users/alice/.gemini/antigravity/brain/session-1/browser_sandbox/outputs/step_1184.json';
  const winBack = 'C:\\Users\\alice\\AppData\\Local\\Temp\\step_1.json';
  const posixPath = '/Users/alice/.codex/sessions/review.json';
  const homePath = '/home/ubuntu/work/step_2.json';
  const fileUri = 'file:///C:/Users/alice/Desktop/snap.png';
  const dataUri = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

  for (const rawPath of [winForward, winBack, posixPath, homePath, fileUri]) {
    assert.notEqual(detectRawPii(rawPath), null, rawPath);
    const diag = sanitizeDiagnosticText(rawPath);
    assert.match(diag, /^\[REDACTED_PATH:[0-9a-f]+\]$/, rawPath);
    assert.equal(detectRawPii(diag), null, rawPath);
  }

  const scrubbed = scrubLocalUserPaths({
    answers: [{ evidence_ids: ['ev-peer-01', winForward, winBack, posixPath, homePath, fileUri] }],
    image_data_uri: dataUri,
    source_url: 'https://www.amazon.com/dp/B000000001',
    note: '广东深圳 100套裸货价',
  });
  assert.deepEqual(scrubbed.answers[0].evidence_ids,
    ['ev-peer-01', ...[winForward, winBack, posixPath, homePath, fileUri].map(path => scrubLocalUserPaths(path))]);
  assert.equal(scrubbed.image_data_uri, dataUri);
  assert.equal(scrubbed.source_url, 'https://www.amazon.com/dp/B000000001');
  assert.equal(scrubbed.note, '广东深圳 100套裸货价');
  assert.doesNotThrow(() => assertNoRawPii(scrubbed, 'scrubbed_review'));
});

test('private source references with spaces stay distinct and stable across receipt replay', () => {
  const paths = [
    'C:\\Users\\Local Buyer\\FBA quotes\\catalog.json',
    'C:\\Users\\Local Buyer\\FBA backup\\catalog.json',
    '/home/Local Buyer/FBA quotes/catalog.json',
    '/Users/Local Buyer/FBA backup/catalog.json',
  ];
  const refs = scrubLocalUserPaths(paths);
  assert.equal(new Set(refs).size, paths.length);
  for (const ref of refs) assert.match(ref, /^\[REDACTED_PATH:[0-9a-f]+\]$/);
  assert.deepEqual(scrubLocalUserPaths(refs), refs);
  const separate = '("' + paths[0] + '"; ' + paths[1] + ')\n' + paths[2] + '; ' + paths[3];
  assert.equal(scrubLocalUserPaths(separate), '("' + refs[0] + '"; ' + refs[1] + ')\n' + refs[2] + '; ' + refs[3]);
  assert.equal(scrubLocalUserPaths(paths[0] + ' ' + paths[1]), refs[0] + ' ' + refs[1]);
});
