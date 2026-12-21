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
    const SHADOW_ATTACHED_EVENT = '__gwap_shadow_attached__';
    const RAF_WAKE_EVENT = '__gwap_raf_wake__';
    const CLICKED_AT_ATTR = 'data-gwap-clicked-at';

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
      SYNC_APPROVED_COUNT: 'SYNC_APPROVED_COUNT',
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
    function generateRuntimeId(prefix = 'gwap') {
      if (typeof globalThis.crypto?.randomUUID === 'function') {
        return `${prefix}-${globalThis.crypto.randomUUID()}`;
      }
      fallbackSeq = (fallbackSeq + 1) & 0xfffff;
      return `${prefix}-${Date.now().toString(36)}-${fallbackSeq.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    }

    function computeEffectiveEnabled(globalEnabled, tabEnabledOverride) {
      if (globalEnabled === false) return false;
      return tabEnabledOverride !== false;
    }

    function createTabSessionState(pathname = '/app', nowMs = Date.now(), initial = {}) {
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

      return {
        sessionId: generateRuntimeId('gwap'),
        routePath: String(pathname || '/app'),
        tabEnabledOverride,
        initialHistoricalNodes: new WeakSet(),
        clickedCooldownMap: new WeakMap(),
        settlingFirstSeenMap: new WeakMap(),
        observedShadowRoots: new WeakSet(),
        lastDomMutationAt: nowMs,
        isStreamingActive: false,
        hasLiveSessionActivity: false,
        consecutiveContinues: 0,
        approvedCount,
        subframeApprovedCount: 0,
        lastActionLabel: '',
        lastResponseFingerprint: '',
        recentResponseFingerprints: [],
        lastResponseLength: 0,
        breakerState: BREAKER_STATES.CLOSED,
        breakerReason: '',
        subframeBreakerState: BREAKER_STATES.CLOSED,
        subframeBreakerReason: '',
      };
    }

    return Object.freeze({ STORAGE_KEY_POLICY, SESSION_KEY_TABS, PORT_NAME_KEEPALIVE, PORT_ROTATE_INTERVAL_MS, SW_HEARTBEAT_ALARM_NAME, SW_HEARTBEAT_PERIOD_MINUTES, SHADOW_ATTACHED_EVENT, RAF_WAKE_EVENT, CLICKED_AT_ATTR, ACTION_TIERS, BREAKER_STATES, MSG_TYPES, DEFAULT_POLICY_CONFIG, normalizePolicyConfig, normalizeTabOverride, generateRuntimeId, computeEffectiveEnabled, createTabSessionState });
  })();

  // --- src/shared/chrome-bridge.mjs ---
  const __gwap_m1_chrome_bridge = (() => {
    const { STORAGE_KEY_POLICY, normalizePolicyConfig } = __gwap_m0_contracts;

    function createTimerDriver(timerApi = globalThis) {
      const useNativeGlobal = !timerApi || timerApi === globalThis;
      const now =
        typeof timerApi?.now === 'function' ? () => timerApi.now() : () => Date.now();
      const setTimer = useNativeGlobal
        ? (fn, ms) => setTimeout(fn, ms)
        : typeof timerApi.setTimeout === 'function'
          ? (fn, ms) => timerApi.setTimeout(fn, ms)
          : (fn, ms) => setTimeout(fn, ms);
      const clearTimer = useNativeGlobal
        ? (id) => {
            if (id !== null && id !== undefined) clearTimeout(id);
          }
        : (id) => {
            if (id === null || id === undefined) return;
            if (typeof timerApi.clearTimeout === 'function') timerApi.clearTimeout(id);
            else clearTimeout(id);
          };
      const setPoll = useNativeGlobal
        ? (fn, ms) => setInterval(fn, ms)
        : typeof timerApi.setInterval === 'function'
          ? (fn, ms) => timerApi.setInterval(fn, ms)
          : null;
      const clearPoll = useNativeGlobal
        ? (id) => {
            if (id !== null && id !== undefined) clearInterval(id);
          }
        : (id) => {
            if (id === null || id === undefined) return;
            timerApi.clearInterval?.(id);
          };

      return { now, setTimer, clearTimer, setPoll, clearPoll };
    }

    function isAsyncFunction(fn) {
      return typeof fn === 'function' && fn.constructor?.name === 'AsyncFunction';
    }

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
        if (!isAsyncFunction(method) && method.length > args.length) {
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

    async function readStorageKey(storageArea, chromeApi, key) {
      if (!storageArea || typeof storageArea.get !== 'function') return undefined;
      try {
        let items;
        if (!isAsyncFunction(storageArea.get) && storageArea.get.length >= 2) {
          items = await new Promise((resolve) => {
            storageArea.get([key], (val) => {
              void chromeApi?.runtime?.lastError;
              resolve(val ?? {});
            });
          });
        } else {
          items = await storageArea.get(key);
        }
        if (items && typeof items === 'object' && key in items) {
          return items[key];
        }
        return undefined;
      } catch {
        return undefined;
      }
    }

    async function readPolicyStorage(chromeApi) {
      const raw = await readStorageKey(chromeApi?.storage?.local, chromeApi, STORAGE_KEY_POLICY);
      return normalizePolicyConfig(raw);
    }

    async function writePolicyStorage(chromeApi, policy) {
      const local = chromeApi?.storage?.local;
      if (!local || typeof local.set !== 'function') return false;
      const normalized = normalizePolicyConfig(policy);
      try {
        await invokeChromeMethod(local, local.set, { [STORAGE_KEY_POLICY]: normalized });
        return true;
      } catch {
        return false;
      }
    }

    function isGeminiTabCandidate(tab) {
      if (!tab || typeof tab.id !== 'number' || !Number.isFinite(tab.id)) return false;
      const rawUrl =
        typeof tab.url === 'string' && tab.url.length > 0
          ? tab.url
          : typeof tab.pendingUrl === 'string'
            ? tab.pendingUrl
            : '';
      return rawUrl.startsWith('https://gemini.google.com/');
    }

    async function queryGeminiTabs(chromeApi, urlPattern = 'https://gemini.google.com/*') {
      const tabsApi = chromeApi?.tabs;
      if (!tabsApi || typeof tabsApi.query !== 'function') return null;
      const result = await invokeChromeMethod(tabsApi, tabsApi.query, { url: urlPattern });
      if (Array.isArray(result) && result.length > 0) {
        return result;
      }
      const allTabs = await invokeChromeMethod(tabsApi, tabsApi.query, {});
      if (Array.isArray(allTabs)) {
        const matched = allTabs.filter(isGeminiTabCandidate);
        if (matched.length > 0) return matched;
      }
      return Array.isArray(result) ? result : null;
    }

    async function checkGeminiHostPermission(chromeApi) {
      const permsApi = chromeApi?.permissions;
      if (!permsApi || typeof permsApi.contains !== 'function') return true;
      const granted = await invokeChromeMethod(permsApi, permsApi.contains, {
        origins: ['https://gemini.google.com/*'],
      });
      return granted !== false;
    }

    async function sendTabRpc(chromeApi, tabId, payload, options = undefined) {
      const tabsApi = chromeApi?.tabs;
      const fn = tabsApi?.sendMessage;
      if (typeof fn !== 'function') return { ok: false, response: null };
      const callArgs = options !== undefined ? [tabId, payload, options] : [tabId, payload];
      try {
        if (!isAsyncFunction(fn) && fn.length > callArgs.length) {
          return await new Promise((resolve) => {
            fn.call(tabsApi, ...callArgs, (val) => {
              const err = chromeApi?.runtime?.lastError;
              if (err) resolve({ ok: false, response: null });
              else resolve({ ok: true, response: val ?? null });
            });
          });
        }
        const response = await fn.call(tabsApi, ...callArgs);
        return { ok: true, response: response ?? null };
      } catch {
        return { ok: false, response: null };
      }
    }

    async function invokeRuntimeSendMessage(chromeApi, msg) {
      const runtime = chromeApi?.runtime;
      const fn = runtime?.sendMessage;
      if (typeof fn !== 'function') return null;
      try {
        if (!isAsyncFunction(fn) && fn.length >= 2) {
          const res = await new Promise((resolve) => {
            fn.call(runtime, msg, (val) => {
              const err = chromeApi?.runtime?.lastError;
              if (err) resolve(null);
              else resolve(val ?? null);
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

    async function sendRuntimeRpc(chromeApi, msg, { timeoutMs = 0, timerApi = globalThis } = {}) {
      const rpcPromise = invokeRuntimeSendMessage(chromeApi, msg);
      if (!(timeoutMs > 0)) {
        return await rpcPromise;
      }
      const { setTimer, clearTimer } = createTimerDriver(timerApi);
      let timerId = null;
      try {
        const timeoutPromise = new Promise((resolve) => {
          timerId = setTimer(() => {
            timerId = null;
            resolve(null);
          }, timeoutMs);
        });
        return await Promise.race([rpcPromise, timeoutPromise]);
      } finally {
        if (timerId !== null) {
          clearTimer(timerId);
        }
      }
    }

    return Object.freeze({ createTimerDriver, safeAsync, safePortPost, invokeChromeMethod, readStorageKey, readPolicyStorage, writePolicyStorage, queryGeminiTabs, checkGeminiHostPermission, sendTabRpc, sendRuntimeRpc });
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

    const CANDIDATE_BUTTON_TAG_NAMES = new Set([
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

    const WALK_ACTIONS = Object.freeze({
      CONTINUE: 0,
      SKIP_SUBTREE: 1,
      STOP: 2,
    });

    function getUpperTag(el) {
      const raw = el?.tagName;
      if (!raw) return '';
      // Fast path: HTML element tagNames are already uppercase ASCII
      for (let i = 0; i < raw.length; i++) {
        const code = raw.charCodeAt(i);
        if (code >= 97 && code <= 122) return raw.toUpperCase();
      }
      return raw;
    }

    function getClassStr(el) {
      if (!el) return '';
      const cn = el.className;
      if (typeof cn === 'string') return cn;
      if (cn && typeof cn.baseVal === 'string') return cn.baseVal;
      return typeof el.getAttribute === 'function' ? el.getAttribute('class') || '' : '';
    }

    function walkShadowTree(root, visitor, { includeTextNodes = false, maxDepth = Infinity } = {}) {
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

    function isExcludedSubtreeNode(el, precomputedTag) {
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

    function isIconOrHiddenElement(el) {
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

    function isButtonCandidateElement(el, precomputedTag, precomputedRole, precomputedCls) {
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

    function extractCleanButtonLabel(btn) {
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

    function resolveClickableTarget(btn) {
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
      if ('assignedSlot' in el) {
        return el.assignedSlot === null;
      }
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

    function isElementVisibleAndEnabled(btn) {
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

    function isCandidateTemporarilySettling(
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

    function hasEditableTextInputsDeep(container) {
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

    function extractFullTextDeep(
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

    function collectCandidateButtonsFast(root, out = []) {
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

    return Object.freeze({ CANDIDATE_BUTTON_TAG_NAMES, WALK_ACTIONS, getUpperTag, getClassStr, walkShadowTree, isExcludedSubtreeNode, isIconOrHiddenElement, isButtonCandidateElement, extractCleanButtonLabel, resolveClickableTarget, isDisabledElement, getParentAcrossShadow, findAncestorAcrossShadow, isElementVisibleAndEnabled, isCandidateTemporarilySettling, hasEditableTextInputsDeep, extractFullTextDeep, collectCandidateButtonsFast });
  })();

  // --- src/shared/rules.mjs ---
  const __gwap_m3_rules = (() => {
    const { ACTION_TIERS, normalizePolicyConfig } = __gwap_m0_contracts;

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

    const SENSITIVE_DYNAMIC_ALLOW_REGEX =
      /(麦克风|麥克風|摄像头|攝影機|相機|位置信息|位置資訊|地理位置|剪贴板|剪貼簿|系统设置|系統設定|付款|支付|扣费|扣費|购买|購買|订阅服务|訂閱服務|(?:发送|傳送|开启|開啟)通知|(?:浏览器|瀏覽器)通知|通讯录|通訊錄|联系人|聯絡人|(?:共享|分享|录制|錄製)(?:您的)?(?:屏幕|螢幕|画面|畫面)|\bmicrophone\b|\bcamera\b|\bwebcam\b|\bgeolocation\b|(?:access(?:\s+to)?|use|share|track)\s+(?:your\s+|my\s+|device\s+)?location\b|\bclipboard\b|(?:access|read|sync)\s+(?:your\s+|my\s+|google\s+)?contacts\b|(?:share|record|capture)\s+(?:your\s+|my\s+|entire\s+)?screen\b|(?:send|show|push|enable|desktop|browser)\s+notifications?\b|notifications?\s+permission|\bpay(?:ment)?\b|\bpurchase\b|\bbilling\b|\bsubscribe\b)/i;

    const DESTRUCTIVE_ZH_REGEX =
      /(?<!不会|不會|未|没有|沒有|无需|無需)(?:删除此对话|刪除此對話|刪除對話|删除对话|删除聊天|刪除聊天|删除活动记录|刪除活動記錄|确认删除|確認刪除|确定删除|確定刪除|确定要删除|確定要刪除|永久删除|永久刪除|永久移除|移除扩展|移除擴充功能|断开连接|斷開連線|退出账号|退出帳號|注销账号|註銷帳號|举报内容|舉報內容|撤销权限|撤銷權限|撤销访问|撤銷存取|(?:删除|刪除|清空|销毁|銷毀)[^\n。！？，,()（）]{0,18}(?:此|该|該|本|所有|全部)?(?:对话|對話|聊天|文件|檔案|数据|資料|账号|帳號|账户|帳戶|项目|項目|记录|記錄|历史|歷史|仓库|儲存庫|数据库|資料庫)|永久(?:删除|刪除|移除)[^\n。！？]{0,18}(?:数据|資料|文件|檔案|对话|對話|账号|帳號)?|(?:覆盖|覆寫)(?:现有|現有|本地|远程|遠端|已存在)(?:的)?(?:文件|檔案|数据|資料|分支|代码|程式碼)|(?:放弃|放棄|丢弃|丟棄)(?:未保存的?|所有)?(?:更改|變更|修改)|(?:撤销|撤銷)[^\n。！？]{0,18}(?:权限|權限|令牌|密钥|金鑰|访问|存取|授权|授權)|(?:断开|斷開)[^\n。！？]{0,18}(?:连接|連線|账号|帳號|云端硬碟|云盘)|(?:确认|確認|授权|授權|批准)(?:付款|支付|购买|購買|扣费|扣費|订阅|訂閱)|开启\s*Gemini\s*应用活动记录|開啟\s*Gemini\s*應用程式活動記錄|(?:允许|允許)\s*Gemini\s*(?:发送|傳送)通知)/i;

    const DESTRUCTIVE_EN_REGEX =
      /(?<!not\s|never\s)(?:delete\s+(?:this\s+|your\s+|the\s+|all\s+)?(?:chat|conversation|activity|account|file|files|data|project|record|repository|database)|permanently\s+(?:delete|remove)|are\s+you\s+sure\s+you\s+want\s+to\s+(?:delete|remove|revoke|unlink|discard|overwrite|reset)|discard\s+(?:unsaved\s+|all\s+)?changes|(?:will\s+|permanently\s+)?overwrite\s+(?:existing\s+|current\s+|local\s+)?(?:file|files|data|repo|branch)|force[\s-]push|drop\s+(?:table|database)|remove\s+extension|\bunlink\b[^.?!]{0,24}(?:account|drive|workspace|app)|\brevoke\b[^.?!]{0,28}(?:access|token|api|permission|key)|(?:confirm|authorize|approve)\s+(?:payment|purchase|billing|subscription)|confirm\s+payment\s+of|turn\s+on\s+gemini\s+apps?\s+activity|allow\s+gemini\s+to\s+send\s+notifications)/i;

    const QUOTA_OR_FATAL_ERROR_REGEX =
      /(reached your (?:daily |usage )?limit|you've reached your|quota exceeded|rate limit exceeded|too many requests|try again later|已达到上限|已達到上限|已达使用上限|已達使用上限|达到使用上限|達到使用上限|配额已用尽|配額已用盡|额度已用完|額度已用完|请求过于频繁|請求過於頻繁|请稍后再试|請稍後再試)/i;

    const PERMISSION_MENU_CONTEXT_REGEX =
      /(always allow|allow for this chat|allow in this chat|allow for this session|allow once|don't allow|never allow|始终允许|始終允許|允许在此对话中使用|允許在此對話中使用|在此对话中允许|在此對話中允許|允许一次|允許一次|不允许|不允許)/i;

    const EXACT_GROUPS = Object.freeze({
      always: new Set(['始终允许', '始終允許', '总是允许', '總是允許', 'always allow', 'allow always']),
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
      allow: new Set(['允许', '允許', '授权', '授權', '批准', 'allow', 'authorize', 'approve']),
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
      continueStream: new Set(['继续', '繼續', '继续生成', '繼續生成', 'continue', 'continue generating']),
      quickYesChips: new Set(['↪ yes', '↪ 是', '↵ yes', '↵ 是']),
    });

    const DYNAMIC_ALLOW_REGEX_ZH =
      /^(始终允许|始終允許|总是允许|總是允許|允许|允許|授权|授權|批准)\s*(gemini\s*|chrome\s*|agent\s*)?(访问|存取|使用|操作|执行|執行|运行|運行|浏览|瀏覽|控制|读取|讀取|连接|連線|打开|打開|开启|開啟|发送|傳送|创建|建立|修改|调用|呼叫).{0,20}$/i;

    const DYNAMIC_ALLOW_REGEX_EN =
      /^(always allow|allow|authorize|approve)\s+(gemini|chrome|browser|agent|tool|mcp|access|this action|this task|this tool|to\s+\w+).{0,28}$/i;

    const DISALLOWED_ROUTE_SEGMENT_REGEX =
      /(?:^|\/)(?:gems|extensions|customize|settings|saved-info|sharing|updates|faq|policies|about|pricing|scheduled-actions)(?:\/|$)/i;

    const TIER_WEIGHTS = Object.freeze({
      always: Object.freeze({ always: 100, session: 90, once: 80, allow: 75 }),
      session: Object.freeze({ session: 100, once: 90, allow: 85, always: 70 }),
      once: Object.freeze({ once: 100, allow: 95, session: 80, always: 70 }),
    });

    function isEligibleChatRoute(pathname = '/app') {
      const raw = String(pathname || '').trim() || '/';
      if (!raw.startsWith('/') || raw.startsWith('//')) return false;
      const cleanPath = raw.split(/[?#]/, 1)[0] || '/';
      if (DISALLOWED_ROUTE_SEGMENT_REGEX.test(cleanPath)) return false;
      return true;
    }

    function hasDestructiveActionText(rawText = '') {
      if (!rawText) return false;
      const normalized = normalizeTypographicText(rawText);
      if (!normalized) return false;
      return DESTRUCTIVE_ZH_REGEX.test(normalized) || DESTRUCTIVE_EN_REGEX.test(normalized);
    }

    function detectQuotaOrFatalError(text = '') {
      if (!text) return null;
      const normalized = normalizeTypographicText(text);
      const match = normalized.match(QUOTA_OR_FATAL_ERROR_REGEX);
      return match ? match[0] : null;
    }

    function scoreActionLabel(rawLabel, policyConfig = {}) {
      if (!rawLabel) return null;
      const trimmed = normalizeTypographicText(rawLabel);
      if (!trimmed || trimmed.length > 48) return null;

      const norm = trimmed.toLowerCase();
      if (BLOCKED_EXACT_REGEX.test(norm) || NEGATIVE_SUBSTRING_REGEX.test(norm)) {
        return null;
      }

      const cfg =
        policyConfig && typeof policyConfig.allowQuickYesChips === 'boolean' && policyConfig.approvalTier
          ? policyConfig
          : normalizePolicyConfig(policyConfig);

      if (Array.isArray(cfg.customAllowLabels) && cfg.customAllowLabels.length > 0) {
        for (let i = 0; i < cfg.customAllowLabels.length; i++) {
          if (normalizeTypographicText(cfg.customAllowLabels[i]).toLowerCase() === norm) {
            return { score: 120, tier: ACTION_TIERS.CUSTOM_ALLOW, matchedRule: 'custom' };
          }
        }
      }

      const weights = TIER_WEIGHTS[cfg.approvalTier] || TIER_WEIGHTS.always;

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

    return Object.freeze({ normalizeTypographicText, PERMISSION_MENU_CONTEXT_REGEX, isEligibleChatRoute, hasDestructiveActionText, detectQuotaOrFatalError, scoreActionLabel });
  })();

  // --- src/shared/matcher.mjs ---
  const __gwap_m4_matcher = (() => {
    const { ACTION_TIERS, CLICKED_AT_ATTR, computeEffectiveEnabled, normalizePolicyConfig } = __gwap_m0_contracts;
    const { PERMISSION_MENU_CONTEXT_REGEX, detectQuotaOrFatalError, hasDestructiveActionText, isEligibleChatRoute, normalizeTypographicText, scoreActionLabel } = __gwap_m3_rules;
    const { WALK_ACTIONS, collectCandidateButtonsFast, extractCleanButtonLabel, extractFullTextDeep, findAncestorAcrossShadow, getClassStr, getUpperTag, hasEditableTextInputsDeep, isCandidateTemporarilySettling, isDisabledElement, isElementVisibleAndEnabled, isExcludedSubtreeNode, resolveClickableTarget, walkShadowTree } = __gwap_m2_dom_walker;

    const SETTLE_RETRY_DELAY_MS = 150;

    const NON_ACTION_OVERLAY_CLASS_TOKENS = [
      'mat-mdc-snack-bar',
      'mdc-snackbar',
      'mat-mdc-tooltip',
      'mdc-tooltip',
      'mat-mdc-select-panel',
      'mat-autocomplete-panel',
    ];

    function isBlockingModalElement(el, precomputedTag, precomputedRole) {
      if (!el || el.nodeType !== 1) return false;
      const tag = precomputedTag !== undefined ? precomputedTag : getUpperTag(el);
      if (tag === 'MAT-MDC-DIALOG-CONTAINER') return true;
      if (
        (tag === 'DIALOG' || tag === 'MD-DIALOG') &&
        typeof el.getAttribute === 'function' &&
        el.getAttribute('open') !== null
      ) {
        return true;
      }
      const role =
        precomputedRole !== undefined
          ? precomputedRole
          : typeof el.getAttribute === 'function'
            ? el.getAttribute('role')
            : null;
      if (role === 'alertdialog') return true;
      return typeof el.getAttribute === 'function' && el.getAttribute('aria-modal') === 'true';
    }

    function isAnyDialogElement(el, precomputedTag, precomputedRole) {
      if (!el || el.nodeType !== 1) return false;
      const tag = precomputedTag !== undefined ? precomputedTag : getUpperTag(el);
      const role =
        precomputedRole !== undefined
          ? precomputedRole
          : typeof el.getAttribute === 'function'
            ? el.getAttribute('role')
            : null;
      if (isBlockingModalElement(el, tag, role)) return true;
      if (tag === 'MD-DIALOG' || tag === 'DIALOG') return true;
      return role === 'dialog' || role === 'alertdialog';
    }

    function isNonActionOverlayElement(el) {
      if (!el || el.nodeType !== 1) return false;
      const tag = getUpperTag(el);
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

    function isSemanticConfirmationCard(el) {
      if (!el || el.nodeType !== 1) return false;
      const cls = getClassStr(el);
      if (cls && (cls.includes('tool-confirmation-card') || cls.includes('confirmation-card'))) {
        return true;
      }
      if (typeof el.getAttribute === 'function') {
        const rawTestId = el.getAttribute('data-test-id');
        if (rawTestId) {
          const testId = rawTestId.toLowerCase();
          if (
            testId === 'confirmation-action-card' ||
            testId === 'confirmation-card' ||
            testId.includes('confirmation-action-card') ||
            testId.includes('tool-confirmation') ||
            testId.includes('approval-card')
          ) {
            return true;
          }
        }
        const rawCardStyle = el.getAttribute('data-card-style');
        if (rawCardStyle) {
          const cardStyle = rawCardStyle.toLowerCase();
          if (cardStyle.includes('approval') || cardStyle.includes('confirmation')) {
            return true;
          }
        }
      }
      return false;
    }

    function isDedicatedConfirmationCard(el) {
      if (!el || el.nodeType !== 1) return false;
      if (isSemanticConfirmationCard(el)) return true;
      const tag = getUpperTag(el);
      if (tag === 'MAT-CARD') return true;
      return getClassStr(el).includes('mat-mdc-card');
    }

    function isResponseTurnContainer(el) {
      if (!el || el.nodeType !== 1) return false;
      if (getUpperTag(el) === 'MODEL-RESPONSE') return true;
      return typeof el.getAttribute === 'function' && Boolean(el.getAttribute('data-message-id'));
    }

    function isMainChatWorkspace(el) {
      const tag = getUpperTag(el);
      if (tag === 'MAIN' || tag === 'CHAT-WINDOW' || tag === 'MODEL-RESPONSE') return true;
      if (typeof el.getAttribute === 'function') {
        const role = el.getAttribute('role');
        if (role === 'main' || role === 'log') return true;
        if (el.getAttribute('data-message-id')) return true;
        const rawTestId = el.getAttribute('data-test-id');
        if (rawTestId) {
          const testId = rawTestId.toLowerCase();
          if (
            testId.includes('chat') ||
            testId.includes('conversation') ||
            testId.includes('thread') ||
            testId.includes('agent') ||
            testId.includes('response') ||
            testId.includes('turn')
          ) {
            return true;
          }
        }
      }
      return getClassStr(el).includes('chat-container');
    }

    function findTopmostBlockingModal(root) {
      if (!root) return null;
      let topmost = null;
      let hasOverlayBackdrop = false;
      let lastOverlayDialog = null;

      walkShadowTree(root, (node) => {
        if (node.nodeType !== 1) return WALK_ACTIONS.CONTINUE;
        const tag = getUpperTag(node);
        if (isExcludedSubtreeNode(node, tag)) return WALK_ACTIONS.SKIP_SUBTREE;
        const cls = getClassStr(node);
        const role = typeof node.getAttribute === 'function' ? node.getAttribute('role') : null;

        if (
          cls &&
          cls.includes('cdk-overlay-backdrop') &&
          (cls.includes('cdk-overlay-backdrop-showing') || isElementVisibleAndEnabled(node))
        ) {
          hasOverlayBackdrop = true;
        }
        if (isBlockingModalElement(node, tag, role) && isElementVisibleAndEnabled(node)) {
          topmost = node;
        } else if (
          cls &&
          cls.includes('cdk-overlay-pane') &&
          isAnyDialogElement(node, tag, role) &&
          isElementVisibleAndEnabled(node)
        ) {
          lastOverlayDialog = node;
        }
        return WALK_ACTIONS.CONTINUE;
      });

      if (topmost) return topmost;
      if (hasOverlayBackdrop && lastOverlayDialog) return lastOverlayDialog;
      return null;
    }

    function isSafeControlSurface(container, { excludeMarkdownProse = false } = {}) {
      const text = extractFullTextDeep(container, { excludeCode: true, excludeMarkdownProse });
      if (text && hasDestructiveActionText(text)) return false;
      if (hasEditableTextInputsDeep(container)) return false;
      return true;
    }

    function isSafeActionContext(btn, matchInfo, pathname = '/app') {
      if (!btn || !matchInfo || !isEligibleChatRoute(pathname)) return false;

      if (findAncestorAcrossShadow(btn, isExcludedSubtreeNode)) return false;
      if (findAncestorAcrossShadow(btn, isNonActionOverlayElement)) return false;

      const semanticCard = findAncestorAcrossShadow(btn, isSemanticConfirmationCard);
      if (semanticCard && matchInfo.tier !== ACTION_TIERS.CONTINUE_STREAM) {
        const enclosingBlockingModal = findAncestorAcrossShadow(semanticCard, isBlockingModalElement);
        if (enclosingBlockingModal && !isSafeControlSurface(enclosingBlockingModal)) {
          return false;
        }
        return isSafeControlSurface(semanticCard);
      }

      const dialog = findAncestorAcrossShadow(btn, isAnyDialogElement);
      if (dialog) {
        if (matchInfo.tier === ACTION_TIERS.CONTINUE_STREAM) return false;
        return isSafeControlSurface(dialog);
      }

      const menu = findAncestorAcrossShadow(
        btn,
        (el) => typeof el.getAttribute === 'function' && el.getAttribute('role') === 'menu',
      );
      if (menu) {
        if (
          matchInfo.tier !== ACTION_TIERS.PERMISSION_ALLOW &&
          matchInfo.tier !== ACTION_TIERS.CUSTOM_ALLOW
        ) {
          return false;
        }
        if (!isSafeControlSurface(menu)) return false;
        const menuText = normalizeTypographicText(extractFullTextDeep(menu, { excludeCode: true }));
        return PERMISSION_MENU_CONTEXT_REGEX.test(menuText);
      }

      const overlayPane = findAncestorAcrossShadow(btn, (el) =>
        getClassStr(el).includes('cdk-overlay-pane'),
      );
      if (overlayPane) {
        const overlayCard = findAncestorAcrossShadow(btn, isDedicatedConfirmationCard);
        if (!overlayCard || matchInfo.tier === ACTION_TIERS.CONTINUE_STREAM) return false;
        return isSafeControlSurface(overlayCard);
      }

      if (!findAncestorAcrossShadow(btn, isMainChatWorkspace)) return false;

      const dedicatedCard = findAncestorAcrossShadow(btn, isDedicatedConfirmationCard);
      if (dedicatedCard) {
        return isSafeControlSurface(dedicatedCard);
      }

      const responseTurn = findAncestorAcrossShadow(btn, isResponseTurnContainer);
      if (responseTurn) {
        if (matchInfo.tier === ACTION_TIERS.CONTINUE_STREAM) {
          return !hasEditableTextInputsDeep(responseTurn);
        }
        return isSafeControlSurface(responseTurn, { excludeMarkdownProse: true });
      }

      return true;
    }

    function resolveActionGroupContainer(btn) {
      const group = findAncestorAcrossShadow(btn, (el) => {
        if (isDedicatedConfirmationCard(el)) return true;
        const tag = getUpperTag(el);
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

    function selectBestActions(
      root,
      policyConfig,
      tabState = null,
      nowMs = Date.now(),
      pageSnapshot = null,
    ) {
      const cfg =
        policyConfig?.approvalTier && typeof policyConfig.allowQuickYesChips === 'boolean'
          ? policyConfig
          : normalizePolicyConfig(policyConfig);
      const effectiveEnabled = computeEffectiveEnabled(
        cfg.globalEnabled,
        tabState?.tabEnabledOverride ?? null,
      );

      if (!effectiveEnabled || !root) return [];

      const pathname = tabState?.routePath ?? '/app';
      if (!isEligibleChatRoute(pathname)) return [];

      let candidates;
      if (pageSnapshot && Array.isArray(pageSnapshot.candidates)) {
        candidates = pageSnapshot.candidates;
      } else {
        const blockingModal = findTopmostBlockingModal(root);
        const scanRoot = blockingModal || root;
        candidates = collectCandidateButtonsFast(scanRoot);
      }

      const recentMutationAgeMs =
        tabState?.hasLiveSessionActivity && typeof tabState.lastDomMutationAt === 'number'
          ? Math.max(0, nowMs - tabState.lastDomMutationAt)
          : Infinity;
      const settlingFirstSeenMap = tabState?.settlingFirstSeenMap ?? null;

      const bestByGroup = new Map();
      let hasSettlingCandidate = false;

      for (let i = 0; i < candidates.length; i++) {
        const btn = candidates[i];
        if (tabState?.initialHistoricalNodes?.has(btn)) continue;

        const label = extractCleanButtonLabel(btn);
        if (!label) continue;

        const matchInfo = scoreActionLabel(label, cfg);
        if (!matchInfo) continue;

        if (isDisabledElement(btn) || !isElementVisibleAndEnabled(btn)) {
          if (
            !hasSettlingCandidate &&
            isCandidateTemporarilySettling(btn, {
              nowMs,
              recentMutationAgeMs,
              settlingFirstSeenMap,
            }) &&
            isSafeActionContext(btn, matchInfo, pathname)
          ) {
            hasSettlingCandidate = true;
          }
          continue;
        }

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
      let earliestCooldownExpiryMs = 0;
      for (const winner of bestByGroup.values()) {
        let lastClickedAt = tabState?.clickedCooldownMap?.get(winner.button);
        if (lastClickedAt === undefined && typeof winner.button?.getAttribute === 'function') {
          const rawAttr = winner.button.getAttribute(CLICKED_AT_ATTR);
          if (typeof rawAttr === 'string' && rawAttr.length > 0) {
            const parsed = Number(rawAttr);
            if (Number.isFinite(parsed)) {
              if (parsed <= nowMs) {
                lastClickedAt = parsed;
              } else if (parsed - nowMs <= cfg.elementCooldownMs) {
                lastClickedAt = nowMs;
              }
            }
          }
        }
        if (lastClickedAt !== undefined) {
            const elapsed = nowMs - lastClickedAt;
            if (elapsed < cfg.elementCooldownMs) {
              const expiresAt = lastClickedAt + cfg.elementCooldownMs;
              if (earliestCooldownExpiryMs === 0 || expiresAt < earliestCooldownExpiryMs) {
                earliestCooldownExpiryMs = expiresAt;
              }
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
        results.push(winner);
      }

      results.sort((a, b) => b.score - a.score);
      if (earliestCooldownExpiryMs > 0) {
        results.cooldownExpiresAtMs = earliestCooldownExpiryMs;
      }
      if (results.length === 0 && nextCooldownRemainingMs > 0) {
        results.cooldownRetryMs = nextCooldownRemainingMs;
      }
      if (hasSettlingCandidate) {
        results.settleRetryMs = SETTLE_RETRY_DELAY_MS;
      }
      return results;
    }

    return Object.freeze({ isBlockingModalElement, isAnyDialogElement, isSemanticConfirmationCard, findTopmostBlockingModal, isSafeActionContext, resolveActionGroupContainer, selectBestActions, detectQuotaOrFatalError, isEligibleChatRoute, normalizeTypographicText, scoreActionLabel });
  })();

  // --- src/content/circuit-breaker.mjs ---
  const __gwap_m5_circuit_breaker = (() => {
    const { ACTION_TIERS, BREAKER_STATES } = __gwap_m0_contracts;
    const { WALK_ACTIONS, extractFullTextDeep, getClassStr, getUpperTag, isElementVisibleAndEnabled, isExcludedSubtreeNode, walkShadowTree } = __gwap_m2_dom_walker;
    const { detectQuotaOrFatalError } = __gwap_m3_rules;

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

    function computeTextFingerprint(text) {
      const norm = String(text ?? '').replace(/\s+/g, ' ').trim();
      if (!norm) return '';

      let hash = 0x811c9dc5;
      for (let i = 0; i < norm.length; i++) {
        hash ^= norm.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193);
      }
      return (hash >>> 0).toString(16).padStart(8, '0');
    }

    function computeCanonicalFingerprint(text) {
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

    function isStreamingIndicatorPresent(root) {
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

    function findLatestResponseElement(root) {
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

    function extractLatestResponseSnapshot(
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

    function extractLatestResponseText(root, { excludeCode = false } = {}) {
      return extractLatestResponseSnapshot(root, { excludeCode }).tail;
    }

    function buildQuotaCandidateTextFromSnapshot(pageSnapshot) {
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

    function extractSystemQuotaCandidateText(root, { latestResponseEl = undefined } = {}) {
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

    function resetTabBreaker(tabState) {
      tabState.breakerState = BREAKER_STATES.CLOSED;
      tabState.breakerReason = '';
      tabState.consecutiveContinues = 0;
      tabState.lastResponseFingerprint = '';
      tabState.recentResponseFingerprints = [];
      tabState.lastResponseLength = 0;
      return tabState;
    }

    return Object.freeze({ computeTextFingerprint, computeCanonicalFingerprint, isStopOrStreamingElement, isStreamingIndicatorPresent, findLatestResponseElement, extractLatestResponseSnapshot, extractLatestResponseText, buildQuotaCandidateTextFromSnapshot, extractSystemQuotaCandidateText, recordResponseFingerprint, evaluateCandidateWithBreaker, resetTabBreaker });
  })();

  // --- src/shared/scan-context.mjs ---
  const __gwap_m6_scan_context = (() => {
    const { CANDIDATE_BUTTON_TAG_NAMES, getClassStr, getUpperTag, isButtonCandidateElement, isElementVisibleAndEnabled, isExcludedSubtreeNode } = __gwap_m2_dom_walker;
    const { isAnyDialogElement, isBlockingModalElement } = __gwap_m4_matcher;
    const { isStopOrStreamingElement } = __gwap_m5_circuit_breaker;

    const STREAMING_PRUNE_TAGS = new Set([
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

    // Subtree state bitflags propagated down the single-pass DFS stack:
    const FLAG_EXCLUDED_FOR_ACTIONS = 1; // Inside <input-area> (only scanned for Stop button)
    const FLAG_INSIDE_USER_QUERY = 2; // Inside <user-query> (excluded from latestResponseEl fallback)
    const FLAG_INSIDE_ALERT = 4; // Inside an already-captured alert banner (prevents nested alert duplication)
    const FLAG_INSIDE_MODEL_RESPONSE = 8; // Inside <model-response> (prevents nested elements overwriting enclosing turn)

    function isDescendantAcrossShadow(node, ancestor) {
      let cur = node;
      let depth = 0;
      while (cur && depth < 64) {
        if (cur === ancestor) return true;
        cur =
          cur.parentElement ||
          (cur.parentNode
            ? cur.parentNode.nodeType === 1
              ? cur.parentNode
              : cur.parentNode.host || null
            : null) ||
          (typeof cur.getRootNode === 'function' ? cur.getRootNode()?.host || null : null);
        depth += 1;
      }
      return false;
    }

    function collectPageScanSnapshot(root, onShadowRoot = null) {
      const snapshot = {
        isStreaming: false,
        blockingModal: null,
        candidates: [],
        alertNodes: [],
        latestResponseEl: null,
      };
      if (!root) return snapshot;

      let topmostModal = null;
      let hasOverlayBackdrop = false;
      let lastOverlayDialog = null;
      let lastModelResponse = null;
      let lastFallbackMsg = null;
      const allCandidates = [];

      const stackNodes = [root];
      const stackFlags = [0];

      while (stackNodes.length > 0) {
        const node = stackNodes.pop();
        const flags = stackFlags.pop();
        if (!node) continue;

        let nextFlags = flags;

        if (node.nodeType === 1) {
          const tag = getUpperTag(node);
          if (STREAMING_PRUNE_TAGS.has(tag) || node.id === 'gwap-hud-host') {
            continue;
          }

          if (!snapshot.isStreaming && isStopOrStreamingElement(node) && isElementVisibleAndEnabled(node)) {
            snapshot.isStreaming = true;
          }

          if ((nextFlags & FLAG_EXCLUDED_FOR_ACTIONS) === 0 && isExcludedSubtreeNode(node, tag)) {
            if (
              !snapshot.isStreaming &&
              (tag === 'INPUT-AREA' || getClassStr(node).includes('input-area-container'))
            ) {
              nextFlags |= FLAG_EXCLUDED_FOR_ACTIONS;
            } else {
              continue;
            }
          }

          if ((nextFlags & FLAG_EXCLUDED_FOR_ACTIONS) === 0) {
            const cls = getClassStr(node);
            const role = typeof node.getAttribute === 'function' ? node.getAttribute('role') : null;

            if (tag === 'USER-QUERY') {
              nextFlags |= FLAG_INSIDE_USER_QUERY;
            }

            if (
              cls &&
              cls.includes('cdk-overlay-backdrop') &&
              (cls.includes('cdk-overlay-backdrop-showing') || isElementVisibleAndEnabled(node))
            ) {
              hasOverlayBackdrop = true;
            }
            if (isBlockingModalElement(node, tag, role) && isElementVisibleAndEnabled(node)) {
              topmostModal = node;
            } else if (
              cls &&
              cls.includes('cdk-overlay-pane') &&
              isAnyDialogElement(node, tag, role) &&
              isElementVisibleAndEnabled(node)
            ) {
              lastOverlayDialog = node;
            }

            if (
              (nextFlags & FLAG_INSIDE_ALERT) === 0 &&
              (role === 'alert' ||
                tag === 'MAT-MDC-SNACK-BAR-CONTAINER' ||
                (cls &&
                  (cls.includes('error-banner') ||
                    cls.includes('quota-banner') ||
                    cls.includes('rate-limit'))))
            ) {
              if (isElementVisibleAndEnabled(node)) {
                snapshot.alertNodes.push(node);
                nextFlags |= FLAG_INSIDE_ALERT;
              }
            }

            if ((nextFlags & FLAG_INSIDE_USER_QUERY) === 0) {
              if (tag === 'MODEL-RESPONSE') {
                if ((nextFlags & FLAG_INSIDE_MODEL_RESPONSE) === 0) {
                  lastModelResponse = node;
                  nextFlags |= FLAG_INSIDE_MODEL_RESPONSE;
                }
              } else if (
                (nextFlags & FLAG_INSIDE_MODEL_RESPONSE) === 0 &&
                typeof node.getAttribute === 'function' &&
                node.getAttribute('data-message-id')
              ) {
                lastFallbackMsg = node;
              }
            }

            if (isButtonCandidateElement(node, tag, role, cls)) {
              allCandidates.push(node);
              if (CANDIDATE_BUTTON_TAG_NAMES.has(tag) && tag !== 'BUTTON') {
                if (node.shadowRoot && typeof onShadowRoot === 'function') {
                  onShadowRoot(node.shadowRoot);
                }
                continue;
              }
            }
          }

          if (node.shadowRoot) {
            if (typeof onShadowRoot === 'function') {
              onShadowRoot(node.shadowRoot);
            }
            stackNodes.push(node.shadowRoot);
            stackFlags.push(nextFlags);
          }
        }

        const children = node.childNodes || node.children;
        if (children && children.length > 0) {
          for (let i = children.length - 1; i >= 0; i--) {
            const child = children[i];
            if (child && (child.nodeType === 1 || child.nodeType === 11)) {
              stackNodes.push(child);
              stackFlags.push(nextFlags);
            }
          }
        }
      }

      const blockingModal = topmostModal || (hasOverlayBackdrop ? lastOverlayDialog : null);
      snapshot.blockingModal = blockingModal;
      snapshot.latestResponseEl = lastModelResponse || lastFallbackMsg;

      if (blockingModal) {
        for (let i = 0; i < allCandidates.length; i++) {
          if (isDescendantAcrossShadow(allCandidates[i], blockingModal)) {
            snapshot.candidates.push(allCandidates[i]);
          }
        }
      } else {
        snapshot.candidates = allCandidates;
      }

      return snapshot;
    }

    return Object.freeze({ collectPageScanSnapshot });
  })();

  // --- src/content/click-dispatcher.mjs ---
  const __gwap_m7_click_dispatcher = (() => {
    const { createTimerDriver } = __gwap_m1_chrome_bridge;
    const { isDisabledElement } = __gwap_m2_dom_walker;

    const POINTER_MOUSE_SEQUENCE = Object.freeze([
      { type: 'pointerdown', isPointer: true },
      { type: 'mousedown', isPointer: false },
      { type: 'pointerup', isPointer: true },
      { type: 'mouseup', isPointer: false },
    ]);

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

    function isTargetLiveAndEnabled(sourceButton, clickTarget) {
      if (!sourceButton || !clickTarget) return false;
      return !(
        sourceButton.isConnected === false ||
        isDisabledElement(sourceButton) ||
        clickTarget.isConnected === false ||
        isDisabledElement(clickTarget)
      );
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
        if (!isTargetLiveAndEnabled(sourceButton, clickTarget)) return;

        try {
          clickTarget.focus?.({ preventScroll: true });
        } catch {
          // ignore focus errors on detached/mock targets
        }
        const { clientX, clientY } = computeClickCenter(clickTarget);

        if (typeof clickTarget.dispatchEvent === 'function') {
          for (let i = 0; i < POINTER_MOUSE_SEQUENCE.length; i++) {
            const spec = POINTER_MOUSE_SEQUENCE[i];
            const evt = createSyntheticEvent(win, spec.type, {
              isPointer: spec.isPointer,
              clientX,
              clientY,
            });
            clickTarget.dispatchEvent(evt);
          }
        }

        // Re-check liveness in case a pointerdown/mouseup handler detached or disabled the button mid-sequence
        if (!isTargetLiveAndEnabled(sourceButton, clickTarget)) return;

        if (typeof clickTarget.click === 'function') {
          clickTarget.click();
        }

        onDispatched?.({ clickTarget, sourceButton });
      };

      const effectiveDelay = Number.isFinite(delayMs) && delayMs > 0 ? delayMs : 0;
      if (effectiveDelay === 0 && syncWhenZero) {
        executeClick();
        return null;
      }

      return createTimerDriver(timerApi).setTimer(executeClick, effectiveDelay);
    }

    return Object.freeze({ dispatchHumanClickSequence });
  })();

  // --- src/content/dom-observer.mjs ---
  const __gwap_m8_dom_observer = (() => {
    const { findAncestorAcrossShadow, getUpperTag, isButtonCandidateElement, isExcludedSubtreeNode } = __gwap_m2_dom_walker;
    const { isStopOrStreamingElement } = __gwap_m5_circuit_breaker;

    const OBSERVER_OPTIONS = {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['disabled', 'aria-disabled', 'hidden', 'class', 'style'],
    };

    const PURE_PROSE_LEAF_TAGS = new Set([
      'P',
      'SPAN',
      'STRONG',
      'EM',
      'B',
      'I',
      'CODE',
      'PRE',
      'BR',
      'HR',
      'LI',
    ]);

    function isExcludedOrHudTarget(node) {
      if (!node) return true;
      const el = node.nodeType === 1 ? node : node.parentElement || node.parentNode;
      if (!el) return false;
      return Boolean(findAncestorAcrossShadow(el, isExcludedSubtreeNode));
    }

    function containsUserQueryElement(node) {
      if (!node || node.nodeType !== 1) return false;
      if (getUpperTag(node) === 'USER-QUERY') return true;
      if (typeof node.querySelector === 'function') {
        try {
          return Boolean(node.querySelector('user-query'));
        } catch {
          return false;
        }
      }
      return false;
    }

    function isInsideInteractiveControl(node) {
      if (!node) return false;
      const el = node.nodeType === 1 ? node : node.parentElement || node.parentNode;
      if (!el) return false;
      return Boolean(findAncestorAcrossShadow(el, (anc) => isButtonCandidateElement(anc)));
    }

    function isPureProseElementAddition(el) {
      const tag = getUpperTag(el);
      if (!PURE_PROSE_LEAF_TAGS.has(tag) || el.shadowRoot) return false;
      if (isInsideInteractiveControl(el)) return false;
      if (typeof el.getAttribute === 'function' && el.getAttribute('role') !== null) {
        return false;
      }
      const children = el.childNodes;
      if (!children || children.length === 0) return true;
      for (let i = 0; i < children.length; i++) {
        if (children[i] && children[i].nodeType !== 3) return false;
      }
      return true;
    }

    function containsStopElement(node) {
      if (!node || node.nodeType !== 1) return false;
      if (isStopOrStreamingElement(node)) return true;
      const children = node.childNodes;
      if (!children) return false;
      for (let i = 0; i < children.length; i++) {
        if (containsStopElement(children[i])) return true;
      }
      return false;
    }

    function createDomMutationMonitor({
      window: win,
      observedShadowRoots,
      onContentMutation,
      onUserPromptSubmitted,
      onStopIndicatorRemoved,
    }) {
      let sharedObserver = null;
      let active = false;

      function ensureObserver() {
        if (sharedObserver) return sharedObserver;
        const ObserverCtor = win?.MutationObserver || globalThis.MutationObserver || null;
        if (!ObserverCtor) return null;
        sharedObserver = new ObserverCtor(handleMutations);
        return sharedObserver;
      }

      function observeTarget(target) {
        const obs = ensureObserver();
        if (!obs || !target) return null;
        try {
          obs.observe(target, OBSERVER_OPTIONS);
          return obs;
        } catch {
          return null;
        }
      }

      function observeShadowRoot(shadowRoot) {
        if (!active || !shadowRoot || observedShadowRoots.has(shadowRoot)) return false;
        observedShadowRoots.add(shadowRoot);
        observeTarget(shadowRoot);
        return true;
      }

      function attachShadowObservers(root) {
        if (!root) return 0;
        let newlyObserved = 0;
        const stack = [root];
        while (stack.length > 0) {
          const node = stack.pop();
          if (!node) continue;

          if (node.nodeType === 1) {
            const tag = getUpperTag(node);
            if (isExcludedSubtreeNode(node, tag)) continue;
            if (node.shadowRoot) {
              if (observeShadowRoot(node.shadowRoot)) {
                newlyObserved += 1;
              }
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
        return newlyObserved;
      }

      function handleMutations(mutations) {
        if (!active) return;
        let hasContentMutation = false;
        let hasStructuralOrControlMutation = false;
        let userSubmittedPrompt = false;
        let stopRemoved = false;

        if (Array.isArray(mutations)) {
          for (let i = 0; i < mutations.length; i++) {
            const m = mutations[i];
            if (!m) continue;

            const isAttrMutation = m.type === 'attributes';
            if (isAttrMutation && m.target?.nodeType === 1 && isStopOrStreamingElement(m.target)) {
              stopRemoved = true;
            }
            if (m.removedNodes && m.removedNodes.length > 0) {
              for (let r = 0; r < m.removedNodes.length; r++) {
                const rem = m.removedNodes[r];
                if (rem && rem.nodeType === 1) {
                  if (containsStopElement(rem)) {
                    stopRemoved = true;
                  } else if (!isExcludedOrHudTarget(m.target)) {
                    hasStructuralOrControlMutation = true;
                  }
                }
              }
            }

            if (m.addedNodes && m.addedNodes.length > 0) {
              let sawOnlyTextOrPureProse = true;
              for (let j = 0; j < m.addedNodes.length; j++) {
                const added = m.addedNodes[j];
                if (!added) continue;
                if (added.nodeType === 1) {
                  if (containsUserQueryElement(added)) {
                    userSubmittedPrompt = true;
                    sawOnlyTextOrPureProse = false;
                  }
                  if (!isExcludedOrHudTarget(added)) {
                    hasContentMutation = true;
                    if (!isPureProseElementAddition(added)) {
                      sawOnlyTextOrPureProse = false;
                      hasStructuralOrControlMutation = true;
                      attachShadowObservers(added);
                    }
                  }
                } else if (added.nodeType === 3 && !isExcludedOrHudTarget(m.target)) {
                  hasContentMutation = true;
                  if (isInsideInteractiveControl(m.target)) {
                    sawOnlyTextOrPureProse = false;
                    hasStructuralOrControlMutation = true;
                  }
                }
              }
              if (!sawOnlyTextOrPureProse && !isExcludedOrHudTarget(m.target)) {
                hasStructuralOrControlMutation = true;
              }
            } else if (m.type === 'characterData') {
              if (m.target && !isExcludedOrHudTarget(m.target)) {
                hasContentMutation = true;
                if (isInsideInteractiveControl(m.target)) {
                  hasStructuralOrControlMutation = true;
                }
              }
            } else if (m.target && !isExcludedOrHudTarget(m.target)) {
              hasContentMutation = true;
              if (isAttrMutation || !m.addedNodes || m.addedNodes.length === 0) {
                hasStructuralOrControlMutation = true;
              }
              if (m.target.nodeType === 1 && m.target.shadowRoot) {
                attachShadowObservers(m.target);
              }
            }
          }
        } else {
          hasContentMutation = true;
          hasStructuralOrControlMutation = true;
        }

        if (userSubmittedPrompt) {
          onUserPromptSubmitted?.();
        }
        if (hasContentMutation || userSubmittedPrompt) {
          onContentMutation?.({
            isStructural: hasStructuralOrControlMutation || userSubmittedPrompt,
          });
        } else if (stopRemoved) {
          onStopIndicatorRemoved?.();
        }
      }

      function start(rootBody) {
        active = true;
        if (rootBody) {
          observeTarget(rootBody);
          attachShadowObservers(rootBody);
        }
      }

      function stop() {
        active = false;
        if (sharedObserver) {
          try {
            sharedObserver.disconnect?.();
          } catch {
            // ignore
          }
          sharedObserver = null;
        }
      }

      return {
        start,
        stop,
        attachShadowObservers,
        observeShadowRoot,
      };
    }

    return Object.freeze({ createDomMutationMonitor });
  })();

  // --- src/content/keepalive-port.mjs ---
  const __gwap_m9_keepalive_port = (() => {
    const { MSG_TYPES, PORT_NAME_KEEPALIVE, PORT_ROTATE_INTERVAL_MS } = __gwap_m0_contracts;

    const PORT_RECONNECT_DELAY_MS = 60;
    const PORT_RETIRING_GRACE_MS = 1500;

    function createKeepaliveTransport({
      chrome,
      navigator: nav,
      now = () => (typeof globalThis.performance?.now === 'function' ? globalThis.performance.now() : Date.now()),
      setTimer,
      clearTimer,
      getReadyPayload,
      onInboundMessage,
      onContextInvalidated,
    }) {
      let active = false;
      let keepaliveDesired = false;
      let invalidated = false;
      let port = null;
      let portConnectedAt = 0;
      let lastRawNow = null;
      let lastPerfNow = null;
      let monotonicSkewOffset = 0;

      function readPerfNow() {
        return typeof globalThis.performance?.now === 'function' ? globalThis.performance.now() : null;
      }

      function monoNow() {
        const raw = Number(now());
        const safeRaw = Number.isFinite(raw) ? raw : 0;
        const perf = readPerfNow();
        if (lastRawNow !== null && safeRaw < lastRawNow) {
          const perfElapsed =
            perf !== null && lastPerfNow !== null && perf > lastPerfNow ? perf - lastPerfNow : 0;
          monotonicSkewOffset += lastRawNow - safeRaw + perfElapsed;
        }
        lastRawNow = safeRaw;
        if (perf !== null) lastPerfNow = perf;
        return safeRaw + monotonicSkewOffset;
      }
      let retiringPort = null;
      let retiringPortTimer = null;
      let isConnecting = false;
      let rotateTimer = null;
      let reconnectTimer = null;
      let webLockAcquired = false;
      let releaseWebLockFn = null;

      function isContextValid() {
        if (invalidated || !chrome?.runtime) return false;
        if ('id' in chrome.runtime) {
          try {
            return Boolean(chrome.runtime.id);
          } catch {
            return false;
          }
        }
        return true;
      }

      function markInvalidated() {
        if (invalidated) return;
        invalidated = true;
        stop();
        onContextInvalidated?.();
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
            // ignore closed port
          }
        }
      }

      function scheduleRotation() {
        clearTimer(rotateTimer);
        rotateTimer = null;
        if (!active || !keepaliveDesired || !port) return;
        rotateTimer = setTimer(() => {
          rotateTimer = null;
          if (active && keepaliveDesired) {
            connect();
          }
        }, PORT_ROTATE_INTERVAL_MS);
        rotateTimer?.unref?.();
      }

      function scheduleReconnect() {
        if (!active || port !== null || reconnectTimer !== null) return;
        if (!isContextValid()) {
          markInvalidated();
          return;
        }
        reconnectTimer = setTimer(() => {
          reconnectTimer = null;
          if (!isContextValid()) {
            markInvalidated();
            return;
          }
          if (active && !port) {
            connect();
          }
        }, PORT_RECONNECT_DELAY_MS);
      }

      function handleMessage(msg, sourcePort) {
        if (!msg || typeof msg !== 'object') return;
        const monoTs = monoNow();
        if (sourcePort && sourcePort !== port) {
          // Ignore stale buffered PINGs on retiringPort; allow non-PING in-flight commands (e.g. WAKE_TICK) through
          if (msg.type === MSG_TYPES.PING) return;
          onInboundMessage?.(msg);
          return;
        }
        if (retiringPort) {
          closeRetiringPort();
        }
        if (msg.type === MSG_TYPES.PING && active && !invalidated) {
          const rotateThreshold =
            typeof msg.rotateIntervalMs === 'number' && msg.rotateIntervalMs > 0
              ? msg.rotateIntervalMs
              : PORT_ROTATE_INTERVAL_MS;
          if (keepaliveDesired && portConnectedAt > 0 && monoTs - portConnectedAt >= rotateThreshold) {
            connect();
          } else {
            send({ type: MSG_TYPES.PONG, ts: now() });
          }
        }
        onInboundMessage?.(msg);
      }

      function send(msg) {
        if (!isContextValid()) {
          markInvalidated();
          return false;
        }
        if (!port && active && !isConnecting) {
          connect();
        }
        if (!port || typeof port.postMessage !== 'function') return false;
        try {
          port.postMessage(msg);
          return true;
        } catch (err) {
          port = null;
          portConnectedAt = 0;
          if (!isContextValid() || String(err?.message || '').includes('context invalidated')) {
            markInvalidated();
          }
          return false;
        }
      }

      function connect() {
        if (isConnecting) return;
        if (!isContextValid()) {
          markInvalidated();
          return;
        }
        clearTimer(rotateTimer);
        rotateTimer = null;
        clearTimer(reconnectTimer);
        reconnectTimer = null;

        const prevPort = port;
        if (!chrome?.runtime || typeof chrome.runtime.connect !== 'function') {
          disconnectPort();
          return;
        }

        isConnecting = true;
        try {
          const nextPort = chrome.runtime.connect({ name: PORT_NAME_KEEPALIVE });
          if (!nextPort) {
            isConnecting = false;
            return;
          }
          port = nextPort;
          portConnectedAt = monoNow();

          // Connect-before-retire prevents Mojo IPC CloseMessagePort racing ahead of OpenChannelToExtension
          if (prevPort && prevPort !== nextPort) {
            closeRetiringPort();
            retiringPort = prevPort;
            retiringPortTimer = setTimer(closeRetiringPort, PORT_RETIRING_GRACE_MS);
          }

          port.onMessage?.addListener?.((msg) => handleMessage(msg, nextPort));
          port.onDisconnect?.addListener?.(() => {
            if (port === nextPort) {
              const livedMs = portConnectedAt > 0 ? Math.max(0, monoNow() - portConnectedAt) : 0;
              port = null;
              portConnectedAt = 0;
              if (!isContextValid()) {
                markInvalidated();
                return;
              }
              if (active) {
                if (livedMs >= 1000 && typeof queueMicrotask === 'function') {
                  queueMicrotask(() => {
                    if (!isContextValid()) {
                      markInvalidated();
                      return;
                    }
                    if (active && !port && reconnectTimer === null) {
                      connect();
                    }
                  });
                } else {
                  scheduleReconnect();
                }
              }
            }
          });
          isConnecting = false;

          if (typeof getReadyPayload === 'function') {
            send({ type: MSG_TYPES.TAB_READY, payload: getReadyPayload() });
          }
          send({ type: MSG_TYPES.PING });
          scheduleRotation();
        } catch (err) {
          isConnecting = false;
          port = null;
          portConnectedAt = 0;
          if (!isContextValid() || String(err?.message || '').includes('context invalidated')) {
            markInvalidated();
            return;
          }
          if (active) {
            scheduleReconnect();
          }
        }
      }

      function disconnectPort() {
        clearTimer(rotateTimer);
        rotateTimer = null;
        clearTimer(reconnectTimer);
        reconnectTimer = null;
        closeRetiringPort();
        if (port) {
          const toClose = port;
          port = null;
          portConnectedAt = 0;
          try {
            toClose.disconnect?.();
          } catch {
            // ignore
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

      async function acquireWebLock(lockName) {
        if (webLockAcquired || !keepaliveDesired) return;
        if (!nav?.locks || typeof nav.locks.request !== 'function') return;
        webLockAcquired = true;
        try {
          await nav.locks.request(
            lockName,
            () =>
              new Promise((resolve) => {
                releaseWebLockFn = resolve;
                if (!keepaliveDesired) {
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

      function setKeepaliveDesired(desired, sessionId) {
        keepaliveDesired = Boolean(desired) && active && !invalidated;
        if (keepaliveDesired) {
          void acquireWebLock(`gwap-keepalive-${sessionId}`);
          if (port && rotateTimer === null) {
            scheduleRotation();
          }
        } else {
          releaseWebLock();
          clearTimer(rotateTimer);
          rotateTimer = null;
        }
      }

      function start(sessionId, desiredKeepalive) {
        if (active || invalidated) return;
        active = true;
        setKeepaliveDesired(desiredKeepalive, sessionId);
        connect();
      }

      function stop() {
        if (!active) return;
        active = false;
        keepaliveDesired = false;
        releaseWebLock();
        disconnectPort();
      }

      function ensureConnected() {
        if (!isContextValid()) {
          markInvalidated();
          return false;
        }
        if (!port && active && !isConnecting) {
          connect();
        }
        return true;
      }

      return {
        start,
        stop,
        send,
        ensureConnected,
        isContextValid,
        setKeepaliveDesired,
      };
    }

    return Object.freeze({ createKeepaliveTransport });
  })();

  // --- src/content/engine.mjs ---
  const __gwap_m10_engine = (() => {
    const { ACTION_TIERS, BREAKER_STATES, CLICKED_AT_ATTR, MSG_TYPES, RAF_WAKE_EVENT, computeEffectiveEnabled, createTabSessionState, normalizePolicyConfig, normalizeTabOverride } = __gwap_m0_contracts;
    const { createTimerDriver } = __gwap_m1_chrome_bridge;
    const { collectCandidateButtonsFast, extractCleanButtonLabel, findAncestorAcrossShadow, isElementVisibleAndEnabled } = __gwap_m2_dom_walker;
    const { findTopmostBlockingModal, isBlockingModalElement, isEligibleChatRoute, isSafeActionContext, scoreActionLabel, selectBestActions } = __gwap_m4_matcher;
    const { collectPageScanSnapshot } = __gwap_m6_scan_context;
    const { evaluateCandidateWithBreaker, recordResponseFingerprint, resetTabBreaker } = __gwap_m5_circuit_breaker;
    const { dispatchHumanClickSequence } = __gwap_m7_click_dispatcher;
    const { createDomMutationMonitor } = __gwap_m8_dom_observer;
    const { createKeepaliveTransport } = __gwap_m9_keepalive_port;

    const DEBOUNCE_MS = 120;
    const APPROVAL_TIER_ORDER = ['always', 'session', 'once'];

    function createContentAutoPilot(env = {}) {
      const {
        document: doc = globalThis.document,
        window: win = globalThis.window,
        chrome = globalThis.chrome,
        navigator: nav = globalThis.navigator,
        location = win?.location || globalThis.location,
        timerApi = globalThis,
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
      let hasPendingDeferredScan = false;
      let pendingCooldownExpiresAtMs = 0;
      let needsHistoricalCapture = false;
      let domGeneration = 1;
      let lastScannedGeneration = 0;
      let lastHiddenScheduleSentAt = -Infinity;
      let hasArmedHiddenMutationTick = false;
      let lastEmittedSignature = '';
      let postWakeMicrotaskInFlight = false;
      let postWakeBaselineGen = 0;
      const pendingClickTimers = new Set();

      function schedulePostWakeMicrotaskScan() {
        if (doc?.hidden !== true) return;
        postWakeBaselineGen = domGeneration;
        if (postWakeMicrotaskInFlight) return;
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
          if (domGeneration !== postWakeBaselineGen) {
            postWakeBaselineGen = domGeneration;
            scanNow();
            postWakeBaselineGen = domGeneration;
          }
          if (hop < 8 && started && !contextInvalidated && doc?.hidden === true) {
            enqueue(stepCheck);
          } else {
            postWakeMicrotaskInFlight = false;
          }
        };
        enqueue(stepCheck);
      }

      function markDirty() {
        domGeneration += 1;
      }

      function isEffectiveEnabled() {
        return computeEffectiveEnabled(policy.globalEnabled, tabState.tabEnabledOverride);
      }

      function shouldHoldKeepalive() {
        return (
          started &&
          !contextInvalidated &&
          isEffectiveEnabled() &&
          tabState.breakerState === BREAKER_STATES.CLOSED &&
          isEligibleChatRoute(tabState.routePath)
        );
      }

      function shouldScanOnWakePulse() {
        const cooldownExpired =
          pendingCooldownExpiresAtMs > 0 && getNow() >= pendingCooldownExpiresAtMs;
        return (
          hasPendingDeferredScan ||
          cooldownExpired ||
          tabState.isStreamingActive ||
          domGeneration !== lastScannedGeneration ||
          (location?.pathname || tabState.routePath) !== tabState.routePath
        );
      }

      function cancelPendingActionTimers() {
        clearTimer(debounceTimer);
        debounceTimer = null;
        clearTimer(deferTimer);
        deferTimer = null;
        hasPendingDeferredScan = false;
        hasArmedHiddenMutationTick = false;
        pendingCooldownExpiresAtMs = 0;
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
          breakerState:
            tabState.breakerState !== BREAKER_STATES.CLOSED
              ? tabState.breakerState
              : tabState.subframeBreakerState || BREAKER_STATES.CLOSED,
          breakerReason:
            tabState.breakerState !== BREAKER_STATES.CLOSED
              ? tabState.breakerReason
              : tabState.subframeBreakerReason || '',
          localBreakerState: tabState.breakerState,
          localBreakerReason: tabState.breakerReason,
          approvedCount: tabState.approvedCount,
          displayApprovedCount: tabState.approvedCount + (tabState.subframeApprovedCount || 0),
          consecutiveContinues: tabState.consecutiveContinues,
          lastActionLabel: tabState.lastActionLabel,
          lastDomMutationAt: tabState.lastDomMutationAt,
          isStreamingActive: tabState.isStreamingActive,
          isHidden: doc?.hidden === true,
        };
        if (typeof doc?.title === 'string' && doc.title.length > 0) {
          snap.title = doc.title;
        }
        if (typeof location?.href === 'string' && location.href.length > 0) {
          snap.url = location.href;
        }
        return snap;
      }

      const pulseHiddenRaf = () => {
        if (doc?.hidden === true && typeof doc.dispatchEvent === 'function') {
          const EventCtor = typeof win?.Event === 'function' ? win.Event : globalThis.Event;
          const evt = typeof EventCtor === 'function' ? new EventCtor(RAF_WAKE_EVENT) : { type: RAF_WAKE_EVENT };
          try {
            doc.dispatchEvent(evt);
          } catch {
            // ignore synthetic doc mocks without EventTarget
          }
          schedulePostWakeMicrotaskScan();
        }
      };

      const transport = createKeepaliveTransport({
        chrome,
        navigator: nav,
        ...(typeof timerApi?.now === 'function' ? { now: getNow } : {}),
        setTimer,
        clearTimer,
        getReadyPayload: getStateSnapshot,
        onInboundMessage: (msg) => {
          if (msg.type === MSG_TYPES.WAKE_TICK) {
            if (msg.reason === 'hidden_mutation') {
              hasArmedHiddenMutationTick = false;
            }
            pulseHiddenRaf();
            if (shouldScanOnWakePulse()) {
              scanNow();
              postWakeBaselineGen = domGeneration;
            }
          } else if (msg.type === MSG_TYPES.PING) {
            pulseHiddenRaf();
            if (doc?.hidden === true || shouldScanOnWakePulse()) {
              scanNow();
              postWakeBaselineGen = domGeneration;
            }
          } else if (msg.type === MSG_TYPES.RESET_TAB_BREAKER) {
            resetBreaker();
          } else if (msg.type === MSG_TYPES.SET_TAB_OVERRIDE) {
            setTabOverride(typeof msg.enabled === 'boolean' ? msg.enabled : null);
          } else if (msg.type === MSG_TYPES.SYNC_APPROVED_COUNT) {
            let changed = false;
            const nextSubCount =
              typeof msg.subframeApprovedCount === 'number' && Number.isFinite(msg.subframeApprovedCount)
                ? Math.max(0, Math.floor(msg.subframeApprovedCount))
                : Math.max(0, Math.floor((Number(msg.approvedCount) || 0) - tabState.approvedCount));
            if (nextSubCount !== tabState.subframeApprovedCount) {
              tabState.subframeApprovedCount = nextSubCount;
              changed = true;
            }
            if (typeof msg.subframeBreakerState === 'string' && msg.subframeBreakerState.length > 0) {
              if (msg.subframeBreakerState !== tabState.subframeBreakerState) {
                tabState.subframeBreakerState = msg.subframeBreakerState;
                tabState.subframeBreakerReason =
                  typeof msg.subframeBreakerReason === 'string' ? msg.subframeBreakerReason : '';
                changed = true;
              }
            }
            if (changed) {
              onStateChange?.(getStateSnapshot());
            }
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
        observedShadowRoots: tabState.observedShadowRoots,
        onUserPromptSubmitted: () => notifyUserPromptSubmitted(),
        onStopIndicatorRemoved: () => {
          markDirty();
          scheduleDebouncedScan();
        },
        onContentMutation: ({ isStructural = true } = {}) => {
          tabState.lastDomMutationAt = getNow();
          tabState.hasLiveSessionActivity = true;
          markDirty();

          if (location?.pathname && location.pathname !== tabState.routePath) {
            handleRouteTransition(location.pathname);
          }

          if (!isStructural && !hasPendingDeferredScan) {
            return;
          }
          scheduleDebouncedScan();
        },
      });

      function emitState({ force = false } = {}) {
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
        transport.send({ type: MSG_TYPES.TAB_TELEMETRY, payload: snap });
      }

      function syncKeepaliveState() {
        transport.setKeepaliveDesired(shouldHoldKeepalive(), tabState.sessionId);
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
        markDirty();
        tabState.routePath = cleanNext;
        tabState.consecutiveContinues = 0;
        tabState.lastResponseFingerprint = '';
        tabState.recentResponseFingerprints = [];
        tabState.lastResponseLength = 0;
        tabState.isStreamingActive = false;
        tabState.hasLiveSessionActivity = false;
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
        syncKeepaliveState();
        emitState({ force: true });
      }

      function scheduleDebouncedScan() {
        if (!started || !isEffectiveEnabled()) return;

        const now = getNow();
        if (
          doc?.hidden === true &&
          (!hasArmedHiddenMutationTick || now - lastHiddenScheduleSentAt >= DEBOUNCE_MS)
        ) {
          lastHiddenScheduleSentAt = now;
          hasArmedHiddenMutationTick = true;
          transport.send({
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

      function scheduleDeferTick(delayMs, reason) {
        hasPendingDeferredScan = true;
        const safeDelay =
          Number.isFinite(delayMs) && delayMs > 0 ? Math.round(delayMs) : policy.settleWindowMs;
        transport.send({
          type: MSG_TYPES.SCHEDULE_TICK,
          delayMs: safeDelay,
          sessionId: tabState.sessionId,
          reason,
        });

        clearTimer(deferTimer);
        deferTimer = setTimer(() => {
          deferTimer = null;
          if (started) scanNow();
        }, safeDelay);
      }

      function scanNow() {
        if (doc?.hidden === true) {
          clearTimer(debounceTimer);
          debounceTimer = null;
        }
        clearTimer(deferTimer);
        deferTimer = null;
        hasPendingDeferredScan = false;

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
        if (!root) {
          return { executed: 0, deferred: 0, tripped: false, blocked: false, actionsCount: 0 };
        }

        const scanStartGen = domGeneration;
        const pageSnapshot = collectPageScanSnapshot(root, domMonitor.observeShadowRoot);

        if (needsHistoricalCapture) {
          needsHistoricalCapture = false;
          const bootCandidates = pageSnapshot.blockingModal
            ? collectCandidateButtonsFast(root)
            : pageSnapshot.candidates;
          markHistoricalContinueChips(bootCandidates);
        }

        tabState.isStreamingActive = pageSnapshot.isStreaming;
        if (pageSnapshot.isStreaming) {
          tabState.hasLiveSessionActivity = true;
        }

        const nowMs = getNow();
        const actions = selectBestActions(root, policy, tabState, nowMs, pageSnapshot);
        pendingCooldownExpiresAtMs = Number(actions.cooldownExpiresAtMs) || 0;

        const cooldownRetryMs = Number(actions.cooldownRetryMs) || 0;
        const settleRetryMs = Number(actions.settleRetryMs) || 0;
        if (actions.length === 0 && (cooldownRetryMs > 0 || settleRetryMs > 0)) {
          if (cooldownRetryMs > 0) {
            scheduleDeferTick(cooldownRetryMs, 'cooldown_wait');
            lastScannedGeneration = scanStartGen;
          } else {
            scheduleDeferTick(settleRetryMs, 'animation_settle');
          }
          return { executed: 0, deferred: 1, tripped: false, blocked: false, actionsCount: 0 };
        }

        const hadBlockingModalAtStart = Boolean(pageSnapshot.blockingModal);
        let executed = 0;
        let deferred = 0;
        let tripped = false;

        for (let i = 0; i < actions.length; i++) {
          if (executed > 0 && !hadBlockingModalAtStart && Boolean(findTopmostBlockingModal(root))) {
            break;
          }

          const candidate = actions[i];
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
            syncKeepaliveState();
            emitState({ force: true });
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
            const clickedAt = getNow();
            tabState.clickedCooldownMap.set(candidate.button, clickedAt);
            pendingCooldownExpiresAtMs = clickedAt + policy.elementCooldownMs;
            markDirty();
            executed += 1;

            const isHiddenTab = doc?.hidden === true;
            const candidateInsideModal = Boolean(
              findAncestorAcrossShadow(candidate.button, isBlockingModalElement),
            );
            let handle = null;
            handle = dispatchHumanClickSequence(candidate.clickTarget, candidate.button, {
              delayMs: isHiddenTab ? 0 : policy.clickDelayMs,
              syncWhenZero: isHiddenTab,
              shouldAbort: () => {
                if (handle !== null) pendingClickTimers.delete(handle);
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
                if (handle !== null) pendingClickTimers.delete(handle);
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
                emitState({ force: true });
              },
            });
            if (handle !== null) {
              pendingClickTimers.add(handle);
            }

            if (candidate.tier !== ACTION_TIERS.CONTINUE_STREAM && actions.length > 1) {
              if (actions[i + 1]?.tier === ACTION_TIERS.CONTINUE_STREAM) {
                break;
              }
            }
          }
        }

        if (!tripped && !hasPendingDeferredScan && settleRetryMs > 0) {
          deferred += 1;
          scheduleDeferTick(settleRetryMs, 'animation_settle');
        }

        if (executed === 0 && deferred === 0) {
          lastScannedGeneration = scanStartGen;
        }

        return { executed, deferred, tripped, blocked: false, actionsCount: actions.length };
      }

      function start() {
        if (started || contextInvalidated) return;
        started = true;
        tabState.routePath = location?.pathname || tabState.routePath;
        markDirty();

        if (!isEffectiveEnabled() && doc?.body) {
          markHistoricalContinueChips(collectCandidateButtonsFast(doc.body));
          needsHistoricalCapture = false;
        } else {
          needsHistoricalCapture = true;
        }

        transport.start(tabState.sessionId, shouldHoldKeepalive());
        domMonitor.start(doc?.body);
        emitState({ force: true });
        scanNow();
      }

      function stop() {
        if (!started) return;
        started = false;
        cancelPendingActionTimers();
        domMonitor.stop();
        tabState.observedShadowRoots = new WeakSet();
        transport.stop();
      }

      function updatePolicy(nextPolicy) {
        policy = normalizePolicyConfig(nextPolicy);
        markDirty();
        if (!isEffectiveEnabled()) {
          cancelPendingActionTimers();
        }
        syncKeepaliveState();
        emitState({ force: true });
        if (started && isEffectiveEnabled()) scanNow();
      }

      function setTabOverride(enabledOrNull) {
        tabState.tabEnabledOverride = normalizeTabOverride(enabledOrNull, policy.globalEnabled);
        markDirty();
        if (!isEffectiveEnabled()) {
          cancelPendingActionTimers();
        }
        syncKeepaliveState();
        emitState({ force: true });
        if (started && isEffectiveEnabled()) scanNow();
      }

      function cycleApprovalTier() {
        const idx = APPROVAL_TIER_ORDER.indexOf(policy.approvalTier);
        const nextTier = APPROVAL_TIER_ORDER[(idx + 1) % APPROVAL_TIER_ORDER.length];
        policy = normalizePolicyConfig({ ...policy, approvalTier: nextTier });
        markDirty();
        emitState({ force: true });
        return nextTier;
      }

      function resetBreaker() {
        resetTabBreaker(tabState);
        tabState.subframeBreakerState = BREAKER_STATES.CLOSED;
        tabState.subframeBreakerReason = '';
        markDirty();
        syncKeepaliveState();
        emitState({ force: true });
        if (started && isEffectiveEnabled()) scanNow();
      }

      function notifyUserPromptSubmitted() {
        markDirty();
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
        syncKeepaliveState();
        emitState({ force: true });
      }

      function notifyShadowRootAttached() {
        if (!started || contextInvalidated) return;
        const newlyObserved = domMonitor.attachShadowObservers(doc?.body);
        if (newlyObserved === 0) return;
        tabState.hasLiveSessionActivity = true;
        markDirty();
        scheduleDebouncedScan();
      }

      function notifyVisibilityOrResume() {
        if (!started || contextInvalidated) return;
        if (!transport.ensureConnected() && contextInvalidated) return;
        if (location?.pathname && location.pathname !== tabState.routePath) {
          handleRouteTransition(location.pathname);
        } else {
          emitState({ force: true });
        }
        if (doc?.hidden !== true && isEffectiveEnabled()) {
          markDirty();
          scanNow();
        }
      }

      function handleRuntimeMessage(msg, _sender, sendResponse) {
        if (!msg || typeof msg !== 'object') return false;
        if (msg.type === MSG_TYPES.PING) {
          transport.ensureConnected();
          if (started) {
            pulseHiddenRaf();
            if (doc?.hidden === true || shouldScanOnWakePulse()) {
              scanNow();
            }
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
        notifyShadowRootAttached,
        notifyVisibilityOrResume,
        notifyRouteChanged: handleRouteTransition,
        handleRuntimeMessage,
        getStateSnapshot,
      };
    }

    return Object.freeze({ createContentAutoPilot });
  })();

  // --- src/content/hud.mjs ---
  const __gwap_m11_hud = (() => {
    const { BREAKER_STATES } = __gwap_m0_contracts;
    const { isEligibleChatRoute } = __gwap_m3_rules;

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
      const rawCount =
        state.displayApprovedCount !== undefined ? state.displayApprovedCount : state.approvedCount;
      const count = Number.isFinite(Number(rawCount)) ? Number(rawCount) : 0;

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

      if (typeof state.routePath === 'string' && state.routePath.length > 0 && !isEligibleChatRoute(state.routePath)) {
        return {
          visualState: 'paused',
          label: count > 0 ? `非对话页 · ${count}` : '非对话页',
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
    const { MSG_TYPES, SHADOW_ATTACHED_EVENT, STORAGE_KEY_POLICY, generateRuntimeId, normalizePolicyConfig } = __gwap_m0_contracts;
    const { readPolicyStorage, sendRuntimeRpc, writePolicyStorage } = __gwap_m1_chrome_bridge;
    const { createContentAutoPilot } = __gwap_m10_engine;
    const { createInPageHud } = __gwap_m11_hud;

    function readHotReloadHandoverState(doc) {
      const ds = doc?.documentElement?.dataset;
      if (!ds) return { tabEnabledOverride: null, approvedCount: 0 };

      const rawOverride = ds.gwapTabOverride;
      const tabEnabledOverride =
        rawOverride === 'false' ? false : rawOverride === 'true' ? true : null;

      const rawCount = ds.gwapApprovedCount;
      const parsedCount =
        typeof rawCount === 'string' && /^\d+$/.test(rawCount)
          ? Number.parseInt(rawCount, 10)
          : 0;
      const approvedCount =
        Number.isInteger(parsedCount) && parsedCount >= 0 && parsedCount <= 1_000_000
          ? parsedCount
          : 0;

      return { tabEnabledOverride, approvedCount };
    }

    function bootContentScript(globalEnv = globalThis) {
      const { window: win, document: doc, chrome, navigator: nav, location } = globalEnv;
      if (!win || !doc || !chrome?.runtime?.id) {
        return null;
      }

      // Idempotency guard so chrome.scripting.executeScript never double-mounts in the same Isolated World
      if (win.__GWAP_BOOTED__) {
        return win.__GWAP_BOOTED__;
      }

      const isTopFrame = (() => {
        try {
          return !win.top || win === win.top;
        } catch {
          return false;
        }
      })();

      if (!isTopFrame) {
        const proto = (location || win.location)?.protocol;
        if (
          typeof proto === 'string' &&
          proto !== 'https:' &&
          proto !== 'http:' &&
          proto !== 'about:' &&
          proto !== 'blob:'
        ) {
          return null;
        }
      }

      const initialTabState = readHotReloadHandoverState(doc);
      const instanceOwnerToken = generateRuntimeId('owner');
      let engine = null;
      let hud = null;
      let destroyed = false;
      let currentPolicy = normalizePolicyConfig();
      let pendingPolicyFromEvent = null;
      let lastPathname = location?.pathname || '/app';

      const claimMainWorldOwnership = () => {
        const rootEl = doc?.documentElement;
        if (!rootEl?.dataset) return;
        rootEl.dataset.gwapOwner = instanceOwnerToken;
      };

      const syncMainWorldEnableHint = (
        active,
        { releaseOwnership = false, snapshot = null } = {},
      ) => {
        const rootEl = doc?.documentElement;
        if (!rootEl?.dataset) return;
        if (rootEl.dataset.gwapOwner && rootEl.dataset.gwapOwner !== instanceOwnerToken) {
          return;
        }
        if (releaseOwnership) {
          delete rootEl.dataset.gwapOwner;
          rootEl.dataset.gwapActive = '0';
          return;
        }
        rootEl.dataset.gwapOwner = instanceOwnerToken;
        rootEl.dataset.gwapActive = active ? '1' : '0';
        if (snapshot && typeof snapshot === 'object') {
          if ('tabEnabledOverride' in snapshot) {
            if (snapshot.tabEnabledOverride === false) {
              rootEl.dataset.gwapTabOverride = 'false';
            } else if (snapshot.tabEnabledOverride === true) {
              rootEl.dataset.gwapTabOverride = 'true';
            } else {
              delete rootEl.dataset.gwapTabOverride;
            }
          }
          if (typeof snapshot.approvedCount === 'number' && Number.isFinite(snapshot.approvedCount)) {
            rootEl.dataset.gwapApprovedCount = String(Math.max(0, Math.floor(snapshot.approvedCount)));
          }
        }
      };

      // Claim ownership token synchronously on boot without flipping gwapActive='1' before storage hydration,
      // preventing stale teardown() clobbers on hot-reload while respecting persisted globalEnabled=false.
      claimMainWorldOwnership();

      const syncHudFromEngine = () => {
        if (destroyed || !engine) return;
        const snap = engine.getStateSnapshot();
        syncMainWorldEnableHint(snap.effectiveEnabled !== false, { snapshot: snap });
        hud?.update({ ...snap, showInPageHud: currentPolicy.showInPageHud });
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

      const handleVisibilityOrResume = () => {
        if (destroyed || !engine) return;
        engine.notifyVisibilityOrResume();
      };

      const handleShadowAttached = () => {
        if (destroyed || !engine) return;
        engine.notifyShadowRootAttached();
      };

      const onStorageChanged = (changes, areaName) => {
        if (destroyed || areaName !== 'local' || !changes?.[STORAGE_KEY_POLICY]) return;
        currentPolicy = normalizePolicyConfig(changes[STORAGE_KEY_POLICY].newValue);
        if (!engine) {
          pendingPolicyFromEvent = currentPolicy;
          return;
        }
        engine.updatePolicy(currentPolicy);
        syncHudFromEngine();
      };

      const onRuntimeMessage = (msg, sender, sendResponse) => {
        if (destroyed || !engine) return false;
        // Prevent child about:blank / subframes from hijacking tab-level PING responses and clobbering top-frame telemetry
        if (!isTopFrame && msg?.type === MSG_TYPES.PING) {
          engine.notifyVisibilityOrResume();
          return false;
        }
        return engine.handleRuntimeMessage(msg, sender, sendResponse);
      };

      const teardown = () => {
        if (destroyed) return;
        destroyed = true;
        syncMainWorldEnableHint(false, { releaseOwnership: true });
        engine?.stop();
        hud?.destroy();
        doc.removeEventListener?.('visibilitychange', handleVisibilityOrResume);
        doc.removeEventListener?.(SHADOW_ATTACHED_EVENT, handleShadowAttached);
        win.removeEventListener?.('pageshow', handleVisibilityOrResume);
        win.removeEventListener?.('popstate', handleRouteCheck);
        win.navigation?.removeEventListener?.('navigatesuccess', handleRouteCheck);
        chrome?.storage?.onChanged?.removeListener?.(onStorageChanged);
        chrome?.runtime?.onMessage?.removeListener?.(onRuntimeMessage);
        if (win.__GWAP_BOOTED__ === instance) {
          delete win.__GWAP_BOOTED__;
        }
      };

      hud = isTopFrame ? createInPageHud({
        document: doc,
        window: win,
        onToggleEnabled: () => {
          if (!engine) return;
          const snap = engine.getStateSnapshot();
          if (!currentPolicy.globalEnabled && !snap.effectiveEnabled) {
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
          if (!engine) return;
          const snap = engine.getStateSnapshot();
          engine.resetBreaker();
          void sendRuntimeRpc(chrome, {
            type: MSG_TYPES.RESET_TAB_BREAKER,
            sessionId: snap.sessionId,
          });
        },
      }) : null;

      const startWithPolicy = (resolvedPolicy) => {
        if (engine || destroyed) return;
        currentPolicy = normalizePolicyConfig(resolvedPolicy);
        hud?.mount();
        engine = createContentAutoPilot({
          document: doc,
          window: win,
          chrome,
          navigator: nav,
          location: location || win.location,
          initialPolicy: currentPolicy,
          initialTabState,
          onStateChange: (snap) => {
            if (!destroyed) {
              syncMainWorldEnableHint(snap.effectiveEnabled !== false, { snapshot: snap });
              hud?.update({ ...snap, showInPageHud: currentPolicy.showInPageHud });
            }
          },
          onContextInvalidated: teardown,
        });
        engine.start();
        syncHudFromEngine();
      };

      void (async () => {
        const storedPolicy = await readPolicyStorage(chrome);
        startWithPolicy(pendingPolicyFromEvent ?? storedPolicy);
      })();

      chrome?.storage?.onChanged?.addListener?.(onStorageChanged);
      chrome?.runtime?.onMessage?.addListener?.(onRuntimeMessage);
      doc.addEventListener?.('visibilitychange', handleVisibilityOrResume);
      doc.addEventListener?.(SHADOW_ATTACHED_EVENT, handleShadowAttached);
      win.addEventListener?.('pageshow', handleVisibilityOrResume);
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
