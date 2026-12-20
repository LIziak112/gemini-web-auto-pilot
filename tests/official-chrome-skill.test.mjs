import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  MSG_TYPES,
  PORT_NAME_KEEPALIVE,
  SESSION_KEY_TABS,
  SW_HEARTBEAT_PERIOD_MINUTES,
} from '../src/shared/contracts.mjs';
import { initBackgroundServiceWorker } from '../src/background/service-worker.mjs';
import { bootContentScript } from '../src/content/index.mjs';
import { installMainWorldRafKeepalive } from '../src/content/raf-keepalive-main.mjs';
import { isElementVisibleAndEnabled } from '../src/shared/dom-walker.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

function readPngDimensions(filePath) {
  const buf = fs.readFileSync(filePath);
  const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.ok(buf.subarray(0, 8).equals(pngSig), `${filePath} is not a valid PNG`);
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  return { width, height };
}

function collectJsFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectJsFiles(full));
    else if (entry.isFile() && (full.endsWith('.js') || full.endsWith('.mjs'))) out.push(full);
  }
  return out;
}

test('Official Chrome Skill Rule #1 & Part 2: 16/48/128 PNG icons match exact pixel dimensions and CHROMEWEBSTORE.md exists', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'manifest.json'), 'utf8'));
  for (const sizeStr of ['16', '48', '128']) {
    const rel = manifest.icons[sizeStr];
    assert.ok(rel, `Missing icon size ${sizeStr} in manifest.json`);
    const abs = path.join(ROOT_DIR, rel);
    assert.ok(fs.existsSync(abs), `Icon file missing on disk: ${rel}`);
    const dims = readPngDimensions(abs);
    assert.deepEqual(
      dims,
      { width: Number(sizeStr), height: Number(sizeStr) },
      `Icon ${rel} must be ${sizeStr}x${sizeStr}px`,
    );
  }

  assert.ok(
    SW_HEARTBEAT_PERIOD_MINUTES >= 0.5,
    'Chrome 120+ alarms minimum periodInMinutes must be >= 0.5',
  );
  assert.ok(
    fs.existsSync(path.join(ROOT_DIR, 'CHROMEWEBSTORE.md')),
    'CHROMEWEBSTORE.md must exist at repository root',
  );
});

test('Official Chrome Skill Rule #5: Pure async/await with zero .then()/.catch() chains in src/ and dist/', () => {
  const files = [
    ...collectJsFiles(path.join(ROOT_DIR, 'src')),
    ...collectJsFiles(path.join(ROOT_DIR, 'dist')),
  ];
  for (const f of files) {
    const code = fs.readFileSync(f, 'utf8');
    assert.equal(
      /\.then\s*\(/.test(code),
      false,
      `Found .then() chain in ${path.relative(ROOT_DIR, f)} (violates Official Rule #5)`,
    );
    assert.equal(
      /\.catch\s*\(/.test(code),
      false,
      `Found .catch() chain in ${path.relative(ROOT_DIR, f)} (violates Official Rule #5)`,
    );
  }
});

test('Official Chrome Skill Rule #7 & Install Injection: storage.session survives SW restart and onInstalled auto-injects open Gemini tabs idempotently', async () => {
  const sessionStore = {};
  const localStore = {};
  const executedScripts = [];
  const updatedTabs = [];

  const createListener = () => {
    const set = new Set();
    return {
      addListener: (fn) => set.add(fn),
      removeListener: (fn) => set.delete(fn),
      emit: (...args) => {
        for (const fn of [...set]) fn(...args);
      },
    };
  };

  const makeChromeMock = () => ({
    runtime: {
      onInstalled: createListener(),
      onConnect: createListener(),
      onMessage: createListener(),
    },
    tabs: {
      onRemoved: createListener(),
      update: async (tabId, props) => {
        updatedTabs.push({ tabId, props });
      },
      query: async () => [
        { id: 401, url: 'https://gemini.google.com/app/chat-a' },
        { id: 402, url: 'https://gemini.google.com/app/chat-b' },
      ],
    },
    scripting: {
      executeScript: async (opts) => {
        executedScripts.push(opts);
      },
    },
    storage: {
      onChanged: createListener(),
      local: {
        get: async () => ({ ...localStore }),
        set: async (obj) => Object.assign(localStore, obj),
      },
      session: {
        get: async () => ({ ...sessionStore }),
        set: async (obj) => Object.assign(sessionStore, obj),
      },
    },
    alarms: {
      onAlarm: createListener(),
      create: async () => {},
    },
    action: {
      setBadgeText: async () => {},
      setBadgeBackgroundColor: async () => {},
    },
  });

  // 1. Boot SW #1, trigger onInstalled -> injects dist/content.js into open Gemini tabs 401 & 402
  const chrome1 = makeChromeMock();
  const sw1 = initBackgroundServiceWorker({ chromeApi: chrome1 });
  await sw1.ready;

  chrome1.runtime.onInstalled.emit({ reason: 'install' });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(executedScripts.length, 4);
  assert.deepEqual(executedScripts[0], {
    target: { tabId: 401, allFrames: true },
    files: ['dist/raf-keepalive-main.js'],
    world: 'MAIN',
  });
  assert.deepEqual(executedScripts[1], {
    target: { tabId: 401, allFrames: true },
    files: ['dist/content.js'],
  });

  // 2. Connect Tab 401 and report approvedCount = 6 -> persisted to chrome.storage.session
  const portMsg = createListener();
  const portDisc = createListener();
  const port401 = {
    name: PORT_NAME_KEEPALIVE,
    sender: { tab: { id: 401, url: 'https://gemini.google.com/app/chat-a', title: 'Chat A' } },
    onMessage: portMsg,
    onDisconnect: portDisc,
    postMessage: () => {},
  };
  chrome1.runtime.onConnect.emit(port401);
  portMsg.emit({
    type: MSG_TYPES.TAB_TELEMETRY,
    payload: { approvedCount: 6, breakerState: 'CLOSED', breakerReason: '' },
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sessionStore[SESSION_KEY_TABS]?.[0]?.approvedCount, 6);

  // 3. Terminate SW #1 (ephemeral ~30s timeout) and cold-boot SW #2 with same storage.session
  sw1.dispose();
  const chrome2 = makeChromeMock();
  const sw2 = initBackgroundServiceWorker({ chromeApi: chrome2 });
  await sw2.ready;

  let queryResp = null;
  chrome2.runtime.onMessage.emit(
    { type: MSG_TYPES.QUERY_ALL_TABS },
    {},
    (res) => {
      queryResp = res;
    },
  );
  assert.equal(queryResp?.ok, true);
  assert.equal(queryResp?.tabs?.length, 2);
  assert.equal(queryResp?.tabs?.[0]?.tabId, 401);
  assert.equal(queryResp?.tabs?.[0]?.approvedCount, 6);
  assert.equal(queryResp?.tabs?.[1]?.tabId, 402);
  assert.equal(queryResp?.tabs?.[1]?.approvedCount, 0);
  sw2.dispose();

  // 4. Verify bootContentScript idempotency guard (__GWAP_BOOTED__) on double injection
  const bodyChildren = [];
  const makeEl = (tag) => ({
    nodeType: 1,
    tagName: tag.toUpperCase(),
    id: '',
    style: {},
    children: [],
    childNodes: [],
    appendChild(c) {
      this.children.push(c);
      this.childNodes.push(c);
      return c;
    },
    attachShadow() {
      this.shadowRoot = makeEl('#shadow');
      return this.shadowRoot;
    },
    addEventListener() {},
    setAttribute() {},
    getAttribute() {
      return null;
    },
  });
  const doc = {
    body: {
      nodeType: 1,
      tagName: 'BODY',
      children: bodyChildren,
      childNodes: bodyChildren,
      appendChild(c) {
        bodyChildren.push(c);
        return c;
      },
    },
    createElement: makeEl,
  };
  const win = {
    location: { pathname: '/app' },
    addEventListener() {},
  };
  const env = {
    window: win,
    document: doc,
    location: win.location,
    navigator: {},
    chrome: {
      runtime: { id: 'ext-id', connect: () => null },
      storage: { local: { get: async () => ({}) }, onChanged: { addListener() {} } },
    },
  };
  const firstBoot = bootContentScript(env);
  const secondBoot = bootContentScript(env);
  assert.equal(firstBoot, secondBoot, 'Second content script injection must return existing instance');
});

test('Background Freeze Breakers (v0.1.2): MAIN-world rAF fallback when hidden & frozen CSS enter-animation opacity:0 tolerance', async () => {
  // 1. MAIN-world rAF fallback executes when doc.hidden === true even if native rAF is frozen
  let nativeRafCalls = 0;
  const mockDoc = { hidden: true };
  const mockWin = {
    performance: { now: () => 1234.5 },
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id),
    requestAnimationFrame: () => {
      nativeRafCalls += 1;
      return 1; // frozen: never invokes callback!
    },
    cancelAnimationFrame: () => {},
  };
  assert.equal(installMainWorldRafKeepalive(mockWin, mockDoc), true);

  let hiddenFrameTs = null;
  mockWin.requestAnimationFrame((ts) => {
    hiddenFrameTs = ts;
  });
  await new Promise((r) => setTimeout(r, 55));
  assert.equal(nativeRafCalls, 0, 'Hidden tab must bypass frozen native rAF');
  assert.equal(hiddenFrameTs, 1234.5, 'Hidden tab rAF callback must fire via fallback timer');

  // Foreground delegates back to native rAF untouched
  mockDoc.hidden = false;
  mockWin.requestAnimationFrame(() => {});
  assert.equal(nativeRafCalls, 1);

  // 2. Hidden tab button stuck at CSS enter-animation frame 0 (opacity: '0', 0x0 rect) is NOT rejected
  const makeFrozenBtn = (hidden) => ({
    nodeType: 1,
    tagName: 'BUTTON',
    isConnected: true,
    disabled: false,
    getAttribute: () => null,
    getBoundingClientRect: () => ({ width: 0, height: 0 }),
    ownerDocument: {
      hidden,
      defaultView: {
        getComputedStyle: () => ({
          display: 'inline-flex',
          visibility: 'visible',
          pointerEvents: 'none',
          opacity: '0',
        }),
      },
    },
  });
  assert.equal(isElementVisibleAndEnabled(makeFrozenBtn(false)), false, 'Foreground rejects opacity:0');
  assert.equal(isElementVisibleAndEnabled(makeFrozenBtn(true)), true, 'Background tolerates frozen enter-animation opacity:0');
});
