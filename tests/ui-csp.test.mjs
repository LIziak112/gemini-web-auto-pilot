import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import { BREAKER_STATES, MSG_TYPES, STORAGE_KEY_POLICY } from '../src/shared/contracts.mjs';
import { createInPageHud } from '../src/content/hud.mjs';
import { initPopup } from '../src/popup/popup.mjs';
import { build } from '../scripts/build.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

function createMockElement(tagName) {
  const listeners = new Map();
  const attrs = new Map();
  const el = {
    tagName: String(tagName || 'div').toUpperCase(),
    id: '',
    className: '',
    textContent: '',
    type: '',
    checked: false,
    value: '',
    style: {},
    children: [],
    parentNode: null,
    shadowRoot: null,
    get firstChild() {
      return this.children[0] ?? null;
    },
    appendChild(child) {
      if (!child) return child;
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
    remove() {
      if (this.parentNode) this.parentNode.removeChild(this);
    },
    setAttribute(name, val) {
      attrs.set(name, String(val));
      if (name === 'id') this.id = String(val);
    },
    getAttribute(name) {
      return attrs.get(name) ?? null;
    },
    attachShadow({ mode }) {
      const sr = createMockElement('#shadow-root');
      sr.mode = mode;
      sr.host = this;
      this.shadowRoot = sr;
      return sr;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(evt) {
      const eventObj = evt && typeof evt === 'object' ? evt : { type: String(evt) };
      if (!eventObj.target) eventObj.target = this;
      if (typeof eventObj.preventDefault !== 'function') {
        eventObj.defaultPrevented = false;
        eventObj.preventDefault = () => {
          eventObj.defaultPrevented = true;
        };
      }
      if (typeof eventObj.stopPropagation !== 'function') {
        eventObj.stopPropagation = () => {};
      }
      const handlers = listeners.get(eventObj.type);
      if (handlers) {
        for (const fn of Array.from(handlers)) {
          fn(eventObj);
        }
      }
      return !eventObj.defaultPrevented;
    },
    getBoundingClientRect() {
      const left = Number.parseFloat(this.style.left);
      const top = Number.parseFloat(this.style.top);
      return {
        left: Number.isFinite(left) ? left : 1100,
        top: Number.isFinite(top) ? top : 670,
        width: 160,
        height: 32,
      };
    },
    querySelectorAll(selector) {
      const out = [];
      const walk = (node) => {
        for (const c of node.children || []) {
          if (selector === '*' || (selector.startsWith('.') && c.className.split(/\s+/).includes(selector.slice(1)))) {
            out.push(c);
          }
          walk(c);
        }
      };
      walk(this);
      return out;
    },
  };
  return el;
}

function createMockEnv() {
  const winListeners = new Map();
  const byId = new Map();
  const body = createMockElement('body');
  const doc = {
    body,
    createElement(tag) {
      return createMockElement(tag);
    },
    getElementById(id) {
      return byId.get(id) ?? null;
    },
    registerById(id, el) {
      el.id = id;
      byId.set(id, el);
      return el;
    },
  };
  const win = {
    innerWidth: 1280,
    innerHeight: 720,
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn);
    },
    dispatchEvent(evt) {
      const handlers = winListeners.get(evt.type);
      if (handlers) {
        for (const fn of Array.from(handlers)) {
          fn(evt);
        }
      }
    },
  };
  return { doc, win, body };
}

function collectFilesRecursive(dir) {
  const results = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFilesRecursive(full));
    } else if (entry.isFile()) {
      results.push(full);
    }
  }
  return results;
}

test('HUD: left-click toggles, right-click cycles tier, drag > 4px suppresses click, breaker reset works', () => {
  const { doc, win } = createMockEnv();
  let toggles = 0;
  let cycles = 0;
  let resets = 0;

  const hud = createInPageHud({
    document: doc,
    window: win,
    onToggleEnabled: () => {
      toggles += 1;
    },
    onCycleTier: () => {
      cycles += 1;
    },
    onResetBreaker: () => {
      resets += 1;
    },
  });

  const host = hud.mount();
  assert.equal(host.id, 'gwap-hud-host');
  const pill = host.shadowRoot.children.find((c) => c.className === 'gwap-pill');
  const label = pill.children.find((c) => c.className === 'gwap-label');
  const resetBadge = pill.children.find((c) => c.className === 'gwap-reset');

  // Initial update
  hud.update({
    effectiveEnabled: true,
    approvalTier: 'always',
    approvedCount: 3,
    breakerState: BREAKER_STATES.CLOSED,
    showInPageHud: true,
  });
  assert.equal(label.textContent, '自动推进 [始终] · 3');
  assert.equal(resetBadge.style.display, 'none');

  // Plain left-click (movement < 4px)
  pill.dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 1, clientX: 100, clientY: 100 });
  win.dispatchEvent({ type: 'pointermove', pointerId: 1, clientX: 102, clientY: 101 });
  win.dispatchEvent({ type: 'pointerup', pointerId: 1, clientX: 102, clientY: 101 });
  assert.equal(toggles, 1);
  assert.equal(resets, 0);

  // Drag > 4px suppresses toggle click and clamps within viewport
  pill.dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 2, clientX: 100, clientY: 100 });
  win.dispatchEvent({ type: 'pointermove', pointerId: 2, clientX: 150, clientY: 140 });
  win.dispatchEvent({ type: 'pointerup', pointerId: 2, clientX: 150, clientY: 140 });
  assert.equal(toggles, 1); // unchanged
  assert.equal(host.style.right, 'auto');
  assert.equal(host.style.bottom, 'auto');
  assert.equal(host.style.left, '1120px'); // clamped to 1280 - 160

  // Right-click cycles tier
  const ctxEvt = {
    type: 'contextmenu',
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {},
  };
  pill.dispatchEvent(ctxEvt);
  assert.equal(ctxEvt.defaultPrevented, true);
  assert.equal(cycles, 1);

  // Tripped breaker changes label, shows reset badge, and left-click resets breaker
  hud.update({
    effectiveEnabled: true,
    approvalTier: 'always',
    approvedCount: 3,
    breakerState: BREAKER_STATES.TRIPPED_QUOTA,
    breakerReason: 'quota exceeded',
  });
  assert.equal(label.textContent, '已熔断: 额度上限');
  assert.equal(resetBadge.style.display, 'inline-block');

  pill.dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 3, clientX: 50, clientY: 50 });
  win.dispatchEvent({ type: 'pointerup', pointerId: 3, clientX: 50, clientY: 50 });
  assert.equal(resets, 1);
  assert.equal(toggles, 1);

  // Paused state & showInPageHud = false
  hud.update({
    effectiveEnabled: false,
    breakerState: BREAKER_STATES.CLOSED,
    showInPageHud: false,
  });
  assert.equal(label.textContent, '已暂停 · 3');
  assert.equal(host.style.display, 'none');

  hud.destroy();
  assert.equal(hud.getNodeCount(), 0);
});

test('HUD Perf Gate: mount latency < 5ms and DOM node count <= 15', () => {
  const { doc, win } = createMockEnv();
  const hud = createInPageHud({ document: doc, window: win });
  const t0 = performance.now();
  hud.mount();
  const elapsedMs = performance.now() - t0;
  const nodeCount = hud.getNodeCount();

  assert.ok(elapsedMs < 5, `Expected mount() < 5ms, got ${elapsedMs.toFixed(3)}ms`);
  assert.ok(nodeCount <= 15, `Expected <= 15 nodes, got ${nodeCount}`);
  hud.destroy();
});

test('Popup: renders multi-tab monitor and dispatches SET_TAB_OVERRIDE / RESET_TAB_BREAKER', async () => {
  const { doc } = createMockEnv();
  doc.registerById('globalEnabled', createMockElement('input'));
  doc.registerById('approvalTier', createMockElement('select'));
  doc.registerById('autoAdvanceTask', createMockElement('input'));
  doc.registerById('autoClickContinue', createMockElement('input'));
  doc.registerById('showInPageHud', createMockElement('input'));
  doc.registerById('customAllowLabels', createMockElement('textarea'));
  doc.registerById('refreshTabsBtn', createMockElement('button'));
  const tabsList = doc.registerById('tabsList', createMockElement('div'));

  const sentMessages = [];
  const tabsState = [
    {
      tabId: 101,
      approvedCount: 4,
      breakerState: BREAKER_STATES.CLOSED,
      breakerReason: '',
      tabEnabledOverride: null,
    },
    {
      tabId: 202,
      approvedCount: 1,
      breakerState: BREAKER_STATES.TRIPPED_CAP,
      breakerReason: 'cap reached',
      tabEnabledOverride: false,
    },
  ];

  const chrome = {
    runtime: {
      id: 'test-ext-id',
      sendMessage(msg, cb) {
        sentMessages.push(msg);
        if (msg.type === MSG_TYPES.QUERY_ALL_TABS) {
          cb({ ok: true, tabs: tabsState });
        } else if (msg.type === MSG_TYPES.SET_TAB_OVERRIDE) {
          const target = tabsState.find((t) => t.tabId === msg.tabId);
          if (target) target.tabEnabledOverride = msg.enabled;
          cb({ ok: true });
        } else if (msg.type === MSG_TYPES.RESET_TAB_BREAKER) {
          const target = tabsState.find((t) => t.tabId === msg.tabId);
          if (target) {
            target.breakerState = BREAKER_STATES.CLOSED;
            target.breakerReason = '';
          }
          cb({ ok: true });
        }
      },
    },
    storage: {
      local: {
        get(_keys, cb) {
          cb({ [STORAGE_KEY_POLICY]: { globalEnabled: true, approvalTier: 'session' } });
        },
        set() {},
      },
    },
  };

  const popup = initPopup({ document: doc, chrome });
  await popup.ready;

  assert.equal(tabsList.children.length, 2);
  assert.equal(sentMessages[0].type, MSG_TYPES.QUERY_ALL_TABS);

  // First tab is running -> clicking Pause dispatches SET_TAB_OVERRIDE(101, false)
  const firstRowButtons = tabsList.children[0].querySelectorAll('.btn-sm');
  const pauseBtn = firstRowButtons.find((b) => b.getAttribute('data-action') === 'toggle-tab');
  assert.ok(pauseBtn);
  assert.equal(pauseBtn.textContent, '暂停');
  await pauseBtn.dispatchEvent({ type: 'click' });
  assert.ok(
    sentMessages.some(
      (m) => m.type === MSG_TYPES.SET_TAB_OVERRIDE && m.tabId === 101 && m.enabled === false,
    ),
  );

  // Second tab is tripped -> clicking Reset Breaker dispatches RESET_TAB_BREAKER(202)
  const secondRowButtons = tabsList.children[1].querySelectorAll('.btn-sm');
  const resetBtn = secondRowButtons.find((b) => b.getAttribute('data-action') === 'reset-breaker');
  assert.ok(resetBtn);
  assert.equal(resetBtn.textContent, '重置熔断');
  await resetBtn.dispatchEvent({ type: 'click' });
  assert.ok(
    sentMessages.some((m) => m.type === MSG_TYPES.RESET_TAB_BREAKER && m.tabId === 202),
  );
});

test('Build & CSP Gate: dist/ matches manifest.json, content.js parses via vm.Script, zero unsafe sinks in src/ & dist/', () => {
  const { distDir, files } = build();
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'manifest.json'), 'utf8'));

  // Verify every manifest entry exists in dist/
  assert.ok(fs.existsSync(path.join(ROOT_DIR, manifest.background.service_worker)));
  assert.ok(fs.existsSync(path.join(ROOT_DIR, manifest.action.default_popup)));
  for (const cs of manifest.content_scripts) {
    for (const jsFile of cs.js) {
      assert.ok(fs.existsSync(path.join(ROOT_DIR, jsFile)), `Missing ${jsFile}`);
    }
  }
  assert.ok(files.includes('popup.css'));
  assert.ok(files.includes('popup.js'));

  // Verify dist/content.js is valid classic non-module JS without import/export/node:crypto
  const contentJs = fs.readFileSync(path.join(distDir, 'content.js'), 'utf8');
  assert.doesNotMatch(contentJs, /node:crypto/);
  assert.doesNotMatch(contentJs, /^\s*import\s+/m);
  assert.doesNotMatch(contentJs, /^\s*export\s+/m);
  assert.doesNotThrow(() => new vm.Script(contentJs, { filename: 'dist/content.js' }));

  // Verify dist/service-worker.js & dist/popup.js have no node:crypto
  for (const fileName of ['service-worker.js', 'popup.js']) {
    const code = fs.readFileSync(path.join(distDir, fileName), 'utf8');
    assert.doesNotMatch(code, /node:crypto/, `Found node:crypto in dist/${fileName}`);
  }

  // Strict Trusted-Types CSP scan across ALL src/ and dist/ files
  const forbiddenPatterns = [
    { name: 'innerHTML', re: /\binnerHTML\b/ },
    { name: 'outerHTML', re: /\bouterHTML\b/ },
    { name: 'insertAdjacentHTML', re: /\binsertAdjacentHTML\b/ },
    { name: 'document.write', re: /\bdocument\.write\b/ },
    { name: 'eval(', re: /\beval\s*\(/ },
    { name: 'new Function(', re: /\bnew\s+Function\s*\(/ },
  ];

  const allFiles = [
    ...collectFilesRecursive(path.join(ROOT_DIR, 'src')),
    ...collectFilesRecursive(distDir),
  ];
  for (const filePath of allFiles) {
    const text = fs.readFileSync(filePath, 'utf8');
    for (const pattern of forbiddenPatterns) {
      assert.equal(
        pattern.re.test(text),
        false,
        `Forbidden sink ${pattern.name} found in ${path.relative(ROOT_DIR, filePath)}`,
      );
    }
  }
});
