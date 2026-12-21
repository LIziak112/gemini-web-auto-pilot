import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  STORAGE_KEY_POLICY,
  PORT_NAME_KEEPALIVE,
  SW_HEARTBEAT_ALARM_NAME,
  SW_HEARTBEAT_PERIOD_MINUTES,
  BREAKER_STATES,
  MSG_TYPES,
} from '../src/shared/contracts.mjs';
import { initBackgroundServiceWorker, SW_ACTIVE_POLL_INTERVAL_MS } from '../src/background/service-worker.mjs';

function createChromeAndTimerHarness() {
  let nowMs = 1_000;
  let nextTimerId = 1;
  const intervals = new Map();

  const timerApi = {
    now: () => nowMs,
    setTimeout: (_fn, _ms) => nextTimerId++,
    clearTimeout: () => {},
    setInterval: (fn, ms) => {
      const id = nextTimerId++;
      intervals.set(id, { fn, ms, nextAt: nowMs + ms });
      return id;
    },
    clearInterval: (id) => intervals.delete(id),
    advanceBy(deltaMs) {
      nowMs += deltaMs;
      for (const [, entry] of intervals.entries()) {
        while (entry.nextAt <= nowMs) {
          entry.nextAt += entry.ms;
          entry.fn();
        }
      }
    },
  };

  const listeners = {
    onConnect: [],
    onMessage: [],
    onRemoved: [],
    onStorageChanged: [],
    onAlarm: [],
  };

  const badgeTextByTab = new Map();
  const badgeColorByTab = new Map();
  const tabUpdates = [];
  const createdAlarms = [];
  const localStore = {};

  const chromeApi = {
    runtime: {
      onInstalled: { addListener() {}, removeListener() {} },
      onStartup: { addListener() {}, removeListener() {} },
      onConnect: {
        addListener: (fn) => listeners.onConnect.push(fn),
        removeListener: (fn) => { listeners.onConnect = listeners.onConnect.filter((f) => f !== fn); },
      },
      onMessage: {
        addListener: (fn) => listeners.onMessage.push(fn),
        removeListener: (fn) => { listeners.onMessage = listeners.onMessage.filter((f) => f !== fn); },
      },
    },
    tabs: {
      onRemoved: {
        addListener: (fn) => listeners.onRemoved.push(fn),
        removeListener: (fn) => { listeners.onRemoved = listeners.onRemoved.filter((f) => f !== fn); },
      },
      onReplaced: { addListener() {}, removeListener() {} },
      onUpdated: { addListener() {}, removeListener() {} },
      query: async () => [],
      update: async (tabId, props) => {
        tabUpdates.push({ tabId, props });
        return { id: tabId, ...props };
      },
      sendMessage: async () => ({ ok: true }),
    },
    storage: {
      local: {
        get: async (key) => (key in localStore ? { [key]: localStore[key] } : {}),
        set: async (obj) => Object.assign(localStore, obj),
      },
      onChanged: {
        addListener: (fn) => listeners.onStorageChanged.push(fn),
        removeListener: (fn) => {
          listeners.onStorageChanged = listeners.onStorageChanged.filter((f) => f !== fn);
        },
      },
    },
    action: {
      setBadgeText: async ({ tabId, text }) => badgeTextByTab.set(tabId, text),
      setBadgeBackgroundColor: async ({ tabId, color }) => badgeColorByTab.set(tabId, color),
    },
    alarms: {
      create: async (name, info) => createdAlarms.push({ name, info }),
      onAlarm: {
        addListener: (fn) => listeners.onAlarm.push(fn),
        removeListener: (fn) => { listeners.onAlarm = listeners.onAlarm.filter((f) => f !== fn); },
      },
    },
  };

  function connectPort(tabId, frameId = 0, url = `https://gemini.google.com/app/${tabId}`) {
    const msgListeners = [];
    const discListeners = [];
    const received = [];
    const port = {
      name: PORT_NAME_KEEPALIVE,
      sender: { frameId, tab: { id: tabId, url, title: `Gemini ${tabId}` } },
      received,
      postMessage: (m) => received.push(m),
      onMessage: { addListener: (fn) => msgListeners.push(fn) },
      onDisconnect: { addListener: (fn) => discListeners.push(fn) },
      sendFromContent: (m) => msgListeners.forEach((fn) => fn(m)),
      disconnectFromContent: () => discListeners.forEach((fn) => fn()),
    };
    listeners.onConnect.forEach((fn) => fn(port));
    return port;
  }

  function sendRuntimeMessage(msg, sender = {}) {
    let resp;
    for (const fn of listeners.onMessage) {
      fn(msg, sender, (r) => { resp = r; });
    }
    return resp;
  }

  return {
    chromeApi,
    timerApi,
    listeners,
    badgeTextByTab,
    badgeColorByTab,
    tabUpdates,
    createdAlarms,
    connectPort,
    sendRuntimeMessage,
  };
}

test('manifest.json conforms to MV3 and official chrome-extensions skill requirements', () => {
  const manifest = JSON.parse(fs.readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.background?.type, 'module');
  assert.deepEqual(manifest.host_permissions, ['https://gemini.google.com/*']);
  assert.ok(!manifest.permissions.includes('tabs'), 'Avoid broad tabs permission when host_permissions suffice');
});

test('Unit: 4 concurrent tabs isolate steady WAKE_TICKs, telemetry, breaker states, badges, and control messages', async () => {
  const mock = createChromeAndTimerHarness();
  const sw = initBackgroundServiceWorker({ chromeApi: mock.chromeApi, timerApi: mock.timerApi });
  await sw.ready;

  assert.equal(mock.createdAlarms[0]?.name, SW_HEARTBEAT_ALARM_NAME);
  assert.equal(mock.createdAlarms[0]?.info?.periodInMinutes, SW_HEARTBEAT_PERIOD_MINUTES);

  const ports = new Map();
  for (const id of [101, 102, 103, 104]) {
    const p = mock.connectPort(id);
    p.sendFromContent({
      type: MSG_TYPES.TAB_READY,
      payload: { sessionId: `s-${id}`, routePath: `/app/${id}`, approvedCount: 0, breakerState: BREAKER_STATES.CLOSED },
    });
    ports.set(id, p);
  }

  assert.equal(sw.getPollIntervalMs(), SW_ACTIVE_POLL_INTERVAL_MS);

  // Tab 101 approves 3 actions; Tab 103 trips quota; Tab 104 pauses
  ports.get(101).sendFromContent({
    type: MSG_TYPES.TAB_TELEMETRY,
    payload: { approvedCount: 3, breakerState: BREAKER_STATES.CLOSED },
  });
  ports.get(103).sendFromContent({
    type: MSG_TYPES.TAB_TELEMETRY,
    payload: { approvedCount: 1, breakerState: BREAKER_STATES.TRIPPED_QUOTA, breakerReason: 'quota exceeded' },
  });
  mock.sendRuntimeMessage({ type: MSG_TYPES.SET_TAB_OVERRIDE, tabId: 104, enabled: false });

  assert.equal(mock.badgeTextByTab.get(101), '3');
  assert.equal(mock.badgeTextByTab.get(103), '!');
  assert.equal(mock.badgeTextByTab.get(104), 'OFF');

  mock.timerApi.advanceBy(SW_ACTIVE_POLL_INTERVAL_MS);
  assert.ok(ports.get(101).received.some((m) => m.type === MSG_TYPES.WAKE_TICK));
  assert.ok(ports.get(102).received.some((m) => m.type === MSG_TYPES.WAKE_TICK));
  assert.ok(!ports.get(103).received.some((m) => m.type === MSG_TYPES.WAKE_TICK), 'Tripped tab skips WAKE_TICK');
  assert.ok(!ports.get(104).received.some((m) => m.type === MSG_TYPES.WAKE_TICK), 'Paused tab skips WAKE_TICK');

  // Reset breaker on Tab 103
  mock.sendRuntimeMessage({ type: MSG_TYPES.RESET_TAB_BREAKER, tabId: 103 });
  assert.ok(ports.get(103).received.some((m) => m.type === MSG_TYPES.RESET_TAB_BREAKER));
  assert.equal(mock.badgeTextByTab.get(103), '1');

  // Close all tabs -> poll stops cleanly
  for (const id of [101, 102, 103, 104]) {
    ports.get(id).disconnectFromContent();
    mock.listeners.onRemoved.forEach((fn) => fn(id));
  }
  assert.equal(sw.tabs.size, 0);
  assert.equal(sw.getPollIntervalMs(), 0);
  sw.dispose();
});

test('Perf Gate: 100 connect/rotate/close cycles leak 0 tab entries and stop SW polling cleanly', async () => {
  const mock = createChromeAndTimerHarness();
  const sw = initBackgroundServiceWorker({ chromeApi: mock.chromeApi, timerApi: mock.timerApi });
  await sw.ready;

  for (let i = 1; i <= 100; i++) {
    const p1 = mock.connectPort(i);
    p1.sendFromContent({ type: MSG_TYPES.TAB_READY, payload: { approvedCount: 1 } });
    const p2 = mock.connectPort(i); // 240s rotation
    p1.disconnectFromContent();
    assert.equal(sw.tabs.get(i)?.port, p2, 'Old rotated port disconnect must not clobber active new port');
    p2.disconnectFromContent();
    mock.listeners.onRemoved.forEach((fn) => fn(i));
  }

  assert.equal(sw.tabs.size, 0);
  assert.equal(sw.getPollIntervalMs(), 0);
  sw.dispose();
});
