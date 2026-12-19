import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

import {
  ACTION_TIERS,
  BREAKER_STATES,
  MSG_TYPES,
  PORT_NAME_KEEPALIVE,
  PORT_ROTATE_INTERVAL_MS,
  createTabSessionState,
  normalizePolicyConfig,
} from '../src/shared/contracts.mjs';
import {
  computeTextFingerprint,
  evaluateCandidateWithBreaker,
  extractLatestResponseText,
  isStreamingIndicatorPresent,
  resetTabBreaker,
} from '../src/content/circuit-breaker.mjs';
import { dispatchHumanClickSequence } from '../src/content/click-dispatcher.mjs';
import { createContentAutoPilot } from '../src/content/engine.mjs';

// --- Minimal W3C-faithful DOM + ShadowRoot + MutationObserver + FakeTimer helpers ---

class MockNode {
  constructor(nodeType) {
    this.nodeType = nodeType;
    this.parentNode = null;
    this.parentElement = null;
    this.childNodes = [];
    this.isConnected = true;
    this.ownerDocument = null;
  }

  appendChild(child) {
    child.parentNode = this;
    child.parentElement = this.nodeType === 1 ? this : null;
    child.ownerDocument = this.ownerDocument;
    this.childNodes.push(child);
    return child;
  }

  get children() {
    return this.childNodes.filter((c) => c.nodeType === 1);
  }

  get textContent() {
    if (this.nodeType === 3) return this.nodeValue || '';
    return this.childNodes.map((c) => c.textContent).join('');
  }

  getRootNode() {
    let cur = this;
    while (cur.parentNode) cur = cur.parentNode;
    return cur;
  }
}

class MockText extends MockNode {
  constructor(text) {
    super(3);
    this.nodeValue = String(text);
  }
}

class MockShadowRoot extends MockNode {
  constructor(host) {
    super(11);
    this.host = host;
    this.ownerDocument = host.ownerDocument;
  }

  querySelector(selector) {
    return queryFirst(this, selector);
  }
}

class MockElement extends MockNode {
  constructor(tagName, attrs = {}) {
    super(1);
    this.tagName = tagName.toUpperCase();
    this.attrs = new Map();
    this.id = '';
    this.className = '';
    this.disabled = false;
    this.shadowRoot = null;
    this._rect = { left: 100, top: 200, width: 80, height: 40 };
    this._style = { display: 'inline-flex', visibility: 'visible', pointerEvents: 'auto', opacity: '1' };
    this.events = [];
    this.clickCount = 0;
    for (const [k, v] of Object.entries(attrs)) {
      this.setAttribute(k, v);
    }
  }

  setAttribute(name, val) {
    const str = String(val);
    this.attrs.set(name, str);
    if (name === 'id') this.id = str;
    if (name === 'class') this.className = str;
    if (name === 'disabled') this.disabled = true;
  }

  removeAttribute(name) {
    this.attrs.delete(name);
    if (name === 'disabled') this.disabled = false;
  }

  getAttribute(name) {
    return this.attrs.has(name) ? this.attrs.get(name) : null;
  }

  attachShadow() {
    this.shadowRoot = new MockShadowRoot(this);
    return this.shadowRoot;
  }

  assignedNodes() {
    if (this.tagName !== 'SLOT') return [];
    const root = this.getRootNode();
    return root && root.host ? root.host.childNodes : [];
  }

  getBoundingClientRect() {
    return this._rect;
  }

  querySelector(selector) {
    return queryFirst(this, selector);
  }

  dispatchEvent(evt) {
    this.events.push(evt);
    return true;
  }

  click() {
    this.clickCount += 1;
    this.events.push({ type: 'click' });
  }
}

function matchesSimpleSelector(el, sel) {
  const s = sel.trim();
  if (!s) return false;
  if (s === 'button') return el.tagName === 'BUTTON';
  if (s === '[role="button"]') return el.getAttribute('role') === 'button';
  if (s.startsWith('.')) return el.className.split(/\s+/).includes(s.slice(1));
  return el.tagName === s.toUpperCase();
}

function queryFirst(root, selector) {
  const parts = selector.split(',').map((s) => s.trim());
  const stack = [...root.children].reverse();
  while (stack.length > 0) {
    const el = stack.pop();
    if (parts.some((p) => matchesSimpleSelector(el, p))) return el;
    for (let i = el.children.length - 1; i >= 0; i--) {
      stack.push(el.children[i]);
    }
  }
  return null;
}

function createFakeTimerApi(initialMs = 1_000_000) {
  let currentMs = initialMs;
  let nextId = 1;
  const tasks = new Map();

  return {
    now: () => currentMs,
    setTimeout: (fn, ms = 0) => {
      const id = nextId++;
      tasks.set(id, { fn, runAt: currentMs + Math.max(0, ms) });
      return id;
    },
    clearTimeout: (id) => {
      tasks.delete(id);
    },
    advanceBy: (deltaMs) => {
      const target = currentMs + deltaMs;
      while (true) {
        let earliestId = null;
        let earliestRunAt = Infinity;
        for (const [id, task] of tasks.entries()) {
          if (task.runAt <= target && task.runAt < earliestRunAt) {
            earliestRunAt = task.runAt;
            earliestId = id;
          }
        }
        if (earliestId === null) break;
        const task = tasks.get(earliestId);
        tasks.delete(earliestId);
        currentMs = task.runAt;
        task.fn();
      }
      currentMs = target;
    },
    pendingCount: () => tasks.size,
  };
}

function createMockEnv({ pathname = '/app/chat-1', hidden = false, initialMs = 1_000_000 } = {}) {
  const timerApi = createFakeTimerApi(initialMs);
  const observerInstances = [];
  const sentMessages = [];
  const portListeners = [];
  const lockNames = [];
  let connectCount = 0;

  class MockMutationObserver {
    constructor(cb) {
      this.cb = cb;
      this.targets = [];
      this.disconnected = false;
      observerInstances.push(this);
    }
    observe(target) {
      this.targets.push(target);
    }
    disconnect() {
      this.disconnected = true;
    }
    trigger(records) {
      if (!this.disconnected) this.cb(records);
    }
  }

  const body = new MockElement('body');
  const main = new MockElement('main');
  body.appendChild(main);

  const doc = {
    body,
    hidden,
    defaultView: null,
  };
  body.ownerDocument = doc;
  main.ownerDocument = doc;

  const win = {
    location: { pathname },
    MutationObserver: MockMutationObserver,
    getComputedStyle: (el) => el._style,
  };
  doc.defaultView = win;

  const chrome = {
    runtime: {
      id: 'mock-ext-id',
      connect: ({ name }) => {
        connectCount += 1;
        assert.equal(name, PORT_NAME_KEEPALIVE);
        return {
          postMessage: (msg) => sentMessages.push(msg),
          disconnect: () => {},
          onMessage: {
            addListener: (fn) => portListeners.push(fn),
          },
          onDisconnect: {
            addListener: () => {},
          },
        };
      },
    },
  };

  const nav = {
    locks: {
      request: (name, cb) => {
        lockNames.push(name);
        cb();
        return Promise.resolve();
      },
    },
  };

  const emitPortMessage = (msg) => {
    for (const fn of portListeners) fn(msg);
  };

  const notifyMutation = (target, addedNodes = []) => {
    for (const obs of observerInstances) {
      if (obs.targets.includes(target) || obs.targets.includes(body)) {
        obs.trigger([{ target, addedNodes }]);
      }
    }
  };

  return {
    document: doc,
    window: win,
    chrome,
    navigator: nav,
    location: win.location,
    timerApi,
    body,
    main,
    sentMessages,
    lockNames,
    getConnectCount: () => connectCount,
    getObserverCount: () => observerInstances.length,
    emitPortMessage,
    notifyMutation,
  };
}

function makeButton(tag, labelText, attrs = {}) {
  const btn = new MockElement(tag, attrs);
  btn.appendChild(new MockText(labelText));
  return btn;
}

function makeModelResponse(text, msgId = 'msg-1') {
  const resp = new MockElement('model-response', { 'data-message-id': msgId });
  resp.appendChild(new MockText(text));
  return resp;
}

function makeNestedMaterialButton(tag, labelText) {
  const host = new MockElement(tag);
  const slotHost = host.attachShadow();
  const innerBtn = new MockElement('button');
  const slot = new MockElement('slot');
  innerBtn.appendChild(slot);
  slotHost.appendChild(innerBtn);
  host.appendChild(new MockText(labelText));
  return { host, innerBtn };
}

// --- UNIT TESTS ---

test('Unit: dispatchHumanClickSequence fires 5-event sequence with center coords and respects guards', () => {
  const timerApi = createFakeTimerApi();
  const target = new MockElement('button');
  target._rect = { left: 100, top: 200, width: 80, height: 40 };
  const source = makeButton('md-filled-button', 'Always allow');
  let dispatchedInfo = null;

  dispatchHumanClickSequence(target, source, {
    delayMs: 180,
    timerApi,
    win: {},
    onDispatched: (info) => {
      dispatchedInfo = info;
    },
  });

  // Not fired before delay
  timerApi.advanceBy(179);
  assert.equal(target.events.length, 0);
  assert.equal(target.clickCount, 0);

  // Fires at 180ms
  timerApi.advanceBy(1);
  assert.deepEqual(
    target.events.map((e) => e.type),
    ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']
  );
  assert.equal(target.events[0].clientX, 140);
  assert.equal(target.events[0].clientY, 220);
  assert.equal(target.clickCount, 1);
  assert.equal(dispatchedInfo.clickTarget, target);
  assert.equal(dispatchedInfo.sourceButton, source);

  // Guard: disconnected sourceButton aborts
  const disconnectedBtn = new MockElement('button');
  disconnectedBtn.isConnected = false;
  const target2 = new MockElement('button');
  dispatchHumanClickSequence(target2, disconnectedBtn, { delayMs: 0, timerApi, win: {} });
  timerApi.advanceBy(1);
  assert.equal(target2.events.length, 0);
});

test('Unit: restored-tab historical Continue/Yes chips are ignored while active Always allow remains eligible', () => {
  const env = createMockEnv();
  const resp = makeModelResponse('Old truncated answer');
  const oldContinue = makeButton('button', 'Continue');
  const oldYes = makeButton('button', '↪ Yes');
  const activeAllow = makeButton('button', 'Always allow');

  resp.appendChild(oldContinue);
  resp.appendChild(oldYes);
  const dialog = new MockElement('mat-mdc-dialog-container', { role: 'dialog' });
  dialog.appendChild(activeAllow);
  env.main.appendChild(resp);
  env.body.appendChild(dialog);

  const engine = createContentAutoPilot({
    document: env.document,
    window: env.window,
    chrome: env.chrome,
    navigator: env.navigator,
    location: env.location,
    timerApi: env.timerApi,
  });

  engine.start();
  env.timerApi.advanceBy(2000);

  assert.equal(oldContinue.clickCount, 0);
  assert.equal(oldYes.clickCount, 0);
  assert.equal(activeAllow.clickCount, 1);
  assert.equal(engine.getStateSnapshot().approvedCount, 1);
  assert.equal(env.lockNames.length, 1);
  assert.ok(env.lockNames[0].startsWith('gwap-keepalive-'));

  engine.stop();
});

test('Unit: streaming settle deferral (< 1800ms requests SCHEDULE_TICK, >= 1800ms clicks Continue)', () => {
  const env = createMockEnv();
  const engine = createContentAutoPilot({
    document: env.document,
    window: env.window,
    chrome: env.chrome,
    navigator: env.navigator,
    location: env.location,
    timerApi: env.timerApi,
  });
  engine.start();

  const resp = makeModelResponse('Partial response chunk 1');
  const contBtn = makeButton('button', 'Continue');
  resp.appendChild(contBtn);
  env.main.appendChild(resp);
  env.notifyMutation(env.main, [resp]);

  // Trigger debounced scan at +120ms (< 1800ms settle window)
  env.timerApi.advanceBy(120);
  assert.equal(contBtn.clickCount, 0);
  const scheduleMsg = env.sentMessages.find((m) => m.type === MSG_TYPES.SCHEDULE_TICK);
  assert.ok(scheduleMsg, 'Expected SCHEDULE_TICK sent over SW Port');

  // Advance past settle window + click delay
  env.timerApi.advanceBy(2000);
  assert.equal(contBtn.clickCount, 1);
  assert.equal(engine.getStateSnapshot().consecutiveContinues, 1);

  engine.stop();
});

test('Unit: stagnant fingerprint trips TRIPPED_STAGNANT and quota banner trips TRIPPED_QUOTA', () => {
  const policy = normalizePolicyConfig();

  // Stagnant fingerprint
  const body1 = new MockElement('body');
  const resp1 = makeModelResponse('Exact same text repeated');
  body1.appendChild(resp1);
  const tab1 = createTabSessionState('/app', 1000);
  const fp = computeTextFingerprint('Exact same text repeated');
  tab1.consecutiveContinues = 1;
  tab1.lastResponseFingerprint = fp;

  const evalStagnant = evaluateCandidateWithBreaker({
    root: body1,
    candidate: { tier: ACTION_TIERS.CONTINUE_STREAM },
    policyConfig: policy,
    tabState: tab1,
    nowMs: 5000,
  });
  assert.equal(evalStagnant.decision, 'TRIPPED');
  assert.equal(evalStagnant.state, BREAKER_STATES.TRIPPED_STAGNANT);
  assert.equal(tab1.breakerState, BREAKER_STATES.TRIPPED_STAGNANT);

  resetTabBreaker(tab1);
  assert.equal(tab1.breakerState, BREAKER_STATES.CLOSED);
  assert.equal(tab1.consecutiveContinues, 0);

  // Quota banner
  const body2 = new MockElement('body');
  const resp2 = makeModelResponse('Error: You have reached your limit for today. Try again later.');
  body2.appendChild(resp2);
  const tab2 = createTabSessionState('/app', 1000);

  const evalQuota = evaluateCandidateWithBreaker({
    root: body2,
    candidate: { tier: ACTION_TIERS.PERMISSION_ALLOW },
    policyConfig: policy,
    tabState: tab2,
    nowMs: 5000,
  });
  assert.equal(evalQuota.decision, 'TRIPPED');
  assert.equal(evalQuota.state, BREAKER_STATES.TRIPPED_QUOTA);
  assert.equal(tab2.breakerState, BREAKER_STATES.TRIPPED_QUOTA);
  assert.equal(extractLatestResponseText(body2), 'Error: You have reached your limit for today. Try again later.');

  // Visible stop button vs hidden stop button
  body1.ownerDocument = { defaultView: { getComputedStyle: (el) => el._style } };
  const stopBtn = new MockElement('button', { 'aria-label': 'Stop generating' });
  body1.appendChild(stopBtn);
  assert.equal(isStreamingIndicatorPresent(body1), true);
  stopBtn._style.display = 'none';
  assert.equal(isStreamingIndicatorPresent(body1), false);
});

test('Unit: two concurrent tab instances isolate TRIPPED_QUOTA from healthy tab', () => {
  const env1 = createMockEnv({ pathname: '/app/tab-1' });
  const env2 = createMockEnv({ pathname: '/app/tab-2' });

  const tab1 = createContentAutoPilot({
    document: env1.document,
    window: env1.window,
    chrome: env1.chrome,
    navigator: env1.navigator,
    location: env1.location,
    timerApi: env1.timerApi,
  });
  const tab2 = createContentAutoPilot({
    document: env2.document,
    window: env2.window,
    chrome: env2.chrome,
    navigator: env2.navigator,
    location: env2.location,
    timerApi: env2.timerApi,
  });

  tab1.start();
  tab2.start();

  // Tab 1 hits quota error
  const quotaResp = makeModelResponse('Sorry, quota exceeded. Please try again later.');
  const tab1Allow = makeButton('button', 'Always allow');
  quotaResp.appendChild(tab1Allow);
  env1.main.appendChild(quotaResp);
  env1.notifyMutation(env1.main, [quotaResp]);
  env1.timerApi.advanceBy(500);

  // Tab 2 gets normal Always allow
  const okResp = makeModelResponse('Running tool...');
  const tab2Allow = makeButton('button', 'Always allow');
  okResp.appendChild(tab2Allow);
  env2.main.appendChild(okResp);
  env2.notifyMutation(env2.main, [okResp]);
  env2.timerApi.advanceBy(500);

  assert.equal(tab1.getStateSnapshot().breakerState, BREAKER_STATES.TRIPPED_QUOTA);
  assert.equal(tab1Allow.clickCount, 0);
  assert.equal(tab2.getStateSnapshot().breakerState, BREAKER_STATES.CLOSED);
  assert.equal(tab2Allow.clickCount, 1);

  // Verify 240s port rotation on healthy tab
  assert.equal(env2.getConnectCount(), 1);
  env2.timerApi.advanceBy(PORT_ROTATE_INTERVAL_MS);
  assert.equal(env2.getConnectCount(), 2);

  tab1.stop();
  tab2.stop();
});

test('Unit: content modules obey CSP Trusted Types (no innerHTML/outerHTML/insertAdjacentHTML/eval)', () => {
  const contentDir = path.resolve(process.cwd(), 'src/content');
  const files = fs.readdirSync(contentDir).filter((f) => f.endsWith('.mjs'));
  assert.equal(files.length, 4);
  for (const file of files) {
    const src = fs.readFileSync(path.join(contentDir, file), 'utf8');
    assert.ok(!/\binnerHTML\b/.test(src), `${file} must not use innerHTML`);
    assert.ok(!/\bouterHTML\b/.test(src), `${file} must not use outerHTML`);
    assert.ok(!/\binsertAdjacentHTML\b/.test(src), `${file} must not use insertAdjacentHTML`);
    assert.ok(!/\beval\s*\(/.test(src), `${file} must not use eval()`);
  }
});

// --- LIVE SURFACE TEST ---

test('Live Surface: hidden background tab handles nested @material/web ShadowRoot EN/ZH cards and WAKE_TICK', () => {
  const env = createMockEnv({ hidden: true });
  const engine = createContentAutoPilot({
    document: env.document,
    window: env.window,
    chrome: env.chrome,
    navigator: env.navigator,
    location: env.location,
    timerApi: env.timerApi,
  });
  engine.start();

  // Dynamically insert nested ShadowRoot cards while hidden
  const cardEn = new MockElement('div', { class: 'tool-confirmation-card' });
  const enBtn = makeNestedMaterialButton('md-filled-button', 'Always allow');
  cardEn.appendChild(enBtn.host);

  const cardZh = new MockElement('div', { class: 'confirmation-card' });
  const zhBtn = makeNestedMaterialButton('md-tonal-button', '开始任务');
  cardZh.appendChild(zhBtn.host);

  env.main.appendChild(cardEn);
  env.main.appendChild(cardZh);
  env.notifyMutation(env.main, [cardEn, cardZh]);

  // Permission & Task Advance execute immediately without 1.8s settle wait
  env.timerApi.advanceBy(350);
  assert.equal(enBtn.innerBtn.clickCount, 1);
  assert.equal(zhBtn.innerBtn.clickCount, 1);

  // Now insert a Chinese continue button and settle via SW WAKE_TICK
  const respZh = makeModelResponse('长输出被截断，等待继续...');
  const contZh = makeButton('button', '继续');
  respZh.appendChild(contZh);
  env.main.appendChild(respZh);
  env.notifyMutation(env.main, [respZh]);

  // Wait > 1800ms in hidden tab and trigger SW WAKE_TICK
  env.timerApi.advanceBy(1900);
  env.emitPortMessage({ type: MSG_TYPES.WAKE_TICK });
  env.timerApi.advanceBy(250);

  assert.equal(contZh.clickCount, 1);
  assert.equal(engine.getStateSnapshot().approvedCount, 3);

  engine.stop();
});

// --- PERF GATE TEST ---

test('Perf Gate: 50 DOM mutations at 20ms intervals over 1s coalesce to <= 15 scans and < 16ms per scan', () => {
  const env = createMockEnv();
  const engine = createContentAutoPilot({
    document: env.document,
    window: env.window,
    chrome: env.chrome,
    navigator: env.navigator,
    location: env.location,
    timerApi: env.timerApi,
  });

  // Track HUD mutation immunity too
  const hudHost = new MockElement('div', { id: 'gwap-hud-host' });
  env.body.appendChild(hudHost);

  const resp = makeModelResponse('Streaming ');
  env.main.appendChild(resp);
  engine.start();

  // Spy on scan triggers via observer callback count + timing
  let maxCallbackMs = 0;
  let telemetryCount = 0;
  const origScan = engine.scanNow;
  assert.equal(typeof origScan, 'function');

  // Count how many times debounce actually fires by counting telemetry or wrapping document.body access
  let bodyAccesses = 0;
  const realBody = env.document.body;
  Object.defineProperty(env.document, 'body', {
    configurable: true,
    get() {
      bodyAccesses += 1;
      return realBody;
    },
  });

  for (let i = 0; i < 50; i++) {
    const t0 = performance.now();
    resp.appendChild(new MockText(`tok${i} `));
    env.notifyMutation(resp, []);
    // Also inject HUD mutation that must be ignored
    env.notifyMutation(hudHost, []);
    env.timerApi.advanceBy(20);
    const dt = performance.now() - t0;
    if (dt > maxCallbackMs) maxCallbackMs = dt;
  }
  // Flush final pending debounce
  env.timerApi.advanceBy(200);

  // Each scanNow reads document.body once
  telemetryCount = bodyAccesses;
  assert.ok(telemetryCount <= 15, `Expected <= 15 coalesced scans, got ${telemetryCount}`);
  assert.ok(maxCallbackMs < 16, `Expected < 16ms per callback, got ${maxCallbackMs.toFixed(2)}ms`);

  engine.stop();
});
