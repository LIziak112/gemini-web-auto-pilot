import { BREAKER_STATES } from '../shared/contracts.mjs';
import { createTimerDriver } from '../shared/chrome-bridge.mjs';
import { isEligibleChatRoute } from '../shared/rules.mjs';

const MIN_TICK_DELAY_MS = 20;
const MAX_TICK_DELAY_MS = 60_000;

function clampDelayMs(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return MIN_TICK_DELAY_MS;
  return Math.min(MAX_TICK_DELAY_MS, Math.max(MIN_TICK_DELAY_MS, Math.round(num)));
}

export function extractGeminiPathname(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0) return '';
  try {
    const parsed = new URL(rawUrl);
    if (parsed.hostname !== 'gemini.google.com') return '';
    return parsed.pathname || '/';
  } catch {
    return '';
  }
}

function createEmptyEntry(tabId, now, meta = {}) {
  const inferredPath =
    typeof meta.routePath === 'string' && meta.routePath.startsWith('/')
      ? meta.routePath
      : extractGeminiPathname(meta.url) || '/app';

  return {
    tabId,
    sessionId: typeof meta.sessionId === 'string' ? meta.sessionId : '',
    port: null,
    url: typeof meta.url === 'string' ? meta.url : '',
    title: typeof meta.title === 'string' ? meta.title : '',
    routePath: inferredPath,
    discarded: meta.discarded === true,
    frozen: meta.frozen === true,
    loading: meta.loading === true,
    mainApprovedCount:
      typeof meta.approvedCount === 'number' && Number.isFinite(meta.approvedCount)
        ? Math.max(0, Math.floor(meta.approvedCount))
        : 0,
    subframeApprovedCount: 0,
    subframeCountsBySession: new Map(),
    nextSubframeSeq: 1,
    approvedCount:
      typeof meta.approvedCount === 'number' && Number.isFinite(meta.approvedCount)
        ? Math.max(0, Math.floor(meta.approvedCount))
        : 0,
    mainBreakerState:
      typeof meta.breakerState === 'string' && meta.breakerState.length > 0
        ? meta.breakerState
        : BREAKER_STATES.CLOSED,
    mainBreakerReason: typeof meta.breakerReason === 'string' ? meta.breakerReason : '',
    subframeBreakerState: BREAKER_STATES.CLOSED,
    subframeBreakerReason: '',
    subframePorts: new Map(),
    breakerState:
      typeof meta.breakerState === 'string' && meta.breakerState.length > 0
        ? meta.breakerState
        : BREAKER_STATES.CLOSED,
    breakerReason: typeof meta.breakerReason === 'string' ? meta.breakerReason : '',
    tabEnabledOverride:
      meta.tabEnabledOverride === null || typeof meta.tabEnabledOverride === 'boolean'
        ? meta.tabEnabledOverride
        : null,
    isStreamingActive: meta.isStreamingActive === true,
    isHidden: typeof meta.isHidden === 'boolean' ? meta.isHidden : null,
    lastDomMutationAt: typeof meta.lastDomMutationAt === 'number' ? meta.lastDomMutationAt : now,
    lastActivityAt: typeof meta.lastActivityAt === 'number' ? meta.lastActivityAt : now,
    lastBusyActivityAt: typeof meta.lastBusyActivityAt === 'number' ? meta.lastBusyActivityAt : 0,
    connectedAt: typeof meta.connectedAt === 'number' ? meta.connectedAt : now,
    lastSeenAt: typeof meta.lastSeenAt === 'number' ? meta.lastSeenAt : now,
    pendingSyncOverride: false,
    pendingSyncReset: false,
    timers: new Map(),
  };
}

export class TabRegistry {
  constructor({ timerApi = globalThis, nowFn = null } = {}) {
    this.timersDriver = createTimerDriver(timerApi);
    this.nowFn = typeof nowFn === 'function' ? nowFn : this.timersDriver.now;
    this.tabs = new Map();
  }

  get size() {
    return this.tabs.size;
  }

  get(tabId) {
    return this.tabs.get(tabId) ?? null;
  }

  findTabIdBySessionId(sessionId) {
    if (!sessionId || typeof sessionId !== 'string') return null;
    for (const entry of this.tabs.values()) {
      if (entry.sessionId === sessionId) return entry.tabId;
    }
    return null;
  }

  hydrateFromSession(snapshots = []) {
    if (!Array.isArray(snapshots)) return 0;
    let restored = 0;
    const now = this.nowFn();

    for (let i = 0; i < snapshots.length; i++) {
      const snap = snapshots[i];
      if (!snap || typeof snap.tabId !== 'number' || !Number.isFinite(snap.tabId)) continue;
      const existing = this.tabs.get(snap.tabId);
      if (existing) {
        if (!existing.url && typeof snap.url === 'string') existing.url = snap.url;
        if (!existing.title && typeof snap.title === 'string') existing.title = snap.title;
        if (!existing.sessionId && typeof snap.sessionId === 'string') {
          existing.sessionId = snap.sessionId;
        }
        if (
          typeof snap.approvedCount === 'number' &&
          Number.isFinite(snap.approvedCount) &&
          existing.mainApprovedCount === 0 &&
          existing.approvedCount === 0
        ) {
          const restoredCount = Math.max(0, Math.floor(snap.approvedCount));
          existing.mainApprovedCount = restoredCount;
          existing.approvedCount = restoredCount + existing.subframeApprovedCount;
        }
        if (
          !existing.pendingSyncReset &&
          existing.breakerState === BREAKER_STATES.CLOSED &&
          typeof snap.breakerState === 'string' &&
          snap.breakerState !== BREAKER_STATES.CLOSED
        ) {
          existing.mainBreakerState = snap.breakerState;
          existing.mainBreakerReason = typeof snap.breakerReason === 'string' ? snap.breakerReason : '';
          existing.breakerState = snap.breakerState;
          existing.breakerReason = existing.mainBreakerReason;
        }
        if (
          !existing.pendingSyncOverride &&
          existing.tabEnabledOverride === null &&
          typeof snap.tabEnabledOverride === 'boolean'
        ) {
          existing.tabEnabledOverride = snap.tabEnabledOverride;
          existing.pendingSyncOverride = true;
        }
        continue;
      }

      this.tabs.set(snap.tabId, createEmptyEntry(snap.tabId, now, snap));
      restored += 1;
    }
    return restored;
  }

  reconcileBrowserTabs(openTabs = []) {
    if (!Array.isArray(openTabs)) {
      return { addedIds: [], removedIds: [], changed: false };
    }
    const now = this.nowFn();
    const liveIds = new Set();
    const addedIds = [];
    const removedIds = [];
    let changed = false;

    for (let i = 0; i < openTabs.length; i++) {
      const tab = openTabs[i];
      if (!tab || typeof tab.id !== 'number' || !Number.isFinite(tab.id)) continue;
      liveIds.add(tab.id);
    }

    for (const [tabId, entry] of Array.from(this.tabs.entries())) {
      if (!entry.port && entry.subframePorts.size === 0 && !liveIds.has(tabId)) {
        this.removeTab(tabId);
        removedIds.push(tabId);
        changed = true;
      }
    }

    for (let i = 0; i < openTabs.length; i++) {
      const tab = openTabs[i];
      if (!tab || typeof tab.id !== 'number' || !Number.isFinite(tab.id)) continue;
      const effectiveUrl =
        typeof tab.url === 'string' && tab.url.length > 0
          ? tab.url
          : typeof tab.pendingUrl === 'string'
            ? tab.pendingUrl
            : '';
      const pathname = extractGeminiPathname(effectiveUrl);
      const existing = this.tabs.get(tab.id);

      if (existing) {
        if (effectiveUrl && effectiveUrl !== existing.url) {
          existing.url = effectiveUrl;
          changed = true;
        }
        if (
          typeof tab.title === 'string' &&
          tab.title.trim().length > 0 &&
          tab.title !== existing.title
        ) {
          existing.title = tab.title;
          changed = true;
        }
        if (pathname && !existing.port && pathname !== existing.routePath) {
          existing.routePath = pathname;
          changed = true;
        }
        const nextDiscarded = tab.discarded === true;
        if (existing.discarded !== nextDiscarded) {
          existing.discarded = nextDiscarded;
          changed = true;
        }
        const nextFrozen = tab.frozen === true;
        if (existing.frozen !== nextFrozen) {
          existing.frozen = nextFrozen;
          changed = true;
        }
        const nextLoading = tab.status === 'loading';
        if (existing.loading !== nextLoading) {
          existing.loading = nextLoading;
          changed = true;
        }
        continue;
      }

      const routeCandidate = pathname || '/app';
      if (!isEligibleChatRoute(routeCandidate)) continue;

      const created = createEmptyEntry(tab.id, now, {
        url: effectiveUrl,
        title: typeof tab.title === 'string' ? tab.title : '',
        routePath: routeCandidate,
        discarded: tab.discarded === true,
        frozen: tab.frozen === true,
        loading: tab.status === 'loading',
      });
      this.tabs.set(tab.id, created);
      addedIds.push(tab.id);
      changed = true;
    }

    return { addedIds, removedIds, changed };
  }

  attachPort(tabId, port, meta = {}) {
    const now = this.nowFn();
    const existing = this.tabs.get(tabId);
    if (existing) {
      existing.port = port;
      existing.discarded = false;
      existing.frozen = false;
      existing.loading = false;
      if (typeof meta.url === 'string' && meta.url.length > 0) existing.url = meta.url;
      if (typeof meta.title === 'string' && meta.title.length > 0) existing.title = meta.title;
      existing.lastSeenAt = now;
      existing.lastActivityAt = now;
      return existing;
    }

    const entry = createEmptyEntry(tabId, now, meta);
    entry.port = port;
    entry.discarded = false;
    entry.frozen = false;
    entry.loading = false;
    this.tabs.set(tabId, entry);
    return entry;
  }

  recomputeApprovedTotal(entry) {
    if (!entry) return 0;
    let subTotal = 0;
    for (const count of entry.subframeCountsBySession.values()) {
      subTotal += count || 0;
    }
    entry.subframeApprovedCount = subTotal;
    entry.approvedCount = (entry.mainApprovedCount || 0) + subTotal;

    let subBreakerState = BREAKER_STATES.CLOSED;
    let subBreakerReason = '';
    for (const sub of entry.subframePorts.values()) {
      if (sub.breakerState && sub.breakerState !== BREAKER_STATES.CLOSED) {
        subBreakerState = sub.breakerState;
        subBreakerReason = sub.breakerReason || '';
        break;
      }
    }
    entry.subframeBreakerState = subBreakerState;
    entry.subframeBreakerReason = subBreakerReason;

    if (entry.mainBreakerState && entry.mainBreakerState !== BREAKER_STATES.CLOSED) {
      entry.breakerState = entry.mainBreakerState;
      entry.breakerReason = entry.mainBreakerReason || '';
    } else if (subBreakerState !== BREAKER_STATES.CLOSED) {
      entry.breakerState = subBreakerState;
      entry.breakerReason = subBreakerReason;
    } else {
      entry.breakerState = BREAKER_STATES.CLOSED;
      entry.breakerReason = '';
    }
    return entry.approvedCount;
  }

  attachSubframePort(tabId, port, meta = {}) {
    const now = this.nowFn();
    let entry = this.tabs.get(tabId);
    if (!entry) {
      entry = createEmptyEntry(tabId, now, { ...meta, approvedCount: 0 });
      this.tabs.set(tabId, entry);
    }
    entry.discarded = false;
    entry.frozen = false;
    entry.loading = false;
    if (!entry.subframePorts.has(port)) {
      const subId = entry.nextSubframeSeq++;
      entry.subframePorts.set(port, {
        subId,
        sessionId: '',
        fallbackKey: `__anon_sf_${subId}`,
        approvedCount: 0,
        isStreamingActive: false,
        breakerState: BREAKER_STATES.CLOSED,
        breakerReason: '',
      });
    }
    entry.lastSeenAt = now;
    entry.lastActivityAt = now;
    this.recomputeApprovedTotal(entry);
    return entry;
  }

  updateSubframeTelemetry(tabId, port, rawPatch = {}) {
    const entry = this.tabs.get(tabId);
    if (!entry) return null;
    const sub = entry.subframePorts.get(port);
    if (!sub) return null;
    const now = this.nowFn();
    const patch =
      rawPatch && typeof rawPatch.payload === 'object' && rawPatch.payload !== null
        ? { ...rawPatch, ...rawPatch.payload }
        : rawPatch || {};

    if (typeof patch.sessionId === 'string' && patch.sessionId.length > 0 && patch.sessionId !== sub.sessionId) {
      if (!sub.sessionId && entry.subframeCountsBySession.has(sub.fallbackKey)) {
        const priorAnon = entry.subframeCountsBySession.get(sub.fallbackKey) || 0;
        entry.subframeCountsBySession.delete(sub.fallbackKey);
        if (!entry.subframeCountsBySession.has(patch.sessionId)) {
          entry.subframeCountsBySession.set(patch.sessionId, priorAnon);
        }
      }
      sub.sessionId = patch.sessionId;
    }
    const countKey = sub.sessionId || sub.fallbackKey;
    entry.frozen = false;
    if (typeof patch.approvedCount === 'number' && Number.isFinite(patch.approvedCount)) {
      const nextSubCount = Math.max(0, Math.floor(patch.approvedCount));
      if (nextSubCount !== sub.approvedCount) {
        entry.lastActivityAt = now;
        if (nextSubCount > sub.approvedCount) entry.lastBusyActivityAt = now;
      }
      sub.approvedCount = nextSubCount;
      entry.subframeCountsBySession.set(countKey, nextSubCount);
    }
    if (typeof patch.isStreamingActive === 'boolean') {
      const wasSubStreaming = sub.isStreamingActive === true;
      sub.isStreamingActive = patch.isStreamingActive;
      if (patch.isStreamingActive || wasSubStreaming) {
        entry.lastActivityAt = now;
        entry.lastBusyActivityAt = now;
      }
    }
    if (typeof patch.lastDomMutationAt === 'number' && Number.isFinite(patch.lastDomMutationAt)) {
      if (patch.lastDomMutationAt > entry.lastDomMutationAt) {
        entry.lastActivityAt = now;
        entry.lastDomMutationAt = patch.lastDomMutationAt;
      }
    }
    if (!entry.pendingSyncReset && typeof patch.breakerState === 'string' && patch.breakerState.length > 0) {
      sub.breakerState = patch.breakerState;
      sub.breakerReason = typeof patch.breakerReason === 'string' ? patch.breakerReason : '';
    }
    entry.lastSeenAt = now;
    this.recomputeApprovedTotal(entry);
    return entry;
  }

  detachSubframePort(tabId, disconnectedPort) {
    const entry = this.tabs.get(tabId);
    if (!entry) return false;
    const sub = entry.subframePorts.get(disconnectedPort);
    if (!sub) return false;
    const prefix = `sf:${sub.subId}:`;
    for (const [reasonKey, timerId] of Array.from(entry.timers.entries())) {
      if (reasonKey.startsWith(prefix)) {
        this.timersDriver.clearTimer(timerId);
        entry.timers.delete(reasonKey);
      }
    }
    entry.subframePorts.delete(disconnectedPort);
    entry.lastSeenAt = this.nowFn();
    this.recomputeApprovedTotal(entry);
    return true;
  }

  detachPort(tabId, disconnectedPort) {
    const entry = this.tabs.get(tabId);
    if (!entry || entry.port !== disconnectedPort) return false;

    if (entry.subframePorts.size === 0) {
      this.clearTabTimers(tabId);
    }
    entry.port = null;
    entry.lastSeenAt = this.nowFn();
    return true;
  }

  updateTelemetry(tabId, rawPatch = {}) {
    const entry = this.tabs.get(tabId);
    if (!entry) return null;
    const now = this.nowFn();
    const patch =
      rawPatch && typeof rawPatch.payload === 'object' && rawPatch.payload !== null
        ? { ...rawPatch, ...rawPatch.payload }
        : rawPatch || {};

    const prevSessionId = entry.sessionId;
    const prevRoutePath = entry.routePath;
    entry.discarded = false;
    entry.frozen = false;
    entry.loading = false;
    if (typeof patch.sessionId === 'string' && patch.sessionId.length > 0) {
      entry.sessionId = patch.sessionId;
    }
    if (typeof patch.url === 'string' && patch.url.startsWith('https://gemini.google.com/')) {
      entry.url = patch.url;
    } else if (!entry.url && typeof patch.url === 'string' && patch.url.length > 0) {
      entry.url = patch.url;
    }
    if (typeof patch.title === 'string' && patch.title.length > 0) entry.title = patch.title;
    if (typeof patch.routePath === 'string' && patch.routePath.startsWith('/')) {
      entry.routePath = patch.routePath;
    }

    const sessionReloaded = Boolean(prevSessionId && entry.sessionId && entry.sessionId !== prevSessionId);
    const routeChanged = Boolean(prevRoutePath && entry.routePath && entry.routePath !== prevRoutePath);
    if (sessionReloaded || routeChanged) {
      entry.subframeCountsBySession.clear();
      if (!sessionReloaded && entry.subframePorts.size > 0) {
        for (const sub of entry.subframePorts.values()) {
          const key = sub.sessionId || sub.fallbackKey;
          if (sub.approvedCount > 0) {
            entry.subframeCountsBySession.set(key, sub.approvedCount);
          }
        }
      }
    }
    if (typeof patch.isHidden === 'boolean') {
      entry.isHidden = patch.isHidden;
    }
    if (typeof patch.approvedCount === 'number' && Number.isFinite(patch.approvedCount)) {
      const nextMainCount = Math.max(0, Math.floor(patch.approvedCount));
      if (nextMainCount !== entry.mainApprovedCount) {
        entry.lastActivityAt = now;
        if (nextMainCount > entry.mainApprovedCount) entry.lastBusyActivityAt = now;
      }
      entry.mainApprovedCount = nextMainCount;
      this.recomputeApprovedTotal(entry);
    }
    if (!entry.pendingSyncReset) {
      const localState =
        typeof patch.localBreakerState === 'string' && patch.localBreakerState.length > 0
          ? patch.localBreakerState
          : typeof patch.breakerState === 'string' && patch.breakerState.length > 0
            ? patch.breakerState
            : null;
      const localReason =
        typeof patch.localBreakerReason === 'string'
          ? patch.localBreakerReason
          : typeof patch.breakerReason === 'string'
            ? patch.breakerReason
            : null;
      if (localState !== null) {
        // Prevent top-frame CLOSED telemetry from overwriting an active subframe breaker trip
        if (localState !== BREAKER_STATES.CLOSED || entry.subframeBreakerState === BREAKER_STATES.CLOSED) {
          entry.mainBreakerState = localState;
          if (localReason !== null) entry.mainBreakerReason = localReason;
        } else {
          entry.mainBreakerState = BREAKER_STATES.CLOSED;
          entry.mainBreakerReason = '';
        }
      }
    }
    if (
      !entry.pendingSyncOverride &&
      (patch.tabEnabledOverride === null || typeof patch.tabEnabledOverride === 'boolean')
    ) {
      entry.tabEnabledOverride = patch.tabEnabledOverride;
    }
    if (typeof patch.isStreamingActive === 'boolean') {
      const wasMainStreaming = entry.isStreamingActive === true;
      entry.isStreamingActive = patch.isStreamingActive;
      if (patch.isStreamingActive || wasMainStreaming) {
        entry.lastActivityAt = now;
        entry.lastBusyActivityAt = now;
      }
    }
    if (typeof patch.lastDomMutationAt === 'number' && Number.isFinite(patch.lastDomMutationAt)) {
      if (patch.lastDomMutationAt > entry.lastDomMutationAt) {
        entry.lastActivityAt = now;
      }
      entry.lastDomMutationAt = patch.lastDomMutationAt;
    }
    entry.lastSeenAt = now;
    this.recomputeApprovedTotal(entry);
    return entry;
  }

  resetBreaker(tabId) {
    const entry = this.tabs.get(tabId);
    if (!entry) return null;
    const now = this.nowFn();
    entry.mainBreakerState = BREAKER_STATES.CLOSED;
    entry.mainBreakerReason = '';
    for (const sub of entry.subframePorts.values()) {
      sub.breakerState = BREAKER_STATES.CLOSED;
      sub.breakerReason = '';
    }
    this.recomputeApprovedTotal(entry);
    entry.lastSeenAt = now;
    entry.lastActivityAt = now;
    return entry;
  }

  setTabOverride(tabId, enabled) {
    const entry = this.tabs.get(tabId);
    if (!entry) return null;
    const now = this.nowFn();
    entry.tabEnabledOverride = typeof enabled === 'boolean' ? enabled : null;
    entry.lastSeenAt = now;
    entry.lastActivityAt = now;
    return entry;
  }

  scheduleTick(tabId, delayMs, reason, onFire) {
    const entry = this.tabs.get(tabId);
    if (!entry || typeof onFire !== 'function') return false;

    const now = this.nowFn();
    entry.lastActivityAt = now;
    entry.lastBusyActivityAt = now;
    const reasonKey = String(reason || 'tick');
    const existingTimerId = entry.timers.get(reasonKey);
    if (existingTimerId !== undefined) {
      this.timersDriver.clearTimer(existingTimerId);
      entry.timers.delete(reasonKey);
    }

    const clamped = clampDelayMs(delayMs);
    const timerId = this.timersDriver.setTimer(() => {
      const current = this.tabs.get(tabId);
      if (!current) return;
      current.timers.delete(reasonKey);
      onFire(current);
    }, clamped);

    entry.timers.set(reasonKey, timerId);
    return true;
  }

  clearTabTimers(tabId) {
    const entry = this.tabs.get(tabId);
    if (!entry) return 0;
    let cleared = 0;
    for (const timerId of entry.timers.values()) {
      this.timersDriver.clearTimer(timerId);
      cleared += 1;
    }
    entry.timers.clear();
    return cleared;
  }

  replaceTab(addedTabId, removedTabId) {
    if (
      typeof addedTabId !== 'number' ||
      !Number.isFinite(addedTabId) ||
      typeof removedTabId !== 'number' ||
      !Number.isFinite(removedTabId) ||
      addedTabId === removedTabId
    ) {
      return null;
    }
    const oldEntry = this.tabs.get(removedTabId);
    if (!oldEntry) return this.tabs.get(addedTabId) ?? null;

    this.clearTabTimers(removedTabId);
    this.tabs.delete(removedTabId);

    const now = this.nowFn();
    const existing = this.tabs.get(addedTabId);
    if (existing) {
      if (!existing.url && oldEntry.url) existing.url = oldEntry.url;
      if (!existing.title && oldEntry.title) existing.title = oldEntry.title;
      if (!existing.sessionId && oldEntry.sessionId) existing.sessionId = oldEntry.sessionId;
      if (oldEntry.mainApprovedCount > existing.mainApprovedCount) {
        existing.mainApprovedCount = oldEntry.mainApprovedCount;
      }
      if (existing.tabEnabledOverride === null && typeof oldEntry.tabEnabledOverride === 'boolean') {
        existing.tabEnabledOverride = oldEntry.tabEnabledOverride;
      }
      if (
        existing.mainBreakerState === BREAKER_STATES.CLOSED &&
        oldEntry.mainBreakerState !== BREAKER_STATES.CLOSED
      ) {
        existing.mainBreakerState = oldEntry.mainBreakerState;
        existing.mainBreakerReason = oldEntry.mainBreakerReason;
      }
      existing.lastSeenAt = now;
      this.recomputeApprovedTotal(existing);
      return existing;
    }

    oldEntry.tabId = addedTabId;
    oldEntry.port = null;
    oldEntry.subframePorts.clear();
    oldEntry.discarded = true;
    oldEntry.isStreamingActive = false;
    oldEntry.lastSeenAt = now;
    this.recomputeApprovedTotal(oldEntry);
    this.tabs.set(addedTabId, oldEntry);
    return oldEntry;
  }

  removeTab(tabId) {
    if (!this.tabs.has(tabId)) return false;
    this.clearTabTimers(tabId);
    this.tabs.delete(tabId);
    return true;
  }

  activeTimerCount() {
    let total = 0;
    for (const entry of this.tabs.values()) {
      total += entry.timers.size;
    }
    return total;
  }

  listSnapshots() {
    return Array.from(this.tabs.values())
      .sort((a, b) => a.tabId - b.tabId)
      .map((entry) => ({
        tabId: entry.tabId,
        sessionId: entry.sessionId,
        url: entry.url,
        title: entry.title,
        routePath: entry.routePath,
        discarded: entry.discarded,
        frozen: entry.frozen === true,
        approvedCount: entry.approvedCount,
        breakerState: entry.breakerState,
        breakerReason: entry.breakerReason,
        tabEnabledOverride: entry.tabEnabledOverride,
        isStreamingActive: entry.isStreamingActive,
        isHidden: entry.isHidden,
        lastDomMutationAt: entry.lastDomMutationAt,
        lastActivityAt: entry.lastActivityAt,
        lastBusyActivityAt: entry.lastBusyActivityAt,
        connectedAt: entry.connectedAt,
        lastSeenAt: entry.lastSeenAt,
        pendingTimers: entry.timers.size,
        connected: Boolean(entry.port || entry.subframePorts.size > 0),
      }));
  }

  dispose() {
    for (const tabId of Array.from(this.tabs.keys())) {
      this.clearTabTimers(tabId);
    }
    this.tabs.clear();
  }
}
