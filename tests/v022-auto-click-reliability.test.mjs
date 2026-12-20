import test from 'node:test';
import assert from 'node:assert/strict';

import { MSG_TYPES } from '../src/shared/contracts.mjs';
import { isStopOrStreamingElement } from '../src/content/circuit-breaker.mjs';
import { createContentAutoPilot } from '../src/content/engine.mjs';
import { bootContentScript } from '../src/content/index.mjs';
import { installMainWorldRafKeepalive } from '../src/content/raf-keepalive-main.mjs';
import { createMockDocument, createVirtualClock, triggerMutation } from './e2e/harness-fixture.mjs';

function makeChromeStub(onPortCreated = null) {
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
      local: { get: async () => ({}), set: async () => {} },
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
    installMainWorldRafKeepalive(win, doc);
    const booted = bootContentScript({
      window: win,
      document: doc,
      location: win.location,
      navigator: {},
      chrome: makeChromeStub(),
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
    await new Promise((r) => setTimeout(r, 180));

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
