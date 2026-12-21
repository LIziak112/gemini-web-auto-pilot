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

// --- src/shared/rules.mjs ---
const __gwap_m2_rules = (() => {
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

// --- src/popup/popup.mjs ---
const __gwap_m3_popup = (() => {
  const { BREAKER_STATES, MSG_TYPES, SESSION_KEY_TABS, STORAGE_KEY_POLICY, computeEffectiveEnabled, normalizePolicyConfig } = __gwap_m0_contracts;
  const { checkGeminiHostPermission, createTimerDriver, invokeChromeMethod, queryGeminiTabs, readPolicyStorage, readStorageKey, safeAsync, sendRuntimeRpc, sendTabRpc, writePolicyStorage } = __gwap_m1_chrome_bridge;
  const { isEligibleChatRoute } = __gwap_m2_rules;

  const CUSTOM_LABELS_DEBOUNCE_MS = 250;
  const SW_QUERY_TIMEOUT_MS = 450;

  function clearChildren(el) {
    if (!el) return;
    while (el.firstChild) {
      el.removeChild(el.firstChild);
    }
  }

  function isEffectiveEnabled(tab, globalEnabled) {
    return computeEffectiveEnabled(globalEnabled, tab?.tabEnabledOverride ?? null);
  }

  function extractPathnameFromUrl(rawUrl) {
    if (typeof rawUrl !== 'string' || rawUrl.length === 0) return '';
    try {
      const parsed = new URL(rawUrl);
      if (parsed.hostname !== 'gemini.google.com') return '';
      return parsed.pathname || '/';
    } catch {
      return '';
    }
  }

  function formatTabDisplayName(tab) {
    const rawTitle = typeof tab?.title === 'string' ? tab.title.trim() : '';
    if (rawTitle) {
      const truncated = rawTitle.length > 28 ? `${rawTitle.slice(0, 27)}…` : rawTitle;
      return `${truncated} (#${tab.tabId})`;
    }
    return `Tab #${tab.tabId}`;
  }

  function parseExplicitTabParam(win) {
    const search = win?.location?.search;
    if (typeof search !== 'string' || search.length === 0) return null;
    try {
      const raw = new URLSearchParams(search).get('tab');
      if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) return null;
      const parsed = Number.parseInt(raw.trim(), 10);
      return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
    } catch {
      return null;
    }
  }

  async function resolveFocusedTabId(win, chromeApi) {
    const explicitId = parseExplicitTabParam(win);
    if (explicitId !== null) return explicitId;
    const tabsApi = chromeApi?.tabs;
    if (!tabsApi || typeof tabsApi.query !== 'function') return null;
    const activeTabs = await invokeChromeMethod(tabsApi, tabsApi.query, {
      active: true,
      currentWindow: true,
    });
    const firstId = Array.isArray(activeTabs) ? activeTabs[0]?.id : null;
    return typeof firstId === 'number' && Number.isFinite(firstId) ? firstId : null;
  }

  function mergeTelemetryIntoSnapshot(base, telemetry) {
    if (!telemetry || typeof telemetry !== 'object') return base;
    const nextCount =
      typeof telemetry.displayApprovedCount === 'number' && Number.isFinite(telemetry.displayApprovedCount)
        ? Math.max(0, Math.floor(telemetry.displayApprovedCount))
        : typeof telemetry.approvedCount === 'number' && Number.isFinite(telemetry.approvedCount)
          ? Math.max(0, Math.floor(telemetry.approvedCount))
          : base.approvedCount;

    return {
      ...base,
      sessionId: typeof telemetry.sessionId === 'string' && telemetry.sessionId ? telemetry.sessionId : base.sessionId,
      url:
        typeof telemetry.url === 'string' && telemetry.url.startsWith('https://gemini.google.com/')
          ? telemetry.url
          : base.url,
      title: typeof telemetry.title === 'string' && telemetry.title.trim() ? telemetry.title : base.title,
      routePath:
        typeof telemetry.routePath === 'string' && telemetry.routePath.startsWith('/')
          ? telemetry.routePath
          : base.routePath,
      approvedCount: nextCount,
      breakerState:
        typeof telemetry.breakerState === 'string' && telemetry.breakerState
          ? telemetry.breakerState
          : base.breakerState,
      breakerReason:
        typeof telemetry.breakerReason === 'string' ? telemetry.breakerReason : base.breakerReason,
      tabEnabledOverride:
        telemetry.tabEnabledOverride === null || typeof telemetry.tabEnabledOverride === 'boolean'
          ? telemetry.tabEnabledOverride
          : base.tabEnabledOverride,
      connected: true,
    };
  }

  function initPopup(env = globalThis) {
    const doc = env.document || globalThis.document;
    const win = env.window || globalThis.window;
    const chromeApi = env.chrome || globalThis.chrome;
    const timerApi = env.timerApi || globalThis;
    if (!doc) return null;

    const { now, setTimer, clearTimer } = createTimerDriver(timerApi);

    const versionBadgeEl = doc.getElementById('popupVersionBadge');
    const globalEnabledEl = doc.getElementById('globalEnabled');
    const approvalTierEl = doc.getElementById('approvalTier');
    const autoAdvanceTaskEl = doc.getElementById('autoAdvanceTask');
    const autoClickContinueEl = doc.getElementById('autoClickContinue');
    const showInPageHudEl = doc.getElementById('showInPageHud');
    const customAllowLabelsEl = doc.getElementById('customAllowLabels');
    const refreshTabsBtn = doc.getElementById('refreshTabsBtn');
    const tabsListEl = doc.getElementById('tabsList');

    const manifestVersion = chromeApi?.runtime?.getManifest?.()?.version;
    if (versionBadgeEl && typeof manifestVersion === 'string' && manifestVersion.trim()) {
      versionBadgeEl.textContent = `v${manifestVersion.trim()}`;
    }

    let policy = normalizePolicyConfig();
    let lastTabs = [];
    let hostPermissionGranted = true;
    let focusedTabId = parseExplicitTabParam(win);
    let customLabelsDebounceTimer = null;

    const syncForm = () => {
      if (globalEnabledEl) globalEnabledEl.checked = Boolean(policy.globalEnabled);
      if (approvalTierEl) approvalTierEl.value = policy.approvalTier;
      if (autoAdvanceTaskEl) autoAdvanceTaskEl.checked = Boolean(policy.autoAdvanceTask);
      if (autoClickContinueEl) autoClickContinueEl.checked = Boolean(policy.autoClickContinue);
      if (showInPageHudEl) showInPageHudEl.checked = Boolean(policy.showInPageHud);
      if (customAllowLabelsEl) {
        customAllowLabelsEl.value = Array.isArray(policy.customAllowLabels)
          ? policy.customAllowLabels.join('\n')
          : '';
      }
    };

    const commitPolicyPatch = (patch) => {
      policy = normalizePolicyConfig({ ...policy, ...patch });
      void writePolicyStorage(chromeApi, policy);
      renderTabs(lastTabs);
    };

    const handleToggleSingleTab = async (tab, effectiveEnabled) => {
      const resumingFromGlobalOff = !policy.globalEnabled && !effectiveEnabled;
      const nextOverride = effectiveEnabled ? false : null;

      const swRes = await sendRuntimeRpc(
        chromeApi,
        {
          type: MSG_TYPES.SET_TAB_OVERRIDE,
          tabId: tab.tabId,
          enabled: nextOverride,
          ...(resumingFromGlobalOff ? { isolateOthers: true } : {}),
        },
        { timeoutMs: SW_QUERY_TIMEOUT_MS, timerApi },
      );

      if (!swRes?.ok) {
        if (resumingFromGlobalOff) {
          const pauseTasks = [];
          for (let i = 0; i < lastTabs.length; i++) {
            const sibling = lastTabs[i];
            if (sibling && typeof sibling.tabId === 'number' && sibling.tabId !== tab.tabId) {
              pauseTasks.push(
                sendTabRpc(chromeApi, sibling.tabId, {
                  type: MSG_TYPES.SET_TAB_OVERRIDE,
                  enabled: false,
                }),
              );
            }
          }
          if (pauseTasks.length > 0) {
            await Promise.all(pauseTasks);
          }
          policy = normalizePolicyConfig({ ...policy, globalEnabled: true });
          await writePolicyStorage(chromeApi, policy);
        }
        await sendTabRpc(chromeApi, tab.tabId, {
          type: MSG_TYPES.SET_TAB_OVERRIDE,
          enabled: nextOverride,
        });
      }

      if (resumingFromGlobalOff) {
        policy = normalizePolicyConfig({ ...policy, globalEnabled: true });
        syncForm();
      }
      await refreshTabs();
    };

    const handleResetBreaker = async (tabId) => {
      const swRes = await sendRuntimeRpc(
        chromeApi,
        {
          type: MSG_TYPES.RESET_TAB_BREAKER,
          tabId,
        },
        { timeoutMs: SW_QUERY_TIMEOUT_MS, timerApi },
      );
      if (!swRes?.ok) {
        await sendTabRpc(chromeApi, tabId, { type: MSG_TYPES.RESET_TAB_BREAKER });
      }
      await refreshTabs();
    };

    const orderTabsForDisplay = (tabs) => {
      if (!Array.isArray(tabs) || focusedTabId === null) return tabs;
      const idx = tabs.findIndex((t) => t && t.tabId === focusedTabId);
      if (idx <= 0) return tabs;
      return [tabs[idx], ...tabs.slice(0, idx), ...tabs.slice(idx + 1)];
    };

    const renderTabs = (tabs = []) => {
      lastTabs = Array.isArray(tabs) ? tabs : [];
      if (!tabsListEl) return;
      clearChildren(tabsListEl);

      if (lastTabs.length === 0) {
        const empty = doc.createElement('div');
        empty.className = 'tabs-empty';
        empty.textContent = hostPermissionGranted
          ? '暂无活跃 Gemini 标签页 / No active Gemini tabs'
          : '未授予 gemini.google.com 网站访问权限，请在 chrome://extensions 扩展详情中开启网站访问权限';
        tabsListEl.appendChild(empty);
        return;
      }

      const orderedTabs = orderTabsForDisplay(lastTabs);
      for (let i = 0; i < orderedTabs.length; i++) {
        const tab = orderedTabs[i];
        if (!tab || typeof tab.tabId !== 'number') continue;

        const isFocused = focusedTabId !== null && tab.tabId === focusedTabId;
        const tripped = Boolean(tab.breakerState && tab.breakerState !== BREAKER_STATES.CLOSED);
        const effectiveEnabled = isEffectiveEnabled(tab, policy.globalEnabled);
        const approvedCount = Number.isFinite(Number(tab.approvedCount))
          ? Number(tab.approvedCount)
          : 0;

        const row = doc.createElement('div');
        row.className = 'tab-row';
        row.setAttribute?.('role', 'listitem');
        row.setAttribute?.('data-tab-id', String(tab.tabId));
        if (isFocused) {
          row.setAttribute?.('data-focused-tab', 'true');
        }

        const meta = doc.createElement('div');
        meta.className = 'tab-meta';

        const title = doc.createElement('div');
        title.className = 'tab-title';

        const nameSpan = doc.createElement('span');
        nameSpan.textContent = formatTabDisplayName(tab);
        if (typeof tab.title === 'string' && tab.title.length > 0) {
          nameSpan.setAttribute?.('title', tab.title);
        }

        const badge = doc.createElement('span');
        if (tripped) {
          badge.className = 'badge badge-tripped';
          badge.textContent = '已熔断';
        } else if (effectiveEnabled) {
          badge.className = 'badge badge-running';
          badge.textContent = '运行中';
        } else {
          badge.className = 'badge badge-paused';
          badge.textContent = '已暂停';
        }

        title.appendChild(nameSpan);
        title.appendChild(badge);

        const subParts = [`已放行 ${approvedCount}`];
        if (isFocused) {
          subParts.push('当前标签页');
        }
        if (tripped && tab.breakerReason) {
          subParts.push(tab.breakerReason);
        } else if (tab.discarded === true || tab.frozen === true) {
          subParts.push('标签页休眠中');
        }

        const sub = doc.createElement('div');
        sub.className = 'tab-sub';
        sub.textContent = subParts.join(' · ');

        meta.appendChild(title);
        meta.appendChild(sub);

        const actions = doc.createElement('div');
        actions.className = 'tab-actions';

        const toggleBtn = doc.createElement('button');
        toggleBtn.type = 'button';
        toggleBtn.className = 'btn-sm';
        toggleBtn.setAttribute?.('data-action', 'toggle-tab');
        toggleBtn.setAttribute?.('data-tab-id', String(tab.tabId));
        toggleBtn.textContent = effectiveEnabled ? '暂停' : '恢复';
        toggleBtn.addEventListener?.('click', () => handleToggleSingleTab(tab, effectiveEnabled));
        actions.appendChild(toggleBtn);

        if (tripped) {
          const resetBtn = doc.createElement('button');
          resetBtn.type = 'button';
          resetBtn.className = 'btn-sm btn-danger';
          resetBtn.setAttribute?.('data-action', 'reset-breaker');
          resetBtn.setAttribute?.('data-tab-id', String(tab.tabId));
          resetBtn.textContent = '重置熔断';
          resetBtn.addEventListener?.('click', () => handleResetBreaker(tab.tabId));
          actions.appendChild(resetBtn);
        }

        row.appendChild(meta);
        row.appendChild(actions);
        tabsListEl.appendChild(row);
      }
    };

    const probeLiveTabFromPopup = async (snapshot, { allowLazyInject = false } = {}) => {
      if (!snapshot || snapshot.discarded || snapshot.frozen || snapshot.loading) {
        return snapshot;
      }
      if (typeof chromeApi?.tabs?.sendMessage !== 'function') {
        return snapshot;
      }
      let pingRes = await sendTabRpc(
        chromeApi,
        snapshot.tabId,
        { type: MSG_TYPES.PING, ts: now() },
        { frameId: 0 },
      );
      if (!pingRes.ok && allowLazyInject && typeof chromeApi?.scripting?.executeScript === 'function') {
        await safeAsync(() =>
          chromeApi.scripting.executeScript({
            target: { tabId: snapshot.tabId, allFrames: true },
            files: ['dist/raf-keepalive-main.js'],
            world: 'MAIN',
          }),
        );
        await safeAsync(() =>
          chromeApi.scripting.executeScript({
            target: { tabId: snapshot.tabId, allFrames: true },
            files: ['dist/content.js'],
          }),
        );
        pingRes = await sendTabRpc(
          chromeApi,
          snapshot.tabId,
          { type: MSG_TYPES.PING, ts: now() },
          { frameId: 0 },
        );
      }
      if (pingRes.ok && pingRes.response?.telemetry) {
        return mergeTelemetryIntoSnapshot(snapshot, pingRes.response.telemetry);
      }
      return snapshot;
    };

    const discoverTabsResilient = async () => {
      const swRes = await sendRuntimeRpc(
        chromeApi,
        {
          type: MSG_TYPES.QUERY_ALL_TABS,
          heal: 'disconnected',
        },
        { timeoutMs: SW_QUERY_TIMEOUT_MS, timerApi },
      );

      const swOk = Boolean(swRes?.ok && Array.isArray(swRes.tabs));
      if (swOk && swRes.tabs.length > 0) {
        hostPermissionGranted = true;
        return swRes.tabs;
      }

      if (typeof chromeApi?.tabs?.query !== 'function') {
        hostPermissionGranted = await checkGeminiHostPermission(chromeApi);
        return [];
      }

      const [openBrowserTabs, storedSessionTabs] = await Promise.all([
        queryGeminiTabs(chromeApi),
        readStorageKey(chromeApi?.storage?.session, chromeApi, SESSION_KEY_TABS),
      ]);

      const byId = new Map();
      if (Array.isArray(storedSessionTabs)) {
        for (let i = 0; i < storedSessionTabs.length; i++) {
          const s = storedSessionTabs[i];
          if (s && typeof s.tabId === 'number' && Number.isFinite(s.tabId)) {
            byId.set(s.tabId, { ...s, connected: false });
          }
        }
      }

      const liveBrowserIds = new Set();
      if (Array.isArray(openBrowserTabs)) {
        for (let i = 0; i < openBrowserTabs.length; i++) {
          const bTab = openBrowserTabs[i];
          if (!bTab || typeof bTab.id !== 'number' || !Number.isFinite(bTab.id)) continue;
          const effectiveUrl =
            typeof bTab.url === 'string' && bTab.url.length > 0
              ? bTab.url
              : typeof bTab.pendingUrl === 'string'
                ? bTab.pendingUrl
                : '';
          if (!effectiveUrl.startsWith('https://gemini.google.com/')) continue;

          liveBrowserIds.add(bTab.id);
          const pathname = extractPathnameFromUrl(effectiveUrl) || '/app';
          if (!isEligibleChatRoute(pathname)) {
            byId.delete(bTab.id);
            continue;
          }

          const existing = byId.get(bTab.id);
          byId.set(bTab.id, {
            tabId: bTab.id,
            sessionId: existing?.sessionId || '',
            url: effectiveUrl || existing?.url || '',
            title:
              typeof bTab.title === 'string' && bTab.title.trim()
                ? bTab.title
                : existing?.title || '',
            routePath: existing?.routePath || pathname,
            discarded: bTab.discarded === true,
            frozen: bTab.frozen === true,
            loading: bTab.status === 'loading',
            approvedCount:
              typeof existing?.approvedCount === 'number' && Number.isFinite(existing.approvedCount)
                ? existing.approvedCount
                : 0,
            breakerState: existing?.breakerState || BREAKER_STATES.CLOSED,
            breakerReason: existing?.breakerReason || '',
            tabEnabledOverride:
              existing?.tabEnabledOverride === null || typeof existing?.tabEnabledOverride === 'boolean'
                ? existing.tabEnabledOverride
                : null,
            connected: false,
          });
        }

        for (const id of Array.from(byId.keys())) {
          if (!liveBrowserIds.has(id)) {
            byId.delete(id);
          }
        }
      }

      const candidates = Array.from(byId.values()).sort((a, b) => a.tabId - b.tabId);
      if (candidates.length === 0) {
        hostPermissionGranted = await checkGeminiHostPermission(chromeApi);
        return [];
      }

      hostPermissionGranted = true;
      const probed = await Promise.all(
        candidates.map((item) =>
          probeLiveTabFromPopup(item, { allowLazyInject: !swOk && policy.globalEnabled }),
        ),
      );
      return probed.filter((item) => isEligibleChatRoute(item.routePath || '/app'));
    };

    const refreshTabs = async () => {
      const tabs = await discoverTabsResilient();
      renderTabs(tabs);
      return tabs;
    };

    const onStorageChanged = (changes, areaName) => {
      if (!changes || typeof changes !== 'object') return;
      if (areaName === 'session' && SESSION_KEY_TABS in changes) {
        const nextTabs = changes[SESSION_KEY_TABS]?.newValue;
        if (Array.isArray(nextTabs)) {
          renderTabs(nextTabs);
        }
        return;
      }
      if ((!areaName || areaName === 'local') && STORAGE_KEY_POLICY in changes) {
        policy = normalizePolicyConfig(changes[STORAGE_KEY_POLICY]?.newValue);
        syncForm();
        renderTabs(lastTabs);
      }
    };

    globalEnabledEl?.addEventListener?.('change', () => {
      commitPolicyPatch({ globalEnabled: Boolean(globalEnabledEl.checked) });
    });
    approvalTierEl?.addEventListener?.('change', () => {
      commitPolicyPatch({ approvalTier: approvalTierEl.value });
    });
    autoAdvanceTaskEl?.addEventListener?.('change', () => {
      commitPolicyPatch({ autoAdvanceTask: Boolean(autoAdvanceTaskEl.checked) });
    });
    autoClickContinueEl?.addEventListener?.('change', () => {
      commitPolicyPatch({ autoClickContinue: Boolean(autoClickContinueEl.checked) });
    });
    showInPageHudEl?.addEventListener?.('change', () => {
      commitPolicyPatch({ showInPageHud: Boolean(showInPageHudEl.checked) });
    });
    customAllowLabelsEl?.addEventListener?.('input', () => {
      if (customLabelsDebounceTimer !== null) {
        clearTimer(customLabelsDebounceTimer);
      }
      customLabelsDebounceTimer = setTimer(() => {
        customLabelsDebounceTimer = null;
        commitPolicyPatch({ customAllowLabels: customAllowLabelsEl.value });
      }, CUSTOM_LABELS_DEBOUNCE_MS);
    });
    customAllowLabelsEl?.addEventListener?.('change', () => {
      if (customLabelsDebounceTimer !== null) {
        clearTimer(customLabelsDebounceTimer);
        customLabelsDebounceTimer = null;
      }
      commitPolicyPatch({ customAllowLabels: customAllowLabelsEl.value });
    });
    refreshTabsBtn?.addEventListener?.('click', () => {
      void refreshTabs();
    });

    chromeApi?.storage?.onChanged?.addListener?.(onStorageChanged);

    const dispose = () => {
      if (customLabelsDebounceTimer !== null) {
        clearTimer(customLabelsDebounceTimer);
        customLabelsDebounceTimer = null;
      }
      chromeApi?.storage?.onChanged?.removeListener?.(onStorageChanged);
    };

    win?.addEventListener?.('pagehide', dispose);

    const ready = (async () => {
      const [storedPolicy, resolvedFocusId] = await Promise.all([
        readPolicyStorage(chromeApi),
        resolveFocusedTabId(win, chromeApi),
      ]);
      policy = storedPolicy;
      if (resolvedFocusId !== null) {
        focusedTabId = resolvedFocusId;
      }
      syncForm();
      await refreshTabs();
    })();

    return {
      ready,
      refreshTabs,
      renderTabs,
      dispose,
      getPolicy: () => ({ ...policy }),
      getTabs: () => lastTabs.slice(),
      getFocusedTabId: () => focusedTabId,
    };
  }

  if (globalThis.document && globalThis.chrome?.runtime?.id) {
    initPopup(globalThis);
  }

  return Object.freeze({ initPopup });
})();

const { initPopup } = __gwap_m3_popup;
export { initPopup };
