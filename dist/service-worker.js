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

// --- src/background/tab-registry.mjs ---
const __gwap_m3_tab_registry = (() => {
  const { BREAKER_STATES } = __gwap_m0_contracts;
  const { createTimerDriver } = __gwap_m1_chrome_bridge;
  const { isEligibleChatRoute } = __gwap_m2_rules;

  const MIN_TICK_DELAY_MS = 20;
  const MAX_TICK_DELAY_MS = 60_000;

  function clampDelayMs(value) {
    const num = Number(value);
    if (!Number.isFinite(num)) return MIN_TICK_DELAY_MS;
    return Math.min(MAX_TICK_DELAY_MS, Math.max(MIN_TICK_DELAY_MS, Math.round(num)));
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

  function createEmptyEntry(tabId, now, meta = {}) {
    const inferredPath =
      typeof meta.routePath === 'string' && meta.routePath.startsWith('/')
        ? meta.routePath
        : extractGeminiPathname(meta.url) || '/app';

    return {
      tabId,
      sessionId: typeof meta.sessionId === 'string' ? meta.sessionId : '',
      port: null,
      url: typeof meta.url === 'string' ? meta.url : '',
      title: typeof meta.title === 'string' ? meta.title : '',
      routePath: inferredPath,
      discarded: meta.discarded === true,
      frozen: meta.frozen === true,
      loading: meta.loading === true,
      mainApprovedCount:
        typeof meta.approvedCount === 'number' && Number.isFinite(meta.approvedCount)
          ? Math.max(0, Math.floor(meta.approvedCount))
          : 0,
      subframeApprovedCount: 0,
      subframeCountsBySession: new Map(),
      nextSubframeSeq: 1,
      approvedCount:
        typeof meta.approvedCount === 'number' && Number.isFinite(meta.approvedCount)
          ? Math.max(0, Math.floor(meta.approvedCount))
          : 0,
      mainBreakerState:
        typeof meta.breakerState === 'string' && meta.breakerState.length > 0
          ? meta.breakerState
          : BREAKER_STATES.CLOSED,
      mainBreakerReason: typeof meta.breakerReason === 'string' ? meta.breakerReason : '',
      subframeBreakerState: BREAKER_STATES.CLOSED,
      subframeBreakerReason: '',
      subframePorts: new Map(),
      breakerState:
        typeof meta.breakerState === 'string' && meta.breakerState.length > 0
          ? meta.breakerState
          : BREAKER_STATES.CLOSED,
      breakerReason: typeof meta.breakerReason === 'string' ? meta.breakerReason : '',
      tabEnabledOverride:
        meta.tabEnabledOverride === null || typeof meta.tabEnabledOverride === 'boolean'
          ? meta.tabEnabledOverride
          : null,
      isStreamingActive: meta.isStreamingActive === true,
      isHidden: typeof meta.isHidden === 'boolean' ? meta.isHidden : null,
      lastDomMutationAt: typeof meta.lastDomMutationAt === 'number' ? meta.lastDomMutationAt : now,
      lastActivityAt: typeof meta.lastActivityAt === 'number' ? meta.lastActivityAt : now,
      lastBusyActivityAt: typeof meta.lastBusyActivityAt === 'number' ? meta.lastBusyActivityAt : 0,
      connectedAt: typeof meta.connectedAt === 'number' ? meta.connectedAt : now,
      lastSeenAt: typeof meta.lastSeenAt === 'number' ? meta.lastSeenAt : now,
      pendingSyncOverride: false,
      pendingSyncReset: false,
      timers: new Map(),
    };
  }

  class TabRegistry {
    constructor({ timerApi = globalThis, nowFn = null } = {}) {
      this.timersDriver = createTimerDriver(timerApi);
      this.nowFn = typeof nowFn === 'function' ? nowFn : this.timersDriver.now;
      this.tabs = new Map();
    }

    get size() {
      return this.tabs.size;
    }

    get(tabId) {
      return this.tabs.get(tabId) ?? null;
    }

    findTabIdBySessionId(sessionId) {
      if (!sessionId || typeof sessionId !== 'string') return null;
      for (const entry of this.tabs.values()) {
        if (entry.sessionId === sessionId) return entry.tabId;
      }
      return null;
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
          if (!existing.sessionId && typeof snap.sessionId === 'string') {
            existing.sessionId = snap.sessionId;
          }
          if (
            typeof snap.approvedCount === 'number' &&
            Number.isFinite(snap.approvedCount) &&
            existing.mainApprovedCount === 0 &&
            existing.approvedCount === 0
          ) {
            const restoredCount = Math.max(0, Math.floor(snap.approvedCount));
            existing.mainApprovedCount = restoredCount;
            existing.approvedCount = restoredCount + existing.subframeApprovedCount;
          }
          if (
            !existing.pendingSyncReset &&
            existing.breakerState === BREAKER_STATES.CLOSED &&
            typeof snap.breakerState === 'string' &&
            snap.breakerState !== BREAKER_STATES.CLOSED
          ) {
            existing.mainBreakerState = snap.breakerState;
            existing.mainBreakerReason = typeof snap.breakerReason === 'string' ? snap.breakerReason : '';
            existing.breakerState = snap.breakerState;
            existing.breakerReason = existing.mainBreakerReason;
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

        this.tabs.set(snap.tabId, createEmptyEntry(snap.tabId, now, snap));
        restored += 1;
      }
      return restored;
    }

    reconcileBrowserTabs(openTabs = []) {
      if (!Array.isArray(openTabs)) {
        return { addedIds: [], removedIds: [], changed: false };
      }
      const now = this.nowFn();
      const liveIds = new Set();
      const addedIds = [];
      const removedIds = [];
      let changed = false;

      for (let i = 0; i < openTabs.length; i++) {
        const tab = openTabs[i];
        if (!tab || typeof tab.id !== 'number' || !Number.isFinite(tab.id)) continue;
        liveIds.add(tab.id);
      }

      for (const [tabId, entry] of Array.from(this.tabs.entries())) {
        if (!entry.port && entry.subframePorts.size === 0 && !liveIds.has(tabId)) {
          this.removeTab(tabId);
          removedIds.push(tabId);
          changed = true;
        }
      }

      for (let i = 0; i < openTabs.length; i++) {
        const tab = openTabs[i];
        if (!tab || typeof tab.id !== 'number' || !Number.isFinite(tab.id)) continue;
        const effectiveUrl =
          typeof tab.url === 'string' && tab.url.length > 0
            ? tab.url
            : typeof tab.pendingUrl === 'string'
              ? tab.pendingUrl
              : '';
        const pathname = extractGeminiPathname(effectiveUrl);
        const existing = this.tabs.get(tab.id);

        if (existing) {
          if (effectiveUrl && effectiveUrl !== existing.url) {
            existing.url = effectiveUrl;
            changed = true;
          }
          if (
            typeof tab.title === 'string' &&
            tab.title.trim().length > 0 &&
            tab.title !== existing.title
          ) {
            existing.title = tab.title;
            changed = true;
          }
          if (pathname && !existing.port && pathname !== existing.routePath) {
            existing.routePath = pathname;
            changed = true;
          }
          const nextDiscarded = tab.discarded === true;
          if (existing.discarded !== nextDiscarded) {
            existing.discarded = nextDiscarded;
            changed = true;
          }
          const nextFrozen = tab.frozen === true;
          if (existing.frozen !== nextFrozen) {
            existing.frozen = nextFrozen;
            changed = true;
          }
          const nextLoading = tab.status === 'loading';
          if (existing.loading !== nextLoading) {
            existing.loading = nextLoading;
            changed = true;
          }
          continue;
        }

        const routeCandidate = pathname || '/app';
        if (!isEligibleChatRoute(routeCandidate)) continue;

        const created = createEmptyEntry(tab.id, now, {
          url: effectiveUrl,
          title: typeof tab.title === 'string' ? tab.title : '',
          routePath: routeCandidate,
          discarded: tab.discarded === true,
          frozen: tab.frozen === true,
          loading: tab.status === 'loading',
        });
        this.tabs.set(tab.id, created);
        addedIds.push(tab.id);
        changed = true;
      }

      return { addedIds, removedIds, changed };
    }

    attachPort(tabId, port, meta = {}) {
      const now = this.nowFn();
      const existing = this.tabs.get(tabId);
      if (existing) {
        existing.port = port;
        existing.discarded = false;
        existing.frozen = false;
        existing.loading = false;
        if (typeof meta.url === 'string' && meta.url.length > 0) existing.url = meta.url;
        if (typeof meta.title === 'string' && meta.title.length > 0) existing.title = meta.title;
        existing.lastSeenAt = now;
        existing.lastActivityAt = now;
        return existing;
      }

      const entry = createEmptyEntry(tabId, now, meta);
      entry.port = port;
      entry.discarded = false;
      entry.frozen = false;
      entry.loading = false;
      this.tabs.set(tabId, entry);
      return entry;
    }

    recomputeApprovedTotal(entry) {
      if (!entry) return 0;
      let subTotal = 0;
      for (const count of entry.subframeCountsBySession.values()) {
        subTotal += count || 0;
      }
      entry.subframeApprovedCount = subTotal;
      entry.approvedCount = (entry.mainApprovedCount || 0) + subTotal;

      let subBreakerState = BREAKER_STATES.CLOSED;
      let subBreakerReason = '';
      for (const sub of entry.subframePorts.values()) {
        if (sub.breakerState && sub.breakerState !== BREAKER_STATES.CLOSED) {
          subBreakerState = sub.breakerState;
          subBreakerReason = sub.breakerReason || '';
          break;
        }
      }
      entry.subframeBreakerState = subBreakerState;
      entry.subframeBreakerReason = subBreakerReason;

      if (entry.mainBreakerState && entry.mainBreakerState !== BREAKER_STATES.CLOSED) {
        entry.breakerState = entry.mainBreakerState;
        entry.breakerReason = entry.mainBreakerReason || '';
      } else if (subBreakerState !== BREAKER_STATES.CLOSED) {
        entry.breakerState = subBreakerState;
        entry.breakerReason = subBreakerReason;
      } else {
        entry.breakerState = BREAKER_STATES.CLOSED;
        entry.breakerReason = '';
      }
      return entry.approvedCount;
    }

    attachSubframePort(tabId, port, meta = {}) {
      const now = this.nowFn();
      let entry = this.tabs.get(tabId);
      if (!entry) {
        entry = createEmptyEntry(tabId, now, { ...meta, approvedCount: 0 });
        this.tabs.set(tabId, entry);
      }
      entry.discarded = false;
      entry.frozen = false;
      entry.loading = false;
      if (!entry.subframePorts.has(port)) {
        const subId = entry.nextSubframeSeq++;
        entry.subframePorts.set(port, {
          subId,
          sessionId: '',
          fallbackKey: `__anon_sf_${subId}`,
          approvedCount: 0,
          isStreamingActive: false,
          breakerState: BREAKER_STATES.CLOSED,
          breakerReason: '',
        });
      }
      entry.lastSeenAt = now;
      entry.lastActivityAt = now;
      this.recomputeApprovedTotal(entry);
      return entry;
    }

    updateSubframeTelemetry(tabId, port, rawPatch = {}) {
      const entry = this.tabs.get(tabId);
      if (!entry) return null;
      const sub = entry.subframePorts.get(port);
      if (!sub) return null;
      const now = this.nowFn();
      const patch =
        rawPatch && typeof rawPatch.payload === 'object' && rawPatch.payload !== null
          ? { ...rawPatch, ...rawPatch.payload }
          : rawPatch || {};

      if (typeof patch.sessionId === 'string' && patch.sessionId.length > 0 && patch.sessionId !== sub.sessionId) {
        if (!sub.sessionId && entry.subframeCountsBySession.has(sub.fallbackKey)) {
          const priorAnon = entry.subframeCountsBySession.get(sub.fallbackKey) || 0;
          entry.subframeCountsBySession.delete(sub.fallbackKey);
          if (!entry.subframeCountsBySession.has(patch.sessionId)) {
            entry.subframeCountsBySession.set(patch.sessionId, priorAnon);
          }
        }
        sub.sessionId = patch.sessionId;
      }
      const countKey = sub.sessionId || sub.fallbackKey;
      entry.frozen = false;
      if (typeof patch.approvedCount === 'number' && Number.isFinite(patch.approvedCount)) {
        const nextSubCount = Math.max(0, Math.floor(patch.approvedCount));
        if (nextSubCount !== sub.approvedCount) {
          entry.lastActivityAt = now;
          if (nextSubCount > sub.approvedCount) entry.lastBusyActivityAt = now;
        }
        sub.approvedCount = nextSubCount;
        entry.subframeCountsBySession.set(countKey, nextSubCount);
      }
      if (typeof patch.isStreamingActive === 'boolean') {
        const wasSubStreaming = sub.isStreamingActive === true;
        sub.isStreamingActive = patch.isStreamingActive;
        if (patch.isStreamingActive || wasSubStreaming) {
          entry.lastActivityAt = now;
          entry.lastBusyActivityAt = now;
        }
      }
      if (typeof patch.lastDomMutationAt === 'number' && Number.isFinite(patch.lastDomMutationAt)) {
        if (patch.lastDomMutationAt > entry.lastDomMutationAt) {
          entry.lastActivityAt = now;
          entry.lastDomMutationAt = patch.lastDomMutationAt;
        }
      }
      if (!entry.pendingSyncReset && typeof patch.breakerState === 'string' && patch.breakerState.length > 0) {
        sub.breakerState = patch.breakerState;
        sub.breakerReason = typeof patch.breakerReason === 'string' ? patch.breakerReason : '';
      }
      entry.lastSeenAt = now;
      this.recomputeApprovedTotal(entry);
      return entry;
    }

    detachSubframePort(tabId, disconnectedPort) {
      const entry = this.tabs.get(tabId);
      if (!entry) return false;
      const sub = entry.subframePorts.get(disconnectedPort);
      if (!sub) return false;
      const prefix = `sf:${sub.subId}:`;
      for (const [reasonKey, timerId] of Array.from(entry.timers.entries())) {
        if (reasonKey.startsWith(prefix)) {
          this.timersDriver.clearTimer(timerId);
          entry.timers.delete(reasonKey);
        }
      }
      entry.subframePorts.delete(disconnectedPort);
      entry.lastSeenAt = this.nowFn();
      this.recomputeApprovedTotal(entry);
      return true;
    }

    detachPort(tabId, disconnectedPort) {
      const entry = this.tabs.get(tabId);
      if (!entry || entry.port !== disconnectedPort) return false;

      if (entry.subframePorts.size === 0) {
        this.clearTabTimers(tabId);
      }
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

      const prevSessionId = entry.sessionId;
      const prevRoutePath = entry.routePath;
      entry.discarded = false;
      entry.frozen = false;
      entry.loading = false;
      if (typeof patch.sessionId === 'string' && patch.sessionId.length > 0) {
        entry.sessionId = patch.sessionId;
      }
      if (typeof patch.url === 'string' && patch.url.startsWith('https://gemini.google.com/')) {
        entry.url = patch.url;
      } else if (!entry.url && typeof patch.url === 'string' && patch.url.length > 0) {
        entry.url = patch.url;
      }
      if (typeof patch.title === 'string' && patch.title.length > 0) entry.title = patch.title;
      if (typeof patch.routePath === 'string' && patch.routePath.startsWith('/')) {
        entry.routePath = patch.routePath;
      }

      const sessionReloaded = Boolean(prevSessionId && entry.sessionId && entry.sessionId !== prevSessionId);
      const routeChanged = Boolean(prevRoutePath && entry.routePath && entry.routePath !== prevRoutePath);
      if (sessionReloaded || routeChanged) {
        entry.subframeCountsBySession.clear();
        if (!sessionReloaded && entry.subframePorts.size > 0) {
          for (const sub of entry.subframePorts.values()) {
            const key = sub.sessionId || sub.fallbackKey;
            if (sub.approvedCount > 0) {
              entry.subframeCountsBySession.set(key, sub.approvedCount);
            }
          }
        }
      }
      if (typeof patch.isHidden === 'boolean') {
        entry.isHidden = patch.isHidden;
      }
      if (typeof patch.approvedCount === 'number' && Number.isFinite(patch.approvedCount)) {
        const nextMainCount = Math.max(0, Math.floor(patch.approvedCount));
        if (nextMainCount !== entry.mainApprovedCount) {
          entry.lastActivityAt = now;
          if (nextMainCount > entry.mainApprovedCount) entry.lastBusyActivityAt = now;
        }
        entry.mainApprovedCount = nextMainCount;
        this.recomputeApprovedTotal(entry);
      }
      if (!entry.pendingSyncReset) {
        const localState =
          typeof patch.localBreakerState === 'string' && patch.localBreakerState.length > 0
            ? patch.localBreakerState
            : typeof patch.breakerState === 'string' && patch.breakerState.length > 0
              ? patch.breakerState
              : null;
        const localReason =
          typeof patch.localBreakerReason === 'string'
            ? patch.localBreakerReason
            : typeof patch.breakerReason === 'string'
              ? patch.breakerReason
              : null;
        if (localState !== null) {
          // Prevent top-frame CLOSED telemetry from overwriting an active subframe breaker trip
          if (localState !== BREAKER_STATES.CLOSED || entry.subframeBreakerState === BREAKER_STATES.CLOSED) {
            entry.mainBreakerState = localState;
            if (localReason !== null) entry.mainBreakerReason = localReason;
          } else {
            entry.mainBreakerState = BREAKER_STATES.CLOSED;
            entry.mainBreakerReason = '';
          }
        }
      }
      if (
        !entry.pendingSyncOverride &&
        (patch.tabEnabledOverride === null || typeof patch.tabEnabledOverride === 'boolean')
      ) {
        entry.tabEnabledOverride = patch.tabEnabledOverride;
      }
      if (typeof patch.isStreamingActive === 'boolean') {
        const wasMainStreaming = entry.isStreamingActive === true;
        entry.isStreamingActive = patch.isStreamingActive;
        if (patch.isStreamingActive || wasMainStreaming) {
          entry.lastActivityAt = now;
          entry.lastBusyActivityAt = now;
        }
      }
      if (typeof patch.lastDomMutationAt === 'number' && Number.isFinite(patch.lastDomMutationAt)) {
        if (patch.lastDomMutationAt > entry.lastDomMutationAt) {
          entry.lastActivityAt = now;
        }
        entry.lastDomMutationAt = patch.lastDomMutationAt;
      }
      entry.lastSeenAt = now;
      this.recomputeApprovedTotal(entry);
      return entry;
    }

    resetBreaker(tabId) {
      const entry = this.tabs.get(tabId);
      if (!entry) return null;
      const now = this.nowFn();
      entry.mainBreakerState = BREAKER_STATES.CLOSED;
      entry.mainBreakerReason = '';
      for (const sub of entry.subframePorts.values()) {
        sub.breakerState = BREAKER_STATES.CLOSED;
        sub.breakerReason = '';
      }
      this.recomputeApprovedTotal(entry);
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

      const now = this.nowFn();
      entry.lastActivityAt = now;
      entry.lastBusyActivityAt = now;
      const reasonKey = String(reason || 'tick');
      const existingTimerId = entry.timers.get(reasonKey);
      if (existingTimerId !== undefined) {
        this.timersDriver.clearTimer(existingTimerId);
        entry.timers.delete(reasonKey);
      }

      const clamped = clampDelayMs(delayMs);
      const timerId = this.timersDriver.setTimer(() => {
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
        this.timersDriver.clearTimer(timerId);
        cleared += 1;
      }
      entry.timers.clear();
      return cleared;
    }

    replaceTab(addedTabId, removedTabId) {
      if (
        typeof addedTabId !== 'number' ||
        !Number.isFinite(addedTabId) ||
        typeof removedTabId !== 'number' ||
        !Number.isFinite(removedTabId) ||
        addedTabId === removedTabId
      ) {
        return null;
      }
      const oldEntry = this.tabs.get(removedTabId);
      if (!oldEntry) return this.tabs.get(addedTabId) ?? null;

      this.clearTabTimers(removedTabId);
      this.tabs.delete(removedTabId);

      const now = this.nowFn();
      const existing = this.tabs.get(addedTabId);
      if (existing) {
        if (!existing.url && oldEntry.url) existing.url = oldEntry.url;
        if (!existing.title && oldEntry.title) existing.title = oldEntry.title;
        if (!existing.sessionId && oldEntry.sessionId) existing.sessionId = oldEntry.sessionId;
        if (oldEntry.mainApprovedCount > existing.mainApprovedCount) {
          existing.mainApprovedCount = oldEntry.mainApprovedCount;
        }
        if (existing.tabEnabledOverride === null && typeof oldEntry.tabEnabledOverride === 'boolean') {
          existing.tabEnabledOverride = oldEntry.tabEnabledOverride;
        }
        if (
          existing.mainBreakerState === BREAKER_STATES.CLOSED &&
          oldEntry.mainBreakerState !== BREAKER_STATES.CLOSED
        ) {
          existing.mainBreakerState = oldEntry.mainBreakerState;
          existing.mainBreakerReason = oldEntry.mainBreakerReason;
        }
        existing.lastSeenAt = now;
        this.recomputeApprovedTotal(existing);
        return existing;
      }

      oldEntry.tabId = addedTabId;
      oldEntry.port = null;
      oldEntry.subframePorts.clear();
      oldEntry.discarded = true;
      oldEntry.isStreamingActive = false;
      oldEntry.lastSeenAt = now;
      this.recomputeApprovedTotal(oldEntry);
      this.tabs.set(addedTabId, oldEntry);
      return oldEntry;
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
          sessionId: entry.sessionId,
          url: entry.url,
          title: entry.title,
          routePath: entry.routePath,
          discarded: entry.discarded,
          frozen: entry.frozen === true,
          approvedCount: entry.approvedCount,
          breakerState: entry.breakerState,
          breakerReason: entry.breakerReason,
          tabEnabledOverride: entry.tabEnabledOverride,
          isStreamingActive: entry.isStreamingActive,
          isHidden: entry.isHidden,
          lastDomMutationAt: entry.lastDomMutationAt,
          lastActivityAt: entry.lastActivityAt,
          lastBusyActivityAt: entry.lastBusyActivityAt,
          connectedAt: entry.connectedAt,
          lastSeenAt: entry.lastSeenAt,
          pendingTimers: entry.timers.size,
          connected: Boolean(entry.port || entry.subframePorts.size > 0),
        }));
    }

    dispose() {
      for (const tabId of Array.from(this.tabs.keys())) {
        this.clearTabTimers(tabId);
      }
      this.tabs.clear();
    }
  }

  return Object.freeze({ extractGeminiPathname, TabRegistry });
})();

// --- src/background/service-worker.mjs ---
const __gwap_m4_service_worker = (() => {
  const { STORAGE_KEY_POLICY, SESSION_KEY_TABS, PORT_NAME_KEEPALIVE, PORT_ROTATE_INTERVAL_MS, SW_HEARTBEAT_ALARM_NAME, SW_HEARTBEAT_PERIOD_MINUTES, BREAKER_STATES, MSG_TYPES, computeEffectiveEnabled, normalizePolicyConfig, normalizeTabOverride } = __gwap_m0_contracts;
  const { createTimerDriver, invokeChromeMethod, queryGeminiTabs, readStorageKey, safeAsync, safePortPost, sendTabRpc } = __gwap_m1_chrome_bridge;
  const { isEligibleChatRoute } = __gwap_m2_rules;
  const { TabRegistry } = __gwap_m3_tab_registry;

  const SW_ACTIVE_POLL_INTERVAL_MS = 1500;
  const SW_WARM_IDLE_POLL_INTERVAL_MS = 10_000;
  const UPDATE_QUIET_WINDOW_MS = 15_000;
  const ACTIVE_WINDOW_MS = 90_000;
  const COLD_IDLE_WINDOW_MS = 300_000;
  const HEAL_REINJECT_COOLDOWN_MS = 2_000;
  const HEAL_PING_TIMEOUT_MS = 400;

  function isEntryEffectiveEnabled(entry, globalEnabled) {
    return computeEffectiveEnabled(globalEnabled, entry?.tabEnabledOverride ?? null);
  }

  function shouldProtectTabFromDiscard(entry, globalEnabled) {
    if (!entry || !isEntryEffectiveEnabled(entry, globalEnabled)) return false;
    return !entry.breakerState || entry.breakerState === BREAKER_STATES.CLOSED;
  }

  function computeTabBadge(entry, globalEnabled) {
    if (entry.breakerState && entry.breakerState !== BREAKER_STATES.CLOSED) {
      return { text: '!', color: '#d93025' };
    }
    if (!isEntryEffectiveEnabled(entry, globalEnabled)) {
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

    const registry = new TabRegistry({ timerApi, nowFn: getNow });
    let policy = normalizePolicyConfig();
    let disposed = false;
    const hasAsyncTabSources = Boolean(
      chromeApi?.storage?.session?.get || chromeApi?.tabs?.query,
    );
    const hasAsyncHydration = Boolean(chromeApi?.storage?.local?.get || hasAsyncTabSources);
    let hydrated = !hasAsyncHydration;
    let tabsHydrated = !hasAsyncTabSources;
    let activePollHandle = null;
    let currentPollIntervalMs = 0;
    let lastPersistedSignature = '';
    let reconcileInFlight = null;
    let pendingUpdateVersion = null;
    let pendingUpdateTimer = null;
    const healingPromises = new Map();
    const lastInjectedAtByTab = new Map();
    let injectMutex = Promise.resolve();
    const lastDiscardSettingByTab = new Map();
    const lastBadgeByTab = new Map();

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
        const desiredAutoDiscardable = !shouldProtectTabFromDiscard(entry, policy.globalEnabled);
        if (lastDiscardSettingByTab.get(entry.tabId) !== desiredAutoDiscardable) {
          lastDiscardSettingByTab.set(entry.tabId, desiredAutoDiscardable);
          void safeAsync(() =>
            chromeApi.tabs.update(entry.tabId, { autoDiscardable: desiredAutoDiscardable }),
          );
        }
      }
    };

    const computeDesiredPollIntervalMs = () => {
      if (disposed || !policy.globalEnabled) return 0;
      const now = getNow();
      let hasWarmTab = false;

      for (const entry of registry.tabs.values()) {
        if (entry.discarded || entry.frozen) continue;
        const hasAnyPort = Boolean(entry.port || entry.subframePorts?.size > 0);
        if (!hasAnyPort) continue;
        if (!isEntryEffectiveEnabled(entry, policy.globalEnabled)) continue;
        if (entry.breakerState && entry.breakerState !== BREAKER_STATES.CLOSED) continue;
        // Foreground visible tabs (isHidden === false) run native MutationObserver & timers unthrottled;
        // avoid spinning a no-op setInterval inside SW unless background/unknown tabs or scheduled timers exist.
        if (entry.isHidden === false && entry.timers.size === 0) continue;

        let subframeStreaming = false;
        if (entry.subframePorts?.size > 0) {
          for (const sub of entry.subframePorts.values()) {
            if (sub.isStreamingActive) {
              subframeStreaming = true;
              break;
            }
          }
        }
        const idleMs = Math.max(0, now - (entry.lastActivityAt || entry.lastSeenAt || now));
        if (entry.isStreamingActive || subframeStreaming || entry.timers.size > 0 || idleMs < ACTIVE_WINDOW_MS) {
          return SW_ACTIVE_POLL_INTERVAL_MS;
        }
        if (idleMs < COLD_IDLE_WINDOW_MS) {
          hasWarmTab = true;
        }
      }
      return hasWarmTab ? SW_WARM_IDLE_POLL_INTERVAL_MS : 0;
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
      const desiredMs = computeDesiredPollIntervalMs();
      if (desiredMs <= 0) {
        stopActivePoll();
        return;
      }
      if (activePollHandle !== null && currentPollIntervalMs === desiredMs) return;

      stopActivePoll();
      currentPollIntervalMs = desiredMs;
      activePollHandle = timers.setPoll(() => {
        const nextDesired = computeDesiredPollIntervalMs();
        if (disposed || nextDesired <= 0) {
          stopActivePoll();
          return;
        }
        const sentAt = getNow();
        for (const entry of registry.tabs.values()) {
          if (
            !entry.discarded &&
            !entry.frozen &&
            (entry.port || entry.subframePorts?.size > 0) &&
            entry.isHidden !== false &&
            isEntryEffectiveEnabled(entry, policy.globalEnabled) &&
            entry.breakerState === BREAKER_STATES.CLOSED
          ) {
            broadcastToTabPorts(entry, {
              type: MSG_TYPES.WAKE_TICK,
              reason: 'sw_active_poll',
              sentAt,
            });
          }
        }
        if (nextDesired !== currentPollIntervalMs) {
          ensureActivePoll();
        }
      }, desiredMs);

      activePollHandle?.unref?.();
    };

    const persistSessionSnapshots = async () => {
      const sessionArea = chromeApi?.storage?.session;
      if (disposed || !sessionArea || typeof sessionArea.set !== 'function') return;
      const snapshots = registry.listSnapshots();
      const sig = JSON.stringify(
        snapshots.map((s) => [
          s.tabId,
          s.url,
          s.title,
          s.routePath,
          s.discarded,
          s.frozen,
          s.approvedCount,
          s.breakerState,
          s.breakerReason,
          s.tabEnabledOverride,
          s.isStreamingActive,
          s.connected,
        ]),
      );
      if (sig === lastPersistedSignature) return;
      lastPersistedSignature = sig;
      await invokeChromeMethod(sessionArea, sessionArea.set, { [SESSION_KEY_TABS]: snapshots });
    };

    const broadcastToTabPorts = (entry, payload) => {
      if (!entry) return false;
      let anyDelivered = false;
      if (entry.port && safePortPost(entry.port, payload)) {
        anyDelivered = true;
      }
      if (entry.subframePorts?.size > 0) {
        for (const subPort of entry.subframePorts.keys()) {
          if (safePortPost(subPort, payload)) {
            anyDelivered = true;
          }
        }
      }
      return anyDelivered;
    };

    const syncTopFrameApprovedCount = (entry) => {
      if (!entry?.port) return;
      safePortPost(entry.port, {
        type: MSG_TYPES.SYNC_APPROVED_COUNT,
        approvedCount: entry.approvedCount,
        subframeApprovedCount: entry.subframeApprovedCount || 0,
        subframeBreakerState: entry.subframeBreakerState || BREAKER_STATES.CLOSED,
        subframeBreakerReason: entry.subframeBreakerReason || '',
      });
    };

    const syncSubframeEligibility = (entry) => {
      if (!entry || !(entry.subframePorts?.size > 0)) return;
      const desiredSubOverride = isEligibleChatRoute(entry.routePath)
        ? entry.tabEnabledOverride
        : false;
      for (const subPort of entry.subframePorts.keys()) {
        safePortPost(subPort, { type: MSG_TYPES.SET_TAB_OVERRIDE, enabled: desiredSubOverride });
      }
    };

    const getRemainingUpdateBusyMs = () => {
      if (disposed || !policy.globalEnabled) return 0;
      const now = getNow();
      let maxWaitMs = 0;

      for (const entry of registry.tabs.values()) {
        if (entry.discarded || entry.frozen) continue;
        if (!isEntryEffectiveEnabled(entry, policy.globalEnabled)) continue;
        if (entry.breakerState && entry.breakerState !== BREAKER_STATES.CLOSED) continue;

        let subframeStreaming = false;
        if (entry.subframePorts?.size > 0) {
          for (const sub of entry.subframePorts.values()) {
            if (sub.isStreamingActive) {
              subframeStreaming = true;
              break;
            }
          }
        }

        if (entry.isStreamingActive || subframeStreaming || entry.timers.size > 0) {
          maxWaitMs = Math.max(maxWaitMs, UPDATE_QUIET_WINDOW_MS);
          continue;
        }
        if (entry.lastBusyActivityAt > 0) {
          const elapsed = Math.max(0, now - entry.lastBusyActivityAt);
          if (elapsed < UPDATE_QUIET_WINDOW_MS) {
            maxWaitMs = Math.max(maxWaitMs, UPDATE_QUIET_WINDOW_MS - elapsed + 25);
          }
        }
      }
      return maxWaitMs;
    };

    const clearPendingUpdateTimer = () => {
      if (pendingUpdateTimer !== null) {
        timers.clearTimer(pendingUpdateTimer);
        pendingUpdateTimer = null;
      }
    };

    const maybeApplyPendingUpdate = () => {
      if (disposed || !pendingUpdateVersion || !hydrated) return false;
      const remainingBusyMs = getRemainingUpdateBusyMs();
      if (remainingBusyMs <= 0) {
        clearPendingUpdateTimer();
        pendingUpdateVersion = null;
        void safeAsync(() => chromeApi?.runtime?.reload?.());
        return true;
      }
      clearPendingUpdateTimer();
      pendingUpdateTimer = timers.setTimer(() => {
        pendingUpdateTimer = null;
        maybeApplyPendingUpdate();
      }, remainingBusyMs);
      pendingUpdateTimer?.unref?.();
      return false;
    };

    const refreshAllSideEffects = () => {
      for (const entry of registry.tabs.values()) {
        syncTabSideEffects(entry);
      }
      ensureActivePoll();
      maybeApplyPendingUpdate();
    };

    const isWithinInjectCooldown = (tabId) => {
      const prev = lastInjectedAtByTab.get(tabId);
      if (prev === undefined) return false;
      const elapsed = getNow() - prev;
      return elapsed >= 0 && elapsed < HEAL_REINJECT_COOLDOWN_MS;
    };

    const injectScriptsIntoTab = async (tabId) => {
      if (disposed || !chromeApi?.scripting?.executeScript) return;
      if (isWithinInjectCooldown(tabId)) return;
      lastInjectedAtByTab.set(tabId, getNow());

      const prevMutex = injectMutex;
      let releaseMutex;
      injectMutex = new Promise((resolve) => {
        releaseMutex = resolve;
      });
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

    const pingTabBounded = async (tabId) => {
      const rpcPromise = sendTabRpc(
        chromeApi,
        tabId,
        {
          type: MSG_TYPES.PING,
          ts: getNow(),
        },
        { frameId: 0 },
      );
      let timeoutId = null;
      try {
        const timeoutPromise = new Promise((resolve) => {
          timeoutId = timers.setTimer(() => {
            timeoutId = null;
            resolve({ ok: false, response: null, timedOut: true });
          }, HEAL_PING_TIMEOUT_MS);
        });
        return await Promise.race([rpcPromise, timeoutPromise]);
      } finally {
        if (timeoutId !== null) {
          timers.clearTimer(timeoutId);
        }
      }
    };

    const healSingleTab = async (tabId) => {
      if (disposed) return;
      const inflight = healingPromises.get(tabId);
      if (inflight) {
        await inflight;
        return;
      }
      const entry = registry.get(tabId);
      if (!entry || entry.port || entry.discarded || entry.frozen || entry.loading) return;
      if (isWithinInjectCooldown(tabId)) return;

      const task = (async () => {
        if (typeof chromeApi?.tabs?.sendMessage === 'function') {
          const pingRes = await pingTabBounded(tabId);
          if (pingRes.ok) {
            if (!disposed && pingRes.response?.telemetry) {
              const updated = registry.updateTelemetry(tabId, pingRes.response.telemetry);
              if (updated) {
                syncTabSideEffects(updated);
                ensureActivePoll();
                void persistSessionSnapshots();
              }
            }
            return;
          }
        }

        const latest = registry.get(tabId);
        if (!disposed && latest && !latest.port && !latest.discarded && !latest.frozen && !latest.loading) {
          await injectScriptsIntoTab(tabId);
        }
      })();

      healingPromises.set(tabId, task);
      try {
        await task;
      } finally {
        if (healingPromises.get(tabId) === task) {
          healingPromises.delete(tabId);
        }
      }
    };

    const healDisconnectedTabs = async (healMode = 'none') => {
      if (disposed || healMode === 'none') return;
      const tasks = [];
      for (const entry of registry.tabs.values()) {
        if (disposed) break;
        if (entry.port || entry.discarded || entry.frozen || entry.loading) continue;
        if (healMode === 'orphans') {
          if (entry.sessionId || typeof chromeApi?.scripting?.executeScript !== 'function') {
            continue;
          }
        } else if (healMode === 'active_cold_boot') {
          if (!shouldProtectTabFromDiscard(entry, policy.globalEnabled)) {
            continue;
          }
        }
        tasks.push(healSingleTab(entry.tabId));
      }
      if (tasks.length > 0) {
        await Promise.all(tasks);
      }
    };

    const applyOpenTabsReconciliation = (openTabs) => {
      if (!Array.isArray(openTabs)) return false;
      const diff = registry.reconcileBrowserTabs(openTabs);
      for (let i = 0; i < diff.removedIds.length; i++) {
        const removedId = diff.removedIds[i];
        lastDiscardSettingByTab.delete(removedId);
        lastBadgeByTab.delete(removedId);
      }
      if (diff.changed) {
        refreshAllSideEffects();
        void persistSessionSnapshots();
      }
      return diff.changed;
    };

    const reconcileOpenGeminiTabs = async ({ healMode = 'none', awaitHeal = false } = {}) => {
      if (disposed || !chromeApi?.tabs?.query) {
        if (awaitHeal) await healDisconnectedTabs(healMode);
        else void healDisconnectedTabs(healMode);
        return;
      }

      if (!reconcileInFlight) {
        reconcileInFlight = (async () => {
          try {
            const openTabs = await queryGeminiTabs(chromeApi);
            if (!disposed && openTabs) {
              applyOpenTabsReconciliation(openTabs);
            }
          } finally {
            reconcileInFlight = null;
          }
        })();
      }

      await reconcileInFlight;
      if (awaitHeal) {
        await healDisconnectedTabs(healMode);
      } else {
        void healDisconnectedTabs(healMode);
      }
    };

    const hydrateInitialState = async () => {
      const [storedPolicy, storedSessionTabs, openTabs] = await Promise.all([
        readStorageKey(chromeApi?.storage?.local, chromeApi, STORAGE_KEY_POLICY),
        readStorageKey(chromeApi?.storage?.session, chromeApi, SESSION_KEY_TABS),
        chromeApi?.tabs?.query ? queryGeminiTabs(chromeApi) : Promise.resolve(null),
      ]);

      if (!disposed) {
        if (storedPolicy !== undefined) {
          policy = normalizePolicyConfig(storedPolicy);
        }
        if (Array.isArray(storedSessionTabs)) {
          registry.hydrateFromSession(storedSessionTabs);
        }
        if (Array.isArray(openTabs)) {
          applyOpenTabsReconciliation(openTabs);
        }
        tabsHydrated = true;
        hydrated = true;
        refreshAllSideEffects();
        void persistSessionSnapshots();
        if (policy.globalEnabled) {
          void healDisconnectedTabs('active_cold_boot');
        }
      } else {
        tabsHydrated = true;
        hydrated = true;
      }
    };

    const ready = hydrateInitialState();

    const injectIntoExistingGeminiTabs = async () => {
      if (!chromeApi?.tabs?.query || !chromeApi?.scripting?.executeScript) return;
      const openTabs = await queryGeminiTabs(chromeApi);
      if (!Array.isArray(openTabs)) return;
      applyOpenTabsReconciliation(openTabs);
      for (let i = 0; i < openTabs.length; i++) {
        const tab = openTabs[i];
        if (!tab || typeof tab.id !== 'number' || tab.discarded === true || tab.frozen === true) continue;
        const inflight = healingPromises.get(tab.id);
        if (inflight) {
          await inflight;
        }
        await injectScriptsIntoTab(tab.id);
      }
    };

    const flushPendingCommandsToPort = (entry, { clearFlags = true } = {}) => {
      if (!entry || (!entry.port && !(entry.subframePorts?.size > 0))) return;
      if (entry.pendingSyncOverride) {
        const ok = broadcastToTabPorts(entry, {
          type: MSG_TYPES.SET_TAB_OVERRIDE,
          enabled: entry.tabEnabledOverride,
        });
        if (ok && clearFlags) {
          entry.pendingSyncOverride = false;
        }
      }
      if (entry.pendingSyncReset) {
        const ok = broadcastToTabPorts(entry, { type: MSG_TYPES.RESET_TAB_BREAKER });
        if (ok && clearFlags) {
          entry.pendingSyncReset = false;
        }
      }
    };

    const sendDirectTabMessage = async (tabId, payload) => {
      const res = await sendTabRpc(chromeApi, tabId, payload);
      return res.ok;
    };

    const resolveTargetTabId = (msg, sender) => {
      if (typeof msg.tabId === 'number' && Number.isFinite(msg.tabId)) return msg.tabId;
      if (typeof sender?.tab?.id === 'number') return sender.tab.id;
      if (typeof msg.sessionId === 'string') return registry.findTabIdBySessionId(msg.sessionId);
      return null;
    };

    const applySingleTabOverride = (targetTabId, rawEnabled, isolateOthers = false) => {
      if (isolateOthers) {
        for (const other of registry.tabs.values()) {
          if (other.tabId === targetTabId) continue;
          if (other.tabEnabledOverride !== false) {
            registry.setTabOverride(other.tabId, false);
            syncTabSideEffects(other);
            const pausedDelivered = broadcastToTabPorts(other, {
              type: MSG_TYPES.SET_TAB_OVERRIDE,
              enabled: false,
            });
            if (!pausedDelivered) other.pendingSyncOverride = true;
          }
        }
      }

      const effectiveGlobal = isolateOthers ? true : policy.globalEnabled;
      const normalizedOverride = normalizeTabOverride(rawEnabled, effectiveGlobal);
      const entry = registry.setTabOverride(targetTabId, normalizedOverride);
      if (!entry) return { ok: false, tabId: targetTabId, reason: 'tab_not_found', entry: null };

      if (isolateOthers && !policy.globalEnabled) {
        policy = normalizePolicyConfig({ ...policy, globalEnabled: true });
        if (chromeApi?.storage?.local?.set) {
          void invokeChromeMethod(chromeApi.storage.local, chromeApi.storage.local.set, {
            [STORAGE_KEY_POLICY]: policy,
          });
        }
      }

      syncTabSideEffects(entry);
      ensureActivePoll();
      const payload = { type: MSG_TYPES.SET_TAB_OVERRIDE, enabled: normalizedOverride };
      const delivered = broadcastToTabPorts(entry, payload);
      if (!delivered) entry.pendingSyncOverride = true;
      void persistSessionSnapshots();
      return {
        ok: delivered,
        queued: !delivered,
        tabId: targetTabId,
        enabled: normalizedOverride,
        entry,
        payload,
      };
    };

    const applyResetBreaker = (targetTabId) => {
      const entry = registry.resetBreaker(targetTabId);
      if (!entry) return { ok: false, tabId: targetTabId, reason: 'tab_not_found', entry: null };
      syncTabSideEffects(entry);
      ensureActivePoll();
      const payload = { type: MSG_TYPES.RESET_TAB_BREAKER };
      const delivered = broadcastToTabPorts(entry, payload);
      if (!delivered) entry.pendingSyncReset = true;
      void persistSessionSnapshots();
      return { ok: delivered, queued: !delivered, tabId: targetTabId, entry, payload };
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
        await reconcileOpenGeminiTabs({ healMode: 'disconnected' });
      })();
    };

    const onStorageChanged = (changes, areaName) => {
      if (areaName && areaName !== 'local') return;
      if (!changes || !(STORAGE_KEY_POLICY in changes)) return;
      policy = normalizePolicyConfig(changes[STORAGE_KEY_POLICY]?.newValue);
      refreshAllSideEffects();
    };

    const onConnect = (port) => {
      if (!port || port.name !== PORT_NAME_KEEPALIVE) return;
      const tabId = port.sender?.tab?.id;
      if (typeof tabId !== 'number' || !Number.isFinite(tabId)) return;
      const isSubframe = typeof port.sender?.frameId === 'number' && port.sender.frameId > 0;

      if (isSubframe) {
        const entry = registry.attachSubframePort(tabId, port, {
          url: port.sender?.tab?.url,
          title: port.sender?.tab?.title,
        });
        if (entry.tabEnabledOverride !== null || !isEligibleChatRoute(entry.routePath)) {
          const subEffectiveOverride = !isEligibleChatRoute(entry.routePath)
            ? false
            : entry.tabEnabledOverride;
          safePortPost(port, { type: MSG_TYPES.SET_TAB_OVERRIDE, enabled: subEffectiveOverride });
        }
        ensureActivePoll();

        const onSubframeMessage = (msg) => {
          if (!msg || typeof msg !== 'object') return;
          switch (msg.type) {
            case MSG_TYPES.TAB_READY:
            case MSG_TYPES.TAB_TELEMETRY: {
              const priorEntry = registry.get(tabId);
              const prevSubCount = priorEntry?.subframeApprovedCount ?? 0;
              const prevSubBreaker = priorEntry?.subframeBreakerState ?? BREAKER_STATES.CLOSED;
              const updated = registry.updateSubframeTelemetry(tabId, port, msg);
              if (updated) {
                if (
                  updated.subframeApprovedCount !== prevSubCount ||
                  updated.subframeBreakerState !== prevSubBreaker
                ) {
                  syncTopFrameApprovedCount(updated);
                }
                syncTabSideEffects(updated);
                ensureActivePoll();
                maybeApplyPendingUpdate();
                void persistSessionSnapshots();
              }
              break;
            }
            case MSG_TYPES.SCHEDULE_TICK: {
              const subInfo = registry.get(tabId)?.subframePorts?.get(port);
              const subId = subInfo?.subId ?? 0;
              const reason = `sf:${subId}:${msg.reason ?? 'tick'}`;
              registry.scheduleTick(tabId, msg.delayMs, reason, () => {
                safePortPost(port, {
                  type: MSG_TYPES.WAKE_TICK,
                  reason: msg.reason ?? 'tick',
                  sentAt: getNow(),
                });
              });
              ensureActivePoll();
              break;
            }
            case MSG_TYPES.PING: {
              safePortPost(port, { type: MSG_TYPES.PONG, ts: getNow() });
              break;
            }
            default:
              break;
          }
        };

        const onSubframeDisconnect = () => {
          const prevSubBreaker = registry.get(tabId)?.subframeBreakerState ?? BREAKER_STATES.CLOSED;
          if (registry.detachSubframePort(tabId, port)) {
            const cur = registry.get(tabId);
            if (cur && cur.subframeBreakerState !== prevSubBreaker) {
              syncTopFrameApprovedCount(cur);
              syncTabSideEffects(cur);
            }
            ensureActivePoll();
            maybeApplyPendingUpdate();
            void persistSessionSnapshots();
          }
        };

        port.onMessage?.addListener?.(onSubframeMessage);
        port.onDisconnect?.addListener?.(onSubframeDisconnect);
        return;
      }

      const syncConnectedEntry = (targetEntry, { clearFlags = false } = {}) => {
        if (!targetEntry) return;
        flushPendingCommandsToPort(targetEntry, { clearFlags });
        syncTabSideEffects(targetEntry);
        ensureActivePoll();
        void persistSessionSnapshots();
      };

      lastInjectedAtByTab.delete(tabId);
      const entry = registry.attachPort(tabId, port, {
        url: port.sender?.tab?.url,
        title: port.sender?.tab?.title,
      });
      // Keep pendingSync flags armed until TAB_READY is processed so an in-flight pre-connect TAB_READY
      // snapshot cannot overwrite an offline pause/reset command back to stale null/TRIPPED state!
      flushPendingCommandsToPort(entry, { clearFlags: false });
      if (entry.subframeApprovedCount > 0 || entry.subframeBreakerState !== BREAKER_STATES.CLOSED) {
        syncTopFrameApprovedCount(entry);
      }
      syncTabSideEffects(entry);
      ensureActivePoll();

      if (hydrated) {
        void persistSessionSnapshots();
      } else {
        void (async () => {
          await ready;
          if (!disposed) syncConnectedEntry(registry.get(tabId), { clearFlags: false });
        })();
      }

      const onPortMessage = (msg) => {
        if (!msg || typeof msg !== 'object') return;
        switch (msg.type) {
          case MSG_TYPES.TAB_READY:
          case MSG_TYPES.TAB_TELEMETRY: {
            const priorEntry = registry.get(tabId);
            const prevSessionId = priorEntry?.sessionId || '';
            const prevRoutePath = priorEntry?.routePath || '';
            const prevOverride = priorEntry?.tabEnabledOverride ?? null;
            const prevSubCount = priorEntry?.subframeApprovedCount ?? 0;
            const updated = registry.updateTelemetry(tabId, msg);
            if (updated) {
              if (msg.type === MSG_TYPES.TAB_READY) {
                if (prevSessionId && updated.sessionId && updated.sessionId !== prevSessionId) {
                  lastBadgeByTab.delete(tabId);
                }
                flushPendingCommandsToPort(updated, { clearFlags: true });
                if (
                  updated.subframeApprovedCount > 0 ||
                  updated.subframeApprovedCount !== prevSubCount ||
                  updated.subframeBreakerState !== BREAKER_STATES.CLOSED
                ) {
                  syncTopFrameApprovedCount(updated);
                }
                syncSubframeEligibility(updated);
              } else {
                if (updated.subframeApprovedCount !== prevSubCount) {
                  syncTopFrameApprovedCount(updated);
                }
                if (
                  updated.tabEnabledOverride !== prevOverride ||
                  updated.routePath !== prevRoutePath
                ) {
                  syncSubframeEligibility(updated);
                }
                if (updated.pendingSyncOverride || updated.pendingSyncReset) {
                  const raw =
                    msg.payload && typeof msg.payload === 'object' ? msg.payload : msg;
                  if (
                    updated.pendingSyncOverride &&
                    raw.tabEnabledOverride === updated.tabEnabledOverride
                  ) {
                    updated.pendingSyncOverride = false;
                  }
                  if (
                    updated.pendingSyncReset &&
                    raw.breakerState === BREAKER_STATES.CLOSED
                  ) {
                    updated.pendingSyncReset = false;
                  }
                }
              }
              syncTabSideEffects(updated);
              ensureActivePoll();
              maybeApplyPendingUpdate();
              void persistSessionSnapshots();
            }
            break;
          }
          case MSG_TYPES.SCHEDULE_TICK: {
            const reason = msg.reason ?? 'tick';
            registry.scheduleTick(tabId, msg.delayMs, reason, (currentEntry) => {
              broadcastToTabPorts(currentEntry, {
                type: MSG_TYPES.WAKE_TICK,
                reason,
                sentAt: getNow(),
              });
            });
            ensureActivePoll();
            break;
          }
          case MSG_TYPES.PING: {
            const current = registry.get(tabId);
            safePortPost(current?.port ?? port, { type: MSG_TYPES.PONG, ts: getNow() });
            break;
          }
          default:
            break;
        }
      };

      const onPortDisconnect = () => {
        if (registry.detachPort(tabId, port)) {
          ensureActivePoll();
          maybeApplyPendingUpdate();
          void persistSessionSnapshots();
        }
      };

      port.onMessage?.addListener?.(onPortMessage);
      port.onDisconnect?.addListener?.(onPortDisconnect);
    };

    const onTabRemoved = (tabId) => {
      healingPromises.delete(tabId);
      lastInjectedAtByTab.delete(tabId);
      lastDiscardSettingByTab.delete(tabId);
      lastBadgeByTab.delete(tabId);
      if (registry.removeTab(tabId)) {
        ensureActivePoll();
        maybeApplyPendingUpdate();
        void persistSessionSnapshots();
      }
    };

    const onTabReplaced = (addedTabId, removedTabId) => {
      healingPromises.delete(removedTabId);
      lastInjectedAtByTab.delete(removedTabId);
      lastDiscardSettingByTab.delete(removedTabId);
      lastBadgeByTab.delete(removedTabId);
      const migrated = registry.replaceTab(addedTabId, removedTabId);
      if (migrated) {
        syncTabSideEffects(migrated);
        ensureActivePoll();
        maybeApplyPendingUpdate();
        void persistSessionSnapshots();
      }
      void reconcileOpenGeminiTabs({ healMode: 'none' });
    };

    const onTabUpdated = (_tabId, changeInfo, tab) => {
      if (!tab || typeof tab.id !== 'number') return;
      const effectiveUrl = tab.url || tab.pendingUrl || '';
      if (typeof effectiveUrl !== 'string' || !effectiveUrl.startsWith('https://gemini.google.com/')) {
        return;
      }
      if (
        changeInfo?.status === 'complete' ||
        typeof changeInfo?.title === 'string' ||
        typeof changeInfo?.discarded === 'boolean' ||
        typeof changeInfo?.frozen === 'boolean'
      ) {
        if (changeInfo?.status === 'complete' || changeInfo?.frozen === false) {
          lastInjectedAtByTab.delete(tab.id);
        }
        const healMode =
          changeInfo?.frozen === false
            ? 'disconnected'
            : changeInfo?.status === 'complete'
              ? 'orphans'
              : 'none';
        void reconcileOpenGeminiTabs({ healMode });
      }
    };

    const executeControlMessage = (msg, sender) => {
      const targetTabId = resolveTargetTabId(msg, sender);
      if (targetTabId === null) {
        return { ok: false, tabId: msg.tabId, reason: 'tab_not_found', entry: null };
      }
      return msg.type === MSG_TYPES.RESET_TAB_BREAKER
        ? applyResetBreaker(targetTabId)
        : applySingleTabOverride(targetTabId, msg.enabled, Boolean(msg.isolateOthers));
    };

    const finalizeControlDelivery = async (msg, res, sendResponse) => {
      let delivered = res.ok;
      if (!delivered && res.entry) {
        delivered = await sendDirectTabMessage(res.entry.tabId, res.payload);
        if (delivered) {
          if (msg.type === MSG_TYPES.RESET_TAB_BREAKER) res.entry.pendingSyncReset = false;
          else res.entry.pendingSyncOverride = false;
        }
      }
      sendResponse?.({
        ok: delivered,
        queued: !delivered,
        tabId: res.tabId,
        ...(msg.type === MSG_TYPES.SET_TAB_OVERRIDE ? { enabled: res.enabled } : {}),
      });
    };

    const onRuntimeMessage = (msg, sender, sendResponse) => {
      if (!msg || typeof msg !== 'object') return false;

      if (msg.type === MSG_TYPES.QUERY_ALL_TABS) {
        const explicitHeal = msg.heal === 'disconnected' || msg.heal === 'all';
        const healMode = explicitHeal ? 'disconnected' : 'orphans';

        if (!tabsHydrated || (!hydrated && registry.size === 0)) {
          void (async () => {
            await ready;
            await reconcileOpenGeminiTabs({ healMode, awaitHeal: explicitHeal });
            sendResponse?.({ ok: true, tabs: registry.listSnapshots() });
          })();
          return true;
        }

        if ((explicitHeal || registry.size === 0) && typeof chromeApi?.tabs?.query === 'function') {
          void (async () => {
            await reconcileOpenGeminiTabs({ healMode, awaitHeal: explicitHeal });
            sendResponse?.({ ok: true, tabs: registry.listSnapshots() });
          })();
          return true;
        }

        sendResponse?.({ ok: true, tabs: registry.listSnapshots() });
        void reconcileOpenGeminiTabs({ healMode });
        return false;
      }

      if (msg.type === MSG_TYPES.RESET_TAB_BREAKER || msg.type === MSG_TYPES.SET_TAB_OVERRIDE) {
        const targetTabId = resolveTargetTabId(msg, sender);
        if (hydrated || (targetTabId !== null && registry.get(targetTabId))) {
          const syncRes = executeControlMessage(msg, sender);
          if (!syncRes.entry) {
            sendResponse?.({ ok: false, tabId: msg.tabId, reason: 'tab_not_found' });
            return false;
          }
          if (syncRes.ok || typeof chromeApi?.tabs?.sendMessage !== 'function') {
            sendResponse?.({
              ok: syncRes.ok,
              queued: syncRes.queued,
              tabId: syncRes.tabId,
              ...(msg.type === MSG_TYPES.SET_TAB_OVERRIDE ? { enabled: syncRes.enabled } : {}),
            });
            return false;
          }
          void finalizeControlDelivery(msg, syncRes, sendResponse);
          return true;
        }

        void (async () => {
          await ready;
          const res = executeControlMessage(msg, sender);
          if (!res.entry) {
            sendResponse?.({ ok: false, tabId: msg.tabId, reason: 'tab_not_found' });
            return;
          }
          await finalizeControlDelivery(msg, res, sendResponse);
        })();
        return true;
      }

      return false;
    };

    const onUpdateAvailable = (details) => {
      if (disposed) return;
      pendingUpdateVersion =
        typeof details?.version === 'string' && details.version.length > 0
          ? details.version
          : 'pending';
      maybeApplyPendingUpdate();
    };

    const broadcastAlarmPing = () => {
      const ts = getNow();
      for (const entry of registry.tabs.values()) {
        if (entry.discarded || entry.frozen) continue;
        if (entry.port || entry.subframePorts?.size > 0) {
          broadcastToTabPorts(entry, {
            type: MSG_TYPES.PING,
            ts,
            rotateIntervalMs: PORT_ROTATE_INTERVAL_MS,
          });
        } else if (isEntryEffectiveEnabled(entry, policy.globalEnabled)) {
          void healSingleTab(entry.tabId);
        }
      }
    };

    const onAlarm = (alarm) => {
      if (alarm?.name !== SW_HEARTBEAT_ALARM_NAME) return;
      if (maybeApplyPendingUpdate()) return;
      const healMode = policy.globalEnabled ? 'disconnected' : 'none';
      if (tabsHydrated) {
        broadcastAlarmPing();
        void reconcileOpenGeminiTabs({ healMode });
        return;
      }
      void (async () => {
        await ready;
        if (maybeApplyPendingUpdate()) return;
        await reconcileOpenGeminiTabs({ healMode: policy.globalEnabled ? 'disconnected' : 'none' });
        broadcastAlarmPing();
      })();
    };

    chromeApi?.runtime?.onInstalled?.addListener?.(onInstalled);
    chromeApi?.runtime?.onUpdateAvailable?.addListener?.(onUpdateAvailable);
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
      clearPendingUpdateTimer();
      pendingUpdateVersion = null;
      healingPromises.clear();
      lastInjectedAtByTab.clear();
      chromeApi?.runtime?.onInstalled?.removeListener?.(onInstalled);
      chromeApi?.runtime?.onUpdateAvailable?.removeListener?.(onUpdateAvailable);
      chromeApi?.runtime?.onStartup?.removeListener?.(onStartup);
      chromeApi?.runtime?.onConnect?.removeListener?.(onConnect);
      chromeApi?.runtime?.onMessage?.removeListener?.(onRuntimeMessage);
      chromeApi?.tabs?.onRemoved?.removeListener?.(onTabRemoved);
      chromeApi?.tabs?.onReplaced?.removeListener?.(onTabReplaced);
      chromeApi?.tabs?.onUpdated?.removeListener?.(onTabUpdated);
      chromeApi?.storage?.onChanged?.removeListener?.(onStorageChanged);
      chromeApi?.alarms?.onAlarm?.removeListener?.(onAlarm);
      registry.dispose();
    };

    return {
      registry,
      ready,
      reconcileOpenGeminiTabs,
      injectIntoExistingGeminiTabs,
      getPollIntervalMs: () => currentPollIntervalMs,
      getPendingUpdateVersion: () => pendingUpdateVersion,
      dispose,
    };
  }

  if (globalThis.chrome?.runtime?.onConnect) {
    initBackgroundServiceWorker();
  }

  return Object.freeze({ SW_ACTIVE_POLL_INTERVAL_MS, SW_WARM_IDLE_POLL_INTERVAL_MS, UPDATE_QUIET_WINDOW_MS, initBackgroundServiceWorker });
})();

const { SW_ACTIVE_POLL_INTERVAL_MS, SW_WARM_IDLE_POLL_INTERVAL_MS, UPDATE_QUIET_WINDOW_MS, initBackgroundServiceWorker } = __gwap_m4_service_worker;
export { SW_ACTIVE_POLL_INTERVAL_MS, SW_WARM_IDLE_POLL_INTERVAL_MS, UPDATE_QUIET_WINDOW_MS, initBackgroundServiceWorker };
