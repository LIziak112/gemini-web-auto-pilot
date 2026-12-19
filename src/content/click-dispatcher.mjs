import { isDisabledElement } from '../shared/dom-walker.mjs';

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

export function dispatchHumanClickSequence(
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

  const schedule =
    timerApi && typeof timerApi.setTimeout === 'function'
      ? timerApi.setTimeout.bind(timerApi)
      : setTimeout;

  return schedule(executeClick, effectiveDelay);
}
