import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLineBuffer } from '../src/electron/lineBuffer.js';

const MAX_PENDING_CHARS = 64;

test('a message split across chunks is delivered once it is complete', () => {
  const lineBuffer = createLineBuffer(MAX_PENDING_CHARS);

  assert.deepEqual(lineBuffer.push('{"type":"WHITELIST'), []);
  assert.deepEqual(lineBuffer.push('_UPDATE"}\n{"type":"PI'), ['{"type":"WHITELIST_UPDATE"}']);
  assert.deepEqual(lineBuffer.push('NG"}\n'), ['{"type":"PING"}']);
});

test('several messages in one chunk are all delivered and blank lines are skipped', () => {
  const lineBuffer = createLineBuffer(MAX_PENDING_CHARS);

  assert.deepEqual(lineBuffer.push('{"a":1}\n\n  \n{"b":2}\n'), ['{"a":1}', '{"b":2}']);
});

test('an unterminated message over the limit is rejected and the buffer starts afresh', () => {
  const lineBuffer = createLineBuffer(MAX_PENDING_CHARS);

  assert.throws(() => lineBuffer.push('x'.repeat(MAX_PENDING_CHARS + 1)), RangeError);
  assert.deepEqual(lineBuffer.push('{"a":1}\n'), ['{"a":1}']);
});
