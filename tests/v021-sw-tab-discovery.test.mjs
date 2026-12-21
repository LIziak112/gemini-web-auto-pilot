import test from 'node:test';
import assert from 'node:assert/strict';

import {
  BREAKER_STATES,
  MSG_TYPES,
  PORT_NAME_KEEPALIVE,
  SESSION_KEY_TABS,
  STORAGE_KEY_POLICY,
} from '../src/shared/contracts.mjs';
import {
  initBackgroundServiceWorker,
  SW_ACTIVE_POLL_INTERVAL_MS,
} from '../src/background/service-worker.mjs';
import { createContentAutoPilot } from '../src/content/engine.mjs';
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
      for (const fn of Array.from(listeners)) {
        fn(...args);
      }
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
      dispatchEvent(evt) {
        const handlers = listeners.get(evt.type);
        if (handlers) {
          for (const fn of Array.from(handlers)) fn(evt);
        }
      },
    };
  };

  const doc = {
    createElement: makeEl,
    getElementById: (id) => byId.get(id) ?? null,
  };
  for (const [id, tag] of [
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
  return { doc, tabsList: byId.get('tabsList'), globalEnabledEl: byId.get('globalEnabled') };
}

test('v0.2.1 [Repro-1]: Pre-existing open Gemini tabs are discovered via chrome.tabs.query and lazily healed even when SW starts cold with empty storage.session and 0 Ports', async () => {
  const onInstalled = createEvent();
  const onStartup = createEvent();
  const onConnect = createEvent();
  const onMessage = createEvent();
  const onRemoved = createEvent();
  const onStorageChanged = createEvent();
  const onAlarm = createEvent();

  const executedScripts = [];
  const pingedTabIds = [];

  const chromeApi = {
    runtime: { onInstalled, onStartup, onConnect, onMessage },
    tabs: {
      onRemoved,
      query: async () => [
        {
          id: 801,
          url: 'https://gemini.google.com/app/deep-refactor',
          title: '插件重构讨论 - Gemini',
          discarded: false,
        },
        {
          id: 802,
          url: 'https://gemini.google.com/u/1/gem/code-reviewer',
          title: 'Code Reviewer Gem',
          discarded: true,
        },
        {
          id: 803,
          url: 'https://gemini.google.com/faq',
          title: 'Gemini FAQ',
          discarded: false,
        },
      ],
      sendMessage: async (tabId, payload) => {
        pingedTabIds.push({ tabId, payload });
        throw new Error('Could not establish connection. Receiving end does not exist.');
      },
      update: async () => {},
    },
    scripting: {
      executeScript: async (opts) => {
        executedScripts.push(opts);
      },
    },
    storage: {
      onChanged: onStorageChanged,
      local: { get: async () => ({}) },
      session: { get: async () => ({}), set: async () => {} },
    },
    alarms: { onAlarm, create: async () => {} },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
  };

  const sw = initBackgroundServiceWorker({ chromeApi });
  try {
    // Popup wakes SW and sends QUERY_ALL_TABS with heal: 'disconnected'
    const res = await new Promise((resolve) => {
      const isAsync = onMessage.emit(
        { type: MSG_TYPES.QUERY_ALL_TABS, heal: 'disconnected' },
        {},
        resolve,
      );
      if (!isAsync) {
        // If synchronous, resolve was already called inside emit
      }
    });

    assert.equal(res?.ok, true);
    assert.deepEqual(
      res.tabs.map((t) => t.tabId),
      [801, 802],
      'Must discover both eligible open Gemini tabs (801 /app/* and 802 /u/1/gem/*) while excluding /faq (803)',
    );
    assert.equal(res.tabs[0].title, '插件重构讨论 - Gemini');
    assert.equal(res.tabs[0].routePath, '/app/deep-refactor');
    assert.equal(res.tabs[1].discarded, true);

    // Wait for background lazy self-heal probe -> executeScript on non-discarded tab 801 (NOT discarded tab 802!)
    await new Promise((r) => setTimeout(r, 25));
    assert.deepEqual(
      pingedTabIds.map((p) => p.tabId),
      [801],
      'Only non-discarded disconnected tab 801 should be probed via PING',
    );
    assert.equal(
      executedScripts.length,
      2,
      'Unreachable non-discarded Gemini tab 801 must be lazily injected with MAIN + ISOLATED content scripts',
    );
    assert.deepEqual(executedScripts[0].target, { tabId: 801, allFrames: true });
    assert.deepEqual(executedScripts[1].target, { tabId: 801, allFrames: true });
  } finally {
    sw.dispose();
  }
});

test('v0.2.1 [Repro-2]: Cold-wake partial hydration race — QUERY_ALL_TABS awaits full session + tabs.query hydration even if 1 fast Port connected first', async () => {
  const onConnect = createEvent();
  const onMessage = createEvent();

  const sessionStore = {
    [SESSION_KEY_TABS]: [
      {
        tabId: 901,
        url: 'https://gemini.google.com/app/fast',
        title: 'Fast Tab',
        approvedCount: 4,
        breakerState: BREAKER_STATES.CLOSED,
      },
      {
        tabId: 902,
        url: 'https://gemini.google.com/app/background',
        title: 'Background Throttled Tab',
        approvedCount: 9,
        breakerState: BREAKER_STATES.TRIPPED_CAP,
        breakerReason: 'max_continues',
      },
    ],
  };

  const chromeApi = {
    runtime: { onConnect, onMessage },
    tabs: {
      query: async () => {
        await new Promise((r) => setTimeout(r, 25));
        return [
          { id: 901, url: 'https://gemini.google.com/app/fast', title: 'Fast Tab' },
          {
            id: 902,
            url: 'https://gemini.google.com/app/background',
            title: 'Background Throttled Tab',
          },
        ];
      },
      update: async () => {},
    },
    storage: {
      local: {
        get: async () => {
          await new Promise((r) => setTimeout(r, 20));
          return {};
        },
      },
      session: {
        get: async () => {
          await new Promise((r) => setTimeout(r, 25));
          return { ...sessionStore };
        },
        set: async () => {},
      },
    },
    alarms: { onAlarm: createEvent(), create: async () => {} },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
  };

  const sw = initBackgroundServiceWorker({ chromeApi });
  try {
    // Tab 901 reconnects its Port BEFORE storage.session / tabs.query finish hydrating (registry.size === 1, hydrated === false!)
    onConnect.emit({
      name: PORT_NAME_KEEPALIVE,
      sender: { tab: { id: 901, url: 'https://gemini.google.com/app/fast', title: 'Fast Tab' } },
      postMessage() {},
      onMessage: createEvent(),
      onDisconnect: createEvent(),
    });

    // Popup queries immediately while hydrated === false and registry.size === 1
    const res = await new Promise((resolve) => {
      onMessage.emit({ type: MSG_TYPES.QUERY_ALL_TABS }, {}, resolve);
    });

    assert.equal(res?.ok, true);
    assert.deepEqual(
      res.tabs.map((t) => t.tabId),
      [901, 902],
      'QUERY_ALL_TABS must NOT skip awaiting ready when 1 fast port connected before hydration completed',
    );
    assert.equal(res.tabs[0].approvedCount, 4);
    assert.equal(res.tabs[1].approvedCount, 9);
    assert.equal(res.tabs[1].breakerState, BREAKER_STATES.TRIPPED_CAP);
  } finally {
    sw.dispose();
  }
});

test('v0.2.1 [Repro-3]: Direct runtime PING wakes background-throttled disconnected content script and immediately reconnects Port', () => {
  const { doc, win } = createMockDocument('/app/throttled-bg', true);
  const connectedPorts = [];

  // Throttled timer mock: never fires 60ms setTimeout automatically (simulating Chrome 60s background wake throttling!)
  const timerApi = {
    now: () => 50_000,
    setTimeout: () => 1,
    clearTimeout() {},
  };

  const chromeMock = {
    runtime: {
      id: 'ext-ping-wake',
      connect: ({ name }) => {
        const onDisconnect = createEvent();
        const port = {
          name,
          posted: [],
          postMessage(m) {
            this.posted.push(m);
          },
          disconnect() {},
          onMessage: createEvent(),
          onDisconnect,
          severFromServiceWorkerSleep() {
            onDisconnect.emit(this);
          },
        };
        connectedPorts.push(port);
        return port;
      },
    },
  };

  const engine = createContentAutoPilot({
    document: doc,
    window: win,
    chrome: chromeMock,
    navigator: {},
    location: win.location,
    timerApi,
  });

  engine.start();
  assert.equal(connectedPorts.length, 1);

  // SW goes Inactive (Service Worker 无效) at 30s -> severs Port #1 while background setTimeout is throttled!
  connectedPorts[0].severFromServiceWorkerSleep();

  // SW wakes up on Popup open / Alarm and sends direct tabs.sendMessage(tabId, { type: 'PING' })
  let pingReply = null;
  engine.handleRuntimeMessage({ type: MSG_TYPES.PING, ts: 80_000 }, {}, (res) => {
    pingReply = res;
  });

  assert.equal(
    connectedPorts.length,
    2,
    'Receiving direct PING must immediately reconnect Port without waiting for throttled background setTimeout',
  );
  assert.equal(pingReply?.ok, true);
  assert.equal(pingReply?.telemetry?.routePath, '/app/throttled-bg');
  engine.stop();
});

test('v0.2.1 [Repro-4]: Isolated-world visibilitychange & pageshow sync isHidden to SW and eliminate useless foreground SW polling', async () => {
  const { doc, win } = createMockDocument('/app/vis-sync', false);
  doc.documentElement = { dataset: {} };

  const docListeners = new Map();
  const winListeners = new Map();
  doc.addEventListener = (type, fn) => {
    if (!docListeners.has(type)) docListeners.set(type, new Set());
    docListeners.get(type).add(fn);
  };
  doc.removeEventListener = (type, fn) => docListeners.get(type)?.delete(fn);
  win.addEventListener = (type, fn) => {
    if (!winListeners.has(type)) winListeners.set(type, new Set());
    winListeners.get(type).add(fn);
  };
  win.removeEventListener = (type, fn) => winListeners.get(type)?.delete(fn);

  const swOnConnect = createEvent();
  const sw = initBackgroundServiceWorker({
    chromeApi: {
      runtime: { onConnect: swOnConnect, onMessage: createEvent() },
      storage: { local: { get: async () => ({}) }, onChanged: createEvent() },
      alarms: { onAlarm: createEvent(), create: async () => {} },
      action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    },
  });
  await sw.ready;

  const contentPorts = [];
  const booted = bootContentScript({
    window: win,
    document: doc,
    location: win.location,
    navigator: {},
    chrome: {
      runtime: {
        id: 'vis-ext',
        connect: ({ name }) => {
          const onMsg = createEvent();
          const onDisc = createEvent();
          const swSideOnMsg = createEvent();
          const swSidePort = {
            name,
            sender: { tab: { id: 301, url: 'https://gemini.google.com/app/vis-sync', title: 'Vis' } },
            postMessage: (m) => onMsg.emit(m),
            onMessage: swSideOnMsg,
            onDisconnect: createEvent(),
          };
          const contentSidePort = {
            name,
            postMessage: (m) => swSideOnMsg.emit(m),
            disconnect() {},
            onMessage: onMsg,
            onDisconnect: onDisc,
            dropConnection: () => onDisc.emit(),
          };
          contentPorts.push(contentSidePort);
          swOnConnect.emit(swSidePort);
          return contentSidePort;
        },
        onMessage: createEvent(),
      },
      storage: {
        local: { get: async () => ({}) },
        onChanged: createEvent(),
      },
    },
  });

  await new Promise((r) => setTimeout(r, 15));

  // Tab 301 connected -> SW maintains steady 1.5s heartbeat so stale isHidden=false never starves wakeups
  assert.equal(sw.registry.get(301)?.isHidden, false);
  assert.equal(
    sw.getPollIntervalMs(),
    SW_ACTIVE_POLL_INTERVAL_MS,
    'Connected active Gemini tab maintains steady 1.5s SW heartbeat',
  );

  // User switches away -> doc.hidden becomes true + visibilitychange fires!
  doc.hidden = true;
  for (const fn of docListeners.get('visibilitychange') || []) fn();

  assert.equal(
    sw.registry.get(301)?.isHidden,
    true,
    'visibilitychange (visible -> hidden) must immediately push isHidden: true to SW',
  );
  assert.equal(
    sw.getPollIntervalMs(),
    SW_ACTIVE_POLL_INTERVAL_MS,
    'SW must immediately start 1500ms background wake polling once tab transitions to hidden',
  );

  // Simulate BFCache freeze disconnecting Port, then pageshow(persisted: true) restoring foreground tab
  contentPorts.at(-1).dropConnection();
  doc.hidden = false;
  for (const fn of winListeners.get('pageshow') || []) fn({ persisted: true });

  assert.equal(contentPorts.length, 2, 'pageshow after bfcache disconnect must reconnect Port');
  assert.equal(sw.registry.get(301)?.isHidden, false);
  assert.equal(sw.getPollIntervalMs(), SW_ACTIVE_POLL_INTERVAL_MS);

  booted.teardown();
  sw.dispose();
});

test('v0.2.1 [Repro-5]: Popup subscribes to chrome.storage.onChanged for live session tab telemetry & policy updates without manual refresh', async () => {
  const { doc, tabsList, globalEnabledEl } = createPopupDom();
  const onStorageChanged = createEvent();

  const chrome = {
    runtime: {
      id: 'popup-reactive-ext',
      sendMessage: async (msg) => {
        if (msg.type === MSG_TYPES.QUERY_ALL_TABS) {
          return {
            ok: true,
            tabs: [
              {
                tabId: 101,
                title: 'Initial Tab',
                approvedCount: 1,
                breakerState: BREAKER_STATES.CLOSED,
                tabEnabledOverride: null,
              },
            ],
          };
        }
        return { ok: true };
      },
    },
    storage: {
      onChanged: onStorageChanged,
      local: {
        get: async () => ({ [STORAGE_KEY_POLICY]: { globalEnabled: true, approvalTier: 'always' } }),
        set: async () => {},
      },
    },
  };

  const popup = initPopup({ document: doc, chrome });
  await popup.ready;
  assert.equal(tabsList.children.length, 1);

  // Background tab 102 wakes up from SW Inactive and pushes fresh SESSION_KEY_TABS while Popup is open!
  onStorageChanged.emit(
    {
      [SESSION_KEY_TABS]: {
        newValue: [
          {
            tabId: 101,
            title: 'Initial Tab',
            approvedCount: 3,
            breakerState: BREAKER_STATES.CLOSED,
            tabEnabledOverride: null,
          },
          {
            tabId: 102,
            title: 'Woken Background Tab',
            approvedCount: 5,
            breakerState: BREAKER_STATES.CLOSED,
            tabEnabledOverride: null,
          },
        ],
      },
    },
    'session',
  );

  assert.equal(
    tabsList.children.length,
    2,
    'Popup must reactively re-render active tabs when storage.session[SESSION_KEY_TABS] updates',
  );

  // External HUD flips globalEnabled -> false in storage.local
  onStorageChanged.emit(
    {
      [STORAGE_KEY_POLICY]: {
        newValue: { globalEnabled: false, approvalTier: 'always' },
      },
    },
    'local',
  );
  assert.equal(globalEnabledEl.checked, false, 'Popup must reactively sync policy toggles from storage.local');
});

test('v0.2.1 [Repro-6]: Offline pause survives in-flight pre-connect TAB_READY stale snapshot, and loading tabs defer lazy injection until navigation completes', async () => {
  const onConnect = createEvent();
  const onMessage = createEvent();
  const onUpdated = createEvent();
  const executedScripts = [];
  let tabStatus = 'loading';

  const chromeApi = {
    runtime: { onConnect, onMessage },
    tabs: {
      onUpdated,
      query: async () => [
        {
          id: 950,
          url: '',
          pendingUrl: 'https://gemini.google.com/app/loading-chat',
          title: 'Loading Chat',
          status: tabStatus,
          discarded: false,
        },
      ],
      sendMessage: async () => {
        throw new Error('Receiving end does not exist');
      },
      update: async () => {},
    },
    scripting: {
      executeScript: async (opts) => {
        executedScripts.push(opts);
      },
    },
    storage: {
      local: { get: async () => ({}) },
      session: { get: async () => ({}), set: async () => {} },
    },
    alarms: { onAlarm: createEvent(), create: async () => {} },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
  };

  const sw = initBackgroundServiceWorker({ chromeApi });
  try {
    // 1. Query while tab 950 is still status === 'loading' -> discovered via pendingUrl, 0 premature executeScript!
    const initialRes = await new Promise((resolve) => {
      onMessage.emit({ type: MSG_TYPES.QUERY_ALL_TABS, heal: 'disconnected' }, {}, resolve);
    });
    assert.deepEqual(initialRes.tabs.map((t) => t.tabId), [950]);
    assert.equal(initialRes.tabs[0].routePath, '/app/loading-chat');
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(executedScripts.length, 0, 'Must not prematurely executeScript into mid-navigation loading tab');

    // 2. User pauses tab 950 while its Port is still offline
    await new Promise((resolve) => {
      onMessage.emit({ type: MSG_TYPES.SET_TAB_OVERRIDE, tabId: 950, enabled: false }, {}, resolve);
    });
    assert.equal(sw.registry.get(950).tabEnabledOverride, false);

    // 3. Navigation completes -> Port connects and immediately emits in-flight TAB_READY with stale tabEnabledOverride: null
    tabStatus = 'complete';
    const portOnMessage = createEvent();
    const postedToContent = [];
    onConnect.emit({
      name: PORT_NAME_KEEPALIVE,
      sender: {
        tab: { id: 950, url: 'https://gemini.google.com/app/loading-chat', title: 'Loaded Chat' },
      },
      postMessage: (m) => postedToContent.push(m),
      onMessage: portOnMessage,
      onDisconnect: createEvent(),
    });
    portOnMessage.emit({
      type: MSG_TYPES.TAB_READY,
      payload: {
        sessionId: 'sess-950',
        routePath: '/app/loading-chat',
        tabEnabledOverride: null,
      },
    });

    assert.equal(
      sw.registry.get(950).tabEnabledOverride,
      false,
      'Stale pre-connect TAB_READY must NOT overwrite offline queued pause override back to null',
    );
    assert.ok(
      postedToContent.some((m) => m.type === MSG_TYPES.SET_TAB_OVERRIDE && m.enabled === false),
      'Content script must receive queued SET_TAB_OVERRIDE(false)',
    );
  } finally {
    sw.dispose();
  }
});
