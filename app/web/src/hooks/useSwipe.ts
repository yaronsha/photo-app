import { useRef, useCallback } from 'react';

const THRESHOLD = 50;

/** Horizontal swipe. Mostly-vertical gestures are ignored so they can scroll or drag a sheet. */
export function useSwipe(onSwipeLeft: () => void, onSwipeRight: () => void) {
  const touch0 = useRef({ x: 0, y: 0 });

  const onTouchStart = useCallback((e: React.TouchEvent) => {
    touch0.current = { x: e.touches[0].clientX, y: e.touches[0].clientY };
  }, []);

  const onTouchEnd = useCallback(
    (e: React.TouchEvent) => {
      const dx = e.changedTouches[0].clientX - touch0.current.x;
      const dy = e.changedTouches[0].clientY - touch0.current.y;
      if (Math.abs(dx) > THRESHOLD && Math.abs(dx) > Math.abs(dy)) {
        if (dx > 0) onSwipeRight();
        else onSwipeLeft();
      }
    },
    [onSwipeLeft, onSwipeRight],
  );

  return { onTouchStart, onTouchEnd };
}
