// --- src/shared/contracts.mjs ---
const __mod_1 = (() => {
  const STORAGE_KEY_POLICY = 'gwap_policy_config_v1';
  const PORT_NAME_KEEPALIVE = 'gwap_keepalive_port_v1';
  const PORT_ROTATE_INTERVAL_MS = 240_000;
  const SW_HEARTBEAT_ALARM_NAME = 'gwap_sw_heartbeat_v1';
  const SW_HEARTBEAT_PERIOD_MINUTES = 0.5;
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
    WAKE_TICK: 'WAKE_TICK',
    TAB_TELEMETRY: 'TAB_TELEMETRY',
    PING: 'PING',
    PONG: 'PONG',
    RESET_TAB_BREAKER: 'RESET_TAB_BREAKER',
    SET_TAB_OVERRIDE: 'SET_TAB_OVERRIDE',
    SUBFRAME_EVENT: 'SUBFRAME_EVENT',
  });

  const DEFAULT_POLICY_CONFIG = Object.freeze({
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

  function normalizePolicyConfig(raw = {}) {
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

  function normalizeTabOverride(enabledOrNull, globalEnabled = true) {
    const normalized = typeof enabledOrNull === 'boolean' ? enabledOrNull : null;
    if (normalized === true && globalEnabled === true) return null;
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

  function extractGeminiPathname(rawUrl) {
    if (typeof rawUrl !== 'string' || rawUrl.length === 0) return '';
    try {
      const parsed = new URL(rawUrl);
      if (parsed.hostname !== 'gemini.google.com') return '';
      return parsed.pathname || '/';
    } catch {
      return '';
    }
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

  return { STORAGE_KEY_POLICY, PORT_NAME_KEEPALIVE, PORT_ROTATE_INTERVAL_MS, SW_HEARTBEAT_ALARM_NAME, SW_HEARTBEAT_PERIOD_MINUTES, RAF_WAKE_EVENT, CLICKED_AT_ATTR, ACTION_TIERS, BREAKER_STATES, MSG_TYPES, DEFAULT_POLICY_CONFIG, normalizePolicyConfig, normalizeTabOverride, generateRuntimeId, computeEffectiveEnabled, extractGeminiPathname, createTabSessionState };
})();

// --- src/shared/chrome-bridge.mjs ---
const __mod_2 = (() => {
  const { STORAGE_KEY_POLICY, normalizePolicyConfig } = __mod_1;

  function createTimerDriver(timerApi = globalThis) {
    const useNative = !timerApi || timerApi === globalThis;
    const now = typeof timerApi?.now === 'function' ? () => timerApi.now() : () => Date.now();
    const setTimer = useNative
      ? (fn, ms) => setTimeout(fn, ms)
      : typeof timerApi.setTimeout === 'function'
        ? (fn, ms) => timerApi.setTimeout(fn, ms)
        : (fn, ms) => setTimeout(fn, ms);
    const clearTimer = useNative
      ? (id) => { if (id !== null && id !== undefined) clearTimeout(id); }
      : (id) => {
          if (id === null || id === undefined) return;
          if (typeof timerApi.clearTimeout === 'function') timerApi.clearTimeout(id);
          else clearTimeout(id);
        };
    const setPoll = useNative
      ? (fn, ms) => setInterval(fn, ms)
      : typeof timerApi.setInterval === 'function'
        ? (fn, ms) => timerApi.setInterval(fn, ms)
        : null;
    const clearPoll = useNative
      ? (id) => { if (id !== null && id !== undefined) clearInterval(id); }
      : (id) => {
          if (id !== null && id !== undefined) timerApi.clearInterval?.(id);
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
      return items && typeof items === 'object' && key in items ? items[key] : undefined;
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
    await invokeChromeMethod(local, local.set, { [STORAGE_KEY_POLICY]: normalizePolicyConfig(policy) });
    return true;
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
    if (Array.isArray(result) && result.length > 0) return result;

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
            resolve(err ? { ok: false, response: null } : { ok: true, response: val ?? null });
          });
        });
      }
      const response = await fn.call(tabsApi, ...callArgs);
      return { ok: true, response: response ?? null };
    } catch {
      return { ok: false, response: null };
    }
  }

  async function sendRuntimeRpc(chromeApi, msg) {
    const runtime = chromeApi?.runtime;
    const fn = runtime?.sendMessage;
    if (typeof fn !== 'function') return null;
    try {
      if (!isAsyncFunction(fn) && fn.length >= 2) {
        return await new Promise((resolve) => {
          fn.call(runtime, msg, (val) => {
            const err = chromeApi?.runtime?.lastError;
            resolve(err ? null : (val ?? null));
          });
        });
      }
      return (await fn.call(runtime, msg)) ?? null;
    } catch {
      return null;
    }
  }

  return { createTimerDriver, safeAsync, safePortPost, invokeChromeMethod, readStorageKey, readPolicyStorage, writePolicyStorage, queryGeminiTabs, checkGeminiHostPermission, sendTabRpc, sendRuntimeRpc };
})();

// --- src/shared/rules.mjs ---
const __mod_3 = (() => {
  const { ACTION_TIERS, normalizePolicyConfig } = __mod_1;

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

  return { normalizeTypographicText, PERMISSION_MENU_CONTEXT_REGEX, isEligibleChatRoute, hasDestructiveActionText, detectQuotaOrFatalError, scoreActionLabel };
})();

// --- src/background/service-worker.mjs ---
const __mod_0 = (() => {
  const { STORAGE_KEY_POLICY, PORT_NAME_KEEPALIVE, PORT_ROTATE_INTERVAL_MS, SW_HEARTBEAT_ALARM_NAME, SW_HEARTBEAT_PERIOD_MINUTES, BREAKER_STATES, MSG_TYPES, computeEffectiveEnabled, extractGeminiPathname, generateRuntimeId, normalizePolicyConfig, normalizeTabOverride } = __mod_1;
  const { createTimerDriver, invokeChromeMethod, queryGeminiTabs, readStorageKey, safeAsync, safePortPost, sendTabRpc } = __mod_2;
  const { isEligibleChatRoute } = __mod_3;

  const SW_ACTIVE_POLL_INTERVAL_MS = 1500;
  const HEAL_REINJECT_COOLDOWN_MS = 2_000;
  const HEAL_PING_TIMEOUT_MS = 400;

  function computeTabBadge(entry, globalEnabled) {
    if (entry.breakerState && entry.breakerState !== BREAKER_STATES.CLOSED) {
      return { text: '!', color: '#d93025' };
    }
    if (!computeEffectiveEnabled(globalEnabled, entry.tabEnabledOverride)) {
      return { text: 'OFF', color: '#5f6368' };
    }
    if (entry.approvedCount > 0) {
      return { text: String(entry.approvedCount), color: '#1e8e3e' };
    }
    return { text: '', color: '' };
  }

  function initBackgroundServiceWorker({
    chromeApi = globalThis.chrome,
    timerApi = globalThis,
    nowFn = null,
  } = {}) {
    const timers = createTimerDriver(timerApi);
    const getNow = typeof nowFn === 'function' ? nowFn : timers.now;

    const swInstanceId = generateRuntimeId('sw');
    const tabs = new Map();
    let policy = normalizePolicyConfig();
    let disposed = false;
    let activePollHandle = null;
    let currentPollIntervalMs = 0;
    let reconcileInFlight = null;
    const healingPromises = new Map();
    const lastInjectedAtByTab = new Map();
    let injectMutex = Promise.resolve();
    const lastDiscardSettingByTab = new Map();
    const lastBadgeByTab = new Map();

    const ensureEntry = (tabId, meta = {}) => {
      let entry = tabs.get(tabId);
      if (!entry) {
        entry = {
          tabId,
          sessionId: '',
          url: typeof meta.url === 'string' ? meta.url : '',
          title: typeof meta.title === 'string' ? meta.title : '',
          routePath: extractGeminiPathname(meta.url) || '/app',
          discarded: meta.discarded === true,
          frozen: meta.frozen === true,
          loading: meta.loading === true,
          port: null,
          subframePorts: new Set(),
          approvedCount: 0,
          breakerState: BREAKER_STATES.CLOSED,
          breakerReason: '',
          tabEnabledOverride: null,
        };
        tabs.set(tabId, entry);
      }
      return entry;
    };

    const broadcastToTabPorts = (entry, payload, { subframesOnly = false } = {}) => {
      if (!entry) return false;
      let delivered = false;
      if (!subframesOnly && entry.port && safePortPost(entry.port, payload)) {
        delivered = true;
      }
      for (const subPort of entry.subframePorts) {
        if (safePortPost(subPort, payload)) delivered = true;
      }
      return delivered;
    };

    const syncTabSideEffects = (entry) => {
      if (!entry || typeof entry.tabId !== 'number') return;

      if (chromeApi?.action) {
        const { text, color } = computeTabBadge(entry, policy.globalEnabled);
        const sig = `${text}|${color}`;
        if (lastBadgeByTab.get(entry.tabId) !== sig) {
          lastBadgeByTab.set(entry.tabId, sig);
          void safeAsync(() => chromeApi.action.setBadgeText?.({ tabId: entry.tabId, text }));
          if (color) {
            void safeAsync(() =>
              chromeApi.action.setBadgeBackgroundColor?.({ tabId: entry.tabId, color }),
            );
          }
        }
      }

      if (chromeApi?.tabs?.update && !entry.discarded) {
        const protect =
          computeEffectiveEnabled(policy.globalEnabled, entry.tabEnabledOverride) &&
          entry.breakerState === BREAKER_STATES.CLOSED;
        const desiredAutoDiscardable = !protect;
        if (lastDiscardSettingByTab.get(entry.tabId) !== desiredAutoDiscardable) {
          lastDiscardSettingByTab.set(entry.tabId, desiredAutoDiscardable);
          void safeAsync(() =>
            chromeApi.tabs.update(entry.tabId, { autoDiscardable: desiredAutoDiscardable }),
          );
        }
      }
    };

    const isPollableTabEntry = (entry) =>
      !entry.discarded &&
      !entry.frozen &&
      (Boolean(entry.port) || entry.subframePorts.size > 0) &&
      isEligibleChatRoute(entry.routePath) &&
      computeEffectiveEnabled(policy.globalEnabled, entry.tabEnabledOverride) &&
      entry.breakerState === BREAKER_STATES.CLOSED;

    const hasActiveConnectedTab = () => {
      if (disposed || !policy.globalEnabled) return false;
      for (const entry of tabs.values()) {
        if (isPollableTabEntry(entry)) return true;
      }
      return false;
    };

    const stopActivePoll = () => {
      if (activePollHandle !== null) {
        timers.clearPoll(activePollHandle);
        activePollHandle = null;
      }
      currentPollIntervalMs = 0;
    };

    const ensureActivePoll = () => {
      if (disposed || typeof timers.setPoll !== 'function') return;
      if (!hasActiveConnectedTab()) {
        stopActivePoll();
        return;
      }
      if (activePollHandle !== null) return;

      currentPollIntervalMs = SW_ACTIVE_POLL_INTERVAL_MS;
      activePollHandle = timers.setPoll(() => {
        if (!hasActiveConnectedTab()) {
          stopActivePoll();
          return;
        }
        const sentAt = getNow();
        for (const entry of tabs.values()) {
          if (isPollableTabEntry(entry)) {
            broadcastToTabPorts(entry, {
              type: MSG_TYPES.WAKE_TICK,
              reason: 'sw_active_poll',
              sentAt,
              swInstanceId,
            });
          }
        }
      }, SW_ACTIVE_POLL_INTERVAL_MS);
      activePollHandle?.unref?.();
    };

    const applyTelemetry = (entry, raw) => {
      const patch = raw?.payload && typeof raw.payload === 'object' ? raw.payload : raw || {};
      const prevSession = entry.sessionId;
      entry.discarded = false;
      entry.frozen = false;
      entry.loading = false;
      if (typeof patch.sessionId === 'string' && patch.sessionId) entry.sessionId = patch.sessionId;
      if (typeof patch.url === 'string' && patch.url.startsWith('https://gemini.google.com/')) {
        entry.url = patch.url;
      }
      if (typeof patch.title === 'string' && patch.title) entry.title = patch.title;
      if (typeof patch.routePath === 'string' && patch.routePath.startsWith('/')) {
        entry.routePath = patch.routePath;
      }
      if (typeof patch.approvedCount === 'number' && Number.isFinite(patch.approvedCount)) {
        entry.approvedCount = Math.max(0, Math.floor(patch.approvedCount));
      }
      if (typeof patch.breakerState === 'string' && patch.breakerState) {
        entry.breakerState = patch.breakerState;
        entry.breakerReason = typeof patch.breakerReason === 'string' ? patch.breakerReason : '';
      }
      if (!prevSession && entry.tabEnabledOverride === false && patch.tabEnabledOverride === null) {
        safePortPost(entry.port, { type: MSG_TYPES.SET_TAB_OVERRIDE, enabled: false });
      } else if (patch.tabEnabledOverride === null || typeof patch.tabEnabledOverride === 'boolean') {
        entry.tabEnabledOverride = patch.tabEnabledOverride;
      }
      if (prevSession && entry.sessionId && prevSession !== entry.sessionId) {
        lastBadgeByTab.delete(entry.tabId);
      }
      if (entry.subframePorts.size > 0) {
        const subOverride = isEligibleChatRoute(entry.routePath) ? entry.tabEnabledOverride : false;
        broadcastToTabPorts(entry, { type: MSG_TYPES.SET_TAB_OVERRIDE, enabled: subOverride }, { subframesOnly: true });
      }
      syncTabSideEffects(entry);
      ensureActivePoll();
    };

    const isWithinInjectCooldown = (tabId) => {
      const prev = lastInjectedAtByTab.get(tabId);
      return prev !== undefined && getNow() - prev >= 0 && getNow() - prev < HEAL_REINJECT_COOLDOWN_MS;
    };

    const injectScriptsIntoTab = async (tabId) => {
      if (disposed || !chromeApi?.scripting?.executeScript || isWithinInjectCooldown(tabId)) return;
      lastInjectedAtByTab.set(tabId, getNow());

      const prevMutex = injectMutex;
      let releaseMutex;
      injectMutex = new Promise((resolve) => { releaseMutex = resolve; });
      await prevMutex;
      try {
        if (disposed) return;
        if (policy.globalEnabled && chromeApi?.tabs?.update) {
          lastDiscardSettingByTab.set(tabId, false);
          void safeAsync(() => chromeApi.tabs.update(tabId, { autoDiscardable: false }));
        }
        await safeAsync(() =>
          chromeApi.scripting.executeScript({
            target: { tabId, allFrames: true },
            files: ['dist/raf-keepalive-main.js'],
            world: 'MAIN',
          }),
        );
        await safeAsync(() =>
          chromeApi.scripting.executeScript({
            target: { tabId, allFrames: true },
            files: ['dist/content.js'],
          }),
        );
      } finally {
        releaseMutex();
      }
    };

    const pingTopFrameBounded = async (tabId) => {
      const rpcPromise = sendTabRpc(
        chromeApi,
        tabId,
        { type: MSG_TYPES.PING, ts: getNow(), reconnectPort: true, swInstanceId },
        { frameId: 0 },
      );
      let timeoutId = null;
      try {
        const timeoutPromise = new Promise((resolve) => {
          timeoutId = timers.setTimer(() => {
            timeoutId = null;
            resolve({ ok: false, response: null });
          }, HEAL_PING_TIMEOUT_MS);
        });
        return await Promise.race([rpcPromise, timeoutPromise]);
      } finally {
        if (timeoutId !== null) timers.clearTimer(timeoutId);
      }
    };

    const healSingleTab = async (tabId) => {
      if (disposed) return;
      const inflight = healingPromises.get(tabId);
      if (inflight) return inflight;

      const entry = tabs.get(tabId);
      if (!entry || entry.port || entry.discarded || entry.frozen || entry.loading) return;
      if (isWithinInjectCooldown(tabId)) return;

      const task = (async () => {
        if (typeof chromeApi?.tabs?.sendMessage === 'function') {
          const pingRes = await pingTopFrameBounded(tabId);
          if (pingRes.ok) {
            if (!disposed && pingRes.response?.telemetry) applyTelemetry(entry, pingRes.response.telemetry);
            return;
          }
        }
        const latest = tabs.get(tabId);
        if (!disposed && latest && !latest.port && !latest.discarded && !latest.frozen && !latest.loading) {
          await injectScriptsIntoTab(tabId);
        }
      })();

      healingPromises.set(tabId, task);
      try {
        await task;
      } finally {
        if (healingPromises.get(tabId) === task) healingPromises.delete(tabId);
      }
    };

    const reconcileOpenGeminiTabs = async ({ heal = false } = {}) => {
      if (disposed || !chromeApi?.tabs?.query) return;
      if (!reconcileInFlight) {
        reconcileInFlight = (async () => {
          try {
            const openTabs = await queryGeminiTabs(chromeApi);
            if (disposed || !Array.isArray(openTabs)) return;
            const liveIds = new Set();
            for (const bTab of openTabs) {
              if (!bTab || typeof bTab.id !== 'number') continue;
              liveIds.add(bTab.id);
              const rawUrl = bTab.url || bTab.pendingUrl || '';
              const pathname = extractGeminiPathname(rawUrl) || '/app';
              if (!tabs.has(bTab.id) && !isEligibleChatRoute(pathname)) continue;
              const entry = ensureEntry(bTab.id, { url: rawUrl, title: bTab.title });
              if (rawUrl) entry.url = rawUrl;
              if (bTab.title) entry.title = bTab.title;
              if (!entry.port) entry.routePath = pathname;
              entry.discarded = bTab.discarded === true;
              entry.frozen = bTab.frozen === true;
              entry.loading = bTab.status === 'loading';
              syncTabSideEffects(entry);
            }
            for (const [id, entry] of Array.from(tabs.entries())) {
              if (!entry.port && entry.subframePorts.size === 0 && !liveIds.has(id)) {
                tabs.delete(id);
                lastDiscardSettingByTab.delete(id);
                lastBadgeByTab.delete(id);
              }
            }
            ensureActivePoll();
          } finally {
            reconcileInFlight = null;
          }
        })();
      }
      await reconcileInFlight;

      if (heal && policy.globalEnabled) {
        const tasks = [];
        for (const entry of tabs.values()) {
          if (!entry.port && !entry.discarded && !entry.frozen && !entry.loading) {
            if (computeEffectiveEnabled(policy.globalEnabled, entry.tabEnabledOverride)) {
              tasks.push(healSingleTab(entry.tabId));
            }
          }
        }
        if (tasks.length > 0) await Promise.all(tasks);
      }
    };

    const ready = (async () => {
      const storedPolicy = await readStorageKey(chromeApi?.storage?.local, chromeApi, STORAGE_KEY_POLICY);
      if (!disposed && storedPolicy !== undefined) {
        policy = normalizePolicyConfig(storedPolicy);
      }
      if (!disposed) {
        await reconcileOpenGeminiTabs({ heal: true });
      }
    })();

    const injectIntoExistingGeminiTabs = async () => {
      if (!chromeApi?.tabs?.query || !chromeApi?.scripting?.executeScript) return;
      const openTabs = await queryGeminiTabs(chromeApi);
      if (!Array.isArray(openTabs)) return;
      for (const tab of openTabs) {
        if (!tab || typeof tab.id !== 'number' || tab.discarded === true || tab.frozen === true) continue;
        const inflight = healingPromises.get(tab.id);
        if (inflight) await inflight;
        await injectScriptsIntoTab(tab.id);
      }
    };

    const onConnect = (port) => {
      if (!port || port.name !== PORT_NAME_KEEPALIVE) return;
      const tabId = port.sender?.tab?.id;
      if (typeof tabId !== 'number' || !Number.isFinite(tabId)) return;
      const isSubframe = typeof port.sender?.frameId === 'number' && port.sender.frameId > 0;
      const entry = ensureEntry(tabId, {
        url: port.sender?.tab?.url,
        title: port.sender?.tab?.title,
      });
      entry.discarded = false;
      entry.frozen = false;
      entry.loading = false;

      if (isSubframe) {
        entry.subframePorts.add(port);
        safePortPost(port, { type: MSG_TYPES.PONG, ts: getNow(), swInstanceId });
        const subOverride = isEligibleChatRoute(entry.routePath) ? entry.tabEnabledOverride : false;
        if (subOverride !== null) {
          safePortPost(port, { type: MSG_TYPES.SET_TAB_OVERRIDE, enabled: subOverride });
        }
        ensureActivePoll();

        port.onMessage?.addListener?.((msg) => {
          if (!msg || typeof msg !== 'object') return;
          if (msg.type === MSG_TYPES.SUBFRAME_EVENT) {
            if (!safePortPost(entry.port, msg)) {
              void sendTabRpc(chromeApi, tabId, msg, { frameId: 0 });
            }
          } else if (msg.type === MSG_TYPES.PING) {
            safePortPost(port, { type: MSG_TYPES.PONG, ts: getNow(), swInstanceId });
          }
        });
        port.onDisconnect?.addListener?.(() => {
          entry.subframePorts.delete(port);
          ensureActivePoll();
        });
        return;
      }

      lastInjectedAtByTab.delete(tabId);
      entry.port = port;
      safePortPost(port, { type: MSG_TYPES.PONG, ts: getNow(), swInstanceId });
      syncTabSideEffects(entry);
      ensureActivePoll();

      port.onMessage?.addListener?.((msg) => {
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === MSG_TYPES.TAB_READY || msg.type === MSG_TYPES.TAB_TELEMETRY) {
          applyTelemetry(entry, msg);
        } else if (msg.type === MSG_TYPES.PING) {
          safePortPost(entry.port ?? port, { type: MSG_TYPES.PONG, ts: getNow(), swInstanceId });
        }
      });

      port.onDisconnect?.addListener?.(() => {
        if (entry.port === port) {
          entry.port = null;
          ensureActivePoll();
        }
      });
    };

    const onRuntimeMessage = (msg, sender, sendResponse) => {
      if (!msg || typeof msg !== 'object') return false;
      const targetTabId =
        typeof msg.tabId === 'number' && Number.isFinite(msg.tabId)
          ? msg.tabId
          : typeof sender?.tab?.id === 'number'
            ? sender.tab.id
            : null;

      if (msg.type === MSG_TYPES.SUBFRAME_EVENT && targetTabId !== null) {
        const entry = tabs.get(targetTabId);
        if (!safePortPost(entry?.port, msg)) {
          void sendTabRpc(chromeApi, targetTabId, msg, { frameId: 0 });
        }
        sendResponse?.({ ok: true });
        return false;
      }

      if ((msg.type === MSG_TYPES.SET_TAB_OVERRIDE || msg.type === MSG_TYPES.RESET_TAB_BREAKER) && targetTabId !== null) {
        if (msg.type === MSG_TYPES.SET_TAB_OVERRIDE && msg.isolateOthers) {
          for (const other of tabs.values()) {
            if (other.tabId === targetTabId) continue;
            other.tabEnabledOverride = false;
            syncTabSideEffects(other);
            if (!broadcastToTabPorts(other, { type: MSG_TYPES.SET_TAB_OVERRIDE, enabled: false })) {
              void sendTabRpc(chromeApi, other.tabId, { type: MSG_TYPES.SET_TAB_OVERRIDE, enabled: false });
            }
          }
          if (!policy.globalEnabled) {
            policy = normalizePolicyConfig({ ...policy, globalEnabled: true });
            if (chromeApi?.storage?.local?.set) {
              void invokeChromeMethod(chromeApi.storage.local, chromeApi.storage.local.set, {
                [STORAGE_KEY_POLICY]: policy,
              });
            }
          }
        }

        const entry = ensureEntry(targetTabId);
        let payload;
        if (msg.type === MSG_TYPES.RESET_TAB_BREAKER) {
          entry.breakerState = BREAKER_STATES.CLOSED;
          entry.breakerReason = '';
          payload = { type: MSG_TYPES.RESET_TAB_BREAKER };
        } else {
          const effectiveGlobal = msg.isolateOthers ? true : policy.globalEnabled;
          entry.tabEnabledOverride = normalizeTabOverride(msg.enabled, effectiveGlobal);
          payload = { type: MSG_TYPES.SET_TAB_OVERRIDE, enabled: entry.tabEnabledOverride };
        }

        syncTabSideEffects(entry);
        ensureActivePoll();
        const delivered = broadcastToTabPorts(entry, payload);
        if (typeof chromeApi?.tabs?.sendMessage === 'function') {
          if (!delivered) {
            void (async () => {
              const res = await sendTabRpc(chromeApi, targetTabId, payload);
              sendResponse?.({ ok: res.ok, tabId: targetTabId });
            })();
            return true;
          }
          void sendTabRpc(chromeApi, targetTabId, payload);
        }
        sendResponse?.({ ok: delivered, tabId: targetTabId });
        return false;
      }

      return false;
    };

    const onTabRemoved = (tabId) => {
      healingPromises.delete(tabId);
      lastInjectedAtByTab.delete(tabId);
      lastDiscardSettingByTab.delete(tabId);
      lastBadgeByTab.delete(tabId);
      if (tabs.delete(tabId)) ensureActivePoll();
    };

    const onTabReplaced = (addedTabId, removedTabId) => {
      onTabRemoved(removedTabId);
      void reconcileOpenGeminiTabs({ heal: false });
      void addedTabId;
    };

    const onTabUpdated = (_tabId, changeInfo, tab) => {
      if (!tab || typeof tab.id !== 'number') return;
      const rawUrl = tab.url || tab.pendingUrl || '';
      if (typeof rawUrl !== 'string' || !rawUrl.startsWith('https://gemini.google.com/')) return;
      if (
        changeInfo?.status === 'complete' ||
        typeof changeInfo?.title === 'string' ||
        typeof changeInfo?.discarded === 'boolean' ||
        typeof changeInfo?.frozen === 'boolean'
      ) {
        if (changeInfo?.status === 'complete' || changeInfo?.frozen === false) {
          lastInjectedAtByTab.delete(tab.id);
        }
        void reconcileOpenGeminiTabs({
          heal: changeInfo?.status === 'complete' || changeInfo?.frozen === false,
        });
      }
    };

    const onStorageChanged = (changes, areaName) => {
      if (areaName && areaName !== 'local') return;
      if (!changes || !(STORAGE_KEY_POLICY in changes)) return;
      policy = normalizePolicyConfig(changes[STORAGE_KEY_POLICY]?.newValue);
      for (const entry of tabs.values()) syncTabSideEffects(entry);
      ensureActivePoll();
    };

    const onInstalled = () => {
      void (async () => {
        await ready;
        await injectIntoExistingGeminiTabs();
      })();
    };

    const onStartup = () => {
      void (async () => {
        await ready;
        await reconcileOpenGeminiTabs({ heal: true });
      })();
    };

    const onAlarm = (alarm) => {
      if (alarm?.name !== SW_HEARTBEAT_ALARM_NAME) return;
      const ts = getNow();
      for (const entry of tabs.values()) {
        if (entry.discarded || entry.frozen) continue;
        if (entry.port || entry.subframePorts.size > 0) {
          broadcastToTabPorts(entry, {
            type: MSG_TYPES.PING,
            ts,
            rotateIntervalMs: PORT_ROTATE_INTERVAL_MS,
            swInstanceId,
          });
        }
        if (
          policy.globalEnabled &&
          isEligibleChatRoute(entry.routePath) &&
          computeEffectiveEnabled(policy.globalEnabled, entry.tabEnabledOverride) &&
          typeof chromeApi?.tabs?.sendMessage === 'function'
        ) {
          void sendTabRpc(chromeApi, entry.tabId, { type: MSG_TYPES.PING, ts, swInstanceId });
        }
      }
      void reconcileOpenGeminiTabs({ heal: true });
    };

    chromeApi?.runtime?.onInstalled?.addListener?.(onInstalled);
    chromeApi?.runtime?.onStartup?.addListener?.(onStartup);
    chromeApi?.runtime?.onConnect?.addListener?.(onConnect);
    chromeApi?.runtime?.onMessage?.addListener?.(onRuntimeMessage);
    chromeApi?.tabs?.onRemoved?.addListener?.(onTabRemoved);
    chromeApi?.tabs?.onReplaced?.addListener?.(onTabReplaced);
    chromeApi?.tabs?.onUpdated?.addListener?.(onTabUpdated);
    chromeApi?.storage?.onChanged?.addListener?.(onStorageChanged);
    chromeApi?.alarms?.onAlarm?.addListener?.(onAlarm);

    void safeAsync(() =>
      chromeApi?.alarms?.create?.(SW_HEARTBEAT_ALARM_NAME, {
        periodInMinutes: SW_HEARTBEAT_PERIOD_MINUTES,
      }),
    );

    const dispose = () => {
      if (disposed) return;
      disposed = true;
      stopActivePoll();
      healingPromises.clear();
      lastInjectedAtByTab.clear();
      chromeApi?.runtime?.onInstalled?.removeListener?.(onInstalled);
      chromeApi?.runtime?.onStartup?.removeListener?.(onStartup);
      chromeApi?.runtime?.onConnect?.removeListener?.(onConnect);
      chromeApi?.runtime?.onMessage?.removeListener?.(onRuntimeMessage);
      chromeApi?.tabs?.onRemoved?.removeListener?.(onTabRemoved);
      chromeApi?.tabs?.onReplaced?.removeListener?.(onTabReplaced);
      chromeApi?.tabs?.onUpdated?.removeListener?.(onTabUpdated);
      chromeApi?.storage?.onChanged?.removeListener?.(onStorageChanged);
      chromeApi?.alarms?.onAlarm?.removeListener?.(onAlarm);
      tabs.clear();
    };

    return {
      tabs,
      ready,
      reconcileOpenGeminiTabs,
      injectIntoExistingGeminiTabs,
      getPollIntervalMs: () => currentPollIntervalMs,
      dispose,
    };
  }

  if (globalThis.chrome?.runtime?.onConnect) {
    initBackgroundServiceWorker();
  }

  return { SW_ACTIVE_POLL_INTERVAL_MS, initBackgroundServiceWorker };
})();

const { SW_ACTIVE_POLL_INTERVAL_MS, initBackgroundServiceWorker } = __mod_0;
export { SW_ACTIVE_POLL_INTERVAL_MS, initBackgroundServiceWorker };
