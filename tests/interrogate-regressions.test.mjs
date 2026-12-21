import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { DEFAULT_POLICY_CONFIG, createTabSessionState } from '../src/shared/contracts.mjs';
import { extractCleanButtonLabel, resolveClickableTarget } from '../src/shared/dom-walker.mjs';
import { isEligibleChatRoute, scoreActionLabel, selectBestActions } from '../src/shared/matcher.mjs';
import {
  createMaterialCard,
  createModelResponse,
  createMultiTabHarness,
  triggerMutation,
} from './e2e/harness-fixture.mjs';

test('Interrogate Regression 1: Zero duplicate top-level declarations in dist/content.js, dist/service-worker.js, and dist/popup.js', () => {
  for (const rel of ['dist/content.js', 'dist/service-worker.js', 'dist/popup.js']) {
    const code = fs.readFileSync(path.resolve(rel), 'utf8');
    const declRegex = /^(?:async\s+)?(?:function|class|const|let|var)\s+([A-Za-z_$][\w$]*)\b/gm;
    const counts = new Map();
    let m;
    while ((m = declRegex.exec(code)) !== null) {
      counts.set(m[1], (counts.get(m[1]) || 0) + 1);
    }
    const dups = [...counts.entries()].filter(([, count]) => count > 1);
    assert.deepEqual(dups, [], `Unexpected duplicate declarations in ${rel}: ${JSON.stringify(dups)}`);
  }
});

test('Interrogate Regression 2: English stop/cancel/pause/unlink/close/clear phrases never match dynamic_allow', () => {
  const negativePhrases = [
    'Allow Gemini to stop recording',
    'Allow Gemini to cancel order',
    'Allow agent to pause task',
    'Allow tool to unlink account',
    'Always allow Gemini to unlink Drive',
    'Allow Chrome to close window',
    'Allow tool to clear database',
  ];
  for (const phrase of negativePhrases) {
    assert.equal(scoreActionLabel(phrase, DEFAULT_POLICY_CONFIG), null, `Must reject "${phrase}"`);
  }
});

test('Interrogate Regression 3-8: Multi-mat-card separation, whitespace Shadow DOM labels, 3-layer piercing, >800-char destructive cards, Shadow inputs, /app/settings route, and conversation-container wrapper', () => {
  assert.equal(isEligibleChatRoute('/app/settings'), false);
  assert.equal(isEligibleChatRoute('/u/0/app/settings'), false);

  const harness = createMultiTabHarness();
  const tab = harness.addTab({ tabId: 310, pathname: '/app/c1', hidden: false });
  const doc = tab.doc;
  const el = (tag, attrs = {}, children = []) => {
    const node = doc.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    for (const c of children) {
      node.appendChild(typeof c === 'string' ? doc.createTextNode(c) : c);
    }
    return node;
  };

  const btnHost = el('md-filled-button', {}, ['   \n   ']);
  const sr1 = btnHost.attachShadow({ mode: 'open' });
  const innerCustom = el('custom-inner-btn');
  const sr2 = innerCustom.attachShadow({ mode: 'open' });
  const nativeBtn = el('button', {}, [el('span', {}, ['Always allow'])]);
  sr2.appendChild(nativeBtn);
  sr1.appendChild(innerCustom);

  assert.equal(extractCleanButtonLabel(btnHost), 'Always allow');
  assert.equal(resolveClickableTarget(btnHost), nativeBtn);

  const card1Btn = el('button', {}, ['Allow once']);
  const card2Btn = el('button', {}, ['Start task']);
  const tree = el('div', { 'data-test-id': 'conversation-container' }, [
    el('main', {}, [
      el('model-response', {}, [
        el('mat-card', { class: 'mat-mdc-card' }, [card1Btn]),
        el('mat-card', { class: 'mat-mdc-card' }, [card2Btn]),
      ]),
    ]),
  ]);
  const selected = selectBestActions(tree, DEFAULT_POLICY_CONFIG, createTabSessionState('/app/c1'));
  assert.deepEqual(
    selected.map((s) => s.label).sort(),
    ['Allow once', 'Start task'],
  );

  const longPrefix = 'A'.repeat(1200);
  const destructiveCard = el('main', {}, [
    el('model-response', {}, [
      el('p', {}, [`${longPrefix} Are you sure you want to delete this account?`]),
      el('button', {}, ['Allow']),
    ]),
    el('div', { role: 'dialog' }, [
      el('p', {}, ['确认删除文件吗？此操作将永久移除数据']),
      el('button', {}, ['确认并继续']),
    ]),
    el('div', { role: 'dialog' }, [
      el('p', {}, ['This will revoke your API token immediately.']),
      el('button', {}, ['Confirm and continue']),
    ]),
  ]);
  assert.equal(selectBestActions(destructiveCard, DEFAULT_POLICY_CONFIG, createTabSessionState('/app/c2')).length, 0);

  const customForm = el('custom-rename-input');
  customForm.attachShadow({ mode: 'open' }).appendChild(el('input', { type: 'text' }));
  const shadowFormDialog = el('div', { role: 'dialog' }, [
    customForm,
    el('button', {}, ['Confirm and continue']),
  ]);
  assert.equal(selectBestActions(shadowFormDialog, DEFAULT_POLICY_CONFIG, createTabSessionState('/app/c3')).length, 0);

  harness.dispose();
});

test('Interrogate Regression 9-13: SW restart auto-reconnect, frozen background synchronous click, SPA route continuation reset, and immediate pause cancellation', () => {
  const harness = createMultiTabHarness({
    initialPolicy: { ...DEFAULT_POLICY_CONFIG, maxConsecutiveContinues: 1 },
  });

  const tabBg = harness.addTab({ tabId: 301, pathname: '/app/chat-1', hidden: true });
  const tabFg = harness.addTab({ tabId: 302, pathname: '/app/chat-fg', hidden: false });

  tabBg.engine.start();
  tabFg.engine.start();

  // #9 & #11: Simulate unexpected MV3 Service Worker restart disconnecting Tab 301's port
  const swEntry = harness.sw.registry.get(301);
  assert.ok(swEntry);
  swEntry.port.disconnect();

  let continueClicks = 0;
  const resp1 = createModelResponse(tabBg.doc, 'resp-1', 'Partial response text chunk 1');
  const contCard = createMaterialCard(tabBg.doc, {
    title: 'Continue chunk',
    buttons: [
      {
        label: 'Continue generating',
        onClick: () => {
          continueClicks += 1;
          contCard.card.remove();
        },
      },
    ],
  });
  tabBg.main.appendChild(resp1);
  tabBg.main.appendChild(contCard.card);
  triggerMutation(tabBg, tabBg.main, [resp1, contCard.card]);

  // Advance past port reconnect (60ms) + settleWindowMs (1800ms)
  harness.clock.advanceBy(2200);
  assert.equal(continueClicks, 1, 'Background tab must auto-reconnect to SW and fire settled Continue');
  assert.equal(tabBg.engine.getStateSnapshot().consecutiveContinues, 1);

  const queried = harness.queryAllTabs();
  assert.ok(queried.tabs.some((t) => t.tabId === 301), 'Reconnected Tab 301 must be registered in SW');

  // #10: Hidden background tab clicks permission button synchronously during scanNow without waiting on frozen timer
  let bgAllowClicks = 0;
  const allowCard = createMaterialCard(tabBg.doc, {
    title: 'Tool call',
    buttons: [
      {
        label: 'Always allow',
        onClick: () => {
          bgAllowClicks += 1;
          allowCard.card.remove();
        },
      },
    ],
  });
  tabBg.main.appendChild(allowCard.card);
  tabBg.engine.scanNow();
  assert.equal(bgAllowClicks, 1, 'Hidden tab must click synchronously during scanNow');

  // #12: Trip cap in chat-1, then SPA-navigate `/app/chat-1` -> `/app/chat-2` -> resets consecutiveContinues & TRIPPED_CAP
  const resp3 = createModelResponse(tabBg.doc, 'resp-3', 'Second turn truncated');
  const contCard2 = createMaterialCard(tabBg.doc, {
    title: 'Continue 2',
    buttons: [{ label: 'Continue', onClick: () => {} }],
  });
  tabBg.main.appendChild(resp3);
  tabBg.main.appendChild(contCard2.card);
  triggerMutation(tabBg, tabBg.main, [resp3, contCard2.card]);
  harness.clock.advanceBy(2200);
  assert.equal(tabBg.engine.getStateSnapshot().breakerState, 'TRIPPED_CAP');

  tabBg.win.location.pathname = '/app/chat-2';
  tabBg.engine.scanNow();
  assert.equal(tabBg.engine.getStateSnapshot().consecutiveContinues, 0);
  assert.equal(tabBg.engine.getStateSnapshot().breakerState, 'CLOSED');

  // #13: Foreground tab configured with clickDelayMs=180 queues click, then user pauses tab at +50ms -> click is cancelled!
  tabFg.engine.updatePolicy({ clickDelayMs: 180 });
  let fgClicks = 0;
  const fgCard = createMaterialCard(tabFg.doc, {
    title: 'MCP Permission',
    buttons: [
      {
        label: 'Always allow',
        onClick: () => {
          fgClicks += 1;
        },
      },
    ],
  });
  tabFg.main.appendChild(fgCard.card);
  tabFg.engine.scanNow();
  harness.clock.advanceBy(50);
  tabFg.engine.setTabOverride(false);
  harness.clock.advanceBy(300);
  assert.equal(fgClicks, 0, 'Pausing tab must cancel already-queued click before it fires');

  harness.dispose();
});
