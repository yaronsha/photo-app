import { useEffect, useState } from 'react';

/**
 * How far outside the visible area a tile may be and still start loading.
 * Chrome's native loading="lazy" starts 1250–2500px ahead, which on a big
 * album queues dozens of off-screen thumbs (made on demand, 2 at a time on
 * the server) in front of the ones the user is looking at. One short screen
 * of lead keeps scrolling smooth without that queue.
 */
export const NEAR_VIEWPORT_MARGIN = '300px 0px';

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
      { rootMargin: NEAR_VIEWPORT_MARGIN },
    );
  }
  return observer;
}

/**
 * True once `el` has come within NEAR_VIEWPORT_MARGIN of the screen, and stays
 * true after that (a thumb already requested isn't worth dropping). Works for
 * tiles inside scrolling lists too, since the observer accounts for clipping
 * by scroll containers. Without IntersectionObserver it is true right away.
 */
export function useNearViewport(el: Element | null): boolean {
  const [near, setNear] = useState(() => typeof IntersectionObserver === 'undefined');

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
