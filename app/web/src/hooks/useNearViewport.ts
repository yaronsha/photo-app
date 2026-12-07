import { useEffect, useLayoutEffect, useState } from 'react';

/**
 * How far outside the visible area a tile may be and still start loading.
 * Chrome's native loading="lazy" starts 1250–2500px ahead, which on a big
 * album queues dozens of off-screen thumbs (made on demand, 2 at a time on
 * the server) in front of the ones the user is looking at. One short screen
 * of lead keeps scrolling smooth without that queue.
 */
export const NEAR_VIEWPORT_MARGIN_PX = 300;
const ROOT_MARGIN = `${NEAR_VIEWPORT_MARGIN_PX}px 0px`;

type Callback = () => void;

// One observer shared by every tile: a page can hold hundreds of them.
let observer: IntersectionObserver | null = null;
const callbacks = new Map<Element, Callback>();

function getObserver(): IntersectionObserver {
  if (!observer) {
    observer = new IntersectionObserver(
      entries => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const cb = callbacks.get(entry.target);
          if (cb) cb();
        }
      },
      { rootMargin: ROOT_MARGIN },
    );
  }
  return observer;
}

/** Whether `el`'s box is within the viewport grown by the margin, top and bottom. */
function inRangeNow(el: Element): boolean {
  const r = el.getBoundingClientRect();
  return r.bottom >= -NEAR_VIEWPORT_MARGIN_PX && r.top <= window.innerHeight + NEAR_VIEWPORT_MARGIN_PX;
}

/**
 * True once `el` has come within NEAR_VIEWPORT_MARGIN_PX of the screen, and
 * stays true after that (a thumb already requested isn't worth dropping).
 *
 * Tiles already in range when they mount are seen synchronously, before the
 * first paint, so visible tiles don't flash empty while the observer's first
 * (asynchronous) report is pending.
 *
 * Inside a scroll container (e.g. the album picker list) there is no lead
 * while scrolling: rootMargin only grows the viewport, and the container still
 * clips at its own edge, so a later row loads once it is scrolled into the
 * list's visible area. (The mount-time check looks at the viewport only, so
 * rows that start within range of the screen load up front.)
 * Without IntersectionObserver it is true right away.
 */
export function useNearViewport(el: Element | null): boolean {
  const [near, setNear] = useState(() => typeof IntersectionObserver === 'undefined');

  useLayoutEffect(() => {
    if (!near && el && inRangeNow(el)) setNear(true);
  }, [el, near]);

  useEffect(() => {
    if (near || !el) return;
    const io = getObserver();
    callbacks.set(el, () => {
      callbacks.delete(el);
      io.unobserve(el);
      setNear(true);
    });
    io.observe(el);
    return () => {
      callbacks.delete(el);
      io.unobserve(el);
    };
  }, [el, near]);

  return near;
}
