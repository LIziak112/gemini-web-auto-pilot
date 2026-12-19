import { ACTION_TIERS, BREAKER_STATES } from '../shared/contracts.mjs';
import {
  extractFullTextDeep,
  getClassStr,
  isElementVisibleAndEnabled,
  isExcludedSubtreeNode,
} from '../shared/dom-walker.mjs';
import { detectQuotaOrFatalError } from '../shared/matcher.mjs';

const STOP_ARIA_LABEL_REGEX = /^(stop|stop generating|停止|停止生成|停止回答)$/i;

// Crucially does NOT skip INPUT-AREA or .input-area-container because Gemini's Stop button lives inside it!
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

export function computeTextFingerprint(text) {
  const norm = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!norm) return '';

  // Deterministic FNV-1a 32-bit hash
  let hash = 0x811c9dc5;
  for (let i = 0; i < norm.length; i++) {
    hash ^= norm.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export function computeCanonicalFingerprint(text) {
  // Strip trailing punctuation, symbols, and whitespace jitter so minor "." / "…" drift cannot bypass loop detection
  const core = String(text ?? '')
    .toLowerCase()
    .replace(/[\p{P}\p{S}\s]+/gu, ' ')
    .trim();
  if (!core) return computeTextFingerprint(text);
  const tail = core.length > 1600 ? core.slice(-1600) : core;
  return computeTextFingerprint(tail);
}

function isStopOrStreamingElement(el) {
  if (!el || el.nodeType !== 1) return false;
  if (typeof el.getAttribute === 'function') {
    const aria = (el.getAttribute('aria-label') || '').trim();
    if (aria && STOP_ARIA_LABEL_REGEX.test(aria)) return true;

    const testId = (el.getAttribute('data-test-id') || '').trim();
    if (testId === 'stop-button') return true;

    const cls = getClassStr(el);
    if (cls && cls.includes('streaming-cursor') && el.getAttribute('hidden') === null) {
      return true;
    }
  }
  return false;
}

export function isStreamingIndicatorPresent(root) {
  if (!root) return false;
  const stack = [root];

  while (stack.length > 0) {
    const node = stack.pop();
    if (!node) continue;

    if (node.nodeType === 1) {
      const tag = (node.tagName || '').toUpperCase();
      if (STREAMING_SCAN_SKIP_TAGS.has(tag) || node.id === 'gwap-hud-host') {
        continue;
      }
      if (isStopOrStreamingElement(node) && isElementVisibleAndEnabled(node)) {
        return true;
      }
      if (node.shadowRoot) {
        stack.push(node.shadowRoot);
      }
    }

    const children = node.children || node.childNodes;
    if (children && children.length > 0) {
      for (let i = children.length - 1; i >= 0; i--) {
        const child = children[i];
        if (child && (child.nodeType === 1 || child.nodeType === 11)) {
          stack.push(child);
        }
      }
    }
  }

  return false;
}

function findLatestResponseElement(root) {
  if (!root) return null;
  let lastModelResponse = null;
  let lastFallbackMsg = null;
  const stack = [root];

  while (stack.length > 0) {
    const node = stack.pop();
    if (!node) continue;

    if (node.nodeType === 1) {
      if (isExcludedSubtreeNode(node)) continue;

      const tag = (node.tagName || '').toUpperCase();
      if (tag === 'USER-QUERY') {
        continue;
      }
      if (tag === 'MODEL-RESPONSE') {
        lastModelResponse = node;
        // Do not descend into nested data-message-id children to overwrite the enclosing <model-response>
        continue;
      }
      const hasMsgId =
        typeof node.getAttribute === 'function' && Boolean(node.getAttribute('data-message-id'));
      if (hasMsgId) {
        lastFallbackMsg = node;
      }

      if (node.shadowRoot) {
        stack.push(node.shadowRoot);
      }
    }

    const children = node.children || node.childNodes;
    if (children && children.length > 0) {
      for (let i = children.length - 1; i >= 0; i--) {
        const child = children[i];
        if (child && (child.nodeType === 1 || child.nodeType === 11)) {
          stack.push(child);
        }
      }
    }
  }

  return lastModelResponse || lastFallbackMsg;
}

function hasCodeBlockChildDeep(container) {
  if (!container) return false;
  const stack = [container];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node) continue;
    if (node.nodeType === 1) {
      const tag = (node.tagName || '').toUpperCase();
      if (tag === 'CODE-BLOCK' || tag === 'PRE' || tag === 'CODE') return true;
      if (node.shadowRoot) stack.push(node.shadowRoot);
    }
    const children = node.children || node.childNodes;
    if (children && children.length > 0) {
      for (let i = children.length - 1; i >= 0; i--) {
        const child = children[i];
        if (child && (child.nodeType === 1 || child.nodeType === 11)) {
          stack.push(child);
        }
      }
    }
  }
  return false;
}

function extractLatestResponseSnapshot(root, { excludeCode = false } = {}) {
  const lastResponseEl = findLatestResponseElement(root);
  if (!lastResponseEl) return { tail: '', fullLength: 0 };
  const norm = extractFullTextDeep(lastResponseEl, { excludeCode });
  return {
    tail: norm.length > 2000 ? norm.slice(-2000) : norm,
    fullLength: norm.length,
  };
}

export function extractLatestResponseText(root, { excludeCode = false } = {}) {
  return extractLatestResponseSnapshot(root, { excludeCode }).tail;
}

export function extractSystemQuotaCandidateText(root) {
  if (!root) return '';
  const segments = [];
  const stack = [root];

  while (stack.length > 0) {
    const node = stack.pop();
    if (!node) continue;

    if (node.nodeType === 1) {
      if (isExcludedSubtreeNode(node)) continue;
      const tag = (node.tagName || '').toUpperCase();
      const role = typeof node.getAttribute === 'function' ? node.getAttribute('role') : null;
      const cls = getClassStr(node);

      if (
        role === 'alert' ||
        tag === 'MAT-MDC-SNACK-BAR-CONTAINER' ||
        cls.includes('error-banner') ||
        cls.includes('quota-banner') ||
        cls.includes('rate-limit')
      ) {
        if (isElementVisibleAndEnabled(node)) {
          segments.push(extractFullTextDeep(node, { excludeCode: true }));
        }
        continue;
      }
      if (node.shadowRoot) {
        stack.push(node.shadowRoot);
      }
    }

    const children = node.children || node.childNodes;
    if (children && children.length > 0) {
      for (let i = children.length - 1; i >= 0; i--) {
        const child = children[i];
        if (child && (child.nodeType === 1 || child.nodeType === 11)) {
          stack.push(child);
        }
      }
    }
  }

  // Fallback: Gemini sometimes renders quota errors inside a short plain-text <model-response> bubble without role="alert".
  // Only scan it when it contains NO code blocks and is concise (< 320 chars), preventing code discussions from false-tripping!
  const lastResponseEl = findLatestResponseElement(root);
  if (lastResponseEl && !hasCodeBlockChildDeep(lastResponseEl)) {
    const prose = extractFullTextDeep(lastResponseEl, { excludeCode: true });
    if (prose && prose.length <= SHORT_QUOTA_RESPONSE_MAX_CHARS) {
      segments.push(prose);
    }
  }

  return segments.join(' ').trim();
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
}) {
  if (tabState.breakerState !== BREAKER_STATES.CLOSED) {
    return { decision: 'BLOCKED_BREAKER', reason: tabState.breakerReason };
  }

  const quotaCandidateText = extractSystemQuotaCandidateText(root);
  const matchedQuotaPhrase = detectQuotaOrFatalError(quotaCandidateText);
  if (matchedQuotaPhrase) {
    tabState.breakerState = BREAKER_STATES.TRIPPED_QUOTA;
    tabState.breakerReason = matchedQuotaPhrase;
    return { decision: 'TRIPPED', state: BREAKER_STATES.TRIPPED_QUOTA, reason: matchedQuotaPhrase };
  }

  if (
    candidate?.tier === ACTION_TIERS.PERMISSION_ALLOW ||
    candidate?.tier === ACTION_TIERS.CUSTOM_ALLOW ||
    candidate?.tier === ACTION_TIERS.TASK_ADVANCE
  ) {
    return { decision: 'EXECUTE_NOW' };
  }

  if (candidate?.tier === ACTION_TIERS.CONTINUE_STREAM) {
    if (isStreamingIndicatorPresent(root)) {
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

    const snap = extractLatestResponseSnapshot(root);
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
        tabState.consecutiveContinues >= 2 &&
        prevLen > 0 &&
        Math.abs(currentLen - prevLen) < 8;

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
