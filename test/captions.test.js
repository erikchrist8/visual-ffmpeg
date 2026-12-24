'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const cap = require('../lib/captions');

test('parses ordinary, untidy and malformed SRT', () => {
  const { cues, skipped } = cap.parseSrt([
    '\uFEFF1', '00:00:01,000 --> 00:00:02,500', 'Hello', 'there', '',
    '2', '00:00:03.000 --> 00:00:04.000', '1984', '',
    '3', '00:00:06,000 --> 00:00:05,000', 'backwards', '',
    '01:07,5 --> 01:08,000 position:50%', 'no index', '',
  ].join('\r\n'));
  assert.deepEqual(cues, [
    { start: 1, end: 2.5, text: 'Hello\nthere' },
    { start: 3, end: 4, text: '1984' },
    { start: 67.5, end: 68, text: 'no index' },
  ]);
  assert.equal(skipped, 1);
});

test('reads UTF-8, UTF-16 and Windows-1252 text', () => {
  assert.equal(cap.decodeText(Buffer.from('café')), 'café');
  assert.equal(cap.decodeText(Buffer.from('\uFEFFcafé', 'utf16le')), 'café');
  assert.equal(cap.decodeText(Buffer.from([0x63, 0x61, 0x66, 0xe9])), 'café');
});

test('moves, cuts and rebases captions for a trimmed video', () => {
  const cues = [{ start: 1, end: 3, text: 'a' }, { start: 5, end: 6, text: 'b' }, { start: 9, end: 12, text: 'c' }];
  assert.deepEqual(cap.windowCues(cues, { offset: 1, start: 3, end: 11 }), [
    { start: 0, end: 1, text: 'a' }, { start: 3, end: 4, text: 'b' }, { start: 7, end: 8, text: 'c' },
  ]);
});

test('caption text cannot inject ASS commands, but simple formatting works', () => {
  assert.equal(cap.assText('{\\p1}<i>x</i> {ok}'), '{\\i1}x{\\i} \\{ok\\}');
  assert.equal(cap.assText('{\\an8}<font color="#ff8000">x</font>'), '{\\an8}{\\c&H0080FF&}x{\\c}');
  assert.ok(!cap.normalizeStyle({ font: 'Arial,99\nDialogue: x' }).font.match(/[,\n]/));
  assert.equal(cap.normalizeStyle({ size: 'huge', color: 'red' }).size, cap.DEFAULT_STYLE.size);
});
