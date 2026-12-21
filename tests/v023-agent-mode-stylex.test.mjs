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

test('v0.2.3 [Repro-5]: Subframe (iframe frameId > 0) does not mount duplicate HUD or clobber top-frame port, and relays SUBFRAME_EVENT delta to top frame', async () => {
  const { doc: subDoc, win: subWin } = createMockDocument('/agent/iframe-inner', false);
  subWin.top = {};
  subDoc.addEventListener = () => {};
  subDoc.removeEventListener = () => {};
  subWin.addEventListener = () => {};
  subWin.removeEventListener = () => {};

  const subBoot = bootContentScript({
    window: subWin,
    document: subDoc,
    location: subWin.location,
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
  assert.equal(subDoc.body.childNodes.some((n) => n.id === 'gwap-hud-host'), false);
  subBoot.teardown();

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
    postMessage: () => {},
    onMessage: { addListener: (fn) => subMsgListeners.add(fn) },
    onDisconnect: { addListener() {} },
  };

  for (const fn of connectListeners) fn(topPort);
  for (const fn of topMsgListeners) {
    fn({ type: MSG_TYPES.TAB_READY, payload: { sessionId: 'top-sess', routePath: '/app/main-chat', approvedCount: 1 } });
  }
  for (const fn of connectListeners) fn(subPort);

  const entry = sw.tabs.get(77);
  assert.equal(entry.port, topPort, 'Subframe port must NOT overwrite top-frame port');
  assert.equal(entry.url, 'https://gemini.google.com/app/main-chat');
  assert.equal(entry.approvedCount, 1);

  for (const fn of subMsgListeners) {
    fn({ type: MSG_TYPES.SUBFRAME_EVENT, approvedDelta: 1, label: '允许' });
  }
  assert.ok(
    topPosted.some((m) => m.type === MSG_TYPES.SUBFRAME_EVENT && m.approvedDelta === 1),
    'Service Worker relays stateless SUBFRAME_EVENT delta to top-frame port',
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

test('v0.2.3 [Interrogate-3..5]: Subframe 240s port rotation never double-counts deltas, top-frame pause & /settings gate subframes, and subframe breaker trip propagates to top-frame engine', async () => {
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

  const makeDuplexChrome = (frameId, url) => ({
    runtime: {
      id: 'ext-sf',
      connect: ({ name }) => {
        const toClient = new Set();
        const toSw = new Set();
        const discSw = new Set();
        const swSide = {
          name,
          sender: { frameId, tab: { id: 88, url, title: 'Tab 88' } },
          postMessage: (m) => { for (const fn of toClient) fn(m); },
          onMessage: { addListener: (fn) => toSw.add(fn) },
          onDisconnect: { addListener: (fn) => discSw.add(fn) },
        };
        const clientSide = {
          name,
          postMessage: (m) => { for (const fn of toSw) fn(m); },
          disconnect: () => { for (const fn of discSw) fn(); },
          onMessage: { addListener: (fn) => toClient.add(fn) },
          onDisconnect: { addListener() {} },
        };
        for (const fn of connectListeners) fn(swSide);
        return clientSide;
      },
    },
  });

  const topDom = createMockDocument('/agent/run', true);
  const subDom = createMockDocument('/agent/sub', true);
  const topEngine = createContentAutoPilot({
    document: topDom.doc,
    window: topDom.win,
    chrome: makeDuplexChrome(0, 'https://gemini.google.com/agent/run'),
    location: topDom.win.location,
    timerApi: clock.createUnthrottledTimerApi('top'),
    isTopFrame: true,
  });
  const subEngine = createContentAutoPilot({
    document: subDom.doc,
    window: subDom.win,
    chrome: makeDuplexChrome(5, 'https://gemini.google.com/agent/sub'),
    location: subDom.win.location,
    timerApi: clock.createUnthrottledTimerApi('sub'),
    isTopFrame: false,
  });
  topEngine.start();
  subEngine.start();

  // Subframe clicks 1 card -> top-frame count becomes 1; rotating subframe port at +250s keeps count === 1!
  const card = subDom.doc.createElement('section', { 'data-test-id': 'confirmation-action-card' });
  const btn = subDom.doc.createElement('button');
  btn.textContent = '允许';
  btn.addEventListener('click', () => card.remove());
  card.appendChild(btn);
  subDom.main.appendChild(card);
  subEngine.scanNow();
  assert.equal(topEngine.getStateSnapshot().approvedCount, 1);
  assert.equal(sw.tabs.get(88).approvedCount, 1);

  clock.advanceBy(250_000); // triggers 240s port rotation + steady WAKE_TICKs
  assert.equal(topEngine.getStateSnapshot().approvedCount, 1, '240s subframe port rotation never double-counts');

  // Top-frame SPA navigation to /settings pauses subframe via SET_TAB_OVERRIDE(false)
  topDom.win.location.pathname = '/settings';
  topEngine.notifyRouteChanged('/settings');
  assert.equal(subEngine.getStateSnapshot().effectiveEnabled, false, 'Top-frame /settings gates subframe');

  // Back to /agent/run; subframe trips quota -> propagates TRIPPED_QUOTA to top-frame engine & SW!
  topDom.win.location.pathname = '/agent/run';
  topEngine.notifyRouteChanged('/agent/run');
  card.remove();
  const alertEl = subDom.doc.createElement('div', { role: 'alert' });
  alertEl.textContent = 'You have reached your usage limit';
  const contCard = subDom.doc.createElement('section', { 'data-test-id': 'confirmation-action-card' });
  const contBtn = subDom.doc.createElement('button');
  contBtn.textContent = 'Continue';
  contCard.appendChild(contBtn);
  subDom.main.appendChild(alertEl);
  subDom.main.appendChild(contCard);
  subEngine.scanNow();

  assert.equal(topEngine.getStateSnapshot().breakerState, 'TRIPPED_QUOTA');
  assert.equal(sw.tabs.get(88).breakerState, 'TRIPPED_QUOTA');

  topEngine.stop();
  subEngine.stop();
  sw.dispose();
});
