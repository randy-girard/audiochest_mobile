import { useEffect, useRef } from 'react';

export const LONG_PRESS_MS = 500;
/** A finger that moves further than this is scrolling or swiping, not holding. */
export const LONG_PRESS_SLOP_PX = 10;

export interface LongPressTimers {
  set: (run: () => void, ms: number) => number;
  clear: (id: number) => void;
}

const windowTimers: LongPressTimers = {
  set: (run, ms) => window.setTimeout(run, ms),
  clear: (id) => window.clearTimeout(id),
};

/**
 * Tracks one press at a time. `down`/`move`/`up` take pointer coordinates;
 * `consumeClick` says (once) whether the click that ends a long press should be
 * ignored, so holding a row does not also play it.
 */
export interface LongPress<T> {
  down: (target: T, x: number, y: number) => void;
  move: (x: number, y: number) => void;
  up: () => void;
  cancel: () => void;
  consumeClick: () => boolean;
}

export function createLongPress<T>(
  onLongPress: (target: T) => void,
  timers: LongPressTimers = windowTimers,
): LongPress<T> {
  let timer = 0;
  let origin: { x: number; y: number } | null = null;
  let fired = false;

  const cancel = () => {
    if (timer) timers.clear(timer);
    timer = 0;
    origin = null;
  };

  return {
    down(target: T, x: number, y: number) {
      cancel();
      fired = false;
      origin = { x, y };
      timer = timers.set(() => {
        timer = 0;
        origin = null;
        fired = true;
        onLongPress(target);
      }, LONG_PRESS_MS);
    },
    move(x: number, y: number) {
      if (!origin) return;
      if (Math.hypot(x - origin.x, y - origin.y) > LONG_PRESS_SLOP_PX) cancel();
    },
    up: cancel,
    cancel,
    consumeClick() {
      const result = fired;
      fired = false;
      return result;
    },
  };
}

/** Long-press handlers for list rows: spread `bind(item)` onto each row. */
export function useLongPress<T>(onLongPress: (target: T) => void) {
  const callback = useRef(onLongPress);
  callback.current = onLongPress;
  const press = useRef<LongPress<T> | null>(null);
  if (!press.current) press.current = createLongPress<T>((target) => callback.current(target));
  const current = press.current;
  useEffect(() => () => current.cancel(), [current]);
  return {
    bind: (target: T) => ({
      onPointerDown: (event: React.PointerEvent) => {
        if (event.pointerType === 'mouse' && event.button !== 0) return;
        current.down(target, event.clientX, event.clientY);
      },
      onPointerMove: (event: React.PointerEvent) => current.move(event.clientX, event.clientY),
      onPointerUp: () => current.up(),
      onPointerCancel: () => current.cancel(),
      onPointerLeave: () => current.cancel(),
      // Stop the browser's own long-press menu from opening over ours.
      onContextMenu: (event: React.MouseEvent) => event.preventDefault(),
    }),
    consumeClick: () => current.consumeClick(),
  };
}
