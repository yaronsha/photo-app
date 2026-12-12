import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import {
  flattenPages,
  useAlbum,
  useAlbumPhotosInfinite,
  useSetPhotoHidden,
} from '../../api/queries';
import type { AlbumDetail, SearchResult } from '../../api/types';
import { PhotoCard } from '../gallery/PhotoCard';
import { Pagination } from '../gallery/Pagination';
import { PhotoDetailModal } from '../detail/PhotoDetailModal';
import { formatAlbumRange, formatDay, formatShortDate, photoCount } from './formatAlbumDates';

/** Day tabs only help for a trip or an event, not an album spanning years. */
const MAX_DAY_TABS = 60;

const SOURCE_LABELS: Record<string, string> = { google_takeout: 'Google Photos album' };
const ACCESS_LABELS: Record<string, string> = {
  protected: 'Private link',
  private: 'Only the owner',
  public: 'Public link',
};

export function searchInAlbumHref(albumId: string, personId?: string): string {
  const q = new URLSearchParams({ album: albumId });
  if (personId) q.set('person_id', personId);
  return `/?${q}`;
}

export function AlbumPage({ isAdmin = false }: { isAdmin?: boolean }) {
  const { albumId } = useParams<{ albumId: string }>();
  const { data: album, isLoading, isError } = useAlbum(albumId);
  const [day, setDay] = useState('');

  useEffect(() => setDay(''), [albumId]);

  if (isLoading) {
    return (
      <main className="flex-1 px-margin-mobile py-lg md:px-margin-desktop">
        <div className="h-8 w-48 animate-pulse rounded bg-surface-container-high" aria-hidden="true" />
      </main>
    );
  }
  if (isError || !album) {
    return (
      <main className="flex flex-1 flex-col items-start gap-md px-margin-mobile py-lg md:px-margin-desktop">
        <BackLink />
        <p className="text-body-md text-on-surface-variant">This album has no photos, or it doesn't exist.</p>
      </main>
    );
  }

  const showDays = album.days.length > 1 && album.days.length <= MAX_DAY_TABS;

  return (
    <main className="flex flex-1 flex-col gap-lg px-margin-mobile py-lg md:px-margin-desktop">
      <BackLink />
      <header className="flex flex-col gap-md md:flex-row md:items-end md:justify-between">
        <div className="flex min-w-0 flex-col gap-xs">
          <h1 dir="auto" className="text-headline-md font-bold text-primary">{album.title}</h1>
          <p className="text-body-md text-on-surface-variant">
            {[formatAlbumRange(album.start, album.end), photoCount(album.photo_count)].filter(Boolean).join(' · ')}
          </p>
          {album.people.length > 0 && (
            <div className="flex flex-wrap items-center gap-xs pt-xs">
              <span className="text-label-md text-on-surface-variant">In this album</span>
              {album.people.map(p => (
                <Link
                  key={p.id}
                  to={searchInAlbumHref(album.id, p.id)}
                  className="rounded-full bg-primary-fixed px-sm py-xs text-label-md font-medium text-primary hover:opacity-80"
                >
                  {p.name.split(/\s+/)[0]}
                </Link>
              ))}
            </div>
          )}
        </div>
        <Link
          to={searchInAlbumHref(album.id)}
          className="flex min-h-11 flex-shrink-0 items-center justify-center gap-sm self-start rounded-xl bg-primary px-lg text-label-md font-bold text-on-primary hover:opacity-90 md:self-auto"
        >
          <span className="material-symbols-outlined text-[18px]" aria-hidden="true">search</span>
          Search in this album
        </Link>
      </header>

      {showDays && (
        <nav aria-label="Days" className="-mx-margin-mobile flex gap-sm overflow-x-auto px-margin-mobile no-scrollbar md:mx-0 md:flex-wrap md:px-0">
          <DayTab label="All days" pressed={day === ''} onClick={() => setDay('')} />
          {album.days.map(d => (
            <DayTab key={d.date} label={formatDay(d.date)} pressed={day === d.date} onClick={() => setDay(d.date)} />
          ))}
        </nav>
      )}

      <div className="flex flex-col gap-xl lg:flex-row lg:items-start">
        <AlbumPhotos albumId={album.id} day={day} groupByDay={showDays} isAdmin={isAdmin} />
        <AboutAlbum album={album} />
      </div>
    </main>
  );
}

function BackLink() {
  return (
    <Link
      to="/albums"
      className="flex min-h-11 items-center gap-xs self-start text-label-md font-bold text-on-surface-variant hover:text-primary"
    >
      <span className="material-symbols-outlined text-[20px]" aria-hidden="true">arrow_back</span>
      Albums
    </Link>
  );
}

function DayTab({ label, pressed, onClick }: { label: string; pressed: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={pressed}
      className={`min-h-11 flex-shrink-0 rounded-full border px-md text-label-md transition-colors ${
        pressed
          ? 'border-primary bg-primary text-on-primary'
          : 'border-outline-variant bg-surface-container-low text-on-surface hover:border-primary'
      }`}
    >
      {label}
    </button>
  );
}

function AboutAlbum({ album }: { album: AlbumDetail }) {
  const rows: [string, string][] = [
    ['Source', SOURCE_LABELS[album.source] ?? album.source],
    ['Created', formatShortDate(album.album_date)],
    ['Access', album.access ? ACCESS_LABELS[album.access] ?? album.access : ''],
  ];
  return (
    <aside
      aria-labelledby="about-album"
      className="flex flex-shrink-0 flex-col gap-md rounded-xl border border-outline-variant bg-surface-container-low p-lg lg:sticky lg:top-lg lg:w-[280px]"
    >
      <h2 id="about-album" className="text-label-md uppercase tracking-wider text-on-surface-variant">
        About this album
      </h2>
      <dl className="grid grid-cols-[auto_1fr] gap-x-md gap-y-sm text-body-md">
        {rows.filter(([, v]) => v).map(([k, v]) => (
          <div key={k} className="contents">
            <dt className="text-on-surface-variant">{k}</dt>
            <dd className="text-on-surface">{v}</dd>
          </div>
        ))}
      </dl>
    </aside>
  );
}

interface DayGroup {
  day: string;
  start: number;
  photos: SearchResult[];
}

function groupByDay(photos: SearchResult[]): DayGroup[] {
  const groups: DayGroup[] = [];
  photos.forEach((p, i) => {
    // Year-only dates (old prints) group under their year, not a made-up Jan 1.
    const day = (p.taken_at_precision === 'year' ? p.taken_at?.slice(0, 4) : p.taken_at?.slice(0, 10)) ?? '';
    const last = groups[groups.length - 1];
    if (last && last.day === day) last.photos.push(p);
    else groups.push({ day, start: i, photos: [p] });
  });
  return groups;
}

function AlbumPhotos({
  albumId,
  day,
  groupByDay: grouped,
  isAdmin,
}: {
  albumId: string;
  day: string;
  groupByDay: boolean;
  isAdmin: boolean;
}) {
  const { data, isLoading, isFetchingNextPage, fetchNextPage, hasNextPage } =
    useAlbumPhotosInfinite(albumId, day);
  const photos = flattenPages(data?.pages);
  const [active, setActive] = useState<number | null>(null);
  const setHidden = useSetPhotoHidden();

  useEffect(() => setActive(null), [albumId, day]);

  const photosRef = useRef(photos);
  photosRef.current = photos;
  const pendingAdvance = useRef(false);

  const goToNext = useCallback(() => {
    setActive(prev => {
      if (prev == null) return prev;
      if (prev < photosRef.current.length - 1) return prev + 1;
      if (hasNextPage && !pendingAdvance.current) {
        pendingAdvance.current = true;
        fetchNextPage();
      }
      return prev;
    });
  }, [hasNextPage, fetchNextPage]);

  useEffect(() => {
    if (pendingAdvance.current && active != null && photos.length > active + 1) {
      pendingAdvance.current = false;
      setActive(prev => (prev != null ? prev + 1 : prev));
    }
  }, [photos.length, active]);

  const toggleHidden = useCallback(
    (photoId: string, hidden: boolean) => {
      // A hidden photo leaves the album, so close the viewer rather than
      // slide to a photo the admin never chose.
      setHidden.mutate({ photoId, hidden }, { onSuccess: () => setActive(null) });
    },
    [setHidden],
  );

  if (isLoading) {
    return (
      <div className="grid flex-1 grid-cols-3 gap-xs sm:grid-cols-4 xl:grid-cols-5" aria-label="Loading photos">
        {Array.from({ length: 10 }).map((_, i) => (
          <div key={i} className="aspect-square animate-pulse bg-surface-container-high" aria-hidden="true" />
        ))}
      </div>
    );
  }

  const groups = grouped && !day ? groupByDay(photos) : [{ day, start: 0, photos }];

  return (
    <section aria-label="Photos" className="flex min-w-0 flex-1 flex-col gap-lg">
      {groups.map(g => (
        <div key={g.day || 'all'} className="flex flex-col gap-sm">
          {grouped && g.day && (
            <h2 className="text-body-lg font-semibold text-on-surface">{formatDay(g.day)}</h2>
          )}
          <div className="grid grid-cols-3 gap-xs sm:grid-cols-4 xl:grid-cols-5" role="list">
            {g.photos.map((p, i) => (
              <PhotoCard key={p.id} photo={p} index={g.start + i} onClick={setActive} />
            ))}
          </div>
        </div>
      ))}
      <Pagination
        loadedCount={photos.length}
        hasMore={!!hasNextPage}
        isLoadingMore={isFetchingNextPage}
        onLoadMore={() => fetchNextPage()}
      />

      {active != null && photos[active] && (
        <PhotoDetailModal
          photo={photos[active]}
          index={active}
          total={photos.length}
          onClose={() => setActive(null)}
          onPrev={() => setActive(prev => (prev != null && prev > 0 ? prev - 1 : prev))}
          onNext={goToNext}
          hasPrev={active > 0}
          hasNext={active < photos.length - 1 || !!hasNextPage}
          isLoadingNext={isFetchingNextPage && active === photos.length - 1}
          isAdmin={isAdmin}
          onToggleHidden={toggleHidden}
          isTogglingHidden={setHidden.isPending}
        />
      )}
    </section>
  );
}
