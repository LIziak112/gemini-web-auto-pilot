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
import { initBackgroundServiceWorker } from '../src/background/service-worker.mjs';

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
    listenerCount() {
      return listeners.size;
    },
  };
}

function createFakePort(tabId, { name = PORT_NAME_KEEPALIVE, url, title } = {}) {
  const onMessage = createEvent();
  const onDisconnect = createEvent();
  const posted = [];
  let disconnected = false;

  return {
    name,
    sender: {
      tab: {
        id: tabId,
        url: url ?? `https://gemini.google.com/app/${tabId}`,
        title: title ?? `Gemini Tab ${tabId}`,
      },
    },
    onMessage,
    onDisconnect,
    posted,
    postMessage(msg) {
      if (disconnected) {
        throw new Error('Attempted to postMessage on disconnected port');
      }
      posted.push(msg);
    },
    sendFromContent(msg) {
      onMessage.emit(msg);
    },
    disconnect() {
      disconnected = true;
      onDisconnect.emit(this);
    },
  };
}

function createMockChrome({ initialPolicy } = {}) {
  const onConnect = createEvent();
  const onMessage = createEvent();
  const onRemoved = createEvent();
  const onStorageChanged = createEvent();
  const onAlarm = createEvent();

  const tabUpdates = [];
  const badgeText = new Map();
  const badgeColor = new Map();
  const alarmsCreated = [];

  const storageData = initialPolicy ? { [STORAGE_KEY_POLICY]: initialPolicy } : {};

  return {
    chromeApi: {
      runtime: { onConnect, onMessage },
      tabs: {
        onRemoved,
        update(tabId, props) {
          tabUpdates.push({ tabId, props });
          return Promise.resolve({ id: tabId, ...props });
        },
      },
      action: {
        setBadgeText({ tabId, text }) {
          badgeText.set(tabId, text);
          return Promise.resolve();
        },
        setBadgeBackgroundColor({ tabId, color }) {
          badgeColor.set(tabId, color);
          return Promise.resolve();
        },
      },
      storage: {
        local: {
          get(key) {
            if (typeof key === 'string') {
              return Promise.resolve(key in storageData ? { [key]: storageData[key] } : {});
            }
            return Promise.resolve({ ...storageData });
          },
        },
        onChanged: onStorageChanged,
      },
      alarms: {
        create(name, info) {
          alarmsCreated.push({ name, info });
        },
        onAlarm,
      },
    },
    tabUpdates,
    badgeText,
    badgeColor,
    alarmsCreated,
    sendRuntimeMessage(msg) {
      let response;
      onMessage.emit(msg, {}, (res) => {
        response = res;
      });
      return response;
    },
  };
}

function createFakeTimerApi() {
  let nextId = 1;
  const timers = new Map();
  return {
    timerApi: {
      setTimeout(fn, delay) {
        const id = nextId++;
        timers.set(id, { fn, delay });
        return id;
      },
      clearTimeout(id) {
        timers.delete(id);
      },
    },
    get activeCount() {
      return timers.size;
    },
    fireAll() {
      const entries = Array.from(timers.entries());
      timers.clear();
      for (const [, t] of entries) {
        t.fn();
      }
    },
    fireNext() {
      const first = timers.entries().next();
      if (first.done) return false;
      const [id, t] = first.value;
      timers.delete(id);
      t.fn();
      return true;
    },
    getDelays() {
      return Array.from(timers.values()).map((t) => t.delay);
    },
  };
}

test('manifest.json conforms to MV3 and official chrome-extensions skill requirements', () => {
  const manifest = JSON.parse(fs.readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.name, 'Gemini Web Auto-Pilot');
  assert.equal(manifest.version, '0.2.3');
  assert.ok(manifest.description && manifest.description.length >= 20);
  assert.deepEqual(manifest.permissions, ['storage', 'alarms', 'scripting']);
  assert.deepEqual(manifest.host_permissions, ['https://gemini.google.com/*']);
  assert.deepEqual(manifest.icons, {
    '16': 'icons/icon-16.png',
    '48': 'icons/icon-48.png',
    '128': 'icons/icon-128.png',
  });
  assert.deepEqual(manifest.background, { service_worker: 'dist/service-worker.js', type: 'module' });
  assert.deepEqual(manifest.content_scripts, [
    { matches: ['https://gemini.google.com/*'], js: ['dist/raf-keepalive-main.js'], run_at: 'document_start', world: 'MAIN', all_frames: true, match_origin_as_fallback: true },
    { matches: ['https://gemini.google.com/*'], js: ['dist/content.js'], run_at: 'document_idle', all_frames: true, match_origin_as_fallback: true },
  ]);
  assert.equal(manifest.action.default_popup, 'dist/popup.html');
  assert.equal(manifest.action.default_title, 'Gemini Web Auto-Pilot');
  assert.deepEqual(manifest.action.default_icon, manifest.icons);
});

test('Unit: 4 concurrent tabs isolate ticks, telemetry, breaker states, badges, and popup commands', () => {
  const mock = createMockChrome();
  const fakeTimer = createFakeTimerApi();
  const { registry, dispose } = initBackgroundServiceWorker({
    chromeApi: mock.chromeApi,
    timerApi: fakeTimer.timerApi,
  });

  try {
    // Heartbeat alarm registered on boot
    assert.deepEqual(mock.alarmsCreated, [
      { name: SW_HEARTBEAT_ALARM_NAME, info: { periodInMinutes: SW_HEARTBEAT_PERIOD_MINUTES } },
    ]);

    const ports = new Map();
    for (const tabId of [101, 102, 103, 104]) {
      const p = createFakePort(tabId);
      ports.set(tabId, p);
      mock.chromeApi.runtime.onConnect.emit(p);
    }

    assert.equal(registry.size, 4);

    // Independent telemetry updates; Tab 103 trips TRIPPED_QUOTA
    ports.get(101).sendFromContent({ type: MSG_TYPES.TAB_TELEMETRY, approvedCount: 3 });
    ports.get(102).sendFromContent({ type: MSG_TYPES.TAB_TELEMETRY, approvedCount: 5 });
    ports.get(103).sendFromContent({
      type: MSG_TYPES.TAB_TELEMETRY,
      approvedCount: 2,
      breakerState: BREAKER_STATES.TRIPPED_QUOTA,
      breakerReason: 'quota exceeded',
    });
    ports.get(104).sendFromContent({ type: MSG_TYPES.TAB_TELEMETRY, approvedCount: 0 });

    assert.equal(mock.badgeText.get(101), '3');
    assert.equal(mock.badgeColor.get(101), '#1e8e3e');
    assert.equal(mock.badgeText.get(102), '5');
    assert.equal(mock.badgeColor.get(102), '#1e8e3e');
    assert.equal(mock.badgeText.get(103), '!');
    assert.equal(mock.badgeColor.get(103), '#d93025');
    assert.equal(mock.badgeText.get(104), '');

    // Independent scheduled ticks + deduplication per (tabId, reason) + clamping
    ports.get(101).sendFromContent({ type: MSG_TYPES.SCHEDULE_TICK, delayMs: 5, reason: 'scan' }); // clamped to 20
    ports.get(101).sendFromContent({ type: MSG_TYPES.SCHEDULE_TICK, delayMs: 99_999, reason: 'scan' }); // replaces 'scan', clamped to 60000
    ports.get(101).sendFromContent({ type: MSG_TYPES.SCHEDULE_TICK, delayMs: 100, reason: 'settle' }); // separate reason kept
    ports.get(102).sendFromContent({ type: MSG_TYPES.SCHEDULE_TICK, delayMs: 150, reason: 'scan' });
    assert.equal(registry.activeTimerCount(), 3);
    assert.deepEqual(fakeTimer.getDelays().sort((a, b) => a - b), [100, 150, 60_000]);

    // PING -> PONG
    ports.get(104).sendFromContent({ type: MSG_TYPES.PING });
    assert.equal(ports.get(104).posted.at(-1).type, MSG_TYPES.PONG);

    // QUERY_ALL_TABS sorted by tabId
    const queryRes = mock.sendRuntimeMessage({ type: MSG_TYPES.QUERY_ALL_TABS });
    assert.equal(queryRes.ok, true);
    assert.deepEqual(queryRes.tabs.map((t) => t.tabId), [101, 102, 103, 104]);
    assert.equal(queryRes.tabs[2].breakerState, BREAKER_STATES.TRIPPED_QUOTA);

    // RESET_TAB_BREAKER on 103
    const resetRes = mock.sendRuntimeMessage({ type: MSG_TYPES.RESET_TAB_BREAKER, tabId: 103 });
    assert.equal(resetRes.ok, true);
    assert.equal(registry.get(103).breakerState, BREAKER_STATES.CLOSED);
    assert.equal(mock.badgeText.get(103), '2');
    assert.equal(mock.badgeColor.get(103), '#1e8e3e');
    assert.deepEqual(ports.get(103).posted.at(-1), { type: MSG_TYPES.RESET_TAB_BREAKER });

    // SET_TAB_OVERRIDE on 104 -> OFF badge
    const overrideRes = mock.sendRuntimeMessage({ type: MSG_TYPES.SET_TAB_OVERRIDE, tabId: 104, enabled: false });
    assert.equal(overrideRes.ok, true);
    assert.equal(mock.badgeText.get(104), 'OFF');
    assert.equal(mock.badgeColor.get(104), '#5f6368');
    assert.deepEqual(ports.get(104).posted.at(-1), { type: MSG_TYPES.SET_TAB_OVERRIDE, enabled: false });

    // Alarm heartbeat pings all connected ports
    mock.chromeApi.alarms.onAlarm.emit({ name: SW_HEARTBEAT_ALARM_NAME });
    for (const tabId of [101, 102, 103, 104]) {
      assert.equal(ports.get(tabId).posted.at(-1).type, MSG_TYPES.PING);
    }

    // Firing all timers delivers WAKE_TICKs to right tabs
    fakeTimer.fireAll();
    const tab101Wakes = ports.get(101).posted.filter((m) => m.type === MSG_TYPES.WAKE_TICK).map((m) => m.reason);
    const tab102Wakes = ports.get(102).posted.filter((m) => m.type === MSG_TYPES.WAKE_TICK).map((m) => m.reason);
    assert.deepEqual(tab101Wakes.sort(), ['scan', 'settle']);
    assert.deepEqual(tab102Wakes, ['scan']);
    assert.equal(registry.activeTimerCount(), 0);
  } finally {
    dispose();
  }
});

test('Live Surface: 4-tab autoDiscardable:false and Tab 101 240s port rotation preserves in-flight WAKE_TICK', () => {
  const mock = createMockChrome();
  const fakeTimer = createFakeTimerApi();
  const { registry, dispose } = initBackgroundServiceWorker({
    chromeApi: mock.chromeApi,
    timerApi: fakeTimer.timerApi,
  });

  try {
    const ports = new Map();
    for (const tabId of [101, 102, 103, 104]) {
      const p = createFakePort(tabId);
      ports.set(tabId, p);
      mock.chromeApi.runtime.onConnect.emit(p);
    }

    // Verify autoDiscardable: false was applied to all 4 tabs
    for (const tabId of [101, 102, 103, 104]) {
      const updated = mock.tabUpdates.find((u) => u.tabId === tabId);
      assert.ok(updated, `expected tabs.update for tab ${tabId}`);
      assert.deepEqual(updated.props, { autoDiscardable: false });
    }

    // Establish state and in-flight SCHEDULE_TICK on Tab 101 oldPort
    const oldPort101 = ports.get(101);
    oldPort101.sendFromContent({
      type: MSG_TYPES.TAB_TELEMETRY,
      approvedCount: 7,
      breakerState: BREAKER_STATES.CLOSED,
    });
    oldPort101.sendFromContent({
      type: MSG_TYPES.SCHEDULE_TICK,
      delayMs: 250,
      reason: 'post_rotation_wake',
    });

    // Simulate 240s port rotation: newPort connects BEFORE oldPort disconnects
    const newPort101 = createFakePort(101);
    mock.chromeApi.runtime.onConnect.emit(newPort101);
    oldPort101.disconnect();

    // State and pending timer MUST remain intact
    assert.equal(registry.size, 4);
    assert.equal(registry.get(101).port, newPort101);
    assert.equal(registry.get(101).approvedCount, 7);
    assert.equal(registry.get(101).breakerState, BREAKER_STATES.CLOSED);
    assert.equal(registry.get(101).timers.size, 1);

    // Fire timer: WAKE_TICK MUST arrive on newPort101, NOT oldPort101
    fakeTimer.fireAll();
    const newWakes = newPort101.posted.filter((m) => m.type === MSG_TYPES.WAKE_TICK);
    const oldWakes = oldPort101.posted.filter((m) => m.type === MSG_TYPES.WAKE_TICK);
    assert.equal(newWakes.length, 1);
    assert.equal(newWakes[0].reason, 'post_rotation_wake');
    assert.equal(oldWakes.length, 0);
  } finally {
    dispose();
  }
});

test('Perf Gate: 100 connect/rotate/close cycles leak 0 entries/timers and 4-tab 120ms real timer jitter < 250ms', async () => {
  // Part 1: 100 cycles with fake timer tracking
  const mock1 = createMockChrome();
  const fakeTimer = createFakeTimerApi();
  const sw1 = initBackgroundServiceWorker({
    chromeApi: mock1.chromeApi,
    timerApi: fakeTimer.timerApi,
  });

  try {
    for (let i = 0; i < 100; i++) {
      const tabId = 500 + i;
      const oldPort = createFakePort(tabId);
      mock1.chromeApi.runtime.onConnect.emit(oldPort);
      oldPort.sendFromContent({ type: MSG_TYPES.SCHEDULE_TICK, delayMs: 5000, reason: 'cycle' });

      const newPort = createFakePort(tabId);
      mock1.chromeApi.runtime.onConnect.emit(newPort);
      oldPort.disconnect();

      mock1.chromeApi.tabs.onRemoved.emit(tabId);
    }

    assert.equal(sw1.registry.size, 0);
    assert.equal(sw1.registry.activeTimerCount(), 0);
    assert.equal(fakeTimer.activeCount, 0);
  } finally {
    sw1.dispose();
  }

  // Part 2: Real timer SCHEDULE_TICK(120ms) across 4 concurrent tabs
  const mock2 = createMockChrome();
  const sw2 = initBackgroundServiceWorker({ chromeApi: mock2.chromeApi });

  try {
    const targetDelayMs = 120;
    const ports = [];
    const promises = [];

    for (const tabId of [201, 202, 203, 204]) {
      const port = createFakePort(tabId);
      ports.push(port);
      const start = performance.now();
      promises.push(
        new Promise((resolve, reject) => {
          const timeoutId = setTimeout(
            () => reject(new Error(`Timeout waiting for WAKE_TICK on tab ${tabId}`)),
            1000,
          );
          const origPost = port.postMessage.bind(port);
          port.postMessage = (msg) => {
            origPost(msg);
            if (msg.type === MSG_TYPES.WAKE_TICK) {
              clearTimeout(timeoutId);
              const elapsed = performance.now() - start;
              resolve({ tabId, elapsed, jitterMs: elapsed - targetDelayMs });
            }
          };
        }),
      );
      mock2.chromeApi.runtime.onConnect.emit(port);
      port.sendFromContent({ type: MSG_TYPES.SCHEDULE_TICK, delayMs: targetDelayMs, reason: 'perf' });
    }

    const results = await Promise.all(promises);
    const maxPositiveJitterMs = Math.max(0, ...results.map((r) => r.jitterMs));
    console.log(
      `[PR-2 Perf] 100 cycles leaked=0 timers=0; 4-tab 120ms maxPositiveJitter=${maxPositiveJitterMs.toFixed(2)}ms (gate < 250ms)`,
    );
    assert.ok(
      maxPositiveJitterMs < 250,
      `Expected max positive jitter < 250ms, got ${maxPositiveJitterMs.toFixed(2)}ms`,
    );
    assert.equal(sw2.registry.activeTimerCount(), 0);
  } finally {
    sw2.dispose();
  }
});
