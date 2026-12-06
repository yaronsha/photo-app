import { useEffect, useState } from 'react';

const RETRY_DELAY_MS = 2000;

/**
 * Thumbnail <img> that survives a failed load. Thumbs not stored yet are made
 * on demand, and a page that asks for many at once can see a few fail; it
 * retries once after a short wait, then shows a quiet placeholder instead of
 * the browser's broken-image icon with the caption spilled over the tile.
 */
export function ThumbImg({
  src,
  alt,
  className = '',
}: {
  src: string;
  alt: string;
  className?: string;
}) {
  const [attempt, setAttempt] = useState(0); // 0 first try, 1 retry, 2 gave up

  useEffect(() => setAttempt(0), [src]);

  if (attempt === 2) {
    return (
      <div
        role="img"
        aria-label={alt || 'Photo could not be loaded'}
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
      loading="lazy"
      decoding="async"
      // Keep a failed image's alt text from overflowing the tile.
      className={`overflow-hidden text-[0px] ${className}`}
      onError={() => {
        if (attempt === 0) setTimeout(() => setAttempt(a => (a === 0 ? 1 : a)), RETRY_DELAY_MS);
        else setAttempt(2);
      }}
    />
  );
}
