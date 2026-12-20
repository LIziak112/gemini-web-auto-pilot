import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import {
  BREAKER_STATES,
  CLICKED_AT_ATTR,
  MSG_TYPES,
  PORT_NAME_KEEPALIVE,
  STORAGE_KEY_POLICY,
  normalizePolicyConfig,
} from '../src/shared/contracts.mjs';
import { createContentAutoPilot } from '../src/content/engine.mjs';
import { bootContentScript } from '../src/content/index.mjs';
import { installMainWorldRafKeepalive } from '../src/content/raf-keepalive-main.mjs';
import {
  UPDATE_QUIET_WINDOW_MS,
  initBackgroundServiceWorker,
} from '../src/background/service-worker.mjs';
import { initPopup } from '../src/popup/popup.mjs';
import {
  hydrateFixtureToMockDom,
  sanitizeDomNodeToFixture,
} from '../scripts/export-dom-fixture.mjs';
import {
  createMockDocument,
  createVirtualClock,
  triggerMutation,
} from './e2e/harness-fixture.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

function makeEventBus() {
  const listeners = new Set();
  return {
    addListener(fn) {
      if (typeof fn === 'function') listeners.add(fn);
    },
    removeListener(fn) {
      listeners.delete(fn);
    },
    emit(...args) {
      for (const fn of Array.from(listeners)) fn(...args);
    },
    size() {
      return listeners.size;
    },
  };
}

test('v0.2.4 [Lifecycle-1]: runtime.onUpdateAvailable defers runtime.reload() while Agent tabs are streaming or in quiet window, and reloads immediately once idle', async () => {
  const clock = createVirtualClock(50_000);
  const timerApi = clock.createUnthrottledTimerApi('sw');
  const onConnect = makeEventBus();
  const onUpdateAvailable = makeEventBus();
  const onInstalled = makeEventBus();
  const onStartup = makeEventBus();
  const onMessage = makeEventBus();
  const onTabRemoved = makeEventBus();
  const onTabUpdated = makeEventBus();
  const onStorageChanged = makeEventBus();
  const onAlarm = makeEventBus();

  let reloadCalls = 0;
  const chromeApi = {
    runtime: {
      id: 'ext-v024',
      onInstalled,
      onStartup,
      onConnect,
      onMessage,
      onUpdateAvailable,
      reload: () => {
        reloadCalls += 1;
      },
    },
    tabs: {
      query: async () => [
        { id: 101, url: 'https://gemini.google.com/agent/run-1', title: 'Agent Task', status: 'complete' },
      ],
      update: async () => ({}),
      onRemoved: onTabRemoved,
      onUpdated: onTabUpdated,
    },
    action: {
      setBadgeText: async () => {},
      setBadgeBackgroundColor: async () => {},
    },
    storage: {
      local: { get: async () => ({ [STORAGE_KEY_POLICY]: normalizePolicyConfig() }), set: async () => {} },
      session: { get: async () => ({}), set: async () => {} },
      onChanged: onStorageChanged,
    },
    alarms: {
      create: async () => {},
      onAlarm,
    },
  };

  const sw = initBackgroundServiceWorker({ chromeApi, timerApi, nowFn: () => clock.now() });
  await sw.ready;

  const portMsgBus = makeEventBus();
  const portDiscBus = makeEventBus();
  const port = {
    name: PORT_NAME_KEEPALIVE,
    sender: { tab: { id: 101, url: 'https://gemini.google.com/agent/run-1', title: 'Agent Task' } },
    postMessage() {},
    onMessage: portMsgBus,
    onDisconnect: portDiscBus,
  };
  onConnect.emit(port);

  // Tab 101 enters active streaming
  portMsgBus.emit({
    type: MSG_TYPES.TAB_READY,
    payload: {
      sessionId: 'sess-101',
      routePath: '/agent/run-1',
      approvedCount: 1,
      isStreamingActive: true,
      isHidden: true,
      breakerState: BREAKER_STATES.CLOSED,
    },
  });

  // Chrome downloads v0.2.5 mid-task -> MUST NOT reload while streaming!
  onUpdateAvailable.emit({ version: '0.2.5' });
  assert.equal(reloadCalls, 0, 'Must defer runtime.reload() while Gemini tab is actively streaming');
  assert.equal(sw.getPendingUpdateVersion(), '0.2.5');

  // Streaming ends, entering 15s post-action quiet window -> still protected against between-step reload
  clock.advanceBy(2000);
  portMsgBus.emit({
    type: MSG_TYPES.TAB_TELEMETRY,
    payload: {
      sessionId: 'sess-101',
      routePath: '/agent/run-1',
      approvedCount: 1,
      isStreamingActive: false,
      isHidden: true,
      breakerState: BREAKER_STATES.CLOSED,
    },
  });
  assert.equal(reloadCalls, 0, 'Must wait out quiet window between consecutive multi-step tool cards');

  // Advance past UPDATE_QUIET_WINDOW_MS -> deferred timer triggers reload automatically
  clock.advanceBy(UPDATE_QUIET_WINDOW_MS + 100);
  assert.equal(reloadCalls, 1, 'Must automatically reload once quiet window finishes and all tabs are idle');
  assert.equal(sw.getPendingUpdateVersion(), null);

  // When already idle, a subsequent update reloads immediately
  clock.advanceBy(UPDATE_QUIET_WINDOW_MS + 1000);
  onUpdateAvailable.emit({ version: '0.2.6' });
  assert.equal(reloadCalls, 2, 'Idle extension must apply update immediately');

  sw.dispose();
  assert.equal(onUpdateAvailable.size(), 0, 'dispose() must clean up onUpdateAvailable listener');
});

test('v0.2.4 [Lifecycle-2]: In-place extension hot-reload preserves user-paused tab override, approvedCount, and prevents double-clicking via data-gwap-clicked-at', async () => {
  const { doc, win, main } = createMockDocument('/agent/hot-reload', false);
  doc.documentElement = { dataset: {} };

  const makeWorldEnv = (runtimeId) => {
    let invalidated = false;
    const msgBus = makeEventBus();
    const storageBus = makeEventBus();
    const discListeners = [];
    const chrome = {
      runtime: {
        get id() {
          return invalidated ? undefined : runtimeId;
        },
        connect: ({ name }) => ({
          name,
          postMessage() {
            if (invalidated) throw new Error('Extension context invalidated.');
          },
          disconnect() {},
          onMessage: { addListener() {} },
          onDisconnect: {
            addListener(fn) {
              discListeners.push(fn);
            },
          },
        }),
        sendMessage: (_msg, cb) => cb?.({ ok: true }),
        onMessage: msgBus,
      },
      storage: {
        local: {
          get: (_keys, cb) => cb({ [STORAGE_KEY_POLICY]: { globalEnabled: true, clickDelayMs: 0 } }),
          set: (_val, cb) => cb?.(),
        },
        onChanged: storageBus,
      },
    };
    return {
      chrome,
      invalidate() {
        invalidated = true;
        for (const fn of discListeners) fn();
      },
    };
  };

  // Boot World 1
  const world1 = makeWorldEnv('ext-gen-1');
  const inst1 = bootContentScript({ window: win, document: doc, chrome: world1.chrome, navigator: {}, location: win.location });
  await new Promise((r) => setTimeout(r, 15));

  // World 1 approves a card -> approvedCount becomes 1 and button gets data-gwap-clicked-at stamp
  const card1 = doc.createElement('section', {
    'data-card-style': 'draftApproval',
    'data-test-id': 'confirmation-action-card',
  });
  const btn1 = doc.createElement('button');
  btn1.textContent = '允许';
  card1.appendChild(btn1);
  main.appendChild(card1);
  inst1.getEngine().scanNow();
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(btn1.clickCount, 1);
  assert.ok(btn1.getAttribute(CLICKED_AT_ATTR), 'Dispatched click must stamp data-gwap-clicked-at');
  assert.equal(doc.documentElement.dataset.gwapApprovedCount, '1');

  // Simulate immediate hot-reload while btn1 is STILL mounted in DOM within cooldown window!
  world1.invalidate();
  delete win.__GWAP_BOOTED__;

  const world2 = makeWorldEnv('ext-gen-2');
  const inst2 = bootContentScript({ window: win, document: doc, chrome: world2.chrome, navigator: {}, location: win.location });
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(
    btn1.clickCount,
    1,
    'Reloaded Isolated World MUST NOT double-click button still within data-gwap-clicked-at cooldown',
  );
  assert.equal(inst2.getEngine().getStateSnapshot().approvedCount, 1, 'approvedCount must survive hot-reload');
  card1.remove();

  // Now user pauses this tab via HUD (tabEnabledOverride = false), then reloads the extension again!
  inst2.getEngine().setTabOverride(false);
  assert.equal(doc.documentElement.dataset.gwapTabOverride, 'false');

  world2.invalidate();
  delete win.__GWAP_BOOTED__;

  const cardWhilePaused = doc.createElement('section', {
    'data-card-style': 'draftApproval',
    'data-test-id': 'confirmation-action-card',
  });
  const btnWhilePaused = doc.createElement('button');
  btnWhilePaused.textContent = '允许';
  cardWhilePaused.appendChild(btnWhilePaused);
  main.appendChild(cardWhilePaused);

  const world3 = makeWorldEnv('ext-gen-3');
  const inst3 = bootContentScript({ window: win, document: doc, chrome: world3.chrome, navigator: {}, location: win.location });
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(
    inst3.getEngine().getStateSnapshot().tabEnabledOverride,
    false,
    'Explicitly paused tab MUST stay paused across in-place extension reload',
  );
  assert.equal(btnWhilePaused.clickCount, 0, 'Paused tab must not auto-click after extension reload');
  assert.equal(inst3.getEngine().getStateSnapshot().approvedCount, 1);

  inst3.teardown();
});

test('v0.2.4 [Lifecycle-3]: Chrome 132+ tab.frozen skips IPC poll/ping/executeScript flooding while frozen and self-heals upon unfreeze', async () => {
  const clock = createVirtualClock(80_000);
  const timerApi = clock.createUnthrottledTimerApi('sw-frozen');
  const onConnect = makeEventBus();
  const onTabUpdated = makeEventBus();
  const onAlarm = makeEventBus();

  let tabFrozenState = true;
  let executeScriptCalls = 0;
  let sendMessageCalls = 0;

  const chromeApi = {
    runtime: {
      id: 'ext-frozen',
      onInstalled: makeEventBus(),
      onStartup: makeEventBus(),
      onConnect,
      onMessage: makeEventBus(),
      onUpdateAvailable: makeEventBus(),
    },
    tabs: {
      query: async () => [
        {
          id: 303,
          url: 'https://gemini.google.com/agent/frozen-tab',
          title: 'Frozen Agent Tab',
          status: 'complete',
          discarded: false,
          frozen: tabFrozenState,
        },
      ],
      sendMessage: async () => {
        sendMessageCalls += 1;
        throw new Error('No receiving end');
      },
      update: async () => ({}),
      onRemoved: makeEventBus(),
      onUpdated: onTabUpdated,
    },
    scripting: {
      executeScript: async () => {
        executeScriptCalls += 1;
      },
    },
    action: {
      setBadgeText: async () => {},
      setBadgeBackgroundColor: async () => {},
    },
    storage: {
      local: { get: async () => ({ [STORAGE_KEY_POLICY]: normalizePolicyConfig() }), set: async () => {} },
      session: { get: async () => ({}), set: async () => {} },
      onChanged: makeEventBus(),
    },
    alarms: {
      create: async () => {},
      onAlarm,
    },
  };

  const sw = initBackgroundServiceWorker({ chromeApi, timerApi, nowFn: () => clock.now() });
  await sw.ready;

  assert.equal(sw.registry.get(303)?.frozen, true);
  onAlarm.emit({ name: 'gwap_sw_heartbeat_v1' });
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(sendMessageCalls, 0, 'Must not queue sendMessage RPC onto Chrome 132+ frozen tab');
  assert.equal(executeScriptCalls, 0, 'Must not run scripting.executeScript on frozen tab');

  // Browser unfreezes Tab 303 -> onTabUpdated({ frozen: false }) triggers immediate self-healing!
  tabFrozenState = false;
  onTabUpdated.emit(
    303,
    { frozen: false },
    {
      id: 303,
      url: 'https://gemini.google.com/agent/frozen-tab',
      title: 'Frozen Agent Tab',
      status: 'complete',
      discarded: false,
      frozen: false,
    },
  );
  await new Promise((r) => setTimeout(r, 25));

  assert.equal(sw.registry.get(303)?.frozen, false);
  assert.ok(executeScriptCalls >= 1, 'Unfreezing a disconnected tab must immediately trigger self-heal injection');

  sw.dispose();
});

test('v0.2.4 [Lifecycle-4]: Popup supports official Chrome E2E ?tab=<id> target override, active-tab pinning, and frozen status label', async () => {
  const makeEl = (tag = 'div') => {
    const attrs = new Map();
    const listeners = new Map();
    return {
      tagName: tag.toUpperCase(),
      className: '',
      textContent: '',
      value: '',
      checked: false,
      children: [],
      get firstChild() {
        return this.children[0] ?? null;
      },
      appendChild(c) {
        this.children.push(c);
        return c;
      },
      removeChild(c) {
        const idx = this.children.indexOf(c);
        if (idx >= 0) this.children.splice(idx, 1);
        return c;
      },
      setAttribute(k, v) {
        attrs.set(k, String(v));
      },
      getAttribute(k) {
        return attrs.get(k) ?? null;
      },
      addEventListener(type, fn) {
        listeners.set(type, fn);
      },
      removeEventListener(type) {
        listeners.delete(type);
      },
    };
  };

  const ids = new Map([
    ['globalEnabled', makeEl('input')],
    ['approvalTier', makeEl('select')],
    ['autoAdvanceTask', makeEl('input')],
    ['autoClickContinue', makeEl('input')],
    ['showInPageHud', makeEl('input')],
    ['customAllowLabels', makeEl('textarea')],
    ['refreshTabsBtn', makeEl('button')],
    ['tabsList', makeEl('div')],
  ]);
  const popupDoc = {
    getElementById: (id) => ids.get(id) ?? null,
    createElement: (tag) => makeEl(tag),
  };

  const popupChrome = {
    runtime: {
      id: 'ext-popup',
      sendMessage: async (msg) => {
        if (msg.type === MSG_TYPES.QUERY_ALL_TABS) {
          return {
            ok: true,
            tabs: [
              { tabId: 101, title: 'Background Task', approvedCount: 2, breakerState: BREAKER_STATES.CLOSED, frozen: true },
              { tabId: 205, title: 'Target E2E Tab', approvedCount: 7, breakerState: BREAKER_STATES.CLOSED, frozen: false },
            ],
          };
        }
        return { ok: true };
      },
    },
    tabs: {
      query: async () => [{ id: 101, active: true, currentWindow: true }],
    },
    storage: {
      local: { get: async () => ({}), set: async () => {} },
      onChanged: makeEventBus(),
    },
  };

  const popup = initPopup({
    document: popupDoc,
    window: { location: { search: '?tab=205' }, addEventListener() {} },
    chrome: popupChrome,
  });
  await popup.ready;

  assert.equal(popup.getFocusedTabId(), 205, '?tab=205 URL param must override active window query');
  const rows = ids.get('tabsList').children;
  assert.equal(rows.length, 2);
  assert.equal(rows[0].getAttribute('data-tab-id'), '205', 'Focused tab must be pinned to top row');
  assert.equal(rows[0].getAttribute('data-focused-tab'), 'true');
  assert.ok(rows[0].children[0].children[1].textContent.includes('当前标签页'));
  assert.ok(rows[1].children[0].children[1].textContent.includes('标签页休眠中'), 'Frozen tab must display sleeping subtitle');

  popup.dispose();
});

test('v0.2.4 [Corpus & Bundler Equivalence]: Sanitized DOM fixtures yield 1-to-1 identical click decisions between ESM src/ and bundled dist/content.js, and non-web subframes fast-exit', async () => {
  // 1. Subframe non-web protocol fast-exit check
  const dataFrameWin = {
    top: {},
    location: { protocol: 'data:', pathname: '' },
    requestAnimationFrame: () => 1,
    setTimeout,
  };
  const dataFrameDoc = { documentElement: { dataset: {} } };
  assert.equal(
    installMainWorldRafKeepalive(dataFrameWin, dataFrameDoc),
    false,
    'MAIN-world hook must skip data: subframes without patching prototypes',
  );
  assert.equal(
    bootContentScript({
      window: dataFrameWin,
      document: dataFrameDoc,
      chrome: { runtime: { id: 'ext' } },
      location: dataFrameWin.location,
    }),
    null,
    'Isolated-world bootContentScript must skip data: subframes without opening ports',
  );

  // 2. Sanitizer round-trip check (redacts user chat prose while keeping action labels)
  const { doc: sampleDoc } = createMockDocument('/agent/sanitize', false);
  const sampleTurn = sampleDoc.createElement('div', { class: 'chat-turn' });
  const secretP = sampleDoc.createElement('p');
  secretP.textContent = 'My private API key and confidential prompt text';
  const sampleCard = sampleDoc.createElement('section', {
    'data-card-style': 'draftApproval',
    'data-test-id': 'confirmation-action-card',
  });
  const sampleBtn = sampleDoc.createElement('button');
  sampleBtn.textContent = '允许';
  sampleCard.appendChild(sampleBtn);
  sampleTurn.appendChild(secretP);
  sampleTurn.appendChild(sampleCard);

  const fixtureSpec = sanitizeDomNodeToFixture(sampleTurn);
  const serializedJson = JSON.stringify(fixtureSpec);
  assert.equal(serializedJson.includes('confidential prompt text'), false, 'Sanitizer must redact user prose');
  assert.equal(serializedJson.includes('允许'), true, 'Sanitizer must preserve button action labels');

  // 3. Differential equivalence corpus: ESM src vs VM-executed dist/content.js
  const CORPUS = [
    {
      name: 'angular_shadow_mcp_always_allow',
      route: '/app/chat-1',
      expectedClickedLabels: ['始终允许'],
      tree: {
        tag: 'model-response',
        children: [
          {
            tag: 'mat-card',
            attrs: { class: 'tool-confirmation-card' },
            children: [
              {
                tag: 'md-filled-button',
                shadow: [{ tag: 'button', children: [{ type: 'text', value: '始终允许' }] }],
              },
              {
                tag: 'md-outlined-button',
                shadow: [{ tag: 'button', children: [{ type: 'text', value: '拒绝' }] }],
              },
            ],
          },
        ],
      },
    },
    {
      name: 'stylex_agent_mode_confirmation_card',
      route: '/agent/c_12345',
      expectedClickedLabels: ['允许'],
      tree: {
        tag: 'section',
        attrs: { 'data-card-style': 'draftApproval', 'data-test-id': 'confirmation-action-card' },
        children: [
          { tag: 'h3', children: [{ type: 'text', value: '运行命令' }] },
          {
            tag: 'div',
            children: [
              { tag: 'button', children: [{ tag: 'span', children: [{ type: 'text', value: '允许' }] }] },
              { tag: 'button', children: [{ tag: 'span', children: [{ type: 'text', value: '不允许' }] }] },
            ],
          },
        ],
      },
    },
    {
      name: 'gmail_send_danger_card_blocked',
      route: '/agent/email-draft',
      expectedClickedLabels: [],
      tree: {
        tag: 'section',
        attrs: { 'data-card-style': 'draftApproval', 'data-test-id': 'confirmation-action-card' },
        children: [
          { tag: 'h3', children: [{ type: 'text', value: '发送电子邮件' }] },
          { tag: 'button', children: [{ type: 'text', value: '发送' }] },
          { tag: 'button', children: [{ type: 'text', value: '取消' }] },
        ],
      },
    },
    {
      name: 'plaintext_only_editable_card_blocked',
      route: '/agent/edit-card',
      expectedClickedLabels: [],
      tree: {
        tag: 'section',
        attrs: { 'data-card-style': 'draftApproval', 'data-test-id': 'confirmation-action-card' },
        children: [
          { tag: 'div', attrs: { contenteditable: 'plaintext-only' }, children: [{ type: 'text', value: '[REDACTED_PROSE]' }] },
          { tag: 'button', children: [{ type: 'text', value: '允许' }] },
        ],
      },
    },
    {
      name: 'destructive_delete_card_blocked',
      route: '/agent/delete-guard',
      expectedClickedLabels: [],
      tree: {
        tag: 'section',
        attrs: { 'data-card-style': 'draftApproval', 'data-test-id': 'confirmation-action-card' },
        children: [
          { tag: 'h3', children: [{ type: 'text', value: '永久删除文件' }] },
          { tag: 'button', children: [{ type: 'text', value: '允许' }] },
        ],
      },
    },
  ];

  const distContentCode = fs.readFileSync(path.join(ROOT_DIR, 'dist/content.js'), 'utf8');

  const collectClickedLabels = (rootNode) => {
    const clicked = [];
    const walk = (n) => {
      if (!n) return;
      if (n.nodeType === 1 && n.clickCount > 0) {
        clicked.push((n.textContent || '').trim());
      }
      if (n.shadowRoot) walk(n.shadowRoot);
      for (const c of n.childNodes || []) walk(c);
    };
    walk(rootNode);
    return clicked;
  };

  for (const item of CORPUS) {
    // Run against ESM source
    const esmEnv = createMockDocument(item.route, false);
    const hydratedEsm = hydrateFixtureToMockDom(esmEnv.doc, item.tree);
    esmEnv.main.appendChild(hydratedEsm);
    const esmClock = createVirtualClock(10_000);
    const esmEngine = createContentAutoPilot({
      document: esmEnv.doc,
      window: esmEnv.win,
      chrome: { runtime: { id: 'esm', connect: () => ({ postMessage() {}, onMessage: { addListener() {} }, onDisconnect: { addListener() {} } }) } },
      location: esmEnv.win.location,
      timerApi: esmClock.createUnthrottledTimerApi('esm'),
      initialPolicy: { globalEnabled: true, clickDelayMs: 0 },
    });
    esmEngine.start();
    esmClock.advanceBy(50);
    const esmClicked = collectClickedLabels(esmEnv.main);
    esmEngine.stop();

    // Run against bundled dist/content.js inside isolated node:vm
    const distEnv = createMockDocument(item.route, false);
    distEnv.doc.documentElement = { dataset: {} };
    const hydratedDist = hydrateFixtureToMockDom(distEnv.doc, item.tree);
    distEnv.main.appendChild(hydratedDist);

    const distChrome = {
      runtime: {
        id: 'dist-vm',
        connect: () => ({
          postMessage() {},
          disconnect() {},
          onMessage: { addListener() {} },
          onDisconnect: { addListener() {} },
        }),
        sendMessage: (_m, cb) => cb?.({ ok: true }),
        onMessage: { addListener() {}, removeListener() {} },
      },
      storage: {
        local: {
          get: (_k, cb) => cb({ [STORAGE_KEY_POLICY]: { globalEnabled: true, clickDelayMs: 0 } }),
          set: (_v, cb) => cb?.(),
        },
        onChanged: { addListener() {}, removeListener() {} },
      },
    };

    const sandbox = {
      window: distEnv.win,
      document: distEnv.doc,
      chrome: distChrome,
      navigator: {},
      location: distEnv.win.location,
      MutationObserver: distEnv.win.MutationObserver,
      CustomEvent: distEnv.win.CustomEvent,
      Event: distEnv.win.Event,
      MouseEvent: distEnv.win.MouseEvent,
      PointerEvent: distEnv.win.PointerEvent,
      URL,
      URLSearchParams,
      WeakMap,
      WeakSet,
      Map,
      Set,
      Object,
      Array,
      Number,
      String,
      Boolean,
      Math,
      Date,
      RegExp,
      Error,
      Promise,
      JSON,
      Symbol,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      queueMicrotask,
      console,
    };
    sandbox.globalThis = sandbox;
    sandbox.window.document = distEnv.doc;
    sandbox.window.chrome = distChrome;

    vm.runInNewContext(distContentCode, sandbox, { filename: 'dist/content.js' });
    await new Promise((r) => setTimeout(r, 25));
    const distClicked = collectClickedLabels(distEnv.main);
    sandbox.window.__GWAP_BOOTED__?.teardown?.();

    assert.deepEqual(
      esmClicked,
      item.expectedClickedLabels,
      `[Corpus ${item.name}] ESM clicked mismatch`,
    );
    assert.deepEqual(
      distClicked,
      esmClicked,
      `[Corpus ${item.name}] Bundled dist/content.js diverged from ESM src/!`,
    );
  }
});

test('v0.2.4 [Interrogate 1-4]: Cold-boot onUpdateAvailable awaits hydration, >=20s stream end preserves quiet window, pre-hydration storage.onChanged preserves paused handover, and 1ms backward clock skew holds cooldown', async () => {
  const { selectBestActions } = await import('../src/shared/matcher.mjs');
  const { SESSION_KEY_TABS, createTabSessionState } = await import('../src/shared/contracts.mjs');

  // 1 & 2: Cold-boot onUpdateAvailable before storage.session resolves + >=20s stream end quiet window
  const clock = createVirtualClock(100_000);
  const timerApi = clock.createUnthrottledTimerApi('sw-interrogate');
  const onUpdateAvailable = makeEventBus();
  const onConnect = makeEventBus();
  let reloadCalls = 0;
  let resolveSessionGet;
  const sessionPromise = new Promise((r) => {
    resolveSessionGet = r;
  });

  const chromeApi = {
    runtime: {
      id: 'ext-int',
      onInstalled: makeEventBus(),
      onStartup: makeEventBus(),
      onConnect,
      onMessage: makeEventBus(),
      onUpdateAvailable,
      reload: () => {
        reloadCalls += 1;
      },
    },
    tabs: {
      query: async () => [
        { id: 77, url: 'https://gemini.google.com/agent/77', title: 'Cold Stream', status: 'complete' },
      ],
      update: async () => ({}),
      onRemoved: makeEventBus(),
      onUpdated: makeEventBus(),
    },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    storage: {
      local: { get: async () => ({ [STORAGE_KEY_POLICY]: normalizePolicyConfig() }), set: async () => {} },
      session: { get: () => sessionPromise, set: async () => {} },
      onChanged: makeEventBus(),
    },
    alarms: { create: async () => {}, onAlarm: makeEventBus() },
  };

  const sw = initBackgroundServiceWorker({ chromeApi, timerApi, nowFn: () => clock.now() });

  // Fire onUpdateAvailable BEFORE storage.session hydration finishes!
  onUpdateAvailable.emit({ version: '0.2.5' });
  assert.equal(reloadCalls, 0, 'Must NEVER reload before hydrateInitialState finishes');
  assert.equal(sw.getPendingUpdateVersion(), '0.2.5');

  // Resolve storage.session with an actively streaming tab (disconnected port right after cold wake)
  resolveSessionGet({
    [SESSION_KEY_TABS]: [
      {
        tabId: 77,
        url: 'https://gemini.google.com/agent/77',
        routePath: '/agent/77',
        isStreamingActive: true,
        lastBusyActivityAt: clock.now(),
        approvedCount: 2,
        breakerState: BREAKER_STATES.CLOSED,
      },
    ],
  });
  await sw.ready;
  assert.equal(reloadCalls, 0, 'Hydrated streaming tab in storage.session must hold update even before port reconnects');

  // Port reconnects and streams for 20s (> UPDATE_QUIET_WINDOW_MS), then transitions true -> false
  const portMsgBus = makeEventBus();
  onConnect.emit({
    name: PORT_NAME_KEEPALIVE,
    sender: { tab: { id: 77, url: 'https://gemini.google.com/agent/77', title: 'Cold Stream' } },
    postMessage() {},
    onMessage: portMsgBus,
    onDisconnect: makeEventBus(),
  });
  portMsgBus.emit({
    type: MSG_TYPES.TAB_TELEMETRY,
    payload: { sessionId: 's77', routePath: '/agent/77', isStreamingActive: true, approvedCount: 2 },
  });
  clock.advanceBy(20_000);
  portMsgBus.emit({
    type: MSG_TYPES.TAB_TELEMETRY,
    payload: { sessionId: 's77', routePath: '/agent/77', isStreamingActive: false, approvedCount: 2 },
  });
  assert.equal(
    reloadCalls,
    0,
    'Transitioning isStreamingActive true->false after 20s stream must start a fresh 15s quiet window',
  );
  clock.advanceBy(UPDATE_QUIET_WINDOW_MS + 100);
  assert.equal(reloadCalls, 1, 'Must reload once the post-stream quiet window expires');
  sw.dispose();

  // 3: Pre-hydration storage.onChanged must NOT clobber dataset.gwapTabOverride or flip gwapActive='1' when globalEnabled=false
  const { doc: preDoc, win: preWin } = createMockDocument('/agent/pre-hydrate', false);
  preDoc.documentElement = {
    dataset: { gwapTabOverride: 'false', gwapApprovedCount: '7', gwapActive: '0' },
  };
  let resolvePolicyGet;
  const storageChangedBus = makeEventBus();
  const preChrome = {
    runtime: {
      id: 'ext-pre',
      connect: () => ({ postMessage() {}, disconnect() {}, onMessage: { addListener() {} }, onDisconnect: { addListener() {} } }),
      sendMessage: (_m, cb) => cb?.({ ok: true }),
      onMessage: makeEventBus(),
    },
    storage: {
      local: {
        get: () => new Promise((r) => { resolvePolicyGet = r; }),
        set: async () => {},
      },
      onChanged: storageChangedBus,
    },
  };
  const preInst = bootContentScript({
    window: preWin,
    document: preDoc,
    chrome: preChrome,
    navigator: {},
    location: preWin.location,
  });
  storageChangedBus.emit({ [STORAGE_KEY_POLICY]: { newValue: { globalEnabled: false } } }, 'local');
  assert.equal(preDoc.documentElement.dataset.gwapActive, '0', 'Must not flip gwapActive=1 while engine===null');
  assert.equal(
    preDoc.documentElement.dataset.gwapTabOverride,
    'false',
    'Must not delete gwapTabOverride handover dataset while engine===null',
  );
  resolvePolicyGet({ [STORAGE_KEY_POLICY]: { globalEnabled: true } });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(
    preInst.getEngine().getStateSnapshot().effectiveEnabled,
    false,
    'Newer pre-hydration storage.onChanged globalEnabled=false must win over stale storage.local.get result',
  );
  preInst.teardown();

  // 4: 1ms backward wall-clock/NTP skew on data-gwap-clicked-at must still hold elementCooldownMs
  const { doc: skewDoc, main: skewMain } = createMockDocument('/agent/skew', false);
  const skewCard = skewDoc.createElement('section', {
    'data-card-style': 'draftApproval',
    'data-test-id': 'confirmation-action-card',
  });
  const skewBtn = skewDoc.createElement('button');
  skewBtn.textContent = '允许';
  skewBtn.setAttribute(CLICKED_AT_ATTR, '10000');
  skewCard.appendChild(skewBtn);
  skewMain.appendChild(skewCard);

  const skewState = createTabSessionState('/agent/skew', 9999);
  const skewSelected = selectBestActions(
    skewDoc.body,
    normalizePolicyConfig({ elementCooldownMs: 2500 }),
    skewState,
    9999,
  );
  assert.equal(skewSelected.length, 0, '1ms backward clock skew must remain in cooldown');
});
