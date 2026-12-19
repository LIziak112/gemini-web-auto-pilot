import {
  MSG_TYPES,
  PORT_NAME_KEEPALIVE,
  PORT_ROTATE_INTERVAL_MS,
} from '../shared/contracts.mjs';

const PORT_RECONNECT_DELAY_MS = 60;
const PORT_RETIRING_GRACE_MS = 1500;

export function createKeepaliveTransport({
  chrome,
  navigator: nav,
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

  function handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (retiringPort) {
      closeRetiringPort();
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

      // Connect-before-retire prevents Mojo IPC CloseMessagePort racing ahead of OpenChannelToExtension
      if (prevPort && prevPort !== nextPort) {
        closeRetiringPort();
        retiringPort = prevPort;
        retiringPortTimer = setTimer(closeRetiringPort, PORT_RETIRING_GRACE_MS);
      }

      port.onMessage?.addListener?.(handleMessage);
      port.onDisconnect?.addListener?.(() => {
        if (port === nextPort) {
          port = null;
          if (!isContextValid()) {
            markInvalidated();
            return;
          }
          if (active) {
            scheduleReconnect();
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
