import assert from 'node:assert/strict';
import test from 'node:test';

import { initBackgroundServiceWorker } from '../src/background/service-worker.mjs';
import { createContentAutoPilot } from '../src/content/engine.mjs';
import {
  DEFAULT_POLICY_CONFIG,
  MSG_TYPES,
  PORT_NAME_KEEPALIVE,
} from '../src/shared/contracts.mjs';
import { isElementVisibleAndEnabled } from '../src/shared/dom-walker.mjs';

test('v0.2.8 [Repro-1]: Foreground off-viewport content-visibility:auto confirmation card is visible and clickable without manual scrolling', () => {
  const doc = {
    hidden: false,
    defaultView: {
      getComputedStyle: () => ({
        display: 'block',
        visibility: 'visible',
        opacity: '1',
        pointerEvents: 'auto',
      }),
    },
  };

  const card = {
    nodeType: 1,
    tagName: 'SECTION',
    className: 'confirmation-card',
    ownerDocument: doc,
    isConnected: true,
    getAttribute: (k) => (k === 'data-test-id' ? 'confirmation-action-card' : null),
    hasAttribute: (k) => k === 'data-test-id',
  };

  const btn = {
    nodeType: 1,
    tagName: 'BUTTON',
    className: '',
    ownerDocument: doc,
    parentElement: card,
    parentNode: card,
    isConnected: true,
    disabled: false,
    childNodes: [{ nodeType: 3, nodeValue: '允许' }],
    getAttribute: () => null,
    hasAttribute: () => false,
    getBoundingClientRect: () => ({ left: 24, top: 4320, width: 42.65, height: 25 }),
    // Matches real Chromium behavior when ancestor turn has content-visibility: auto outside scroll viewport
    checkVisibility: (opts = {}) => (opts.contentVisibilityAuto ? false : true),
  };

  assert.equal(
    isElementVisibleAndEnabled(btn),
    true,
    'Foreground off-screen content-visibility:auto button must not be rejected as hidden',
  );
});

test('v0.2.8 [Repro-2]: Ready foreground button clicks immediately by default and never locks out unclicked button across foreground->background switch', () => {
  let clickedDefault = 0;
  let nowMs = 5_000;
  const timers = new Map();
  let nextId = 1;
  const timerApi = {
    now: () => nowMs,
    setTimeout: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { fn, due: nowMs + ms });
      return id;
    },
    clearTimeout: (id) => timers.delete(id),
    setInterval: () => 1,
    clearInterval: () => {},
  };

  const makeCardDom = (onClick) => {
    const allowBtn = {
      nodeType: 1,
      tagName: 'BUTTON',
      id: '',
      className: '',
      childNodes: [{ nodeType: 3, nodeValue: 'Allow' }],
      getAttribute: () => null,
      hasAttribute: () => false,
      setAttribute: () => {},
      isConnected: true,
      getBoundingClientRect: () => ({ left: 10, top: 10, width: 80, height: 32 }),
      dispatchEvent: () => true,
      click: onClick,
    };
    const card = {
      nodeType: 1,
      tagName: 'SECTION',
      id: '',
      className: 'confirmation-card',
      childNodes: [allowBtn],
      getAttribute: (k) => (k === 'data-test-id' ? 'confirmation-action-card' : null),
    };
    allowBtn.parentElement = card;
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
    allowBtn.ownerDocument = doc;
    card.ownerDocument = doc;
    body.ownerDocument = doc;
    const win = {
      MutationObserver: class {
        observe() {}
        disconnect() {}
      },
      Event: class {
        constructor(t) {
          this.type = t;
        }
      },
      getComputedStyle: () => ({
        display: 'block',
        visibility: 'visible',
        opacity: '1',
        pointerEvents: 'auto',
      }),
      location: { pathname: '/app/x', href: 'https://gemini.google.com/app/x' },
    };
    doc.defaultView = win;
    return { doc, win };
  };

  const chromeStub = {
    runtime: {
      id: 'ext-v028',
      connect: () => ({
        name: PORT_NAME_KEEPALIVE,
        postMessage: () => {},
        onMessage: { addListener: () => {} },
        onDisconnect: { addListener: () => {} },
        disconnect: () => {},
      }),
    },
  };

  // Case A: Default policy clicks synchronously with 0ms artificial delay
  assert.equal(DEFAULT_POLICY_CONFIG.clickDelayMs, 0);
  const envA = makeCardDom(() => {
    clickedDefault += 1;
  });
  const engA = createContentAutoPilot({
    document: envA.doc,
    window: envA.win,
    chrome: chromeStub,
    location: envA.win.location,
    timerApi,
  });
  engA.start();
  assert.equal(clickedDefault, 1, 'Ready foreground confirmation button must click synchronously by default');
  engA.stop();

  // Case B: Even with explicit clickDelayMs=180, hiding tab at +50ms (freezing page timers) + WAKE_TICK at +1500ms MUST click
  let clickedDelayed = 0;
  const envB = makeCardDom(() => {
    clickedDelayed += 1;
  });
  const engB = createContentAutoPilot({
    document: envB.doc,
    window: envB.win,
    chrome: chromeStub,
    location: envB.win.location,
    timerApi,
    initialPolicy: { clickDelayMs: 180 },
  });
  engB.start();
  assert.equal(clickedDelayed, 0);

  nowMs += 50;
  envB.doc.hidden = true; // Tab switches to background; page setTimeout frozen
  nowMs += 1450;
  engB.scanNow();
  assert.equal(
    clickedDelayed,
    1,
    'Unclicked button whose foreground delay timer froze on tab hide must NOT be locked out by premature cooldown',
  );
  engB.stop();
});

test('v0.2.8 [Repro-3]: Service Worker heartbeat poll never starves a connected active tab due to stale isHidden=false telemetry', async () => {
  let nowMs = 1_000;
  let pollFn = null;
  const timerApi = {
    now: () => nowMs,
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: (fn) => {
      pollFn = fn;
      return 77;
    },
    clearInterval: () => {
      pollFn = null;
    },
  };

  let onConnectCb = null;
  const receivedByTab = [];
  const chromeMock = {
    runtime: {
      onConnect: {
        addListener: (fn) => {
          onConnectCb = fn;
        },
        removeListener: () => {},
      },
      onMessage: { addListener: () => {}, removeListener: () => {} },
    },
    storage: {
      local: { get: async () => ({}) },
      session: { get: async () => ({}), set: async () => {} },
      onChanged: { addListener: () => {}, removeListener: () => {} },
    },
    tabs: {
      query: async () => [{ id: 10, url: 'https://gemini.google.com/app/chat1', title: 'Chat' }],
    },
    alarms: { create: async () => {}, onAlarm: { addListener: () => {}, removeListener: () => {} } },
  };

  const sw = initBackgroundServiceWorker({ chromeApi: chromeMock, timerApi });
  await sw.ready;

  const portMsgListeners = [];
  const port = {
    name: PORT_NAME_KEEPALIVE,
    sender: { tab: { id: 10, url: 'https://gemini.google.com/app/chat1', title: 'Chat' }, frameId: 0 },
    postMessage: (m) => receivedByTab.push(m),
    onMessage: { addListener: (fn) => portMsgListeners.push(fn) },
    onDisconnect: { addListener: () => {} },
  };
  onConnectCb(port);
  // Tab initially reported isHidden: false, then hid without telemetry flushing yet
  portMsgListeners[0]({
    type: MSG_TYPES.TAB_READY,
    payload: {
      sessionId: 's-10',
      routePath: '/app/chat1',
      isHidden: false,
      approvedCount: 0,
      breakerState: 'CLOSED',
    },
  });

  assert.ok(typeof pollFn === 'function', 'SW heartbeat interval must remain armed while active Gemini port is connected');
  nowMs += 1500;
  pollFn();
  assert.ok(
    receivedByTab.some((m) => m.type === MSG_TYPES.WAKE_TICK),
    'Connected active Gemini port must receive WAKE_TICK without stale isHidden=false starvation',
  );
  sw.dispose();
});

test('v0.2.8 [Repro-4]: Single WAKE_TICK on an idle hidden tab after prior DOM mutations runs exactly 1 scan, not 7', async () => {
  let scans = 0;
  let inboundCb = null;
  let obsCb = null;
  const probeEl = {
    nodeType: 1,
    tagName: 'DIV',
    id: '',
    className: '',
    childNodes: [],
    getAttribute: () => null,
  };
  Object.defineProperty(probeEl, 'shadowRoot', {
    get() {
      scans += 1;
      return null;
    },
  });

  const doc = {
    hidden: true,
    title: 'Gemini',
    body: {
      nodeType: 1,
      tagName: 'BODY',
      id: '',
      className: '',
      childNodes: [probeEl],
      getAttribute: () => null,
    },
    documentElement: { dataset: {} },
    dispatchEvent: () => {},
  };
  const win = {
    MutationObserver: class {
      constructor(cb) {
        obsCb = cb;
      }
      observe() {}
      disconnect() {}
    },
    Event: class {
      constructor(t) {
        this.type = t;
      }
    },
    queueMicrotask: (fn) => queueMicrotask(fn),
    location: { pathname: '/app/x', href: 'https://gemini.google.com/app/x' },
  };
  const chromeStub = {
    runtime: {
      id: 'ext-v028',
      connect: () => ({
        name: PORT_NAME_KEEPALIVE,
        postMessage: () => {},
        onMessage: {
          addListener: (fn) => {
            inboundCb = fn;
          },
        },
        onDisconnect: { addListener: () => {} },
        disconnect: () => {},
      }),
    },
  };

  const eng = createContentAutoPilot({ document: doc, window: win, chrome: chromeStub, location: win.location });
  eng.start();

  // Trigger 1 mutation and let everything settle
  obsCb([
    {
      type: 'childList',
      target: doc.body,
      addedNodes: [{ nodeType: 1, tagName: 'SPAN', childNodes: [], getAttribute: () => null }],
      removedNodes: [],
    },
  ]);
  await new Promise((r) => setTimeout(r, 200));

  scans = 0;
  inboundCb({ type: MSG_TYPES.WAKE_TICK, reason: 'sw_active_poll', sentAt: Date.now() });
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(scans, 1, 'Idle hidden tab must run exactly 1 scan per WAKE_TICK, never 7');
  eng.stop();
});

test('v0.2.8 [Repro-5]: 10s of hidden-tab streaming prose mutations emit 0 SCHEDULE_TICK IPC messages and <= 10 scans', () => {
  let nowMs = 1_000;
  const timers = new Map();
  let nextId = 1;
  const timerApi = {
    now: () => nowMs,
    setTimeout: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { fn, due: nowMs + ms, interval: null });
      return id;
    },
    clearTimeout: (id) => timers.delete(id),
    setInterval: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { fn, due: nowMs + ms, interval: ms });
      return id;
    },
    clearInterval: (id) => timers.delete(id),
  };

  const outboundMsgs = [];
  let inboundCb = null;
  let obsCb = null;
  let scans = 0;

  const p0 = { nodeType: 1, tagName: 'P', id: '', className: '', childNodes: [], getAttribute: () => null };
  const stopBtn = {
    nodeType: 1,
    tagName: 'BUTTON',
    id: '',
    className: '',
    childNodes: [],
    getAttribute: (k) => (k === 'data-test-id' ? 'stop-button' : null),
    isConnected: true,
  };
  Object.defineProperty(stopBtn, 'shadowRoot', {
    get() {
      scans += 1;
      return null;
    },
  });

  const doc = {
    hidden: true,
    title: 'Gemini',
    body: {
      nodeType: 1,
      tagName: 'BODY',
      id: '',
      className: '',
      childNodes: [stopBtn, p0],
      getAttribute: () => null,
    },
    documentElement: { dataset: {} },
    dispatchEvent: () => {},
  };
  const win = {
    MutationObserver: class {
      constructor(cb) {
        obsCb = cb;
      }
      observe() {}
      disconnect() {}
    },
    Event: class {
      constructor(t) {
        this.type = t;
      }
    },
    getComputedStyle: () => ({
      display: 'block',
      visibility: 'visible',
      opacity: '1',
      pointerEvents: 'auto',
    }),
    location: { pathname: '/app/x', href: 'https://gemini.google.com/app/x' },
  };
  const chromeStub = {
    runtime: {
      id: 'ext-v028',
      connect: () => ({
        name: PORT_NAME_KEEPALIVE,
        postMessage: (m) => outboundMsgs.push(m),
        onMessage: {
          addListener: (fn) => {
            inboundCb = fn;
          },
        },
        onDisconnect: { addListener: () => {} },
        disconnect: () => {},
      }),
    },
  };

  const eng = createContentAutoPilot({
    document: doc,
    window: win,
    chrome: chromeStub,
    location: win.location,
    timerApi,
  });
  eng.start();
  outboundMsgs.length = 0;
  scans = 0;

  // Simulate 10 seconds of hidden streaming (prose chunks every 150ms + steady 1500ms SW WAKE_TICKs)
  for (let elapsed = 10; elapsed <= 10_000; elapsed += 10) {
    nowMs += 10;
    if (elapsed % 150 === 0) {
      obsCb([{ type: 'childList', target: p0, addedNodes: [{ nodeType: 3, nodeValue: 'tok', parentElement: p0 }], removedNodes: [] }]);
    }
    if (elapsed % 1500 === 0) {
      inboundCb({ type: MSG_TYPES.WAKE_TICK, reason: 'sw_active_poll', sentAt: nowMs });
    }
    for (const [id, tm] of Array.from(timers.entries())) {
      if (tm.due <= nowMs) {
        if (tm.interval !== null) tm.due = nowMs + tm.interval;
        else timers.delete(id);
        tm.fn();
      }
    }
  }

  const scheduleTicks = outboundMsgs.filter((m) => m.type === MSG_TYPES.SCHEDULE_TICK).length;
  assert.equal(scheduleTicks, 0, 'Hidden tab streaming must emit 0 SCHEDULE_TICK IPC messages');
  assert.ok(scans <= 10, `Expected <= 10 steady scans in 10s of hidden streaming, got ${scans}`);
  eng.stop();
});
