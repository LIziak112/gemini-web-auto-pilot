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
  Object.defineProperty(p0, 'shadowRoot', {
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

  const scheduleTicks = outboundMsgs.filter((m) => m.type === 'SCHEDULE_TICK').length;
  assert.equal(scheduleTicks, 0, 'Hidden tab streaming must emit 0 SCHEDULE_TICK IPC messages');
  assert.ok(scans <= 10, `Expected <= 10 steady scans in 10s of hidden streaming, got ${scans}`);
  eng.stop();
});


test('v0.2.8 [Interrogate Adv1 & Adv2]: slotted shadow aria-hidden/inert, hidden inner shadow button, template-literal ${sink} masking, stop-button attribute churn, /settings SW poll shutoff, subframe reset broadcast, HUD isolateOthers RPC ordering, and hot-reload breaker handover', async () => {
  const { maskNonCodeRegions } = await import('../scripts/build.mjs');
  const { createDomMutationMonitor } = await import('../src/content/dom-observer.mjs');
  const { bootContentScript } = await import('../src/content/index.mjs');
  const { initPopup } = await import('../src/popup/popup.mjs');
  const { BREAKER_STATES, STORAGE_KEY_POLICY } = await import('../src/shared/contracts.mjs');

  // 1. Adv2-1 & Adv2-2: Slotted Light DOM button inside aria-hidden shadow wrapper & hidden inner shadow button
  const hostDoc = {
    hidden: false,
    defaultView: {
      getComputedStyle: (el) => el._style || { display: 'block', visibility: 'visible', opacity: '1', pointerEvents: 'auto' },
    },
  };
  const shadowHost = { nodeType: 1, tagName: 'MY-DIALOG', ownerDocument: hostDoc, isConnected: true, getAttribute: () => null };
  const shadowWrapper = {
    nodeType: 1,
    tagName: 'DIV',
    ownerDocument: hostDoc,
    parentNode: { nodeType: 11, host: shadowHost },
    getAttribute: (k) => (k === 'aria-hidden' ? 'true' : null),
  };
  const slotEl = { nodeType: 1, tagName: 'SLOT', ownerDocument: hostDoc, parentElement: shadowWrapper, parentNode: shadowWrapper, getAttribute: () => null };
  shadowHost.shadowRoot = { nodeType: 11, host: shadowHost, childNodes: [shadowWrapper], querySelector: () => slotEl };
  const slottedBtn = {
    nodeType: 1,
    tagName: 'BUTTON',
    ownerDocument: hostDoc,
    parentElement: shadowHost,
    parentNode: shadowHost,
    assignedSlot: slotEl,
    isConnected: true,
    disabled: false,
    getAttribute: () => null,
    hasAttribute: () => false,
    getBoundingClientRect: () => ({ width: 80, height: 32 }),
    checkVisibility: () => true,
  };
  assert.equal(isElementVisibleAndEnabled(slottedBtn), false, 'Slotted button inside aria-hidden shadow wrapper must be rejected');

  const innerHiddenBtn = {
    nodeType: 1,
    tagName: 'BUTTON',
    ownerDocument: hostDoc,
    isConnected: true,
    disabled: false,
    _style: { display: 'none', visibility: 'visible', opacity: '1', pointerEvents: 'auto' },
    getAttribute: () => null,
    hasAttribute: () => false,
    checkVisibility: () => false,
  };
  const customBtnHost = {
    nodeType: 1,
    tagName: 'MD-FILLED-BUTTON',
    ownerDocument: hostDoc,
    isConnected: true,
    disabled: false,
    getAttribute: () => null,
    hasAttribute: () => false,
    getBoundingClientRect: () => ({ width: 80, height: 32 }),
    checkVisibility: () => true,
  };
  customBtnHost.shadowRoot = { nodeType: 11, host: customBtnHost, childNodes: [innerHiddenBtn] };
  innerHiddenBtn.parentNode = customBtnHost.shadowRoot;
  assert.equal(isElementVisibleAndEnabled(customBtnHost), false, 'Custom button host with display:none inner <button> must be rejected');

  // 2. Adv2-3: maskNonCodeRegions keeps ${...} expressions unmasked while masking nested template strings
  const maskedSink = maskNonCodeRegions('const msg = `val: ${el.innerHTML}`;');
  assert.ok(maskedSink.includes('el.innerHTML'), 'Executable ${el.innerHTML} inside template literal must stay unmasked');
  const maskedNested = maskNonCodeRegions('const s = `outer ${`innerHTML`} tail`;');
  assert.ok(!maskedNested.includes('innerHTML'), 'String text inside nested template literal must be masked');

  // 3. Adv2-5: Active stop-button / streaming-cursor attribute churn does not fire onContentMutation; excluded <nav> stop-button ignored
  let obsCb = null;
  let contentMutCount = 0;
  let stopRemovedCount = 0;
  const mon = createDomMutationMonitor({
    window: {
      MutationObserver: class {
        constructor(cb) { obsCb = cb; }
        observe() {}
        disconnect() {}
      },
    },
    onContentMutation: () => { contentMutCount += 1; },
    onStopIndicatorRemoved: () => { stopRemovedCount += 1; },
  });
  mon.start({ nodeType: 1, tagName: 'BODY', childNodes: [] });
  const activeStopBtn = {
    nodeType: 1,
    tagName: 'BUTTON',
    isConnected: true,
    disabled: false,
    ownerDocument: hostDoc,
    getAttribute: (k) => (k === 'data-test-id' ? 'stop-button' : null),
    hasAttribute: (k) => k === 'data-test-id',
    getBoundingClientRect: () => ({ width: 32, height: 32 }),
    checkVisibility: () => true,
  };
  obsCb([{ type: 'attributes', target: activeStopBtn, addedNodes: [], removedNodes: [] }]);
  assert.equal(contentMutCount, 0, 'Stop-button attribute mutation must never fall through to onContentMutation (preserving settleWindowMs)');
  assert.equal(stopRemovedCount, 1, 'Chat stop-button attribute mutation routes exclusively to onStopIndicatorRemoved');

  stopRemovedCount = 0;
  const navEl = { nodeType: 1, tagName: 'NAV', ownerDocument: hostDoc, getAttribute: () => null };
  const hiddenNavStop = {
    nodeType: 1,
    tagName: 'BUTTON',
    parentElement: navEl,
    parentNode: navEl,
    isConnected: true,
    disabled: true,
    ownerDocument: hostDoc,
    getAttribute: (k) => (k === 'data-test-id' ? 'stop-button' : null),
    hasAttribute: (k) => k === 'data-test-id',
    checkVisibility: () => false,
  };
  obsCb([{ type: 'attributes', target: hiddenNavStop, addedNodes: [], removedNodes: [] }]);
  assert.equal(contentMutCount, 0, 'Excluded <nav> stop-button must not trigger onContentMutation');
  assert.equal(stopRemovedCount, 0, 'Excluded <nav> stop-button must not trigger onStopIndicatorRemoved');
  mon.stop();

  // 4. Adv1-1, Adv1-2, Adv1-3: Popup isolateOthers SW sync, /settings SW poll shutoff, and disconnected-subframe RESET_TAB_BREAKER broadcast
  let onConnectCb = null;
  let onMsgCb = null;
  const localStore = { [STORAGE_KEY_POLICY]: { globalEnabled: false } };
  const badges = new Map();
  const swSentTabRpcs = [];
  const sw = initBackgroundServiceWorker({
    chromeApi: {
      runtime: {
        onConnect: { addListener: (fn) => { onConnectCb = fn; }, removeListener: () => {} },
        onMessage: { addListener: (fn) => { onMsgCb = fn; }, removeListener: () => {} },
      },
      tabs: {
        query: async () => [
          { id: 1, url: 'https://gemini.google.com/app/1', title: 'T1' },
          { id: 2, url: 'https://gemini.google.com/app/2', title: 'T2', discarded: true },
        ],
        sendMessage: async (tabId, msg, opts) => {
          swSentTabRpcs.push({ tabId, msg, opts });
          return tabId === 1 ? { ok: true } : { ok: false };
        },
        update: async () => ({}),
      },
      storage: {
        local: {
          get: async (k) => (k in localStore ? { [k]: localStore[k] } : {}),
          set: async (o) => Object.assign(localStore, o),
        },
        onChanged: { addListener: () => {}, removeListener: () => {} },
      },
      action: { setBadgeText: async ({ tabId, text }) => badges.set(tabId, text), setBadgeBackgroundColor: async () => {} },
      alarms: { create: async () => {}, onAlarm: { addListener: () => {}, removeListener: () => {} } },
    },
  });
  await sw.ready;

  const makeEl = () => ({
    children: [],
    style: {},
    dataset: {},
    attachShadow() {
      this.shadowRoot = { appendChild() {}, querySelector: () => null, addEventListener() {} };
      return this.shadowRoot;
    },
    appendChild(c) { this.children.push(c); return c; },
    removeChild(c) { this.children = this.children.filter((x) => x !== c); },
    remove() {},
    get firstChild() { return this.children[0] || null; },
    setAttribute() {},
    getAttribute: () => null,
    addEventListener(t, fn) {
      if (t === 'click') this._click = fn;
      if (t === 'keydown') this._keydown = fn;
    },
    removeEventListener() {},
  });
  const tabsList = makeEl();
  const popup = initPopup({
    document: {
      getElementById: (id) => (id === 'tabsList' ? tabsList : makeEl()),
      createElement: () => makeEl(),
    },
    window: { location: { search: '' }, addEventListener() {} },
    chrome: {
      runtime: {
        id: 'ext',
        sendMessage: (msg, cb) => onMsgCb(msg, {}, cb),
      },
      tabs: {
        query: async () => [
          { id: 1, url: 'https://gemini.google.com/app/1', title: 'T1' },
          { id: 2, url: 'https://gemini.google.com/app/2', title: 'T2', discarded: true },
        ],
        sendMessage: async (tabId) => (tabId === 1 ? { ok: true, telemetry: { approvedCount: 0 } } : { ok: false }),
      },
      storage: {
        local: {
          get: async (k) => (k in localStore ? { [k]: localStore[k] } : {}),
          set: async (o) => Object.assign(localStore, o),
        },
        onChanged: { addListener: () => {}, removeListener: () => {} },
      },
    },
  });
  await popup.ready;
  const resumeBtn = tabsList.children[0].children[1].children[0];
  await resumeBtn._click();
  assert.equal(sw.tabs.get(2)?.tabEnabledOverride, false, 'Discarded sibling Tab 2 must remain isolated/paused in SW');
  assert.equal(badges.get(2), 'OFF');

  const portListeners = [];
  onConnectCb({
    name: PORT_NAME_KEEPALIVE,
    sender: { tab: { id: 1, url: 'https://gemini.google.com/app/1', title: 'T1' }, frameId: 0 },
    postMessage: () => {},
    onMessage: { addListener: (fn) => portListeners.push(fn) },
    onDisconnect: { addListener: () => {} },
  });
  portListeners[0]({ type: MSG_TYPES.TAB_READY, payload: { routePath: '/app/1', approvedCount: 0, breakerState: BREAKER_STATES.CLOSED } });
  assert.equal(sw.getPollIntervalMs(), 1500);

  // Adv1-3: Top-frame port connected while subframe port disconnected -> RESET_TAB_BREAKER must still sendTabRpc to all frames
  swSentTabRpcs.length = 0;
  onMsgCb({ type: MSG_TYPES.RESET_TAB_BREAKER }, { tab: { id: 1 }, frameId: 0 }, () => {});
  assert.equal(
    swSentTabRpcs.filter((r) => r.tabId === 1 && r.msg.type === MSG_TYPES.RESET_TAB_BREAKER).length,
    1,
    'RESET_TAB_BREAKER must broadcast via tabs.sendMessage even when top-frame port is connected so transiently disconnected subframes reset too',
  );

  portListeners[0]({ type: MSG_TYPES.TAB_TELEMETRY, payload: { routePath: '/settings', approvedCount: 0, breakerState: BREAKER_STATES.CLOSED } });
  assert.equal(sw.getPollIntervalMs(), 0, 'SW must stop 1500ms WAKE_TICK polling when active tab moves to /settings');
  popup.dispose();
  sw.dispose();

  // 5. Adv1-5 & Adv1-4: HUD isolateOthers awaits SW isolation before globalEnabled=true, and hot-reload dataset handover preserves tripped breaker
  const hudEls = [];
  const hudOrder = [];
  const sharedDataset = {
    gwapBreakerState: BREAKER_STATES.TRIPPED_QUOTA,
    gwapBreakerReason: 'quota exceeded',
    gwapApprovedCount: '3',
  };
  const docReload = {
    hidden: false,
    title: 'G',
    body: { nodeType: 1, tagName: 'BODY', childNodes: [], appendChild() {}, getAttribute: () => null },
    documentElement: { dataset: sharedDataset },
    getElementById: () => null,
    createElement: () => {
      const el = makeEl();
      hudEls.push(el);
      return el;
    },
    addEventListener() {},
    removeEventListener() {},
  };
  const winReload = {
    location: { pathname: '/app/r', href: 'https://gemini.google.com/app/r' },
    MutationObserver: class { observe() {} disconnect() {} },
    addEventListener() {},
    removeEventListener() {},
  };
  const inst = bootContentScript({
    window: winReload,
    document: docReload,
    location: winReload.location,
    chrome: {
      runtime: {
        id: 'ext',
        connect: () => ({ postMessage() {}, disconnect() {}, onMessage: { addListener() {} }, onDisconnect: { addListener() {} } }),
        sendMessage: async (msg) => {
          hudOrder.push(`rpc:${msg.type}:${Boolean(msg.isolateOthers)}`);
          await new Promise((r) => setTimeout(r, 10));
          hudOrder.push('sw_isolated');
          return { ok: true };
        },
        onMessage: { addListener() {}, removeListener() {} },
      },
      storage: {
        local: {
          get: async () => ({ [STORAGE_KEY_POLICY]: { globalEnabled: false, showInPageHud: true } }),
          set: async () => { hudOrder.push('cs_storage_set'); },
        },
        onChanged: { addListener() {}, removeListener() {} },
      },
    },
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(inst.getEngine().getStateSnapshot().breakerState, BREAKER_STATES.TRIPPED_QUOTA);
  assert.equal(inst.getEngine().getStateSnapshot().breakerReason, 'quota exceeded');

  const pill = hudEls.find((el) => typeof el._keydown === 'function');
  assert.ok(pill, 'Expected HUD pill keydown handler');
  // First Enter resets the restored TRIPPED_QUOTA breaker; second Enter resumes single tab via isolateOthers
  pill._keydown({ key: 'Enter', preventDefault() {} });
  await new Promise((r) => setTimeout(r, 20));
  hudOrder.length = 0;
  pill._keydown({ key: 'Enter', preventDefault() {} });
  await new Promise((r) => setTimeout(r, 25));
  assert.deepEqual(
    hudOrder,
    ['rpc:SET_TAB_OVERRIDE:true', 'sw_isolated'],
    'Content script HUD must await SW isolateOthers RPC and not prematurely write globalEnabled:true before SW isolates siblings',
  );
  inst.teardown();
});
