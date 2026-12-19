(() => {
'use strict';

  // --- src/shared/contracts.mjs ---
  const __gwap_m0_contracts = (() => {
    const STORAGE_KEY_POLICY = 'gwap_policy_config_v1';
    const SESSION_KEY_TABS = 'gwap_session_tabs_v1';
    const PORT_NAME_KEEPALIVE = 'gwap_keepalive_port_v1';
    const PORT_ROTATE_INTERVAL_MS = 240_000;
    const SW_HEARTBEAT_ALARM_NAME = 'gwap_sw_heartbeat_v1';
    // Official Chrome 120+ alarms minimum period floor is 0.5 minutes (30s)
    const SW_HEARTBEAT_PERIOD_MINUTES = 0.5;

    const ACTION_TIERS = Object.freeze({
      CUSTOM_ALLOW: 'CUSTOM_ALLOW',
      PERMISSION_ALLOW: 'PERMISSION_ALLOW',
      TASK_ADVANCE: 'TASK_ADVANCE',
      CONTINUE_STREAM: 'CONTINUE_STREAM',
    });

    const BREAKER_STATES = Object.freeze({
      CLOSED: 'CLOSED',
      TRIPPED_QUOTA: 'TRIPPED_QUOTA',
      TRIPPED_STAGNANT: 'TRIPPED_STAGNANT',
      TRIPPED_CAP: 'TRIPPED_CAP',
    });

    const MSG_TYPES = Object.freeze({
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

    const DEFAULT_POLICY_CONFIG = Object.freeze({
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

    function normalizePolicyConfig(raw = {}) {
      const src = raw && typeof raw === 'object' ? raw : {};
      return {
        globalEnabled:
          typeof src.globalEnabled === 'boolean'
            ? src.globalEnabled
            : DEFAULT_POLICY_CONFIG.globalEnabled,
        approvalTier: VALID_TIERS.has(src.approvalTier)
          ? src.approvalTier
          : DEFAULT_POLICY_CONFIG.approvalTier,
        autoAdvanceTask:
          typeof src.autoAdvanceTask === 'boolean'
            ? src.autoAdvanceTask
            : DEFAULT_POLICY_CONFIG.autoAdvanceTask,
        autoClickContinue:
          typeof src.autoClickContinue === 'boolean'
            ? src.autoClickContinue
            : DEFAULT_POLICY_CONFIG.autoClickContinue,
        allowQuickYesChips:
          typeof src.allowQuickYesChips === 'boolean'
            ? src.allowQuickYesChips
            : DEFAULT_POLICY_CONFIG.allowQuickYesChips,
        showInPageHud:
          typeof src.showInPageHud === 'boolean'
            ? src.showInPageHud
            : DEFAULT_POLICY_CONFIG.showInPageHud,
        clickDelayMs: clampInt(src.clickDelayMs, 0, 5000, DEFAULT_POLICY_CONFIG.clickDelayMs),
        settleWindowMs: clampInt(src.settleWindowMs, 300, 30_000, DEFAULT_POLICY_CONFIG.settleWindowMs),
        elementCooldownMs: clampInt(
          src.elementCooldownMs,
          500,
          60_000,
          DEFAULT_POLICY_CONFIG.elementCooldownMs,
        ),
        maxConsecutiveContinues: clampInt(
          src.maxConsecutiveContinues,
          1,
          200,
          DEFAULT_POLICY_CONFIG.maxConsecutiveContinues,
        ),
        customAllowLabels: parseCustomAllowLabels(src.customAllowLabels),
      };
    }

    function normalizeTabOverride(enabledOrNull, globalEnabled = true) {
      const normalized = typeof enabledOrNull === 'boolean' ? enabledOrNull : null;
      if (normalized === true && globalEnabled === true) {
        return null;
      }
      return normalized;
    }

    let fallbackSeq = 0;
    function generateId() {
      if (typeof globalThis.crypto?.randomUUID === 'function') {
        return globalThis.crypto.randomUUID();
      }
      fallbackSeq = (fallbackSeq + 1) & 0xfffff;
      return `gwap-${Date.now().toString(36)}-${fallbackSeq.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    }

    function computeEffectiveEnabled(globalEnabled, tabEnabledOverride) {
      if (globalEnabled === false) return false;
      return tabEnabledOverride !== false;
    }

    function createTabSessionState(pathname = '/app', nowMs = Date.now()) {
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

    return Object.freeze({ STORAGE_KEY_POLICY, SESSION_KEY_TABS, PORT_NAME_KEEPALIVE, PORT_ROTATE_INTERVAL_MS, SW_HEARTBEAT_ALARM_NAME, SW_HEARTBEAT_PERIOD_MINUTES, ACTION_TIERS, BREAKER_STATES, MSG_TYPES, DEFAULT_POLICY_CONFIG, normalizePolicyConfig, normalizeTabOverride, computeEffectiveEnabled, createTabSessionState });
  })();

  // --- src/shared/chrome-bridge.mjs ---
  const __gwap_m1_chrome_bridge = (() => {
    const { STORAGE_KEY_POLICY, normalizePolicyConfig } = __gwap_m0_contracts;

    async function safeAsync(fn) {
      try {
        return await fn();
      } catch {
        return undefined;
      }
    }

    function safePortPost(port, payload) {
      if (!port || typeof port.postMessage !== 'function') return false;
      try {
        port.postMessage(payload);
        return true;
      } catch {
        return false;
      }
    }

    async function invokeChromeMethod(target, method, ...args) {
      if (!target || typeof method !== 'function') return undefined;
      try {
        if (method.length > args.length) {
          return await new Promise((resolve) => {
            method.call(target, ...args, (val) => {
              void globalThis.chrome?.runtime?.lastError;
              resolve(val);
            });
          });
        }
        return await method.call(target, ...args);
      } catch {
        return undefined;
      }
    }

    async function readPolicyStorage(chromeApi) {
      const local = chromeApi?.storage?.local;
      if (!local || typeof local.get !== 'function') {
        return normalizePolicyConfig();
      }
      try {
        let items;
        if (local.get.length >= 2) {
          items = await new Promise((resolve) => {
            local.get([STORAGE_KEY_POLICY], (val) => {
              void chromeApi?.runtime?.lastError;
              resolve(val ?? {});
            });
          });
        } else {
          items = await local.get([STORAGE_KEY_POLICY]);
        }
        if (items && typeof items === 'object' && STORAGE_KEY_POLICY in items) {
          return normalizePolicyConfig(items[STORAGE_KEY_POLICY]);
        }
        return normalizePolicyConfig();
      } catch {
        return normalizePolicyConfig();
      }
    }

    async function writePolicyStorage(chromeApi, policy) {
      const local = chromeApi?.storage?.local;
      if (!local || typeof local.set !== 'function') return false;
      const normalized = normalizePolicyConfig(policy);
      try {
        await local.set({ [STORAGE_KEY_POLICY]: normalized });
        return true;
      } catch {
        return false;
      }
    }

    async function sendRuntimeRpc(chromeApi, msg) {
      const runtime = chromeApi?.runtime;
      const fn = runtime?.sendMessage;
      if (typeof fn !== 'function') return null;
      try {
        if (fn.length >= 2) {
          const res = await new Promise((resolve) => {
            fn.call(runtime, msg, (val) => {
              void chromeApi?.runtime?.lastError;
              resolve(val ?? null);
            });
          });
          return res;
        }
        const res = await fn.call(runtime, msg);
        return res ?? null;
      } catch {
        return null;
      }
    }

    return Object.freeze({ safeAsync, safePortPost, invokeChromeMethod, readPolicyStorage, writePolicyStorage, sendRuntimeRpc });
  })();

  // --- src/shared/dom-walker.mjs ---
  const __gwap_m2_dom_walker = (() => {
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

    const CODE_CONTAINER_TAG_NAMES = new Set([
      'CODE-BLOCK',
      'PRE',
      'CODE',
    ]);

    const EXCLUDED_IDS = new Set([
      'gwap-hud-host',
      'gemini-auto-allow-widget',
    ]);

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

    const CANDIDATE_BUTTON_TAG_NAMES = new Set([
      'BUTTON',
      'MD-FILLED-BUTTON',
      'MD-TONAL-BUTTON',
      'MD-FILLED-TONAL-BUTTON',
      'MD-OUTLINED-BUTTON',
      'MD-TEXT-BUTTON',
      'MD-ELEVATED-BUTTON',
    ]);

    const CANDIDATE_ROLES = new Set([
      'button',
      'menuitem',
      'option',
    ]);

    const NON_TEXT_INPUT_TYPES = new Set([
      'hidden',
      'checkbox',
      'radio',
      'button',
      'submit',
      'reset',
    ]);

    function getClassStr(el) {
      if (!el) return '';
      const cn = el.className;
      if (typeof cn === 'string') return cn;
      if (cn && typeof cn.baseVal === 'string') return cn.baseVal;
      return typeof el.getAttribute === 'function' ? (el.getAttribute('class') || '') : '';
    }

    function isExcludedSubtreeNode(el) {
      if (!el || el.nodeType !== 1) return false;
      const tag = (el.tagName || '').toUpperCase();
      if (EXCLUDED_TAG_NAMES.has(tag)) return true;

      const id = el.id || (typeof el.getAttribute === 'function' ? el.getAttribute('id') : '');
      if (id && EXCLUDED_IDS.has(id)) return true;

      const role = typeof el.getAttribute === 'function' ? el.getAttribute('role') : null;
      if (role === 'navigation') return true;

      const testId = typeof el.getAttribute === 'function' ? (el.getAttribute('data-test-id') || '').toLowerCase() : '';
      if (
        testId &&
        (EXCLUDED_TEST_IDS.has(testId) ||
          testId.includes('sidenav') ||
          testId.includes('suggestion'))
      ) {
        return true;
      }

      const cls = getClassStr(el);
      if (
        cls &&
        (cls.includes('input-area-container') ||
          cls.includes('suggestion-chip') ||
          cls.includes('starter-prompt'))
      ) {
        return true;
      }

      return false;
    }

    function isIconOrHiddenElement(el) {
      if (!el || el.nodeType !== 1) return false;
      const tag = (el.tagName || '').toUpperCase();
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

    function isButtonCandidateElement(el) {
      if (!el || el.nodeType !== 1) return false;
      const tag = (el.tagName || '').toUpperCase();
      if (CANDIDATE_BUTTON_TAG_NAMES.has(tag)) return true;

      const role = typeof el.getAttribute === 'function' ? el.getAttribute('role') : null;
      if (role && CANDIDATE_ROLES.has(role.toLowerCase())) return true;

      if (tag === 'A') {
        const cls = getClassStr(el);
        if (cls.includes('mdc-button') || cls.includes('mat-mdc-button-base')) return true;
      }
      return false;
    }

    function collectCleanTextSegments(node, parts, visited) {
      if (!node || visited.has(node)) return;
      visited.add(node);

      if (node.nodeType === 3) {
        const val = node.nodeValue;
        if (val) parts.push(val);
        return;
      }

      if (node.nodeType !== 1 && node.nodeType !== 11) return;
      if (node.nodeType === 1 && isIconOrHiddenElement(node)) return;

      if (node.nodeType === 1 && (node.tagName || '').toUpperCase() === 'SLOT') {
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

      // Fallback into open shadowRoot whenever THIS node's light-DOM subtree yielded only whitespace/empty nodes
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

    function extractCleanButtonLabel(btn) {
      if (!btn) return '';
      let labelRoot = btn;
      if (typeof btn.querySelector === 'function') {
        const innerLabel = btn.querySelector('.mdc-button__label, .mat-mdc-menu-item-text');
        if (innerLabel) labelRoot = innerLabel;
      }

      const parts = [];
      const visited = new Set();
      collectCleanTextSegments(labelRoot, parts, visited);

      const cleaned = parts.join(' ').replace(/\s+/g, ' ').trim();
      if (cleaned) return cleaned;

      if (typeof btn.getAttribute === 'function') {
        const aria = (btn.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
        if (aria) return aria;
      }
      return '';
    }

    function resolveClickableTarget(btn) {
      if (!btn) return null;
      if ((btn.tagName || '').toUpperCase() === 'BUTTON') return btn;

      // Multi-layer Shadow DOM piercing to find the innermost native <button> or [role="button"]
      let deepestClickable = null;
      const stack = btn.shadowRoot ? [{ node: btn.shadowRoot, depth: 1 }] : [];

      while (stack.length > 0) {
        const { node, depth } = stack.pop();
        if (!node || depth > 8) continue;

        if (node.nodeType === 1) {
          const tag = (node.tagName || '').toUpperCase();
          const role = typeof node.getAttribute === 'function' ? node.getAttribute('role') : null;
          if (tag === 'BUTTON') {
            return node;
          }
          if (role === 'button') {
            deepestClickable = node;
          }
          if (node.shadowRoot) {
            stack.push({ node: node.shadowRoot, depth: depth + 1 });
          }
        }

        const children = node.children || node.childNodes;
        if (children && children.length > 0) {
          for (let i = children.length - 1; i >= 0; i--) {
            const child = children[i];
            if (child && (child.nodeType === 1 || child.nodeType === 11)) {
              stack.push({ node: child, depth });
            }
          }
        }
      }

      return deepestClickable || btn;
    }

    function isDisabledElement(el) {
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
      // In real browsers, assignedSlot is null when a direct child of a Shadow host matches no <slot>
      if ('assignedSlot' in el) {
        return el.assignedSlot === null;
      }
      // In lightweight DOM mocks without assignedSlot, verify whether the host's shadowRoot contains any <slot>
      if (typeof parent.shadowRoot.querySelector === 'function') {
        return parent.shadowRoot.querySelector('slot') === null;
      }
      return false;
    }

    function getParentAcrossShadow(node) {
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

    function findAncestorAcrossShadow(startEl, predicate) {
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

    function isElementVisibleAndEnabled(btn) {
      if (!btn) return false;
      if (btn.isConnected === false) return false;
      if (isDisabledElement(btn)) return false;

      const doc = btn.ownerDocument || globalThis.document;
      const isHiddenTab = doc?.hidden === true;
      const win = doc?.defaultView || globalThis.window;

      // 1. Native Chrome 105+ flat-tree layout visibility check when available (checks ancestor display:none,
      //    visibility:hidden, content-visibility:hidden, and unslotted nodes while allowing hidden-tab opacity:0)
      const hasNativeCheckVisibility = typeof btn.checkVisibility === 'function';
      if (hasNativeCheckVisibility) {
        const isFlatTreeVisible = btn.checkVisibility({
          checkOpacity: !isHiddenTab,
          checkVisibilityCSS: true,
          contentVisibilityAuto: true,
        });
        if (!isFlatTreeVisible) return false;
      }

      // 2. Cross-Shadow ancestor guard: blocks inert, [hidden], aria-hidden="true", fieldset[disabled],
      //    closing animations, unslotted light-DOM nodes, and (when checkVisibility is absent) ancestor display:none
      const blockedAncestor = findAncestorAcrossShadow(btn, (el) => {
        if (el.inert === true) return true;
        if (typeof el.getAttribute === 'function') {
          if (el.getAttribute('hidden') !== null) return true;
          if (el.getAttribute('inert') !== null) return true;
          if (el.getAttribute('aria-hidden') === 'true') return true;
          if ((el.tagName || '').toUpperCase() === 'FIELDSET' && el.getAttribute('disabled') !== null) {
            return true;
          }
        } else if (typeof el.hasAttribute === 'function') {
          if (el.hasAttribute('hidden') || el.hasAttribute('inert')) return true;
        }
        if (el.tagName && el.tagName.toUpperCase() === 'FIELDSET' && el.disabled === true) {
          return true;
        }
        if (isExitingElement(el)) return true;

        if (!hasNativeCheckVisibility) {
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
      });
      if (blockedAncestor) return false;

      // 3. Foreground vs Hidden-tab CSS transition check:
      //    In foreground tabs, reject pointer-events:none and opacity:0 during enter/exit animations.
      //    In hidden background tabs, Chromium freezes CSS enter-transitions at frame 0 (opacity:0, pointer-events:none),
      //    so tolerate frame-0 enter styles while exiting containers were already rejected above.
      if (!isHiddenTab && win && typeof win.getComputedStyle === 'function') {
        const style = win.getComputedStyle(btn);
        if (style) {
          if (
            style.pointerEvents === 'none' ||
            Number.parseFloat(style.opacity ?? '1') === 0
          ) {
            return false;
          }
        }
      }

      if (!isHiddenTab && typeof btn.getBoundingClientRect === 'function') {
        const rect = btn.getBoundingClientRect();
        if (rect && (rect.width < 6 || rect.height < 6)) {
          return false;
        }
      }

      // 4. Verify pierced inner <button> inside Shadow DOM is not independently disabled
      const innerTarget = resolveClickableTarget(btn);
      if (innerTarget && innerTarget !== btn && isDisabledElement(innerTarget)) {
        return false;
      }

      return true;
    }

    function hasEditableTextInputsDeep(container) {
      if (!container) return false;
      const stack = [container];

      while (stack.length > 0) {
        const node = stack.pop();
        if (!node) continue;

        if (node.nodeType === 1) {
          const tag = (node.tagName || '').toUpperCase();
          let isTextControl = false;

          if (tag === 'TEXTAREA') {
            isTextControl = true;
          } else if (tag === 'INPUT') {
            const type = (typeof node.getAttribute === 'function' ? (node.getAttribute('type') || 'text') : 'text').toLowerCase();
            if (!NON_TEXT_INPUT_TYPES.has(type)) {
              isTextControl = true;
            }
          } else if (typeof node.getAttribute === 'function') {
            const ce = node.getAttribute('contenteditable');
            if (ce === 'true' || ce === '') {
              isTextControl = true;
            }
          }

          if (isTextControl) {
            const isReadOnly =
              node.readOnly === true ||
              (typeof node.hasAttribute === 'function' && node.hasAttribute('readonly')) ||
              (typeof node.getAttribute === 'function' && node.getAttribute('readonly') !== null);
            if (!isReadOnly && isElementVisibleAndEnabled(node)) {
              return true;
            }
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

    function extractFullTextDeep(container, { excludeCode = false } = {}) {
      if (!container) return '';
      const parts = [];
      const stack = [container];
      const visited = new Set();

      while (stack.length > 0) {
        const node = stack.pop();
        if (!node || visited.has(node)) continue;
        visited.add(node);

        if (node.nodeType === 3) {
          if (node.nodeValue) parts.push(node.nodeValue);
          continue;
        }

        if (node.nodeType === 1) {
          const tag = (node.tagName || '').toUpperCase();
          if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT') continue;
          if (excludeCode && CODE_CONTAINER_TAG_NAMES.has(tag)) continue;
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

    function collectCandidateButtonsFast(root, out = []) {
      if (!root) return out;

      const stack = [root];
      while (stack.length > 0) {
        const node = stack.pop();
        if (!node) continue;

        if (node.nodeType === 1) {
          if (isExcludedSubtreeNode(node)) {
            continue;
          }

          if (isButtonCandidateElement(node)) {
            out.push(node);
            const tag = (node.tagName || '').toUpperCase();
            if (CANDIDATE_BUTTON_TAG_NAMES.has(tag) && tag !== 'BUTTON') {
              continue;
            }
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

      return out;
    }

    return Object.freeze({ getClassStr, isExcludedSubtreeNode, isIconOrHiddenElement, isButtonCandidateElement, extractCleanButtonLabel, resolveClickableTarget, isDisabledElement, getParentAcrossShadow, findAncestorAcrossShadow, isElementVisibleAndEnabled, hasEditableTextInputsDeep, extractFullTextDeep, collectCandidateButtonsFast });
  })();

  // --- src/shared/matcher.mjs ---
  const __gwap_m3_matcher = (() => {
    const { ACTION_TIERS, computeEffectiveEnabled, normalizePolicyConfig } = __gwap_m0_contracts;
    const { collectCandidateButtonsFast, extractCleanButtonLabel, extractFullTextDeep, findAncestorAcrossShadow, getClassStr, hasEditableTextInputsDeep, isDisabledElement, isElementVisibleAndEnabled, isExcludedSubtreeNode, resolveClickableTarget } = __gwap_m2_dom_walker;

    function normalizeTypographicText(raw = '') {
      return String(raw ?? '')
        .replace(/[\u2018\u2019\u2032\uFF07]/g, "'")
        .replace(/[\u201C\u201D\uFF02]/g, '"')
        .replace(/\s+/g, ' ')
        .trim();
    }

    const BLOCKED_EXACT_REGEX =
      /^(不允许|不允許|永不允许|永不允許|拒绝|拒絕|取消|关闭|關閉|删除|刪除|移除|清空|停止|暂停|暫停|接管|接手|人工接管|人工干预|人工干預|接管任务|接管任務|不，谢谢|不,谢谢|不用了|管理|设置|設置|設定|了解详情|了解更多|编辑|編輯|修改|修改方案|编辑方案|編輯方案|重命名|退出|登出|注销|註銷|断开|斷開|撤销|撤銷|举报|舉報|don't allow|do not allow|never allow|disallow|deny|reject|cancel|close|delete|remove|clear|stop|pause|take over|take control|take over task|no thanks|not now|manage|settings|learn more|edit|edit plan|modify plan|rename|sign out|log out|disconnect|unlink|revoke|report)$/i;

    const NEGATIVE_SUBSTRING_REGEX =
      /(不允许|不允許|拒绝|拒絕|取消|关闭|關閉|删除|刪除|移除|清空|停止|暂停|暫停|接管|接手|人工干预|人工干預|退出登录|登出|断开|斷開|撤销|撤銷|举报|舉報|修改方案|编辑方案|編輯方案|放弃更改|放棄變更|销毁|銷毀|don't\s*allow|do\s*not\s*allow|never\s*allow|\bdisallow\b|\bdeny\b|\breject\b|\bcancel\b|\bclose\b|\bdelete\b|\bremove\b|\bclear\b|\bdrop\b|\bdestroy\b|\boverwrite\b|\bdiscard\b|\bstop\b|\bpause\b|take\s*(?:over|control)|sign\s*out|log\s*out|\brevoke\b|\bdisconnect\b|\bunlink\b|edit\s*plan|modify\s*plan)/i;

    // Blocks dynamic_allow from auto-granting browser hardware, notification, clipboard, or payment/billing prompts
    const SENSITIVE_DYNAMIC_ALLOW_REGEX =
      /(麦克风|麥克風|摄像头|攝影機|相機|位置信息|位置資訊|地理位置|剪贴板|剪貼簿|系统设置|系統設定|付款|支付|扣费|扣費|购买|購買|订阅服务|訂閱服務|(?:发送|傳送|开启|開啟)通知|(?:浏览器|瀏覽器)通知|通讯录|通訊錄|联系人|聯絡人|(?:共享|分享|录制|錄製)(?:您的)?(?:屏幕|螢幕|画面|畫面)|\bmicrophone\b|\bcamera\b|\bwebcam\b|\bgeolocation\b|(?:access(?:\s+to)?|use|share|track)\s+(?:your\s+|my\s+|device\s+)?location\b|\bclipboard\b|(?:access|read|sync)\s+(?:your\s+|my\s+|google\s+)?contacts\b|(?:share|record|capture)\s+(?:your\s+|my\s+|entire\s+)?screen\b|(?:send|show|push|enable|desktop|browser)\s+notifications?\b|notifications?\s+permission|\bpay(?:ment)?\b|\bpurchase\b|\bbilling\b|\bsubscribe\b)/i;

    // Action-anchored destructive/irreversible context guard (Simplified + Traditional Chinese + English)
    // Deliberately avoids unanchored technical nouns ("覆盖"/"订阅"/"通知"/"服务条款") that false-positive on normal engineering chats
    const DESTRUCTIVE_CONTEXT_REGEX =
      /(?<!不会|不會|未|没有|沒有|无需|無需)(?:删除此对话|刪除此對話|刪除對話|删除对话|删除聊天|刪除聊天|删除活动记录|刪除活動記錄|确认删除|確認刪除|确定删除|確定刪除|确定要删除|確定要刪除|永久删除|永久刪除|永久移除|移除扩展|移除擴充功能|断开连接|斷開連線|退出账号|退出帳號|注销账号|註銷帳號|举报内容|舉報內容|撤销权限|撤銷權限|撤销访问|撤銷存取|(?:删除|刪除|清空|销毁|銷毀)[^\n。！？，,()（）]{0,18}(?:此|该|該|本|所有|全部)?(?:对话|對話|聊天|文件|檔案|数据|資料|账号|帳號|账户|帳戶|项目|項目|记录|記錄|历史|歷史|仓库|儲存庫|数据库|資料庫)|永久(?:删除|刪除|移除)[^\n。！？]{0,18}(?:数据|資料|文件|檔案|对话|對話|账号|帳號)?|(?:覆盖|覆寫)(?:现有|現有|本地|远程|遠端|已存在)(?:的)?(?:文件|檔案|数据|資料|分支|代码|程式碼)|(?:放弃|放棄|丢弃|丟棄)(?:未保存的?|所有)?(?:更改|變更|修改)|(?:撤销|撤銷)[^\n。！？]{0,18}(?:权限|權限|令牌|密钥|金鑰|访问|存取|授权|授權)|(?:断开|斷開)[^\n。！？]{0,18}(?:连接|連線|账号|帳號|云端硬碟|云盘)|(?:确认|確認|授权|授權|批准)(?:付款|支付|购买|購買|扣费|扣費|订阅|訂閱)|开启\s*Gemini\s*应用活动记录|開啟\s*Gemini\s*應用程式活動記錄|(?:允许|允許)\s*Gemini\s*(?:发送|傳送)通知)|(?<!not\s|never\s)(?:delete\s+(?:this\s+|your\s+|the\s+|all\s+)?(?:chat|conversation|activity|account|file|files|data|project|record|repository|database)|permanently\s+(?:delete|remove)|are\s+you\s+sure\s+you\s+want\s+to\s+(?:delete|remove|revoke|unlink|discard|overwrite|reset)|discard\s+(?:unsaved\s+|all\s+)?changes|(?:will\s+|permanently\s+)?overwrite\s+(?:existing\s+|current\s+|local\s+)?(?:file|files|data|repo|branch)|force[\s-]push|drop\s+(?:table|database)|remove\s+extension|\bunlink\b[^.?!]{0,24}(?:account|drive|workspace|app)|\brevoke\b[^.?!]{0,28}(?:access|token|api|permission|key)|(?:confirm|authorize|approve)\s+(?:payment|purchase|billing|subscription)|confirm\s+payment\s+of|turn\s+on\s+gemini\s+apps?\s+activity|allow\s+gemini\s+to\s+send\s+notifications)/i;

    const QUOTA_OR_FATAL_ERROR_REGEX =
      /(reached your (?:daily |usage )?limit|you've reached your|quota exceeded|rate limit exceeded|too many requests|try again later|已达到上限|已達到上限|已达使用上限|已達使用上限|达到使用上限|達到使用上限|配额已用尽|配額已用盡|额度已用完|額度已用完|请求过于频繁|請求過於頻繁|请稍后再试|請稍後再試)/i;

    const EXACT_GROUPS = Object.freeze({
      always: new Set([
        '始终允许',
        '始終允許',
        '总是允许',
        '總是允許',
        'always allow',
        'allow always',
      ]),
      session: new Set([
        '允许在此对话中使用',
        '允許在此對話中使用',
        '在此对话中允许',
        '在此對話中允許',
        '本次对话允许',
        '允许用于此对话',
        '仅在此次对话中允许',
        'allow for this chat',
        'allow in this chat',
        'allow for this session',
        'allow this chat',
      ]),
      once: new Set([
        '允许一次',
        '允許一次',
        '仅允许一次',
        '僅允許一次',
        'allow once',
        'allow this time',
        'allow one time',
      ]),
      allow: new Set([
        '允许',
        '允許',
        '授权',
        '授權',
        '批准',
        'allow',
        'authorize',
        'approve',
      ]),
      taskStart: new Set([
        '开始任务',
        '開始任務',
        '继续任务',
        '繼續任務',
        '恢复任务',
        '恢復任務',
        '执行任务',
        '執行任務',
        '执行操作',
        '執行操作',
        '运行任务',
        '運行任務',
        '开始研究',
        '開始研究',
        'start task',
        'continue task',
        'resume task',
        'run task',
        'execute task',
        'start research',
        'begin research',
      ]),
      taskConfirm: new Set([
        '确认并继续',
        '確認並繼續',
        '同意并继续',
        '同意並繼續',
        '我已了解并继续',
        '我已瞭解並繼續',
        '确认操作',
        '確認操作',
        '确认执行',
        '確認執行',
        'acknowledge & continue',
        'acknowledge and continue',
        'agree & continue',
        'agree and continue',
        'confirm & continue',
        'confirm and continue',
        'confirm action',
        'confirm execution',
        'proceed',
      ]),
      continueStream: new Set([
        '继续',
        '繼續',
        '继续生成',
        '繼續生成',
        'continue',
        'continue generating',
      ]),
      quickYesChips: new Set([
        '↪ yes',
        '↪ 是',
        '↵ yes',
        '↵ 是',
      ]),
    });

    const DYNAMIC_ALLOW_REGEX_ZH =
      /^(始终允许|始終允許|总是允许|總是允許|允许|允許|授权|授權|批准)\s*(gemini\s*|chrome\s*|agent\s*)?(访问|存取|使用|操作|执行|執行|运行|運行|浏览|瀏覽|控制|读取|讀取|连接|連線|打开|打開|开启|開啟|发送|傳送|创建|建立|修改|调用|呼叫).{0,20}$/i;

    const DYNAMIC_ALLOW_REGEX_EN =
      /^(always allow|allow|authorize|approve)\s+(gemini|chrome|browser|agent|tool|mcp|access|this action|this task|this tool|to\s+\w+).{0,28}$/i;

    const DISALLOWED_ROUTE_SEGMENT_REGEX =
      /(?:^|\/)(?:gems|extensions|settings|saved-info|sharing|updates|faq|policies)(?:\/|$)/i;

    // Eligible chat routes: root, /app/*, /harness/*, and singular /gem/<gemId>[/<chatId>] (plural /gems is rejected above)
    const ELIGIBLE_CHAT_ROUTE_REGEX =
      /^\/(?:u\/\d+\/?)?(?:$|app(?:\/|$)|harness(?:\/|$)|gem(?:\/|$))/i;

    const PERMISSION_MENU_CONTEXT_REGEX =
      /(always allow|allow for this chat|allow in this chat|allow for this session|allow once|don't allow|never allow|始终允许|始終允許|允许在此对话中使用|允許在此對話中使用|在此对话中允许|在此對話中允許|允许一次|允許一次|不允许|不允許)/i;

    const NON_ACTION_OVERLAY_CLASS_TOKENS = [
      'mat-mdc-snack-bar',
      'mdc-snackbar',
      'mat-mdc-tooltip',
      'mdc-tooltip',
      'mat-mdc-select-panel',
      'mat-autocomplete-panel',
    ];

    function isEligibleChatRoute(pathname = '/app') {
      const clean = String(pathname || '').trim() || '/';
      if (DISALLOWED_ROUTE_SEGMENT_REGEX.test(clean)) return false;
      return ELIGIBLE_CHAT_ROUTE_REGEX.test(clean);
    }

    function detectQuotaOrFatalError(text = '') {
      if (!text) return null;
      const normalized = normalizeTypographicText(text);
      const match = normalized.match(QUOTA_OR_FATAL_ERROR_REGEX);
      return match ? match[0] : null;
    }

    function getTierWeights(approvalTier) {
      if (approvalTier === 'session') {
        return { session: 100, once: 90, allow: 85, always: 70 };
      }
      if (approvalTier === 'once') {
        return { once: 100, allow: 95, session: 80, always: 70 };
      }
      return { always: 100, session: 90, once: 80, allow: 75 };
    }

    function scoreActionLabel(rawLabel, policyConfig = {}) {
      if (!rawLabel) return null;
      const trimmed = normalizeTypographicText(rawLabel);
      if (!trimmed || trimmed.length > 48) return null;

      const norm = trimmed.toLowerCase();
      if (BLOCKED_EXACT_REGEX.test(norm) || NEGATIVE_SUBSTRING_REGEX.test(norm)) {
        return null;
      }

      const cfg = policyConfig && typeof policyConfig.allowQuickYesChips === 'boolean' && policyConfig.approvalTier
        ? policyConfig
        : normalizePolicyConfig(policyConfig);

      if (Array.isArray(cfg.customAllowLabels) && cfg.customAllowLabels.length > 0) {
        for (let i = 0; i < cfg.customAllowLabels.length; i++) {
          if (normalizeTypographicText(cfg.customAllowLabels[i]).toLowerCase() === norm) {
            return { score: 120, tier: ACTION_TIERS.CUSTOM_ALLOW, matchedRule: 'custom' };
          }
        }
      }

      const weights = getTierWeights(cfg.approvalTier);

      if (EXACT_GROUPS.always.has(norm)) {
        return { score: weights.always, tier: ACTION_TIERS.PERMISSION_ALLOW, matchedRule: 'always' };
      }
      if (EXACT_GROUPS.session.has(norm)) {
        return { score: weights.session, tier: ACTION_TIERS.PERMISSION_ALLOW, matchedRule: 'session' };
      }
      if (EXACT_GROUPS.once.has(norm)) {
        return { score: weights.once, tier: ACTION_TIERS.PERMISSION_ALLOW, matchedRule: 'once' };
      }
      if (EXACT_GROUPS.allow.has(norm)) {
        return { score: weights.allow, tier: ACTION_TIERS.PERMISSION_ALLOW, matchedRule: 'allow' };
      }

      if (DYNAMIC_ALLOW_REGEX_ZH.test(trimmed) || DYNAMIC_ALLOW_REGEX_EN.test(norm)) {
        if (SENSITIVE_DYNAMIC_ALLOW_REGEX.test(trimmed)) {
          return null;
        }
        const isAlways =
          norm.includes('始终') ||
          norm.includes('始終') ||
          norm.includes('总是') ||
          norm.includes('總是') ||
          norm.includes('always');
        return {
          score: (isAlways ? weights.always : weights.allow) - 2,
          tier: ACTION_TIERS.PERMISSION_ALLOW,
          matchedRule: 'dynamic_allow',
        };
      }

      if (cfg.autoAdvanceTask) {
        if (EXACT_GROUPS.taskStart.has(norm)) {
          return { score: 65, tier: ACTION_TIERS.TASK_ADVANCE, matchedRule: 'task_start' };
        }
        if (EXACT_GROUPS.taskConfirm.has(norm)) {
          return { score: 55, tier: ACTION_TIERS.TASK_ADVANCE, matchedRule: 'task_confirm' };
        }
      }

      if (cfg.autoClickContinue) {
        if (EXACT_GROUPS.continueStream.has(norm)) {
          return { score: 50, tier: ACTION_TIERS.CONTINUE_STREAM, matchedRule: 'continue_stream' };
        }
        if (cfg.allowQuickYesChips && EXACT_GROUPS.quickYesChips.has(norm)) {
          return { score: 50, tier: ACTION_TIERS.CONTINUE_STREAM, matchedRule: 'continue_stream' };
        }
      }

      return null;
    }

    function isBlockingModalElement(el) {
      if (!el || el.nodeType !== 1) return false;
      const tag = (el.tagName || '').toUpperCase();
      if (tag === 'MAT-MDC-DIALOG-CONTAINER') return true;
      if ((tag === 'DIALOG' || tag === 'MD-DIALOG') && typeof el.getAttribute === 'function' && el.getAttribute('open') !== null) {
        return true;
      }
      const role = typeof el.getAttribute === 'function' ? el.getAttribute('role') : null;
      if (role === 'alertdialog') return true;
      // W3C ARIA 1.2: aria-modal defaults to false on role="dialog" unless explicitly set to "true"
      if (typeof el.getAttribute === 'function' && el.getAttribute('aria-modal') === 'true') {
        return true;
      }
      return false;
    }

    function isAnyDialogElement(el) {
      if (!el || el.nodeType !== 1) return false;
      if (isBlockingModalElement(el)) return true;
      const tag = (el.tagName || '').toUpperCase();
      if (tag === 'MD-DIALOG' || tag === 'DIALOG') return true;
      const role = typeof el.getAttribute === 'function' ? el.getAttribute('role') : null;
      return role === 'dialog' || role === 'alertdialog';
    }

    function isNonActionOverlayElement(el) {
      if (!el || el.nodeType !== 1) return false;
      const tag = (el.tagName || '').toUpperCase();
      if (tag === 'MAT-MDC-SNACK-BAR-CONTAINER' || tag === 'SIMPLE-SNACK-BAR') return true;
      const role = typeof el.getAttribute === 'function' ? el.getAttribute('role') : null;
      if (role === 'listbox' || role === 'tooltip' || role === 'status') return true;
      const cls = getClassStr(el);
      if (!cls) return false;
      for (let i = 0; i < NON_ACTION_OVERLAY_CLASS_TOKENS.length; i++) {
        if (cls.includes(NON_ACTION_OVERLAY_CLASS_TOKENS[i])) return true;
      }
      return false;
    }

    function isDedicatedConfirmationCard(el) {
      if (!el || el.nodeType !== 1) return false;
      const tag = (el.tagName || '').toUpperCase();
      if (tag === 'MAT-CARD') return true;
      const cls = getClassStr(el);
      return (
        cls.includes('mat-mdc-card') ||
        cls.includes('tool-confirmation-card') ||
        cls.includes('confirmation-card')
      );
    }

    function isResponseTurnContainer(el) {
      if (!el || el.nodeType !== 1) return false;
      const tag = (el.tagName || '').toUpperCase();
      if (tag === 'MODEL-RESPONSE') return true;
      return typeof el.getAttribute === 'function' && Boolean(el.getAttribute('data-message-id'));
    }

    function isMainChatWorkspace(el) {
      const tag = (el.tagName || '').toUpperCase();
      if (tag === 'MAIN' || tag === 'CHAT-WINDOW' || tag === 'MODEL-RESPONSE') return true;
      const role = typeof el.getAttribute === 'function' ? el.getAttribute('role') : null;
      if (role === 'main') return true;
      const cls = getClassStr(el);
      return cls.includes('chat-container');
    }

    function findTopmostBlockingModal(root) {
      if (!root) return null;
      let topmost = null;
      let hasOverlayBackdrop = false;
      let lastOverlayDialog = null;

      const stack = [root];
      while (stack.length > 0) {
        const node = stack.pop();
        if (!node) continue;

        if (node.nodeType === 1) {
          if (isExcludedSubtreeNode(node)) continue;
          const cls = getClassStr(node);
          if (
            cls.includes('cdk-overlay-backdrop') &&
            (cls.includes('cdk-overlay-backdrop-showing') || isElementVisibleAndEnabled(node))
          ) {
            hasOverlayBackdrop = true;
          }
          if (isBlockingModalElement(node) && isElementVisibleAndEnabled(node)) {
            topmost = node;
          } else if (
            cls.includes('cdk-overlay-pane') &&
            isAnyDialogElement(node) &&
            isElementVisibleAndEnabled(node)
          ) {
            lastOverlayDialog = node;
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

      if (topmost) return topmost;
      if (hasOverlayBackdrop && lastOverlayDialog) return lastOverlayDialog;
      return null;
    }

    function containsDestructiveContext(container) {
      const rawText = extractFullTextDeep(container, { excludeCode: true });
      if (!rawText) return false;
      return DESTRUCTIVE_CONTEXT_REGEX.test(normalizeTypographicText(rawText));
    }

    function isSafeActionContext(btn, matchInfo, pathname = '/app') {
      if (!btn || !matchInfo) return false;
      if (!isEligibleChatRoute(pathname)) return false;

      // Guard 1: Verify no ancestor across Shadow DOM boundaries is an excluded container or snackbar/tooltip/select
      if (findAncestorAcrossShadow(btn, isExcludedSubtreeNode)) return false;
      if (findAncestorAcrossShadow(btn, isNonActionOverlayElement)) return false;

      // Guard 2A: Dialog container — unconditionally enforce destructive text check AND editable input form red-line
      const dialog = findAncestorAcrossShadow(btn, isAnyDialogElement);
      if (dialog) {
        // Stream continuation ("Continue") is never valid inside a dialog popup (prevents ToS/overwrite dialog clicks)
        if (matchInfo.tier === ACTION_TIERS.CONTINUE_STREAM) return false;
        if (containsDestructiveContext(dialog)) return false;
        if (hasEditableTextInputsDeep(dialog)) return false;
        return true;
      }

      // Guard 2B: Dropdown menu (role="menu") — only allow genuine permission split-button menus, never user account/settings menus
      const menu = findAncestorAcrossShadow(
        btn,
        (el) => typeof el.getAttribute === 'function' && el.getAttribute('role') === 'menu',
      );
      if (menu) {
        if (matchInfo.tier !== ACTION_TIERS.PERMISSION_ALLOW && matchInfo.tier !== ACTION_TIERS.CUSTOM_ALLOW) {
          return false;
        }
        if (containsDestructiveContext(menu)) return false;
        if (hasEditableTextInputsDeep(menu)) return false;
        const menuText = normalizeTypographicText(extractFullTextDeep(menu, { excludeCode: true }));
        return PERMISSION_MENU_CONTEXT_REGEX.test(menuText);
      }

      // Guard 2C: Angular CDK connected overlay pane (outside <main>) — only allow dedicated confirmation cards
      const overlayPane = findAncestorAcrossShadow(btn, (el) => getClassStr(el).includes('cdk-overlay-pane'));
      if (overlayPane) {
        const overlayCard = findAncestorAcrossShadow(btn, isDedicatedConfirmationCard);
        if (!overlayCard) return false;
        if (matchInfo.tier === ACTION_TIERS.CONTINUE_STREAM) return false;
        if (containsDestructiveContext(overlayCard)) return false;
        if (hasEditableTextInputsDeep(overlayCard)) return false;
        return true;
      }

      // Guard 3: Outside dialogs/overlays, must live inside the main chat workspace
      const mainArea = findAncestorAcrossShadow(btn, isMainChatWorkspace);
      if (!mainArea) return false;

      // Guard 4: Enclosing dedicated card OR fallback response container check
      const dedicatedCard = findAncestorAcrossShadow(btn, isDedicatedConfirmationCard);
      if (dedicatedCard) {
        if (containsDestructiveContext(dedicatedCard)) return false;
        if (hasEditableTextInputsDeep(dedicatedCard)) return false;
        return true;
      }

      const responseTurn = findAncestorAcrossShadow(btn, isResponseTurnContainer);
      if (responseTurn) {
        if (containsDestructiveContext(responseTurn)) return false;
        if (hasEditableTextInputsDeep(responseTurn)) return false;
      }

      return true;
    }

    function resolveActionGroupContainer(btn) {
      const group = findAncestorAcrossShadow(btn, (el) => {
        const tag = (el.tagName || '').toUpperCase();
        if (
          tag === 'MAT-DIALOG-ACTIONS' ||
          tag === 'MAT-MDC-DIALOG-CONTAINER' ||
          tag === 'MD-DIALOG' ||
          tag === 'MAT-CARD' ||
          tag === 'MODEL-RESPONSE'
        ) {
          return true;
        }
        const role = typeof el.getAttribute === 'function' ? el.getAttribute('role') : null;
        if (role === 'dialog' || role === 'alertdialog' || role === 'menu') return true;
        if (typeof el.getAttribute === 'function' && el.getAttribute('data-message-id')) return true;
        const cls = getClassStr(el);
        return (
          cls.includes('mat-mdc-dialog-actions') ||
          cls.includes('mat-mdc-card') ||
          cls.includes('tool-confirmation-card') ||
          cls.includes('confirmation-card')
        );
      });
      return group || btn.parentElement || btn;
    }

    function selectBestActions(root, policyConfig, tabState = null, nowMs = Date.now()) {
      const cfg = policyConfig?.approvalTier && typeof policyConfig.allowQuickYesChips === 'boolean'
        ? policyConfig
        : normalizePolicyConfig(policyConfig);
      const effectiveEnabled = computeEffectiveEnabled(
        cfg.globalEnabled,
        tabState?.tabEnabledOverride ?? null,
      );

      if (!effectiveEnabled || !root) return [];

      const pathname = tabState?.routePath ?? '/app';
      if (!isEligibleChatRoute(pathname)) return [];

      // Modal barrier: when an active blocking modal is open, never click behind its backdrop in <main>
      const blockingModal = findTopmostBlockingModal(root);
      const scanRoot = blockingModal || root;

      const candidates = collectCandidateButtonsFast(scanRoot);
      const bestByGroup = new Map();

      for (let i = 0; i < candidates.length; i++) {
        const btn = candidates[i];

        // Cheap O(1) checks before label extraction or layout checks
        if (isDisabledElement(btn)) continue;
        if (tabState?.initialHistoricalNodes?.has(btn)) {
          continue;
        }

        const label = extractCleanButtonLabel(btn);
        if (!label) continue;

        const matchInfo = scoreActionLabel(label, cfg);
        if (!matchInfo) continue;

        // Expensive visibility & ancestor checks only run on matched positive buttons
        if (!isElementVisibleAndEnabled(btn)) continue;
        if (!isSafeActionContext(btn, matchInfo, pathname)) continue;

        const group = resolveActionGroupContainer(btn);
        const existing = bestByGroup.get(group);
        if (!existing || matchInfo.score > existing.score) {
          bestByGroup.set(group, {
            button: btn,
            clickTarget: resolveClickableTarget(btn),
            label,
            score: matchInfo.score,
            tier: matchInfo.tier,
            matchedRule: matchInfo.matchedRule,
            group,
          });
        }
      }

      const results = [];
      let nextCooldownRemainingMs = 0;
      for (const winner of bestByGroup.values()) {
        if (tabState?.clickedCooldownMap) {
          const lastClickedAt = tabState.clickedCooldownMap.get(winner.button);
          if (lastClickedAt !== undefined) {
            const elapsed = nowMs - lastClickedAt;
            if (elapsed < cfg.elementCooldownMs) {
              // Schedule a post-cooldown re-check ONLY if new DOM mutations arrived AFTER we clicked a reused Continue button
              if (
                winner.tier === ACTION_TIERS.CONTINUE_STREAM &&
                typeof tabState.lastDomMutationAt === 'number' &&
                tabState.lastDomMutationAt > lastClickedAt
              ) {
                const remaining = cfg.elementCooldownMs - elapsed + 25;
                if (nextCooldownRemainingMs === 0 || remaining < nextCooldownRemainingMs) {
                  nextCooldownRemainingMs = remaining;
                }
              }
              continue;
            }
          }
        }
        results.push(winner);
      }
      results.sort((a, b) => b.score - a.score);
      if (results.length === 0 && nextCooldownRemainingMs > 0) {
        results.cooldownRetryMs = nextCooldownRemainingMs;
      }
      return results;
    }

    return Object.freeze({ normalizeTypographicText, isEligibleChatRoute, detectQuotaOrFatalError, scoreActionLabel, isBlockingModalElement, isSafeActionContext, resolveActionGroupContainer, selectBestActions });
  })();

  // --- src/content/circuit-breaker.mjs ---
  const __gwap_m4_circuit_breaker = (() => {
    const { ACTION_TIERS, BREAKER_STATES } = __gwap_m0_contracts;
    const { extractFullTextDeep, getClassStr, isElementVisibleAndEnabled, isExcludedSubtreeNode } = __gwap_m2_dom_walker;
    const { detectQuotaOrFatalError } = __gwap_m3_matcher;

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

    function computeTextFingerprint(text) {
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

    function computeCanonicalFingerprint(text) {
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

    function isStreamingIndicatorPresent(root) {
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

    function extractLatestResponseText(root, { excludeCode = false } = {}) {
      return extractLatestResponseSnapshot(root, { excludeCode }).tail;
    }

    function extractSystemQuotaCandidateText(root) {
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

    function recordResponseFingerprint(tabState, fp, responseLength = 0) {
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

    function evaluateCandidateWithBreaker({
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

    function resetTabBreaker(tabState) {
      tabState.breakerState = BREAKER_STATES.CLOSED;
      tabState.breakerReason = '';
      tabState.consecutiveContinues = 0;
      tabState.lastResponseFingerprint = '';
      tabState.recentResponseFingerprints = [];
      tabState.lastResponseLength = 0;
      return tabState;
    }

    return Object.freeze({ computeTextFingerprint, computeCanonicalFingerprint, isStreamingIndicatorPresent, extractLatestResponseText, extractSystemQuotaCandidateText, recordResponseFingerprint, evaluateCandidateWithBreaker, resetTabBreaker });
  })();

  // --- src/content/click-dispatcher.mjs ---
  const __gwap_m5_click_dispatcher = (() => {
    const { isDisabledElement } = __gwap_m2_dom_walker;

    /**
     * Framework-compatible human-like click sequence dispatcher.
     * Strictly CSP Trusted-Types safe (no raw HTML injection or dynamic code execution).
     */

    function computeClickCenter(clickTarget) {
      if (!clickTarget || typeof clickTarget.getBoundingClientRect !== 'function') {
        return { clientX: 0, clientY: 0 };
      }
      const rect = clickTarget.getBoundingClientRect();
      if (!rect) return { clientX: 0, clientY: 0 };

      const left = Number.isFinite(rect.left) ? rect.left : Number.isFinite(rect.x) ? rect.x : 0;
      const top = Number.isFinite(rect.top) ? rect.top : Number.isFinite(rect.y) ? rect.y : 0;
      const width = Number.isFinite(rect.width) ? rect.width : 0;
      const height = Number.isFinite(rect.height) ? rect.height : 0;

      return {
        clientX: left + width / 2,
        clientY: top + height / 2,
      };
    }

    function createSyntheticEvent(win, type, { isPointer, clientX, clientY }) {
      const buttons = type === 'pointerdown' || type === 'mousedown' ? 1 : 0;
      const baseInit = {
        bubbles: true,
        cancelable: true,
        composed: true,
        detail: 1,
        clientX,
        clientY,
        button: 0,
        buttons,
      };
      if (win && win === win.window) {
        baseInit.view = win;
      }

      if (isPointer) {
        const pointerInit = {
          ...baseInit,
          pointerId: 1,
          pointerType: 'mouse',
          isPrimary: true,
        };
        if (win && typeof win.PointerEvent === 'function') {
          return new win.PointerEvent(type, pointerInit);
        }
        if (win && typeof win.MouseEvent === 'function') {
          return new win.MouseEvent(type, baseInit);
        }
        return { type, ...pointerInit };
      }

      if (win && typeof win.MouseEvent === 'function') {
        return new win.MouseEvent(type, baseInit);
      }
      return { type, ...baseInit };
    }

    function dispatchHumanClickSequence(
      clickTarget,
      sourceButton,
      {
        delayMs = 180,
        syncWhenZero = false,
        shouldAbort = null,
        timerApi = globalThis,
        win = globalThis.window,
        onDispatched,
      } = {},
    ) {
      const executeClick = () => {
        if (typeof shouldAbort === 'function' && shouldAbort()) return;
        if (!sourceButton || !clickTarget) return;
        if (
          sourceButton.isConnected === false ||
          isDisabledElement(sourceButton) ||
          clickTarget.isConnected === false ||
          isDisabledElement(clickTarget)
        ) {
          return;
        }

        try {
          clickTarget.focus?.({ preventScroll: true });
        } catch {
          // ignore focus errors on detached/mock targets
        }
        const { clientX, clientY } = computeClickCenter(clickTarget);

        if (typeof clickTarget.dispatchEvent === 'function') {
          const sequence = [
            { type: 'pointerdown', isPointer: true },
            { type: 'mousedown', isPointer: false },
            { type: 'pointerup', isPointer: true },
            { type: 'mouseup', isPointer: false },
          ];
          for (let i = 0; i < sequence.length; i++) {
            const evt = createSyntheticEvent(win, sequence[i].type, {
              isPointer: sequence[i].isPointer,
              clientX,
              clientY,
            });
            clickTarget.dispatchEvent(evt);
          }
        }

        if (typeof clickTarget.click === 'function') {
          clickTarget.click();
        }

        if (typeof onDispatched === 'function') {
          onDispatched({ clickTarget, sourceButton });
        }
      };

      const effectiveDelay = Number.isFinite(delayMs) && delayMs > 0 ? delayMs : 0;
      if (effectiveDelay === 0 && syncWhenZero) {
        executeClick();
        return null;
      }

      const schedule =
        timerApi && typeof timerApi.setTimeout === 'function'
          ? timerApi.setTimeout.bind(timerApi)
          : setTimeout;

      return schedule(executeClick, effectiveDelay);
    }

    return Object.freeze({ dispatchHumanClickSequence });
  })();

  // --- src/content/engine.mjs ---
  const __gwap_m6_engine = (() => {
    const { ACTION_TIERS, BREAKER_STATES, MSG_TYPES, PORT_NAME_KEEPALIVE, PORT_ROTATE_INTERVAL_MS, computeEffectiveEnabled, createTabSessionState, normalizePolicyConfig } = __gwap_m0_contracts;
    const { collectCandidateButtonsFast, extractCleanButtonLabel, findAncestorAcrossShadow, isElementVisibleAndEnabled, isExcludedSubtreeNode } = __gwap_m2_dom_walker;
    const { isBlockingModalElement, isEligibleChatRoute, isSafeActionContext, scoreActionLabel, selectBestActions } = __gwap_m3_matcher;
    const { evaluateCandidateWithBreaker, isStreamingIndicatorPresent, recordResponseFingerprint, resetTabBreaker } = __gwap_m4_circuit_breaker;
    const { dispatchHumanClickSequence } = __gwap_m5_click_dispatcher;

    const DEBOUNCE_MS = 120;
    const PORT_RECONNECT_DELAY_MS = 60;
    const PORT_RETIRING_GRACE_MS = 1500;
    const APPROVAL_TIER_ORDER = ['always', 'session', 'once'];
    const OBSERVER_OPTIONS = {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['disabled', 'aria-disabled', 'hidden', 'class'],
    };

    function isExcludedOrHudTarget(node) {
      if (!node) return true;
      const el = node.nodeType === 1 ? node : node.parentElement || node.parentNode;
      if (!el) return false;
      return Boolean(findAncestorAcrossShadow(el, isExcludedSubtreeNode));
    }

    function containsUserQueryElement(node) {
      if (!node || node.nodeType !== 1) return false;
      if ((node.tagName || '').toUpperCase() === 'USER-QUERY') return true;
      if (typeof node.querySelector === 'function') {
        try {
          return Boolean(node.querySelector('user-query'));
        } catch {
          return false;
        }
      }
      return false;
    }

    function createContentAutoPilot(env = {}) {
      const {
        document: doc = globalThis.document,
        window: win = globalThis.window,
        chrome = globalThis.chrome,
        navigator: nav = globalThis.navigator,
        location = win?.location || globalThis.location,
        timerApi = globalThis,
        initialPolicy,
        onStateChange,
        onContextInvalidated,
      } = env;

      const getNow = () => (typeof timerApi?.now === 'function' ? timerApi.now() : Date.now());
      const setTimer = (fn, ms) =>
        timerApi && typeof timerApi.setTimeout === 'function'
          ? timerApi.setTimeout(fn, ms)
          : setTimeout(fn, ms);
      const clearTimer = (id) => {
        if (id === null || id === undefined) return;
        if (timerApi && typeof timerApi.clearTimeout === 'function') {
          timerApi.clearTimeout(id);
        } else {
          clearTimeout(id);
        }
      };

      const tabState = createTabSessionState(location?.pathname || '/app', getNow());
      let policy = normalizePolicyConfig(initialPolicy);

      let started = false;
      let contextInvalidated = false;
      let webLockAcquired = false;
      let releaseWebLockFn = null;
      let port = null;
      let retiringPort = null;
      let retiringPortTimer = null;
      let isConnectingPort = false;
      let portRotateTimer = null;
      let portReconnectTimer = null;
      let debounceTimer = null;
      let deferTimer = null;
      let sharedObserver = null;
      let lastHiddenScheduleSentAt = -Infinity;
      const pendingClickTimers = new Set();

      function isExtensionContextValid() {
        if (contextInvalidated) return false;
        if (!chrome?.runtime) return false;
        if ('id' in chrome.runtime) {
          try {
            return Boolean(chrome.runtime.id);
          } catch {
            return false;
          }
        }
        return true;
      }

      function handleContextInvalidated() {
        if (contextInvalidated) return;
        contextInvalidated = true;
        stop();
        if (typeof onContextInvalidated === 'function') {
          onContextInvalidated();
        }
      }

      function isEffectiveEnabled() {
        return computeEffectiveEnabled(policy.globalEnabled, tabState.tabEnabledOverride);
      }

      function shouldHoldKeepaliveLock() {
        return (
          started &&
          !contextInvalidated &&
          isEffectiveEnabled() &&
          tabState.breakerState === BREAKER_STATES.CLOSED &&
          isEligibleChatRoute(tabState.routePath)
        );
      }

      function cancelPendingActionTimers() {
        clearTimer(debounceTimer);
        debounceTimer = null;
        clearTimer(deferTimer);
        deferTimer = null;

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
          breakerState: tabState.breakerState,
          breakerReason: tabState.breakerReason,
          approvedCount: tabState.approvedCount,
          consecutiveContinues: tabState.consecutiveContinues,
          lastActionLabel: tabState.lastActionLabel,
          lastDomMutationAt: tabState.lastDomMutationAt,
          isStreamingActive: tabState.isStreamingActive,
        };
        if (typeof doc?.title === 'string' && doc.title.length > 0) {
          snap.title = doc.title;
        }
        if (typeof location?.href === 'string' && location.href.length > 0) {
          snap.url = location.href;
        }
        return snap;
      }

      function emitState() {
        if (contextInvalidated) return;
        const snap = getStateSnapshot();
        if (typeof onStateChange === 'function') {
          onStateChange(snap);
        }
        sendPortMessage({ type: MSG_TYPES.TAB_TELEMETRY, payload: snap });
      }

      function closeRetiringPort() {
        clearTimer(retiringPortTimer);
        retiringPortTimer = null;
        if (retiringPort) {
          const stale = retiringPort;
          retiringPort = null;
          try {
            stale.disconnect?.();
          } catch {
            // ignore
          }
        }
      }

      function sendPortMessage(msg) {
        if (!isExtensionContextValid()) {
          handleContextInvalidated();
          return false;
        }
        if (!port && started && !isConnectingPort) {
          connectPort();
        }
        if (!port || typeof port.postMessage !== 'function') return false;
        try {
          port.postMessage(msg);
          return true;
        } catch (err) {
          port = null;
          if (!isExtensionContextValid() || String(err?.message || '').includes('context invalidated')) {
            handleContextInvalidated();
          }
          return false;
        }
      }

      function handlePortMessage(msg) {
        if (!msg || typeof msg !== 'object') return;
        // Once the new Port receives any inbound traffic from SW, safely retire the rotated previous Port
        if (retiringPort) {
          closeRetiringPort();
        }
        if (msg.type === MSG_TYPES.WAKE_TICK || msg.type === MSG_TYPES.PING) {
          scanNow();
        } else if (msg.type === MSG_TYPES.PONG) {
          // Handshake confirmation for port rotation
        } else if (msg.type === MSG_TYPES.RESET_TAB_BREAKER) {
          resetBreaker();
        } else if (msg.type === MSG_TYPES.SET_TAB_OVERRIDE) {
          const next = typeof msg.enabled === 'boolean' ? msg.enabled : null;
          setTabOverride(next);
        }
      }

      function disconnectPort() {
        clearTimer(portRotateTimer);
        portRotateTimer = null;
        clearTimer(portReconnectTimer);
        portReconnectTimer = null;
        closeRetiringPort();
        if (port) {
          const toClose = port;
          port = null;
          try {
            toClose.disconnect?.();
          } catch {
            // ignore
          }
        }
      }

      function schedulePortReconnect() {
        if (!started || port !== null || portReconnectTimer !== null) return;
        if (!isExtensionContextValid()) {
          handleContextInvalidated();
          return;
        }
        portReconnectTimer = setTimer(() => {
          portReconnectTimer = null;
          if (!isExtensionContextValid()) {
            handleContextInvalidated();
            return;
          }
          if (started && !port) {
            connectPort();
          }
        }, PORT_RECONNECT_DELAY_MS);
      }

      function connectPort() {
        if (isConnectingPort) return;
        if (!isExtensionContextValid()) {
          handleContextInvalidated();
          return;
        }
        clearTimer(portRotateTimer);
        portRotateTimer = null;
        clearTimer(portReconnectTimer);
        portReconnectTimer = null;

        const prevPort = port;
        if (!chrome?.runtime || typeof chrome.runtime.connect !== 'function') {
          disconnectPort();
          return;
        }

        isConnectingPort = true;
        try {
          const nextPort = chrome.runtime.connect({ name: PORT_NAME_KEEPALIVE });
          if (!nextPort) {
            isConnectingPort = false;
            return;
          }
          port = nextPort;

          // Defer disconnecting prevPort until SW acknowledges nextPort (or grace timeout)
          // so Mojo IPC CloseMessagePort can never arrive at SW before OpenChannelToExtension!
          if (prevPort && prevPort !== nextPort) {
            closeRetiringPort();
            retiringPort = prevPort;
            retiringPortTimer = setTimer(closeRetiringPort, PORT_RETIRING_GRACE_MS);
          }

          if (port.onMessage && typeof port.onMessage.addListener === 'function') {
            port.onMessage.addListener(handlePortMessage);
          }
          if (port.onDisconnect && typeof port.onDisconnect.addListener === 'function') {
            port.onDisconnect.addListener(() => {
              if (port === nextPort) {
                port = null;
                if (!isExtensionContextValid()) {
                  handleContextInvalidated();
                  return;
                }
                if (started) {
                  schedulePortReconnect();
                }
              }
            });
          }
          isConnectingPort = false;

          sendPortMessage({
            type: MSG_TYPES.TAB_READY,
            payload: getStateSnapshot(),
          });
          sendPortMessage({ type: MSG_TYPES.PING });

          portRotateTimer = setTimer(() => {
            if (started) connectPort();
          }, PORT_ROTATE_INTERVAL_MS);
        } catch (err) {
          isConnectingPort = false;
          port = null;
          if (!isExtensionContextValid() || String(err?.message || '').includes('context invalidated')) {
            handleContextInvalidated();
            return;
          }
          if (started) {
            schedulePortReconnect();
          }
        }
      }

      function releaseWebLock() {
        if (typeof releaseWebLockFn === 'function') {
          const release = releaseWebLockFn;
          releaseWebLockFn = null;
          webLockAcquired = false;
          release();
        }
      }

      async function acquireWebLock() {
        if (webLockAcquired || !shouldHoldKeepaliveLock()) return;
        if (!nav?.locks || typeof nav.locks.request !== 'function') return;
        webLockAcquired = true;
        try {
          await nav.locks.request(
            `gwap-keepalive-${tabState.sessionId}`,
            () =>
              new Promise((resolve) => {
                releaseWebLockFn = resolve;
                if (!shouldHoldKeepaliveLock()) {
                  releaseWebLockFn = null;
                  resolve();
                }
              }),
          );
        } catch {
          // ignore restricted lock contexts
        }
        webLockAcquired = false;
        releaseWebLockFn = null;
      }

      function syncKeepaliveLockState() {
        if (shouldHoldKeepaliveLock()) {
          void acquireWebLock();
        } else {
          releaseWebLock();
        }
      }

      function captureInitialHistoricalChips() {
        const root = doc?.body;
        if (!root) return;
        const candidates = collectCandidateButtonsFast(root);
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
        tabState.hasLiveSessionActivity = false;
        // Reset per-conversation breakers on SPA chat switch so a new chat is never permanently bricked
        if (tabState.breakerState !== BREAKER_STATES.CLOSED) {
          tabState.breakerState = BREAKER_STATES.CLOSED;
          tabState.breakerReason = '';
        }
        captureInitialHistoricalChips();
        syncKeepaliveLockState();
        emitState();
      }

      function scheduleDebouncedScan() {
        if (!started || !isEffectiveEnabled()) return;

        const now = getNow();
        if (doc?.hidden === true && now - lastHiddenScheduleSentAt >= DEBOUNCE_MS) {
          lastHiddenScheduleSentAt = now;
          sendPortMessage({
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

      function handleMutations(mutations) {
        if (!started) return;
        let hasContentMutation = false;
        let userSubmittedPrompt = false;

        if (Array.isArray(mutations)) {
          for (let i = 0; i < mutations.length; i++) {
            const m = mutations[i];
            if (!m) continue;

            if (m.addedNodes && m.addedNodes.length > 0) {
              for (let j = 0; j < m.addedNodes.length; j++) {
                const added = m.addedNodes[j];
                if (added && added.nodeType === 1) {
                  if (containsUserQueryElement(added)) {
                    userSubmittedPrompt = true;
                  }
                  if (!isExcludedOrHudTarget(added)) {
                    hasContentMutation = true;
                    attachShadowObserversRecursive(added);
                  }
                } else if (added && added.nodeType === 3 && !isExcludedOrHudTarget(m.target)) {
                  hasContentMutation = true;
                }
              }
            }

            if (m.target && !isExcludedOrHudTarget(m.target)) {
              hasContentMutation = true;
              if (m.target.nodeType === 1 && m.target.shadowRoot) {
                attachShadowObserversRecursive(m.target);
              }
            }
          }
        } else {
          hasContentMutation = true;
        }

        if (userSubmittedPrompt) {
          notifyUserPromptSubmitted();
        }

        if (!hasContentMutation && !userSubmittedPrompt) return;

        tabState.lastDomMutationAt = getNow();
        tabState.hasLiveSessionActivity = true;

        if (location?.pathname && location.pathname !== tabState.routePath) {
          handleRouteTransition(location.pathname);
        }
        scheduleDebouncedScan();
      }

      function getMutationObserverCtor() {
        return win?.MutationObserver || globalThis.MutationObserver || null;
      }

      function ensureSharedObserver() {
        if (sharedObserver) return sharedObserver;
        const ObserverCtor = getMutationObserverCtor();
        if (!ObserverCtor) return null;
        sharedObserver = new ObserverCtor(handleMutations);
        return sharedObserver;
      }

      function attachObserverToTarget(target) {
        const obs = ensureSharedObserver();
        if (!obs || !target) return null;
        try {
          obs.observe(target, OBSERVER_OPTIONS);
          return obs;
        } catch {
          return null;
        }
      }

      function attachShadowObserversRecursive(root) {
        if (!root) return;
        const stack = [root];

        while (stack.length > 0) {
          const node = stack.pop();
          if (!node) continue;

          if (node.nodeType === 1) {
            // Prune excluded subtrees (sidebar, input box, code blocks, HUD) so typing/ripples never starve settleWindowMs
            if (isExcludedSubtreeNode(node)) continue;
            if (node.shadowRoot && !tabState.observedShadowRoots.has(node.shadowRoot)) {
              tabState.observedShadowRoots.add(node.shadowRoot);
              attachObserverToTarget(node.shadowRoot);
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
      }

      function scheduleDeferTick(delayMs, reason) {
        const safeDelay = Number.isFinite(delayMs) && delayMs > 0 ? Math.round(delayMs) : policy.settleWindowMs;
        sendPortMessage({
          type: MSG_TYPES.SCHEDULE_TICK,
          delayMs: safeDelay,
          sessionId: tabState.sessionId,
          reason,
        });

        if (deferTimer !== null) {
          clearTimer(deferTimer);
          deferTimer = null;
        }
        deferTimer = setTimer(() => {
          deferTimer = null;
          if (started) scanNow();
        }, safeDelay);
      }

      function hasNewBlockingModalOpened(root) {
        if (!root) return false;
        const stack = [root];
        while (stack.length > 0) {
          const node = stack.pop();
          if (!node) continue;
          if (node.nodeType === 1) {
            if (isExcludedSubtreeNode(node)) continue;
            if (isBlockingModalElement(node) && isElementVisibleAndEnabled(node)) {
              return true;
            }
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

      function scanNow() {
        clearTimer(deferTimer);
        deferTimer = null;

        if (!isExtensionContextValid()) {
          handleContextInvalidated();
          return { executed: 0, deferred: 0, tripped: false, blocked: true, actionsCount: 0 };
        }

        if (location?.pathname && location.pathname !== tabState.routePath) {
          handleRouteTransition(location.pathname);
        }

        if (!port && started && !isConnectingPort) {
          connectPort();
        }

        if (!isEffectiveEnabled()) {
          return { executed: 0, deferred: 0, tripped: false, blocked: true, actionsCount: 0 };
        }

        // Do NOT spam emitState() / storage.session writes on every WAKE_TICK while already tripped
        if (tabState.breakerState !== BREAKER_STATES.CLOSED) {
          return { executed: 0, deferred: 0, tripped: false, blocked: true, actionsCount: 0 };
        }

        const root = doc?.body;
        if (!root) {
          return { executed: 0, deferred: 0, tripped: false, blocked: false, actionsCount: 0 };
        }

        if (isStreamingIndicatorPresent(root)) {
          tabState.isStreamingActive = true;
          tabState.hasLiveSessionActivity = true;
        }

        const nowMs = getNow();
        const actions = selectBestActions(root, policy, tabState, nowMs);
        if (actions.length === 0 && Number(actions.cooldownRetryMs) > 0) {
          scheduleDeferTick(actions.cooldownRetryMs, 'cooldown_wait');
          return { executed: 0, deferred: 1, tripped: false, blocked: false, actionsCount: 0 };
        }
        const hadBlockingModalAtStart = hasNewBlockingModalOpened(root);

        let executed = 0;
        let deferred = 0;
        let tripped = false;

        for (let i = 0; i < actions.length; i++) {
          // If an earlier synchronous click in this batch opened a new blocking modal, stop batch immediately
          if (executed > 0 && !hadBlockingModalAtStart && hasNewBlockingModalOpened(root)) {
            break;
          }

          const candidate = actions[i];
          const evalResult = evaluateCandidateWithBreaker({
            root,
            candidate,
            policyConfig: policy,
            tabState,
            nowMs: getNow(),
          });

          if (evalResult.decision === 'BLOCKED_BREAKER') {
            break;
          }

          if (evalResult.decision === 'TRIPPED') {
            tripped = true;
            syncKeepaliveLockState();
            emitState();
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
            tabState.clickedCooldownMap.set(candidate.button, getNow());
            executed += 1;

            const isHiddenTab = doc?.hidden === true;
            const candidateInsideModal = Boolean(findAncestorAcrossShadow(candidate.button, isBlockingModalElement));
            let handle = null;
            handle = dispatchHumanClickSequence(candidate.clickTarget, candidate.button, {
              delayMs: isHiddenTab ? 0 : policy.clickDelayMs,
              syncWhenZero: isHiddenTab,
              // Re-verify button label, visibility, breaker state, modal backdrop, and safe context after foreground 180ms delay!
              shouldAbort: () => {
                if (handle !== null) {
                  pendingClickTimers.delete(handle);
                }
                if (!started || !isEffectiveEnabled()) return true;
                if (tabState.breakerState !== BREAKER_STATES.CLOSED) return true;
                const liveLabel = extractCleanButtonLabel(candidate.button);
                if (liveLabel !== candidate.label) return true;
                if (!isElementVisibleAndEnabled(candidate.button)) return true;
                if (!isSafeActionContext(candidate.button, candidate, tabState.routePath)) return true;
                if (!candidateInsideModal && hasNewBlockingModalOpened(doc?.body)) return true;
                return false;
              },
              timerApi,
              win,
              onDispatched: () => {
                if (handle !== null) {
                  pendingClickTimers.delete(handle);
                }
                tabState.clickedCooldownMap.set(candidate.button, getNow());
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
                emitState();
              },
            });
            if (handle !== null) {
              pendingClickTimers.add(handle);
            }

            // Never chain a low-tier CONTINUE_STREAM click in the same synchronous scan tick right after an approval/task click
            if (candidate.tier !== ACTION_TIERS.CONTINUE_STREAM && actions.length > 1) {
              const nextTier = actions[i + 1]?.tier;
              if (nextTier === ACTION_TIERS.CONTINUE_STREAM) {
                break;
              }
            }
          }
        }

        return { executed, deferred, tripped, blocked: false, actionsCount: actions.length };
      }

      function start() {
        if (started || contextInvalidated) return;
        started = true;
        tabState.routePath = location?.pathname || tabState.routePath;

        captureInitialHistoricalChips();
        syncKeepaliveLockState();
        connectPort();

        if (doc?.body) {
          attachObserverToTarget(doc.body);
          attachShadowObserversRecursive(doc.body);
        }

        emitState();
        scanNow();
      }

      function stop() {
        if (!started) return;
        started = false;

        cancelPendingActionTimers();
        releaseWebLock();

        if (sharedObserver) {
          try {
            sharedObserver.disconnect?.();
          } catch {
            // ignore
          }
          sharedObserver = null;
        }
        tabState.observedShadowRoots = new WeakSet();

        disconnectPort();
      }

      function updatePolicy(nextPolicy) {
        policy = normalizePolicyConfig(nextPolicy);
        if (!isEffectiveEnabled()) {
          cancelPendingActionTimers();
        }
        syncKeepaliveLockState();
        emitState();
        if (started && isEffectiveEnabled()) scanNow();
      }

      function setTabOverride(enabledOrNull) {
        let normalized = typeof enabledOrNull === 'boolean' ? enabledOrNull : null;
        // Normalize back to null when matching globalEnabled so globalEnabled=false kill-switch is never locked out
        if (normalized === true && policy.globalEnabled === true) {
          normalized = null;
        }
        tabState.tabEnabledOverride = normalized;
        if (!isEffectiveEnabled()) {
          cancelPendingActionTimers();
        }
        syncKeepaliveLockState();
        emitState();
        if (started && isEffectiveEnabled()) scanNow();
      }

      function cycleApprovalTier() {
        const idx = APPROVAL_TIER_ORDER.indexOf(policy.approvalTier);
        const nextTier = APPROVAL_TIER_ORDER[(idx + 1) % APPROVAL_TIER_ORDER.length];
        policy = normalizePolicyConfig({ ...policy, approvalTier: nextTier });
        emitState();
        return nextTier;
      }

      function resetBreaker() {
        resetTabBreaker(tabState);
        syncKeepaliveLockState();
        emitState();
        if (started && isEffectiveEnabled()) scanNow();
      }

      function notifyUserPromptSubmitted() {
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
        syncKeepaliveLockState();
        emitState();
      }

      function handleRuntimeMessage(msg, _sender, sendResponse) {
        if (!msg || typeof msg !== 'object') return false;
        if (msg.type === MSG_TYPES.RESET_TAB_BREAKER) {
          resetBreaker();
          sendResponse?.({ ok: true });
          return false;
        }
        if (msg.type === MSG_TYPES.SET_TAB_OVERRIDE) {
          const next = typeof msg.enabled === 'boolean' ? msg.enabled : null;
          setTabOverride(next);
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
        notifyRouteChanged: handleRouteTransition,
        handleRuntimeMessage,
        getStateSnapshot,
      };
    }

    return Object.freeze({ createContentAutoPilot });
  })();

  // --- src/content/hud.mjs ---
  const __gwap_m7_hud = (() => {
    const { BREAKER_STATES } = __gwap_m0_contracts;

    const HUD_HOST_ID = 'gwap-hud-host';
    const DRAG_DEADZONE_PX = 4;

    const TIER_LABELS = Object.freeze({
      always: '始终',
      session: '会话',
      once: '单次',
    });

    const BREAKER_LABELS = Object.freeze({
      [BREAKER_STATES.TRIPPED_QUOTA]: '额度上限',
      [BREAKER_STATES.TRIPPED_STAGNANT]: '响应停滞',
      [BREAKER_STATES.TRIPPED_CAP]: '次数上限',
    });

    const HUD_STYLES = `
    :host {
      all: initial;
      position: fixed;
      right: 18px;
      bottom: 18px;
      z-index: 2147483640;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
      user-select: none;
      -webkit-user-select: none;
    }
    .gwap-pill {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      padding: 7px 12px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 600;
      line-height: 1;
      color: #f8fafc;
      background: rgba(15, 23, 42, 0.82);
      border: 1px solid rgba(148, 163, 184, 0.28);
      box-shadow: 0 8px 24px rgba(15, 23, 42, 0.28);
      backdrop-filter: blur(12px);
      -webkit-backdrop-filter: blur(12px);
      cursor: pointer;
      touch-action: none;
      white-space: nowrap;
      transition: transform 0.12s ease, background 0.15s ease, border-color 0.15s ease;
    }
    .gwap-pill:hover {
      background: rgba(15, 23, 42, 0.92);
      border-color: rgba(148, 163, 184, 0.48);
    }
    .gwap-dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      flex-shrink: 0;
      background: #22c55e;
      box-shadow: 0 0 8px rgba(34, 197, 94, 0.65);
    }
    .gwap-pill[data-state="paused"] .gwap-dot {
      background: #94a3b8;
      box-shadow: none;
    }
    .gwap-pill[data-state="tripped"] {
      border-color: rgba(239, 68, 68, 0.55);
      background: rgba(69, 10, 10, 0.88);
    }
    .gwap-pill[data-state="tripped"] .gwap-dot {
      background: #ef4444;
      box-shadow: 0 0 8px rgba(239, 68, 68, 0.75);
    }
    .gwap-label {
      letter-spacing: 0.01em;
    }
    .gwap-reset {
      display: none;
      padding: 2px 6px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 700;
      color: #fecaca;
      background: rgba(239, 68, 68, 0.25);
      border: 1px solid rgba(248, 113, 113, 0.45);
    }
    .gwap-pill[data-state="tripped"] .gwap-reset {
      display: inline-block;
    }
    `.trim();

    function formatHudState(state = {}) {
      const breakerState = state.breakerState || BREAKER_STATES.CLOSED;
      const isTripped = breakerState !== BREAKER_STATES.CLOSED;
      const effectiveEnabled = state.effectiveEnabled !== false;
      const tier = state.approvalTier || 'always';
      const tierText = TIER_LABELS[tier] || tier;
      const count = Number.isFinite(Number(state.approvedCount)) ? Number(state.approvedCount) : 0;

      if (isTripped) {
        const reason = BREAKER_LABELS[breakerState] || state.breakerReason || '异常';
        return {
          visualState: 'tripped',
          label: `已熔断: ${reason}`,
          isTripped: true,
        };
      }

      if (!effectiveEnabled) {
        return {
          visualState: 'paused',
          label: count > 0 ? `已暂停 · ${count}` : '已暂停',
          isTripped: false,
        };
      }

      return {
        visualState: 'running',
        label: `自动推进 [${tierText}] · ${count}`,
        isTripped: false,
      };
    }

    function createInPageHud({
      document: doc = globalThis.document,
      window: win = globalThis.window,
      onToggleEnabled,
      onCycleTier,
      onResetBreaker,
    } = {}) {
      let host = null;
      let shadowRoot = null;
      let styleEl = null;
      let pill = null;
      let dot = null;
      let label = null;
      let resetBadge = null;
      let mounted = false;

      let currentState = {
        effectiveEnabled: true,
        approvalTier: 'always',
        breakerState: BREAKER_STATES.CLOSED,
        breakerReason: '',
        approvedCount: 0,
        showInPageHud: true,
      };

      let dragging = false;
      let moved = false;
      let hasCustomPosition = false;
      let activePointerId = null;
      let startX = 0;
      let startY = 0;
      let startLeft = 0;
      let startTop = 0;

      const getViewport = () => ({
        width: Number.isFinite(win?.innerWidth) && win.innerWidth > 0 ? win.innerWidth : 1280,
        height: Number.isFinite(win?.innerHeight) && win.innerHeight > 0 ? win.innerHeight : 720,
      });

      const clampPosition = (left, top) => {
        const vp = getViewport();
        const rect = host && typeof host.getBoundingClientRect === 'function'
          ? host.getBoundingClientRect()
          : { width: 160, height: 32 };
        const width = Number.isFinite(rect?.width) && rect.width > 0 ? rect.width : 160;
        const height = Number.isFinite(rect?.height) && rect.height > 0 ? rect.height : 32;
        const maxLeft = Math.max(0, vp.width - width);
        const maxTop = Math.max(0, vp.height - height);
        return {
          left: Math.min(maxLeft, Math.max(0, Math.round(left))),
          top: Math.min(maxTop, Math.max(0, Math.round(top))),
        };
      };

      const applyVisibility = () => {
        if (!host?.style) return;
        host.style.display = currentState.showInPageHud === false ? 'none' : '';
      };

      const render = () => {
        if (!mounted || !pill || !label || !resetBadge) return;
        const formatted = formatHudState(currentState);
        if (typeof pill.setAttribute === 'function') {
          pill.setAttribute('data-state', formatted.visualState);
        }
        label.textContent = formatted.label;
        resetBadge.textContent = '重置';
        if (resetBadge.style) {
          resetBadge.style.display = formatted.isTripped ? 'inline-block' : 'none';
        }
        applyVisibility();
      };

      const triggerPrimaryAction = () => {
        const isTripped = (currentState.breakerState || BREAKER_STATES.CLOSED) !== BREAKER_STATES.CLOSED;
        if (isTripped) {
          if (typeof onResetBreaker === 'function') onResetBreaker();
        } else if (typeof onToggleEnabled === 'function') {
          onToggleEnabled();
        }
      };

      const onWindowResize = () => {
        if (!mounted || !hasCustomPosition || !host?.style) return;
        const curLeft = Number.parseFloat(host.style.left);
        const curTop = Number.parseFloat(host.style.top);
        if (!Number.isFinite(curLeft) || !Number.isFinite(curTop)) return;
        const clamped = clampPosition(curLeft, curTop);
        host.style.left = `${clamped.left}px`;
        host.style.top = `${clamped.top}px`;
      };

      const onPointerMove = (e) => {
        if (!dragging) return;
        if (activePointerId !== null && e?.pointerId !== undefined && e.pointerId !== activePointerId) {
          return;
        }
        const clientX = Number(e?.clientX ?? 0);
        const clientY = Number(e?.clientY ?? 0);
        const dx = clientX - startX;
        const dy = clientY - startY;
        const distance = Math.hypot(dx, dy);

        if (distance >= DRAG_DEADZONE_PX) {
          moved = true;
        }
        if (moved && host?.style) {
          hasCustomPosition = true;
          const clamped = clampPosition(startLeft + dx, startTop + dy);
          host.style.left = `${clamped.left}px`;
          host.style.top = `${clamped.top}px`;
          host.style.right = 'auto';
          host.style.bottom = 'auto';
        }
      };

      const detachDragListeners = () => {
        const target = win || doc;
        if (!target || typeof target.removeEventListener !== 'function') return;
        target.removeEventListener('pointermove', onPointerMove);
        target.removeEventListener('pointerup', onPointerUp);
        target.removeEventListener('pointercancel', onPointerUp);
      };

      const onPointerUp = (e) => {
        if (!dragging) return;
        if (activePointerId !== null && e?.pointerId !== undefined && e.pointerId !== activePointerId) {
          return;
        }
        if (activePointerId !== null && typeof pill?.releasePointerCapture === 'function') {
          try {
            pill.releasePointerCapture(activePointerId);
          } catch {
            // ignore if pointer capture was not active
          }
        }
        const wasMoved = moved;
        dragging = false;
        moved = false;
        activePointerId = null;
        detachDragListeners();

        if (!wasMoved) {
          triggerPrimaryAction();
        }
      };

      const onPointerDown = (e) => {
        if (typeof e?.button === 'number' && e.button !== 0) return;
        dragging = true;
        moved = false;
        activePointerId = e?.pointerId ?? null;
        if (activePointerId !== null && typeof pill?.setPointerCapture === 'function') {
          try {
            pill.setPointerCapture(activePointerId);
          } catch {
            // ignore synthetic events
          }
        }
        startX = Number(e?.clientX ?? 0);
        startY = Number(e?.clientY ?? 0);

        const rect = host && typeof host.getBoundingClientRect === 'function'
          ? host.getBoundingClientRect()
          : null;
        const vp = getViewport();
        startLeft = Number.isFinite(rect?.left) ? rect.left : Math.max(0, vp.width - 178);
        startTop = Number.isFinite(rect?.top) ? rect.top : Math.max(0, vp.height - 50);

        const target = win || doc;
        if (target && typeof target.addEventListener === 'function') {
          target.addEventListener('pointermove', onPointerMove);
          target.addEventListener('pointerup', onPointerUp);
          target.addEventListener('pointercancel', onPointerUp);
        }
      };

      const onKeyDown = (e) => {
        const key = e?.key;
        if (key === 'Enter' || key === ' ') {
          e?.preventDefault?.();
          triggerPrimaryAction();
        }
      };

      const onContextMenu = (e) => {
        e?.preventDefault?.();
        e?.stopPropagation?.();
        if (typeof onCycleTier === 'function') {
          onCycleTier();
        }
      };

      function removeStaleHudElements() {
        if (typeof doc?.getElementById === 'function') {
          const stale = doc.getElementById(HUD_HOST_ID);
          if (stale && stale !== host) {
            stale.remove?.();
          }
        }
        if (doc?.body?.children) {
          const children = Array.from(doc.body.children);
          for (let i = 0; i < children.length; i++) {
            if (children[i] && children[i] !== host && children[i].id === HUD_HOST_ID) {
              children[i].remove?.();
            }
          }
        }
      }

      function mount() {
        if (mounted) return host;
        if (!doc?.body || typeof doc.createElement !== 'function') return null;

        // Clean up any orphaned #gwap-hud-host left behind by an updated/invalidated Isolated World
        removeStaleHudElements();

        host = doc.createElement('div');
        host.id = HUD_HOST_ID;
        if (host.style) {
          host.style.position = 'fixed';
          host.style.right = '18px';
          host.style.bottom = '18px';
          host.style.zIndex = '2147483640';
        }

        shadowRoot = typeof host.attachShadow === 'function' ? host.attachShadow({ mode: 'open' }) : host;

        styleEl = doc.createElement('style');
        styleEl.textContent = HUD_STYLES;

        pill = doc.createElement('div');
        pill.className = 'gwap-pill';
        if (typeof pill.setAttribute === 'function') {
          pill.setAttribute('role', 'button');
          pill.setAttribute('tabindex', '0');
          pill.setAttribute('title', '左键暂停/恢复 · 右键切换授权级别 · 拖动调整位置');
        }

        dot = doc.createElement('span');
        dot.className = 'gwap-dot';

        label = doc.createElement('span');
        label.className = 'gwap-label';

        resetBadge = doc.createElement('span');
        resetBadge.className = 'gwap-reset';
        resetBadge.textContent = '重置';

        pill.appendChild(dot);
        pill.appendChild(label);
        pill.appendChild(resetBadge);

        shadowRoot.appendChild(styleEl);
        shadowRoot.appendChild(pill);

        pill.addEventListener?.('pointerdown', onPointerDown);
        pill.addEventListener?.('contextmenu', onContextMenu);
        pill.addEventListener?.('keydown', onKeyDown);
        win?.addEventListener?.('resize', onWindowResize);

        doc.body.appendChild(host);
        mounted = true;
        render();
        return host;
      }

      function update(nextState = {}) {
        currentState = {
          ...currentState,
          ...(nextState && typeof nextState === 'object' ? nextState : {}),
        };
        render();
      }

      function destroy() {
        detachDragListeners();
        win?.removeEventListener?.('resize', onWindowResize);
        if (pill && typeof pill.removeEventListener === 'function') {
          pill.removeEventListener('pointerdown', onPointerDown);
          pill.removeEventListener('contextmenu', onContextMenu);
          pill.removeEventListener('keydown', onKeyDown);
        }
        if (host) {
          if (typeof host.remove === 'function') {
            host.remove();
          } else if (host.parentNode && typeof host.parentNode.removeChild === 'function') {
            host.parentNode.removeChild(host);
          }
        }
        host = null;
        shadowRoot = null;
        styleEl = null;
        pill = null;
        dot = null;
        label = null;
        resetBadge = null;
        hasCustomPosition = false;
        mounted = false;
      }

      function getNodeCount() {
        if (!mounted || !host) return 0;
        let count = 1; // host element
        const root = shadowRoot === host ? null : shadowRoot;
        if (root) {
          if (typeof root.querySelectorAll === 'function') {
            count += root.querySelectorAll('*').length;
          } else if (root.children) {
            const stack = Array.from(root.children);
            while (stack.length > 0) {
              const n = stack.pop();
              if (!n) continue;
              count += 1;
              if (n.children && n.children.length > 0) {
                for (let i = 0; i < n.children.length; i++) {
                  stack.push(n.children[i]);
                }
              }
            }
          }
        }
        return count;
      }

      return {
        mount,
        update,
        destroy,
        getNodeCount,
      };
    }

    return Object.freeze({ createInPageHud });
  })();

  // --- src/content/index.mjs ---
  (() => {
    const { MSG_TYPES, STORAGE_KEY_POLICY, normalizePolicyConfig } = __gwap_m0_contracts;
    const { readPolicyStorage, sendRuntimeRpc, writePolicyStorage } = __gwap_m1_chrome_bridge;
    const { createContentAutoPilot } = __gwap_m6_engine;
    const { createInPageHud } = __gwap_m7_hud;

    function bootContentScript(globalEnv = globalThis) {
      const { window: win, document: doc, chrome, navigator: nav, location } = globalEnv;
      if (!win || !doc || !chrome?.runtime?.id) {
        return null;
      }

      // Idempotency guard so chrome.scripting.executeScript onInstalled never double-mounts in the same world
      if (win.__GWAP_BOOTED__) {
        return win.__GWAP_BOOTED__;
      }

      let engine = null;
      let hud = null;
      let destroyed = false;
      let currentPolicy = normalizePolicyConfig();
      let lastPathname = location?.pathname || '/app';

      const syncMainWorldEnableHint = (active) => {
        const rootEl = doc?.documentElement;
        if (!rootEl?.dataset) return;
        rootEl.dataset.gwapActive = active ? '1' : '0';
      };

      const syncHudFromEngine = () => {
        if (!hud || destroyed) return;
        const snap = engine ? engine.getStateSnapshot() : {};
        syncMainWorldEnableHint(snap.effectiveEnabled !== false);
        hud.update({ ...snap, showInPageHud: currentPolicy.showInPageHud });
      };

      const commitPolicy = async (patch) => {
        currentPolicy = normalizePolicyConfig({ ...currentPolicy, ...patch });
        await writePolicyStorage(chrome, currentPolicy);
      };

      const handleRouteCheck = () => {
        if (destroyed) return;
        const nextPathname = (location || win.location)?.pathname || '/app';
        if (nextPathname !== lastPathname) {
          lastPathname = nextPathname;
          if (engine) {
            engine.notifyRouteChanged(nextPathname);
            engine.scanNow();
          }
        }
      };

      const onStorageChanged = (changes, areaName) => {
        if (destroyed || areaName !== 'local' || !changes?.[STORAGE_KEY_POLICY]) return;
        currentPolicy = normalizePolicyConfig(changes[STORAGE_KEY_POLICY].newValue);
        engine?.updatePolicy(currentPolicy);
        syncHudFromEngine();
      };

      const onRuntimeMessage = (msg, sender, sendResponse) => {
        if (destroyed || !engine) return false;
        return engine.handleRuntimeMessage(msg, sender, sendResponse);
      };

      const teardown = () => {
        if (destroyed) return;
        destroyed = true;
        syncMainWorldEnableHint(false);
        engine?.stop();
        hud?.destroy();
        win.removeEventListener?.('popstate', handleRouteCheck);
        win.navigation?.removeEventListener?.('navigatesuccess', handleRouteCheck);
        chrome?.storage?.onChanged?.removeListener?.(onStorageChanged);
        chrome?.runtime?.onMessage?.removeListener?.(onRuntimeMessage);
        if (win.__GWAP_BOOTED__ === instance) {
          delete win.__GWAP_BOOTED__;
        }
      };

      hud = createInPageHud({
        document: doc,
        window: win,
        onToggleEnabled: () => {
          if (!engine) return;
          const snap = engine.getStateSnapshot();
          if (!currentPolicy.globalEnabled && !snap.effectiveEnabled) {
            // Isolate resume via SW so sibling tabs stay paused when global kill-switch was OFF
            engine.setTabOverride(null);
            void sendRuntimeRpc(chrome, {
              type: MSG_TYPES.SET_TAB_OVERRIDE,
              sessionId: snap.sessionId,
              enabled: null,
              isolateOthers: true,
            });
            void commitPolicy({ globalEnabled: true });
            return;
          }
          const nextOverride = snap.effectiveEnabled ? false : null;
          engine.setTabOverride(nextOverride);
        },
        onCycleTier: () => {
          if (!engine) return;
          const nextTier = engine.cycleApprovalTier();
          void commitPolicy({ approvalTier: nextTier });
          syncHudFromEngine();
        },
        onResetBreaker: () => {
          engine?.resetBreaker();
        },
      });

      const startWithPolicy = (resolvedPolicy) => {
        if (engine || destroyed) return;
        currentPolicy = normalizePolicyConfig(resolvedPolicy);
        hud.mount();
        engine = createContentAutoPilot({
          document: doc,
          window: win,
          chrome,
          navigator: nav,
          location: location || win.location,
          initialPolicy: currentPolicy,
          onStateChange: (snap) => {
            if (!destroyed) {
              syncMainWorldEnableHint(snap.effectiveEnabled !== false);
              hud.update({ ...snap, showInPageHud: currentPolicy.showInPageHud });
            }
          },
          onContextInvalidated: teardown,
        });
        engine.start();
        syncHudFromEngine();
      };

      void (async () => {
        const storedPolicy = await readPolicyStorage(chrome);
        startWithPolicy(storedPolicy);
      })();

      chrome?.storage?.onChanged?.addListener?.(onStorageChanged);
      chrome?.runtime?.onMessage?.addListener?.(onRuntimeMessage);
      win.addEventListener?.('popstate', handleRouteCheck);
      win.navigation?.addEventListener?.('navigatesuccess', handleRouteCheck);

      const instance = {
        getEngine: () => engine,
        getHud: () => hud,
        teardown,
      };
      win.__GWAP_BOOTED__ = instance;
      return instance;
    }

    if (globalThis.window && globalThis.document && globalThis.chrome?.runtime?.id) {
      bootContentScript(globalThis);
    }
  })();
})();
