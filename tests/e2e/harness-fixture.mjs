import {
  MSG_TYPES,
  PORT_NAME_KEEPALIVE,
  STORAGE_KEY_POLICY,
  normalizePolicyConfig,
} from '../../src/shared/contracts.mjs';
import { initBackgroundServiceWorker } from '../../src/background/service-worker.mjs';
import { createContentAutoPilot } from '../../src/content/engine.mjs';

export const THROTTLE_THRESHOLD_MS = 400;
export const THROTTLE_DELAY_MS = 30_000;

function cloneMsg(value) {
  if (value === null || typeof value !== 'object') return value;
  return JSON.parse(JSON.stringify(value));
}

function createListenerSet() {
  const listeners = new Set();
  return {
    addListener: (fn) => {
      if (typeof fn === 'function') listeners.add(fn);
    },
    removeListener: (fn) => {
      listeners.delete(fn);
    },
    hasListener: (fn) => listeners.has(fn),
    emit: (...args) => {
      for (const fn of Array.from(listeners)) {
        fn(...args);
      }
    },
    clear: () => listeners.clear(),
    size: () => listeners.size,
  };
}

// --- Minimal W3C-faithful DOM + ShadowRoot + <slot> + MutationObserver ---

export class MockNode {
  constructor(nodeType) {
    this.nodeType = nodeType;
    this.parentNode = null;
    this.parentElement = null;
    this.childNodes = [];
    this.isConnected = true;
    this.ownerDocument = null;
  }

  appendChild(child) {
    if (!child) return child;
    if (child.parentNode) {
      child.parentNode.removeChild(child);
    }
    child.parentNode = this;
    child.parentElement = this.nodeType === 1 ? this : null;
    const propagateDoc = (node, doc) => {
      node.ownerDocument = doc;
      if (node.shadowRoot) propagateDoc(node.shadowRoot, doc);
      for (const c of node.childNodes) propagateDoc(c, doc);
    };
    propagateDoc(child, this.ownerDocument);
    this.childNodes.push(child);
    return child;
  }

  removeChild(child) {
    const idx = this.childNodes.indexOf(child);
    if (idx === -1) return child;
    this.childNodes.splice(idx, 1);
    child.parentNode = null;
    child.parentElement = null;
    return child;
  }

  remove() {
    if (this.parentNode) {
      this.parentNode.removeChild(this);
    }
  }

  contains(target) {
    let cur = target;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode || (cur.nodeType === 11 ? cur.host : null);
    }
    return false;
  }

  get children() {
    return this.childNodes.filter((c) => c.nodeType === 1);
  }

  get textContent() {
    if (this.nodeType === 3) return this.nodeValue || '';
    return this.childNodes.map((c) => c.textContent).join('');
  }

  set textContent(value) {
    this.childNodes = [];
    if (value !== null && value !== undefined && String(value) !== '') {
      const txt = new MockText(String(value));
      this.appendChild(txt);
    }
  }

  getRootNode() {
    let cur = this;
    while (cur.parentNode) cur = cur.parentNode;
    return cur;
  }
}

export class MockText extends MockNode {
  constructor(text) {
    super(3);
    this.nodeValue = String(text);
  }
}

function matchesSimpleSelector(el, sel) {
  const s = sel.trim();
  if (!s) return false;
  if (s === 'button') return el.tagName === 'BUTTON';
  if (s === '[role="button"]') return el.getAttribute('role') === 'button';
  if (s === '[role="dialog"]') return el.getAttribute('role') === 'dialog';
  if (s.startsWith('.')) return el.className.split(/\s+/).includes(s.slice(1));
  if (s.startsWith('#')) return el.id === s.slice(1);

  // Handle tag/attr selectors with chained :not([attr="val"]) pseudo-classes
  const notMatches = [...s.matchAll(/:not\(([^)]+)\)/g)];
  const base = s.replace(/:not\([^)]+\)/g, '').trim();
  if (base) {
    if (base.startsWith('[') && base.endsWith(']')) {
      const inner = base.slice(1, -1);
      const eqIdx = inner.indexOf('=');
      if (eqIdx === -1) {
        if (el.getAttribute(inner) === null) return false;
      } else {
        const attrName = inner.slice(0, eqIdx).trim();
        const attrVal = inner.slice(eqIdx + 1).trim().replace(/^["']|["']$/g, '');
        if (el.getAttribute(attrName) !== attrVal) return false;
      }
    } else if (el.tagName !== base.toUpperCase()) {
      return false;
    }
  }

  for (const m of notMatches) {
    if (matchesSimpleSelector(el, m[1])) return false;
  }
  return true;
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

function queryAll(root, selector) {
  const parts = selector.split(',').map((s) => s.trim());
  const out = [];
  const stack = [...root.children].reverse();
  while (stack.length > 0) {
    const el = stack.pop();
    if (parts.some((p) => matchesSimpleSelector(el, p))) out.push(el);
    for (let i = el.children.length - 1; i >= 0; i--) {
      stack.push(el.children[i]);
    }
  }
  return out;
}

export class MockShadowRoot extends MockNode {
  constructor(host) {
    super(11);
    this.host = host;
    this.ownerDocument = host.ownerDocument;
  }

  querySelector(selector) {
    return queryFirst(this, selector);
  }

  querySelectorAll(selector) {
    return queryAll(this, selector);
  }
}

export class MockElement extends MockNode {
  constructor(tagName, attrs = {}) {
    super(1);
    this.tagName = tagName.toUpperCase();
    this.attrs = new Map();
    this.id = '';
    this.className = '';
    this.disabled = false;
    this.shadowRoot = null;
    this._rect = { left: 120, top: 240, width: 112, height: 40 };
    this._style = {
      display: 'inline-flex',
      visibility: 'visible',
      pointerEvents: 'auto',
      opacity: '1',
    };
    this.events = [];
    this.clickCount = 0;
    this.listeners = new Map();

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

  querySelectorAll(selector) {
    return queryAll(this, selector);
  }

  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
  }

  dispatchEvent(evt) {
    this.events.push(evt);
    const set = this.listeners.get(evt?.type);
    if (set) {
      for (const fn of Array.from(set)) fn(evt);
    }
    return true;
  }

  click() {
    this.clickCount += 1;
    this.dispatchEvent({ type: 'click', target: this });
  }
}

export function createMockDocument(pathname = '/app', hidden = true) {
  const body = new MockElement('body');
  const main = new MockElement('main');
  body.appendChild(main);

  const observerInstances = [];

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

  const doc = {
    body,
    main,
    hidden,
    defaultView: null,
    createElement: (tag, attrs) => {
      const el = new MockElement(tag, attrs);
      el.ownerDocument = doc;
      return el;
    },
    createTextNode: (text) => {
      const txt = new MockText(text);
      txt.ownerDocument = doc;
      return txt;
    },
  };
  body.ownerDocument = doc;
  main.ownerDocument = doc;

  const win = {
    location: { pathname, href: `https://gemini.google.com${pathname}` },
    MutationObserver: MockMutationObserver,
    getComputedStyle: (el) => el?._style || {
      display: 'block',
      visibility: 'visible',
      pointerEvents: 'auto',
      opacity: '1',
    },
    PointerEvent: class MockPointerEvent {
      constructor(type, init = {}) {
        this.type = type;
        Object.assign(this, init);
      }
    },
    MouseEvent: class MockMouseEvent {
      constructor(type, init = {}) {
        this.type = type;
        Object.assign(this, init);
      }
    },
  };
  doc.defaultView = win;

  return { doc, win, body, main, observerInstances };
}

// --- Material Web Shadow DOM & Gemini Card Builders ---

export function createMaterialButton(doc, {
  tag = 'md-filled-button',
  label,
  icon = 'check',
  ariaLabel = null,
  dataTestId = null,
  disabled = false,
  onClick = null,
} = {}) {
  const attrs = {};
  if (ariaLabel) attrs['aria-label'] = ariaLabel;
  if (dataTestId) attrs['data-test-id'] = dataTestId;
  if (disabled) attrs.disabled = '';

  const host = doc.createElement(tag, attrs);

  if (icon) {
    const iconEl = doc.createElement('mat-icon', { class: 'mat-icon', 'aria-hidden': 'true' });
    iconEl.appendChild(doc.createTextNode(icon));
    host.appendChild(iconEl);
  }
  host.appendChild(doc.createTextNode(label));

  const sr = host.attachShadow();
  const innerBtn = doc.createElement('button', { type: 'button' });
  if (disabled) innerBtn.setAttribute('disabled', '');
  const slot = doc.createElement('slot');
  innerBtn.appendChild(slot);
  sr.appendChild(innerBtn);

  if (typeof onClick === 'function') {
    innerBtn.addEventListener('click', (evt) => onClick(evt, host, innerBtn));
    host.addEventListener('click', (evt) => onClick(evt, host, innerBtn));
  }

  return { host, innerBtn, slot };
}

export function createMaterialCard(doc, {
  title = '',
  headingText = '',
  buttons = [],
  tag = 'section',
  attrs = {},
} = {}) {
  const card = doc.createElement(tag, { class: 'confirmation-card tool-confirmation-card', ...attrs });
  if (title || headingText) {
    const header = doc.createElement('div', { class: 'card-title' });
    header.appendChild(doc.createTextNode(title || headingText));
    card.appendChild(header);
  }
  const actionsRow = doc.createElement('div', { class: 'card-actions' });
  const createdButtons = new Map();

  for (const spec of buttons) {
    const btnObj = createMaterialButton(doc, spec);
    actionsRow.appendChild(btnObj.host);
    createdButtons.set(spec.label, btnObj);
  }

  card.appendChild(actionsRow);
  return { card, actionsRow, buttons: createdButtons };
}

export function createModelResponse(doc, messageId, text) {
  const el = doc.createElement('model-response', { 'data-message-id': messageId });
  el.appendChild(doc.createTextNode(text));
  return el;
}

export function createStreamingControls(doc, { stopLabel = '停止生成' } = {}) {
  const wrapper = doc.createElement('div', { class: 'streaming-controls' });
  const stopBtn = doc.createElement('button', {
    'data-test-id': 'stop-button',
    'aria-label': stopLabel,
  });
  stopBtn.appendChild(doc.createTextNode(stopLabel));
  const cursor = doc.createElement('span', { class: 'streaming-cursor' });
  wrapper.appendChild(stopBtn);
  wrapper.appendChild(cursor);
  return { wrapper, stopBtn, cursor };
}

export function createModalDialog(doc, {
  contextText,
  withInput = false,
  buttons = [],
} = {}) {
  const dialog = doc.createElement('div', { role: 'dialog' });
  const textEl = doc.createElement('p');
  textEl.appendChild(doc.createTextNode(contextText));
  dialog.appendChild(textEl);

  let input = null;
  if (withInput) {
    input = doc.createElement('input', { type: 'text', value: 'New chat title' });
    dialog.appendChild(input);
  }

  const createdButtons = new Map();
  for (const spec of buttons) {
    const btnObj = createMaterialButton(doc, spec);
    dialog.appendChild(btnObj.host);
    createdButtons.set(spec.label, btnObj);
  }

  return { dialog, input, buttons: createdButtons };
}

export function createCodeBlockButtonTrap(doc, label = 'Always allow') {
  const codeBlock = doc.createElement('code-block');
  const btn = doc.createElement('button', { type: 'button' });
  btn.appendChild(doc.createTextNode(label));
  codeBlock.appendChild(btn);
  return { codeBlock, btn };
}

export function triggerMutation(tab, target, addedNodes = []) {
  const records = [{ type: 'childList', target, addedNodes }];
  for (const obs of tab.observerInstances) {
    if (obs.disconnected) continue;
    if (obs.targets.some((t) => t === target || (t.contains && t.contains(target)))) {
      obs.trigger(records);
    }
  }
}

// --- Shared Virtual Clock with Background Timer Throttling ---

export function createVirtualClock(initialMs = 1_700_000_000_000) {
  let currentMs = initialMs;
  let nextId = 1;
  const tasks = new Map();

  function schedule(fn, delayMs, owner, throttled = false, rawDelayMs = delayMs) {
    const id = nextId++;
    const safeDelay = Math.max(0, Number(delayMs) || 0);
    tasks.set(id, {
      id,
      fn,
      runAt: currentMs + safeDelay,
      delayMs: safeDelay,
      rawDelayMs,
      throttled,
      owner,
    });
    return id;
  }

  function clear(id) {
    tasks.delete(id);
  }

  function advanceBy(deltaMs) {
    const target = currentMs + Math.max(0, deltaMs);
    let executed = 0;
    while (true) {
      let earliest = null;
      for (const task of tasks.values()) {
        if (task.runAt <= target && (!earliest || task.runAt < earliest.runAt || (task.runAt === earliest.runAt && task.id < earliest.id))) {
          earliest = task;
        }
      }
      if (!earliest) break;
      tasks.delete(earliest.id);
      currentMs = earliest.runAt;
      executed += 1;
      earliest.fn();
    }
    currentMs = target;
    return executed;
  }

  function pendingCount(owner = null) {
    if (!owner) return tasks.size;
    let count = 0;
    for (const task of tasks.values()) {
      if (task.owner === owner) count += 1;
    }
    return count;
  }

  function clearAll() {
    tasks.clear();
  }

  return {
    now: () => currentMs,
    schedule,
    clear,
    advanceBy,
    pendingCount,
    clearAll,
    createUnthrottledTimerApi(owner = 'sw') {
      const intervals = new Map();
      let nextIntId = 900_000;
      return {
        now: () => currentMs,
        setTimeout: (fn, ms = 0) => schedule(fn, ms, owner, false, ms),
        clearTimeout: (id) => clear(id),
        setInterval: (fn, ms = 1500) => {
          const intId = nextIntId++;
          const step = () => {
            if (!intervals.has(intId)) return;
            intervals.set(intId, schedule(step, ms, owner, false, ms));
            fn();
          };
          intervals.set(intId, schedule(step, ms, owner, false, ms));
          return intId;
        },
        clearInterval: (intId) => {
          const tid = intervals.get(intId);
          intervals.delete(intId);
          if (tid !== undefined) clear(tid);
        },
      };
    },
    createThrottledTabTimerApi(owner, isHiddenFn, onThrottled) {
      return {
        now: () => currentMs,
        setTimeout: (fn, ms = 0) => {
          const requestedMs = Math.max(0, Number(ms) || 0);
          const shouldThrottle = Boolean(isHiddenFn()) && requestedMs >= THROTTLE_THRESHOLD_MS;
          const actualMs = shouldThrottle ? THROTTLE_DELAY_MS : requestedMs;
          if (shouldThrottle && typeof onThrottled === 'function') {
            onThrottled({ requestedMs, actualMs, at: currentMs });
          }
          return schedule(fn, actualMs, owner, shouldThrottle, requestedMs);
        },
        clearTimeout: (id) => clear(id),
      };
    },
  };
}

// --- Multi-Tab E2E Harness ---

export function createMultiTabHarness({
  initialPolicy = {},
  initialMs = 1_700_000_000_000,
} = {}) {
  const clock = createVirtualClock(initialMs);
  const swTimerApi = clock.createUnthrottledTimerApi('sw');

  const storageData = new Map();
  storageData.set(STORAGE_KEY_POLICY, normalizePolicyConfig(initialPolicy));

  const storageOnChanged = createListenerSet();
  const runtimeOnConnect = createListenerSet();
  const runtimeOnMessage = createListenerSet();
  const tabsOnRemoved = createListenerSet();
  const alarmsOnAlarm = createListenerSet();

  const badgeHistory = new Map();
  const tabUpdateHistory = [];
  const alarmHistory = [];
  const lockRequests = [];
  const wakeTickHistory = [];
  const scheduleTickHistory = [];

  const storageLocal = {
    async get(keys) {
      if (typeof keys === 'string') {
        return storageData.has(keys) ? { [keys]: cloneMsg(storageData.get(keys)) } : {};
      }
      if (Array.isArray(keys)) {
        const out = {};
        for (const k of keys) {
          if (storageData.has(k)) out[k] = cloneMsg(storageData.get(k));
        }
        return out;
      }
      const out = {};
      for (const [k, v] of storageData.entries()) out[k] = cloneMsg(v);
      return out;
    },
    async set(patch) {
      const changes = {};
      for (const [k, v] of Object.entries(patch || {})) {
        const oldValue = storageData.get(k);
        const newValue = cloneMsg(v);
        storageData.set(k, newValue);
        changes[k] = { oldValue, newValue };
      }
      storageOnChanged.emit(changes, 'local');
    },
    async remove(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      const changes = {};
      for (const k of list) {
        if (storageData.has(k)) {
          changes[k] = { oldValue: storageData.get(k), newValue: undefined };
          storageData.delete(k);
        }
      }
      if (Object.keys(changes).length > 0) {
        storageOnChanged.emit(changes, 'local');
      }
    },
  };

  function getBadge(tabId) {
    return badgeHistory.get(tabId) || { text: '', color: '' };
  }

  const swChrome = {
    storage: {
      local: storageLocal,
      onChanged: storageOnChanged,
    },
    runtime: {
      onConnect: runtimeOnConnect,
      onMessage: runtimeOnMessage,
      sendMessage(msg) {
        let response = undefined;
        runtimeOnMessage.emit(cloneMsg(msg), {}, (res) => {
          response = res;
        });
        return response;
      },
    },
    tabs: {
      async update(tabId, props) {
        tabUpdateHistory.push({ tabId, props: cloneMsg(props), at: clock.now() });
        return { id: tabId, ...props };
      },
      onRemoved: tabsOnRemoved,
    },
    action: {
      setBadgeText({ tabId, text }) {
        const cur = getBadge(tabId);
        badgeHistory.set(tabId, { ...cur, text: String(text ?? '') });
      },
      setBadgeBackgroundColor({ tabId, color }) {
        const cur = getBadge(tabId);
        badgeHistory.set(tabId, { ...cur, color: String(color ?? '') });
      },
    },
    alarms: {
      create(name, info) {
        alarmHistory.push({ name, info: cloneMsg(info), at: clock.now() });
      },
      onAlarm: alarmsOnAlarm,
    },
  };

  const sw = initBackgroundServiceWorker({
    chromeApi: swChrome,
    timerApi: swTimerApi,
  });

  const tabs = new Map();

  function createDuplexPortPair(tabId, url, title, name) {
    const clientMsg = createListenerSet();
    const clientDisc = createListenerSet();
    const swMsg = createListenerSet();
    const swDisc = createListenerSet();
    let closed = false;

    const clientPort = {
      name,
      onMessage: clientMsg,
      onDisconnect: clientDisc,
      postMessage(msg) {
        if (closed) throw new Error('Port disconnected');
        const cloned = cloneMsg(msg);
        if (cloned?.type === MSG_TYPES.SCHEDULE_TICK) {
          scheduleTickHistory.push({ tabId, ...cloned, at: clock.now() });
        }
        swMsg.emit(cloned);
      },
      disconnect() {
        if (closed) return;
        closed = true;
        clientDisc.emit();
        swDisc.emit();
      },
    };

    const swPort = {
      name,
      sender: { tab: { id: tabId, url, title } },
      onMessage: swMsg,
      onDisconnect: swDisc,
      postMessage(msg) {
        if (closed) throw new Error('Port disconnected');
        const cloned = cloneMsg(msg);
        if (cloned?.type === MSG_TYPES.WAKE_TICK) {
          wakeTickHistory.push({ tabId, ...cloned, at: clock.now() });
        }
        clientMsg.emit(cloned);
      },
      disconnect() {
        if (closed) return;
        closed = true;
        swDisc.emit();
        clientDisc.emit();
      },
    };

    return { clientPort, swPort };
  }

  function addTab({
    tabId,
    pathname = `/app/tab-${tabId}`,
    title = `Gemini Tab ${tabId}`,
    hidden = true,
    policy = {},
  } = {}) {
    const url = `https://gemini.google.com${pathname}`;
    const { doc, win, body, main, observerInstances } = createMockDocument(pathname, hidden);
    const throttledEvents = [];
    const owner = `tab-${tabId}`;
    const tabTimerApi = clock.createThrottledTabTimerApi(
      owner,
      () => doc.hidden === true,
      (evt) => throttledEvents.push(evt),
    );

    const tabChrome = {
      storage: {
        local: storageLocal,
        onChanged: storageOnChanged,
      },
      runtime: {
        connect({ name = PORT_NAME_KEEPALIVE } = {}) {
          const { clientPort, swPort } = createDuplexPortPair(tabId, url, title, name);
          runtimeOnConnect.emit(swPort);
          return clientPort;
        },
        sendMessage: swChrome.runtime.sendMessage,
      },
    };

    const tabLocks = [];
    const nav = {
      locks: {
        request(name, cb) {
          lockRequests.push({ tabId, name, at: clock.now() });
          tabLocks.push(name);
          return Promise.resolve().then(() => (typeof cb === 'function' ? cb({ name }) : undefined));
        },
      },
    };

    const mergedPolicy = normalizePolicyConfig({ ...initialPolicy, ...policy });
    const stateHistory = [];
    const engine = createContentAutoPilot({
      document: doc,
      window: win,
      chrome: tabChrome,
      navigator: nav,
      location: win.location,
      timerApi: tabTimerApi,
      initialPolicy: mergedPolicy,
      onStateChange: (snap) => stateHistory.push({ ...snap, at: clock.now() }),
    });

    const tabCtx = {
      tabId,
      url,
      title,
      doc,
      win,
      body,
      main,
      observerInstances,
      engine,
      tabTimerApi,
      throttledEvents,
      tabLocks,
      stateHistory,
      setHidden(nextHidden) {
        doc.hidden = Boolean(nextHidden);
      },
      getBadge: () => getBadge(tabId),
      pendingTimers: () => clock.pendingCount(owner),
    };

    tabs.set(tabId, tabCtx);
    return tabCtx;
  }

  function queryAllTabs() {
    const list = Array.from(tabs.values())
      .sort((a, b) => a.tabId - b.tabId)
      .map((t) => ({ tabId: t.tabId, ...t.engine.getStateSnapshot() }));
    return { ok: true, tabs: list };
  }

  function resetTabBreaker(tabId) {
    return swChrome.runtime.sendMessage({ type: MSG_TYPES.RESET_TAB_BREAKER, tabId });
  }

  function setTabOverride(tabId, enabled) {
    return swChrome.runtime.sendMessage({ type: MSG_TYPES.SET_TAB_OVERRIDE, tabId, enabled });
  }

  function triggerHeartbeatAlarm() {
    alarmsOnAlarm.emit({ name: alarmHistory[0]?.name || 'gwap_sw_heartbeat_v1' });
  }

  function dispose() {
    for (const tab of tabs.values()) {
      tab.engine.stop();
    }
    tabs.clear();
    sw.dispose();
    clock.clearAll();
  }

  return {
    clock,
    sw,
    swChrome,
    tabs,
    addTab,
    getBadge,
    queryAllTabs,
    resetTabBreaker,
    setTabOverride,
    triggerHeartbeatAlarm,
    badgeHistory,
    tabUpdateHistory,
    alarmHistory,
    lockRequests,
    scheduleTickHistory,
    wakeTickHistory,
    dispose,
  };
}
