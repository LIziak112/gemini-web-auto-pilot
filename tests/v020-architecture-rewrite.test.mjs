import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import {
  ACTION_TIERS,
  BREAKER_STATES,
  DEFAULT_POLICY_CONFIG,
  MSG_TYPES,
  PORT_NAME_KEEPALIVE,
  STORAGE_KEY_POLICY,
  createTabSessionState,
} from '../src/shared/contracts.mjs';
import { isElementVisibleAndEnabled } from '../src/shared/dom-walker.mjs';
import { selectBestActions } from '../src/shared/matcher.mjs';
import { collectPageScanSnapshot } from '../src/shared/scan-context.mjs';
import { createContentAutoPilot } from '../src/content/engine.mjs';
import { evaluateCandidateWithBreaker } from '../src/content/circuit-breaker.mjs';
import { installMainWorldRafKeepalive } from '../src/content/raf-keepalive-main.mjs';
import { initBackgroundServiceWorker } from '../src/background/service-worker.mjs';
import { initPopup } from '../src/popup/popup.mjs';
import { analyzeModuleSource, bundleEntry, maskNonCodeRegions } from '../scripts/build.mjs';
import { createDomMutationMonitor } from '../src/content/dom-observer.mjs';
import { createMockDocument } from './e2e/harness-fixture.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

function el(doc, tag, attrs = {}, children = []) {
  const node = doc.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  for (const c of children) {
    node.appendChild(typeof c === 'string' ? doc.createTextNode(c) : c);
  }
  return node;
}

test('v0.2.0 [Arch-1]: Lexical-closure bundler isolates private top-level symbols and dist/content.js executes end-to-end in VM', async () => {
  const contentBundle = fs.readFileSync(path.join(ROOT_DIR, 'dist/content.js'), 'utf8');
  const { doc, win } = createMockDocument('/app/vm-live', false);
  doc.documentElement = { dataset: {} };

  const connectedPorts = [];
  const vmTimers = new Map();
  let nextTid = 1;
  const fakeSetTimeout = (fn, ms) => {
    const id = nextTid++;
    vmTimers.set(id, { fn, ms });
    return id;
  };
  const fakeClearTimeout = (id) => {
    vmTimers.delete(id);
  };

  const chromeMock = {
    runtime: {
      id: 'vm-live-ext',
      connect: ({ name }) => {
        const p = {
          name,
          posted: [],
          postMessage(msg) {
            this.posted.push(msg);
          },
          disconnect() {},
          onMessage: { addListener() {} },
          onDisconnect: { addListener() {} },
        };
        connectedPorts.push(p);
        return p;
      },
      onMessage: { addListener() {}, removeListener() {} },
    },
    storage: {
      local: { get: (_k, cb) => cb?.({}) },
      onChanged: { addListener() {}, removeListener() {} },
    },
  };

  win.chrome = chromeMock;
  win.document = doc;
  win.window = win;
  win.addEventListener = () => {};
  win.removeEventListener = () => {};

  const sandbox = {
    window: win,
    document: doc,
    chrome: chromeMock,
    navigator: {},
    location: win.location,
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
  };
  sandbox.globalThis = sandbox;

  try {
    vm.runInNewContext(contentBundle, sandbox, { filename: 'dist/content.js' });
    await new Promise((r) => setTimeout(r, 10));

    assert.ok(win.__GWAP_BOOTED__, 'Compiled dist/content.js must boot cleanly inside VM');
    assert.equal(connectedPorts.length, 1);
    assert.equal(doc.documentElement.dataset.gwapActive, '1');
  } finally {
    win.__GWAP_BOOTED__?.teardown();
  }

  assert.equal(doc.documentElement.dataset.gwapActive, '0');
  assert.equal(vmTimers.size, 0, 'Teardown must leave 0 active timers in VM');

  const swCode = bundleEntry('src/background/service-worker.mjs', { wrapIife: false });
  assert.ok(swCode.includes('export {'));
});

test('v0.2.0 [Arch-2]: First-principles visibility enforces opacity/pointer-events only in foreground while allowing frozen frame-0 styles in hidden background tabs', () => {
  const { doc: fgDoc, body: fgBody } = createMockDocument('/app/anim-fg', false);
  const fgEnteringBtn = el(fgDoc, 'button', {}, ['Always allow']);
  fgEnteringBtn._style.opacity = '0';
  fgEnteringBtn._style.pointerEvents = 'none';
  fgBody.appendChild(fgEnteringBtn);
  assert.equal(
    isElementVisibleAndEnabled(fgEnteringBtn),
    false,
    'Foreground tab must wait for opacity:0 / pointer-events:none enter animation to finish',
  );

  const { doc: bgDoc, body: bgBody } = createMockDocument('/app/anim-bg', true);
  const bgFrozenBtn = el(bgDoc, 'button', {}, ['Always allow']);
  bgFrozenBtn._style.opacity = '0';
  bgFrozenBtn._style.pointerEvents = 'none';
  bgBody.appendChild(bgFrozenBtn);
  assert.equal(
    isElementVisibleAndEnabled(bgFrozenBtn),
    true,
    'Hidden background tab must unconditionally allow frozen frame-0 opacity:0 / pointer-events:none',
  );

  const bgDisplayNoneBtn = el(bgDoc, 'button', {}, ['Always allow']);
  bgDisplayNoneBtn._style.display = 'none';
  bgBody.appendChild(bgDisplayNoneBtn);
  assert.equal(
    isElementVisibleAndEnabled(bgDisplayNoneBtn),
    false,
    'Hidden background tab must still reject hard display:none elements',
  );
});

test('v0.2.0 [Arch-3]: Prose vs Control-Surface isolation prevents destructive essays from blocking Continue or sibling cards, and prevents translated quotes from tripping TRIPPED_QUOTA', () => {
  const { doc, body, main } = createMockDocument('/app/prose-isolation', false);

  const essayTurn = el(doc, 'model-response', { 'data-message-id': 'turn-sql' }, [
    el(doc, 'div', { class: 'markdown-main-panel' }, [
      el(doc, 'p', {}, [
        'Warning: running DROP DATABASE or permanently delete files will destroy all production records. Are you sure you want to delete old backups first?',
      ]),
    ]),
    el(doc, 'button', {}, ['Continue generating']),
  ]);
  main.appendChild(essayTurn);

  const actions = selectBestActions(
    body,
    DEFAULT_POLICY_CONFIG,
    createTabSessionState('/app/prose-isolation'),
  );
  assert.equal(
    actions.length,
    1,
    'Technical prose discussing deletion must NOT block Continue generating',
  );
  assert.equal(actions[0].label, 'Continue generating');
  essayTurn.remove();

  const translationTurn = el(doc, 'model-response', { 'data-message-id': 'turn-trans' }, [
    el(doc, 'blockquote', {}, ['You have reached your daily usage limit. Please try again later.']),
  ]);
  main.appendChild(translationTurn);
  const tabState = createTabSessionState('/app/prose-isolation', 1000);
  const evalQuoted = evaluateCandidateWithBreaker({
    root: body,
    candidate: { tier: ACTION_TIERS.CONTINUE_STREAM },
    policyConfig: DEFAULT_POLICY_CONFIG,
    tabState,
    nowMs: 5000,
  });
  assert.equal(
    evalQuoted.decision,
    'EXECUTE_NOW',
    'Blockquote translation must NOT false-trip TRIPPED_QUOTA',
  );
  assert.equal(tabState.breakerState, BREAKER_STATES.CLOSED);
  translationTurn.remove();

  const literalQuoteTurn = el(doc, 'model-response', { 'data-message-id': 'turn-quote' }, [
    '“您的配额已用尽，请稍后再试。”',
  ]);
  main.appendChild(literalQuoteTurn);
  const evalLiteralQuote = evaluateCandidateWithBreaker({
    root: body,
    candidate: { tier: ACTION_TIERS.CONTINUE_STREAM },
    policyConfig: DEFAULT_POLICY_CONFIG,
    tabState,
    nowMs: 5000,
  });
  assert.equal(
    evalLiteralQuote.decision,
    'EXECUTE_NOW',
    'Quoted translation literal must NOT false-trip TRIPPED_QUOTA',
  );
  assert.equal(tabState.breakerState, BREAKER_STATES.CLOSED);
});

test('v0.2.0 [Arch-4]: Resuming a single tab while globalEnabled is OFF isolates sibling tabs instead of unpausing all tabs', async () => {
  const localStore = { [STORAGE_KEY_POLICY]: { globalEnabled: false, approvalTier: 'always' } };
  const sessionStore = {};
  const listeners = { onConnect: null, onMessage: null, onStorageChanged: null };

  const chromeApi = {
    runtime: {
      id: 'ext-id',
      onInstalled: { addListener() {}, removeListener() {} },
      onConnect: {
        addListener(fn) {
          listeners.onConnect = fn;
        },
        removeListener() {},
      },
      onMessage: {
        addListener(fn) {
          listeners.onMessage = fn;
        },
        removeListener() {},
      },
      sendMessage: async (msg) =>
        new Promise((resolve) => {
          const isAsync = listeners.onMessage(msg, {}, resolve);
          if (!isAsync) resolve({ ok: true });
        }),
    },
    tabs: {
      onRemoved: { addListener() {}, removeListener() {} },
      query: async () => [
        { id: 101, url: 'https://gemini.google.com/app/1' },
        { id: 102, url: 'https://gemini.google.com/app/2' },
      ],
      update: async () => {},
    },
    storage: {
      onChanged: {
        addListener(fn) {
          listeners.onStorageChanged = fn;
        },
        removeListener() {},
      },
      local: {
        get: async () => ({ ...localStore }),
        set: async (patch) => {
          Object.assign(localStore, patch);
          listeners.onStorageChanged?.(
            { [STORAGE_KEY_POLICY]: { newValue: localStore[STORAGE_KEY_POLICY] } },
            'local',
          );
        },
      },
      session: {
        get: async () => ({ ...sessionStore }),
        set: async (patch) => Object.assign(sessionStore, patch),
      },
    },
    alarms: { onAlarm: { addListener() {}, removeListener() {} }, create: async () => {} },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
  };

  const sw = initBackgroundServiceWorker({ chromeApi });
  await sw.ready;

  const posted101 = [];
  const posted102 = [];
  listeners.onConnect({
    name: PORT_NAME_KEEPALIVE,
    sender: { tab: { id: 101, url: 'https://gemini.google.com/app/1', title: 'Tab 101' } },
    postMessage: (m) => posted101.push(m),
    onMessage: { addListener() {} },
    onDisconnect: { addListener() {} },
  });
  listeners.onConnect({
    name: PORT_NAME_KEEPALIVE,
    sender: { tab: { id: 102, url: 'https://gemini.google.com/app/2', title: 'Tab 102' } },
    postMessage: (m) => posted102.push(m),
    onMessage: { addListener() {} },
    onDisconnect: { addListener() {} },
  });

  await new Promise((resolve) => {
    listeners.onMessage(
      { type: MSG_TYPES.SET_TAB_OVERRIDE, tabId: 101, enabled: null, isolateOthers: true },
      {},
      resolve,
    );
  });

  assert.equal(localStore[STORAGE_KEY_POLICY].globalEnabled, true);
  assert.equal(sw.registry.get(101).tabEnabledOverride, null, 'Target Tab 101 is resumed');
  assert.equal(sw.registry.get(102).tabEnabledOverride, false, 'Sibling Tab 102 MUST stay paused');
  assert.ok(
    posted102.some((m) => m.type === MSG_TYPES.SET_TAB_OVERRIDE && m.enabled === false),
    'Sibling Tab 102 must receive explicit pause command',
  );

  assert.equal(typeof initPopup, 'function');
  sw.dispose();
});

test('v0.2.0 [Arch-5]: MAIN-world rAF fast-paths straight to native rAF when extension is paused (data-gwap-active="0")', () => {
  let nativeCalls = 0;
  const mockDoc = {
    hidden: false,
    documentElement: { dataset: { gwapActive: '0' } },
    addEventListener() {},
  };
  const mockWin = {
    performance: { now: () => 100 },
    setTimeout,
    clearTimeout,
    requestAnimationFrame: () => {
      nativeCalls += 1;
      return 42;
    },
    cancelAnimationFrame() {},
  };

  installMainWorldRafKeepalive(mockWin, mockDoc);
  const handleWhenPaused = mockWin.requestAnimationFrame(() => {});
  assert.equal(nativeCalls, 1);
  assert.equal(
    handleWhenPaused,
    42,
    'Paused extension must return native handle directly with zero wrapper allocation',
  );

  mockDoc.documentElement.dataset.gwapActive = '1';
  assert.equal(
    mockWin.requestAnimationFrame(() => {}),
    42,
    'Foreground tab passes straight to native rAF with zero virtual-ID interception',
  );
  mockDoc.hidden = true;
  const handleWhenHiddenActive = mockWin.requestAnimationFrame(() => {});
  assert.ok(handleWhenHiddenActive >= 0x40000000);
});

test('v0.2.0 [Perf-6]: Single-pass collectPageScanSnapshot, streaming pure-text bypass, and idle WAKE_TICK O(1) short-circuit eliminate redundant DOM walks', () => {
  const { doc, win, body, main, observerInstances } = createMockDocument('/app/perf-gate', true);
  const inputArea = el(doc, 'input-area', { class: 'input-area-container' }, [
    el(doc, 'button', { 'data-test-id': 'stop-button', 'aria-label': 'Stop generating' }),
  ]);
  const alertEl = el(doc, 'div', { role: 'alert' }, ['System warning notice']);
  const resp = el(doc, 'model-response', { 'data-message-id': 'turn-1' }, [
    el(doc, 'p', {}, ['Streaming chunk']),
  ]);
  const cardBtn = el(doc, 'button', {}, ['Always allow']);
  resp.appendChild(cardBtn);
  body.appendChild(inputArea);
  body.appendChild(alertEl);
  main.appendChild(resp);

  // 1. Single-pass snapshot captures streaming, alerts, latestResponseEl, and candidates simultaneously
  const snap = collectPageScanSnapshot(body);
  assert.equal(snap.isStreaming, true);
  assert.equal(snap.alertNodes.length, 1);
  assert.equal(snap.latestResponseEl, resp);
  assert.ok(snap.candidates.includes(cardBtn));
  assert.equal(
    snap.candidates.some((b) => b.getAttribute('data-test-id') === 'stop-button'),
    false,
    'Stop button inside <input-area> must be detected for streaming without entering action candidates',
  );

  // 2. Idle WAKE_TICKs and pure text-token appends do NOT trigger redundant full-DOM scans
  inputArea.remove();
  alertEl.remove();
  cardBtn.remove();

  let portListener = null;
  const timers = new Map();
  let tid = 1;
  let nowMs = 10_000;
  const timerApi = {
    now: () => nowMs,
    setTimeout: (fn, ms) => {
      const id = tid++;
      timers.set(id, { fn, runAt: nowMs + ms });
      return id;
    },
    clearTimeout: (id) => timers.delete(id),
  };

  const engine = createContentAutoPilot({
    document: doc,
    window: win,
    chrome: {
      runtime: {
        id: 'perf-ext',
        connect: () => ({
          postMessage() {},
          disconnect() {},
          onMessage: {
            addListener(fn) {
              portListener = fn;
            },
          },
          onDisconnect: { addListener() {} },
        }),
      },
    },
    navigator: {},
    location: win.location,
    timerApi,
  });

  engine.start();

  let bodyReads = 0;
  const realBody = doc.body;
  Object.defineProperty(doc, 'body', {
    configurable: true,
    get() {
      bodyReads += 1;
      return realBody;
    },
  });

  // 10 WAKE_TICKs execute direct stateless fallback scans (1 scan per pulse, zero microtask amplification)
  for (let i = 0; i < 10; i++) {
    nowMs += 1500;
    portListener({ type: MSG_TYPES.WAKE_TICK });
  }
  assert.equal(bodyReads, 10, 'Each WAKE_TICK performs 1 stateless fallback scan without dirty-flag lockout');

  // 20 streaming mutations at 30ms intervals coalesce via 120ms debounce
  bodyReads = 0;
  const streamPara = resp.children[0];
  for (let i = 0; i < 20; i++) {
    nowMs += 30;
    const tn = doc.createTextNode(` tok_${i}`);
    streamPara.appendChild(tn);
    for (const obs of observerInstances) {
      obs.trigger([{ type: 'childList', target: streamPara, addedNodes: [tn] }]);
    }
    for (const [id, task] of Array.from(timers.entries())) {
      if (task.runAt <= nowMs) {
        timers.delete(id);
        task.fn();
      }
    }
  }
  assert.ok(bodyReads <= 6, `20 streaming mutations over 600ms must coalesce via 120ms debounce (got ${bodyReads})`);

  // Dynamic <span role="button">Allow</span> structural addition IS scanned and clicked!
  let roleBtnClicks = 0;
  const roleBtn = el(doc, 'span', { role: 'button' }, ['Always allow']);
  roleBtn.addEventListener('click', () => {
    roleBtnClicks += 1;
  });
  resp.appendChild(roleBtn);
  for (const obs of observerInstances) {
    obs.trigger([{ type: 'childList', target: resp, addedNodes: [roleBtn] }]);
  }
  nowMs += 150;
  for (const [id, task] of Array.from(timers.entries())) {
    if (task.runAt <= nowMs) {
      timers.delete(id);
      task.fn();
    }
  }
  assert.ok(bodyReads >= 1, 'Interactive element addition must trigger DOM scan');
  assert.equal(roleBtnClicks, 1);

  engine.stop();
});

test('v0.2.0 [Interrogate-7]: Resolves all 7 adversarial interrogate findings (lexer ++/regex, stop-attr hide, cooldown wake, reload badge reset, pointer-events:none, ASCII-quoted quota, and user-query/nested-alert parity)', async () => {
  // 1. Lexer disambiguates postfix `a++ / b` division vs `if (cond) /foo'bar/` and `{ foo(); }\n/re/`
  const divMasked = maskNonCodeRegions('const x = a++ / b + c / d;\nconst z = 1;');
  assert.ok(divMasked.includes('a++ / b + c / d;'), 'Postfix ++ division must not be masked as regex');
  const postBlockParsed = analyzeModuleSource(
    "if (ok) { foo(); }\n/export const fake = 0;/.test(s);\nif (cond) /foo'bar/.test(s);\nexport const real = 1;",
    'lexer-edge.mjs',
  );
  assert.deepEqual(postBlockParsed.exports, [{ local: 'real', exported: 'real' }]);

  // 2. Stop button hidden via style/hidden/class/disabled attributes inside <input-area> wakes monitor
  const { doc, win, body, main } = createMockDocument('/app/interrogate', true);
  let stopWakes = 0;
  let observerInstance = null;
  const monitor = createDomMutationMonitor({
    window: {
      MutationObserver: class {
        constructor(cb) {
          this.cb = cb;
          observerInstance = this;
        }
        observe(_t, opts) {
          this.opts = opts;
        }
        disconnect() {}
      },
    },
    observedShadowRoots: new WeakSet(),
    onStopIndicatorRemoved: () => {
      stopWakes += 1;
    },
  });
  monitor.start(body);
  assert.ok(observerInstance.opts.attributeFilter.includes('style'));
  const inputArea = el(doc, 'input-area', {}, []);
  const stopBtn = el(doc, 'button', { 'data-test-id': 'stop-button' }, ['Stop']);
  inputArea.appendChild(stopBtn);
  body.appendChild(inputArea);
  observerInstance.cb([{ type: 'attributes', attributeName: 'style', target: stopBtn }]);
  assert.equal(stopWakes, 1, 'Attribute hide on Stop button inside <input-area> must fire onStopIndicatorRemoved');
  monitor.stop();
  inputArea.remove();

  // 3. WAKE_TICK re-scans after elementCooldownMs expires on persistent PERMISSION_ALLOW button
  let nowMs = 1000;
  let portListener = null;
  const persistentBtn = el(doc, 'button', {}, ['Always allow']);
  main.appendChild(el(doc, 'div', { class: 'tool-confirmation-card' }, [persistentBtn]));
  const engine = createContentAutoPilot({
    document: doc,
    window: win,
    chrome: {
      runtime: {
        id: 'ext',
        connect: () => ({
          postMessage() {},
          disconnect() {},
          onMessage: {
            addListener(fn) {
              portListener = fn;
            },
          },
          onDisconnect: { addListener() {} },
        }),
      },
    },
    navigator: {},
    location: win.location,
    timerApi: {
      now: () => nowMs,
      setTimeout: () => 1,
      clearTimeout() {},
    },
  });
  engine.start();
  assert.equal(persistentBtn.clickCount, 1);
  nowMs += 3000; // Past 2500ms elementCooldownMs with zero DOM mutations
  portListener({ type: MSG_TYPES.WAKE_TICK });
  assert.equal(persistentBtn.clickCount, 2, 'WAKE_TICK after cooldown expiry must not be permanently short-circuited');
  engine.stop();
  main.childNodes = [];

  // 4. Foreground tab rejects opacity:0 and pointer-events:none, while hidden tab tolerates them and only rejects hard visibility:hidden
  doc.hidden = false;
  const fgTransBtn = el(doc, 'button', {}, ['Always allow']);
  fgTransBtn._style.opacity = '0';
  body.appendChild(fgTransBtn);
  assert.equal(isElementVisibleAndEnabled(fgTransBtn), false);

  const fgPtrNoneBtn = el(doc, 'button', {}, ['Always allow']);
  fgPtrNoneBtn._style.pointerEvents = 'none';
  body.appendChild(fgPtrNoneBtn);
  assert.equal(isElementVisibleAndEnabled(fgPtrNoneBtn), false);
  fgTransBtn.remove();
  fgPtrNoneBtn.remove();
  doc.hidden = true;

  // 5. Genuine English quota error wrapped in ASCII quotes still trips TRIPPED_QUOTA
  const quotedQuotaResp = el(doc, 'model-response', { 'data-message-id': 'q-1' }, [
    '"You have reached your daily limit. Please try again later."',
  ]);
  main.appendChild(quotedQuotaResp);
  const qState = createTabSessionState('/app/interrogate', 1000);
  const qEval = evaluateCandidateWithBreaker({
    root: body,
    candidate: { tier: ACTION_TIERS.PERMISSION_ALLOW },
    policyConfig: DEFAULT_POLICY_CONFIG,
    tabState: qState,
    nowMs: 5000,
  });
  assert.equal(qEval.decision, 'TRIPPED');
  assert.equal(qState.breakerState, BREAKER_STATES.TRIPPED_QUOTA);
  quotedQuotaResp.remove();

  // 6. <user-query> child [data-message-id] never leaks into latestResponseEl, and nested alerts never duplicate
  const uqWithId = el(doc, 'user-query', {}, [
    el(doc, 'div', { 'data-message-id': 'user-msg-1' }, ['Prompt']),
  ]);
  const nestedAlert = el(doc, 'div', { role: 'alert' }, [
    el(doc, 'div', { class: 'error-banner' }, ['Rate limit exceeded']),
  ]);
  main.appendChild(uqWithId);
  body.appendChild(nestedAlert);
  const snap = collectPageScanSnapshot(body);
  assert.equal(snap.latestResponseEl, null);
  assert.equal(snap.alertNodes.length, 1);

  // 7. Full-page reload (new sessionId on TAB_READY) invalidates cached SW badge and re-applies OFF badge
  const badgeCalls = [];
  let swOnConnect = null;
  const sw = initBackgroundServiceWorker({
    chromeApi: {
      runtime: {
        onConnect: {
          addListener(fn) {
            swOnConnect = fn;
          },
          removeListener() {},
        },
        onMessage: { addListener() {}, removeListener() {} },
      },
      storage: {
        local: {
          get(k) {
            return Promise.resolve({ [k]: { globalEnabled: false } });
          },
        },
        onChanged: { addListener() {}, removeListener() {} },
      },
      action: {
        setBadgeText(arg) {
          badgeCalls.push(arg);
          return Promise.resolve();
        },
        setBadgeBackgroundColor: () => Promise.resolve(),
      },
    },
  });
  const makePort = () => {
    let onMsg = null;
    return {
      name: PORT_NAME_KEEPALIVE,
      sender: { tab: { id: 42, url: 'https://gemini.google.com/app/42', title: 'T42' } },
      postMessage() {},
      onMessage: {
        addListener(fn) {
          onMsg = fn;
        },
      },
      onDisconnect: { addListener() {} },
      emit: (m) => onMsg(m),
    };
  };
  await sw.ready;
  const p1 = makePort();
  swOnConnect(p1);
  p1.emit({ type: MSG_TYPES.TAB_READY, payload: { sessionId: 'sess-1', approvedCount: 0 } });
  const countBeforeReload = badgeCalls.length;
  const p2 = makePort();
  swOnConnect(p2);
  p2.emit({ type: MSG_TYPES.TAB_READY, payload: { sessionId: 'sess-2', approvedCount: 0 } });
  assert.ok(badgeCalls.length > countBeforeReload, 'New sessionId on TAB_READY must re-apply badge after page reload');
  sw.dispose();
});
