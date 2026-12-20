import { ACTION_TIERS, BREAKER_STATES } from '../shared/contracts.mjs';
import {
  WALK_ACTIONS,
  extractFullTextDeep,
  getClassStr,
  getUpperTag,
  isElementVisibleAndEnabled,
  isExcludedSubtreeNode,
  walkShadowTree,
} from '../shared/dom-walker.mjs';
import { detectQuotaOrFatalError } from '../shared/rules.mjs';

const STOP_ARIA_LABEL_REGEX =
  /^(stop|stop generating|stop response|停止|停止生成|停止回答|停止回应|停止回應|停止运行|停止執行)$/i;

const STREAMING_SCAN_SKIP_TAGS = new Set([
  'MAT-SIDENAV',
  'BARD-SIDENAV',
  'CONVERSATIONS-LIST',
  'SIDE-NAVIGATION',
  'NAV',
  'CODE-BLOCK',
  'PRE',
  'CODE',
  'SCRIPT',
  'STYLE',
  'NOSCRIPT',
  'SVG',
]);

const MAX_RECENT_FINGERPRINTS = 6;
const SHORT_QUOTA_RESPONSE_MAX_CHARS = 320;
const ENCLOSED_CJK_QUOTATION_REGEX = /^(?:“[^”]+”|「[^」]+」|『[^』]+』)[.。!！]?$/s;

export function computeTextFingerprint(text) {
  const norm = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!norm) return '';

  let hash = 0x811c9dc5;
  for (let i = 0; i < norm.length; i++) {
    hash ^= norm.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export function computeCanonicalFingerprint(text) {
  const core = String(text ?? '')
    .toLowerCase()
    .replace(/[\p{P}\p{S}\s]+/gu, ' ')
    .trim();
  if (!core) return computeTextFingerprint(text);
  const tail = core.length > 1600 ? core.slice(-1600) : core;
  return computeTextFingerprint(tail);
}

export function isStopOrStreamingElement(el) {
  if (!el || el.nodeType !== 1) return false;
  if (typeof el.getAttribute === 'function') {
    const testId = el.getAttribute('data-test-id');
    if (testId && testId.trim() === 'stop-button') return true;

    const aria = el.getAttribute('aria-label');
    if (aria && STOP_ARIA_LABEL_REGEX.test(aria.trim())) return true;

    const cls = getClassStr(el);
    if (cls && cls.includes('streaming-cursor') && el.getAttribute('hidden') === null) {
      return true;
    }
  }
  return false;
}

export function isStreamingIndicatorPresent(root) {
  if (!root) return false;
  let present = false;

  walkShadowTree(root, (node) => {
    if (node.nodeType !== 1) return WALK_ACTIONS.CONTINUE;
    const tag = getUpperTag(node);
    if (STREAMING_SCAN_SKIP_TAGS.has(tag) || node.id === 'gwap-hud-host') {
      return WALK_ACTIONS.SKIP_SUBTREE;
    }
    if (isStopOrStreamingElement(node) && isElementVisibleAndEnabled(node)) {
      present = true;
      return WALK_ACTIONS.STOP;
    }
    return WALK_ACTIONS.CONTINUE;
  });

  return present;
}

export function findLatestResponseElement(root) {
  if (!root) return null;
  let lastModelResponse = null;
  let lastFallbackMsg = null;

  walkShadowTree(root, (node) => {
    if (node.nodeType !== 1) return WALK_ACTIONS.CONTINUE;
    const tag = getUpperTag(node);
    if (isExcludedSubtreeNode(node, tag)) return WALK_ACTIONS.SKIP_SUBTREE;
    if (tag === 'USER-QUERY') return WALK_ACTIONS.SKIP_SUBTREE;
    if (tag === 'MODEL-RESPONSE') {
      lastModelResponse = node;
      return WALK_ACTIONS.SKIP_SUBTREE;
    }
    if (typeof node.getAttribute === 'function' && Boolean(node.getAttribute('data-message-id'))) {
      lastFallbackMsg = node;
    }
    return WALK_ACTIONS.CONTINUE;
  });

  return lastModelResponse || lastFallbackMsg;
}

function hasCodeOrBlockquoteDeep(container) {
  if (!container) return false;
  let found = false;
  walkShadowTree(container, (node) => {
    if (node.nodeType !== 1) return WALK_ACTIONS.CONTINUE;
    const tag = getUpperTag(node);
    if (tag === 'CODE-BLOCK' || tag === 'PRE' || tag === 'CODE' || tag === 'BLOCKQUOTE') {
      found = true;
      return WALK_ACTIONS.STOP;
    }
    return WALK_ACTIONS.CONTINUE;
  });
  return found;
}

export function extractLatestResponseSnapshot(
  root,
  { excludeCode = false, latestResponseEl = undefined } = {},
) {
  const targetEl =
    latestResponseEl !== undefined ? latestResponseEl : findLatestResponseElement(root);
  if (!targetEl) return { tail: '', fullLength: 0 };
  const norm = extractFullTextDeep(targetEl, { excludeCode });
  return {
    tail: norm.length > 2000 ? norm.slice(-2000) : norm,
    fullLength: norm.length,
  };
}

export function extractLatestResponseText(root, { excludeCode = false } = {}) {
  return extractLatestResponseSnapshot(root, { excludeCode }).tail;
}

export function buildQuotaCandidateTextFromSnapshot(pageSnapshot) {
  const segments = [];
  if (Array.isArray(pageSnapshot?.alertNodes)) {
    for (let i = 0; i < pageSnapshot.alertNodes.length; i++) {
      segments.push(extractFullTextDeep(pageSnapshot.alertNodes[i], { excludeCode: true }));
    }
  }
  const lastResp = pageSnapshot?.latestResponseEl;
  if (lastResp && !hasCodeOrBlockquoteDeep(lastResp)) {
    const prose = extractFullTextDeep(lastResp, { excludeCode: true, excludeBlockquotes: true });
    if (
      prose &&
      prose.length <= SHORT_QUOTA_RESPONSE_MAX_CHARS &&
      !ENCLOSED_CJK_QUOTATION_REGEX.test(prose)
    ) {
      segments.push(prose);
    }
  }
  return segments.join(' ').trim();
}

export function extractSystemQuotaCandidateText(root, { latestResponseEl = undefined } = {}) {
  if (!root) return '';
  const alertNodes = [];

  walkShadowTree(root, (node) => {
    if (node.nodeType !== 1) return WALK_ACTIONS.CONTINUE;
    const tag = getUpperTag(node);
    if (isExcludedSubtreeNode(node, tag)) return WALK_ACTIONS.SKIP_SUBTREE;
    const role = typeof node.getAttribute === 'function' ? node.getAttribute('role') : null;
    const cls = getClassStr(node);

    if (
      role === 'alert' ||
      tag === 'MAT-MDC-SNACK-BAR-CONTAINER' ||
      (cls &&
        (cls.includes('error-banner') ||
          cls.includes('quota-banner') ||
          cls.includes('rate-limit')))
    ) {
      if (isElementVisibleAndEnabled(node)) {
        alertNodes.push(node);
      }
      return WALK_ACTIONS.SKIP_SUBTREE;
    }
    return WALK_ACTIONS.CONTINUE;
  });

  const lastResp =
    latestResponseEl !== undefined ? latestResponseEl : findLatestResponseElement(root);
  return buildQuotaCandidateTextFromSnapshot({ alertNodes, latestResponseEl: lastResp });
}

export function recordResponseFingerprint(tabState, fp, responseLength = 0) {
  if (!tabState) return;
  if (fp) {
    tabState.lastResponseFingerprint = fp;
    if (!Array.isArray(tabState.recentResponseFingerprints)) {
      tabState.recentResponseFingerprints = [];
    }
    tabState.recentResponseFingerprints.push(fp);
    while (tabState.recentResponseFingerprints.length > MAX_RECENT_FINGERPRINTS) {
      tabState.recentResponseFingerprints.shift();
    }
  }
  if (Number.isFinite(responseLength) && responseLength >= 0) {
    tabState.lastResponseLength = responseLength;
  }
}

export function evaluateCandidateWithBreaker({
  root,
  candidate,
  policyConfig,
  tabState,
  nowMs = Date.now(),
  pageSnapshot = null,
}) {
  if (tabState.breakerState !== BREAKER_STATES.CLOSED) {
    return { decision: 'BLOCKED_BREAKER', reason: tabState.breakerReason };
  }

  let quotaCandidateText;
  if (pageSnapshot) {
    if (pageSnapshot._quotaText === undefined) {
      pageSnapshot._quotaText = buildQuotaCandidateTextFromSnapshot(pageSnapshot);
    }
    quotaCandidateText = pageSnapshot._quotaText;
  } else {
    quotaCandidateText = extractSystemQuotaCandidateText(root);
  }

  const matchedQuotaPhrase = detectQuotaOrFatalError(quotaCandidateText);
  if (matchedQuotaPhrase) {
    tabState.breakerState = BREAKER_STATES.TRIPPED_QUOTA;
    tabState.breakerReason = matchedQuotaPhrase;
    return {
      decision: 'TRIPPED',
      state: BREAKER_STATES.TRIPPED_QUOTA,
      reason: matchedQuotaPhrase,
    };
  }

  if (
    candidate?.tier === ACTION_TIERS.PERMISSION_ALLOW ||
    candidate?.tier === ACTION_TIERS.CUSTOM_ALLOW ||
    candidate?.tier === ACTION_TIERS.TASK_ADVANCE
  ) {
    return { decision: 'EXECUTE_NOW' };
  }

  if (candidate?.tier === ACTION_TIERS.CONTINUE_STREAM) {
    const streamingActive = pageSnapshot
      ? pageSnapshot.isStreaming
      : isStreamingIndicatorPresent(root);

    if (streamingActive) {
      return {
        decision: 'DEFER',
        delayMs: policyConfig.settleWindowMs,
        reason: 'streaming_active',
      };
    }

    const quietMs = nowMs - tabState.lastDomMutationAt;
    if (quietMs < policyConfig.settleWindowMs) {
      return {
        decision: 'DEFER',
        delayMs: policyConfig.settleWindowMs - quietMs + 40,
        reason: 'settle_wait',
      };
    }

    if (tabState.consecutiveContinues >= policyConfig.maxConsecutiveContinues) {
      tabState.breakerState = BREAKER_STATES.TRIPPED_CAP;
      tabState.breakerReason = 'max_consecutive_continues';
      return {
        decision: 'TRIPPED',
        state: BREAKER_STATES.TRIPPED_CAP,
        reason: tabState.breakerReason,
      };
    }

    if (pageSnapshot && pageSnapshot._latestSnap === undefined) {
      pageSnapshot._latestSnap = extractLatestResponseSnapshot(root, {
        latestResponseEl: pageSnapshot.latestResponseEl,
      });
    }
    const snap = pageSnapshot ? pageSnapshot._latestSnap : extractLatestResponseSnapshot(root);

    const latestProse = snap.tail;
    const exactFp = computeTextFingerprint(latestProse);
    const canonicalFp = computeCanonicalFingerprint(latestProse);
    const currentLen = snap.fullLength;

    if (tabState.consecutiveContinues > 0) {
      const recentList = Array.isArray(tabState.recentResponseFingerprints)
        ? tabState.recentResponseFingerprints
        : [];
      const matchesPrevExact =
        Boolean(exactFp) &&
        (exactFp === tabState.lastResponseFingerprint || recentList.includes(exactFp));
      const matchesPrevCanonical =
        Boolean(canonicalFp) &&
        (canonicalFp === tabState.lastResponseFingerprint || recentList.includes(canonicalFp));
      const prevLen = Number(tabState.lastResponseLength || 0);
      const isTrivialDelta =
        tabState.consecutiveContinues >= 2 && prevLen > 0 && Math.abs(currentLen - prevLen) < 8;

      if (matchesPrevExact || matchesPrevCanonical || isTrivialDelta) {
        tabState.breakerState = BREAKER_STATES.TRIPPED_STAGNANT;
        tabState.breakerReason = isTrivialDelta
          ? 'trivial_delta_stagnation'
          : 'stagnant_response_fingerprint';
        return {
          decision: 'TRIPPED',
          state: BREAKER_STATES.TRIPPED_STAGNANT,
          reason: tabState.breakerReason,
        };
      }
    }

    return {
      decision: 'EXECUTE_NOW',
      responseFingerprint: canonicalFp || exactFp,
      exactFingerprint: exactFp,
      responseLength: currentLen,
    };
  }

  return { decision: 'EXECUTE_NOW' };
}

export function resetTabBreaker(tabState) {
  tabState.breakerState = BREAKER_STATES.CLOSED;
  tabState.breakerReason = '';
  tabState.consecutiveContinues = 0;
  tabState.lastResponseFingerprint = '';
  tabState.recentResponseFingerprints = [];
  tabState.lastResponseLength = 0;
  return tabState;
}
