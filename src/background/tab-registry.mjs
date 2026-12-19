import { BREAKER_STATES } from '../shared/contracts.mjs';

const MIN_TICK_DELAY_MS = 20;
const MAX_TICK_DELAY_MS = 60_000;

function clampDelayMs(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return MIN_TICK_DELAY_MS;
  return Math.min(MAX_TICK_DELAY_MS, Math.max(MIN_TICK_DELAY_MS, Math.round(num)));
}

export class TabRegistry {
  constructor({ timerApi = globalThis, nowFn = () => Date.now() } = {}) {
    this.timerApi = timerApi;
    this.nowFn = nowFn;
    this.tabs = new Map();
  }

  get size() {
    return this.tabs.size;
  }

  get(tabId) {
    return this.tabs.get(tabId) ?? null;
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
          existing.pendingSyncReset = false;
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

      this.tabs.set(snap.tabId, {
        tabId: snap.tabId,
        port: null,
        url: typeof snap.url === 'string' ? snap.url : '',
        title: typeof snap.title === 'string' ? snap.title : '',
        routePath: typeof snap.routePath === 'string' ? snap.routePath : '/app',
        approvedCount:
          typeof snap.approvedCount === 'number' && Number.isFinite(snap.approvedCount)
            ? Math.max(0, Math.floor(snap.approvedCount))
            : 0,
        breakerState:
          typeof snap.breakerState === 'string' && snap.breakerState.length > 0
            ? snap.breakerState
            : BREAKER_STATES.CLOSED,
        breakerReason: typeof snap.breakerReason === 'string' ? snap.breakerReason : '',
        tabEnabledOverride:
          snap.tabEnabledOverride === null || typeof snap.tabEnabledOverride === 'boolean'
            ? snap.tabEnabledOverride
            : null,
        isStreamingActive: snap.isStreamingActive === true,
        lastDomMutationAt: typeof snap.lastDomMutationAt === 'number' ? snap.lastDomMutationAt : now,
        lastActivityAt: typeof snap.lastActivityAt === 'number' ? snap.lastActivityAt : now,
        connectedAt: typeof snap.connectedAt === 'number' ? snap.connectedAt : now,
        lastSeenAt: typeof snap.lastSeenAt === 'number' ? snap.lastSeenAt : now,
        pendingSyncOverride: false,
        pendingSyncReset: false,
        timers: new Map(),
      });
      restored += 1;
    }
    return restored;
  }

  attachPort(tabId, port, meta = {}) {
    const now = this.nowFn();
    const existing = this.tabs.get(tabId);
    if (existing) {
      existing.port = port;
      if (typeof meta.url === 'string' && meta.url.length > 0) existing.url = meta.url;
      if (typeof meta.title === 'string' && meta.title.length > 0) existing.title = meta.title;
      existing.lastSeenAt = now;
      existing.lastActivityAt = now;
      return existing;
    }

    const entry = {
      tabId,
      port,
      url: typeof meta.url === 'string' ? meta.url : '',
      title: typeof meta.title === 'string' ? meta.title : '',
      routePath: '/app',
      approvedCount: 0,
      breakerState: BREAKER_STATES.CLOSED,
      breakerReason: '',
      tabEnabledOverride: null,
      isStreamingActive: false,
      lastDomMutationAt: now,
      lastActivityAt: now,
      connectedAt: now,
      lastSeenAt: now,
      pendingSyncOverride: false,
      pendingSyncReset: false,
      timers: new Map(),
    };
    this.tabs.set(tabId, entry);
    return entry;
  }

  detachPort(tabId, disconnectedPort) {
    const entry = this.tabs.get(tabId);
    if (!entry) return false;
    if (entry.port !== disconnectedPort) return false;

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

    if (typeof patch.url === 'string' && patch.url.length > 0) entry.url = patch.url;
    if (typeof patch.title === 'string' && patch.title.length > 0) entry.title = patch.title;
    if (typeof patch.routePath === 'string' && patch.routePath.length > 0) entry.routePath = patch.routePath;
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
      this.timerApi.clearTimeout(existingTimerId);
      entry.timers.delete(reasonKey);
    }

    const clamped = clampDelayMs(delayMs);
    const timerId = this.timerApi.setTimeout(() => {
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
      this.timerApi.clearTimeout(timerId);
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
        url: entry.url,
        title: entry.title,
        routePath: entry.routePath,
        approvedCount: entry.approvedCount,
        breakerState: entry.breakerState,
        breakerReason: entry.breakerReason,
        tabEnabledOverride: entry.tabEnabledOverride,
        isStreamingActive: entry.isStreamingActive,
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
