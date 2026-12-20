import { BREAKER_STATES } from '../shared/contracts.mjs';
import { isEligibleChatRoute } from '../shared/rules.mjs';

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

export function createInPageHud({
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
