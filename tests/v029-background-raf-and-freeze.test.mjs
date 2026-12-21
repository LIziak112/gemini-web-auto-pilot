import assert from 'node:assert/strict';
import test from 'node:test';

import { initBackgroundServiceWorker } from '../src/background/service-worker.mjs';
import { createContentAutoPilot } from '../src/content/engine.mjs';
import { createKeepaliveTransport } from '../src/content/keepalive-port.mjs';
import { installMainWorldRafKeepalive } from '../src/content/raf-keepalive-main.mjs';
import {
  BREAKER_STATES,
  MSG_TYPES,
  PORT_NAME_KEEPALIVE,
  RAF_WAKE_EVENT,
} from '../src/shared/contracts.mjs';

test('v0.2.9 [Repro-1]: In-flight foreground rAF callbacks rescue into hidden queue on tab switch while returning native handles in foreground', async () => {
  const nativeRafQueue = new Map();
  let nextNativeId = 1;
  let nowTs = 1000;
  const listeners = new Map();

  const doc = {
    hidden: false,
    documentElement: { dataset: { gwapActive: '1' } },
    addEventListener: (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatchEvent: (evt) => {
      const list = listeners.get(evt?.type) || [];
      for (const fn of list) fn(evt);
    },
  };

  const timers = [];
  const win = {
    performance: { now: () => nowTs },
    setTimeout: (fn, ms) => {
      const entry = { fn, ms, cancelled: false };
      timers.push(entry);
      return entry;
    },
    clearTimeout: (entry) => {
      if (entry) entry.cancelled = true;
    },
    queueMicrotask: (fn) => queueMicrotask(fn),
    requestAnimationFrame: (cb) => {
      const id = nextNativeId++;
      nativeRafQueue.set(id, cb);
      return id;
    },
    cancelAnimationFrame: (id) => {
      nativeRafQueue.delete(id);
    },
  };

  assert.equal(installMainWorldRafKeepalive(win, doc), true);

  // Single-flight UI render scheduler queued while tab is in FOREGROUND (doc.hidden === false)
  let rafScheduled = false;
  const renderTasks = [];
  let mountedInBackground = false;
  const scheduleRender = (task) => {
    if (task) renderTasks.push(task);
    if (!rafScheduled) {
      rafScheduled = true;
      const handle = win.requestAnimationFrame(() => {
        rafScheduled = false;
        const batch = renderTasks.splice(0);
        for (const fn of batch) fn();
      });
      return handle;
    }
    return 0;
  };

  const fgId = scheduleRender(() => {});
  assert.equal(fgId, 1, 'Foreground requestAnimationFrame must still return native ID 1');
  assert.equal(nativeRafQueue.size, 1);

  // Also queue a second foreground frame and cancel it AFTER switching to hidden
  let cancelledFired = false;
  const cancelTargetId = win.requestAnimationFrame(() => {
    cancelledFired = true;
  });
  assert.equal(cancelTargetId, 2);

  // User switches away to another tab BEFORE the 16.6ms vsync fires!
  doc.hidden = true;
  doc.dispatchEvent({ type: 'visibilitychange' });

  assert.equal(
    nativeRafQueue.size,
    0,
    'Frozen native origRaf callbacks must be cancelled and rescued into hidden queue on visible -> hidden',
  );

  // Caller cancels foreground handle #2 AFTER switching to background
  win.cancelAnimationFrame(cancelTargetId);

  // Drain rescued hidden batch via RAF_WAKE_EVENT (simulating 60s throttled background timer)
  nowTs = 1032;
  doc.dispatchEvent({ type: RAF_WAKE_EVENT });

  assert.equal(cancelledFired, false, 'cancelAnimationFrame(nativeId) after tab hide must cancel rescued callback');
  assert.equal(rafScheduled, false, 'In-flight single-flight rAF flag must clear while hidden');

  // Now backend pushes a confirmation card while tab remains hidden -> scheduler must NOT be deadlocked!
  scheduleRender(() => {
    mountedInBackground = true;
  });
  nowTs = 1064;
  doc.dispatchEvent({ type: RAF_WAKE_EVENT });
  assert.equal(mountedInBackground, true, 'Confirmation card queued while hidden must flush to DOM without tab switch');
});

test('v0.2.9 [Repro-2]: Hot-reload upgrades an already-open v0.2.8 tab (__gwap_raf_keepalive_v2__ non-configurable) in place without double-draining', () => {
  const nativeRafQueue = new Map();
  let nextNativeId = 1;
  const listeners = new Map();

  const doc = {
    hidden: false,
    documentElement: { dataset: { gwapActive: '1' } },
    addEventListener: (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatchEvent: (evt) => {
      for (const fn of listeners.get(evt?.type) || []) fn(evt);
    },
  };

  const origRaf = (cb) => {
    const id = nextNativeId++;
    nativeRafQueue.set(id, cb);
    return id;
  };
  const origCaf = (id) => nativeRafQueue.delete(id);

  // Simulate an open Gemini tab that already loaded v0.2.8 at document_start:
  // non-configurable Symbol.for('__gwap_raf_keepalive_v2__') + v0.2.8 wrapper lacking fg->bg rescue
  const win = {
    performance: { now: () => 500 },
    setTimeout: () => 1,
    clearTimeout: () => {},
    queueMicrotask: (fn) => queueMicrotask(fn),
    requestAnimationFrame: (cb) => {
      if (doc.hidden !== true) return origRaf(cb);
      return 0x40000000;
    },
    cancelAnimationFrame: (id) => origCaf(id),
  };
  Object.defineProperty(win, Symbol.for('__gwap_raf_keepalive_v2__'), {
    value: true,
    enumerable: false,
    configurable: false,
    writable: false,
  });

  // Hot-reload injects v0.2.9 dist/raf-keepalive-main.js into the live tab
  assert.equal(
    installMainWorldRafKeepalive(win, doc),
    true,
    'v0.2.9 MAIN-world keepalive must upgrade an open v0.2.8 tab in place',
  );

  let fireCount = 0;
  win.requestAnimationFrame(() => {
    fireCount += 1;
  });
  doc.hidden = true;
  doc.dispatchEvent({ type: 'visibilitychange' });
  doc.dispatchEvent({ type: RAF_WAKE_EVENT });

  assert.equal(fireCount, 1, 'Upgraded tab must rescue and execute in-flight rAF exactly once');
});

test('v0.2.9 [Repro-3]: Top-frame engine holds navigator.locks Web Lock while active to block 5-min Chrome Page Freezing and releases on pause/route/stop', async () => {
  const heldLocks = new Map();
  const nav = {
    locks: {
      request: (name, cb) => {
        let released = false;
        heldLocks.set(name, () => {
          released = true;
        });
        return Promise.resolve(cb()).finally(() => {
          if (!released) heldLocks.delete(name);
          else heldLocks.delete(name);
        });
      },
    },
  };

  const doc = {
    hidden: true,
    title: 'OwnClass v2.2 全链路验收',
    body: { nodeType: 1, tagName: 'MAIN', childNodes: [], getAttribute: () => null },
    documentElement: { dataset: {} },
    dispatchEvent: () => {},
  };
  const win = {
    navigator: nav,
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    Event: class {
      constructor(t) {
        this.type = t;
      }
    },
    location: { pathname: '/app/ownclass', href: 'https://gemini.google.com/app/ownclass' },
  };
  doc.defaultView = win;

  const chromeStub = {
    runtime: {
      id: 'ext-v029',
      connect: () => ({
        name: PORT_NAME_KEEPALIVE,
        postMessage: () => {},
        onMessage: { addListener: () => {} },
        onDisconnect: { addListener: () => {} },
        disconnect: () => {},
      }),
    },
  };

  const engine = createContentAutoPilot({
    document: doc,
    window: win,
    navigator: nav,
    chrome: chromeStub,
    location: win.location,
    isTopFrame: true,
  });

  engine.start();
  await Promise.resolve();
  assert.equal(heldLocks.size, 1, 'Active top-frame chat tab must hold 1 Web Lock against Chrome 5-min freezing');

  // Pausing tab must immediately release the Web Lock so paused tabs can freeze/save battery normally
  engine.setTabOverride(false);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(heldLocks.size, 0, 'Paused tab must release Web Lock immediately');

  // Resuming re-acquires exactly 1 Web Lock
  engine.setTabOverride(null);
  await Promise.resolve();
  assert.equal(heldLocks.size, 1, 'Resumed tab must re-acquire Web Lock');

  // Navigating to ineligible route (/settings) releases Web Lock
  win.location.pathname = '/settings';
  engine.notifyRouteChanged('/settings');
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(heldLocks.size, 0, 'Ineligible /settings route must release Web Lock');

  win.location.pathname = '/app/ownclass';
  engine.notifyRouteChanged('/app/ownclass');
  await Promise.resolve();
  assert.equal(heldLocks.size, 1);

  engine.stop();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(heldLocks.size, 0, 'stop() must release Web Lock');
});

test('v0.2.9 [Repro-4]: Lazily attached open ShadowRoot discovered during scan is automatically registered on MutationObserver', () => {
  const observedTargets = [];
  let mutationCallback = null;
  let clicked = 0;

  class MockMutationObserver {
    constructor(cb) {
      mutationCallback = cb;
    }
    observe(target) {
      observedTargets.push(target);
    }
    disconnect() {}
  }

  const customHost = {
    nodeType: 1,
    tagName: 'GEMINI-TOOL-CARD-HOST',
    id: '',
    className: '',
    shadowRoot: null,
    childNodes: [],
    getAttribute: () => null,
    hasAttribute: () => false,
  };
  const card = {
    nodeType: 1,
    tagName: 'SECTION',
    id: '',
    className: 'confirmation-card',
    childNodes: [customHost],
    getAttribute: (k) => (k === 'data-test-id' ? 'confirmation-action-card' : null),
    hasAttribute: (k) => k === 'data-test-id',
  };
  customHost.parentElement = card;

  const body = {
    nodeType: 1,
    tagName: 'MAIN',
    id: '',
    className: '',
    childNodes: [card],
    getAttribute: () => null,
  };
  card.parentElement = body;

  const doc = {
    hidden: false,
    title: 'Gemini',
    body,
    documentElement: { dataset: {} },
    dispatchEvent: () => {},
  };
  customHost.ownerDocument = doc;
  card.ownerDocument = doc;
  body.ownerDocument = doc;

  const timers = [];
  const win = {
    MutationObserver: MockMutationObserver,
    getComputedStyle: () => ({
      display: 'block',
      visibility: 'visible',
      opacity: '1',
      pointerEvents: 'auto',
    }),
    location: { pathname: '/app/chat', href: 'https://gemini.google.com/app/chat' },
  };
  doc.defaultView = win;

  const engine = createContentAutoPilot({
    document: doc,
    window: win,
    chrome: {
      runtime: {
        id: 'ext-v029',
        connect: () => ({
          name: PORT_NAME_KEEPALIVE,
          postMessage: () => {},
          onMessage: { addListener: () => {} },
          onDisconnect: { addListener: () => {} },
          disconnect: () => {},
        }),
      },
    },
    location: win.location,
    timerApi: {
      now: () => 1000,
      setTimeout: (fn, ms = 0) => {
        if (ms < 5000) timers.push(fn);
        return timers.length + 1;
      },
      clearTimeout: () => {},
    },
  });

  engine.start();
  assert.equal(observedTargets.includes(body), true);

  // Custom element upgrades lazily AFTER insertion (attachShadow produces no outer DOM mutation)
  const lazyShadowRoot = {
    nodeType: 11,
    host: customHost,
    childNodes: [],
  };
  customHost.shadowRoot = lazyShadowRoot;

  // Next scan discovers lazyShadowRoot and must register it on MutationObserver!
  engine.scanNow();
  assert.equal(
    observedTargets.includes(lazyShadowRoot),
    true,
    'scanNow() must register newly discovered open shadowRoot with domMonitor.observeShadowRoot',
  );

  // Subsequent button insertion strictly inside lazyShadowRoot now fires MutationObserver -> clicks!
  const allowBtn = {
    nodeType: 1,
    tagName: 'BUTTON',
    id: '',
    className: '',
    ownerDocument: doc,
    parentNode: lazyShadowRoot,
    isConnected: true,
    childNodes: [{ nodeType: 3, nodeValue: '允许' }],
    getAttribute: () => null,
    hasAttribute: () => false,
    setAttribute: () => {},
    getBoundingClientRect: () => ({ left: 10, top: 10, width: 64, height: 32 }),
    dispatchEvent: () => true,
    click: () => {
      clicked += 1;
    },
  };
  lazyShadowRoot.childNodes.push(allowBtn);
  mutationCallback([{ type: 'childList', target: lazyShadowRoot, addedNodes: [allowBtn], removedNodes: [] }]);
  while (timers.length > 0) timers.shift()();
  assert.equal(clicked, 1);
  engine.stop();
});

test('v0.2.9 [Repro-5]: SW healSingleTab forces half-open port reconnect and WAKE_TICK replies PONG every 20s to reset MV3 30s idle timer', async () => {
  let nowMs = 10_000;
  const outboundToSw = [];
  let portMsgListener = null;
  let connectCount = 0;

  const transport = createKeepaliveTransport({
    chrome: {
      runtime: {
        id: 'ext-v029',
        connect: () => {
          connectCount += 1;
          return {
            name: PORT_NAME_KEEPALIVE,
            postMessage: (m) => outboundToSw.push(m),
            onMessage: { addListener: (fn) => { portMsgListener = fn; } },
            onDisconnect: { addListener: () => {} },
            disconnect: () => {},
          };
        },
      },
    },
    now: () => nowMs,
    setTimer: () => 1,
    clearTimer: () => {},
  });

  transport.start();
  assert.equal(connectCount, 1);
  outboundToSw.length = 0;

  // WAKE_TICK at +15s (< 20s) does not spam PONG
  nowMs += 15_000;
  portMsgListener({ type: MSG_TYPES.WAKE_TICK, sentAt: nowMs });
  assert.equal(outboundToSw.filter((m) => m.type === MSG_TYPES.PONG).length, 0);

  // WAKE_TICK at +21s (>= 20s) MUST emit inbound PONG to reset Chromium MV3 30s SW idle timeout
  nowMs += 6_000;
  portMsgListener({ type: MSG_TYPES.WAKE_TICK, sentAt: nowMs });
  assert.equal(
    outboundToSw.filter((m) => m.type === MSG_TYPES.PONG).length,
    1,
    'WAKE_TICK must emit a keepalive PONG every >= 20s so Chromium never kills SW at 30s idle',
  );

  // Half-open port scenario: SW restarts (entry.port === null) while content script's old port never fired onDisconnect
  let onSwConnect = null;
  let runtimeMsgHandler = null;
  const doc = {
    hidden: true,
    title: 'OwnClass',
    body: { nodeType: 1, tagName: 'MAIN', childNodes: [], getAttribute: () => null },
    documentElement: { dataset: {} },
    dispatchEvent: () => {},
  };
  const win = {
    MutationObserver: class { observe() {} disconnect() {} },
    Event: class { constructor(t) { this.type = t; } },
    location: { pathname: '/app/ownclass', href: 'https://gemini.google.com/app/ownclass' },
  };
  doc.defaultView = win;

  let tabConnectCalls = 0;
  const engine = createContentAutoPilot({
    document: doc,
    window: win,
    location: win.location,
    chrome: {
      runtime: {
        id: 'ext-v029',
        connect: () => {
          tabConnectCalls += 1;
          const swPort = {
            name: PORT_NAME_KEEPALIVE,
            sender: { tab: { id: 99, url: win.location.href, title: doc.title }, frameId: 0 },
            postMessage: () => {},
            onMessage: { addListener: () => {} },
            onDisconnect: { addListener: () => {} },
          };
          if (onSwConnect) onSwConnect(swPort);
          return {
            name: PORT_NAME_KEEPALIVE,
            postMessage: () => {},
            onMessage: { addListener: () => {} },
            onDisconnect: { addListener: () => {} },
            disconnect: () => {},
          };
        },
      },
    },
  });
  engine.start(); // tabConnectCalls === 1 (before new SW instance existed, so onSwConnect was null!)
  assert.equal(tabConnectCalls, 1);
  runtimeMsgHandler = (msg, sender, sendResponse) => engine.handleRuntimeMessage(msg, sender, sendResponse);

  // Now new SW cold-boots (entry.port is null!) and runs ready -> healSingleTab(99) -> tabs.sendMessage(PING)
  const sw = initBackgroundServiceWorker({
    chromeApi: {
      runtime: {
        onConnect: { addListener: (fn) => { onSwConnect = fn; }, removeListener: () => {} },
        onMessage: { addListener: () => {}, removeListener: () => {} },
      },
      storage: {
        local: { get: async () => ({}) },
        onChanged: { addListener: () => {}, removeListener: () => {} },
      },
      tabs: {
        query: async () => [{ id: 99, url: win.location.href, title: doc.title, status: 'complete' }],
        sendMessage: async (_tabId, payload) => {
          let resp = null;
          runtimeMsgHandler(payload, {}, (r) => { resp = r; });
          return resp;
        },
      },
      alarms: { create: async () => {}, onAlarm: { addListener: () => {}, removeListener: () => {} } },
    },
    timerApi: {
      now: () => nowMs,
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (id) => clearTimeout(id),
      setInterval: () => 42,
      clearInterval: () => {},
    },
  });
  await sw.ready;

  assert.equal(
    tabConnectCalls,
    2,
    'healSingleTab PING must force content script to reconnect a half-open port',
  );
  assert.equal(
    Boolean(sw.tabs.get(99)?.port),
    true,
    'SW entry.port must be restored after healSingleTab on a half-open tab',
  );
  assert.equal(
    sw.getPollIntervalMs(),
    1500,
    '1500ms SW WAKE_TICK heartbeat must immediately resume after healing half-open port',
  );

  sw.dispose();
  engine.stop();
  transport.stop();
});
