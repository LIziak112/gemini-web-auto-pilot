import {
  MSG_TYPES,
  PORT_NAME_KEEPALIVE,
  PORT_ROTATE_INTERVAL_MS,
} from '../shared/contracts.mjs';

const PORT_RECONNECT_DELAY_MS = 60;
const WAKE_IDLE_ACK_INTERVAL_MS = 20_000;

export function createKeepaliveTransport({
  chrome,
  now = () => Date.now(),
  setTimer,
  clearTimer,
  getReadyPayload,
  onInboundMessage,
  onContextInvalidated,
}) {
  let active = false;
  let invalidated = false;
  let port = null;
  let connectedAt = 0;
  let lastInboundAckAt = 0;
  let boundSwId = '';
  let rapidDrops = 0;
  let rotateTimer = null;
  let reconnectTimer = null;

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

  function scheduleRotation() {
    clearTimer(rotateTimer);
    rotateTimer = null;
    if (!active || !port) return;
    rotateTimer = setTimer(() => {
      rotateTimer = null;
      if (active) connect();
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
      if (!isContextValid()) markInvalidated();
      else if (active && !port) connect();
    }, PORT_RECONNECT_DELAY_MS);
  }

  function send(msg) {
    if (!isContextValid()) {
      markInvalidated();
      return false;
    }
    if (!port && active) connect();
    if (!port || typeof port.postMessage !== 'function') return false;
    try {
      port.postMessage(msg);
      return true;
    } catch (err) {
      port = null;
      connectedAt = 0;
      if (!isContextValid() || String(err?.message || '').includes('context invalidated')) {
        markInvalidated();
      }
      return false;
    }
  }

  function connect() {
    if (!isContextValid()) {
      markInvalidated();
      return;
    }
    clearTimer(rotateTimer);
    rotateTimer = null;
    clearTimer(reconnectTimer);
    reconnectTimer = null;

    if (!chrome?.runtime || typeof chrome.runtime.connect !== 'function') {
      disconnectPort();
      return;
    }

    const prevPort = port;
    try {
      const nextPort = chrome.runtime.connect({ name: PORT_NAME_KEEPALIVE });
      if (!nextPort) return;
      port = nextPort;
      boundSwId = '';
      connectedAt = Number(now()) || 0;
      lastInboundAckAt = connectedAt;

      if (prevPort && prevPort !== nextPort) {
        try {
          prevPort.disconnect?.();
        } catch {
          // ignore
        }
      }

      nextPort.onMessage?.addListener?.((msg) => {
        if (!msg || typeof msg !== 'object' || port !== nextPort) return;
        rapidDrops = 0;
        if (typeof msg.swInstanceId === 'string' && msg.swInstanceId) {
          boundSwId = msg.swInstanceId;
        }
        const nowTs = Number(now()) || 0;
        if (connectedAt > 0 && nowTs < connectedAt) connectedAt = nowTs;
        if (lastInboundAckAt > 0 && nowTs < lastInboundAckAt) lastInboundAckAt = nowTs;
        if (msg.type === MSG_TYPES.PING && active && !invalidated) {
          const threshold =
            typeof msg.rotateIntervalMs === 'number' && msg.rotateIntervalMs > 0
              ? msg.rotateIntervalMs
              : PORT_ROTATE_INTERVAL_MS;
          const elapsed = nowTs - connectedAt;
          if (connectedAt > 0 && elapsed >= threshold) {
            connect();
          } else {
            lastInboundAckAt = nowTs;
            send({ type: MSG_TYPES.PONG, ts: nowTs });
          }
        } else if (msg.type === MSG_TYPES.WAKE_TICK && active && !invalidated) {
          if (nowTs - lastInboundAckAt >= WAKE_IDLE_ACK_INTERVAL_MS) {
            lastInboundAckAt = nowTs;
            send({ type: MSG_TYPES.PONG, ts: nowTs });
          }
        }
        onInboundMessage?.(msg);
      });

      nextPort.onDisconnect?.addListener?.(() => {
        if (port !== nextPort) return;
        const livedMs = connectedAt > 0 ? Math.max(0, (Number(now()) || 0) - connectedAt) : 0;
        port = null;
        boundSwId = '';
        connectedAt = 0;
        if (!isContextValid()) {
          markInvalidated();
          return;
        }
        if (active) {
          if (livedMs >= 1000) rapidDrops = 0;
          else rapidDrops += 1;
          if (rapidDrops <= 1 && typeof queueMicrotask === 'function') {
            queueMicrotask(() => {
              if (!isContextValid()) markInvalidated();
              else if (active && !port && reconnectTimer === null) connect();
            });
          } else {
            scheduleReconnect();
          }
        }
      });

      if (typeof getReadyPayload === 'function') {
        send({ type: MSG_TYPES.TAB_READY, payload: getReadyPayload() });
      }
      send({ type: MSG_TYPES.PING, ts: now() });
      scheduleRotation();
    } catch (err) {
      port = null;
      connectedAt = 0;
      if (!isContextValid() || String(err?.message || '').includes('context invalidated')) {
        markInvalidated();
        return;
      }
      if (active) scheduleReconnect();
    }
  }

  function disconnectPort() {
    clearTimer(rotateTimer);
    rotateTimer = null;
    clearTimer(reconnectTimer);
    reconnectTimer = null;
    if (port) {
      const toClose = port;
      port = null;
      boundSwId = '';
      connectedAt = 0;
      try {
        toClose.disconnect?.();
      } catch {
        // ignore
      }
    }
  }

  function start() {
    if (active || invalidated) return;
    active = true;
    connect();
  }

  function stop() {
    if (!active) return;
    active = false;
    disconnectPort();
  }

  function ensureConnected(expectedSwId = '') {
    if (!isContextValid()) {
      markInvalidated();
      return false;
    }
    if (
      active &&
      (!port || (typeof expectedSwId === 'string' && expectedSwId.length > 0 && boundSwId !== expectedSwId))
    ) {
      connect();
    }
    return true;
  }

  function reconnect() {
    if (!isContextValid()) {
      markInvalidated();
      return false;
    }
    if (active) connect();
    return true;
  }

  return { start, stop, send, ensureConnected, reconnect, isContextValid };
}
