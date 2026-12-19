import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';

import {
  ACTION_TIERS,
  DEFAULT_POLICY_CONFIG,
  createTabSessionState,
  normalizePolicyConfig,
} from '../src/shared/contracts.mjs';
import {
  detectQuotaOrFatalError,
  isEligibleChatRoute,
  scoreActionLabel,
  selectBestActions,
} from '../src/shared/matcher.mjs';

// Minimal W3C-faithful DOM + ShadowRoot + <slot> fixture builder for Node unit/live/perf tests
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
    this._rect = { width: 88, height: 36 };
    this._style = { display: 'inline-flex', visibility: 'visible', pointerEvents: 'auto', opacity: '1' };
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
}

function matchesSimpleSelector(el, sel) {
  const s = sel.trim();
  if (!s || el.nodeType !== 1) return false;
  if (s === 'button') return el.tagName === 'BUTTON';
  if (s === '[role="button"]') return el.getAttribute('role') === 'button';
  if (s === '.mdc-button__label') return el.className.includes('mdc-button__label');
  if (s === '.mat-mdc-menu-item-text') return el.className.includes('mat-mdc-menu-item-text');
  if (s.startsWith('input:not')) {
    if (el.tagName !== 'INPUT') return false;
    const t = (el.getAttribute('type') || 'text').toLowerCase();
    return t !== 'hidden' && t !== 'checkbox' && t !== 'radio';
  }
  if (s === 'textarea') return el.tagName === 'TEXTAREA';
  if (s === '[contenteditable="true"]') return el.getAttribute('contenteditable') === 'true';
  return false;
}

function queryFirst(root, selectorList) {
  const selectors = selectorList.split(',');
  const stack = [...root.childNodes].reverse();
  while (stack.length > 0) {
    const node = stack.pop();
    if (node.nodeType === 1) {
      for (const sel of selectors) {
        if (matchesSimpleSelector(node, sel)) return node;
      }
      for (let i = node.childNodes.length - 1; i >= 0; i--) {
        stack.push(node.childNodes[i]);
      }
    }
  }
  return null;
}

function h(tag, attrs = {}, children = []) {
  const el = new MockElement(tag, attrs);
  el.ownerDocument = {
    defaultView: {
      getComputedStyle: (target) => target._style,
    },
  };
  for (const child of children) {
    if (typeof child === 'string') {
      el.appendChild(new MockText(child));
    } else if (child) {
      el.appendChild(child);
    }
  }
  return el;
}

function makeMaterialShadowButton(tag, iconLigature, visibleText, attrs = {}) {
  const host = h(tag, attrs, [
    h('mat-icon', { class: 'mat-icon google-symbols' }, [iconLigature]),
    visibleText,
  ]);
  const sr = host.attachShadow();
  const innerBtn = h('button', { class: 'inner-native-btn' }, [h('slot')]);
  sr.appendChild(innerBtn);
  return { host, innerBtn };
}

test('Unit 1: Bilingual permission labels rank strictly according to approvalTier policy', () => {
  const alwaysCfg = normalizePolicyConfig({ approvalTier: 'always' });
  assert.equal(scoreActionLabel('始终允许', alwaysCfg).score, 100);
  assert.equal(scoreActionLabel('Always allow', alwaysCfg).score, 100);
  assert.equal(scoreActionLabel('允许在此对话中使用', alwaysCfg).score, 90);
  assert.equal(scoreActionLabel('Allow for this chat', alwaysCfg).score, 90);
  assert.equal(scoreActionLabel('允许一次', alwaysCfg).score, 80);
  assert.equal(scoreActionLabel('Allow once', alwaysCfg).score, 80);
  assert.equal(scoreActionLabel('Allow', alwaysCfg).score, 75);
  assert.equal(scoreActionLabel('允许 Gemini 访问浏览器', alwaysCfg).tier, ACTION_TIERS.PERMISSION_ALLOW);
  assert.equal(scoreActionLabel('Allow Gemini to run tool', alwaysCfg).tier, ACTION_TIERS.PERMISSION_ALLOW);

  const sessionCfg = normalizePolicyConfig({ approvalTier: 'session' });
  assert.ok(
    scoreActionLabel('Allow for this chat', sessionCfg).score >
      scoreActionLabel('Always allow', sessionCfg).score
  );
});

test('Unit 2: Bilingual Task Mode & Agent continuation labels classify into accurate tiers', () => {
  const cfg = DEFAULT_POLICY_CONFIG;
  for (const label of ['开始任务', '继续任务', '开始研究', 'Start task', 'Continue task', 'Resume task', 'Start research']) {
    const res = scoreActionLabel(label, cfg);
    assert.ok(res, `Expected match for ${label}`);
    assert.equal(res.tier, ACTION_TIERS.TASK_ADVANCE);
    assert.equal(res.score, 65);
  }
  for (const label of ['确认并继续', 'Acknowledge & continue', 'Confirm action', 'Proceed']) {
    const res = scoreActionLabel(label, cfg);
    assert.ok(res, `Expected match for ${label}`);
    assert.equal(res.tier, ACTION_TIERS.TASK_ADVANCE);
    assert.equal(res.score, 55);
  }
  for (const label of ['继续', 'Continue', '↪ Yes', '↪ 是']) {
    const res = scoreActionLabel(label, cfg);
    assert.ok(res, `Expected match for ${label}`);
    assert.equal(res.tier, ACTION_TIERS.CONTINUE_STREAM);
    assert.equal(res.score, 50);
  }
});

test('Unit 3: Hard blacklist blocks Take Over, Don\'t Allow, Deny, Stop, Cancel, Edit Plan in CN & EN', () => {
  const traps = [
    '不允许',
    '拒绝',
    '取消',
    '删除',
    '停止',
    '暂停',
    '接管',
    '接管任务',
    '修改方案',
    '撤销',
    '断开连接',
    "Don't allow",
    'Do not allow',
    'Never allow',
    'Disallow',
    'Deny',
    'Cancel',
    'Delete',
    'Stop',
    'Pause',
    'Take over',
    'Take over task',
    'Edit plan',
    'Revoke',
  ];
  for (const trap of traps) {
    assert.equal(scoreActionLabel(trap, DEFAULT_POLICY_CONFIG), null, `Trap "${trap}" must return null`);
  }
});

test('Unit 4: Route guard & quota error detector enforce expected boundaries', () => {
  assert.equal(isEligibleChatRoute('/app'), true);
  assert.equal(isEligibleChatRoute('/app/8f3a1b2c9d'), true);
  assert.equal(isEligibleChatRoute('/u/1/app/abc'), true);
  assert.equal(isEligibleChatRoute('/gems/edit'), false);
  assert.equal(isEligibleChatRoute('/settings'), false);
  assert.equal(isEligibleChatRoute('/extensions'), false);
  assert.equal(isEligibleChatRoute('/u/0/saved-info'), false);

  assert.ok(detectQuotaOrFatalError("You've reached your limit for Gemini 4."));
  assert.ok(detectQuotaOrFatalError('您的配额已用尽，请稍后再试'));
  assert.equal(detectQuotaOrFatalError('All unit tests passed with 0 errors.'), null);
});

test('Live Scenario 1: English Agent MCP Card with Material ShadowRoot + <slot> + mat-icon ligatures picks Always allow & pierces inner button', () => {
  const dontAllow = makeMaterialShadowButton('md-text-button', 'close', "Don't allow");
  const allowOnce = makeMaterialShadowButton('md-outlined-button', 'check', 'Allow once');
  const allowChat = makeMaterialShadowButton('md-tonal-button', 'chat', 'Allow for this chat');
  const alwaysAllow = makeMaterialShadowButton('md-filled-button', 'done_all', 'Always allow');

  const card = h('div', { class: 'tool-confirmation-card' }, [
    h('p', {}, ['local-shell-mcp wants to run test suite']),
    dontAllow.host,
    allowOnce.host,
    allowChat.host,
    alwaysAllow.host,
  ]);
  const page = h('main', { role: 'main' }, [h('model-response', {}, [card])]);
  const tabState = createTabSessionState('/app/agent-session-1');

  const decisions = selectBestActions(page, DEFAULT_POLICY_CONFIG, tabState);
  assert.equal(decisions.length, 1);
  assert.equal(decisions[0].label, 'Always allow');
  assert.equal(decisions[0].button, alwaysAllow.host);
  assert.equal(decisions[0].clickTarget, alwaysAllow.innerBtn);
});

test('Live Scenario 2: Chinese Task Mode & Auto-Browse simultaneous cards ignore Take Over, code blocks, sidebar, and destructive modals', () => {
  // Card A: Chinese Task Mode plan confirmation with "修改方案" vs "开始任务"
  const editPlanBtn = makeMaterialShadowButton('md-outlined-button', 'edit', '修改方案');
  const startTaskBtn = makeMaterialShadowButton('md-filled-button', 'play_arrow', '开始任务');
  const taskCard = h('model-response', { 'data-message-id': 'msg-1' }, [
    h('div', { class: 'confirmation-card' }, [editPlanBtn.host, startTaskBtn.host]),
  ]);

  // Card B: Auto-browse control bar with "接管任务" vs "暂停" vs "继续任务"
  const takeOverBtn = makeMaterialShadowButton('md-tonal-button', 'pan_tool', '接管任务');
  const pauseBtn = makeMaterialShadowButton('md-text-button', 'pause', '暂停');
  const resumeBtn = makeMaterialShadowButton('md-filled-button', 'play_circle', '继续任务');
  const agentCard = h('model-response', { 'data-message-id': 'msg-2' }, [
    takeOverBtn.host,
    pauseBtn.host,
    resumeBtn.host,
  ]);

  // Trap C: Code block containing a fake <button>Always allow</button>
  const codeBlockTrap = h('code-block', {}, [
    h('pre', {}, [h('button', {}, ['Always allow'])]),
  ]);

  // Trap D: Sidebar conversation titled "允许"
  const sidebarTrap = h('mat-sidenav', {}, [
    h('button', {}, ['始终允许']),
  ]);

  // Trap E: Destructive Delete Chat dialog containing "确认"
  const deleteDialogTrap = h('div', { role: 'dialog' }, [
    h('p', {}, ['确定要删除此对话吗？永久删除后无法恢复。']),
    h('button', {}, ['取消']),
    h('button', {}, ['确认并继续']),
  ]);

  // Trap F: Rename Chat dialog with editable <input> and "确认并继续"
  const renameDialogTrap = h('div', { role: 'dialog' }, [
    h('input', { type: 'text', value: 'My Chat' }),
    h('button', {}, ['确认并继续']),
  ]);

  const body = h('div', {}, [
    sidebarTrap,
    h('main', {}, [taskCard, agentCard, codeBlockTrap]),
    deleteDialogTrap,
    renameDialogTrap,
  ]);

  const tabState = createTabSessionState('/app/cn-task-2');
  const decisions = selectBestActions(body, DEFAULT_POLICY_CONFIG, tabState);

  assert.equal(decisions.length, 2);
  const labels = decisions.map((d) => d.label).sort();
  assert.deepEqual(labels, ['开始任务', '继续任务']);
});

test('Live Scenario 3: Stale historical nodes & element cooldown isolate clicks cleanly per tab', () => {
  const staleBtn = h('button', {}, ['Always allow']);
  const freshBtn = h('button', {}, ['Allow for this chat']);
  const main = h('main', {}, [
    h('model-response', { 'data-message-id': 'old-turn' }, [staleBtn]),
    h('model-response', { 'data-message-id': 'new-turn' }, [freshBtn]),
  ]);

  const tabA = createTabSessionState('/app/tab-a', 1000);
  const tabB = createTabSessionState('/app/tab-b', 1000);
  tabA.initialHistoricalNodes.add(staleBtn);

  // Tab A skips staleBtn and selects freshBtn
  const resA1 = selectBestActions(main, DEFAULT_POLICY_CONFIG, tabA, 1000);
  assert.equal(resA1.length, 1);
  assert.equal(resA1[0].label, 'Allow for this chat');

  // Put freshBtn on cooldown ONLY in Tab A; Tab B state remains completely unaffected
  tabA.clickedCooldownMap.set(freshBtn, 1000);
  const resA2 = selectBestActions(main, DEFAULT_POLICY_CONFIG, tabA, 2000);
  assert.equal(resA2.length, 0);

  const resB = selectBestActions(main, DEFAULT_POLICY_CONFIG, tabB, 2000);
  assert.equal(resB.length, 2);
});

test('Perf Gate: 20,000 DOM nodes + 50 nested ShadowRoots full scan P95 latency stays strictly < 12ms', () => {
  // Construct realistic heavy 100-turn conversation tree (~20,200 nodes + 50 ShadowRoots)
  const main = h('main', { role: 'main' });

  // 4,000 nodes inside excluded code blocks & sidebar (verifies early subtree pruning)
  const sidebar = h('mat-sidenav');
  for (let i = 0; i < 500; i++) {
    sidebar.appendChild(h('div', {}, [h('button', {}, [`Chat ${i}`])]));
  }

  for (let turn = 0; turn < 100; turn++) {
    const resp = h('model-response', { 'data-message-id': `turn-${turn}` });
    for (let p = 0; p < 60; p++) {
      resp.appendChild(h('p', {}, [`Paragraph ${turn}-${p} streaming response text content.`]));
    }
    const code = h('code-block');
    for (let c = 0; c < 40; c++) {
      code.appendChild(h('span', {}, [`const x_${c} = ${c};`]));
    }
    resp.appendChild(code);

    if (turn % 2 === 0) {
      // 50 nested ShadowRoot custom widgets across the conversation
      const widget = h('custom-tool-trace');
      const sr = widget.attachShadow();
      sr.appendChild(h('div', {}, [h('span', {}, ['Tool trace completed'])]));
      resp.appendChild(widget);
    }
    main.appendChild(resp);
  }

  // Active Agent permission card at the bottom of the 20,000-node tree
  const targetBtn = makeMaterialShadowButton('md-filled-button', 'check_circle', 'Always allow');
  const denyBtn = makeMaterialShadowButton('md-text-button', 'cancel', "Don't allow");
  main.appendChild(
    h('model-response', { 'data-message-id': 'active-turn' }, [
      h('div', { class: 'tool-confirmation-card' }, [denyBtn.host, targetBtn.host]),
    ])
  );

  const root = h('div', {}, [sidebar, main]);
  const tabState = createTabSessionState('/app/heavy-chat');

  // Warmup 5 iterations
  for (let w = 0; w < 5; w++) {
    selectBestActions(root, DEFAULT_POLICY_CONFIG, tabState, 10_000 + w * 5000);
  }

  const samples = [];
  for (let iter = 0; iter < 100; iter++) {
    const t0 = performance.now();
    const found = selectBestActions(root, DEFAULT_POLICY_CONFIG, tabState, 50_000 + iter * 5000);
    const elapsed = performance.now() - t0;
    assert.equal(found.length, 1);
    assert.equal(found[0].label, 'Always allow');
    samples.push(elapsed);
  }

  samples.sort((a, b) => a - b);
  const p50 = samples[Math.floor(samples.length * 0.5)];
  const p95 = samples[Math.floor(samples.length * 0.95)];
  console.log(`[PR-1 Perf] 20k-node + 50-ShadowRoot scan: P50=${p50.toFixed(2)}ms, P95=${p95.toFixed(2)}ms (gate < 12ms)`);
  assert.ok(p95 < 12, `Expected P95 < 12ms, got ${p95.toFixed(2)}ms`);
});
