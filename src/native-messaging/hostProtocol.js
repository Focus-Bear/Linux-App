// Pure helpers for the native messaging host, kept apart from host.js (which starts talking to
// the browser and the app as soon as it is loaded) so they can be unit-tested.

// Browsers disconnect a host that sends a message larger than 1 MB.
export const MAX_NATIVE_MESSAGE_BYTES = 1024 * 1024;

const LENGTH_HEADER_BYTES = 4;

// Order matters: Chromium's and Brave's executables can sit under paths that also contain
// "chrome", so the more specific names are checked first.
const BROWSER_EXECUTABLE_MARKERS = [
  ['firefox', 'firefox'],
  ['chromium', 'chromium'],
  ['brave', 'brave'],
  ['opera', 'opera'],
  ['chrome', 'chrome'],
];

export function detectBrowserFromExePath(exePath) {
  const normalisedPath = exePath.toLowerCase();
  const match = BROWSER_EXECUTABLE_MARKERS.find(([marker]) => normalisedPath.includes(marker));
  return match ? match[1] : null;
}

// Native messaging frames each JSON message with a 4-byte little-endian length.
// An oversized message is replaced with an ERROR so the browser keeps the host connected.
export function frameNativeMessage(message) {
  let body = Buffer.from(JSON.stringify(message));
  const isOversized = body.length > MAX_NATIVE_MESSAGE_BYTES;
  if (isOversized) {
    body = Buffer.from(JSON.stringify({
      type: 'ERROR',
      error: `${message.type} exceeded 1 MB message limit`,
    }));
  }
  const header = Buffer.alloc(LENGTH_HEADER_BYTES);
  header.writeUInt32LE(body.length, 0);
  return { frame: Buffer.concat([header, body]), isOversized };
}
