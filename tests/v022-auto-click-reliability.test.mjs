import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MSG_TYPES,
  STORAGE_KEY_POLICY,
  normalizePolicyConfig,
} from '../src/shared/contracts.mjs';
import {
  isCandidateTemporarilySettling,
  isElementVisibleAndEnabled,
} from '../src/shared/dom-walker.mjs';
import { selectBestActions } from '../src/shared/matcher.mjs';
import { isStopOrStreamingElement } from '../src/content/circuit-breaker.mjs';
import { createContentAutoPilot } from '../src/content/engine.mjs';
import { bootContentScript } from '../src/content/index.mjs';
import { installMainWorldRafKeepalive } from '../src/content/raf-keepalive-main.mjs';
import { createMockDocument, createVirtualClock, triggerMutation } from './e2e/harness-fixture.mjs';

const DEFAULT_POLICY = normalizePolicyConfig();

function makeChromeStub(onPortCreated = null, storedPolicy = {}) {
  return {
    runtime: {
      id: 'ext-v022',
      connect: ({ name }) => {
        const listeners = new Set();
        const discListeners = new Set();
        const port = {
          name,
          posted: [],
          postMessage(msg) {
            this.posted.push(msg);
          },
          disconnect() {
            for (const fn of Array.from(discListeners)) fn();
          },
          onMessage: {
            addListener(fn) {
              listeners.add(fn);
            },
          },
          onDisconnect: {
            addListener(fn) {
              discListeners.add(fn);
            },
          },
          sendFromSw(msg) {
            for (const fn of Array.from(listeners)) fn(msg);
          },
        };
        onPortCreated?.(port);
        return port;
      },
      onMessage: { addListener() {}, removeListener() {} },
    },
    storage: {
      local: { get: async () => storedPolicy, set: async () => {} },
      onChanged: { addListener() {}, removeListener() {} },
    },
  };
}

test('v0.2.2 [Repro-1]: Foreground 250ms CSS enter animation (opacity:0 / pointer-events:none across 120ms debounce) settles and auto-clicks without requiring user page click', () => {
  const clock = createVirtualClock(10_000);
  const { doc, win, main, observerInstances } = createMockDocument('/app/fg-anim', false);
  const tabCtx = { observerInstances };

  const engine = createContentAutoPilot({
    document: doc,
    window: win,
    chrome: makeChromeStub(),
    navigator: {},
    location: win.location,
    timerApi: clock.createUnthrottledTimerApi('fg-tab'),
  });
  engine.start();

  const turn = doc.createElement('model-response', { 'data-message-id': 'm-fg-1' });
  const card = doc.createElement('mat-card', { class: 'tool-confirmation-card' });
  const btn = doc.createElement('button');
  btn.textContent = '始终允许';

  let animPlayState = 'running';
  card._style.opacity = '0';
  card._style.pointerEvents = 'none';
  card.getAnimations = () => [{ playState: animPlayState }];
  btn._style.opacity = '1';
  btn._style.pointerEvents = 'none';
  btn.getAnimations = () => [];

  card.appendChild(btn);
  turn.appendChild(card);
  main.appendChild(turn);
  triggerMutation(tabCtx, main, [turn]);

  clock.advanceBy(130);
  assert.equal(btn.clickCount, 0, 'Foreground button must wait while enter animation is still pointer-locked');

  clock.advanceBy(120);
  animPlayState = 'finished';
  card._style.opacity = '1';
  card._style.pointerEvents = 'auto';
  btn._style.pointerEvents = 'auto';

  clock.advanceBy(350);
  assert.equal(
    btn.clickCount,
    1,
    'Foreground confirmation card MUST auto-click after 250ms CSS enter animation finishes without user clicking the page',
  );

  engine.stop();
});

test('v0.2.2 [Repro-2]: Background hidden tab clicks parent-card enter animation (card opacity:0 + inherited pointer-events:none on button) immediately and recovers via settle/PING if finished post-debounce', () => {
  const clock = createVirtualClock(20_000);
  const { doc, win, main, observerInstances } = createMockDocument('/app/bg-card-anim', true);
  const tabCtx = { observerInstances };
  let activePort = null;

  const engine = createContentAutoPilot({
    document: doc,
    window: win,
    chrome: makeChromeStub((p) => {
      activePort = p;
    }),
    navigator: {},
    location: win.location,
    timerApi: clock.createUnthrottledTimerApi('bg-tab'),
  });
  engine.start();

  const turnA = doc.createElement('model-response', { 'data-message-id': 'm-bg-a' });
  const cardA = doc.createElement('mat-card', { class: 'tool-confirmation-card' });
  const btnA = doc.createElement('button');
  btnA.textContent = '始终允许';

  cardA._style.opacity = '0';
  cardA._style.pointerEvents = 'none';
  cardA.getAnimations = () => [{ playState: 'running' }];
  btnA._style.opacity = '1';
  btnA._style.pointerEvents = 'none';
  btnA.getAnimations = () => [];

  cardA.appendChild(btnA);
  turnA.appendChild(cardA);
  main.appendChild(turnA);
  triggerMutation(tabCtx, main, [turnA]);

  clock.advanceBy(150);
  assert.equal(
    btnA.clickCount,
    1,
    'Hidden tab must tolerate inherited pointer-events:none when ancestor card has running opacity:0 enter animation',
  );
  turnA.remove();

  const turnB = doc.createElement('model-response', { 'data-message-id': 'm-bg-b' });
  const cardB = doc.createElement('mat-card', { class: 'tool-confirmation-card' });
  const btnB = doc.createElement('button');
  btnB.textContent = '允许';
  btnB.disabled = true;
  cardB.appendChild(btnB);
  turnB.appendChild(cardB);
  main.appendChild(turnB);
  triggerMutation(tabCtx, main, [turnB]);

  clock.advanceBy(1000);
  assert.equal(btnB.clickCount, 0);

  btnB.disabled = false;
  clock.advanceBy(30_000);
  activePort.sendFromSw({ type: MSG_TYPES.PING, ts: clock.now() });
  assert.equal(
    btnB.clickCount,
    1,
    'Hidden tab receiving 30s alarm PING must re-scan and never stay stuck behind lastScannedGeneration',
  );

  engine.stop();
});

test('v0.2.2 [Repro-3]: Lazy Web Component attachShadow() occurring >200ms after Light-DOM insertion triggers scan and clicks in both foreground and background', async () => {
  const clock = createVirtualClock(50_000);
  const { doc, win, main, observerInstances } = createMockDocument('/app/lazy-shadow', true);
  const tabCtx = { observerInstances };

  const docListeners = new Map();
  doc.addEventListener = (type, fn) => {
    if (!docListeners.has(type)) docListeners.set(type, new Set());
    docListeners.get(type).add(fn);
  };
  doc.removeEventListener = (type, fn) => docListeners.get(type)?.delete(fn);
  doc.dispatchEvent = (evt) => {
    for (const fn of Array.from(docListeners.get(evt?.type) || [])) fn(evt);
    return true;
  };
  doc.documentElement = { dataset: {} };

  win.addEventListener = () => {};
  win.removeEventListener = () => {};
  win.setTimeout = (fn, ms) => clock.schedule(fn, ms, 'main');
  win.clearTimeout = (id) => clock.clear(id);
  win.requestAnimationFrame = (cb) => clock.schedule(() => cb(clock.now()), 16, 'raf');
  win.cancelAnimationFrame = (id) => clock.clear(id);
  win.Event = class MockEvent {
    constructor(type) {
      this.type = type;
    }
  };

  const MockElemProto = Object.getPrototypeOf(main);
  const HOOK_SYM = Symbol.for('__gwap_shadow_hook_v1__');
  win.Element = { prototype: MockElemProto };
  const origAttachShadow = MockElemProto.attachShadow;

  try {
    let connectedPort = null;
    installMainWorldRafKeepalive(win, doc);
    const booted = bootContentScript({
      window: win,
      document: doc,
      location: win.location,
      navigator: {},
      chrome: makeChromeStub((p) => { connectedPort = p; }),
    });

    await new Promise((r) => setTimeout(r, 10));
    const engine = booted.getEngine();
    assert.ok(engine);

    const turn = doc.createElement('model-response', { 'data-message-id': 'm-lazy' });
    const card = doc.createElement('div', { class: 'tool-confirmation-card' });
    const customHost = doc.createElement('gemini-lazy-permission-action');
    card.appendChild(customHost);
    turn.appendChild(card);
    main.appendChild(turn);
    triggerMutation(tabCtx, main, [turn]);

    await new Promise((r) => setTimeout(r, 170));

    const sr = customHost.attachShadow({ mode: 'open' });
    const btn = doc.createElement('button');
    btn.textContent = '始终允许';
    sr.appendChild(btn);

    clock.advanceBy(50);
    connectedPort.sendFromSw({ type: MSG_TYPES.WAKE_TICK, reason: 'sw_active_poll', sentAt: clock.now() });

    assert.equal(
      btn.clickCount,
      1,
      'Lazy attachShadow() after initial 120ms debounce MUST wake isolated-world engine and auto-click button',
    );

    booted.teardown();
  } finally {
    MockElemProto.attachShadow = origAttachShadow;
    try {
      delete MockElemProto[HOOK_SYM];
    } catch {
      // non-configurable symbol in single-world environment
    }
  }
});

test('v0.2.2 [Repro-4]: Hot-reload race — stale Isolated World teardown() after extension reload MUST NOT clobber dataset.gwapActive="1" owned by newly booted Isolated World', async () => {
  const sharedDataset = {};
  const makeIsolatedEnv = (extInstanceLabel) => {
    const { doc, win } = createMockDocument('/app/hot-reload', true);
    doc.documentElement = { dataset: sharedDataset };
    doc.addEventListener = () => {};
    doc.removeEventListener = () => {};
    win.addEventListener = () => {};
    win.removeEventListener = () => {};
    return {
      window: win,
      document: doc,
      location: win.location,
      navigator: {},
      chrome: makeChromeStub(),
      label: extInstanceLabel,
    };
  };

  const oldWorld = bootContentScript(makeIsolatedEnv('old-v020'));
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(sharedDataset.gwapActive, '1');

  const newWorld = bootContentScript(makeIsolatedEnv('new-v022'));
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(sharedDataset.gwapActive, '1');

  oldWorld.teardown();
  assert.equal(
    sharedDataset.gwapActive,
    '1',
    'Stale Isolated World teardown() must NOT overwrite dataset.gwapActive back to "0" after newer Isolated World took ownership',
  );

  newWorld.teardown();
  assert.equal(
    sharedDataset.gwapActive,
    '0',
    'Current owning Isolated World teardown() must still set dataset.gwapActive to "0"',
  );
});

test('v0.2.2 [Repro-5]: Streaming detector recognizes Gemini "停止回应" / "Stop response" labels during long agent runs', () => {
  const { doc } = createMockDocument('/app/long-agent', true);
  for (const label of ['停止回应', '停止回應', '停止运行', 'Stop response']) {
    const btn = doc.createElement('button', { 'aria-label': label });
    assert.equal(
      isStopOrStreamingElement(btn),
      true,
      `isStopOrStreamingElement must recognize "${label}" so background agent runs stay in active polling`,
    );
  }
});

test('v0.2.2 [Interrogate-1]: Permanently disabled button inside infinite CSS spinner ancestor bounds animation_settle retries to <= 1500ms on idle tabs', () => {
  const clock = createVirtualClock(70_000);
  const { doc, win, main } = createMockDocument('/app/idle-spinner', false);
  const settleTicks = [];

  const engine = createContentAutoPilot({
    document: doc,
    window: win,
    chrome: makeChromeStub((p) => {
      const origPost = p.postMessage.bind(p);
      p.postMessage = (msg) => {
        if (msg.type === MSG_TYPES.SCHEDULE_TICK && msg.reason === 'animation_settle') {
          settleTicks.push({ t: clock.now(), delayMs: msg.delayMs });
        }
        origPost(msg);
      };
    }),
    navigator: {},
    location: win.location,
    timerApi: clock.createUnthrottledTimerApi('idle-spinner'),
  });

  const turn = doc.createElement('model-response', { 'data-message-id': 'm-spin' });
  const card = doc.createElement('mat-card', { class: 'tool-confirmation-card' });
  card.getAnimations = () => [{ playState: 'running' }];
  const btn = doc.createElement('button');
  btn.textContent = '始终允许';
  btn.disabled = true;
  btn.getAnimations = () => [];
  card.appendChild(btn);
  turn.appendChild(card);
  main.appendChild(turn);

  engine.start();
  clock.advanceBy(10_000);

  assert.ok(
    settleTicks.length <= 12,
    `animation_settle retries must stop after 1500ms cap, got ${settleTicks.length} ticks`,
  );
  assert.equal(
    isCandidateTemporarilySettling(btn, { recentMutationAgeMs: Infinity }),
    false,
  );
  assert.equal(btn.clickCount, 0);

  engine.stop();
});

test('v0.2.2 [Interrogate-2]: Multi-card page (Card 1 ready + Card 2 mid-animation) clicks Card 1 immediately and preserves animation_settle retry for Card 2', () => {
  const clock = createVirtualClock(80_000);
  const { doc, win, main, observerInstances } = createMockDocument('/app/multi-card', false);
  const tabCtx = { observerInstances };

  const engine = createContentAutoPilot({
    document: doc,
    window: win,
    chrome: makeChromeStub(),
    navigator: {},
    location: win.location,
    timerApi: clock.createUnthrottledTimerApi('multi-card'),
  });
  engine.start();

  const turn1 = doc.createElement('model-response', { 'data-message-id': 'm-c1' });
  const card1 = doc.createElement('mat-card', { class: 'tool-confirmation-card' });
  const btn1 = doc.createElement('button');
  btn1.textContent = '始终允许';
  card1.appendChild(btn1);
  turn1.appendChild(card1);

  const turn2 = doc.createElement('model-response', { 'data-message-id': 'm-c2' });
  const card2 = doc.createElement('mat-card', { class: 'tool-confirmation-card' });
  let anim2 = 'running';
  card2._style.opacity = '0';
  card2._style.pointerEvents = 'none';
  card2.getAnimations = () => [{ playState: anim2 }];
  const btn2 = doc.createElement('button');
  btn2.textContent = '允许';
  btn2._style.opacity = '1';
  btn2._style.pointerEvents = 'none';
  btn2.getAnimations = () => [];
  card2.appendChild(btn2);
  turn2.appendChild(card2);

  main.appendChild(turn1);
  main.appendChild(turn2);
  triggerMutation(tabCtx, main, [turn1, turn2]);

  // 120ms debounce + 180ms foreground clickDelayMs = 300ms for Card 1; Card 2 is still mid-350ms animation
  clock.advanceBy(310);
  assert.equal(btn1.clickCount, 1, 'Ready Card 1 must click after 120ms debounce + 180ms clickDelayMs');
  assert.equal(btn2.clickCount, 0, 'Mid-animation Card 2 must wait while pointer-events: none');

  // Card 2 finishes its 350ms CSS enter animation with ZERO new DOM mutations
  clock.advanceBy(40);
  anim2 = 'finished';
  card2._style.opacity = '1';
  card2._style.pointerEvents = 'auto';
  btn2._style.pointerEvents = 'auto';

  clock.advanceBy(450);
  assert.equal(btn2.clickCount, 1, 'Card 2 must auto-click via preserved animation_settle timer without new DOM mutation');

  engine.stop();
});

test('v0.2.2 [Interrogate-3]: Foreground tab rejects pointer-events:none button while hidden tab relies on real disabled/aria-disabled/display:none attributes', () => {
  const { doc: fgDoc, main: fgMain } = createMockDocument('/app/fg-pe-none', false);
  const fgCard = fgDoc.createElement('mat-card', { class: 'tool-confirmation-card' });
  const fgBtn = fgDoc.createElement('button');
  fgBtn.textContent = '始终允许';
  fgBtn._style.pointerEvents = 'none';
  fgCard.appendChild(fgBtn);
  fgMain.appendChild(fgCard);
  assert.equal(isElementVisibleAndEnabled(fgBtn), false);

  const { doc: bgDoc, main: bgMain } = createMockDocument('/app/bg-disabled', true);
  const bgCard = bgDoc.createElement('mat-card', { class: 'tool-confirmation-card' });
  const bgDisabledBtn = bgDoc.createElement('button', { 'aria-disabled': 'true' });
  bgDisabledBtn.textContent = '始终允许';
  bgCard.appendChild(bgDisabledBtn);
  bgMain.appendChild(bgCard);
  assert.equal(isElementVisibleAndEnabled(bgDisabledBtn), false);
  assert.equal(selectBestActions(bgDoc.body, DEFAULT_POLICY, { routePath: '/app/bg-disabled' }, Date.now()).length, 0);
});

test('v0.2.2 [Interrogate-4]: Detached attachShadow emits zero spurious signals, and unrelated live attachShadow bursts do not starve CONTINUE_STREAM settleWindowMs', async () => {
  const clock = createVirtualClock(90_000);
  const { doc, win, main, observerInstances } = createMockDocument('/app/shadow-settle', false);
  const tabCtx = { observerInstances };
  const dispatched = [];
  const docListeners = new Map();
  doc.addEventListener = (type, fn) => {
    if (!docListeners.has(type)) docListeners.set(type, new Set());
    docListeners.get(type).add(fn);
  };
  doc.removeEventListener = (type, fn) => docListeners.get(type)?.delete(fn);
  doc.dispatchEvent = (evt) => {
    dispatched.push(evt.type);
    for (const fn of Array.from(docListeners.get(evt?.type) || [])) fn(evt);
    return true;
  };
  doc.documentElement = { dataset: { gwapActive: '1' } };
  win.Event = class MockEvent {
    constructor(type) {
      this.type = type;
    }
  };

  const MockElemProto = Object.getPrototypeOf(main);
  const HOOK_SYM = Symbol.for('__gwap_shadow_hook_v1__');
  win.Element = { prototype: MockElemProto };
  const origAttachShadow = MockElemProto.attachShadow;

  try {
    installMainWorldRafKeepalive(win, doc);

    // 1. Detached off-DOM element attachShadow must NOT emit __gwap_shadow_attached__
    const detached = doc.createElement('detached-widget');
    detached.isConnected = false;
    detached.attachShadow({ mode: 'open' });
    await Promise.resolve();
    assert.equal(dispatched.length, 0, 'Detached off-DOM attachShadow must emit 0 events');

    // 2. Live CONTINUE_STREAM chip must NOT be starved by unrelated connected attachShadow every 500ms
    const engine = createContentAutoPilot({
      document: doc,
      window: win,
      chrome: makeChromeStub(),
      navigator: {},
      location: win.location,
      timerApi: clock.createUnthrottledTimerApi('continue-no-starve'),
    });
    engine.start();

    const turn = doc.createElement('model-response', { 'data-message-id': 'm-cont' });
    const btn = doc.createElement('button');
    btn.textContent = 'Continue generating';
    turn.appendChild(btn);
    main.appendChild(turn);
    triggerMutation(tabCtx, main, [turn]);

    for (let i = 0; i < 6; i++) {
      clock.advanceBy(500);
      const unrelatedIcon = doc.createElement(`lazy-icon-${i}`);
      main.appendChild(unrelatedIcon);
      unrelatedIcon.attachShadow({ mode: 'open' });
      engine.notifyShadowRootAttached();
    }

    assert.equal(
      btn.clickCount,
      1,
      'CONTINUE_STREAM chip must click after settleWindowMs (~1.8s) even while unrelated attachShadow calls occur every 500ms',
    );
    engine.stop();
  } finally {
    MockElemProto.attachShadow = origAttachShadow;
    try {
      delete MockElemProto[HOOK_SYM];
    } catch {
      // ignore non-configurable symbol in single-world environment
    }
  }
});

test('v0.2.2 [Interrogate-5]: bootContentScript does not prematurely flip dataset.gwapActive="1" before storage hydration when globalEnabled is false', async () => {
  const sharedDataset = {};
  const { doc, win } = createMockDocument('/app/pre-hydrate', true);
  doc.documentElement = { dataset: sharedDataset };
  doc.addEventListener = () => {};
  doc.removeEventListener = () => {};
  win.addEventListener = () => {};
  win.removeEventListener = () => {};

  let resolveStorage;
  const delayedStoragePromise = new Promise((r) => {
    resolveStorage = r;
  });

  const booted = bootContentScript({
    window: win,
    document: doc,
    location: win.location,
    navigator: {},
    chrome: {
      ...makeChromeStub(),
      storage: {
        local: { get: () => delayedStoragePromise, set: async () => {} },
        onChanged: { addListener() {}, removeListener() {} },
      },
    },
  });

  assert.equal(
    sharedDataset.gwapActive,
    undefined,
    'dataset.gwapActive must NOT be set to "1" prior to reading stored policy',
  );
  assert.ok(sharedDataset.gwapOwner, 'Ownership token must still be claimed synchronously');

  resolveStorage({ [STORAGE_KEY_POLICY]: { globalEnabled: false } });
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(sharedDataset.gwapActive, '0', 'Hydrated globalEnabled=false must set gwapActive="0"');
  booted.teardown();
});
