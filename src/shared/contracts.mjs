export const STORAGE_KEY_POLICY = 'gwap_policy_config_v1';
export const PORT_NAME_KEEPALIVE = 'gwap_keepalive_port_v1';
export const PORT_ROTATE_INTERVAL_MS = 240_000;
export const SW_HEARTBEAT_ALARM_NAME = 'gwap_sw_heartbeat_v1';
export const SW_HEARTBEAT_PERIOD_MINUTES = 0.5;
export const RAF_WAKE_EVENT = '__gwap_raf_wake__';
export const CLICKED_AT_ATTR = 'data-gwap-clicked-at';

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
  WAKE_TICK: 'WAKE_TICK',
  TAB_TELEMETRY: 'TAB_TELEMETRY',
  PING: 'PING',
  PONG: 'PONG',
  RESET_TAB_BREAKER: 'RESET_TAB_BREAKER',
  SET_TAB_OVERRIDE: 'SET_TAB_OVERRIDE',
  SUBFRAME_EVENT: 'SUBFRAME_EVENT',
});

export const DEFAULT_POLICY_CONFIG = Object.freeze({
  globalEnabled: true,
  approvalTier: 'always',
  autoAdvanceTask: true,
  autoClickContinue: true,
  allowQuickYesChips: true,
  showInPageHud: true,
  clickDelayMs: 0,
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

function parseCustomAllowLabels(rawLabels) {
  const items = Array.isArray(rawLabels)
    ? rawLabels
    : typeof rawLabels === 'string'
      ? rawLabels.split(/[,，\n]/)
      : [];
  if (items.length === 0) return [];

  const out = [];
  const seen = new Set();
  for (let i = 0; i < items.length && out.length < 50; i++) {
    const trimmed = String(items[i] ?? '').trim();
    if (!trimmed || trimmed.length > 48) continue;
    const dedupeKey = trimmed.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push(trimmed);
  }
  return out;
}

export function normalizePolicyConfig(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    globalEnabled:
      typeof src.globalEnabled === 'boolean' ? src.globalEnabled : DEFAULT_POLICY_CONFIG.globalEnabled,
    approvalTier: VALID_TIERS.has(src.approvalTier) ? src.approvalTier : DEFAULT_POLICY_CONFIG.approvalTier,
    autoAdvanceTask:
      typeof src.autoAdvanceTask === 'boolean' ? src.autoAdvanceTask : DEFAULT_POLICY_CONFIG.autoAdvanceTask,
    autoClickContinue:
      typeof src.autoClickContinue === 'boolean'
        ? src.autoClickContinue
        : DEFAULT_POLICY_CONFIG.autoClickContinue,
    allowQuickYesChips:
      typeof src.allowQuickYesChips === 'boolean'
        ? src.allowQuickYesChips
        : DEFAULT_POLICY_CONFIG.allowQuickYesChips,
    showInPageHud:
      typeof src.showInPageHud === 'boolean' ? src.showInPageHud : DEFAULT_POLICY_CONFIG.showInPageHud,
    clickDelayMs: clampInt(src.clickDelayMs, 0, 5000, DEFAULT_POLICY_CONFIG.clickDelayMs),
    settleWindowMs: clampInt(src.settleWindowMs, 300, 30_000, DEFAULT_POLICY_CONFIG.settleWindowMs),
    elementCooldownMs: clampInt(src.elementCooldownMs, 500, 60_000, DEFAULT_POLICY_CONFIG.elementCooldownMs),
    maxConsecutiveContinues: clampInt(
      src.maxConsecutiveContinues,
      1,
      200,
      DEFAULT_POLICY_CONFIG.maxConsecutiveContinues,
    ),
    customAllowLabels: parseCustomAllowLabels(src.customAllowLabels),
  };
}

export function normalizeTabOverride(enabledOrNull, globalEnabled = true) {
  const normalized = typeof enabledOrNull === 'boolean' ? enabledOrNull : null;
  if (normalized === true && globalEnabled === true) return null;
  return normalized;
}

let fallbackSeq = 0;
export function generateRuntimeId(prefix = 'gwap') {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `${prefix}-${globalThis.crypto.randomUUID()}`;
  }
  fallbackSeq = (fallbackSeq + 1) & 0xfffff;
  return `${prefix}-${Date.now().toString(36)}-${fallbackSeq.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function computeEffectiveEnabled(globalEnabled, tabEnabledOverride) {
  if (globalEnabled === false) return false;
  return tabEnabledOverride !== false;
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

export function createTabSessionState(pathname = '/app', nowMs = Date.now(), initial = {}) {
  const rawOverride = initial?.tabEnabledOverride;
  const tabEnabledOverride = typeof rawOverride === 'boolean' ? rawOverride : null;
  const rawApproved = initial?.approvedCount;
  const approvedCount =
    typeof rawApproved === 'number' &&
    Number.isInteger(rawApproved) &&
    rawApproved >= 0 &&
    rawApproved <= 1_000_000
      ? rawApproved
      : 0;
  const rawBreakerState = initial?.breakerState;
  const breakerState =
    typeof rawBreakerState === 'string' && Object.values(BREAKER_STATES).includes(rawBreakerState)
      ? rawBreakerState
      : BREAKER_STATES.CLOSED;
  const breakerReason =
    breakerState !== BREAKER_STATES.CLOSED && typeof initial?.breakerReason === 'string'
      ? initial.breakerReason.slice(0, 240)
      : '';

  return {
    sessionId: generateRuntimeId('gwap'),
    routePath: String(pathname || '/app'),
    tabEnabledOverride,
    initialHistoricalNodes: new WeakSet(),
    clickedCooldownMap: new WeakMap(),
    lastDomMutationAt: nowMs,
    isStreamingActive: false,
    consecutiveContinues: 0,
    approvedCount,
    lastActionLabel: '',
    lastResponseFingerprint: '',
    recentResponseFingerprints: [],
    lastResponseLength: 0,
    breakerState,
    breakerReason,
  };
}
