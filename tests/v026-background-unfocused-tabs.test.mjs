import assert from 'node:assert/strict';
import test from 'node:test';
import { initBackgroundServiceWorker } from '../src/background/service-worker.mjs';
import { createContentAutoPilot } from '../src/content/engine.mjs';
import { installMainWorldRafKeepalive } from '../src/content/raf-keepalive-main.mjs';
import {
  DEFAULT_POLICY_CONFIG,
  MSG_TYPES,
  PORT_NAME_KEEPALIVE,
  RAF_WAKE_EVENT,
} from '../src/shared/contracts.mjs';
import { isElementVisibleAndEnabled } from '../src/shared/dom-walker.mjs';
import { selectBestActions } from '../src/shared/matcher.mjs';

function createEvent() {
  const listeners = new Set();
  return {
    addListener: (fn) => listeners.add(fn),
    removeListener: (fn) => listeners.delete(fn),
    emit: (...args) => {
      for (const fn of Array.from(listeners)) fn(...args);
    },
  };
}

function createHiddenDom(pathname = '/app/ownclass-v22') {
  const docListeners = new Map();
  const observers = [];

  class FakeMutationObserver {
    constructor(cb) {
      this.cb = cb;
      observers.push(this);
    }
    observe() {}
    disconnect() {}
  }

  let docRef = null;

  const makeEl = (tag, attrs = {}, styleInit = {}) => {
    const attrMap = new Map(Object.entries(attrs).map(([k, v]) => [k, String(v)]));
    const clickListeners = [];
    const node = {
      nodeType: 1,
      tagName: String(tag || 'div').toUpperCase(),
      id: attrMap.get('id') || '',
      className: attrMap.get('class') || '',
      disabled: attrMap.has('disabled'),
      isConnected: true,
      parentNode: null,
      parentElement: null,
      childNodes: [],
      children: [],
      shadowRoot: null,
      ownerDocument: null,
      _style: {
        display: 'block',
        visibility: 'visible',
        opacity: '1',
        pointerEvents: 'auto',
        transitionDuration: '0s',
        animationName: 'none',
        ...styleInit,
      },
      _anims: [],
      getAnimations() {
        return this._anims;
      },
      getAttribute(k) {
        return attrMap.has(k) ? attrMap.get(k) : null;
      },
      hasAttribute(k) {
        return attrMap.has(k);
      },
      setAttribute(k, v) {
        const sv = String(v);
        attrMap.set(k, sv);
        if (k === 'id') this.id = sv;
        if (k === 'class') this.className = sv;
      },
      appendChild(child) {
        child.parentNode = this;
        child.parentElement = this;
        child.ownerDocument = docRef;
        child.isConnected = true;
        this.childNodes.push(child);
        if (child.nodeType === 1) this.children.push(child);
        return child;
      },
      querySelector() {
        return null;
      },
      getBoundingClientRect() {
        return { left: 10, top: 4200, width: 88, height: 36, x: 10, y: 4200 };
      },
      checkVisibility(opts = {}) {
        if (this._style.display === 'none' || this._style.visibility === 'hidden') return false;
        if (opts.checkOpacity && Number.parseFloat(this._style.opacity) === 0) return false;
        return true;
      },
      focus() {},
      dispatchEvent() {
        return true;
      },
      addEventListener(type, fn) {
        if (type === 'click') clickListeners.push(fn);
      },
      click() {
        for (const fn of clickListeners) fn({ type: 'click', target: this });
      },
    };
    Object.defineProperty(node, 'textContent', {
      get() {
        return this.childNodes.map((c) => (c.nodeType === 3 ? c.nodeValue : c.textContent || '')).join('');
      },
      set(val) {
        this.childNodes = [{ nodeType: 3, nodeValue: String(val ?? ''), parentNode: this, parentElement: this }];
        this.children = [];
      },
    });
    return node;
  };

  const body = makeEl('body');
  const main = makeEl('main');
  body.appendChild(main);

  const win = {
    MutationObserver: FakeMutationObserver,
    Event: class FakeEvent {
      constructor(type) {
        this.type = type;
      }
    },
    PointerEvent: class FakePointerEvent {
      constructor(type, init) {
        this.type = type;
        Object.assign(this, init);
      }
    },
    MouseEvent: class FakeMouseEvent {
      constructor(type, init) {
        this.type = type;
        Object.assign(this, init);
      }
    },
    performance: { now: () => 1000 },
    location: { pathname, href: `https://gemini.google.com${pathname}` },
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    // Simulate Chrome 5-minute Intensive Wake-Up Throttling (60s frozen setTimeout)
    setTimeout: () => 9001,
    clearTimeout: () => {},
    getComputedStyle: (el) => el?._style || null,
  };
  win.window = win;

  const doc = {
    hidden: true,
    visibilityState: 'hidden',
    title: 'OwnClass v2.2 全链路验收',
    defaultView: win,
    documentElement: { dataset: { gwapActive: '1' } },
    body,
    createElement: (tag, attrs, styleInit) => {
      const n = makeEl(tag, attrs, styleInit);
      n.ownerDocument = doc;
      return n;
    },
    createTextNode: (txt) => ({ nodeType: 3, nodeValue: String(txt ?? '') }),
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
    dispatchEvent(evt) {
      for (const fn of Array.from(docListeners.get(evt.type) || [])) fn(evt);
      return true;
    },
  };
  docRef = doc;
  body.ownerDocument = doc;
  main.ownerDocument = doc;

  const emitMutations = (records) => {
    for (const obs of observers) obs.cb(records);
  };

  return { doc, win, body, main, makeEl, emitMutations };
}

test('v0.2.6 [Repro-1]: SW cold boot / unpacked reload immediately heals disconnected background tabs without waiting for Popup or 30s alarm, and coalesces concurrent QUERY_ALL_TABS heals', async () => {
  const onMessage = createEvent();
  const pinged = [];
  const injected = [];

  const chromeApi = {
    runtime: {
      onInstalled: createEvent(),
      onUpdateAvailable: createEvent(),
      onStartup: createEvent(),
      onConnect: createEvent(),
      onMessage,
    },
    storage: {
      local: { get: async () => ({}) },
      session: { get: async () => ({}), set: async () => {} },
      onChanged: createEvent(),
    },
    tabs: {
      query: async () => [
        {
          id: 77,
          url: 'https://gemini.google.com/app/ownclass-v22',
          title: 'OwnClass v2.2 全链路验收',
          status: 'complete',
          discarded: false,
          frozen: false,
        },
      ],
      sendMessage: async (tabId, payload, opts) => {
        pinged.push({ tabId, type: payload?.type, frameId: opts?.frameId });
        throw new Error('Could not establish connection. Receiving end does not exist.');
      },
      update: async () => ({}),
      onRemoved: createEvent(),
      onReplaced: createEvent(),
      onUpdated: createEvent(),
    },
    scripting: {
      executeScript: async ({ target, files, world }) => {
        injected.push({ tabId: target.tabId, files, world: world || 'ISOLATED' });
      },
    },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    alarms: { create: async () => {}, onAlarm: createEvent() },
  };

  const sw = initBackgroundServiceWorker({ chromeApi });
  try {
    await sw.ready;
    await new Promise((r) => setTimeout(r, 25));

    assert.equal(
      pinged.length,
      1,
      'Cold-booted SW must immediately probe disconnected non-frozen background tab #77 without waiting 30s for alarm or Popup open',
    );
    assert.equal(
      injected.length,
      2,
      'Unreachable background tab #77 must immediately receive MAIN + ISOLATED scripts so Web Lock and MutationObserver resume',
    );

    // Concurrent/follow-up QUERY_ALL_TABS within cooldown window must NOT double-inject tab #77
    await new Promise((resolve) => {
      onMessage.emit({ type: MSG_TYPES.QUERY_ALL_TABS, heal: 'disconnected' }, {}, resolve);
    });
    assert.equal(pinged.length, 1, 'Recent injection cooldown must prevent redundant PING storm');
    assert.equal(injected.length, 2, 'Recent injection cooldown must prevent duplicate executeScript');
  } finally {
    sw.dispose();
  }
});

test('v0.2.6 [Repro-2]: Hidden background tab drains microtask-chained rAF -> Promise.then -> rAF pipelines AND triggers post-wake DOM scan under 60s throttled setTimeout', async () => {
  const { doc, win, main, emitMutations } = createHiddenDom('/app/async-raf');
  installMainWorldRafKeepalive(win, doc);

  let nowMs = 50_000;
  // Simulate frozen 60s background setTimeout: timer callbacks are NEVER invoked during this test!
  const frozenTimerApi = {
    now: () => nowMs,
    setTimeout: () => 888,
    clearTimeout: () => {},
  };

  const inboundOnPort = new Set();
  const outboundMessages = [];
  const chromeMock = {
    runtime: {
      id: 'ext-v026',
      connect: () => ({
        name: PORT_NAME_KEEPALIVE,
        postMessage: (m) => outboundMessages.push(m),
        disconnect: () => {},
        onMessage: { addListener: (fn) => inboundOnPort.add(fn) },
        onDisconnect: { addListener: () => {} },
      }),
    },
  };

  const engine = createContentAutoPilot({
    document: doc,
    window: win,
    chrome: chromeMock,
    location: win.location,
    timerApi: frozenTimerApi,
    initialPolicy: DEFAULT_POLICY_CONFIG,
  });
  engine.start();

  let allowClicks = 0;
  let rafStage = 0;

  // Framework streaming pipeline: rAF #1 -> Promise microtask -> rAF #2 -> mount card + async MutationObserver microtask
  win.requestAnimationFrame(() => {
    rafStage = 1;
    void Promise.resolve().then(() => {
      win.requestAnimationFrame(() => {
        rafStage = 2;
        const card = doc.createElement('section', {
          'data-card-style': 'draftApproval',
          'data-test-id': 'confirmation-action-card',
        });
        const btn = doc.createElement('button');
        const span = doc.createElement('span');
        span.textContent = '允许';
        btn.appendChild(span);
        btn.addEventListener('click', () => {
          allowClicks += 1;
        });
        card.appendChild(btn);
        main.appendChild(card);

        // Real Blink delivers MutationObserver records asynchronously in a microtask!
        queueMicrotask(() => {
          emitMutations([{ type: 'childList', target: main, addedNodes: [card], removedNodes: [] }]);
        });
      });
    });
  });

  // Single unthrottled WAKE_TICK arrives from Service Worker while setTimeout is completely frozen
  for (const fn of inboundOnPort) {
    fn({ type: MSG_TYPES.WAKE_TICK, reason: 'sw_active_poll', sentAt: nowMs });
  }

  // Allow microtasks ONLY to drain (10ms real tick on test runner, frozenTimerApi in engine/MAIN never fires!)
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(rafStage, 2, 'RAF_WAKE_EVENT must drain microtask-chained rAF #1 -> Promise.then -> rAF #2');
  assert.equal(
    allowClicks,
    1,
    'Hidden tab must auto-click confirmation card mounted via microtask-chained rAF on a single WAKE_TICK without setTimeout',
  );
  assert.equal(engine.getStateSnapshot().approvedCount, 1);

  engine.stop();
});

test('v0.2.6 [Repro-3]: Hidden background tab auto-clicks IntersectionObserver-gated CSS-transition confirmation card (0 active WebAnimations) while rejecting static opacity:0 traps and explicit pointer-events:none buttons', () => {
  const { doc, main } = createHiddenDom('/app/io-gated');

  // 1. Pre-reveal confirmation-action-card waiting on IntersectionObserver (which never fires in hidden tabs):
  //    opacity: 0, pointer-events: none, transition-duration: 0.25s, 0 running WebAnimations
  const ioCard = doc.createElement(
    'section',
    {
      class: 'fade-pending',
      'data-card-style': 'draftApproval',
      'data-test-id': 'confirmation-action-card',
    },
    {
      opacity: '0',
      pointerEvents: 'none',
      transitionDuration: '0.25s',
    },
  );
  const ioAllowBtn = doc.createElement(
    'button',
    { type: 'button' },
    {
      opacity: '1',
      pointerEvents: 'none', // inherited from ioCard
    },
  );
  ioAllowBtn.textContent = '允许';
  ioCard.appendChild(ioAllowBtn);
  main.appendChild(ioCard);

  assert.equal(
    isElementVisibleAndEnabled(ioAllowBtn),
    true,
    'Hidden tab must allow button inside IntersectionObserver-gated transitioning confirmation-action-card',
  );
  const picked = selectBestActions(doc.body, DEFAULT_POLICY_CONFIG, { routePath: '/app/io-gated' }, 1000);
  assert.equal(picked.length, 1);
  assert.equal(picked[0].button, ioAllowBtn);

  // 2. Guardrail A: Static opacity:0 honeypot trap (transitionDuration: 0s, 0 animations) MUST STILL BE REJECTED
  const staticTrapCard = doc.createElement(
    'section',
    {
      'data-card-style': 'draftApproval',
      'data-test-id': 'confirmation-action-card',
    },
    {
      opacity: '0',
      pointerEvents: 'none',
      transitionDuration: '0s',
    },
  );
  const staticTrapBtn = doc.createElement('button', {}, { opacity: '0', pointerEvents: 'none', transitionDuration: '0s' });
  staticTrapBtn.textContent = '允许';
  staticTrapCard.appendChild(staticTrapBtn);
  main.appendChild(staticTrapCard);
  assert.equal(
    isElementVisibleAndEnabled(staticTrapBtn),
    false,
    'Static opacity:0 trap with 0s transitionDuration must still be rejected even inside a card',
  );

  // 3. Guardrail B: Explicitly pointer-events:none button inside visible opacity:1 / pointer-events:auto card MUST STILL BE REJECTED
  const normalCard = doc.createElement(
    'section',
    {
      'data-card-style': 'draftApproval',
      'data-test-id': 'confirmation-action-card',
    },
    {
      opacity: '1',
      pointerEvents: 'auto',
      transitionDuration: '0.25s',
    },
  );
  const disabledPeBtn = doc.createElement('button', {}, { opacity: '1', pointerEvents: 'none' });
  disabledPeBtn.textContent = '允许';
  normalCard.appendChild(disabledPeBtn);
  main.appendChild(normalCard);
  assert.equal(
    isElementVisibleAndEnabled(disabledPeBtn),
    false,
    'Button with its own explicit pointer-events:none inside a pointer-events:auto card must still be rejected',
  );
});

test('v0.2.6 [Repro-4]: Hidden tab under 60s throttled setTimeout never drops trailing SCHEDULE_TICK when button mounts <120ms after an early scanNow()', () => {
  const { doc, win, main, emitMutations } = createHiddenDom('/app/burst-race');
  let nowMs = 10_000;
  const frozenTimerApi = {
    now: () => nowMs,
    setTimeout: () => 777, // frozen 60s background timer
    clearTimeout: () => {},
  };

  const inboundOnPort = new Set();
  const outbound = [];
  const chromeMock = {
    runtime: {
      id: 'ext-v026',
      connect: () => ({
        name: PORT_NAME_KEEPALIVE,
        postMessage: (m) => outbound.push(m),
        disconnect: () => {},
        onMessage: { addListener: (fn) => inboundOnPort.add(fn) },
        onDisconnect: { addListener: () => {} },
      }),
    },
  };

  const engine = createContentAutoPilot({
    document: doc,
    window: win,
    chrome: chromeMock,
    location: win.location,
    timerApi: frozenTimerApi,
    initialPolicy: DEFAULT_POLICY_CONFIG,
  });
  engine.start();
  outbound.length = 0;

  // t = 10_000ms: Empty card shell mounts -> sends initial SCHEDULE_TICK(120ms)
  const card = doc.createElement('section', {
    'data-card-style': 'draftApproval',
    'data-test-id': 'confirmation-action-card',
  });
  main.appendChild(card);
  emitMutations([{ type: 'childList', target: main, addedNodes: [card], removedNodes: [] }]);

  const ticksAfterShell = outbound.filter((m) => m.type === MSG_TYPES.SCHEDULE_TICK).length;
  assert.equal(ticksAfterShell, 1);

  // t = 10_050ms: Consumed hidden_mutation WAKE_TICK fires early BEFORE button is inserted
  nowMs = 10_050;
  for (const fn of inboundOnPort) {
    fn({ type: MSG_TYPES.WAKE_TICK, reason: 'hidden_mutation', sentAt: nowMs });
  }
  outbound.length = 0;

  // t = 10_080ms (< 120ms since 10_000ms!): <button><span>允许</span></button> mounts while setTimeout is frozen!
  nowMs = 10_080;
  const btn = doc.createElement('button');
  btn.textContent = '允许';
  card.appendChild(btn);
  emitMutations([{ type: 'childList', target: card, addedNodes: [btn], removedNodes: [] }]);

  const ticksAfterBtn = outbound.filter((m) => m.type === MSG_TYPES.SCHEDULE_TICK).length;
  assert.equal(
    ticksAfterBtn,
    1,
    'Mutation arriving <120ms after an early scanNow() MUST emit a fresh SCHEDULE_TICK instead of waiting 60s on throttled setTimeout',
  );

  engine.stop();
});

test('v0.2.6 [Repro-5]: Keepalive port rotates on unthrottled SW alarm PING past rotateIntervalMs, replies PONG, and reconnects established port via microtask under frozen setTimeout', async () => {
  const { doc, win } = createHiddenDom('/app/port-keepalive');
  let nowMs = 100_000;
  const frozenTimerApi = {
    now: () => nowMs,
    setTimeout: () => 555, // frozen 60s background timer
    clearTimeout: () => {},
  };

  const createdPorts = [];
  const chromeMock = {
    runtime: {
      id: 'ext-v026',
      connect: () => {
        const msgListeners = new Set();
        const discListeners = new Set();
        const posted = [];
        const p = {
          name: PORT_NAME_KEEPALIVE,
          posted,
          disconnected: false,
          postMessage: (m) => posted.push(m),
          disconnect: () => {
            p.disconnected = true;
          },
          onMessage: { addListener: (fn) => msgListeners.add(fn) },
          onDisconnect: { addListener: (fn) => discListeners.add(fn) },
          deliverInbound: (m) => {
            for (const fn of msgListeners) fn(m);
          },
          dropFromSw: () => {
            for (const fn of discListeners) fn();
          },
        };
        createdPorts.push(p);
        return p;
      },
    },
  };

  const engine = createContentAutoPilot({
    document: doc,
    window: win,
    chrome: chromeMock,
    location: win.location,
    timerApi: frozenTimerApi,
    initialPolicy: DEFAULT_POLICY_CONFIG,
  });
  engine.start();
  assert.equal(createdPorts.length, 1);

  // 1. Advance 245s (> 240s rotateIntervalMs) with frozen setTimeout; SW alarm sends PING
  nowMs += 245_000;
  createdPorts[0].deliverInbound({
    type: MSG_TYPES.PING,
    ts: nowMs,
    rotateIntervalMs: 240_000,
  });

  assert.equal(
    createdPorts.length,
    2,
    'Inbound SW alarm PING past rotateIntervalMs must rotate keepalive port even when background setTimeout is frozen',
  );
  assert.ok(
    createdPorts[0].posted.some((m) => m.type === MSG_TYPES.PONG) ||
      createdPorts[1].posted.some((m) => m.type === MSG_TYPES.PONG || m.type === MSG_TYPES.PING),
    'Must emit content->SW traffic (PONG/PING) on alarm PING to reset MV3 SW idle timer',
  );

  // 2. Advance 5s (healthy established port >= 1000ms) and simulate SW restart port disconnect
  nowMs += 5_000;
  createdPorts[1].dropFromSw();
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(
    createdPorts.length,
    3,
    'Healthy established port dropped by SW restart must reconnect immediately via microtask without waiting 60s on throttled setTimeout',
  );

  engine.stop();
});

import { createKeepaliveTransport } from '../src/content/keepalive-port.mjs';

test('v0.2.6 [Interrogate 1-4]: onInstalled upgrades live old port, parallel heal never head-of-line blocks on hung tab, retiringPort drops buffered PING, and monotonic clock survives backward NTP skew', async () => {
  // 1. Adv2-1: onInstalled(reason: 'update') MUST inject new dist/content.js even when cold-boot PING reconnected old content script port
  {
    const onInstalled = createEvent();
    const onConnect = createEvent();
    const injected = [];
    const oldPort = {
      name: PORT_NAME_KEEPALIVE,
      sender: { tab: { id: 42, url: 'https://gemini.google.com/app/chat-1', title: 'Chat' }, frameId: 0 },
      onMessage: createEvent(),
      onDisconnect: createEvent(),
      postMessage() {},
    };
    const sw = initBackgroundServiceWorker({
      chromeApi: {
        runtime: { onInstalled, onUpdateAvailable: createEvent(), onStartup: createEvent(), onConnect, onMessage: createEvent() },
        storage: { local: { get: async () => ({}) }, session: { get: async () => ({}), set: async () => {} }, onChanged: createEvent() },
        tabs: {
          query: async () => [{ id: 42, url: 'https://gemini.google.com/app/chat-1', title: 'Chat', status: 'complete', discarded: false, frozen: false }],
          sendMessage: async () => {
            onConnect.emit(oldPort);
            return { ok: true, telemetry: { sessionId: 'old-v025-session', approvedCount: 2 } };
          },
          update: async () => ({}),
          onRemoved: createEvent(),
          onReplaced: createEvent(),
          onUpdated: createEvent(),
        },
        scripting: {
          executeScript: async ({ target, files }) => {
            injected.push({ tabId: target.tabId, files });
          },
        },
        action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
        alarms: { create: async () => {}, onAlarm: createEvent() },
      },
    });
    onInstalled.emit({ reason: 'update', previousVersion: '0.2.5' });
    await sw.ready;
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(injected.length, 2, 'onInstalled(update) must upgrade tab 42 even if old v0.2.5 port answered PING');
    sw.dispose();
  }

  // 2. Adv2-4: Hung tab #1 PING must NEVER head-of-line block healing/injection of disconnected tab #2
  {
    const injected = [];
    const sw = initBackgroundServiceWorker({
      chromeApi: {
        runtime: { onInstalled: createEvent(), onUpdateAvailable: createEvent(), onStartup: createEvent(), onConnect: createEvent(), onMessage: createEvent() },
        storage: { local: { get: async () => ({}) }, session: { get: async () => ({}), set: async () => {} }, onChanged: createEvent() },
        tabs: {
          query: async () => [
            { id: 1, url: 'https://gemini.google.com/app/stuck', title: 'Stuck', status: 'complete', discarded: false, frozen: false },
            { id: 2, url: 'https://gemini.google.com/app/fast', title: 'Fast', status: 'complete', discarded: false, frozen: false },
          ],
          sendMessage: (tabId) =>
            tabId === 1 ? new Promise(() => {}) : Promise.reject(new Error('Receiving end does not exist.')),
          update: async () => ({}),
          onRemoved: createEvent(),
          onReplaced: createEvent(),
          onUpdated: createEvent(),
        },
        scripting: {
          executeScript: async ({ target, files }) => {
            injected.push({ tabId: target.tabId, files });
          },
        },
        action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
        alarms: { create: async () => {}, onAlarm: createEvent() },
      },
    });
    await sw.ready;
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(
      injected.filter((x) => x.tabId === 2).length,
      2,
      'Fast tab #2 must heal in parallel while stuck tab #1 PING is hanging',
    );
    sw.dispose();
  }

  // 3. Adv2-2 & Adv2-3: retiringPort ignores buffered PING, and backward NTP clock skew preserves rotation & microtask reconnect
  {
    let nowMs = 500_000;
    const ports = [];
    const inboundSeen = [];
    const transport = createKeepaliveTransport({
      chrome: {
        runtime: {
          id: 'ext-test',
          connect: () => {
            const msgListeners = new Set();
            const discListeners = new Set();
            const p = {
              id: ports.length + 1,
              name: PORT_NAME_KEEPALIVE,
              posted: [],
              disconnected: false,
              postMessage(m) {
                this.posted.push(m);
              },
              disconnect() {
                this.disconnected = true;
              },
              onMessage: { addListener: (fn) => msgListeners.add(fn) },
              onDisconnect: { addListener: (fn) => discListeners.add(fn) },
              deliver(m) {
                for (const fn of msgListeners) fn(m);
              },
              drop() {
                for (const fn of discListeners) fn();
              },
            };
            ports.push(p);
            return p;
          },
        },
      },
      now: () => nowMs,
      setTimer: () => 1,
      clearTimer: () => {},
      getReadyPayload: () => ({ approvedCount: 0 }),
      onInboundMessage: (msg) => inboundSeen.push(msg),
    });
    transport.start('sess-adv2', true);

    // Step wall clock backward -10s on intermediate heartbeat (NTP skew), then advance +245s elapsed
    nowMs -= 10_000;
    ports[0].deliver({ type: MSG_TYPES.PING, ts: nowMs, rotateIntervalMs: 240_000 });
    assert.equal(ports.length, 1, 'Intermediate PING at 0s monotonic age replies PONG without rotating');
    nowMs += 245_000;
    ports[0].deliver({ type: MSG_TYPES.PING, ts: nowMs, rotateIntervalMs: 240_000 });
    assert.equal(ports.length, 2, 'Monotonic clock must rotate port past 240s despite initial -10s NTP skew');
    assert.equal(inboundSeen.length, 2);

    // Deliver buffered duplicate PING on retiring ports[0] -> must be ignored!
    ports[0].deliver({ type: MSG_TYPES.PING, ts: nowMs + 1, rotateIntervalMs: 240_000 });
    assert.equal(ports[0].disconnected, false, 'Buffered PING on retiringPort must not prematurely kill grace period');
    assert.equal(inboundSeen.length, 2, 'Buffered PING on retiringPort must not invoke onInboundMessage again');
    assert.deepEqual(
      ports[1].posted.map((m) => m.type),
      ['TAB_READY', 'PING'],
      'Buffered PING on retiringPort must not emit spurious PONG on new port',
    );

    // Advance +2s with normal WAKE_TICK activity, then step wall clock backward -50s (NTP skew) right before SW drops port!
    nowMs += 2_000;
    ports[1].deliver({ type: MSG_TYPES.WAKE_TICK, reason: 'sw_active_poll', sentAt: nowMs });
    nowMs -= 50_000;
    ports[1].drop();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(ports.length, 3, 'Monotonic clock must preserve livedMs >= 1000 microtask reconnect across backward NTP skew');
    transport.stop();
  }
});

test('v0.2.6 [Interrogate 5-8]: transition-property & nested pointer-events guards hold, 120ms SCHEDULE_TICK coalescing holds, streaming WAKE_TICK runs 1 scan, and continuous rAF caps at <= 4 batches', async () => {
  // 1. Adv1-1, Adv1-2, Adv1-3: transition-property:color/none, nested non-card pointer-events:none, and mid-fade 0.4 opacity cards rejected
  {
    const { doc, main } = createHiddenDom('/app/adv1-dom');

    const makeCardAndBtn = (cardStyle, btnStyle, wrapperStyle = null) => {
      const card = doc.createElement(
        'section',
        { 'data-card-style': 'draftApproval', 'data-test-id': 'confirmation-action-card' },
        cardStyle,
      );
      const btn = doc.createElement('button', { type: 'button' }, btnStyle);
      btn.textContent = '允许';
      if (wrapperStyle) {
        const wrap = doc.createElement('div', {}, wrapperStyle);
        wrap.appendChild(btn);
        card.appendChild(wrap);
      } else {
        card.appendChild(btn);
      }
      main.appendChild(card);
      return { card, btn };
    };

    const colorOnly = makeCardAndBtn(
      { opacity: '0', pointerEvents: 'none', transitionProperty: 'color', transitionDuration: '0.25s' },
      { opacity: '1', pointerEvents: 'none' },
    );
    assert.equal(isElementVisibleAndEnabled(colorOnly.btn), false, 'transition-property:color must not unlock static opacity:0');

    const noneProp = makeCardAndBtn(
      { opacity: '0', pointerEvents: 'none', transitionProperty: 'none', transitionDuration: '200ms' },
      { opacity: '1', pointerEvents: 'none' },
    );
    assert.equal(isElementVisibleAndEnabled(noneProp.btn), false, 'transition-property:none must not unlock static opacity:0');

    const nestedDisabledWrap = makeCardAndBtn(
      { opacity: '0.8', pointerEvents: 'auto', transitionProperty: 'opacity', transitionDuration: '0.2s' },
      { opacity: '1', pointerEvents: 'none' },
      { opacity: '1', pointerEvents: 'none' },
    );
    assert.equal(isElementVisibleAndEnabled(nestedDisabledWrap.btn), false, 'Nested pointer-events:none wrapper inside pointer-events:auto card must be rejected');

    const animAutoCard = makeCardAndBtn(
      { opacity: '1', pointerEvents: 'auto' },
      { opacity: '1', pointerEvents: 'none' },
    );
    animAutoCard.card._anims = [{ playState: 'running' }];
    assert.equal(isElementVisibleAndEnabled(animAutoCard.btn), false, 'Explicit pointer-events:none button inside pointer-events:auto animated card must be rejected');

    const midFadeOut = makeCardAndBtn(
      { opacity: '0.4', pointerEvents: 'none', transitionProperty: 'opacity', transitionDuration: '0.25s' },
      { opacity: '1', pointerEvents: 'none' },
    );
    assert.equal(isElementVisibleAndEnabled(midFadeOut.btn), false, 'Mid-fade opacity:0.4 card without active enter animation must be rejected');

    const validOpacityTr = makeCardAndBtn(
      { opacity: '0', pointerEvents: 'none', transitionProperty: 'transform, opacity', transitionDuration: '0.25s' },
      { opacity: '1', pointerEvents: 'none' },
    );
    assert.equal(isElementVisibleAndEnabled(validOpacityTr.btn), true, 'Frame-0 opacity:0 card with transition-property covering opacity must be allowed');
  }

  // 2. Adv1-4 & Adv1-5: 10 hidden mutations in 100ms interleaved with sw_active_poll coalesce to 1 SCHEDULE_TICK, and 1 streaming WAKE_TICK runs 1 scan (not 9)
  {
    const { doc, win, body, main, emitMutations } = createHiddenDom('/app/adv1-perf');
    let nowMs = 20_000;
    const inboundOnPort = new Set();
    const outbound = [];
    const engine = createContentAutoPilot({
      document: doc,
      window: win,
      chrome: {
        runtime: {
          id: 'ext-v026',
          connect: () => ({
            name: PORT_NAME_KEEPALIVE,
            postMessage: (m) => outbound.push(m),
            disconnect: () => {},
            onMessage: { addListener: (fn) => inboundOnPort.add(fn) },
            onDisconnect: { addListener: () => {} },
          }),
        },
      },
      location: win.location,
      timerApi: { now: () => nowMs, setTimeout: () => 99, clearTimeout: () => {} },
      initialPolicy: DEFAULT_POLICY_CONFIG,
    });
    engine.start();
    outbound.length = 0;

    // Add visible stop button so tabState.isStreamingActive === true
    const inputArea = doc.createElement('input-area');
    const stopBtn = doc.createElement('button', { 'data-test-id': 'stop-button', 'aria-label': '停止回应' });
    inputArea.appendChild(stopBtn);
    body.appendChild(inputArea);
    engine.scanNow();

    let bodyReads = 0;
    const rawChildNodes = body.childNodes;
    Object.defineProperty(body, 'childNodes', {
      get() {
        bodyReads += 1;
        return rawChildNodes;
      },
    });

    for (const fn of inboundOnPort) {
      fn({ type: MSG_TYPES.WAKE_TICK, reason: 'sw_active_poll', sentAt: nowMs });
    }
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(bodyReads, 1, 'Single streaming WAKE_TICK without new DOM mutations must execute exactly 1 DOM scan, not 9');

    outbound.length = 0;
    for (let i = 0; i < 10; i++) {
      nowMs += 10; // 10 mutations across 100ms (< 120ms debounce)
      const n = doc.createElement('div');
      main.appendChild(n);
      emitMutations([{ type: 'childList', target: main, addedNodes: [n], removedNodes: [] }]);
      engine.scanNow();
    }
    const burstScheduleTicks = outbound.filter((m) => m.type === MSG_TYPES.SCHEDULE_TICK).length;
    assert.equal(burstScheduleTicks, 1, '10 mutations within 100ms must coalesce to 1 hidden_mutation SCHEDULE_TICK');
    engine.stop();
  }

  // 3. Adv1-6: Continuous requestAnimationFrame loop caps at <= 4 batches per single RAF_WAKE_EVENT
  {
    const { doc, win } = createHiddenDom('/app/adv1-rafloop');
    installMainWorldRafKeepalive(win, doc);
    let frames = 0;
    const loop = () => {
      frames += 1;
      win.requestAnimationFrame(loop);
    };
    win.requestAnimationFrame(loop);
    doc.dispatchEvent(new win.Event(RAF_WAKE_EVENT));
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(frames, 4, 'Continuous rAF loop must be bounded to MAX_WAKE_BATCHES (4) per RAF_WAKE_EVENT');
  }
});
