import {
  ACTION_TIERS,
  BREAKER_STATES,
  CLICKED_AT_ATTR,
  MSG_TYPES,
  RAF_WAKE_EVENT,
  computeEffectiveEnabled,
  createTabSessionState,
  normalizePolicyConfig,
  normalizeTabOverride,
} from '../shared/contracts.mjs';
import { createTimerDriver } from '../shared/chrome-bridge.mjs';
import {
  collectCandidateButtonsFast,
  extractCleanButtonLabel,
  findAncestorAcrossShadow,
  isElementVisibleAndEnabled,
} from '../shared/dom-walker.mjs';
import {
  findTopmostBlockingModal,
  isBlockingModalElement,
  isEligibleChatRoute,
  isSafeActionContext,
  scoreActionLabel,
  selectBestActions,
} from '../shared/matcher.mjs';
import { collectPageScanSnapshot } from '../shared/scan-context.mjs';
import {
  evaluateCandidateWithBreaker,
  recordResponseFingerprint,
  resetTabBreaker,
} from './circuit-breaker.mjs';
import { dispatchHumanClickSequence } from './click-dispatcher.mjs';
import { createDomMutationMonitor } from './dom-observer.mjs';
import { createKeepaliveTransport } from './keepalive-port.mjs';

const DEBOUNCE_MS = 120;
const APPROVAL_TIER_ORDER = ['always', 'session', 'once'];

export function createContentAutoPilot(env = {}) {
  const {
    document: doc = globalThis.document,
    window: win = globalThis.window,
    chrome = globalThis.chrome,
    navigator: nav = globalThis.navigator,
    location = win?.location || globalThis.location,
    timerApi = globalThis,
    initialPolicy,
    initialTabState,
    onStateChange,
    onContextInvalidated,
  } = env;

  const { now: getNow, setTimer, clearTimer } = createTimerDriver(timerApi);

  const tabState = createTabSessionState(location?.pathname || '/app', getNow(), initialTabState);
  let policy = normalizePolicyConfig(initialPolicy);
  let started = false;
  let contextInvalidated = false;
  let debounceTimer = null;
  let deferTimer = null;
  let hasPendingDeferredScan = false;
  let pendingCooldownExpiresAtMs = 0;
  let needsHistoricalCapture = false;
  let domGeneration = 1;
  let lastScannedGeneration = 0;
  let lastHiddenScheduleSentAt = -Infinity;
  let hasArmedHiddenMutationTick = false;
  let lastEmittedSignature = '';
  let postWakeMicrotaskInFlight = false;
  let postWakeBaselineGen = 0;
  const pendingClickTimers = new Set();

  function schedulePostWakeMicrotaskScan() {
    if (doc?.hidden !== true) return;
    postWakeBaselineGen = domGeneration;
    if (postWakeMicrotaskInFlight) return;
    const enqueue =
      typeof win?.queueMicrotask === 'function'
        ? win.queueMicrotask.bind(win)
        : typeof globalThis.queueMicrotask === 'function'
          ? globalThis.queueMicrotask.bind(globalThis)
          : null;
    if (!enqueue) return;
    postWakeMicrotaskInFlight = true;
    let hop = 0;
    const stepCheck = () => {
      hop += 1;
      if (!started || contextInvalidated || doc?.hidden !== true) {
        postWakeMicrotaskInFlight = false;
        return;
      }
      if (domGeneration !== postWakeBaselineGen) {
        postWakeBaselineGen = domGeneration;
        scanNow();
        postWakeBaselineGen = domGeneration;
      }
      if (hop < 8 && started && !contextInvalidated && doc?.hidden === true) {
        enqueue(stepCheck);
      } else {
        postWakeMicrotaskInFlight = false;
      }
    };
    enqueue(stepCheck);
  }

  function markDirty() {
    domGeneration += 1;
  }

  function isEffectiveEnabled() {
    return computeEffectiveEnabled(policy.globalEnabled, tabState.tabEnabledOverride);
  }

  function shouldHoldKeepalive() {
    return (
      started &&
      !contextInvalidated &&
      isEffectiveEnabled() &&
      tabState.breakerState === BREAKER_STATES.CLOSED &&
      isEligibleChatRoute(tabState.routePath)
    );
  }

  function shouldScanOnWakePulse() {
    const cooldownExpired =
      pendingCooldownExpiresAtMs > 0 && getNow() >= pendingCooldownExpiresAtMs;
    return (
      hasPendingDeferredScan ||
      cooldownExpired ||
      tabState.isStreamingActive ||
      domGeneration !== lastScannedGeneration ||
      (location?.pathname || tabState.routePath) !== tabState.routePath
    );
  }

  function cancelPendingActionTimers() {
    clearTimer(debounceTimer);
    debounceTimer = null;
    clearTimer(deferTimer);
    deferTimer = null;
    hasPendingDeferredScan = false;
    hasArmedHiddenMutationTick = false;
    pendingCooldownExpiresAtMs = 0;
    for (const handle of pendingClickTimers) {
      clearTimer(handle);
    }
    pendingClickTimers.clear();
  }

  function getStateSnapshot() {
    const snap = {
      sessionId: tabState.sessionId,
      routePath: tabState.routePath,
      tabEnabledOverride: tabState.tabEnabledOverride,
      effectiveEnabled: isEffectiveEnabled(),
      approvalTier: policy.approvalTier,
      breakerState:
        tabState.breakerState !== BREAKER_STATES.CLOSED
          ? tabState.breakerState
          : tabState.subframeBreakerState || BREAKER_STATES.CLOSED,
      breakerReason:
        tabState.breakerState !== BREAKER_STATES.CLOSED
          ? tabState.breakerReason
          : tabState.subframeBreakerReason || '',
      localBreakerState: tabState.breakerState,
      localBreakerReason: tabState.breakerReason,
      approvedCount: tabState.approvedCount,
      displayApprovedCount: tabState.approvedCount + (tabState.subframeApprovedCount || 0),
      consecutiveContinues: tabState.consecutiveContinues,
      lastActionLabel: tabState.lastActionLabel,
      lastDomMutationAt: tabState.lastDomMutationAt,
      isStreamingActive: tabState.isStreamingActive,
      isHidden: doc?.hidden === true,
    };
    if (typeof doc?.title === 'string' && doc.title.length > 0) {
      snap.title = doc.title;
    }
    if (typeof location?.href === 'string' && location.href.length > 0) {
      snap.url = location.href;
    }
    return snap;
  }

  const pulseHiddenRaf = () => {
    if (doc?.hidden === true && typeof doc.dispatchEvent === 'function') {
      const EventCtor = typeof win?.Event === 'function' ? win.Event : globalThis.Event;
      const evt = typeof EventCtor === 'function' ? new EventCtor(RAF_WAKE_EVENT) : { type: RAF_WAKE_EVENT };
      try {
        doc.dispatchEvent(evt);
      } catch {
        // ignore synthetic doc mocks without EventTarget
      }
      schedulePostWakeMicrotaskScan();
    }
  };

  const transport = createKeepaliveTransport({
    chrome,
    navigator: nav,
    ...(typeof timerApi?.now === 'function' ? { now: getNow } : {}),
    setTimer,
    clearTimer,
    getReadyPayload: getStateSnapshot,
    onInboundMessage: (msg) => {
      if (msg.type === MSG_TYPES.WAKE_TICK) {
        if (msg.reason === 'hidden_mutation') {
          hasArmedHiddenMutationTick = false;
        }
        pulseHiddenRaf();
        if (shouldScanOnWakePulse()) {
          scanNow();
          postWakeBaselineGen = domGeneration;
        }
      } else if (msg.type === MSG_TYPES.PING) {
        pulseHiddenRaf();
        if (doc?.hidden === true || shouldScanOnWakePulse()) {
          scanNow();
          postWakeBaselineGen = domGeneration;
        }
      } else if (msg.type === MSG_TYPES.RESET_TAB_BREAKER) {
        resetBreaker();
      } else if (msg.type === MSG_TYPES.SET_TAB_OVERRIDE) {
        setTabOverride(typeof msg.enabled === 'boolean' ? msg.enabled : null);
      } else if (msg.type === MSG_TYPES.SYNC_APPROVED_COUNT) {
        let changed = false;
        const nextSubCount =
          typeof msg.subframeApprovedCount === 'number' && Number.isFinite(msg.subframeApprovedCount)
            ? Math.max(0, Math.floor(msg.subframeApprovedCount))
            : Math.max(0, Math.floor((Number(msg.approvedCount) || 0) - tabState.approvedCount));
        if (nextSubCount !== tabState.subframeApprovedCount) {
          tabState.subframeApprovedCount = nextSubCount;
          changed = true;
        }
        if (typeof msg.subframeBreakerState === 'string' && msg.subframeBreakerState.length > 0) {
          if (msg.subframeBreakerState !== tabState.subframeBreakerState) {
            tabState.subframeBreakerState = msg.subframeBreakerState;
            tabState.subframeBreakerReason =
              typeof msg.subframeBreakerReason === 'string' ? msg.subframeBreakerReason : '';
            changed = true;
          }
        }
        if (changed) {
          onStateChange?.(getStateSnapshot());
        }
      }
    },
    onContextInvalidated: () => {
      if (contextInvalidated) return;
      contextInvalidated = true;
      stop();
      onContextInvalidated?.();
    },
  });

  const domMonitor = createDomMutationMonitor({
    window: win,
    observedShadowRoots: tabState.observedShadowRoots,
    onUserPromptSubmitted: () => notifyUserPromptSubmitted(),
    onStopIndicatorRemoved: () => {
      markDirty();
      scheduleDebouncedScan();
    },
    onContentMutation: ({ isStructural = true } = {}) => {
      tabState.lastDomMutationAt = getNow();
      tabState.hasLiveSessionActivity = true;
      markDirty();

      if (location?.pathname && location.pathname !== tabState.routePath) {
        handleRouteTransition(location.pathname);
      }

      if (!isStructural && !hasPendingDeferredScan) {
        return;
      }
      scheduleDebouncedScan();
    },
  });

  function emitState({ force = false } = {}) {
    if (contextInvalidated) return;
    const snap = getStateSnapshot();
    const sig = [
      snap.routePath,
      snap.tabEnabledOverride,
      snap.effectiveEnabled,
      snap.approvalTier,
      snap.breakerState,
      snap.breakerReason,
      snap.approvedCount,
      snap.consecutiveContinues,
      snap.lastActionLabel,
      snap.isStreamingActive,
      snap.isHidden,
      snap.title ?? '',
      snap.url ?? '',
    ].join('|');

    if (!force && sig === lastEmittedSignature) return;
    lastEmittedSignature = sig;

    onStateChange?.(snap);
    transport.send({ type: MSG_TYPES.TAB_TELEMETRY, payload: snap });
  }

  function syncKeepaliveState() {
    transport.setKeepaliveDesired(shouldHoldKeepalive(), tabState.sessionId);
  }

  function markHistoricalContinueChips(candidates) {
    for (let i = 0; i < candidates.length; i++) {
      const btn = candidates[i];
      const label = extractCleanButtonLabel(btn);
      if (!label) continue;
      const match = scoreActionLabel(label, policy);
      if (match && match.tier === ACTION_TIERS.CONTINUE_STREAM) {
        tabState.initialHistoricalNodes.add(btn);
      }
    }
  }

  function handleRouteTransition(nextPathname) {
    const cleanNext = String(nextPathname || '/app');
    if (cleanNext === tabState.routePath) return;

    cancelPendingActionTimers();
    markDirty();
    tabState.routePath = cleanNext;
    tabState.consecutiveContinues = 0;
    tabState.lastResponseFingerprint = '';
    tabState.recentResponseFingerprints = [];
    tabState.lastResponseLength = 0;
    tabState.isStreamingActive = false;
    tabState.hasLiveSessionActivity = false;
    if (tabState.breakerState !== BREAKER_STATES.CLOSED) {
      tabState.breakerState = BREAKER_STATES.CLOSED;
      tabState.breakerReason = '';
    }
    if (!isEffectiveEnabled() && doc?.body) {
      markHistoricalContinueChips(collectCandidateButtonsFast(doc.body));
      needsHistoricalCapture = false;
    } else {
      needsHistoricalCapture = true;
    }
    syncKeepaliveState();
    emitState({ force: true });
  }

  function scheduleDebouncedScan() {
    if (!started || !isEffectiveEnabled()) return;

    const now = getNow();
    if (
      doc?.hidden === true &&
      (!hasArmedHiddenMutationTick || now - lastHiddenScheduleSentAt >= DEBOUNCE_MS)
    ) {
      lastHiddenScheduleSentAt = now;
      hasArmedHiddenMutationTick = true;
      transport.send({
        type: MSG_TYPES.SCHEDULE_TICK,
        delayMs: DEBOUNCE_MS,
        sessionId: tabState.sessionId,
        reason: 'hidden_mutation',
      });
    }

    if (debounceTimer !== null) return;
    debounceTimer = setTimer(() => {
      debounceTimer = null;
      if (started) scanNow();
    }, DEBOUNCE_MS);
  }

  function scheduleDeferTick(delayMs, reason) {
    hasPendingDeferredScan = true;
    const safeDelay =
      Number.isFinite(delayMs) && delayMs > 0 ? Math.round(delayMs) : policy.settleWindowMs;
    transport.send({
      type: MSG_TYPES.SCHEDULE_TICK,
      delayMs: safeDelay,
      sessionId: tabState.sessionId,
      reason,
    });

    clearTimer(deferTimer);
    deferTimer = setTimer(() => {
      deferTimer = null;
      if (started) scanNow();
    }, safeDelay);
  }

  function scanNow() {
    if (doc?.hidden === true) {
      clearTimer(debounceTimer);
      debounceTimer = null;
    }
    clearTimer(deferTimer);
    deferTimer = null;
    hasPendingDeferredScan = false;

    if (!transport.ensureConnected() && contextInvalidated) {
      return { executed: 0, deferred: 0, tripped: false, blocked: true, actionsCount: 0 };
    }

    if (location?.pathname && location.pathname !== tabState.routePath) {
      handleRouteTransition(location.pathname);
    }

    if (!isEffectiveEnabled() || tabState.breakerState !== BREAKER_STATES.CLOSED) {
      return { executed: 0, deferred: 0, tripped: false, blocked: true, actionsCount: 0 };
    }

    const root = doc?.body;
    if (!root) {
      return { executed: 0, deferred: 0, tripped: false, blocked: false, actionsCount: 0 };
    }

    const scanStartGen = domGeneration;
    const pageSnapshot = collectPageScanSnapshot(root, domMonitor.observeShadowRoot);

    if (needsHistoricalCapture) {
      needsHistoricalCapture = false;
      const bootCandidates = pageSnapshot.blockingModal
        ? collectCandidateButtonsFast(root)
        : pageSnapshot.candidates;
      markHistoricalContinueChips(bootCandidates);
    }

    tabState.isStreamingActive = pageSnapshot.isStreaming;
    if (pageSnapshot.isStreaming) {
      tabState.hasLiveSessionActivity = true;
    }

    const nowMs = getNow();
    const actions = selectBestActions(root, policy, tabState, nowMs, pageSnapshot);
    pendingCooldownExpiresAtMs = Number(actions.cooldownExpiresAtMs) || 0;

    const cooldownRetryMs = Number(actions.cooldownRetryMs) || 0;
    const settleRetryMs = Number(actions.settleRetryMs) || 0;
    if (actions.length === 0 && (cooldownRetryMs > 0 || settleRetryMs > 0)) {
      if (cooldownRetryMs > 0) {
        scheduleDeferTick(cooldownRetryMs, 'cooldown_wait');
        lastScannedGeneration = scanStartGen;
      } else {
        scheduleDeferTick(settleRetryMs, 'animation_settle');
      }
      return { executed: 0, deferred: 1, tripped: false, blocked: false, actionsCount: 0 };
    }

    const hadBlockingModalAtStart = Boolean(pageSnapshot.blockingModal);
    let executed = 0;
    let deferred = 0;
    let tripped = false;

    for (let i = 0; i < actions.length; i++) {
      if (executed > 0 && !hadBlockingModalAtStart && Boolean(findTopmostBlockingModal(root))) {
        break;
      }

      const candidate = actions[i];
      const evalResult = evaluateCandidateWithBreaker({
        root,
        candidate,
        policyConfig: policy,
        tabState,
        nowMs: getNow(),
        pageSnapshot: executed === 0 ? pageSnapshot : null,
      });

      if (evalResult.decision === 'BLOCKED_BREAKER') break;

      if (evalResult.decision === 'TRIPPED') {
        tripped = true;
        syncKeepaliveState();
        emitState({ force: true });
        break;
      }

      if (evalResult.decision === 'DEFER') {
        deferred += 1;
        tabState.isStreamingActive = evalResult.reason === 'streaming_active';
        scheduleDeferTick(evalResult.delayMs, evalResult.reason);
        continue;
      }

      if (evalResult.decision === 'EXECUTE_NOW') {
        tabState.isStreamingActive = false;
        tabState.hasLiveSessionActivity = true;
        const clickedAt = getNow();
        tabState.clickedCooldownMap.set(candidate.button, clickedAt);
        pendingCooldownExpiresAtMs = clickedAt + policy.elementCooldownMs;
        markDirty();
        executed += 1;

        const isHiddenTab = doc?.hidden === true;
        const candidateInsideModal = Boolean(
          findAncestorAcrossShadow(candidate.button, isBlockingModalElement),
        );
        let handle = null;
        handle = dispatchHumanClickSequence(candidate.clickTarget, candidate.button, {
          delayMs: isHiddenTab ? 0 : policy.clickDelayMs,
          syncWhenZero: isHiddenTab,
          shouldAbort: () => {
            if (handle !== null) pendingClickTimers.delete(handle);
            if (!started || !isEffectiveEnabled()) return true;
            if (tabState.breakerState !== BREAKER_STATES.CLOSED) return true;
            if (extractCleanButtonLabel(candidate.button) !== candidate.label) return true;
            if (!isElementVisibleAndEnabled(candidate.button)) return true;
            if (!isSafeActionContext(candidate.button, candidate, tabState.routePath)) return true;
            if (!candidateInsideModal && Boolean(findTopmostBlockingModal(doc?.body))) return true;
            return false;
          },
          timerApi,
          win,
          onDispatched: () => {
            if (handle !== null) pendingClickTimers.delete(handle);
            const dispatchedAt = getNow();
            tabState.clickedCooldownMap.set(candidate.button, dispatchedAt);
            try {
              candidate.button.setAttribute?.(CLICKED_AT_ATTR, String(dispatchedAt));
            } catch {
              // ignore read-only host nodes
            }
            tabState.approvedCount += 1;
            tabState.lastActionLabel = candidate.label;
            if (candidate.tier === ACTION_TIERS.CONTINUE_STREAM) {
              tabState.consecutiveContinues += 1;
              recordResponseFingerprint(
                tabState,
                evalResult.responseFingerprint,
                evalResult.responseLength,
              );
            }
            emitState({ force: true });
          },
        });
        if (handle !== null) {
          pendingClickTimers.add(handle);
        }

        if (candidate.tier !== ACTION_TIERS.CONTINUE_STREAM && actions.length > 1) {
          if (actions[i + 1]?.tier === ACTION_TIERS.CONTINUE_STREAM) {
            break;
          }
        }
      }
    }

    if (!tripped && !hasPendingDeferredScan && settleRetryMs > 0) {
      deferred += 1;
      scheduleDeferTick(settleRetryMs, 'animation_settle');
    }

    if (executed === 0 && deferred === 0) {
      lastScannedGeneration = scanStartGen;
    }

    return { executed, deferred, tripped, blocked: false, actionsCount: actions.length };
  }

  function start() {
    if (started || contextInvalidated) return;
    started = true;
    tabState.routePath = location?.pathname || tabState.routePath;
    markDirty();

    if (!isEffectiveEnabled() && doc?.body) {
      markHistoricalContinueChips(collectCandidateButtonsFast(doc.body));
      needsHistoricalCapture = false;
    } else {
      needsHistoricalCapture = true;
    }

    transport.start(tabState.sessionId, shouldHoldKeepalive());
    domMonitor.start(doc?.body);
    emitState({ force: true });
    scanNow();
  }

  function stop() {
    if (!started) return;
    started = false;
    cancelPendingActionTimers();
    domMonitor.stop();
    tabState.observedShadowRoots = new WeakSet();
    transport.stop();
  }

  function updatePolicy(nextPolicy) {
    policy = normalizePolicyConfig(nextPolicy);
    markDirty();
    if (!isEffectiveEnabled()) {
      cancelPendingActionTimers();
    }
    syncKeepaliveState();
    emitState({ force: true });
    if (started && isEffectiveEnabled()) scanNow();
  }

  function setTabOverride(enabledOrNull) {
    tabState.tabEnabledOverride = normalizeTabOverride(enabledOrNull, policy.globalEnabled);
    markDirty();
    if (!isEffectiveEnabled()) {
      cancelPendingActionTimers();
    }
    syncKeepaliveState();
    emitState({ force: true });
    if (started && isEffectiveEnabled()) scanNow();
  }

  function cycleApprovalTier() {
    const idx = APPROVAL_TIER_ORDER.indexOf(policy.approvalTier);
    const nextTier = APPROVAL_TIER_ORDER[(idx + 1) % APPROVAL_TIER_ORDER.length];
    policy = normalizePolicyConfig({ ...policy, approvalTier: nextTier });
    markDirty();
    emitState({ force: true });
    return nextTier;
  }

  function resetBreaker() {
    resetTabBreaker(tabState);
    tabState.subframeBreakerState = BREAKER_STATES.CLOSED;
    tabState.subframeBreakerReason = '';
    markDirty();
    syncKeepaliveState();
    emitState({ force: true });
    if (started && isEffectiveEnabled()) scanNow();
  }

  function notifyUserPromptSubmitted() {
    markDirty();
    tabState.consecutiveContinues = 0;
    tabState.lastResponseFingerprint = '';
    tabState.recentResponseFingerprints = [];
    tabState.lastResponseLength = 0;
    tabState.hasLiveSessionActivity = true;
    if (
      tabState.breakerState === BREAKER_STATES.TRIPPED_CAP ||
      tabState.breakerState === BREAKER_STATES.TRIPPED_STAGNANT
    ) {
      tabState.breakerState = BREAKER_STATES.CLOSED;
      tabState.breakerReason = '';
    }
    syncKeepaliveState();
    emitState({ force: true });
  }

  function notifyShadowRootAttached() {
    if (!started || contextInvalidated) return;
    const newlyObserved = domMonitor.attachShadowObservers(doc?.body);
    if (newlyObserved === 0) return;
    tabState.hasLiveSessionActivity = true;
    markDirty();
    scheduleDebouncedScan();
  }

  function notifyVisibilityOrResume() {
    if (!started || contextInvalidated) return;
    if (!transport.ensureConnected() && contextInvalidated) return;
    if (location?.pathname && location.pathname !== tabState.routePath) {
      handleRouteTransition(location.pathname);
    } else {
      emitState({ force: true });
    }
    if (doc?.hidden !== true && isEffectiveEnabled()) {
      markDirty();
      scanNow();
    }
  }

  function handleRuntimeMessage(msg, _sender, sendResponse) {
    if (!msg || typeof msg !== 'object') return false;
    if (msg.type === MSG_TYPES.PING) {
      transport.ensureConnected();
      if (started) {
        pulseHiddenRaf();
        if (doc?.hidden === true || shouldScanOnWakePulse()) {
          scanNow();
        }
      }
      emitState({ force: true });
      sendResponse?.({ ok: true, telemetry: getStateSnapshot() });
      return false;
    }
    if (msg.type === MSG_TYPES.RESET_TAB_BREAKER) {
      transport.ensureConnected();
      resetBreaker();
      sendResponse?.({ ok: true, telemetry: getStateSnapshot() });
      return false;
    }
    if (msg.type === MSG_TYPES.SET_TAB_OVERRIDE) {
      transport.ensureConnected();
      setTabOverride(typeof msg.enabled === 'boolean' ? msg.enabled : null);
      sendResponse?.({ ok: true, telemetry: getStateSnapshot() });
      return false;
    }
    return false;
  }

  return {
    start,
    stop,
    scanNow,
    updatePolicy,
    setTabOverride,
    cycleApprovalTier,
    resetBreaker,
    notifyUserPromptSubmitted,
    notifyShadowRootAttached,
    notifyVisibilityOrResume,
    notifyRouteChanged: handleRouteTransition,
    handleRuntimeMessage,
    getStateSnapshot,
  };
}
