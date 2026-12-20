import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MSG_TYPES,
  PORT_NAME_KEEPALIVE,
  normalizePolicyConfig,
} from '../src/shared/contracts.mjs';
import { isEligibleChatRoute } from '../src/shared/rules.mjs';
import { selectBestActions } from '../src/shared/matcher.mjs';
import { createContentAutoPilot } from '../src/content/engine.mjs';
import { createInPageHud } from '../src/content/hud.mjs';
import { bootContentScript } from '../src/content/index.mjs';
import { initBackgroundServiceWorker } from '../src/background/service-worker.mjs';
import { createMockDocument, createVirtualClock } from './e2e/harness-fixture.mjs';

const DEFAULT_POLICY = normalizePolicyConfig();

function buildRealAgentModeConfirmationCard(doc, {
  titleText = '运行命令',
  primaryLabel = '允许',
  secondaryLabel = '不允许',
  cardStyle = 'draftApproval',
  commandCode = 'python3 - << \'EOF\'\nimport urllib.request\nEOF',
  cwdText = 'Cwd: /working_dir/c_96c87de4896aaf5f',
} = {}) {
  const section = doc.createElement('section', {
    'data-card-style': cardStyle,
    'data-compact': 'true',
    'data-test-id': 'confirmation-action-card',
    class: 'x9f619 xeuugli x11fr0bk xew6rm6 xlro2ad x5agskx xng3xce xc342km',
    'data-ve-uid': '8dwnyfqc77y',
    jslog: '387327;track:impression',
  });

  const outerCol = doc.createElement('div', { class: 'x9f619 x78zum5 xdt5ytf' });
  const headerWrap = doc.createElement('div', { class: 'x9f619 x78zum5 x6s0dn4' });
  const h3 = doc.createElement('h3', { tabindex: '-1', class: 'x1717udv x1ghz6dp' });
  h3.textContent = titleText;
  headerWrap.appendChild(h3);

  const bodyCol = doc.createElement('div', { class: 'x9f619 x78zum5 xdt5ytf' });
  const confBody = doc.createElement('div', {
    'data-test-id': 'confirmation-body',
    class: 'x9f619 xb3r6kr',
  });
  const unsafeP = doc.createElement('p', { dir: 'ltr', class: 'x1717udv' });
  unsafeP.textContent = 'This action has been flagged as potentially unsafe.';
  confBody.appendChild(unsafeP);

  const collapsed = doc.createElement('div', {
    'data-test-id': 'confirmation-collapsed-details',
    class: 'x9f619 x78zum5 xdt5ytf',
  });
  const detailItem = doc.createElement('div', {
    'data-test-id': 'confirmation-detail-item',
    class: 'x9f619 x78zum5',
  });
  const cmdTitle = doc.createElement('span', { class: 'x1ghz6dp' });
  cmdTitle.textContent = '命令';
  const pre = doc.createElement('pre', { dir: 'ltr', class: 'x9f619' });
  const code = doc.createElement('code', { class: 'x9f619' });
  code.textContent = commandCode;
  pre.appendChild(code);
  const ul = doc.createElement('ul', { dir: 'ltr', class: 'x9f619' });
  const li = doc.createElement('li', { class: 'x9f619' });
  const cwdSpan = doc.createElement('span', { dir: 'ltr', class: 'x1717udv' });
  cwdSpan.textContent = cwdText;
  li.appendChild(cwdSpan);
  ul.appendChild(li);
  detailItem.appendChild(cmdTitle);
  detailItem.appendChild(pre);
  detailItem.appendChild(ul);
  collapsed.appendChild(detailItem);

  const disclaimer = doc.createElement('div', {
    'data-test-id': 'confirmation-inner-disclaimer',
    class: 'x9f619',
  });
  const discP = doc.createElement('p', { dir: 'ltr', class: 'x1717udv' });
  discP.textContent = '请审核你认为可能敏感的操作和信息。';
  const riskLink = doc.createElement('a', {
    href: 'https://support.google.com/gemini?p=lm_agent_risks&hl=zh-Hans',
    target: '_blank',
    class: 'x1ghz6dp',
  });
  riskLink.textContent = '了解相关风险';
  discP.appendChild(riskLink);
  disclaimer.appendChild(discP);

  bodyCol.appendChild(confBody);
  bodyCol.appendChild(collapsed);
  bodyCol.appendChild(disclaimer);

  const buttonsRow = doc.createElement('div', {
    'data-test-id': 'confirmation-buttons-row',
    class: 'x9f619 x78zum5',
  });
  const buttonsInner = doc.createElement('div', { class: 'x9f619 x78zum5' });

  const secondaryBtn = doc.createElement('button', {
    type: 'button',
    'data-test-id': 'confirmation-secondary-button-0',
    class: 'x1717udv x1n2onr6',
  });
  const secondarySpan = doc.createElement('span', { class: 'x1ghz6dp' });
  secondarySpan.textContent = secondaryLabel;
  secondaryBtn.appendChild(secondarySpan);

  const primaryBtn = doc.createElement('button', {
    type: 'button',
    'data-test-id': 'confirmation-primary-button-0',
    class: 'x1717udv x1n2onr6',
  });
  const primarySpan = doc.createElement('span', { class: 'x1ghz6dp' });
  primarySpan.textContent = primaryLabel;
  primaryBtn.appendChild(primarySpan);

  buttonsInner.appendChild(secondaryBtn);
  buttonsInner.appendChild(primaryBtn);
  buttonsRow.appendChild(buttonsInner);

  outerCol.appendChild(headerWrap);
  outerCol.appendChild(bodyCol);
  outerCol.appendChild(buttonsRow);
  section.appendChild(outerCol);

  return { section, primaryBtn, secondaryBtn, primarySpan };
}

test('v0.2.3 [Repro-1]: Gemini Agent Mode routes (/agent/*, /dm/*, /tasks/*, /u/0/agent/*) are eligible while settings/customize/gems remain blocked and HUD reflects non-chat routes honestly', () => {
  for (const agentRoute of [
    '/agent',
    '/agent/c_96c87de4896aaf5f',
    '/u/0/agent/c_96c87de4896aaf5f',
    '/dm',
    '/dm/c_96c87de4896aaf5f',
    '/tasks/run-1',
    '/your-gemini',
  ]) {
    assert.equal(isEligibleChatRoute(agentRoute), true, `Agent route ${agentRoute} must be eligible`);
  }

  for (const adminRoute of [
    '/gems',
    '/gems/edit',
    '/settings',
    '/app/settings',
    '/u/0/app/settings',
    '/extensions',
    '/customize/connectors',
    '/u/0/customize/connectors',
    '/saved-info',
    '/faq',
    '/policies',
  ]) {
    assert.equal(isEligibleChatRoute(adminRoute), false, `Admin/settings route ${adminRoute} must stay blocked`);
  }

  const { doc, win } = createMockDocument('/customize/connectors', false);
  const hud = createInPageHud({ document: doc, window: win });
  const host = hud.mount();
  hud.update({ effectiveEnabled: true, approvalTier: 'always', routePath: '/customize/connectors', approvedCount: 0 });
  const pill = host.shadowRoot.querySelector('.gwap-pill');
  assert.equal(pill.getAttribute('data-state'), 'paused', 'HUD must not show running green dot on disallowed /customize/connectors route');
  hud.destroy();
});

test('v0.2.3 [Repro-2]: React + StyleX Agent Mode <section data-test-id="confirmation-action-card"> auto-clicks without requiring legacy Angular <main>/<model-response>/<mat-card>', () => {
  const { doc } = createMockDocument('/agent/c_96c87de4896aaf5f', false);
  // Strip legacy <main class="chat-container"> and mount pure React + StyleX div tree
  doc.body.childNodes.length = 0;
  const reactRoot = doc.createElement('div', { id: 'root', class: 'x9f619 x78zum5 xdt5ytf' });
  const agentStream = doc.createElement('div', { class: 'x9f619 x1iyjqo2' });
  const { section, primaryBtn, secondaryBtn } = buildRealAgentModeConfirmationCard(doc);
  agentStream.appendChild(section);
  reactRoot.appendChild(agentStream);
  doc.body.appendChild(reactRoot);

  const actions = selectBestActions(
    doc.body,
    DEFAULT_POLICY,
    { routePath: '/app/stylex-no-main' },
    Date.now(),
  );
  assert.equal(actions.length, 1, 'Must select primary Allow button inside StyleX confirmation-action-card without <main>');
  assert.equal(actions[0].button, primaryBtn);
  assert.notEqual(actions[0].button, secondaryBtn);

  // Safety invariant: Gmail draftApproval card whose primary button is "发送" / "Send" MUST still NOT auto-click
  doc.body.childNodes.length = 0;
  const emailRoot = doc.createElement('div', { id: 'root', class: 'x9f619' });
  const emailCard = buildRealAgentModeConfirmationCard(doc, {
    titleText: '发送电子邮件',
    primaryLabel: '发送',
    secondaryLabel: '取消',
    cardStyle: 'draftApproval',
  });
  emailRoot.appendChild(emailCard.section);
  doc.body.appendChild(emailRoot);
  const emailActions = selectBestActions(
    doc.body,
    DEFAULT_POLICY,
    { routePath: '/agent/c_96c87de4896aaf5f' },
    Date.now(),
  );
  assert.equal(emailActions.length, 0, 'Email Send button inside draftApproval card must never be auto-clicked');
});

test('v0.2.3 [Repro-3]: StyleX confirmation-action-card inside an Agent role="dialog" drawer with sibling contenteditable composer and destructive AI prose still clicks cleanly while blocking genuine destructive cards', () => {
  const { doc, main } = createMockDocument('/app/agent-drawer', false);
  const agentDrawer = doc.createElement('div', { role: 'dialog', class: 'x9f619 x78zum5' });

  // Sibling AI prose in StyleX (no <message-content> tag!) discussing file deletion
  const aiProse = doc.createElement('div', { 'data-message-id': 'msg-1', class: 'x9f619' });
  const proseP = doc.createElement('p', { class: 'x1717udv' });
  proseP.textContent = '注意：不要随便删除此对话或覆盖现有本地文件。';
  aiProse.appendChild(proseP);

  const { section, primaryBtn } = buildRealAgentModeConfirmationCard(doc);
  aiProse.appendChild(section);

  // Sibling StyleX chat composer (no <input-area> or <rich-textarea> tag!)
  const stylexComposer = doc.createElement('div', {
    contenteditable: 'true',
    role: 'textbox',
    class: 'x9f619 x1iyjqo2',
  });
  stylexComposer.textContent = '继续追问...';

  agentDrawer.appendChild(aiProse);
  agentDrawer.appendChild(stylexComposer);
  main.appendChild(agentDrawer);

  const actions = selectBestActions(
    doc.body,
    DEFAULT_POLICY,
    { routePath: '/app/agent-drawer' },
    Date.now(),
  );
  assert.equal(
    actions.length,
    1,
    'Semantic confirmation-action-card must isolate its control surface from sibling StyleX composer and prose',
  );
  assert.equal(actions[0].button, primaryBtn);

  // Conversely, if the confirmation card ITSELF asks to delete a file/conversation, it MUST still be blocked!
  section.remove();
  const destructiveCard = buildRealAgentModeConfirmationCard(doc, {
    titleText: '永久删除所有对话记录',
    primaryLabel: '允许',
  });
  aiProse.appendChild(destructiveCard.section);
  const blockedActions = selectBestActions(
    doc.body,
    DEFAULT_POLICY,
    { routePath: '/app/agent-drawer' },
    Date.now(),
  );
  assert.equal(blockedActions.length, 0, 'Destructive confirmation-action-card must still be blocked');
});

test('v0.2.3 [Repro-4]: React late <span>允许</span> insertion or characterData mutation inside an existing <button> triggers structural scan and auto-clicks', () => {
  const clock = createVirtualClock(10_000);
  const { doc, win, main, observerInstances } = createMockDocument('/app/late-span', false);

  const engine = createContentAutoPilot({
    document: doc,
    window: win,
    chrome: {
      runtime: {
        id: 'ext-v023',
        connect: () => ({
          postMessage() {},
          disconnect() {},
          onMessage: { addListener() {} },
          onDisconnect: { addListener() {} },
        }),
        onMessage: { addListener() {}, removeListener() {} },
      },
      storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener() {}, removeListener() {} } },
    },
    navigator: {},
    location: win.location,
    timerApi: clock.createUnthrottledTimerApi('late-span'),
  });
  engine.start();

  // Mount card with empty <button> first (skeleton state)
  const { section, primaryBtn } = buildRealAgentModeConfirmationCard(doc, { primaryLabel: '' });
  primaryBtn.childNodes.length = 0;
  main.appendChild(section);
  for (const obs of observerInstances) {
    obs.cb([{ type: 'childList', target: main, addedNodes: [section], removedNodes: [] }]);
  }
  clock.advanceBy(400);
  assert.equal(primaryBtn.clickCount, 0);

  // Now React inserts <span>允许</span> inside the existing <button>
  const lateSpan = doc.createElement('span', { class: 'x1ghz6dp' });
  lateSpan.textContent = '允许';
  primaryBtn.appendChild(lateSpan);
  for (const obs of observerInstances) {
    obs.cb([{ type: 'childList', target: primaryBtn, addedNodes: [lateSpan], removedNodes: [] }]);
  }

  clock.advanceBy(400);
  assert.equal(
    primaryBtn.clickCount,
    1,
    'Adding <span>允许</span> inside an existing <button> must NOT be ignored as pure prose',
  );
  engine.stop();
});

test('v0.2.3 [Repro-5]: Subframe (iframe frameId > 0) does not mount duplicate HUD or clobber top-frame TabRegistry port, and aggregates approvedCount to top-frame HUD', async () => {
  // 1. Subframe bootContentScript skips HUD mount when win !== win.top
  const { doc: subDoc, win: subWin } = createMockDocument('/agent/iframe-inner', false);
  subWin.top = {}; // simulate child iframe (win !== win.top)
  subDoc.addEventListener = () => {};
  subDoc.removeEventListener = () => {};
  subWin.addEventListener = () => {};
  subWin.removeEventListener = () => {};

  const subBoot = bootContentScript({
    window: subWin,
    document: subDoc,
    location: subWin.location,
    navigator: {},
    chrome: {
      runtime: {
        id: 'ext-v023',
        connect: () => ({
          postMessage() {},
          disconnect() {},
          onMessage: { addListener() {} },
          onDisconnect: { addListener() {} },
        }),
        onMessage: { addListener() {}, removeListener() {} },
      },
      storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener() {}, removeListener() {} } },
    },
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(
    subDoc.body.childNodes.some((n) => n.id === 'gwap-hud-host'),
    false,
    'Child iframe must NOT mount a duplicate #gwap-hud-host floating pill',
  );
  subBoot.teardown();

  // 2. Service Worker preserves top-frame port/URL/title when subframe (frameId: 12) connects and aggregates approvedCount
  const connectListeners = new Set();
  const topPosted = [];
  const subPosted = [];
  const sw = initBackgroundServiceWorker({
    chromeApi: {
      runtime: {
        onConnect: { addListener: (fn) => connectListeners.add(fn), removeListener: (fn) => connectListeners.delete(fn) },
        onMessage: { addListener() {}, removeListener() {} },
      },
      tabs: { onRemoved: { addListener() {}, removeListener() {} }, update: async () => ({}) },
      action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
      alarms: { create() {}, onAlarm: { addListener() {}, removeListener() {} } },
    },
  });
  await sw.ready;

  const topMsgListeners = new Set();
  const topPort = {
    name: PORT_NAME_KEEPALIVE,
    sender: { frameId: 0, tab: { id: 77, url: 'https://gemini.google.com/app/main-chat', title: 'Top Gemini Chat' } },
    postMessage: (m) => topPosted.push(m),
    onMessage: { addListener: (fn) => topMsgListeners.add(fn) },
    onDisconnect: { addListener() {} },
  };
  const subMsgListeners = new Set();
  const subPort = {
    name: PORT_NAME_KEEPALIVE,
    sender: { frameId: 12, tab: { id: 77, url: 'https://gemini.google.com/agent/frame-inner', title: 'Iframe' } },
    postMessage: (m) => subPosted.push(m),
    onMessage: { addListener: (fn) => subMsgListeners.add(fn) },
    onDisconnect: { addListener() {} },
  };

  for (const fn of connectListeners) fn(topPort);
  for (const fn of topMsgListeners) {
    fn({ type: MSG_TYPES.TAB_READY, payload: { sessionId: 'top-sess', routePath: '/app/main-chat', approvedCount: 1 } });
  }

  for (const fn of connectListeners) fn(subPort);
  for (const fn of subMsgListeners) {
    fn({ type: MSG_TYPES.TAB_READY, payload: { sessionId: 'sub-sess', routePath: '/agent/frame-inner', approvedCount: 0 } });
  }

  const snapAfterSubConnect = sw.registry.get(77);
  assert.equal(snapAfterSubConnect.port, topPort, 'Subframe port must NOT overwrite top-frame port');
  assert.equal(snapAfterSubConnect.url, 'https://gemini.google.com/app/main-chat', 'Subframe must NOT clobber top-frame URL');
  assert.equal(snapAfterSubConnect.approvedCount, 1, 'Subframe initial 0 count must NOT zero out top-frame approvedCount');

  // Now subframe approves 1 confirmation card inside the Agent iframe!
  for (const fn of subMsgListeners) {
    fn({ type: MSG_TYPES.TAB_TELEMETRY, payload: { sessionId: 'sub-sess', approvedCount: 1 } });
  }
  assert.equal(sw.registry.get(77).approvedCount, 2, 'Total tab approvedCount must sum top-frame (1) + subframe (1) = 2');
  assert.ok(
    topPosted.some((m) => m.type === MSG_TYPES.SYNC_APPROVED_COUNT && m.approvedCount === 2),
    'Service Worker must notify top-frame port of aggregated approvedCount so HUD updates immediately',
  );

  sw.dispose();
});


test('v0.2.3 [Interrogate-1]: isEligibleChatRoute blocks query/hash-suffixed disallowed routes and protocol-relative // paths', () => {
  assert.equal(isEligibleChatRoute('/settings?tab=privacy'), false);
  assert.equal(isEligibleChatRoute('/settings#section'), false);
  assert.equal(isEligibleChatRoute('/u/0/customize?ref=1'), false);
  assert.equal(isEligibleChatRoute('//evil.com/app'), false);
  assert.equal(isEligibleChatRoute('/agent/c_96c87de4896aaf5f?hl=zh-CN'), true);
});

test('v0.2.3 [Interrogate-2]: hasEditableTextInputsDeep blocks contenteditable="plaintext-only" inside confirmation-action-card', () => {
  const { doc } = createMockDocument('/agent/plaintext-ce', false);
  doc.body.childNodes.length = 0;
  const root = doc.createElement('div', { id: 'root' });
  const { section } = buildRealAgentModeConfirmationCard(doc);
  const inlineEditor = doc.createElement('div', { contenteditable: 'plaintext-only' });
  inlineEditor.textContent = 'editable command override';
  section.appendChild(inlineEditor);
  root.appendChild(section);
  doc.body.appendChild(root);

  const actions = selectBestActions(doc.body, DEFAULT_POLICY, { routePath: '/agent/plaintext-ce' }, Date.now());
  assert.equal(actions.length, 0, 'Card containing contenteditable="plaintext-only" must never be auto-clicked');
});

test('v0.2.3 [Interrogate-3]: Subframe 240s port rotation is idempotent by sessionId (zero double-counting), and top-frame reload/route-change clears stale subframe counts', async () => {
  const connectListeners = new Set();
  const topPosted = [];
  const sw = initBackgroundServiceWorker({
    chromeApi: {
      runtime: {
        onConnect: { addListener: (fn) => connectListeners.add(fn), removeListener: (fn) => connectListeners.delete(fn) },
        onMessage: { addListener() {}, removeListener() {} },
      },
      tabs: { onRemoved: { addListener() {}, removeListener() {} }, update: async () => ({}) },
      action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
      alarms: { create() {}, onAlarm: { addListener() {}, removeListener() {} } },
    },
  });
  await sw.ready;

  const makePort = (frameId, url) => {
    const msgListeners = new Set();
    const discListeners = new Set();
    const posted = [];
    return {
      name: PORT_NAME_KEEPALIVE,
      sender: { frameId, tab: { id: 88, url, title: 'Tab 88' } },
      posted,
      postMessage: (m) => {
        posted.push(m);
        if (frameId === 0) topPosted.push(m);
      },
      onMessage: { addListener: (fn) => msgListeners.add(fn) },
      onDisconnect: { addListener: (fn) => discListeners.add(fn) },
      emitMsg: (m) => { for (const fn of msgListeners) fn(m); },
      emitDisc: () => { for (const fn of discListeners) fn(); },
    };
  };

  const top1 = makePort(0, 'https://gemini.google.com/agent/1');
  for (const fn of connectListeners) fn(top1);
  top1.emitMsg({ type: MSG_TYPES.TAB_READY, payload: { sessionId: 'top-1', routePath: '/agent/1', approvedCount: 0 } });

  // Subframe connects, approves 1 card, then rotates port twice with the SAME sessionId
  const sub1 = makePort(5, 'https://gemini.google.com/agent/frame');
  for (const fn of connectListeners) fn(sub1);
  sub1.emitMsg({ type: MSG_TYPES.TAB_READY, payload: { sessionId: 'sf-same', routePath: '/agent/frame', approvedCount: 1 } });
  assert.equal(sw.registry.get(88).approvedCount, 1);

  sub1.emitDisc();
  const sub2 = makePort(5, 'https://gemini.google.com/agent/frame');
  for (const fn of connectListeners) fn(sub2);
  sub2.emitMsg({ type: MSG_TYPES.TAB_READY, payload: { sessionId: 'sf-same', routePath: '/agent/frame', approvedCount: 1 } });
  assert.equal(sw.registry.get(88).approvedCount, 1, 'Port rotation with same subframe sessionId must stay 1 (not 2)');

  sub2.emitDisc();
  // Now top frame reloads to a new document (top-2 on /agent/2) -> stale subframe count must reset to 0
  top1.emitDisc();
  const top2 = makePort(0, 'https://gemini.google.com/agent/2');
  for (const fn of connectListeners) fn(top2);
  top2.emitMsg({ type: MSG_TYPES.TAB_READY, payload: { sessionId: 'top-2', routePath: '/agent/2', approvedCount: 0 } });
  assert.equal(sw.registry.get(88).approvedCount, 0, 'Top-frame reload with new sessionId must reset stale subframe count to 0');
  assert.equal(sw.registry.get(88).subframeApprovedCount, 0);

  sw.dispose();
});

test('v0.2.3 [Interrogate-4]: Top-frame HUD pause and SPA navigation to /settings propagate SET_TAB_OVERRIDE(false) to subframes, and multiple subframes do not collide on SCHEDULE_TICK timers', async () => {
  const clock = createVirtualClock(10_000);
  const connectListeners = new Set();
  const sw = initBackgroundServiceWorker({
    timerApi: clock.createUnthrottledTimerApi('sw-sf'),
    chromeApi: {
      runtime: {
        onConnect: { addListener: (fn) => connectListeners.add(fn), removeListener: (fn) => connectListeners.delete(fn) },
        onMessage: { addListener() {}, removeListener() {} },
      },
      tabs: { onRemoved: { addListener() {}, removeListener() {} }, update: async () => ({}) },
      action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
      alarms: { create() {}, onAlarm: { addListener() {}, removeListener() {} } },
    },
  });
  await sw.ready;

  const makePort = (frameId) => {
    const msgListeners = new Set();
    const posted = [];
    return {
      name: PORT_NAME_KEEPALIVE,
      sender: { frameId, tab: { id: 99, url: 'https://gemini.google.com/agent/run', title: 'Agent' } },
      posted,
      postMessage: (m) => posted.push(m),
      onMessage: { addListener: (fn) => msgListeners.add(fn) },
      onDisconnect: { addListener() {} },
      emitMsg: (m) => { for (const fn of msgListeners) fn(m); },
    };
  };

  const top = makePort(0);
  const subA = makePort(10);
  const subB = makePort(11);
  for (const p of [top, subA, subB]) {
    for (const fn of connectListeners) fn(p);
  }
  top.emitMsg({ type: MSG_TYPES.TAB_READY, payload: { sessionId: 't-99', routePath: '/agent/run', approvedCount: 0 } });
  subA.emitMsg({ type: MSG_TYPES.TAB_READY, payload: { sessionId: 'sa-99', routePath: '/agent/f1', approvedCount: 0 } });
  subB.emitMsg({ type: MSG_TYPES.TAB_READY, payload: { sessionId: 'sb-99', routePath: '/agent/f2', approvedCount: 0 } });

  // Both subframes schedule animation_settle simultaneously -> neither must overwrite the other!
  subA.emitMsg({ type: MSG_TYPES.SCHEDULE_TICK, delayMs: 150, reason: 'animation_settle' });
  subB.emitMsg({ type: MSG_TYPES.SCHEDULE_TICK, delayMs: 150, reason: 'animation_settle' });
  clock.advanceBy(200);
  assert.equal(subA.posted.filter((m) => m.type === MSG_TYPES.WAKE_TICK).length, 1, 'subA must receive WAKE_TICK');
  assert.equal(subB.posted.filter((m) => m.type === MSG_TYPES.WAKE_TICK).length, 1, 'subB must receive WAKE_TICK');

  // Top-frame HUD pause (TAB_TELEMETRY with tabEnabledOverride: false) propagates to both subframes
  subA.posted.length = 0;
  top.emitMsg({
    type: MSG_TYPES.TAB_TELEMETRY,
    payload: { sessionId: 't-99', routePath: '/agent/run', tabEnabledOverride: false, approvedCount: 0 },
  });
  assert.ok(
    subA.posted.some((m) => m.type === MSG_TYPES.SET_TAB_OVERRIDE && m.enabled === false),
    'Top-frame HUD pause must send SET_TAB_OVERRIDE(false) to subframes',
  );

  // Resume top frame, then SPA-navigate top frame to /settings -> subframes must be paused!
  top.emitMsg({
    type: MSG_TYPES.TAB_TELEMETRY,
    payload: { sessionId: 't-99', routePath: '/agent/run', tabEnabledOverride: null, approvedCount: 0 },
  });
  subA.posted.length = 0;
  top.emitMsg({
    type: MSG_TYPES.TAB_TELEMETRY,
    payload: { sessionId: 't-99', routePath: '/settings', tabEnabledOverride: null, approvedCount: 0 },
  });
  assert.ok(
    subA.posted.some((m) => m.type === MSG_TYPES.SET_TAB_OVERRIDE && m.enabled === false),
    'Top-frame SPA navigation to /settings must pause subframes',
  );

  sw.dispose();
});

test('v0.2.3 [Interrogate-5]: Subframe circuit-breaker trip propagates to top frame and survives routine top-frame CLOSED telemetry until explicit reset', async () => {
  const connectListeners = new Set();
  const sw = initBackgroundServiceWorker({
    chromeApi: {
      runtime: {
        onConnect: { addListener: (fn) => connectListeners.add(fn), removeListener: (fn) => connectListeners.delete(fn) },
        onMessage: { addListener() {}, removeListener() {} },
      },
      tabs: { onRemoved: { addListener() {}, removeListener() {} }, update: async () => ({}) },
      action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
      alarms: { create() {}, onAlarm: { addListener() {}, removeListener() {} } },
    },
  });
  await sw.ready;

  const makePort = (frameId) => {
    const msgListeners = new Set();
    const posted = [];
    return {
      name: PORT_NAME_KEEPALIVE,
      sender: { frameId, tab: { id: 105, url: 'https://gemini.google.com/agent/q', title: 'Quota' } },
      posted,
      postMessage: (m) => posted.push(m),
      onMessage: { addListener: (fn) => msgListeners.add(fn) },
      onDisconnect: { addListener() {} },
      emitMsg: (m) => { for (const fn of msgListeners) fn(m); },
    };
  };

  const top = makePort(0);
  const sub = makePort(7);
  for (const p of [top, sub]) {
    for (const fn of connectListeners) fn(p);
  }
  top.emitMsg({ type: MSG_TYPES.TAB_READY, payload: { sessionId: 't-105', routePath: '/agent/q', breakerState: 'CLOSED' } });
  sub.emitMsg({ type: MSG_TYPES.TAB_READY, payload: { sessionId: 's-105', routePath: '/agent/sub', breakerState: 'CLOSED' } });

  // Subframe trips TRIPPED_QUOTA
  sub.emitMsg({
    type: MSG_TYPES.TAB_TELEMETRY,
    payload: { sessionId: 's-105', breakerState: 'TRIPPED_QUOTA', breakerReason: 'quota exceeded' },
  });
  assert.equal(sw.registry.get(105).breakerState, 'TRIPPED_QUOTA');
  assert.ok(
    top.posted.some((m) => m.type === MSG_TYPES.SYNC_APPROVED_COUNT && m.subframeBreakerState === 'TRIPPED_QUOTA'),
    'Top frame must be notified when a subframe trips a circuit breaker',
  );

  // Routine top-frame telemetry with localBreakerState: CLOSED must NOT overwrite active subframe trip
  top.emitMsg({
    type: MSG_TYPES.TAB_TELEMETRY,
    payload: { sessionId: 't-105', localBreakerState: 'CLOSED', breakerState: 'TRIPPED_QUOTA' },
  });
  assert.equal(sw.registry.get(105).breakerState, 'TRIPPED_QUOTA');

  sw.dispose();
});
