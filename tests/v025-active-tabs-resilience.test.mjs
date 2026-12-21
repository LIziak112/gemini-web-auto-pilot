import test from 'node:test';
import assert from 'node:assert/strict';

import {
  BREAKER_STATES,
  MSG_TYPES,
  PORT_NAME_KEEPALIVE,
  SESSION_KEY_TABS,
  STORAGE_KEY_POLICY,
} from '../src/shared/contracts.mjs';
import { initBackgroundServiceWorker } from '../src/background/service-worker.mjs';
import { bootContentScript } from '../src/content/index.mjs';
import { initPopup } from '../src/popup/popup.mjs';
import { createMockDocument } from './e2e/harness-fixture.mjs';

function createEvent() {
  const listeners = new Set();
  return {
    addListener(fn) {
      listeners.add(fn);
    },
    removeListener(fn) {
      listeners.delete(fn);
    },
    emit(...args) {
      let anyAsync = false;
      for (const fn of Array.from(listeners)) {
        if (fn(...args) === true) anyAsync = true;
      }
      return anyAsync;
    },
  };
}

function createPopupDom() {
  const byId = new Map();
  const makeEl = (tag) => {
    const listeners = new Map();
    const attrs = new Map();
    return {
      tagName: String(tag || 'div').toUpperCase(),
      id: '',
      className: '',
      textContent: '',
      type: '',
      checked: false,
      value: '',
      style: {},
      children: [],
      parentNode: null,
      get firstChild() {
        return this.children[0] ?? null;
      },
      appendChild(child) {
        child.parentNode = this;
        this.children.push(child);
        return child;
      },
      removeChild(child) {
        const idx = this.children.indexOf(child);
        if (idx !== -1) {
          this.children.splice(idx, 1);
          child.parentNode = null;
        }
        return child;
      },
      setAttribute(k, v) {
        attrs.set(k, String(v));
      },
      getAttribute(k) {
        return attrs.get(k) ?? null;
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn);
      },
      click() {
        const handlers = listeners.get('click');
        if (handlers) {
          for (const fn of Array.from(handlers)) fn({ type: 'click' });
        }
      },
    };
  };

  const doc = {
    createElement: makeEl,
    getElementById: (id) => byId.get(id) ?? null,
  };
  for (const [id, tag] of [
    ['popupVersionBadge', 'span'],
    ['globalEnabled', 'input'],
    ['approvalTier', 'select'],
    ['autoAdvanceTask', 'input'],
    ['autoClickContinue', 'input'],
    ['showInPageHud', 'input'],
    ['customAllowLabels', 'textarea'],
    ['refreshTabsBtn', 'button'],
    ['tabsList', 'div'],
  ]) {
    const el = makeEl(tag);
    el.id = id;
    byId.set(id, el);
  }
  return {
    doc,
    tabsList: byId.get('tabsList'),
    versionBadge: byId.get('popupVersionBadge'),
    globalEnabledEl: byId.get('globalEnabled'),
  };
}

function collectTextDeep(node) {
  if (!node) return '';
  const own = typeof node.textContent === 'string' ? node.textContent : '';
  const kids = Array.isArray(node.children) ? node.children.map(collectTextDeep).join(' ') : '';
  return `${own} ${kids}`.trim();
}

test('v0.2.5 [Repro-1]: Popup Active Tabs works directly even when MV3 Service Worker is completely dead/unreachable', async () => {
  const { doc, tabsList, versionBadge } = createPopupDom();
  const directTabMessages = [];
  let tabOverride = null;

  const chrome = {
    runtime: {
      id: 'popup-sw-dead-ext',
      getManifest: () => ({ version: '0.2.5' }),
      // Simulate wedged / dead Service Worker ("Service Worker（无效）" registration stall)
      sendMessage: async () => {
        throw new Error('Could not establish connection. Receiving end does not exist.');
      },
    },
    tabs: {
      query: async (q) => {
        if (q?.active) {
          return [{ id: 701, url: 'https://gemini.google.com/app/ownclass', title: 'OwnClass 验收' }];
        }
        return [
          {
            id: 701,
            url: 'https://gemini.google.com/app/ownclass',
            title: 'OwnClass 验收',
            discarded: false,
            frozen: false,
            status: 'complete',
          },
          {
            id: 702,
            url: 'https://gemini.google.com/settings',
            title: 'Gemini Settings',
            discarded: false,
            frozen: false,
            status: 'complete',
          },
        ];
      },
      sendMessage: async (tabId, payload, options) => {
        directTabMessages.push({ tabId, payload, options });
        if (payload.type === MSG_TYPES.PING) {
          return {
            ok: true,
            telemetry: {
              sessionId: 'sess-701',
              routePath: '/app/ownclass',
              title: 'OwnClass v2.2 全链路验收',
              approvedCount: 5,
              displayApprovedCount: 7,
              breakerState: BREAKER_STATES.CLOSED,
              tabEnabledOverride: tabOverride,
            },
          };
        }
        if (payload.type === MSG_TYPES.SET_TAB_OVERRIDE) {
          tabOverride = payload.enabled;
          return { ok: true };
        }
        return { ok: true };
      },
    },
    storage: {
      onChanged: createEvent(),
      local: {
        get: async () => ({ [STORAGE_KEY_POLICY]: { globalEnabled: true, approvalTier: 'always' } }),
        set: async () => {},
      },
      session: {
        get: async () => ({}),
      },
    },
  };

  const popup = initPopup({ document: doc, chrome });
  await popup.ready;

  assert.equal(versionBadge.textContent, 'v0.2.5');
  assert.equal(tabsList.children.length, 1, 'Must render eligible Gemini tab 701 even when SW is dead');
  assert.equal(tabsList.children[0].getAttribute('data-tab-id'), '701');
  assert.equal(tabsList.children[0].getAttribute('data-focused-tab'), 'true');
  const textBefore = collectTextDeep(tabsList.children[0]);
  assert.ok(textBefore.includes('已放行 7'), `Expected live displayApprovedCount=7, got: ${textBefore}`);
  assert.ok(textBefore.includes('运行中'), `Expected 运行中 badge, got: ${textBefore}`);

  // Clicking Pause button must directly pause tab 701 via tabs.sendMessage even with dead SW!
  const pauseBtn = tabsList.children[0].children[1].children[0];
  pauseBtn.click();
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(tabOverride, false, 'Direct tabs.sendMessage fallback must pause tab 701 when SW is dead');
  const textAfter = collectTextDeep(tabsList.children[0]);
  assert.ok(textAfter.includes('已暂停'), `Expected 已暂停 after direct pause, got: ${textAfter}`);
  popup.dispose();
});

test('v0.2.5 [Repro-2]: Subframe (about:blank iframe) never hijacks tab-wide PING or clobbers top-frame telemetry', async () => {
  const { doc: subDoc, win: subWin } = createMockDocument('blank', false);
  subWin.top = {};
  subWin.location.protocol = 'about:';
  subWin.location.href = 'about:blank';
  subWin.location.pathname = 'blank';

  const onRuntimeMsg = createEvent();
  const booted = bootContentScript({
    window: subWin,
    document: subDoc,
    location: subWin.location,
    navigator: {},
    chrome: {
      runtime: {
        id: 'ext-subframe-ping',
        connect: () => ({
          postMessage() {},
          disconnect() {},
          onMessage: createEvent(),
          onDisconnect: createEvent(),
        }),
        onMessage: onRuntimeMsg,
      },
      storage: {
        local: { get: async () => ({}) },
        onChanged: createEvent(),
      },
    },
  });

  await new Promise((r) => setTimeout(r, 20));
  let subframeRepliedToPing = false;
  onRuntimeMsg.emit({ type: MSG_TYPES.PING, ts: 1234 }, {}, () => {
    subframeRepliedToPing = true;
  });

  assert.equal(
    subframeRepliedToPing,
    false,
    'Child about:blank subframe must NEVER reply to tab-level PING and clobber top-frame routePath/approvedCount',
  );
  booted.teardown();
});

test('v0.2.5 [Repro-3]: QUERY_ALL_TABS awaits fresh tabs.query reconciliation & disconnected PING even when registry already has 1 tab', async () => {
  const onConnect = createEvent();
  const onMessage = createEvent();
  const sendMessageCalls = [];

  const chromeApi = {
    runtime: { onConnect, onMessage },
    tabs: {
      query: async () => [
        { id: 101, url: 'https://gemini.google.com/app/tab1', title: 'Tab 1', status: 'complete' },
        { id: 102, url: 'https://gemini.google.com/app/tab2', title: 'Tab 2', status: 'complete' },
      ],
      sendMessage: async (tabId, payload, options) => {
        sendMessageCalls.push({ tabId, payload, options });
        if (tabId === 102 && payload.type === MSG_TYPES.PING) {
          return {
            ok: true,
            telemetry: {
              sessionId: 'sess-102',
              routePath: '/app/tab2',
              title: 'Tab 2 Live',
              approvedCount: 6,
              breakerState: BREAKER_STATES.CLOSED,
              tabEnabledOverride: false,
            },
          };
        }
        return { ok: true };
      },
      update: async () => {},
    },
    storage: {
      local: { get: async () => ({}) },
      session: { get: async () => ({}), set: async () => {} },
    },
    alarms: { onAlarm: createEvent(), create: async () => {} },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
  };

  // Start with only tab 101 connected
  const sw = initBackgroundServiceWorker({ chromeApi });
  await sw.ready;
  sw.registry.removeTab(102);
  onConnect.emit({
    name: PORT_NAME_KEEPALIVE,
    sender: { tab: { id: 101, url: 'https://gemini.google.com/app/tab1', title: 'Tab 1' }, frameId: 0 },
    postMessage() {},
    onMessage: createEvent(),
    onDisconnect: createEvent(),
  });
  assert.equal(sw.registry.size, 1);

  // Popup queries while registry.size === 1 -> must STILL await tabs.query + disconnected PING for tab 102!
  const res = await new Promise((resolve) => {
    onMessage.emit({ type: MSG_TYPES.QUERY_ALL_TABS, heal: 'disconnected' }, {}, resolve);
  });

  assert.equal(res?.ok, true);
  assert.deepEqual(
    res.tabs.map((t) => t.tabId),
    [101, 102],
    'QUERY_ALL_TABS must reconcile newly opened tab 102 before responding even when registry.size > 0',
  );
  const tab102 = res.tabs.find((t) => t.tabId === 102);
  assert.equal(tab102.approvedCount, 6, 'Disconnected tab 102 live approvedCount=6 must be hydrated via frame-0 PING before response');
  assert.equal(tab102.tabEnabledOverride, false);
  assert.deepEqual(sendMessageCalls[0]?.options, { frameId: 0 });
  sw.dispose();
});

test('v0.2.5 [Repro-4]: Chrome Memory Saver tabs.onReplaced migrates approvedCount & override from old tabId to new tabId without ghost rows', async () => {
  const onConnect = createEvent();
  const onReplaced = createEvent();
  const onMessage = createEvent();

  const chromeApi = {
    runtime: { onConnect, onMessage },
    tabs: {
      onReplaced,
      query: async () => [
        {
          id: 509,
          url: 'https://gemini.google.com/app/discarded-chat',
          title: 'Discarded Chat',
          discarded: true,
        },
      ],
      update: async () => {},
    },
    storage: {
      local: { get: async () => ({}) },
      session: {
        get: async () => ({
          [SESSION_KEY_TABS]: [
            {
              tabId: 501,
              sessionId: 'sess-501',
              url: 'https://gemini.google.com/app/discarded-chat',
              title: 'Discarded Chat',
              approvedCount: 8,
              tabEnabledOverride: false,
              breakerState: BREAKER_STATES.CLOSED,
            },
          ],
        }),
        set: async () => {},
      },
    },
    alarms: { onAlarm: createEvent(), create: async () => {} },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
  };

  // Start with tab 501 in registry, then Chrome Memory Saver discards 501 -> replaces with 509!
  chromeApi.tabs.query = async () => [
    { id: 501, url: 'https://gemini.google.com/app/discarded-chat', title: 'Discarded Chat', discarded: false },
  ];
  const sw = initBackgroundServiceWorker({ chromeApi });
  await sw.ready;
  assert.equal(sw.registry.get(501)?.approvedCount, 8);

  chromeApi.tabs.query = async () => [
    { id: 509, url: 'https://gemini.google.com/app/discarded-chat', title: 'Discarded Chat', discarded: true },
  ];
  onReplaced.emit(509, 501);

  assert.equal(sw.registry.get(501), null, 'Old replaced tabId 501 must be removed immediately');
  const migrated = sw.registry.get(509);
  assert.ok(migrated, 'New replaced tabId 509 must exist immediately in TabRegistry');
  assert.equal(migrated.approvedCount, 8, 'approvedCount=8 must migrate across tabs.onReplaced');
  assert.equal(migrated.tabEnabledOverride, false, 'tabEnabledOverride=false must migrate across tabs.onReplaced');
  sw.dispose();
});

test('v0.2.5 [Repro-5]: Popup discovers uncommitted pendingUrl tabs via empty-query fallback and shows actionable hint when host permission is withheld', async () => {
  // Part A: Uncommitted pendingUrl tab (url === '', pendingUrl === 'https://gemini.google.com/app/new')
  // where Chrome C++ tabs.query({ url: 'https://gemini.google.com/*' }) returns []!
  const domA = createPopupDom();
  const chromeA = {
    runtime: {
      id: 'ext-pending-url',
      sendMessage: async () => null,
    },
    tabs: {
      query: async (q) => {
        if (q && 'url' in q) return []; // Real Chrome C++ skips uncommitted url:'' on { url } pattern!
        if (q?.active) return [];
        return [
          {
            id: 888,
            url: '',
            pendingUrl: 'https://gemini.google.com/app/loading-agent',
            title: 'Loading Gemini',
            status: 'loading',
          },
        ];
      },
    },
    storage: {
      onChanged: createEvent(),
      local: { get: async () => ({}) },
      session: { get: async () => ({}) },
    },
  };

  const popupA = initPopup({ document: domA.doc, chrome: chromeA });
  await popupA.ready;
  assert.equal(domA.tabsList.children.length, 1, 'Must discover uncommitted pendingUrl Gemini tab via fallback query({})');
  assert.equal(domA.tabsList.children[0].getAttribute('data-tab-id'), '888');
  popupA.dispose();

  // Part B: Host permission withheld in chrome://extensions ("点击时" / denied)
  const domB = createPopupDom();
  const chromeB = {
    runtime: {
      id: 'ext-no-perm',
      sendMessage: async () => ({ ok: true, tabs: [] }),
    },
    permissions: {
      contains: async () => false,
    },
    tabs: {
      query: async () => [],
    },
    storage: {
      onChanged: createEvent(),
      local: { get: async () => ({}) },
      session: { get: async () => ({}) },
    },
  };

  const popupB = initPopup({ document: domB.doc, chrome: chromeB });
  await popupB.ready;
  const emptyMsg = collectTextDeep(domB.tabsList);
  assert.ok(
    emptyMsg.includes('网站访问权限'),
    `Expected explicit site-access permission diagnostic when origins permission is withheld, got: ${emptyMsg}`,
  );
  popupB.dispose();
});

test('v0.2.5 [Repro-6]: Hidden background tab bypasses off-viewport content-visibility:auto false-negatives and drains MAIN-world rAF frames on WAKE_TICK', async () => {
  const { isElementVisibleAndEnabled } = await import('../src/shared/dom-walker.mjs');
  const { installMainWorldRafKeepalive } = await import('../src/content/raf-keepalive-main.mjs');
  const { RAF_WAKE_EVENT } = await import('../src/shared/contracts.mjs');

  // 1. Off-viewport content-visibility:auto in hidden background tab
  const hiddenDoc = { hidden: true, defaultView: { getComputedStyle: () => ({ opacity: '1', pointerEvents: 'auto', display: 'block', visibility: 'visible' }) } };
  let lastCvOpts = null;
  const offViewportBtn = {
    isConnected: true,
    disabled: false,
    ownerDocument: hiddenDoc,
    getAttribute: () => null,
    checkVisibility: (opts) => {
      lastCvOpts = opts;
      return opts.contentVisibilityAuto ? false : true;
    },
  };
  assert.equal(
    isElementVisibleAndEnabled(offViewportBtn),
    true,
    'Hidden background tab must set contentVisibilityAuto:false so off-viewport appended confirmation cards still click',
  );
  assert.equal(lastCvOpts?.contentVisibilityAuto, false);

  // 2. MAIN-world rAF cascading frames drain immediately on RAF_WAKE_EVENT even when setTimeout is 60s-throttled
  const listeners = new Map();
  const mockDoc = {
    hidden: true,
    documentElement: { dataset: { gwapActive: '1' } },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatchEvent(evt) {
      for (const fn of listeners.get(evt.type) || []) fn(evt);
    },
  };
  const mockWin = {
    performance: { now: () => 1000 },
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
    // Simulate Chrome 5-minute background 60s setTimeout throttling (never fires synchronously!)
    setTimeout: () => 99,
    clearTimeout() {},
  };
  installMainWorldRafKeepalive(mockWin, mockDoc);

  let frameSteps = 0;
  mockWin.requestAnimationFrame(() => {
    frameSteps += 1;
    mockWin.requestAnimationFrame(() => {
      frameSteps += 1;
    });
  });
  assert.equal(frameSteps, 0, 'Throttled background setTimeout has not fired yet');

  mockDoc.dispatchEvent({ type: RAF_WAKE_EVENT });
  assert.equal(frameSteps, 2, 'RAF_WAKE_EVENT from unthrottled SW WAKE_TICK must immediately drain cascading hidden rAF frames');
});
