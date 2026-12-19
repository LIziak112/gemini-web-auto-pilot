export const STORAGE_KEY_POLICY = 'gwap_policy_config_v1';
export const SESSION_KEY_TABS = 'gwap_session_tabs_v1';
export const PORT_NAME_KEEPALIVE = 'gwap_keepalive_port_v1';
export const PORT_ROTATE_INTERVAL_MS = 240_000;
export const SW_HEARTBEAT_ALARM_NAME = 'gwap_sw_heartbeat_v1';
// Official Chrome 120+ alarms minimum period floor is 0.5 minutes (30s)
export const SW_HEARTBEAT_PERIOD_MINUTES = 0.5;

export const ACTION_TIERS = Object.freeze({
  CUSTOM_ALLOW: 'CUSTOM_ALLOW',
  PERMISSION_ALLOW: 'PERMISSION_ALLOW',
  TASK_ADVANCE: 'TASK_ADVANCE',
  CONTINUE_STREAM: 'CONTINUE_STREAM',
});

export const BREAKER_STATES = Object.freeze({
  CLOSED: 'CLOSED',
  TRIPPED_QUOTA: 'TRIPPED_QUOTA',
  TRIPPED_STAGNANT: 'TRIPPED_STAGNANT',
  TRIPPED_CAP: 'TRIPPED_CAP',
});

export const MSG_TYPES = Object.freeze({
  TAB_READY: 'TAB_READY',
  SCHEDULE_TICK: 'SCHEDULE_TICK',
  WAKE_TICK: 'WAKE_TICK',
  TAB_TELEMETRY: 'TAB_TELEMETRY',
  PING: 'PING',
  PONG: 'PONG',
  QUERY_ALL_TABS: 'QUERY_ALL_TABS',
  RESET_TAB_BREAKER: 'RESET_TAB_BREAKER',
  SET_TAB_OVERRIDE: 'SET_TAB_OVERRIDE',
});

export const DEFAULT_POLICY_CONFIG = Object.freeze({
  globalEnabled: true,
  approvalTier: 'always', // 'always' | 'session' | 'once'
  autoAdvanceTask: true,
  autoClickContinue: true,
  allowQuickYesChips: true,
  showInPageHud: true,
  clickDelayMs: 180,
  settleWindowMs: 1800,
  elementCooldownMs: 2500,
  maxConsecutiveContinues: 12,
  customAllowLabels: Object.freeze([]),
});

const VALID_TIERS = new Set(['always', 'session', 'once']);

function clampInt(val, min, max, fallback) {
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.round(num)));
}

export function normalizePolicyConfig(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  let customAllowLabels = [];
  if (Array.isArray(src.customAllowLabels)) {
    customAllowLabels = src.customAllowLabels
      .map((item) => String(item ?? '').trim())
      .filter((item) => item.length > 0 && item.length <= 48)
      .slice(0, 50);
  } else if (typeof src.customAllowLabels === 'string') {
    customAllowLabels = src.customAllowLabels
      .split(/[,，\n]/)
      .map((item) => item.trim())
      .filter((item) => item.length > 0 && item.length <= 48)
      .slice(0, 50);
  }

  return {
    globalEnabled: typeof src.globalEnabled === 'boolean' ? src.globalEnabled : DEFAULT_POLICY_CONFIG.globalEnabled,
    approvalTier: VALID_TIERS.has(src.approvalTier) ? src.approvalTier : DEFAULT_POLICY_CONFIG.approvalTier,
    autoAdvanceTask: typeof src.autoAdvanceTask === 'boolean' ? src.autoAdvanceTask : DEFAULT_POLICY_CONFIG.autoAdvanceTask,
    autoClickContinue: typeof src.autoClickContinue === 'boolean' ? src.autoClickContinue : DEFAULT_POLICY_CONFIG.autoClickContinue,
    allowQuickYesChips: typeof src.allowQuickYesChips === 'boolean' ? src.allowQuickYesChips : DEFAULT_POLICY_CONFIG.allowQuickYesChips,
    showInPageHud: typeof src.showInPageHud === 'boolean' ? src.showInPageHud : DEFAULT_POLICY_CONFIG.showInPageHud,
    clickDelayMs: clampInt(src.clickDelayMs, 0, 5000, DEFAULT_POLICY_CONFIG.clickDelayMs),
    settleWindowMs: clampInt(src.settleWindowMs, 300, 30_000, DEFAULT_POLICY_CONFIG.settleWindowMs),
    elementCooldownMs: clampInt(src.elementCooldownMs, 500, 60_000, DEFAULT_POLICY_CONFIG.elementCooldownMs),
    maxConsecutiveContinues: clampInt(src.maxConsecutiveContinues, 1, 200, DEFAULT_POLICY_CONFIG.maxConsecutiveContinues),
    customAllowLabels,
  };
}

let fallbackSeq = 0;
function generateId() {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  fallbackSeq = (fallbackSeq + 1) & 0xfffff;
  return `gwap-${Date.now().toString(36)}-${fallbackSeq.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function computeEffectiveEnabled(globalEnabled, tabEnabledOverride) {
  if (globalEnabled === false) return false;
  return tabEnabledOverride !== false;
}

export function createTabSessionState(pathname = '/app', nowMs = Date.now()) {
  return {
    sessionId: generateId(),
    routePath: String(pathname || '/app'),
    tabEnabledOverride: null,
    initialHistoricalNodes: new WeakSet(),
    clickedCooldownMap: new WeakMap(),
    observedShadowRoots: new WeakSet(),
    lastDomMutationAt: nowMs,
    isStreamingActive: false,
    hasLiveSessionActivity: false,
    consecutiveContinues: 0,
    approvedCount: 0,
    lastActionLabel: '',
    lastResponseFingerprint: '',
    recentResponseFingerprints: [],
    lastResponseLength: 0,
    breakerState: BREAKER_STATES.CLOSED,
    breakerReason: '',
  };
}
