import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ACTION_TIERS,
  BREAKER_STATES,
  DEFAULT_POLICY_CONFIG,
  MSG_TYPES,
  PORT_NAME_KEEPALIVE,
  SESSION_KEY_TABS,
  STORAGE_KEY_POLICY,
  createTabSessionState,
} from '../src/shared/contracts.mjs';
import {
  extractCleanButtonLabel,
  hasEditableTextInputsDeep,
  isElementVisibleAndEnabled,
} from '../src/shared/dom-walker.mjs';
import {
  detectQuotaOrFatalError,
  isEligibleChatRoute,
  scoreActionLabel,
  selectBestActions,
} from '../src/shared/matcher.mjs';
import {
  evaluateCandidateWithBreaker,
  isStreamingIndicatorPresent,
} from '../src/content/circuit-breaker.mjs';
import { createContentAutoPilot } from '../src/content/engine.mjs';
import { createInPageHud } from '../src/content/hud.mjs';
import { bootContentScript } from '../src/content/index.mjs';
import { installMainWorldRafKeepalive } from '../src/content/raf-keepalive-main.mjs';
import {
  SW_ACTIVE_POLL_INTERVAL_MS,
  SW_WARM_IDLE_POLL_INTERVAL_MS,
  initBackgroundServiceWorker,
} from '../src/background/service-worker.mjs';
import { initPopup } from '../src/popup/popup.mjs';
import { transformModuleSource } from '../scripts/build.mjs';
import {
  createMaterialCard,
  createMockDocument,
  createModelResponse,
  createMultiTabHarness,
  triggerMutation,
} from './e2e/harness-fixture.mjs';

function el(doc, tag, attrs = {}, children = []) {
  const node = doc.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    node.setAttribute(k, v);
  }
  for (const child of children) {
    node.appendChild(typeof child === 'string' ? doc.createTextNode(child) : child);
  }
  return node;
}

test('v0.1.3 [P0-1]: Hidden background tab rejects ancestor display:none, inert, aria-hidden, unslotted nodes, exit animations, and disabled inner buttons while preserving frame-0 enter-animation tolerance', () => {
  const { doc, body } = createMockDocument('/app/p0-1', true);

  // 1. Ancestor display:none even though child button computed display is inline-flex
  const hiddenParent = el(doc, 'div');
  hiddenParent._style.display = 'none';
  const childOfDisplayNone = el(doc, 'button', {}, ['Always allow']);
  hiddenParent.appendChild(childOfDisplayNone);
  body.appendChild(hiddenParent);
  assert.equal(isElementVisibleAndEnabled(childOfDisplayNone), false, 'Must reject ancestor display:none in hidden tab');

  // 2. Inert ancestor
  const inertParent = el(doc, 'div', { inert: '' });
  const childOfInert = el(doc, 'button', {}, ['Always allow']);
  inertParent.appendChild(childOfInert);
  body.appendChild(inertParent);
  assert.equal(isElementVisibleAndEnabled(childOfInert), false, 'Must reject inert ancestor');

  // 3. Unslotted Light-DOM button inside Shadow host with no matching <slot>
  const shadowHost = el(doc, 'custom-card');
  shadowHost.attachShadow({ mode: 'open' }).appendChild(el(doc, 'div', {}, ['Shadow content without slot']));
  const unslottedBtn = el(doc, 'button', {}, ['Always allow']);
  shadowHost.appendChild(unslottedBtn);
  body.appendChild(shadowHost);
  assert.equal(isElementVisibleAndEnabled(unslottedBtn), false, 'Must reject unslotted Light DOM child');

  // 4. Exit animation container (.ng-leave / .mdc-dialog--closing)
  const closingWrap = el(doc, 'div', { class: 'cdk-overlay-pane ng-leave' });
  const closingBtn = el(doc, 'button', {}, ['Always allow']);
  closingWrap.appendChild(closingBtn);
  body.appendChild(closingWrap);
  assert.equal(isElementVisibleAndEnabled(closingBtn), false, 'Must reject closing/exit animation container');

  // 5. Enabled host <md-filled-button> whose pierced inner <button> is disabled
  const mdBtn = el(doc, 'md-filled-button', {}, ['Always allow']);
  const sr = mdBtn.attachShadow({ mode: 'open' });
  const disabledInner = el(doc, 'button', { disabled: '' }, [el(doc, 'slot')]);
  sr.appendChild(disabledInner);
  body.appendChild(mdBtn);
  assert.equal(isElementVisibleAndEnabled(mdBtn), false, 'Must reject when inner native <button> is disabled');

  // 6. Native checkVisibility integration: checkOpacity=false when hidden, checkOpacity=true when visible
  const checkVisCalls = [];
  const nativeVisBtn = el(doc, 'button', {}, ['Always allow']);
  nativeVisBtn._style.opacity = '0';
  nativeVisBtn._style.pointerEvents = 'none';
  nativeVisBtn._rect = { width: 0, height: 0 };
  nativeVisBtn.checkVisibility = (opts) => {
    checkVisCalls.push(opts);
    return opts.checkOpacity ? false : true;
  };
  body.appendChild(nativeVisBtn);
  assert.equal(isElementVisibleAndEnabled(nativeVisBtn), true, 'Hidden tab frame-0 enter animation stays clickable');
  assert.equal(checkVisCalls[0].checkOpacity, false);
});

test('v0.1.3 [P0-2]: Blocking modal barrier, unconditional editable-input guard (even score >= 75), CDK overlay/menu discrimination, and zero false-positive on model-response prose', () => {
  const { doc, body, main } = createMockDocument('/app/p0-2', false);

  // 1. High-score "Always allow" (100) and custom label (120) inside dialog with visible <input> MUST be blocked
  const oauthDialog = el(doc, 'mat-mdc-dialog-container', { role: 'dialog', 'aria-modal': 'true' }, [
    el(doc, 'p', {}, ['Configure MCP connector API endpoint']),
    el(doc, 'input', { type: 'text' }),
    el(doc, 'button', {}, ['Always allow']),
  ]);
  const underlyingCard = el(doc, 'div', { class: 'tool-confirmation-card' }, [
    el(doc, 'button', {}, ['Start task']),
  ]);
  main.appendChild(underlyingCard);
  body.appendChild(oauthDialog);

  // Neither the editable-form modal button NOR the underlying <main> button behind the modal backdrop may be clicked!
  const blockedByModal = selectBestActions(body, {
    ...DEFAULT_POLICY_CONFIG,
    customAllowLabels: ['Always allow'],
  }, createTabSessionState('/app/p0-2'));
  assert.equal(blockedByModal.length, 0, 'Modal barrier must block both editable modal and underlying <main>');

  // Readonly or hidden inputs inside a modal must NOT false-block valid permission modals
  oauthDialog.remove();
  const readonlyModal = el(doc, 'mat-mdc-dialog-container', { role: 'dialog', 'aria-modal': 'true' }, [
    el(doc, 'input', { type: 'text', readonly: '' }),
    el(doc, 'button', {}, ['Always allow']),
  ]);
  assert.equal(hasEditableTextInputsDeep(readonlyModal), false);
  body.appendChild(readonlyModal);
  const allowedModal = selectBestActions(body, DEFAULT_POLICY_CONFIG, createTabSessionState('/app/p0-2'));
  assert.equal(allowedModal.length, 1);
  assert.equal(allowedModal[0].label, 'Always allow');
  readonlyModal.remove();

  // 2. User account/settings role="menu" inside .cdk-overlay-pane vs genuine permission split-button menu
  const settingsMenu = el(doc, 'div', { class: 'cdk-overlay-pane' }, [
    el(doc, 'div', { role: 'menu' }, [
      el(doc, 'button', { role: 'menuitem' }, ['Settings']),
      el(doc, 'button', { role: 'menuitem' }, ['Continue']),
      el(doc, 'button', { role: 'menuitem' }, ['Allow']),
    ]),
  ]);
  const snackbar = el(doc, 'div', { class: 'cdk-overlay-pane mat-mdc-snack-bar-container' }, [
    el(doc, 'button', {}, ['Allow']),
  ]);
  main.childNodes = [];
  body.appendChild(settingsMenu);
  body.appendChild(snackbar);
  assert.equal(
    selectBestActions(body, DEFAULT_POLICY_CONFIG, createTabSessionState('/app/p0-2')).length,
    0,
    'Account/settings menu and snackbar Toast must never be auto-clicked',
  );

  // Legitimate split-button permission menu (including "允许在此对话中使用") IS allowed
  const permMenu = el(doc, 'div', { class: 'cdk-overlay-pane' }, [
    el(doc, 'div', { role: 'menu' }, [
      el(doc, 'button', { role: 'menuitem' }, ['允许在此对话中使用']),
      el(doc, 'button', { role: 'menuitem' }, ['始终允许']),
    ]),
  ]);
  body.appendChild(permMenu);
  const menuRes = selectBestActions(body, DEFAULT_POLICY_CONFIG, createTabSessionState('/app/p0-2'));
  assert.equal(menuRes.length, 1);
  assert.equal(menuRes[0].label, '始终允许');
  settingsMenu.remove();
  snackbar.remove();
  permMenu.remove();

  // 3. Dedicated confirmation card inside <model-response> whose surrounding prose mentions coverage/subscription/no-delete
  const engineeringTurn = el(doc, 'model-response', { 'data-message-id': 'turn-eng' }, [
    el(doc, 'p', {}, ['单元测试覆盖率已达 94%（不会删除或清空任何文件），同时修复了相机渲染与事件订阅模块，受服务条款保护。']),
    el(doc, 'div', { class: 'tool-confirmation-card' }, [
      el(doc, 'p', {}, ['Run `git checkout -b fix/coverage` via local-shell-mcp']),
      el(doc, 'button', {}, ['始终允许']),
    ]),
  ]);
  main.appendChild(engineeringTurn);
  const engRes = selectBestActions(body, DEFAULT_POLICY_CONFIG, createTabSessionState('/app/p0-2'));
  assert.equal(engRes.length, 1, 'Engineering prose must NEVER false-block dedicated confirmation cards');
  assert.equal(engRes[0].label, '始终允许');
});

test('v0.1.3 [P0-3]: Stop button inside <input-area> pauses Continue, and code-block rate-limit snippets never false-trip TRIPPED_QUOTA', () => {
  const { doc, body, main } = createMockDocument('/app/p0-3', false);

  // 1. Stop button inside <input-area class="input-area-container"> MUST be detected!
  const inputArea = el(doc, 'input-area', { class: 'input-area-container' }, [
    el(doc, 'button', { 'data-test-id': 'stop-button', 'aria-label': '停止回答' }),
  ]);
  body.appendChild(inputArea);
  assert.equal(isStreamingIndicatorPresent(body), true, 'Stop button inside <input-area> must NOT be pruned');

  // 2. Model response discussing rate-limit / quota retry code inside <code-block> must NOT trip TRIPPED_QUOTA
  inputArea.remove();
  const codeDiscussion = el(doc, 'model-response', { 'data-message-id': 'msg-code' }, [
    el(doc, 'p', {}, ['Here is the exponential backoff handler for HTTP 429 responses:']),
    el(doc, 'code-block', {}, [
      el(doc, 'pre', {}, ['if (err.message.includes("quota exceeded") || err.message.includes("rate limit exceeded")) { retryLater("try again later"); }']),
    ]),
  ]);
  main.appendChild(codeDiscussion);
  const tabState = createTabSessionState('/app/p0-3', 1000);
  const evalCode = evaluateCandidateWithBreaker({
    root: body,
    candidate: { tier: ACTION_TIERS.CONTINUE_STREAM },
    policyConfig: DEFAULT_POLICY_CONFIG,
    tabState,
    nowMs: 5000,
  });
  assert.equal(evalCode.decision, 'EXECUTE_NOW', 'Code blocks discussing quota/rate-limit must not trip breaker');
  assert.equal(tabState.breakerState, BREAKER_STATES.CLOSED);

  // 3. Real system quota alert banner with curly apostrophe (U+2019) trips TRIPPED_QUOTA
  const alertBanner = el(doc, 'div', { role: 'alert' }, [
    'You\u2019ve reached your daily usage limit. Please try again later.',
  ]);
  body.appendChild(alertBanner);
  const evalAlert = evaluateCandidateWithBreaker({
    root: body,
    candidate: { tier: ACTION_TIERS.CONTINUE_STREAM },
    policyConfig: DEFAULT_POLICY_CONFIG,
    tabState,
    nowMs: 5000,
  });
  assert.equal(evalAlert.decision, 'TRIPPED');
  assert.equal(evalAlert.state, BREAKER_STATES.TRIPPED_QUOTA);
});

test('v0.1.3 [P0-4]: Extension update/reload invalidating old Isolated World self-destructs without 60ms reconnect loop or duplicate HUD', () => {
  const { doc, win } = createMockDocument('/app/p0-4', false);
  let runtimeId = 'ext-v1';
  let connectAttempts = 0;
  let activePortDisconnect = null;

  const timers = new Map();
  let nextTimerId = 1;
  const fakeTimer = {
    now: () => 10_000,
    setTimeout: (fn, ms) => {
      const id = nextTimerId++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout: (id) => timers.delete(id),
  };

  win.location = { pathname: '/app/p0-4', href: 'https://gemini.google.com/app/p0-4' };
  const chromeOld = {
    runtime: {
      get id() {
        return runtimeId;
      },
      connect: () => {
        connectAttempts += 1;
        if (!runtimeId) {
          throw new Error('Extension context invalidated.');
        }
        return {
          postMessage: () => {},
          disconnect: () => {},
          onMessage: { addListener: () => {} },
          onDisconnect: {
            addListener: (fn) => {
              activePortDisconnect = fn;
            },
          },
        };
      },
      onMessage: { addListener: () => {}, removeListener: () => {} },
    },
    storage: {
      local: { get: async () => ({}) },
      onChanged: { addListener: () => {}, removeListener: () => {} },
    },
  };

  let invalidatedCallbackCount = 0;
  const oldHud = createInPageHud({ document: doc, window: win });
  oldHud.mount();
  assert.equal(doc.body.children.filter((c) => c.id === 'gwap-hud-host').length, 1);

  const oldEngine = createContentAutoPilot({
    document: doc,
    window: win,
    chrome: chromeOld,
    navigator: {},
    location: win.location,
    timerApi: fakeTimer,
    onContextInvalidated: () => {
      invalidatedCallbackCount += 1;
      oldHud.destroy();
    },
  });
  oldEngine.start();
  assert.equal(connectAttempts, 1);

  // Simulate extension update: old Isolated World's chrome.runtime.id becomes undefined and port disconnects
  runtimeId = undefined;
  activePortDisconnect?.();

  // Flush any timers — must NOT enter a 60ms reconnect storm!
  for (const [, t] of Array.from(timers.entries())) {
    t.fn();
  }
  assert.equal(connectAttempts, 1, 'Invalidated old content script must make 0 reconnect attempts');
  assert.equal(invalidatedCallbackCount, 1);
  assert.equal(doc.body.children.filter((c) => c.id === 'gwap-hud-host').length, 0);

  // Even if an orphaned #gwap-hud-host remained in DOM, new world's hud.mount() purges it cleanly
  const orphan = doc.createElement('div');
  orphan.id = 'gwap-hud-host';
  doc.body.appendChild(orphan);
  const newHud = createInPageHud({ document: doc, window: win });
  newHud.mount();
  assert.equal(doc.body.children.filter((c) => c.id === 'gwap-hud-host').length, 1);
  assert.notEqual(doc.body.children.find((c) => c.id === 'gwap-hud-host'), orphan);
});

test('v0.1.3 [P0-5]: Typographic curly quotes, Traditional Chinese destructive modals, and hardware/payment/notification dynamic_allow blocks', () => {
  // 1. Typographic apostrophes U+2019
  assert.ok(detectQuotaOrFatalError('You\u2019ve reached your daily usage limit'));
  assert.equal(scoreActionLabel('Don\u2019t allow', DEFAULT_POLICY_CONFIG), null);
  assert.equal(scoreActionLabel('Take control', DEFAULT_POLICY_CONFIG), null);
  assert.equal(scoreActionLabel('人工干预', DEFAULT_POLICY_CONFIG), null);

  // 2. Sensitive browser hardware/notification/payment prompts blocked from dynamic_allow
  const blockedDynamicLabels = [
    '允许访问位置信息',
    '允许使用麦克风',
    '允许使用摄像头',
    '允许发送通知',
    '允许访问剪贴板',
    '允许修改系统设置',
    'Allow access to microphone',
    'Allow access to camera',
    'Allow access to location',
    'Allow to pay',
    'Allow to purchase',
    'Allow tool to drop database',
  ];
  for (const label of blockedDynamicLabels) {
    assert.equal(scoreActionLabel(label, DEFAULT_POLICY_CONFIG), null, `Must reject "${label}"`);
  }

  // Legitimate developer MCP actions remain allowed
  assert.ok(scoreActionLabel('Allow Gemini to run tool', DEFAULT_POLICY_CONFIG));
  assert.ok(scoreActionLabel('允许 Gemini 访问浏览器', DEFAULT_POLICY_CONFIG));

  // 3. Traditional Chinese & overwrite/discard/payment/activity dialogs blocked
  const { doc } = createMockDocument('/app/p0-5', false);
  const destructiveDialogs = [
    '確定要刪除此對話嗎？',
    '永久刪除檔案',
    '撤銷存取權限',
    '斷開 Google 雲端硬碟連線',
    'Discard unsaved changes and continue?',
    'This action will overwrite existing files. Continue?',
    'Confirm payment of $19.99/mo',
    'Turn on Gemini Apps Activity to continue',
    'Allow Gemini to send notifications',
  ];
  for (const text of destructiveDialogs) {
    const dialog = el(doc, 'mat-mdc-dialog-container', { role: 'dialog', 'aria-modal': 'true' }, [
      el(doc, 'p', {}, [text]),
      el(doc, 'button', {}, ['確認並繼續']),
      el(doc, 'button', {}, ['Allow']),
      el(doc, 'button', {}, ['Continue']),
    ]);
    const picked = selectBestActions(dialog, DEFAULT_POLICY_CONFIG, createTabSessionState('/app/p0-5'));
    assert.equal(picked.length, 0, `Must block destructive dialog: "${text}"`);
  }
});

test('v0.1.3 [P1-1 & P2-2]: SW cold-boot awaits hydration, prunes closed ghost tabs, delivers offline commands via sendMessage/pendingSync, and scales 3-tier adaptive polling', async () => {
  let nowMs = 1_000_000;
  const sessionStore = {
    [SESSION_KEY_TABS]: [
      { tabId: 701, title: 'Alive Tab', approvedCount: 5, breakerState: BREAKER_STATES.TRIPPED_CAP, breakerReason: 'cap' },
      { tabId: 799, title: 'Closed Ghost Tab', approvedCount: 2, breakerState: BREAKER_STATES.CLOSED },
    ],
  };
  const localStore = {
    [STORAGE_KEY_POLICY]: { globalEnabled: true, approvalTier: 'always' },
  };
  const directTabMessages = [];
  const tabUpdates = [];

  let activeIntervalFn = null;
  let activeIntervalDelay = 0;
  const timerApi = {
    now: () => nowMs,
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id),
    setInterval: (fn, ms) => {
      activeIntervalFn = fn;
      activeIntervalDelay = ms;
      return 99;
    },
    clearInterval: () => {
      activeIntervalFn = null;
      activeIntervalDelay = 0;
    },
  };

  const listeners = {
    onConnect: null,
    onMessage: null,
    onStorageChanged: null,
  };

  const chromeApi = {
    runtime: {
      onInstalled: { addListener: () => {}, removeListener: () => {} },
      onConnect: { addListener: (fn) => { listeners.onConnect = fn; }, removeListener: () => {} },
      onMessage: { addListener: (fn) => { listeners.onMessage = fn; }, removeListener: () => {} },
    },
    tabs: {
      onRemoved: { addListener: () => {}, removeListener: () => {} },
      query: async () => {
        await new Promise((r) => setTimeout(r, 15));
        return [{ id: 701, url: 'https://gemini.google.com/app/alive' }];
      },
      sendMessage: async (tabId, payload) => {
        directTabMessages.push({ tabId, payload });
      },
      update: async (tabId, props) => {
        tabUpdates.push({ tabId, props });
      },
    },
    storage: {
      onChanged: { addListener: (fn) => { listeners.onStorageChanged = fn; }, removeListener: () => {} },
      local: {
        get: async () => {
          await new Promise((r) => setTimeout(r, 15));
          return { ...localStore };
        },
      },
      session: {
        get: async () => {
          await new Promise((r) => setTimeout(r, 15));
          return { ...sessionStore };
        },
        set: async (obj) => Object.assign(sessionStore, obj),
      },
    },
    alarms: {
      onAlarm: { addListener: () => {}, removeListener: () => {} },
      create: async () => {},
    },
    action: {
      setBadgeText: async () => {},
      setBadgeBackgroundColor: async () => {},
    },
  };

  const sw = initBackgroundServiceWorker({ chromeApi, timerApi, nowFn: () => nowMs });

  // Immediately query BEFORE sw.ready resolves (simulates Popup waking sleeping MV3 SW!)
  const coldBootQuery = await new Promise((resolve) => {
    const isAsync = listeners.onMessage({ type: MSG_TYPES.QUERY_ALL_TABS }, {}, resolve);
    assert.equal(isAsync, true, 'Cold-boot QUERY_ALL_TABS must return true to keep sendResponse channel open');
  });
  assert.equal(coldBootQuery.ok, true);
  assert.deepEqual(
    coldBootQuery.tabs.map((t) => t.tabId),
    [701],
    'Hydrated live tab 701 must be returned while closed ghost tab 799 is pruned',
  );

  // Send offline SET_TAB_OVERRIDE while port is still null -> falls back to chrome.tabs.sendMessage!
  const offlinePause = await new Promise((resolve) => {
    listeners.onMessage({ type: MSG_TYPES.SET_TAB_OVERRIDE, tabId: 701, enabled: false }, {}, resolve);
  });
  assert.equal(offlinePause.ok, true);
  assert.equal(directTabMessages.length, 1);
  assert.deepEqual(directTabMessages[0], {
    tabId: 701,
    payload: { type: MSG_TYPES.SET_TAB_OVERRIDE, enabled: false },
  });

  // Reset breaker and resume tab 701, then connect Port -> verify 3-tier adaptive polling: 1500ms -> 10000ms -> 0ms (sleep)
  await new Promise((resolve) => {
    listeners.onMessage({ type: MSG_TYPES.RESET_TAB_BREAKER, tabId: 701 }, {}, resolve);
  });
  await new Promise((resolve) => {
    listeners.onMessage({ type: MSG_TYPES.SET_TAB_OVERRIDE, tabId: 701, enabled: true }, {}, resolve);
  });

  const posted = [];
  const port701 = {
    name: PORT_NAME_KEEPALIVE,
    sender: { tab: { id: 701, url: 'https://gemini.google.com/app/alive', title: 'Alive Tab' } },
    postMessage: (m) => posted.push(m),
    onMessage: { addListener: () => {} },
    onDisconnect: { addListener: () => {} },
  };
  listeners.onConnect(port701);
  assert.equal(sw.getPollIntervalMs(), SW_ACTIVE_POLL_INTERVAL_MS);
  assert.equal(activeIntervalDelay, 1500);

  // Advance 120s idle (90s..300s) -> downgrades to 10s WARM_IDLE
  nowMs += 120_000;
  activeIntervalFn?.();
  assert.equal(sw.getPollIntervalMs(), SW_WARM_IDLE_POLL_INTERVAL_MS);

  // Advance past 300s idle -> stops setInterval completely (0ms COLD_IDLE) so MV3 SW can sleep
  nowMs += 200_000;
  activeIntervalFn?.();
  assert.equal(sw.getPollIntervalMs(), 0);

  // Global disable restores autoDiscardable: true on tab 701
  listeners.onStorageChanged({ [STORAGE_KEY_POLICY]: { newValue: { globalEnabled: false } } }, 'local');
  assert.ok(
    tabUpdates.some((u) => u.tabId === 701 && u.props.autoDiscardable === true),
    'Disabling auto-pilot must restore autoDiscardable: true for Chrome Memory Saver',
  );

  sw.dispose();
});

test('v0.1.3 [P1-2, P1-4, P1-5, P1-6, P1-7, P1-8]: Shared observer, excluded typing immunity, global kill-switch, <user-query> prompt reset, A->B->A->B loop breaker, 180ms pre-click abort, and mixed Shadow label', () => {
  // P1-8: Mixed Light DOM + sibling Shadow DOM label extraction
  const { doc } = createMockDocument('/app/p1-8', false);
  const mixedBtn = el(doc, 'button', {}, [el(doc, 'span', {}, ['Confirm'])]);
  const subEl = el(doc, 'custom-sublabel');
  subEl.attachShadow({ mode: 'open' }).appendChild(doc.createTextNode('delete'));
  mixedBtn.appendChild(subEl);
  assert.equal(extractCleanButtonLabel(mixedBtn), 'Confirm delete');
  assert.equal(scoreActionLabel(extractCleanButtonLabel(mixedBtn), DEFAULT_POLICY_CONFIG), null);

  // Boot harness for P1-2, P1-4, P1-5, P1-6, P1-7
  const harness = createMultiTabHarness({
    initialPolicy: { ...DEFAULT_POLICY_CONFIG, maxConsecutiveContinues: 5 },
  });
  const tab = harness.addTab({ tabId: 801, pathname: '/app/chat-801', hidden: false });
  tab.engine.start();

  // P1-2: Creating 20 dynamic ShadowRoot components reuses a SINGLE shared MutationObserver!
  for (let i = 0; i < 20; i++) {
    const widget = el(tab.doc, 'md-ripple');
    widget.attachShadow({ mode: 'open' }).appendChild(el(tab.doc, 'span', {}, [`r${i}`]));
    tab.main.appendChild(widget);
    triggerMutation(tab, tab.main, [widget]);
  }
  assert.equal(tab.observerInstances.length, 1, 'Must share a single MutationObserver across all ShadowRoots');

  // P1-2: Typing inside <input-area> must NOT reset lastDomMutationAt and starve settleWindowMs
  const beforeInputMutationAt = tab.engine.getStateSnapshot().lastDomMutationAt;
  const inputBox = el(tab.doc, 'input-area', {}, [el(tab.doc, 'textarea')]);
  tab.body.appendChild(inputBox);
  harness.clock.advanceBy(900);
  triggerMutation(tab, inputBox, []);
  assert.equal(
    tab.engine.getStateSnapshot().lastDomMutationAt,
    beforeInputMutationAt,
    'Excluded <input-area> mutations must not starve settleWindowMs',
  );

  // P1-4: Pause -> Resume per-tab must NOT bypass globalEnabled = false kill-switch!
  tab.engine.setTabOverride(false);
  assert.equal(tab.engine.getStateSnapshot().effectiveEnabled, false);
  tab.engine.setTabOverride(true); // User resumes tab
  assert.equal(tab.engine.getStateSnapshot().tabEnabledOverride, null, 'Resuming when global is ON resets override to null');
  tab.engine.updatePolicy({ ...DEFAULT_POLICY_CONFIG, globalEnabled: false });
  assert.equal(tab.engine.getStateSnapshot().effectiveEnabled, false, 'Global kill-switch must stop resumed tab');
  tab.engine.updatePolicy({ ...DEFAULT_POLICY_CONFIG, globalEnabled: true, maxConsecutiveContinues: 5 });

  // P1-7: Foreground 180ms delay aborts if Angular mutates button text in-place from "Always allow" -> "Delete"
  let mutatedClicks = 0;
  const morphCard = createMaterialCard(tab.doc, {
    title: 'Tool request',
    buttons: [{ label: 'Always allow', onClick: () => { mutatedClicks += 1; } }],
  });
  tab.main.appendChild(morphCard.card);
  tab.engine.scanNow();
  harness.clock.advanceBy(60); // Within 180ms foreground click delay
  // Mutate the exact same button DOM node text to "Delete" before 180ms expires!
  morphCard.buttons.get('Always allow').host.textContent = 'Delete';
  harness.clock.advanceBy(200);
  assert.equal(mutatedClicks, 0, 'Must abort queued click when Angular mutates button label in-place');
  morphCard.card.remove();

  // P1-6: A -> B -> A cyclic alternating response trips TRIPPED_STAGNANT instead of spinning to maxConsecutiveContinues
  const respEl = createModelResponse(
    tab.doc,
    'msg-loop',
    'Response Variant Alpha: implementing stream parser module phase one with detailed AST validation.',
  );
  const contBtn = el(tab.doc, 'button', {}, ['Continue']);
  let contClicks = 0;
  const variants = [
    'Response Variant Beta: generating comprehensive integration harness and multi-tab lifecycle assertions and benchmarks.',
    'Response Variant Alpha: implementing stream parser module phase one with detailed AST validation.',
  ];
  contBtn.addEventListener('click', () => {
    respEl.textContent = variants[contClicks % variants.length];
    contClicks += 1;
  });
  tab.main.appendChild(respEl);
  tab.main.appendChild(contBtn);
  triggerMutation(tab, tab.main, [respEl, contBtn]);

  // Turn 1: Alpha -> clicks Continue (changes text to Beta)
  harness.clock.advanceBy(2200);
  assert.equal(contClicks, 1);

  // Turn 2: Wait past elementCooldownMs (2500ms) & settleWindowMs (1800ms) after Turn 1's click at t+2020ms
  triggerMutation(tab, respEl, []);
  harness.clock.advanceBy(3200);
  assert.equal(contClicks, 2);

  // Turn 3: Alpha repeats Turn 1 -> ring buffer catches A->B->A cycle and trips TRIPPED_STAGNANT!
  triggerMutation(tab, respEl, []);
  harness.clock.advanceBy(3200);
  assert.equal(contClicks, 2, 'Cyclic A->B->A repetition must NOT click a 3rd time');
  assert.equal(tab.engine.getStateSnapshot().breakerState, BREAKER_STATES.TRIPPED_STAGNANT);

  // P1-5: User submitting a new <user-query> automatically resets consecutiveContinues & TRIPPED_STAGNANT!
  const newUserQuery = el(tab.doc, 'user-query', {}, ['Now write the unit tests']);
  tab.main.appendChild(newUserQuery);
  triggerMutation(tab, tab.main, [newUserQuery]);
  assert.equal(tab.engine.getStateSnapshot().consecutiveContinues, 0);
  assert.equal(tab.engine.getStateSnapshot().breakerState, BREAKER_STATES.CLOSED);

  harness.dispose();
});

test('v0.1.3 [P1-3]: MAIN-world rAF shim captures native setTimeout, issues positive >0 handles, supports same-frame cancelAnimationFrame, rescues visible->hidden in-flight frames, and guarantees monotonic timestamps', async () => {
  let visibilityHandler = null;
  let currentPerfNow = 500;
  const nativeRafQueue = new Map();
  let nextNativeRafId = 1;
  let zonePatchedSetTimeoutCalls = 0;

  const mockDoc = {
    hidden: false,
    addEventListener: (type, fn) => {
      if (type === 'visibilitychange') visibilityHandler = fn;
    },
  };
  const mockWin = {
    performance: { now: () => currentPerfNow },
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id),
    requestAnimationFrame: (cb) => {
      const id = nextNativeRafId++;
      nativeRafQueue.set(id, cb);
      return id;
    },
    cancelAnimationFrame: (id) => {
      nativeRafQueue.delete(id);
    },
  };

  // Install at document_start BEFORE Zone.js patches window.setTimeout
  assert.equal(installMainWorldRafKeepalive(mockWin, mockDoc), true);
  assert.equal(Object.keys(mockWin).includes('__GWAP_RAF_KEEPALIVE__'), false, 'Zero enumerable window properties');
  assert.equal(mockWin.requestAnimationFrame.name, 'requestAnimationFrame');

  // Simulate Zone.js overwriting window.setTimeout AFTER document_start
  mockWin.setTimeout = (fn, ms) => {
    zonePatchedSetTimeoutCalls += 1;
    return setTimeout(fn, ms);
  };

  // 1. Queue rAF while VISIBLE, then switch to HIDDEN before vsync -> in-flight frame MUST be rescued!
  let rescuedTs = null;
  const fgHandle = mockWin.requestAnimationFrame((ts) => {
    rescuedTs = ts;
  });
  assert.ok(fgHandle > 0, 'Virtual rAF handle must be a positive integer > 0');
  assert.equal(nativeRafQueue.size, 1);

  mockDoc.hidden = true;
  currentPerfNow = 540;
  visibilityHandler?.();
  assert.equal(nativeRafQueue.size, 0, 'Native frozen rAF must be cancelled on hide');

  await new Promise((r) => setTimeout(r, 55));
  assert.equal(rescuedTs, 540, 'In-flight foreground rAF must fire via unpatched hidden timer');
  assert.equal(zonePatchedSetTimeoutCalls, 0, 'Must use unpatched native setTimeout captured before Zone.js');

  // 2. Same-frame cancelAnimationFrame: cb1 cancels id2 during the same batch -> cb2 MUST NOT fire!
  const executedOrder = [];
  let id2 = 0;
  const id1 = mockWin.requestAnimationFrame(() => {
    executedOrder.push('cb1');
    mockWin.cancelAnimationFrame(id2);
  });
  id2 = mockWin.requestAnimationFrame(() => {
    executedOrder.push('cb2_SHOULD_BE_CANCELLED');
  });
  assert.ok(id1 > 0 && id2 > id1);

  currentPerfNow = 600;
  await new Promise((r) => setTimeout(r, 55));
  assert.deepEqual(executedOrder, ['cb1'], 'Same-frame cancelAnimationFrame(id2) inside cb1 must suppress cb2');

  // 3. Monotonic timestamp guarantee across hidden -> visible transition even if native vsync passes slightly older ts
  mockDoc.hidden = false;
  let fgTsAfterReturn = null;
  mockWin.requestAnimationFrame((ts) => {
    fgTsAfterReturn = ts;
  });
  for (const [, cb] of nativeRafQueue.entries()) {
    cb(580); // Slightly older vsync timestamp than hidden 600ms
  }
  assert.equal(fgTsAfterReturn, 600, 'Frame timestamps must never move backward');
});

test('v0.1.3 [P2-1 & P2-3]: Bundler rejects non-relative/aliased imports without swallowing code, /gem/* routes work, Popup debounces customAllowLabels & displays tab titles, and Navigation API triggers SPA route reset', async () => {
  // P2-1: Non-relative import followed by relative import throws cleanly instead of silently swallowing code between them!
  const dangerousSource = [
    "import ext from 'some-pkg';",
    'export const IMPORTANT_LOGIC = 123;',
    "import { x } from './local.mjs';",
  ].join('\n');
  assert.throws(
    () => transformModuleSource(dangerousSource, 'test.mjs'),
    /Non-relative import is not allowed/,
  );
  assert.throws(
    () => transformModuleSource("import { a as b } from './local.mjs';\nexport const v = b;", 'alias.mjs'),
    /Aliased or namespace import is not supported/,
  );

  // Template literal containing import/export lines inside code body is preserved intact
  const templateWithImport = [
    "import { a } from './dep.mjs';",
    'export const snippet = `',
    "import foo from './bar.mjs';",
    'export function keepMe() {}',
    '`;',
  ].join('\n');
  const transformed = transformModuleSource(templateWithImport, 'tpl.mjs');
  assert.ok(transformed.includes("import foo from './bar.mjs';") && transformed.includes('export function keepMe() {}'));

  // P2-3: Singular /gem/<id> routes allowed while plural /gems management pages remain blocked
  assert.equal(isEligibleChatRoute('/gem/coding-partner'), true);
  assert.equal(isEligibleChatRoute('/u/0/gem/coding-partner/chat-99'), true);
  assert.equal(isEligibleChatRoute('/gems'), false);
  assert.equal(isEligibleChatRoute('/gems/view'), false);

  // P2-3: Popup displays human-readable tab.title and auto-saves customAllowLabels on debounced `input` event
  const byId = new Map();
  const makeUiEl = (tag) => {
    const handlers = new Map();
    const children = [];
    return {
      tagName: tag.toUpperCase(),
      value: '',
      checked: false,
      textContent: '',
      className: '',
      style: {},
      children,
      get firstChild() { return children[0] ?? null; },
      appendChild(c) { children.push(c); return c; },
      removeChild(c) {
        const i = children.indexOf(c);
        if (i !== -1) children.splice(i, 1);
        return c;
      },
      setAttribute() {},
      getAttribute() { return null; },
      addEventListener(t, fn) { handlers.set(t, fn); },
      trigger(t) { return handlers.get(t)?.(); },
    };
  };
  const popupDoc = {
    createElement: makeUiEl,
    getElementById: (id) => byId.get(id) ?? null,
  };
  for (const id of ['globalEnabled', 'approvalTier', 'autoAdvanceTask', 'autoClickContinue', 'showInPageHud', 'customAllowLabels', 'refreshTabsBtn', 'tabsList']) {
    byId.set(id, makeUiEl('div'));
  }

  const savedPolicies = [];
  const popupChrome = {
    runtime: {
      id: 'ext-id',
      sendMessage: async (msg) => {
        if (msg.type === MSG_TYPES.QUERY_ALL_TABS) {
          return {
            ok: true,
            tabs: [{ tabId: 42, title: 'Deep Research Architecture Audit', approvedCount: 3, breakerState: BREAKER_STATES.CLOSED }],
          };
        }
        return { ok: true };
      },
    },
    storage: {
      local: {
        get: async () => ({}),
        set: async (obj) => savedPolicies.push(obj[STORAGE_KEY_POLICY]),
      },
    },
  };

  const popup = initPopup({ document: popupDoc, chrome: popupChrome });
  await popup.ready;

  const rowTitleText = byId.get('tabsList').children[0].children[0].children[0].children[0].textContent;
  assert.ok(rowTitleText.includes('(#42)') && rowTitleText.includes('Deep Research'), `Expected title + #42, got "${rowTitleText}"`);

  // Simulate typing into customAllowLabels and closing popup after 260ms WITHOUT firing `change`
  byId.get('customAllowLabels').value = 'Run migration\n批准部署';
  byId.get('customAllowLabels').trigger('input');
  await new Promise((r) => setTimeout(r, 290));
  assert.deepEqual(savedPolicies.at(-1)?.customAllowLabels, ['Run migration', '批准部署']);

  // P1-5: Chrome Navigation API `navigatesuccess` triggers SPA route update cleanly
  let navSuccessListener = null;
  const bootDoc = createMockDocument('/app/c1', false).doc;
  const bootLoc = { pathname: '/app/c1', href: 'https://gemini.google.com/app/c1' };
  const bootWin = {
    location: bootLoc,
    addEventListener: () => {},
    removeEventListener: () => {},
    navigation: {
      addEventListener: (type, fn) => {
        if (type === 'navigatesuccess') navSuccessListener = fn;
      },
      removeEventListener: () => {},
    },
  };
  const booted = bootContentScript({
    window: bootWin,
    document: bootDoc,
    location: bootLoc,
    navigator: {},
    chrome: {
      runtime: { id: 'ext-id', connect: () => null, onMessage: { addListener: () => {}, removeListener: () => {} } },
      storage: { local: { get: async () => ({}) }, onChanged: { addListener: () => {}, removeListener: () => {} } },
    },
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(typeof navSuccessListener, 'function');
  bootLoc.pathname = '/gem/my-custom-gem/chat-2';
  navSuccessListener();
  assert.equal(booted.getEngine().getStateSnapshot().routePath, '/gem/my-custom-gem/chat-2');
  booted.teardown();
});

test('v0.1.3 [@pstack interrogate 5 findings]: >2000-char growing responses never false-trip trivial_delta, cold-boot onConnect merges session state, detachPort preserves state across transient disconnects, contacts/screen-share blocked, and inline import comments parse cleanly', async () => {
  // 1. Long >2000-char responses growing by +1500 chars across 3 Continues MUST NOT false-trip trivial_delta_stagnation!
  const { doc, body, main } = createMockDocument('/app/long-stream', false);
  const resp = el(doc, 'model-response', { 'data-message-id': 'long-1' }, ['A'.repeat(2400)]);
  main.appendChild(resp);
  const ts = createTabSessionState('/app/long-stream', 1000);

  // Continue #1 (2400 chars)
  const r1 = evaluateCandidateWithBreaker({
    root: body,
    candidate: { tier: ACTION_TIERS.CONTINUE_STREAM },
    policyConfig: DEFAULT_POLICY_CONFIG,
    tabState: ts,
    nowMs: 5000,
  });
  assert.equal(r1.decision, 'EXECUTE_NOW');
  assert.equal(r1.responseLength, 2400);
  ts.consecutiveContinues = 1;
  ts.lastResponseLength = r1.responseLength;
  ts.recentResponseFingerprints.push(r1.responseFingerprint);

  // Continue #2 (grows to 3900 chars with distinct content)
  resp.textContent = 'A'.repeat(2400) + ' ' + 'BetaSegment '.repeat(130);
  const r2 = evaluateCandidateWithBreaker({
    root: body,
    candidate: { tier: ACTION_TIERS.CONTINUE_STREAM },
    policyConfig: DEFAULT_POLICY_CONFIG,
    tabState: ts,
    nowMs: 10_000,
  });
  assert.equal(r2.decision, 'EXECUTE_NOW');
  assert.ok(r2.responseLength > 3800);
  ts.consecutiveContinues = 2;
  ts.lastResponseLength = r2.responseLength;
  ts.recentResponseFingerprints.push(r2.responseFingerprint);

  // Continue #3 (grows to 5500 chars — previously capped 2000-char slice caused 2000 - 2000 === 0 false trip!)
  resp.textContent = resp.textContent + ' ' + 'GammaConclusion '.repeat(110);
  const r3 = evaluateCandidateWithBreaker({
    root: body,
    candidate: { tier: ACTION_TIERS.CONTINUE_STREAM },
    policyConfig: DEFAULT_POLICY_CONFIG,
    tabState: ts,
    nowMs: 15_000,
  });
  assert.equal(r3.decision, 'EXECUTE_NOW', 'Actively growing >2000-char response must never false-trip stagnation');
  assert.equal(ts.breakerState, BREAKER_STATES.CLOSED);

  // 2. Cold-boot onConnect BEFORE storage.session hydration merges persisted pause override & approvedCount,
  //    AND transient port disconnect preserves tab state instead of deleting the entry!
  const sessionStore = {
    [SESSION_KEY_TABS]: [
      {
        tabId: 909,
        title: 'Paused Long Task',
        approvedCount: 8,
        tabEnabledOverride: false,
        breakerState: BREAKER_STATES.TRIPPED_QUOTA,
        breakerReason: 'quota exceeded',
      },
    ],
  };
  let onConnectFn = null;
  const chromeMock = {
    runtime: {
      onInstalled: { addListener: () => {}, removeListener: () => {} },
      onConnect: { addListener: (fn) => { onConnectFn = fn; }, removeListener: () => {} },
      onMessage: { addListener: () => {}, removeListener: () => {} },
    },
    tabs: {
      onRemoved: { addListener: () => {}, removeListener: () => {} },
      query: async () => [{ id: 909, url: 'https://gemini.google.com/app/909' }],
      update: async () => {},
    },
    storage: {
      onChanged: { addListener: () => {}, removeListener: () => {} },
      local: { get: async () => ({}) },
      session: {
        get: async () => {
          await new Promise((r) => setTimeout(r, 25));
          return { ...sessionStore };
        },
        set: async (obj) => Object.assign(sessionStore, obj),
      },
    },
    alarms: { onAlarm: { addListener: () => {}, removeListener: () => {} }, create: async () => {} },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
  };

  const sw = initBackgroundServiceWorker({ chromeApi: chromeMock });
  const portPosted = [];
  let portDisconnectFn = null;
  const earlyPort = {
    name: PORT_NAME_KEEPALIVE,
    sender: { tab: { id: 909, url: 'https://gemini.google.com/app/909', title: 'Paused Long Task' } },
    postMessage: (m) => portPosted.push(m),
    onMessage: { addListener: () => {} },
    onDisconnect: { addListener: (fn) => { portDisconnectFn = fn; } },
  };

  // Connect port BEFORE 25ms storage.session hydration finishes
  onConnectFn(earlyPort);
  await sw.ready;
  await new Promise((r) => setTimeout(r, 10));

  const hydratedEntry = sw.registry.get(909);
  assert.equal(hydratedEntry.tabEnabledOverride, false, 'Cold-boot early port must merge persisted pause override');
  assert.equal(hydratedEntry.approvedCount, 8);
  assert.equal(hydratedEntry.breakerState, BREAKER_STATES.TRIPPED_QUOTA);
  assert.ok(
    portPosted.some((m) => m.type === MSG_TYPES.SET_TAB_OVERRIDE && m.enabled === false),
    'Merged pause override must be pushed down to the early-connected Port',
  );

  // Transient Port disconnect marks entry.port = null without wiping tab state
  portDisconnectFn();
  const afterDisc = sw.registry.get(909);
  assert.ok(afterDisc, 'Transient port disconnect must NOT delete tab entry before tabs.onRemoved');
  assert.equal(afterDisc.port, null);
  assert.equal(afterDisc.tabEnabledOverride, false);
  assert.equal(afterDisc.approvedCount, 8);
  sw.dispose();

  // 3. Contacts & screen-sharing dynamic_allow labels are blocked
  for (const sensitive of [
    'Allow Gemini to access your contacts',
    'Allow Gemini to share your screen',
    '允许读取通讯录',
    '允许共享屏幕',
  ]) {
    assert.equal(scoreActionLabel(sensitive, DEFAULT_POLICY_CONFIG), null, `Must block "${sensitive}"`);
  }

  // 4. Header relative import with trailing // inline comment parses cleanly in build.mjs
  const withInlineComment = "import { foo } from './foo.mjs'; // local helper\nexport const bar = 1;";
  assert.equal(transformModuleSource(withInlineComment, 'inline-comment.mjs'), 'const bar = 1;');
});
