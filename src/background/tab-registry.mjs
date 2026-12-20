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
    typeof meta.routePath === 'string' && meta.routePath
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
    loading: meta.loading === true,
    approvedCount:
      typeof meta.approvedCount === 'number' && Number.isFinite(meta.approvedCount)
        ? Math.max(0, Math.floor(meta.approvedCount))
        : 0,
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
          existing.approvedCount === 0
        ) {
          existing.approvedCount = Math.max(0, Math.floor(snap.approvedCount));
        }
        if (
          !existing.pendingSyncReset &&
          existing.breakerState === BREAKER_STATES.CLOSED &&
          typeof snap.breakerState === 'string' &&
          snap.breakerState !== BREAKER_STATES.CLOSED
        ) {
          existing.breakerState = snap.breakerState;
          existing.breakerReason = typeof snap.breakerReason === 'string' ? snap.breakerReason : '';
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
      if (!entry.port && !liveIds.has(tabId)) {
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
    entry.loading = false;
    this.tabs.set(tabId, entry);
    return entry;
  }

  detachPort(tabId, disconnectedPort) {
    const entry = this.tabs.get(tabId);
    if (!entry || entry.port !== disconnectedPort) return false;

    this.clearTabTimers(tabId);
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

    entry.discarded = false;
    entry.loading = false;
    if (typeof patch.sessionId === 'string' && patch.sessionId.length > 0) {
      entry.sessionId = patch.sessionId;
    }
    if (typeof patch.url === 'string' && patch.url.length > 0) entry.url = patch.url;
    if (typeof patch.title === 'string' && patch.title.length > 0) entry.title = patch.title;
    if (typeof patch.routePath === 'string' && patch.routePath.length > 0) {
      entry.routePath = patch.routePath;
    }
    if (typeof patch.isHidden === 'boolean') {
      entry.isHidden = patch.isHidden;
    }
    if (typeof patch.approvedCount === 'number' && Number.isFinite(patch.approvedCount)) {
      const nextCount = Math.max(0, Math.floor(patch.approvedCount));
      if (nextCount !== entry.approvedCount) {
        entry.lastActivityAt = now;
      }
      entry.approvedCount = nextCount;
    }
    if (!entry.pendingSyncReset) {
      if (typeof patch.breakerState === 'string' && patch.breakerState.length > 0) {
        entry.breakerState = patch.breakerState;
      }
      if (typeof patch.breakerReason === 'string') {
        entry.breakerReason = patch.breakerReason;
      }
    }
    if (
      !entry.pendingSyncOverride &&
      (patch.tabEnabledOverride === null || typeof patch.tabEnabledOverride === 'boolean')
    ) {
      entry.tabEnabledOverride = patch.tabEnabledOverride;
    }
    if (typeof patch.isStreamingActive === 'boolean') {
      entry.isStreamingActive = patch.isStreamingActive;
      if (patch.isStreamingActive) entry.lastActivityAt = now;
    }
    if (typeof patch.lastDomMutationAt === 'number' && Number.isFinite(patch.lastDomMutationAt)) {
      if (patch.lastDomMutationAt > entry.lastDomMutationAt) {
        entry.lastActivityAt = now;
      }
      entry.lastDomMutationAt = patch.lastDomMutationAt;
    }
    entry.lastSeenAt = now;
    return entry;
  }

  resetBreaker(tabId) {
    const entry = this.tabs.get(tabId);
    if (!entry) return null;
    const now = this.nowFn();
    entry.breakerState = BREAKER_STATES.CLOSED;
    entry.breakerReason = '';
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

    entry.lastActivityAt = this.nowFn();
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
        approvedCount: entry.approvedCount,
        breakerState: entry.breakerState,
        breakerReason: entry.breakerReason,
        tabEnabledOverride: entry.tabEnabledOverride,
        isStreamingActive: entry.isStreamingActive,
        isHidden: entry.isHidden,
        lastDomMutationAt: entry.lastDomMutationAt,
        lastActivityAt: entry.lastActivityAt,
        connectedAt: entry.connectedAt,
        lastSeenAt: entry.lastSeenAt,
        pendingTimers: entry.timers.size,
        connected: Boolean(entry.port),
      }));
  }

  dispose() {
    for (const tabId of Array.from(this.tabs.keys())) {
      this.clearTabTimers(tabId);
    }
    this.tabs.clear();
  }
}
