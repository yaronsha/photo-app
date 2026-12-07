import { useEffect, useRef, useState } from 'react';
import { useNearViewport } from '../../hooks/useNearViewport';

/** Wait 1.5–3 s before the retry, spread out so a failed batch doesn't come back all at once. */
function retryDelayMs() {
  return 1500 + Math.random() * 1500;
}

/**
 * Thumbnail <img> that survives a failed load. Thumbs not stored yet are made
 * on demand, and a page that asks for many at once can see a few fail; it
 * retries once after a short wait, then shows a quiet placeholder instead of
 * the browser's broken-image icon with the caption spilled over the tile.
 *
 * The image is only requested once the tile is on or near the screen (see
 * useNearViewport), so the top of a big album loads first; until then the
 * tile shows an empty placeholder of the same size.
 */
export function ThumbImg(props: { src: string; alt: string; className?: string }) {
  // Keyed by src so a new photo starts fresh (attempt 0, no pending retry).
  return <ThumbImgInner key={props.src} {...props} />;
}

function ThumbImgInner({
  src,
  alt,
  className = '',
}: {
  src: string;
  alt: string;
  className?: string;
}) {
  const [attempt, setAttempt] = useState(0); // 0 first try, 1 retry, 2 gave up
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [placeholder, setPlaceholder] = useState<HTMLDivElement | null>(null);
  const near = useNearViewport(placeholder);

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  // Decorative thumbs (alt="") stay hidden from screen readers.
  const a11y = alt
    ? { role: 'img' as const, 'aria-label': alt }
    : { 'aria-hidden': true as const };

  if (!near) {
    return (
      <div
        ref={setPlaceholder}
        data-state="pending"
        {...a11y}
        className={`bg-surface-container-high ${className}`}
      />
    );
  }

  if (attempt === 2) {
    return (
      <div
        data-state="failed"
        {...a11y}
        className={`flex items-center justify-center bg-surface-container-high text-outline ${className}`}
      >
        <span className="material-symbols-outlined text-[28px]" aria-hidden="true">image</span>
      </div>
    );
  }

  return (
    <img
      key={attempt}
      src={attempt === 0 ? src : `${src}${src.includes('?') ? '&' : '?'}retry=1`}
      alt={alt}
      decoding="async"
      // Keep a failed image's alt text from overflowing the tile.
      className={`overflow-hidden text-[0px] ${className}`}
      onError={() => {
        if (attempt === 0) {
          if (timer.current) return;
          timer.current = setTimeout(() => {
            timer.current = null;
            setAttempt(1);
          }, retryDelayMs());
        } else {
          setAttempt(2);
        }
      }}
    />
  );
}
