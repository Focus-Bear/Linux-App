import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  detectBrowserFromExePath,
  frameNativeMessage,
  MAX_NATIVE_MESSAGE_BYTES,
} from '../src/native-messaging/hostProtocol.js';

const LENGTH_HEADER_BYTES = 4;

function readFramedMessage(frame) {
  const bodyLength = frame.readUInt32LE(0);
  assert.equal(frame.length, LENGTH_HEADER_BYTES + bodyLength);
  return JSON.parse(frame.subarray(LENGTH_HEADER_BYTES).toString('utf8'));
}

test('the browser is identified from the parent executable path', () => {
  assert.equal(detectBrowserFromExePath('/opt/google/chrome/chrome'), 'chrome');
  assert.equal(detectBrowserFromExePath('/snap/chromium/3051/usr/lib/chromium-browser/chrome'), 'chromium');
  assert.equal(detectBrowserFromExePath('/opt/brave.com/brave/brave'), 'brave');
  assert.equal(detectBrowserFromExePath('/usr/lib/firefox-esr/firefox-esr'), 'firefox');
  assert.equal(detectBrowserFromExePath('/usr/lib/x86_64-linux-gnu/opera/opera'), 'opera');
});

test('an unrecognised parent executable is not given a browser name', () => {
  assert.equal(detectBrowserFromExePath('/opt/vivaldi/vivaldi-bin'), null);
  assert.equal(detectBrowserFromExePath('/usr/bin/bash'), null);
});

test('a message is framed with its little-endian byte length', () => {
  const message = { type: 'PONG', note: 'café' };
  const { frame, isOversized } = frameNativeMessage(message);

  assert.equal(isOversized, false);
  assert.deepEqual(readFramedMessage(frame), message);
});

test('a message over the 1 MB browser limit is replaced with an error', () => {
  const { frame, isOversized } = frameNativeMessage({
    type: 'BLOCKLIST_UPDATE',
    data: 'x'.repeat(MAX_NATIVE_MESSAGE_BYTES),
  });

  assert.equal(isOversized, true);
  assert.deepEqual(readFramedMessage(frame), {
    type: 'ERROR',
    error: 'BLOCKLIST_UPDATE exceeded 1 MB message limit',
  });
});
