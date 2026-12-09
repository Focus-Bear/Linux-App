#!/usr/bin/env node

/**
 * Native Messaging Host for Focus Bear
 * Connects to Electron app via Unix socket for bidirectional communication
 */

import { appendFileSync, readlinkSync } from 'fs';
import { createConnection } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import { detectBrowserFromExePath, frameNativeMessage } from './hostProtocol.js';

// Must match SOCKET_PATH in main.js
const SOCKET_PATH = '/tmp/focusbear.sock';

const LOG_PATH = join(tmpdir(), 'focusbear-native-host.log');

const SESSION_REQUESTS = new Set ([
  'REQUEST_SESSION_START',
  'REQUEST_SESSION_PAUSE',
  'REQUEST_SESSION_RESUME',
  'REQUEST_SESSION_CANCEL'
]);

// Must match the add-on ID in the Firefox native messaging manifest written by main.js
const FIREFOX_EXTENSION_ID = 'focusbear@focusbear.io';
const HEARTBEAT_INTERVAL_MS = 10000;

let appSocket = null;
let socketBuf = '';
let isConnectedToApp = false;
let pendingBlocklistCallback = null;
let pendingBlocklistTimeout = null;

// Native messaging uses length-prefixed JSON messages
function sendMessage(message) {
  const { frame, isOversized } = frameNativeMessage(message);
  if (isOversized) log(`Message ${message.type} is over the 1 MB limit; sent an ERROR instead`);
  process.stdout.write(frame);
}

function readMessage(callback) {
  let buffer = Buffer.alloc(0);

  process.stdin.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);

    while (buffer.length >= 4) {
      const msgLen = buffer.readUInt32LE(0);
      if (buffer.length < 4 + msgLen) break;
      try {
        callback(JSON.parse(buffer.slice(4, 4 + msgLen).toString('utf8')));
      } catch (error) {
        log(`Error parsing stdin message: ${error.message}`);
      }
      buffer = buffer.slice(4 + msgLen);
    }
  });
}

// Log to a file since stdout is used for messaging
function log(message) {
  try {
    appendFileSync(LOG_PATH, `[${new Date().toISOString()}] ${message}\n`);
  } catch {
    // Ignore
  }
}

// Browser identification
const LAUNCH_ARGS = process.argv.slice(2);
const LAUNCHED_BY_CHROMIUM_FAMILY = LAUNCH_ARGS.some(a => a.startsWith('chrome-extension://'));

// Firefox launches the host with the manifest path and the add-on ID as arguments.
const LAUNCHED_BY_FIREFOX = LAUNCH_ARGS.includes(FIREFOX_EXTENSION_ID);

function detectBrowserFromParent() {
  try {
    const exePath = readlinkSync(`/proc/${process.ppid}/exe`);
    const browser = detectBrowserFromExePath(exePath);
    if (!browser) log(`Parent executable not recognised: ${exePath}`);
    return browser;
  } catch (error) {
    log(`Could not read parent process: ${error.message}`);
    return null;
  }
}

// Identify the browser from the host's own launch, so the first handshake and the heartbeat
// carry the right name instead of waiting for the extension's PING. "chrome" for an unrecognised
// Chromium-family parent is only a guess, so it is reported as not identified by the host and
// the app will not close a browser on the strength of it.
function identifyBrowser() {
  const browserFromParent = detectBrowserFromParent();
  if (browserFromParent) return { browserId: browserFromParent, identifiedByHost: true };
  if (LAUNCHED_BY_FIREFOX) return { browserId: 'firefox', identifiedByHost: true };
  if (LAUNCHED_BY_CHROMIUM_FAMILY) return { browserId: 'chrome', identifiedByHost: false };
  return { browserId: null, identifiedByHost: false };
}

const identifiedBrowser = identifyBrowser();
let cachedBrowserId = identifiedBrowser.browserId;
const browserIdentifiedByHost = identifiedBrowser.identifiedByHost;
log(`Detected Browser: ${cachedBrowserId ?? 'unknown'} (by host: ${browserIdentifiedByHost})`);

function sendToApp(message) {
  appSocket.write(JSON.stringify(message) + '\n');
}

function announceBrowserToApp(type) {
  sendToApp({
    type,
    browser: cachedBrowserId,
    identifiedByHost: browserIdentifiedByHost,
    timestamp: Date.now(),
  });
}

// Connect to Electron app via Unix socket
function connectToApp() {
  log('Attempting to connect to Electron app socket...');

  appSocket = createConnection(SOCKET_PATH);

  appSocket.on('connect', () => {
    socketBuf = '';
    log('Connected to Electron app via socket');
    isConnectedToApp = true;

    // Send initial handshake — include cached browser ID if known (covers reconnects)
    announceBrowserToApp('NATIVE_HOST_CONNECTED');
  });

  appSocket.on('data', (data) => {
    socketBuf += data.toString('utf8');
    const lines = socketBuf.split('\n');
    socketBuf = lines.pop();

    lines.filter(line => line.trim()).forEach(line => {
      try {
        const message = JSON.parse(line);
        log(`Received from app: ${JSON.stringify(message)}`);

        if (message.type === 'BLOCKLIST_UPDATE') {
          log(`Forwarding blocklist update to extension (${message.data.length} entries)`);
          sendMessage({
            type: 'BLOCKLIST_UPDATE',
            data: message.data,
            timestamp: Date.now()
          });
        } else if (message.type === 'WHITELIST_UPDATE') {
          log(`Forwarding whitelist update to extension (${message.data.length} entries)`);
          sendMessage({
            type: 'WHITELIST_UPDATE',
            data: message.data,
            timestamp: Date.now()
          });
        } else if (message.type === 'WHITELIST_RESPONSE') {
          log(`Forwarding whitelist response to extension (${message.data.length} entries)`);
          sendMessage({
            type: 'WHITELIST_RESPONSE',
            data: message.data,
            timestamp: Date.now()
          });
        } else if (message.type === 'BLOCKLIST_RESPONSE') {
          if (pendingBlocklistCallback) {
            const cb = pendingBlocklistCallback;
            pendingBlocklistCallback = null;
            clearTimeout(pendingBlocklistTimeout);
            pendingBlocklistTimeout = null;
            cb(null, message.data);
          }
        } else if (typeof message.type === 'string' && message.type.startsWith('SESSION_')) {
          log(`Forwarding ${message.type} to extension`);
          sendMessage({ ...message, timestamp: message.timestamp ?? Date.now() });
        }
      } catch (error) {
        log(`Error parsing socket message: ${error.message}`);
      }
    });
  });

  appSocket.on('error', (error) => {
    log(`Socket error: ${error.message}`);
    isConnectedToApp = false;
  });

  appSocket.on('close', () => {
    log('Socket connection closed. Will retry...');
    socketBuf = '';
    isConnectedToApp = false;
    appSocket = null;

    // Retry connection after 2 seconds
    setTimeout(connectToApp, 2000);
  });
}

// Request blocklist from app via socket
function requestBlocklist(callback) {
  if (!isConnectedToApp || !appSocket) {
    log('Not connected to app, cannot retrieve blocklist');
    callback(new Error('Not connected to app'), []);
    return;
  }

  if (pendingBlocklistCallback) {
    callback(new Error('Request already pending'), []);
    return;
  }

  log('Requesting blocklist from app via socket...');
  pendingBlocklistCallback = callback;
  pendingBlocklistTimeout = setTimeout(() => {
    log('Blocklist request timed out');
    pendingBlocklistCallback = null;
    pendingBlocklistTimeout = null;
    callback(new Error('Timeout'), []);
  }, 5000);

  appSocket.write(JSON.stringify({ type: 'GET_BLOCKLIST' }) + '\n');
}

log('Native messaging host started');

// When extension is disabled/removed, Firefox closes stdin — exit cleanly so
// Electron's socket close handler detects the disconnection immediately.
process.stdin.on('end', () => {
  log('stdin closed (extension disconnected), exiting');
  if (appSocket) appSocket.end();
  process.exit(0);
});

// Connect to Electron app
connectToApp();

// Setup Heartbeat for extension detection.
setInterval(() => {
  if (isConnectedToApp && appSocket && cachedBrowserId) {
    announceBrowserToApp('PING');
  }
}, HEARTBEAT_INTERVAL_MS);

// Handle messages from the extension
readMessage((message) => {
  log(`Received from extension: ${JSON.stringify(message)}`);

  if (SESSION_REQUESTS.has(message.type)) {
    if (isConnectedToApp && appSocket) {
      appSocket.write(JSON.stringify({ ...message, timestamp: Date.now() }) + '\n');
    } else {
      log(`Not connected to app, ${message.type} not forwarded`);
      sendMessage({ type: 'ERROR', error: "Not connected to app", requestType: message.type});
    }
    return;
  }

  switch (message.type) {
    case 'GET_BLOCKLIST':
      requestBlocklist((error, blocklist) => {
        if (error) {
          log(`Error getting blocklist: ${error.message}`);
          sendMessage({
            type: 'ERROR',
            error: error.message
          });
        } else {
          log(`Sending blocklist to extension: ${blocklist.length} entries`);
          sendMessage({
            type: 'BLOCKLIST_RESPONSE',
            data: blocklist,
            timestamp: Date.now()
          });
        }
      });
      break;

    case 'PING': {
      // Extension-driven: only answers the extension (PONG) and update browser ID
      // Heartbeat pings to the app come from the heartbeat above, not here
      log('Received ping, sending pong');
      // The host's own detection will win, never accept "firefox" from a Chromium launch.
      const claimOk = message.browser && !browserIdentifiedByHost && !(LAUNCHED_BY_CHROMIUM_FAMILY && message.browser === 'firefox');
      const browserChanged = claimOk && message.browser !== cachedBrowserId;
      if (claimOk) {
        cachedBrowserId = message.browser;
      }
      sendMessage({
        type: 'PONG',
        timestamp: Date.now(),
        connectedToApp: isConnectedToApp
      });
      if (isConnectedToApp && appSocket && browserChanged) {
        announceBrowserToApp('NATIVE_HOST_CONNECTED');
      }
      break;
    }

    case 'GET_WHITELIST':
      log('Forwarding GET_WHITELIST to app');
      if (isConnectedToApp && appSocket) {
        appSocket.write(JSON.stringify({ type: 'GET_WHITELIST' }) + '\n');
      } else {
        log('Not connected to app, sending empty whitelist response');
        sendMessage({ type: 'WHITELIST_RESPONSE', data: [] });
      }
      break;

    case 'WHITELIST_UPDATE':
      log(`Forwarding whitelist update to app (${message.data.length} entries)`);
      if (isConnectedToApp && appSocket) {
        appSocket.write(JSON.stringify({
          type: 'WHITELIST_UPDATE',
          data: message.data,
          timestamp: Date.now()
        }) + '\n');
      } else {
        log('Not connected to app, whitelist update not forwarded');
      }
      break;

    default:
      log(`Unknown message type: ${message.type}`);
      sendMessage({
        type: 'ERROR',
        error: `Unknown message type: ${message.type}`
      });
  }
});

// Handle process termination
process.on('SIGTERM', () => {
  log('Received SIGTERM, closing socket and exiting');
  if (appSocket) {
    appSocket.end();
  }
  process.exit(0);
});

process.on('SIGINT', () => {
  log('Received SIGINT, closing socket and exiting');
  if (appSocket) {
    appSocket.end();
  }
  process.exit(0);
});

log('Native host ready, waiting for messages');
