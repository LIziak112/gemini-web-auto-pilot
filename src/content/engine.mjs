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
    navigator: nav = env.navigator !== undefined ? env.navigator : win?.navigator,
    chrome = globalThis.chrome,
    location = win?.location || globalThis.location,
    timerApi = globalThis,
    isTopFrame = true,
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
  let hasUnscannedMutation = false;
  let needsHistoricalCapture = false;
  let lastEmittedSignature = '';
  let postWakeMicrotaskInFlight = false;
  let lockSeq = 0;
  let activeLockToken = 0;
  let releaseFreezeLock = null;
  const pendingClickTimers = new Set();
  const inFlightClickByButton = new Map();

  function isBlockedBySameOriginTopFrame() {
    if (isTopFrame) return false;
    try {
      if (win?.top && win.top !== win) {
        const topDoc = win.top.document;
        if (topDoc?.documentElement?.dataset?.gwapActive === '0') return true;
        const topPath = win.top.location?.pathname;
        if (typeof topPath === 'string' && !isEligibleChatRoute(topPath)) return true;
      }
    } catch {
      // Cross-origin frame relies on SET_TAB_OVERRIDE messages
    }
    return false;
  }

  function isEffectiveEnabled() {
    if (isBlockedBySameOriginTopFrame()) return false;
    return computeEffectiveEnabled(policy.globalEnabled, tabState.tabEnabledOverride);
  }

  function syncFreezeLock() {
    const wantLock =
      isTopFrame &&
      started &&
      !contextInvalidated &&
      isEffectiveEnabled() &&
      tabState.breakerState === BREAKER_STATES.CLOSED &&
      isEligibleChatRoute(tabState.routePath);

    if (!wantLock) {
      if (activeLockToken !== 0) {
        activeLockToken = 0;
        if (typeof releaseFreezeLock === 'function') {
          const release = releaseFreezeLock;
          releaseFreezeLock = null;
          release();
        }
      }
      return;
    }

    if (activeLockToken !== 0) return;
    const locksApi = nav?.locks;
    if (!locksApi || typeof locksApi.request !== 'function') return;
    lockSeq += 1;
    const token = lockSeq;
    activeLockToken = token;
    void (async () => {
      try {
        await locksApi.request(
          `gwap-keepalive-${tabState.sessionId}-${token}`,
          () =>
            new Promise((resolve) => {
              if (activeLockToken !== token) {
                resolve();
                return;
              }
              releaseFreezeLock = resolve;
            }),
        );
      } catch {
        // ignore restricted Web Lock contexts
      } finally {
        if (activeLockToken === token) {
          activeLockToken = 0;
          releaseFreezeLock = null;
        }
      }
    })();
  }

  function schedulePostWakeMicrotaskScan() {
    if (postWakeMicrotaskInFlight || doc?.hidden !== true) return;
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
      if (hop < 6) {
        enqueue(stepCheck);
        return;
      }
      postWakeMicrotaskInFlight = false;
      if (hasUnscannedMutation) scanNow();
    };
    enqueue(stepCheck);
  }

  function cancelInFlightClickForButton(btn) {
    const handle = inFlightClickByButton.get(btn);
    if (handle !== undefined) {
      inFlightClickByButton.delete(btn);
      if (handle !== null) {
        clearTimer(handle);
        pendingClickTimers.delete(handle);
      }
    }
  }

  function cancelPendingActionTimers() {
    clearTimer(debounceTimer);
    debounceTimer = null;
    clearTimer(deferTimer);
    deferTimer = null;
    hasUnscannedMutation = false;
    for (const handle of pendingClickTimers) clearTimer(handle);
    pendingClickTimers.clear();
    inFlightClickByButton.clear();
  }

  function getStateSnapshot() {
    const snap = {
      sessionId: tabState.sessionId,
      routePath: tabState.routePath,
      tabEnabledOverride: tabState.tabEnabledOverride,
      effectiveEnabled: isEffectiveEnabled(),
      approvalTier: policy.approvalTier,
      breakerState: tabState.breakerState,
      breakerReason: tabState.breakerReason,
      approvedCount: tabState.approvedCount,
      consecutiveContinues: tabState.consecutiveContinues,
      lastActionLabel: tabState.lastActionLabel,
      lastDomMutationAt: tabState.lastDomMutationAt,
      isStreamingActive: tabState.isStreamingActive,
      isHidden: doc?.hidden === true,
    };
    if (typeof doc?.title === 'string' && doc.title.length > 0) snap.title = doc.title;
    if (typeof location?.href === 'string' && location.href.length > 0) snap.url = location.href;
    return snap;
  }

  function applySubframeEvent(msg) {
    if (!isTopFrame || !msg) return;
    let changed = false;
    if (typeof msg.approvedDelta === 'number' && msg.approvedDelta > 0) {
      tabState.approvedCount += Math.floor(msg.approvedDelta);
      if (typeof msg.label === 'string' && msg.label) tabState.lastActionLabel = msg.label;
      changed = true;
    }
    if (typeof msg.breakerState === 'string' && msg.breakerState !== BREAKER_STATES.CLOSED) {
      tabState.breakerState = msg.breakerState;
      tabState.breakerReason = typeof msg.breakerReason === 'string' ? msg.breakerReason : '';
      changed = true;
    }
    if (changed) emitState({ force: true });
  }

  const pulseHiddenRaf = () => {
    if (doc?.hidden === true && typeof doc.dispatchEvent === 'function') {
      const EventCtor = typeof win?.Event === 'function' ? win.Event : globalThis.Event;
      const evt = typeof EventCtor === 'function' ? new EventCtor(RAF_WAKE_EVENT) : { type: RAF_WAKE_EVENT };
      try {
        doc.dispatchEvent(evt);
      } catch {
        // ignore synthetic mocks without EventTarget
      }
      schedulePostWakeMicrotaskScan();
    }
  };

  const transport = createKeepaliveTransport({
    chrome,
    ...(typeof timerApi?.now === 'function' ? { now: getNow } : {}),
    setTimer,
    clearTimer,
    getReadyPayload: isTopFrame ? getStateSnapshot : undefined,
    onInboundMessage: (msg) => {
      if (msg.type === MSG_TYPES.WAKE_TICK || msg.type === MSG_TYPES.PING) {
        pulseHiddenRaf();
        scanNow();
      } else if (msg.type === MSG_TYPES.RESET_TAB_BREAKER) {
        resetBreaker();
      } else if (msg.type === MSG_TYPES.SET_TAB_OVERRIDE) {
        setTabOverride(typeof msg.enabled === 'boolean' ? msg.enabled : null);
      } else if (msg.type === MSG_TYPES.SUBFRAME_EVENT) {
        applySubframeEvent(msg);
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
    onUserPromptSubmitted: () => notifyUserPromptSubmitted(),
    onStopIndicatorRemoved: () => {
      hasUnscannedMutation = true;
      scheduleDebouncedScan();
    },
    onTextOnlyActivity: () => {
      tabState.lastDomMutationAt = getNow();
    },
    onContentMutation: () => {
      tabState.lastDomMutationAt = getNow();
      hasUnscannedMutation = true;
      if (location?.pathname && location.pathname !== tabState.routePath) {
        handleRouteTransition(location.pathname);
      }
      scheduleDebouncedScan();
    },
  });

  function emitState({ force = false } = {}) {
    syncFreezeLock();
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
    if (isTopFrame) {
      transport.send({ type: MSG_TYPES.TAB_TELEMETRY, payload: snap });
    }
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
    tabState.routePath = cleanNext;
    tabState.consecutiveContinues = 0;
    tabState.lastResponseFingerprint = '';
    tabState.recentResponseFingerprints = [];
    tabState.lastResponseLength = 0;
    tabState.isStreamingActive = false;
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
    emitState({ force: true });
  }

  function scheduleDebouncedScan() {
    if (!started || !isEffectiveEnabled() || debounceTimer !== null) return;
    debounceTimer = setTimer(() => {
      debounceTimer = null;
      if (started) scanNow();
    }, DEBOUNCE_MS);
  }

  function scheduleLocalDefer(delayMs) {
    if (doc?.hidden === true) return; // Hidden tabs rely on steady SW WAKE_TICK heartbeat
    const safeDelay =
      Number.isFinite(delayMs) && delayMs > 0 ? Math.round(delayMs) : policy.settleWindowMs;
    clearTimer(deferTimer);
    deferTimer = setTimer(() => {
      deferTimer = null;
      if (started) scanNow();
    }, safeDelay);
  }

  function scanNow() {
    hasUnscannedMutation = false;
    if (doc?.hidden === true) {
      clearTimer(debounceTimer);
      debounceTimer = null;
    }
    clearTimer(deferTimer);
    deferTimer = null;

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
    if (!root) return { executed: 0, deferred: 0, tripped: false, blocked: false, actionsCount: 0 };

    const pageSnapshot = collectPageScanSnapshot(root, domMonitor.observeShadowRoot);

    if (needsHistoricalCapture) {
      needsHistoricalCapture = false;
      const bootCandidates = pageSnapshot.blockingModal
        ? collectCandidateButtonsFast(root)
        : pageSnapshot.candidates;
      markHistoricalContinueChips(bootCandidates);
    }

    tabState.isStreamingActive = pageSnapshot.isStreaming;

    const nowMs = getNow();
    const actions = selectBestActions(root, policy, tabState, nowMs, pageSnapshot);

    const cooldownRetryMs = Number(actions.cooldownRetryMs) || 0;
    const settleRetryMs = Number(actions.settleRetryMs) || 0;
    if (actions.length === 0 && (cooldownRetryMs > 0 || settleRetryMs > 0)) {
      scheduleLocalDefer(cooldownRetryMs > 0 ? cooldownRetryMs : settleRetryMs);
      return { executed: 0, deferred: 1, tripped: false, blocked: false, actionsCount: 0 };
    }

    const hadBlockingModalAtStart = Boolean(pageSnapshot.blockingModal);
    const isHiddenTab = doc?.hidden === true;
    let executed = 0;
    let deferred = 0;
    let tripped = false;

    for (let i = 0; i < actions.length; i++) {
      if (executed > 0 && !hadBlockingModalAtStart && Boolean(findTopmostBlockingModal(root))) {
        break;
      }

      const candidate = actions[i];
      if (inFlightClickByButton.has(candidate.button)) {
        if (!isHiddenTab) continue;
        cancelInFlightClickForButton(candidate.button);
      }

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
        if (!isTopFrame) {
          transport.send({
            type: MSG_TYPES.SUBFRAME_EVENT,
            breakerState: tabState.breakerState,
            breakerReason: tabState.breakerReason,
          });
        }
        emitState({ force: true });
        break;
      }

      if (evalResult.decision === 'DEFER') {
        deferred += 1;
        tabState.isStreamingActive = evalResult.reason === 'streaming_active';
        scheduleLocalDefer(evalResult.delayMs);
        continue;
      }

      if (evalResult.decision === 'EXECUTE_NOW') {
        tabState.isStreamingActive = false;
        executed += 1;

        const effectiveDelay = isHiddenTab ? 0 : policy.clickDelayMs;
        const candidateInsideModal = Boolean(
          findAncestorAcrossShadow(candidate.button, isBlockingModalElement),
        );
        let handle = null;
        let dispatchedSync = false;
        handle = dispatchHumanClickSequence(candidate.clickTarget, candidate.button, {
          delayMs: effectiveDelay,
          syncWhenZero: true,
          shouldAbort: () => {
            cancelInFlightClickForButton(candidate.button);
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
            dispatchedSync = true;
            cancelInFlightClickForButton(candidate.button);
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
            if (!isTopFrame) {
              transport.send({
                type: MSG_TYPES.SUBFRAME_EVENT,
                approvedDelta: 1,
                label: candidate.label,
              });
            }
            emitState({ force: true });
          },
        });
        if (!dispatchedSync && handle !== null) {
          pendingClickTimers.add(handle);
          inFlightClickByButton.set(candidate.button, handle);
        }

        if (candidate.tier !== ACTION_TIERS.CONTINUE_STREAM && actions[i + 1]?.tier === ACTION_TIERS.CONTINUE_STREAM) {
          break;
        }
      }
    }

    if (!tripped && deferTimer === null && settleRetryMs > 0) {
      deferred += 1;
      scheduleLocalDefer(settleRetryMs);
    }

    return { executed, deferred, tripped, blocked: false, actionsCount: actions.length };
  }

  function start() {
    if (started || contextInvalidated) return;
    started = true;
    tabState.lastDomMutationAt = getNow();
    tabState.routePath = location?.pathname || tabState.routePath;

    if (!isEffectiveEnabled() && doc?.body) {
      markHistoricalContinueChips(collectCandidateButtonsFast(doc.body));
      needsHistoricalCapture = false;
    } else {
      needsHistoricalCapture = true;
    }

    transport.start();
    domMonitor.start(doc?.body);
    emitState({ force: true });
    scanNow();
  }

  function stop() {
    if (!started) return;
    started = false;
    syncFreezeLock();
    cancelPendingActionTimers();
    domMonitor.stop();
    transport.stop();
  }

  function updatePolicy(nextPolicy) {
    policy = normalizePolicyConfig(nextPolicy);
    if (!isEffectiveEnabled()) cancelPendingActionTimers();
    emitState({ force: true });
    if (started && isEffectiveEnabled()) {
      pulseHiddenRaf();
      scanNow();
    }
  }

  function setTabOverride(enabledOrNull) {
    tabState.tabEnabledOverride = normalizeTabOverride(enabledOrNull, policy.globalEnabled);
    if (!isEffectiveEnabled()) cancelPendingActionTimers();
    emitState({ force: true });
    if (started && isEffectiveEnabled()) {
      pulseHiddenRaf();
      scanNow();
    }
  }

  function cycleApprovalTier() {
    const idx = APPROVAL_TIER_ORDER.indexOf(policy.approvalTier);
    const nextTier = APPROVAL_TIER_ORDER[(idx + 1) % APPROVAL_TIER_ORDER.length];
    policy = normalizePolicyConfig({ ...policy, approvalTier: nextTier });
    emitState({ force: true });
    return nextTier;
  }

  function resetBreaker() {
    resetTabBreaker(tabState);
    emitState({ force: true });
    if (started && isEffectiveEnabled()) {
      pulseHiddenRaf();
      scanNow();
    }
  }

  function notifyUserPromptSubmitted() {
    tabState.consecutiveContinues = 0;
    tabState.lastResponseFingerprint = '';
    tabState.recentResponseFingerprints = [];
    tabState.lastResponseLength = 0;
    if (
      tabState.breakerState === BREAKER_STATES.TRIPPED_CAP ||
      tabState.breakerState === BREAKER_STATES.TRIPPED_STAGNANT
    ) {
      tabState.breakerState = BREAKER_STATES.CLOSED;
      tabState.breakerReason = '';
    }
    emitState({ force: true });
  }

  function notifyVisibilityOrResume({ forceReconnect = false, expectedSwId = '' } = {}) {
    if (!started || contextInvalidated) return;
    const ok = forceReconnect ? transport.reconnect() : transport.ensureConnected(expectedSwId);
    if (!ok && contextInvalidated) return;
    if (location?.pathname && location.pathname !== tabState.routePath) {
      handleRouteTransition(location.pathname);
    } else {
      emitState({ force: true });
    }
    if (isEffectiveEnabled()) scanNow();
  }

  function handleRuntimeMessage(msg, _sender, sendResponse) {
    if (!msg || typeof msg !== 'object') return false;
    if (msg.type === MSG_TYPES.PING) {
      const expectedSwId = typeof msg.swInstanceId === 'string' ? msg.swInstanceId : '';
      if (msg.reconnectPort && !expectedSwId) transport.reconnect();
      else transport.ensureConnected(expectedSwId);
      if (started) {
        pulseHiddenRaf();
        scanNow();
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
    if (msg.type === MSG_TYPES.SUBFRAME_EVENT) {
      applySubframeEvent(msg);
      sendResponse?.({ ok: true });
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
    notifyVisibilityOrResume,
    notifyRouteChanged: handleRouteTransition,
    handleRuntimeMessage,
    getStateSnapshot,
  };
}
