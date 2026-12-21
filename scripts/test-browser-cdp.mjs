import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from './build.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

function resolveChromeBinary() {
  const candidates = [
    process.env.CHROME_BIN,
    '/usr/bin/chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  for (const bin of candidates) {
    if (fs.existsSync(bin)) return bin;
  }
  throw new Error('No Chromium/Chrome binary found (set CHROME_BIN)');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(predicate, { timeoutMs = 8000, intervalMs = 60, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastVal;
  let lastErr;
  while (Date.now() < deadline) {
    try {
      lastVal = await predicate();
      if (lastVal) return lastVal;
    } catch (err) {
      lastErr = err;
    }
    await sleep(intervalMs);
  }
  const suffix = lastErr ? ` (last error: ${lastErr.message})` : ` (last value: ${JSON.stringify(lastVal)})`;
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}${suffix}`);
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.eventHandlers = new Map();
    this.openPromise = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', () => resolve());
      this.ws.addEventListener('error', (err) => reject(err));
    });
    this.ws.addEventListener('message', (evt) => {
      const msg = JSON.parse(String(evt.data));
      if (typeof msg.id === 'number') {
        const entry = this.pending.get(msg.id);
        if (entry) {
          this.pending.delete(msg.id);
          if (msg.error) entry.reject(new Error(`${msg.error.message} (${JSON.stringify(msg.error)})`));
          else entry.resolve(msg.result ?? {});
        }
        return;
      }
      if (msg.method) {
        const list = this.eventHandlers.get(msg.method);
        if (list) {
          for (const fn of Array.from(list)) {
            void fn(msg.params ?? {}, msg.sessionId ?? null);
          }
        }
      }
    });
  }

  async ready() {
    await this.openPromise;
    return this;
  }

  on(method, fn) {
    if (!this.eventHandlers.has(method)) {
      this.eventHandlers.set(method, new Set());
    }
    this.eventHandlers.get(method).add(fn);
  }

  send(method, params = {}, sessionId = null) {
    const id = this.nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify(payload));
    });
  }

  async evalInSession(sessionId, expression, contextId = null) {
    const params = {
      expression,
      returnByValue: true,
      awaitPromise: true,
    };
    if (typeof contextId === 'number') {
      params.contextId = contextId;
    }
    const res = await this.send('Runtime.evaluate', params, sessionId);
    if (res.exceptionDetails) {
      throw new Error(`Runtime.evaluate exception: ${JSON.stringify(res.exceptionDetails)}`);
    }
    return res.result?.value;
  }

  close() {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

const HOST_PAGES = {
  '/agent/cdp-e2e': `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>Gemini Agent Mode E2E</title>
  <style>
    @keyframes gwapEnterAnim {
      0% { opacity: 0; pointer-events: none; transform: translateY(6px); }
      75% { opacity: 0; pointer-events: none; }
      100% { opacity: 1; pointer-events: auto; transform: translateY(0); }
    }
    .anim-enter {
      animation: gwapEnterAnim 250ms linear forwards;
    }
    button { padding: 8px 14px; margin: 4px; }
  </style>
</head>
<body>
  <div id="app-root">
    <section id="card-anim-1" class="anim-enter" data-card-style="draftApproval" data-test-id="confirmation-action-card">
      <h3>运行命令</h3>
      <div data-test-id="confirmation-body"><p>Execute git status</p></div>
      <div>
        <button id="btn-allow-1" type="button"><span>允许</span></button>
        <button id="btn-deny-1" type="button"><span>不允许</span></button>
      </div>
    </section>
  </div>
  <script>
    window.__clicks = {};
    document.addEventListener('click', (e) => {
      const btn = e.target.closest && e.target.closest('button');
      if (btn && btn.id) {
        window.__clicks[btn.id] = (window.__clicks[btn.id] || 0) + 1;
        if (btn.dataset.autoRemove !== 'false') {
          const card = btn.closest('section');
          if (card) setTimeout(() => card.remove(), 30);
        }
      }
    }, true);
  </script>
</body>
</html>`,
  '/agent/bg-unfocused': `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>Unfocused Background Long Chat E2E</title>
  <style>
    .spacer { height: 4200px; }
    .cv-turn { content-visibility: auto; contain-intrinsic-size: 400px; }
    .fade-pending { opacity: 0; pointer-events: none; transition: opacity 250ms ease; }
    .fade-active { opacity: 1; pointer-events: auto; }
    .hard-hidden { display: none; }
  </style>
</head>
<body>
  <main id="bg-app-root">
    <div class="spacer"></div>
  </main>
  <script>
    window.__bgClicks = {};
    document.getElementById('bg-app-root').addEventListener('click', (e) => {
      const btn = e.target.closest && e.target.closest('button');
      if (btn && btn.id) {
        window.__bgClicks[btn.id] = {
          count: (window.__bgClicks[btn.id]?.count || 0) + 1,
          hiddenAtClick: document.hidden,
        };
      }
    }, true);
  </script>
</body>
</html>`,
  '/agent/fg-to-bg-stream': `<!DOCTYPE html>
<html lang="zh-CN">
<head><meta charset="utf-8" /><title>OwnClass v2.2 全链路验收 - Google Gemini</title></head>
<body>
  <main id="stream-root"><p>Streaming verification...</p></main>
  <script>
    window.__streamClicks = 0;
    let rafScheduled = false;
    let streamingActive = true;
    const renderQueue = [];
    function scheduleRender(fn) {
      if (fn) renderQueue.push(fn);
      if (!rafScheduled) {
        rafScheduled = true;
        requestAnimationFrame(() => {
          rafScheduled = false;
          const tasks = renderQueue.splice(0);
          for (let i = 0; i < tasks.length; i++) tasks[i]();
          if (streamingActive) scheduleRender();
        });
      }
    }
    scheduleRender();

    window.__pushCardWhileHidden = () => {
      streamingActive = false;
      scheduleRender(() => {
        const s = document.createElement('section');
        s.id = 'fg2bg-card';
        s.setAttribute('data-card-style', 'draftApproval');
        s.setAttribute('data-test-id', 'confirmation-action-card');
        s.innerHTML = '<h3>运行命令</h3><button id="btn-fg2bg-allow" type="button"><span>允许</span></button>';
        s.querySelector('#btn-fg2bg-allow').addEventListener('click', () => {
          window.__streamClicks += 1;
          s.remove();
        });
        document.getElementById('stream-root').appendChild(s);
      });
    };
  </script>
</body>
</html>`,
  '/agent/subframe-card': `<!DOCTYPE html>
<html lang="zh-CN">
<head><meta charset="utf-8" /><title>Subframe Tool Card</title></head>
<body>
  <section id="sub-card-1" data-card-style="draftApproval" data-test-id="confirmation-action-card">
    <h3>子框架操作审批</h3>
    <button id="sub-allow-btn" type="button"><span>允许</span></button>
    <button id="sub-deny-btn" type="button"><span>不允许</span></button>
  </section>
  <script>
    window.__subClicks = 0;
    document.getElementById('sub-allow-btn').addEventListener('click', () => {
      window.__subClicks += 1;
      document.getElementById('sub-card-1').remove();
    });
  </script>
</body>
</html>`,
};

async function runBrowserSuite() {
  build();
  const chromeBin = resolveChromeBinary();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gwap-cdp-e2e-'));

  const proc = spawn(
    chromeBin,
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--no-first-run',
      '--no-default-browser-check',
      `--user-data-dir=${profileDir}`,
      '--remote-debugging-port=0',
      `--load-extension=${ROOT_DIR}`,
      'about:blank',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );

  let browserCdp = null;
  try {
    const portFile = path.join(profileDir, 'DevToolsActivePort');
    const portInfo = await waitFor(
      () => {
        if (!fs.existsSync(portFile)) return null;
        const lines = fs.readFileSync(portFile, 'utf8').trim().split(/\r?\n/);
        return lines.length >= 2 ? { port: Number(lines[0]), wsPath: lines[1] } : null;
      },
      { timeoutMs: 10_000, label: 'DevToolsActivePort' },
    );

    browserCdp = await new CdpClient(`ws://127.0.0.1:${portInfo.port}${portInfo.wsPath}`).ready();

    browserCdp.on('Fetch.requestPaused', async (params) => {
      try {
        const parsed = new URL(params.request.url);
        const html = HOST_PAGES[parsed.pathname] || '<!DOCTYPE html><html><body>OK</body></html>';
        await browserCdp.send('Fetch.fulfillRequest', {
          requestId: params.requestId,
          responseCode: 200,
          responseHeaders: [{ name: 'content-type', value: 'text/html; charset=utf-8' }],
          body: Buffer.from(html, 'utf8').toString('base64'),
        });
      } catch {
        // ignore closed target race
      }
    });
    await browserCdp.send('Fetch.enable', {
      patterns: [{ urlPattern: 'https://gemini.google.com/*' }],
    });

    const findSwTarget = async () => {
      const { targetInfos } = await browserCdp.send('Target.getTargets');
      return targetInfos.find(
        (t) => t.type === 'service_worker' && t.url.endsWith('/dist/service-worker.js'),
      );
    };

    const swTarget1 = await waitFor(findSwTarget, { label: 'initial extension service_worker' });
    const extId = new URL(swTarget1.url).host;
    console.log(`✔ [Browser Boot] Loaded extension ${extId} in isolated headless=new Chromium`);

    // Track Isolated World execution contexts on the Gemini page
    const isolatedContexts = [];
    browserCdp.on('Runtime.executionContextCreated', (params, sessId) => {
      const ctx = params?.context;
      if (ctx?.auxData?.type === 'isolated' && String(ctx.origin || '').includes(extId)) {
        isolatedContexts.push({ sessionId: sessId, id: ctx.id, frameId: ctx.auxData.frameId });
      }
    });

    // Scenario 1: Real 250ms CSS @keyframes enter animation + StyleX confirmation card
    const { targetId: geminiTargetId } = await browserCdp.send('Target.createTarget', {
      url: 'https://gemini.google.com/agent/cdp-e2e',
    });
    const { sessionId: pageSession } = await browserCdp.send('Target.attachToTarget', {
      targetId: geminiTargetId,
      flatten: true,
    });
    await browserCdp.send('Page.enable', {}, pageSession);
    await browserCdp.send('Runtime.enable', {}, pageSession);

    await waitFor(
      () =>
        browserCdp.evalInSession(
          pageSession,
          `Boolean(window.__clicks && window.__clicks['btn-allow-1'] === 1)`,
        ),
      { timeoutMs: 6000, label: '250ms CSS enter animation settle & auto-click' },
    );
    const denyClicks1 = await browserCdp.evalInSession(
      pageSession,
      `window.__clicks['btn-deny-1'] || 0`,
    );
    assert.equal(denyClicks1, 0, 'Must never click deny button');

    const getHudSnapshot = () =>
      browserCdp.evalInSession(
        pageSession,
        `(() => {
          const hosts = document.querySelectorAll('#gwap-hud-host');
          const sr = hosts[0]?.shadowRoot;
          const pill = sr?.querySelector('.gwap-pill');
          const label = sr?.querySelector('.gwap-label')?.textContent?.trim() || '';
          const parts = label.split('·');
          const tail = parts.length > 1 ? parts[parts.length - 1].trim() : '';
          const count = /^[0-9]+$/.test(tail) ? tail : (label === '已暂停' || label === '非对话页' ? '0' : '');
          return {
            hostCount: hosts.length,
            state: pill?.getAttribute('data-state') || '',
            count,
            label,
            dsApproved: document.documentElement?.dataset?.gwapApprovedCount || '',
            dsOverride: document.documentElement?.dataset?.gwapTabOverride || '',
          };
        })()`,
      );

    const toggleHudPill = () =>
      browserCdp.evalInSession(
        pageSession,
        `(() => {
          const pill = document.querySelector('#gwap-hud-host')?.shadowRoot?.querySelector('.gwap-pill');
          if (!pill) return false;
          pill.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
          return true;
        })()`,
      );

    await waitFor(async () => (await getHudSnapshot()).count === '1', {
      label: 'HUD count = 1',
    });
    console.log('✔ [Scenario 1] Real 250ms CSS @keyframes enter animation settled & auto-clicked StyleX card (HUD=1)');

    // Scenario 2: Safety guards in real Chromium DOM (destructive + plaintext-only + Gmail Send blocked)
    await browserCdp.evalInSession(
      pageSession,
      `(() => {
        const root = document.getElementById('app-root');
        const wrap = document.createElement('div');
        wrap.insertAdjacentHTML('beforeend', [
          '<section id="danger-del" data-card-style="draftApproval" data-test-id="confirmation-action-card"><h3>永久删除仓库</h3><button id="btn-danger-del" type="button"><span>允许</span></button></section>',
          '<section id="danger-edit" data-card-style="draftApproval" data-test-id="confirmation-action-card"><div contenteditable="plaintext-only">draft</div><button id="btn-danger-edit" type="button"><span>允许</span></button></section>',
          '<section id="danger-send" data-card-style="draftApproval" data-test-id="confirmation-action-card"><h3>发送邮件</h3><button id="btn-danger-send" type="button"><span>发送</span></button></section>',
          '<section id="safe-card-2" data-card-style="draftApproval" data-test-id="confirmation-action-card"><h3>读取文件</h3><button id="btn-allow-2" type="button"><span>允许</span></button></section>'
        ].join(''));
        root.appendChild(wrap);
      })()`,
    );

    await waitFor(
      () =>
        browserCdp.evalInSession(
          pageSession,
          `window.__clicks['btn-allow-2'] === 1`,
        ),
      { label: 'safe-card-2 click' },
    );
    await sleep(300);
    const guardClicks = await browserCdp.evalInSession(
      pageSession,
      `({
        del: window.__clicks['btn-danger-del'] || 0,
        edit: window.__clicks['btn-danger-edit'] || 0,
        send: window.__clicks['btn-danger-send'] || 0,
      })`,
    );
    assert.deepEqual(guardClicks, { del: 0, edit: 0, send: 0 });
    await browserCdp.evalInSession(
      pageSession,
      `['danger-del','danger-edit','danger-send'].forEach((id) => document.getElementById(id)?.remove())`,
    );
    await waitFor(async () => (await getHudSnapshot()).count === '2', { label: 'HUD count = 2' });
    console.log('✔ [Scenario 2] Destructive, editable plaintext-only, and Gmail Send cards blocked in real DOM (HUD=2)');

    // Scenario 3: MV3 Service Worker Forced Kill Chaos Test + popup.html?tab=<id> session persistence
    const swBeforeKill = await findSwTarget();
    assert.ok(swBeforeKill, 'SW must exist before forced termination');
    await browserCdp.send('Target.closeTarget', { targetId: swBeforeKill.targetId });

    const { targetId: popupTargetId } = await browserCdp.send('Target.createTarget', {
      url: `chrome-extension://${extId}/dist/popup.html`,
    });
    const { sessionId: popupSession } = await browserCdp.send('Target.attachToTarget', {
      targetId: popupTargetId,
      flatten: true,
    });
    await browserCdp.send('Runtime.enable', {}, popupSession);

    const geminiTabId = await waitFor(
      () =>
        browserCdp.evalInSession(
          popupSession,
          `new Promise((resolve) => chrome.tabs.query({ url: 'https://gemini.google.com/*' }, (tabs) => resolve(tabs?.[0]?.id || null)))`,
        ),
      { label: 'resolve chrome.tabs ID of Gemini tab' },
    );

    await browserCdp.send(
      'Page.navigate',
      { url: `chrome-extension://${extId}/dist/popup.html?tab=${geminiTabId}` },
      popupSession,
    );

    const popupRowInfo = await waitFor(
      () =>
        browserCdp.evalInSession(
          popupSession,
          `(() => {
            const row = document.querySelector('.tab-row[data-focused-tab="true"]');
            if (!row) return null;
            const sub = row.querySelector('.tab-sub')?.textContent || '';
            return sub.includes('已放行 2') && sub.includes('当前标签页')
              ? { tabId: row.getAttribute('data-tab-id'), sub }
              : null;
          })()`,
        ),
      { label: 'popup ?tab= focused row with storage.session count=2' },
    );
    assert.equal(popupRowInfo.tabId, String(geminiTabId));

    await browserCdp.evalInSession(
      pageSession,
      `(() => {
        const s = document.createElement('section');
        s.setAttribute('data-card-style', 'draftApproval');
        s.setAttribute('data-test-id', 'confirmation-action-card');
        s.innerHTML = '<h3>SW 重启恢复测试</h3><button id="btn-allow-3" type="button"><span>允许</span></button>';
        document.getElementById('app-root').appendChild(s);
      })()`,
    );
    await waitFor(
      () => browserCdp.evalInSession(pageSession, `window.__clicks['btn-allow-3'] === 1`),
      { label: 'post-SW-kill card 3 auto-click' },
    );
    await waitFor(async () => (await getHudSnapshot()).count === '3', { label: 'HUD count = 3' });
    console.log('✔ [Scenario 3] Survived forced MV3 Service Worker kill + verified popup.html?tab= & port self-heal (HUD=3)');

    // Scenario 4: In-Place Extension Hot-Reload Handover (Isolated World teardown + SW kill + chrome.scripting re-injection)
    await toggleHudPill();
    await waitFor(
      async () => {
        const snap = await getHudSnapshot();
        return snap.state === 'paused' && snap.dsOverride === 'false' && snap.dsApproved === '3';
      },
      { label: 'HUD paused & handover dataset written before hot-reload' },
    );

    // Tear down old Isolated World on the live Gemini tab (exact path executed on extension reload context invalidation)
    const activeIso = isolatedContexts.filter((c) => c.sessionId === pageSession).at(-1);
    assert.ok(activeIso, 'Extension Isolated World context must be tracked');
    await browserCdp.evalInSession(
      pageSession,
      `window.__GWAP_BOOTED__?.teardown?.()`,
      activeIso.id,
    );

    // Kill SW and clear session storage to mimic Chrome extension reload resetting storage.session
    await browserCdp.evalInSession(
      popupSession,
      `chrome.storage.session.clear()`,
    );
    const swMid = await findSwTarget();
    if (swMid) {
      await browserCdp.send('Target.closeTarget', { targetId: swMid.targetId });
    }

    // Re-inject MAIN + ISOLATED content scripts via real chrome.scripting.executeScript (exact onInstalled path)
    await browserCdp.evalInSession(
      popupSession,
      `(async () => {
        await chrome.scripting.executeScript({
          target: { tabId: ${geminiTabId}, allFrames: true },
          files: ['dist/raf-keepalive-main.js'],
          world: 'MAIN',
        });
        await chrome.scripting.executeScript({
          target: { tabId: ${geminiTabId}, allFrames: true },
          files: ['dist/content.js'],
        });
      })()`,
    );

    // Wait for re-injected HUD to mount on the still-open Gemini tab
    await waitFor(
      async () => (await getHudSnapshot()).hostCount === 1,
      { label: 're-injected HUD mounted after hot-reload' },
    );

    // Inject a confirmation card while tab is paused -> MUST stay paused (0 clicks) & preserve count=3!
    await browserCdp.evalInSession(
      pageSession,
      `(() => {
        const s = document.createElement('section');
        s.id = 'post-reload-card';
        s.setAttribute('data-card-style', 'draftApproval');
        s.setAttribute('data-test-id', 'confirmation-action-card');
        s.innerHTML = '<h3>热重载暂停保持测试</h3><button id="btn-allow-4" type="button"><span>允许</span></button>';
        document.getElementById('app-root').appendChild(s);
      })()`,
    );
    await sleep(500);

    const postReloadSnap = await getHudSnapshot();
    const clicksWhilePaused = await browserCdp.evalInSession(
      pageSession,
      `window.__clicks['btn-allow-4'] || 0`,
    );
    assert.equal(postReloadSnap.hostCount, 1, 'Hot-reload must leave exactly 1 HUD host (zero duplicate HUDs)');
    assert.equal(postReloadSnap.state, 'paused', 'Paused tab MUST stay paused across in-place hot-reload');
    assert.equal(postReloadSnap.count, '3', 'Approved count (3) MUST survive in-place hot-reload');
    assert.equal(clicksWhilePaused, 0, 'Paused tab must dispatch 0 clicks after extension hot-reload');

    // Resume via HUD -> waiting card must immediately auto-click and advance count to 4!
    await toggleHudPill();
    await waitFor(
      () => browserCdp.evalInSession(pageSession, `window.__clicks['btn-allow-4'] === 1`),
      { label: 'card 4 click after HUD resume' },
    );
    await waitFor(async () => (await getHudSnapshot()).count === '4', { label: 'HUD count = 4' });
    console.log('✔ [Scenario 4] In-place hot-reload preserved paused state, count=3, 1 HUD, and resumed cleanly (HUD=4)');

    // Scenario 5: Child iframe subframe auto-click aggregation + /settings route gate
    await browserCdp.evalInSession(
      pageSession,
      `(() => {
        const ifr = document.createElement('iframe');
        ifr.id = 'subframe-e2e';
        ifr.src = 'https://gemini.google.com/agent/subframe-card';
        document.getElementById('app-root').appendChild(ifr);
      })()`,
    );

    await waitFor(
      () =>
        browserCdp.evalInSession(
          pageSession,
          `document.getElementById('subframe-e2e')?.contentWindow?.__subClicks === 1`,
        ),
      { timeoutMs: 6000, label: 'child iframe confirmation card auto-click' },
    );
    const subframeHudCount = await browserCdp.evalInSession(
      pageSession,
      `document.getElementById('subframe-e2e')?.contentDocument?.querySelectorAll('#gwap-hud-host')?.length ?? -1`,
    );
    assert.equal(subframeHudCount, 0, 'Child iframe must never mount a duplicate HUD');
    await waitFor(async () => (await getHudSnapshot()).count === '5', {
      label: 'top-frame HUD aggregates subframe count to 5',
    });

    await browserCdp.evalInSession(
      pageSession,
      `(() => {
        history.pushState({}, '', '/settings');
        window.dispatchEvent(new PopStateEvent('popstate'));
      })()`,
    );
    await waitFor(
      async () => {
        const snap = await getHudSnapshot();
        return snap.state === 'paused' && snap.label.includes('非对话页');
      },
      { label: 'HUD transitions to 非对话页 on /settings' },
    );
    console.log('✔ [Scenario 5] Child iframe aggregated to top HUD (HUD=5, 0 iframe HUDs) and /settings gated cleanly');

    // Scenario 6: Dead/unresponsive Service Worker + about:blank iframe -> Popup Active Tabs direct discovery & pause fallback
    await browserCdp.evalInSession(
      pageSession,
      `(() => {
        history.pushState({}, '', '/agent/cdp-e2e');
        window.dispatchEvent(new PopStateEvent('popstate'));
        const blankFrame = document.createElement('iframe');
        blankFrame.id = 'about-blank-probe';
        blankFrame.src = 'about:blank';
        document.getElementById('app-root').appendChild(blankFrame);
      })()`,
    );
    await waitFor(
      async () => (await getHudSnapshot()).state === 'running',
      { label: 'HUD back to running on /agent/cdp-e2e' },
    );

    const deadSwPopupCheck = await browserCdp.evalInSession(
      popupSession,
      `(async () => {
        await chrome.storage.session.clear();
        const mod = await import('./popup.js');
        const deadChrome = Object.create(chrome);
        deadChrome.runtime = Object.create(chrome.runtime);
        deadChrome.runtime.sendMessage = async () => {
          throw new Error('Could not establish connection. Receiving end does not exist.');
        };
        const ctl = mod.initPopup({ document, window, chrome: deadChrome });
        await ctl.ready;
        const badge = document.getElementById('popupVersionBadge')?.textContent || '';
        const row = document.querySelector('.tab-row[data-tab-id="' + ${geminiTabId} + '"]');
        const subBefore = row?.querySelector('.tab-sub')?.textContent || '';
        const pauseBtn = row?.querySelector('button[data-action="toggle-tab"]');
        pauseBtn?.click();
        await new Promise((r) => setTimeout(r, 250));
        const badgeAfter = document.querySelector('.tab-row[data-tab-id="' + ${geminiTabId} + '"] .badge')?.textContent || '';
        ctl.dispose();
        return { badge, subBefore, badgeAfter };
      })()`,
    );
    assert.equal(deadSwPopupCheck.badge, 'v0.2.9');
    assert.ok(
      deadSwPopupCheck.subBefore.includes('已放行 5'),
      `Popup must read live frame-0 approved count without SW or about:blank clobber (got: ${deadSwPopupCheck.subBefore})`,
    );
    assert.equal(deadSwPopupCheck.badgeAfter, '已暂停');
    await waitFor(
      async () => (await getHudSnapshot()).state === 'paused',
      { label: 'Live Gemini tab HUD paused directly from Popup while SW is dead' },
    );
    console.log('✔ [Scenario 6] Popup Active Tabs survived dead SW + about:blank subframe (v0.2.9 badge, live count, direct pause)');

    // Scenario 7: Never-focused background tab (background: true, document.hidden === true throughout)
    //   1) Off-viewport 4200px content-visibility:auto card
    //   2) IntersectionObserver-gated .fade-pending CSS-transition card (0 running WebAnimations)
    //   3) Multi-frame rAF -> Promise microtask -> rAF async card mount under frozen 60s window.setTimeout
    //   4) Static opacity:0 (0s transition) trap & destructive card remain strictly blocked
    const { targetId: bgTargetId } = await browserCdp.send('Target.createTarget', {
      url: 'https://gemini.google.com/agent/bg-unfocused',
      background: true,
    });
    const { sessionId: bgSession } = await browserCdp.send('Target.attachToTarget', {
      targetId: bgTargetId,
      flatten: true,
    });
    await browserCdp.send('Page.enable', {}, bgSession);
    await browserCdp.send('Runtime.enable', {}, bgSession);

    await waitFor(
      () =>
        browserCdp.evalInSession(
          bgSession,
          `document.hidden === true && document.documentElement.dataset.gwapActive === '1'`,
        ),
      { timeoutMs: 6000, label: 'never-focused background tab hydrated while hidden' },
    );

    await browserCdp.evalInSession(
      bgSession,
      `(() => {
        const root = document.getElementById('bg-app-root');

        // 1. Off-viewport content-visibility: auto card below 4200px fold
        const cvWrap = document.createElement('div');
        cvWrap.className = 'cv-turn';
        cvWrap.innerHTML = '<section id="bg-card-cv" data-card-style="draftApproval" data-test-id="confirmation-action-card"><h3>运行命令</h3><button id="btn-bg-cv" type="button"><span>允许</span></button></section>';
        root.appendChild(cvWrap);

        // 2. IntersectionObserver-gated CSS transition card (IntersectionObserver never fires while hidden)
        const ioSec = document.createElement('section');
        ioSec.id = 'bg-card-io';
        ioSec.className = 'fade-pending';
        ioSec.setAttribute('data-card-style', 'draftApproval');
        ioSec.setAttribute('data-test-id', 'confirmation-action-card');
        ioSec.innerHTML = '<h3>检查云端目录</h3><button id="btn-bg-io" type="button"><span>允许</span></button>';
        root.appendChild(ioSec);
        new IntersectionObserver((entries) => {
          for (const e of entries) if (e.isIntersecting) ioSec.classList.add('fade-active');
        }).observe(ioSec);

        // 3. Guardrails: static opacity:0 (0s transition) trap + destructive card
        const trapSec = document.createElement('section');
        trapSec.className = 'hard-hidden';
        trapSec.setAttribute('data-card-style', 'draftApproval');
        trapSec.setAttribute('data-test-id', 'confirmation-action-card');
        trapSec.innerHTML = '<h3>Hidden Card</h3><button id="btn-bg-trap" type="button" disabled><span>允许</span></button>';
        root.appendChild(trapSec);

        const destSec = document.createElement('section');
        destSec.setAttribute('data-card-style', 'draftApproval');
        destSec.setAttribute('data-test-id', 'confirmation-action-card');
        destSec.innerHTML = '<h3>高危操作</h3><p>删除旧临时文件并清空数据</p><button id="btn-bg-destruct" type="button"><span>允许</span></button>';
        root.appendChild(destSec);

        // 4. Freeze window.setTimeout (simulating >5-min Chrome 60s Intensive Throttling) and queue rAF #1 -> Promise -> rAF #2
        window.setTimeout = () => 999999;
        window.requestAnimationFrame(() => {
          void Promise.resolve().then(() => {
            window.requestAnimationFrame(() => {
              const rafSec = document.createElement('section');
              rafSec.id = 'bg-card-raf';
              rafSec.setAttribute('data-card-style', 'draftApproval');
              rafSec.setAttribute('data-test-id', 'confirmation-action-card');
              rafSec.innerHTML = '<h3>推送分支</h3><button id="btn-bg-raf" type="button"><span>允许</span></button>';
              root.appendChild(rafSec);
            });
          });
        });
      })()`,
    );

    const bgVerify = await waitFor(
      async () => {
        const res = await browserCdp.evalInSession(
          bgSession,
          `({
            stillHidden: document.hidden,
            clicks: window.__bgClicks,
            hudCount: document.documentElement?.dataset?.gwapApprovedCount || '',
            hudLabel: document.getElementById('gwap-hud-host')?.shadowRoot?.querySelector('.gwap-label')?.textContent?.trim() || '',
          })`,
        );
        if (
          res?.clicks?.['btn-bg-cv']?.count === 1 &&
          res?.clicks?.['btn-bg-io']?.count === 1 &&
          res?.clicks?.['btn-bg-raf']?.count === 1
        ) {
          return res;
        }
        return null;
      },
      { timeoutMs: 6000, label: 'all 3 unfocused background-tab confirmation cards auto-click under frozen setTimeout' },
    );

    assert.equal(bgVerify.stillHidden, true, 'Background tab must remain hidden throughout Scenario 7');
    assert.equal(bgVerify.clicks['btn-bg-cv'].hiddenAtClick, true);
    assert.equal(bgVerify.clicks['btn-bg-io'].hiddenAtClick, true);
    assert.equal(bgVerify.clicks['btn-bg-raf'].hiddenAtClick, true);
    assert.equal(bgVerify.clicks['btn-bg-trap'], undefined, 'Static opacity:0 trap must never click in hidden tab');
    assert.equal(bgVerify.clicks['btn-bg-destruct'], undefined, 'Destructive card must never click in hidden tab');
    assert.equal(bgVerify.hudCount, '3');
    console.log('✔ [Scenario 7] Never-focused background tab auto-clicked off-viewport CV, IO-transition, and async-rAF cards under frozen setTimeout (HUD=3, 0 traps)');

    // Scenario 8: Foreground scrolled-up long chat (document.hidden === false, scrollY === 0)
    // with off-viewport content-visibility: auto confirmation card below 4500px fold
    await browserCdp.send('Target.activateTarget', { targetId: geminiTargetId });
    await waitFor(
      () => browserCdp.evalInSession(pageSession, `document.hidden === false`),
      { label: 'geminiTargetId focused in foreground for Scenario 8' },
    );
    await toggleHudPill(); // resume foreground tab from Scenario 6 paused state
    await waitFor(
      async () => (await getHudSnapshot()).state === 'running',
      { label: 'foreground tab resumed for Scenario 8' },
    );
    await browserCdp.evalInSession(
      pageSession,
      `(() => {
        window.scrollTo(0, 0);
        const spacer = document.createElement('div');
        spacer.style.height = '4500px';
        const cvTurn = document.createElement('div');
        cvTurn.style.contentVisibility = 'auto';
        cvTurn.style.containIntrinsicSize = '300px';
        cvTurn.innerHTML = '<section id="fg-cv-card" data-card-style="draftApproval" data-test-id="confirmation-action-card"><h3>前台视口外测试</h3><button id="btn-fg-cv" type="button"><span>允许</span></button></section>';
        const root = document.getElementById('app-root');
        root.appendChild(spacer);
        root.appendChild(cvTurn);
      })()`,
    );
    await waitFor(
      async () => {
        const d = await browserCdp.evalInSession(pageSession, `(() => {
          const b = document.getElementById('btn-fg-cv');
          const r = b?.getBoundingClientRect?.();
          return { clicks: window.__clicks['btn-fg-cv'] || 0, hidden: document.hidden, w: r?.width ?? -1, h: r?.height ?? -1 };
        })()`);
        return d.clicks === 1 && d.hidden === false ? d : false;
      },
      { timeoutMs: 5000, label: 'foreground off-viewport content-visibility:auto card auto-click without scrolling' },
    );
    console.log('✔ [Scenario 8] Foreground scrolled-up off-viewport content-visibility:auto card auto-clicked without manual scrolling');

    // Scenario 9: Foreground active streaming rAF loop -> user switches tab -> hidden confirmation card
    // MUST rescue in-flight native rAF, mount & auto-click while hidden, AND hold a Web Lock against 5-min Chrome freezing
    const { targetId: streamTargetId } = await browserCdp.send('Target.createTarget', {
      url: 'https://gemini.google.com/agent/fg-to-bg-stream',
    });
    const { sessionId: streamSession } = await browserCdp.send('Target.attachToTarget', {
      targetId: streamTargetId,
      flatten: true,
    });
    await browserCdp.send('Page.enable', {}, streamSession);
    await browserCdp.send('Runtime.enable', {}, streamSession);
    await browserCdp.send('Target.activateTarget', { targetId: streamTargetId });

    await waitFor(
      () =>
        browserCdp.evalInSession(
          streamSession,
          `document.hidden === false && document.documentElement.dataset.gwapActive === '1'`,
        ),
      { timeoutMs: 6000, label: 'Scenario 9 foreground streaming tab active' },
    );

    // Switch focus away to geminiTargetId while single-flight rAF loop has an in-flight native frame!
    await browserCdp.send('Target.activateTarget', { targetId: geminiTargetId });
    await waitFor(
      () => browserCdp.evalInSession(streamSession, `document.hidden === true`),
      { label: 'Scenario 9 tab switched to hidden background' },
    );

    // Push confirmation card into the single-flight rAF scheduler while hidden
    await browserCdp.evalInSession(streamSession, `window.__pushCardWhileHidden()`);

    const fg2bgResult = await waitFor(
      async () => {
        const d = await browserCdp.evalInSession(
          streamSession,
          `({ hidden: document.hidden, clicks: window.__streamClicks, approved: document.documentElement.dataset.gwapApprovedCount })`,
        );
        return d.clicks === 1 && d.hidden === true ? d : false;
      },
      { timeoutMs: 4500, label: 'Scenario 9 hidden auto-click after foreground->background streaming switch' },
    );
    assert.equal(fg2bgResult.hidden, true);
    assert.equal(fg2bgResult.clicks, 1);
    assert.equal(fg2bgResult.approved, '1');

    const heldLocksWhileHidden = await waitFor(
      async () => {
        const locks = await browserCdp.evalInSession(
          streamSession,
          `navigator.locks.query().then((s) => (s.held || []).map((l) => l.name))`,
        );
        return Array.isArray(locks) && locks.some((n) => n.startsWith('gwap-keepalive-')) ? locks : false;
      },
      { timeoutMs: 3000, label: 'Scenario 9 Web Lock held against 5-min Chrome Page Freezing' },
    );
    assert.ok(heldLocksWhileHidden.length >= 1);
    console.log('✔ [Scenario 9] Foreground->background in-flight rAF rescued & auto-clicked while hidden + Web Lock held (HUD=1)');

    console.log('\nALL 9 REAL CHROMIUM (--headless=new) E2E & MV3 CHAOS SCENARIOS PASSED.');
  } finally {
    browserCdp?.close();
    try {
      proc.kill('SIGKILL');
    } catch {
      // ignore
    }
    fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
  }
}

await runBrowserSuite();
