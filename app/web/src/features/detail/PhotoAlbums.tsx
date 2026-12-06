import { Link } from 'react-router-dom';
import type { AlbumRef } from '../../api/types';

/** "In albums" chips on a photo's details. Each opens that album's page. */
export function PhotoAlbums({
  albums,
  onOpen,
}: {
  albums: AlbumRef[] | undefined;
  /** Called when a chip is clicked, so the viewer can close. */
  onOpen?: () => void;
}) {
  if (!albums?.length) return null;
  return (
    <section aria-label="In albums" className="space-y-sm">
      <h4 className="text-label-md text-on-surface-variant uppercase tracking-wider">In albums</h4>
      <div className="flex flex-wrap gap-xs">
        {albums.map(a => (
          <Link
            key={a.id}
            to={`/albums/${encodeURIComponent(a.id)}`}
            onClick={onOpen}
            dir="auto"
            className="inline-flex min-h-8 items-center gap-xs rounded-full border border-outline-variant px-sm py-xs text-label-md text-on-surface hover:border-primary hover:text-primary"
          >
            <span className="material-symbols-outlined text-[16px]" aria-hidden="true">photo_album</span>
            {a.title}
          </Link>
        ))}
      </div>
    </section>
  );
}
