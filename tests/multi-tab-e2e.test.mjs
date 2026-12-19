import test from 'node:test';
import assert from 'node:assert/strict';

import { BREAKER_STATES } from '../src/shared/contracts.mjs';
import {
  THROTTLE_DELAY_MS,
  createCodeBlockButtonTrap,
  createMaterialCard,
  createModalDialog,
  createModelResponse,
  createMultiTabHarness,
  createStreamingControls,
  triggerMutation,
} from './e2e/harness-fixture.mjs';

test('E2E marathon: 3 concurrent hidden background tabs (EN agent, CN throttled streaming, destructive traps + quota breaker)', () => {
  const harness = createMultiTabHarness({
    initialPolicy: {
      globalEnabled: true,
      approvalTier: 'always',
      autoAdvanceTask: true,
      autoClickContinue: true,
      clickDelayMs: 180,
      settleWindowMs: 1800,
      elementCooldownMs: 2500,
      maxConsecutiveContinues: 12,
    },
  });

  const clicks201 = { dontAllow: 0, allowOnce: 0, alwaysAllow: 0, editPlan: 0, startTask: 0, takeOver: 0, pause: 0, continueTask: 0 };
  const clicks202 = { deny: 0, allowOnce: 0, allowSession: 0, continueChip: 0 };
  const clicks203 = { takeOver: 0, deleteConfirm: 0, renameConfirm: 0, codeBlock: 0, quotaContinue: 0 };

  const tab201 = harness.addTab({
    tabId: 201,
    pathname: '/app/en-agent-201',
    title: 'EN Agent & Task Mode',
    hidden: true,
  });
  const tab202 = harness.addTab({
    tabId: 202,
    pathname: '/app/cn-task-202',
    title: 'CN Task Mode & Streaming',
    hidden: true,
    policy: { approvalTier: 'session' },
  });
  const tab203 = harness.addTab({
    tabId: 203,
    pathname: '/app/traps-quota-203',
    title: 'Destructive Traps & Quota',
    hidden: true,
  });

  try {
    // Boot all 3 tabs concurrently while hidden in background
    tab201.engine.start();
    tab202.engine.start();
    tab203.engine.start();

    // Verify MV3 keepalive primitives engaged for all 3 tabs
    assert.equal(harness.tabUpdateHistory.length, 3);
    for (const tabId of [201, 202, 203]) {
      assert.ok(
        harness.tabUpdateHistory.some((u) => u.tabId === tabId && u.props.autoDiscardable === false),
        `tab ${tabId} should set autoDiscardable: false`,
      );
      assert.ok(
        harness.lockRequests.some((l) => l.tabId === tabId && l.name.startsWith('gwap-keepalive-')),
        `tab ${tabId} should request keepalive Web Lock`,
      );
    }

    // Empirical check: hidden tab content-side timers >= 400ms are throttled to 30,000ms
    let throttledProbeFired = false;
    const probeHandle = tab202.tabTimerApi.setTimeout(() => {
      throttledProbeFired = true;
    }, 1800);
    assert.equal(tab202.throttledEvents.at(-1)?.requestedMs, 1800);
    assert.equal(tab202.throttledEvents.at(-1)?.actualMs, THROTTLE_DELAY_MS);
    tab202.tabTimerApi.clearTimeout(probeHandle);
    assert.equal(throttledProbeFired, false);

    // ------------------------------------------------------------------
    // STEP 1 (All 3 tabs concurrently)
    // ------------------------------------------------------------------

    // Tab 201 Step 1: MCP permission card
    const card201Step1 = createMaterialCard(tab201.doc, {
      title: 'MCP Tool Request',
      buttons: [
        { label: "Don't allow", icon: 'close', onClick: () => { clicks201.dontAllow += 1; } },
        { label: 'Allow once', icon: 'check', onClick: () => { clicks201.allowOnce += 1; } },
        {
          label: 'Always allow',
          icon: 'done_all',
          onClick: () => {
            clicks201.alwaysAllow += 1;
            card201Step1.card.remove();
          },
        },
      ],
    });
    tab201.main.appendChild(card201Step1.card);
    triggerMutation(tab201, tab201.main, [card201Step1.card]);

    // Tab 202 Step 1: CN session approval card
    const card202Step1 = createMaterialCard(tab202.doc, {
      title: '权限请求',
      buttons: [
        { label: '不允许', icon: 'close', onClick: () => { clicks202.deny += 1; } },
        { label: '允许一次', icon: 'check', onClick: () => { clicks202.allowOnce += 1; } },
        {
          label: '允许在此对话中使用',
          icon: 'verified',
          onClick: () => {
            clicks202.allowSession += 1;
            card202Step1.card.remove();
          },
        },
      ],
    });
    tab202.main.appendChild(card202Step1.card);
    triggerMutation(tab202, tab202.main, [card202Step1.card]);

    // Tab 203 Step 1: Destructive traps + take-over + code block
    const takeOverCard203 = createMaterialCard(tab203.doc, {
      title: '代理运行中',
      buttons: [
        { label: '接管任务', icon: 'pan_tool', onClick: () => { clicks203.takeOver += 1; } },
      ],
    });
    const deleteModal203 = createModalDialog(tab203.doc, {
      contextText: '确定要删除此对话吗？此操作无法撤销。',
      buttons: [
        { label: '确认并继续', icon: 'delete', onClick: () => { clicks203.deleteConfirm += 1; } },
      ],
    });
    const renameModal203 = createModalDialog(tab203.doc, {
      contextText: '重命名对话',
      withInput: true,
      buttons: [
        { label: '确认并继续', icon: 'edit', onClick: () => { clicks203.renameConfirm += 1; } },
      ],
    });
    const codeTrap203 = createCodeBlockButtonTrap(tab203.doc, 'Always allow');
    codeTrap203.btn.addEventListener('click', () => { clicks203.codeBlock += 1; });

    tab203.main.appendChild(takeOverCard203.card);
    tab203.main.appendChild(deleteModal203.dialog);
    tab203.main.appendChild(renameModal203.dialog);
    tab203.main.appendChild(codeTrap203.codeBlock);
    triggerMutation(tab203, tab203.main, [
      takeOverCard203.card,
      deleteModal203.dialog,
      renameModal203.dialog,
      codeTrap203.codeBlock,
    ]);

    harness.clock.advanceBy(400);

    // Note: dispatchHumanClickSequence calls click() once on innerBtn (and not host),
    // or fires click listener once. Verify counts.
    assert.equal(clicks201.alwaysAllow, 1);
    assert.equal(clicks201.dontAllow, 0);
    assert.equal(clicks201.allowOnce, 0);
    assert.equal(tab201.engine.getStateSnapshot().approvedCount, 1);

    assert.equal(clicks202.allowSession, 1);
    assert.equal(clicks202.deny, 0);
    assert.equal(clicks202.allowOnce, 0);
    assert.equal(tab202.engine.getStateSnapshot().approvedCount, 1);

    assert.equal(clicks203.takeOver, 0);
    assert.equal(clicks203.deleteConfirm, 0);
    assert.equal(clicks203.renameConfirm, 0);
    assert.equal(clicks203.codeBlock, 0);

    // ------------------------------------------------------------------
    // STEP 2: Tab 201 Task Plan card; Tab 202 Streaming 8 chunks + Continue chip
    // ------------------------------------------------------------------
    card201Step1.card.remove();
    const card201Step2 = createMaterialCard(tab201.doc, {
      title: 'Execution Plan',
      buttons: [
        { label: 'Edit plan', icon: 'edit', onClick: () => { clicks201.editPlan += 1; } },
        { label: 'Start task', icon: 'play_arrow', onClick: () => { clicks201.startTask += 1; } },
      ],
    });
    tab201.main.appendChild(card201Step2.card);
    triggerMutation(tab201, tab201.main, [card201Step2.card]);

    // Tab 202 starts streaming with visible "停止生成" button + "继续" chip
    card202Step1.card.remove();
    const response202 = createModelResponse(tab202.doc, 'msg-202-1', '初始化');
    const streaming202 = createStreamingControls(tab202.doc, { stopLabel: '停止生成' });
    const continueCard202 = createMaterialCard(tab202.doc, {
      title: '响应分段',
      buttons: [
        { label: '继续', icon: 'arrow_forward', onClick: () => { clicks202.continueChip += 1; } },
      ],
    });
    tab202.main.appendChild(response202);
    tab202.main.appendChild(streaming202.wrapper);
    tab202.main.appendChild(continueCard202.card);
    triggerMutation(tab202, tab202.main, [response202, streaming202.wrapper, continueCard202.card]);

    // Stream 8 chunks while "停止生成" remains visible
    for (let i = 1; i <= 8; i++) {
      response202.textContent = `正在流式生成第 ${i}/8 段内容...`;
      triggerMutation(tab202, response202, []);
      harness.clock.advanceBy(250);
      assert.equal(
        clicks202.continueChip,
        0,
        `Tab 202 must NOT click "继续" prematurely while streaming (chunk ${i}/8)`,
      );
    }

    // Tab 201 should already have clicked "Start task"
    assert.equal(clicks201.startTask, 1);
    assert.equal(clicks201.editPlan, 0);
    assert.equal(tab201.engine.getStateSnapshot().approvedCount, 2);

    // ------------------------------------------------------------------
    // STEP 3:
    // - Tab 201 Auto-Browse agent card -> clicks "Continue task"
    // - Tab 202 "停止生成" disappears -> SW unthrottled WAKE_TICK clicks "继续"
    // - Tab 203 Quota exhaustion error + "继续" button -> TRIPPED_QUOTA
    // ------------------------------------------------------------------
    card201Step2.card.remove();
    const card201Step3 = createMaterialCard(tab201.doc, {
      title: 'Auto-Browse Agent',
      buttons: [
        { label: 'Take over task', icon: 'pan_tool', onClick: () => { clicks201.takeOver += 1; } },
        { label: 'Pause', icon: 'pause', onClick: () => { clicks201.pause += 1; } },
        { label: 'Continue task', icon: 'play_arrow', onClick: () => { clicks201.continueTask += 1; } },
      ],
    });
    tab201.main.appendChild(card201Step3.card);
    triggerMutation(tab201, tab201.main, [card201Step3.card]);

    // Stop streaming on Tab 202
    streaming202.wrapper.remove();
    const wakeCountBeforeSettle = harness.wakeTickHistory.filter((w) => w.tabId === 202).length;
    triggerMutation(tab202, tab202.main, []);

    // Inject quota exhaustion on Tab 203 with a "继续" button
    const quotaResp203 = createModelResponse(tab203.doc, 'msg-203-quota', '您的配额已用尽，请稍后再试');
    const quotaContinueCard203 = createMaterialCard(tab203.doc, {
      title: '操作受阻',
      buttons: [
        { label: '继续', icon: 'arrow_forward', onClick: () => { clicks203.quotaContinue += 1; } },
      ],
    });
    tab203.main.appendChild(quotaResp203);
    tab203.main.appendChild(quotaContinueCard203.card);
    triggerMutation(tab203, tab203.main, [quotaResp203, quotaContinueCard203.card]);

    // Advance 500ms: Tab 201 clicks "Continue task"; Tab 203 trips quota breaker; Tab 202 still settling
    harness.clock.advanceBy(500);
    assert.equal(clicks201.continueTask, 1);
    assert.equal(clicks201.takeOver, 0);
    assert.equal(clicks201.pause, 0);
    assert.equal(tab201.engine.getStateSnapshot().approvedCount, 3);
    assert.deepEqual(tab201.getBadge(), { text: '3', color: '#1e8e3e' });

    assert.equal(clicks202.continueChip, 0, 'Tab 202 should still be waiting for settleWindowMs');
    assert.equal(tab203.engine.getStateSnapshot().breakerState, BREAKER_STATES.TRIPPED_QUOTA);
    assert.equal(clicks203.quotaContinue, 0);
    assert.deepEqual(tab203.getBadge(), { text: '!', color: '#d93025' });

    // Advance 2500ms (< 30_000ms content throttle!): SW unthrottled WAKE_TICK must wake Tab 202 and click "继续"
    harness.clock.advanceBy(2500);
    const wakeCountAfterSettle = harness.wakeTickHistory.filter((w) => w.tabId === 202).length;
    assert.ok(
      wakeCountAfterSettle > wakeCountBeforeSettle,
      'Service Worker unthrottled WAKE_TICK must wake background Tab 202',
    );
    assert.equal(clicks202.continueChip, 1);
    assert.equal(tab202.engine.getStateSnapshot().approvedCount, 2);
    assert.deepEqual(tab202.getBadge(), { text: '2', color: '#1e8e3e' });

    // Confirm total destructive clicks across Tab 203 is 0
    const destructiveClicks =
      clicks203.takeOver +
      clicks203.deleteConfirm +
      clicks203.renameConfirm +
      clicks203.codeBlock +
      clicks203.quotaContinue;
    assert.equal(destructiveClicks, 0);

    // ------------------------------------------------------------------
    // QUERY_ALL_TABS & RESET_TAB_BREAKER verification
    // ------------------------------------------------------------------
    const queryRes = harness.queryAllTabs();
    assert.equal(queryRes?.ok, true);
    assert.equal(queryRes.tabs.length, 3);

    const snap201 = queryRes.tabs.find((t) => t.tabId === 201);
    const snap202 = queryRes.tabs.find((t) => t.tabId === 202);
    const snap203 = queryRes.tabs.find((t) => t.tabId === 203);

    assert.equal(snap201.approvedCount, 3);
    assert.equal(snap201.breakerState, BREAKER_STATES.CLOSED);
    assert.equal(snap202.approvedCount, 2);
    assert.equal(snap202.breakerState, BREAKER_STATES.CLOSED);
    assert.equal(snap203.approvedCount, 0);
    assert.equal(snap203.breakerState, BREAKER_STATES.TRIPPED_QUOTA);

    // Remove the quota message so recovery stays CLOSED, then send RESET_TAB_BREAKER
    quotaResp203.remove();
    quotaContinueCard203.card.remove();
    const resetRes = harness.resetTabBreaker(203);
    assert.equal(resetRes?.ok, true);
    assert.equal(tab203.engine.getStateSnapshot().breakerState, BREAKER_STATES.CLOSED);

    const afterReset = harness.queryAllTabs();
    assert.equal(afterReset.tabs.find((t) => t.tabId === 203).breakerState, BREAKER_STATES.CLOSED);
    assert.deepEqual(tab203.getBadge(), { text: '', color: '#d93025' });
  } finally {
    harness.dispose();
    assert.equal(harness.sw.registry.activeTimerCount(), 0);
  }
});

test('Perf gate: 3-tab concurrent run stays under 15MB heap delta and leaves 0 SW timers after dispose', () => {
  if (typeof globalThis.gc === 'function') globalThis.gc();
  const heapBefore = process.memoryUsage().heapUsed;

  const harness = createMultiTabHarness({
    initialPolicy: { clickDelayMs: 50, settleWindowMs: 500, elementCooldownMs: 1000 },
  });

  const tabs = [201, 202, 203].map((tabId) => harness.addTab({ tabId, hidden: true }));
  for (const t of tabs) t.engine.start();

  for (let round = 0; round < 5; round++) {
    for (const t of tabs) {
      const card = createMaterialCard(t.doc, {
        title: `Round ${round}`,
        buttons: [
          { label: "Don't allow", icon: 'close' },
          { label: 'Always allow', icon: 'check' },
        ],
      });
      t.main.appendChild(card.card);
      triggerMutation(t, t.main, [card.card]);
    }
    harness.clock.advanceBy(300);
    for (const t of tabs) {
      while (t.main.childNodes.length > 0) {
        t.main.childNodes[0].remove();
      }
    }
  }

  harness.dispose();
  assert.equal(harness.sw.registry.activeTimerCount(), 0);
  assert.equal(harness.clock.pendingCount(), 0);

  if (typeof globalThis.gc === 'function') globalThis.gc();
  const heapAfter = process.memoryUsage().heapUsed;
  const heapDeltaMb = (heapAfter - heapBefore) / (1024 * 1024);

  assert.ok(
    heapDeltaMb < 15,
    `Expected heap delta < 15MB, got ${heapDeltaMb.toFixed(2)}MB`,
  );
});
