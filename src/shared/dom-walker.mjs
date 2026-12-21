const EXCLUDED_TAG_NAMES = new Set([
  'MAT-SIDENAV',
  'BARD-SIDENAV',
  'CONVERSATIONS-LIST',
  'SIDE-NAVIGATION',
  'NAV',
  'HEADER',
  'RICH-TEXTAREA',
  'INPUT-AREA',
  'SUGGESTION-CHIP',
  'FOLLOW-UP-SUGGESTIONS',
  'CODE-BLOCK',
  'PRE',
  'CODE',
  'SCRIPT',
  'STYLE',
  'NOSCRIPT',
  'SVG',
]);

const ANIMATION_CHAIN_STOP_TAGS = new Set([
  'MAIN',
  'CHAT-WINDOW',
  'BODY',
  'HTML',
]);

const MAX_ANIMATED_SETTLE_WINDOW_MS = 1500;
const MAX_PLAIN_SETTLE_WINDOW_MS = 500;

const CODE_CONTAINER_TAG_NAMES = new Set(['CODE-BLOCK', 'PRE', 'CODE']);

const PROSE_MARKDOWN_CLASS_TOKENS = ['markdown-main-panel', 'response-content-markdown'];

const EXCLUDED_IDS = new Set(['gwap-hud-host', 'gemini-auto-allow-widget']);

const EXCLUDED_TEST_IDS = new Set([
  'conversations-list',
  'conversation-list',
  'all-conversations',
]);

const ICON_TAG_NAMES = new Set([
  'MAT-ICON',
  'SVG',
  'SCRIPT',
  'STYLE',
  'MD-ICON',
  'IRON-ICON',
]);

const ICON_CLASS_TOKENS = [
  'mat-icon',
  'google-symbols',
  'material-icons',
  'material-symbols-outlined',
  'material-symbols-rounded',
  'material-symbols-sharp',
];

const EXIT_ANIMATION_CLASS_TOKENS = [
  'ng-leave',
  'mat-mdc-dialog-container-exit',
  'mdc-dialog--closing',
  'mat-mdc-snack-bar-handset-exit',
];

export const CANDIDATE_BUTTON_TAG_NAMES = new Set([
  'BUTTON',
  'MD-FILLED-BUTTON',
  'MD-TONAL-BUTTON',
  'MD-FILLED-TONAL-BUTTON',
  'MD-OUTLINED-BUTTON',
  'MD-TEXT-BUTTON',
  'MD-ELEVATED-BUTTON',
]);

const CANDIDATE_ROLES = new Set(['button', 'menuitem', 'option']);

const NON_TEXT_INPUT_TYPES = new Set([
  'hidden',
  'checkbox',
  'radio',
  'button',
  'submit',
  'reset',
]);

export const WALK_ACTIONS = Object.freeze({
  CONTINUE: 0,
  SKIP_SUBTREE: 1,
  STOP: 2,
});

export function getUpperTag(el) {
  const raw = el?.tagName;
  if (!raw) return '';
  // Fast path: HTML element tagNames are already uppercase ASCII
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code >= 97 && code <= 122) return raw.toUpperCase();
  }
  return raw;
}

export function getClassStr(el) {
  if (!el) return '';
  const cn = el.className;
  if (typeof cn === 'string') return cn;
  if (cn && typeof cn.baseVal === 'string') return cn.baseVal;
  return typeof el.getAttribute === 'function' ? el.getAttribute('class') || '' : '';
}

export function walkShadowTree(root, visitor, { includeTextNodes = false, maxDepth = Infinity } = {}) {
  if (!root || typeof visitor !== 'function') return;
  const useDepth = Number.isFinite(maxDepth);
  const stack = useDepth ? [{ node: root, depth: 0 }] : [root];

  while (stack.length > 0) {
    const item = stack.pop();
    const node = useDepth ? item.node : item;
    const depth = useDepth ? item.depth : 0;
    if (!node || (useDepth && depth > maxDepth)) continue;

    const action = visitor(node, depth);
    if (action === WALK_ACTIONS.STOP) return;
    if (action === WALK_ACTIONS.SKIP_SUBTREE) continue;

    if (node.nodeType === 1 && node.shadowRoot) {
      stack.push(useDepth ? { node: node.shadowRoot, depth: depth + 1 } : node.shadowRoot);
    }

    // Prefer childNodes over children to avoid HTMLCollection/getter array allocations in hot loops
    const children = node.childNodes || node.children;
    if (children && children.length > 0) {
      for (let i = children.length - 1; i >= 0; i--) {
        const child = children[i];
        if (!child) continue;
        if (includeTextNodes || child.nodeType === 1 || child.nodeType === 11) {
          stack.push(useDepth ? { node: child, depth } : child);
        }
      }
    }
  }
}

export function isExcludedSubtreeNode(el, precomputedTag) {
  if (!el || el.nodeType !== 1) return false;
  const tag = precomputedTag !== undefined ? precomputedTag : getUpperTag(el);
  if (EXCLUDED_TAG_NAMES.has(tag)) return true;

  const id = el.id || (typeof el.getAttribute === 'function' ? el.getAttribute('id') : '');
  if (id && EXCLUDED_IDS.has(id)) return true;

  if (typeof el.getAttribute === 'function') {
    if (el.getAttribute('role') === 'navigation') return true;
    const rawTestId = el.getAttribute('data-test-id');
    if (rawTestId) {
      const testId = rawTestId.toLowerCase();
      if (
        EXCLUDED_TEST_IDS.has(testId) ||
        testId.includes('sidenav') ||
        testId.includes('suggestion') ||
        testId.includes('input-area') ||
        testId.includes('composer') ||
        testId.includes('prompt-input')
      ) {
        return true;
      }
    }
  }

  const cls = getClassStr(el);
  return Boolean(
    cls &&
      (cls.includes('input-area-container') ||
        cls.includes('suggestion-chip') ||
        cls.includes('starter-prompt')),
  );
}

export function isIconOrHiddenElement(el) {
  if (!el || el.nodeType !== 1) return false;
  const tag = getUpperTag(el);
  if (ICON_TAG_NAMES.has(tag)) return true;
  if (typeof el.getAttribute === 'function') {
    if (el.getAttribute('aria-hidden') === 'true') return true;
    if (el.getAttribute('hidden') !== null) return true;
  }
  const cls = getClassStr(el);
  if (!cls) return false;
  for (let i = 0; i < ICON_CLASS_TOKENS.length; i++) {
    if (cls.includes(ICON_CLASS_TOKENS[i])) return true;
  }
  return false;
}

export function isButtonCandidateElement(el, precomputedTag, precomputedRole, precomputedCls) {
  if (!el || el.nodeType !== 1) return false;
  const tag = precomputedTag !== undefined ? precomputedTag : getUpperTag(el);
  if (CANDIDATE_BUTTON_TAG_NAMES.has(tag)) return true;

  const role =
    precomputedRole !== undefined
      ? precomputedRole
      : typeof el.getAttribute === 'function'
        ? el.getAttribute('role')
        : null;
  if (role && CANDIDATE_ROLES.has(role.toLowerCase())) return true;

  if (tag === 'A') {
    const cls = precomputedCls !== undefined ? precomputedCls : getClassStr(el);
    if (cls && (cls.includes('mdc-button') || cls.includes('mat-mdc-button-base'))) return true;
  }
  return false;
}

function collectCleanTextSegments(node, parts, visited) {
  if (!node || visited.has(node)) return;
  visited.add(node);

  if (node.nodeType === 3) {
    if (node.nodeValue) parts.push(node.nodeValue);
    return;
  }

  if (node.nodeType !== 1 && node.nodeType !== 11) return;
  if (node.nodeType === 1 && isIconOrHiddenElement(node)) return;

  if (node.nodeType === 1 && getUpperTag(node) === 'SLOT') {
    if (typeof node.assignedNodes === 'function') {
      const assigned = node.assignedNodes({ flatten: true });
      if (assigned && assigned.length > 0) {
        for (let i = 0; i < assigned.length; i++) {
          collectCleanTextSegments(assigned[i], parts, visited);
        }
        return;
      }
    }
  }

  const startLen = parts.length;
  const children = node.childNodes;
  if (children && children.length > 0) {
    for (let i = 0; i < children.length; i++) {
      collectCleanTextSegments(children[i], parts, visited);
    }
  }

  let nodeYieldedVisibleText = false;
  for (let i = startLen; i < parts.length; i++) {
    if (parts[i].trim().length > 0) {
      nodeYieldedVisibleText = true;
      break;
    }
  }
  if (node.nodeType === 1 && node.shadowRoot && !nodeYieldedVisibleText) {
    collectCleanTextSegments(node.shadowRoot, parts, visited);
  }
}

export function extractCleanButtonLabel(btn) {
  if (!btn) return '';

  // Fast Path 1: Empty icon/toolbar button without children or shadowRoot (e.g. 600+ historical Copy/Share buttons)
  const childNodes = btn.childNodes;
  if ((!childNodes || childNodes.length === 0) && !btn.shadowRoot) {
    if (typeof btn.getAttribute === 'function') {
      const aria = btn.getAttribute('aria-label');
      return aria ? aria.replace(/\s+/g, ' ').trim() : '';
    }
    return '';
  }

  // Fast Path 2: Single plain text child without shadowRoot
  if (childNodes && childNodes.length === 1 && childNodes[0]?.nodeType === 3 && !btn.shadowRoot) {
    const text = (childNodes[0].nodeValue || '').replace(/\s+/g, ' ').trim();
    if (text) return text;
    if (typeof btn.getAttribute === 'function') {
      const aria = btn.getAttribute('aria-label');
      return aria ? aria.replace(/\s+/g, ' ').trim() : '';
    }
    return '';
  }

  let labelRoot = btn;
  if (typeof btn.querySelector === 'function') {
    const innerLabel = btn.querySelector('.mdc-button__label, .mat-mdc-menu-item-text');
    if (innerLabel) labelRoot = innerLabel;
  }

  const parts = [];
  collectCleanTextSegments(labelRoot, parts, new Set());

  const cleaned = parts.join(' ').replace(/\s+/g, ' ').trim();
  if (cleaned) return cleaned;

  if (typeof btn.getAttribute === 'function') {
    const aria = (btn.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
    if (aria) return aria;
  }
  return '';
}

export function resolveClickableTarget(btn) {
  if (!btn) return null;
  if (getUpperTag(btn) === 'BUTTON') return btn;
  if (!btn.shadowRoot) return btn;

  let nativeButton = null;
  let deepestRoleButton = null;

  walkShadowTree(
    btn.shadowRoot,
    (node) => {
      if (node.nodeType !== 1) return WALK_ACTIONS.CONTINUE;
      const tag = getUpperTag(node);
      if (tag === 'BUTTON') {
        nativeButton = node;
        return WALK_ACTIONS.STOP;
      }
      const role = typeof node.getAttribute === 'function' ? node.getAttribute('role') : null;
      if (role === 'button') {
        deepestRoleButton = node;
      }
      return WALK_ACTIONS.CONTINUE;
    },
    { maxDepth: 8 },
  );

  return nativeButton || deepestRoleButton || btn;
}

export function isDisabledElement(el) {
  if (!el) return true;
  if (el.disabled === true) return true;
  if (typeof el.hasAttribute === 'function' && el.hasAttribute('disabled')) return true;
  if (typeof el.getAttribute === 'function') {
    if (el.getAttribute('disabled') !== null) return true;
    if (el.getAttribute('aria-disabled') === 'true') return true;
  }
  if (typeof el.matches === 'function') {
    try {
      if (el.matches(':disabled')) return true;
    } catch {
      // Ignore custom mock elements without pseudo-class engines
    }
  }
  return false;
}

function isExitingElement(el) {
  if (!el || el.nodeType !== 1) return false;
  if (typeof el.getAttribute === 'function') {
    const state = el.getAttribute('data-state');
    if (state === 'closed' || state === 'closing') return true;
  }
  const cls = getClassStr(el);
  if (!cls) return false;
  for (let i = 0; i < EXIT_ANIMATION_CLASS_TOKENS.length; i++) {
    if (cls.includes(EXIT_ANIMATION_CLASS_TOKENS[i])) return true;
  }
  return false;
}

function isUnslottedLightDomChild(el) {
  const parent = el?.parentNode;
  if (!parent || parent.nodeType !== 1 || !parent.shadowRoot) return false;
  if ('assignedSlot' in el) {
    return el.assignedSlot === null;
  }
  if (typeof parent.shadowRoot.querySelector === 'function') {
    return parent.shadowRoot.querySelector('slot') === null;
  }
  return false;
}

export function getParentAcrossShadow(node) {
  if (!node) return null;
  if (node.parentElement) return node.parentElement;
  if (node.parentNode) {
    if (node.parentNode.nodeType === 1) return node.parentNode;
    if (node.parentNode.host) return node.parentNode.host;
  }
  if (typeof node.getRootNode === 'function') {
    const root = node.getRootNode();
    if (root && root.host) return root.host;
  }
  return null;
}

export function findAncestorAcrossShadow(startEl, predicate) {
  let cur = startEl;
  let depth = 0;
  while (cur && depth < 64) {
    if (cur.nodeType === 1 && predicate(cur)) {
      return cur;
    }
    cur = getParentAcrossShadow(cur);
    depth += 1;
  }
  return null;
}

function inspectEnterAnimationChain(btn, win) {
  let sawAnimationApi = false;
  let hasActiveAnimation = false;
  let hasCoupledAnimatedFadeNode = false;
  let cur = btn;
  let depth = 0;

  while (cur && depth < 16) {
    if (cur.nodeType === 1) {
      const tag = getUpperTag(cur);
      if (cur !== btn && ANIMATION_CHAIN_STOP_TAGS.has(tag)) {
        break;
      }

      let nodeHasActiveAnim = false;
      if (typeof cur.getAnimations === 'function') {
        sawAnimationApi = true;
        try {
          const anims = cur.getAnimations();
          if (
            Array.isArray(anims) &&
            anims.some((a) => a && a.playState !== 'finished' && a.playState !== 'idle')
          ) {
            nodeHasActiveAnim = true;
            hasActiveAnimation = true;
          }
        } catch {
          // ignore restricted animation inspection
        }
      }

      if (nodeHasActiveAnim && !hasCoupledAnimatedFadeNode && win && typeof win.getComputedStyle === 'function') {
        try {
          const st = win.getComputedStyle(cur);
          if (st && Number.parseFloat(st.opacity ?? '1') < 1) {
            hasCoupledAnimatedFadeNode = true;
          }
        } catch {
          // ignore detached style inspection
        }
      }
    }
    cur = getParentAcrossShadow(cur);
    depth += 1;
  }

  return { sawAnimationApi, hasActiveAnimation, hasCoupledAnimatedFadeNode };
}

function isHardHiddenOrExitingAncestor(el, win, checkComputedVisibility = true) {
  if (el.inert === true) return true;
  if (typeof el.getAttribute === 'function') {
    if (el.getAttribute('hidden') !== null) return true;
    if (el.getAttribute('inert') !== null) return true;
    if (el.getAttribute('aria-hidden') === 'true') return true;
    if (getUpperTag(el) === 'FIELDSET' && el.getAttribute('disabled') !== null) {
      return true;
    }
  } else if (typeof el.hasAttribute === 'function') {
    if (el.hasAttribute('hidden') || el.hasAttribute('inert')) return true;
  }
  if (el.tagName && getUpperTag(el) === 'FIELDSET' && el.disabled === true) {
    return true;
  }
  if (isExitingElement(el)) return true;

  if (checkComputedVisibility) {
    if (isUnslottedLightDomChild(el)) return true;
    if (win && typeof win.getComputedStyle === 'function') {
      const st = win.getComputedStyle(el);
      if (
        st &&
        (st.display === 'none' || st.visibility === 'hidden' || st.visibility === 'collapse')
      ) {
        return true;
      }
    }
  }
  return false;
}

function parseCssTimeTokenMs(rawToken) {
  if (typeof rawToken !== 'string') return 0;
  const token = rawToken.trim().toLowerCase();
  if (!token) return 0;
  const val = Number.parseFloat(token);
  if (!Number.isFinite(val) || val <= 0) return 0;
  return token.endsWith('ms') ? val : token.endsWith('s') ? val * 1000 : 0;
}

function hasOpacityTransitionConfig(st) {
  if (!st || typeof st.transitionDuration !== 'string' || st.transitionDuration.length === 0) {
    return false;
  }
  const durations = st.transitionDuration.split(',');
  const rawProp = typeof st.transitionProperty === 'string' ? st.transitionProperty.trim() : '';
  if (!rawProp) {
    for (let i = 0; i < durations.length; i++) {
      if (parseCssTimeTokenMs(durations[i]) > 0) return true;
    }
    return false;
  }
  const props = rawProp.split(',');
  for (let i = 0; i < props.length; i++) {
    const prop = props[i].trim().toLowerCase();
    if (prop !== 'all' && prop !== 'opacity') continue;
    const durToken = durations[i % durations.length];
    if (parseCssTimeTokenMs(durToken) > 0) return true;
  }
  return false;
}

function isApprovalCardAncestorElement(el) {
  if (!el || el.nodeType !== 1 || typeof el.getAttribute !== 'function') return false;
  const testId = String(el.getAttribute('data-test-id') || '').toLowerCase();
  if (
    testId === 'confirmation-action-card' ||
    testId === 'confirmation-card' ||
    testId.includes('confirmation-action-card') ||
    testId.includes('tool-confirmation') ||
    testId.includes('approval-card')
  ) {
    return true;
  }
  const cardStyle = String(el.getAttribute('data-card-style') || '').toLowerCase();
  return cardStyle.includes('approval') || cardStyle.includes('confirmation');
}

function isInheritedApprovalCardTransition(btn, win, hasActiveAnimation) {
  if (!win || typeof win.getComputedStyle !== 'function') return false;
  if (typeof btn?.getAttribute === 'function' && btn.getAttribute('data-gwap-clicked-at')) {
    return false;
  }
  const approvalCard = findAncestorAcrossShadow(
    btn,
    (el) => el !== btn && isApprovalCardAncestorElement(el),
  );
  if (!approvalCard) return false;

  // Every ancestor from btn's parent up to approvalCard MUST carry pointer-events:none so that
  // a button or nested wrapper disabled independently inside a pointer-events:auto card is rejected.
  let cur = getParentAcrossShadow(btn);
  if (!cur) return false;
  let reachedCard = false;
  let depth = 0;
  while (cur && depth < 16) {
    if (cur.nodeType === 1) {
      const st = win.getComputedStyle(cur);
      if (!st || st.pointerEvents !== 'none') return false;
    }
    if (cur === approvalCard) {
      reachedCard = true;
      break;
    }
    cur = getParentAcrossShadow(cur);
    depth += 1;
  }
  if (!reachedCard) return false;

  if (hasActiveAnimation) return true;

  const cardStyle = win.getComputedStyle(approvalCard);
  return Boolean(
    cardStyle &&
      Number.parseFloat(cardStyle.opacity ?? '1') === 0 &&
      hasOpacityTransitionConfig(cardStyle),
  );
}

export function isElementVisibleAndEnabled(btn) {
  if (!btn || btn.isConnected === false || isDisabledElement(btn)) return false;

  const doc = btn.ownerDocument || globalThis.document;
  const isHiddenTab = doc?.hidden === true;
  const win = doc?.defaultView || globalThis.window;

  const hasNativeCheckVisibility = typeof btn.checkVisibility === 'function';
  if (hasNativeCheckVisibility) {
    const isFlatTreeVisible = btn.checkVisibility({
      checkOpacity: !isHiddenTab,
      checkVisibilityCSS: true,
      contentVisibilityAuto: !isHiddenTab,
    });
    if (!isFlatTreeVisible) return false;
  }

  const blockedAncestor = findAncestorAcrossShadow(btn, (el) =>
    isHardHiddenOrExitingAncestor(el, win, !hasNativeCheckVisibility),
  );
  if (blockedAncestor) return false;

  if (win && typeof win.getComputedStyle === 'function') {
    const style = win.getComputedStyle(btn);
    if (style) {
      const isZeroOpacity = Number.parseFloat(style.opacity ?? '1') === 0;
      const isPointerNone = style.pointerEvents === 'none';
      if (isZeroOpacity || isPointerNone) {
        if (!isHiddenTab) return false;
        const chain = inspectEnterAnimationChain(btn, win);
        if (isZeroOpacity) {
          const animAllowed = chain.sawAnimationApi ? chain.hasActiveAnimation : true;
          if (!animAllowed) return false;
        } else if (!chain.hasCoupledAnimatedFadeNode) {
          if (!isInheritedApprovalCardTransition(btn, win, chain.hasActiveAnimation)) {
            return false;
          }
        }
      }
    }
  }

  if (!isHiddenTab && typeof btn.getBoundingClientRect === 'function') {
    const rect = btn.getBoundingClientRect();
    if (rect && (rect.width < 6 || rect.height < 6)) {
      return false;
    }
  }

  const innerTarget = resolveClickableTarget(btn);
  if (innerTarget && innerTarget !== btn && isDisabledElement(innerTarget)) {
    return false;
  }

  return true;
}

export function isCandidateTemporarilySettling(
  btn,
  { nowMs = Date.now(), recentMutationAgeMs = Infinity, settlingFirstSeenMap = null } = {},
) {
  if (!btn || btn.isConnected === false) return false;

  const doc = btn.ownerDocument || globalThis.document;
  const win = doc?.defaultView || globalThis.window;

  if (findAncestorAcrossShadow(btn, (el) => isHardHiddenOrExitingAncestor(el, win, true))) {
    return false;
  }

  const chain = inspectEnterAnimationChain(btn, win);
  if (!chain.hasActiveAnimation && !(recentMutationAgeMs < MAX_PLAIN_SETTLE_WINDOW_MS)) {
    return false;
  }

  const maxSettleWindowMs = chain.hasActiveAnimation
    ? MAX_ANIMATED_SETTLE_WINDOW_MS
    : MAX_PLAIN_SETTLE_WINDOW_MS;

  if (settlingFirstSeenMap && typeof settlingFirstSeenMap.get === 'function') {
    let firstSeenAt = settlingFirstSeenMap.get(btn);
    if (firstSeenAt === undefined) {
      firstSeenAt = nowMs;
      settlingFirstSeenMap.set(btn, firstSeenAt);
    }
    return Math.max(0, nowMs - firstSeenAt) < maxSettleWindowMs;
  }

  return recentMutationAgeMs < maxSettleWindowMs;
}

export function hasEditableTextInputsDeep(container) {
  if (!container) return false;
  let found = false;

  walkShadowTree(container, (node) => {
    if (node.nodeType !== 1) return WALK_ACTIONS.CONTINUE;
    const tag = getUpperTag(node);
    let isTextControl = false;

    if (tag === 'TEXTAREA') {
      isTextControl = true;
    } else if (tag === 'INPUT') {
      const type = (
        typeof node.getAttribute === 'function' ? node.getAttribute('type') || 'text' : 'text'
      ).toLowerCase();
      if (!NON_TEXT_INPUT_TYPES.has(type)) {
        isTextControl = true;
      }
    } else if (node.isContentEditable === true) {
      isTextControl = true;
    } else if (typeof node.getAttribute === 'function') {
      const ce = node.getAttribute('contenteditable');
      if (ce !== null) {
        const ceNorm = ce.trim().toLowerCase();
        if (ceNorm === '' || ceNorm === 'true' || ceNorm === 'plaintext-only') {
          isTextControl = true;
        }
      }
    }

    if (isTextControl) {
      const isReadOnly =
        node.readOnly === true ||
        (typeof node.hasAttribute === 'function' && node.hasAttribute('readonly')) ||
        (typeof node.getAttribute === 'function' && node.getAttribute('readonly') !== null);
      if (!isReadOnly && isElementVisibleAndEnabled(node)) {
        found = true;
        return WALK_ACTIONS.STOP;
      }
    }
    return WALK_ACTIONS.CONTINUE;
  });

  return found;
}

function isMarkdownProsePanel(el, tag) {
  if (tag === 'MESSAGE-CONTENT') return true;
  const cls = getClassStr(el);
  if (!cls) return false;
  for (let i = 0; i < PROSE_MARKDOWN_CLASS_TOKENS.length; i++) {
    if (cls.includes(PROSE_MARKDOWN_CLASS_TOKENS[i])) return true;
  }
  return false;
}

export function extractFullTextDeep(
  container,
  { excludeCode = false, excludeBlockquotes = false, excludeMarkdownProse = false, skipNode = null } = {},
) {
  if (!container) return '';
  const parts = [];
  const stack = [container];

  while (stack.length > 0) {
    const node = stack.pop();
    if (!node) continue;

    if (node.nodeType === 3) {
      if (node.nodeValue) parts.push(node.nodeValue);
      continue;
    }
    if (node.nodeType === 1) {
      if (skipNode && node === skipNode) continue;
      const tag = getUpperTag(node);
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT') continue;
      if (excludeCode && CODE_CONTAINER_TAG_NAMES.has(tag)) continue;
      if (excludeBlockquotes && tag === 'BLOCKQUOTE') continue;
      if (excludeMarkdownProse && isMarkdownProsePanel(node, tag)) continue;
      if (node.shadowRoot) {
        stack.push(node.shadowRoot);
      }
    }

    const children = node.childNodes;
    if (children && children.length > 0) {
      for (let i = children.length - 1; i >= 0; i--) {
        stack.push(children[i]);
      }
    }
  }

  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

export function collectCandidateButtonsFast(root, out = []) {
  if (!root) return out;
  const stack = [root];

  while (stack.length > 0) {
    const node = stack.pop();
    if (!node) continue;

    if (node.nodeType === 1) {
      const tag = getUpperTag(node);
      if (isExcludedSubtreeNode(node, tag)) {
        continue;
      }
      if (isButtonCandidateElement(node, tag)) {
        out.push(node);
        if (CANDIDATE_BUTTON_TAG_NAMES.has(tag) && tag !== 'BUTTON') {
          continue;
        }
      }
      if (node.shadowRoot) {
        stack.push(node.shadowRoot);
      }
    }

    const children = node.childNodes || node.children;
    if (children && children.length > 0) {
      for (let i = children.length - 1; i >= 0; i--) {
        const child = children[i];
        if (child && (child.nodeType === 1 || child.nodeType === 11)) {
          stack.push(child);
        }
      }
    }
  }

  return out;
}
